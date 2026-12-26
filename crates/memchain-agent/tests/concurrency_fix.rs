//! 并发取证 mock 实测（双路一快一慢）：启动时刻差、墙钟、
//! 聚合曲线时间戳序列、长尾剪枝、主路可见与规划占比。
//! 非真模型：只证并发结构与计量口径，真实速率需实机真 key。

use memchain_agent::{
    execute_multi_with_events, parse_slot, AgentCaller, ProgressEvent, Slot,
    LANE_CANCELLED,
};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

struct Mock {
    kind: &'static str,
    arrivals: Mutex<Vec<(String, Instant)>>,
}

impl Mock {
    fn slow(&self, on_event: &(dyn Fn(&str, &str) + Sync),
            cancel: &AtomicBool) -> Result<String, String> {
        // 慢路：每 50ms 出 20 token 估算，最多跑 5s；
        // cancel 置位即停（真 caller 在 chunk/轮次边界同理）
        for _ in 0..100 {
            if cancel.load(Ordering::SeqCst) {
                return Err(LANE_CANCELLED.to_string());
            }
            std::thread::sleep(Duration::from_millis(50));
            on_event("token-est", "20");
            on_event("reasoning-est", "12");
        }
        Ok("慢路终于做完".into())
    }
}

impl AgentCaller for Mock {
    fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String> {
        self.call_progress(slot, system, user, &|_, _| {})
    }
    fn call_cancellable(
        &self,
        slot: &Slot,
        system: &str,
        _user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
        cancel: &AtomicBool,
    ) -> Result<String, String> {
        self.arrivals
            .lock()
            .unwrap()
            .push((format!("{}:{}", slot.provider_id, system.chars().take(12).collect::<String>()), Instant::now()));
        match self.kind {
            "discuss" => {
                if system.contains("综合商讨") {
                    on_event("token-usage", "120");
                    Ok("裁决结论".into())
                } else if slot.provider_id == "fast" {
                    std::thread::sleep(Duration::from_millis(50));
                    on_event("token-usage", "300");
                    on_event("reasoning-usage", "180");
                    on_event("tool-time", "30");
                    on_event("model-time", "50");
                    Ok("【收敛】同意已有结论".into())
                } else {
                    self.slow(on_event, cancel)
                }
            }
            "execute" => {
                if system.contains("只规划不解题") {
                    on_event("token-usage", "90");
                    Ok("FACT: 分诊完成 | 证据：题面\nINTENT[F1]: 子任务甲\nINTENT[F1]: 子任务乙\nINTENT[F1]: 子任务丙".into())
                } else if system.contains("按黑板裁决") {
                    on_event("token-usage", "150");
                    Ok("合并交付".into())
                } else if slot.provider_id == "slow" {
                    self.slow(on_event, cancel)
                } else {
                    std::thread::sleep(Duration::from_millis(50));
                    on_event("token-usage", "800");
                    on_event("reasoning-usage", "500");
                    on_event("tool-time", "20");
                    on_event("model-time", "50");
                    Ok(format!("FACT: {}已确认 | 证据：实测", slot.provider_id))
                }
            }
            _ => {
                // split
                if system.contains("只输出子任务列表") {
                    on_event("token-usage", "60");
                    Ok("方向甲\n方向乙\n方向丙".into())
                } else if system.contains("汇总") {
                    on_event("token-usage", "150");
                    Ok("汇总交付".into())
                } else if slot.provider_id == "slow" {
                    self.slow(on_event, cancel)
                } else {
                    std::thread::sleep(Duration::from_millis(50));
                    on_event("token-usage", "800");
                    Ok(format!("{}完成", slot.provider_id))
                }
            }
        }
    }
}

fn slots(list: &[&str]) -> Vec<Option<Slot>> {
    list.iter().map(|s| parse_slot(s)).collect()
}

#[test]
fn fast_slow_concurrency_mock() {
    std::env::set_var("MEMCHAIN_STRAGGLER_GRACE_MS", "300");

    // ---- 1 商讨：快路收敛、慢路独跑被剪枝，主路全程可见 ----
    let mock = Mock { kind: "discuss", arrivals: Mutex::new(Vec::new()) };
    let events: Mutex<Vec<(u128, ProgressEvent)>> = Mutex::new(Vec::new());
    let t0 = Instant::now();
    let out = execute_multi_with_events(
        &mock,
        &slots(&["main / m0", "fast / m1", "slow / m2"]),
        "discuss",
        1800,
        "商讨方案",
        &|ev| events.lock().unwrap().push((t0.elapsed().as_millis(), ev.clone())),
    )
    .unwrap();
    let wall = t0.elapsed();
    let evs = events.lock().unwrap();
    println!("== 商讨一快一慢（宽限300ms）墙钟 {}ms ==", wall.as_millis());
    println!("t_ms | agent | kind/phase | tokens | agg | agg5s | reasoning | toolMs | modelMs");
    for (t, ev) in evs.iter().filter(|(_, e)| e.kind == "lane-rate") {
        println!("{t} | {} | {} | {} | {} | {:.0} | {} | {} | {}",
            ev.agent, ev.phase, ev.tokens, ev.agg_tokens, ev.agg_rate_5s,
            ev.reasoning_tokens, ev.tool_ms, ev.model_ms);
    }
    // 主路第一帧即在表且标等事实
    let first_main = evs.iter().find(|(_, e)| e.kind == "lane-rate" && e.agent == "主智能体")
        .expect("主智能体必须在速率表");
    assert!(first_main.1.phase.contains("等事实"), "{}", first_main.1.phase);
    assert!(first_main.0 < 100, "主路开局即上表");
    // 两副同时启动（到达差 <150ms），不是串行发言
    let arrivals = mock.arrivals.lock().unwrap();
    let fast_at = arrivals.iter().find(|(p, _)| p.starts_with("fast")).unwrap().1;
    let slow_at = arrivals.iter().find(|(p, _)| p.starts_with("slow")).unwrap().1;
    let spread = fast_at.duration_since(slow_at.min(fast_at))
        .max(slow_at.duration_since(slow_at.min(fast_at)));
    println!("两副启动时刻差 {}ms", spread.as_millis());
    assert!(spread < Duration::from_millis(150), "真并发启动 spread={spread:?}");
    drop(arrivals);
    assert!(wall < Duration::from_secs(2),
        "慢路 5s 应被剪枝，墙钟 {wall:?}（旧串行商讨至少 5s+）");
    assert!(out.steps.iter().any(|s| s.text.contains("长尾剪枝")),
        "剪枝明示: {:?}", out.steps);
    assert_eq!(out.final_text, "裁决结论");
    let share = evs.iter().find(|(_, e)| e.text.contains("主智能体 token"))
        .expect("主路占比上报");
    println!("商讨 {}", share.1.text);
    drop(evs);

    // ---- 2 分工执行：快路完成、慢路独跑剪枝、规划占比小头 ----
    let mock = Mock { kind: "execute", arrivals: Mutex::new(Vec::new()) };
    let events: Mutex<Vec<(u128, ProgressEvent)>> = Mutex::new(Vec::new());
    let t0 = Instant::now();
    let out = execute_multi_with_events(
        &mock,
        &slots(&["main / m0", "fast / m1", "slow / m2"]),
        "execute",
        1800,
        "大任务",
        &|ev| events.lock().unwrap().push((t0.elapsed().as_millis(), ev.clone())),
    )
    .unwrap();
    let wall = t0.elapsed();
    let evs = events.lock().unwrap();
    println!("== 分工一快一慢墙钟 {}ms ==", wall.as_millis());
    for (t, ev) in evs.iter().filter(|(_, e)| e.kind == "lane-rate") {
        println!("{t} | {} | {} | tok={} agg={} agg5s={:.0}",
            ev.agent, ev.phase, ev.tokens, ev.agg_tokens, ev.agg_rate_5s);
    }
    assert!(wall < Duration::from_secs(2), "慢路剪枝墙钟 {wall:?}");
    assert!(out.steps.iter().any(|s| s.text.contains("长尾剪枝")));
    assert!(out.final_text.starts_with("合并交付")
        && out.final_text.contains("护栏检查"), "{}", out.final_text);
    let share = evs.iter().find(|(_, e)| e.text.contains("主智能体 token"))
        .expect("主路占比上报");
    println!("分工 {}", share.1.text);
    // 规划 token（拆解90）占总量小头 <15%
    let total = evs.iter().filter(|(_, e)| e.kind == "lane-rate")
        .map(|(_, e)| e.agg_tokens).max().unwrap();
    assert!(90.0 / total as f64 <= 0.15, "规划占比 90/{total}");
    drop(evs);

    // ---- 3 分方向：多数完成、慢路剪枝 ----
    let mock = Mock { kind: "split", arrivals: Mutex::new(Vec::new()) };
    let t0 = Instant::now();
    let out = execute_multi_with_events(
        &mock,
        &slots(&["main / m0", "fast / m1", "fast2 / m2", "slow / m3"]),
        "split",
        1800,
        "大任务",
        &|_| {},
    )
    .unwrap();
    let wall = t0.elapsed();
    println!("== 分方向多数完成墙钟 {}ms ==", wall.as_millis());
    assert!(wall < Duration::from_secs(2), "慢路剪枝墙钟 {wall:?}");
    assert!(out.steps.iter().any(|s| s.text.contains("长尾剪枝")),
        "{:?}", out.steps);
    assert_eq!(out.final_text, "汇总交付");

    std::env::remove_var("MEMCHAIN_STRAGGLER_GRACE_MS");
}
