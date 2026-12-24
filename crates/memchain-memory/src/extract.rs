//! 记忆节点提炼：sidecar `extractNodes` 纯逻辑迁移（不碰 DB）。
//!
//! 口径与 sidecar 现行逐项对齐：
//! - 消息文本 trim 后 JS 长度 < 8、闲聊整句、或 norm 与已有节点
//!   正文相同 → 跳过；
//! - [`summarize_node`] 总结后与已有正文近重复 → 跳过，
//!   但突破节点不去重（近重复判定绕过；norm 完全相同仍在
//!   上一步被跳过，与 sidecar 一致）；
//! - 语义键 keys：同义词表命中（`SYN_GROUPS` 成员、长词优先、
//!   同长按在原文中首次出现位置）+ 高频词（分词长度 > 1 计数，
//!   剔除含停用字的词与已被同义词覆盖的词，频次优先、同频按
//!   首次出现位置），合计取 5；
//! - tags：突破标记 + 决策词（固定词表按表序）+ keys，去重取 4；
//! - kind：突破 → `TAG 突破点`，score >= 55 → `TAG 关键点`，
//!   其余 `RAG 语义点`；layer 恒 `L1`（SLC 重分层归调用方）；
//! - 父链：新节点依次挂上一新节点，`parent_index` 为上一新节点
//!   在返回数组中的下标，首个新节点为 -1（表示用调用方传入的
//!   parentId）；节点 id 由调用方生成，本模块不回 id；
//! - 本批新节点正文立即并入已有集合，后续消息同口径去重。

use std::collections::HashSet;

use crate::query::SYN_GROUPS;
use crate::priority::{priority_of, worth_remembering};
use crate::text::{is_chatter, near_dup, norm_text, summarize_node, tokenize, STOP};
use crate::{js_len, js_trim};

/// 提炼输入的一条消息（sidecar messages 行的 role/text/created）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractMessage {
    pub role: String,
    pub text: String,
    /// 消息创建时间（毫秒）；0 表示缺失，用调用方传入的兜底时间。
    pub created: i64,
}

/// 提炼出的一个记忆节点（无 id/session/parent id，见模块说明）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedNode {
    pub title: String,
    pub body: String,
    pub kind: String,
    pub tags: Vec<String>,
    pub sem_keys: Vec<String>,
    pub score: i64,
    /// 优先级 P0/P1/P2（P3 已被提炼门过滤，不建节点）。
    pub priority: String,
    /// 恒为 `L1`（与 sidecar 建节点时一致，重分层归调用方）。
    pub layer: String,
    /// 上一新节点在返回数组中的下标；-1 表示挂调用方的 parentId。
    pub parent_index: i64,
    pub created: i64,
}

/// 决策词表（sidecar extractNodes 内固定顺序，tags 组成）。
const DECISION_WORDS: &[&str] = &[
    "决定", "目标", "重要", "记住", "方案", "结论", "问题", "修复", "完成", "计划",
];

/// 语义键生成：同义词命中 + 高频词，取 5（口径见模块说明）。
/// 语义键生成（公开口径）：手动建节点/语义修改后重生成，
/// 旧正文的键不残留召回。
pub fn extract_sem_keys(text: &str) -> Vec<String> {
    extract_keys(text)
}

fn extract_keys(text: &str) -> Vec<String> {
    // 高频词计数：保首次出现序（JS Object.entries 对非整数键的
    // 插入序 + 稳定排序；同频同位置时以此定序，不随机）
    let mut freq: Vec<(String, usize)> = Vec::new();
    for t in tokenize(text) {
        if js_len(&t) > 1 {
            match freq.iter_mut().find(|(k, _)| *k == t) {
                Some(entry) => entry.1 += 1,
                None => freq.push((t, 1)),
            }
        }
    }
    // 同义词表命中：去重后长词优先、同长按首次出现位置
    let mut known: Vec<String> = Vec::new();
    for w in SYN_GROUPS.iter().flat_map(|g| g.iter()) {
        if js_len(w) >= 2 && text.contains(w) && !known.iter().any(|k| k == w) {
            known.push(w.to_string());
        }
    }
    known.sort_by(|a, b| {
        js_len(b)
            .cmp(&js_len(a))
            .then_with(|| text.find(a.as_str()).cmp(&text.find(b.as_str())))
    });
    // 高频词：剔除含停用字、已被同义词覆盖的；频次优先、
    // 同频按首次出现位置（分词小写化后原文找不到时 find 为
    // None，排序位置与 JS indexOf 的 -1 同为最前）
    let mut grams: Vec<(String, usize)> = freq
        .into_iter()
        .filter(|(t, _)| {
            !t.chars().any(|c| STOP.contains(c)) && !known.iter().any(|w| w.contains(t.as_str()))
        })
        .collect();
    grams.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| text.find(a.0.as_str()).cmp(&text.find(b.0.as_str())))
    });
    known
        .into_iter()
        .chain(grams.into_iter().map(|(t, _)| t))
        .take(5)
        .collect()
}

/// 把一批会话消息提炼为记忆节点（sidecar `extractNodes` 纯逻辑）。
///
/// `existing_bodies` 为该会话已有节点正文（去重基准）；
/// `fallback_created_ms` 为消息 created 缺失（0）时的兜底时间
/// （sidecar `m.created || Date.now()`）。
pub fn extract_nodes(
    messages: &[ExtractMessage],
    existing_bodies: &[String],
    fallback_created_ms: i64,
) -> Vec<ExtractedNode> {
    let mut existing_norm: HashSet<String> = existing_bodies.iter().map(|b| norm_text(b)).collect();
    let mut bodies: Vec<String> = existing_bodies.to_vec();
    let mut made: Vec<ExtractedNode> = Vec::new();
    for m in messages {
        let text = js_trim(&m.text);
        if js_len(text) < 8 || is_chatter(text) || existing_norm.contains(&norm_text(text)) {
            continue;
        }
        let sum = summarize_node(text, &m.role);
        // 提炼门：废话/低价值闲谈不建节点（原文留在对话里，
        // 不进记忆/轨迹、不占上下文预算）
        if !worth_remembering(text, &m.role, sum.score, sum.breakthrough) {
            continue;
        }
        // 幂等：总结正文已存在（含突破节点）绝不重复建；突破只豁免
        // 近重复模糊判定，不豁免精确重复（每轮全量重提炼防污染）。
        if existing_norm.contains(&norm_text(&sum.body)) {
            continue;
        }
        if !sum.breakthrough && bodies.iter().any(|b| near_dup(b, &sum.body)) {
            continue;
        }
        let keys = extract_keys(text);
        let mut tags: Vec<String> = Vec::new();
        if sum.breakthrough {
            tags.push("突破".to_string());
        }
        for t in DECISION_WORDS
            .iter()
            .filter(|w| text.contains(**w))
            .map(|s| s.to_string())
            .chain(keys.iter().cloned())
        {
            if !tags.contains(&t) {
                tags.push(t);
            }
        }
        tags.truncate(4);
        let parent_index = if made.is_empty() {
            -1
        } else {
            (made.len() - 1) as i64
        };
        let kind = if sum.breakthrough {
            "TAG 突破点".to_string()
        } else if sum.score >= 55 {
            "TAG 关键点".to_string()
        } else {
            "RAG 语义点".to_string()
        };
        let priority = priority_of(&kind, sum.score, text).as_str().to_string();
        made.push(ExtractedNode {
            title: sum.title.clone(),
            body: sum.body.clone(),
            kind,
            priority,
            tags,
            sem_keys: keys,
            score: sum.score,
            layer: "L1".to_string(),
            parent_index,
            created: if m.created != 0 {
                m.created
            } else {
                fallback_created_ms
            },
        });
        existing_norm.insert(norm_text(text));
        existing_norm.insert(norm_text(&sum.body));
        bodies.push(sum.body);
    }
    made
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(role: &str, text: &str, created: i64) -> ExtractMessage {
        ExtractMessage {
            role: role.to_string(),
            text: text.to_string(),
            created,
        }
    }

    #[test]
    fn breakthrough_node_not_deduped() {
        // 已有正文与新总结近重复，但含突破信号 → 不去重、建突破点
        let existing = vec!["根因终于找到，验证通过，缓存上限问题已解决。".to_string()];
        let nodes = extract_nodes(
            &[msg(
                "user",
                "根因终于找到，验证通过，缓存上限问题已解决。",
                100,
            )],
            &existing,
            999,
        );
        // norm 与已有正文完全相同仍按 sidecar 口径跳过（上一步拦截）
        assert!(nodes.is_empty(), "norm 完全相同应跳过：{nodes:?}");
        // 文本不同但总结近重复 + 突破 → 建节点
        let nodes = extract_nodes(
            &[msg(
                "user",
                "记录一下：根因终于找到，验证通过，缓存上限问题已解决，决定改为分层缓存方案。",
                100,
            )],
            &existing,
            999,
        );
        assert_eq!(nodes.len(), 1, "{nodes:?}");
        assert_eq!(nodes[0].kind, "TAG 突破点");
        assert_eq!(nodes[0].tags.first().map(String::as_str), Some("突破"));
        assert_eq!(nodes[0].layer, "L1");
        assert_eq!(nodes[0].parent_index, -1);
        assert_eq!(nodes[0].created, 100);
    }

    #[test]
    fn reextract_breakthrough_is_idempotent() {
        let text = "先排查了三轮都没有定位。根因终于找到，验证通过，缓存上限问题已解决。后续还要观察一周指标变化并记录结果。";
        let first = extract_nodes(&[msg("user", text, 100)], &[], 999);
        assert_eq!(first.len(), 1, "{first:?}");
        let bodies: Vec<String> = first.iter().map(|n| n.body.clone()).collect();
        for _ in 0..3 {
            assert!(extract_nodes(&[msg("user", text, 100)], &bodies, 999).is_empty());
        }
    }

    #[test]
    fn near_dup_and_existing_norm_skipped() {
        let existing = vec!["青岚计划的预算定为三千五百元，负责人是陈晓峰。".to_string()];
        // 近重复（非突破）：总结与已有正文高度重合 → 跳过
        let nodes = extract_nodes(
            &[msg(
                "user",
                "青岚计划的预算定为三千五百元，负责人是陈晓峰，记一下。",
                100,
            )],
            &existing,
            999,
        );
        assert!(nodes.is_empty(), "近重复应跳过：{nodes:?}");
        // 本批内重复：第一条建、第二条同文跳过
        let text = "雾桥项目的会议地点定在报告厅，目标人数是八十人。";
        let nodes = extract_nodes(&[msg("user", text, 100), msg("user", text, 200)], &[], 999);
        assert_eq!(nodes.len(), 1, "{nodes:?}");
        // 数字不同不是近重复：预算金额不同必须建新节点
        let nodes = extract_nodes(
            &[msg(
                "user",
                "青岚计划的预算定为8200元，负责人是陈晓峰，已经确认记录在案。",
                100,
            )],
            &["青岚计划的预算定为3500元，负责人是陈晓峰，已经确认记录在案。".to_string()],
            999,
        );
        assert_eq!(nodes.len(), 1, "数字不同不去重：{nodes:?}");
    }

    #[test]
    fn chatter_and_short_skipped() {
        let nodes = extract_nodes(
            &[
                msg("user", "好的。", 100),
                msg("assistant", "收到，谢谢！", 200),
                msg("user", "短句", 300),
                msg("user", "  嗯  ", 400),
                msg("user", "没问题。", 500),
            ],
            &[],
            999,
        );
        assert!(nodes.is_empty(), "闲聊/短句不建节点：{nodes:?}");
    }

    #[test]
    fn keys_and_tags_generation() {
        let nodes = extract_nodes(
            &[msg(
                "user",
                "决定青岚计划的预算和经费额度，负责人陈晓峰负责预算确认，截止日期是下周五。目标是本周完成预算表3500元明细确认。",
                100,
            )],
            &[],
            999,
        );
        assert_eq!(nodes.len(), 1, "{nodes:?}");
        let n = &nodes[0];
        // 同义词命中长词优先：经费额度(4) 在 预算/负责人/截止日期(4/3/4) 之前组
        assert!(
            n.sem_keys.contains(&"经费额度".to_string()),
            "keys={:?}",
            n.sem_keys
        );
        assert!(
            n.sem_keys.contains(&"预算".to_string()),
            "keys={:?}",
            n.sem_keys
        );
        assert!(
            n.sem_keys.contains(&"负责人".to_string()),
            "keys={:?}",
            n.sem_keys
        );
        assert!(n.sem_keys.len() <= 5);
        // keys 不含停用字词（如「的预」「算和」这类二元组被剔除）
        for k in &n.sem_keys {
            assert!(
                !k.chars().any(|c| STOP.contains(c)),
                "key 含停用字：{k} keys={:?}",
                n.sem_keys
            );
        }
        // tags：决策词「决定」在前，合计 ≤4
        assert_eq!(n.tags.first().map(String::as_str), Some("决定"));
        assert!(n.tags.len() <= 4);
        // 长决策文本 score 高 → TAG 关键点
        assert_eq!(n.kind, "TAG 关键点", "score={}", n.score);
        assert!(n.score >= 55);
    }

    #[test]
    fn parent_chain_and_created_fallback() {
        let nodes = extract_nodes(
            &[
                msg(
                    "user",
                    "雾桥项目的会议地点定在报告厅，目标人数是八十人。",
                    0,
                ),
                msg("user", "好的。", 200),
                msg(
                    "assistant",
                    "星野课程的考试安排在周三下午，地点是实验楼三层。",
                    300,
                ),
            ],
            &[],
            4242,
        );
        assert_eq!(nodes.len(), 2, "{nodes:?}");
        assert_eq!(nodes[0].parent_index, -1, "首个挂调用方 parentId");
        assert_eq!(nodes[0].created, 4242, "created 缺失用兜底时间");
        assert_eq!(nodes[1].parent_index, 0, "第二个挂上一新节点");
        assert_eq!(nodes[1].created, 300);
        assert!(nodes.iter().all(|n| n.layer == "L1"));
    }

    #[test]
    fn plain_chatter_not_remembered_but_semantic_fact_is() {
        // 低价值闲谈不建节点（不是所有都记住）
        let nodes = extract_nodes(
            &[msg("assistant", "今天下午去图书馆借了三本书回来慢慢看。", 100)],
            &[],
            999,
        );
        assert!(nodes.is_empty(), "闲谈不应建节点：{nodes:?}");
        // 有信息量的语义事实建 RAG 点，优先级 P2
        let nodes = extract_nodes(
            &[msg(
                "assistant",
                "向量检索用余弦相似度衡量语义接近程度，维度越高表达越细，但计算成本也随之上升，需要在召回率和延迟之间权衡取舍。",
                100,
            )],
            &[],
            999,
        );
        assert_eq!(nodes.len(), 1, "{nodes:?}");
        assert_eq!(nodes[0].kind, "RAG 语义点", "score={}", nodes[0].score);
        assert!(nodes[0].score < 55);
    }

    #[test]
    fn filler_mixed_message_keeps_only_key_sentence() {
        let nodes = extract_nodes(
            &[msg(
                "user",
                "哈哈好的。决定把青岚计划预算定为三千五百元，负责人陈晓峰。希望对你有帮助。你觉得怎么样？",
                100,
            )],
            &[],
            999,
        );
        assert_eq!(nodes.len(), 1, "{nodes:?}");
        assert!(nodes[0].body.contains("预算定为三千五百元"), "{}", nodes[0].body);
        assert!(!nodes[0].body.contains("哈哈"), "废话应过滤：{}", nodes[0].body);
        assert!(!nodes[0].body.contains("希望对你有帮助"), "{}", nodes[0].body);
        assert!(["P0", "P1"].contains(&nodes[0].priority.as_str()), "{}", nodes[0].priority);
    }
}
