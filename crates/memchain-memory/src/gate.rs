//! V11 记忆精准：门控召回（gated recall）——召回之后、注入之前
//! 的第二道门。创新点（与 Cairn fact-intent 黑板的差异）：Cairn
//! 把 fact/intent 当静态堆放的石堆，召回靠相关性排序、注入靠
//! 截断；忆链 V11 给每条候选记忆算「证据门」：自适应断崖阈值
//! （分数分布出现断层就切，不凑满 top-k）+ 否定证据压制（节点
//! 自己说「不是/已取消/已取代」且与查询词同现时降权）+ 近重复
//! 多样性（MMR，同义复述只留一条）+ 每条保留/拦截都给人话
//! 理由（控制台可解释）。通用机制：只看分数分布与文本信号，
//! 不针对任何具体题目/领域词表（否定词为通用汉语功能词）。
//!
//! 为什么让模型更聪明：误召回是上下文污染的主因——塞进无关
//! 记忆，模型会顺着错前提推理。宁缺毋滥 + 理由可见，等于给
//! 模型一份「已核对过」的短清单，而不是一堆石子。

use crate::search::SearchHit;
use crate::text::{near_dup, tokenize};
use std::collections::HashSet;

/// 门控参数（默认值即生产口径，调用方可调）。
#[derive(Debug, Clone)]
pub struct GateConfig {
    /// 断崖判定：相邻分数比低于此值视为断层（0.55 = 后一条
    /// 不足前一条的 55%）。
    pub cliff_ratio: f64,
    /// 断崖切除至少保留条数（防一刀切到只剩 1 条）。
    pub min_keep: usize,
    /// 绝对下限：rank 低于 top 的此比例直接拦截。
    pub floor_ratio: f64,
    /// 否定压制系数（命中否定证据时 rank 乘此值再重排）。
    pub negation_factor: f64,
    /// MMR 多样性权重：与已选集合近重复时拦截（near_dup 判定）。
    pub dedup: bool,
}

impl Default for GateConfig {
    fn default() -> Self {
        GateConfig {
            cliff_ratio: 0.55,
            min_keep: 2,
            floor_ratio: 0.18,
            negation_factor: 0.35,
            dedup: true,
        }
    }
}

/// 一条候选的门控裁决（保留或拦截 + 理由，控制台直接展示）。
#[derive(Debug, Clone, PartialEq)]
pub struct GateDecision {
    pub node_id: String,
    pub kept: bool,
    pub reason: String,
    /// 门控后有效分（否定压制后；拦截条为压制后分）。
    pub effective_rank: f64,
}

/// 通用否定/失效功能词：节点正文里与查询词同句出现时，说明
/// 该节点对查询主题给出的是「不是/没有/已取消」类证据，
/// 不能当正面记忆注入（除非查询本身在问否定，如「为什么取消」）。
const NEGATION_MARKERS: &[&str] = &[
    "不是", "并非", "没有", "未曾", "取消", "作废", "已删除", "不再",
    "禁止", "错误", "记错", "已取代", "已被取代", "过期", "失效",
    "not ", "never", "cancelled", "canceled", "deprecated", "invalid",
];

/// 查询本身在问否定/取消时，否定证据正是答案，不压制。
fn query_asks_negation(query: &str) -> bool {
    ["为什么取消", "为何取消", "是不是没有", "有没有取消", "为什么没有",
     "为何没有", "取消了吗", "作废了吗", "失效了吗"]
        .iter()
        .any(|p| query.contains(p))
}

/// 节点是否对查询主题给出否定证据：任一查询实词与否定词
/// 出现在同一句（按 。；;.!?\n 切句）即算。
fn has_negation_evidence(body: &str, query_terms: &HashSet<String>) -> bool {
    if query_terms.is_empty() {
        return false;
    }
    for sentence in body.split(['。', '；', ';', '.', '!', '?', '\n']) {
        let low = sentence.to_lowercase();
        if !NEGATION_MARKERS.iter().any(|m| low.contains(m)) {
            continue;
        }
        if query_terms.iter().any(|t| t.chars().count() >= 2 && low.contains(t.as_str())) {
            return true;
        }
    }
    false
}

/// 门控召回：输入已排序候选（rank 降序），输出保留集（仍降序）
/// 与逐条裁决。纯函数、无状态、可单测。
pub fn gate_recall(
    query: &str,
    hits: Vec<SearchHit>,
    cfg: &GateConfig,
) -> (Vec<SearchHit>, Vec<GateDecision>) {
    if hits.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let query_terms: HashSet<String> = tokenize(query).into_iter().collect();
    let ask_neg = query_asks_negation(query);

    // 1) 否定证据压制：先算有效分再重排（压制不是删除——
    //    压完仍够强可保留，但理由里标注）。
    let mut scored: Vec<(SearchHit, f64, bool)> = hits
        .into_iter()
        .map(|h| {
            let neg = !ask_neg && has_negation_evidence(&h.node.body, &query_terms);
            let eff = if neg { h.rank * cfg.negation_factor } else { h.rank };
            (h, eff, neg)
        })
        .collect();
    scored.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

    let top = scored[0].1.max(f64::EPSILON);
    let mut kept: Vec<SearchHit> = Vec::new();
    let mut decisions: Vec<GateDecision> = Vec::new();
    let mut prev_eff: Option<f64> = None;
    let mut cliff_cut = false;

    for (hit, eff, neg) in scored {
        let id = hit.node.id.clone();
        // 2) 绝对下限拦截
        if eff < top * cfg.floor_ratio && kept.len() >= cfg.min_keep {
            decisions.push(GateDecision {
                node_id: id, kept: false, effective_rank: eff,
                reason: format!("低于门控下限（{:.3} < top×{:.2}）：弱相关不注入", eff, cfg.floor_ratio),
            });
            continue;
        }
        // 3) 断崖拦截：一旦断层，后面整段都是噪声尾巴
        if cliff_cut {
            decisions.push(GateDecision {
                node_id: id, kept: false, effective_rank: eff,
                reason: "位于分数断崖之后：噪声尾巴整段拦截".to_string(),
            });
            continue;
        }
        if let Some(prev) = prev_eff {
            if kept.len() >= cfg.min_keep && prev > 0.0 && eff / prev < cfg.cliff_ratio {
                cliff_cut = true;
                decisions.push(GateDecision {
                    node_id: id, kept: false, effective_rank: eff,
                    reason: format!("分数断崖（{:.3}→{:.3}，比 {:.2} < {:.2}）：断层后不凑数", prev, eff, eff / prev, cfg.cliff_ratio),
                });
                continue;
            }
        }
        // 4) 近重复多样性：与已选任一条 near_dup 则拦截
        if cfg.dedup && kept.iter().any(|k: &SearchHit| near_dup(&k.node.body, &hit.node.body)) {
            decisions.push(GateDecision {
                node_id: id, kept: false, effective_rank: eff,
                reason: "与已保留记忆近重复：同义复述只留一条，省上下文".to_string(),
            });
            continue;
        }
        prev_eff = Some(eff);
        decisions.push(GateDecision {
            node_id: id, kept: true, effective_rank: eff,
            reason: if neg {
                "含否定证据已压制但仍够强：保留并标注，模型须按否定理解".to_string()
            } else {
                "通过门控：相关且非重复".to_string()
            },
        });
        kept.push(hit);
    }
    (kept, decisions)
}

/// 0.7.5-B K3 生产接线口：记忆注入前门控。纠正/记错拦截命中
/// 是记错本刻意召回（避开提示），绕过门控永不拦截；其余候选
/// 走 gate_recall（断崖/下限/近重复/否定压制），min_keep=1
/// 允许只注入 1 条不凑数。返回保留集（rank 降序）+ 裁决。
pub fn gate_injection_hits(
    query: &str,
    hits: Vec<SearchHit>,
) -> (Vec<SearchHit>, Vec<GateDecision>) {
    let (mut bypass, rest): (Vec<SearchHit>, Vec<SearchHit>) = hits
        .into_iter()
        .partition(|h| h.correction.is_some() || h.mistake_blocked.is_some());
    let cfg = GateConfig { min_keep: 1, ..GateConfig::default() };
    let (kept, decisions) = gate_recall(query, rest, &cfg);
    bypass.extend(kept);
    bypass.sort_by(|a, b| {
        b.rank.partial_cmp(&a.rank).unwrap_or(std::cmp::Ordering::Equal)
    });
    (bypass, decisions)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::search::Node;

    fn hit(id: &str, body: &str, rank: f64) -> SearchHit {
        SearchHit {
            node: Node::new(id, body),
            rank, bm25: rank, vec: 0.0, vec_src: "local".into(),
            temporal: None, superseded_facts: vec![], chain_hop: None,
            correction: None, mistake_blocked: None, anchor_id: None,
            shared_keys: vec![],
        }
    }

    /// 同题对照（通用合成集，非任何真题）：基线 top-k 全注入 vs
    /// V11 门控。候选含 2 条真相关、1 条否定误召、1 条近重复、
    /// 2 条断崖后噪声。断言门控 precision 严格更高且不丢真相关。
    #[test]
    fn gate_beats_topk_baseline_same_candidates() {
        let q = "团队协作房间码怎么设置";
        let cands = vec![
            hit("a", "团队协作房间码由队长在房间页设置，可自定义四到十二位。", 10.0),
            hit("b", "房间码设置后队员凭码加入团队协作房间。", 9.2),
            hit("neg", "团队协作房间码设置功能已取消，不再提供。", 8.8),
            hit("dup", "团队协作房间码由队长在房间页设置，可自定义四到十二位。", 8.5),
            hit("noise1", "食堂菜单本周更新，房间空调维修通知。", 2.0),
            hit("noise2", "设置页面壁纸更换方法。", 1.6),
        ];
        let relevant: HashSet<&str> = ["a", "b"].into_iter().collect();
        // 基线：top-6 全注入
        let base_precision = cands.iter().filter(|h| relevant.contains(h.node.id.as_str())).count() as f64
            / cands.len() as f64;
        let (kept, decisions) = gate_recall(q, cands, &GateConfig::default());
        let kept_ids: Vec<&str> = kept.iter().map(|h| h.node.id.as_str()).collect();
        let gate_precision = kept.iter().filter(|h| relevant.contains(h.node.id.as_str())).count() as f64
            / kept.len().max(1) as f64;
        assert!(kept_ids.contains(&"a") && kept_ids.contains(&"b"), "真相关不得丢: {kept_ids:?}");
        assert!(gate_precision > base_precision, "门控 precision {gate_precision} 须 > 基线 {base_precision}");
        assert_eq!(decisions.len(), 6, "逐条裁决齐全");
        assert!(decisions.iter().all(|d| !d.reason.is_empty()), "每条有理由");
    }

    #[test]
    fn query_asking_negation_not_suppressed() {
        let cands = vec![
            hit("a", "房间码设置功能已取消，原因是安全整改。", 10.0),
            hit("b", "房间码设置入口在房间页。", 9.0),
        ];
        let (kept, _) = gate_recall("房间码设置为什么取消", cands, &GateConfig::default());
        assert!(kept.iter().any(|h| h.node.id == "a"), "问取消时否定证据是答案");
    }

    #[test]
    fn empty_and_single() {
        let (k, d) = gate_recall("x", vec![], &GateConfig::default());
        assert!(k.is_empty() && d.is_empty());
        let (k, _) = gate_recall("房间码", vec![hit("a", "房间码设置", 1.0)], &GateConfig::default());
        assert_eq!(k.len(), 1);
    }

    #[test]
    fn injection_gate_bypasses_correction_and_cuts_tail() {
        let mut corr = hit("corr", "旧说法已被纠正", 0.5);
        corr.correction = Some(crate::search::Correction {
            wrong: "旧说法".into(), correct: "新说法".into(), source: Some("手动".into()),
        });
        let cands = vec![
            hit("a", "团队协作房间码由队长设置", 10.0),
            hit("noise", "食堂菜单更新通知", 1.0),
            corr,
        ];
        let (kept, dec) = gate_injection_hits("团队协作房间码", cands);
        let ids: Vec<&str> = kept.iter().map(|h| h.node.id.as_str()).collect();
        assert!(ids.contains(&"a") && ids.contains(&"corr"), "纠正命中不得被门控拦截: {ids:?}");
        assert!(!ids.contains(&"noise"), "断崖噪声尾巴应拦截: {ids:?}");
        assert!(dec.iter().any(|d| d.node_id == "noise" && !d.kept));
    }
}
