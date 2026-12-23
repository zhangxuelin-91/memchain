//! 纯逻辑集成测试（原 mistake-book / console-reliability /
//! opt-*.mjs 的算法断言迁 Rust；全链版在
//! memchain-core/tests/{mistake_book,console_reliability}.rs）。

use memchain_memory::{
    extract_nodes, local_optimize_prompt, search_memory, ExtractMessage, Mistake,
    Node, SearchOptions,
};

fn msg(role: &str, text: &str) -> ExtractMessage {
    ExtractMessage {
        role: role.to_string(),
        text: text.to_string(),
        created: 1_700_000_000_000,
    }
}

#[test]
fn mistake_correction_top1_and_blocking() {
    // 20 条事实：纠正版节点 + 记错本 + 5 条抄错干扰节点
    let mut nodes = Vec::new();
    let mut mistakes = Vec::new();
    for i in 0..20 {
        let name = format!("青岚项目{i}组");
        let wrong = 2000 + i * 10;
        let right = 3000 + i * 10;
        nodes.push(Node::new(
            &format!("n{i}"),
            &format!("决定{name}的预算是{right}元，负责人按原计划推进，截止日期不变。"),
        ));
        mistakes.push(Mistake {
            id: format!("m{i}"),
            node_id: Some(format!("n{i}")),
            wrong: format!("决定{name}的预算是{wrong}元，负责人按原计划推进，截止日期不变。"),
            correct: format!("决定{name}的预算是{right}元，负责人按原计划推进，截止日期不变。"),
            source: "手动修改".to_string(),
            ..Default::default()
        });
        if i < 5 {
            nodes.push(Node::new(
                &format!("bad{i}"),
                &format!("备忘：{name}的预算是{wrong}元（旧抄录），后续再核对。"),
            ));
        }
    }
    let mut corr_top = 0;
    let mut annotated = 0;
    for i in 0..20 {
        let name = format!("青岚项目{i}组");
        let wrong = 2000 + i * 10;
        let right = 3000 + i * 10;
        let q = format!("{name}预算是{wrong}元吗");
        let hits = search_memory(&q, 5.0, &nodes, &mistakes, &SearchOptions::default());
        assert!(!hits.is_empty(), "query {q} no hits");
        if hits[0].node.body.contains(&right.to_string()) {
            corr_top += 1;
        }
        if hits[0].correction.is_some() {
            annotated += 1;
        }
        assert!(
            !hits[0].node.id.starts_with("bad"),
            "抄错干扰节点不应居首: {q}"
        );
    }
    assert_eq!(corr_top, 20, "纠正版居首应 20/20");
    assert_eq!(annotated, 20, "correction 标注应 20/20");
}

#[test]
fn extract_dedupe_breakthrough_chatter() {
    let msgs = vec![
        msg("user", "决定用 NSIS 打包安装包，双击就能安装交付。"),
        msg("user", "决定用 NSIS 打包安装包，双击就能安装交付。"),
        msg("assistant", "根因找到了：扩展路径前缀导致 Node 解析失败，验证通过。"),
        msg("user", "哈哈好的"),
        msg("user", "预算定为三千元，负责人陈晓峰，下周五截止。"),
        msg("user", "预算定为四千元，负责人陈晓峰，下周五截止。"),
    ];
    let nodes = extract_nodes(&msgs, &[], 1_700_000_000_000);
    // 重复一条去重、闲聊不建节点、不同数字不误去重
    assert_eq!(nodes.len(), 4, "nodes: {:?}", nodes.iter().map(|n| &n.body).collect::<Vec<_>>());
    assert!(nodes.iter().any(|n| n.kind.contains("突破")), "突破点应识别");
    assert!(nodes.iter().any(|n| n.body.contains("三千")));
    assert!(nodes.iter().any(|n| n.body.contains("四千")));
    // 父链串联
    assert_eq!(nodes[0].parent_index, -1);
    assert_eq!(nodes[1].parent_index, 0);
}

#[test]
fn prompt_optimize_short_input_expands() {
    let out = local_optimize_prompt("帮我做个计划");
    assert!(out.optimized.chars().count() > 100, "短句应明显扩写: {}", out.optimized);
    assert!(out.optimized.contains("目标") || out.optimized.contains("【"));
}
