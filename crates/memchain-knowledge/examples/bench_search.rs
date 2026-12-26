//! 检索基准：1000 次 search 总耗时（release 运行）。
//! cargo run --release -p memchain-knowledge --example bench_search
use memchain_knowledge::search;
use std::hint::black_box;
use std::time::Instant;

fn main() {
    let cases: &[(&[&str], &str)] = &[
        (&["ctf"], "SQL注入 怎么拿 flag"),
        (&["ctf", "security"], "ECDSA nonce 重用 私钥 恢复"),
        (&["ctf"], "堆利用 tcache safe-linking 绕过"),
        (&["security"], "异常登录 撞库 处置 会话冻结"),
        (&["ctf"], "MT19937 624 个输出 状态克隆"),
        (&[], "代码 性能 优化 缓存 失效"),
        (&["ops"], "inode 耗尽 小文件 清理"),
        (&["ctf"], "SSTI 模板注入 过滤 绕过 payload"),
        (&["ai"], "RAG 检索 召回 评估 分块"),
        (&["ctf", "security", "coding"], "反序列化 链 构造 gadget"),
    ];
    // 预热（也触发静态索引 OnceLock 构建，不计入计时）
    let mut checksum = 0usize;
    for i in 0..50 {
        let (d, q) = cases[i % cases.len()];
        checksum += search(d, q, 6).len();
    }
    let n = 1000usize;
    let t0 = Instant::now();
    for i in 0..n {
        let (d, q) = cases[i % cases.len()];
        let hits = black_box(search(black_box(d), black_box(q), 6));
        checksum += hits.len();
        if let Some(h) = hits.first() {
            checksum += h.title.len();
        }
    }
    let el = t0.elapsed();
    println!(
        "bench_search: {n} searches in {:.2} ms ({:.1} us/search), checksum={checksum}",
        el.as_secs_f64() * 1000.0,
        el.as_secs_f64() * 1e6 / n as f64
    );
}
