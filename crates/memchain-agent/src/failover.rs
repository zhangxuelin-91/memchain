//! 模型替补（failover）：每路一条替补链（主选 + 按序替补），
//! 主模型掉线自动切替补不中断当前轮，恢复后冷却+滞回再换回。
//! 三运行时同语义镜像：本文件（Rust 多智能体）、
//! sidecar/failover.mjs（超级多路）、app/src/lib/freeModels.ts
//! （单聊+配置+健康账本）。改语义三处同改。
//!
//! 状态由前端持久化、随请求传入、结果回传（前端为真源）：
//! laneState={active,cooldownUntil,probeOk,primaryFails,switches}，
//! health[slot]={ok,fail,streak,latencyEmaMs,lastCategory,
//! categories,lastOkAt,lastFailAt,cooldownUntil,lastError}。
//! 换回滞回：冷却期满先试探主选，连续成功 PROBE_OK_N 次才
//! 正式换回；试探失败回替补且冷却翻倍（60s→…→600s），不抖。
//! 工具已执行后失败照样切替补（G5，诊断 20261229 三路全因
//! 「工具已执行未切换」整轮报废）：只读/幂等工具直接切；
//! 写/执行类工具带「已执行清单」注入替补续跑 prompt，明令
//! 不重跑、先只读核对现状再继续——防副作用靠清单+核对，
//! 不靠整路陪葬。纯文本流式出字后失败可切换（整段文本
//! 返回口径，无拼接，黑板只 ingest 成功返回的文本）。
//! 全链都挂：错误逐个列明每个 slot 的失败类别，不假装成功。

use crate::execute::{AgentCaller, LANE_CANCELLED};
use crate::orchestrator::RouteDecision;
use crate::Slot;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

pub const PROBE_OK_N: u32 = 2;
pub const COOLDOWN_BASE_MS: u64 = 60_000;
pub const COOLDOWN_CAP_MS: u64 = 600_000;
pub const MAX_SUBSTITUTES: usize = 6;
/// Retry-After 尊重上限：厂商说等多久就等多久，封顶 1 小时防假头锁死。
pub const RETRY_AFTER_CAP_MS: u64 = 3_600_000;

/// 从错误文本解析 Retry-After（core 把响应头拼进错误串
/// 「（Retry-After: 120s）」；也认 retry_after_ms / retry-after: 120）。
/// 无/畸形返回 0。限流冷却取 max(退避, Retry-After)，不提前撞限流。
pub fn parse_retry_after_ms(message: &str) -> u64 {
    let lower = message.to_lowercase();
    for marker in ["retry-after", "retry_after", "retry after"] {
        let Some(i) = lower.find(marker) else { continue };
        let rest = &lower[i + marker.len()..];
        let rest = rest.strip_prefix("-ms").or_else(|| rest.strip_prefix("_ms"))
            .unwrap_or(rest);
        let is_ms = rest.len() != lower[i + marker.len()..].len();
        let rest = rest.trim_start();
        let Some(rest) = rest.strip_prefix(':').or_else(|| rest.strip_prefix('='))
        else { continue };
        let rest = rest.trim_start();
        let num: String = rest.chars()
            .take_while(|c| c.is_ascii_digit() || *c == '.').collect();
        let Ok(n) = num.parse::<f64>() else { continue };
        if !n.is_finite() || n <= 0.0 { continue; }
        let unit_ms = is_ms || rest[num.len()..].trim_start().starts_with("ms");
        let ms = if unit_ms { n } else { n * 1000.0 };
        return (ms.round() as u64).min(RETRY_AFTER_CAP_MS);
    }
    0
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn slot_key(slot: &Slot) -> String {
    format!("{} / {}", slot.provider_id, slot.model)
}

/// 错误分类：core 错误串含「模型接口 429：」等状态码，优先解析，
/// 关键词兜底。类别名与 JS/TS 镜像一致。
pub fn classify_error(message: &str) -> &'static str {
    if message == LANE_CANCELLED {
        return "aborted";
    }
    let status = extract_status(message);
    match status {
        Some(429) => return "rate_limit",
        Some(401) | Some(403) => return "auth",
        Some(402) => return "quota",
        Some(404) => return "not_found",
        Some(408) | Some(504) => return "timeout",
        Some(s) if s >= 500 => return "server",
        Some(400) | Some(422) => return "bad_request",
        _ => {}
    }
    let m = message.to_lowercase();
    if m.contains("限流") || m.contains("rate limit") || m.contains("rate_limit")
        || m.contains("too many requests") || m.contains(" 429") {
        "rate_limit"
    } else if m.contains("空回复") || m.contains("没有返回内容")
        || m.contains("no content") {
        "empty"
    } else if m.contains("超时") || m.contains("timed out")
        || m.contains("timeout") || m.contains("etimedout") {
        "timeout"
    } else if m.contains("连接失败") || m.contains("连接中断")
        || m.contains("fetch failed") || m.contains("econn")
        || m.contains("enotfound") || m.contains("network")
        || m.contains("socket") || m.contains("dns") {
        "network"
    } else if m.contains("未配置") || m.contains("没有可用密钥")
        || m.contains("无密钥") || m.contains("未添加") {
        "config"
    } else if m.contains("密钥") || m.contains("unauthorized")
        || m.contains("invalid api key") {
        "auth"
    } else if m.contains("额度") || m.contains("余额")
        || m.contains("insufficient") || m.contains("quota") {
        "quota"
    } else if m.contains("已停止") || m.contains("aborted")
        || m.contains("cancelled") {
        "aborted"
    } else {
        "unknown"
    }
}

fn extract_status(message: &str) -> Option<u16> {
    // 「模型接口 429：」「接口 500」「HTTP 503」形态
    for marker in ["模型接口 ", "接口 ", "HTTP "] {
        if let Some(i) = message.find(marker) {
            let rest = &message[i + marker.len()..];
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if digits.len() == 3 {
                if let Ok(n) = digits.parse() {
                    return Some(n);
                }
            }
        }
    }
    None
}

/// 值得切替补的类别：参数问题切了也白切、主动停止不切、未知不乱切。
pub fn failover_worthy(category: &str) -> bool {
    matches!(
        category,
        "rate_limit" | "auth" | "quota" | "not_found" | "timeout" | "server" | "network"
            | "config" | "empty"
    )
}

pub fn category_label(category: &str) -> &'static str {
    match category {
        "rate_limit" => "限流",
        "auth" => "密钥/权限",
        "quota" => "额度不足",
        "not_found" => "模型不存在",
        "timeout" => "超时",
        "server" => "服务端故障",
        "network" => "连接失败",
        "config" => "未配置",
        "empty" => "空回复",
        "bad_request" => "请求参数问题",
        "aborted" => "已停止",
        _ => "未知错误",
    }
}

/// 能力档位粗分（名字启发式，只用于「降级」标注，不参与选路）。
pub fn capability_tier(slot: &str) -> u8 {
    let m = slot.to_lowercase();
    let small = ["mini", "flash", "lite", "nano", "small", "tiny", ":free", "free"]
        .iter()
        .any(|k| m.contains(k))
        || ["-1b", "-2b", "-3b", "-4b", "-7b", "-8b", "/7b", "/8b"]
            .iter().any(|k| m.contains(k));
    if small {
        return 1;
    }
    let big = ["max", "ultra", "opus", "reasoner", "pro", "o1", "o3", "o4"]
        .iter()
        .any(|k| m.contains(k));
    if big {
        return 3;
    }
    2
}

pub fn is_degraded(primary: &str, active: &str) -> bool {
    active != primary && capability_tier(active) < capability_tier(primary)
}

#[derive(Debug, Clone, Default)]
pub struct ModelHealth {
    pub ok: u64,
    pub fail: u64,
    pub streak: u64,
    pub latency_ema_ms: u64,
    pub last_category: String,
    pub categories: HashMap<String, u64>,
    pub last_ok_at: u64,
    pub last_fail_at: u64,
    pub cooldown_until: u64,
    pub last_error: String,
}

/// 健康分 0..100：成功率为主，延迟与连续失败扣分，冷却中压到 ≤20。
pub fn health_score(h: Option<&ModelHealth>, now: u64) -> u32 {
    let Some(h) = h else { return 60 };
    if h.ok + h.fail == 0 {
        return 60;
    }
    let mut score = (h.ok as f64 / (h.ok + h.fail) as f64 * 100.0).round() as i64;
    if h.latency_ema_ms > 60_000 {
        score -= 20;
    } else if h.latency_ema_ms > 20_000 {
        score -= 10;
    }
    score -= (h.streak * 5).min(20) as i64;
    if h.cooldown_until > now {
        score = score.min(20);
    }
    score.clamp(0, 100) as u32
}

#[derive(Debug, Clone)]
pub struct LaneState {
    pub active: String,
    pub cooldown_until: u64,
    pub probe_ok: u32,
    pub primary_fails: u32,
    pub switches: u64,
}

impl LaneState {
    pub fn blank(primary: &str) -> Self {
        LaneState {
            active: primary.to_string(),
            cooldown_until: 0,
            probe_ok: 0,
            primary_fails: 0,
            switches: 0,
        }
    }
    /// 外部传入状态逐项钳制（前端持久化回传，不可信）。
    pub fn sanitized(mut self, chain: &[String]) -> Self {
        if !chain.iter().any(|c| c == &self.active) {
            self.active = chain[0].clone();
        }
        self.probe_ok = self.probe_ok.min(PROBE_OK_N);
        self.primary_fails = self.primary_fails.min(10);
        if self.active == chain[0] {
            self.cooldown_until = 0;
            self.probe_ok = 0;
        }
        self
    }
}

/// 本轮尝试顺序：正常主选在前；替补中冷却未满走 active 在前、
/// 主选垫底（全替补挂时最后手段真试）；冷却已满主选试探在前。
pub fn attempt_order(
    chain: &[String],
    st: &LaneState,
    now: u64,
    health: Option<&HashMap<String, ModelHealth>>,
) -> (Vec<String>, bool) {
    let primary = &chain[0];
    // 健康度排序：替补里健康冷却中的排到温暖替补之后（仍保留
    // 作最后手段真试）；主选位置不变（试探/垫底口径不被健康账改）
    let warm_first = |slots: Vec<String>| -> Vec<String> {
        let Some(health) = health else { return slots };
        let cooling = |x: &String| {
            health.get(x).map(|h| h.cooldown_until > now).unwrap_or(false)
        };
        let warm: Vec<String> = slots.iter().filter(|x| !cooling(x)).cloned().collect();
        if warm.is_empty() {
            slots
        } else {
            let mut out = warm;
            out.extend(slots.into_iter().filter(|x| cooling(x)));
            out
        }
    };
    if &st.active == primary || !chain.contains(&st.active) {
        let mut order = vec![primary.clone()];
        order.extend(warm_first(chain[1..].to_vec()));
        return (order, false);
    }
    let idx = chain.iter().position(|c| c == &st.active).unwrap();
    let mut rest: Vec<String> = chain[idx + 1..].to_vec();
    rest.extend_from_slice(&chain[1..idx]);
    let mut subs = vec![st.active.clone()];
    subs.extend(rest);
    if now < st.cooldown_until {
        let mut order = warm_first(subs);
        order.push(primary.clone());
        (order, false)
    } else {
        let mut order = vec![primary.clone()];
        order.extend(warm_first(subs));
        (order, true)
    }
}

fn cooldown_for(fails: u32) -> u64 {
    COOLDOWN_BASE_MS
        .saturating_mul(1u64 << fails.saturating_sub(1).min(4))
        .min(COOLDOWN_CAP_MS)
}

/// 全部路的替补账本：链（按主选 slot 键）+ 每路状态 + 健康账。
/// 同一主选模型配多路时共享一条链/状态（前端同主选只配一份）。
#[derive(Default)]
pub struct FailoverBook {
    pub chains: HashMap<String, Vec<Slot>>,
    pub states: HashMap<String, LaneState>,
    pub health: HashMap<String, ModelHealth>,
}

impl FailoverBook {
    fn record(&mut self, slot: &str, ok: bool, ms: u64, category: &str, error: &str, now: u64, retry_after_ms: u64) {
        let h = self.health.entry(slot.to_string()).or_default();
        if ms > 0 {
            h.latency_ema_ms = if h.latency_ema_ms > 0 {
                (h.latency_ema_ms as f64 * 0.7 + ms as f64 * 0.3).round() as u64
            } else {
                ms
            };
        }
        if ok {
            h.ok += 1;
            h.streak = 0;
            h.last_ok_at = now;
            h.cooldown_until = 0;
            h.last_error.clear();
            h.last_category.clear();
        } else {
            h.fail += 1;
            h.streak += 1;
            h.last_fail_at = now;
            h.last_category = category.to_string();
            *h.categories.entry(category.to_string()).or_insert(0) += 1;
            h.last_error = error.chars().take(160).collect();
            h.cooldown_until = now
                + (15_000u64 << (h.streak - 1).min(4)).min(300_000)
                    .max(retry_after_ms.min(RETRY_AFTER_CAP_MS));
        }
    }
}

/// 工具副作用等级（G5）：只读/幂等可放心切替补重跑；
/// 写/执行类切替补必须带已执行清单续跑、禁止重跑。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolEffect {
    ReadOnly,
    SideEffect,
}

/// 按工具名+参数摘要判副作用。只读名单与 core 工具风险分级
/// 同口径（routes tool_step_info「只读」：list_dir/read_file/
/// read_image/recon_file/env_check）；http_request 仅显式
/// GET/HEAD 算只读（POST 可能提交/改状态）；未知工具保守按
/// 写类（带清单续跑，不整路陪葬）。
pub fn tool_effect(name: &str, arg_summary: &str) -> ToolEffect {
    match name {
        "list_dir" | "read_file" | "read_image" | "recon_file" | "env_check" => {
            ToolEffect::ReadOnly
        }
        "http_request" => {
            let a = arg_summary.to_ascii_uppercase();
            if a.contains("\"GET\"") || a.contains("\"HEAD\"")
                || a.contains("METHOD=GET") || a.contains("METHOD: GET")
            {
                ToolEffect::ReadOnly
            } else {
                ToolEffect::SideEffect
            }
        }
        _ => ToolEffect::SideEffect,
    }
}

/// 一次已启动工具的账（替补续跑清单条目）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecutedTool {
    pub name: String,
    /// 参数摘要（tool-start 事件自带 90 字截断，不含全文）。
    pub arg_summary: String,
    pub effect: ToolEffect,
    /// 是否已见 tool-done/tool-result 收尾；未收尾=结果未知
    /// （可能已落盘可能没跑完），替补须先核对再决定。
    pub finished: bool,
    pub is_error: bool,
}

/// 已执行工具账本：从 tool-start/tool-done/tool-result 事件
/// 记账（事件文本口径见 core routes：tool-start=
/// 「调用工具 {名} [sig:…] {参数摘要}」，tool-done=
/// 「工具 {名} 完成（{s}s）{摘要}」，tool-result=
/// 「{名}\t{出错0/1}\t…」）。同名多次调用按启动序逐条对账。
#[derive(Debug, Default, Clone)]
pub struct ToolLedger {
    pub entries: Vec<ExecutedTool>,
}

/// 清单注入上限：超出只报计数（防 prompt 灌爆），写类优先保留。
pub const LEDGER_PROMPT_CAP: usize = 40;

impl ToolLedger {
    pub fn note_event(&mut self, kind: &str, text: &str) {
        match kind {
            "tool-start" => {
                let (name, arg) = parse_tool_start(text);
                let effect = tool_effect(&name, &arg);
                self.entries.push(ExecutedTool {
                    name,
                    arg_summary: arg.chars().take(120).collect(),
                    effect,
                    finished: false,
                    is_error: false,
                });
            }
            "tool-done" | "tool-error" => {
                let name = text
                    .strip_prefix("工具 ")
                    .and_then(|r| r.split_whitespace().next())
                    .unwrap_or("")
                    .to_string();
                self.finish(&name, kind == "tool-error");
            }
            "tool-result" => {
                let mut f = text.split('\t');
                let name = f.next().unwrap_or("").to_string();
                let is_error = f.next() == Some("1");
                // tool-result 无对应 tool-start（预扫描帧）也入账，
                // 保守按写类，清单不漏
                if !self.finish(&name, is_error) && !name.is_empty() {
                    self.entries.push(ExecutedTool {
                        effect: tool_effect(&name, ""),
                        name,
                        arg_summary: String::new(),
                        finished: true,
                        is_error,
                    });
                }
            }
            _ => {}
        }
    }
    fn finish(&mut self, name: &str, is_error: bool) -> bool {
        if let Some(e) = self
            .entries
            .iter_mut()
            .find(|e| !e.finished && (name.is_empty() || e.name == name))
        {
            e.finished = true;
            e.is_error = is_error;
            true
        } else {
            false
        }
    }
    pub fn has_side_effect(&self) -> bool {
        self.entries.iter().any(|e| e.effect == ToolEffect::SideEffect)
    }
    /// 替补续跑注入块：无工具返回空串（干净切换）；只有只读
    /// 工具给一行说明（可重跑/有去重缓存）；含写类给完整
    /// 已执行清单+禁重跑+先核对指令。未收尾条目标「结果未知」。
    pub fn continuation_block(&self) -> String {
        if self.entries.is_empty() {
            return String::new();
        }
        if !self.has_side_effect() {
            return format!(
                "\n\n【替补续跑】上一模型故障前只跑过 {} 次只读工具（无副作用），可放心继续，需要时重读即可（只读有去重缓存）。",
                self.entries.len()
            );
        }
        let mut s = String::from(
            "\n\n【替补续跑·已执行工具清单】上一模型故障前已执行下列工具，其中写/执行类可能已产生副作用（文件已写入/命令已跑/已解压/已部署）：\n",
        );
        // 写类优先展示，只读只报计数
        let writes: Vec<&ExecutedTool> = self
            .entries
            .iter()
            .filter(|e| e.effect == ToolEffect::SideEffect)
            .collect();
        let reads = self.entries.len() - writes.len();
        for e in writes.iter().take(LEDGER_PROMPT_CAP) {
            s.push_str(&format!(
                "- [写] {} {}{}\n",
                e.name,
                e.arg_summary,
                if !e.finished {
                    "（未见收尾，结果未知）"
                } else if e.is_error {
                    "（已收尾：出错）"
                } else {
                    "（已收尾：完成）"
                }
            ));
        }
        if writes.len() > LEDGER_PROMPT_CAP {
            s.push_str(&format!(
                "- …另有 {} 次写类调用未列出（清单截断）\n",
                writes.len() - LEDGER_PROMPT_CAP
            ));
        }
        if reads > 0 {
            s.push_str(&format!("- 另有 {reads} 次只读调用（无副作用，可重跑）\n"));
        }
        s.push_str(
            "续跑纪律：禁止重跑清单内写/执行类工具（同路径 write_file、同命令 run_command、同包 extract_archive/env_install 都不许再来一遍）；先用只读工具核对现状（文件在不在/内容对不对/命令产物在不在），确认已落盘就沿用其结果继续往下做，未落盘或结果未知且核对后确需补做，才补做那一步并说明。黑板已有事实照常引用，不从头再来。",
        );
        s
    }
}

/// 解析 tool-start 文本「调用工具 {名} [sig:…] {参数摘要}」；
/// 解析不出名时整段作摘要、名为空（tool_effect 保守判写类）。
fn parse_tool_start(text: &str) -> (String, String) {
    let rest = text.strip_prefix("调用工具 ").unwrap_or(text).trim();
    let mut parts = rest.splitn(2, char::is_whitespace);
    let name = parts.next().unwrap_or("").to_string();
    let tail = parts.next().unwrap_or("").trim();
    let arg = match tail.strip_prefix("[sig:") {
        Some(r) => r.split_once(']').map(|(_, a)| a.trim()).unwrap_or(""),
        None => tail,
    };
    (name, arg.to_string())
}

/// 替补包装 caller：编排层照常按主选 slot 调用，本层内部按链
/// 尝试、记健康账、发 lane-failover 进度事件（经 on_event 透传，
/// execute 层标路名上屏）。无链的主选直通原 caller。
pub struct FailoverCaller<C> {
    inner: C,
    pub book: Mutex<FailoverBook>,
}

impl<C> FailoverCaller<C> {
    pub fn new(inner: C, book: FailoverBook) -> Self {
        FailoverCaller {
            inner,
            book: Mutex::new(book),
        }
    }
    pub fn inner(&self) -> &C { &self.inner }
    fn lock(&self) -> std::sync::MutexGuard<'_, FailoverBook> {
        self.book.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl<C: AgentCaller> AgentCaller for FailoverCaller<C> {
    fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String> {
        self.call_cancellable(slot, system, user, &|_, _| {}, &Default::default())
    }

    fn call_cancellable(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<String, String> {
        self.call_cancellable_inbox(slot, system, user, on_event, cancel,
            &|| String::new())
    }

    fn call_cancellable_inbox(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
        cancel: &std::sync::atomic::AtomicBool,
        inbox: &(dyn Fn() -> String + Sync),
    ) -> Result<String, String> {
        self.call_chain(slot, system, user, on_event, cancel, inbox, None)
    }

    fn call_routed(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
        cancel: &std::sync::atomic::AtomicBool,
        inbox: &(dyn Fn() -> String + Sync),
        route: &RouteDecision,
    ) -> Result<String, String> {
        // 替补切换不丢思考路由：主选与替补同角色同等级跑
        self.call_chain(slot, system, user, on_event, cancel, inbox,
            Some(route))
    }
}

impl<C: AgentCaller> FailoverCaller<C> {
    #[allow(clippy::too_many_arguments)]
    fn call_chain(
        &self,
        slot: &Slot,
        system: &str,
        user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
        cancel: &std::sync::atomic::AtomicBool,
        inbox: &(dyn Fn() -> String + Sync),
        route: Option<&RouteDecision>,
    ) -> Result<String, String> {
        let primary = slot_key(slot);
        let chain: Vec<Slot> = {
            let book = self.lock();
            match book.chains.get(&primary) {
                Some(c) if c.len() > 1 => c.clone(),
                _ => return match route {
                    Some(r) => self.inner.call_routed(slot, system, user,
                        on_event, cancel, inbox, r),
                    None => self.inner.call_cancellable_inbox(slot, system,
                        user, on_event, cancel, inbox),
                },
            }
        };
        let chain_keys: Vec<String> = chain.iter().map(slot_key).collect();
        let (order_keys, probing) = {
            let mut book = self.lock();
            let st = book
                .states
                .entry(primary.clone())
                .or_insert_with(|| LaneState::blank(&primary))
                .clone()
                .sanitized(&chain_keys);
            book.states.insert(primary.clone(), st.clone());
            attempt_order(&chain_keys, &st, now_ms(), Some(&book.health))
        };
        if probing {
            let probe_ok = self.lock().states[&primary].probe_ok;
            on_event(
                "lane-failover",
                &format!(
                    "主模型 {primary} 冷却期满，试探恢复（需连续成功 {PROBE_OK_N} 次才换回，当前 {probe_ok}/{PROBE_OK_N}）"
                ),
            );
        }
        let mut failures: Vec<String> = Vec::new();
        // G5：跨尝试累计已执行工具账，替补带清单续跑不重跑
        let ledger = Mutex::new(ToolLedger::default());
        for (i, key) in order_keys.iter().enumerate() {
            // 速率表实际模型标注：替补运行时明示（含降级）
            on_event("lane-model", &format!("{key}{}",
                if key != &primary {
                    if is_degraded(&primary, key) { "（替补中·降级）" } else { "（替补中）" }
                } else { "" }));
            let attempt_slot = &chain[chain_keys.iter().position(|k| k == key).unwrap()];
            let wrapped = |kind: &str, text: &str| {
                if matches!(kind, "tool-start" | "tool-done" | "tool-error" | "tool-result") {
                    ledger
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .note_event(kind, text);
                }
                on_event(kind, text);
            };
            // 首试原样；替补试带已执行清单续跑（只读一行说明、
            // 写类完整清单+禁重跑），不整路陪葬也不盲目重跑
            let attempt_user;
            let attempt_user_ref: &str = if i == 0 {
                user
            } else {
                attempt_user = format!(
                    "{user}{}",
                    ledger
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .continuation_block()
                );
                &attempt_user
            };
            let t0 = Instant::now();
            let result = match route {
                Some(r) => self.inner.call_routed(attempt_slot, system,
                    attempt_user_ref, &wrapped, cancel, inbox, r),
                None => self.inner.call_cancellable_inbox(attempt_slot,
                    system, attempt_user_ref, &wrapped, cancel, inbox),
            }
                .and_then(|text| {
                    if text.trim().is_empty() {
                        Err("模型返回空回复".to_string())
                    } else {
                        Ok(text)
                    }
                });
            let ms = t0.elapsed().as_millis() as u64;
            let now = now_ms();
            match result {
                Ok(text) => {
                    let mut book = self.lock();
                    book.record(key, true, ms, "", "", now, 0);
                    let st = book.states.get_mut(&primary).unwrap();
                    if key == &primary {
                        if st.active != primary {
                            st.probe_ok += 1;
                            st.cooldown_until = 0;
                            if st.probe_ok >= PROBE_OK_N {
                                st.active = primary.clone();
                                st.probe_ok = 0;
                                st.primary_fails = 0;
                                st.switches += 1;
                                on_event(
                                    "lane-failover",
                                    &format!("主模型 {primary} 已恢复（连续成功 {PROBE_OK_N} 次），换回主模型"),
                                );
                            } else {
                                on_event(
                                    "lane-failover",
                                    &format!("主模型 {primary} 试探成功 {}/{PROBE_OK_N}，本轮用主模型，暂不正式换回", st.probe_ok),
                                );
                            }
                        } else {
                            st.primary_fails = 0;
                            st.probe_ok = 0;
                        }
                    } else if st.active != *key {
                        st.active = key.clone();
                        st.switches += 1;
                        on_event(
                            "lane-failover",
                            &format!(
                                "已切换替补模型 {key}{}，后续轮次继续用替补，主模型恢复后自动换回",
                                if is_degraded(&primary, key) {
                                    "（能力弱于主模型，降级运行）"
                                } else {
                                    ""
                                }
                            ),
                        );
                    }
                    return Ok(text);
                }
                Err(e) => {
                    let category = classify_error(&e);
                    let retry_after_ms = parse_retry_after_ms(&e);
                    // 停止/参数问题不是模型故障：不记健康账、不罚
                    // 主选冷却，试探中停止不清已攒的 probe_ok
                    let penalize = category != "aborted"
                        && category != "bad_request";
                    let mut book = self.lock();
                    if penalize {
                        book.record(key, false, ms, category, &e, now, retry_after_ms);
                    }
                    failures.push(format!("{key}（{}）", category_label(category)));
                    if key == &primary && penalize && failover_worthy(category) {
                        let st = book.states.get_mut(&primary).unwrap();
                        st.primary_fails += 1;
                        st.probe_ok = 0;
                        let cool = cooldown_for(st.primary_fails)
                            .max(retry_after_ms);
                        st.cooldown_until = now + cool;
                        if st.active != primary {
                            on_event(
                                "lane-failover",
                                &format!(
                                    "主模型 {primary} 仍不可用（{}），继续用替补 {}，{}s 后再试探",
                                    category_label(category),
                                    st.active,
                                    cool / 1000
                                ),
                            );
                        }
                    }
                    drop(book);
                    // G5：工具已执行不再拦切换——只读干净切，
                    // 写类带已执行清单续跑（禁重跑、先核对）
                    let can_switch =
                        i + 1 < order_keys.len() && failover_worthy(category);
                    if !can_switch {
                        if failures.len() > 1 || failover_worthy(category) {
                            return Err(format!(
                                "这一路模型全不可用：{}。检查模型配置/额度后重试，或在设置里调整替补链。",
                                failures.join("、")
                            ));
                        }
                        return Err(e);
                    }
                    let (n_tools, has_write) = {
                        let l = ledger.lock().unwrap_or_else(|e| e.into_inner());
                        (l.entries.len(), l.has_side_effect())
                    };
                    on_event(
                        "lane-failover",
                        &format!(
                            "{key} 不可用（{}），切换替补 {} 继续本轮，上下文/黑板不丢{}",
                            category_label(category),
                            order_keys[i + 1],
                            if has_write {
                                format!("（已执行 {n_tools} 次工具含写类，替补带已执行清单续跑、禁重跑先核对）")
                            } else if n_tools > 0 {
                                format!("（已执行 {n_tools} 次只读工具，无副作用放心续跑）")
                            } else {
                                String::new()
                            }
                        ),
                    );
                }
            }
        }
        Err(format!("这一路模型全不可用：{}", failures.join("、")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn slot(s: &str) -> Slot {
        crate::parse_slot(s).unwrap()
    }

    /// 脚本化 mock：按 slot 队列返回结果，记录调用序列（带时间戳序）。
    struct Script {
        queues: Mutex<HashMap<String, Vec<Result<String, String>>>>,
        calls: Mutex<Vec<String>>,
    }
    impl AgentCaller for Script {
        fn call(&self, slot: &Slot, _s: &str, _u: &str) -> Result<String, String> {
            let key = slot_key(slot);
            self.calls.lock().unwrap().push(key.clone());
            let mut q = self.queues.lock().unwrap();
            let v = q.get_mut(&key).expect("未脚本化的 slot");
            assert!(!v.is_empty(), "{key} 脚本耗尽");
            v.remove(0)
        }
    }

    fn caller(script: Script) -> FailoverCaller<Script> {
        let mut book = FailoverBook::default();
        book.chains.insert(
            "p1 / main-model".into(),
            vec![slot("p1 / main-model"), slot("p2 / mini-flash")],
        );
        FailoverCaller::new(script, book)
    }

    #[test]
    fn classify_and_score() {
        assert_eq!(classify_error("模型接口 429：too many"), "rate_limit");
        assert_eq!(classify_error("模型接口连接失败：dns"), "network");
        assert_eq!(classify_error("请求超时"), "timeout");
        assert_eq!(classify_error("模型接口 400：bad"), "bad_request");
        assert!(!failover_worthy("bad_request"));
        assert!(is_degraded("p1 / main-model", "p2 / mini-flash"));
        assert_eq!(health_score(None, 0), 60);
    }

    #[test]
    fn drop_switch_stick_probe_back() {
        // 主：成功→429→(试探)连接失败→成功→成功；替补：成功×2
        let mut queues = HashMap::new();
        queues.insert(
            "p1 / main-model".to_string(),
            vec![
                Ok("FACT: 首轮事实".into()),
                Err("模型接口 429：限流".into()),
                Err("模型接口连接失败".into()),
                Ok("FACT: 试探1".into()),
                Ok("FACT: 试探2".into()),
            ],
        );
        queues.insert(
            "p2 / mini-flash".to_string(),
            vec![Ok("FACT: 替补续跑".into()), Ok("FACT: 替补再续".into())],
        );
        let c = caller(Script {
            queues: Mutex::new(queues),
            calls: Mutex::new(Vec::new()),
        });
        let main = slot("p1 / main-model");
        let never = AtomicBool::new(false);
        let ev = Mutex::new(Vec::new());
        let on = |k: &str, t: &str| ev.lock().unwrap().push(format!("{k}:{t}"));
        // 1 主成功
        assert!(c.call_cancellable(&main, "", "", &on, &never).unwrap().contains("首轮"));
        // 2 主 429 → 同轮切替补产出
        assert!(c.call_cancellable(&main, "", "", &on, &never).unwrap().contains("替补续跑"));
        {
            let book = c.lock();
            let st = &book.states["p1 / main-model"];
            assert_eq!(st.active, "p2 / mini-flash");
            assert!(st.cooldown_until > now_ms());
            assert_eq!(book.health["p1 / main-model"].categories["rate_limit"], 1);
        }
        // 3 冷却期内直接走替补，不撞主模型
        assert!(c.call_cancellable(&main, "", "", &on, &never).unwrap().contains("替补再续"));
        // 冷却期满（手动拨表）：试探主失败→回替补…替补脚本已耗尽，
        // 故先补一条替补成功，再验试探失败冷却翻倍
        c.inner.queues.lock().unwrap()
            .get_mut("p2 / mini-flash").unwrap()
            .push(Ok("FACT: 试探失败后替补".into()));
        c.lock().states.get_mut("p1 / main-model").unwrap().cooldown_until = 0;
        assert!(c.call_cancellable(&main, "", "", &on, &never).unwrap().contains("试探失败后替补"));
        {
            let book = c.lock();
            let st = &book.states["p1 / main-model"];
            assert_eq!(st.active, "p2 / mini-flash");
            assert_eq!(st.primary_fails, 2);
            assert!(st.cooldown_until >= now_ms() + 119_000); // 冷却翻倍 120s
        }
        // 4/5 冷却满后试探连续成功 2 次才换回
        c.lock().states.get_mut("p1 / main-model").unwrap().cooldown_until = 0;
        assert!(c.call_cancellable(&main, "", "", &on, &never).unwrap().contains("试探1"));
        assert_eq!(c.lock().states["p1 / main-model"].active, "p2 / mini-flash");
        assert!(c.call_cancellable(&main, "", "", &on, &never).unwrap().contains("试探2"));
        assert_eq!(c.lock().states["p1 / main-model"].active, "p1 / main-model");
        // 调用序列：主,主,替,替,主,替,主,主（冷却期不撞主、试探防抖）
        assert_eq!(
            c.inner.calls.lock().unwrap().clone(),
            vec![
                "p1 / main-model", "p1 / main-model", "p2 / mini-flash",
                "p2 / mini-flash", "p1 / main-model", "p2 / mini-flash",
                "p1 / main-model", "p1 / main-model",
            ]
        );
        let events = ev.lock().unwrap().join("\n");
        assert!(events.contains("切换替补") && events.contains("降级"));
        assert!(events.contains("换回主模型"));
        let _ = Ordering::SeqCst;
    }

    #[test]
    fn stop_and_bad_request_do_not_penalize_primary() {
        // 第9轮：用户停止/参数问题不是模型故障，不罚主选冷却、
        // 不记健康账，下一轮仍走主选（旧口径停止后被迫走替补）
        for err in [LANE_CANCELLED, "模型接口 400：bad request"] {
            let mut queues = HashMap::new();
            queues.insert("p1 / main-model".to_string(),
                vec![Err(err.into()), Ok("FACT: 下一轮主选".into())]);
            queues.insert("p2 / mini-flash".to_string(),
                vec![Ok("FACT: 不该切替补".into())]);
            let c = caller(Script {
                queues: Mutex::new(queues), calls: Mutex::new(Vec::new()) });
            let main = slot("p1 / main-model");
            assert!(c.call(&main, "", "").is_err());
            {
                let book = c.lock();
                let st = &book.states["p1 / main-model"];
                assert_eq!(st.active, "p1 / main-model");
                assert_eq!(st.primary_fails, 0);
                assert_eq!(st.cooldown_until, 0);
                assert!(book.health.get("p1 / main-model")
                    .map(|h| h.fail == 0).unwrap_or(true));
            }
            assert!(c.call(&main, "", "").unwrap().contains("下一轮主选"));
        }
    }

    #[test]
    fn retry_after_extends_cooldown() {
        assert_eq!(parse_retry_after_ms("模型接口 429：x（Retry-After: 120s）"), 120_000);
        assert_eq!(parse_retry_after_ms("retry_after_ms=90500"), 90_500);
        assert_eq!(parse_retry_after_ms("Retry-After: 99999s"), RETRY_AFTER_CAP_MS);
        assert_eq!(parse_retry_after_ms("没有这个头"), 0);
        let mut queues = HashMap::new();
        queues.insert("p1 / main-model".to_string(), vec![
            Err("模型接口 429：限流（Retry-After: 900s）".into())]);
        queues.insert("p2 / mini-flash".to_string(),
            vec![Ok("FACT: 替补".into())]);
        let c = caller(Script {
            queues: Mutex::new(queues), calls: Mutex::new(Vec::new()) });
        assert!(c.call(&slot("p1 / main-model"), "", "").unwrap().contains("替补"));
        let book = c.lock();
        // 退避本应 60s，Retry-After 900s 优先，不提前撞限流
        assert!(book.states["p1 / main-model"].cooldown_until
            >= now_ms() + 890_000);
        assert!(book.health["p1 / main-model"].cooldown_until
            >= now_ms() + 890_000);
    }

    #[test]
    fn health_cooling_substitute_demoted() {
        let chain: Vec<String> = ["p1 / main", "p2 / sub-a", "p3 / sub-b"]
            .iter().map(|x| x.to_string()).collect();
        let mut health = HashMap::new();
        health.insert("p2 / sub-a".to_string(), ModelHealth {
            cooldown_until: 10_000, ..Default::default() });
        let st = LaneState::blank("p1 / main");
        let (order, probing) = attempt_order(&chain, &st, 5_000, Some(&health));
        assert!(!probing);
        assert_eq!(order, vec!["p1 / main", "p3 / sub-b", "p2 / sub-a"]);
    }

    /// G5 脚本：主选先跑工具再服务端故障，替补记录收到的
    /// user prompt 并成功——验带清单续跑而非整轮陪葬。
    struct ToolThenFail {
        events: Vec<(&'static str, &'static str)>,
        seen_user: Mutex<Vec<String>>,
    }
    impl AgentCaller for ToolThenFail {
        fn call(&self, _s: &Slot, _sys: &str, _u: &str) -> Result<String, String> {
            unreachable!("走 call_cancellable_inbox")
        }
        fn call_cancellable_inbox(
            &self,
            slot: &Slot,
            _sys: &str,
            user: &str,
            on_event: &(dyn Fn(&str, &str) + Sync),
            _cancel: &std::sync::atomic::AtomicBool,
            _inbox: &(dyn Fn() -> String + Sync),
        ) -> Result<String, String> {
            self.seen_user.lock().unwrap().push(user.to_string());
            if slot_key(slot) == "p1 / main-model" {
                for (k, t) in &self.events {
                    on_event(k, t);
                }
                Err("模型接口 503：服务端故障".into())
            } else {
                Ok("FACT: 替补续跑完成".into())
            }
        }
    }

    fn tool_caller(events: Vec<(&'static str, &'static str)>) -> FailoverCaller<ToolThenFail> {
        let mut book = FailoverBook::default();
        book.chains.insert(
            "p1 / main-model".into(),
            vec![slot("p1 / main-model"), slot("p2 / mini-flash")],
        );
        FailoverCaller::new(
            ToolThenFail { events, seen_user: Mutex::new(Vec::new()) },
            book,
        )
    }

    #[test]
    fn g5_write_tool_then_server_fail_switches_with_ledger() {
        // 诊断实况复刻：write_file 已落盘后模型服务端故障，
        // 旧口径整轮报废；新口径切替补+已执行清单+禁重跑
        let c = tool_caller(vec![
            ("tool-start", "调用工具 read_file [sig:aaa] {\"path\":\"chall.py\"}"),
            ("tool-done", "工具 read_file 完成（0s）内容摘要"),
            ("tool-start", "调用工具 write_file [sig:bbb] {\"path\":\"solve.py\",\"content\":\"...\"}"),
            ("tool-done", "工具 write_file 完成（0s）已写入 solve.py"),
            ("tool-start", "调用工具 run_command [sig:ccc] {\"command\":\"python solve.py\"}"),
            // run_command 未收尾就故障：结果未知须明示
        ]);
        let out = c.call(&slot("p1 / main-model"), "", "解这道题").unwrap();
        assert!(out.contains("替补续跑完成"));
        let users = c.inner.seen_user.lock().unwrap();
        assert_eq!(users.len(), 2, "主选故障后必须真切替补");
        assert_eq!(users[0], "解这道题", "首试不带清单");
        let sub = &users[1];
        assert!(sub.contains("已执行工具清单"), "{sub}");
        assert!(sub.contains("write_file") && sub.contains("solve.py"));
        assert!(sub.contains("禁止重跑"), "写类禁重跑纪律必须注入");
        assert!(sub.contains("结果未知"), "未收尾 run_command 明示结果未知");
        assert!(sub.contains("先用只读工具核对现状"));
    }

    #[test]
    fn g5_readonly_only_switches_clean() {
        let c = tool_caller(vec![
            ("tool-start", "调用工具 list_dir [sig:aaa] {\"path\":\".\"}"),
            ("tool-done", "工具 list_dir 完成（0s）3 个文件"),
            ("tool-start", "调用工具 http_request [sig:bbb] {\"method\":\"GET\",\"url\":\"http://x\"}"),
            ("tool-done", "工具 http_request 完成（1s）200"),
        ]);
        assert!(c.call(&slot("p1 / main-model"), "", "任务").is_ok());
        let users = c.inner.seen_user.lock().unwrap();
        assert!(users[1].contains("只读工具（无副作用）"), "{}", users[1]);
        assert!(!users[1].contains("禁止重跑"), "纯只读不该背禁重跑清单");
    }

    #[test]
    fn g5_effect_classification_conservative() {
        assert_eq!(tool_effect("read_file", ""), ToolEffect::ReadOnly);
        assert_eq!(tool_effect("env_check", ""), ToolEffect::ReadOnly);
        assert_eq!(tool_effect("write_file", ""), ToolEffect::SideEffect);
        assert_eq!(tool_effect("run_command", ""), ToolEffect::SideEffect);
        assert_eq!(tool_effect("extract_archive", ""), ToolEffect::SideEffect);
        assert_eq!(tool_effect("env_install", ""), ToolEffect::SideEffect);
        assert_eq!(
            tool_effect("http_request", "{\"method\":\"POST\"}"),
            ToolEffect::SideEffect,
            "POST 可能提交改状态"
        );
        assert_eq!(tool_effect("mcp_unknown_tool", ""), ToolEffect::SideEffect);
        // tool-result 预扫描帧无 tool-start 也入账不漏
        let mut l = ToolLedger::default();
        l.note_event("tool-result", "write_file\t0\t0\thash1\t\t已写入 a.py");
        assert!(l.has_side_effect() && l.entries[0].finished);
        assert!(l.continuation_block().contains("write_file"));
        assert!(ToolLedger::default().continuation_block().is_empty());
    }

    #[test]
    fn all_down_reports_each() {
        let mut queues = HashMap::new();
        queues.insert("p1 / main-model".to_string(),
            vec![Err("模型接口 429：限流".into())]);
        queues.insert("p2 / mini-flash".to_string(),
            vec![Err("模型接口连接失败".into())]);
        let c = caller(Script { queues: Mutex::new(queues), calls: Mutex::new(Vec::new()) });
        let err = c.call(&slot("p1 / main-model"), "", "").unwrap_err();
        assert!(err.contains("全不可用") && err.contains("限流") && err.contains("连接失败"));
    }
}
