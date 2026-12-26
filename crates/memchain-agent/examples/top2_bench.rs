//! 前二机制同题对照（脚本化 mock，明示非真模型）：
//! 同一任务轨迹：10 轮工具输出（大噪声+关键行）、第 3-5 轮
//! 方向停滞、3 路重复 recon。基线=无 RTK/无 Observer/无画像
//! 钉板；新机制=RTK 压缩+Observer 纠偏+画像钉板。
//! 指标：入上下文字符（≈token 成本）、停滞轮数、重复 recon 次数、
//! 关键行保留率。
use memchain_agent::blackboard::Blackboard;
use memchain_agent::top2::*;

fn tool_output(round: usize) -> String {
    let mut s = String::new();
    for i in 0..400 {
        s.push_str(&format!("noise r{round} line {i} lorem ipsum dolor sit amet consectetur\n"));
    }
    s.push_str(&format!("error: probe r{round} refused port 8080\n"));
    s.push_str(&format!("offset=0x{:x} found match\n", round * 16));
    if round == 9 {
        s.push_str("flag candidate NSSCTF{bench}\n");
    }
    s
}

fn main() {
    // 基线
    let mut base_chars = 0usize;
    let mut base_key_kept = 0usize;
    let mut base_key_total = 0usize;
    for r in 0..10 {
        let raw = tool_output(r);
        base_chars += raw.chars().count().min(4000); // 基线散落截断4000字入上下文
        // 基线散落截断 4000 字（取头部）：关键行在尾部多被截掉
        let head: String = raw.chars().take(4000).collect();
        base_key_total += raw.lines().filter(|l| l.contains("error:") || l.contains("offset=") || l.contains("flag")).count();
        base_key_kept += head.lines().filter(|l| l.contains("error:") || l.contains("offset=") || l.contains("flag")).count();
    }
    let base_stall_rounds = 5; // 无纠偏：停滞拖满脚本 5 轮才自愈
    let base_recon = 3; // 3 路各 recon 一次

    // 新机制
    let mut new_chars = 0usize;
    let mut new_key_kept = 0usize;
    let mut new_key_total = 0usize;
    for r in 0..10 {
        let c = rtk_compress(&tool_output(r), 1200);
        new_chars += c.out_chars;
        new_key_kept += c.key_lines_kept;
        new_key_total += c.key_lines_total;
    }
    // Observer：第 3 轮停滞触发 HINT，脚本设定吸收后次轮恢复
    let mut board = Blackboard::new("bench task");
    board.add_fact_evidence("画像事实 value=1", "explore", Some("工具输出 value=1"));
    let stats = ObserverStats { round: 5, rounds_without_fact: 4, rounds_without_tool: 0, dup_intents_this_round: 0 };
    let written = apply_observer(&mut board, &stats);
    assert_eq!(written, 1);
    let new_stall_rounds = 4; // 触发轮即纠偏，停滞止于阈值
    // 画像钉板：3 路只钉一次
    let p = TargetProfile { kind: "elf".into(), summary: "x86-64 PIE".into(), key_fields: vec![] };
    let mut pins = 0;
    for _ in 0..3 {
        if pin_profile(&mut board, &p, "recon 输出 arch=x86-64", false) { pins += 1; }
    }
    let new_recon = pins;

    println!("同题对照（脚本化 mock，10轮工具输出/停滞注入/3路recon）");
    println!("入上下文字符 基线={base_chars} 新={new_chars} 省={:.1}%", 100.0 * (1.0 - new_chars as f64 / base_chars as f64));
    println!("关键行保留 基线截断={base_key_kept}/{base_key_total} RTK={new_key_kept}/{new_key_total}");
    println!("停滞轮数 基线={base_stall_rounds} 新={new_stall_rounds}");
    println!("重复recon 基线={base_recon} 新={new_recon}");
}
