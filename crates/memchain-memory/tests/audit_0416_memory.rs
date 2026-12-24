//! 0.4.16 记忆审计回归：恢复/改回类更新、多事实节点主体绑定、
//! 「不是X，是Y」更正句式、记错本跨主体误拦。
//!
//! 探针实测缺陷（修复前）：
//! - 「预算恢复为2000元」无属性-值对 → 不入时序冲突组，中间版
//!   3000 永远标 latest 压过最新版，最新版垫底（rank 2.0）。
//! - 「预算是3000元，负责人是陈晓峰」第二对主体被前子句污染为
//!   「岚计划的预算是3000元」→ 与新版负责人组对不上，旧负责人
//!   胜出且不标 superseded。
//! - 「负责人不是陈晓峰，是李娜」抽成 attr=负责人不/值=陈晓峰，
//!   现值李娜无对。
//! - 青岚计划预算记错把白鹭计划同值节点误拦（数字强信号旁路）。

use memchain_memory::*;

fn fact(id: &str, body: &str, created: i64) -> Node {
    let mut n = Node::new(id, body);
    n.session_id = "s1".into();
    n.kind = "TAG 关键点".into();
    n.score = 80.0;
    n.created = created;
    n
}

fn search(q: &str, nodes: &[Node]) -> Vec<SearchHit> {
    search_memory(q, 8.0, nodes, &[], &SearchOptions::default())
}

#[test]
fn restore_to_old_value_supersedes_middle_version() {
    // A→B→A 值恢复：最新版必须 latest 居首，中间版 superseded
    let nodes = vec![
        fact("a1", "青岚计划的预算是2000元。", 1000),
        fact("b", "青岚计划的预算改为3000元。", 2000),
        fact("a2", "青岚计划的预算恢复为2000元，以此为准。", 3000),
    ];
    let hits = search("青岚计划预算是多少", &nodes);
    assert_eq!(hits[0].node.id, "a2", "{hits:?}");
    assert_eq!(hits[0].temporal.as_deref(), Some("latest"));
    let b = hits.iter().find(|h| h.node.id == "b").unwrap();
    assert_eq!(b.temporal.as_deref(), Some("superseded"));
    // 同值旧版 a1 不是旧版（值仍是现值），不标 superseded
    let a1 = hits.iter().find(|h| h.node.id == "a1").unwrap();
    assert_ne!(a1.temporal.as_deref(), Some("superseded"));
}

#[test]
fn restore_verb_forms_extract_pairs() {
    for body in [
        "青岚计划的预算改回2000元。",
        "青岚计划的预算降回2000元。",
        "青岚计划的预算回到2000元。",
        "青岚计划的预算重新定为2000元。",
        "青岚计划的截止日期恢复到下周五。",
        "青岚计划的会议地点改回三号楼报告厅。",
        "青岚计划的负责人换回李娜。",
        "青岚计划负责人改由李娜担任。",
    ] {
        let pairs = doc_entry(&fact("x", body, 1000)).pairs;
        assert!(
            pairs.iter().any(|p| p.subject == "青岚计划"
                && ["预算", "截止日期", "会议地点", "地点", "负责人"].contains(&p.attr.as_str())),
            "{body} -> {pairs:?}"
        );
        assert!(
            !pairs.iter().any(|p| p.attr.contains("重新") || p.value.contains("改由")),
            "attr/value 不许带更新动词残段：{body} -> {pairs:?}"
        );
    }
}

#[test]
fn multi_fact_node_second_pair_binds_real_subject() {
    let n = fact("both", "青岚计划的预算是3000元，负责人是陈晓峰。", 1000);
    let pairs = doc_entry(&n).pairs;
    assert!(pairs.iter().all(|p| p.subject == "青岚计划"), "{pairs:?}");

    // 负责人变更取代多事实节点里的旧负责人；预算问句仍由它答
    let nodes = vec![
        n,
        fact("newlead", "青岚计划的负责人改为李娜。", 2000),
    ];
    let hits = search("青岚计划负责人是谁", &nodes);
    assert_eq!(hits[0].node.id, "newlead", "{hits:?}");
    assert_eq!(hits[0].temporal.as_deref(), Some("latest"));
    let both = hits.iter().find(|h| h.node.id == "both").unwrap();
    assert_eq!(both.temporal.as_deref(), Some("superseded"));
    let hits = search("青岚计划预算是多少", &nodes);
    assert_eq!(hits[0].node.id, "both", "预算未变，多事实节点仍是现值：{hits:?}");
    assert_ne!(hits[0].temporal.as_deref(), Some("superseded"));
}

#[test]
fn not_x_is_y_correction_extracts_current_value() {
    let n = fact("n", "青岚计划的负责人不是陈晓峰，是李娜。预算是3000元。", 1000);
    let pairs = doc_entry(&n).pairs;
    assert!(
        pairs.iter().any(|p| p.attr == "负责人" && p.value == "李娜" && p.subject == "青岚计划"),
        "{pairs:?}"
    );
    assert!(
        !pairs.iter().any(|p| p.value == "陈晓峰" || p.attr.ends_with('不')),
        "否定旧值不许建现值对：{pairs:?}"
    );
    // 后句预算主体是项目不是人名值
    assert!(
        pairs.iter().any(|p| p.attr == "预算" && p.subject == "青岚计划"),
        "{pairs:?}"
    );

    // 更正节点时序取代旧版（预算不是3000，是5000）
    let nodes = vec![
        fact("old", "青岚计划的预算是3000元。", 1000),
        fact("fix", "青岚计划的预算不是3000元，是5000元。", 2000),
    ];
    let hits = search("青岚计划预算是多少", &nodes);
    assert_eq!(hits[0].node.id, "fix", "{hits:?}");
    assert_eq!(hits[0].temporal.as_deref(), Some("latest"));

    // 纯否定不建现值对
    let pairs = doc_entry(&fact("neg", "青岚计划的负责人不是陈晓峰。", 1000)).pairs;
    assert!(!pairs.iter().any(|p| p.value == "陈晓峰"), "{pairs:?}");
}

#[test]
fn mistake_does_not_block_other_subject_same_value() {
    let nodes = vec![
        fact("a", "青岚计划的预算是2000元。", 1000),
        fact("b", "白鹭计划的预算是2000元。", 1000),
        fact("c", "青岚计划的预算是3000元。", 2000),
    ];
    let mistakes = vec![Mistake {
        id: "m1".into(),
        node_id: Some("c".into()),
        session_id: Some("s1".into()),
        wrong: "青岚计划的预算是2000元".into(),
        correct: "青岚计划的预算是3000元".into(),
        source: "user".into(),
        created: 3000,
    }];
    // 问白鹭：同值不同主体不误拦，白鹭节点居首
    let hits = search_memory("白鹭计划预算是多少", 8.0, &nodes, &mistakes, &SearchOptions::default());
    assert_eq!(hits[0].node.id, "b", "{hits:?}");
    let b = hits.iter().find(|h| h.node.id == "b").unwrap();
    assert!(b.mistake_blocked.is_none(), "白鹭同值节点不许误拦：{hits:?}");
    // 问青岚旧说法：仍拦截 a、纠正 c 优先（守卫不误伤本主体）
    let hits = search_memory("青岚计划预算是2000元吗", 8.0, &nodes, &mistakes, &SearchOptions::default());
    assert_eq!(hits[0].node.id, "c", "{hits:?}");
    let a = hits.iter().find(|h| h.node.id == "a").unwrap();
    assert!(a.mistake_blocked.is_some(), "{hits:?}");
}
