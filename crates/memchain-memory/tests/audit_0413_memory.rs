//! 0.4.13 记忆缺陷回归：主体就近绑定/问句草案假设不取代/
//! near_dup 极性/intent 对象区分与词表/值规范化/续聊指代/
//! 提炼残差属性值句。chat/多智能体缺 sessionId fail-closed
//! 在 memchain-core routes 接线层（控制台全局保留）。
use memchain_memory::{
    doc_entry, expand_continuation_query, extract_nodes, intent_frontier, intent_state_of,
    near_dup, search_memory, ExtractMessage, HistoryTurn, IntentState, Node, SearchOptions,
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
fn search(q: &str, nodes: &[Node]) -> Vec<memchain_memory::SearchHit> {
    search_memory(q, 8.0, nodes, &[], &SearchOptions::default())
}

// 1) 属性-值主体按命中位置就近绑定（两主体同属性）
#[test]
fn subject_bound_by_hit_position_two_subjects_same_attr() {
    let n = fact(
        "both",
        "青岚计划的预算是1000元，雾桥项目的预算是2000元，团队确认记录。",
        100,
    );
    let e = doc_entry(&n);
    assert!(
        e.pairs.iter().any(|p| p.subject == "青岚计划" && p.attr == "预算"
            && p.value.starts_with("1000")),
        "pairs={:?}", e.pairs
    );
    assert!(
        e.pairs.iter().any(|p| p.subject == "雾桥项目" && p.attr == "预算"
            && p.value.starts_with("2000")),
        "第二主体错绑第一主体 pairs={:?}", e.pairs
    );
    assert!(
        !e.pairs.iter().any(|p| p.subject == "青岚计划" && p.value.starts_with("2000")),
        "雾桥的值不许挂青岚 pairs={:?}", e.pairs
    );
    // 关于X，预算… 两处同样就近
    let n2 = fact(
        "both2",
        "关于青岚计划，预算是1000元。关于雾桥项目，预算是2000元。",
        100,
    );
    let e2 = doc_entry(&n2);
    assert!(
        e2.pairs.iter().any(|p| p.subject == "雾桥项目" && p.value.starts_with("2000")),
        "关于句式第二主体 pairs={:?}", e2.pairs
    );
    // 负责人槽位两主体
    let n3 = fact(
        "both3",
        "青岚计划的负责人是陈晓峰，雾桥项目的负责人是刘思远。",
        100,
    );
    let e3 = doc_entry(&n3);
    assert!(
        e3.pairs.iter().any(|p| p.subject == "雾桥项目" && p.value == "刘思远"),
        "负责人第二主体 pairs={:?}", e3.pairs
    );
    // 时序不跨主体：青岚预算更新不取代雾桥预算所在节点所问属性
    let nodes = vec![
        fact("both", "青岚计划的预算是1000元，雾桥项目的预算是2000元，团队确认记录。", 100),
        fact("new", "青岚计划的预算改为3000元，以此为准。", 200),
    ];
    let hits = search("雾桥项目的预算是多少", &nodes);
    let both = hits.iter().find(|h| h.node.id == "both").expect("雾桥预算应召回");
    assert_ne!(both.temporal.as_deref(), Some("superseded"),
        "所问雾桥预算是现值，不整节点 superseded hits={hits:?}");
    let hits = search("青岚计划的预算是多少", &nodes);
    assert_eq!(hits[0].node.id, "new", "青岚新版胜出 hits={hits:?}");
}

// 2) 问句/草案/假设不时序取代已确认；假设不提炼成事实
#[test]
fn tentative_does_not_supersede_confirmed() {
    for tentative_body in [
        "青岚计划的预算是2000元吗？团队还在讨论确认中。",
        "草案里青岚计划的预算是2000元，尚未确认通过。",
        "如果青岚计划的预算改为2000元，后续采购要重新排期安排。",
        "青岚计划的预算暂定为2000元，待确认后再正式公布执行。",
    ] {
        let nodes = vec![
            fact("confirmed", "青岚计划的预算是1000元，负责人陈晓峰确认记录在案。", 100),
            fact("tentative", tentative_body, 200),
        ];
        let hits = search("青岚计划的预算是多少", &nodes);
        assert_eq!(hits[0].node.id, "confirmed",
            "未确认表述不许取代已确认：{tentative_body} hits={hits:?}");
        let confirmed = hits.iter().find(|h| h.node.id == "confirmed").unwrap();
        assert_ne!(confirmed.temporal.as_deref(), Some("superseded"),
            "已确认不标 superseded：{tentative_body}");
    }
    // 明问草案时草案值可胜出
    let nodes = vec![
        fact("confirmed", "青岚计划的预算是1000元，负责人陈晓峰确认记录在案。", 100),
        fact("draft", "草案里青岚计划的预算是2000元，尚未确认通过。", 200),
    ];
    let hits = search("青岚计划草案的预算是多少", &nodes);
    assert_eq!(hits[0].node.id, "draft", "明问草案应给草案 hits={hits:?}");
    // 假设不提炼成事实；假设+事实混合只留事实
    assert!(extract_nodes(
        &[msg("如果青岚计划的预算改为2000元，就把采购清单重新排一遍。")],
        &[], 999,
    ).is_empty(), "假设句不建事实节点");
    let nodes = extract_nodes(
        &[msg("如果预算不够就削减采购。青岚计划的预算是1000元，负责人陈晓峰确认。")],
        &[], 999,
    );
    assert!(!nodes.is_empty(), "混合句事实应提炼 {nodes:?}");
    assert!(nodes.iter().all(|n| !n.body.contains("如果")),
        "假设句不进节点正文 {nodes:?}");
    assert!(nodes.iter().any(|n| n.body.contains("1000元")), "{nodes:?}");
}

// 3) near_dup 极性签名 + 更正句强信号（不采用/不在X在Y）
#[test]
fn near_dup_polarity_and_correction_strong_signal() {
    // 只翻极性不是近重复
    assert!(!near_dup(
        "团队决定采用青岚方案推进联调工作，负责人陈晓峰确认记录在案。",
        "团队决定不采用青岚方案推进联调工作，负责人陈晓峰确认记录在案。",
    ));
    assert!(!near_dup(
        "青岚计划会议地点定在报告厅，参会人员提前十分钟到场签到确认。",
        "青岚计划会议不在报告厅，在图书馆，参会人员提前十分钟到场签到确认。",
    ));
    assert!(!near_dup(
        "青岚计划联调任务已经完成，验收材料整理归档并同步给全体成员。",
        "青岚计划联调任务未完成，验收材料整理归档并同步给全体成员。",
    ));
    // 同极性改述仍是近重复
    assert!(near_dup(
        "团队决定不采用青岚方案推进联调工作，负责人陈晓峰确认记录在案。",
        "团队决定不采用青岚方案推进联调工作，负责人陈晓峰确认记录在案",
    ));
    // 更正句提炼：不采用/不在X在Y 是强信号，残差不丢
    let nodes = extract_nodes(
        &[msg("周会讨论了排期和分工安排。决定不采用旧排期方案，改用新方案推进联调。会议不在报告厅，在图书馆举行。")],
        &[], 999,
    );
    let all: String = nodes.iter().map(|n| n.body.clone()).collect();
    assert!(all.contains("不采用旧排期方案"), "不采用更正句应提炼 {nodes:?}");
    assert!(all.contains("不在报告厅"), "不在X在Y更正句应提炼 {nodes:?}");
    // 地点更正时序取代旧地点
    let nodes = vec![
        fact("old", "青岚计划会议地点定在报告厅，参会人员提前到场。", 100),
        fact("new", "青岚计划会议不在报告厅，在图书馆，参会人员提前到场。", 200),
    ];
    let hits = search("青岚计划会议地点在哪", &nodes);
    assert_eq!(hits[0].node.id, "new", "地点更正胜出 hits={hits:?}");
}

// 5) intent 去重签名加对象区分词
#[test]
fn intent_dedup_distinguishes_objects() {
    let a = fact("a", "下一步完成青岚计划联调接口任务，负责人陈晓峰。", 100);
    let b = fact("b", "下一步完成青岚计划联调数据任务，负责人陈晓峰。", 200);
    let frontier = intent_frontier(&[a.clone(), b], 5);
    assert_eq!(frontier.len(), 2,
        "同实体同动作不同对象是两件工作，不误并 {frontier:?}");
    // 同对象改述仍去重
    let c = fact("c", "青岚计划联调接口待办：下周完成联调接口任务。", 300);
    let frontier = intent_frontier(&[a, c], 5);
    assert_eq!(frontier.len(), 1, "同对象改述去重 {frontier:?}");
    // 字母编号区分
    let x = fact("x", "下一步完成青岚计划联调接口A任务。", 100);
    let y = fact("y", "下一步完成青岚计划联调接口B任务。", 200);
    assert_eq!(intent_frontier(&[x, y], 5).len(), 2, "接口A/B 不误并");
}

// 6) intent 词表补不要做了/没完成/尚未/做完啦/验收过了 + 要做否定守卫
#[test]
fn intent_vocab_and_negation_guard() {
    let open = fact("o", "下一步完成青岚计划联调任务，负责人陈晓峰。", 100);
    for done_body in [
        "青岚计划联调不要做了，负责人陈晓峰确认。",
        "青岚计划联调不做了。",
        "青岚计划联调做完啦，负责人陈晓峰确认。",
        "青岚计划联调验收过了。",
        "青岚计划联调搞定啦。",
    ] {
        let done = fact("d", done_body, 200);
        assert_eq!(intent_state_of(&done), Some(IntentState::Done), "{done_body}");
        assert!(intent_frontier(&[open.clone(), done], 5).is_empty(),
            "应关闭意图：{done_body}");
    }
    for open_body in [
        "青岚计划联调没完成，还差接口对接。",
        "青岚计划联调尚未完成，验收材料还没提交。",
        "青岚计划联调还没做完，周五截止。",
        "青岚计划验收尚未通过，材料待补充。",
        "青岚计划联调还没验收通过。",
    ] {
        let n = fact("n", open_body, 200);
        assert_eq!(intent_state_of(&n), Some(IntentState::Open),
            "未完成改述应 Open：{open_body}");
    }
    // 要做否定守卫：不要做/不用做/要不要做不是未完成意图
    for body in [
        "青岚计划联调不要做这个了。",
        "青岚计划联调不用做了。",
        "青岚计划联调要不要做？",
        "青岚计划联调不需要完成旧表了。",
    ] {
        let n = fact("n", body, 200);
        assert_ne!(intent_state_of(&n), Some(IntentState::Open),
            "否定要做不判 Open：{body} -> {:?}", intent_state_of(&n));
    }
    // 正常要做仍 Open
    let n = fact("n", "青岚计划联调要做接口对接。", 200);
    assert_eq!(intent_state_of(&n), Some(IntentState::Open));
}

// 7) 值规范化同值不 superseded（用途尾巴/中文数字/量级写法）
#[test]
fn canon_value_same_value_not_superseded() {
    for (old_body, new_body) in [
        ("青岚计划的预算是1000元，负责人陈晓峰确认记录在案。",
         "青岚计划的预算是1000元用于采购，负责人陈晓峰确认记录在案。"),
        ("青岚计划的预算是一千元，负责人陈晓峰确认记录在案。",
         "青岚计划的预算是1000元，负责人陈晓峰确认记录在案。"),
        ("青岚计划的预算是三千五百元，负责人陈晓峰确认记录在案。",
         "青岚计划的预算是3500元，负责人陈晓峰确认记录在案。"),
        ("青岚计划的预算是1千元，负责人陈晓峰确认记录在案。",
         "青岚计划的预算是1000块，负责人陈晓峰确认记录在案。"),
        ("青岚计划的目标人数是八十人，负责人陈晓峰确认记录在案。",
         "青岚计划的目标人数是80人，负责人陈晓峰确认记录在案。"),
    ] {
        let nodes = vec![fact("old", old_body, 100), fact("new", new_body, 200)];
        let hits = search("青岚计划的预算是多少", &nodes);
        for h in &hits {
            assert_ne!(h.temporal.as_deref(), Some("superseded"),
                "同值异写不 superseded：{old_body} vs {new_body} hits={hits:?}");
        }
    }
    // 真不同值仍 superseded
    let nodes = vec![
        fact("old", "青岚计划的预算是一千元，负责人陈晓峰确认记录在案。", 100),
        fact("new", "青岚计划的预算改为2000元，以此为准。", 200),
    ];
    let hits = search("青岚计划的预算是多少", &nodes);
    assert_eq!(hits[0].node.id, "new");
    if let Some(old) = hits.iter().find(|h| h.node.id == "old") {
        assert_eq!(old.temporal.as_deref(), Some("superseded"));
    }
}

// 8) 续聊指代查询拼最近轮次/锚点
#[test]
fn continuation_query_expands_with_recent_anchor() {
    let recent = vec![
        HistoryTurn { role: "user".into(), text: "青岚计划的预算定下来了吗？".into() },
        HistoryTurn { role: "assistant".into(), text: "青岚计划预算已确认，负责人陈晓峰。".into() },
    ];
    for q in ["那个预算呢？", "它负责人是谁？", "预算呢？", "继续"] {
        let expanded = expand_continuation_query(q, &recent);
        assert!(expanded.contains("青岚计划"),
            "续聊查询应拼锚点：{q} -> {expanded}");
    }
    // 非续聊/已带实体不拼
    assert_eq!(
        expand_continuation_query("雾桥项目的预算是多少", &recent),
        "雾桥项目的预算是多少"
    );
    assert_eq!(
        expand_continuation_query("青岚计划预算呢", &recent),
        "青岚计划预算呢"
    );
    // 扩展后真能召回
    let nodes = vec![
        fact("qinglan", "青岚计划的预算是1000元，负责人陈晓峰确认。", 100),
        fact("wuqiao", "雾桥项目的预算是9000元，负责人刘思远确认。", 200),
    ];
    let expanded = expand_continuation_query("那个预算呢？", &recent);
    let hits = search(&expanded, &nodes);
    assert_eq!(hits[0].node.id, "qinglan", "扩展查询召回锚点事实 hits={hits:?}");
}

// 9) 提炼残差收属性值句 + 过敏/时间点强信号
#[test]
fn extract_residual_attr_value_allergy_timepoint() {
    // 长消息：总结 Top3 之外的属性值/过敏/时间点句进残差
    let text = "决定青岚计划预算定为三千五百元，负责人陈晓峰。下一步完成联调并提交验收材料。不要把密钥写进公开仓库。会议时间是下午三点。陈晓峰对花生过敏，聚餐要避开。雾桥项目的会议地点定在图书馆。";
    let nodes = extract_nodes(&[msg(text)], &[], 999);
    let all: String = nodes.iter().map(|n| n.body.clone()).collect();
    assert!(all.contains("下午三点"), "时间点句不丢 {nodes:?}");
    assert!(all.contains("花生过敏"), "过敏句不丢 {nodes:?}");
    assert!(all.contains("会议地点定在图书馆"), "属性值句不丢 {nodes:?}");
    // 单独过敏/时间点短句也沉淀
    for t in ["陈晓峰对花生过敏。", "会议改到下午三点半。", "集合时间是上午九点。"] {
        let nodes = extract_nodes(&[msg(t)], &[], 999);
        assert!(!nodes.is_empty(), "强信号短句应建节点：{t}");
    }
    // 一点也不/有点不是时间点，不靠它建节点
    let nodes = extract_nodes(&[msg("今天有点累，一点也不想动。")], &[], 999);
    assert!(nodes.is_empty(), "非时间点不误建 {nodes:?}");
}
