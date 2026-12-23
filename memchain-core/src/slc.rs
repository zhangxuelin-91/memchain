//! SLC（分层缓存）调度纯逻辑：L1/L2/L3 分层判定 + 超预算降级回收顺序。
//!
//! 纯函数、无 IO、无时钟：输入条目快照与 token 预算，输出回收计划，
//! 由调用方（sidecar / 壳）执行真正的删片段/压摘要。原始事件流只追加不修改，
//! 这里动的只是注入窗口里的缓存形态。
//!
//! 分层阈值与 sidecar 记忆引擎对齐（`extractNodes`）：距最新消息
//! `from_end <= 4 → L1`（近期原文）、`<= 12 → L2`（摘要）、其余 `L3`（索引）。
//!
//! 降级回收顺序（严格分相位，前一相位耗尽仍超预算才进入下一相位）：
//! 1. **先清 RAG 片段**——语义补漏片段可再生，整段移出窗口，省全量 token；
//! 2. **再 L1 远端压 L2**——L1 中离最新最远的原文压成摘要；
//! 3. **最后压 L2**——已有 L2 摘要再压成 L3 索引级。
//! L3 的 TAG 索引永不回收（因果链主干）；三相位后仍超预算时计划标记
//! `satisfied=false`，交调用方决定（扩预算/截断注入），不在此静默丢主干。

/// SLC 层级：L1 近期原文 / L2 摘要 / L3 索引。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Layer {
    L1,
    L2,
    L3,
}

impl Layer {
    pub fn as_str(&self) -> &'static str {
        match self {
            Layer::L1 => "L1",
            Layer::L2 => "L2",
            Layer::L3 => "L3",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "L1" => Some(Layer::L1),
            "L2" => Some(Layer::L2),
            "L3" => Some(Layer::L3),
            _ => None,
        }
    }
}

/// 记忆点种类：TAG 因果链关键点 / RAG 语义补漏片段。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemKind {
    Tag,
    Rag,
}

/// SLC 调度参数。默认值对齐 sidecar 现行阈值。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SlcConfig {
    /// `from_end <= l1_window` 判 L1（默认 4）。
    pub l1_window: usize,
    /// `from_end <= l2_window` 判 L2（默认 12），其余 L3。
    pub l2_window: usize,
    /// L1 压 L2 后保留比例（千分比，默认 250 = 摘要约为原文 1/4）。
    pub l1_to_l2_keep_per_mille: u32,
    /// L2 再压（至 L3 索引级）后保留比例（千分比，默认 250）。
    pub l2_compress_keep_per_mille: u32,
}

impl Default for SlcConfig {
    fn default() -> Self {
        Self {
            l1_window: 4,
            l2_window: 12,
            l1_to_l2_keep_per_mille: 250,
            l2_compress_keep_per_mille: 250,
        }
    }
}

/// 按距最新消息的距离判层。`from_end` 为 1 基（最新一条 = 1，
/// 与 sidecar 的 `msgs.length - idx` 一致）；传 0 按 1 处理。
pub fn classify(from_end: usize, config: &SlcConfig) -> Layer {
    let from_end = from_end.max(1);
    if from_end <= config.l1_window {
        Layer::L1
    } else if from_end <= config.l2_window {
        Layer::L2
    } else {
        Layer::L3
    }
}

/// 按 0 基下标 + 总数判层（`index = total - 1` 为最新一条）。
pub fn classify_index(index: usize, total: usize, config: &SlcConfig) -> Layer {
    classify(total.saturating_sub(index), config)
}

/// 参与调度的一条记忆缓存条目（快照，纯数据）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryItem {
    pub id: String,
    pub kind: ItemKind,
    pub layer: Layer,
    /// 当前形态占用的 token 数（L1 原文 / L2 摘要 / L3 索引各自的实际占用）。
    pub tokens: usize,
    /// 距最新消息的距离（1 基，越大越旧），相位内排序用。
    pub from_end: usize,
    /// 重要度分（sidecar 打分 0..=100），相位内同层同龄时低分先回收。
    pub score: u32,
}

impl MemoryItem {
    pub fn new(
        id: impl Into<String>,
        kind: ItemKind,
        layer: Layer,
        tokens: usize,
        from_end: usize,
        score: u32,
    ) -> Self {
        Self {
            id: id.into(),
            kind,
            layer,
            tokens,
            from_end,
            score,
        }
    }
}

/// 单步回收动作。计划中动作严格按相位顺序排列：
/// 全部 `EvictRag` → 全部 `CompressL1ToL2` → 全部 `CompressL2`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ReclaimAction {
    /// 相位 1：清掉一条 RAG 片段（移出注入窗口，可由检索再生）。
    EvictRag { id: String, saved_tokens: usize },
    /// 相位 2：L1 远端原文压成 L2 摘要。
    CompressL1ToL2 { id: String, saved_tokens: usize },
    /// 相位 3：L2 摘要再压至 L3 索引级。
    CompressL2 { id: String, saved_tokens: usize },
}

impl ReclaimAction {
    pub fn id(&self) -> &str {
        match self {
            ReclaimAction::EvictRag { id, .. }
            | ReclaimAction::CompressL1ToL2 { id, .. }
            | ReclaimAction::CompressL2 { id, .. } => id,
        }
    }

    pub fn saved_tokens(&self) -> usize {
        match self {
            ReclaimAction::EvictRag { saved_tokens, .. }
            | ReclaimAction::CompressL1ToL2 { saved_tokens, .. }
            | ReclaimAction::CompressL2 { saved_tokens, .. } => *saved_tokens,
        }
    }

    /// 相位序号 1/2/3，用于校验顺序。
    pub fn phase(&self) -> u8 {
        match self {
            ReclaimAction::EvictRag { .. } => 1,
            ReclaimAction::CompressL1ToL2 { .. } => 2,
            ReclaimAction::CompressL2 { .. } => 3,
        }
    }
}

/// 回收计划：动作序列 + 预算账目。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReclaimPlan {
    pub actions: Vec<ReclaimAction>,
    pub tokens_before: usize,
    /// 执行全部动作后的预计占用。
    pub tokens_after: usize,
    pub budget_tokens: usize,
    /// 计划执行后是否回到预算内；`false` 表示三相位耗尽仍超预算。
    pub satisfied: bool,
}

/// 生成降级回收计划：占用超预算时，按「清 RAG → L1 远端压 L2 → 压 L2」
/// 顺序逐条回收，刚回到预算内即停（不多回收）。
///
/// 相位内排序（确定性）：层越深越先（L3→L2→L1，仅相位 1 跨层）、
/// 越旧（`from_end` 越大）越先、重要度越低越先、`id` 字典序兜底。
/// 相位 2 只动 L1 条目（远端优先）；相位 3 只动原 L2 条目
/// （本轮刚由 L1 压下的不在同轮二次压缩）。
pub fn plan_reclaim(items: &[MemoryItem], budget_tokens: usize, config: &SlcConfig) -> ReclaimPlan {
    let tokens_before: usize = items.iter().map(|i| i.tokens).sum();
    let mut plan = ReclaimPlan {
        actions: Vec::new(),
        tokens_before,
        tokens_after: tokens_before,
        budget_tokens,
        satisfied: tokens_before <= budget_tokens,
    };
    if plan.satisfied {
        return plan;
    }

    // 相位 1：清 RAG 片段（任意层），省全量。
    let mut rag: Vec<&MemoryItem> = items.iter().filter(|i| i.kind == ItemKind::Rag).collect();
    sort_candidates(&mut rag);
    for item in rag {
        if plan.tokens_after <= budget_tokens {
            break;
        }
        apply(
            &mut plan,
            ReclaimAction::EvictRag {
                id: item.id.clone(),
                saved_tokens: item.tokens,
            },
        );
    }

    // 相位 2：L1 远端压 L2。此刻仍超预算 ⇒ RAG 已清完，剩下的是 TAG 主干，
    // 从 L1 里离最新最远的开始压（最新原文最后动）。
    if plan.tokens_after > budget_tokens {
        let mut l1: Vec<&MemoryItem> = items
            .iter()
            .filter(|i| i.layer == Layer::L1 && !already_acted(&plan, &i.id))
            .collect();
        sort_candidates(&mut l1);
        for item in l1 {
            if plan.tokens_after <= budget_tokens {
                break;
            }
            apply(
                &mut plan,
                ReclaimAction::CompressL1ToL2 {
                    id: item.id.clone(),
                    saved_tokens: saved_by_compression(item.tokens, config.l1_to_l2_keep_per_mille),
                },
            );
        }
    }

    // 相位 3：压原 L2（本轮 L1 压下的不二次压缩），越旧越先。
    if plan.tokens_after > budget_tokens {
        let mut l2: Vec<&MemoryItem> = items
            .iter()
            .filter(|i| i.layer == Layer::L2 && !already_acted(&plan, &i.id))
            .collect();
        sort_candidates(&mut l2);
        for item in l2 {
            if plan.tokens_after <= budget_tokens {
                break;
            }
            apply(
                &mut plan,
                ReclaimAction::CompressL2 {
                    id: item.id.clone(),
                    saved_tokens: saved_by_compression(
                        item.tokens,
                        config.l2_compress_keep_per_mille,
                    ),
                },
            );
        }
    }

    plan.satisfied = plan.tokens_after <= budget_tokens;
    plan
}

fn apply(plan: &mut ReclaimPlan, action: ReclaimAction) {
    plan.tokens_after = plan.tokens_after.saturating_sub(action.saved_tokens());
    plan.actions.push(action);
}

fn already_acted(plan: &ReclaimPlan, id: &str) -> bool {
    plan.actions.iter().any(|a| a.id() == id)
}

/// 相位内候选排序：深层先、旧先、低分先、id 兜底（全序、确定性）。
fn sort_candidates(items: &mut [&MemoryItem]) {
    items.sort_by(|a, b| {
        b.layer
            .cmp(&a.layer)
            .then_with(|| b.from_end.cmp(&a.from_end))
            .then_with(|| a.score.cmp(&b.score))
            .then_with(|| a.id.cmp(&b.id))
    });
}

/// 压缩节省量：保留 `keep_per_mille` 千分比（向上取整，至少留 1 token 索引），其余省下。
fn saved_by_compression(tokens: usize, keep_per_mille: u32) -> usize {
    if tokens == 0 {
        return 0;
    }
    let kept = ((tokens as u64 * keep_per_mille as u64).div_ceil(1000) as usize).max(1);
    tokens.saturating_sub(kept.min(tokens))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn item(id: &str, kind: ItemKind, layer: Layer, tokens: usize, from_end: usize) -> MemoryItem {
        MemoryItem::new(id, kind, layer, tokens, from_end, 50)
    }

    #[test]
    fn classify_boundaries_match_sidecar_thresholds() {
        let cfg = SlcConfig::default();
        // sidecar: fromEnd<=4 L1, <=12 L2, else L3
        assert_eq!(classify(1, &cfg), Layer::L1);
        assert_eq!(classify(4, &cfg), Layer::L1);
        assert_eq!(classify(5, &cfg), Layer::L2);
        assert_eq!(classify(12, &cfg), Layer::L2);
        assert_eq!(classify(13, &cfg), Layer::L3);
        assert_eq!(classify(10_000, &cfg), Layer::L3);
        assert_eq!(classify(0, &cfg), Layer::L1, "0 按最新一条处理");
        // 下标版：20 条消息，最后一条 L1、倒数第 5 条 L2、第一条 L3
        assert_eq!(classify_index(19, 20, &cfg), Layer::L1);
        assert_eq!(classify_index(15, 20, &cfg), Layer::L2);
        assert_eq!(classify_index(0, 20, &cfg), Layer::L3);
        // 自定义窗口
        let cfg = SlcConfig {
            l1_window: 2,
            l2_window: 3,
            ..SlcConfig::default()
        };
        assert_eq!(classify(2, &cfg), Layer::L1);
        assert_eq!(classify(3, &cfg), Layer::L2);
        assert_eq!(classify(4, &cfg), Layer::L3);
        // 层名往返
        for l in [Layer::L1, Layer::L2, Layer::L3] {
            assert_eq!(Layer::parse(l.as_str()), Some(l));
        }
        assert_eq!(Layer::parse("L4"), None);
    }

    #[test]
    fn layer_distribution_matches_slc_test_js_counts() {
        // 迁自 tests/slc-test.mjs 1a/1b/1c 的分层计数断言。
        // JS 版保留：它还覆盖因果预取计数/注入量/重启重建/延迟等
        // sidecar 集成面，纯分层计数不等价、不删。
        let cfg = SlcConfig::default();
        let counts = |total: usize| {
            let (mut l1, mut l2, mut l3) = (0, 0, 0);
            for i in 0..total {
                match classify_index(i, total, &cfg) {
                    Layer::L1 => l1 += 1,
                    Layer::L2 => l2 += 1,
                    Layer::L3 => l3 += 1,
                }
            }
            (l1, l2, l3)
        };
        assert_eq!(counts(20), (4, 8, 8), "20 条 L1=4/L2=8/L3=8");
        assert_eq!(counts(40), (4, 8, 28), "40 条旧节点降级 L3=28");
        // 最新 4 条 L1、次新 8 条 L2（20 条时下标 16..20 / 8..16）
        assert!((16..20).all(|i| classify_index(i, 20, &cfg) == Layer::L1));
        assert!((8..16).all(|i| classify_index(i, 20, &cfg) == Layer::L2));
    }

    #[test]
    fn under_budget_plans_nothing() {
        let items = vec![
            item("a", ItemKind::Rag, Layer::L3, 100, 30),
            item("b", ItemKind::Tag, Layer::L1, 100, 1),
        ];
        let plan = plan_reclaim(&items, 200, &SlcConfig::default());
        assert!(plan.actions.is_empty());
        assert!(plan.satisfied);
        assert_eq!(plan.tokens_before, 200);
        assert_eq!(plan.tokens_after, 200);
    }

    #[test]
    fn phase1_evicts_rag_first_and_stops_when_budget_met() {
        // 总 400，预算 300：清掉最旧的 RAG（100）即达标，TAG 原文/摘要不动。
        let items = vec![
            item("rag-new", ItemKind::Rag, Layer::L2, 100, 6),
            item("rag-old", ItemKind::Rag, Layer::L3, 100, 40),
            item("tag-l1", ItemKind::Tag, Layer::L1, 100, 2),
            item("tag-l2", ItemKind::Tag, Layer::L2, 100, 8),
        ];
        let plan = plan_reclaim(&items, 300, &SlcConfig::default());
        assert_eq!(
            plan.actions,
            vec![ReclaimAction::EvictRag {
                id: "rag-old".into(),
                saved_tokens: 100
            }]
        );
        assert!(plan.satisfied);
        assert_eq!(plan.tokens_after, 300);
    }

    #[test]
    fn degradation_order_is_rag_then_l1_far_end_then_l2() {
        // 构造必须走满三相位的账目（压缩保留 1/4）：
        // rag 100 + L1远 400 + L1近 400 + L2 400 = 1300，预算 500。
        // 相位1 清 rag →1200；相位2 压 L1远（省300）→900、压 L1近（省300）→600；
        // 仍 >500，相位3 压 L2（省300）→300 达标。
        let items = vec![
            item("tag-l2", ItemKind::Tag, Layer::L2, 400, 8),
            item("tag-l1-near", ItemKind::Tag, Layer::L1, 400, 1),
            item("rag-1", ItemKind::Rag, Layer::L2, 100, 7),
            item("tag-l1-far", ItemKind::Tag, Layer::L1, 400, 4),
        ];
        let plan = plan_reclaim(&items, 500, &SlcConfig::default());
        let seq: Vec<(u8, &str)> = plan.actions.iter().map(|a| (a.phase(), a.id())).collect();
        assert_eq!(
            seq,
            vec![
                (1, "rag-1"),
                (2, "tag-l1-far"), // L1 远端先于近端
                (2, "tag-l1-near"),
                (3, "tag-l2"), // 最后才压 L2
            ]
        );
        assert_eq!(plan.tokens_before, 1300);
        assert_eq!(plan.tokens_after, 300);
        assert!(plan.satisfied);
        // 相位单调不减（顺序的硬保证）
        assert!(plan
            .actions
            .windows(2)
            .all(|w| w[0].phase() <= w[1].phase()));
    }

    #[test]
    fn phase2_stops_before_touching_l2_when_budget_met() {
        // rag 100 + L1 400 + L2 400 = 900，预算 500：
        // 清 rag→800，压 L1 省 300→500 达标，L2 不动。
        let items = vec![
            item("rag-1", ItemKind::Rag, Layer::L3, 100, 20),
            item("tag-l1", ItemKind::Tag, Layer::L1, 400, 3),
            item("tag-l2", ItemKind::Tag, Layer::L2, 400, 9),
        ];
        let plan = plan_reclaim(&items, 500, &SlcConfig::default());
        let seq: Vec<(u8, &str)> = plan.actions.iter().map(|a| (a.phase(), a.id())).collect();
        assert_eq!(seq, vec![(1, "rag-1"), (2, "tag-l1")]);
        assert!(plan.satisfied);
        assert_eq!(plan.tokens_after, 500);
    }

    #[test]
    fn l3_tag_index_is_never_reclaimed_and_unsatisfied_is_flagged() {
        // 只有 L3 TAG 索引 + 一条 RAG：清完 RAG 仍超预算，
        // 也不许动 TAG 主干，计划如实标记 satisfied=false。
        let items = vec![
            item("rag-1", ItemKind::Rag, Layer::L3, 100, 30),
            item("tag-l3", ItemKind::Tag, Layer::L3, 900, 50),
        ];
        let plan = plan_reclaim(&items, 500, &SlcConfig::default());
        assert_eq!(
            plan.actions,
            vec![ReclaimAction::EvictRag {
                id: "rag-1".into(),
                saved_tokens: 100
            }]
        );
        assert!(!plan.satisfied);
        assert_eq!(plan.tokens_after, 900);
    }

    #[test]
    fn within_phase_oldest_and_lowest_score_first_deterministically() {
        // 同层 RAG：旧先；同龄低分先。预算只够清两条，验证前两条是谁。
        let mut a = item("rag-a", ItemKind::Rag, Layer::L2, 100, 10);
        a.score = 90;
        let mut b = item("rag-b", ItemKind::Rag, Layer::L2, 100, 10);
        b.score = 10;
        let c = item("rag-c", ItemKind::Rag, Layer::L2, 100, 11);
        let items = vec![a, b, c, item("tag", ItemKind::Tag, Layer::L1, 100, 1)];
        // 总 400 预算 200：清两条 RAG
        let plan = plan_reclaim(&items, 200, &SlcConfig::default());
        let ids: Vec<&str> = plan.actions.iter().map(|x| x.id()).collect();
        assert_eq!(ids, vec!["rag-c", "rag-b"]);
        assert!(plan.satisfied);
    }

    #[test]
    fn compression_savings_respect_keep_ratio() {
        // 保留 250‰：400→留100省300；3→留1（向上取整）省2；0→省0
        assert_eq!(saved_by_compression(400, 250), 300);
        assert_eq!(saved_by_compression(3, 250), 2);
        assert_eq!(saved_by_compression(0, 250), 0);
        assert_eq!(saved_by_compression(100, 1000), 0);
    }
}
