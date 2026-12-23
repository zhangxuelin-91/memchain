//! 记忆检索可靠性回归（2026-12-23 深挖审计）：时序取代/记错本/
//! 父子孙共享/提炼去重的真 bug 逐条钉住，防回潮。

use std::collections::{HashMap, HashSet};

use memchain_memory::{
    extract_nodes, near_dup, resolve_scope, search_memory, ExtractMessage, Mistake, Node,
    RemoteVectors, SearchOptions, ShareGroupRef,
};

fn fact(id: &str, body: &str, created: i64) -> Node {
    let mut n = Node::new(id, body);
    n.title = body.chars().take(24).collect();
    n.created = created;
    n
}

fn top_id(q: &str, nodes: &[Node], mistakes: &[Mistake]) -> String {
    search_memory(q, 5.0, nodes, mistakes, &SearchOptions::default())
        .first()
        .map(|h| h.node.id.clone())
        .unwrap_or_default()
}

#[test]
fn temporal_attr_synonym_in_new_node_still_supersedes() {
    // 旧版写「预算」、新版写「经费」：同义词属性须同组判时序，
    // 否则旧版靠词面重复压过新版
    let nodes = vec![
        fact("new", "青岚计划的经费改为2000元，以此为准。", 2000),
        fact(
            "old",
            "青岚计划的预算是1000元。青岚计划预算在周会上反复确认，预算安排已经记录，青岚计划后续围绕预算展开，预算预算预算。",
            1000,
        ),
    ];
    let hits = search_memory(
        "青岚计划的预算现在是多少",
        5.0,
        &nodes,
        &[],
        &SearchOptions::default(),
    );
    assert_eq!(hits[0].node.id, "new", "hits={hits:?}");
    assert_eq!(hits[0].temporal.as_deref(), Some("latest"));
    assert_eq!(hits[1].temporal.as_deref(), Some("superseded"));
}

#[test]
fn temporal_same_timestamp_update_marker_wins_regardless_of_order() {
    // 批量提炼同毫秒：传入顺序不可靠，更新表述定新旧
    let new = fact("new", "青岚计划的预算改为2000元，以此为准。", 5000);
    let old = fact(
        "old",
        "青岚计划的预算是1000元。青岚计划预算反复确认，预算安排记录，青岚计划围绕预算展开预算预算。",
        5000,
    );
    let third = fact("third", "青岚计划的预算是500元。", 1000);
    for nodes in [
        vec![new.clone(), old.clone(), third.clone()],
        vec![old, new, third],
    ] {
        assert_eq!(
            top_id("青岚计划的预算现在是多少", &nodes, &[]),
            "new",
            "同刻新版应胜出"
        );
    }
}

#[test]
fn negated_historical_marker_asks_for_current() {
    let nodes = vec![
        fact("new", "青岚计划的预算改为2000元，以此为准。", 2000),
        fact(
            "old",
            "青岚计划的预算是1000元。青岚计划预算在周会上反复确认，预算安排已经记录，青岚计划后续围绕预算展开，预算预算预算。",
            1000,
        ),
    ];
    assert_eq!(
        top_id("不要原来的数，青岚计划的预算现在是多少", &nodes, &[]),
        "new"
    );
    // 真查历史仍给旧版
    assert_eq!(top_id("青岚计划原来的预算最初是多少", &nodes, &[]), "old");
}

#[test]
fn mistake_numeric_substring_does_not_false_trigger() {
    // 错 2000 / 对 20000：问正确值不许触发纠正、含正确值的
    // 节点不许被拦截（子串 2000⊂20000 曾双向误伤）
    let nodes = vec![
        fact("corr", "决定青岚项目的预算是20000元，负责人推进。", 1000),
        fact(
            "other",
            "青岚项目的预算是20000元，已经确认记录，青岚项目预算安排妥当。",
            2000,
        ),
    ];
    let mk = vec![Mistake {
        id: "m".into(),
        node_id: Some("corr".into()),
        session_id: Some("s".into()),
        wrong: "决定青岚项目的预算是2000元，负责人推进。".into(),
        correct: "决定青岚项目的预算是20000元，负责人推进。".into(),
        source: "手动".into(),
        created: 1,
    }];
    let hits = search_memory(
        "青岚项目预算是20000元吗",
        5.0,
        &nodes,
        &mk,
        &SearchOptions::default(),
    );
    assert!(hits.iter().all(|h| h.correction.is_none()), "hits={hits:?}");
    assert!(
        hits.iter().all(|h| h.mistake_blocked.is_none()),
        "hits={hits:?}"
    );
    // 问错误值仍要纠正优先
    let hits = search_memory(
        "青岚项目预算是2000元吗",
        5.0,
        &nodes,
        &mk,
        &SearchOptions::default(),
    );
    assert_eq!(hits[0].node.id, "corr");
    assert!(hits[0].correction.is_some());
}

#[test]
fn multiple_mistakes_do_not_compound_boost_or_block() {
    let nodes = vec![
        fact("corr", "青岚项目预算是3000元，记录在案。", 1000),
        fact("stale", "青岚项目预算是2000元，记录在案。", 2000),
    ];
    let one = vec![Mistake {
        id: "m1".into(),
        node_id: Some("corr".into()),
        session_id: Some("s".into()),
        wrong: "青岚项目预算是2000元".into(),
        correct: "青岚项目预算是3000元".into(),
        source: "a".into(),
        created: 1,
    }];
    let mut two = one.clone();
    two.push(Mistake {
        id: "m2".into(),
        node_id: Some("corr".into()),
        session_id: Some("s".into()),
        wrong: "青岚项目经费是2000元整".into(),
        correct: "青岚项目经费是3000元整".into(),
        source: "b".into(),
        created: 2,
    });
    let rank_of = |mks: &[Mistake], id: &str| {
        search_memory(
            "青岚项目预算是2000元吗",
            5.0,
            &nodes,
            mks,
            &SearchOptions::default(),
        )
        .iter()
        .find(|h| h.node.id == id)
        .map(|h| h.rank)
        .unwrap()
    };
    assert_eq!(
        rank_of(&one, "corr"),
        rank_of(&two, "corr"),
        "纠正加权不叠加"
    );
    assert_eq!(
        rank_of(&one, "stale"),
        rank_of(&two, "stale"),
        "拦截降权不叠加"
    );
}

#[test]
fn unrelated_mistake_preserves_causal_chain_order() {
    let toks = ["甲子", "乙丑", "丙寅", "丁卯", "戊辰", "己巳"];
    let mut nodes: Vec<Node> = toks
        .iter()
        .enumerate()
        .map(|(i, t)| {
            let mut n = fact(
                &format!("ptr-{i}"),
                &format!("节点代号{t}记录状态数值{}，校验码{t}尾。", (i + 1) * 7),
                (i as i64) * 1000,
            );
            n.kind = "TAG 关键点".into();
            if i > 0 {
                n.parent = Some(format!("ptr-{}", i - 1));
            }
            n
        })
        .collect();
    nodes.push(fact(
        "noise",
        "日常记录：今天讨论了排班和采购事项，后续跟进确认。",
        9999,
    ));
    let mk = vec![Mistake {
        id: "x".into(),
        node_id: Some("noise".into()),
        session_id: None,
        wrong: "排班是8888号方案".into(),
        correct: "排班是9999号方案".into(),
        source: "手动".into(),
        created: 1,
    }];
    let hits = search_memory(
        "丙寅的因果链条全链",
        12.0,
        &nodes,
        &mk,
        &SearchOptions::default(),
    );
    let ids: Vec<&str> = hits.iter().map(|h| h.node.id.as_str()).collect();
    assert_eq!(
        ids[..6],
        ["ptr-0", "ptr-1", "ptr-2", "ptr-3", "ptr-4", "ptr-5"],
        "全链顺序不许被记错本重排打乱 ids={ids:?}"
    );
}

#[test]
fn global_mistake_bound_to_foreign_node_does_not_block() {
    // 无会话归属但绑了别家节点的记错，不许跨会话拦截
    let mut n1 = fact(
        "other-sess",
        "青岚项目预算是2000元，记录在案后续跟进。",
        1000,
    );
    n1.session_id = "other".into();
    let mk = vec![Mistake {
        id: "m".into(),
        node_id: Some("corr-x".into()),
        session_id: None,
        wrong: "青岚项目预算是2000元".into(),
        correct: "青岚项目预算是3000元".into(),
        source: "手动".into(),
        created: 1,
    }];
    let opts = SearchOptions {
        session_ids: Some(HashSet::from(["mine".to_string()])),
        ..SearchOptions::default()
    };
    let hits = search_memory("青岚项目预算多少", 5.0, &[n1], &mk, &opts);
    assert!(
        hits.iter().all(|h| h.mistake_blocked.is_none()),
        "hits={hits:?}"
    );
}

#[test]
fn remote_embedding_paraphrase_recall_not_gated() {
    // 纯改写零词面重合：真远程向量高相似应召回，本地噪声仍拦截
    let nodes = vec![
        fact("sem", "他每天清晨去江边跑步锻炼身体，坚持了三年。", 1000),
        fact("noise", "图书馆周末开放时间是上午九点到下午五点。", 2000),
    ];
    let mut rv = RemoteVectors {
        query: vec![1.0, 0.0],
        nodes: HashMap::new(),
    };
    rv.nodes.insert("sem".into(), vec![0.99, 0.01]);
    rv.nodes.insert("noise".into(), vec![0.05, 0.99]);
    let opts = SearchOptions {
        remote: Some(rv),
        ..SearchOptions::default()
    };
    let hits = search_memory("晨练习惯", 5.0, &nodes, &[], &opts);
    assert_eq!(
        hits.first().map(|h| h.node.id.as_str()),
        Some("sem"),
        "hits={hits:?}"
    );
    assert!(hits.iter().all(|h| h.node.id != "noise"));
}

#[test]
fn near_dup_value_updates_are_not_duplicates() {
    let a = "决定青岚计划的预算定为三千五百元，负责人是陈晓峰，截止日期是下周五，团队在周会上确认了这项安排并记录在案，后续工作围绕预算展开推进。";
    // 中文数字金额更新
    let b = "决定青岚计划的预算定为二千元，负责人是陈晓峰，截止日期是下周五，团队在周会上确认了这项安排并记录在案，后续工作围绕预算展开推进。";
    assert!(!near_dup(a, b), "中文金额更新不许去重");
    // 负责人更换
    let c = "决定青岚计划的预算定为三千五百元，负责人是刘思远，截止日期是下周五，团队在周会上确认了这项安排并记录在案，后续工作围绕预算展开推进。";
    assert!(!near_dup(a, c), "负责人更换不许去重");
    // 日期推迟
    let d = "决定青岚计划的活动安排在下周五举行，负责人是陈晓峰，地点是三号楼报告厅，团队在周会上确认了这项安排并记录在案，后续工作围绕活动展开推进落实。";
    let e = "决定青岚计划的活动安排在下下周五举行，负责人是陈晓峰，地点是三号楼报告厅，团队在周会上确认了这项安排并记录在案，后续工作围绕活动展开推进落实。";
    assert!(!near_dup(d, e), "日期推迟不许去重");
    // 真重复仍去重
    assert!(near_dup(a, a));
    // 提炼层：更新消息必须建新节点
    let made = extract_nodes(
        &[ExtractMessage {
            role: "user".into(),
            text: b.into(),
            created: 2,
        }],
        &[a.to_string()],
        9,
    );
    assert_eq!(made.len(), 1, "更新应建节点 made={made:?}");
    assert!(made[0].body.contains("二千"));
}

#[test]
fn tree_share_snapshot_ghosts_do_not_retain_access() {
    // 建组快照里的会话移出树/被删后不许继续全量互见；
    // 整棵树只认当前子树
    let mut parents: HashMap<String, Option<String>> = HashMap::new();
    parents.insert("p".into(), None);
    parents.insert("c".into(), Some("p".into()));
    parents.insert("moved".into(), None);
    let groups = vec![ShareGroupRef {
        members: vec!["p".into(), "c".into(), "moved".into(), "deleted".into()],
        tree_root: Some("p".into()),
    }];
    let scope = resolve_scope(&parents, &groups, "c", true);
    assert!(scope.full.contains("p") && scope.full.contains("c"));
    assert!(!scope.full.contains("moved"), "移出树的会话不保留共享");
    assert!(!scope.full.contains("deleted"), "已删会话不放行");
    // 祖先已删：孤儿父链不放行
    let mut parents2: HashMap<String, Option<String>> = HashMap::new();
    parents2.insert("c".into(), Some("gone".into()));
    let scope = resolve_scope(&parents2, &[], "c", true);
    assert!(!scope.full.contains("gone"));
    assert!(scope.full.contains("c"));
}
