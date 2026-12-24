//! SLC 预算感知分层/降级集成回归（audit-20261224 P1：固定数量
//! 分层与 1M 预算未联动、rebalance 无自动触发）。
//!
//! 覆盖调用方真实链路：提炼后全量预算分层落库 → 压力评估自动
//! 触发判据 → 预算收紧时三相位降级 → 降级后节点仍可被检索
//! 命中（分层只改形态、不丢召回，记忆延续不断）。

use memchain_memory::{
    assess_slc_pressure, plan_budget_layers, plan_slc_demotion, search_memory, Node, SearchOptions,
    SlcBudgetConfig, SlcLayer,
};

fn fact(id: &str, kind: &str, score: f64, created: i64, body: String) -> Node {
    let mut n = Node::new(id, &body);
    n.title = body.chars().take(24).collect();
    n.kind = kind.to_string();
    n.score = score;
    n.created = created;
    n
}

fn apply(nodes: &[Node], plan: &memchain_memory::SlcLayerPlan) -> Vec<Node> {
    nodes
        .iter()
        .map(|n| {
            let mut m = n.clone();
            if let Some(a) = plan.assignments.iter().find(|a| a.id == n.id) {
                m.layer = a.to.as_str().to_string();
            }
            m
        })
        .collect()
}

#[test]
fn extract_then_budget_layer_then_pressure_quiet() {
    // 60 条节点（新节点默认 L1）：旧固定数量只留 4 条 L1，
    // 1M 预算下小节点应全保原文形态且压力评估不触发 rebalance
    let nodes: Vec<Node> = (0..60)
        .map(|i| {
            fact(
                &format!("n{i}"),
                if i % 3 == 0 {
                    "TAG 关键点"
                } else {
                    "RAG 语义点"
                },
                60.0,
                i,
                format!("第{i}项决定预算为{}元，负责人确认记录。", 1000 + i),
            )
        })
        .collect();
    let plan = plan_budget_layers(&nodes, &SlcBudgetConfig::default());
    assert_eq!(plan.l1_count, 60, "{plan:?}");
    assert!(plan.satisfied && plan.tokens_after <= 1_000_000);
    let stored = apply(&nodes, &plan);
    let pressure = assess_slc_pressure(&stored, 1_000_000);
    assert!(!pressure.should_rebalance, "{pressure:?}");
    assert_eq!(pressure.tokens, plan.tokens_after);
}

#[test]
fn budget_shrink_demotes_but_node_still_recalled() {
    // 关键事实节点 + 一批填充节点，全 L1 时占用超小预算
    let mut nodes = vec![fact(
        "key",
        "TAG 突破点",
        90.0,
        100,
        "青岚计划的预算定为三千五百元，负责人是陈晓峰，截止日期是下周五，团队确认记录在案。".into(),
    )];
    for i in 0..40 {
        nodes.push(fact(
            &format!("fill{i}"),
            "RAG 语义点",
            45.0,
            i,
            format!("日常同步记录第{i}条，采购排期与联调窗口已经排定确认，供应商交付节点逐项核对无误，后续按周推进并留痕备查。"),
        ));
    }
    let cfg = SlcBudgetConfig::with_budget(600);
    // 自动触发判据：全 L1 占用超 600 ⇒ 应 rebalance
    assert!(assess_slc_pressure(&nodes, 600).should_rebalance);
    // 全量预算分层：总量回预算内，P0 关键节点保最浅层
    let plan = plan_budget_layers(&nodes, &cfg);
    assert!(plan.satisfied && plan.tokens_after <= 600, "{plan:?}");
    let key_layer = plan.assignments.iter().find(|a| a.id == "key").unwrap().to;
    assert_eq!(key_layer, SlcLayer::L1, "{plan:?}");
    assert!(plan.l3_count > 0, "填充节点应被压到索引层：{plan:?}");
    let stored = apply(&nodes, &plan);
    assert!(!assess_slc_pressure(&stored, 600).should_rebalance);
    // 降级/分层后检索仍命中关键事实（形态变、召回不断）
    let hits = search_memory(
        "青岚计划预算多少",
        5.0,
        &stored,
        &[],
        &SearchOptions::default(),
    );
    assert_eq!(
        hits.first().map(|h| h.node.id.as_str()),
        Some("key"),
        "{hits:?}"
    );
    // 被压 L3 的填充节点同样可召回（索引层不是删除）
    let l3_id = plan
        .assignments
        .iter()
        .find(|a| a.to == SlcLayer::L3)
        .map(|a| a.id.clone())
        .expect("应有 L3 节点");
    let idx: usize = l3_id.trim_start_matches("fill").parse().unwrap();
    let hits = search_memory(
        &format!("日常同步记录第{idx}条"),
        5.0,
        &stored,
        &[],
        &SearchOptions::default(),
    );
    assert!(hits.iter().any(|h| h.node.id == l3_id), "{hits:?}");
}

#[test]
fn demotion_plan_applies_cleanly_and_is_stable() {
    // 存量全 L1 超压 → 降级计划 → 落库后压力解除且不二次触发
    let nodes: Vec<Node> = (0..50)
        .map(|i| {
            fact(
                &format!("n{i}"),
                if i % 2 == 0 {
                    "TAG 关键点"
                } else {
                    "RAG 语义点"
                },
                60.0,
                i,
                "字".repeat(200),
            )
        })
        .collect();
    let cfg = SlcBudgetConfig::with_budget(2_000);
    let plan = plan_slc_demotion(&nodes, &cfg);
    assert!(plan.satisfied && plan.reached_target, "{plan:?}");
    assert!(plan.tokens_after <= 1_800, "降到 90% 目标水位：{plan:?}");
    // 相位严格有序 1→2→3
    assert!(plan.actions.windows(2).all(|w| w[0].phase <= w[1].phase));
    let stored: Vec<Node> = nodes
        .iter()
        .map(|n| {
            let mut m = n.clone();
            if let Some(a) = plan.actions.iter().find(|a| a.id == n.id) {
                m.layer = a.to.as_str().to_string();
            }
            m
        })
        .collect();
    let pressure = assess_slc_pressure(&stored, 2_000);
    assert_eq!(pressure.tokens, plan.tokens_after);
    assert!(!pressure.should_rebalance);
    // 稳定：对落库结果再跑降级零动作（迟滞防抖）
    assert!(plan_slc_demotion(&stored, &cfg).actions.is_empty());
}

#[test]
fn large_corpus_plan_within_budget_and_deterministic() {
    // 5000 节点混合尺寸/优先级：计划总量恒 ≤ 预算、结果确定
    let nodes: Vec<Node> = (0..5_000)
        .map(|i| {
            let (kind, score) = match i % 10 {
                0 => ("TAG 突破点", 90.0),
                1..=4 => ("TAG 关键点", 60.0),
                5..=8 => ("RAG 语义点", 45.0),
                _ => ("RAG 语义点", 30.0),
            };
            fact(
                &format!("n{i}"),
                kind,
                score,
                i as i64,
                "字".repeat(50 + (i % 7) * 100),
            )
        })
        .collect();
    let cfg = SlcBudgetConfig::with_budget(200_000);
    let a = plan_budget_layers(&nodes, &cfg);
    let b = plan_budget_layers(&nodes, &cfg);
    assert_eq!(a, b, "同输入同计划");
    assert!(a.satisfied && a.tokens_after <= 200_000, "after={} l1={} l2={} l3={}", a.tokens_after, a.l1_count, a.l2_count, a.l3_count);
    assert_eq!(a.l1_count + a.l2_count + a.l3_count, 5_000);
    // P0 不应落到比 P3 更深的层（价值序保证的抽查）
    let depth = |id: &str| a.assignments.iter().find(|x| x.id == id).unwrap().to;
    assert!(depth("n4990") <= depth("n4999"), "最新 P0 应不深于最新 P3");
}
