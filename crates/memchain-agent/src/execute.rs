//! 多智能体编排执行（第二阶段）：基于 [`plan_multi`] 的决策口径，
//! 真正驱动模型调用。商讨/分方向/单智能体的提示词与步骤口径
//! 与 sidecar `/api/multi` 逐项一致。
//!
//! 调用层注入式：执行器只依赖 [`AgentCaller`] trait，
//! 生产用 [`ModelCaller`]（memchain-model 客户端），测试用 mock。

use std::fmt;

use std::collections::HashMap;
use std::time::{Duration, Instant};

/// 商讨安全上限：最多轮数（防到时/收敛都不触发时无限烧钱）。
pub const MAX_DISCUSS_ROUNDS: usize = 20;
/// 商讨安全上限：商讨记录字符数上限（触顶停并在步骤里明说）。
pub const MAX_DISCUSS_TRANSCRIPT_CHARS: usize = 120_000;
/// 副智能体收敛约定标记：同意已有结论且无新增分歧时以此开头。
pub const CONVERGED_MARK: &str = "【收敛】";

use memchain_model::{ChatMessage, ChatOptions, ModelError, OpenAiClient, ProviderConfig};

use crate::rate::{estimate_tokens, RateTracker};
use crate::{
    bootstrap_prompt, explore_prompt, plan_multi, reason_prompt, MultiMode, SharedBlackboard,
    Slot, StopSignal,
};

/// 并行路数上限（主+副+超级智能体队员）：12 路验收 + 余量。
pub const MAX_LANES: usize = 16;
/// 早停取消哨兵：caller 被 StopSignal 取消时返回此错误串，
/// 执行层据此把该路记为「已取消」而非失败。
pub const LANE_CANCELLED: &str = "__memchain_lane_cancelled__";
/// intent 认领租约：心跳 15s 续租，90s 无心跳可被再认领。
const CLAIM_LEASE_MS: u64 = 90_000;

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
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
}

impl ProgressEvent {
    fn plain(agent: &str, phase: &str, kind: &str, text: String, elapsed_secs: u64) -> Self {
        ProgressEvent {
            agent: agent.to_string(), phase: phase.to_string(),
            kind: kind.to_string(), text, elapsed_secs,
            model: String::new(), tokens: 0, rate_1s: 0.0, rate_5s: 0.0,
            agg_tokens: 0, agg_rate_1s: 0.0, agg_rate_5s: 0.0, estimated: false,
            done: false, failed: false,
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
}

/// 执行编排。`slots` 首个为主、其余为副（None 忽略）；
/// `mode` 为 auto/discuss/split/single（auto 默认商讨）；
/// `duration_secs` 商讨时长预算（秒）：商讨按情况进行、不按
/// 固定轮数，至少商讨 1 轮，之后每轮结束检查——已用时长
/// >= duration_secs 到时停、存活副全部以【收敛】开头则收敛停，
/// 另有安全上限（[`MAX_DISCUSS_ROUNDS`] 轮 /
/// [`MAX_DISCUSS_TRANSCRIPT_CHARS`] 字符）防无限商讨。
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


/// 一次模型调用的统一包装：lane-start/done 事件、token 计量
/// （caller 流式事件优先；整段无计量事件时按产出字符估算并
/// 标注）、早停取消透传。并行路在各自线程调用，tracker 只
/// 短锁记账，不护调用本身。
#[allow(clippy::too_many_arguments)]
fn call_inner(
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
) -> Result<String, AgentError> {
    emit(agent, phase, "lane-start",
        format!("{agent} · {phase} 开始（{}）", slot.model));
    let lane_started = Instant::now();
    let tokens_before = {
        let mut tr = tracker.lock().unwrap_or_else(|e| e.into_inner());
        tr.begin_call(agent, &slot.model);
        tr.lane_tokens(agent)
    };
    emit_rate(agent, phase, &slot.model, true);
    let lane_events = |kind: &str, text: &str| {
        match kind {
            "token-est" | "token-est-final" | "token-usage" | "token-usage-total" => {
                if let Ok(n) = text.trim().parse::<u64>() {
                    let mut tr = tracker.lock().unwrap_or_else(|e| e.into_inner());
                    match kind {
                        "token-est" => tr.record_est_delta(agent, &slot.model, n),
                        "token-est-final" => tr.record_est_final(agent, &slot.model, n),
                        "token-usage" => tr.record_usage_delta(agent, &slot.model, n),
                        _ => tr.record_usage_total(agent, &slot.model, n),
                    }
                }
                emit_rate(agent, phase, &slot.model, false);
            }
            _ => emit(agent, phase, kind, format!("{agent} · {text}")),
        }
    };
    let never = std::sync::atomic::AtomicBool::new(false);
    let cancel = stop.map(|s| s.flag()).unwrap_or(&never);
    let r = caller
        .call_cancellable(slot, system, user, &lane_events, cancel)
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
    match &r {
        Ok(text) => {
            {
                let mut tr = tracker.lock().unwrap_or_else(|e| e.into_inner());
                if tr.lane_tokens(agent) == tokens_before {
                    // caller 没给 usage 也没流式计量：按字符估算
                    tr.record_est_delta(agent, &slot.model, estimate_tokens(text));
                }
                tr.lane_done(agent, false);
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
            tracker.lock().unwrap_or_else(|e| e.into_inner()).lane_done(agent, true);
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
    let started_all = Instant::now();
    let emit = |agent: &str, phase: &str, kind: &str, text: String| {
        on_event(&ProgressEvent::plain(
            agent, phase, kind, text, started_all.elapsed().as_secs(),
        ));
    };
    // 聚合速率表：各路 token 事件汇入同一 tracker，lane-rate
    // 事件带本路与聚合（=各路之和）快照，面板实时显示。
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
    // auto 按任务选：默认分工并行执行（主拆解、各路并行
    // 带工具干活、主合并），不再默认只商讨；任务明确要求
    // 商讨/讨论/辩论/评审才走商讨。显式 mode 原样尊重。
    let auto_mode;
    let mode = if mode == "auto" {
        let discuss_kw = ["商讨", "讨论", "辩论", "评审", "挑刺", "头脑风暴", "征求意见"];
        auto_mode = if discuss_kw.iter().any(|k| task.contains(k)) {
            "discuss"
        } else {
            "execute"
        };
        auto_mode
    } else { mode };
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
    let (mode, _plan) = plan_multi(slots, mode);

    let call = |slot: &Slot, agent: &str, phase: &str, system: &str, user: &str| {
        call_inner(caller, &tracker, &emit, &emit_rate, slot, agent, phase, system, user, None)
    };
    let call_stop = |slot: &Slot, agent: &str, phase: &str, system: &str, user: &str,
                     stop: &StopSignal| {
        call_inner(caller, &tracker, &emit, &emit_rate, slot, agent, phase, system, user, Some(stop))
    };

    match mode {
        MultiMode::Single => {
            let text = call(
                main,
                "主智能体",
                "直接完成",
                "你是主智能体，直接完成任务。",
                task,
            )?;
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
            let workers: Vec<(&Slot, String)> = std::iter::once((main, "主智能体".to_string()))
                .chain(subs.iter().enumerate().map(|(i, s)| (*s, format!("副智能体 {}", i + 1))))
                .collect();
            // bootstrap 首路直解 + reason 读全图拆 intent：
            // 主先直解写关键 FACT 入板，能解 GOAL[F..] 直接
            // 达成；不能解提 INTENT[F..] 供 explore 认领。
            let plan_text = call(
                main,
                "主智能体",
                "拆解",
                &bootstrap_prompt(task, workers.len()),
                task,
            )?;
            let mut steps = vec![StepResult {
                agent: "主智能体".to_string(),
                phase: "拆解".to_string(),
                text: plan_text.clone(),
            }];
            on_step(&steps[0]);
            let board = SharedBlackboard::new(task);
            // 人注入 Hint：任务文本里的 HINT: 行入板待吸收
            for line in task.lines() {
                let l = line.trim();
                if l.to_ascii_lowercase().starts_with("hint:") || l.starts_with("提示：") {
                    board.ingest(l, "human");
                }
            }
            board.ingest(&plan_text, "bootstrap");
            // bootstrap 直解达成（GOAL 带支撑校验通过）：不再派活
            if let Some((who, goal)) = board.goal() {
                steps.push(StepResult {
                    agent: "黑板".to_string(),
                    phase: "fact-intent".to_string(),
                    text: format!("{}\n{}", board.render(), board.render_trace()),
                });
                return Ok(MultiOutcome {
                    mode,
                    steps,
                    final_text: format!("目标已由 {who} 达成：{goal}\n\n{}", board.render()),
                });
            }
            // bootstrap 没提带引用 intent 时兜底：普通子任务
            // 列表行挂 origin F0 入板（协议行不算子任务）
            let parts: Vec<String> = split_plan_parts(&plan_text)
                .into_iter()
                .filter(|l| {
                    let u = l.to_ascii_uppercase();
                    !u.starts_with("FACT") && !u.starts_with("INTENT")
                        && !u.starts_with("GOAL") && !u.starts_with("HINT")
                        && !l.starts_with("事实") && !l.starts_with("意图")
                })
                .collect();
            if board.claimable() == 0 {
                if parts.is_empty() {
                    board.add_intent(task, vec![0], "bootstrap");
                } else {
                    for part in &parts { board.add_intent(part, vec![0], "bootstrap"); }
                }
            }
            emit("主智能体", "黑板", "board", board.render());
            let stop = StopSignal::new();
            // 认领总上限：初始 intent + 每路至多再跟进 3 轮新
            // intent，防 INTENT 无限增殖烧钱；触顶明示在步骤。
            let claim_cap = std::sync::atomic::AtomicUsize::new(
                board.claimable().max(1) + workers.len() * 3);
            let claims_taken = std::sync::atomic::AtomicUsize::new(0);
            let first_err: std::sync::Mutex<Option<AgentError>> = std::sync::Mutex::new(None);
            let any_ok = std::sync::atomic::AtomicBool::new(false);
            let worker_count = workers.len();
            let mut done: Vec<StepResult> = Vec::new();
            let mut replans = 0usize;
            let mut facts_before_explore = board.fact_count();
            loop {
            let per_worker: Vec<Vec<StepResult>> = std::thread::scope(|scope| {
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
                        let plan_text = &plan_text;
                        scope.spawn(move || {
                            let mut my_steps: Vec<StepResult> = Vec::new();
                            let mut fact_cursor = 0usize;
                            loop {
                                if stop.stopped() { break; }
                                if claims_taken.load(std::sync::atomic::Ordering::SeqCst)
                                    >= claim_cap.load(std::sync::atomic::Ordering::SeqCst) {
                                    break;
                                }
                                let Some(intent_id) = board.claim_next(&agent, now_ms(), CLAIM_LEASE_MS) else {
                                    // 无可认领：还有路在跑就等它产出
                                    // 新 intent/fact；无人认领中=全做完
                                    if board.active_claims(now_ms(), CLAIM_LEASE_MS) == 0 { break; }
                                    std::thread::sleep(Duration::from_millis(25));
                                    continue;
                                };
                                claims_taken.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                                let part = board.intent_text(intent_id)
                                    .unwrap_or_else(|| task.to_string());
                                // 下一轮可见：认领时带上黑板当前
                                // 全貌（含其他路刚追加的 fact）
                                let (new_facts, cursor) = board.facts_since(fact_cursor);
                                fact_cursor = cursor;
                                let fresh = if new_facts.len() > 1 {
                                    format!("\n\n【黑板新事实（其他路刚确认）】\n{}",
                                        new_facts.iter().skip(1)
                                            .map(|f| format!("F{} [{}] {}", f.id, f.source, f.text))
                                            .collect::<Vec<_>>().join("\n"))
                                } else { String::new() };
                                // Hint 人注入：下一轮认领的路吸收
                                // （黑板渲染仍对其他路可见）
                                let hints = board.take_pending_hints(&agent);
                                let user = format!(
                                    "{}\n分工清单（共 {} 份）：\n{plan_text}{fresh}",
                                    explore_prompt(task, intent_id, &part, &board.render(), &hints),
                                    worker_count,
                                );
                                // 心跳线程：调用期间续租，防长调用
                                // 被误判挂掉而被别人重复认领
                                let lane_t0 = Instant::now();
                                let hb_done = std::sync::atomic::AtomicBool::new(false);
                                let result = std::thread::scope(|inner| {
                                    let hb = inner.spawn(|| {
                                        // 100ms 步进检查退出、15s 续租：
                                        // join 不被长睡拖住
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
                                    let r = call_stop(
                                        slot, &agent, "并行执行",
                                        "你是并行执行智能体（explore/Executor），只完成你认领的子任务，给出可合并的具体产出与证据。",
                                        &user, stop,
                                    );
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
                                        board.complete(intent_id, &agent);
                                        emit(&agent, "黑板", "board", board.render());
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
                                        let cancelled = stop.stopped()
                                            || e.to_string().contains(LANE_CANCELLED);
                                        if cancelled {
                                            board.release(intent_id, &agent);
                                            my_steps.push(StepResult {
                                                agent: agent.clone(),
                                                phase: "并行执行".to_string(),
                                                text: format!("（{}，本路已取消早停，未继续烧 token）",
                                                    stop.reason().unwrap_or_else(|| "目标已达成".to_string())),
                                            });
                                            break;
                                        }
                                        // 本路失败释放 intent，其他路
                                        // 可再认领补做（认领上限兜底）
                                        board.release(intent_id, &agent);
                                        my_steps.push(StepResult {
                                            agent: agent.clone(),
                                            phase: "并行执行".to_string(),
                                            text: format!("（本子任务 I{intent_id} 调用失败，已释放认领供其他路补做：{e}）"),
                                        });
                                        let mut fe = first_err.lock().unwrap_or_else(|x| x.into_inner());
                                        if fe.is_none() { *fe = Some(e); }
                                        // 本路模型坏了就退出，不反复抢
                                        // intent 烧调用；其他路继续
                                        break;
                                    }
                                }
                                let _ = wi;
                            }
                            my_steps
                        })
                    })
                    .collect();
                handles
                    .into_iter()
                    .map(|h| h.join().unwrap_or_default())
                    .collect()
            });
            done.extend(per_worker.into_iter().flatten());
            // D-CIPHER 式 Planner 动态反馈：explore 产出新
            // fact 后 reason 读全图重规划（判目标/提新 intent/
            // 淘汰矛盾），有新可认领 intent 再跑一轮 explore；
            // 上限 2 次重规划。无新 fact 不触发，不白烧调用。
            if board.goal().is_none() && !stop.stopped() && replans < 2
                && board.fact_count() > facts_before_explore
            {
                let hints = board.take_pending_hints("主智能体");
                if let Ok(reason_text) = call(
                    main,
                    "主智能体",
                    "reason重规划",
                    &reason_prompt(task, &board.render(), &hints),
                    task,
                ) {
                    board.ingest(&reason_text, "reason");
                    emit("主智能体", "黑板", "board", board.render());
                    let step = StepResult {
                        agent: "主智能体".to_string(),
                        phase: "reason重规划".to_string(),
                        text: reason_text,
                    };
                    on_step(&step);
                    done.push(step);
                    if let Some((who, goal)) = board.goal() {
                        stop.stop(&format!("{who} 命中目标：{goal}"));
                    } else if board.claimable() > 0 {
                        replans += 1;
                        facts_before_explore = board.fact_count();
                        claim_cap.fetch_add(workers.len() * 3,
                            std::sync::atomic::Ordering::SeqCst);
                        continue;
                    }
                }
            }
            break;
            }
            if !any_ok.load(std::sync::atomic::Ordering::SeqCst) {
                if let Some(e) = first_err.into_inner().unwrap_or_else(|x| x.into_inner()) {
                    return Err(e);
                }
            }
            for step in &done { on_step(step); }
            emit("主智能体", "黑板", "board", board.render());
            steps.extend(done.iter().cloned());
            steps.push(StepResult { agent: "黑板".to_string(), phase: "fact-intent".to_string(), text: format!("{}\n{}", board.render(), board.render_trace()) });
            // 命中目标早停：不再花一次合并调用，结论+黑板即交付
            if let Some((who, goal)) = board.goal() {
                return Ok(MultiOutcome {
                    mode,
                    steps,
                    final_text: format!("目标已由 {who} 达成：{goal}\n\n{}", board.render()),
                });
            }
            let joined = done
                .iter()
                .map(|d| format!("【{} 的产出】\n{}", d.agent, d.text))
                .collect::<Vec<_>>()
                .join("\n\n");
            let final_text = call(
                main,
                "主智能体",
                "合并校验",
                "你是主智能体，按黑板裁决：只采纳存活意图与已确认事实，已淘汰意图不得复活，矛盾以实测事实为准；合并各产出给出最终交付，缺失如实说明。",
                &format!("任务：{task}\n\n{}\n分工清单：\n{plan_text}\n\n{joined}", board.render()),
            )?;
            Ok(MultiOutcome {
                mode,
                steps,
                final_text,
            })
        }
        MultiMode::Split => {
            // 主拆解 → 副并行 → 主汇总（sidecar split 口径）
            let plan_text = call(
                main,
                "主智能体",
                "拆解",
                &format!(
                    "你是主智能体，把任务拆成互不重叠的子方向，恰好 {} 个（有 {} 位副智能体并行执行），每行一个，只输出子任务列表，不要多拆也不要少拆。",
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

            // scoped 线程真并行；结果按副序号回收，顺序稳定。
            // 任一副失败：等全部结束，报序号最靠前的失败（确定性优先于竞速）。
            let results: Vec<Result<StepResult, AgentError>> = std::thread::scope(|scope| {
                let handles: Vec<_> = subs
                    .iter()
                    .enumerate()
                    .map(|(i, slot)| {
                        // 主拆出的方向多于副人数时，多出的方向
                        // 并入最后一位副的 assignment 一起做，
                        // 不静默丢弃（汇总会假装全做完了）；
                        // 方向少于副人数时沿用首个方向兜底。
                        let part = if i + 1 == subs.len() && parts.len() > subs.len() {
                            parts[i..].join("\n")
                        } else {
                            parts
                                .get(i)
                                .or_else(|| parts.first())
                                .cloned()
                                .unwrap_or_else(|| task.to_string())
                        };
                        let user = format!("总任务：{task}\n你的子方向：{part}");
                        scope.spawn(move || {
                            let agent = format!("副智能体 {}", i + 1);
                            call(
                                slot,
                                &agent,
                                "分方向推理",
                                "你是副智能体，只完成分给你的子方向，给出具体结果。",
                                &user,
                            )
                            .map(|text| StepResult {
                                agent,
                                phase: "分方向推理".to_string(),
                                text,
                            })
                        })
                    })
                    .collect();
                handles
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
                    .collect()
            });
            // 单个副失败不拖垮整轮：失败如实记进步骤、主汇总
            // 时知道哪块缺了并说明；全部副都失败才整轮报错
            // （已花的主拆解不白费，也不用假结论糊弄）。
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
                        done.push(StepResult {
                            agent: format!("副智能体 {}", i + 1),
                            phase: "分方向推理".to_string(),
                            text: format!("（本子方向调用失败，未产出结果：{e}）"),
                        });
                        if first_err.is_none() {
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
                .map(|d| format!("\n{}", d.text))
                .collect::<Vec<_>>()
                .join("\n\n");
            let final_text = call(
                main,
                "主智能体",
                "汇总",
                "你是主智能体，汇总各子方向结果，给出最终交付，说明取舍理由。",
                &format!("任务：{task}\n\n{joined}"),
            )?;
            Ok(MultiOutcome {
                mode,
                steps,
                final_text,
            })
        }
        MultiMode::Discuss => {
            // 商讨/共同推理：副轮流发言（后发言者看得到已有商讨），
            // 主裁决。商讨按情况进行、不按固定轮数：至少 1 轮，
            // 之后每轮结束按 收敛 → 到时 → 安全上限 顺序检查停。
            let started = Instant::now();
            let mut steps = Vec::new();
            let mut transcript = String::new();
            // 单个副失败（密钥失效/限流）不拖垮整轮商讨：
            // 失败如实记进步骤与商讨记录、后续轮次跳过它
            // （不再对坏配置反复付费重试），其余副继续、主
            // 照常裁决并能看到谁缺席。全部副都失败才报错。
            let mut failed = vec![false; subs.len()];
            let mut first_err: Option<AgentError> = None;
            let mut any_ok = false;
            let mut stop_reason = String::new();
            let mut r = 0usize;
            loop {
                r += 1;
                // 本轮存活副的发言数与其中以【收敛】开头的数
                let mut spoke_ok = 0usize;
                let mut converged = 0usize;
                for (i, slot) in subs.iter().enumerate() {
                    if failed[i] {
                        continue;
                    }
                    let role = if i == 0 {
                        "提出方案，尽量具体可执行"
                    } else {
                        "挑刺反驳，指出漏洞并给修正"
                    };
                    let agent = format!("副智能体 {}", i + 1);
                    let phase = format!("商讨第 {r} 轮（按情况）");
                    let shown = if transcript.is_empty() {
                        "（无）"
                    } else {
                        &transcript
                    };
                    match call(
                        slot,
                        &agent,
                        &phase,
                        &format!(
                            "你是副智能体 {}，与同伴商讨。你的职责：{role}。结论要有依据，不要空话。商讨按情况进行，不按固定轮数：若你同意已有结论且无新增漏洞/分歧，回复必须以【收敛】开头（可简述同意点）；只要还有新增分歧、漏洞或方案，就正常发言、不要以【收敛】开头。",
                            i + 1
                        ),
                        &format!("任务：{task}\n\n已有商讨：\n{shown}\n\n第 {r} 轮，请发言（商讨按情况进行，到设定时长或各方收敛即停）。"),
                    ) {
                        Ok(text) => {
                            any_ok = true;
                            spoke_ok += 1;
                            if text.trim_start().starts_with(CONVERGED_MARK) {
                                converged += 1;
                            }
                            transcript.push_str(&format!("\n{text}\n"));
                            let step = StepResult { agent, phase, text };
                            on_step(&step);
                            steps.push(step);
                        }
                        Err(e) => {
                            failed[i] = true;
                            let text = format!("（本轮调用失败，未发言：{e}）");
                            transcript.push_str(&format!("\n{text}\n"));
                            let step = StepResult { agent, phase, text };
                            on_step(&step);
                            steps.push(step);
                            if first_err.is_none() {
                                first_err = Some(e);
                            }
                        }
                    }
                }
                // 全部副都失败：停（下面整轮报错），不再空转
                if failed.iter().all(|f| *f) {
                    break;
                }
                // (b) 收敛停：本轮存活副全部【收敛】= 无新增分歧
                if spoke_ok > 0 && converged == spoke_ok {
                    stop_reason = "各方已收敛（无新增分歧），提前停止商讨".to_string();
                    break;
                }
                // (a) 到时停：已用时长达到设定商讨时长
                // （duration_secs=0 时首轮结束即停）
                if started.elapsed() >= Duration::from_secs(duration_secs) {
                    stop_reason = format!("已到设定商讨时长（{duration_secs} 秒），停止商讨");
                    break;
                }
                // (c) 安全上限：轮数或商讨记录长度触顶，防无限
                // 烧钱；触顶在步骤里明说，不假装自然收敛
                if r >= MAX_DISCUSS_ROUNDS
                    || transcript.chars().count() >= MAX_DISCUSS_TRANSCRIPT_CHARS
                {
                    stop_reason = format!(
                        "已达安全上限（最多 {MAX_DISCUSS_ROUNDS} 轮 / 商讨记录 {MAX_DISCUSS_TRANSCRIPT_CHARS} 字符），提前停止商讨，防无限商讨"
                    );
                    let step = StepResult {
                        agent: "主智能体".to_string(),
                        phase: "商讨停止".to_string(),
                        text: format!("（{stop_reason}，由主智能体汇总已有商讨。）"),
                    };
                    on_step(&step);
                    steps.push(step);
                    break;
                }
            }
            if !any_ok {
                return Err(first_err.expect("全部副失败必有首个错误"));
            }
            let final_text = call(
                main,
                "主智能体",
                "裁决",
                "你是主智能体，综合商讨给出最终结论，说明采纳与否决的理由。",
                &format!(
                    "任务：{task}\n\n商讨记录：{transcript}\n\n商讨停止原因：{stop_reason}。请汇总给出最终结论。"
                ),
            )?;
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
        assert_eq!(
            seen,
            vec![
                "副智能体 1:商讨第 1 轮（按情况）",
                "副智能体 2:商讨第 1 轮（按情况）",
                "副智能体 1:商讨第 2 轮（按情况）",
                "副智能体 2:商讨第 2 轮（按情况）"
            ]
        );
        let calls = mock.calls.lock().unwrap();
        // 角色分工：副1 提方案、副2 挑刺；提示词带收敛约定
        assert!(calls[0].1.contains("提出方案"));
        assert!(calls[1].1.contains("挑刺反驳"));
        assert!(calls[0].1.contains("【收敛】开头"), "{}", calls[0].1);
        // 第 2 个发言者看得到第 1 个的发言；首轮显示（无）
        assert!(calls[0].2.contains("（无）"));
        assert!(calls[1].2.contains("sub1的发言"));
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
    fn discuss_safety_cap_rounds_and_transcript() {
        // 永不收敛 + 时长给足：20 轮安全上限触顶停，步骤里明说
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
        assert_eq!(out.steps.len(), MAX_DISCUSS_ROUNDS + 1);
        let stop = out.steps.last().unwrap();
        assert_eq!(stop.phase, "商讨停止");
        assert!(stop.text.contains("安全上限"), "{}", stop.text);
        let calls = mock.calls.lock().unwrap();
        assert!(calls
            .last()
            .unwrap()
            .2
            .contains("商讨停止原因：已达安全上限"));
        drop(calls);
        // 单轮发言超记录长度上限：首轮结束即触顶停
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
        assert_eq!(out.steps.len(), 2);
        assert_eq!(out.steps[1].phase, "商讨停止");
    }

    #[test]
    fn execute_three_workers_parallel_and_auto_default() {
        // auto 默认分工执行：主拆 3 份，主+两副三路并行执行
        // （各睡 300ms，总耗时明显小于串行 900ms），主合并。
        let mock = MockCaller::new(|slot, system, user| {
            if system.contains("拆成") {
                assert!(system.contains("恰好 3 个"), "{system}");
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
        assert_eq!(out.steps.len(), 5, "{:?}", out.steps);
        assert_eq!(out.steps[0].phase, "拆解");
        assert!(out.steps[1..4].iter().all(|s| s.phase == "并行执行"));
        assert_eq!(out.steps[4].phase, "fact-intent");
        // 主智能体自己也领一份并行执行，不只是拆解汇总
        assert_eq!(out.steps[1].agent, "主智能体");
        assert_eq!(out.steps[1].text, "main产出");
        assert!(out.final_text.contains("main产出")
            && out.final_text.contains("sub1产出")
            && out.final_text.contains("sub2产出"));
        assert!(
            elapsed < Duration::from_millis(800),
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
            if system.contains("bootstrap 首路") {
                assert!(system.contains("分诊") && system.contains("防投毒"));
                Ok("FACT: 入口在 chall.py | 证据：grep 命中 transform\nINTENT[F1]: 还原变换".into())
            } else if system.contains("Planner/reason") {
                assert!(system.contains("F2"), "reason 读全图应看到 explore 新 fact: {system}");
                Ok("INTENT[F2]: 用逆变换解 flag".into())
            } else if system.contains("explore/Executor") {
                if user.contains("用逆变换解 flag") {
                    Ok("FACT: 远端校验 correct | 证据：提交返回 correct\nGOAL[F2]: flag{cairn}".into())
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
        assert!(out.final_text.contains("flag{cairn}"), "{}", out.final_text);
        assert!(out.steps.iter().any(|s| s.phase == "reason重规划"),
            "explore 反馈后必须 reason 重规划: {:?}", out.steps.iter().map(|s| &s.phase).collect::<Vec<_>>());
        let board_step = out.steps.iter().find(|s| s.phase == "fact-intent").unwrap();
        assert!(board_step.text.contains("已由"), "Hint 应被吸收: {}", board_step.text);
        assert!(board_step.text.contains("轨迹复盘") && board_step.text.contains("explore"),
            "轨迹应可复盘");
        assert!(board_step.text.contains("支撑 F2"), "GOAL 支撑引用入板");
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
}
