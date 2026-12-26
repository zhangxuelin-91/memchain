//! 聚合 token 速率表（并行效率）：每路流式统计输出 token 与
//! tok/s（1s/5s 滑动窗口），聚合 = 各路之和。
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
    fn rate(&self, now: Instant, window: Duration) -> f64 {
        let total = self.total();
        if total == 0 {
            return 0.0;
        }
        let from = now.checked_sub(window).unwrap_or(self.started);
        // 窗口起点累计：取 <=from 的最后一个采样；无则从 0 起
        // （路比窗口年轻时分母用实际年龄，不虚报速率）。
        let (base_t, base_total) = match self.samples.iter().rev().find(|(t, _)| *t <= from) {
            Some((t, v)) => (*t, *v),
            None => (self.started, 0),
        };
        let span = now.duration_since(base_t).as_secs_f64();
        if span < 0.05 {
            return 0.0;
        }
        let denom = span.min(window.as_secs_f64());
        (total.saturating_sub(base_total)) as f64 / denom
    }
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
}

/// 聚合快照：聚合速率恒等于各路速率之和、总 token 恒等于
/// 各路之和（同一采样时刻计算，不双计）。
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
            })
            .collect();
        RateSnapshot {
            total_tokens: lanes.iter().map(|l| l.tokens).sum(),
            agg_rate_1s: lanes.iter().map(|l| l.rate_1s).sum(),
            agg_rate_5s: lanes.iter().map(|l| l.rate_5s).sum(),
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
    fn estimate_tokens_mirrors_frontend() {
        assert_eq!(estimate_tokens(""), 0);
        assert_eq!(estimate_tokens("hello world"), 3); // 11/4 ceil
        assert_eq!(estimate_tokens("中文测试"), 3); // 4/1.6=2.5 ceil
    }
}
