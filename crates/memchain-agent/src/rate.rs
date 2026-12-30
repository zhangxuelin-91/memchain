//! 聚合 token 速率表（并行效率）：每路流式统计输出 token 与
//! tok/s（1s/5s 滑动窗口）。聚合速率真算：各路窗口内
//! token 增量之和 ÷ 共同窗口时长（不是各路速率相加——
//! 年轻路分母小、速率虚高，相加会把聚合报大）。
//!
//! 计数口径：厂商 usage 真值优先；无 usage 时按字符估算并
//! 标注 estimated。流式估算增量先记 provisional，末帧 usage
//! 到达时用真值替换本轮估算（不双计）：
//! - `record_est_delta`：估算增量（流式 delta 字符估算）
//! - `record_usage_delta`：真值增量（非流式一次调用的
//!   completion_tokens，如工具环每轮）
//! - `record_usage_total`：真值累计（流式末帧 usage，覆盖
//!   本次调用已记的估算增量）
//! 每次模型调用前 `begin_call` 划界：上一轮未被真值覆盖的
//! 估算就此定格（仍标注估算），新一轮估算单独 provisional。

use std::collections::HashMap;
use std::time::{Duration, Instant};

/// 字符估算 token（与前端 estimateTokens 同口径：中文约
/// 1.6 字/token、英文约 4 字符/token，向上取整）。
pub fn estimate_tokens(text: &str) -> u64 {
    if text.is_empty() {
        return 0;
    }
    let cjk = text
        .chars()
        .filter(|c| {
            ('\u{4e00}'..='\u{9fff}').contains(c)
                || ('\u{3040}'..='\u{30ff}').contains(c)
                || ('\u{ac00}'..='\u{d7af}').contains(c)
        })
        .count() as f64;
    let rest = text.chars().count() as f64 - cjk;
    (cjk / 1.6 + rest / 4.0).ceil() as u64
}

#[derive(Debug, Clone)]
struct Lane {
    label: String,
    model: String,
    started: Instant,
    /// 已定格的真值 token（usage）。
    real_tokens: u64,
    /// 已定格的估算 token（无 usage 覆盖的部分）。
    est_tokens: u64,
    /// 本路全部在途调用的 provisional 估算合计（每调用
    /// 独立分账见 CallMeter，同 lane 并发不串账）。
    provisional_est: u64,
    /// 输入 token 估算累计（system+user 字符估算，成本
    /// 实测口径：预算占比明示输出、输入单列不混账）。
    input_tokens: u64,
    done: bool,
    failed: bool,
    /// 推理 token（completion 的子集，usage 明细真值优先、
    /// 无明细时按 reasoning_content 估算；不另加进总 token）。
    reasoning_tokens: u64,
    /// 工具执行累计耗时（ms，与模型等待分开记）。
    tool_ms: u64,
    /// 模型调用累计耗时（ms，含首字等待与生成）。
    model_ms: u64,
    /// (时刻, 累计总 token) 采样，滑动窗口算速率。
    samples: Vec<(Instant, u64)>,
    /// 本路当前调用的角色键/思考等级（0.7.21 路由上屏；
    /// 主路纠偏与探索并发时显示最近开始的一次，计量本身
    /// 按调用归属精确记在 role_totals，不靠这里）。
    role: String,
    effort: String,
}

impl Lane {
    fn total(&self) -> u64 {
        self.real_tokens + self.est_tokens + self.provisional_est
    }
    fn estimated(&self) -> bool {
        self.est_tokens > 0 || self.provisional_est > 0
    }
    /// 窗口内 token 增量（插值口径，见 rate 注释）。
    fn window_delta(&self, now: Instant, window: Duration) -> f64 {
        let total = self.total();
        if total == 0 {
            return 0.0;
        }
        let from = now.checked_sub(window).unwrap_or(self.started);
        (total as f64 - interp_tokens(&self.samples, from)).max(0.0)
    }
    fn rate(&self, now: Instant, window: Duration) -> f64 {
        let total = self.total();
        if total == 0 {
            return 0.0;
        }
        // 窗口起点累计用相邻采样线性插值：非流式工具环的
        // usage 是整轮结束才一笔 lump 到账，旧口径取窗口前
        // 最后一个采样作基线、分母钳到窗口长，一笔 5760 的
        // lump 落在 5s 窗口内就报 1152 tok/s、1s 窗口却只剩
        // 133——同一笔账两个数。插值把 lump 按其实际跨越的
        // 等待时长摊开（生成本就发生在这段时间里），1s/5s
        // 口径一致，不再虚报尖峰。
        let from = now.checked_sub(window).unwrap_or(self.started);
        let span = now.duration_since(from.max(self.started)).as_secs_f64();
        if span < 0.05 {
            return 0.0;
        }
        self.window_delta(now, window) / span
    }
}

/// 采样序列在时刻 t 的累计 token（线性插值；t 早于首采样
/// 取首值、晚于末采样取末值）。
fn interp_tokens(samples: &[(Instant, u64)], t: Instant) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    if t <= samples[0].0 {
        return samples[0].1 as f64;
    }
    for w in samples.windows(2) {
        let (t0, v0) = w[0];
        let (t1, v1) = w[1];
        if t <= t1 {
            let span = t1.duration_since(t0).as_secs_f64();
            if span <= 0.0 {
                return v1 as f64;
            }
            let f = t.duration_since(t0).as_secs_f64() / span;
            return v0 as f64 + (v1 as f64 - v0 as f64) * f;
        }
    }
    samples[samples.len() - 1].1 as f64
}

/// 一路的速率快照（前端速率表一行）。
#[derive(Debug, Clone, PartialEq)]
pub struct LaneRate {
    pub lane: String,
    pub model: String,
    pub tokens: u64,
    pub rate_1s: f64,
    pub rate_5s: f64,
    pub elapsed_secs: f64,
    /// true = 含估算成分（界面标注「估算」）。
    pub estimated: bool,
    pub done: bool,
    pub failed: bool,
    /// 推理 token（总 token 的子集）。
    pub reasoning_tokens: u64,
    pub tool_ms: u64,
    pub model_ms: u64,
    /// 当前调用角色键（plan/correct/verify/adjudicate/
    /// probe/explore/discuss/single，未路由为空）。
    pub role: String,
    /// 当前调用思考等级（minimal..xhigh/default，未路由为空）。
    pub effort: String,
    /// 输入 token 估算累计（与输出 tokens 分开报）。
    pub input_tokens: u64,
}

/// 一个角色的累计计量（0.7.21：等级按角色绑定，token
/// 也按角色归属记账，不再只有 lane 一维）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoleRate {
    pub role: String,
    pub tier: String,
    pub tokens: u64,
    pub reasoning_tokens: u64,
    pub calls: u64,
    /// 输入 token 估算（成本实测：长上下文输入不隐形）。
    pub input_tokens: u64,
    /// 模型墙钟累计 ms（成本实测：等级路由的耗时对账）。
    pub model_ms: u64,
}

/// 聚合快照：总 token 恒等于各路之和；聚合速率 = 各路
/// 窗口增量和 ÷ 共同窗口时长（真算，不双计、不虚高）。
#[derive(Debug, Clone, PartialEq)]
pub struct RateSnapshot {
    pub lanes: Vec<LaneRate>,
    pub total_tokens: u64,
    pub agg_rate_1s: f64,
    pub agg_rate_5s: f64,
    pub elapsed_secs: f64,
    pub estimated: bool,
    /// 按角色累计（固定角色序，只列有调用的角色）。
    pub roles: Vec<RoleRate>,
    /// 规划四角色（plan/correct/verify/adjudicate）token 合计。
    pub planning_tokens: u64,
    /// 规划占总输出百分比（占比有界的上屏口径）。
    pub planning_share_pct: f64,
    /// 全场输入 token 估算合计 / 其中规划四角色。
    pub total_input_tokens: u64,
    pub planning_input_tokens: u64,
}

/// 一次调用的计量状态（call-id 分账，权重审计 P0：
/// 同 lane 并发共用 provisional/usage 基线会串账）。
#[derive(Debug, Clone)]
struct CallMeter {
    lane: String,
    provisional: u64,
    usage_total_seen: u64,
    has_usage: bool,
}

#[derive(Debug)]
pub struct RateTracker {
    started: Instant,
    order: Vec<String>,
    lanes: HashMap<String, Lane>,
    /// 角色键 → (输出 token, 推理, 调用数, 输入估算, 模型ms)。
    /// 输出用 i64：估算先记、usage 覆盖差额可为负回冲。
    role_totals: HashMap<String, (i64, u64, u64, u64, u64)>,
    /// call-id → 在途调用计量（结束即移除）。
    calls: HashMap<u64, CallMeter>,
    next_call_id: u64,
    /// 每 lane 最近一次 legacy begin_call 的 call-id。
    legacy_call: HashMap<String, u64>,
}

impl Default for RateTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl RateTracker {
    pub fn new() -> Self {
        Self::at(Instant::now())
    }
    pub fn at(started: Instant) -> Self {
        RateTracker {
            started,
            order: Vec::new(),
            lanes: HashMap::new(),
            role_totals: HashMap::new(),
            calls: HashMap::new(),
            next_call_id: 1,
            legacy_call: HashMap::new(),
        }
    }

    fn lane_mut(&mut self, lane: &str, model: &str, now: Instant) -> &mut Lane {
        if !self.lanes.contains_key(lane) {
            self.order.push(lane.to_string());
            self.lanes.insert(
                lane.to_string(),
                Lane {
                    label: lane.to_string(),
                    model: model.to_string(),
                    started: now,
                    real_tokens: 0,
                    est_tokens: 0,
                    provisional_est: 0,
                    input_tokens: 0,
                    done: false,
                    failed: false,
                    reasoning_tokens: 0,
                    tool_ms: 0,
                    model_ms: 0,
                    samples: vec![(now, 0)],
                    role: String::new(),
                    effort: String::new(),
                },
            );
        }
        let l = self.lanes.get_mut(lane).unwrap();
        if !model.is_empty() {
            l.model = model.to_string();
        }
        l
    }

    pub fn lane_start(&mut self, lane: &str, model: &str) {
        self.lane_start_at(lane, model, Instant::now());
    }
    pub fn lane_start_at(&mut self, lane: &str, model: &str, now: Instant) {
        let l = self.lane_mut(lane, model, now);
        l.done = false;
        l.failed = false;
    }

    fn new_call(&mut self, lane: &str) -> u64 {
        let id = self.next_call_id;
        self.next_call_id += 1;
        self.calls.insert(id, CallMeter {
            lane: lane.to_string(), provisional: 0,
            usage_total_seen: 0, has_usage: false,
        });
        id
    }

    /// 每次模型调用前划界（legacy 顺序口径）：本路在途
    /// provisional 估算定格，返回 call-id。
    pub fn begin_call(&mut self, lane: &str, model: &str) -> u64 {
        self.begin_call_at(lane, model, Instant::now())
    }
    pub fn begin_call_at(&mut self, lane: &str, model: &str,
        now: Instant) -> u64 {
        self.settle_lane_calls(lane);
        let l = self.lane_mut(lane, model, now);
        l.done = false;
        let id = self.new_call(lane);
        self.legacy_call.insert(lane.to_string(), id);
        id
    }

    /// 带路由划界：不结算同 lane 其他在途调用（并发不
    /// 串账），记角色/等级上屏、角色调用数 +1，返回
    /// call-id 供本次调用全部计量事件归属。
    pub fn begin_call_routed(&mut self, lane: &str, model: &str,
        role: &str, effort: &str) -> u64 {
        let now = Instant::now();
        let l = self.lane_mut(lane, model, now);
        l.done = false;
        l.role = role.to_string();
        l.effort = effort.to_string();
        self.role_totals.entry(role.to_string())
            .or_insert((0, 0, 0, 0, 0)).2 += 1;
        self.new_call(lane)
    }

    /// 结算并移除本路全部在途调用（provisional 定格）。
    fn settle_lane_calls(&mut self, lane: &str) {
        let ids: Vec<u64> = self.calls.iter()
            .filter(|(_, c)| c.lane == lane)
            .map(|(id, _)| *id).collect();
        for id in ids {
            if let Some(c) = self.calls.remove(&id) {
                let now = Instant::now();
                let l = self.lane_mut(lane, "", now);
                l.est_tokens += c.provisional;
                l.provisional_est =
                    l.provisional_est.saturating_sub(c.provisional);
            }
        }
    }

    /// 一次调用结束：只结算本 call 的 provisional，
    /// 同 lane 其他在途调用不受影响。
    pub fn end_call(&mut self, call_id: u64, failed: bool) {
        let Some(c) = self.calls.remove(&call_id) else { return };
        let now = Instant::now();
        let l = self.lane_mut(&c.lane, "", now);
        l.est_tokens += c.provisional;
        l.provisional_est =
            l.provisional_est.saturating_sub(c.provisional);
        l.done = true;
        l.failed = failed;
        let total = l.total();
        l.samples.push((now, total));
    }

    /// legacy 计量事件归属的 call-id（无则现建）。
    fn legacy_id(&mut self, lane: &str, model: &str) -> u64 {
        if let Some(id) = self.legacy_call.get(lane).copied() {
            if self.calls.contains_key(&id) { return id; }
        }
        let now = Instant::now();
        self.lane_mut(lane, model, now);
        let id = self.new_call(lane);
        self.legacy_call.insert(lane.to_string(), id);
        id
    }

    /// 按角色记 token 增量（可为负：usage 覆盖估算的回冲）。
    pub fn record_role_tokens(&mut self, role: &str, delta: i64) {
        if delta == 0 || role.is_empty() { return; }
        self.role_totals.entry(role.to_string())
            .or_insert((0, 0, 0, 0, 0)).0 += delta;
    }

    /// 按角色记推理 token（总 token 子集，单列不双加）。
    pub fn record_role_reasoning(&mut self, role: &str, delta: u64) {
        if delta == 0 || role.is_empty() { return; }
        self.role_totals.entry(role.to_string())
            .or_insert((0, 0, 0, 0, 0)).1 += delta;
    }

    /// 按角色记输入 token 估算 + lane 输入累计。
    pub fn record_input(&mut self, lane: &str, role: &str, tokens: u64) {
        if tokens == 0 { return; }
        let now = Instant::now();
        self.lane_mut(lane, "", now).input_tokens += tokens;
        if !role.is_empty() {
            self.role_totals.entry(role.to_string())
                .or_insert((0, 0, 0, 0, 0)).3 += tokens;
        }
    }

    /// 按角色记模型墙钟（成本实测）。
    pub fn record_role_model_ms(&mut self, role: &str, ms: u64) {
        if ms == 0 || role.is_empty() { return; }
        self.role_totals.entry(role.to_string())
            .or_insert((0, 0, 0, 0, 0)).4 += ms;
    }

    /// 某角色累计 token（钳 ≥0）。
    pub fn role_tokens(&self, role: &str) -> u64 {
        self.role_totals.get(role)
            .map(|(t, _, _, _, _)| (*t).max(0) as u64).unwrap_or(0)
    }

    /// 规划四角色 token 合计（规划账对账口径）。
    pub fn planning_tokens(&self) -> u64 {
        ["plan", "correct", "verify", "adjudicate"].iter()
            .map(|r| self.role_tokens(r)).sum()
    }

    pub fn record_est_delta(&mut self, lane: &str, model: &str, delta: u64) {
        self.record_est_delta_at(lane, model, delta, Instant::now());
    }
    pub fn record_est_delta_at(&mut self, lane: &str, model: &str, delta: u64, now: Instant) {
        let id = self.legacy_id(lane, model);
        self.record_est_delta_call(id, lane, model, delta, now);
    }
    /// call-id 版估算增量：本 call 已有 usage 真值则忽略。
    pub fn record_est_delta_call(&mut self, call_id: u64, lane: &str,
        model: &str, delta: u64, now: Instant) {
        if delta == 0 { return; }
        match self.calls.get_mut(&call_id) {
            Some(c) if !c.has_usage => c.provisional += delta,
            _ => return,
        }
        let l = self.lane_mut(lane, model, now);
        l.provisional_est += delta;
        let total = l.total();
        l.samples.push((now, total));
    }

    /// 定格估算增量（非流式一轮产出、无 usage 时）：直接进
    /// est_tokens，不等 usage 覆盖（与同轮 usage 互斥发出）。
    pub fn record_est_final(&mut self, lane: &str, model: &str, delta: u64) {
        if delta == 0 { return; }
        let now = Instant::now();
        let l = self.lane_mut(lane, model, now);
        l.est_tokens += delta;
        let total = l.total();
        l.samples.push((now, total));
    }

    /// 真值增量（非流式一次调用 completion_tokens）。
    pub fn record_usage_delta(&mut self, lane: &str, model: &str, delta: u64) {
        self.record_usage_delta_at(lane, model, delta, Instant::now());
    }
    pub fn record_usage_delta_at(&mut self, lane: &str, model: &str, delta: u64, now: Instant) {
        let id = self.legacy_id(lane, model);
        self.record_usage_delta_call(id, lane, model, delta, now);
    }
    /// call-id 版真值增量：只覆盖本 call 的 provisional。
    pub fn record_usage_delta_call(&mut self, call_id: u64, lane: &str,
        model: &str, delta: u64, now: Instant) {
        let provisional = match self.calls.get_mut(&call_id) {
            Some(c) => {
                let p = c.provisional;
                c.provisional = 0;
                c.has_usage = true;
                p
            }
            None => 0,
        };
        let l = self.lane_mut(lane, model, now);
        l.provisional_est = l.provisional_est.saturating_sub(provisional);
        l.real_tokens += delta;
        let total = l.total();
        l.samples.push((now, total));
    }

    /// 真值累计（流式末帧 usage.completion_tokens = 本次调用
    /// 总输出）：替换本轮估算增量，重复到达只取最新真值。
    pub fn record_usage_total(&mut self, lane: &str, model: &str, total: u64) {
        self.record_usage_total_at(lane, model, total, Instant::now());
    }
    pub fn record_usage_total_at(&mut self, lane: &str, model: &str, total: u64, now: Instant) {
        let id = self.legacy_id(lane, model);
        self.record_usage_total_call(id, lane, model, total, now);
    }
    /// call-id 版真值累计：按本 call 已见累计差额入账，
    /// 同 lane 并发他路真值不被基线覆盖（旧 call_real_base
    /// 口径并发下会把他路 token 抹掉）。
    pub fn record_usage_total_call(&mut self, call_id: u64, lane: &str,
        model: &str, total: u64, now: Instant) {
        let (provisional, delta) = match self.calls.get_mut(&call_id) {
            Some(c) => {
                let p = c.provisional;
                c.provisional = 0;
                c.has_usage = true;
                let d = total.saturating_sub(c.usage_total_seen);
                c.usage_total_seen = total;
                (p, d)
            }
            None => (0, total),
        };
        let l = self.lane_mut(lane, model, now);
        l.provisional_est = l.provisional_est.saturating_sub(provisional);
        l.real_tokens += delta;
        let t = l.total();
        l.samples.push((now, t));
    }

    /// 预注册一路（主智能体等尚未调用的路先上速率表，
    /// 状态由调用方以 phase 明示，不再等第一次调用才出现）。
    pub fn register_lane(&mut self, lane: &str, model: &str) {
        let now = Instant::now();
        let l = self.lane_mut(lane, model, now);
        l.done = false;
        l.failed = false;
    }

    pub fn record_reasoning(&mut self, lane: &str, model: &str, delta: u64) {
        if delta == 0 { return; }
        let now = Instant::now();
        self.lane_mut(lane, model, now).reasoning_tokens += delta;
    }
    pub fn record_tool_ms(&mut self, lane: &str, model: &str, ms: u64) {
        let now = Instant::now();
        self.lane_mut(lane, model, now).tool_ms += ms;
    }
    pub fn record_model_ms(&mut self, lane: &str, model: &str, ms: u64) {
        let now = Instant::now();
        self.lane_mut(lane, model, now).model_ms += ms;
    }

    pub fn lane_tokens(&self, lane: &str) -> u64 {
        self.lanes.get(lane).map(|l| l.total()).unwrap_or(0)
    }

    pub fn lane_done(&mut self, lane: &str, failed: bool) {
        self.lane_done_at(lane, failed, Instant::now());
    }
    pub fn lane_done_at(&mut self, lane: &str, failed: bool, now: Instant) {
        self.settle_lane_calls(lane);
        let l = self.lane_mut(lane, "", now);
        l.done = true;
        l.failed = failed;
        let total = l.total();
        l.samples.push((now, total));
    }

    pub fn snapshot(&self) -> RateSnapshot {
        self.snapshot_at(Instant::now())
    }
    pub fn snapshot_at(&self, now: Instant) -> RateSnapshot {
        let lanes: Vec<LaneRate> = self
            .order
            .iter()
            .filter_map(|id| self.lanes.get(id))
            .map(|l| LaneRate {
                lane: l.label.clone(),
                model: l.model.clone(),
                tokens: l.total(),
                rate_1s: l.rate(now, Duration::from_secs(1)),
                rate_5s: l.rate(now, Duration::from_secs(5)),
                elapsed_secs: now.duration_since(l.started).as_secs_f64(),
                estimated: l.estimated(),
                done: l.done,
                failed: l.failed,
                reasoning_tokens: l.reasoning_tokens,
                tool_ms: l.tool_ms,
                model_ms: l.model_ms,
                role: l.role.clone(),
                effort: l.effort.clone(),
                input_tokens: l.input_tokens,
            })
            .collect();
        // 聚合真算：各路窗口增量和 ÷ 共同窗口时长。共同
        // 窗口从 tracker 起点钳制（整场刚开始时分母用实际
        // 年龄，不拿满窗稀释；年轻路增量全额计入分子）。
        let agg = |window: Duration| -> f64 {
            let from = now.checked_sub(window).unwrap_or(self.started);
            let span = now.duration_since(from.max(self.started)).as_secs_f64();
            if span < 0.05 { return 0.0; }
            let delta: f64 = self.order.iter()
                .filter_map(|id| self.lanes.get(id))
                .map(|l| l.window_delta(now, window))
                .sum();
            delta / span
        };
        let total_tokens: u64 = lanes.iter().map(|l| l.tokens).sum();
        let planning_tokens = self.planning_tokens();
        let roles: Vec<RoleRate> = crate::orchestrator::Role::ALL.iter()
            .filter_map(|role| {
                let (t, reasoning, calls, input, model_ms) =
                    self.role_totals.get(role.key())?;
                if *calls == 0 { return None; }
                Some(RoleRate {
                    role: role.key().to_string(),
                    tier: crate::orchestrator::tier_of(*role).to_string(),
                    tokens: (*t).max(0) as u64,
                    reasoning_tokens: *reasoning,
                    calls: *calls,
                    input_tokens: *input,
                    model_ms: *model_ms,
                })
            })
            .collect();
        RateSnapshot {
            total_tokens,
            agg_rate_1s: agg(Duration::from_secs(1)),
            agg_rate_5s: agg(Duration::from_secs(5)),
            elapsed_secs: now.duration_since(self.started).as_secs_f64(),
            estimated: lanes.iter().any(|l| l.estimated),
            planning_share_pct: if total_tokens > 0 {
                planning_tokens as f64 * 100.0 / total_tokens as f64
            } else { 0.0 },
            planning_tokens,
            total_input_tokens: lanes.iter()
                .map(|l| l.input_tokens).sum(),
            planning_input_tokens: roles.iter()
                .filter(|r| r.tier == "orchestrator")
                .map(|r| r.input_tokens).sum(),
            roles,
            lanes,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aggregate_is_sum_of_lanes_no_double_count() {
        let t0 = Instant::now();
        let mut tr = RateTracker::at(t0);
        // 三路 mock 流式：每 100ms 各出 10 token（估算），共 2s
        for lane in ["主智能体", "副智能体 1", "副智能体 2"] {
            tr.begin_call_at(lane, "m", t0);
        }
        for step in 1..=20u64 {
            let now = t0 + Duration::from_millis(step * 100);
            for lane in ["主智能体", "副智能体 1", "副智能体 2"] {
                tr.record_est_delta_at(lane, "m", 10, now);
            }
        }
        let snap = tr.snapshot_at(t0 + Duration::from_secs(2));
        assert_eq!(snap.total_tokens, 600);
        assert_eq!(
            snap.total_tokens,
            snap.lanes.iter().map(|l| l.tokens).sum::<u64>()
        );
        // 每路 100 tok/s，聚合 300 = 各路之和
        for l in &snap.lanes {
            assert!((l.rate_1s - 100.0).abs() < 1.0, "{l:?}");
            assert!(l.estimated);
        }
        assert!((snap.agg_rate_1s - 300.0).abs() < 3.0, "{snap:?}");
        assert!(
            (snap.agg_rate_1s - snap.lanes.iter().map(|l| l.rate_1s).sum::<f64>()).abs() < 1e-9
        );
        // 5s 窗口：路龄 2s，分母用实际年龄，仍约 100/路
        assert!((snap.agg_rate_5s - 300.0).abs() < 15.0, "{snap:?}");
    }

    #[test]
    fn aggregate_uses_common_window_not_sum_of_lane_rates() {
        // 年轻路虚高防线：老路 10s 无产出，新路最后 1s 产
        // 100 token。5s 聚合真值 = 100/5 = 20 tok/s；旧口径
        // 各路速率相加 = 新路 100/1 = 100，虚高 5 倍。
        let t0 = Instant::now();
        let mut tr = RateTracker::at(t0);
        tr.begin_call_at("老路", "m", t0);
        tr.begin_call_at("新路", "m", t0 + Duration::from_secs(9));
        tr.record_est_delta_at("新路", "m", 100, t0 + Duration::from_secs(10));
        let snap = tr.snapshot_at(t0 + Duration::from_secs(10));
        assert!((snap.agg_rate_5s - 20.0).abs() < 1.0, "{snap:?}");
        assert!((snap.agg_rate_1s - 100.0).abs() < 5.0, "{snap:?}");
        let lane_sum: f64 = snap.lanes.iter().map(|l| l.rate_5s).sum();
        assert!(lane_sum > snap.agg_rate_5s * 2.0,
            "各路速率和应明显高于真聚合: sum={lane_sum} agg={}", snap.agg_rate_5s);
    }

    #[test]
    fn usage_total_replaces_estimate_not_double_counted() {
        let t0 = Instant::now();
        let mut tr = RateTracker::at(t0);
        tr.begin_call_at("路1", "m", t0);
        // 流式估算先记 80，末帧 usage 真值 100 → 总量 100 不是 180
        tr.record_est_delta_at("路1", "m", 80, t0 + Duration::from_millis(500));
        tr.record_usage_total_at("路1", "m", 100, t0 + Duration::from_secs(1));
        // 真值到达后的估算增量忽略；usage 重复到达不叠加
        tr.record_est_delta_at("路1", "m", 50, t0 + Duration::from_millis(1100));
        tr.record_usage_total_at("路1", "m", 100, t0 + Duration::from_millis(1200));
        let snap = tr.snapshot_at(t0 + Duration::from_millis(1200));
        assert_eq!(snap.lanes[0].tokens, 100);
        assert!(!snap.lanes[0].estimated, "真值覆盖后不再标注估算");
        // 第二次调用（工具环下一轮）：usage 增量累加
        tr.begin_call_at("路1", "m", t0 + Duration::from_millis(1300));
        tr.record_usage_delta_at("路1", "m", 40, t0 + Duration::from_secs(2));
        let snap = tr.snapshot_at(t0 + Duration::from_secs(2));
        assert_eq!(snap.lanes[0].tokens, 140);
        // 无 usage 的一路：估算定格并标注
        tr.begin_call_at("路2", "m2", t0);
        tr.record_est_delta_at("路2", "m2", 33, t0 + Duration::from_secs(1));
        tr.lane_done_at("路2", false, t0 + Duration::from_secs(1));
        let snap = tr.snapshot_at(t0 + Duration::from_secs(2));
        let l2 = snap.lanes.iter().find(|l| l.lane == "路2").unwrap();
        assert_eq!(l2.tokens, 33);
        assert!(l2.estimated && l2.done);
        assert_eq!(snap.total_tokens, 173);
    }

    #[test]
    fn lump_usage_does_not_spike_window_rate() {
        // 非流式工具环：一轮等 60s 后 usage 一笔 5760 到账。
        // 旧口径 5s 窗口报 5760/5=1152 tok/s 虚报尖峰；
        // 插值口径按 60s 摊开约 96 tok/s，1s/5s 一致。
        let t0 = Instant::now();
        let mut tr = RateTracker::at(t0);
        tr.begin_call_at("路", "m", t0);
        tr.record_usage_delta_at("路", "m", 5760, t0 + Duration::from_secs(60));
        let snap = tr.snapshot_at(t0 + Duration::from_secs(64));
        let l = &snap.lanes[0];
        assert!(l.rate_5s < 200.0, "5s 不虚报尖峰: {l:?}");
        assert!((l.rate_1s - l.rate_5s).abs() < 30.0, "1s/5s 口径一致: {l:?}");
    }

    #[test]
    fn estimate_tokens_mirrors_frontend() {
        assert_eq!(estimate_tokens(""), 0);
        assert_eq!(estimate_tokens("hello world"), 3); // 11/4 ceil
        assert_eq!(estimate_tokens("中文测试"), 3); // 4/1.6=2.5 ceil
    }

    #[test]
    fn role_metering_and_planning_share() {
        let mut tr = RateTracker::new();
        // 主路规划 high、副路探针 low：等级随角色上屏，
        // token 按角色归属，规划占比只算四规划角色
        tr.begin_call_routed("主智能体", "m1", "plan", "high");
        tr.record_usage_delta("主智能体", "m1", 200);
        tr.record_role_tokens("plan", 200);
        tr.record_role_reasoning("plan", 150);
        tr.begin_call_routed("副智能体 1", "m2", "probe", "low");
        tr.record_usage_delta("副智能体 1", "m2", 800);
        tr.record_role_tokens("probe", 800);
        // usage 覆盖估算的负回冲不把角色账打穿
        tr.record_role_tokens("probe", -50);
        let snap = tr.snapshot();
        assert_eq!(snap.total_tokens, 1000);
        assert_eq!(snap.planning_tokens, 200);
        assert!((snap.planning_share_pct - 20.0).abs() < 1e-9);
        let plan = snap.roles.iter().find(|r| r.role == "plan").unwrap();
        assert_eq!((plan.tier.as_str(), plan.tokens, plan.reasoning_tokens, plan.calls),
            ("orchestrator", 200, 150, 1));
        let probe = snap.roles.iter().find(|r| r.role == "probe").unwrap();
        assert_eq!((probe.tier.as_str(), probe.tokens), ("worker", 750));
        let main = snap.lanes.iter().find(|l| l.lane == "主智能体").unwrap();
        assert_eq!((main.role.as_str(), main.effort.as_str()), ("plan", "high"));
        // 无调用角色不进表
        assert!(snap.roles.iter().all(|r| r.role != "verify"));
    }

    #[test]
    fn concurrent_same_lane_calls_do_not_cross_meter() {
        // 权重审计 P0：同 lane 两调用并发，usage-total
        // 基线/provisional 各记各的，不抹他路 token
        let mut tr = RateTracker::new();
        let a = tr.begin_call_routed("主智能体", "m", "correct", "high");
        let b = tr.begin_call_routed("主智能体", "m", "explore", "medium");
        let now = Instant::now();
        tr.record_est_delta_call(a, "主智能体", "m", 120, now);
        tr.record_est_delta_call(b, "主智能体", "m", 50, now);
        // A 真值累计 100 覆盖自己估算 120，B 的 50 不动
        tr.record_usage_total_call(a, "主智能体", "m", 100, now);
        assert_eq!(tr.lane_tokens("主智能体"), 150);
        // B 真值增量 80 覆盖自己估算 50
        tr.record_usage_delta_call(b, "主智能体", "m", 80, now);
        assert_eq!(tr.lane_tokens("主智能体"), 180);
        // A 重复 usage-total 不叠加；A 已有真值后估算忽略
        tr.record_usage_total_call(a, "主智能体", "m", 100, now);
        tr.record_est_delta_call(a, "主智能体", "m", 999, now);
        assert_eq!(tr.lane_tokens("主智能体"), 180);
        tr.end_call(a, false);
        tr.end_call(b, false);
        assert_eq!(tr.snapshot().total_tokens, 180);
        // 输入/耗时按角色实测
        tr.record_input("主智能体", "correct", 1000);
        tr.record_role_model_ms("correct", 2500);
        let snap = tr.snapshot();
        assert_eq!(snap.total_input_tokens, 1000);
        assert_eq!(snap.planning_input_tokens, 1000);
        let correct = snap.roles.iter()
            .find(|r| r.role == "correct").unwrap();
        assert_eq!((correct.input_tokens, correct.model_ms), (1000, 2500));
    }
}
