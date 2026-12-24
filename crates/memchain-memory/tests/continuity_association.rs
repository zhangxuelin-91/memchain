//! 记忆延续/关联/节点命中可靠性（0.4.8 后，参照 nvwabase
//! fact-intent 图与 Zep/Graphiti 双时态失效、Mem0/Generative
//! Agents 融合分）：探针实测的真缺口逐条钉住，防回潮。
//! - 枢纽键（过半节点都挂的项目名等）只证明同类事，不作图邻居边
//! - 二跳关联（预算→采购清单→供应商报价）衰减带回
//! - 父/子链直连 + 1 个实质键即带回上下文；无实质键的邻时噪声不带
//! - 已被取代旧版：泛问也标注降权、无「的」句式也判时序、
//!   不作图邻居回流；查历史时旧版仍是所求
//! - 结果与传入序无关（同分/同正文重复确定性定序）
//! - 完成节点不误关同项目另一件未完成工作；frontier 同题去重
//! - 新近度绝对半衰期，异常时间戳未命中节点不压平全体

use memchain_memory::{intent_frontier, search_memory, Node, SearchOptions};

fn fact(id: &str, body: &str, created: i64, tags: &str) -> Node {
    let mut n = Node::new(id, body);
    n.title = body.chars().take(24).collect();
    n.created = created;
    n.tags = tags.into();
    n.score = 60.0;
    n
}

fn ids(q: &str, nodes: &[Node], limit: f64) -> Vec<String> {
    search_memory(q, limit, nodes, &[], &SearchOptions::default())
        .iter()
        .map(|h| h.node.id.clone())
        .collect()
}

#[test]
fn hub_keys_do_not_recall_unrelated_neighbors() {
    // 全库都挂「青岚计划+财务线」：共享枢纽键的食堂菜单不是关联事实
    let mut nodes = vec![fact(
        "anchor",
        "青岚计划预算定为3500元，负责人陈晓峰确认。",
        1000,
        "[\"青岚计划\",\"财务线\"]",
    )];
    for i in 0..20 {
        nodes.push(fact(
            &format!("hub{i}"),
            &format!("青岚计划财务线食堂菜单第{i}周安排，菜品轮换记录。"),
            2000 + i,
            "[\"青岚计划\",\"财务线\"]",
        ));
    }
    nodes.push(fact(
        "direct2",
        "青岚计划预算执行按月公示，超支走审批。",
        3000,
        "[\"青岚计划\",\"预算\"]",
    ));
    let hits = search_memory(
        "青岚计划预算多少",
        5.0,
        &nodes,
        &[],
        &SearchOptions::default(),
    );
    assert!(
        hits.iter().all(|h| h.vec_src != "graph-neighbor"),
        "枢纽键误召回邻居 hits={hits:?}"
    );
    // 稀有实质键共享仍召回（小语料不误伤）
    let nodes = vec![
        fact(
            "a",
            "青岚计划预算定为3500元，负责人陈晓峰。",
            1000,
            "[\"青岚计划\",\"财务线\"]",
        ),
        fact(
            "nb",
            "供应商交付排期与验收节点已经排定。",
            2000,
            "[\"青岚计划\",\"财务线\"]",
        ),
        fact("x", "图书馆周末开放时间上午九点。", 3000, "[\"图书馆\"]"),
    ];
    assert!(ids("青岚计划预算多少", &nodes, 8.0).contains(&"nb".to_string()));
}

#[test]
fn two_hop_association_recalled_with_decay() {
    let nodes = vec![
        fact(
            "a",
            "青岚计划预算定为3500元，负责人陈晓峰。",
            1000,
            "[\"青岚计划\",\"财务线\"]",
        ),
        fact(
            "b",
            "采购清单逐项核对，金额汇总后提交审批。",
            2000,
            "[\"青岚计划\",\"财务线\",\"采购清单\",\"供应商\"]",
        ),
        fact(
            "c",
            "供应商报价有效期三十天，交付排期已确认。",
            3000,
            "[\"采购清单\",\"供应商\"]",
        ),
        fact(
            "noise",
            "图书馆周末开放时间上午九点。",
            4000,
            "[\"图书馆\",\"开放\"]",
        ),
    ];
    let hits = search_memory(
        "青岚计划预算多少",
        8.0,
        &nodes,
        &[],
        &SearchOptions::default(),
    );
    let c = hits
        .iter()
        .find(|h| h.node.id == "c")
        .expect("二跳关联应召回");
    assert_eq!(c.vec_src, "graph-neighbor");
    assert_eq!(c.anchor_id.as_deref(), Some("b"), "解释链指向中间点");
    assert!(c.shared_keys.iter().any(|k| k == "采购清单"), "{c:?}");
    assert!(c.rank < hits[0].rank * 0.5, "二跳衰减封顶 c={c:?}");
}

#[test]
fn parent_child_edge_recalls_context_with_one_substantive_key() {
    let mut child = fact(
        "child",
        "青岚计划验收标准改为双人复核通过，记录在案。",
        2000,
        "[\"青岚计划\"]",
    );
    child.parent = Some("parent".into());
    let nodes = vec![
        fact(
            "parent",
            "青岚计划预算定为3500元，负责人陈晓峰。",
            1000,
            "[\"青岚计划\"]",
        ),
        child,
    ];
    // 查父带子、查子带父（上下文延续）
    assert!(ids("青岚计划预算多少", &nodes, 8.0).contains(&"child".to_string()));
    assert!(ids("青岚计划验收标准是什么", &nodes, 8.0).contains(&"parent".to_string()));

    // 父子相邻但无实质键共享（同批提炼的邻时噪声）不带回
    let mut stranger = fact(
        "stranger",
        "食堂菜单本周轮换，菜品记录。",
        2000,
        "[\"食堂\"]",
    );
    stranger.parent = Some("parent".into());
    let nodes = vec![
        fact(
            "parent",
            "青岚计划预算定为3500元，负责人陈晓峰。",
            1000,
            "[\"青岚计划\"]",
        ),
        stranger,
    ];
    assert!(!ids("青岚计划预算多少", &nodes, 8.0).contains(&"stranger".to_string()));
}

#[test]
fn superseded_marked_on_general_query_and_no_de_phrasing() {
    // 无「的」句式 + 泛问（不问预算属性）：旧版标注失效、新版在前
    let nodes = vec![
        fact(
            "new",
            "青岚计划预算改为2000元，以此为准。",
            3000,
            "[\"青岚计划\",\"财务线\"]",
        ),
        fact(
            "old",
            "青岚计划预算是1000元。",
            1000,
            "[\"青岚计划\",\"财务线\"]",
        ),
        fact(
            "anchor2",
            "青岚计划财务线周会纪要，讨论排期安排。",
            2000,
            "[\"青岚计划\",\"财务线\"]",
        ),
    ];
    let hits = search_memory(
        "青岚计划财务线周会",
        8.0,
        &nodes,
        &[],
        &SearchOptions::default(),
    );
    let pos = |id: &str| hits.iter().position(|h| h.node.id == id).unwrap();
    assert!(pos("new") < pos("old"), "新版应在旧版前 hits={hits:?}");
    assert_eq!(
        hits[pos("old")].temporal.as_deref(),
        Some("superseded"),
        "旧版须标注失效"
    );
    // 直接问属性同样判时序（无「的」句式）
    let hits = search_memory(
        "青岚计划预算现在是多少",
        8.0,
        &nodes,
        &[],
        &SearchOptions::default(),
    );
    assert_eq!(hits[0].node.id, "new", "hits={hits:?}");
    // 查历史：旧版是所求，不被失效降权压下去
    let hits = search_memory(
        "青岚计划原来的预算最初是多少",
        8.0,
        &nodes,
        &[],
        &SearchOptions::default(),
    );
    assert_eq!(hits[0].node.id, "old", "hits={hits:?}");
}

#[test]
fn superseded_not_recalled_as_graph_neighbor() {
    // 旧版与锚点共享稀有键、词面不命中查询：不许靠关联回流，
    // 新版可以作邻居带回
    let nodes = vec![
        fact(
            "anchor",
            "周会纪要讨论排期安排，纪要已同步。",
            2000,
            "[\"青岚计划\",\"财务线\"]",
        ),
        fact(
            "new",
            "青岚计划预算改为2000元，以此为准。",
            3000,
            "[\"青岚计划\",\"财务线\"]",
        ),
        fact(
            "old",
            "青岚计划预算是1000元。",
            1000,
            "[\"青岚计划\",\"财务线\"]",
        ),
    ];
    let got = ids("周会纪要排期", &nodes, 8.0);
    assert!(got.contains(&"new".to_string()), "got={got:?}");
    assert!(
        !got.contains(&"old".to_string()),
        "旧版靠邻居回流 got={got:?}"
    );
}

#[test]
fn results_independent_of_input_order() {
    let nodes = vec![
        fact(
            "x2",
            "雾桥项目会议地点定在报告厅，目标人数八十人。",
            1000,
            "[]",
        ),
        fact(
            "x1",
            "雾桥项目会议地点定在报告厅，目标人数八十人。",
            1000,
            "[]",
        ),
        fact(
            "y",
            "雾桥项目会议地点在报告厅，参会名单已确认。",
            2000,
            "[]",
        ),
        fact("z", "雾桥项目会议安排在周三，地点待确认通知。", 3000, "[]"),
    ];
    let forward = ids("雾桥项目会议地点", &nodes, 8.0);
    let mut reversed = nodes.clone();
    reversed.reverse();
    assert_eq!(forward, ids("雾桥项目会议地点", &reversed, 8.0));
    // 同正文重复保留确定的一份（同分同刻取 id 小者）
    assert!(forward.contains(&"x1".to_string()) && !forward.contains(&"x2".to_string()));
}

#[test]
fn done_node_does_not_close_different_open_work() {
    let mut open = fact(
        "open",
        "下一步完成青岚计划验收任务，负责人陈晓峰。",
        1000,
        "[\"青岚计划\",\"财务线\"]",
    );
    open.sem_keys = "[\"联调\"]".into();
    open.kind = "TAG 关键点".into();
    open.score = 70.0;
    let mut done = fact(
        "done",
        "青岚计划联调任务已完成。",
        2000,
        "[\"青岚计划\",\"财务线\"]",
    );
    done.sem_keys = "[\"联调\"]".into();
    done.kind = "TAG 关键点".into();
    done.score = 70.0;
    // 同项目联调完成 ≠ 验收完成，意图不许被误关
    let frontier = intent_frontier(&[open.clone(), done], 5);
    assert_eq!(frontier.len(), 1, "{frontier:?}");
    assert_eq!(frontier[0].id, "open");

    // 同一件工作完成则关闭
    let mut done_same = fact(
        "done2",
        "青岚计划验收任务已完成，负责人陈晓峰确认。",
        2000,
        "[\"青岚计划\",\"财务线\"]",
    );
    done_same.sem_keys = "[\"联调\"]".into();
    done_same.kind = "TAG 关键点".into();
    done_same.score = 70.0;
    assert!(intent_frontier(&[open.clone(), done_same], 5).is_empty());

    // 同标题意图重复提炼只留一条
    let mut dup = open.clone();
    dup.id = "open-dup".into();
    dup.created = 1500;
    assert_eq!(intent_frontier(&[open, dup], 5).len(), 1);
}

#[test]
fn recency_absolute_decay_ignores_unhit_outliers() {
    let day = 86_400_000i64;
    let t = 1_700_000_000_000i64;
    let nodes = vec![
        fact("recent", "青岚计划预算安排记录，负责人确认推进。", t, "[]"),
        fact(
            "season_ago",
            "青岚计划预算安排备忘，负责人确认推进。",
            t - 180 * day,
            "[]",
        ),
        // 未命中的未来异常时间戳（团队时钟漂移）不许压平新近度
        fact(
            "future_noise",
            "食堂菜单轮换记录，菜品安排。",
            t + 3650 * day,
            "[]",
        ),
        fact("ancient_noise", "图书馆开放时间记录。", 0, "[]"),
    ];
    let hits = search_memory(
        "青岚计划预算安排",
        8.0,
        &nodes,
        &[],
        &SearchOptions::default(),
    );
    let rank = |id: &str| hits.iter().find(|h| h.node.id == id).map(|h| h.rank);
    assert!(
        rank("recent") > rank("season_ago"),
        "跨季旧记忆应让位 hits={hits:?}"
    );
}
