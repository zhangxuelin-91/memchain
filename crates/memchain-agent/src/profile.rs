//! 阶段耗时剖析（stage profiler）：多智能体一轮的墙钟到底
//! 花在哪一步。实机场景（696s / 工具 68 次 / 副2 第 10 轮 /
//! 61959 token / 聚合 133 tok/s）此前只有 lane-rate 与整步
//! 耗时，看不出 bootstrap 独跑、reason 栅栏、汇总全量重塞
//! 各吃多少。本模块只记账不改编排：每次模型调用、工具执行、
//! 黑板渲染、栅栏空等都落一条 span，终局吐瀑布表事件
//! （kind=profile），前端 trace 与复盘都能看。
//!
//! 口径（防双计）：
//! - span 时长是「资源占用」：并行路 span 可重叠，求和 > 墙钟；
//! - 瀑布表同时给墙钟与各阶段占用秒、调用次数、提示 token
//!   估算、空等（barrier idle）lane·秒，占比以占用/墙钟计，
//!   并行阶段占比可 >100% 的部分在表注里明说，不假装互斥。
//! - 首字延迟：流式调用 caller 报 ttft_ms；工具环非流式
//!   completion 无首字概念，记 model_round_ms 整轮（含预填充
//!   +生成），不编造 TTFT。

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::Instant;

/// 阶段分类（瀑布表行序即此序）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Stage {
    /// 记忆/知识检索与注入准备（routes 侧计时后报入）。
    Prep,
    /// bootstrap 主独跑拆解（副全空等）。
    Bootstrap,
    /// explore 并行执行（含路内工具环的模型轮次）。
    Explore,
    /// reason 重规划（旧口径栅栏后串行；新口径空闲路重叠）。
    Reason,
    /// 商讨轮次。
    Discuss,
    /// 分方向并行。
    Split,
    /// 汇总/合并校验/裁决（主独跑）。
    Summary,
    /// 工具执行本体（不含模型等工具结果的轮次）。
    Tool,
    /// 黑板渲染/读写。
    Board,
    /// 栅栏空等：路已做完等最慢路（lane·秒）。
    BarrierIdle,
    /// 其他模型调用（单聊式直接完成等）。
    Other,
}

impl Stage {
    pub fn label(self) -> &'static str {
        match self {
            Stage::Prep => "记忆/知识准备",
            Stage::Bootstrap => "bootstrap拆解(主独跑)",
            Stage::Explore => "explore并行执行",
            Stage::Reason => "reason重规划",
            Stage::Discuss => "商讨",
            Stage::Split => "分方向并行",
            Stage::Summary => "汇总裁决(主独跑)",
            Stage::Tool => "工具执行本体",
            Stage::Board => "黑板渲染读写",
            Stage::BarrierIdle => "栅栏空等(lane·秒)",
            Stage::Other => "其他模型调用",
        }
    }
    /// 编排 phase 名 → 阶段。未知 phase 归 Other，不丢账。
    pub fn from_phase(phase: &str) -> Stage {
        match phase {
            "拆解" | "规划中（拆解）" => Stage::Bootstrap,
            "并行执行" => Stage::Explore,
            "reason重规划" | "reason重规划（纠偏）" => Stage::Reason,
            "合并校验" | "汇总" | "裁决" | "合并汇总中" | "汇总中"
            | "汇总中（裁决）" => Stage::Summary,
            "分方向推理" => Stage::Split,
            p if p.starts_with("商讨") => Stage::Discuss,
            _ => Stage::Other,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Span {
    pub stage: Stage,
    pub agent: String,
    pub start_ms: u64,
    pub dur_ms: u64,
    /// 本 span 提示 token 估算（模型调用才有，其余 0）。
    pub prompt_tokens: u64,
}

#[derive(Debug, Default, Clone)]
pub struct StageAgg {
    pub calls: u64,
    pub dur_ms: u64,
    pub max_ms: u64,
    pub prompt_tokens: u64,
}

/// 线程安全剖析器：并行路各自记账，短锁只护 Vec 追加。
pub struct Profiler {
    t0: Instant,
    spans: Mutex<Vec<Span>>,
    /// caller 报入的细分计数：model_rounds / ttft_ms_sum /
    /// ttft_count / tool_calls 等，瀑布表附注行用。
    counters: Mutex<BTreeMap<String, u64>>,
}

impl Profiler {
    pub fn new() -> Self {
        Profiler { t0: Instant::now(), spans: Mutex::new(Vec::new()),
            counters: Mutex::new(BTreeMap::new()) }
    }
    pub fn elapsed_ms(&self) -> u64 { self.t0.elapsed().as_millis() as u64 }
    pub fn record(&self, stage: Stage, agent: &str, start_ms: u64,
                  dur_ms: u64, prompt_tokens: u64) {
        if let Ok(mut v) = self.spans.lock() {
            v.push(Span { stage, agent: agent.to_string(),
                start_ms, dur_ms, prompt_tokens });
        }
    }
    /// 计时闭包：黑板渲染等本地小活也入账（微秒级如实记 0/1ms）。
    pub fn timed<T>(&self, stage: Stage, agent: &str, f: impl FnOnce() -> T) -> T {
        let start = self.elapsed_ms();
        let out = f();
        self.record(stage, agent, start, self.elapsed_ms().saturating_sub(start), 0);
        out
    }
    pub fn count(&self, key: &str, delta: u64) {
        if let Ok(mut m) = self.counters.lock() {
            *m.entry(key.to_string()).or_insert(0) += delta;
        }
    }
    pub fn aggregate(&self) -> BTreeMap<Stage, StageAgg> {
        let mut out: BTreeMap<Stage, StageAgg> = BTreeMap::new();
        if let Ok(v) = self.spans.lock() {
            for s in v.iter() {
                let a = out.entry(s.stage).or_default();
                a.calls += 1;
                a.dur_ms += s.dur_ms;
                a.max_ms = a.max_ms.max(s.dur_ms);
                a.prompt_tokens += s.prompt_tokens;
            }
        }
        out
    }
    pub fn counter(&self, key: &str) -> u64 {
        self.counters.lock().map(|m| m.get(key).copied().unwrap_or(0))
            .unwrap_or(0)
    }
    /// 瀑布表文本（终局 profile 事件正文）：墙钟 + 各阶段
    /// 占用/次数/最长单次/提示 token + 细分计数附注。
    pub fn waterfall(&self) -> String {
        let wall = self.elapsed_ms().max(1);
        let agg = self.aggregate();
        let mut s = format!(
            "【阶段耗时剖析】墙钟 {:.1}s（占用为资源秒，并行阶段重叠求和可超墙钟；栅栏空等为 lane·秒）\n",
            wall as f64 / 1000.0);
        for (stage, a) in &agg {
            s.push_str(&format!(
                "- {}：占用 {:.1}s（{:.1}% 墙钟）· {} 次 · 最长单次 {:.1}s{}\n",
                stage.label(), a.dur_ms as f64 / 1000.0,
                a.dur_ms as f64 * 100.0 / wall as f64, a.calls,
                a.max_ms as f64 / 1000.0,
                if a.prompt_tokens > 0 {
                    format!(" · 提示≈{} tok", a.prompt_tokens)
                } else { String::new() }));
        }
        let rounds = self.counter("model_rounds");
        let tools = self.counter("tool_calls");
        let ttft_n = self.counter("ttft_count");
        if rounds > 0 || tools > 0 || ttft_n > 0 {
            s.push_str(&format!(
                "- 细分：模型 API 轮次 {} · 工具调用 {} 次{}",
                rounds, tools,
                if ttft_n > 0 {
                    format!(" · 流式首字均值 {:.0}ms（{} 次）",
                        self.counter("ttft_ms_sum") as f64 / ttft_n as f64, ttft_n)
                } else {
                    " · 工具环非流式无首字（整轮含预填充+生成）".to_string()
                }));
        }
        s.trim_end().to_string()
    }
}

impl Default for Profiler {
    fn default() -> Self { Self::new() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phase_mapping_and_waterfall() {
        assert_eq!(Stage::from_phase("拆解"), Stage::Bootstrap);
        assert_eq!(Stage::from_phase("并行执行"), Stage::Explore);
        assert_eq!(Stage::from_phase("reason重规划"), Stage::Reason);
        assert_eq!(Stage::from_phase("合并校验"), Stage::Summary);
        assert_eq!(Stage::from_phase("商讨第 3 轮（按情况）"), Stage::Discuss);
        let p = Profiler::new();
        p.record(Stage::Bootstrap, "主智能体", 0, 118_000, 4200);
        p.record(Stage::Explore, "副智能体 2", 118_000, 342_000, 9000);
        p.record(Stage::BarrierIdle, "副智能体 1", 400_000, 60_000, 0);
        p.count("model_rounds", 84);
        p.count("tool_calls", 68);
        let agg = p.aggregate();
        assert_eq!(agg[&Stage::Explore].dur_ms, 342_000);
        assert_eq!(agg[&Stage::Bootstrap].prompt_tokens, 4200);
        let w = p.waterfall();
        assert!(w.contains("bootstrap拆解"), "{w}");
        assert!(w.contains("工具调用 68 次"), "{w}");
        assert!(w.contains("栅栏空等"), "{w}");
    }
}
