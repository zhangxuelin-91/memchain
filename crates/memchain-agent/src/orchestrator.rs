//! Orchestrator 分层 + 思考等级路由（0.7.21 自研机制）。
//!
//! 分层口径（按「这次调用在干什么」分，不按路名分）：
//! - Orchestrator 层（主路职责）：规划 Plan / 纠偏 Correct /
//!   验证 Verify / 裁决 Adjudicate——定方向、判跑偏、核证据、
//!   定结论，错一次全路陪跑，故强思考；
//! - Worker 层（副路职责）：探针 Probe（并行侦察拿入口事实）
//!   快而低思考，探索 Explore（认领意图真干活）中档思考靠
//!   工具结果推进，商讨 Discuss 中档。主路亲自下场 explore
//!   时同样按 Worker 档走——角色绑定调用，不绑定身份，
//!   免得主路干探针活还烧强思考。
//!
//! 等级路由：用户滑杆（base）是锚点不是全路同档。锚点上移
//! 一档给 Orchestrator、下移给 Worker（见 [`effort_for`] 表），
//! 用户选极低/低（省钱/求快）时全场同步降档不偷偷加码，
//! 选极高时探针也只到中档。未选（None）按均衡锚点：
//! Orchestrator=high、探针=low、探索/商讨=medium。
//! Single 直答不路由，原样用用户所选（None 保持不发参数）。
//!
//! 规划 token 占比有界：Plan/Correct/Verify/Adjudicate 四类
//! 调用共用一本 [`PlanningLedger`]（预算口径沿用
//! `execute::planning_budget_for`：max(2 万, 总预算 20%)）。
//! 可选纠偏在账满时跳过、账过 80% 时先降一档再跑；裁决是
//! 必需步不跳，但账满时封顶中档收尾。单次调用的输出长度
//! 上游不保证封顶，故界是「预算 + 至多一次必需裁决的溢出」，
//! 溢出入账明示、之后可选规划全停，占比不会无界涨。

use std::sync::atomic::{AtomicU64, Ordering};

use memchain_model::ReasoningEffort;
use ReasoningEffort::{High, Low, Medium, Minimal, XHigh};

/// 一次调用的角色（思考等级与计量都按它绑定）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Role {
    /// 主路规划：bootstrap 分诊拆意图 / split 拆子方向。
    Plan,
    /// 主路纠偏：周期纠偏 / reason 重规划 / 商讨纠偏。
    Correct,
    /// 主路验证：合并校验 / 独立复核核证据。
    Verify,
    /// 主路裁决：合并汇总 / 商讨裁决给最终结论。
    Adjudicate,
    /// 副路探针：并行侦察，只拿入口事实。
    Probe,
    /// 探索执行：认领意图干活 / 分方向推理（含主路下场）。
    Explore,
    /// 商讨发言（副路提方案/挑刺）。
    Discuss,
    /// 单智能体直答，不路由。
    Single,
}

impl Role {
    pub const ALL: [Role; 8] = [
        Role::Plan, Role::Correct, Role::Verify, Role::Adjudicate,
        Role::Probe, Role::Explore, Role::Discuss, Role::Single,
    ];

    /// 稳定机器键（计量表/上屏事件用，不随文案改）。
    pub fn key(self) -> &'static str {
        match self {
            Role::Plan => "plan",
            Role::Correct => "correct",
            Role::Verify => "verify",
            Role::Adjudicate => "adjudicate",
            Role::Probe => "probe",
            Role::Explore => "explore",
            Role::Discuss => "discuss",
            Role::Single => "single",
        }
    }

    /// 人话名（上屏 trace 用）。
    pub fn label(self) -> &'static str {
        match self {
            Role::Plan => "规划",
            Role::Correct => "纠偏",
            Role::Verify => "验证",
            Role::Adjudicate => "裁决",
            Role::Probe => "探针",
            Role::Explore => "探索",
            Role::Discuss => "商讨",
            Role::Single => "直答",
        }
    }

    pub fn from_key(key: &str) -> Option<Role> {
        Role::ALL.iter().copied().find(|r| r.key() == key)
    }

    /// Orchestrator 层（强思考 + 进规划账）。
    pub fn is_orchestrator(self) -> bool {
        matches!(self,
            Role::Plan | Role::Correct | Role::Verify | Role::Adjudicate)
    }

    /// 进规划 token 单账的角色（与 Orchestrator 层同集）。
    pub fn is_planning(self) -> bool {
        self.is_orchestrator()
    }

    /// 可选步：账满可跳过不伤终局（只有纠偏）。
    pub fn is_optional(self) -> bool {
        self == Role::Correct
    }
}

/// 分层名（上屏/计量分组）。
pub fn tier_of(role: Role) -> &'static str {
    if role.is_orchestrator() {
        "orchestrator"
    } else if role == Role::Single {
        "single"
    } else {
        "worker"
    }
}

/// 角色 × 用户锚点 → 本次调用的思考等级。
///
/// | 锚点＼角色 | Orchestrator | Probe | Explore | Discuss |
/// |---|---|---|---|---|
/// | 未选 | high | low | medium | medium |
/// | minimal | low | minimal | low | minimal |
/// | low | medium | minimal | low | low |
/// | medium | high | low | medium | medium |
/// | high | xhigh | low | medium | medium |
/// | xhigh | xhigh | medium | high | high |
///
/// 不变量（测试钉死）：同一锚点下 Orchestrator > Probe，
/// 且 Orchestrator ≥ Explore ≥ Probe；锚点升档各角色不降档；
/// 探针封顶 medium（锚点 xhigh 才到），探索封顶 high。
pub fn effort_for(role: Role, base: Option<ReasoningEffort>)
    -> Option<ReasoningEffort>
{
    if role == Role::Single {
        return base;
    }
    Some(match (role.is_orchestrator(), role, base) {
        (true, _, None) => High,
        (true, _, Some(Minimal)) => Low,
        (true, _, Some(Low)) => Medium,
        (true, _, Some(Medium)) => High,
        (true, _, Some(High)) | (true, _, Some(XHigh)) => XHigh,
        (_, Role::Probe, None) => Low,
        (_, Role::Probe, Some(Minimal)) | (_, Role::Probe, Some(Low)) => Minimal,
        (_, Role::Probe, Some(Medium)) | (_, Role::Probe, Some(High)) => Low,
        (_, Role::Probe, Some(XHigh)) => Medium,
        (_, Role::Discuss, Some(Minimal)) => Minimal,
        (_, _, None) => Medium,
        (_, _, Some(Minimal)) | (_, _, Some(Low)) => Low,
        (_, _, Some(Medium)) | (_, _, Some(High)) => Medium,
        (_, _, Some(XHigh)) => High,
    })
}

/// 降一档（规划账吃紧时用），minimal 触底不变。
pub fn step_down(effort: ReasoningEffort) -> ReasoningEffort {
    match effort {
        XHigh => High,
        High => Medium,
        Medium => Low,
        Low | Minimal => Minimal,
    }
}

/// 等级封顶（单权威：core 不再自带 cap 闭包与路由表
/// 两套口径）。None 保持不发参数。
pub fn cap_at(effort: Option<ReasoningEffort>, cap: ReasoningEffort)
    -> Option<ReasoningEffort>
{
    effort.map(|e| if rank_of(e) > rank_of(cap) { cap } else { e })
}

fn rank_of(e: ReasoningEffort) -> u8 {
    match e {
        Minimal => 0, Low => 1, Medium => 2, High => 3, XHigh => 4,
    }
}

/// 工具环跟进轮等级（单权威）：第 3 轮起 Worker 封顶
/// medium（看工具结果选下一步不需深思），Orchestrator
/// 纠偏/验证保持路由强思考；未路由调用按旧口径封顶。
pub fn followup_effort(
    route: Option<&RouteDecision>,
    round: usize,
    current: Option<ReasoningEffort>,
) -> Option<ReasoningEffort> {
    let worker = route.map(|r| !r.role.is_orchestrator())
        .unwrap_or(true);
    if round >= 2 && worker {
        cap_at(current, Medium)
    } else {
        current
    }
}

/// 一次调用的路由裁决：角色 + 层 + 等级，caller 照此发参数，
/// 计量与上屏事件照此记账，不再各层自己猜。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RouteDecision {
    pub role: Role,
    pub effort: Option<ReasoningEffort>,
    /// 用户锚点原值（上屏明示路由依据）。
    pub base: Option<ReasoningEffort>,
    /// 是否被规划账降过档（上屏明示，不偷偷降）。
    pub downgraded: bool,
}

impl RouteDecision {
    pub fn tier(&self) -> &'static str {
        tier_of(self.role)
    }
    pub fn effort_str(&self) -> &'static str {
        self.effort.map(|e| e.as_str()).unwrap_or("default")
    }
    /// 上屏一行：角色/层/等级/锚点/降档全明示。
    pub fn describe(&self, agent: &str, phase: &str) -> String {
        format!(
            "思考路由：{agent}·{phase} 角色={}（{}/{}）等级={}（用户锚点 {}{}）",
            self.role.label(),
            self.tier(),
            self.role.key(),
            self.effort_str(),
            self.base.map(|e| e.as_str()).unwrap_or("未选·均衡"),
            if self.downgraded { "，规划账吃紧已降一档" } else { "" },
        )
    }
}

/// 规划账对一次调用的裁决。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Admit {
    /// 照路由等级跑。
    Allow,
    /// 跑，但等级封顶到此档（账吃紧/账满的必需步）。
    Cap(ReasoningEffort),
    /// 可选步账满，跳过（调用方明示上屏）。
    SkipOptional,
}

/// 规划 token 单账：四类 Orchestrator 调用共用，线程安全
/// （纠偏线程与主路并行记账）。spent 只由 call_inner 按
/// 本次调用真实归属的 token 增量记入，不再用主路 lane
/// 前后差（主路 explore 与纠偏并发时差值会串账）。
#[derive(Debug)]
pub struct PlanningLedger {
    budget: u64,
    spent: AtomicU64,
}

impl PlanningLedger {
    pub fn new(budget: u64) -> Self {
        PlanningLedger { budget, spent: AtomicU64::new(0) }
    }
    pub fn budget(&self) -> u64 {
        self.budget
    }
    pub fn spent(&self) -> u64 {
        self.spent.load(Ordering::SeqCst)
    }
    pub fn remaining(&self) -> u64 {
        self.budget.saturating_sub(self.spent())
    }
    pub fn over(&self) -> bool {
        self.spent() >= self.budget
    }
    /// 记账：只有规划角色进账，Worker token 不污染规划占比。
    pub fn record(&self, role: Role, tokens: u64) {
        self.record_signed(role, tokens as i64);
    }
    /// 带符号记账：流式估算先记、usage 真值覆盖时差额
    /// 为负回冲，规划账与角色计量同口径不虚高。
    pub fn record_signed(&self, role: Role, delta: i64) {
        if role.is_planning() && delta != 0 {
            // 负数以补码 fetch_add 等价减法（结果恒 ≥0：
            // 回冲不超过先前估算入账）
            self.spent.fetch_add(delta as u64, Ordering::SeqCst);
        }
    }
    /// 规划占总输出的百分比（total=0 时 0，不除零编造）。
    pub fn share_pct(&self, total_tokens: u64) -> f64 {
        if total_tokens == 0 {
            0.0
        } else {
            self.spent() as f64 * 100.0 / total_tokens as f64
        }
    }
    /// 账的裁决：Worker/Single 不受规划账约束；
    /// 可选纠偏账满跳过、过 80% 封顶降一档；
    /// 必需的规划/验证/裁决账满封顶 medium 收尾不跳。
    pub fn admit(&self, role: Role, routed: Option<ReasoningEffort>) -> Admit {
        if !role.is_planning() {
            return Admit::Allow;
        }
        let spent = self.spent();
        if spent >= self.budget {
            if role.is_optional() {
                return Admit::SkipOptional;
            }
            return match routed {
                Some(High) | Some(XHigh) => Admit::Cap(Medium),
                _ => Admit::Allow,
            };
        }
        if role.is_optional() && spent * 5 >= self.budget * 4 {
            if let Some(e) = routed {
                let capped = step_down(e);
                if capped != e {
                    return Admit::Cap(capped);
                }
            }
        }
        Admit::Allow
    }
    /// 上屏一行账目：已用/预算/占比/剩余。
    pub fn describe(&self, total_tokens: u64) -> String {
        format!(
            "规划账 {}/{} token（占总输出 {:.1}%，剩余 {}）",
            self.spent(),
            self.budget,
            self.share_pct(total_tokens),
            self.remaining(),
        )
    }
}

/// 完整路由：调用点显式声明角色（权重单权威：不再按
/// phase 子串猜角色，改文案不 silently 改等级）→ 按锚点
/// 定等级 → 过规划账裁决。SkipOptional 时 effort 仍给出
/// 原路由值，跳不跳由调用方按 [`PlanningLedger::admit`]
/// 同一口径决定并明示；本函数只负责等级（Cap 标 downgraded）。
pub fn route_for_role(
    role: Role,
    base: Option<ReasoningEffort>,
    ledger: Option<&PlanningLedger>,
) -> RouteDecision {
    let mut effort = effort_for(role, base);
    let mut downgraded = false;
    if let Some(ledger) = ledger {
        if let Admit::Cap(cap) = ledger.admit(role, effort) {
            effort = Some(cap);
            downgraded = true;
        }
    }
    RouteDecision { role, effort, base, downgraded }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rank(e: ReasoningEffort) -> u8 {
        match e {
            Minimal => 0, Low => 1, Medium => 2, High => 3, XHigh => 4,
        }
    }

    #[test]
    fn explicit_role_binding_not_phase_guessing() {
        // 角色由调用点显式声明：同 phase 文案改名不改等级，
        // 主路下场探索按 Worker、副路探针低思考
        let plan = route_for_role(Role::Plan, None, None);
        let explore = route_for_role(Role::Explore, None, None);
        let probe = route_for_role(Role::Probe, None, None);
        assert_eq!(plan.effort, Some(High));
        assert_eq!(explore.effort, Some(Medium));
        assert_eq!(probe.effort, Some(Low));
        assert!(plan.role.is_orchestrator()
            && !explore.role.is_orchestrator());
        // 跟进轮封顶单权威：Worker 降、Orchestrator 不降
        assert_eq!(followup_effort(Some(&explore), 2, Some(High)),
            Some(Medium));
        assert_eq!(followup_effort(Some(&plan), 2, Some(High)),
            Some(High));
        assert_eq!(followup_effort(Some(&explore), 1, Some(High)),
            Some(High));
        assert_eq!(followup_effort(None, 2, Some(XHigh)), Some(Medium));
        assert_eq!(cap_at(None, Medium), None);
        assert_eq!(cap_at(Some(Low), Medium), Some(Low));
    }

    #[test]
    fn effort_table_layered_and_bounded() {
        // 未选锚点：主强、探针低、探索中
        assert_eq!(effort_for(Role::Plan, None), Some(High));
        assert_eq!(effort_for(Role::Correct, None), Some(High));
        assert_eq!(effort_for(Role::Adjudicate, None), Some(High));
        assert_eq!(effort_for(Role::Probe, None), Some(Low));
        assert_eq!(effort_for(Role::Explore, None), Some(Medium));
        // 用户省钱锚点全场同步降，不偷偷加码
        assert_eq!(effort_for(Role::Plan, Some(Minimal)), Some(Low));
        assert_eq!(effort_for(Role::Probe, Some(Minimal)), Some(Minimal));
        assert_eq!(effort_for(Role::Plan, Some(Low)), Some(Medium));
        // 全力锚点：裁决 xhigh，探针封顶 medium，探索封顶 high
        assert_eq!(effort_for(Role::Adjudicate, Some(XHigh)), Some(XHigh));
        assert_eq!(effort_for(Role::Probe, Some(XHigh)), Some(Medium));
        assert_eq!(effort_for(Role::Explore, Some(XHigh)), Some(High));
        assert_eq!(effort_for(Role::Probe, Some(High)), Some(Low));
        // Single 不路由
        assert_eq!(effort_for(Role::Single, None), None);
        assert_eq!(effort_for(Role::Single, Some(Low)), Some(Low));
        // 不变量全表扫：Orch > Probe、Orch ≥ Explore ≥ Probe、
        // 锚点升档不降档
        let bases = [None, Some(Minimal), Some(Low), Some(Medium),
            Some(High), Some(XHigh)];
        for base in bases {
            let orch = rank(effort_for(Role::Plan, base).unwrap());
            let probe = rank(effort_for(Role::Probe, base).unwrap());
            let explore = rank(effort_for(Role::Explore, base).unwrap());
            assert!(orch > probe, "base={base:?}");
            assert!(orch >= explore && explore >= probe, "base={base:?}");
        }
        for role in Role::ALL {
            if role == Role::Single { continue; }
            let mut prev = 0;
            for base in bases {
                let r = rank(effort_for(role, base).unwrap());
                // None 是均衡锚点（介于 low/medium 之间），
                // 单调性从 minimal 起算
                if base.is_some() {
                    assert!(r >= prev, "{role:?} base={base:?}");
                    prev = r;
                }
            }
        }
    }

    #[test]
    fn planning_ledger_bounds_optional_and_caps_mandatory() {
        let ledger = PlanningLedger::new(1000);
        // Worker token 不进规划账
        ledger.record(Role::Explore, 5000);
        ledger.record(Role::Probe, 5000);
        assert_eq!(ledger.spent(), 0);
        assert_eq!(ledger.admit(Role::Explore, Some(Medium)), Admit::Allow);
        // 账过 80%：可选纠偏降一档，必需裁决不降
        ledger.record(Role::Plan, 800);
        assert_eq!(ledger.admit(Role::Correct, Some(High)),
            Admit::Cap(Medium));
        assert_eq!(ledger.admit(Role::Adjudicate, Some(High)),
            Admit::Allow);
        // 账满：纠偏跳过，裁决封顶 medium，规划封顶 medium
        ledger.record(Role::Correct, 200);
        assert!(ledger.over());
        assert_eq!(ledger.admit(Role::Correct, Some(High)),
            Admit::SkipOptional);
        assert_eq!(ledger.admit(Role::Adjudicate, Some(XHigh)),
            Admit::Cap(Medium));
        assert_eq!(ledger.admit(Role::Plan, Some(High)),
            Admit::Cap(Medium));
        // 本就低档的必需步不被抬档
        assert_eq!(ledger.admit(Role::Adjudicate, Some(Low)),
            Admit::Allow);
        // usage 回冲：估算 120 入账、真值 100 差额 -20
        let l2 = PlanningLedger::new(1000);
        l2.record(Role::Plan, 120);
        l2.record_signed(Role::Plan, -20);
        l2.record_signed(Role::Explore, -50);
        assert_eq!(l2.spent(), 100);
        // 占比有界口径：1000/11000
        assert!((ledger.share_pct(11_000) - 1000.0 * 100.0 / 11_000.0).abs() < 1e-9);
        assert_eq!(ledger.share_pct(0), 0.0);
        assert_eq!(ledger.remaining(), 0);
    }

    #[test]
    fn route_for_role_applies_ledger_cap_and_marks_downgrade() {
        let ledger = PlanningLedger::new(100);
        ledger.record(Role::Plan, 100);
        let r = route_for_role(Role::Adjudicate, Some(XHigh),
            Some(&ledger));
        assert_eq!(r.role, Role::Adjudicate);
        assert_eq!(r.effort, Some(Medium));
        assert!(r.downgraded);
        assert!(r.describe("主智能体", "汇总中（裁决）")
            .contains("规划账吃紧已降一档"));
        // 无账时纯按表路由
        let r = route_for_role(Role::Probe, None, None);
        assert_eq!((r.role, r.effort), (Role::Probe, Some(Low)));
        assert!(!r.downgraded);
    }
}
