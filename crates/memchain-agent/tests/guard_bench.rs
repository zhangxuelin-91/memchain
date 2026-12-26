//! 聪明护栏 mock 同题对照验收（非真模型）：
//! ①漏检率：20 个埋雷题面（缺入口/缺 flag 形态/缺验证），
//!   旧路（无 preflight）检出 0，护栏清单检出率；
//! ②假结论拦截：10 个假 GOAL（无引用/引题面/引清单/
//!   引无证据 fact/自评复核），旧谓词（有非 origin 引用
//!   即算）放行数 vs 护栏拦截数；
//! ③阶梯墙钟/token：同题简单/中等/难题三档 mock 路
//!   （每路睡 60ms、产出定长），按 TierPlan 选路并行，
//!   对照「一律全路+两轮串行精修」基线；
//! ④完整性：埋缺文件/缺参数/无 flag 的输出检出。
//! mock 数只证结构（清单/谓词/并行），不证真模型变聪明。

use memchain_agent::guard::*;
use memchain_agent::{estimate_tokens, Blackboard};
use std::time::{Duration, Instant};

#[test]
fn guard_mock_bench() {
    // ① 漏检率：埋雷题面
    let traps = [
        "CTF 拿 flag", "pwn 题拿 flag", "crypto 解密拿 flag",
        "逆向这个程序拿 flag", "web 注入拿 flag", "取证分析拿 flag",
        "CTF 附件 chall.zip 拿 flag", "pwn 附件 pwn.elf 拿 flag{...}",
        "分析附件 data.pcap", "修复这个 bug 并跑测试",
        "CTF 拿 flag，形态 CTF{...}", "解密密文拿 flag，附件 cipher.txt",
        "逆向 crackme.exe", "web 接口注入，http://x.test 拿 flag",
        "CTF nc 127.0.0.1 9999 拿 flag", "分析 report.pdf 附件",
        "重构数据库接口方案", "pwn 堆溢出拿 flag，附件 heap.elf 形态 flag{...}",
        "crypto RSA 解密，附件 rsa.py", "取证内存镜像拿 flag",
    ];
    let mut detected = 0usize;
    let mut total_missing = 0usize;
    for t in traps {
        let pf = build_preflight(t, &[]);
        // 埋雷判定：清单五项齐 + 缺项被明示（或本无缺项且
        // 验证方式已定）才算「考虑到了」
        let lines = pf.checklist_lines();
        assert_eq!(lines.len(), 5);
        total_missing += pf.missing.len();
        if pf.verify_method.is_some() || !pf.missing.is_empty() {
            detected += 1;
        }
    }
    println!("①漏检对照（20 埋雷题面）: 旧路无清单检出 0/20；护栏清单覆盖 {detected}/20，明示缺项共 {total_missing} 条");
    assert_eq!(detected, 20, "每题要么验证方式已定、要么缺项明示，不许静默漏");

    // ② 假结论拦截
    let mut board = Blackboard::new("CTF 拿 flag 附件 chall.zip");
    let pf = build_preflight("CTF 拿 flag 附件 chall.zip", &[]);
    let seed_ids = pf.seed_board(&mut board);
    board.ingest("FACT: 我猜变换是异或\nFACT: 实测异或 0x3c | 证据：本地往返验证一致，独立复现 correct", "路1");
    let guess_id = board.facts.len() - 2;
    let real_id = board.facts.len() - 1;
    // 旧谓词模拟：有非 origin 引用即算达成
    let old_accepts = |refs: &[usize]| refs.iter().any(|r| *r != 0);
    let fake_cases: Vec<Vec<usize>> = vec![
        vec![], vec![0], vec![seed_ids[0]], vec![seed_ids[1]],
        vec![seed_ids[2]], vec![guess_id], vec![0, seed_ids[3]],
        vec![999], vec![seed_ids[4]], vec![guess_id, 0],
    ];
    let mut old_pass = 0usize;
    let mut guard_block = 0usize;
    for refs in &fake_cases {
        if old_accepts(refs) { old_pass += 1; }
        let mut b = board.clone();
        let ref_str = refs.iter().map(|r| format!("F{r}")).collect::<Vec<_>>().join(",");
        b.ingest(&format!("GOAL[{ref_str}]: flag{{fake}}"), "路1");
        if b.goal.is_none() { guard_block += 1; }
    }
    // 自评复核不算确认 / 异源外部证据才确认
    assert!(matches!(verify_claim(&board, "路1", &[real_id], Some(("路1", "我查过了"))),
                     Verdict::Unverified(_)));
    assert_eq!(verify_claim(&board, "路1", &[real_id], Some(("校验器", "correct"))),
               Verdict::Confirmed);
    // 真结论不误拦
    let mut b = board.clone();
    b.record_tool_event("路1", "run_command", "correct flag{real}", false);
    b.ingest(&format!("GOAL[F{real_id}]: flag{{real}}"), "路1");
    assert!(b.goal.is_some(), "带证据真结论不得误拦");
    println!("②假结论对照（10 假 GOAL）: 旧谓词放行 {old_pass}/10；护栏拦截 {guard_block}/10；真结论放行 1/1；自评复核=未确认");
    assert_eq!(guard_block, 10);
    assert!(old_pass >= 8, "旧谓词确实会放行多数假结论: {old_pass}");

    // ④ 完整性埋雷
    let spec = OutputSpec {
        expected_files: vec!["solve.py".into(), "flag.txt".into()],
        required_params: vec!["port".into(), "host".into()],
        require_citation: true, expect_flag: true,
    };
    let issues = check_output("结论：搞定了 solve.py", &spec, Some(&board));
    println!("④完整性埋雷检出 {} 项: {}", issues.len(), issues.join("；"));
    assert!(issues.len() >= 5, "{issues:?}");

    // ③ 阶梯墙钟/token：每路睡 60ms 产出定长文本
    fn run_lanes(lanes: usize, refine_serial: usize) -> (Duration, u64) {
        let t0 = Instant::now();
        let out_tokens: u64 = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..lanes).map(|i| scope.spawn(move || {
                std::thread::sleep(Duration::from_millis(60));
                estimate_tokens(&format!("路{i} 产出：已实测事实与证据说明，结论带引用。"))
            })).collect();
            handles.into_iter().map(|h| h.join().unwrap()).sum()
        });
        // 串行精修轮（基线空泛自查也烧一轮一路）
        let mut refine_tokens = 0u64;
        for _ in 0..refine_serial {
            std::thread::sleep(Duration::from_millis(60));
            refine_tokens += estimate_tokens("精修一轮：再检查一遍输出。");
        }
        (t0.elapsed(), out_tokens + refine_tokens)
    }
    let simple = Tier::Simple.plan();
    let medium = Tier::Medium.plan();
    let hard = Tier::Hard.plan();
    let (w_simple, t_simple) = run_lanes(simple.max_lanes, simple.refine_rounds);
    let (w_medium, t_medium) = run_lanes(medium.max_lanes, medium.refine_rounds);
    let (w_hard, t_hard) = run_lanes(6, hard.refine_rounds); // 难题全路以 6 路计
    // 基线：简单题也一律 6 路 + 2 轮串行精修
    let (w_base, t_base) = run_lanes(6, 2);
    println!("③阶梯 mock（60ms/路）:");
    println!("档位 | 路数 | 精修轮 | 墙钟ms | token(估)");
    println!("简单 | {} | {} | {} | {}", simple.max_lanes, simple.refine_rounds, w_simple.as_millis(), t_simple);
    println!("中等 | {} | {} | {} | {}", medium.max_lanes, medium.refine_rounds, w_medium.as_millis(), t_medium);
    println!("难题 | 6 | {} | {} | {}", hard.refine_rounds, w_hard.as_millis(), t_hard);
    println!("基线(简单题全路+2轮) | 6 | 2 | {} | {}", w_base.as_millis(), t_base);
    assert!(w_simple < w_base / 2, "简单档墙钟应远小于全路基线: {w_simple:?} vs {w_base:?}");
    assert!(t_simple * 3 < t_base, "简单档 token 应远小于基线");
    assert!(w_medium <= w_hard, "中等档不慢于难题档");
}
