//! 记忆缺陷审计第二轮回归：待办提炼/多节点/frontier 门控/
//! intent 改述关闭/superseded 主体归一/记错传递闭包/打包保底。
use memchain_memory::{
    derive_intents, extract_nodes, intent_frontier, intent_state_of, pack_injection_for_query,
    render_intent_frontier_for_query, search_memory, ExtractMessage, IntentState, LayerDepth,
    Mistake, Node, SearchHit, SearchOptions,
};

fn fact(id: &str, body: &str, created: i64) -> Node {
    let mut n = Node::new(id, body);
    n.title = body.chars().take(24).collect();
    n.created = created;
    n.score = 70.0;
    n
}
fn msg(text: &str) -> ExtractMessage {
    ExtractMessage { role: "user".into(), text: text.into(), created: 100 }
}

// 1) 待办/短事实提炼不为 0 节点
#[test]
fn todo_short_facts_extracted() {
    for text in [
        "下一步把青岚计划联调表交了。",
        "待办：周五前提交青岚计划验收材料。",
        "青岚计划验收材料待提交，记得带盖章版。",
        "青岚计划联调还没做完，周五截止。",
        "记得周五交青岚计划验收表。",
        "截止周五",       // 极短强信号
        "待办交验收表",   // 极短待办
        "还没交表",       // 极短未完成
    ] {
        let nodes = extract_nodes(&[msg(text)], &[], 999);
        assert!(!nodes.is_empty(), "待办/短事实应建节点：{text}");
        assert_ne!(nodes[0].priority, "P3", "待办不落 P3：{text} {nodes:?}");
    }
    // 纯提问仍不沉淀
    assert!(extract_nodes(&[msg("下一步要做什么？")], &[], 999).is_empty());
    assert!(extract_nodes(&[msg("待办交了吗？")], &[], 999).is_empty());
}

// 1b) derive_intents 显式 Open 不被 P3 丢弃
#[test]
fn derive_intents_open_not_dropped_as_p3() {
    let mut n = fact("i1", "下一步交表。", 100);
    n.kind = "RAG 语义点".into();
    n.score = 10.0;
    let intents = derive_intents(&[n.clone()]);
    assert_eq!(intents.len(), 1, "显式 Open 不丢弃 {intents:?}");
    assert_eq!(intents[0].state, IntentState::Open);
    assert_eq!(intent_frontier(&[n], 5).len(), 1);
}

// 2) 一条消息多强信号句拆多节点；键只来自节点正文
#[test]
fn multi_strong_sentences_split_and_keys_from_body() {
    let text = "决定青岚计划预算定为三千五百元。负责人是陈晓峰，截止下周五。下一步完成联调并提交验收材料。雾桥项目食堂菜单今天有红烧肉和青菜。会议地点定在报告厅，目标人数八十人。不要把密钥写进公开仓库。";
    let nodes = extract_nodes(&[msg(text)], &[], 999);
    assert!(nodes.len() >= 3, "强信号句应拆多节点：{nodes:?}");
    let all: String = nodes.iter().map(|n| n.body.clone()).collect();
    for frag in ["预算定为三千五百元", "负责人是陈晓峰", "下一步完成联调", "会议地点定在报告厅", "不要把密钥"] {
        assert!(all.contains(frag), "事实丢失 {frag}：{all}");
    }
    // 被丢弃的食堂句实体不许进任何节点键（假命中）
    for n in &nodes {
        if !n.body.contains("雾桥") {
            assert!(
                !n.sem_keys.iter().any(|k| k.contains("雾桥")),
                "键来自全文假命中：body={} keys={:?}",
                n.body, n.sem_keys
            );
        }
    }
    // 幂等：重提炼不重复建
    let bodies: Vec<String> = nodes.iter().map(|n| n.body.clone()).collect();
    assert!(extract_nodes(&[msg(text)], &bodies, 999).is_empty(), "重提炼应幂等");
}

// 3) frontier 先过滤相关再截 5；续聊判定收窄
#[test]
fn frontier_filters_before_truncate_and_continuation_narrow() {
    // 6 条无关高优先意图 + 1 条相关低优先：相关条不许被先截 5 挤掉
    let mut nodes: Vec<Node> = (0..6)
        .map(|i| {
            let mut n = fact(&format!("u{i}"), &format!("下一步完成雾桥项目第{i}项联调任务，负责人王五。"), 1000 + i);
            n.kind = "TAG 突破点".into();
            n.score = 95.0;
            n
        })
        .collect();
    let mut rel = fact("rel", "下一步完成青岚计划验收任务，负责人陈晓峰。", 10);
    rel.score = 45.0;
    rel.kind = "RAG 语义点".into();
    nodes.push(rel);
    let out = render_intent_frontier_for_query(&nodes, 2000, "青岚计划验收进展如何", &[]);
    assert!(out.contains("青岚计划验收"), "相关意图被先截5挤掉：{out}");
    assert!(!out.contains("雾桥"), "无关意图不应注入：{out}");
    // 食堂菜单进展不是续聊，不全量注入
    assert!(
        render_intent_frontier_for_query(&nodes, 2000, "食堂菜单进展", &[]).is_empty(),
        "食堂菜单进展不全量注入"
    );
    assert!(
        render_intent_frontier_for_query(&nodes, 2000, "这个食堂菜单怎么样了", &[]).is_empty(),
        "带具体话题的怎么样了不是纯续聊"
    );
    // 纯续聊仍保留
    for q in ["继续", "接着说", "下一步呢", "进展怎么样了", "刚才那个呢"] {
        assert!(
            render_intent_frontier_for_query(&nodes, 2000, q, &[]).contains("未完成"),
            "纯续聊应保留 frontier：{q}"
        );
    }
}

// 4) intent 取消/完成改述关闭 + 问句假设守卫 + 去重
#[test]
fn intent_paraphrase_close_and_hypothesis_guard() {
    let open = fact("o", "下一步完成青岚计划联调任务，负责人陈晓峰。", 100);
    for done_body in [
        "青岚计划联调搞定了，负责人陈晓峰确认。",
        "青岚计划联调已经弄完了。",
        "取消青岚计划联调，不用再排期了。",
        "青岚计划联调不用做了，作废处理。",
    ] {
        let done = fact("d", done_body, 200);
        assert_eq!(intent_state_of(&done), Some(IntentState::Done), "{done_body}");
        assert!(
            intent_frontier(&[open.clone(), done], 5).is_empty(),
            "改述完成/取消应关闭意图：{done_body}"
        );
    }
    // 问句/假设不关意图
    for q in [
        "青岚计划联调要不要取消？",
        "如果取消青岚计划联调会怎样？",
        "青岚计划联调搞定了吗？",
    ] {
        let n = fact("q", q, 200);
        assert_ne!(intent_state_of(&n), Some(IntentState::Done), "问句假设不判 Done：{q}");
        assert_eq!(intent_frontier(&[open.clone(), n], 5).len(), 1, "问句不关闭：{q}");
    }
    // 否定取消不关
    let keep = fact("k", "不要取消青岚计划联调，下一步继续推进。", 200);
    assert_ne!(intent_state_of(&keep), Some(IntentState::Done));
    // 同一任务改述重复只留一条
    let dup = fact("o2", "青岚计划联调待办：下周完成联调任务。", 300);
    let frontier = intent_frontier(&[open, dup], 5);
    assert_eq!(frontier.len(), 1, "改述重复意图去重：{frontier:?}");
    // 混合节点：已提交但验收待确认仍 Open；待确认事项已完成是 Done
    let mixed = fact("mx", "青岚计划材料提交了，验收待确认。", 200);
    assert_eq!(intent_state_of(&mixed), Some(IntentState::Open));
    let settled = fact("st", "青岚计划待确认事项已完成。", 200);
    assert_eq!(intent_state_of(&settled), Some(IntentState::Done));
    // 计划取消是未完成意图，不是已取消
    let planned = fact("pl", "计划取消青岚计划旧排期。", 200);
    assert_eq!(intent_state_of(&planned), Some(IntentState::Open));
}

// 5) superseded：逗号主体 / 别名主体旧版不胜出
#[test]
fn superseded_comma_and_alias_subject() {
    let nodes = vec![
        fact("old", "青岚计划，预算是1000元，负责人陈晓峰确认记录，团队周会同步。", 100),
        fact("new", "青岚计划的预算改为2000元，负责人陈晓峰确认。", 200),
    ];
    let hits = search_memory("青岚计划预算是多少", 5.0, &nodes, &[], &SearchOptions::default());
    assert_eq!(hits[0].node.id, "new", "逗号主体旧版不胜出 hits={hits:?}");
    if let Some(old) = hits.iter().find(|h| h.node.id == "old") {
        assert_eq!(old.temporal.as_deref(), Some("superseded"), "old={old:?}");
    }
    // 别名主体：青岚 vs 青岚计划
    let nodes = vec![
        fact("old", "青岚的预算是1000元，负责人陈晓峰确认记录，团队周会同步推进。", 100),
        fact("new", "青岚计划的预算改为2000元，负责人陈晓峰确认。", 200),
    ];
    let hits = search_memory("青岚计划预算是多少", 5.0, &nodes, &[], &SearchOptions::default());
    assert_eq!(hits[0].node.id, "new", "别名主体旧版不胜出 hits={hits:?}");
    if let Some(old) = hits.iter().find(|h| h.node.id == "old") {
        assert_eq!(old.temporal.as_deref(), Some("superseded"), "old={old:?}");
    }
}

// 10) 记错传递闭包：1000→2000→3000，问 1000 应给 3000
#[test]
fn mistake_transitive_closure() {
    let nodes = vec![
        fact("stale", "青岚计划的预算是1000元，负责人陈晓峰确认记录在案。", 100),
        fact("mid", "青岚计划的预算是2000元，负责人陈晓峰确认记录在案。", 200),
        fact("corr", "青岚计划的预算是3000元，负责人陈晓峰确认记录在案。", 300),
    ];
    let mistakes = vec![
        Mistake {
            id: "m1".into(), node_id: Some("mid".into()), session_id: None,
            wrong: "预算是1000元".into(), correct: "预算是2000元".into(),
            source: "手动修改".into(), created: 400,
        },
        Mistake {
            id: "m2".into(), node_id: Some("corr".into()), session_id: None,
            wrong: "预算是2000元".into(), correct: "预算是3000元".into(),
            source: "手动修改".into(), created: 500,
        },
    ];
    let hits = search_memory("青岚计划预算是1000元吗", 5.0, &nodes, &mistakes, &SearchOptions::default());
    assert_eq!(hits[0].node.id, "corr", "传递闭包给最终纠正 hits={hits:?}");
    let corr = &hits[0];
    assert!(
        corr.correction.as_ref().map_or(false, |c| c.correct.contains("3000")),
        "纠正标注应为最终值 {corr:?}"
    );
    for id in ["stale", "mid"] {
        if let Some(h) = hits.iter().find(|h| h.node.id == id) {
            assert!(h.mistake_blocked.is_some(), "{id} 应拦截 {h:?}");
            assert!(
                h.mistake_blocked.as_ref().map_or(false, |c| c.correct.contains("3000")),
                "{id} 拦截标注应指向最终值 {h:?}"
            );
        }
    }
}

// 11) 注入打包相关性保底：相关命中摘要不被无关 P0 挤掉
#[test]
fn pack_relevance_floor() {
    let long = "团队在周会上确认了安排并记录在案，后续工作围绕清单展开推进，采购需要逐项核对供应商报价与交付排期，验收标准定为双人复核通过。";
    let mut rel = fact("rel", &format!("青岚计划会议地点定在报告厅。{long}"), 100);
    rel.kind = "RAG 语义点".into();
    rel.score = 45.0;
    let mut p0 = fact("p0", &format!("决定雾桥项目预算定为九千元，根因终于找到验证通过。{long}"), 200);
    p0.kind = "TAG 突破点".into();
    p0.score = 95.0;
    let mk = |n: Node, rank: f64| SearchHit {
        node: n, rank, bm25: rank, vec: 0.0, vec_src: "local".into(),
        temporal: None, superseded_facts: Vec::new(), chain_hop: None, correction: None, mistake_blocked: None,
        anchor_id: None, shared_keys: Vec::new(),
    };
    let hits = vec![mk(rel, 10.0), mk(p0, 1.0)];
    // 预算只够一条摘要 + 一条标题
    let packed = pack_injection_for_query(&hits, 130, "青岚计划会议地点定在哪");
    let rel_item = packed.items.iter().find(|i| i.id == "rel").expect("相关命中应入选");
    assert_eq!(rel_item.depth, LayerDepth::Summary, "相关命中摘要保底 {packed:?}");
    assert!(packed.render().contains("报告厅"), "{}", packed.render());
    assert!(packed.used_chars <= 130);
}
