//! 多智能体：模型槽位解析与编排计划（第一阶段纯逻辑，决策口径
//! 对齐 sidecar `/api/multi`）+ 编排执行（第二阶段，[`execute`]：
//! 商讨/分方向并行/单智能体，注入式 [`AgentCaller`] 便于 mock 测试）。

pub mod execute;

pub use execute::{
    execute_multi, execute_multi_with_progress, split_plan_parts, AgentCaller, AgentError,
    DirectoryCaller, ModelCaller, MultiOutcome, StepResult,
};

/// 模型槽位：`"provider / model"` 解析结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Slot {
    pub provider_id: String,
    pub model: String,
}

/// 解析槽位字符串（sidecar parseSlot）：以首个 `" / "` 分隔；
/// 无分隔符返回 None。注意 provider/model 本身不做 trim（与 JS 一致，
/// 前端写入时已是规范形态）。
pub fn parse_slot(s: &str) -> Option<Slot> {
    let i = s.find(" / ")?;
    Some(Slot {
        provider_id: s[..i].to_string(),
        model: s[i + 3..].to_string(),
    })
}

/// 编排模式（sidecar `/api/multi` 的 mode 口径：auto 默认商讨）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MultiMode {
    /// 只有主智能体（无副或显式 single）。
    Single,
    /// 商讨/共同推理：副轮流提方案与挑刺，主裁决。
    Discuss,
    /// 分方向并行：主拆解 → 副并行 → 主汇总。
    Split,
}

impl MultiMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            MultiMode::Single => "single",
            MultiMode::Discuss => "discuss",
            MultiMode::Split => "split",
        }
    }
}

/// 编排计划中的一步（与 sidecar steps 的 agent/phase 口径一致，
/// text 由执行层填）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlanStep {
    pub agent: String,
    pub phase: String,
    /// 该步的职责说明（商讨时副智能体的角色；其余步骤为空）。
    pub role: String,
}

/// 商讨计划：给定槽位列表（首个为主、其余为副，最多主+两副）、
/// 请求模式与轮次，产出实际模式与步骤序列。
///
/// 口径与 sidecar 一致：
/// - 主槽位缺失由调用方先行报错（这里以空计划表示不可执行）；
/// - 无副智能体或 mode=single → Single；
/// - mode=split → 拆解/分方向（每副一步）/汇总；
/// - 其余（auto/discuss）→ 商讨 rounds 轮（钳制 1..=5），
///   副 1 提方案、副 2 挑刺反驳，最后主裁决。
pub fn plan_multi(slots: &[Option<Slot>], mode: &str, rounds: i64) -> (MultiMode, Vec<PlanStep>) {
    if slots.first().map_or(true, |s| s.is_none()) {
        return (MultiMode::Single, Vec::new());
    }
    let subs: Vec<&Slot> = slots.iter().skip(1).filter_map(|s| s.as_ref()).collect();
    if subs.is_empty() || mode == "single" {
        return (
            MultiMode::Single,
            vec![PlanStep {
                agent: "主智能体".to_string(),
                phase: "直接完成".to_string(),
                role: String::new(),
            }],
        );
    }
    if mode == "split" {
        let mut steps = vec![PlanStep {
            agent: "主智能体".to_string(),
            phase: "拆解".to_string(),
            role: String::new(),
        }];
        for i in 0..subs.len() {
            steps.push(PlanStep {
                agent: format!("副智能体 {}", i + 1),
                phase: "分方向推理".to_string(),
                role: String::new(),
            });
        }
        steps.push(PlanStep {
            agent: "主智能体".to_string(),
            phase: "汇总".to_string(),
            role: String::new(),
        });
        return (MultiMode::Split, steps);
    }
    let rounds = rounds.clamp(1, 5);
    let mut steps = Vec::new();
    for r in 1..=rounds {
        for i in 0..subs.len() {
            steps.push(PlanStep {
                agent: format!("副智能体 {}", i + 1),
                phase: format!("商讨第 {r} 轮"),
                role: if i == 0 {
                    "提出方案，尽量具体可执行".to_string()
                } else {
                    "挑刺反驳，指出漏洞并给修正".to_string()
                },
            });
        }
    }
    steps.push(PlanStep {
        agent: "主智能体".to_string(),
        phase: "裁决".to_string(),
        role: String::new(),
    });
    (MultiMode::Discuss, steps)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slot(s: &str) -> Option<Slot> {
        parse_slot(s)
    }

    #[test]
    fn parse_slot_contract() {
        let s = parse_slot("deepseek / deepseek-chat").unwrap();
        assert_eq!(s.provider_id, "deepseek");
        assert_eq!(s.model, "deepseek-chat");
        assert!(parse_slot("deepseek-chat").is_none());
        assert!(parse_slot("").is_none());
        // 模型名含 " / " 时只切第一刀（JS indexOf 口径）
        let s = parse_slot("openrouter / vendor / model-x").unwrap();
        assert_eq!(s.model, "vendor / model-x");
    }

    #[test]
    fn plan_discuss_roles_and_round_clamp() {
        let slots = vec![slot("a / m1"), slot("b / m2"), slot("c / m3")];
        let (mode, steps) = plan_multi(&slots, "auto", 2);
        assert_eq!(mode, MultiMode::Discuss);
        // 2 轮 × 2 副 + 主裁决
        assert_eq!(steps.len(), 5);
        assert_eq!(steps[0].agent, "副智能体 1");
        assert!(steps[0].role.contains("提出方案"));
        assert!(steps[1].role.contains("挑刺反驳"));
        assert_eq!(steps[4].agent, "主智能体");
        // 轮次钳制 1..=5
        let (_, steps) = plan_multi(&slots, "discuss", 99);
        assert_eq!(steps.len(), 5 * 2 + 1);
        let (_, steps) = plan_multi(&slots, "discuss", 0);
        assert_eq!(steps.len(), 1 * 2 + 1);
    }

    #[test]
    fn plan_single_and_split() {
        let only_main = vec![slot("a / m1")];
        let (mode, steps) = plan_multi(&only_main, "auto", 2);
        assert_eq!(mode, MultiMode::Single);
        assert_eq!(steps.len(), 1);
        // 显式 single 即使有副也单跑
        let slots = vec![slot("a / m1"), slot("b / m2")];
        assert_eq!(plan_multi(&slots, "single", 2).0, MultiMode::Single);
        // 分方向：拆解 + 每副一步 + 汇总
        let (mode, steps) = plan_multi(&slots, "split", 2);
        assert_eq!(mode, MultiMode::Split);
        assert_eq!(steps.len(), 3);
        assert_eq!(steps[0].phase, "拆解");
        assert_eq!(steps[2].phase, "汇总");
        // 主槽位缺失：空计划（调用方报错「主智能体还没选模型」）
        let (mode, steps) = plan_multi(&[None, slot("b / m2")], "auto", 2);
        assert_eq!(mode, MultiMode::Single);
        assert!(steps.is_empty());
    }
}
