//! 多智能体编排执行（第二阶段）：基于 [`plan_multi`] 的决策口径，
//! 真正驱动模型调用。商讨/分方向/单智能体的提示词与步骤口径
//! 与 sidecar `/api/multi` 逐项一致。
//!
//! 调用层注入式：执行器只依赖 [`AgentCaller`] trait，
//! 生产用 [`ModelCaller`]（memchain-model 客户端），测试用 mock。

use std::fmt;

use std::collections::HashMap;
use std::time::{Duration, Instant};

/// 旧商讨轮数硬上限（0.6.4 已废：改新颖度自适应续跑+
/// 停滞收尾，见 continuation）。保留常量仅作历史口径，
/// 不再作为停止条件。
pub const MAX_DISCUSS_ROUNDS: usize = 20;
/// 商讨记录压缩线（0.6.4：超线就地压缩继续，不再触顶停）。
pub const MAX_DISCUSS_TRANSCRIPT_CHARS: usize =
    crate::continuation::DISCUSS_COMPACT_CHARS;
/// 副智能体收敛约定标记：同意已有结论且无新增分歧时以此开头。
pub const CONVERGED_MARK: &str = "【收敛】";
/// 商讨记录瘦身：超 8000 字只带头 2000 + 尾 6000（中段
/// 省略明示），防每轮全量重发 O(轮数^2) 烧 token；与
/// sidecar discussShown 同口径。
pub fn discuss_shown(transcript: &str) -> String {
    let n = transcript.chars().count();
    if n <= 8000 { return transcript.to_string(); }
    let head: String = transcript.chars().take(2000).collect();
    let tail: String = transcript.chars().skip(n - 6000).collect();
    format!("{head}\n…（商讨中段 {} 字省略，结论在尾部）…\n{tail}", n - 8000)
}

use memchain_model::{ChatMessage, ChatOptions, ModelError, OpenAiClient, ProviderConfig, ReasoningEffort};

use crate::orchestrator::{effort_for, route_for_role, PlanningLedger, Role, RouteDecision};

use crate::profile::{Profiler, Stage};
use crate::rate::{estimate_tokens, RateTracker};
use crate::{
    bootstrap_prompt, detect_reproduce, explore_prompt_with_context,
    is_verification_call, plan_multi, reason_prompt, summary_prompt,
    tool_output_hash, Blackboard, MultiMode, SharedBlackboard, Slot,
    StopSignal,
};

/// 并行路数上限（主+副+超级智能体队员）：12 路验收 + 余量。
pub const MAX_LANES: usize = 16;
/// 早停取消哨兵：caller 被 StopSignal 取消时返回此错误串，
/// 执行层据此把该路记为「已取消」而非失败。
pub const LANE_CANCELLED: &str = "__memchain_lane_cancelled__";
/// intent 认领租约：心跳 15s 续租，90s 无心跳可被再认领。
const CLAIM_LEASE_MS: u64 = 90_000;

/// 长尾宽限（ms）：多数路/其余路已完成、只剩慢路时，慢路
/// 再跑这么久仍未回就剪枝放弃、用已完成结果汇总（明示）。
/// 环境变量 MEMCHAIN_STRAGGLER_GRACE_MS 可调（0=禁用剪枝），
/// 默认 180s。旧版 Rust 三模式根本没有这条：慢路独跑
/// 696s 也无人改派/剪枝，快路只能干等栅栏。
pub fn straggler_grace() -> Duration {
    let ms = std::env::var("MEMCHAIN_STRAGGLER_GRACE_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(180_000)
        .min(1_800_000);
    Duration::from_millis(ms)
}

/// 主智能体周期纠偏间隔：explore 并行期间主智能体每隔
/// 这么久读一次黑板纠偏（判跑偏/补意图/淘汰矛盾意图），
/// 不再只等无可认领时才 reason。环境变量
/// MEMCHAIN_CORRECTION_INTERVAL_MS 可调（0=禁用），默认 90s。
pub fn correction_interval() -> Duration {
    let ms = std::env::var("MEMCHAIN_CORRECTION_INTERVAL_MS")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(90_000)
        .min(1_800_000);
    Duration::from_millis(ms)
}

/// G2 规划预算单账（审计P0#2）：bootstrap/reason/周期纠偏/
/// 汇总跳过四环节共用同一本账 max(20000, 总预算20%)，不再
/// 6000 与 20% 与 30 万三套口径打架（bootstrap 超 6000 后
/// reason 永久跳过变无规划）。环境变量
/// MEMCHAIN_MAIN_PLAN_TOKEN_BUDGET 是显式覆盖、进同一本账，
/// 不再与 20% 取 min 另起一账。总预算不限（0）按默认
/// 150 万口径的 20% = 30 万封顶规划。
pub fn planning_budget_for(token_budget: u64,
    env_override: Option<u64>) -> u64 {
    if let Some(v) = env_override.filter(|v| *v > 0) { return v; }
    let total = if token_budget > 0 { token_budget } else { 1_500_000 };
    (total / 5).max(20_000)
}
fn plan_budget_env_override() -> Option<u64> {
    std::env::var("MEMCHAIN_MAIN_PLAN_TOKEN_BUDGET")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
}
/// 默认总预算（150 万）下的规划单账，兼容旧调用口径。
pub fn main_plan_budget() -> u64 {
    planning_budget_for(1_500_000, plan_budget_env_override())
}

/// G1 重规划判据（审计P0#1）：只认新 fact。未验假设恒>0
/// 不再触发 reason 空转——假设靠探针意图推进、带证据 FACT
/// 清账（blackboard settle_hypotheses），无新 fact 即收尾。
pub fn want_replan(goal_none: bool, replans: usize,
    max_replans: usize, fact_count: usize, facts_baseline: usize)
    -> bool {
    goal_none && replans < max_replans && fact_count > facts_baseline
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 纯讨论关键词：只有这些词且无解题信号时才商讨（auto 口径）。
pub const PURE_DISCUSS_KW: &[&str] = &[
    "商讨", "讨论", "辩论", "评审", "挑刺", "头脑风暴", "征求意见",
];

/// 解题信号判定（0.7.4 扩面）：返回命中的信号标签，空 =
/// 非解题。0.7.3 实机折潮 EBBTIDE 仍商讨 board=null、续聊
/// 「继续」无信号致 D1 失效——根因信号表太窄。现覆盖：
/// crypto/类型：/题目类型/附件路径/zip/继续解/解出等强信号；
/// 会话上下文标记（task 含历史上下文时，历史里的解题信号
/// 一并判，强信号扫描本就覆盖全文）；裸续聊「继续/接着」
/// 在无纯讨论词时按续解处理（「继续讨论」仍是真讨论）。
/// 强信号压过一切讨论词：解题 100% 执行。
pub fn solving_signals(task: &str) -> Vec<&'static str> {
    // 串题隔离：强信号只认用户任务，注入块他题 flag/crypto
    // 不把本轮讨论带成解题；裸续聊才借历史判续解（见下）。
    let (user_owned, injection) = crate::blackboard::split_task_injection(task);
    let task = user_owned.as_str();
    let low = task.to_ascii_lowercase();
    let has = |ks: &[&str]| ks.iter().any(|k| low.contains(k) || task.contains(k));
    let mut out: Vec<&'static str> = Vec::new();
    let strong: &[(&str, &[&str])] = &[
        ("flag", &["flag"]),
        ("ctf", &["ctf"]),
        ("crypto", &["crypto", "密码学"]),
        ("pwn", &["pwn"]),
        ("逆向", &["逆向", "reverse"]),
        ("取证", &["取证", "forensics", "隐写"]),
        ("类型：", &["类型：", "类型:"]),
        ("题目类型", &["题目类型", "题型：", "题型:"]),
        ("题目", &["题目：", "题目:", "这道题", "题目是"]),
        ("附件", &["附件"]),
        ("zip", &["zip"]),
        ("解题", &["解题"]),
        ("求解", &["求解"]),
        ("继续解", &["继续解", "接着解", "继续做这道", "接着做这道"]),
        ("解出", &["解出"]),
        ("解密", &["解密"]),
        ("恢复密钥", &["恢复密钥"]),
        ("靶机", &["靶机"]),
        ("keystream", &["keystream"]),
        ("spec+", &["spec+"]),
    ];
    for (label, needles) in strong {
        if has(needles) { out.push(label); }
    }
    // 附件路径：真文件名/路径形态（附件路径：/x/y.zip、
    // chall.py 等），不靠「附件」二字
    if task.contains("附件路径")
        || !crate::solution_gate::extract_attachments(task).is_empty() {
        out.push("附件路径");
    }
    let history = !injection.trim().is_empty()
        || has(&["历史上下文", "会话上下文", "历史对话",
        "上下文标记", "【历史", "【上下文", "[历史", "[上下文",
        "上一轮", "续聊"]);
    let trimmed = task.trim();
    let bare_continue = ["继续", "继续吧", "接着", "接着来",
        "继续做", "接着做", "continue", "go on"]
        .iter().any(|k| trimmed.eq_ignore_ascii_case(k))
        || (trimmed.chars().count() <= 8
            && (trimmed.starts_with("继续") || trimmed.starts_with("接着")));
    if !out.is_empty() {
        if history { out.push("会话上下文"); }
        return out;
    }
    // 无强信号：历史上下文 + 续聊词 = 续解上一题；裸「继续」
    // 无纯讨论词也按续解（续聊场景默认接着解，不进商讨）
    let pure_discuss = PURE_DISCUSS_KW.iter().any(|k| task.contains(k));
    if bare_continue && !pure_discuss {
        if history { out.push("会话上下文"); }
        out.push("续聊继续");
        return out;
    }
    if history && (trimmed.contains("继续") || trimmed.contains("接着"))
        && !pure_discuss {
        out.push("会话上下文");
        out.push("续聊继续");
        return out;
    }
    out
}

/// 难度自适应路数上限（execute 口径）：按信号/长度/附件
/// 计分——简单题单/双路（主+一副复核，不为简单题烧多路）、
/// 中等题至多 4 路、难题全路（超级智能体显式多路不砍）。
/// 返回值封顶 available，下限 1。
pub fn adaptive_lane_cap(task: &str, signals: &[&str], available: usize) -> usize {
    let owned = crate::blackboard::user_task_of(task);
    let task = owned.as_str();
    let attachments = crate::solution_gate::extract_attachments(task).len();
    let tier = crate::guard::classify_tier(task, attachments);
    let chars = task.chars().count();
    let mut score: i32 = match tier {
        crate::guard::Tier::Simple => 0,
        crate::guard::Tier::Medium => 2,
        crate::guard::Tier::Hard => 4,
    };
    if chars > 600 { score += 1; }
    if chars > 2000 { score += 1; }
    if attachments >= 1 { score += 1; }
    if attachments >= 3 { score += 1; }
    if signals.len() >= 3 { score += 1; }
    let cap = if score >= 4 {
        available
    } else if score >= 2 {
        4
    } else {
        2
    };
    cap.min(available).max(1)
}

/// emit 同文去重守卫（0.7.4）：thinking 类通知（剪枝/模式/
/// 熔断等）同 agent+phase+text 只发一次。0.7.3 实机剪枝
/// 同句 10ms 连发 357 次，单点 swap 守卫在某条路径未生效，
/// 故 emit 层再加一层与调用点无关的去重。step-done/lane-*
/// 是真进度不去重（同文多轮发言照常上屏）。
#[derive(Default)]
pub struct OnceEmit {
    seen: std::sync::Mutex<std::collections::HashSet<(String, String, String)>>,
}

impl OnceEmit {
    pub fn should_emit(&self, agent: &str, phase: &str, kind: &str, text: &str) -> bool {
        if kind != "thinking" { return true; }
        self.seen.lock().unwrap_or_else(|e| e.into_inner())
            .insert((agent.to_string(), phase.to_string(), text.to_string()))
    }
}

/// 工具调用全参签名（0.7.7）：对完整参数文本哈希，
/// 不再用 90/200 字截断前缀计数——不同脚本开头同为
/// import 不再误计同参（0.7.4 假死循环 Hint 主源）。
pub fn tool_signature(full_text: &str) -> String {
    let normalized: String = full_text.split_whitespace()
        .collect::<Vec<_>>().join(" ");
    tool_output_hash(&normalized)
}

/// 同工具同参重复检测（execute 层能做的部分）：按全参
/// 哈希签名计数，第 3 次相同签名触发一次（返回次数），
/// 之后不再重复报。校验类命令豁免：照步骤反复跑校验器
/// 是复现常态不是死循环。触发后调用方写定向 Hint（只发
/// 当事路，不广播全路）+ emit 明示。
#[derive(Default)]
pub struct ToolRepeatGuard {
    counts: std::collections::HashMap<String, usize>,
}

impl ToolRepeatGuard {
    pub const THRESHOLD: usize = 3;
    pub fn record(&mut self, signature: &str) -> Option<usize> {
        self.record_call(signature, signature)
    }
    /// signature=全参哈希或完整调用文本；label 供校验判定。
    pub fn record_call(&mut self, signature: &str, label: &str)
        -> Option<usize> {
        if is_verification_call(label) || is_verification_call(signature) {
            return None;
        }
        let key = tool_signature(signature);
        let n = self.counts.entry(key).or_insert(0);
        *n += 1;
        if *n == Self::THRESHOLD { Some(*n) } else { None }
    }
}

/// 长尾剪枝决策（关键点产出率对冲）：独跑/多数完成已超
/// 宽限、且距上次进展（新关键点/新事实）也超宽限才剪；
/// 有进展不剪。hedge_cap 为对冲总上限（弱进展信号如
/// token 增长防无限续命），None = 真关键点进展不封顶。
pub fn should_prune(
    solo_elapsed: Duration,
    since_progress: Duration,
    grace: Duration,
    hedge_cap_elapsed: Option<Duration>,
) -> bool {
    if grace.is_zero() || solo_elapsed < grace {
        return false;
    }
    if let Some(cap) = hedge_cap_elapsed {
        if cap >= grace.saturating_mul(2) {
            return true;
        }
    }
    since_progress >= grace
}

/// 零关键点轮次 streak 更新：本轮关键点零增长 streak+1，
/// 连续 2 轮触发强制换假设注入并清零；有增长清零不触发。
pub fn zero_keypoint_update(streak: usize, before: usize, after: usize) -> (usize, bool) {
    if after > before {
        return (0, false);
    }
    let next = streak + 1;
    if next >= 2 { (0, true) } else { (next, false) }
}

/// 一步的执行结果（sidecar steps 的 agent/phase/text 口径）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepResult {
    pub agent: String,
    pub phase: String,
    pub text: String,
}

/// 细粒度进度事件（0.4.99）：每路开始/工具/完成实时回调，
/// 前端 trace 面板逐条展示，不再只在整步完成后蹦一条。
#[derive(Debug, Clone, PartialEq)]
pub struct ProgressEvent {
    pub agent: String,
    pub phase: String,
    /// lane-start | lane-done | lane-failed | lane-rate | tool-start |
    /// tool-done | thinking | board | step-done
    pub kind: String,
    pub text: String,
    pub elapsed_secs: u64,
    /// 速率表字段（kind=lane-rate 时有效，其余为 0/空）：
    /// 本路累计输出 token、1s/5s 窗口 tok/s、聚合 token 与
    /// 聚合 tok/s（=各路之和）、是否含估算。
    pub model: String,
    pub tokens: u64,
    pub rate_1s: f64,
    pub rate_5s: f64,
    pub agg_tokens: u64,
    pub agg_rate_1s: f64,
    pub agg_rate_5s: f64,
    pub estimated: bool,
    pub done: bool,
    pub failed: bool,
    /// 结构化黑板快照（kind=board 时有效）：前端据此实时转
    /// 控制台节点，不再解析 text 渲染文本；其余事件为 None。
    /// 需新安装包（core 二进制），旧 core 前端走文本解析兜底。
    pub board: Option<Blackboard>,
    /// 推理 token（本路总 token 的子集）、工具/模型耗时（ms）。
    pub reasoning_tokens: u64,
    pub tool_ms: u64,
    pub model_ms: u64,
    /// 思考路由上屏（0.7.21）：本路当前角色键/等级、
    /// 该角色累计 token、规划账累计与占总输出百分比。
    /// lane-rate 帧有效，其余事件为空/0。
    pub role: String,
    pub effort: String,
    pub role_tokens: u64,
    pub planning_tokens: u64,
    pub planning_share_pct: f64,
    /// 本路输入 token 估算累计（成本实测，与输出分开）。
    pub input_tokens: u64,
}

impl ProgressEvent {
    fn plain(agent: &str, phase: &str, kind: &str, text: String, elapsed_secs: u64) -> Self {
        ProgressEvent {
            agent: agent.to_string(), phase: phase.to_string(),
            kind: kind.to_string(), text, elapsed_secs,
            model: String::new(), tokens: 0, rate_1s: 0.0, rate_5s: 0.0,
            agg_tokens: 0, agg_rate_1s: 0.0, agg_rate_5s: 0.0, estimated: false,
            done: false, failed: false, board: None,
            reasoning_tokens: 0, tool_ms: 0, model_ms: 0,
            role: String::new(), effort: String::new(),
            role_tokens: 0, planning_tokens: 0, planning_share_pct: 0.0,
            input_tokens: 0,
        }
    }
}

/// 编排结果（sidecar `{mode, steps, final}` 口径）。
/// 注意 single 模式 steps 为空、只有 final（与 sidecar 一致；
/// plan_multi 的单步计划只是决策口径，不进结果）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MultiOutcome {
    pub mode: MultiMode,
    pub steps: Vec<StepResult>,
    pub final_text: String,
}

/// 编排失败。文案可直接作 UI hint（sidecar 口径）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentError {
    /// 主槽位未选（sidecar 400）。
    NoMainSlot,
    /// 任务为空（sidecar 400）。
    EmptyTask,
    /// 槽位配置不合法（重复模型/超过主+两副/空 provider 或
    /// model，sidecar 400）：调用前拦下，不花冤枉调用费，
    /// 也不拿同一模型冒充多智能体商讨。
    BadSlots(String),
    /// 某一步模型调用失败；带 agent/phase 定位，message 为底层原因。
    Call {
        agent: String,
        phase: String,
        message: String,
    },
}

impl AgentError {
    /// 对外 HTTP 状态码口径：参数问题 400，调用失败 502。
    pub fn status_code(&self) -> u16 {
        match self {
            AgentError::NoMainSlot | AgentError::EmptyTask | AgentError::BadSlots(_) => 400,
            AgentError::Call { .. } => 502,
        }
    }
}

impl fmt::Display for AgentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AgentError::NoMainSlot => f.write_str("主智能体还没选模型：左侧「多智能体协同」里先选"),
            AgentError::EmptyTask => f.write_str("任务不能为空"),
            AgentError::BadSlots(m) => f.write_str(m),
            AgentError::Call {
                agent,
                phase,
                message,
            } => {
                write!(f, "{agent}（{phase}）调用失败：{message}")
            }
        }
    }
}

impl std::error::Error for AgentError {}

/// 注入式模型调用：给槽位 + system/user 提示词，返回模型文本。
/// 须 `Sync`：分方向模式会多线程并行调用副智能体。
pub trait AgentCaller: Sync {
    fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String>;
    /// 带细粒度事件的调用：工具环 caller 覆盖它，逐工具回调
    /// (kind, text)；默认退回普通 call（无路内事件，如实）。
    fn call_progress(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        _on_event: &(dyn Fn(&str, &str) + Sync),
    ) -> Result<String, String> {
        self.call(slot, system, user)
    }
    /// 可取消调用：一路命中目标早停时 cancel 置位，caller 应在
    /// 流式 chunk / 工具轮次边界真停（断流/不再发请求）并返回
    /// [`LANE_CANCELLED`]。默认实现只在开始前查一次。
    /// token 计量事件协议（on_event）：("token-est", n) 流式
    /// 估算增量、("token-usage", n) usage 真值增量、
    /// ("token-usage-total", n) 流式末帧 usage 累计（覆盖估算）。
    fn call_cancellable(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<String, String> {
        if cancel.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(LANE_CANCELLED.to_string());
        }
        self.call_progress(slot, system, user, on_event)
    }
    /// 带黑板增量收件箱的可取消调用（0.7.5 B1/B2）：caller
    /// 在每个工具轮边界 poll `inbox()`，非空即注入下一轮
    /// prompt——在途路不等整段返回就收到其他路新事实与
    /// 广播 Hint。默认实现忽略 inbox 退回普通可取消调用
    /// （无工具环的 caller 本就整段返回后下一轮可见）。
    fn call_cancellable_inbox(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
        cancel: &std::sync::atomic::AtomicBool,
        _inbox: &(dyn Fn() -> String + Sync),
    ) -> Result<String, String> {
        self.call_cancellable(slot, system, user, on_event, cancel)
    }
    /// 带思考路由的调用（0.7.21 Orchestrator 分层）：
    /// route 给出本次调用的角色与等级，生产 caller 照此
    /// 发 reasoning 参数；默认实现忽略路由退回普通调用
    /// （mock/旧 caller 不假装已按等级跑，等级仍在
    /// execute 层计量上屏明示）。
    fn call_routed(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
        cancel: &std::sync::atomic::AtomicBool,
        inbox: &(dyn Fn() -> String + Sync),
        _route: &RouteDecision,
    ) -> Result<String, String> {
        self.call_cancellable_inbox(slot, system, user, on_event, cancel, inbox)
    }
}

/// 闭包直接当 caller（简单场景/测试）。
impl<F> AgentCaller for F
where
    F: Fn(&Slot, &str, &str) -> Result<String, String> + Sync,
{
    fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String> {
        self(slot, system, user)
    }
}

/// 生产 caller：按槽位的 provider 解析出客户端（配置/密钥来源由
/// 调用方注入，如读 DB + 凭据文件），走非流式对话（sidecar call 口径）。
pub struct ModelCaller<F>
where
    F: Fn(&Slot) -> Result<OpenAiClient, ModelError> + Sync,
{
    resolve: F,
    options: ChatOptions,
}

impl<F> ModelCaller<F>
where
    F: Fn(&Slot) -> Result<OpenAiClient, ModelError> + Sync,
{
    pub fn new(resolve: F) -> Self {
        Self {
            resolve,
            options: ChatOptions::default(),
        }
    }

    pub fn with_options(resolve: F, options: ChatOptions) -> Self {
        Self { resolve, options }
    }
}

impl<F> AgentCaller for ModelCaller<F>
where
    F: Fn(&Slot) -> Result<OpenAiClient, ModelError> + Sync,
{
    fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String> {
        self.call_progress(slot, system, user, &|_, _| {})
    }
    fn call_progress(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
    ) -> Result<String, String> {
        let client = (self.resolve)(slot).map_err(|e| e.to_string())?;
        let messages = vec![ChatMessage::system(system), ChatMessage::user(user)];
        let c = client
            .chat_complete(&slot.model, &messages, &self.options)
            .map_err(|e| e.to_string())?;
        if let Some(n) = c.usage.and_then(|u| u.completion_tokens) {
            on_event("token-usage", &n.to_string());
        }
        Ok(c.text)
    }
    fn call_cancellable(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<String, String> {
        // B3 真取消：模型调用在途时 cancel 置位即刻返回，
        // 不等整段超时（底层请求线程被放弃、响应丢弃）。
        let client = (self.resolve)(slot).map_err(|e| e.to_string())?;
        let messages = vec![ChatMessage::system(system), ChatMessage::user(user)];
        let c = client
            .chat_complete_cancellable(&slot.model, &messages, &self.options, cancel)
            .map_err(|e| if e.is_cancelled() {
                LANE_CANCELLED.to_string()
            } else { e.to_string() })?;
        if let Some(n) = c.usage.and_then(|u| u.completion_tokens) {
            on_event("token-usage", &n.to_string());
        }
        Ok(c.text)
    }

    fn call_routed(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
        cancel: &std::sync::atomic::AtomicBool,
        _inbox: &(dyn Fn() -> String + Sync),
        route: &RouteDecision,
    ) -> Result<String, String> {
        // 等级按角色绑定真发：路由等级覆盖构造时锚点，
        // Single 无路由等级时保持原 options 不发参数
        let mut options = self.options.clone();
        if route.effort.is_some() {
            options.reasoning_effort = route.effort;
        }
        let client = (self.resolve)(slot).map_err(|e| e.to_string())?;
        let messages = vec![ChatMessage::system(system), ChatMessage::user(user)];
        let c = client
            .chat_complete_cancellable(&slot.model, &messages, &options, cancel)
            .map_err(|e| if e.is_cancelled() {
                LANE_CANCELLED.to_string()
            } else { e.to_string() })?;
        if let Some(n) = c.usage.and_then(|u| u.completion_tokens) {
            on_event("token-usage", &n.to_string());
        }
        Ok(c.text)
    }
}

/// 生产 caller（目录版）：调用方把已配置提供商（含密钥，内存传入、
/// 不落盘）整表注入，编排按槽位 provider 查表建真实客户端。
/// core `multi.run` 用它；查不到的提供商按 sidecar resolveProvider
/// 口径报「未配置」400 类错误。客户端按 provider 缓存复用连接池。
pub struct DirectoryCaller {
    configs: HashMap<String, ProviderConfig>,
    clients: std::sync::Mutex<HashMap<String, OpenAiClient>>,
    options: ChatOptions,
}

impl DirectoryCaller {
    pub fn new(configs: Vec<ProviderConfig>) -> Self {
        Self::with_options(configs, ChatOptions::default())
    }

    pub fn with_options(configs: Vec<ProviderConfig>, options: ChatOptions) -> Self {
        Self {
            configs: configs
                .into_iter()
                .map(|c| (c.provider_id.clone(), c))
                .collect(),
            clients: std::sync::Mutex::new(HashMap::new()),
            options,
        }
    }

    fn client_for(&self, provider_id: &str) -> Result<OpenAiClient, String> {
        if let Some(c) = self.clients.lock().unwrap().get(provider_id) {
            return Ok(c.clone());
        }
        let cfg = self
            .configs
            .get(provider_id)
            .ok_or_else(|| format!("提供商 {provider_id} 未配置：先到设置 → 模型添加"))?;
        let client = OpenAiClient::new(cfg).map_err(|e| e.to_string())?;
        self.clients
            .lock()
            .unwrap()
            .insert(provider_id.to_string(), client.clone());
        Ok(client)
    }
}

impl AgentCaller for DirectoryCaller {
    fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String> {
        self.call_progress(slot, system, user, &|_, _| {})
    }
    fn call_progress(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
    ) -> Result<String, String> {
        let client = self.client_for(&slot.provider_id)?;
        let messages = vec![ChatMessage::system(system), ChatMessage::user(user)];
        let c = client
            .chat_complete(&slot.model, &messages, &self.options)
            .map_err(|e| e.to_string())?;
        if let Some(n) = c.usage.and_then(|u| u.completion_tokens) {
            on_event("token-usage", &n.to_string());
        }
        Ok(c.text)
    }
    fn call_cancellable(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<String, String> {
        // B3 真取消：模型调用在途时 cancel 置位即刻返回，
        // 不等整段超时（底层请求线程被放弃、响应丢弃）。
        let client = self.client_for(&slot.provider_id)?;
        let messages = vec![ChatMessage::system(system), ChatMessage::user(user)];
        let c = client
            .chat_complete_cancellable(&slot.model, &messages, &self.options, cancel)
            .map_err(|e| if e.is_cancelled() {
                LANE_CANCELLED.to_string()
            } else { e.to_string() })?;
        if let Some(n) = c.usage.and_then(|u| u.completion_tokens) {
            on_event("token-usage", &n.to_string());
        }
        Ok(c.text)
    }

    fn call_routed(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
        cancel: &std::sync::atomic::AtomicBool,
        _inbox: &(dyn Fn() -> String + Sync),
        route: &RouteDecision,
    ) -> Result<String, String> {
        // 等级按角色绑定真发：路由等级覆盖构造时锚点，
        // Single 无路由等级时保持原 options 不发参数
        let mut options = self.options.clone();
        if route.effort.is_some() {
            options.reasoning_effort = route.effort;
        }
        let client = self.client_for(&slot.provider_id)?;
        let messages = vec![ChatMessage::system(system), ChatMessage::user(user)];
        let c = client
            .chat_complete_cancellable(&slot.model, &messages, &options, cancel)
            .map_err(|e| if e.is_cancelled() {
                LANE_CANCELLED.to_string()
            } else { e.to_string() })?;
        if let Some(n) = c.usage.and_then(|u| u.completion_tokens) {
            on_event("token-usage", &n.to_string());
        }
        Ok(c.text)
    }
}

/// 执行编排。`slots` 首个为主、其余为副（None 忽略）；
/// `mode` 为 auto/discuss/split/single（auto 默认商讨）；
/// `duration_secs` 商讨时长预算（秒）：商讨按情况进行、不按
/// 固定轮数，至少商讨 1 轮，之后每轮结束检查——已用时长
/// >= duration_secs 到软检查点：最近发言仍有新颖度则自适应
/// 延长续跑（无轮数硬上限），存活副全部以【收敛】开头则
/// 收敛停，连续低新颖度停滞收尾；记录超线就地压缩不断。
/// duration_secs=0 时商讨 1 轮即停。分方向/单智能体不受时长影响。
pub fn execute_multi(
    caller: &dyn AgentCaller,
    slots: &[Option<Slot>],
    mode: &str,
    duration_secs: u64,
    task: &str,
) -> Result<MultiOutcome, AgentError> {
    execute_multi_with_progress(caller, slots, mode, duration_secs, task, &mut |_| {})
}

/// 同 [`execute_multi`]，每完成一步回调 `on_step`。
pub fn execute_multi_with_progress(
    caller: &dyn AgentCaller,
    slots: &[Option<Slot>],
    mode: &str,
    duration_secs: u64,
    task: &str,
    on_step: &mut dyn FnMut(&StepResult),
) -> Result<MultiOutcome, AgentError> {
    // 旧回调非 Sync：先收集完成步，结束后顺序回调
    let done = std::sync::Mutex::new(Vec::new());
    let out = execute_multi_with_events(caller, slots, mode, duration_secs, task, &|ev| {
        if ev.kind == "step-done" {
            if let Ok(mut v) = done.lock() {
                v.push(StepResult {
                    agent: ev.agent.clone(),
                    phase: ev.phase.clone(),
                    text: ev.text.clone(),
                });
            }
        }
    });
    if let Ok(v) = done.lock() {
        for step in v.iter() { on_step(step); }
    }
    out
}

/// 同 [`execute_multi_with_progress`]，带用户思考等级锚点
/// （0.7.21 路由：主路规划/纠偏/验证/裁决强思考、副路
/// 探针低思考，锚点口径见 orchestrator::effort_for）。
#[allow(clippy::too_many_arguments)]
pub fn execute_multi_with_progress_effort(
    caller: &dyn AgentCaller,
    slots: &[Option<Slot>],
    mode: &str,
    duration_secs: u64,
    task: &str,
    on_step: &mut dyn FnMut(&StepResult),
    base_effort: Option<ReasoningEffort>,
) -> Result<MultiOutcome, AgentError> {
    let done = std::sync::Mutex::new(Vec::new());
    let out = execute_multi_with_events_budget_feed_resume_effort(
        caller, slots, mode, duration_secs, task, &|ev| {
            if ev.kind == "step-done" {
                if let Ok(mut v) = done.lock() {
                    v.push(StepResult {
                        agent: ev.agent.clone(),
                        phase: ev.phase.clone(),
                        text: ev.text.clone(),
                    });
                }
            }
        }, 1_500_000, None, None, base_effort);
    if let Ok(v) = done.lock() {
        for step in v.iter() { on_step(step); }
    }
    out
}


/// 一次模型调用的统一包装：lane-start/done 事件、token 计量
/// （caller 流式事件优先；整段无计量事件时按产出字符估算并
/// 标注）、早停取消透传。并行路在各自线程调用，tracker 只
/// 短锁记账，不护调用本身。
#[allow(clippy::too_many_arguments)]
fn call_inner(
    profiler: &Profiler,
    caller: &dyn AgentCaller,
    tracker: &std::sync::Mutex<RateTracker>,
    emit: &(dyn Fn(&str, &str, &str, String) + Sync),
    emit_rate: &(dyn Fn(&str, &str, &str, bool) + Sync),
    slot: &Slot,
    agent: &str,
    phase: &str,
    system: &str,
    user: &str,
    stop: Option<&StopSignal>,
    lane_cancel: Option<&std::sync::atomic::AtomicBool>,
    board: Option<&SharedBlackboard>,
    role: Role,
    base_effort: Option<ReasoningEffort>,
    ledger: &PlanningLedger,
) -> Result<String, AgentError> {
    // 思考路由（0.7.21）：角色由调用点显式声明（权重单
    // 权威，不按 phase 子串猜）、等级按用户锚点分层、
    // 规划账吃紧先降档；裁决上屏明示不偷偷改
    let route = route_for_role(role, base_effort, Some(ledger));
    emit(agent, phase, "lane-start",
        format!("{agent} · {phase} 开始（{}）", slot.model));
    emit(agent, phase, "thinking", route.describe(agent, phase));
    let lane_started = Instant::now();
    let model_ms_before = tracker.lock().unwrap_or_else(|e| e.into_inner())
        .snapshot().lanes.iter().find(|l| l.lane == agent)
        .map(|l| l.model_ms).unwrap_or(0);
    let call_id = {
        let mut tr = tracker.lock().unwrap_or_else(|e| e.into_inner());
        let id = tr.begin_call_routed(agent, &slot.model,
            route.role.key(), route.effort_str());
        // 输入成本实测：system+user 字符估算按角色入账
        // （工具环后续轮次输入增长不在此列，明示估算口径）
        tr.record_input(agent, route.role.key(),
            estimate_tokens(system) + estimate_tokens(user));
        id
    };
    // 本次调用 token 归属账（角色计量+规划账共用）：
    // (已归属净额, provisional 估算, usage-total 已见值)。
    // usage 真值覆盖估算时按差额回冲，不双计；并发同 lane
    // （主路纠偏+探索）各记各的，不用 lane 前后差串账。
    let attributed = std::sync::Mutex::new((0i64, 0i64, 0i64));
    let attribute = |delta: i64| {
        if delta == 0 { return; }
        tracker.lock().unwrap_or_else(|e| e.into_inner())
            .record_role_tokens(route.role.key(), delta);
        ledger.record_signed(route.role, delta);
    };
    emit_rate(agent, phase, &slot.model, true);
    // 实际模型（替补切换时 wrapper 发 lane-model 更新，速率表
    // 显示真正在跑的模型+替补/降级标注，不冒充主模型）
    let cur_model = std::sync::Mutex::new(slot.model.clone());
    // 死循环检测（execute 层）：同工具同参（全参哈希签名）
    // /同工具同输出哈希重复达阈值，写定向 Hint 只发当事路
    // （不广播全路）；校验命令豁免（复现常态）；复现模式
    // 口径回检查点对证不换假设。工具环在 caller 内，
    // 本层不假装能改在途调用的参数
    let tool_guard = std::sync::Mutex::new(ToolRepeatGuard::default());
    // 逐步对证账本（0.7.7 路D）：路内 STEP/CHECK/DERIVE
    // 行即时入账，跳步/卡步/矛盾当场广播黑板 Hint（各路
    // 下一轮吸收）+上屏；工具结果帧同步挂步自动比对。
    // caller 工具环内的本地注入在 routes 侧另有同一账本，
    // 这里保证换 caller 时黑板侧仍看得见执行力状态。
    let step_ledger = std::sync::Mutex::new({
        let mut l = crate::stepcheck::StepLedger::new();
        if let Some(board) = board {
            l.restore_verified(&board.step_verified());
        }
        l
    });
    let note_tool_repeat = |signature: &str, label: &str| {
        let hit = tool_guard.lock().unwrap_or_else(|e| e.into_inner())
            .record_call(signature, label);
        if let Some(n) = hit {
            let reproduce = board.map(|b| b.is_reproduce())
                .unwrap_or(false);
            let directive = if reproduce {
                "回当前检查点逐项对证期望/观测差，改参数/输入后再跑，不原样重复、不换假设不找巧路"
            } else {
                "禁止再用相同工具相同参数，换工具/换参数/换假设，先写可证伪探针"
            };
            emit(agent, phase, "thinking", format!(
                "死循环检测：{agent} 同工具同参重复 {n} 次（{label}），已定向注入当事路：{directive}"));
            if let Some(board) = board {
                board.add_hint_to(&format!(
                    "同工具同参重复 {n} 次（{label}）：{directive}；校验命令重复跑不在此列"),
                    "guard", agent);
            }
        }
    };
    let lane_events = |kind: &str, text: &str| {
        match kind {
            "lane-model" => {
                *cur_model.lock().unwrap_or_else(|e| e.into_inner()) = text.to_string();
                emit_rate(agent, phase, text, true);
            }
            // 阶段剖析细分事件（caller 报入，不上屏刷 trace）：
            // profile-tool=工具本体ms、profile-model=一轮API、
            // profile-ttft=流式首字ms
            "profile-tool" => {
                profiler.count("tool_calls", 1);
                if let Ok(ms) = text.trim().parse::<u64>() {
                    profiler.record(Stage::Tool, agent, profiler.elapsed_ms(), ms, 0);
                }
            }
            "profile-model" => profiler.count("model_rounds", 1),
            "profile-ttft" => {
                profiler.count("ttft_count", 1);
                if let Ok(ms) = text.trim().parse::<u64>() {
                    profiler.count("ttft_ms_sum", ms);
                }
            }
            "token-est" | "token-est-final" | "token-usage" | "token-usage-total"
            | "reasoning-est" | "reasoning-usage" | "tool-time" | "model-time" => {
                if let Ok(n) = text.trim().parse::<u64>() {
                    let m = cur_model.lock().unwrap_or_else(|e| e.into_inner()).clone();
                    let mut tr = tracker.lock().unwrap_or_else(|e| e.into_inner());
                    let now = Instant::now();
                    match kind {
                        "token-est" => tr.record_est_delta_call(
                            call_id, agent, &m, n, now),
                        "token-est-final" => tr.record_est_final(agent, &m, n),
                        "token-usage" => tr.record_usage_delta_call(
                            call_id, agent, &m, n, now),
                        "token-usage-total" => tr.record_usage_total_call(
                            call_id, agent, &m, n, now),
                        // 推理 token 是总 token 的子集，单列不双加
                        "reasoning-est" | "reasoning-usage" => {
                            tr.record_reasoning(agent, &m, n);
                            tr.record_role_reasoning(route.role.key(), n);
                        }
                        "tool-time" => tr.record_tool_ms(agent, &m, n),
                        _ => tr.record_model_ms(agent, &m, n),
                    }
                    drop(tr);
                    // 角色归属：与 lane 同口径（估算 provisional、
                    // usage 覆盖回冲），规划角色同步进规划账
                    let delta = {
                        let mut a = attributed.lock()
                            .unwrap_or_else(|e| e.into_inner());
                        let d = match kind {
                            "token-est" => { a.1 += n as i64; n as i64 }
                            "token-est-final" => n as i64,
                            "token-usage" => {
                                let d = n as i64 - a.1; a.1 = 0; d
                            }
                            "token-usage-total" => {
                                let d = n as i64 - a.2 - a.1;
                                a.2 = n as i64; a.1 = 0; d
                            }
                            _ => 0,
                        };
                        a.0 += d;
                        d
                    };
                    attribute(delta);
                }
                let m = cur_model.lock().unwrap_or_else(|e| e.into_inner()).clone();
                emit_rate(agent, phase, &m, false);
            }
            // 真实工具事件帧（运行时 caller 对全文预扫描后发）：
            // tool-result\t名\t出错0/1\t验证成功0/1\t哈希\tflag,flag\t摘要
            // 入黑板作 GOAL 早停门控凭据，模型正文造不出此帧。
            "tool-result" => {
                // 逐步对证：工具摘要挂当前步比对预期 vs 实际，
                // 对不上当场定位卡步广播（摘要截断可能漏强
                // token，故只广播不做终局判定，终局在 routes）
                {
                    let f0: Vec<&str> = text.splitn(6, '\t').collect();
                    if f0.len() >= 6 {
                        let notices = step_ledger.lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .record_tool_result(f0[0], f0[5], f0[1] == "1");
                        for n in notices {
                            emit(agent, phase, "thinking", format!(
                                "逐步对证：{agent} {}", n.message));
                            if let Some(board) = board {
                                board.add_hint(&format!("{agent} {}", n.message), "guard");
                            }
                        }
                    }
                }
                // 同工具同输出哈希重复 = 同参重跑的强信号
                let f: Vec<&str> = text.splitn(7, '\t').collect();
                if f.len() >= 4 && !f[3].is_empty() {
                    // label 带摘要：校验输出重复（FAIL/PASS 对证）
                    // 豁免，不当死循环打断复现
                    let label = format!("{} {}",
                        f[0], f.get(5).copied().unwrap_or(""));
                    note_tool_repeat(
                        &format!("tool-result:{}:{}", f[0], f[3]), &label);
                }
                if let Some(board) = board {
                    if f.len() >= 5 {
                        board.record_tool_event_scanned_with_args(agent, f[0],
                            f[4].split(',').filter(|x| !x.is_empty())
                                .map(|x| x.to_string()).collect(),
                            f[2] == "1", f[3],
                            f.get(5).copied().unwrap_or(""),
                            f[1] == "1",
                            f.get(6).copied().unwrap_or(""));
                        // B1 事实中途共享（0.7.5 扩面）：普通
                        // 关键点（工具结论/证伪/候选缩小）与
                        // 验证/flag 一样即时入板广播，其他路
                        // 下一工具轮 inbox 可见，不等整段返回
                        let summary: String = f.get(5).copied()
                            .unwrap_or("").chars().take(180).collect();
                        let flags: Vec<String> = f[4].split(',')
                            .filter(|x| !x.is_empty())
                            .map(|x| x.to_string()).collect();
                        if let Some(fid) = board.ingest_tool_conclusion(
                            agent, f[0], &summary, f[1] == "1",
                            f[2] == "1", &flags) {
                            emit(agent, phase, "thinking", format!(
                                "中途关键点共享：{agent} 工具 {} 结论入黑板 F{fid}，其余路下一轮可见（不等整段返回）",
                                f[0]));
                        }
                        // 验证器早停强化：真工具验证成功+flag
                        // 即刻停全部路（不等本路整段返回写
                        // GOAL），剪枝/汇总不等慢路
                        // 来源分级：静态读取永不早停（候选继续跑）
                        // 早停与 verified_solution 同口径（0.7.19）：
                        // 接地+验证+给定目标一致才停，静态/自印/
                        // 占位候选不取消其余路
                        // bootstrap/侦察期禁早停（0.7.22）：续聊先恢复
                        // 快照完成规划再裁决，防假验证掐死 bootstrap
                        let bootstrap_phase = phase.contains("bootstrap")
                            || phase.contains("并行侦察") || phase.contains("规划");
                        if !bootstrap_phase {
                        if let Some((who, goal)) = board.verified_solution() {
                            if let Some(stop) = stop {
                                if !stop.stopped() {
                                    stop.stop(&format!(
                                        "{who} 已验证拿到 {goal}，早停其余路"));
                                    emit(agent, phase, "thinking", format!(
                                        "验证器早停：{who} 已验证拿到 {goal}，其余路立即取消进汇总"));
                                }
                            }
                        }
                        }
                    }
                }
            }
            // 模型中途协议行（工具轮附带正文/流式逐行）：
            // FACT/REFUTE/ELIMINATE/HINT/INTENT/GOAL 即时
            // 入板广播（B1），不等整段返回才 ingest
            "lane-text" | "lane-line" => {
                // 逐步对证行入账：跳步/卡步/矛盾广播黑板，
                // 已对证步上屏进度（其余路看得见执行到哪步）
                {
                    let notices = {
                        let mut l = step_ledger.lock()
                            .unwrap_or_else(|e| e.into_inner());
                        let n = l.ingest_text(text);
                        if let Some(board) = board {
                            board.note_step_verified(&l.verified_steps());
                        }
                        n
                    };
                    for n in notices {
                        emit(agent, phase, "thinking", format!(
                            "逐步对证：{agent} {}", n.message));
                        if matches!(n.kind,
                            "step-skip" | "check-skip" | "derive-skip"
                            | "step-mismatch" | "check-contradiction")
                        {
                            if let Some(board) = board {
                                board.add_hint(
                                    &format!("{agent} {}", n.message), "guard");
                            }
                        }
                    }
                }
                if let Some(board) = board {
                    let mut added = 0usize;
                    for line in text.lines() {
                        let l = line.trim().trim_start_matches(['-', '•', ' ']);
                        let u = l.to_ascii_uppercase();
                        if ["FACT", "REFUTE", "ELIMINATE", "HINT",
                            "INTENT", "GOAL", "HYPOTHESIS"].iter()
                            .any(|k| u.starts_with(k))
                            || ["事实", "证伪", "淘汰", "提示", "意图", "假设"]
                                .iter().any(|k| l.starts_with(k)) {
                            added += board.ingest_line(l, agent).0;
                        }
                    }
                    if added > 0 {
                        emit(agent, phase, "thinking", format!(
                            "中途关键点共享：{agent} {added} 条新事实即时入黑板，其余路下一轮可见"));
                    }
                }
            }
            "tool-start" => {
                // 签名 = caller 给的全参哈希 [sig:…]（routes 对
                // 完整 arguments 哈希）；无标记时对全文哈希，
                // 永不用截断前缀计数（同 import 开头不误计）
                let sig = match (text.find("[sig:"), text.find(']')) {
                    (Some(a), Some(b)) if b > a =>
                        text[a + 5..b].to_string(),
                    _ => tool_signature(text),
                };
                let label: String = text.chars().take(80).collect();
                note_tool_repeat(&format!("tool-start:{sig}"), &label);
                emit(agent, phase, kind, format!("{agent} · {text}"));
            }
            _ => emit(agent, phase, kind, format!("{agent} · {text}")),
        }
    };
    // 取消源合并：全局早停（GOAL 命中）与本路长尾剪枝任一
    // 置位即取消本路。双源时 watcher 线程转发到合并 flag。
    let never = std::sync::atomic::AtomicBool::new(false);
    let combined = std::sync::atomic::AtomicBool::new(false);
    let call_started = Instant::now();
    let r = std::thread::scope(|scope| {
        let cancel: &std::sync::atomic::AtomicBool = match (stop, lane_cancel) {
            (Some(s), Some(l)) => {
                scope.spawn(|| {
                    while !combined.load(std::sync::atomic::Ordering::SeqCst) {
                        if s.flag().load(std::sync::atomic::Ordering::SeqCst)
                            || l.load(std::sync::atomic::Ordering::SeqCst) {
                            combined.store(true, std::sync::atomic::Ordering::SeqCst);
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(10));
                    }
                });
                &combined
            }
            (Some(s), None) => s.flag(),
            (None, Some(l)) => l,
            (None, None) => &never,
        };
        // 黑板增量收件箱：cursor 从调用开始计（此前事实已
        // 在 prompt 紧凑黑板里），caller 每工具轮 poll 注入
        let fact_cursor = std::sync::Mutex::new(
            board.map(|b| b.fact_count()).unwrap_or(0));
        let inbox = || -> String {
            let Some(board) = board else { return String::new() };
            let mut cur = fact_cursor.lock()
                .unwrap_or_else(|e| e.into_inner());
            let (delta, next) = board.inbox_delta(agent, *cur);
            *cur = next;
            if delta.contains("【执行期知识注入") {
                emit("知识注入", "知识注入", "knowledge-inject",
                    delta.lines().find(|l| l.contains("执行期知识注入"))
                        .unwrap_or("执行期知识注入已送达在途路")
                        .chars().take(200).collect());
            }
            delta
        };
        let out = caller.call_routed(
            slot, system, user, &lane_events, cancel, &inbox, &route);
        // 置 combined 让 watcher 退出（不影响已返回的调用）
        combined.store(true, std::sync::atomic::Ordering::SeqCst);
        out
    })
        .and_then(|text| {
            if text.trim().is_empty() {
                Err("模型返回了空回复（没有正文）".to_string())
            } else {
                Ok(text)
            }
        })
        .map_err(|message| AgentError::Call {
            agent: agent.to_string(),
            phase: phase.to_string(),
            message,
        });
    // caller 未报 model-time 时以整通墙钟兜底记模型耗时
    // （工具耗时已单列，面板可分辨等待花在哪；报了真值
    // 的 caller 不重复记）。
    {
        let mut tr = tracker.lock().unwrap_or_else(|e| e.into_inner());
        let cur = tr.snapshot().lanes.iter().find(|l| l.lane == agent)
            .map(|l| l.model_ms).unwrap_or(0);
        if cur == model_ms_before {
            tr.record_model_ms(agent, &slot.model,
                call_started.elapsed().as_millis() as u64);
        }
    }
    // 阶段剖析：整步 span（提示 token 估算入账，瀑布表用）
    profiler.record(Stage::from_phase(phase), agent,
        profiler.elapsed_ms().saturating_sub(lane_started.elapsed().as_millis() as u64),
        lane_started.elapsed().as_millis() as u64,
        estimate_tokens(system) + estimate_tokens(user));
    tracker.lock().unwrap_or_else(|e| e.into_inner())
        .record_role_model_ms(route.role.key(),
            lane_started.elapsed().as_millis() as u64);
    match &r {
        Ok(text) => {
            {
                let est = estimate_tokens(text);
                // 本次调用零计量事件才估算（并发同 lane 的
                // 他路 token 不影响本路归属判断）
                let need_est = attributed.lock()
                    .unwrap_or_else(|e| e.into_inner()).0 == 0;
                if need_est && est > 0 {
                    // caller 没给 usage 也没流式计量：按字符估算
                    tracker.lock().unwrap_or_else(|e| e.into_inner())
                        .record_est_final(agent, &slot.model, est);
                    attributed.lock().unwrap_or_else(|e| e.into_inner()).0
                        += est as i64;
                    attribute(est as i64);
                }
                tracker.lock().unwrap_or_else(|e| e.into_inner())
                    .end_call(call_id, false);
            }
            emit_rate(agent, phase, &slot.model, true);
            let summary: String = text.lines()
                .find(|l| !l.trim().is_empty()).unwrap_or("")
                .chars().take(80).collect();
            emit(agent, phase, "lane-done", format!(
                "{agent} · {phase} 完成（{}s）{summary}",
                lane_started.elapsed().as_secs()));
        }
        Err(e) => {
            tracker.lock().unwrap_or_else(|e| e.into_inner())
                .end_call(call_id, true);
            emit_rate(agent, phase, &slot.model, true);
            emit(agent, phase, "lane-failed", format!(
                "{agent} · {phase} 失败（{}s）：{e}",
                lane_started.elapsed().as_secs()));
        }
    }
    r
}

/// 细粒度事件版（0.4.99）：每路开始即回调、路内工具事件
/// 透传、完成/失败带耗时与产出摘要。回调须 Sync：并行路
/// 在各自线程直接回调，事件真实时到达，不等全部路结束。
pub fn execute_multi_with_events(
    caller: &dyn AgentCaller,
    slots: &[Option<Slot>],
    mode: &str,
    duration_secs: u64,
    task: &str,
    on_event: &(dyn Fn(&ProgressEvent) + Sync),
) -> Result<MultiOutcome, AgentError> {
    execute_multi_with_events_budget(caller, slots, mode,
        duration_secs, task, on_event, 1_500_000)
}
/// 带输出 token 预算熔断版：token_budget=0 不限，触顶停
/// 全部路用已有黑板交付（与 sidecar 超级同口径）。
#[allow(clippy::too_many_arguments)]
pub fn execute_multi_with_events_budget(
    caller: &dyn AgentCaller,
    slots: &[Option<Slot>],
    mode: &str,
    duration_secs: u64,
    task: &str,
    on_event: &(dyn Fn(&ProgressEvent) + Sync),
    token_budget: u64,
) -> Result<MultiOutcome, AgentError> {
    execute_multi_impl(caller, slots, mode, duration_secs, task,
        on_event, token_budget, correction_interval(), None, None, None)
}
/// 带执行期知识 feed 版：pivot/新 FACT 时 feed 增量重检+
/// 验真，注入块经黑板 inbox 送达各在途路下一工具轮
/// （0.7.5 只发事件未送达的缺口在此接通）。
#[allow(clippy::too_many_arguments)]
pub fn execute_multi_with_events_budget_feed(
    caller: &dyn AgentCaller,
    slots: &[Option<Slot>],
    mode: &str,
    duration_secs: u64,
    task: &str,
    on_event: &(dyn Fn(&ProgressEvent) + Sync),
    token_budget: u64,
    knowledge_feed: Option<crate::blackboard::KnowledgeFeed>,
) -> Result<MultiOutcome, AgentError> {
    execute_multi_impl(caller, slots, mode, duration_secs, task,
        on_event, token_budget, correction_interval(), knowledge_feed, None, None)
}
/// 带续聊快照版（0.7.16）：停止落盘的快照恢复入板，
/// 跳过 bootstrap 重新分诊/清点与并行侦察，直接沿
/// 快照唯一下一步推进；已证/死路/活意图/STEP 全恢复。
#[allow(clippy::too_many_arguments)]
pub fn execute_multi_with_events_budget_feed_resume(
    caller: &dyn AgentCaller,
    slots: &[Option<Slot>],
    mode: &str,
    duration_secs: u64,
    task: &str,
    on_event: &(dyn Fn(&ProgressEvent) + Sync),
    token_budget: u64,
    knowledge_feed: Option<crate::blackboard::KnowledgeFeed>,
    resume: Option<crate::resume::ResumeSnapshot>,
) -> Result<MultiOutcome, AgentError> {
    execute_multi_impl(caller, slots, mode, duration_secs, task,
        on_event, token_budget, correction_interval(), knowledge_feed, resume, None)
}

/// 带思考等级锚点版（0.7.21）：base_effort 是用户滑杆
/// 原值，execute 层按角色路由成各调用等级（主强副低），
/// caller 照 RouteDecision 发参数；None=未选均衡锚点。
#[allow(clippy::too_many_arguments)]
pub fn execute_multi_with_events_budget_feed_resume_effort(
    caller: &dyn AgentCaller,
    slots: &[Option<Slot>],
    mode: &str,
    duration_secs: u64,
    task: &str,
    on_event: &(dyn Fn(&ProgressEvent) + Sync),
    token_budget: u64,
    knowledge_feed: Option<crate::blackboard::KnowledgeFeed>,
    resume: Option<crate::resume::ResumeSnapshot>,
    base_effort: Option<ReasoningEffort>,
) -> Result<MultiOutcome, AgentError> {
    execute_multi_impl(caller, slots, mode, duration_secs, task,
        on_event, token_budget, correction_interval(), knowledge_feed,
        resume, base_effort)
}

#[allow(clippy::too_many_arguments)]
fn execute_multi_impl(
    caller: &dyn AgentCaller,
    slots: &[Option<Slot>],
    mode: &str,
    duration_secs: u64,
    task: &str,
    on_event: &(dyn Fn(&ProgressEvent) + Sync),
    token_budget: u64,
    correction: Duration,
    knowledge_feed: Option<crate::blackboard::KnowledgeFeed>,
    resume: Option<crate::resume::ResumeSnapshot>,
    base_effort: Option<ReasoningEffort>,
) -> Result<MultiOutcome, AgentError> {
    let started_all = Instant::now();
    // emit 层同文去重（thinking 通知类）：剪枝同句连发在
    // 这一层兜底截断，不依赖各调用点自己的 once 守卫
    let once_emit = OnceEmit::default();
    let emit = |agent: &str, phase: &str, kind: &str, text: String| {
        if !once_emit.should_emit(agent, phase, kind, &text) {
            return;
        }
        on_event(&ProgressEvent::plain(
            agent, phase, kind, text, started_all.elapsed().as_secs(),
        ));
    };
    // 黑板事件带结构化快照（控制台节点用）；text 只推增量
    // 摘要（阶段剖析：全图 render 每 ingest 推前端重渲染+
    // 落快照是主线程抖动源，全图在终局 steps/快照里）
    let emit_board = |agent: &str, board: &SharedBlackboard| {
        let mut ev = ProgressEvent::plain(
            agent, "黑板", "board", board.delta_summary(),
            started_all.elapsed().as_secs(),
        );
        ev.board = Some(board.snapshot());
        on_event(&ev);
    };
    // 聚合速率表：各路 token 事件汇入同一 tracker，lane-rate
    // 事件带本路与聚合（共同窗口真算）快照，面板实时显示。
    let tracker = std::sync::Mutex::new(RateTracker::new());
    let rate_emit_at = std::sync::Mutex::new(HashMap::<String, Instant>::new());
    let emit_rate = |agent: &str, phase: &str, model: &str, force: bool| {
        if !force {
            // 流式 delta 高频：每路最多 5 次/秒推快照，防 SSE 刷屏
            let mut at = rate_emit_at.lock().unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            if let Some(prev) = at.get(agent) {
                if now.duration_since(*prev) < Duration::from_millis(200) { return; }
            }
            at.insert(agent.to_string(), now);
        }
        let snap = tracker.lock().unwrap_or_else(|e| e.into_inner()).snapshot();
        let lane = snap.lanes.iter().find(|l| l.lane == agent);
        let mut ev = ProgressEvent::plain(
            agent, phase, "lane-rate",
            format!("{agent} · {:.0} tok/s（聚合 {:.0} tok/s）",
                lane.map(|l| l.rate_1s).unwrap_or(0.0), snap.agg_rate_1s),
            started_all.elapsed().as_secs(),
        );
        ev.model = if model.is_empty() {
            lane.map(|l| l.model.clone()).unwrap_or_default()
        } else { model.to_string() };
        ev.tokens = lane.map(|l| l.tokens).unwrap_or(0);
        ev.rate_1s = lane.map(|l| l.rate_1s).unwrap_or(0.0);
        ev.rate_5s = lane.map(|l| l.rate_5s).unwrap_or(0.0);
        ev.agg_tokens = snap.total_tokens;
        ev.agg_rate_1s = snap.agg_rate_1s;
        ev.agg_rate_5s = snap.agg_rate_5s;
        ev.estimated = lane.map(|l| l.estimated).unwrap_or(false);
        ev.done = lane.map(|l| l.done).unwrap_or(false);
        ev.failed = lane.map(|l| l.failed).unwrap_or(false);
        ev.reasoning_tokens = lane.map(|l| l.reasoning_tokens).unwrap_or(0);
        ev.tool_ms = lane.map(|l| l.tool_ms).unwrap_or(0);
        ev.model_ms = lane.map(|l| l.model_ms).unwrap_or(0);
        ev.role = lane.map(|l| l.role.clone()).unwrap_or_default();
        ev.effort = lane.map(|l| l.effort.clone()).unwrap_or_default();
        ev.role_tokens = snap.roles.iter()
            .find(|r| r.role == ev.role).map(|r| r.tokens).unwrap_or(0);
        ev.planning_tokens = snap.planning_tokens;
        ev.planning_share_pct = snap.planning_share_pct;
        ev.input_tokens = lane.map(|l| l.input_tokens).unwrap_or(0);
        on_event(&ev);
    };
    let on_step = |step: &StepResult| {
        // 旧 on_step 语义：只报步骤（拆解/各路/商讨），
        // 不含合并/裁决终局步
        emit(&step.agent, &step.phase, "step-done", step.text.clone());
    };
    let main = slots
        .first()
        .and_then(|s| s.as_ref())
        .ok_or(AgentError::NoMainSlot)?;
    if task.trim().is_empty() {
        return Err(AgentError::EmptyTask);
    }
    let subs: Vec<&Slot> = slots.iter().skip(1).filter_map(|s| s.as_ref()).collect();
    // 模式判定（0.7.4）：解题信号（扩面见 solving_signals，
    // 含 crypto/类型：/附件路径/zip/继续解/解出/会话上下文
    // 标记/裸续聊「继续」）100% 执行，覆盖请求 mode（含 UI
    // 持久化 discuss，忘切不能让解题长期商讨 board=null——
    // 黑板/GOAL 早停/周期纠偏全在执行模式）；商讨只留给
    // 纯讨论关键词且无解题信号（auto 口径；显式 discuss 且
    // 无解题信号尊重请求）。判定来源全量 emit 可查。
    let requested_mode = mode;
    // 复现模式（0.7.7）：用户给 WP/过程/结果→单路顺序
    // 检查点，强制 execute 且只跑主路一路线性对证；
    // 顺序依赖任务多路并行探索只会打散主链（文献 -39%~-70%）
    let reproduce_plan = detect_reproduce(task);
    let signals = solving_signals(task);
    let solving = !signals.is_empty() || reproduce_plan.is_some();
    let pure_discuss_kw: Vec<&str> = PURE_DISCUSS_KW.iter()
        .filter(|k| task.contains(**k)).copied().collect();
    let auto_mode;
    let mode = if reproduce_plan.is_some() {
        "execute"
    } else if solving {
        "execute"
    } else if mode == "auto" {
        auto_mode = if pure_discuss_kw.is_empty() {
            "execute"
        } else {
            "discuss"
        };
        auto_mode
    } else { mode };
    // 难度自适应路数（解题 execute 口径，简单单/双路、难题
    // 多路）；非解题显式 execute 尊重调用方已选槽位不截断
    let lane_cap = if reproduce_plan.is_some() {
        1
    } else if solving {
        adaptive_lane_cap(task, &signals, subs.len() + 1)
    } else {
        subs.len() + 1
    };
    emit("主智能体", "模式判定", "thinking", format!(
        "mode来源：请求mode={requested_mode} 解题信号=[{}] 纯讨论关键词=[{}] 最终mode={mode}{}",
        signals.join(","),
        pure_discuss_kw.join(","),
        if mode == "execute" {
            format!(" 路数上限={lane_cap}（可用 {} 路，难度自适应）", subs.len() + 1)
        } else { String::new() }));
    if let Some(plan) = &reproduce_plan {
        emit("主智能体", "复现模式", "thinking", format!(
            "复现模式：{}，{} 个检查点单路顺序执行逐步对证（关锦标赛竞速/巧路/换假设，用户粘贴默认可信不拦{}）",
            plan.reason, plan.checkpoints.len(),
            if plan.given_flags.is_empty() { String::new() }
            else { format!("，验收目标 {}", plan.given_flags.join("、")) }));
    }
    // 超额/空槽位在任何模型调用前拦截。重复模型只在商讨时拦
    // （防同一模型冒充多方商讨）；分工执行/竞速允许同模型
    // 多路并行（超级智能体 12 路、队员同模型都靠它提速）。
    {
        let selected: Vec<&Slot> = slots.iter().filter_map(|s| s.as_ref()).collect();
        if selected.len() > MAX_LANES {
            return Err(AgentError::BadSlots(format!(
                "并行智能体最多 {MAX_LANES} 路，收到 {} 路：去掉多余的再试",
                selected.len()
            )));
        }
        for (i, slot) in selected.iter().enumerate() {
            if slot.provider_id.trim().is_empty() || slot.model.trim().is_empty() {
                return Err(AgentError::BadSlots(
                    "有智能体槽位没选完整模型：每个槽位都要选提供商和模型".to_string(),
                ));
            }
            if mode == "discuss" && selected[..i].iter().any(|prev| {
                prev.provider_id.trim() == slot.provider_id.trim()
                    && prev.model.trim() == slot.model.trim()
            }) {
                return Err(AgentError::BadSlots(format!(
                    "商讨不能重复选同一模型（{} / {}）：副智能体换一个不同模型再商讨",
                    slot.provider_id.trim(),
                    slot.model.trim()
                )));
            }
        }
    }
    let resolved_mode = mode;
    let (mode, _plan) = plan_multi(slots, mode);
    // 复现无副路也走 Execute 黑板检查点链，不降 Single 直答
    let mode = if reproduce_plan.is_some() {
        MultiMode::Execute
    } else { mode };
    if mode.as_str() != resolved_mode {
        emit("主智能体", "模式判定", "thinking", format!(
            "mode来源：plan 后最终mode={}（无副智能体时执行降为单路）",
            mode.as_str()));
    }

    // 阶段耗时剖析：全程记账，终局 profile 事件吐瀑布表
    let profiler = Profiler::new();
    let emit_profile = |profiler: &Profiler| {
        emit("主智能体", "阶段耗时", "profile", profiler.waterfall());
    };
    // 规划 token 单账（0.7.21）：Plan/Correct/Verify/
    // Adjudicate 四角色共用，call_inner 按调用归属记账
    // （旧口径主路 lane 前后差在纠偏与探索并发时串账）。
    // G2 预算口径不变：max(2万, 总预算20%) 全程只算一次。
    let planning_budget = planning_budget_for(token_budget,
        plan_budget_env_override());
    let ledger = PlanningLedger::new(planning_budget);
    let call = |slot: &Slot, agent: &str, phase: &str, role: Role,
        system: &str, user: &str| {
        call_inner(&profiler, caller, &tracker, &emit, &emit_rate, slot, agent, phase, system, user, None, None, None, role, base_effort, &ledger)
    };
    let report_main_share = |tracker: &std::sync::Mutex<RateTracker>| {
        let snap = tracker.lock().unwrap_or_else(|e| e.into_inner()).snapshot();
        let main_t = snap.lanes.iter().find(|l| l.lane == "主智能体")
            .map(|l| l.tokens).unwrap_or(0);
        let pct = if snap.total_tokens > 0 {
            main_t as f64 * 100.0 / snap.total_tokens as f64
        } else { 0.0 };
        let roles = snap.roles.iter()
            .map(|r| format!("{}({}) {}tok/{}次/入{}tok/{}ms",
                r.role, r.tier, r.tokens, r.calls,
                r.input_tokens, r.model_ms))
            .collect::<Vec<_>>().join(" · ");
        emit("主智能体", "计量", "thinking", format!(
            "主智能体 token {main_t} / 总 {}（占比 {pct:.1}%）；{}；输入估算 {} token（规划输入 {}，与输出分开计）；按角色计量：{}",
            snap.total_tokens,
            ledger.describe(snap.total_tokens),
            snap.total_input_tokens, snap.planning_input_tokens,
            if roles.is_empty() { "无".to_string() } else { roles }));
    };
    // 开局上屏分层表：本轮各角色实际等级一次说清，
    // 后续每次调用再逐条报路由（call_inner）
    if mode != MultiMode::Single {
        let lvl = |role: Role| effort_for(role, base_effort)
            .map(|e| e.as_str()).unwrap_or("default");
        emit("主智能体", "思考分层", "thinking", format!(
            "Orchestrator 分层（用户锚点 {}）：规划/纠偏/验证/裁决={} 强思考，探针={} 快低思考，探索/商讨={}；{}",
            base_effort.map(|e| e.as_str()).unwrap_or("未选·均衡"),
            lvl(Role::Plan), lvl(Role::Probe), lvl(Role::Explore),
            ledger.describe(0)));
    }
    // 全部路先上速率表：主智能体从一开始就可见（规划中/
    // 等事实/汇总中以 phase 明示），不再商讨全程查无此人、
    // 到裁决才突然出现。单智能体只注册主路。
    // execute 按难度路数上限注册（简单题多余副路不上表、
    // 不假待启动）；商讨/分方向尊重显式槽位全注册
    let effective_subs = if mode == MultiMode::Execute {
        subs.len().min(lane_cap.saturating_sub(1))
    } else {
        subs.len()
    };
    {
        let mut tr = tracker.lock().unwrap_or_else(|e| e.into_inner());
        tr.register_lane("主智能体", &main.model);
        if mode != MultiMode::Single {
            for (i, s) in subs.iter().take(effective_subs).enumerate() {
                tr.register_lane(&format!("副智能体 {}", i + 1), &s.model);
            }
        }
    }
    emit_rate("主智能体",
        match mode {
            MultiMode::Discuss => "等事实（商讨中，周期纠偏+待汇总）",
            MultiMode::Single => "直接完成",
            _ => "规划中（拆解）",
        }, &main.model, true);
    if mode != MultiMode::Single {
        for (i, s) in subs.iter().take(effective_subs).enumerate() {
            emit_rate(&format!("副智能体 {}", i + 1), "待启动", &s.model, true);
        }
    }
    emit("主智能体", "规划", "thinking", match mode {
        MultiMode::Discuss =>
            "主智能体商讨纠偏中：副智能体并行商讨，主周期读商讨挑分歧/补漏洞（真调用、计入主路 token），收敛/到时后汇总裁决".to_string(),
        MultiMode::Single => "主智能体直接完成任务".to_string(),
        _ => "主智能体规划中：只分诊拆意图（不解题、不带工具），随后与副路同权并行执行，最后汇总".to_string(),
    });

    match mode {
        MultiMode::Single => {
            let text = call(
                main,
                "主智能体",
                "直接完成", Role::Single,
                "你是主智能体，直接完成任务。",
                task,
            )?;
            // 终局门统一（0.7.20）：Single 无黑板工具账本，
            // flag 一律降级未验证候选，不裸出假验证
            let (text, _) = crate::verify::gate_final_flags(&text, task, &[]);
            Ok(MultiOutcome {
                mode,
                steps: Vec::new(),
                final_text: text,
            })
        }
        MultiMode::Execute => {
            // 分工执行（Cairn 黑板）：主拆解成 intent 上黑板，
            // 各路 claim 认领（防双认领+心跳续租+超时释放）、
            // 并行执行、产出 FACT/INTENT 追加回黑板，其他路
            // 下一轮认领时看得到新事实；一路写 GOAL 命中目标
            // 立即早停其余路（cancel 真传 caller）。认领不到
            // intent 的路等在跑的路产出新 intent，无新 intent
            // 且无人认领中才退出——不静态分派、不重复劳动。
            // 难度自适应路数：简单题单/双路、难题多路（上限
            // 见模式判定 emit），多余槽位本轮不启动不烧 token
            let workers: Vec<(&Slot, String)> = std::iter::once((main, "主智能体".to_string()))
                .chain(subs.iter().take(effective_subs).enumerate()
                    .map(|(i, s)| (*s, format!("副智能体 {}", i + 1))))
                .collect();
            // bootstrap 首路分诊拆 intent：写关键 FACT 入板，
            // 一步可达 GOAL[F..] 直接达成；否则提 INTENT[F..]
            // 供 explore 认领。规划预算用 G2 单账
            // planning_budget（函数头算一次），bootstrap/
            // reason/纠偏/汇总跳过同一账触顶才停。
            // 聪明护栏 preflight：解题前考虑清单（题型/附件/
            // 工具链/验证方式/flag 形态）seed 成黑板首批 fact，
            // 缺项明示；清单非结论证据。阶梯档位定护栏强度
            // （精修轮/双路复核/假设下限），路数尊重调用方
            // 已选槽位（超级智能体显式多路不被护栏砍掉），
            // 自动选路时调用方用 guard::TierPlan::max_lanes。
            let user_owned = crate::blackboard::user_task_of(task);
            let preflight = crate::guard::build_preflight(&user_owned,
                &crate::solution_gate::extract_attachments(&user_owned));
            let tier_plan = preflight.tier.plan();
            // 0.6.4 自适应续跑：重规划次数不是硬上限，新 fact
            // 持续产出时动态延长（见空闲路重规划裁决）
            let max_replans = std::sync::atomic::AtomicUsize::new(
                tier_plan.refine_rounds.max(1) + 1);
            // 黑板先建：bootstrap（主路）失败降级为兜底 intent
            // 由其余路 explore，黑板/Hint 不丢、不整轮报错
            // （单路时 explore 再试一次主路，失败才报错）。
            let board = SharedBlackboard::new(task);
            if let Some(feed) = &knowledge_feed {
                board.set_knowledge_feed(feed.clone());
            }
            // 续聊快照恢复（0.7.16）：已证/死路/活意图/STEP
            // 入板，唯一下一步为首活意图；恢复后不播种清点
            if let Some(snap) = &resume {
                board.restore_resume(snap);
                emit("主智能体", "续聊快照", "thinking", format!(
                    "续聊快照恢复：goal={}；唯一下一步={}；已证 {} 死路 {} 活意图 {} STEP已对证 {:?}；禁止重新清点入口/重读已证文件",
                    snap.goal, snap.next_action, snap.proven_facts.len(),
                    snap.dead_routes.len(), snap.live_intents.len(),
                    snap.step_verified));
            }
            // 复现模式不 seed preflight 清单/锦标赛：检查点链
            // 已入板，清单与竞速意图只会打散顺序主链
            // G4 意图总账：播种前设配额，清单/方向/bootstrap/
            // reason/散行共用一本账（复现检查点链不设配额）
            let intent_cap = crate::blackboard::intent_quota_for_lanes(
                workers.len());
            if reproduce_plan.is_none() && resume.is_none() {
                board.set_intent_quota(intent_cap);
                board.seed_preflight(&preflight);
                board.seed_recon_tournament(task);
            } else if resume.is_some() {
                board.set_intent_quota(intent_cap.max(6));
            }
            for line in user_owned.lines() {
                let l = line.trim();
                if l.to_ascii_lowercase().starts_with("hint:") || l.starts_with("提示：") {
                    board.ingest(l, "human");
                }
            }
            // B4 bootstrap 并行（0.7.5）：副路 recon 与主路
            // 规划同 scope 并行，不再栅栏空等主路独跑；主路
            // 规划不带工具（routes 对【bootstrap限轮】口径
            // 统一），副路侦察限轮拿入口事实即时入板。
            let stop = StopSignal::new();
            let lane_cancels: Vec<std::sync::atomic::AtomicBool> =
                workers.iter().map(|_| std::sync::atomic::AtomicBool::new(false)).collect();
            let lane_pruned: Vec<std::sync::atomic::AtomicBool> =
                workers.iter().map(|_| std::sync::atomic::AtomicBool::new(false)).collect();
            let any_ok = std::sync::atomic::AtomicBool::new(false);
            let first_err: std::sync::Mutex<Option<AgentError>> =
                std::sync::Mutex::new(None);
            // 主路最强规划提示（只提示不硬改用户配置）：副路
            // 档位高于主路时明示建议，主路仍按用户所选跑
            {
                let main_tier = crate::failover::capability_tier(
                    &crate::failover::slot_key(main));
                if let Some((slot, agent)) = workers.iter().skip(1)
                    .find(|(slot, _)| crate::failover::capability_tier(
                        &crate::failover::slot_key(slot)) > main_tier) {
                    emit("主智能体", "规划", "thinking", format!(
                        "提示：{agent}（{}）模型档位高于主路（{}），主路最强规划/副路竞速更稳；未改你的配置，本轮仍按所选槽位跑",
                        slot.model, main.model));
                }
            }
            emit("主智能体", "拆解", "planning",
                if reproduce_plan.is_some() {
                    "复现模式：检查点表已确定性入板，单路顺序执行（不 bootstrap 拆竞速意图、不并行侦察）".to_string()
                } else {
                    format!("主路分诊/拆意图（不带工具）与副路并行侦察同步进行 · 规划 token 约 0/{planning_budget}（单账 max(2万,总预算20%)）· 进行中")
                });
            let boot_t0 = profiler.elapsed_ms();
            let recon_t0 = Instant::now();
            // 复现模式跳过 bootstrap 模型调用：检查点表即计划，
            // 不让 Planner 再编锦标赛假设打散顺序链
            let (plan_text, bootstrap_failed, recon_steps) =
                if let Some(snap) = &resume {
                    // 续聊不重新 bootstrap 分诊/清点、不并行
                    // 侦察入口：快照唯一下一步即计划（验收：
                    // 续聊首轮无入口清点类意图）
                    (format!("续聊快照确认（不重新清点，直接推进）：目标={}；唯一下一步={}；活意图 {} 条已入板",
                        snap.goal, snap.next_action, snap.live_intents.len()),
                     false, Vec::new())
                } else if let Some(plan) = &reproduce_plan {
                    let table: Vec<String> = plan.checkpoints.iter()
                        .map(|c| format!("C{} {}｜期望：{}",
                            c.id, c.title, c.expect)).collect();
                    (format!("复现检查点表确认（{}，单路顺序逐步对证）：\n{}",
                        plan.reason, table.join("\n")),
                     false, Vec::new())
                } else {
                std::thread::scope(|scope| {
                let (recon_tx, recon_rx) =
                    std::sync::mpsc::channel::<(usize, StepResult)>();
                let recon_handles: Vec<_> = workers.iter().enumerate()
                    .skip(1).map(|(wi, (slot, agent))| {
                    let agent = agent.clone();
                    let board = &board;
                    let stop = &stop;
                    let lane_cancels = &lane_cancels;
                    let any_ok = &any_ok;
                    let first_err = &first_err;
                    let tracker = &tracker;
                    let ledger = &ledger;
                    let emit = &emit;
                    let emit_rate = &emit_rate;
                    let profiler = &profiler;
                    let recon_tx = recon_tx.clone();
                    scope.spawn(move || {
                        let step = {
                        let hints = board.take_pending_hints(&agent);
                        let compact = board.render_compact();
                        let user = format!(
                            "{compact}并行侦察（主路规划中，不等栅栏）：只拿入口/附件/环境/关键参数事实，出题人巧路信号优先标注；每轮工具附 FACT 行即时广播。{}",
                            if hints.is_empty() { String::new() }
                            else { format!("\nHint（广播全路，本轮吸收）：{}", hints.join("\n")) });
                        match call_inner(profiler, caller, tracker, emit,
                            emit_rate, slot, &agent, "并行侦察",
                            "【侦察限轮:3】你是并行执行智能体（explore/Executor·并行侦察），主路规划期间先侦察：有工具真用工具拿入口事实，写 FACT: … | 证据：… 行，不深挖不下最终结论、不判无解。",
                            &user, Some(stop), Some(&lane_cancels[wi]),
                            Some(board), Role::Probe, base_effort, ledger) {
                            Ok(text) => {
                                any_ok.store(true,
                                    std::sync::atomic::Ordering::SeqCst);
                                board.ingest(&text, &agent);
                                StepResult { agent, phase: "并行侦察".to_string(), text }
                            }
                            Err(e) => {
                                let cancelled = stop.stopped()
                                    || e.to_string().contains(LANE_CANCELLED);
                                if !cancelled {
                                    let mut fe = first_err.lock()
                                        .unwrap_or_else(|x| x.into_inner());
                                    if fe.is_none() { *fe = Some(e.clone()); }
                                }
                                StepResult { agent, phase: "并行侦察".to_string(),
                                    text: format!("（并行侦察{}：{e}）",
                                        if cancelled { "已取消早停" } else { "失败，explore 阶段继续" }) }
                            }
                        }
                        };
                        let _ = recon_tx.send((wi, step));
                    })
                }).collect();
                drop(recon_tx);
                let boot = match call_inner(
                    &profiler, caller, &tracker, &emit, &emit_rate,
                    main,
                    "主智能体",
                    "规划中（拆解）",
                    &format!("{}\n{}\n{}\n【意图总账配额】存活意图上限 {intent_cap} 个，已播种 {} 个，你最多再补 {} 个 INTENT（超额会被拒）；已播种方向够用就少补或不补。",
                        bootstrap_prompt(task, workers.len()),
                        preflight.render(), board.seed_fact_table(),
                        board.open_intents(),
                        intent_cap.saturating_sub(board.open_intents())),
                    "开始：只分诊定性并拆 INTENT，不解题。",
                    Some(&stop), Some(&lane_cancels[0]), Some(&board),
                    Role::Plan, base_effort, &ledger,
                ) {
                    Ok(t) => (t, false),
                    Err(e) => {
                        board.log_trace("bootstrap", "bootstrap-failed",
                            &format!("主路 bootstrap 失败降级兜底 intent：{e}"), 0);
                        (format!("（bootstrap 失败，已降级：{e}）"), true)
                    }
                };
                // recon 只占 bootstrap 并行窗口：窗口到仍
                // 未回的侦察路取消（中途事实已广播入板），
                // 不让慢侦察变新栅栏绑架 explore/汇总
                // 窗口 = bootstrap 并行期 + 500ms 收尾宽限
                let window = recon_t0.elapsed()
                    + Duration::from_millis(500);
                let deadline = recon_t0 + window;
                let mut recon_map: std::collections::HashMap<usize, StepResult> =
                    std::collections::HashMap::new();
                while recon_map.len() < recon_handles.len() {
                    let remain = deadline.saturating_duration_since(
                        Instant::now());
                    if remain.is_zero() { break; }
                    match recon_rx.recv_timeout(remain) {
                        Ok((wi, step)) => { recon_map.insert(wi, step); }
                        Err(_) => break,
                    }
                }
                if recon_map.len() < recon_handles.len() {
                    for wi in 1..workers.len() {
                        if !recon_map.contains_key(&wi) {
                            lane_cancels[wi].store(true,
                                std::sync::atomic::Ordering::SeqCst);
                        }
                    }
                    emit("主智能体", "并行侦察", "thinking",
                        "侦察窗口到（与主路规划并行期结束），未回侦察路已取消进 explore，中途事实已入板不丢".to_string());
                }
                for h in recon_handles { let _ = h.join(); }
                while let Ok((wi, step)) = recon_rx.try_recv() {
                    recon_map.entry(wi).or_insert(step);
                }
                let mut recon: Vec<StepResult> = recon_map
                    .into_iter().collect::<Vec<_>>()
                    .into_iter().map(|(_, s)| s).collect();
                recon.sort_by(|a, b| a.agent.cmp(&b.agent));
                (boot.0, boot.1, recon)
                })
                };
            // 侦察取消标记不带进 explore 阶段（同一 lane
            // cancel 数组复用，重置后 explore 正常认领）
            for c in &lane_cancels {
                c.store(false, std::sync::atomic::Ordering::SeqCst);
            }
            // 栅栏空等≈0：副路侦察与主路规划重叠，记 0 明示
            if workers.len() > 1 {
                profiler.record(Stage::BarrierIdle,
                    "副路recon与bootstrap并行(栅栏空等≈0)", boot_t0, 0, 0);
            }
            emit("主智能体", "拆解", "planning",
                format!("主路分诊/拆意图完成（副路侦察 {} 路并行）· 规划 token 约 {}/{planning_budget}",
                    recon_steps.len(),
                    ledger.spent()));
            let mut steps = vec![StepResult {
                agent: "主智能体".to_string(),
                phase: "拆解".to_string(),
                text: plan_text.clone(),
            }];
            on_step(&steps[0]);
            for step in &recon_steps { on_step(step); }
            steps.extend(recon_steps);
            board.ingest(&plan_text, "bootstrap");
            if let Some((who, goal)) = board.goal()
                .or_else(|| board.verified_solution()
                    .map(|(who, flags)| (who, format!("已验证拿到 {flags}")))) {
                emit_board("主智能体", &board);
                steps.push(StepResult {
                    agent: "黑板".to_string(),
                    phase: "fact-intent".to_string(),
                    text: format!("{}\n{}", board.render(), board.render_trace()),
                });
                report_main_share(&tracker);
                emit_profile(&profiler);
                let (goal_text, guard_section) =
                    guard_final_section(&board, &preflight, &goal);
                return Ok(MultiOutcome {
                    mode,
                    steps,
                    final_text: format!("目标已由 {who} 达成：{goal_text}\n\n{}{}",
                        board.render(), guard_section),
                });
            }
            let parts: Vec<String> = split_plan_parts(&plan_text)
                .into_iter()
                .filter(|l| {
                    let u = l.to_ascii_uppercase();
                    !u.starts_with("FACT") && !u.starts_with("INTENT")
                        && !u.starts_with("GOAL") && !u.starts_with("HINT")
                        && !l.starts_with("事实") && !l.starts_with("意图")
                })
                .collect();
            // G4 散行只兜底：bootstrap 的 INTENT 行已在 ingest
            // 入板（受总账配额门），非协议散行不再全挂 F0
            // 叠加成第二批意图；仅当无可认领意图时散行/任务
            // 本身兜底入板（仍受配额门），防并行塌陷
            if reproduce_plan.is_some() {
                // 检查点意图已按依赖序入板，不再叠加拆解意图
            } else if board.claimable() == 0 {
                if bootstrap_failed || parts.is_empty() {
                    board.add_intent(task, vec![0], "bootstrap");
                } else {
                    for part in &parts {
                        board.add_intent(part, vec![0], "bootstrap");
                    }
                }
            }
            emit_board("主智能体", &board);
            // 去栅栏：不再「全路 join → 主 reason → 下一轮」
            // 轮次同步。空闲路动态领新 intent；无 intent 可领
            // 且有新 fact 时，空闲路自己 reason 重规划（不
            // 等慢路）；只剩一条慢路且其余路空等超宽限时
            // 剪枝慢路、用已完成事实汇总。主路规划 token
            // 超预算则停 reason 并明示。
            let claim_cap = std::sync::atomic::AtomicUsize::new(
                board.claimable().max(1) + workers.len() * 3);
            let claims_taken = std::sync::atomic::AtomicUsize::new(0);
            let replans = std::sync::atomic::AtomicUsize::new(0);
            let facts_baseline = std::sync::atomic::AtomicUsize::new(board.fact_count());
            let replan_lock = std::sync::Mutex::new(());
            let budget_warned = std::sync::atomic::AtomicBool::new(false);
            let token_budget_warned = std::sync::atomic::AtomicBool::new(false);
            let grace = straggler_grace();
            let correction_done = std::sync::atomic::AtomicBool::new(false);
            let per_worker: Vec<Vec<StepResult>> = std::thread::scope(|scope| {
                // 主智能体周期纠偏线程：explore 并行跑时周期
                // 读黑板纠偏补意图（独立计量路，不与主路 explore
                // 抢同一速率账）；无新事实且无人认领中不烧，
                // 有路在跑但无新事实 = 停滞，照样纠偏换路线。
                let correction_handle = {
                    let board = &board;
                    let stop = &stop;
                    let correction_done = &correction_done;
                    let replan_lock = &replan_lock;
                    let facts_baseline = &facts_baseline;
                    let claim_cap = &claim_cap;
                    let ledger = &ledger;
                    let tracker = &tracker;
                    let emit = &emit;
                    let emit_rate = &emit_rate;
                    let emit_board = &emit_board;
                    let profiler = &profiler;
                    let workers_len = workers.len();
                    let lane_cancels = &lane_cancels;
                    let lane_pruned = &lane_pruned;
                    let workers_ref = &workers;
                    let any_ok = &any_ok;
                    scope.spawn(move || {
                        let mut steps: Vec<StepResult> = Vec::new();
                        let interval = correction;
                        if interval.is_zero() || workers_len < 2 {
                            return steps;
                        }
                        let agent = "主智能体（周期纠偏）";
                        let mut last = Instant::now();
                        let mut facts_at = board.fact_count();
                        loop {
                            std::thread::sleep(
                                (interval / 4).clamp(Duration::from_millis(10),
                                    Duration::from_millis(250)));
                            if correction_done.load(std::sync::atomic::Ordering::SeqCst)
                                || stop.stopped() || board.goal().is_some() {
                                break;
                            }
                            // 产出率剪枝监视（0.7.15）：全路忙时
                            // 无空闲路执行剪枝，弱路跑满墙钟；
                            // 纠偏线程每 tick 查认领超宽限零
                            // 关键点路直接取消（有完成兜底才剪）
                            if any_ok.load(std::sync::atomic::Ordering::SeqCst) {
                                for (slow_name, held_ms) in board
                                    .prune_candidates(now_ms(),
                                        grace.as_millis() as u64) {
                                    if let Some(slow) = workers_ref.iter()
                                        .position(|(_, a)| a == &slow_name) {
                                        if !lane_pruned[slow].swap(true,
                                            std::sync::atomic::Ordering::SeqCst) {
                                            lane_cancels[slow].store(true,
                                                std::sync::atomic::Ordering::SeqCst);
                                            board.log_trace("board", "prune",
                                                &format!("{slow_name} 认领 {}s 零关键点监视剪枝",
                                                    held_ms / 1000), held_ms);
                                            emit("主智能体", "产出率剪枝", "thinking", format!(
                                                "{} 认领超过宽限 {}s 且零关键点产出，已剪枝取消在途调用，预算转给有突破的路",
                                                slow_name, grace.as_secs()));
                                        }
                                    }
                                }
                            }
                            if last.elapsed() < interval {
                                continue;
                            }
                            let new_facts = board.fact_count().saturating_sub(facts_at);
                            let active = board.active_claims(now_ms(), CLAIM_LEASE_MS);
                            last = Instant::now();
                            if new_facts == 0 && active == 0 {
                                continue; // 没人在跑且无新事实，工人自会收尾
                            }
                            // 纠偏按需（0.7.15）：各路在产新事实
                            // 时不常驻烧纠偏 token，停滞/无新
                            // 事实才激活模型纠偏换路线
                            if new_facts >= 2 && active > 0 {
                                facts_at = board.fact_count();
                                continue;
                            }
                            if ledger.spent()
                                >= planning_budget {
                                emit("主智能体", "周期纠偏", "thinking",
                                    "规划 token 已达预算，本周期跳过纠偏（explore 继续）".to_string());
                                continue;
                            }
                            let Ok(_guard) = replan_lock.try_lock() else {
                                continue; // 正在重规划，下周期再纠
                            };
                            if correction_done.load(std::sync::atomic::Ordering::SeqCst)
                                || stop.stopped() || board.goal().is_some() {
                                break;
                            }
                            emit("主智能体", "周期纠偏", "planning", format!(
                                "主智能体周期纠偏（新 fact {new_facts} 条 · 在跑认领 {active}）· 读黑板判跑偏补意图"));
                            let hints = board.take_pending_hints(agent);
                            let compact = profiler.timed(Stage::Board, agent,
                                || board.render_compact());
                            // 纠偏调用取消与 workers 同步：workers
                            // 全结束置 correction_done 即取消在途
                            // 纠偏，不拖汇总（剪枝后≤10s 进汇总）
                            let rt = call_inner(profiler, caller, tracker, emit, emit_rate,
                                main, agent, "周期纠偏",
                                &reason_prompt(task, &compact, &hints),
                                "周期纠偏：只判跑偏、淘汰矛盾意图、补新意图；无新意图只写一句。",
                                Some(stop), Some(correction_done), Some(board), Role::Correct, base_effort, ledger);
                            match rt {
                                Ok(text) => {
                                    board.ingest(&text, "reason");
                                    facts_at = board.fact_count();
                                    facts_baseline.store(board.fact_count(),
                                        std::sync::atomic::Ordering::SeqCst);
                                    emit_board(agent, board);
                                    steps.push(StepResult {
                                        agent: "主智能体".to_string(),
                                        phase: "周期纠偏".to_string(),
                                        text,
                                    });
                                    if board.claimable() > 0 {
                                        claim_cap.fetch_add(workers_len * 3,
                                            std::sync::atomic::Ordering::SeqCst);
                                    }
                                    if let Some((who, goal)) = board.goal() {
                                        stop.stop(&format!("{who} 命中目标：{goal}"));
                                        break;
                                    }
                                }
                                Err(_) => {
                                    // 纠偏失败不拖垮 explore，下周期再试
                                    facts_at = board.fact_count();
                                }
                            }
                        }
                        steps
                    })
                };
                let handles: Vec<_> = workers
                    .iter()
                    .enumerate()
                    .map(|(wi, (slot, agent))| {
                        let agent = agent.clone();
                        let board = &board;
                        let stop = &stop;
                        let claims_taken = &claims_taken;
                        let claim_cap = &claim_cap;
                        let first_err = &first_err;
                        let any_ok = &any_ok;
                        let replans = &replans;
                        let max_replans = &max_replans;
                        let facts_baseline = &facts_baseline;
                        let replan_lock = &replan_lock;
                        let budget_warned = &budget_warned;
                        let token_budget_warned = &token_budget_warned;
                        let emit_board = &emit_board;
                        let lane_cancels = &lane_cancels;
                        let lane_pruned = &lane_pruned;
                        let workers_ref = &workers;
                        let tracker = &tracker;
                        let emit = &emit;
                        let emit_rate = &emit_rate;
                        let ledger = &ledger;
                        let profiler = &profiler;
                        scope.spawn(move || {
                            let mut my_steps: Vec<StepResult> = Vec::new();
                            let mut idle_since: Option<Instant> = None;
                            // 剪枝关键点产出率对冲（0.7.4）：宽限
                            // 期内黑板有新关键点（带证据 fact/真
                            // 工具事件）=慢路还在推进，宽限重置
                            // 不剪；无新关键点且独跑超宽限才剪
                            let mut prune_key_baseline = 0usize;
                            // 零关键点轮次 streak：连续 2 轮零
                            // 增长强制换假设注入（死循环防线）
                            let mut zero_key_streak = 0usize;
                            loop {
                                if stop.stopped()
                                    || lane_pruned[wi].load(std::sync::atomic::Ordering::SeqCst) {
                                    break;
                                }
                                // token 预算熔断（round4，同 sidecar
                                // 缺省 150 万输出 token）：触顶停
                                // 全部路，用已有黑板交付不合并
                                if token_budget > 0 && tracker.lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .snapshot().total_tokens >= token_budget {
                                    if !token_budget_warned.swap(true,
                                        std::sync::atomic::Ordering::SeqCst) {
                                        stop.stop(&format!(
                                            "token 预算熔断（累计输出触顶 {token_budget}）"));
                                        board.log_trace("board", "budget-stop",
                                            &format!("输出 token 触顶 {token_budget}，熔断停全部路"), 0);
                                        emit("主智能体", "预算熔断", "planning",
                                            format!("token 预算熔断（累计输出触顶 {token_budget}），停全部路用已有黑板交付"));
                                        emit_board(&agent, &board);
                                    }
                                    break;
                                }
                                if claims_taken.load(std::sync::atomic::Ordering::SeqCst)
                                    >= claim_cap.load(std::sync::atomic::Ordering::SeqCst) {
                                    // 0.6.4 自适应续跑：还有可认领
                                    // intent 说明探索仍在产出新
                                    // 路线，延长认领额度继续，
                                    // 不硬停；无可认领才退出
                                    if board.claimable() > 0 && board.goal().is_none() {
                                        claim_cap.fetch_add(workers_ref.len() * 3,
                                            std::sync::atomic::Ordering::SeqCst);
                                        emit(&agent, "自适应续跑", "thinking",
                                            "仍有新 intent 可认领，延长探索额度继续（无硬停）".to_string());
                                    } else {
                                        break;
                                    }
                                }
                                let Some(intent_id) = board.claim_next(&agent, now_ms(), CLAIM_LEASE_MS) else {
                                    let active = board.active_claims(now_ms(), CLAIM_LEASE_MS);
                                    if active == 0 {
                                        // 无人在跑：有新 fact 才
                                        // reason（不每轮全量思考），
                                        // 空闲路直接重规划不等齐
                                        // 新 fact 持续产出（>=3 条）
                                        // 时重规划额度自适应延长，
                                        // 不因次数到顶丢弃新事实
                                        if replans.load(std::sync::atomic::Ordering::SeqCst)
                                                >= max_replans.load(std::sync::atomic::Ordering::SeqCst)
                                            && board.fact_count() >= facts_baseline
                                                .load(std::sync::atomic::Ordering::SeqCst) + 3 {
                                            max_replans.fetch_add(1,
                                                std::sync::atomic::Ordering::SeqCst);
                                            emit(&agent, "自适应续跑", "thinking",
                                                "新 fact 持续产出，延长重规划额度继续（无硬停）".to_string());
                                        }
                                        let want_replan = want_replan(
                                            board.goal().is_none(),
                                            replans.load(std::sync::atomic::Ordering::SeqCst),
                                            max_replans.load(std::sync::atomic::Ordering::SeqCst),
                                            board.fact_count(),
                                            facts_baseline.load(std::sync::atomic::Ordering::SeqCst));
                                        if !want_replan { break; }
                                        // reason 规划门控：G2 单账
                                        if ledger.spent()
                                            >= planning_budget {
                                            if !budget_warned.swap(true, std::sync::atomic::Ordering::SeqCst) {
                                                emit("主智能体", "规划", "thinking", format!(
                                                    "主智能体规划 token 已达预算 {}，停止 reason 重规划，用已有事实汇总",
                                                    planning_budget));
                                            }
                                            break;
                                        }
                                        let Ok(_guard) = replan_lock.try_lock() else {
                                            std::thread::sleep(Duration::from_millis(25));
                                            continue;
                                        };
                                        // 抢到锁后复查（别的路可能已重规划）
                                        if replans.load(std::sync::atomic::Ordering::SeqCst)
                                            >= max_replans.load(std::sync::atomic::Ordering::SeqCst)
                                            || board.fact_count()
                                                <= facts_baseline.load(std::sync::atomic::Ordering::SeqCst)
                                            || board.claimable() > 0 {
                                            continue;
                                        }
                                        replans.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                        let new_facts = board.fact_count().saturating_sub(
                                            facts_baseline.load(std::sync::atomic::Ordering::SeqCst));
                                        facts_baseline.store(board.fact_count(),
                                            std::sync::atomic::Ordering::SeqCst);
                                        emit(&agent, "reason重规划", "planning",
                                            format!("主路纠偏/重规划（新 fact {new_facts} 条）· 规划 token 约 {}/{planning_budget} · 进行中",
                                                ledger.spent()));
                                        let hints = board.take_pending_hints(&agent);
                                        let compact = profiler.timed(Stage::Board, &agent,
                                            || board.render_compact());
                                        let rt = call_inner(profiler, caller, tracker, emit, emit_rate,
                                            slot, &agent, "reason重规划（纠偏）",
                                            &reason_prompt(task, &compact, &hints),
                                            "只看新增事实判目标、纠偏、补意图；无新意图只写一句。",
                                            Some(stop), Some(&lane_cancels[wi]), Some(board), Role::Correct, base_effort, ledger);
                                        match rt {
                                            Ok(text) => {
                                                board.ingest(&text, "reason");
                                                // reason 自产 fact 不再触发
                                                // 下一轮 reason（round4
                                                // facts_at_reason 等价）：
                                                // 基线推进到入板后计数，
                                                // 须 explore 再产新 fact
                                                facts_baseline.store(board.fact_count(),
                                                    std::sync::atomic::Ordering::SeqCst);
                                                emit_board(&agent, &board);
                                                my_steps.push(StepResult {
                                                    agent: agent.clone(),
                                                    phase: "reason重规划".to_string(),
                                                    text,
                                                });
                                                if let Some((who, goal)) = board.goal() {
                                                    stop.stop(&format!("{who} 命中目标：{goal}"));
                                                    break;
                                                }
                                                if board.claimable() > 0 {
                                                    claim_cap.fetch_add(workers_ref.len() * 3,
                                                        std::sync::atomic::Ordering::SeqCst);
                                                    continue;
                                                }
                                                break;
                                            }
                                            Err(_) => break,
                                        }
                                    }
                                    // 还有路在跑：空闲等待 + 长尾剪枝
                                    // 主路空等时做 reason 重叠重规划
                                    // （阶段剖析砍栅栏：旧口径 reason
                                    // 等全部 explore join 后主独跑；
                                    // 现有新 fact 即触发，与现有
                                    // replans/facts_baseline/replan_lock/
                                    // 规划预算门控共用，不另起计数）
                                    if wi == 0 && !stop.stopped()
                                        && board.goal().is_none()
                                        && replans.load(std::sync::atomic::Ordering::SeqCst)
                                            < max_replans.load(std::sync::atomic::Ordering::SeqCst)
                                        && board.fact_count()
                                            > facts_baseline.load(std::sync::atomic::Ordering::SeqCst)
                                        && ledger.spent()
                                            < planning_budget {
                                        if let Ok(_guard) = replan_lock.try_lock() {
                                            if replans.load(std::sync::atomic::Ordering::SeqCst)
                                            < max_replans.load(std::sync::atomic::Ordering::SeqCst)
                                                && board.fact_count()
                                                    > facts_baseline.load(std::sync::atomic::Ordering::SeqCst)
                                                && board.claimable() == 0 {
                                                replans.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                                facts_baseline.store(board.fact_count(),
                                                    std::sync::atomic::Ordering::SeqCst);
                                                let hints = board.take_pending_hints(&agent);
                                                let compact = profiler.timed(Stage::Board, &agent,
                                                    || board.render_compact());
                                                let rt = call_inner(profiler, caller, tracker, emit, emit_rate,
                                                    slot, &agent, "reason重规划（纠偏）",
                                                    &reason_prompt(task, &compact, &hints),
                                                    "只看新增事实判目标、纠偏、补意图（与 explore 重叠）；无新意图只写一句。",
                                                    Some(stop), Some(&lane_cancels[wi]), Some(board), Role::Correct, base_effort, ledger);
                                                if let Ok(text) = rt {
                                                    board.ingest(&text, "reason");
                                                    facts_baseline.store(board.fact_count(),
                                                        std::sync::atomic::Ordering::SeqCst);
                                                    emit_board(&agent, &board);
                                                    my_steps.push(StepResult {
                                                        agent: agent.clone(),
                                                        phase: "reason重规划".to_string(),
                                                        text,
                                                    });
                                                    if let Some((who, goal)) = board.goal() {
                                                        stop.stop(&format!("{who} 命中目标：{goal}"));
                                                    } else if board.claimable() > 0 {
                                                        claim_cap.fetch_add(workers_ref.len() * 3,
                                                            std::sync::atomic::Ordering::SeqCst);
                                                    }
                                                }
                                                // 重叠 reason 失败不拖垮 explore，
                                                // active==0 兜底 reason 仍在
                                                idle_since = None;
                                                continue;
                                            }
                                        }
                                    }
                                    let since = *idle_since.get_or_insert_with(Instant::now);
                                    if board.key_point_count() > prune_key_baseline {
                                        prune_key_baseline = board.key_point_count();
                                        idle_since = Some(Instant::now());
                                    }
                                    let since = idle_since.unwrap_or(since);
                                    // 产出率剪枝（0.7.5）：认领超
                                    // 宽限且认领后零关键点的路
                                    // 直接剪，不要求只剩一路
                                    // （两慢路不再互相掩护）；须
                                    // 已有完成产出兜底才剪
                                    if any_ok.load(std::sync::atomic::Ordering::SeqCst) {
                                        for (slow_name, held_ms) in board
                                            .prune_candidates(now_ms(),
                                                grace.as_millis() as u64) {
                                            if slow_name == agent { continue; }
                                            if let Some(slow) = workers_ref.iter()
                                                .position(|(_, a)| a == &slow_name) {
                                                if !lane_pruned[slow].swap(true,
                                                    std::sync::atomic::Ordering::SeqCst) {
                                                    lane_cancels[slow].store(true,
                                                        std::sync::atomic::Ordering::SeqCst);
                                                    board.log_trace("board",
                                                        "prune",
                                                        &format!("{slow_name} 认领 {}s 零关键点剪枝，取消传在途调用",
                                                            held_ms / 1000), held_ms);
                                                    emit("主智能体", "长尾剪枝", "thinking", format!(
                                                        "{} 认领超过宽限 {}s 且零关键点产出，已剪枝并取消在途调用，用已完成事实汇总（不干等）",
                                                        slow_name, grace.as_secs()));
                                                }
                                            }
                                        }
                                        if active == 1
                                            && should_prune(since.elapsed(),
                                                since.elapsed(), grace, None) {
                                            let claimed = board.claimed_agents(
                                                now_ms(), CLAIM_LEASE_MS);
                                            if claimed.len() == 1 && claimed[0] != agent {
                                                break;
                                            }
                                        }
                                    }
                                    profiler.record(Stage::BarrierIdle, &agent,
                                        profiler.elapsed_ms(), 25, 0);
                                    std::thread::sleep(Duration::from_millis(25));
                                    continue;
                                };
                                idle_since = None;
                                claims_taken.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                // 认领状态实时上控制台（intent 转认领中）
                                emit_board(&agent, &board);
                                let part = board.intent_text(intent_id)
                                    .unwrap_or_else(|| task.to_string());
                                let hints = board.take_pending_hints(&agent);
                                let compact = profiler.timed(Stage::Board, &agent,
                                    || board.render_compact());
                                // 带历史认领：前置产出 context 随提示带入
                                let ctx = board.intent_context(intent_id);
                                let user = explore_prompt_with_context(
                                    intent_id, &part, &compact, &hints, &ctx);
                                let key_before = board.key_point_count();
                                let lane_t0 = Instant::now();
                                let hb_done = std::sync::atomic::AtomicBool::new(false);
                                let result = std::thread::scope(|inner| {
                                    let hb = inner.spawn(|| {
                                        let mut waited = Duration::ZERO;
                                        while !hb_done.load(std::sync::atomic::Ordering::SeqCst) {
                                            std::thread::sleep(Duration::from_millis(25));
                                            waited += Duration::from_millis(25);
                                            if waited >= Duration::from_secs(15) {
                                                waited = Duration::ZERO;
                                                board.heartbeat(intent_id, &agent, now_ms());
                                            }
                                        }
                                    });
                                    let r = call_inner(profiler, caller, tracker, emit, emit_rate,
                                        slot, &agent, "并行执行",
                                        "你是并行执行智能体（explore/Executor），只完成你认领的子任务，给出可合并的具体产出与证据。",
                                        &user, Some(stop), Some(&lane_cancels[wi]), Some(board), Role::Explore, base_effort, ledger);
                                    hb_done.store(true, std::sync::atomic::Ordering::SeqCst);
                                    let _ = hb.join();
                                    r
                                });
                                match result {
                                    Ok(text) => {
                                        any_ok.store(true, std::sync::atomic::Ordering::SeqCst);
                                        board.log_trace(&agent, "explore",
                                            &format!("I{intent_id} 产出 {} 字", text.chars().count()),
                                            lane_t0.elapsed().as_millis() as u64);
                                        board.ingest(&text, &agent);
                                        // 自报未完成不 complete：释放接力
                                        // 重认领（上下文已带），不断链
                                        if !board.complete_with_report(
                                            intent_id, &agent, &text) {
                                            emit(&agent, "接力", "thinking", format!(
                                                "{agent} I{intent_id} 自报未完成，不算完成，已释放接力重认领（带上一轮上下文继续）"));
                                            claim_cap.fetch_add(
                                                workers_ref.len() * 3,
                                                std::sync::atomic::Ordering::SeqCst);
                                        }
                                        // 零关键点轮次强制换假设：
                                        // 连续 2 轮全板关键点零增长
                                        // = 原地打转，注入换假设
                                        // Hint + 扩路意图，不恋战
                                        let (streak, inject) = zero_keypoint_update(
                                            zero_key_streak, key_before,
                                            board.key_point_count());
                                        zero_key_streak = streak;
                                        // 别路还在跑时推迟注入：其产出
                                        // 可能正在路上，不误判全板停滞
                                        if inject
                                            && board.active_claims(now_ms(), CLAIM_LEASE_MS) > 0 {
                                            zero_key_streak = 1;
                                        } else if inject && board.goal().is_none()
                                            && board.is_reproduce() {
                                            // 复现零关键点不换假设：定向回
                                            // 当前检查点对证差，不扩路
                                            board.add_hint_to(
                                                "连续 2 轮零关键点：回当前检查点逐项对证期望/观测差（参数/版本/输入），差在哪补哪，仍按 WP 顺序推进，不换假设不找巧路",
                                                "guard", &agent);
                                            emit(&agent, "检查点对证", "thinking", format!(
                                                "{agent} 连续 2 轮零关键点，复现模式回当前检查点对证（不换假设）"));
                                        } else if inject && board.goal().is_none() {
                                            board.add_hint(
                                                "强制换假设：连续 2 轮零关键点产出，当前假设/入口作废；站出题人角度换巧路、换入口、复核前提，先做可证伪最小探针，不重复已证伪方向、不判无解",
                                                "guard");
                                            let added = board.add_pivot_intents();
                                            if added > 0 {
                                                claim_cap.fetch_add(
                                                    workers_ref.len() * 3,
                                                    std::sync::atomic::Ordering::SeqCst);
                                            }
                                            emit(&agent, "换假设", "thinking", format!(
                                                "{agent} 连续 2 轮零关键点产出，已强制换假设注入并扩路 {added} 个意图（死循环防线）"));
                                        }
                                        emit_board(&agent, &board);
                                        if let Some((who, goal)) = board.goal() {
                                            stop.stop(&format!("{who} 命中目标：{goal}"));
                                        }
                                        my_steps.push(StepResult {
                                            agent: agent.clone(),
                                            phase: "并行执行".to_string(),
                                            text,
                                        });
                                    }
                                    Err(e) => {
                                        let pruned = lane_pruned[wi]
                                            .load(std::sync::atomic::Ordering::SeqCst);
                                        let cancelled = pruned || stop.stopped()
                                            || e.to_string().contains(LANE_CANCELLED);
                                        if cancelled {
                                            board.release(intent_id, &agent);
                                            emit_board(&agent, &board);
                                            my_steps.push(StepResult {
                                                agent: agent.clone(),
                                                phase: "并行执行".to_string(),
                                                text: if pruned {
                                                    format!("（长尾剪枝：本路独跑超过宽限 {}s 已放弃，未继续烧 token，用已完成事实汇总）",
                                                        grace.as_secs())
                                                } else {
                                                    format!("（{}，本路已取消早停，未继续烧 token）",
                                                        stop.reason().unwrap_or_else(|| "目标已达成".to_string()))
                                                },
                                            });
                                            break;
                                        }
                                        // Reflexion：失败短教训写板；
                                        // 同一失败重复达上限则淘汰
                                        // 该 intent 强制换假设不恋战。
                                        // 本路失败释放 intent，其他路可
                                        // 再认领补做；同一意图失败 2 次
                                        // 淘汰（毒意图防反复烧，round4）
                                        let (_, switch) = board.record_failure(&part, &e.to_string());
                                        let mut eliminated = board.note_intent_failure(intent_id, &agent);
                                        if switch && !eliminated {
                                            board.eliminate(intent_id,
                                                "同一失败重复达上限，换假设（Reflexion）");
                                            eliminated = true;
                                        }
                                        emit_board(&agent, &board);
                                        my_steps.push(StepResult {
                                            agent: agent.clone(),
                                            phase: "并行执行".to_string(),
                                            text: if eliminated {
                                                format!("（本子任务 I{intent_id} 调用失败且累计失败 2 次，已淘汰毒意图防反复烧：{e}）")
                                            } else {
                                                format!("（本子任务 I{intent_id} 调用失败，已释放认领供其他路补做：{e}）")
                                            },
                                        });
                                        let mut fe = first_err.lock().unwrap_or_else(|x| x.into_inner());
                                        if fe.is_none() { *fe = Some(e); }
                                        break;
                                    }
                                }
                            }
                            my_steps
                        })
                    })
                    .collect();
                let mut out: Vec<Vec<StepResult>> = handles
                    .into_iter()
                    .map(|h| h.join().unwrap_or_default())
                    .collect();
                correction_done.store(true, std::sync::atomic::Ordering::SeqCst);
                out.push(correction_handle.join().unwrap_or_default());
                out
            });
            let done: Vec<StepResult> = per_worker.into_iter().flatten().collect();
            if !any_ok.load(std::sync::atomic::Ordering::SeqCst) {
                if let Some(e) = first_err.into_inner().unwrap_or_else(|x| x.into_inner()) {
                    return Err(e);
                }
            }
            for step in &done { on_step(step); }
            emit_board("主智能体", &board);
            steps.extend(done.iter().cloned());
            steps.push(StepResult { agent: "黑板".to_string(), phase: "fact-intent".to_string(), text: format!("{}\n{}", board.render(), board.render_trace()) });
            if let Some((who, goal)) = board.goal() {
                report_main_share(&tracker);
                emit_profile(&profiler);
                let (goal_text, guard_section) =
                    guard_final_section(&board, &preflight, &goal);
                return Ok(MultiOutcome {
                    mode,
                    steps,
                    final_text: format!("目标已由 {who} 达成：{goal_text}\n\n{}{}",
                        board.render(), guard_section),
                });
            }
            // 汇总输入去重：紧凑黑板（事实全量）+ 各路原文
            // 截断进合并（round4：超 3000 字留头尾各 1500，
            // 结论在尾部不丢，中段省略明示，事实见黑板），
            // 不再全量黑板+全量产出双份喂主路重复推理。
            let trim = |t: &str| -> String {
                let chars: Vec<char> = t.chars().collect();
                if chars.len() <= 3000 { t.to_string() } else {
                    format!("{}\n…（中段省略，事实见黑板）…\n{}",
                        chars[..1500].iter().collect::<String>(),
                        chars[chars.len() - 1500..].iter().collect::<String>())
                }
            };
            let joined = done
                .iter()
                .map(|d| format!("【{} 的产出】\n{}", d.agent, trim(&d.text)))
                .collect::<Vec<_>>()
                .join("\n\n");
            let planning_tokens = ledger.spent();
            let total = tracker.lock().unwrap_or_else(|e| e.into_inner())
                .snapshot().total_tokens;
            board.log_trace("board", "planning-budget",
                &format!("规划 token 约 {planning_tokens}/{planning_budget}，总输出约 {total}"), 0);
            let over_budget = planning_tokens >= planning_budget
                || (token_budget > 0 && total >= token_budget);
            emit("主智能体", "合并校验", "planning",
                format!("主路汇总 · 规划 token 约 {planning_tokens}/{planning_budget} · 占已用 {}%{}",
                    if total > 0 { planning_tokens * 100 / total } else { 0 },
                    if over_budget {
                        " · 已触顶，跳过合并调用用黑板交付" } else { " · 进行中（只裁决不重新解题）" }));
            emit_rate("主智能体", "汇总中", &main.model, true);
            let final_text = if over_budget {
                format!("{}\n各路产出：\n{joined}", board.render())
            } else {
                // 汇总瘦身（阶段剖析）：紧凑黑板+每路 FACT 行/
                // 结论尾巴（summary_prompt），不再紧凑黑板+各路
                // 截断原文双份；【汇总无工具】走流式+推理降档
                let step_texts: Vec<(String, String)> = done.iter()
                    .map(|d| (d.agent.clone(), d.text.clone())).collect();
                let compact = profiler.timed(Stage::Board, "主智能体",
                    || board.render_compact());
                call(
                    main,
                    "主智能体",
                    "合并汇总中", Role::Adjudicate,
                    "【汇总无工具】你是主智能体，职责只限裁决冲突/汇总，不重新解题、不复述过程；按黑板裁决合并各产出给出最终交付：只交付最终产物一个（flag/WP/文件），中间报告/脚本/日志不打包不逐个列。交付须含逐步执行验证链：每步依据事实、工具实测对证、结果对证，缺口与卡步定位明示，不跳步。",
                    &summary_prompt(&compact, &step_texts),
                )?
            };
            // 禁无证据判无解：终局结论过证据门控，证据不齐
            // 改报未突破+换思路方向（与 sidecar 同口径）
            let (final_text, _gate_hit) = board.guard_final(&final_text);
            let (final_text, guard_section) =
                guard_final_section(&board, &preflight, &final_text);
            report_main_share(&tracker);
            emit_profile(&profiler);
            Ok(MultiOutcome {
                mode,
                steps,
                final_text: format!("{final_text}{guard_section}"),
            })
        }
        MultiMode::Split => {
            // 主拆解（无工具、规划预算计量）→ 副真并行 →
            // 主汇总。多数副完成、慢路超宽限未回则剪枝慢路
            // 用已完成方向汇总，不等齐栅栏。
            let plan_text = call(
                main,
                "主智能体",
                "规划中（拆解）", Role::Plan,
                &format!(
                    "你是主智能体，把任务拆成互不重叠的子方向，恰好 {} 个（有 {} 位副智能体并行执行），每行一个，只输出子任务列表，不要多拆也不要少拆。只拆分不解题。",
                    subs.len(),
                    subs.len()
                ),
                task,
            )?;
            let mut steps = vec![StepResult {
                agent: "主智能体".to_string(),
                phase: "拆解".to_string(),
                text: plan_text.clone(),
            }];
            on_step(&steps[0]);
            let parts = split_plan_parts(&plan_text);
            let grace = straggler_grace();
            let lane_cancels: Vec<std::sync::atomic::AtomicBool> =
                subs.iter().map(|_| std::sync::atomic::AtomicBool::new(false)).collect();
            let lane_pruned: Vec<std::sync::atomic::AtomicBool> =
                subs.iter().map(|_| std::sync::atomic::AtomicBool::new(false)).collect();
            let done_count = std::sync::atomic::AtomicUsize::new(0);
            let majority_at: std::sync::Mutex<Option<Instant>> = std::sync::Mutex::new(None);
            let results: Vec<Result<StepResult, AgentError>> = std::thread::scope(|scope| {
                // 长尾监视（25ms 轮询，剪枝/收尾不被轮询间隔拖）：多数路完成起计宽限，
                // 慢路仍有 token 进展则对冲不剪（弱进展信号
                // 封顶 2 倍宽限防无限续命），无进展超宽限才剪；
                // 剪枝只报一次（emit 层同文去重再兜一层）
                let monitor = scope.spawn(|| {
                    let mut last_tokens = 0u64;
                    let mut last_progress = Instant::now();
                    loop {
                        let done = done_count.load(std::sync::atomic::Ordering::SeqCst);
                        if done >= subs.len() { break; }
                        let tokens = tracker.lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .snapshot().total_tokens;
                        if tokens > last_tokens {
                            last_tokens = tokens;
                            last_progress = Instant::now();
                        }
                        if subs.len() >= 2
                            && done >= subs.len().div_ceil(2) && done > 0 {
                            let at = *majority_at.lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .get_or_insert_with(Instant::now);
                            if should_prune(at.elapsed(),
                                last_progress.elapsed(), grace,
                                Some(at.elapsed())) {
                                for (i, c) in lane_cancels.iter().enumerate() {
                                    // 已完成的路 cancel 无副作用
                                    lane_pruned[i].store(true,
                                        std::sync::atomic::Ordering::SeqCst);
                                    c.store(true, std::sync::atomic::Ordering::SeqCst);
                                }
                                emit("主智能体", "长尾剪枝", "thinking", format!(
                                    "多数路已完成，慢路超过宽限 {}s 且无进展，已剪枝慢路用已完成方向汇总",
                                    grace.as_secs()));
                                break;
                            }
                        }
                        std::thread::sleep(Duration::from_millis(25));
                    }
                });
                let handles: Vec<_> = subs
                    .iter()
                    .enumerate()
                    .map(|(i, slot)| {
                        let part = if i + 1 == subs.len() && parts.len() > subs.len() {
                            parts[i..].join("\n")
                        } else if let Some(p) = parts.get(i) {
                            p.clone()
                        } else if !parts.is_empty() {
                            format!("独立复核方向：{}（换一种方法/证据独立验证该方向的结论，专找反例与漏洞，不要照抄另一路的思路）",
                                parts[i % parts.len()])
                        } else {
                            task.to_string()
                        };
                        let user = format!("总任务：{task}\n你的子方向：{part}");
                        let lane_cancels = &lane_cancels;
                        let done_count = &done_count;
                        let tracker = &tracker;
                        let ledger = &ledger;
                        let emit = &emit;
                        let emit_rate = &emit_rate;
                        let profiler = &profiler;
                        scope.spawn(move || {
                            let agent = format!("副智能体 {}", i + 1);
                            let r = call_inner(profiler, caller, tracker, emit, emit_rate,
                                slot, &agent, "分方向推理",
                                "你是副智能体，只完成分给你的子方向，给出具体结果。",
                                &user, None, Some(&lane_cancels[i]), None,
                                Role::Explore, base_effort, ledger)
                            .map(|text| StepResult {
                                agent,
                                phase: "分方向推理".to_string(),
                                text,
                            });
                            done_count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            r
                        })
                    })
                    .collect();
                let out: Vec<_> = handles
                    .into_iter()
                    .map(|h| {
                        h.join().unwrap_or_else(|_| {
                            Err(AgentError::Call {
                                agent: "副智能体".to_string(),
                                phase: "分方向推理".to_string(),
                                message: "执行线程异常退出".to_string(),
                            })
                        })
                    })
                    .collect();
                let _ = monitor.join();
                out
            });
            let mut done = Vec::with_capacity(results.len());
            let mut first_err: Option<AgentError> = None;
            let mut any_ok = false;
            for (i, r) in results.into_iter().enumerate() {
                match r {
                    Ok(step) => {
                        any_ok = true;
                        done.push(step);
                    }
                    Err(e) => {
                        let pruned = lane_pruned[i]
                            .load(std::sync::atomic::Ordering::SeqCst)
                            && e.to_string().contains(LANE_CANCELLED);
                        done.push(StepResult {
                            agent: format!("副智能体 {}", i + 1),
                            phase: "分方向推理".to_string(),
                            text: if pruned {
                                format!("（长尾剪枝：本路超过宽限 {}s 未回已放弃，用已完成方向汇总，未继续烧 token）",
                                    grace.as_secs())
                            } else {
                                format!("（本子方向调用失败，未产出结果：{e}）")
                            },
                        });
                        if first_err.is_none() && !pruned {
                            first_err = Some(e);
                        }
                    }
                }
            }
            if !any_ok {
                return Err(first_err.expect("全部副失败必有首个错误"));
            }
            for step in &done {
                on_step(step);
            }
            steps.extend(done.iter().cloned());
            let joined = done
                .iter()
                .map(|d| format!("\n{}", d.text.chars().take(8000).collect::<String>()))
                .collect::<Vec<_>>()
                .join("\n\n");
            emit_rate("主智能体", "汇总中", &main.model, true);
            let final_text = call(
                main,
                "主智能体",
                "汇总中", Role::Adjudicate,
                "【汇总无工具】你是主智能体，汇总各子方向结果，给出最终交付（只交付最终产物一个，中间报告/脚本/日志不打包不逐个列），说明取舍理由。交付须含逐步执行验证链：每步依据事实、工具实测对证、结果对证，缺口与卡步定位明示，不跳步。不要重做各路推理。",
                &format!("任务：{task}\n\n{joined}"),
            )?;
            report_main_share(&tracker);
            emit_profile(&profiler);
            // 终局门统一（0.7.20）：本路无 Rust 黑板工具账本，
            // flag 降级未验证候选（Execute 路有账本才可接地）
            let (final_text, _) =
                crate::verify::gate_final_flags(&final_text, task, &[]);
            Ok(MultiOutcome {
                mode,
                steps,
                final_text,
            })
        }
        MultiMode::Discuss => {
            // 商讨真并发（修复截图根因）：旧版副路在 for 循环
            // 里逐个串行发言——副1 说完副2 才开始，聚合速率
            // 恒等于单路，主智能体全程不在速率表。现在各副
            // 独立线程推进自己的轮次（读最新商讨快照发言，
            // 不等齐、无轮次栅栏），收敛的路先退出；只剩一
            // 路且其余已收敛/失败、该路当前发言超宽限未回
            // 则剪枝；到时后不再开新轮，在途发言超宽限剪枝。
            // 主智能体不再假待命（0.7.0 主路 0 token 干等
            // 1045s）：商讨期间周期纠偏真调用，最后汇总。
            // 商讨同步上黑板：每轮发言成节点增量推控制台。
            let started = Instant::now();
            let transcript = std::sync::Mutex::new(String::new());
            let grace = straggler_grace();
            let lane_cancels: Vec<std::sync::atomic::AtomicBool> =
                subs.iter().map(|_| std::sync::atomic::AtomicBool::new(false)).collect();
            let lane_pruned: Vec<std::sync::atomic::AtomicBool> =
                subs.iter().map(|_| std::sync::atomic::AtomicBool::new(false)).collect();
            let lane_finished: Vec<std::sync::atomic::AtomicBool> =
                subs.iter().map(|_| std::sync::atomic::AtomicBool::new(false)).collect();
            let lane_call_since: Vec<std::sync::Mutex<Option<Instant>>> =
                subs.iter().map(|_| std::sync::Mutex::new(None)).collect();
            // 0.6.4 自适应续跑共享态：软截止可延长、新颖度
            // 全局已见词集、停滞标记（无轮数/记录硬停）
            let deadline_secs = std::sync::atomic::AtomicU64::new(duration_secs);
            let extensions = std::sync::atomic::AtomicUsize::new(0);
            let seen_tokens = std::sync::Mutex::new(std::collections::HashSet::new());
            let recent_novelty = std::sync::Mutex::new(1.0f64);
            let extend_lock = std::sync::Mutex::new(());
            let discuss_stalled = std::sync::atomic::AtomicBool::new(false);
            let discuss_board = SharedBlackboard::new(task);
            if let Some(feed) = &knowledge_feed {
                discuss_board.set_knowledge_feed(feed.clone());
            }
            for (i, _) in subs.iter().enumerate() {
                discuss_board.add_intent(
                    &format!("副智能体 {} 商讨发言：{}", i + 1,
                        if i == 0 { "提出具体可执行方案" }
                        else { "挑刺反驳、指出漏洞并给修正" }),
                    vec![0], "discuss");
            }
            emit_board("主智能体", &discuss_board);
            let discuss_done = std::sync::atomic::AtomicBool::new(false);
            let solved_broadcast = std::sync::atomic::AtomicBool::new(false);
            // (lane, round, step, converged, failed)
            type LaneOut = (usize, Vec<(usize, StepResult, bool, bool)>, Option<AgentError>);
            let (per_lane, correction_steps): (Vec<LaneOut>, Vec<StepResult>) =
            std::thread::scope(|scope| {
                let correction_handle = {
                    let transcript = &transcript;
                    let lane_finished = &lane_finished;
                    let discuss_board = &discuss_board;
                    let discuss_done = &discuss_done;
                    let ledger = &ledger;
                    let tracker = &tracker;
                    let emit = &emit;
                    let emit_rate = &emit_rate;
                    let emit_board = &emit_board;
                    let profiler = &profiler;
                    let subs_len = subs.len();
                    scope.spawn(move || {
                        let mut steps: Vec<StepResult> = Vec::new();
                        if correction.is_zero() || subs_len < 2 {
                            return steps;
                        }
                        let mut last = Instant::now();
                        let mut seen_len = 0usize;
                        loop {
                            std::thread::sleep(
                                (correction / 4).clamp(Duration::from_millis(10),
                                    Duration::from_millis(250)));
                            if discuss_done.load(std::sync::atomic::Ordering::SeqCst)
                                || lane_finished.iter().all(|f|
                                    f.load(std::sync::atomic::Ordering::SeqCst)) {
                                break;
                            }
                            if last.elapsed() < correction { continue; }
                            last = Instant::now();
                            let shown = {
                                let t = transcript.lock()
                                    .unwrap_or_else(|e| e.into_inner());
                                if t.len() <= seen_len { continue; }
                                seen_len = t.len();
                                discuss_shown(&t)
                            };
                            if ledger.spent()
                                >= planning_budget {
                                emit("主智能体", "商讨纠偏", "thinking",
                                    "规划 token 已达预算，本周期跳过商讨纠偏（商讨继续）".to_string());
                                continue;
                            }
                            emit("主智能体", "商讨纠偏", "planning",
                                "主智能体周期纠偏：读最新商讨挑分歧、补漏洞与新角度".to_string());
                            let rt = call_inner(profiler, caller, tracker,
                                emit, emit_rate, main, "主智能体", "商讨纠偏",
                                "你是主智能体，商讨进行中周期纠偏：指出各方分歧与未验漏洞、补一个新角度或判据，不要提前汇总定论、不要复述已有发言。结论要有依据。",
                                &format!("任务：{task}\n\n已有商讨：\n{shown}\n\n请给纠偏要点（分歧/漏洞/新角度）。"),
                                None, Some(discuss_done), None, Role::Correct, base_effort, ledger);
                            if let Ok(text) = rt {
                                let first: String = text.lines()
                                    .find(|l| !l.trim().is_empty())
                                    .unwrap_or("").chars().take(90).collect();
                                transcript.lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .push_str(&format!(
                                        "\n【主智能体纠偏】{text}\n"));
                                discuss_board.ingest_line(&format!(
                                    "FACT: 主智能体纠偏：{first} | 证据: 纠偏原文已回写商讨记录"),
                                    "主智能体");
                                emit_board("主智能体", discuss_board);
                                emit("主智能体", "商讨纠偏", "thinking",
                                    format!("主智能体纠偏要点：{first}"));
                                steps.push(StepResult {
                                    agent: "主智能体".to_string(),
                                    phase: "商讨纠偏".to_string(), text });
                            }
                        }
                        steps
                    })
                };
                let monitor = {
                    let discuss_board = &discuss_board;
                    let solved_broadcast = &solved_broadcast;
                    let lane_finished = &lane_finished;
                    let lane_cancels = &lane_cancels;
                    let lane_pruned = &lane_pruned;
                    let lane_call_since = &lane_call_since;
                    let deadline_secs = &deadline_secs;
                    let emit = &emit;
                    let subs_len = subs.len();
                    scope.spawn(move || {
                    // 关键点产出对冲：商讨板有新关键点=还在
                    // 推进不剪（封顶 2 倍宽限），无进展才剪
                    let mut last_key_points = 0usize;
                    let mut last_progress = Instant::now();
                    loop {
                        let finished = lane_finished.iter()
                            .filter(|f| f.load(std::sync::atomic::Ordering::SeqCst)).count();
                        if finished >= subs_len { break; }
                        let key_points = discuss_board.key_point_count();
                        if key_points > last_key_points {
                            last_key_points = key_points;
                            last_progress = Instant::now();
                        }
                        // D3 已验证解广播早停：真工具验证成功带
                        // flag/黑板 goal → 秒级取消其余路，只报
                        // 一次；未验证候选只入板不停路（防诱饵）
                        if !solved_broadcast.load(std::sync::atomic::Ordering::SeqCst) {
                            if let Some((who, what)) =
                                discuss_board.verified_solution() {
                                if !solved_broadcast.swap(true,
                                    std::sync::atomic::Ordering::SeqCst) {
                                    let winner = who.strip_prefix("副智能体 ")
                                        .and_then(|x| x.trim().parse::<usize>().ok())
                                        .map(|n| n - 1);
                                    for (jj, c) in lane_cancels.iter().enumerate() {
                                        if Some(jj) != winner {
                                            c.store(true,
                                                std::sync::atomic::Ordering::SeqCst);
                                        }
                                    }
                                    emit("主智能体", "已验证解早停", "thinking",
                                        format!("已验证解广播：{who} 已验证 {what}，其余路立即停止，主路复核汇总（不等宽限）"));
                                }
                            }
                        }
                        if grace > Duration::ZERO {
                            let overtime = started.elapsed()
                                >= Duration::from_secs(
                                    deadline_secs.load(std::sync::atomic::Ordering::SeqCst))
                                    + grace
                                && duration_secs > 0;
                            for i in 0..subs_len {
                                if lane_finished[i].load(std::sync::atomic::Ordering::SeqCst) {
                                    continue;
                                }
                                let since = *lane_call_since[i].lock()
                                    .unwrap_or_else(|e| e.into_inner());
                                let Some(since) = since else { continue };
                                // 其余路全收敛/失败、只剩本路独跑
                                // 超宽限且无新关键点才剪（有进展
                                // 对冲不剪，封顶 2 倍宽限）
                                let sole = subs_len >= 2 && finished == subs_len - 1;
                                if (sole || overtime)
                                    && should_prune(since.elapsed(),
                                        last_progress.elapsed(), grace,
                                        Some(since.elapsed()))
                                    && !lane_pruned[i].swap(true,
                                        std::sync::atomic::Ordering::SeqCst) {
                                    lane_cancels[i].store(true,
                                        std::sync::atomic::Ordering::SeqCst);
                                    emit("主智能体", "长尾剪枝", "thinking", format!(
                                        "副智能体 {} 独跑超过宽限 {}s 且无新关键点，已剪枝该路，用已有商讨汇总裁决",
                                        i + 1, grace.as_secs()));
                                }
                            }
                        }
                        std::thread::sleep(Duration::from_millis(25));
                    }
                    })
                };
                let handles: Vec<_> = subs.iter().enumerate().map(|(i, slot)| {
                    let transcript = &transcript;
                    let lane_cancels = &lane_cancels;
                    let lane_pruned = &lane_pruned;
                    let lane_finished = &lane_finished;
                    let lane_call_since = &lane_call_since;
                    let deadline_secs = &deadline_secs;
                    let extensions = &extensions;
                    let seen_tokens = &seen_tokens;
                    let recent_novelty = &recent_novelty;
                    let extend_lock = &extend_lock;
                    let discuss_stalled = &discuss_stalled;
                    let discuss_board = &discuss_board;
                    let tracker = &tracker;
                    let ledger = &ledger;
                    let emit = &emit;
                    let emit_rate = &emit_rate;
                    let emit_board = &emit_board;
                    let profiler = &profiler;
                    scope.spawn(move || {
                        let agent = format!("副智能体 {}", i + 1);
                        let role = if i == 0 {
                            "提出方案，尽量具体可执行"
                        } else {
                            "挑刺反驳，指出漏洞并给修正"
                        };
                        let mut my: Vec<(usize, StepResult, bool, bool)> = Vec::new();
                        let mut my_err: Option<AgentError> = None;
                        let mut stall_rounds = 0usize;
                        let mut r = 0usize;
                        loop {
                            r += 1;
                            // 至少发言 1 轮；之后到软截止先裁决
                            // 自适应续跑：最近发言仍有新颖度就
                            // 延长截止继续（无轮数硬上限），
                            // 无新意才停。延长只由一路执行。
                            if r > 1 && started.elapsed() >= Duration::from_secs(
                                deadline_secs.load(std::sync::atomic::Ordering::SeqCst)) {
                                let extended = {
                                    let _g = extend_lock.lock()
                                        .unwrap_or_else(|e| e.into_inner());
                                    if started.elapsed() < Duration::from_secs(
                                        deadline_secs.load(std::sync::atomic::Ordering::SeqCst)) {
                                        true // 别的路刚延长过
                                    } else {
                                        let novelty = *recent_novelty.lock()
                                            .unwrap_or_else(|e| e.into_inner());
                                        match crate::continuation::discuss_extension_secs(
                                            duration_secs, novelty) {
                                            Some(ext) => {
                                                deadline_secs.fetch_add(ext,
                                                    std::sync::atomic::Ordering::SeqCst);
                                                let n = extensions.fetch_add(1,
                                                    std::sync::atomic::Ordering::SeqCst) + 1;
                                                emit("主智能体", "自适应续跑", "thinking",
                                                    format!("商讨到设定时长仍有新进展（新颖度 {novelty:.2}），自适应续跑第 {n} 次 +{ext}s，无硬停"));
                                                true
                                            }
                                            None => false,
                                        }
                                    }
                                };
                                if !extended { break; }
                            }
                            // 记录超线就地压缩继续，不触顶停
                            {
                                let mut tr = transcript.lock()
                                    .unwrap_or_else(|e| e.into_inner());
                                let (compacted, changed) =
                                    crate::continuation::compact_transcript(&tr);
                                if changed {
                                    *tr = compacted;
                                    emit("主智能体", "记录压缩", "thinking",
                                        "商讨记录超线已自适应压缩（头尾保留），继续商讨不断".to_string());
                                }
                            }
                            let shown = {
                                let t = transcript.lock()
                                    .unwrap_or_else(|e| e.into_inner());
                                if t.is_empty() { "（无）".to_string() }
                                else {
                                    // 商讨瘦身（round5 discuss_shown
                                    // 同 sidecar）：超 8000 字只带
                                    // 头 2000+尾 6000，防每轮全量
                                    // 重发 O(轮数^2) 烧 token
                                    discuss_shown(&t)
                                }
                            };
                            let phase = format!("商讨第 {r} 轮（按情况）");
                            *lane_call_since[i].lock()
                                .unwrap_or_else(|e| e.into_inner()) = Some(Instant::now());
                            let res = call_inner(profiler, caller, tracker, emit, emit_rate,
                                slot, &agent, &phase,
                                &format!(
                                    "你是副智能体 {}，与同伴商讨。你的职责：{role}。结论要有依据，不要空话。商讨按情况进行，不按固定轮数：若你同意已有结论且无新增漏洞/分歧，回复必须以【收敛】开头（可简述同意点）；只要还有新增分歧、漏洞或方案，就正常发言、不要以【收敛】开头。",
                                    i + 1
                                ),
                                &format!("任务：{task}\n\n已有商讨：\n{shown}\n\n第 {r} 轮，请发言（商讨按情况进行，到设定时长或各方收敛即停）。"),
                                None, Some(&lane_cancels[i]),
                                Some(discuss_board), Role::Discuss, base_effort, ledger);
                            *lane_call_since[i].lock()
                                .unwrap_or_else(|e| e.into_inner()) = None;
                            match res {
                                Ok(text) => {
                                    let converged = text.trim_start()
                                        .starts_with(CONVERGED_MARK);
                                    transcript.lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .push_str(&format!("\n{text}\n"));
                                    discuss_board.ingest(&text, &agent);
                                    let first: String = text.lines()
                                        .find(|l| !l.trim().is_empty())
                                        .unwrap_or("").chars().take(90).collect();
                                    discuss_board.ingest_line(&format!(
                                        "FACT: {agent} 商讨第 {r} 轮：{first} | 证据: 发言原文已入商讨记录"),
                                        &agent);
                                    emit_board(&agent, discuss_board);
                                    let step = StepResult {
                                        agent: agent.clone(), phase, text };
                                    emit(&step.agent, &step.phase, "step-done",
                                        step.text.clone());
                                    my.push((r, step, converged, false));
                                    if converged { break; }
                                    // 新颖度/停滞：复读无新意连续
                                    // 达标该路收尾（防原地打转烧
                                    // token），有新意清零续跑
                                    let novelty = {
                                        let mut seen = seen_tokens.lock()
                                            .unwrap_or_else(|e| e.into_inner());
                                        let n = crate::continuation::novelty_ratio(
                                            &my.last().unwrap().1.text, &seen);
                                        crate::continuation::absorb_tokens(
                                            &my.last().unwrap().1.text, &mut seen);
                                        n
                                    };
                                    *recent_novelty.lock()
                                        .unwrap_or_else(|e| e.into_inner()) = novelty;
                                    if novelty < crate::continuation::DISCUSS_NOVELTY_MIN {
                                        stall_rounds += 1;
                                        if stall_rounds
                                            >= crate::continuation::DISCUSS_STALL_ROUNDS {
                                            discuss_stalled.store(true,
                                                std::sync::atomic::Ordering::SeqCst);
                                            break;
                                        }
                                    } else {
                                        stall_rounds = 0;
                                    }
                                }
                                Err(e) => {
                                    let pruned = lane_pruned[i]
                                        .load(std::sync::atomic::Ordering::SeqCst);
                                    let text = if pruned {
                                        format!("（长尾剪枝：本路独跑超过宽限 {}s 已放弃，用已有商讨裁决）",
                                            grace.as_secs())
                                    } else {
                                        format!("（本轮调用失败，未发言：{e}）")
                                    };
                                    transcript.lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .push_str(&format!("\n{text}\n"));
                                    let step = StepResult {
                                        agent: agent.clone(), phase, text };
                                    emit(&step.agent, &step.phase, "step-done",
                                        step.text.clone());
                                    my.push((r, step, false, !pruned));
                                    if !pruned && my_err.is_none() { my_err = Some(e); }
                                    break;
                                }
                            }
                        }
                        lane_finished[i].store(true,
                            std::sync::atomic::Ordering::SeqCst);
                        (i, my, my_err)
                    })
                }).collect();
                let out: Vec<LaneOut> = handles.into_iter()
                    .map(|h| h.join().unwrap_or((usize::MAX, Vec::new(), None)))
                    .collect();
                discuss_done.store(true, std::sync::atomic::Ordering::SeqCst);
                let _ = monitor.join();
                let corr = correction_handle.join().unwrap_or_default();
                (out, corr)
            });
            let mut indexed: Vec<(usize, usize, StepResult, bool, bool)> = Vec::new();
            let mut first_err: Option<(usize, AgentError)> = None;
            for (i, my, err) in per_lane {
                if let Some(e) = err {
                    if first_err.as_ref().map(|(j, _)| i < *j).unwrap_or(true) {
                        first_err = Some((i, e));
                    }
                }
                for (r, step, conv, failed) in my {
                    indexed.push((r, i, step, conv, failed));
                }
            }
            indexed.sort_by_key(|(r, i, _, _, _)| (*r, *i));
            let any_ok = indexed.iter().any(|(_, _, _, _, failed)| !failed);
            let all_converged = !indexed.is_empty() && {
                // 每条存活路的最后一轮都收敛（失败/剪枝路不计）
                let mut last: std::collections::HashMap<usize, (bool, bool)> =
                    std::collections::HashMap::new();
                for (_, i, _, conv, failed) in &indexed {
                    last.insert(*i, (*conv, *failed));
                }
                let alive: Vec<_> = last.values().filter(|(_, f)| !f).collect();
                !alive.is_empty() && alive.iter().all(|(c, _)| *c)
            };
            let ext_n = extensions.load(std::sync::atomic::Ordering::SeqCst);
            let stalled = discuss_stalled.load(std::sync::atomic::Ordering::SeqCst);
            let mut steps: Vec<StepResult> = indexed.into_iter()
                .map(|(_, _, step, _, _)| step).collect();
            steps.extend(correction_steps);
            if !any_ok {
                return Err(first_err.map(|(_, e)| e)
                    .expect("全部副失败必有首个错误"));
            }
            let ext_note = if ext_n > 0 {
                format!("（期间自适应续跑 {ext_n} 次）")
            } else { String::new() };
            let stop_reason = if all_converged {
                format!("各方已收敛（无新增分歧），提前停止商讨{ext_note}")
            } else if stalled {
                format!("发言连续无新意（停滞），自适应收尾停止商讨{ext_note}")
            } else if lane_pruned.iter()
                .any(|f| f.load(std::sync::atomic::Ordering::SeqCst)) {
                format!("长尾剪枝：慢路超过宽限 {}s 未回已放弃，用已有商讨裁决{ext_note}", grace.as_secs())
            } else {
                format!("已到设定商讨时长（{duration_secs} 秒）且无新进展，停止商讨{ext_note}")
            };
            if stalled && !all_converged {
                let step = StepResult {
                    agent: "主智能体".to_string(),
                    phase: "商讨停止".to_string(),
                    text: format!("（{stop_reason}，由主智能体汇总已有商讨。）"),
                };
                on_step(&step);
                steps.push(step);
            }
            let full_transcript = transcript.into_inner()
                .unwrap_or_else(|e| e.into_inner());
            let shown_transcript = {
                let n = full_transcript.chars().count();
                if n > 30_000 {
                    format!("（商讨记录超 30000 字已截断，只保留最近部分）{}",
                        full_transcript.chars().skip(n - 30_000).collect::<String>())
                } else { full_transcript }
            };
            emit_rate("主智能体", "汇总中（裁决）", &main.model, true);
            let final_text = call(
                main,
                "主智能体",
                "汇总中（裁决）", Role::Adjudicate,
                "【汇总无工具】你是主智能体，综合商讨给出最终结论，说明采纳与否决的理由。不要重做各路推理。",
                &format!(
                    "任务：{task}\n\n商讨记录：{shown_transcript}\n\n商讨停止原因：{stop_reason}。请汇总给出最终结论。"
                ),
            )?;
            report_main_share(&tracker);
            emit_profile(&profiler);
            // 终局门统一（0.7.20）：本路无 Rust 黑板工具账本，
            // flag 降级未验证候选（Execute 路有账本才可接地）
            let (final_text, _) =
                crate::verify::gate_final_flags(&final_text, task, &[]);
            Ok(MultiOutcome {
                mode,
                steps,
                final_text,
            })
        }
    }
}

/// 拆解结果切子方向：逐行剥掉列表前缀（`-`/`*`/数字/`.`/`、`/空白），
/// 去空行。与 sidecar 正则 `/^[-*\d.、\s]+/` 口径一致。
/// 护栏终检段：完整性检查（flag 形态/结论引用）+ 未验
/// 假设/假设缺口明示，附在最终交付后（具体问题清单，
/// 不是空泛「已检查」）。简单档只查完整性不加负担。
fn guard_final_section(
    board: &SharedBlackboard,
    preflight: &crate::guard::Preflight,
    final_text: &str,
) -> (String, String) {
    let snap = board.snapshot();
    let spec = crate::guard::OutputSpec {
        expected_files: Vec::new(),
        required_params: Vec::new(),
        require_citation: true,
        expect_flag: preflight.flag_shape.is_some()
            || preflight.missing.iter().any(|m| m.contains("flag 形态")),
    };
    let mut issues = crate::guard::check_output(final_text, &spec, Some(&snap));
    if let Some(gap) = crate::guard::hypothesis_gap(&snap.hypotheses, &preflight.tier.plan()) {
        if preflight.tier != crate::guard::Tier::Simple {
            issues.push(gap);
        }
    }
    // G6 接线：终局 flag 过 provenance 门，未过明示未验证候选。
    let task0 = snap.facts.first().map(|f| f.text.as_str()).unwrap_or("");
    let (rewritten, downgraded) = crate::verify::gate_final_flags(final_text, task0, &snap.tool_events);
    for (flag, why) in downgraded { issues.push(format!("flag {flag} 未验证候选勿直接提交：{why}")); }
    let unv = crate::guard::unverified(&snap.hypotheses).len();
    let section = if issues.is_empty() {
        format!("\n【护栏检查】完整性通过（{}档，缺项 {}，未验假设 {}）",
                preflight.tier.as_str(), preflight.missing.len(), unv)
    } else {
        format!("\n【护栏检查】具体问题（勿当已确认）：{}\n（{}档，缺项 {}，未验假设 {}）",
                issues.join("；"), preflight.tier.as_str(), preflight.missing.len(), unv)
    };
    (rewritten, section)
}

pub fn split_plan_parts(plan: &str) -> Vec<String> {
    plan.lines()
        .map(|line| {
            line.trim_start_matches(|c: char| {
                c == '-'
                    || c == '*'
                    || c == '.'
                    || c == '、'
                    || c.is_ascii_digit()
                    || c.is_whitespace()
            })
            .trim()
            .to_string()
        })
        .filter(|s| !s.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse_slot;
    use std::sync::Mutex;

    fn slots(list: &[&str]) -> Vec<Option<Slot>> {
        list.iter().map(|s| parse_slot(s)).collect()
    }

    /// 记录每次调用 (provider, system, user) 的 mock；
    /// 回复由 responder 按 (provider, system) 决定。
    struct MockCaller {
        calls: Mutex<Vec<(String, String, String)>>,
        responder: Box<dyn Fn(&Slot, &str, &str) -> Result<String, String> + Sync>,
    }

    impl MockCaller {
        fn new<F>(responder: F) -> Self
        where
            F: Fn(&Slot, &str, &str) -> Result<String, String> + Sync + 'static,
        {
            Self {
                calls: Mutex::new(Vec::new()),
                responder: Box::new(responder),
            }
        }
    }

    impl AgentCaller for MockCaller {
        fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String> {
            self.calls.lock().unwrap().push((
                slot.provider_id.clone(),
                system.to_string(),
                user.to_string(),
            ));
            (self.responder)(slot, system, user)
        }
        fn call_progress(&self, slot: &Slot, system: &str, user: &str,
            on_event: &(dyn Fn(&str, &str) + Sync)) -> Result<String, String> {
            let text = self.call(slot, system, user)?;
            // 模拟运行时工具环：模型写 GOAL 前真工具已产出
            // 含同一 flag 的输出（门控凭据帧，非模型自述）
            if text.contains("GOAL") {
                let flags: Vec<String> =
                    crate::blackboard::scan_flags(&text).iter()
                        .map(|f| f.strip_suffix("（疑似诱饵）")
                            .unwrap_or(f).to_string()).collect();
                if !flags.is_empty() {
                    on_event("tool-result", &format!(
                        "run_command\t0\t1\t{}\t{}\tchecker rounds=7 {} correct\tcargo test --lib",
                        crate::tool_output_hash(&text), flags.join(","),
                        flags.join(",")));
                }
            }
            Ok(text)
        }
    }

    #[test]
    fn single_mode_calls_main_only_steps_empty() {
        let mock = MockCaller::new(|_, _, user| Ok(format!("完成：{user}")));
        let out = execute_multi(&mock, &slots(&["a / m1"]), "auto", 1800, "写首诗").unwrap();
        assert_eq!(out.mode, MultiMode::Single);
        assert!(out.steps.is_empty(), "single 口径 steps 为空");
        assert_eq!(out.final_text, "完成：写首诗");
        assert_eq!(mock.calls.lock().unwrap().len(), 1);
        // 有副但显式 single 也只跑主
        let out = execute_multi(&mock, &slots(&["a / m1", "b / m2"]), "single", 1800, "t").unwrap();
        assert_eq!(out.mode, MultiMode::Single);
    }


    #[test]
    fn orchestrator_routing_binds_effort_and_meters_by_role() {
        // 0.7.21 分层端到端：锚点 medium 时主路规划/裁决
        // high、副路探索 medium；token 按角色归属进规划账，
        // 路由与计量都上屏事件（不是只在内部算）。
        struct RoutedMock {
            routes: Mutex<Vec<(String, String, String)>>,
        }
        impl AgentCaller for RoutedMock {
            fn call(&self, _: &Slot, _: &str, _: &str)
                -> Result<String, String> {
                Err("应走 call_routed".into())
            }
            fn call_routed(&self, slot: &Slot, system: &str, _: &str,
                on_event: &(dyn Fn(&str, &str) + Sync),
                _: &std::sync::atomic::AtomicBool,
                _: &(dyn Fn() -> String + Sync),
                route: &RouteDecision) -> Result<String, String> {
                self.routes.lock().unwrap().push((
                    slot.provider_id.clone(),
                    route.role.key().to_string(),
                    route.effort_str().to_string()));
                on_event("token-usage", "100");
                if system.contains("只输出子任务列表") {
                    Ok("方向甲\n方向乙".into())
                } else if system.contains("汇总无工具") {
                    Ok("最终结论".into())
                } else {
                    Ok("子方向产出".into())
                }
            }
        }
        let mock = RoutedMock { routes: Mutex::new(Vec::new()) };
        let events: Mutex<Vec<ProgressEvent>> = Mutex::new(Vec::new());
        let out = execute_multi_with_events_budget_feed_resume_effort(
            &mock,
            &slots(&["main / m0", "sub1 / m1", "sub2 / m2"]),
            "split", 1800, "做方案拆分",
            &|ev| events.lock().unwrap().push(ev.clone()),
            1_500_000, None, None,
            Some(ReasoningEffort::Medium)).unwrap();
        assert_eq!(out.final_text, "最终结论");
        let mut routes = mock.routes.lock().unwrap().clone();
        routes.sort();
        assert_eq!(routes, vec![
            ("main".into(), "adjudicate".into(), "high".into()),
            ("main".into(), "plan".into(), "high".into()),
            ("sub1".into(), "explore".into(), "medium".into()),
            ("sub2".into(), "explore".into(), "medium".into()),
        ]);
        let events = events.lock().unwrap();
        assert!(events.iter().any(|e| e.kind == "thinking"
            && e.text.contains("Orchestrator 分层")
            && e.text.contains("规划/纠偏/验证/裁决=high")
            && e.text.contains("探针=low")),
            "开局分层表上屏");
        assert!(events.iter().any(|e| e.kind == "thinking"
            && e.text.contains("思考路由：主智能体·规划中（拆解）")
            && e.text.contains("等级=high")),
            "逐调用路由上屏");
        assert!(events.iter().any(|e| e.kind == "lane-rate"
            && e.role == "plan" && e.effort == "high"
            && e.planning_tokens > 0),
            "lane-rate 带角色/等级/规划账");
        // 规划账=plan100+adjudicate100，占总 400 的 50%
        assert!(events.iter().any(|e| e.phase == "计量"
            && e.text.contains("规划账 200/")
            && e.text.contains("占总输出 50.0%")
            && e.text.contains("plan(orchestrator) 100tok/1次")
            && e.text.contains("explore(worker) 200tok/2次")),
            "终局按角色计量上屏: {:?}",
            events.iter().filter(|e| e.phase == "计量")
                .map(|e| &e.text).collect::<Vec<_>>());
    }

    #[test]
    fn reproduce_mode_single_lane_sequential_checkpoints() {
        // 用户粘贴 WP：三槽位也只跑主路一路，检查点按序认领，
        // 不 bootstrap 编锦标赛、不并行侦察
        let mock = MockCaller::new(|_, system, user| {
            if system.contains("汇总无工具") {
                return Ok("复现完成汇总".into());
            }
            if system.contains("Planner/reason") {
                return Ok("检查点全部对证，无新意图。".into());
            }
            for n in 1..=6 {
                if user.contains(&format!("【当前检查点 C{n}】")) {
                    return Ok(format!(
                        "FACT: 检查点 C{n} 通过 | 证据：观测值={n} 工具输出\n本步完成"));
                }
            }
            Ok("FACT: 占位 | 证据：x=1".into())
        });
        let task = "照这个过程复现：\n第1步 逆校验工具提取参数，得到长度 32\n第2步 三把锁提取隐藏数\n第3步 位流拼装 solution\n最终 flag 是 flag{repro_ok_123}";
        let out = execute_multi(&mock,
            &slots(&["main / m0", "sub1 / m1", "sub2 / m2"]),
            "auto", 1800, task).unwrap();
        assert_eq!(out.mode, MultiMode::Execute);
        let calls = mock.calls.lock().unwrap();
        assert!(calls.iter().all(|(p, _, _)| p == "main"),
            "复现单路只跑主路: {:?}", calls.iter().map(|c| &c.0).collect::<Vec<_>>());
        assert!(calls.iter().all(|(_, s, _)| !s.contains("bootstrap限轮")),
            "不 bootstrap 编锦标赛");
        let order: Vec<usize> = calls.iter()
            .filter_map(|(_, _, u)| (1..=6).find(|n|
                u.contains(&format!("【当前检查点 C{n}】"))))
            .collect();
        assert!(order.len() >= 3 && order.windows(2).all(|w| w[0] < w[1]),
            "检查点严格顺序: {order:?}");
        drop(calls);
        assert!(out.final_text.contains("复现完成汇总")
            || out.steps.iter().any(|s| s.text.contains("检查点")),
            "{}", out.final_text);
    }

    #[test]
    fn discuss_until_converged_transcript_and_roles() {
        // 商讨不按轮数：时长给足 30 分钟，第 2 轮两副都【收敛】
        // 才停（第 1 轮正常发言不算收敛）
        let mock = MockCaller::new(|slot, system, user| {
            if system.contains("综合商讨") {
                Ok("裁决结论".into())
            } else if user.contains("第 2 轮") {
                Ok(format!("【收敛】同意已有结论（{}）", slot.provider_id))
            } else {
                Ok(format!("{}的发言", slot.provider_id))
            }
        });
        let mut seen = Vec::new();
        let out = execute_multi_with_progress(
            &mock,
            &slots(&["main / m0", "sub1 / m1", "sub2 / m2"]),
            "discuss",
            1800,
            "做方案",
            &mut |s| seen.push(format!("{}:{}", s.agent, s.phase)),
        )
        .unwrap();
        assert_eq!(out.mode, MultiMode::Discuss);
        assert_eq!(out.steps.len(), 4);
        assert_eq!(out.final_text, "裁决结论");
        // 真并发：两副独立推进轮次，step-done 到达序不定，
        // 只断言集合（旧串行口径的固定顺序已废弃）
        let mut seen_sorted = seen.clone();
        seen_sorted.sort();
        assert_eq!(
            seen_sorted,
            vec![
                "副智能体 1:商讨第 1 轮（按情况）",
                "副智能体 1:商讨第 2 轮（按情况）",
                "副智能体 2:商讨第 1 轮（按情况）",
                "副智能体 2:商讨第 2 轮（按情况）"
            ]
        );
        let calls = mock.calls.lock().unwrap();
        // 角色分工：副1 提方案、副2 挑刺；提示词带收敛约定
        // 并发下调用序不定：按 provider 找首轮调用断言角色
        let sub1_first = calls.iter().find(|(p, _, u)| p == "sub1" && u.contains("第 1 轮")).unwrap();
        let sub2_first = calls.iter().find(|(p, _, u)| p == "sub2" && u.contains("第 1 轮")).unwrap();
        assert!(sub1_first.1.contains("提出方案"));
        assert!(sub2_first.1.contains("挑刺反驳"));
        assert!(sub1_first.1.contains("【收敛】开头"), "{}", sub1_first.1);
        // 主裁决拿到完整商讨记录 + 停止原因（收敛）
        assert!(calls[4].2.contains("商讨记录"));
        assert!(calls[4].2.contains("sub2的发言"));
        assert!(
            calls[4].2.contains("商讨停止原因：各方已收敛"),
            "{}",
            calls[4].2
        );
    }

    #[test]
    fn discuss_duration_zero_one_round_then_stop() {
        // duration_secs=0：至少商讨 1 轮，首轮结束到时停，
        // 不等收敛、不跑第 2 轮
        let mock = MockCaller::new(|slot, system, _| {
            if system.contains("综合商讨") {
                Ok("裁决".into())
            } else {
                Ok(format!("{}仍有分歧", slot.provider_id))
            }
        });
        let out = execute_multi(
            &mock,
            &slots(&["main / m0", "sub1 / m1", "sub2 / m2"]),
            "discuss",
            0,
            "t",
        )
        .unwrap();
        assert_eq!(out.steps.len(), 2, "只跑 1 轮: {:?}", out.steps);
        let calls = mock.calls.lock().unwrap();
        assert_eq!(calls.len(), 3);
        assert!(
            calls[2]
                .2
                .contains("商讨停止原因：已到设定商讨时长（0 秒）"),
            "{}",
            calls[2].2
        );
    }

    #[test]
    fn discuss_no_hard_cap_stall_and_compaction() {
        // 0.6.4 无硬停：永不收敛但复读无新意 → 停滞收尾
        // （首轮新颖 + 连续 3 轮低新颖 = 4 步 + 停止步），
        // 不再跑满旧 20 轮上限
        let mock = MockCaller::new(|_, system, _| {
            if system.contains("综合商讨") {
                Ok("裁决".into())
            } else {
                Ok("仍有新增分歧".into())
            }
        });
        let out = execute_multi(
            &mock,
            &slots(&["main / m0", "sub1 / m1"]),
            "discuss",
            3600,
            "t",
        )
        .unwrap();
        assert_eq!(out.steps.len(), 5, "{:?}", out.steps.iter().map(|s| &s.phase).collect::<Vec<_>>());
        let stop = out.steps.last().unwrap();
        assert_eq!(stop.phase, "商讨停止");
        assert!(stop.text.contains("停滞"), "{}", stop.text);
        let calls = mock.calls.lock().unwrap();
        assert!(calls.last().unwrap().2.contains("商讨停止原因：发言连续无新意"));
        drop(calls);
        // 单轮发言超记录压缩线：就地压缩继续（不触顶停），
        // 复读停滞后收尾；步数 > 旧口径的 2 步证明续跑过
        let mock = MockCaller::new(|_, system, _| {
            if system.contains("综合商讨") {
                Ok("裁决".into())
            } else {
                Ok("长".repeat(MAX_DISCUSS_TRANSCRIPT_CHARS + 1))
            }
        });
        let out = execute_multi(
            &mock,
            &slots(&["main / m0", "sub1 / m1"]),
            "discuss",
            3600,
            "t",
        )
        .unwrap();
        assert_eq!(out.steps.len(), 5);
        assert_eq!(out.steps[4].phase, "商讨停止");
    }

    #[test]
    fn discuss_adaptive_extension_past_soft_deadline() {
        // 设定时长 1s，每轮发言都有新词且慢：到时自适应
        // 续跑越过软截止，第 4 轮收敛才停（旧口径到时硬停）
        let counter = std::sync::atomic::AtomicUsize::new(0);
        let mock = MockCaller::new(move |_, system, _| {
            if system.contains("综合商讨") {
                Ok("裁决".into())
            } else {
                std::thread::sleep(Duration::from_millis(600));
                let n = counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if n >= 3 {
                    Ok("【收敛】同意".into())
                } else {
                    Ok(format!("alpha{n} bravo{n} charlie{n} delta{n} echo{n} foxtrot{n}"))
                }
            }
        });
        let start = Instant::now();
        let out = execute_multi(
            &mock,
            &slots(&["main / m0", "sub1 / m1"]),
            "discuss",
            1,
            "t",
        )
        .unwrap();
        assert!(start.elapsed() > Duration::from_secs(2),
            "应续跑越过 1s 软截止: {:?}", start.elapsed());
        assert_eq!(out.steps.len(), 4, "{:?}", out.steps);
        let calls = mock.calls.lock().unwrap();
        assert!(calls.last().unwrap().2.contains("自适应续跑"),
            "{}", calls.last().unwrap().2);
    }

    #[test]
    fn execute_three_workers_parallel_and_auto_default() {
        // auto 默认分工执行：主拆 3 份，主+两副三路并行执行
        // （各睡 300ms，总耗时明显小于串行 900ms），主合并。
        let mock = MockCaller::new(|slot, system, user| {
            if system.contains("只规划不解题") {
                assert!(system.contains("至多 3 个") && system.contains("种子黑板编号表"), "{system}");
                Ok("子任务甲\n子任务乙\n子任务丙".into())
            } else if system.contains("按黑板裁决") {
                Ok(format!("合并交付[{user}]"))
            } else {
                assert!(system.contains("并行执行智能体"), "{system}");
                std::thread::sleep(Duration::from_millis(300));
                Ok(format!("{}产出", slot.provider_id))
            }
        });
        let start = Instant::now();
        let out = execute_multi(
            &mock,
            &slots(&["main / m0", "sub1 / m1", "sub2 / m2"]),
            "auto",
            1800,
            "把附件解压并分析",
        )
        .unwrap();
        let elapsed = start.elapsed();
        assert_eq!(out.mode, MultiMode::Execute);
        // B4：拆解 + 2 路并行侦察（与 bootstrap 同期）+
        // 3 路并行执行 + 黑板
        assert_eq!(out.steps.len(), 7, "{:?}", out.steps);
        assert_eq!(out.steps[0].phase, "拆解");
        assert!(out.steps[1..3].iter().all(|s| s.phase == "并行侦察"),
            "副路侦察与主路规划并行，不栅栏空等");
        assert!(out.steps[3..6].iter().all(|s| s.phase == "并行执行"));
        assert_eq!(out.steps[6].phase, "fact-intent");
        // 主智能体自己也领一份并行执行，不只是拆解汇总
        assert_eq!(out.steps[3].agent, "主智能体");
        assert_eq!(out.steps[3].text, "main产出");
        assert!(out.final_text.contains("main产出")
            && out.final_text.contains("sub1产出")
            && out.final_text.contains("sub2产出"));
        // 名义 600ms（侦察与拆解并行 300 + 执行并行 300），
        // 串行口径 1500ms；阈值留负载余量
        assert!(
            elapsed < Duration::from_millis(1000),
            "三智能体应并行执行，实际 {elapsed:?}"
        );
        // 明确商讨才走商讨
        let mock = MockCaller::new(|_, system, _| {
            if system.contains("综合商讨") {
                Ok("裁决".into())
            } else {
                Ok("【收敛】同意".into())
            }
        });
        let out = execute_multi(
            &mock,
            &slots(&["main / m0", "sub1 / m1"]),
            "auto",
            1800,
            "商讨一下这个方案",
        )
        .unwrap();
        assert_eq!(out.mode, MultiMode::Discuss);
    }

    #[test]
    fn cairn_execute_bootstrap_reason_explore_replan_goal() {
        // 全循环 mock：bootstrap 直解写 fact+带引用 intent →
        // explore 认领产 fact → Planner reason 按反馈重规划提
        // 新 intent → explore 认领 → GOAL[F..] 带支撑达成。
        // 任务带人注入 HINT，下一轮被吸收。
        let mock = MockCaller::new(|_, system, user| {
            if system.contains("只规划不解题") {
                assert!(system.contains("分诊") && system.contains("防投毒"));
                Ok("FACT: 入口在 chall.py | 证据：grep 命中 transform\nINTENT[F9]: 还原变换".into())
            } else if system.contains("Planner/reason") {
                assert!(system.contains("F10"), "reason 读全图应看到 explore 新 fact: {system}");
                Ok("INTENT[F10]: 用逆变换解 flag".into())
            } else if system.contains("explore/Executor") {
                if user.contains("用逆变换解 flag") {
                    Ok("FACT: 远端校验 correct | 证据：提交返回 correct，独立复现一致\nGOAL[F9,F10,F11,F12]: flag{cairn}".into())
                } else if user.contains("还原变换") {
                    Ok("FACT: 变换是异或 0x3c | 证据：本地往返验证一致".into())
                } else {
                    Ok("无事".into())
                }
            } else {
                Ok("不应走到合并".into())
            }
        });
        let out = execute_multi(
            &mock,
            &slots(&["main / m0", "sub1 / m1"]),
            "execute",
            1800,
            "解题拿 flag\nHINT: 先看常量表",
        )
        .unwrap();
        assert!(out.final_text.contains("flag{cairn}"), "{} steps={:?}",
            out.final_text,
            out.steps.iter().map(|s| format!("{}:{}:{}", s.agent, s.phase,
                s.text.chars().take(60).collect::<String>())).collect::<Vec<_>>());
        assert!(out.steps.iter().any(|s| s.phase == "reason重规划"),
            "explore 反馈后必须 reason 重规划: {:?}", out.steps.iter().map(|s| &s.phase).collect::<Vec<_>>());
        let board_step = out.steps.iter().find(|s| s.phase == "fact-intent").unwrap();
        assert!(board_step.text.contains("已由"), "Hint 应被吸收: {}", board_step.text);
        assert!(board_step.text.contains("轨迹复盘") && board_step.text.contains("explore"),
            "轨迹应可复盘");
        assert!(board_step.text.contains("支撑 F1"), "GOAL 支撑引用入板");
        assert!(board_step.text.contains("清单·题型"), "preflight 清单首批 fact 入板");
        assert!(out.final_text.contains("护栏检查"), "终检段附交付");
    }

    #[test]
    fn main_agent_periodic_correction_during_explore() {
        // explore 慢跑 800ms，纠偏间隔 200ms：主智能体应
        // 在 explore 未结束时周期读黑板纠偏（旧口径只等无
        // 可认领才 reason，慢路期间主智能体不纠偏）
        let mock = MockCaller::new(|_, system, user| {
            if system.contains("只规划不解题") {
                Ok("FACT: 入口在 chall.py | 证据：ls 命中\nINTENT[F1]: 慢方向深挖".into())
            } else if system.contains("Planner/reason") && user.contains("周期纠偏") {
                Ok("INTENT[F1]: 纠偏补的并行方向".into())
            } else if system.contains("Planner/reason") {
                Ok("无新意图".into())
            } else if system.contains("explore/Executor") {
                if user.contains("慢方向") {
                    std::thread::sleep(Duration::from_millis(800));
                    Ok("FACT: 慢方向产出 | 证据：跑通".into())
                } else {
                    Ok("FACT: 纠偏方向产出 | 证据：跑通".into())
                }
            } else {
                Ok("合并结论".into())
            }
        });
        let out = execute_multi_impl(&mock,
            &slots(&["main / m0", "sub1 / m1"]),
            "execute", 1800, "解题", &|_| {}, 1_500_000,
            Duration::from_millis(200), None, None, None).unwrap();
        assert!(out.steps.iter().any(|s| s.phase == "周期纠偏"),
            "应有周期纠偏步: {:?}", out.steps.iter().map(|s| &s.phase).collect::<Vec<_>>());
        let calls = mock.calls.lock().unwrap();
        assert!(calls.iter().any(|(_, s, u)| s.contains("Planner/reason")
            && u.contains("周期纠偏")), "纠偏调用应带周期纠偏口径");
    }

    #[test]
    fn profile_event_waterfall_emitted() {
        // 阶段剖析终局必须吐 profile 瀑布事件（bootstrap/
        // explore/汇总/栅栏空等入账），且 board 事件是增量摘要
        let mock = MockCaller::new(|_, system, user| {
            if system.contains("bootstrap限轮") {
                Ok("FACT: 入口 | 证据：ls\nINTENT[F1]: 方向甲\nINTENT[F1]: 方向乙".into())
            } else if system.contains("汇总无工具") {
                assert!(user.contains("入口") && user.contains("FACT: 方向产出"), "汇总带 FACT 行: {user}");
                Ok("合并结论".into())
            } else if system.contains("explore/Executor") {
                Ok("FACT: 方向产出 | 证据：跑通".into())
            } else { Ok("无".into()) }
        });
        let events = std::sync::Mutex::new(Vec::new());
        let out = execute_multi_with_events(&mock,
            &slots(&["main / m0", "sub1 / m1", "sub2 / m2"]),
            "execute", 1800, "任务", &|ev| {
                events.lock().unwrap().push((ev.kind.clone(), ev.text.clone()));
            }).unwrap();
        assert!(out.final_text.starts_with("合并结论")
            && out.final_text.contains("护栏检查"), "{}", out.final_text);
        let evs = events.lock().unwrap();
        let profile = evs.iter().find(|(k, _)| k == "profile")
            .expect("必须有 profile 瀑布事件");
        assert!(profile.1.contains("bootstrap拆解") && profile.1.contains("explore并行")
            && profile.1.contains("汇总裁决") && profile.1.contains("栅栏空等"),
            "{}", profile.1);
        assert!(evs.iter().filter(|(k, _)| k == "board")
            .all(|(_, t)| t.contains("黑板更新")), "board 事件应为增量摘要");
    }

    #[test]
    fn split_parallel_parts_and_summary() {
        let mock = MockCaller::new(|slot, system, user| {
            if system.contains("拆成") {
                Ok("1. 方向甲\n2. 方向乙".into())
            } else if system.contains("汇总") {
                Ok(format!("汇总结果[{user}]"))
            } else {
                // 副各睡 300ms：并行总耗时应明显小于串行 600ms
                std::thread::sleep(Duration::from_millis(300));
                Ok(format!("{}完成", slot.provider_id))
            }
        });
        let start = Instant::now();
        let out = execute_multi(
            &mock,
            &slots(&["main / m0", "sub1 / m1", "sub2 / m2"]),
            "split",
            1800,
            "大任务",
        )
        .unwrap();
        let elapsed = start.elapsed();
        assert_eq!(out.mode, MultiMode::Split);
        assert_eq!(out.steps.len(), 3);
        assert_eq!(out.steps[0].phase, "拆解");
        assert_eq!(out.steps[1].text, "sub1完成");
        assert_eq!(out.steps[2].text, "sub2完成");
        assert!(out.final_text.contains("sub1完成") && out.final_text.contains("sub2完成"));
        assert!(
            elapsed < Duration::from_millis(550),
            "副应并行执行，实际 {elapsed:?}"
        );
        // 子方向按序号分配
        let calls = mock.calls.lock().unwrap();
        let sub_users: Vec<&str> = calls
            .iter()
            .filter(|(_, s, _)| s.contains("只完成分给你的子方向"))
            .map(|(_, _, u)| u.as_str())
            .collect();
        assert!(sub_users.iter().any(|u| u.contains("方向甲")));
        assert!(sub_users.iter().any(|u| u.contains("方向乙")));
    }

    #[test]
    fn split_parts_parsing_and_fallback() {
        assert_eq!(
            split_plan_parts("- 甲\n* 乙\n3、丙\n  丁  \n\n"),
            vec!["甲", "乙", "丙", "丁"]
        );
        assert!(split_plan_parts("").is_empty());
        // 拆解只给一个方向、两个副：第二个副回落第一个方向（sidecar 口径）
        let mock = MockCaller::new(|_, system, _| {
            if system.contains("拆成") {
                Ok("唯一方向".into())
            } else if system.contains("汇总") {
                Ok("done".into())
            } else {
                Ok("ok".into())
            }
        });
        execute_multi(
            &mock,
            &slots(&["m / m0", "s1 / m1", "s2 / m2"]),
            "split",
            1800,
            "t",
        )
        .unwrap();
        let calls = mock.calls.lock().unwrap();
        let sub_users: Vec<&str> = calls
            .iter()
            .filter(|(_, s, _)| s.contains("只完成分给你的子方向"))
            .map(|(_, _, u)| u.as_str())
            .collect();
        assert_eq!(sub_users.len(), 2);
        assert!(sub_users.iter().all(|u| u.contains("唯一方向")));
    }

    #[test]
    fn split_extra_parts_merged_and_sub_failure_degrades() {
        // 主拆出 4 个方向、只有 2 位副：多出的并入最后一位，
        // 不静默丢弃；拆解提示词带恰好人数
        let mock = MockCaller::new(|slot, system, _| {
            if system.contains("拆成") {
                assert!(system.contains("恰好 2 个"), "{system}");
                Ok("方向甲\n方向乙\n方向丙\n方向丁".into())
            } else if system.contains("汇总") {
                Ok("汇总".into())
            } else if slot.provider_id == "bad" {
                Err("限流 429".into())
            } else {
                Ok("做完".into())
            }
        });
        let out = execute_multi(
            &mock,
            &slots(&["main / m0", "sub1 / m1", "bad / m2"]),
            "split",
            1800,
            "大任务",
        )
        .unwrap();
        let calls = mock.calls.lock().unwrap();
        let sub_users: Vec<&str> = calls
            .iter()
            .filter(|(_, s, _)| s.contains("只完成分给你的子方向"))
            .map(|(_, _, u)| u.as_str())
            .collect();
        assert!(
            sub_users
                .iter()
                .any(|u| u.contains("方向乙") && u.contains("方向丙") && u.contains("方向丁")),
            "多出方向应并入最后一位副: {sub_users:?}"
        );
        drop(calls);
        // bad 副失败记进步骤，主仍汇总（汇总输入含失败说明）
        assert!(out.steps[2].text.contains("调用失败"), "{:?}", out.steps[2]);
        assert_eq!(out.final_text, "汇总");
        // 全部副失败才报错
        let mock = MockCaller::new(|_, system, _| {
            if system.contains("拆成") {
                Ok("甲\n乙".into())
            } else {
                Err("全挂".into())
            }
        });
        let e = execute_multi(
            &mock,
            &slots(&["main / m0", "s1 / m1", "s2 / m2"]),
            "split",
            1800,
            "t",
        )
        .unwrap_err();
        assert!(e.to_string().contains("副智能体 1"), "{e}");
    }

    #[test]
    fn validation_and_call_error_mapping() {
        let mock = MockCaller::new(|_, _, _| Ok("x".into()));
        let e = execute_multi(&mock, &[None, parse_slot("b / m2")], "auto", 1800, "t").unwrap_err();
        assert_eq!(e, AgentError::NoMainSlot);
        assert_eq!(e.status_code(), 400);
        assert!(e.to_string().contains("主智能体还没选模型"));
        let e = execute_multi(&mock, &slots(&["a / m1"]), "auto", 1800, "").unwrap_err();
        assert_eq!(e, AgentError::EmptyTask);

        // 商讨中单个副失败：降级继续（失败记进步骤、后续轮
        // 跳过坏副、主照常裁决），不整轮丢失
        let mock = MockCaller::new(|slot, _, user| {
            if slot.provider_id == "bad" {
                Err("模型接口 401：key 无效".into())
            } else if slot.provider_id == "sub2" && user.contains("第 2 轮") {
                // 存活副第 2 轮收敛停（坏副不计入收敛分母）
                Ok("【收敛】ok".into())
            } else {
                Ok("ok".into())
            }
        });
        let out = execute_multi(
            &mock,
            &slots(&["main / m0", "bad / m1", "sub2 / m2"]),
            "discuss",
            1800,
            "t",
        )
        .unwrap();
        assert_eq!(out.final_text, "ok");
        assert!(
            out.steps[0].text.contains("调用失败") && out.steps[0].text.contains("401"),
            "{:?}",
            out.steps[0]
        );
        // 坏副只被调一次（第 2 轮跳过），好副两轮都发言
        let calls = mock.calls.lock().unwrap();
        assert_eq!(calls.iter().filter(|(p, _, _)| p == "bad").count(), 1);
        assert_eq!(calls.iter().filter(|(p, _, _)| p == "sub2").count(), 2);
        drop(calls);
        // 全部副都失败才整轮报错，带 agent/phase 定位
        let mock = MockCaller::new(|slot, _, _| {
            if slot.provider_id == "main" {
                Ok("ok".into())
            } else {
                Err("模型接口 401：key 无效".into())
            }
        });
        let e = execute_multi(
            &mock,
            &slots(&["main / m0", "bad / m1", "bad2 / m2"]),
            "discuss",
            1800,
            "t",
        )
        .unwrap_err();
        assert_eq!(e.status_code(), 502);
        assert!(
            e.to_string()
                .contains("副智能体 1（商讨第 1 轮（按情况））"),
            "{e}"
        );
        assert!(e.to_string().contains("401"));

        // 商讨重复模型/超 16 路/空槽位调用前拦截（mock 不该被调）
        let counting = MockCaller::new(|_, _, _| Ok("x".into()));
        let too_many: Vec<Option<Slot>> = (0..17)
            .map(|i| parse_slot(&format!("p{i} / m{i}"))).collect();
        for bad in [
            slots(&["a / m1", "a / m1"]),
            slots(&["a / m1", "b / m2", "a / m1"]),
            too_many,
            slots(&["a / m1", " / m2"]),
            slots(&["a / m1", "b / "]),
        ] {
            let e = execute_multi(&counting, &bad, "discuss", 1800, "t").unwrap_err();
            assert_eq!(e.status_code(), 400, "{bad:?} -> {e}");
            assert!(matches!(e, AgentError::BadSlots(_)), "{e}");
        }
        // 同提供商不同模型放行；空回复是失败不是假成功
        let mock = MockCaller::new(|_, _, _| Ok("  ".into()));
        let e = execute_multi(&mock, &slots(&["a / m1"]), "single", 1800, "t").unwrap_err();
        assert!(e.to_string().contains("空回复"), "{e}");
    }

    #[test]
    fn model_caller_wiring_against_loopback() {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;
        // 一次性回环服务器，验证 ModelCaller 真走 memchain-model 客户端
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut len = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                if let Some(v) = line.to_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap_or(0);
                }
            }
            let mut buf = vec![0u8; len];
            reader.read_exact(&mut buf).unwrap();
            let body = r#"{"choices":[{"message":{"content":"主智能体答复"}}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
            String::from_utf8_lossy(&buf).into_owned()
        });
        let caller = ModelCaller::new(move |slot: &Slot| {
            OpenAiClient::new(&memchain_model::ProviderConfig::new(
                &slot.provider_id,
                &base,
                None,
            ))
        });
        let out = execute_multi(&caller, &slots(&["custom / m1"]), "auto", 1800, "任务X").unwrap();
        assert_eq!(out.final_text, "主智能体答复");
        let request_body = server.join().unwrap();
        assert!(request_body.contains("任务X"), "{request_body}");
        assert!(request_body.contains("\"model\":\"m1\""), "{request_body}");
    }
    #[test]
    fn directory_caller_discuss_against_loopback_and_missing_provider() {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;
        // 多请求回环服务器：按请求体里的 system 关键词回不同文本，
        // duration_secs=0 商讨 1 轮到时停 = 副1 + 副2 + 主裁决共
        // 3 次调用（同一 provider 复用）
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let mut bodies = Vec::new();
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut len = 0usize;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some(v) = line.to_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut buf = vec![0u8; len];
                reader.read_exact(&mut buf).unwrap();
                let req = String::from_utf8_lossy(&buf).into_owned();
                let reply = if req.contains("提出方案") {
                    "方案甲"
                } else if req.contains("挑刺反驳") {
                    "漏洞乙"
                } else {
                    "裁决丙"
                };
                bodies.push(req);
                let body = format!(r#"{{"choices":[{{"message":{{"content":"{reply}"}}}}]}}"#);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(resp.as_bytes()).unwrap();
            }
            bodies
        });
        let caller = DirectoryCaller::new(vec![memchain_model::ProviderConfig::new(
            "custom", &base, None,
        )]);
        let out = execute_multi(
            &caller,
            &slots(&["custom / m0", "custom / m1", "custom / m2"]),
            "discuss",
            0,
            "做方案",
        )
        .unwrap();
        assert_eq!(out.mode, MultiMode::Discuss);
        assert_eq!(out.steps.len(), 2);
        assert_eq!(out.steps[0].text, "方案甲");
        assert_eq!(out.steps[1].text, "漏洞乙");
        assert_eq!(out.final_text, "裁决丙");
        assert_eq!(server.join().unwrap().len(), 3);

        // 目录里没有的提供商 → sidecar「未配置」口径，带 agent/phase 定位
        let caller = DirectoryCaller::new(vec![]);
        let e = execute_multi(&caller, &slots(&["ghost / m0"]), "auto", 1800, "t").unwrap_err();
        assert!(e.to_string().contains("提供商 ghost 未配置"), "{e}");
    }

    #[test]
    fn solving_signals_expanded_and_mode_source() {
        // 0.7.3 实机折潮形态：类型：crypto + 附件路径 zip，
        // 请求 discuss 也必须 100% 执行且 mode 来源可查
        let ebbtide = "折潮 EBBTIDE\n题目类型：crypto\n附件路径：/tmp/ebbtide.zip\n继续";
        let sig = solving_signals(ebbtide);
        for want in ["crypto", "题目类型", "附件路径", "zip"] {
            assert!(sig.contains(&want), "信号应含 {want}: {sig:?}");
        }
        assert!(solving_signals("类型：web 靶机").contains(&"类型："));
        assert!(solving_signals("帮我继续解这道").contains(&"继续解"));
        assert!(solving_signals("把密钥解出来").contains(&"解出"));
        // 续聊裸「继续」= 续解；带历史上下文标记同样判
        assert!(solving_signals("继续").contains(&"续聊继续"));
        let hist = "【历史上下文】上一轮在解 crypto 题\n继续";
        let sig = solving_signals(hist);
        assert!(sig.contains(&"crypto") && sig.contains(&"会话上下文"), "{sig:?}");
        // 纯讨论无解题信号不误判；「继续讨论」仍是真讨论
        assert!(solving_signals("商讨一下这个方案").is_empty());
        assert!(solving_signals("继续讨论这个方案").is_empty());
        assert!(solving_signals("评审一下架构").is_empty());

        // 集成：请求 discuss + 解题信号 → Execute，事件带
        // 请求mode/信号/最终mode；board 事件非空（不再 null）
        let mock = MockCaller::new(|_, system, _| {
            if system.contains("只规划不解题") {
                Ok("FACT: 入口 | 证据：ls 命中\nINTENT[F1]: 还原变换".into())
            } else if system.contains("汇总无工具") {
                Ok("合并结论".into())
            } else {
                Ok("FACT: 变换已还原 | 证据：往返验证一致".into())
            }
        });
        let events = std::sync::Mutex::new(Vec::new());
        let out = execute_multi_with_events(&mock,
            &slots(&["main / m0", "sub1 / m1"]),
            "discuss", 1800, ebbtide, &|ev| {
                events.lock().unwrap()
                    .push((ev.kind.clone(), ev.text.clone(), ev.board.is_some()));
            }).unwrap();
        assert_eq!(out.mode, MultiMode::Execute, "解题 100% 执行");
        let evs = events.lock().unwrap();
        let mode_ev = evs.iter().find(|(_, t, _)| t.starts_with("mode来源"))
            .expect("必须 emit mode 来源");
        assert!(mode_ev.1.contains("请求mode=discuss")
            && mode_ev.1.contains("crypto")
            && mode_ev.1.contains("最终mode=execute"), "{}", mode_ev.1);
        assert!(evs.iter().any(|(k, _, has_board)| k == "board" && *has_board),
            "执行模式黑板事件必须带快照（board 非 null）");
    }

    #[test]
    fn prune_once_hedge_and_repeat_guards() {
        // emit 同文去重：thinking 同文只发一次，step-done 不去重
        let once = OnceEmit::default();
        assert!(once.should_emit("主智能体", "长尾剪枝", "thinking", "已剪枝"));
        assert!(!once.should_emit("主智能体", "长尾剪枝", "thinking", "已剪枝"),
            "同文通知第二次必须截断（357 连发防线）");
        assert!(once.should_emit("主智能体", "长尾剪枝", "thinking", "另一句"));
        assert!(once.should_emit("副智能体 1", "商讨第 1 轮", "step-done", "同文"));
        assert!(once.should_emit("副智能体 1", "商讨第 1 轮", "step-done", "同文"));

        // 剪枝对冲：有进展不剪、无进展超宽限剪、弱进展封顶
        let g = Duration::from_secs(180);
        assert!(!should_prune(g, Duration::from_secs(5), g, None),
            "刚产出关键点不剪");
        assert!(should_prune(g, g, g, None), "无新关键点独跑超宽限剪");
        assert!(!should_prune(Duration::from_secs(60), g, g, None),
            "独跑未超宽限不剪");
        assert!(should_prune(g * 2, Duration::from_secs(5), g, Some(g * 2)),
            "弱进展对冲封顶 2 倍宽限");
        assert!(!should_prune(g, g, Duration::ZERO, None), "宽限 0 禁用剪枝");

        // 同工具同参第 3 次触发一次，异签名独立
        let mut guard = ToolRepeatGuard::default();
        assert_eq!(guard.record("run_command:ls"), None);
        assert_eq!(guard.record("run_command:ls"), None);
        assert_eq!(guard.record("run_command:pwd"), None);
        assert_eq!(guard.record("run_command:ls"), Some(3));
        assert_eq!(guard.record("run_command:ls"), None, "只报一次不刷屏");
        // 全参哈希：同 import 开头不同脚本不误计同参
        let mut g2 = ToolRepeatGuard::default();
        for i in 0..5 {
            assert_eq!(g2.record(&format!(
                "import os,sys; print({i}) # {}", "x".repeat(200))), None);
        }
        // 校验命令豁免：反复跑校验器不触发
        let mut g3 = ToolRepeatGuard::default();
        for _ in 0..5 {
            assert_eq!(g3.record_call(
                "run_command python tide_verify.py flag{x}",
                "run_command tide_verify"), None);
        }

        // 零关键点 streak：连续 2 轮注入，有增长清零
        assert_eq!(zero_keypoint_update(0, 5, 5), (1, false));
        assert_eq!(zero_keypoint_update(1, 5, 5), (0, true));
        assert_eq!(zero_keypoint_update(1, 5, 6), (0, false));
    }

    #[test]
    fn adaptive_lane_cap_by_difficulty() {
        // 简单题双路封顶、中等放宽、难题全路
        assert_eq!(adaptive_lane_cap("继续", &solving_signals("继续"), 5), 2);
        assert_eq!(adaptive_lane_cap("把附件解压并分析",
            &solving_signals("把附件解压并分析"), 3), 3);
        let hard = format!("ctf crypto 逆向解密 flag 附件 a.zip b.py {}",
            "题面细节 ".repeat(300));
        assert_eq!(adaptive_lane_cap(&hard, &solving_signals(&hard), 12), 12,
            "难题多路不砍超级智能体");
        assert_eq!(adaptive_lane_cap("继续", &[], 1), 1, "下限 1 路");

        // 集成：简单 execute 任务 3 槽位只启动 2 路
        let mock = MockCaller::new(|_, system, _| {
            if system.contains("只规划不解题") {
                Ok("FACT: 入口 | 证据：ls\nINTENT[F1]: 方向甲\nINTENT[F1]: 方向乙".into())
            } else if system.contains("汇总无工具") {
                Ok("合并结论".into())
            } else {
                Ok("FACT: 方向产出 | 证据：跑通".into())
            }
        });
        let out = execute_multi(&mock,
            &slots(&["main / m0", "sub1 / m1", "sub2 / m2"]),
            "execute", 1800, "继续").unwrap();
        let mut agents: Vec<&str> = out.steps.iter()
            .filter(|s| s.phase == "并行执行")
            .map(|s| s.agent.as_str()).collect();
        agents.sort();
        agents.dedup();
        assert_eq!(agents.len(), 2, "简单题只启动双路: {agents:?}");
    }
    #[test]
    fn g1_want_replan_only_new_fact() {
        // 无新 fact 不重规划（未验假设不再是触发源，判据里
        // 根本没有假设入参）；有新 fact 才重规划
        assert!(!want_replan(true, 0, 3, 10, 10));
        assert!(want_replan(true, 0, 3, 11, 10));
        assert!(!want_replan(false, 0, 3, 11, 10), "已达成不重规划");
        assert!(!want_replan(true, 3, 3, 11, 10), "额度用完不重规划");
    }
    #[test]
    fn g2_planning_budget_single_ledger() {
        // 小总预算不再被 6000 旧账掐死：下限 2 万
        assert_eq!(planning_budget_for(50_000, None), 20_000);
        assert_eq!(planning_budget_for(1_500_000, None), 300_000);
        assert_eq!(planning_budget_for(0, None), 300_000, "不限按默认口径封顶");
        // env 覆盖进同一本账（不再与 20% 取 min）
        assert_eq!(planning_budget_for(1_500_000, Some(8_000)), 8_000);
        assert_eq!(planning_budget_for(1_500_000, Some(0)), 300_000);
    }
}
