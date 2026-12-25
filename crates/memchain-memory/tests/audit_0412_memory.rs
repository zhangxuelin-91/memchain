//! 0.4.12 记忆修复回归（审计探针缺陷 1-9）。
use std::collections::HashSet;

use memchain_memory::{
    extract_nodes, extract_nodes_suppressed, extract_sem_keys, near_dup, pack_injection_for_query,
    render_intent_frontier_for_query, search_memory, summarize_node, tombstone_hash, Correction,
    ExtractMessage, Mistake, Node, SearchHit, SearchOptions,
};

fn fact(id: &str, body: &str, created: i64) -> Node {
    let mut n = Node::new(id, body);
    n.title = body.chars().take(24).collect();
    n.created = created;
    n.score = 70.0;
    n
}

fn msg(text: &str) -> ExtractMessage {
    ExtractMessage {
        role: "user".into(),
        text: text.into(),
        created: 100,
    }
}

// 1. 记错本对人名纠正触发 + 泛问拦截旧版
#[test]
fn mistake_person_correction_and_generic_block() {
    let nodes = vec![
        fact("corr", "青岚计划负责人是陈晓峰，预算已经确认记录在案。", 1000),
        fact("stale", "青岚计划负责人是李四，预算已经确认记录在案，后续推进。", 2000),
    ];
    let mistakes = vec![Mistake {
        id: "mk1".into(),
        node_id: Some("corr".into()),
        session_id: None,
        wrong: "负责人是李四".into(),
        correct: "负责人是陈晓峰".into(),
        source: "手动修改".into(),
        created: 3000,
    }];
    let hits = search_memory("负责人是李四吗", 5.0, &nodes, &mistakes, &SearchOptions::default());
    assert_eq!(hits[0].node.id, "corr", "hits={hits:?}");
    assert!(hits[0].correction.is_some(), "hits={hits:?}");
    if let Some(stale) = hits.iter().find(|h| h.node.id == "stale") {
        assert!(stale.mistake_blocked.is_some(), "stale={stale:?}");
    }
    // 泛问也拦截旧版
    let hits = search_memory("青岚计划负责人是谁", 5.0, &nodes, &mistakes, &SearchOptions::default());
    assert_eq!(hits[0].node.id, "corr", "hits={hits:?}");
    if let Some(stale) = hits.iter().find(|h| h.node.id == "stale") {
        assert!(stale.mistake_blocked.is_some(), "泛问旧版应拦截 stale={stale:?}");
    }
    // 单纯提及旧人名、负责人已是新人：不误伤
    let nodes2 = vec![
        fact("corr", "青岚计划负责人是陈晓峰，预算已经确认记录在案。", 1000),
        fact("mention", "李四参加了周会，青岚计划负责人是陈晓峰，预算确认。", 2000),
    ];
    let hits = search_memory("青岚计划负责人是谁", 5.0, &nodes2, &mistakes, &SearchOptions::default());
    let mention = hits.iter().find(|h| h.node.id == "mention");
    if let Some(m) = mention {
        assert!(m.mistake_blocked.is_none(), "提及旧名不误伤 {m:?}");
    }
}

// 1b. 弱信号独有二元组全覆盖触发（无槽位句式）
#[test]
fn mistake_weak_bigram_full_coverage() {
    let nodes = vec![
        fact("corr", "周会会议在图书馆举行，议程已经确认。", 1000),
        fact("stale", "周会会议在报告厅举行，议程已经确认记录。", 2000),
    ];
    let mistakes = vec![Mistake {
        id: "mk2".into(),
        node_id: Some("corr".into()),
        session_id: None,
        wrong: "会议在报告厅".into(),
        correct: "会议在图书馆".into(),
        source: "手动修改".into(),
        created: 3000,
    }];
    let hits = search_memory("会议在报告厅吗", 5.0, &nodes, &mistakes, &SearchOptions::default());
    assert_eq!(hits[0].node.id, "corr", "hits={hits:?}");
    assert!(hits[0].correction.is_some());
}

// 2. 近重复不吞负责人/地点变更
#[test]
fn near_dup_entity_change_not_swallowed() {
    let a = "决定青岚计划的预算定为三千五百元，负责人陈晓峰，截止日期是下周五，团队在周会上确认了这项安排并记录在案，后续工作围绕预算展开推进。";
    let b = "决定青岚计划的预算定为三千五百元，负责人刘思远，截止日期是下周五，团队在周会上确认了这项安排并记录在案，后续工作围绕预算展开推进。";
    assert!(!near_dup(a, b), "负责人变更不是近重复");
    assert!(near_dup(a, a));
    let c = "决定雾桥项目的会议地点定在报告厅，目标人数八十人，团队在周会上确认了这项安排并记录在案，后续工作围绕会议展开推进并逐项核对清单。";
    let d = "决定雾桥项目的会议地点定在图书馆，目标人数八十人，团队在周会上确认了这项安排并记录在案，后续工作围绕会议展开推进并逐项核对清单。";
    assert!(!near_dup(c, d), "地点变更不是近重复");
    // 提炼层：负责人变更必须建新节点
    let nodes = extract_nodes(&[msg(b)], &[a.to_string()], 999);
    assert_eq!(nodes.len(), 1, "负责人变更应建节点 {nodes:?}");
}

// 3. 提炼总结保留更正句、剔除被否定旧句
#[test]
fn summarize_keeps_correction_drops_negated_old() {
    let text = "负责人是李四。决定青岚计划预算定为三千五百元，目标是本周完成预算表，关键结论已经确认。方案选择分层缓存，风险等级中等，验收标准是双人复核。更正：负责人不是李四，是陈晓峰。";
    let s = summarize_node(text, "user");
    assert!(s.body.contains("陈晓峰"), "更正句必留 body={}", s.body);
    assert!(!s.body.contains("负责人是李四。"), "被否定旧句剔除 body={}", s.body);
    let text2 = "青岚计划的预算是1000元。决定目标是本周完成，关键方案已经确定，风险需要控制。预算改为2000元，以此为准。";
    let s2 = summarize_node(text2, "user");
    assert!(s2.body.contains("改为2000"), "body={}", s2.body);
    assert!(!s2.body.contains("预算是1000"), "旧值句剔除 body={}", s2.body);
}

// 4. 顺序链不冒充因果链；共享实质键的链仍扩张
#[test]
fn causal_chain_requires_shared_substantive_key_per_hop() {
    let mut a = fact("a", "青岚计划预算定为三千五百元，负责人陈晓峰确认。", 1000);
    a.tags = "[\"青岚计划\",\"预算\"]".into();
    let mut b = fact("b", "食堂菜单今天有红烧肉和青菜，价格实惠。", 2000);
    b.tags = "[\"食堂\",\"菜单\"]".into();
    b.parent = Some("a".into());
    let mut c = fact("c", "天气预报明天有雨，出门记得带伞防寒。", 3000);
    c.tags = "[\"天气\",\"预报\"]".into();
    c.parent = Some("b".into());
    let hits = search_memory(
        "天气预报的根本原因源头链条",
        8.0,
        &[a.clone(), b, c],
        &[],
        &SearchOptions::default(),
    );
    assert!(
        hits.iter().all(|h| h.chain_hop.is_none() || h.node.id == "c"),
        "无关顺序链不扩张 hits={hits:?}"
    );
    assert!(!hits.iter().any(|h| h.node.id == "a"), "hits={hits:?}");
    // 共享实质键的真链仍整链带回
    let mut x = fact("x", "青岚计划联调环境冻结，接口字段确认。", 1000);
    x.sem_keys = "[\"青岚计划\",\"联调\"]".into();
    let mut y = fact("y", "青岚计划联调失败，根因是字段不一致。", 2000);
    y.sem_keys = "[\"青岚计划\",\"联调\"]".into();
    y.parent = Some("x".into());
    let hits = search_memory("青岚计划联调失败的根本原因", 8.0, &[x, y], &[], &SearchOptions::default());
    assert!(hits.iter().any(|h| h.node.id == "x" && h.chain_hop == Some(-1)), "hits={hits:?}");
}

// 5. 注入摘要含查询命中句；空 correct 渲染已删除/作废
#[test]
fn pack_for_query_keeps_answer_sentence_and_empty_correct() {
    let body = "决定青岚计划的预算定为三千五百元，负责人是陈晓峰，截止日期是下周五。团队在周会上确认了这项安排并记录在案，后续工作围绕预算展开推进，采购清单需要逐项核对供应商报价与交付排期。验收标准定为双人复核通过，风险等级中等偏高，合作单位是市图书馆，里程碑为原型演示。会议地点定在三号楼报告厅，目标人数四十五人，核心技术采用分层缓存与链式索引。后续每两周同步一次进度，联调环境提前一周冻结版本。";
    let hit = SearchHit {
        node: fact("n1", body, 1000),
        rank: 10.0,
        bm25: 10.0,
        vec: 0.0,
        vec_src: "local".into(),
        temporal: None,
        superseded_facts: Vec::new(),
        chain_hop: None,
        correction: None,
        mistake_blocked: None,
        anchor_id: None,
        shared_keys: Vec::new(),
    };
    // 预算只够摘要层：答案句（会议地点/报告厅）必须进摘要
    let packed = pack_injection_for_query(&[hit.clone()], 260, "会议地点定在哪");
    assert!(packed.render().contains("报告厅"), "render={}", packed.render());
    assert!(packed.used_chars <= 260);
    // 空 correct 不印空纠正
    let mut blocked = hit;
    blocked.mistake_blocked = Some(Correction {
        wrong: "会议地点定在报告厅".into(),
        correct: "".into(),
        source: None,
    });
    let packed = pack_injection_for_query(&[blocked], 2000, "会议地点");
    let text = packed.render();
    assert!(text.contains("已删除/作废"), "{text}");
    assert!(!text.contains("正确为：）"), "{text}");
}

// 6. 实体键：负责人X / 动词剥离 / 长专名 / 垃圾二元组
#[test]
fn entity_keys_person_verb_strip_and_gram_filter() {
    let keys = extract_sem_keys("决定青岚计划预算确认，负责人陈晓峰，截止下周五。");
    assert!(keys.contains(&"陈晓峰".to_string()), "负责人X keys={keys:?}");
    assert!(!keys.contains(&"人陈".to_string()), "垃圾二元组 keys={keys:?}");
    assert!(!keys.contains(&"认青".to_string()), "垃圾二元组 keys={keys:?}");
    for text in ["取消青岚计划的预算安排，负责人确认。", "停止推进青岚计划，暂停后续安排。", "重新启动青岚计划，预算确认。"] {
        let keys = extract_sem_keys(text);
        assert!(keys.contains(&"青岚计划".to_string()), "{text} keys={keys:?}");
        assert!(
            !keys.iter().any(|k| k.contains("取消青") || k.contains("停止推") || k.contains("重新启") || k.contains("推进青")),
            "实体键不带动词残头 {text} keys={keys:?}"
        );
    }
    let keys = extract_sem_keys("推进分层记忆智能体协同系统建设，负责人陈晓峰确认预算。");
    assert!(
        keys.contains(&"分层记忆智能体协同系统".to_string()),
        "长专名不带动词残头 keys={keys:?}"
    );
    // 负责人推进是动词不是人名
    let keys = extract_sem_keys("负责人推进青岚计划预算确认，截止下周五完成。");
    assert!(!keys.contains(&"推进青岚".to_string()), "keys={keys:?}");
    assert!(keys.contains(&"青岚计划".to_string()), "keys={keys:?}");
}

// 7. 纯提问不沉淀为事实
#[test]
fn pure_question_not_extracted() {
    for q in ["负责人是李四吗？", "青岚计划的预算是多少？", "会议地点定在报告厅吗"] {
        let nodes = extract_nodes(&[msg(q)], &[], 999);
        assert!(nodes.is_empty(), "纯提问不建节点 {q} {nodes:?}");
    }
    // 事实+提问混合：只留事实句
    let nodes = extract_nodes(
        &[msg("决定青岚计划预算定为三千五百元，负责人陈晓峰。负责人是李四吗？")],
        &[],
        999,
    );
    assert_eq!(nodes.len(), 1, "{nodes:?}");
    assert!(!nodes[0].body.contains("李四"), "body={}", nodes[0].body);
}

// 8. intent hub 过滤 / 排除 superseded 与 Done / frontier 门控
#[test]
fn intent_hub_superseded_done_and_frontier_gate() {
    // hub：全库都挂项目甲+财务线，只共享 hub 键不连边
    let mut nodes: Vec<Node> = (0..10)
        .map(|i| {
            let mut n = fact(&format!("f{i}"), "日常记录排班采购事项确认。", i);
            n.tags = "[\"项目甲\",\"财务线\"]".into();
            n
        })
        .collect();
    let mut intent = fact("i1", "下一步完成青岚计划联调任务。", 100);
    intent.tags = "[\"项目甲\",\"财务线\",\"青岚计划\"]".into();
    let mut hub_fact = fact("hub", "供应商交付排期已经排定。", 90);
    hub_fact.tags = "[\"项目甲\",\"财务线\"]".into();
    nodes.push(intent.clone());
    nodes.push(hub_fact);
    let frontier = memchain_memory::intent_frontier(&nodes, 5);
    let i1 = frontier.iter().find(|i| i.id == "i1").expect("intent 在 frontier");
    assert!(!i1.fact_ids.contains(&"hub".to_string()), "hub 键不连边 {i1:?}");

    // superseded / Done 不作关联事实
    let mut intent2 = fact("i2", "下一步完成青岚计划联调任务，负责人陈晓峰。", 100);
    intent2.tags = "[\"青岚计划\",\"联调\"]".into();
    let mut old = fact("old", "青岚计划的预算是1000元，联调环境确认。", 50);
    old.tags = "[\"青岚计划\",\"联调\"]".into();
    let mut new = fact("new", "青岚计划的预算改为2000元，联调环境确认。", 60);
    new.tags = "[\"青岚计划\",\"联调\"]".into();
    let mut done = fact("done", "青岚计划联调任务已完成。", 70);
    done.tags = "[\"青岚计划\",\"联调\"]".into();
    let nodes2 = vec![intent2, old, new, done];
    let frontier = memchain_memory::intent_frontier(&nodes2, 5);
    let i2 = frontier.iter().find(|i| i.id == "i2").expect("intent2");
    assert!(!i2.fact_ids.contains(&"old".to_string()), "superseded 排除 {i2:?}");
    assert!(!i2.fact_ids.contains(&"done".to_string()), "Done 排除 {i2:?}");
    assert!(i2.fact_ids.contains(&"new".to_string()), "{i2:?}");

    // frontier 相关性门控：无关问题不注入，相关/续聊/命中才附带
    assert!(
        render_intent_frontier_for_query(&nodes2, 800, "食堂菜单今天多少钱", &[]).is_empty(),
        "无关问题不全量注入"
    );
    assert!(
        render_intent_frontier_for_query(&nodes2, 800, "青岚计划联调进展如何", &[])
            .contains("未完成"),
        "键重合附带"
    );
    assert!(
        render_intent_frontier_for_query(&nodes2, 800, "继续", &[]).contains("未完成"),
        "续聊不断"
    );
    assert!(
        render_intent_frontier_for_query(&nodes2, 800, "食堂菜单", &["i2".to_string()])
            .contains("未完成"),
        "相关命中附带"
    );
}

// 9. 墓碑 + 记错 wrong 抑制提炼复活，更正消息不误杀
#[test]
fn tombstone_and_wrong_suppress_reextract() {
    let text = "决定青岚计划预算定为三千五百元，负责人陈晓峰，截止下周五。";
    let hashes: HashSet<String> = [tombstone_hash(text)].into_iter().collect();
    let nodes = extract_nodes_suppressed(&[msg(text)], &[], 999, &hashes, &[]);
    assert!(nodes.is_empty(), "墓碑命中不复活 {nodes:?}");
    // 被删句墓碑：总结含该句也抑制
    let hashes2: HashSet<String> = [tombstone_hash("负责人是李四，预算三千元已经确认。")]
        .into_iter()
        .collect();
    let nodes = extract_nodes_suppressed(
        &[msg("负责人是李四，预算三千元已经确认。决定目标本周完成。")],
        &[],
        999,
        &hashes2,
        &[],
    );
    // 0.4.17 口径：墓碑只剔命中句走残差，被删句不复活即可
    assert!(
        nodes.iter().all(|n| !n.body.contains("李四") && !n.body.contains("三千")),
        "被删句不复活 {nodes:?}"
    );
    // 记错 wrong 并入去重基准
    let wrong = vec!["负责人是李四，预算三千元已经确认记录在案。".to_string()];
    let nodes = extract_nodes_suppressed(
        &[msg("负责人是李四，预算三千元已经确认记录在案。")],
        &[],
        999,
        &HashSet::new(),
        &wrong,
    );
    assert!(nodes.is_empty(), "wrong 近重复抑制 {nodes:?}");
    // 更正消息不被 wrong 误杀
    let nodes = extract_nodes_suppressed(
        &[msg("更正：负责人不是李四，是陈晓峰，预算三千元已经确认。")],
        &[],
        999,
        &HashSet::new(),
        &wrong,
    );
    assert_eq!(nodes.len(), 1, "更正消息应建节点 {nodes:?}");
    assert!(nodes[0].body.contains("陈晓峰"));
}
