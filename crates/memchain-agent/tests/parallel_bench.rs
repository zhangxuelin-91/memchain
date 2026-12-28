//! 并行效率实测（mock，非真模型）：同题单路 vs 三路 vs
//! 12 路，每路固定延迟 D=300ms、流式 10 块×10 token。
//! 验收：①各路到达 spread 小（同一时刻发出不排队）
//! ②流式交错（lane-rate 事件多路交替）③12 路墙钟接近 D
//! 不是 12D ④聚合 token = 各路之和无双计。
//! 真速率取决于厂商限流，需实机真 key 测，mock 数只证并发结构。

use memchain_agent::{execute_multi_with_events, parse_slot, AgentCaller, ProgressEvent, Slot};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const D: Duration = Duration::from_millis(300);

struct MockLane {
    arrivals: Mutex<Vec<(String, Instant)>>,
}

impl AgentCaller for MockLane {
    fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String> {
        self.call_progress(slot, system, user, &|_, _| {})
    }
    fn call_progress(
        &self,
        slot: &Slot,
        system: &str,
        _user: &str,
        on_event: &(dyn Fn(&str, &str) + Sync),
    ) -> Result<String, String> {
        if system.contains("只规划不解题") {
            // 任务文本带 lanes=N（在 system 的任务段里，
            // user 不再重复塞 task），拆 N 份
            let n: usize = system
                .split("lanes=")
                .nth(1)
                .and_then(|s| s.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().ok())
                .unwrap_or(3);
            // 主路规划本身耗时 D：副路侦察与之并行（B4），
            // 墙钟不应叠加侦察时长
            std::thread::sleep(D);
            return Ok((0..n).map(|i| format!("子任务{i}")).collect::<Vec<_>>().join("\n"));
        }
        if system.contains("按黑板裁决") {
            return Ok("合并结论".into());
        }
        if system.contains("Planner/reason") {
            // 重规划不计入并行结构测量（瞬时返回无新意图）
            return Ok("无新意图".into());
        }
        if !system.contains("并行侦察") {
            self.arrivals
                .lock()
                .unwrap()
                .push((slot.provider_id.clone(), Instant::now()));
        }
        // 流式：10 块 × 30ms，每块 10 token（估算计量）
        for _ in 0..10 {
            std::thread::sleep(D / 10);
            on_event("token-est", "10");
        }
        Ok(format!("{}产出 FACT: {}已确认 | 证据：实测输出 n=1", slot.provider_id, slot.provider_id))
    }
}

fn run(lanes: usize) -> (Duration, Duration, u64, Vec<String>) {
    let mock = MockLane { arrivals: Mutex::new(Vec::new()) };
    let slots: Vec<Option<Slot>> = (0..lanes)
        .map(|i| parse_slot(&format!("p{i} / m{i}")))
        .collect();
    let rate_events: Mutex<Vec<ProgressEvent>> = Mutex::new(Vec::new());
    let t0 = Instant::now();
    let out = execute_multi_with_events(
        &mock,
        &slots,
        "auto",
        60,
        &format!("同题 lanes={lanes}"),
        &|ev| {
            if ev.kind == "lane-rate" {
                rate_events.lock().unwrap().push(ev.clone());
            }
        },
    )
    .unwrap();
    let wall = t0.elapsed();
    assert!(!out.final_text.is_empty());
    let arrivals = mock.arrivals.lock().unwrap();
    let spread = if arrivals.len() > 1 {
        let min = arrivals.iter().map(|(_, t)| *t).min().unwrap();
        let max = arrivals.iter().map(|(_, t)| *t).max().unwrap();
        max.duration_since(min)
    } else {
        Duration::ZERO
    };
    let events = rate_events.lock().unwrap();
    let agg_tokens = events.iter().map(|e| e.agg_tokens).max().unwrap_or(0);
    // 交错证据：lane-rate 事件的路名序列出现多路交替
    let lane_seq: Vec<String> = events.iter().map(|e| e.agent.clone()).collect();
    (wall, spread, agg_tokens, lane_seq)
}

#[test]
fn parallel_efficiency_1_3_12_lanes() {
    let (wall1, _, agg1, _) = run(1);
    let (wall3, spread3, agg3, _) = run(3);
    let (wall12, spread12, agg12, seq12) = run(12);
    println!("mock 并行效率（D=300ms/路，流式 100 token/路）:");
    println!("路数 | 墙钟ms | 到达spread ms | 聚合token | 聚合tok/s(墙钟均) | vs串行估算加速");
    for (n, wall, spread, agg) in [
        (1, wall1, Duration::ZERO, agg1),
        (3, wall3, spread3, agg3),
        (12, wall12, spread12, agg12),
    ] {
        println!(
            "{n} | {} | {} | {agg} | {:.0} | {:.2}x",
            wall.as_millis(),
            spread.as_millis(),
            agg as f64 / wall.as_secs_f64(),
            (wall1.as_secs_f64() * n as f64) / wall.as_secs_f64()
        );
    }
    // 墙钟接近单路 D 而不是 N*D：与同机单路实测比（吸收
    // sleep 超调/CPU 争抢），串行 12 路应约 12 倍单路墙钟
    // 多路含规划+侦察并行期+执行期两阶段（单路直答只有
    // 一阶段），口径改阶段数：3/12 路都应 <4D（串行
    // 12 路为 12D），不与单路直答硬比倍数
    assert!(wall3 < D * 4, "3 路墙钟应 <4D，实际 {wall3:?} vs 单路 {wall1:?}");
    assert!(wall12 < D * 4, "12 路墙钟应 <4D 不是 12 倍，实际 {wall12:?} vs 单路 {wall1:?}");
    assert!(wall12 * 4 < D * 12, "12 路墙钟应远小于串行 12D，实际 {wall12:?}");
    // 到达 spread 小：同一时刻发出，不是逐路排队
    assert!(spread12 < Duration::from_millis(200), "12 路到达 spread {spread12:?}");
    // 聚合 token = 各路之和（每路 100，拆解/合并估算另计在主路：
    // 主路含拆解+合并估算，故聚合 >= 路数*100 且无数量级双计）
    // 聚合含并行侦察 token（副路各 100）：12 路 = 执行
    // 1200 + 侦察 1100 + 拆解/合并估算；无数量级双计
    assert!(agg12 >= 2300 && agg12 < 2300 + 300, "agg12={agg12}");
    assert!(agg3 >= 500 && agg3 < 500 + 300, "agg3={agg3}");
    // 流式交错：事件序列里至少 6 路交替出现（不是一路跑完再下一路）
    let mut seen: Vec<&String> = Vec::new();
    for a in &seq12 {
        if !seen.contains(&a) {
            seen.push(a);
        }
        if seen.len() >= 6 {
            break;
        }
    }
    let first_six_pos = seq12
        .iter()
        .position(|a| seen.get(5).map(|s| *s == a).unwrap_or(false))
        .unwrap_or(usize::MAX);
    assert!(
        seen.len() >= 6 && first_six_pos < seq12.len() / 2,
        "流式应交错到达: seen={seen:?} pos={first_six_pos}/{}",
        seq12.len()
    );
    // 同一 test 内串行跑，避免测试并行抢 CPU 污染墙钟
    goal_early_stop_cancels_other_lanes();
    slow_lane_failure_does_not_block_others();
}

fn goal_early_stop_cancels_other_lanes() {
    // 一路 50ms 命中 GOAL，其余路流式中被 cancel 真停，
    // 总墙钟远小于慢路的 3s。
    struct RaceMock;
    impl AgentCaller for RaceMock {
        fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String> {
            self.call_progress(slot, system, user, &|_, _| {})
        }
        fn call_progress(
            &self,
            slot: &Slot,
            system: &str,
            _user: &str,
            _on_event: &(dyn Fn(&str, &str) + Sync),
        ) -> Result<String, String> {
            if system.contains("只规划不解题") {
                return Ok("方向甲\n方向乙\n方向丙".into());
            }
            if slot.provider_id == "fast" {
                std::thread::sleep(Duration::from_millis(50));
                // 模拟运行时真工具输出含 flag（GOAL 门控凭据）
                _on_event("tool-result",
                    "run_command\t0\t1\t0123456789abcdef\tflag{demo}\tflag{demo}");
                // GOAL 支撑须引用本行 FACT（带证据）：其 id 为
                // 黑板现有最大 F 编号 +1（preflight 清单占首批）
                let next = memchain_agent::guard::parse_fact_refs(_user)
                    .into_iter().max().unwrap_or(0) + 1;
                return Ok(format!(
                    "FACT: 已解出并验证 | 证据：本地校验 correct\nGOAL[F{next}]: flag{{demo}}"));
            }
            std::thread::sleep(Duration::from_secs(3));
            Ok("慢路产出".into())
        }
        fn call_cancellable(
            &self,
            slot: &Slot,
            system: &str,
            user: &str,
            on_event: &(dyn Fn(&str, &str) + Sync),
            cancel: &std::sync::atomic::AtomicBool,
        ) -> Result<String, String> {
            if system.contains("拆成") || slot.provider_id == "fast" {
                return self.call_progress(slot, system, user, on_event);
            }
            // 慢路流式轮询 cancel：置位即真停
            for _ in 0..300 {
                if cancel.load(std::sync::atomic::Ordering::SeqCst) {
                    return Err(memchain_agent::LANE_CANCELLED.to_string());
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Ok("慢路产出".into())
        }
    }
    let slots: Vec<Option<Slot>> = ["fast / m0", "slow1 / m1", "slow2 / m2"]
        .iter()
        .map(|s| parse_slot(s))
        .collect();
    let t0 = Instant::now();
    let out = execute_multi_with_events(&RaceMock, &slots, "auto", 60, "竞速题", &|_| {}).unwrap();
    let wall = t0.elapsed();
    assert!(wall < Duration::from_secs(1), "早停后墙钟应远小于慢路 3s，实际 {wall:?}");
    assert!(out.final_text.contains("flag{demo}"), "{}", out.final_text);
    assert!(
        out.steps.iter().any(|s| s.text.contains("取消早停")),
        "慢路应记已取消: {:?}",
        out.steps
    );
}

fn slow_lane_failure_does_not_block_others() {
    // 一路挂（报错）、一路慢 600ms、一路快：汇总照常完成
    struct FlakyMock;
    impl AgentCaller for FlakyMock {
        fn call(&self, slot: &Slot, system: &str, _user: &str) -> Result<String, String> {
            if system.contains("只规划不解题") {
                return Ok("甲\n乙\n丙".into());
            }
            if system.contains("按黑板裁决") {
                return Ok("合并结论".into());
            }
            match slot.provider_id.as_str() {
                "bad" => Err("限流 429".into()),
                "slow" => {
                    std::thread::sleep(Duration::from_millis(600));
                    Ok("慢路产出".into())
                }
                _ => Ok("快路产出".into()),
            }
        }
    }
    let slots: Vec<Option<Slot>> = ["main / m0", "bad / m1", "slow / m2"]
        .iter()
        .map(|s| parse_slot(s))
        .collect();
    let t0 = Instant::now();
    let out = execute_multi_with_events(&FlakyMock, &slots, "auto", 60, "题", &|_| {}).unwrap();
    assert!(out.final_text.contains("合并结论"), "{}", out.final_text); // 终检段附后
    assert!(t0.elapsed() < Duration::from_millis(1500));
    // 失败路的 intent 被其他路再认领补做或明示失败，不静默丢
    assert!(
        out.steps.iter().any(|s| s.text.contains("失败") || s.text.contains("产出")),
        "{:?}",
        out.steps
    );
}
