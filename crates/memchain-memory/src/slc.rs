//! SLC 预算感知分层与降级（TAG+RAG+SLC 的 SLC 层，纯逻辑）。
//!
//! 背景（docs/audit-20261224.md P1）：旧分层是固定数量——同会话
//! 新近排名 rank<4→L1、rank<12→L2、其余 L3（memchain-storage
//! `layer_for_rank`），与 1M 工作预算完全未联动：4 条巨型节点能
//! 把 L1 撑爆预算，100 条小节点在预算绰绰有余时也被压进 L3 索引
//! 丢原文形态；rebalance 降级也无自动触发判据。本模块把分层
//! 改为预算驱动，供调用方（core/storage）在提炼后重分层、超压
//! 时降级、以及决定要不要触发 rebalance 时调用；落库仍归调用方
//! （本 crate 零依赖、无状态，与 search 的 boosts 显式传入同口径）。
//!
//! 口径（与现行 sidecar/core/storage 契约一致，不另造一套）：
//! - 层级 L1 近期原文 / L2 摘要 / L3 索引；形态 token 估算
//!   `ceil(max(1, js_len(body)) * 占比)`，占比 L1=1、L2=1/4、
//!   L3=1/16（整数等价式，见 [`slc_form_tokens`]）；注入截断
//!   上限 800/240/80 字。常量与 memchain-storage `Layer` 同值，
//!   改一处必须改另一处（单测钉死数值）。
//! - 优先级 P0→P3（[`crate::priority_of`]）：P0 最后动、P3 先丢；
//!   kind 以 `TAG` 开头为 TAG 因果链主干，其余为 RAG 语义片段。
//! - fact 不可变：分层/降级只改形态层级，永不删节点；预算连
//!   全 L3 索引形态都装不下时如实报 `satisfied=false` 与溢出量，
//!   交调用方扩预算/截断注入，不静默丢主干。
//!
//! 三个入口：
//! - [`plan_budget_layers`]：全量预算感知分层（替代固定数量）。
//!   L1/L2 容量 = 预算 × 份额（默认 50%/35%，余量留 L3 索引与
//!   增长水位），按价值序（全部事实失效沉底→优先级→新近→
//!   高分→id；部分失效有现行事实不沉底）逐条放，
//!   放不下该层的跳过试后面的小条（与 `pack_injection` 同口径，
//!   不因一条过大堵死全队）；全程维护「已放形态 + 未放节点 L3
//!   保底 ≤ 预算」不变量，故只要全 L3 装得下，结果总量恒不超
//!   预算。最高价值节点可突破 L1/L2 份额（单条例外，仍受总量
//!   不变量约束），避免最重要的事实因份额被压深层。计划只依赖
//!   节点内容/优先级/时间，不依赖现层级 ⇒ 幂等：落库后重跑
//!   `changed=0`，不会来回翻层抖动；预算放大时旧 L3 的高价值
//!   节点可升回 L1（双向联动，不只降级）。
//! - [`plan_slc_demotion`]：超预算时的增量降级计划（rebalance
//!   本体）。严格相位：0 全部事实已失效节点→L3（旧版先清，
//!   不先动现行）1 清 RAG 片段→L3（可由检索再生）
//!   2 TAG 的 L1 远端→L2 3 原 L2→L3（快照层级，本轮刚压下的
//!   不二次压缩）；相位内 P3 先、旧先、低分先。触发线为预算
//!   本身，降到目标水位（默认预算 90%）即停——迟滞避免刚压完
//!   一条新节点就再次触发；未超预算时零动作。零节省的降级
//!   （极短正文各层形态同为 1 token）不做，无谓改层不落库。
//! - [`assess_slc_pressure`]：占用/利用率/是否应触发 rebalance
//!   的廉价判据，调用方在提炼/检索路径上可每次调用自动触发，
//!   不必等人工点 rebalance。
//!
//! 注意预算的作用域：预算是对「传入的节点集」而言。SLC 工作
//! 预算（默认 1M）是全库口径，调用方应传全库节点（或自行把
//! 预算摊到会话），不要每个会话各给一份 1M。

use std::collections::HashSet;

use crate::js_len;
use crate::priority::{priority_of, Priority};
use crate::search::Node;

/// SLC 工作预算默认值（1M token，申报口径；与 storage
/// `DEFAULT_BUDGET_TOKENS` / `/api/memory/slc` 一致）。
pub const SLC_DEFAULT_BUDGET_TOKENS: u64 = 1_000_000;

/// SLC 层级：L1 近期原文 / L2 摘要 / L3 索引。
/// 与 memchain-storage `Layer` 同契约（本 crate 零依赖不互引）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum SlcLayer {
    L1,
    L2,
    L3,
}

impl SlcLayer {
    pub fn as_str(&self) -> &'static str {
        match self {
            SlcLayer::L1 => "L1",
            SlcLayer::L2 => "L2",
            SlcLayer::L3 => "L3",
        }
    }

    pub fn parse(s: &str) -> Option<SlcLayer> {
        match s {
            "L1" => Some(SlcLayer::L1),
            "L2" => Some(SlcLayer::L2),
            "L3" => Some(SlcLayer::L3),
            _ => None,
        }
    }

    /// 注入对话时该层正文截断上限（字符数，与 storage capOf 一致）。
    pub fn inject_cap_chars(&self) -> usize {
        match self {
            SlcLayer::L1 => 800,
            SlcLayer::L2 => 240,
            SlcLayer::L3 => 80,
        }
    }
}

/// 某层形态的 token 估算：`ceil(max(1, js_len(body)) * 占比)`，
/// 占比 L1=1 / L2=1/4 / L3=1/16。用整数式与浮点式逐值等价
/// （1/4、1/16 为二进制精确分数），与 storage `form_tokens`、
/// core rebalance 的 formTokens 同口径。
pub fn slc_form_tokens(body: &str, layer: SlcLayer) -> u64 {
    let len = (js_len(body).max(1)) as u64;
    match layer {
        SlcLayer::L1 => len,
        SlcLayer::L2 => len.div_ceil(4),
        SlcLayer::L3 => len.div_ceil(16),
    }
}

/// SLC 预算参数。份额/水位均为千分比，构造后内部钳制：
/// `l1_share + l2_share <= 1000`（超出时先保 L1、压缩 L2 份额），
/// `demote_target_per_mille <= 1000`。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SlcBudgetConfig {
    /// 工作预算（token）。默认 1M。
    pub budget_tokens: u64,
    /// L1 原文形态容量占预算的千分比，默认 500（50%）。
    pub l1_share_per_mille: u32,
    /// L2 摘要形态容量占预算的千分比，默认 350（35%）；
    /// 其余留给 L3 索引形态与增长水位。
    pub l2_share_per_mille: u32,
    /// 降级目标水位（预算千分比），默认 900：超预算触发降级，
    /// 降到 90% 即停，留 10% 迟滞防反复触发。设 1000 = 刚回
    /// 预算内即停（旧 rebalance 口径）。
    pub demote_target_per_mille: u32,
}

impl Default for SlcBudgetConfig {
    fn default() -> Self {
        Self {
            budget_tokens: SLC_DEFAULT_BUDGET_TOKENS,
            l1_share_per_mille: 500,
            l2_share_per_mille: 350,
            demote_target_per_mille: 900,
        }
    }
}

impl SlcBudgetConfig {
    pub fn with_budget(budget_tokens: u64) -> Self {
        Self {
            budget_tokens,
            ..Self::default()
        }
    }

    fn l1_cap(&self) -> u64 {
        self.budget_tokens * u64::from(self.l1_share_per_mille.min(1000)) / 1000
    }

    fn l2_cap(&self) -> u64 {
        let l1 = self.l1_share_per_mille.min(1000);
        let l2 = self.l2_share_per_mille.min(1000 - l1);
        self.budget_tokens * u64::from(l2) / 1000
    }

    fn demote_target(&self) -> u64 {
        self.budget_tokens * u64::from(self.demote_target_per_mille.min(1000)) / 1000
    }
}

fn priority(node: &Node) -> Priority {
    priority_of(&node.kind, node.score.round() as i64, &node.body)
}

fn is_tag(node: &Node) -> bool {
    node.kind.starts_with("TAG")
}

/// 去重（保留首次出现，与 pack_injection 同口径）：重复 id 若
/// 双计 token 会把预算账算假、落库时还会互相覆盖层级。
fn dedupe<'a>(nodes: &'a [Node]) -> (Vec<&'a Node>, usize) {
    let mut seen: HashSet<&str> = HashSet::new();
    let uniq: Vec<&Node> = nodes
        .iter()
        .filter(|n| seen.insert(n.id.as_str()))
        .collect();
    let dropped = nodes.len() - uniq.len();
    (uniq, dropped)
}

/// 当前形态占用：未知层级字符串按 L3 索引形态计（与 core
/// rebalance 的 else 分支一致），且永不参与降级（已是最深）。
fn current_layer(node: &Node) -> SlcLayer {
    SlcLayer::parse(&node.layer).unwrap_or(SlcLayer::L3)
}

fn current_tokens(nodes: &[&Node]) -> u64 {
    nodes
        .iter()
        .map(|n| slc_form_tokens(&n.body, current_layer(n)))
        .fold(0u64, u64::saturating_add)
}

/// 全部事实已被新版取代的节点 id（与检索同一事实级口径，
/// search::fact_status_of）：SLC 价值序沉底/降级 phase0 用。
/// 部分失效节点有现行事实，不入集、不沉底。
fn fully_superseded_ids(uniq: &[&Node]) -> HashSet<String> {
    crate::search::fact_status_of(uniq).fully
}

/// 一条节点的分层结果（assignments 与输入去重后同序，调用方
/// 可直接整批落库）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlcAssignment {
    pub id: String,
    /// 现层级（无法解析的遗留值 = None，落库时必被纠正）。
    pub from: Option<SlcLayer>,
    pub to: SlcLayer,
    /// `to` 层形态的 token 占用。
    pub form_tokens: u64,
    pub priority: Priority,
}

/// 全量预算感知分层计划。`satisfied=false` 仅当全 L3 索引形态
/// 仍超预算（此时全部 L3、`overflow_tokens` 为超出量）；其余
/// 情况 `tokens_after <= budget_tokens` 恒成立。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlcLayerPlan {
    pub assignments: Vec<SlcAssignment>,
    pub tokens_before: u64,
    pub tokens_after: u64,
    pub budget_tokens: u64,
    pub l1_tokens: u64,
    pub l2_tokens: u64,
    pub l3_tokens: u64,
    pub l1_count: usize,
    pub l2_count: usize,
    pub l3_count: usize,
    /// 层级实际变化（含现层级无法解析）的条数；幂等重跑为 0。
    pub changed: usize,
    pub satisfied: bool,
    pub overflow_tokens: u64,
    pub duplicates_dropped: usize,
}

/// 全量预算感知分层：容量随预算缩放，价值序决定谁占浅层。
///
/// 价值序：全部事实失效沉底、优先级 P0→P3、同级新近优先
/// （created 大者先）、
/// 高分优先、id 字典序兜底（全序、确定性，与输入顺序无关）。
/// 先放 L1（容量 = 预算×L1 份额，最高价值一条可突破份额），
/// 再放 L2（容量 = 预算×L2 份额），余下 L3；每一步都守
/// 「已放 + 未放 L3 保底 ≤ 预算」不变量。
pub fn plan_budget_layers(nodes: &[Node], config: &SlcBudgetConfig) -> SlcLayerPlan {
    let (uniq, duplicates_dropped) = dedupe(nodes);
    let budget = config.budget_tokens;
    let tokens_before = current_tokens(&uniq);

    let forms: Vec<[u64; 3]> = uniq
        .iter()
        .map(|n| {
            [
                slc_form_tokens(&n.body, SlcLayer::L1),
                slc_form_tokens(&n.body, SlcLayer::L2),
                slc_form_tokens(&n.body, SlcLayer::L3),
            ]
        })
        .collect();
    let total_l3: u64 = forms.iter().map(|f| f[2]).fold(0, u64::saturating_add);

    let mut layer_of: Vec<SlcLayer> = vec![SlcLayer::L3; uniq.len()];
    if total_l3 <= budget {
        // 价值序下标：全部事实失效沉底（不占 L1/L2 抢现行
        // 事实的位置），其余按优先级→新近→高分→id
        // 全员 L1 都装得下时价值序无关，不付抽对成本
        let total_l1: u64 = forms.iter().map(|f| f[0]).fold(0, u64::saturating_add);
        let fully = if total_l1 <= config.l1_cap() && total_l1 <= budget {
            HashSet::new()
        } else {
            fully_superseded_ids(&uniq)
        };
        let mut order: Vec<usize> = (0..uniq.len()).collect();
        order.sort_by(|&a, &b| {
            fully
                .contains(&uniq[a].id)
                .cmp(&fully.contains(&uniq[b].id))
                .then_with(|| {
                    priority(uniq[a])
                        .rank()
                        .cmp(&priority(uniq[b]).rank())
                })
                .then_with(|| uniq[b].created.cmp(&uniq[a].created))
                .then_with(|| uniq[b].score.total_cmp(&uniq[a].score))
                .then_with(|| uniq[a].id.cmp(&uniq[b].id))
        });
        // committed = 已放形态 + 未放节点的 L3 保底，恒 <= budget
        let mut committed = total_l3;
        let place = |layer_of: &mut Vec<SlcLayer>,
                         committed: &mut u64,
                         idx: usize,
                         layer: SlcLayer,
                         cap_used: &mut u64,
                         cap: u64,
                         cap_exempt: bool|
         -> bool {
            let form = forms[idx][layer as usize];
            let delta = form.saturating_sub(forms[idx][2]);
            if !cap_exempt && cap_used.saturating_add(form) > cap {
                return false;
            }
            if committed.saturating_add(delta) > budget {
                return false;
            }
            *cap_used = cap_used.saturating_add(form);
            *committed = committed.saturating_add(delta);
            layer_of[idx] = layer;
            true
        };
        let mut l1_used = 0u64;
        for (pos, &i) in order.iter().enumerate() {
            // 最高价值一条突破 L1 份额（仍受总量不变量约束）
            place(
                &mut layer_of,
                &mut committed,
                i,
                SlcLayer::L1,
                &mut l1_used,
                config.l1_cap(),
                pos == 0,
            );
        }
        let mut l2_used = 0u64;
        for (pos, &i) in order.iter().enumerate() {
            if layer_of[i] != SlcLayer::L3 {
                continue;
            }
            // 最高价值一条同样突破 L2 份额：原文超总预算时至少保
            // 摘要形态，不因份额被压到索引层（仍受总量不变量约束）
            place(
                &mut layer_of,
                &mut committed,
                i,
                SlcLayer::L2,
                &mut l2_used,
                config.l2_cap(),
                pos == 0,
            );
        }
    }

    let mut plan = SlcLayerPlan {
        assignments: Vec::with_capacity(uniq.len()),
        tokens_before,
        tokens_after: 0,
        budget_tokens: budget,
        l1_tokens: 0,
        l2_tokens: 0,
        l3_tokens: 0,
        l1_count: 0,
        l2_count: 0,
        l3_count: 0,
        changed: 0,
        satisfied: total_l3 <= budget,
        overflow_tokens: total_l3.saturating_sub(budget),
        duplicates_dropped,
    };
    for (i, node) in uniq.iter().enumerate() {
        let to = layer_of[i];
        let form = forms[i][to as usize];
        let from = SlcLayer::parse(&node.layer);
        if from != Some(to) {
            plan.changed += 1;
        }
        plan.tokens_after = plan.tokens_after.saturating_add(form);
        match to {
            SlcLayer::L1 => {
                plan.l1_tokens = plan.l1_tokens.saturating_add(form);
                plan.l1_count += 1;
            }
            SlcLayer::L2 => {
                plan.l2_tokens = plan.l2_tokens.saturating_add(form);
                plan.l2_count += 1;
            }
            SlcLayer::L3 => {
                plan.l3_tokens = plan.l3_tokens.saturating_add(form);
                plan.l3_count += 1;
            }
        }
        plan.assignments.push(SlcAssignment {
            id: node.id.clone(),
            from,
            to,
            form_tokens: form,
            priority: priority(node),
        });
    }
    plan
}

/// 单步降级动作（phase 0/1/2/3 严格有序，见模块头）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlcDemotion {
    pub id: String,
    pub from: SlcLayer,
    pub to: SlcLayer,
    pub phase: u8,
    pub saved_tokens: u64,
    pub priority: Priority,
}

/// 增量降级计划。`satisfied` = 降级后回到预算内；
/// `reached_target` = 降到目标水位（迟滞线）以内。相位耗尽
/// 仍超预算时 `satisfied=false`、`overflow_tokens` 为超出量，
/// L3 的 TAG 主干永不回收、不删节点。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlcDemotionPlan {
    pub actions: Vec<SlcDemotion>,
    pub tokens_before: u64,
    pub tokens_after: u64,
    pub budget_tokens: u64,
    pub target_tokens: u64,
    pub satisfied: bool,
    pub reached_target: bool,
    pub overflow_tokens: u64,
    pub duplicates_dropped: usize,
}

/// 超预算增量降级（rebalance 本体）：未超预算零动作；超预算按
/// 「全失效→L3 / 清 RAG→L3 / TAG L1→L2 / 原 L2→L3」相位逐条降，降到
/// 目标水位即停（不多降）。相位内 P3 先、层深先、旧先、低分
/// 先、id 兜底——优先级压过层深，保证 P0 不先于 P3 被动。
pub fn plan_slc_demotion(nodes: &[Node], config: &SlcBudgetConfig) -> SlcDemotionPlan {
    let (uniq, duplicates_dropped) = dedupe(nodes);
    let budget = config.budget_tokens;
    let target = config.demote_target();
    let tokens_before = current_tokens(&uniq);
    let mut plan = SlcDemotionPlan {
        actions: Vec::new(),
        tokens_before,
        tokens_after: tokens_before,
        budget_tokens: budget,
        target_tokens: target,
        satisfied: tokens_before <= budget,
        reached_target: tokens_before <= target,
        overflow_tokens: tokens_before.saturating_sub(budget),
        duplicates_dropped,
    };
    if tokens_before <= budget {
        return plan;
    }

    // 相位 0 先清全部事实已失效节点（旧版不占浅层、先于
    // 现行被压）；1/2/3 同旧三相位。层级取快照，本轮已
    // 动作节点不二次压缩（acted 排除）。
    let fully = fully_superseded_ids(&uniq);
    let phases: [(u8, SlcLayer); 4] = [
        (0, SlcLayer::L3),
        (1, SlcLayer::L3),
        (2, SlcLayer::L2),
        (3, SlcLayer::L3),
    ];
    let mut acted: HashSet<&str> = HashSet::new();
    for (phase, to) in phases {
        let eligible = |n: &Node, l: SlcLayer| -> bool {
            !acted.contains(n.id.as_str())
                && match phase {
                    0 => fully.contains(&n.id) && l != SlcLayer::L3,
                    1 => !is_tag(n) && l != SlcLayer::L3,
                    2 => is_tag(n) && l == SlcLayer::L1,
                    _ => is_tag(n) && l == SlcLayer::L2,
                }
        };
        let mut cand: Vec<&Node> = uniq
            .iter()
            .copied()
            .filter(|n| eligible(n, current_layer(n)))
            .collect();
        cand.sort_by(|a, b| {
            priority(b)
                .rank()
                .cmp(&priority(a).rank()) // P3 先丢、P0 最后动
                .then_with(|| current_layer(b).cmp(&current_layer(a))) // 深层先
                .then_with(|| a.created.cmp(&b.created)) // 旧先
                .then_with(|| a.score.total_cmp(&b.score)) // 低分先
                .then_with(|| a.id.cmp(&b.id))
        });
        for node in cand {
            if plan.tokens_after <= target {
                break;
            }
            let from = current_layer(node);
            let saved =
                slc_form_tokens(&node.body, from).saturating_sub(slc_form_tokens(&node.body, to));
            if saved == 0 {
                continue; // 零节省不改层，避免无谓落库
            }
            plan.tokens_after = plan.tokens_after.saturating_sub(saved);
            acted.insert(node.id.as_str());
            plan.actions.push(SlcDemotion {
                id: node.id.clone(),
                from,
                to,
                phase,
                saved_tokens: saved,
                priority: priority(node),
            });
        }
        if plan.tokens_after <= target {
            break;
        }
    }
    plan.satisfied = plan.tokens_after <= budget;
    plan.reached_target = plan.tokens_after <= target;
    plan.overflow_tokens = plan.tokens_after.saturating_sub(budget);
    plan
}

/// SLC 压力评估：调用方自动触发 rebalance 的判据。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SlcPressure {
    pub tokens: u64,
    pub budget_tokens: u64,
    /// 利用率千分比（>1000 即超预算）；预算为 0 且有占用时为
    /// u32::MAX，零占用为 0。
    pub utilization_per_mille: u32,
    pub over_tokens: u64,
    /// 占用超预算 ⇒ 应触发降级（[`plan_slc_demotion`]）。
    pub should_rebalance: bool,
    pub l1_count: usize,
    pub l2_count: usize,
    pub l3_count: usize,
    /// 层级字符串无法解析的条数（按 L3 计占用，建议全量重分层纠正）。
    pub unknown_layer_count: usize,
    pub duplicates_dropped: usize,
}

pub fn assess_slc_pressure(nodes: &[Node], budget_tokens: u64) -> SlcPressure {
    let (uniq, duplicates_dropped) = dedupe(nodes);
    let tokens = current_tokens(&uniq);
    let (mut l1, mut l2, mut l3, mut unknown) = (0usize, 0usize, 0usize, 0usize);
    for n in &uniq {
        match SlcLayer::parse(&n.layer) {
            Some(SlcLayer::L1) => l1 += 1,
            Some(SlcLayer::L2) => l2 += 1,
            Some(SlcLayer::L3) => l3 += 1,
            None => {
                unknown += 1;
                l3 += 1;
            }
        }
    }
    let utilization_per_mille = if budget_tokens == 0 {
        if tokens == 0 {
            0
        } else {
            u32::MAX
        }
    } else {
        (tokens.saturating_mul(1000) / budget_tokens).min(u64::from(u32::MAX)) as u32
    };
    SlcPressure {
        tokens,
        budget_tokens,
        utilization_per_mille,
        over_tokens: tokens.saturating_sub(budget_tokens),
        should_rebalance: tokens > budget_tokens,
        l1_count: l1,
        l2_count: l2,
        l3_count: l3,
        unknown_layer_count: unknown,
        duplicates_dropped,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(id: &str, kind: &str, score: f64, layer: &str, created: i64, body_len: usize) -> Node {
        let mut n = Node::new(id, &"字".repeat(body_len));
        n.kind = kind.to_string();
        n.score = score;
        n.layer = layer.to_string();
        n.created = created;
        n
    }

    fn layer_of(plan: &SlcLayerPlan, id: &str) -> SlcLayer {
        plan.assignments.iter().find(|a| a.id == id).unwrap().to
    }

    #[test]
    fn form_tokens_match_storage_contract() {
        // 与 memchain-storage form_tokens / inject_cap 同值钉死
        assert_eq!(slc_form_tokens(&"字".repeat(100), SlcLayer::L1), 100);
        assert_eq!(slc_form_tokens(&"字".repeat(100), SlcLayer::L2), 25);
        assert_eq!(slc_form_tokens(&"字".repeat(100), SlcLayer::L3), 7);
        assert_eq!(slc_form_tokens("", SlcLayer::L3), 1);
        assert_eq!(SlcLayer::L1.inject_cap_chars(), 800);
        assert_eq!(SlcLayer::L2.inject_cap_chars(), 240);
        assert_eq!(SlcLayer::L3.inject_cap_chars(), 80);
        assert_eq!(SLC_DEFAULT_BUDGET_TOKENS, 1_000_000);
        for l in [SlcLayer::L1, SlcLayer::L2, SlcLayer::L3] {
            assert_eq!(SlcLayer::parse(l.as_str()), Some(l));
        }
        assert_eq!(SlcLayer::parse("L9"), None);
    }

    #[test]
    fn budget_scales_layer_capacity_not_fixed_count() {
        // 100 条同尺寸小节点：旧固定数量恒 4×L1+8×L2；预算分层
        // 随预算放大浅层容量放大（1M 时全部进 L1，原文不丢）
        let nodes: Vec<Node> = (0..100)
            .map(|i| node(&format!("n{i}"), "RAG 语义点", 45.0, "L3", i, 200))
            .collect();
        let small = plan_budget_layers(&nodes, &SlcBudgetConfig::with_budget(4_000));
        // L1 容量 2000 → 10 条；L2 先撞总量不变量（已放+L3 保底
        // ≤4000）→ 22 条（总量 3984），余 L3
        assert_eq!(
            (small.l1_count, small.l2_count, small.l3_count),
            (10, 22, 68)
        );
        assert_eq!(small.tokens_after, 3_984);
        assert!(small.satisfied && small.tokens_after <= 4_000, "{small:?}");
        let big = plan_budget_layers(&nodes, &SlcBudgetConfig::default());
        assert_eq!(big.l1_count, 100, "{big:?}");
        assert_eq!(big.tokens_after, 20_000);
        // 预算单调：均匀尺寸下预算越大浅层条数越多
        let mid = plan_budget_layers(&nodes, &SlcBudgetConfig::with_budget(40_000));
        assert!(small.l1_count < mid.l1_count && mid.l1_count <= big.l1_count);
        assert!(mid.tokens_after <= 40_000);
    }

    #[test]
    fn huge_nodes_cannot_blow_budget() {
        // 4 条巨型节点旧口径全 L1 = 1.2M > 1M 预算；预算分层总量恒 ≤ 预算
        let nodes: Vec<Node> = (0..4)
            .map(|i| node(&format!("h{i}"), "TAG 关键点", 60.0, "L1", i, 300_000))
            .collect();
        let plan = plan_budget_layers(&nodes, &SlcBudgetConfig::default());
        assert!(plan.satisfied, "{plan:?}");
        assert!(plan.tokens_after <= 1_000_000, "{plan:?}");
        assert!(plan.l1_count < 4, "巨型节点不得全占 L1：{plan:?}");
        // 最高价值（最新）一条保 L1 原文
        assert_eq!(layer_of(&plan, "h3"), SlcLayer::L1);
    }

    #[test]
    fn priority_then_recency_decides_shallow_layers() {
        // 预算只够一条 L1 份额：旧 P0 胜过新 P3；同级新者胜
        let cfg = SlcBudgetConfig::with_budget(2_000); // L1 容量 1000
        let nodes = vec![
            node("new-p3", "RAG 语义点", 30.0, "L1", 999, 1_000),
            node("old-p0", "TAG 突破点", 90.0, "L3", 1, 1_000),
            node("mid-p1", "TAG 关键点", 60.0, "L3", 500, 1_000),
        ];
        let plan = plan_budget_layers(&nodes, &cfg);
        assert_eq!(layer_of(&plan, "old-p0"), SlcLayer::L1, "{plan:?}");
        assert_ne!(layer_of(&plan, "new-p3"), SlcLayer::L1);
        assert!(plan.tokens_after <= 2_000);
        // 输入顺序无关（确定性全序）
        let mut shuffled = nodes.clone();
        shuffled.reverse();
        let plan2 = plan_budget_layers(&shuffled, &cfg);
        for id in ["new-p3", "old-p0", "mid-p1"] {
            assert_eq!(layer_of(&plan, id), layer_of(&plan2, id), "{id}");
        }
    }

    #[test]
    fn top_node_exceeds_l1_share_but_never_budget() {
        // 单条 P0 原文 800 > L1 份额 500，但总量装得下 ⇒ 保 L1
        let cfg = SlcBudgetConfig::with_budget(1_000);
        let nodes = vec![node("p0", "TAG 突破点", 90.0, "L3", 1, 800)];
        let plan = plan_budget_layers(&nodes, &cfg);
        assert_eq!(layer_of(&plan, "p0"), SlcLayer::L1);
        assert_eq!(plan.tokens_after, 800);
        // 原文超总预算 ⇒ 退 L2 摘要形态，总量仍 ≤ 预算
        let nodes = vec![node("p0", "TAG 突破点", 90.0, "L1", 1, 1_600)];
        let plan = plan_budget_layers(&nodes, &cfg);
        assert_eq!(layer_of(&plan, "p0"), SlcLayer::L2, "{plan:?}");
        assert!(plan.tokens_after <= 1_000);
    }

    #[test]
    fn all_l3_over_budget_reports_overflow_never_deletes() {
        let cfg = SlcBudgetConfig::with_budget(100);
        let nodes: Vec<Node> = (0..10)
            .map(|i| node(&format!("n{i}"), "TAG 关键点", 60.0, "L1", i, 1_600))
            .collect();
        // 全 L3 = 10×100 = 1000 > 100
        let plan = plan_budget_layers(&nodes, &cfg);
        assert!(!plan.satisfied);
        assert_eq!(plan.overflow_tokens, 900);
        assert_eq!(plan.assignments.len(), 10, "永不删节点");
        assert!(plan.assignments.iter().all(|a| a.to == SlcLayer::L3));
        // 零预算/空集不 panic
        let plan = plan_budget_layers(&nodes, &SlcBudgetConfig::with_budget(0));
        assert!(!plan.satisfied && plan.l3_count == 10);
        let plan = plan_budget_layers(&[], &cfg);
        assert!(plan.satisfied && plan.tokens_after == 0 && plan.changed == 0);
    }

    #[test]
    fn plan_is_idempotent_and_promotes_when_budget_grows() {
        let nodes: Vec<Node> = (0..30)
            .map(|i| node(&format!("n{i}"), "TAG 关键点", 60.0, "L3", i, 400))
            .collect();
        let cfg = SlcBudgetConfig::with_budget(6_000);
        let plan = plan_budget_layers(&nodes, &cfg);
        assert!(plan.changed > 0);
        // 落库后重跑：零变更（不翻层抖动）
        let applied: Vec<Node> = nodes
            .iter()
            .map(|n| {
                let mut m = n.clone();
                m.layer = layer_of(&plan, &n.id).as_str().to_string();
                m
            })
            .collect();
        let again = plan_budget_layers(&applied, &cfg);
        assert_eq!(again.changed, 0, "{again:?}");
        assert_eq!(again.tokens_after, plan.tokens_after);
        // 预算放大：旧 L3 升回浅层（双向联动）
        let grown = plan_budget_layers(&applied, &SlcBudgetConfig::with_budget(1_000_000));
        assert_eq!(grown.l1_count, 30);
        assert!(grown.changed > 0);
    }

    #[test]
    fn demotion_phases_priority_and_hysteresis() {
        // 占用：RAG L1 400 + TAG L1 400 + TAG L2 100 = 900，预算 500
        let nodes = vec![
            node("rag", "RAG 语义点", 45.0, "L1", 10, 400),
            node("tag1", "TAG 关键点", 60.0, "L1", 20, 400),
            node("tag2", "TAG 关键点", 60.0, "L2", 30, 400),
        ];
        let plan = plan_slc_demotion(&nodes, &SlcBudgetConfig::with_budget(500));
        // 相位1 清 RAG→L3 省 375 → 525 仍 > 目标 450；相位2 TAG L1→L2
        // 省 300 → 225 ≤ 450 停；原 L2 不动（不多降）
        assert_eq!(plan.actions.len(), 2, "{plan:?}");
        assert_eq!(
            (plan.actions[0].id.as_str(), plan.actions[0].phase),
            ("rag", 1)
        );
        assert_eq!(
            (plan.actions[1].id.as_str(), plan.actions[1].phase),
            ("tag1", 2)
        );
        assert!(plan.satisfied && plan.reached_target);
        assert_eq!(plan.tokens_after, 225);
        // 未超预算零动作（哪怕高于 90% 目标水位，迟滞不误触发）
        let plan = plan_slc_demotion(&nodes, &SlcBudgetConfig::with_budget(950));
        assert!(plan.actions.is_empty() && plan.satisfied && !plan.reached_target);
        // 目标水位设 1000 = 旧口径刚回预算即停
        let cfg = SlcBudgetConfig {
            demote_target_per_mille: 1000,
            ..SlcBudgetConfig::with_budget(600)
        };
        let plan = plan_slc_demotion(&nodes, &cfg);
        assert_eq!(plan.actions.len(), 1, "{plan:?}"); // 900-375=525 ≤ 600
    }

    #[test]
    fn demotion_p3_before_p0_within_phase() {
        // 同相位（RAG→L3）：P3 旧低分先清，P0 最后动且达标即停保住
        let nodes = vec![
            node("rag-p0", "RAG 语义点", 85.0, "L1", 99, 400),
            node("rag-p3", "RAG 语义点", 30.0, "L2", 1, 400),
            node("tag", "TAG 关键点", 60.0, "L1", 50, 400),
        ];
        // 占用 400+100+400=900，预算 850、目标 765：清 rag-p3 省 75
        // → 825 仍 >765，再清 rag-p0 省 375 → 450 停。顺序须 p3 在前
        let plan = plan_slc_demotion(&nodes, &SlcBudgetConfig::with_budget(850));
        let ids: Vec<&str> = plan.actions.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, vec!["rag-p3", "rag-p0"], "{plan:?}");
        // 预算宽一档：只清 P3 就达目标，P0 原文保住
        let plan = plan_slc_demotion(&nodes, &SlcBudgetConfig::with_budget(920));
        assert!(plan.actions.is_empty(), "未超预算不动：{plan:?}");
        let cfg = SlcBudgetConfig {
            demote_target_per_mille: 1000,
            ..SlcBudgetConfig::with_budget(850)
        };
        let plan = plan_slc_demotion(&nodes, &cfg);
        let ids: Vec<&str> = plan.actions.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(ids, vec!["rag-p3"], "达标即停保 P0：{plan:?}");
    }

    #[test]
    fn demotion_exhausted_reports_unsatisfied_and_skips_zero_saving() {
        // 全 L3 TAG 主干超预算：无可降、如实报溢出、不删
        let nodes = vec![
            node("a", "TAG 关键点", 60.0, "L3", 1, 1_600),
            node("b", "TAG 突破点", 90.0, "L3", 2, 1_600),
        ];
        let plan = plan_slc_demotion(&nodes, &SlcBudgetConfig::with_budget(100));
        assert!(plan.actions.is_empty() && !plan.satisfied);
        assert_eq!(plan.overflow_tokens, 100); // 200-100
                                               // 极短正文各层同为 1 token：零节省不改层
        let nodes = vec![node("tiny", "RAG 语义点", 30.0, "L1", 1, 1)];
        let plan = plan_slc_demotion(&nodes, &SlcBudgetConfig::with_budget(0));
        assert!(plan.actions.is_empty() && !plan.satisfied);
    }

    #[test]
    fn pressure_assessment_triggers_and_counts() {
        let nodes = vec![
            node("a", "TAG 关键点", 60.0, "L1", 1, 400),
            node("b", "RAG 语义点", 45.0, "L2", 2, 400),
            node("c", "RAG 语义点", 45.0, "L9", 3, 400), // 未知层级按 L3
            node("a", "TAG 关键点", 60.0, "L1", 1, 400), // 重复 id 不双计
        ];
        let p = assess_slc_pressure(&nodes, 500);
        assert_eq!(p.tokens, 400 + 100 + 25);
        assert!(p.should_rebalance && p.over_tokens == 25);
        assert_eq!(p.utilization_per_mille, 1050);
        assert_eq!((p.l1_count, p.l2_count, p.l3_count), (1, 1, 1));
        assert_eq!(p.unknown_layer_count, 1);
        assert_eq!(p.duplicates_dropped, 1);
        let p = assess_slc_pressure(&nodes, 1_000_000);
        assert!(!p.should_rebalance && p.utilization_per_mille == 0);
        let p = assess_slc_pressure(&[], 0);
        assert!(!p.should_rebalance && p.utilization_per_mille == 0);
        let p = assess_slc_pressure(&nodes, 0);
        assert!(p.should_rebalance && p.utilization_per_mille == u32::MAX);
    }

    #[test]
    fn duplicates_and_unknown_layer_in_plans() {
        let nodes = vec![
            node("a", "TAG 关键点", 60.0, "L9", 1, 400),
            node("a", "TAG 关键点", 60.0, "L1", 2, 400),
        ];
        let plan = plan_budget_layers(&nodes, &SlcBudgetConfig::default());
        assert_eq!(plan.assignments.len(), 1);
        assert_eq!(plan.duplicates_dropped, 1);
        assert_eq!(plan.assignments[0].from, None);
        assert_eq!(plan.changed, 1, "未知层级必纠正");
        assert_eq!(plan.tokens_before, 25, "未知层级按 L3 计占用");
    }

    #[test]
    fn config_shares_clamped() {
        // 份额和超 1000：先保 L1、压缩 L2，不产生超预算容量
        let cfg = SlcBudgetConfig {
            budget_tokens: 1_000,
            l1_share_per_mille: 800,
            l2_share_per_mille: 800,
            demote_target_per_mille: 5_000,
        };
        assert_eq!(cfg.l1_cap(), 800);
        assert_eq!(cfg.l2_cap(), 200);
        assert_eq!(cfg.demote_target(), 1_000);
        let nodes: Vec<Node> = (0..20)
            .map(|i| node(&format!("n{i}"), "TAG 关键点", 60.0, "L1", i, 200))
            .collect();
        let plan = plan_budget_layers(&nodes, &cfg);
        assert!(plan.tokens_after <= 1_000, "{plan:?}");
    }
}
