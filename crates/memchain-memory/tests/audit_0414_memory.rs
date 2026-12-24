//! 0.4.14 后记忆审计回归：纠正形 pairs/correction 统一、无主体更新归组、
//! intent 关闭形、提炼短待办/封顶/残差 head、实体键、性能热路径。
use memchain_memory::{
    doc_entry, extract_nodes, extract_sem_keys, intent_frontier, intent_state_of, search_memory,
    ExtractMessage, IntentState, Mistake, Node, SearchOptions,
};
use std::time::Instant;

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
fn search(q: &str, nodes: &[Node]) -> Vec<memchain_memory::SearchHit> {
    search_memory(q, 8.0, nodes, &[], &SearchOptions::default())
}
fn bodies(text: &str) -> String {
    extract_nodes(&[msg(text)], &[], 999)
        .iter()
        .map(|n| n.body.clone())
        .collect::<Vec<_>>()
        .join("|")
}

// 1) 纠正形：改到/调到/推迟到/提前到/换成 进 pairs + correction 统一
#[test]
fn correction_verbs_pairs_and_temporal() {
    for (body, attr, value) in [
        ("青岚计划会议时间改到下午三点，负责人确认。", "会议时间", "下午三点"),
        ("青岚计划的截止日期推迟到下周五，负责人确认。", "截止日期", "下周五"),
        ("青岚计划的截止日期提前到周三，负责人确认。", "截止日期", "周三"),
        ("青岚计划的预算调到2000元，以此为准。", "预算", "2000元"),
        ("青岚计划的负责人换成刘思远，团队确认。", "负责人", "刘思远"),
        ("青岚计划会议地点换成图书馆，参会人员提前到场。", "会议地点", "图书馆"),
    ] {
        let e = doc_entry(&fact("n", body, 100));
        assert!(
            e.pairs.iter().any(|p| p.attr == attr && p.value.starts_with(value)),
            "body={body} pairs={:?}",
            e.pairs
        );
        assert!(
            !e.pairs.iter().any(|p| p.value.starts_with("换成") || p.value.starts_with("改到")),
            "值不许带纠正动词残头 body={body} pairs={:?}",
            e.pairs
        );
    }
    // 时序取代：改到新版胜出、旧版 superseded
    let nodes = vec![
        fact("old", "青岚计划会议时间是下午两点，参会人员提前到场签到确认记录。", 100),
        fact("new", "青岚计划会议时间改到下午三点。", 200),
    ];
    let hits = search("青岚计划会议时间是几点", &nodes);
    assert_eq!(hits[0].node.id, "new", "hits={hits:?}");
    // 推迟到同理
    let nodes = vec![
        fact("old", "青岚计划的截止日期是本周五，负责人陈晓峰确认记录在案。", 100),
        fact("new", "截止日期推迟到下周五。", 200),
    ];
    let hits = search("青岚计划截止日期是什么时候", &nodes);
    assert_eq!(hits[0].node.id, "new", "hits={hits:?}");
}

// 2) 同消息剔旧：旧句与纠正句同条消息，只留新值
#[test]
fn same_message_correction_drops_old_sentence() {
    for text in [
        "青岚计划会议时间是下午两点。会议时间改到下午三点，负责人陈晓峰确认。",
        "青岚计划的截止日期是本周五。截止日期推迟到下周五，负责人确认记录。",
        "青岚计划的负责人是陈晓峰。负责人换成刘思远，团队已经确认记录。",
        "青岚计划的预算是1000元。预算调到2000元，以此为准确认执行。",
    ] {
        let all = bodies(text);
        assert!(!all.is_empty(), "应提炼：{text}");
        for old in ["下午两点", "本周五", "陈晓峰。负责人换成", "1000元"] {
            if text.contains(old) && !old.contains("负责人换成") {
                assert!(!all.contains(old), "旧值不许与纠正同进节点：{text} -> {all}");
            }
        }
    }
    let all = bodies("青岚计划的负责人是陈晓峰。负责人换成刘思远，团队已经确认记录。");
    assert!(all.contains("刘思远"), "{all}");
    assert!(!all.contains("负责人是陈晓峰"), "旧负责人句应剔除 {all}");
}

// 3) 无主体更新归组
#[test]
fn subjectless_update_groups_with_single_subject() {
    // 旧版有主体、新版无主体：同属性只有一个主体时归组取代
    let nodes = vec![
        fact("old", "青岚计划的预算是1000元，负责人陈晓峰确认记录在案，预算安排反复核对。", 100),
        fact("new", "预算改为2000元，以此为准。", 200),
    ];
    let hits = search("青岚计划的预算是多少", &nodes);
    assert_eq!(hits[0].node.id, "new", "无主体更新应胜出 hits={hits:?}");
    if let Some(old) = hits.iter().find(|h| h.node.id == "old") {
        assert_eq!(old.temporal.as_deref(), Some("superseded"), "hits={hits:?}");
    }
    // 双方都无主体：同属性归一组
    let nodes = vec![
        fact("old", "预算是1000元，团队确认记录在案，后续围绕预算展开推进核对。", 100),
        fact("new", "预算改为2000元，以此为准。", 200),
    ];
    let hits = search("预算现在是多少", &nodes);
    assert_eq!(hits[0].node.id, "new", "hits={hits:?}");
    // 多主体同属性时无主体更新不许误取代任一主体
    let nodes = vec![
        fact("both", "青岚计划的预算是1000元，雾桥项目的预算是9000元，团队确认记录。", 100),
        fact("new", "预算改为2000元，以此为准。", 200),
    ];
    let hits = search("雾桥项目的预算是多少", &nodes);
    let both = hits.iter().find(|h| h.node.id == "both").expect("雾桥预算应召回");
    assert_ne!(both.temporal.as_deref(), Some("superseded"),
        "多主体时无主体更新不误取代 hits={hits:?}");
}

// 4) intent 关闭形：已提交/已验收/裸完成/暂停搁置/同 created/计划完成误开
#[test]
fn intent_close_forms() {
    for body in [
        "青岚计划联调已提交，负责人陈晓峰确认。",
        "青岚计划联调已验收，材料归档。",
        "青岚计划联调完成。",
        "青岚计划完成。",
        "青岚计划联调暂停了，负责人确认。",
        "青岚计划联调先搁置，后续再议。",
        "青岚计划联调已搁置。",
    ] {
        let n = fact("d", body, 200);
        assert_eq!(intent_state_of(&n), Some(IntentState::Done), "{body}");
    }
    for body in [
        "青岚计划联调还没提交，材料待补充。",
        "青岚计划联调尚未验收，材料还没提交。",
        "计划完成青岚计划联调任务，负责人陈晓峰。",
        "不要暂停青岚计划联调，下一步继续推进。",
    ] {
        let n = fact("o", body, 200);
        assert_eq!(intent_state_of(&n), Some(IntentState::Open), "{body}");
    }
    // 计划完成时间/按计划完成不是未完成意图的开标记
    let n = fact("x", "青岚计划联调计划完成时间是周五，负责人确认记录。", 200);
    assert_ne!(intent_state_of(&n), Some(IntentState::Open),
        "计划完成时间不误开 {:?}", intent_state_of(&n));
    // 暂停节点关闭旧意图
    let open = fact("o", "下一步完成青岚计划联调任务，负责人陈晓峰。", 100);
    let pause = fact("p", "青岚计划联调暂停了，负责人陈晓峰确认。", 200);
    assert!(intent_frontier(&[open.clone(), pause], 5).is_empty(), "暂停应关闭");
    // 同 created：完成节点在后关闭，意图在后（重开）不关闭
    let done_same = fact("d", "青岚计划联调任务已完成，负责人陈晓峰。", 100);
    assert!(intent_frontier(&[open.clone(), done_same.clone()], 5).is_empty(),
        "同 created 完成在后应关闭");
    assert_eq!(intent_frontier(&[done_same, open], 5).len(), 1,
        "同 created 意图在后是重开，不关闭");
}

// 5) 提炼短待办：交表/需要提交/住在
#[test]
fn extract_short_todo_and_residence() {
    for text in ["明天交表。", "需要提交材料。", "住在济南。", "我住在济南历城。"] {
        let nodes = extract_nodes(&[msg(text)], &[], 999);
        assert!(!nodes.is_empty(), "短待办/住址应建节点：{text}");
    }
    for body in ["明天交表。", "需要提交材料，负责人确认。"] {
        let n = fact("i", body, 100);
        assert_eq!(intent_state_of(&n), Some(IntentState::Open), "{body}");
    }
}

// 6) 封顶丢事实 + 残差 head 误杀
#[test]
fn extract_cap_and_residual_head() {
    // 单消息多事实：封顶不许丢后面的属性值事实
    let text = "青岚计划预算是1000元。雾桥项目预算是2000元。星野工程预算是3000元。澜江课题预算是4000元。云杉方案预算是5000元。海岱计划预算是6000元。泉城项目预算是7000元。明湖工程预算是8000元。华山课题预算是9000元。";
    let all = bodies(text);
    for v in ["1000元", "4000元", "7000元", "9000元"] {
        assert!(all.contains(v), "封顶丢事实 {v} -> {all}");
    }
    // 残差句与总结句同 head（前 20 字模板相同）但尾巴是新事实，不许误杀
    let text = "决定青岚计划预算定为三千五百元，负责人陈晓峰确认记录在案。决定雾桥项目地点定在图书馆，负责人刘思远确认记录在案。决定星野工程人数定为八十人，负责人王怡博确认记录在案。决定青岚计划预算定为三千五百元，负责人陈晓峰确认记录在案，会议时间是下午三点。";
    let all = bodies(text);
    assert!(all.contains("下午三点"), "残差 head 误杀尾巴事实 -> {all}");
}

// 7) 实体键：Latin 专名/课题方案/老师尾巴/4 字名
#[test]
fn entity_keys_latin_topic_teacher_four_char_name() {
    let keys = extract_sem_keys("MemChain项目预算确认，负责人陈晓峰推进联调。");
    assert!(
        keys.iter().any(|k| k.eq_ignore_ascii_case("memchain") || k == "MemChain项目"),
        "Latin 专名应入实体键 keys={keys:?}"
    );
    let keys = extract_sem_keys("推进青岚课题和雾桥方案，预算已经确认记录。");
    assert!(keys.contains(&"青岚课题".to_string()), "课题专名 keys={keys:?}");
    assert!(keys.contains(&"雾桥方案".to_string()), "方案专名 keys={keys:?}");
    for text in [
        "负责人是张林老师，预算已经确认记录在案。",
        "由张林老师负责联调，预算已经确认。",
        "张林老师负责联调，预算已经确认记录。",
    ] {
        let keys = extract_sem_keys(text);
        assert!(keys.contains(&"张林".to_string()), "老师尾巴应剥：{text} keys={keys:?}");
        assert!(!keys.contains(&"张林老师".to_string()), "{text} keys={keys:?}");
    }
    for text in [
        "欧阳晓峰负责联调，预算已经确认记录。",
        "由欧阳晓峰负责联调，预算已经确认。",
        "负责人是欧阳晓峰，预算已经确认记录。",
    ] {
        let keys = extract_sem_keys(text);
        assert!(keys.contains(&"欧阳晓峰".to_string()), "4字名：{text} keys={keys:?}");
    }
    // pairs 槽位同口径
    let e = doc_entry(&fact("n", "青岚计划的负责人是张林老师，团队确认。", 100));
    assert!(e.pairs.iter().any(|p| p.attr == "负责人" && p.value == "张林"),
        "pairs={:?}", e.pairs);
    let e = doc_entry(&fact("n", "欧阳晓峰担任负责人，青岚计划预算确认。", 100));
    assert!(e.pairs.iter().any(|p| p.attr == "负责人" && p.value == "欧阳晓峰"),
        "pairs={:?}", e.pairs);
}

// 8) 性能热路径：MMR 大 pool / frontier 大集合 / 记错多条，正确且不卡
#[test]
fn perf_hot_paths_stay_bounded() {
    // MMR：3000 条同类命中 limit=12
    let mut nodes: Vec<Node> = (0..3000)
        .map(|i| {
            fact(
                &format!("n{i}"),
                &format!("青岚计划预算确认记录第{i}条，负责人推进联调验收材料汇总审核排期。"),
                i as i64,
            )
        })
        .collect();
    nodes.push(fact("best", "青岚计划的预算是三千五百元，负责人陈晓峰确认。", 9999));
    let t = Instant::now();
    let hits = search_memory("青岚计划预算多少", 12.0, &nodes, &[], &SearchOptions::default());
    assert_eq!(hits.len(), 12);
    assert!(t.elapsed().as_secs() < 6, "MMR 大 pool 耗时 {:?}", t.elapsed());

    // frontier：大量 Open + Done 混合
    let mut nodes: Vec<Node> = Vec::new();
    for i in 0..800 {
        nodes.push(fact(&format!("o{i}"),
            &format!("下一步完成项目{i}联调任务，负责人陈晓峰。"), 100 + i as i64));
        nodes.push(fact(&format!("d{i}"),
            &format!("项目{i}验收任务已完成，负责人刘思远。"), 2000 + i as i64));
    }
    let t = Instant::now();
    let frontier = intent_frontier(&nodes, 5);
    assert_eq!(frontier.len(), 5);
    assert!(t.elapsed().as_secs() < 6, "frontier 耗时 {:?}", t.elapsed());

    // 记错：多条记错 × 大结果集
    let nodes: Vec<Node> = (0..1500)
        .map(|i| fact(&format!("m{i}"),
            &format!("青岚计划预算记录第{i}条，金额{}元，负责人确认。", 1000 + i), i as i64))
        .collect();
    let mistakes: Vec<Mistake> = (0..40)
        .map(|i| Mistake {
            id: format!("mk{i}"),
            node_id: Some("m0".into()),
            session_id: None,
            wrong: format!("青岚计划预算是{}元，负责人确认。", 5000 + i),
            correct: "青岚计划预算是3000元，负责人确认。".into(),
            source: "手动".into(),
            created: 5000 + i as i64,
        })
        .collect();
    let t = Instant::now();
    let hits = search_memory("青岚计划预算是5000元吗", 8.0, &nodes, &mistakes,
        &SearchOptions::default());
    assert!(!hits.is_empty());
    assert!(t.elapsed().as_secs() < 6, "记错耗时 {:?}", t.elapsed());
}

// 9) 边界守卫：关闭形不误关、Latin 不误报、问句不沉淀
#[test]
fn close_forms_and_entity_guards() {
    for (body, want) in [
        ("下一步完成青岚计划联调任务。", Some(IntentState::Open)),
        ("青岚计划材料已提交，下一步完成验收任务。", Some(IntentState::Open)),
        ("青岚计划联调完成时间是周五，负责人确认。", None),
        ("青岚计划联调还没完成，材料待补充。", Some(IntentState::Open)),
    ] {
        assert_eq!(intent_state_of(&fact("n", body, 100)), want, "{body}");
    }
    let keys = extract_sem_keys("The budget is confirmed, 使用Tauri框架开发桌面端。");
    assert!(keys.iter().any(|k| k == "Tauri"), "keys={keys:?}");
    assert!(!keys.iter().any(|k| k.eq_ignore_ascii_case("the")), "keys={keys:?}");
    assert!(extract_nodes(&[msg("你住在哪里？")], &[], 999).is_empty(),
        "纯提问不沉淀住址");
    assert!(extract_nodes(&[msg("明天需要交表吗？")], &[], 999).is_empty(),
        "纯提问不沉淀待办");
}
