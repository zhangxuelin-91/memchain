//! fact-intent 的 intent 层：工作意图（未完成的目标/任务/下一步）
//! 与事实节点的关联边，参照 nvwabase「facts=确认观察，
//! intents=工作单元，指向目标的 intent 完成项目」。
//!
//! 口径（派生视图，不改存储、不新造事实）：
//! - intent 从已有记忆节点派生：kind 或正文带明确工作标记
//!   （目标/计划/下一步/待办/未完成…）且未带完成标记者为
//!   Open；带已完成/已解决/已交付者为 Done，不进 frontier。
//!   「未完成」优先于「完成」子串，不误判。
//! - 关联事实边：父/子因果链直连，或共享 ≥2 个意图键且
//!   至少 1 个实质键（与图邻居召回同口径，防泛化键误连）。
//! - frontier 只列 Open，按 SLC 优先级、再按新近排序；
//!   渲染进 prompt 时只给标题层+关联事实标题，证据仍走
//!   pack_injection 按需展开，不重复占预算。

use std::collections::HashSet;

use crate::js_len;
use crate::layers::{intent_keys_of, is_generic_intent_key, node_layers};
use crate::priority::{priority_of, Priority};
use crate::search::Node;
use crate::text::tokenize;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntentState {
    Open,
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkIntent {
    pub id: String,
    pub title: String,
    pub state: IntentState,
    pub priority: Priority,
    pub created: i64,
    /// 关联事实节点 id（父/子链 + 共享意图键），至多 3 条。
    pub fact_ids: Vec<String>,
    /// 关联事实标题（渲染用，与 fact_ids 同序）。
    pub fact_titles: Vec<String>,
}

const OPEN_MARKERS: &[&str] = &[
    "下一步",
    "待办",
    "未完成",
    "还没完成",
    "待解决",
    "待处理",
    "接下来要",
    "计划是",
    "目标是",
    "任务是",
    "计划完成",
    "目标完成",
    "要做",
    "需要完成",
    "还没做",
    "未解决",
    "进行中",
];
const DONE_MARKERS: &[&str] = &[
    "已完成",
    "完成了",
    "已解决",
    "已交付",
    "验收通过",
    "已经完成",
    "做完了",
    "已关闭",
    "已上线",
];

/// 节点是否为工作意图及其状态；None=普通事实节点。
pub fn intent_state_of(node: &Node) -> Option<IntentState> {
    let text = format!("{} {} {}", node.kind, node.title, node.body);
    let kind_intent = ["intent", "意图", "目标", "任务"]
        .iter()
        .any(|m| node.kind.to_lowercase().contains(m));
    let open = kind_intent || OPEN_MARKERS.iter().any(|m| text.contains(m));
    if !open {
        // 已完成的工作（标题/正文带计划/任务/目标且带完成标记）
        // 识别为 Done，frontier 据此排除而非当普通事实混入
        let work_noun = ["计划", "任务", "目标", "联调", "验收"]
            .iter()
            .any(|m| text.contains(m));
        if work_noun && DONE_MARKERS.iter().any(|m| text.contains(m)) {
            return Some(IntentState::Done);
        }
        return None;
    }
    // 「未完成/还没完成」含「完成」子串，先判未完成再判完成
    let unfinished = text.contains("未完成")
        || text.contains("还没完成")
        || text.contains("未解决")
        || text.contains("待办")
        || text.contains("待解决")
        || text.contains("待处理");
    if !unfinished && DONE_MARKERS.iter().any(|m| text.contains(m)) {
        return Some(IntentState::Done);
    }
    Some(IntentState::Open)
}

fn substantive_shared(a: &Node, b: &Node) -> bool {
    let ka: HashSet<String> = intent_keys_of(a)
        .into_iter()
        .map(|k| k.to_lowercase())
        .filter(|k| k.chars().count() >= 2)
        .collect();
    let shared: Vec<String> = intent_keys_of(b)
        .into_iter()
        .map(|k| k.to_lowercase())
        .filter(|k| k.chars().count() >= 2 && ka.contains(k))
        .collect();
    shared.len() >= 2 && shared.iter().any(|k| !is_generic_intent_key(k))
}

/// 完成节点与未完成意图是否同一件工作：共享意图键只证明同项目，
/// 同项目的另一件工作完成（联调完成）不许误关验收意图（探针
/// 实测 frontier 被清空）。须正文词面高度重合（意图词被完成
/// 节点覆盖过半）才算同一件；父/子直连在调用方单独放行。
fn same_work(open: &Node, done: &Node) -> bool {
    let toks = |n: &Node| -> HashSet<String> {
        tokenize(&format!("{} {}", n.title, n.body))
            .into_iter()
            .filter(|t| js_len(t) > 1)
            .collect()
    };
    let (a, b) = (toks(open), toks(done));
    if a.is_empty() {
        return false;
    }
    a.intersection(&b).count() as f64 / a.len() as f64 >= 0.45
}

/// 从节点集合派生全部工作意图（Open+Done），关联事实边一并算好。
pub fn derive_intents(nodes: &[Node]) -> Vec<WorkIntent> {
    let mut out: Vec<WorkIntent> = Vec::new();
    for node in nodes {
        let Some(state) = intent_state_of(node) else {
            continue;
        };
        let priority = priority_of(&node.kind, node.score.round() as i64, &node.body);
        if priority == Priority::P3 {
            continue; // 低价值闲谈不升格为工作意图
        }
        let mut facts: Vec<&Node> = nodes
            .iter()
            .filter(|other| {
                other.id != node.id
                    && (other.parent.as_deref() == Some(node.id.as_str())
                        || node.parent.as_deref() == Some(other.id.as_str())
                        || substantive_shared(node, other))
            })
            .collect();
        facts.sort_by(|a, b| b.created.cmp(&a.created).then_with(|| a.id.cmp(&b.id)));
        facts.truncate(3);
        out.push(WorkIntent {
            id: node.id.clone(),
            title: node_layers(node).title,
            state,
            priority,
            created: node.created,
            fact_ids: facts.iter().map(|f| f.id.clone()).collect(),
            fact_titles: facts.iter().map(|f| node_layers(f).title).collect(),
        });
    }
    out
}

/// 未完成工作前沿：Open 意图按优先级、新近排序，至多 limit 条。
pub fn intent_frontier(nodes: &[Node], limit: usize) -> Vec<WorkIntent> {
    // 跨节点关闭：更晚出现的 Done 节点与 Open 意图共享 ≥2 实质键
    // 或父子直连时，旧意图视为已关闭，不再反复注入过期任务
    // （nvwabase intent 完成由图结构编码的派生版）。
    let done_nodes: Vec<&Node> = nodes
        .iter()
        .filter(|n| intent_state_of(n) == Some(IntentState::Done))
        .collect();
    let closed = |intent: &WorkIntent| -> bool {
        let Some(src) = nodes.iter().find(|n| n.id == intent.id) else {
            return false;
        };
        done_nodes.iter().any(|d| {
            d.id != src.id
                && d.created > src.created
                && (d.parent.as_deref() == Some(src.id.as_str())
                    || src.parent.as_deref() == Some(d.id.as_str())
                    || (substantive_shared(src, d) && same_work(src, d)))
        })
    };
    let mut open: Vec<WorkIntent> = derive_intents(nodes)
        .into_iter()
        .filter(|i| i.state == IntentState::Open && !closed(i))
        .collect();
    open.sort_by(|a, b| {
        a.priority
            .rank()
            .cmp(&b.priority.rank())
            .then_with(|| b.created.cmp(&a.created))
            .then_with(|| a.id.cmp(&b.id))
    });
    // 同标题意图重复提炼只留一条（优先级高/新者已排前），
    // frontier 名额不被同一任务的复述占满
    let mut seen_title: HashSet<String> = HashSet::new();
    open.retain(|i| seen_title.insert(i.title.clone()));
    open.truncate(limit);
    open
}

/// frontier 渲染为注入块（标题层）；无未完成意图时空串。
/// budget_chars 为硬上限，超预算的条目整条丢弃不截断成假事实。
pub fn render_intent_frontier(nodes: &[Node], budget_chars: usize) -> String {
    let frontier = intent_frontier(nodes, 5);
    if frontier.is_empty() || budget_chars == 0 {
        return String::new();
    }
    let mut lines: Vec<String> = Vec::new();
    let mut used = 0usize;
    for intent in &frontier {
        let mut line = format!("- 【未完成·{}】{}", intent.priority.as_str(), intent.title);
        if !intent.fact_titles.is_empty() {
            line.push_str(&format!("（关联事实：{}）", intent.fact_titles.join("、")));
        }
        let cost = line.chars().count() + if lines.is_empty() { 0 } else { 1 };
        if used + cost > budget_chars {
            continue;
        }
        used += cost;
        lines.push(line);
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(id: &str, title: &str, body: &str, created: i64) -> Node {
        let mut n = Node::new(id, body);
        n.title = title.into();
        n.kind = "TAG 关键点".into();
        n.score = 70.0;
        n.created = created;
        n
    }

    #[test]
    fn open_done_and_unfinished_precedence() {
        let open = node(
            "a",
            "下一步联调",
            "下一步要完成青岚计划联调，负责人陈晓峰。",
            10,
        );
        assert_eq!(intent_state_of(&open), Some(IntentState::Open));
        let done = node("b", "联调计划", "青岚计划联调已完成并验收通过。", 20);
        assert_eq!(intent_state_of(&done), Some(IntentState::Done));
        // 未完成含「完成」子串，不能误判 Done
        let un = node("c", "任务", "青岚计划任务未完成，还差验收。", 30);
        assert_eq!(intent_state_of(&un), Some(IntentState::Open));
        let fact = node("d", "预算", "青岚计划预算定为三千五百元。", 40);
        assert_eq!(intent_state_of(&fact), None);
    }

    #[test]
    fn frontier_links_facts_and_excludes_done() {
        let mut intent = node("i1", "下一步完成联调", "下一步完成青岚计划联调任务。", 100);
        intent.tags = "[\"青岚计划\",\"财务线\"]".into();
        intent.sem_keys = "[\"联调\"]".into();
        let mut fact = node("f1", "联调环境冻结", "青岚计划联调环境提前一周冻结。", 90);
        fact.tags = "[\"青岚计划\",\"财务线\"]".into();
        fact.sem_keys = "[\"联调\"]".into();
        let done = node("i2", "旧计划", "旧计划任务已完成。", 110);
        let generic = {
            let mut g = node("g1", "预算决定", "决定预算安排并确认。", 80);
            g.tags = "[\"决定\",\"预算\"]".into();
            g
        };
        let nodes = vec![intent, fact, done.clone(), generic];
        let frontier = intent_frontier(&nodes, 5);
        assert_eq!(frontier.len(), 1, "{frontier:?}");
        assert_eq!(frontier[0].id, "i1");
        assert!(frontier[0].fact_ids.contains(&"f1".to_string()));
        assert!(
            !frontier[0].fact_ids.contains(&"g1".to_string()),
            "只共享泛化键不连边"
        );
        let text = render_intent_frontier(&nodes, 500);
        assert!(
            text.contains("未完成") && text.contains("联调环境冻结"),
            "{text}"
        );
        assert!(
            render_intent_frontier(&nodes, 5).is_empty(),
            "预算不足整条丢弃"
        );
        assert!(render_intent_frontier(&[done], 500).is_empty());
    }

    #[test]
    fn later_done_node_closes_open_intent() {
        let mut open = node("o", "下一步联调", "下一步完成青岚计划联调任务。", 100);
        open.tags = "[\"青岚计划\",\"财务线\"]".into();
        open.sem_keys = "[\"联调\"]".into();
        let mut done = node("d", "联调完成", "青岚计划联调任务已完成。", 200);
        done.tags = "[\"青岚计划\",\"财务线\"]".into();
        done.sem_keys = "[\"联调\"]".into();
        assert!(
            intent_frontier(&[open.clone(), done], 5).is_empty(),
            "后续完成节点关闭旧意图"
        );
        // 无关完成节点不误关
        let other = node("x", "别的计划", "雾桥计划任务已完成。", 200);
        assert_eq!(intent_frontier(&[open, other], 5).len(), 1);
    }

    #[test]
    fn frontier_parent_child_edge_and_priority_order() {
        let mut child_fact = node("f", "子事实", "接口返回字段已确认。", 50);
        child_fact.parent = Some("i".into());
        let mut intent = node("i", "目标验收", "目标是完成验收任务。", 60);
        intent.kind = "TAG 突破点".into();
        intent.score = 95.0;
        let later = node("j", "计划排期", "计划下周排期。", 70);
        let frontier = intent_frontier(&[child_fact, intent, later], 5);
        assert_eq!(frontier[0].id, "i", "P0 先于新近");
        assert!(frontier[0].fact_ids.contains(&"f".to_string()));
    }
}
