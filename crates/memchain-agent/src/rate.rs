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
    /// 本次调用内 provisional 估算（等 usage 覆盖或下轮定格）。
    provisional_est: u64,
    /// 本次调用开始时的 real_tokens 基线（usage_total 覆盖用）。
    call_real_base: u64,
    /// 本次调用是否已收到 usage 真值（收到后忽略后续估算增量，
    /// 防真值+估算双计）。
    call_has_usage: bool,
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
}

#[derive(Debug)]
pub struct RateTracker {
    started: Instant,
    order: Vec<String>,
    lanes: HashMap<String, Lane>,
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
                    call_real_base: 0,
                    call_has_usage: false,
                    done: false,
                    failed: false,
                    reasoning_tokens: 0,
                    tool_ms: 0,
                    model_ms: 0,
                    samples: vec![(now, 0)],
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

    /// 每次模型调用前划界：上轮 provisional 估算定格。
    pub fn begin_call(&mut self, lane: &str, model: &str) {
        self.begin_call_at(lane, model, Instant::now());
    }
    pub fn begin_call_at(&mut self, lane: &str, model: &str, now: Instant) {
        let l = self.lane_mut(lane, model, now);
        l.est_tokens += l.provisional_est;
        l.provisional_est = 0;
        l.call_real_base = l.real_tokens;
        l.call_has_usage = false;
        l.done = false;
    }

    pub fn record_est_delta(&mut self, lane: &str, model: &str, delta: u64) {
        self.record_est_delta_at(lane, model, delta, Instant::now());
    }
    pub fn record_est_delta_at(&mut self, lane: &str, model: &str, delta: u64, now: Instant) {
        if delta == 0 {
            return;
        }
        let l = self.lane_mut(lane, model, now);
        if l.call_has_usage {
            return; // 本轮已有真值，估算增量不再叠加
        }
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
        let l = self.lane_mut(lane, model, now);
        // 本轮 provisional 估算被真值增量覆盖，不双计
        l.provisional_est = 0;
        l.real_tokens += delta;
        l.call_has_usage = true;
        l.call_real_base = l.real_tokens;
        let total = l.total();
        l.samples.push((now, total));
    }

    /// 真值累计（流式末帧 usage.completion_tokens = 本次调用
    /// 总输出）：替换本轮估算增量，重复到达只取最新真值。
    pub fn record_usage_total(&mut self, lane: &str, model: &str, total: u64) {
        self.record_usage_total_at(lane, model, total, Instant::now());
    }
    pub fn record_usage_total_at(&mut self, lane: &str, model: &str, total: u64, now: Instant) {
        let l = self.lane_mut(lane, model, now);
        l.provisional_est = 0;
        l.real_tokens = l.call_real_base + total;
        l.call_has_usage = true;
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
        let l = self.lane_mut(lane, "", now);
        l.est_tokens += l.provisional_est;
        l.provisional_est = 0;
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
        RateSnapshot {
            total_tokens: lanes.iter().map(|l| l.tokens).sum(),
            agg_rate_1s: agg(Duration::from_secs(1)),
            agg_rate_5s: agg(Duration::from_secs(5)),
            elapsed_secs: now.duration_since(self.started).as_secs_f64(),
            estimated: lanes.iter().any(|l| l.estimated),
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
}
