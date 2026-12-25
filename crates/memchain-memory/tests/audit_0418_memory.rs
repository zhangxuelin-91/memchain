//! 0.4.17 后记忆缺陷回归（探针确认）：
//! 1 记错本无主体误拦 + 链分支跨主体串链
//! 2 多事实节点整节点失效（失效粒度下沉事实级）
//! 3 历史问法「上一版/上次/改之前」答最旧版、现值标 superseded
//! 4 SLC superseded 占 L1、降级先清现行
//! 5 同毫秒 update_marker 整节点劫持 + 「预算暂定为/草案定为」attr 粘连
//! 附带 记错拦截扫描截断漏拦补扫

use memchain_memory::*;

fn fact(id: &str, body: &str, created: i64) -> Node {
    let mut n = Node::new(id, body);
    n.session_id = "s1".into();
    n.title = body.chars().take(24).collect();
    n.kind = "TAG 关键点".into();
    n.score = 80.0;
    n.created = created;
    n
}

fn search(q: &str, nodes: &[Node], mistakes: &[Mistake]) -> Vec<SearchHit> {
    search_memory(q, 8.0, nodes, mistakes, &SearchOptions::default())
}

fn mistake(
    id: &str,
    node_id: Option<&str>,
    wrong: &str,
    correct: &str,
    created: i64,
) -> Mistake {
    Mistake {
        id: id.into(),
        node_id: node_id.map(str::to_string),
        session_id: Some("s1".into()),
        wrong: wrong.into(),
        correct: correct.into(),
        source: "手动".into(),
        created,
    }
}

// ---------- 1 记错本主体 ----------

#[test]
fn subjectless_mistake_inherits_bound_node_subject() {
    let nodes = vec![
        fact("corr", "青岚计划的预算是3000元，团队确认记录。", 3000),
        fact("stale", "青岚计划的预算是2000元，团队确认记录。", 1000),
        fact("other", "白鹭计划的预算是2000元，团队确认记录。", 1000),
    ];
    // wrong/correct 都无主体，靠绑定节点 corr 继承青岚计划
    let mk = vec![mistake("m1", Some("corr"), "预算是2000元", "预算是3000元", 4000)];
    let hits = search("白鹭计划预算是多少", &nodes, &mk);
    let other = hits.iter().find(|h| h.node.id == "other").expect("白鹭应召回");
    assert!(other.mistake_blocked.is_none(), "无主体记错不许误拦白鹭：{hits:?}");
    let hits = search("青岚计划预算是2000元吗", &nodes, &mk);
    assert_eq!(hits[0].node.id, "corr", "{hits:?}");
    assert!(hits[0].correction.is_some());
    let stale = hits.iter().find(|h| h.node.id == "stale").unwrap();
    assert!(stale.mistake_blocked.is_some(), "本主体旧说法仍拦截：{hits:?}");
}

#[test]
fn subjectless_unbound_mistake_multi_subject_does_not_block() {
    let nodes = vec![
        fact("corr", "青岚计划的预算是3000元，团队确认记录。", 3000),
        fact("stale", "青岚计划的预算是2000元，团队确认记录。", 1000),
        fact("other", "白鹭计划的预算是2000元，团队确认记录。", 1000),
    ];
    // 无绑定 + 语料多主体：主体不可判定，不跨主体拦任何一家
    let mk = vec![mistake("m1", None, "预算是2000元", "预算是3000元", 4000)];
    for q in ["白鹭计划预算是多少", "青岚计划预算是多少"] {
        let hits = search(q, &nodes, &mk);
        assert!(
            hits.iter().all(|h| h.mistake_blocked.is_none()),
            "多主体无绑定记错不许拦：q={q} {hits:?}"
        );
    }
    // 无绑定 + 语料单主体：按唯一性收窄，仍拦截本主体旧说法
    let single = vec![nodes[0].clone(), nodes[1].clone()];
    let hits = search("青岚计划预算是多少", &single, &mk);
    let stale = hits.iter().find(|h| h.node.id == "stale").unwrap();
    assert!(stale.mistake_blocked.is_some(), "单主体收窄后仍拦截：{hits:?}");
}

#[test]
fn mistake_chain_branch_prefers_same_subject_then_latest() {
    let nodes = vec![
        fact("stale", "青岚计划的预算是1000元，团队确认记录。", 100),
        fact("mid", "青岚计划的预算是2000元，团队确认记录。", 200),
        fact("corr", "青岚计划的预算是3000元，团队确认记录。", 300),
        fact("corr-b", "白鹭计划的预算是4000元，团队确认记录。", 300),
        fact("stale-b", "白鹭计划的预算是2000元，团队确认记录。", 100),
    ];
    // 分支：青岚 2000→3000 与白鹭 2000→4000（后者更新、排在前面）
    // 都能接上 1000→2000，链尾必须走同主体青岚，correction 与
    // mistake_blocked 指向同一链尾 3000
    let mk = vec![
        mistake("m1", Some("mid"), "青岚计划的预算是1000元", "青岚计划的预算是2000元", 400),
        mistake("m2b", Some("corr-b"), "白鹭计划的预算是2000元", "白鹭计划的预算是4000元", 600),
        mistake("m2", Some("corr"), "青岚计划的预算是2000元", "青岚计划的预算是3000元", 500),
    ];
    for mk in [mk.clone(), mk.iter().rev().cloned().collect::<Vec<_>>()] {
        let hits = search("青岚计划预算是1000元吗", &nodes, &mk);
        assert_eq!(hits[0].node.id, "corr", "链尾不许串到白鹭：{hits:?}");
        let corr = hits[0].correction.as_ref().expect("纠正标注");
        assert!(corr.correct.contains("3000"), "{corr:?}");
        for id in ["stale", "mid"] {
            let h = hits.iter().find(|h| h.node.id == id).unwrap();
            let blocked = h.mistake_blocked.as_ref().expect("应拦截");
            assert!(blocked.correct.contains("3000"), "{id} 拦截指向同一链尾：{blocked:?}");
        }
        let stale_b = hits.iter().find(|h| h.node.id == "stale-b");
        if let Some(h) = stale_b {
            if let Some(b) = &h.mistake_blocked {
                assert!(b.correct.contains("4000"), "白鹭拦截指向自家链尾：{b:?}");
            }
        }
    }
    // 同主体双分支：created 最新者胜（与传入序无关）
    let mk2 = vec![
        mistake("m1", Some("mid"), "青岚计划的预算是1000元", "青岚计划的预算是2000元", 400),
        mistake("m2a", Some("corr"), "青岚计划的预算是2000元", "青岚计划的预算是3000元", 500),
        mistake("m2b", Some("corr"), "青岚计划的预算是2000元", "青岚计划的预算是3500元", 700),
    ];
    let hits = search("青岚计划预算是1000元吗", &nodes, &mk2);
    let corr = hits[0].correction.as_ref().expect("纠正标注");
    assert!(corr.correct.contains("3500"), "同主体分支取最新：{hits:?}");
}

// ---------- 2 多事实节点事实级失效 ----------

#[test]
fn multi_fact_node_partial_superseded_not_whole_node() {
    let nodes = vec![
        fact("both", "青岚计划的预算是3000元，负责人是陈晓峰，团队确认记录。", 1000),
        fact("newlead", "青岚计划的负责人改为李娜。", 2000),
    ];
    // 泛问：预算仍现行，整节点不标 superseded，只标注失效事实
    let hits = search("青岚计划团队确认记录", &nodes, &[]);
    let both = hits.iter().find(|h| h.node.id == "both").unwrap();
    assert_ne!(both.temporal.as_deref(), Some("superseded"), "{hits:?}");
    assert!(
        both.superseded_facts.iter().any(|a| a == "负责人"),
        "失效事实应列出负责人：{both:?}"
    );
    // 注入渲染「其中负责人已被新版取代」，不渲染整节点旧版
    let packed = pack_injection(&hits, 2000);
    let rendered = packed.render();
    assert!(rendered.contains("其中负责人已被新版取代"), "{rendered}");
    // 问现行事实：both 居首答预算
    let hits = search("青岚计划预算是多少", &nodes, &[]);
    assert_eq!(hits[0].node.id, "both", "{hits:?}");
    assert_ne!(hits[0].temporal.as_deref(), Some("superseded"));
    // 问失效事实：整节点按所问事实标 superseded，新版居首
    let hits = search("青岚计划负责人是谁", &nodes, &[]);
    assert_eq!(hits[0].node.id, "newlead", "{hits:?}");
    let both = hits.iter().find(|h| h.node.id == "both").unwrap();
    assert_eq!(both.temporal.as_deref(), Some("superseded"), "{hits:?}");
}

#[test]
fn partial_node_eligible_as_neighbor_and_intent_fact_full_not() {
    let mut anchor = fact("anchor", "周会纪要讨论排期安排，纪要已同步。", 2000);
    anchor.tags = "[\"青岚计划\",\"财务线\"]".into();
    anchor.sem_keys = "[\"甲线\"]".into();
    let mut both = fact("both", "青岚计划的预算是3000元，负责人是陈晓峰。", 1000);
    both.tags = "[\"青岚计划\",\"财务线\"]".into();
    both.sem_keys = "[\"甲线\"]".into();
    let mut oldfull = fact("oldfull", "青岚计划的预算是1000元。", 500);
    oldfull.tags = "[\"青岚计划\",\"财务线\"]".into();
    oldfull.sem_keys = "[\"甲线\"]".into();
    let newlead = fact("newlead", "青岚计划的负责人改为李娜。", 3000);
    let nodes = vec![anchor, both, oldfull, newlead];
    let hits = search("周会纪要排期", &nodes, &[]);
    assert!(
        hits.iter().any(|h| h.node.id == "both"),
        "部分失效节点有现行事实，应可作图邻居：{hits:?}"
    );
    assert!(
        !hits.iter().any(|h| h.node.id == "oldfull"),
        "全失效节点不作邻居回流：{hits:?}"
    );
    let both_hit = hits.iter().find(|h| h.node.id == "both").unwrap();
    assert!(
        both_hit.superseded_facts.iter().any(|a| a == "负责人"),
        "邻居命中也带失效事实标注：{both_hit:?}"
    );

    // intent 关联事实：部分失效可入、全失效不入
    let mut intent = fact("i1", "下一步完成青岚计划联调任务，负责人陈晓峰。", 4000);
    intent.tags = "[\"青岚计划\",\"联调\"]".into();
    let mut both2 = fact("both", "青岚计划的预算是3000元，负责人是陈晓峰，联调环境确认。", 1000);
    both2.tags = "[\"青岚计划\",\"联调\"]".into();
    let mut old2 = fact("oldfull", "青岚计划的预算是1000元，联调环境确认。", 500);
    old2.tags = "[\"青岚计划\",\"联调\"]".into();
    let mut newlead2 = fact("newlead", "青岚计划的负责人改为李娜，联调环境确认。", 3000);
    newlead2.tags = "[\"青岚计划\",\"联调\"]".into();
    let frontier = intent_frontier(&[intent, both2, old2, newlead2], 5);
    let i1 = frontier.iter().find(|i| i.id == "i1").expect("intent");
    assert!(i1.fact_ids.contains(&"both".to_string()), "部分失效作关联事实：{i1:?}");
    assert!(!i1.fact_ids.contains(&"oldfull".to_string()), "全失效不作关联事实：{i1:?}");
}

#[test]
fn doc_clause_subject_not_inherited_from_dingzai_clause() {
    // 「会议地点定在X」子句不作下一属性主体
    let pairs = doc_entry(&fact(
        "x",
        "青岚计划会议地点定在三号楼报告厅，预算是3000元，负责人是陈晓峰。",
        1,
    ))
    .pairs;
    assert!(
        pairs.iter().any(|p| p.attr == "预算" && p.subject == "青岚计划"),
        "{pairs:?}"
    );
    let pairs = doc_entry(&fact(
        "x",
        "青岚计划的预算定为3000元，会议地点定在报告厅，负责人是陈晓峰。",
        1,
    ))
    .pairs;
    assert!(
        pairs.iter().any(|p| p.attr == "负责人" && p.subject == "青岚计划"),
        "{pairs:?}"
    );
    assert!(
        pairs.iter().all(|p| !p.subject.contains("定在") && !p.subject.contains("定为")),
        "主体不许是定在/定为子句：{pairs:?}"
    );
}

// ---------- 3 历史问法 prev / oldest ----------

#[test]
fn historical_prev_answers_previous_version_not_oldest() {
    let nodes = vec![
        fact("v1", "青岚计划的预算是1000元。", 1000),
        fact("v2", "青岚计划的预算改为2000元。", 2000),
        fact("v3", "青岚计划的预算改为3000元，以此为准。", 3000),
    ];
    for q in [
        "青岚计划预算上一版是多少",
        "青岚计划预算上次是多少",
        "青岚计划预算改之前是多少",
    ] {
        let hits = search(q, &nodes, &[]);
        assert_eq!(hits[0].node.id, "v2", "q={q} 应答上一版：{hits:?}");
        assert_eq!(hits[0].temporal.as_deref(), Some("prev"), "q={q} {hits:?}");
        let v3 = hits.iter().find(|h| h.node.id == "v3").unwrap();
        assert_eq!(
            v3.temporal.as_deref(),
            Some("latest"),
            "历史模式现值标 latest 不标 superseded：q={q} {hits:?}"
        );
    }
    for q in ["青岚计划预算原来是多少", "青岚计划预算最初是多少"] {
        let hits = search(q, &nodes, &[]);
        assert_eq!(hits[0].node.id, "v1", "q={q} 应答最早版：{hits:?}");
        assert_eq!(hits[0].temporal.as_deref(), Some("oldest"), "q={q} {hits:?}");
        let v3 = hits.iter().find(|h| h.node.id == "v3").unwrap();
        assert_eq!(v3.temporal.as_deref(), Some("latest"), "q={q} {hits:?}");
    }
    // 现值问法不受影响
    let hits = search("青岚计划预算现在是多少", &nodes, &[]);
    assert_eq!(hits[0].node.id, "v3");
    assert_eq!(hits[0].temporal.as_deref(), Some("latest"));
}

#[test]
fn historical_prev_skips_same_value_as_current() {
    // A→B→A：上一版是 B（现值前一不同值），不是最早的 A
    let nodes = vec![
        fact("a1", "青岚计划的预算是2000元。", 1000),
        fact("b", "青岚计划的预算改为3000元。", 2000),
        fact("a2", "青岚计划的预算恢复为2000元，以此为准。", 3000),
    ];
    let hits = search("青岚计划预算上一版是多少", &nodes, &[]);
    assert_eq!(hits[0].node.id, "b", "{hits:?}");
    assert_eq!(hits[0].temporal.as_deref(), Some("prev"));
}

// ---------- 4 SLC ----------

fn padded(id: &str, kind: &str, score: f64, created: i64, body: &str) -> Node {
    let mut body = body.to_string();
    while body.chars().count() < 100 {
        body.push('记');
    }
    let mut n = fact(id, &body, created);
    n.kind = kind.into();
    n.score = score;
    n
}

fn slc_nodes() -> Vec<Node> {
    vec![
        // 全失效但高优先级：价值序沉底 / 降级 phase0 先压
        padded("old", "TAG 突破点", 95.0, 900, "青岚计划的预算是1000元。"),
        padded("cur", "RAG 语义点", 30.0, 1000, "青岚计划的预算是3000元。"),
        // 部分失效（负责人失效、截止日期现行）：不沉底
        padded(
            "partial",
            "RAG 语义点",
            30.0,
            1100,
            "青岚计划的负责人是陈晓峰，截止日期是下周五。",
        ),
        padded("newlead", "RAG 语义点", 30.0, 1200, "青岚计划的负责人改为李娜。"),
    ]
}

#[test]
fn slc_fully_superseded_sinks_partial_does_not() {
    let nodes = slc_nodes();
    // 每条 100 字（L1 形态 100/L2 形态 25）；预算 200 →
    // L1 容量 100（1 条）、L2 容量 70（2 条），沉底者落 L3
    let plan = plan_budget_layers(&nodes, &SlcBudgetConfig::with_budget(200));
    let layer = |id: &str| plan.assignments.iter().find(|a| a.id == id).unwrap().to;
    assert_eq!(layer("old"), SlcLayer::L3, "全失效沉底不占 L1/L2：{plan:?}");
    assert_ne!(layer("partial"), SlcLayer::L3, "部分失效不沉底：{plan:?}");
    assert_ne!(layer("cur"), SlcLayer::L3, "{plan:?}");
}

#[test]
fn slc_demotion_phase0_clears_fully_superseded_first() {
    let nodes = slc_nodes(); // 全 L1，每条 100 token，共 400
    let plan = plan_slc_demotion(&nodes, &SlcBudgetConfig::with_budget(250));
    assert!(!plan.actions.is_empty(), "{plan:?}");
    assert_eq!(plan.actions[0].id, "old", "全失效先压：{plan:?}");
    assert_eq!(plan.actions[0].phase, 0, "{plan:?}");
    assert_eq!(plan.actions[0].to, SlcLayer::L3);
    assert!(
        plan.actions.iter().filter(|a| a.id == "partial").all(|a| a.phase != 0),
        "部分失效不进 phase0：{plan:?}"
    );
    assert!(
        plan.actions.windows(2).all(|w| w[0].phase <= w[1].phase),
        "相位有序：{plan:?}"
    );
}

// ---------- 5 子句级标记 + attr 粘连 ----------

#[test]
fn same_ms_update_marker_binds_to_clause_pair() {
    // a 的更新标记在负责人子句，预算是平述旧值；同毫秒 b 平述新值
    // 靠传入序胜出，不许被 a 整节点的标记劫持
    let nodes = vec![
        fact("a", "青岚计划的预算是1000元，负责人改为陈晓峰。", 1000),
        fact("b", "青岚计划的预算是2000元。", 1000),
    ];
    let hits = search("青岚计划预算是多少", &nodes, &[]);
    assert_eq!(hits[0].node.id, "b", "{hits:?}");
    assert_eq!(hits[0].temporal.as_deref(), Some("latest"));
    // 反过来：标记真在预算子句时 a 胜出（同毫秒标记定新旧）
    let nodes = vec![
        fact("a", "青岚计划的负责人是陈晓峰，预算改为1000元。", 1000),
        fact("b", "青岚计划的预算是2000元。", 1000),
    ];
    let hits = search("青岚计划预算是多少", &nodes, &[]);
    assert_eq!(hits[0].node.id, "a", "{hits:?}");
    assert_eq!(hits[0].temporal.as_deref(), Some("latest"));
}

#[test]
fn clause_tentative_and_finalized_bind_to_pair() {
    // 草案子句只污染预算对，负责人对是已确认事实
    let pairs = doc_entry(&fact(
        "x",
        "草案里青岚计划的预算是2000元，负责人是陈晓峰。",
        1,
    ))
    .pairs;
    let budget = pairs.iter().find(|p| p.attr == "预算").unwrap();
    let lead = pairs.iter().find(|p| p.attr == "负责人").unwrap();
    assert!(budget.tentative, "{pairs:?}");
    assert!(!lead.tentative, "负责人子句无草案标记：{pairs:?}");

    // 另一子句的「已经确认」不豁免草案预算
    let nodes = vec![
        fact("confirmed", "青岚计划的预算是1000元，团队确认记录。", 1000),
        fact("draft", "青岚计划的预算草案是2000元，负责人已经确认。", 2000),
    ];
    let hits = search("青岚计划预算是多少", &nodes, &[]);
    assert_eq!(hits[0].node.id, "confirmed", "跨子句定版不豁免草案：{hits:?}");
    // 紧邻断言子句「以此为准」豁免本对草案
    let nodes = vec![
        fact("confirmed", "青岚计划的预算是1000元，团队确认记录。", 1000),
        fact("draft", "青岚计划的预算草案是2000元，以此为准。", 2000),
    ];
    let hits = search("青岚计划预算是多少", &nodes, &[]);
    assert_eq!(hits[0].node.id, "draft", "紧邻断言子句豁免：{hits:?}");
}

#[test]
fn tentative_attr_suffix_stripped_and_grouped() {
    for body in [
        "青岚计划的预算暂定为2000元。",
        "青岚计划的预算草案定为2000元。",
        "青岚计划的预算暂定是2000元。",
    ] {
        let pairs = doc_entry(&fact("x", body, 1)).pairs;
        assert!(
            pairs.iter().any(|p| p.attr == "预算" && p.tentative && p.subject == "青岚计划"),
            "{body} -> {pairs:?}"
        );
        assert!(
            !pairs.iter().any(|p| p.attr.contains('暂') || p.attr.contains("草案")),
            "attr 不许粘连暂/草案：{body} -> {pairs:?}"
        );
    }
    // 进同一冲突组：暂定值不取代已确认，明问暂定才给暂定值
    let nodes = vec![
        fact("confirmed", "青岚计划的预算是1000元，团队确认记录。", 1000),
        fact("tentative", "青岚计划的预算暂定为2000元。", 2000),
    ];
    let hits = search("青岚计划预算是多少", &nodes, &[]);
    assert_eq!(hits[0].node.id, "confirmed", "{hits:?}");
    let hits = search("青岚计划预算暂定是多少", &nodes, &[]);
    assert_eq!(hits[0].node.id, "tentative", "明问暂定给暂定值：{hits:?}");
}

// ---------- 附带 拦截扫描截断补扫 ----------

#[test]
fn mistake_block_scan_rescans_beyond_first_window() {
    // 140 条旧说法 + 1 条纠正，limit=2 时首扫窗 128 条；
    // 首窗旧说法被拦截降权后，窗外旧说法会升进 Top2，
    // 必须补扫一轮把它们也拦截标注
    let mut nodes: Vec<Node> = (0..140)
        .map(|i| {
            fact(
                &format!("stale-{i}"),
                &format!("青岚计划的预算是2000元，记录编号{i}，团队确认记录后续跟进。"),
                1000 + i as i64,
            )
        })
        .collect();
    nodes.push(fact(
        "corr",
        "青岚计划的预算是3000元，团队确认记录后续跟进。",
        5000,
    ));
    let mk = vec![mistake(
        "m1",
        Some("corr"),
        "青岚计划的预算是2000元",
        "青岚计划的预算是3000元",
        6000,
    )];
    let hits = search_memory(
        "青岚计划预算是多少",
        2.0,
        &nodes,
        &mk,
        &SearchOptions::default(),
    );
    assert_eq!(hits.len(), 2, "{hits:?}");
    assert_eq!(hits[0].node.id, "corr", "{hits:?}");
    assert!(
        hits[1].mistake_blocked.is_some(),
        "升进 Top2 的旧说法必须带拦截标注：{hits:?}"
    );
}
