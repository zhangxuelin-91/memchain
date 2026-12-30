//! 多智能体：模型槽位解析与编排计划（第一阶段纯逻辑，决策口径
//! 对齐 sidecar `/api/multi`）+ 编排执行（第二阶段，[`execute`]：
//! 商讨/分方向并行/单智能体，注入式 [`AgentCaller`] 便于 mock 测试）。

pub mod blackboard;
pub mod continuation;
pub mod direction;
pub mod profile;
pub mod execute;
pub mod failover;
pub mod guard;
pub mod orchestrator;
pub mod rate;
pub mod redteam;
pub mod resume;
pub mod setter;
pub mod solution_gate;
pub mod stepcheck;
pub mod speed;
pub mod tools;
pub mod top2;
pub mod verify;
pub mod vision;
pub use blackboard::{
    assemble_task_with_injection, bootstrap_prompt, clean_old_memory_block, clean_old_memory_block_for_task,
    detect_reproduce, explore_prompt, explore_prompt_with_context,
    is_verification_call, reason_prompt, self_report_unfinished,
    split_checkpoints, split_task_injection, summary_prompt,
    user_task_of, task_fingerprint,
    is_execution_tool, output_unfinished_veto, tool_event_verified,
    tool_event_verified_args, command_is_static_read,
    command_is_self_authored, command_class, event_grounds_flag,
    fixed_prompt_segments, tool_args_summary, CommandClass,
    FIXED_PROMPT_CAP, RENDER_COMPACT_CAP, RENDER_FACT_TOP_N,
    tool_output_hash, tool_output_verified, Blackboard, Checkpoint,
    ReproducePlan, SharedBlackboard, StopSignal, ToolEvent,
    BOARD_PROTOCOL, INJECTION_BEGIN, INJECTION_END, METHODOLOGY,
    REPRODUCE_MARK, USER_TASK_BEGIN, USER_TASK_END, USER_WP_TRUST,
};
pub use failover::{
    attempt_order, capability_tier, category_label, classify_error, failover_worthy,
    health_score, is_degraded, now_ms, parse_retry_after_ms, slot_key, FailoverBook,
    FailoverCaller, LaneState, ModelHealth, COOLDOWN_BASE_MS, COOLDOWN_CAP_MS,
    MAX_SUBSTITUTES, PROBE_OK_N, RETRY_AFTER_CAP_MS,
};
pub use guard::{
    boundary_cases, build_preflight, check_output, classify_tier, extract_flags,
    hypothesis_gap, parse_hypotheses, unverified, verify_claim, EvidenceLevel,
    FailureLedger, Hypothesis, OutputSpec, Preflight, RefineBudget, Tier, TierPlan,
    Verdict,
};
pub use profile::{Profiler, Stage};
pub use top2::{
    apply_observer, distill_lessons, has_profile, humanize_error, observe, pin_profile,
    pipeline_repair, pipeline_validate, rtk_compress, run_pipeline, Compressed, Lesson,
    ObserverHint, ObserverStats, PipelineOutcome, StageLog, TargetProfile, ToolCall,
    PROFILE_TAG,
};
pub use solution_gate::{
    assess_no_solution_evidence, coverage_from_board,
    detect_no_solution_claim,
    guard_conclusion, observer_hints, pivot_intents, recon_profile,
    should_pivot, step_gate_from_board, step_verification_gate,
    summarize_tool_output, tournament_intents, StepGate,
};
pub use rate::{estimate_tokens, LaneRate, RateSnapshot, RateTracker, RoleRate};
pub use orchestrator::{
    cap_at, effort_for, followup_effort, route_for_role,
    step_down, tier_of, Admit,
    PlanningLedger, Role, RouteDecision,
};
pub use vision::{
    analyze as analyze_vision, classify_model, ingest_into_board as ingest_vision_into_board,
    plan_route as plan_vision_route, profile_image, render_for_model as render_vision_for_model,
    to_json as vision_to_json, Capability, ImageProfile, Need as VisionNeed,
    Route as VisionRoute, VisionEvidence, DEFAULT_BUNDLE as VISION_DEFAULT_BUNDLE,
    QWEN_FALLBACK as VISION_QWEN_FALLBACK,
};

pub use resume::{
    board_segment_signature, continuation_token_for, dead_family_of,
    is_continuation_task, normalize_args, resume_fingerprint_allowed,
    resume_token_allowed, ResumeSnapshot, TriedEntry, TriedLedger,
};
pub use stepcheck::{
    AutoVerdict, StepLedger, StepNotice, StepStatus, MAX_FINAL_BLOCKS, STEP_PROTOCOL,
};
pub use continuation::{
    absorb_tokens, compact_transcript, discuss_extension_secs, novelty_ratio,
    recovery_directive, ContinueDecision, RepeatFailureTracker, ToolContinuation, DISCUSS_COMPACT_CHARS, DISCUSS_NOVELTY_MIN,
    DISCUSS_STALL_ROUNDS,
};
pub use execute::{
    execute_multi, execute_multi_with_events, execute_multi_with_events_budget, execute_multi_with_events_budget_feed, execute_multi_with_events_budget_feed_resume, execute_multi_with_events_budget_feed_resume_effort, execute_multi_with_progress, execute_multi_with_progress_effort, ProgressEvent, split_plan_parts, AgentCaller, AgentError, LANE_CANCELLED, MAX_LANES,
    DirectoryCaller, ModelCaller, MultiOutcome, StepResult, CONVERGED_MARK, MAX_DISCUSS_ROUNDS,
    MAX_DISCUSS_TRANSCRIPT_CHARS,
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
    /// 分工执行：主拆解 → 主+副全部并行执行各自子任务
    /// （调用方 caller 带工具环时真跑工具产出）→ 主合并校验。
    Execute,
}

impl MultiMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            MultiMode::Single => "single",
            MultiMode::Discuss => "discuss",
            MultiMode::Split => "split",
            MultiMode::Execute => "execute",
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

/// 商讨计划：给定槽位列表（首个为主、其余为副，最多主+两副）与
/// 请求模式，产出实际模式与步骤序列。
///
/// 口径：
/// - 主槽位缺失由调用方先行报错（这里以空计划表示不可执行）；
/// - 无副智能体或 mode=single → Single；
/// - mode=split → 拆解/分方向（每副一步）/汇总；
/// - 其余（auto/discuss）→ 商讨按情况进行、不按固定轮数：
///   计划只列首轮（副 1 提方案、副 2 挑刺反驳）+ 主裁决，
///   实际轮次由执行层的商讨时长/收敛/安全上限决定。
pub fn plan_multi(slots: &[Option<Slot>], mode: &str) -> (MultiMode, Vec<PlanStep>) {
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
    if mode == "execute" {
        let mut steps = vec![PlanStep {
            agent: "主智能体".to_string(),
            phase: "拆解".to_string(),
            role: String::new(),
        }];
        steps.push(PlanStep {
            agent: "主智能体".to_string(),
            phase: "并行执行".to_string(),
            role: String::new(),
        });
        for i in 0..subs.len() {
            steps.push(PlanStep {
                agent: format!("副智能体 {}", i + 1),
                phase: "并行执行".to_string(),
                role: String::new(),
            });
        }
        steps.push(PlanStep {
            agent: "主智能体".to_string(),
            phase: "合并校验".to_string(),
            role: String::new(),
        });
        return (MultiMode::Execute, steps);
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
    let mut steps = Vec::new();
    for i in 0..subs.len() {
        steps.push(PlanStep {
            agent: format!("副智能体 {}", i + 1),
            phase: "商讨第 1 轮（按情况）".to_string(),
            role: if i == 0 {
                "提出方案，尽量具体可执行".to_string()
            } else {
                "挑刺反驳，指出漏洞并给修正".to_string()
            },
        });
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
    fn plan_discuss_roles_first_round_only() {
        let slots = vec![slot("a / m1"), slot("b / m2"), slot("c / m3")];
        let (mode, steps) = plan_multi(&slots, "auto");
        assert_eq!(mode, MultiMode::Discuss);
        // 商讨不按固定轮数：计划只列首轮 2 副 + 主裁决，
        // 实际轮次由时长/收敛/安全上限决定
        assert_eq!(steps.len(), 3);
        assert_eq!(steps[0].agent, "副智能体 1");
        assert!(steps[0].role.contains("提出方案"));
        assert!(steps[1].role.contains("挑刺反驳"));
        assert_eq!(steps[0].phase, "商讨第 1 轮（按情况）");
        assert_eq!(steps[2].agent, "主智能体");
        assert_eq!(steps[2].phase, "裁决");
    }

    #[test]
    fn plan_single_and_split() {
        let only_main = vec![slot("a / m1")];
        let (mode, steps) = plan_multi(&only_main, "auto");
        assert_eq!(mode, MultiMode::Single);
        assert_eq!(steps.len(), 1);
        // 显式 single 即使有副也单跑
        let slots = vec![slot("a / m1"), slot("b / m2")];
        assert_eq!(plan_multi(&slots, "single").0, MultiMode::Single);
        // 分方向：拆解 + 每副一步 + 汇总
        let (mode, steps) = plan_multi(&slots, "split");
        assert_eq!(mode, MultiMode::Split);
        assert_eq!(steps.len(), 3);
        assert_eq!(steps[0].phase, "拆解");
        assert_eq!(steps[2].phase, "汇总");
        // 主槽位缺失：空计划（调用方报错「主智能体还没选模型」）
        let (mode, steps) = plan_multi(&[None, slot("b / m2")], "auto");
        assert_eq!(mode, MultiMode::Single);
        assert!(steps.is_empty());
    }
}

pub use direction::{
    direction_brief, direction_intents, extract_clues,
    pivot_on_probe_failure, DirectionClues, DirectionLevel,
};
pub use speed::{content_key, plan_schedule, ResultCache, Schedule, Step};
pub use tools::{builtin_tools, recommend_tools, run_tool, shannon_entropy, tools_by_tag, ToolOutcome, ToolSpec};
pub use verify::{flag_grounding_sources, flag_provenance, gate_final_flags, triple_check_flag, FlagProvenance, TripleCheck};

pub use redteam::{
    classify_danger, export_report, parse_scope_entry, redteam_prompt,
    Authorization, Danger, Evidence, EvidenceChain, Finding, GateVerdict,
    Phase as RedTeamPhase, RedTeamGate, ScopeEntry, Severity, Tier as RedTeamTier,
};
