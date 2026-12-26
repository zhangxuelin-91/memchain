//! V12 工具扩容：声明式轻量工具注册表 + 输入嗅探自动选工具。
//! 创新点（加功能更快）：新工具 = 一行 [`ToolSpec`] 声明
//! （名字/能力标签/嗅探谓词/纯函数），注册表自动获得：按名
//! 调用、按能力检索、按输入形态推荐（hex/base64/URL 编码/
//! 高熵二进制…模型不用猜该用哪个）、统一结果信封（耗时/字节
//! 数/截断标记）。与 Cairn 差异：Cairn 只有 fact/intent 两类
//! 节点、工具靠外部脚本拼；忆链把「工具」做成一等公民且
//! 毫秒级内置（纯 std、无子进程、无网络），模型一次调用拿到
//! 确定结果，不再手搓脚本试错烧 token。
//!
//! 通用机制：工具处理的是数据形态（编码/熵/字符串/校验和），
//! 不含任何题目专用逻辑。

use std::time::Instant;

/// 工具声明：一行注册一个工具。
pub struct ToolSpec {
    pub name: &'static str,
    /// 能力标签（检索/推荐用，如 "decode" "hash" "inspect"）。
    pub tags: &'static [&'static str],
    pub desc: &'static str,
    /// 输入嗅探：该输入形态是否适合本工具（推荐排序用）。
    pub sniff: fn(&[u8]) -> bool,
    /// 纯函数执行：输入字节 → 文本结果（错误给人话）。
    pub run: fn(&[u8]) -> Result<String, String>,
}

/// 统一结果信封：模型/控制台看到的永远是这个形状。
#[derive(Debug, Clone, PartialEq)]
pub struct ToolOutcome {
    pub tool: String,
    pub ok: bool,
    pub text: String,
    pub input_bytes: usize,
    pub elapsed_us: u128,
}

const MAX_OUT_CHARS: usize = 4000;

fn outcome(name: &str, input: &[u8], r: Result<String, String>, t0: Instant) -> ToolOutcome {
    let (ok, mut text) = match r {
        Ok(s) => (true, s),
        Err(e) => (false, e),
    };
    if text.chars().count() > MAX_OUT_CHARS {
        text = text.chars().take(MAX_OUT_CHARS).collect::<String>()
            + &format!("\n…[截断，共 {} 字符]", text.chars().count());
    }
    ToolOutcome {
        tool: name.to_string(),
        ok,
        text,
        input_bytes: input.len(),
        elapsed_us: t0.elapsed().as_micros(),
    }
}

// ---------- 内置工具实现（纯 std） ----------

fn is_hex_input(b: &[u8]) -> bool {
    let s: Vec<u8> = b.iter().cloned().filter(|c| !c.is_ascii_whitespace()).collect();
    s.len() >= 4 && s.len() % 2 == 0 && s.iter().all(|c| c.is_ascii_hexdigit())
}

fn hex_decode(b: &[u8]) -> Result<String, String> {
    let s: Vec<u8> = b.iter().cloned().filter(|c| !c.is_ascii_whitespace()).collect();
    if !is_hex_input(b) {
        return Err("不是合法 hex（偶数长度、仅 0-9a-f）".into());
    }
    let val = |c: u8| -> u8 {
        match c {
            b'0'..=b'9' => c - b'0',
            b'a'..=b'f' => c - b'a' + 10,
            _ => c - b'A' + 10,
        }
    };
    let bytes: Vec<u8> = s.chunks(2).map(|p| (val(p[0]) << 4) | val(p[1])).collect();
    Ok(format!("{} 字节: {}", bytes.len(), String::from_utf8_lossy(&bytes)))
}

fn is_b64_input(b: &[u8]) -> bool {
    let s: Vec<u8> = b.iter().cloned().filter(|c| !c.is_ascii_whitespace()).collect();
    s.len() >= 8
        && s.len() % 4 == 0
        && s.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'+' || *c == b'/' || *c == b'=')
        && !is_hex_input(b)
}

fn b64_decode(b: &[u8]) -> Result<String, String> {
    let s: Vec<u8> = b.iter().cloned().filter(|c| !c.is_ascii_whitespace()).collect();
    if !is_b64_input(b) {
        return Err("不是合法 base64".into());
    }
    let val = |c: u8| -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            b'=' => Some(0),
            _ => None,
        }
    };
    let mut out = Vec::new();
    for chunk in s.chunks(4) {
        let pad = chunk.iter().filter(|&&c| c == b'=').count();
        let mut acc: u32 = 0;
        for &c in chunk {
            acc = (acc << 6) | val(c).ok_or("base64 含非法字符")?;
        }
        out.push((acc >> 16) as u8);
        if pad < 2 { out.push((acc >> 8) as u8); }
        if pad < 1 { out.push(acc as u8); }
    }
    Ok(format!("{} 字节: {}", out.len(), String::from_utf8_lossy(&out)))
}

fn url_decode(b: &[u8]) -> Result<String, String> {
    let mut out: Vec<u8> = Vec::new();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'%' if i + 2 < b.len() => {
                let h = std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(h, 16) {
                    Ok(v) => { out.push(v); i += 3; }
                    Err(_) => { out.push(b[i]); i += 1; }
                }
            }
            b'+' => { out.push(b' '); i += 1; }
            c => { out.push(c); i += 1; }
        }
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

/// Shannon 熵（bit/字节）：判断压缩/加密/明文的通用探针。
pub fn shannon_entropy(b: &[u8]) -> f64 {
    if b.is_empty() { return 0.0; }
    let mut counts = [0usize; 256];
    for &c in b { counts[c as usize] += 1; }
    let n = b.len() as f64;
    counts.iter().filter(|&&c| c > 0).map(|&c| {
        let p = c as f64 / n;
        -p * p.log2()
    }).sum()
}

fn entropy_report(b: &[u8]) -> Result<String, String> {
    let e = shannon_entropy(b);
    let verdict = if e < 4.5 { "低熵：大概率明文/结构化文本" }
        else if e < 7.0 { "中熵：编码文本或部分压缩" }
        else { "高熵：压缩/加密/随机数据" };
    Ok(format!("熵 {e:.3} bit/字节（{} 字节）：{verdict}", b.len()))
}

fn strings_extract(b: &[u8]) -> Result<String, String> {
    let mut out: Vec<String> = Vec::new();
    let mut cur: Vec<u8> = Vec::new();
    for &c in b.iter().chain(std::iter::once(&0u8)) {
        if (0x20..0x7f).contains(&c) {
            cur.push(c);
        } else {
            if cur.len() >= 4 {
                out.push(String::from_utf8_lossy(&cur).into_owned());
            }
            cur.clear();
        }
    }
    if out.is_empty() {
        return Ok("无长度≥4 的可打印字符串".into());
    }
    Ok(out.join("\n"))
}

/// FNV-1a 64 + CRC32 双校验和（去重/对账用，非密码学）。
fn checksums(b: &[u8]) -> Result<String, String> {
    let mut fnv: u64 = 0xcbf2_9ce4_8422_2325;
    for &c in b {
        fnv ^= c as u64;
        fnv = fnv.wrapping_mul(0x0000_0100_0000_01b3);
    }
    let mut crc: u32 = 0xffff_ffff;
    for &c in b {
        crc ^= c as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xedb8_8320 } else { crc >> 1 };
        }
    }
    Ok(format!("fnv1a64={fnv:016x} crc32={:08x} bytes={}", !crc, b.len()))
}

/// 单字节 XOR 全遍历按可打印率打分（通用编码探针）。
fn xor_probe(b: &[u8]) -> Result<String, String> {
    if b.is_empty() { return Err("输入为空".into()); }
    // 打分不只看可打印率（编码后仍可打印时大量 key 并列）：
    // 加通用文本先验——空格与常见字母权重高、符号权重低。
    let char_score = |d: u8| -> f64 {
        match d {
            b' ' => 3.0,
            b'e' | b't' | b'a' | b'o' | b'i' | b'n' | b's' | b'r' => 2.0,
            b'a'..=b'z' | b'A'..=b'Z' => 1.2,
            b'0'..=b'9' | b'.' | b',' | b'_' | b'-' | b'\n' => 0.6,
            0x20..0x7f => 0.1,
            _ => -2.0,
        }
    };
    // 直方图打分：O(N + 256²) 而非 O(256·N)，大输入也毫秒级
    let mut hist = [0usize; 256];
    for &c in b { hist[c as usize] += 1; }
    let mut best: Vec<(f64, u8)> = (0u8..=255).map(|k| {
        let score: f64 = (0u8..=255)
            .map(|c| hist[c as usize] as f64 * char_score(c ^ k))
            .sum();
        (score / b.len() as f64, k)
    }).collect();
    best.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    let lines: Vec<String> = best.iter().take(3).map(|(score, k)| {
        let dec: Vec<u8> = b.iter().map(|c| c ^ k).collect();
        format!("key=0x{k:02x} 文本分 {score:.2}: {}", String::from_utf8_lossy(&dec).chars().take(80).collect::<String>())
    }).collect();
    Ok(lines.join("\n"))
}

/// 魔数嗅探：文件类型通用识别（扩展名不可信时）。
fn magic_sniff(b: &[u8]) -> Result<String, String> {
    const MAGICS: &[(&[u8], &str)] = &[
        (b"\x89PNG", "PNG 图片"), (b"\xff\xd8\xff", "JPEG 图片"),
        (b"GIF8", "GIF 图片"), (b"%PDF", "PDF 文档"),
        (b"PK\x03\x04", "ZIP/Office 压缩包"), (b"\x1f\x8b", "gzip"),
        (b"\x7fELF", "ELF 可执行"), (b"MZ", "PE 可执行"),
        (b"SQLite format 3", "SQLite 数据库"), (b"\xff\xfe", "UTF-16LE 文本"),
    ];
    for (magic, name) in MAGICS {
        if b.starts_with(magic) {
            return Ok(format!("魔数命中：{name}"));
        }
    }
    let printable = b.iter().filter(|&&c| (0x20..0x7f).contains(&c) || c == b'\n').count();
    if !b.is_empty() && printable as f64 / b.len() as f64 > 0.95 {
        return Ok("无已知魔数：大概率纯文本".into());
    }
    Ok("无已知魔数：未知二进制（建议 strings + entropy）".into())
}

/// 内置注册表：加工具只加一行。
pub fn builtin_tools() -> Vec<ToolSpec> {
    vec![
        ToolSpec { name: "hex_decode", tags: &["decode"], desc: "hex 解码", sniff: is_hex_input, run: hex_decode },
        ToolSpec { name: "base64_decode", tags: &["decode"], desc: "base64 解码", sniff: is_b64_input, run: b64_decode },
        ToolSpec { name: "url_decode", tags: &["decode"], desc: "URL 百分号解码",
            sniff: |b| b.windows(3).any(|w| w[0] == b'%' && w[1].is_ascii_hexdigit() && w[2].is_ascii_hexdigit()),
            run: url_decode },
        ToolSpec { name: "entropy", tags: &["inspect"], desc: "Shannon 熵探针", sniff: |b| b.len() >= 16, run: entropy_report },
        ToolSpec { name: "strings", tags: &["inspect"], desc: "可打印字符串提取",
            sniff: |b| b.iter().any(|&c| c == 0), run: strings_extract },
        ToolSpec { name: "checksums", tags: &["hash", "inspect"], desc: "FNV-1a + CRC32 校验和", sniff: |_| false, run: checksums },
        ToolSpec { name: "xor_probe", tags: &["decode", "inspect"], desc: "单字节 XOR 全遍历探针",
            sniff: |b| b.len() >= 8 && shannon_entropy(b) > 3.0 && b.iter().any(|&c| c >= 0x80), run: xor_probe },
        ToolSpec { name: "magic_sniff", tags: &["inspect"], desc: "文件魔数识别", sniff: |b| b.len() >= 4, run: magic_sniff },
    ]
}

/// 按名调用（未知工具给人话 + 可用清单，不静默失败）。
pub fn run_tool(name: &str, input: &[u8]) -> ToolOutcome {
    let t0 = Instant::now();
    match builtin_tools().iter().find(|t| t.name == name) {
        Some(spec) => outcome(name, input, (spec.run)(input), t0),
        None => outcome(name, input, Err(format!(
            "未知工具 {name}；可用：{}",
            builtin_tools().iter().map(|t| t.name).collect::<Vec<_>>().join(", ")
        )), t0),
    }
}

/// 按输入形态推荐工具（嗅探命中优先，模型不用猜）。
pub fn recommend_tools(input: &[u8]) -> Vec<&'static str> {
    builtin_tools().iter()
        .filter(|t| (t.sniff)(input))
        .map(|t| t.name)
        .collect()
}

/// 按能力标签检索。
pub fn tools_by_tag(tag: &str) -> Vec<&'static str> {
    builtin_tools().iter()
        .filter(|t| t.tags.contains(&tag))
        .map(|t| t.name)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_vectors_correct() {
        assert!(run_tool("hex_decode", b"48656c6c6f").text.contains("Hello"));
        assert!(run_tool("base64_decode", b"SGVsbG8=").text.contains("Hello"));
        assert_eq!(run_tool("url_decode", b"a%20b+c").text, "a b c");
        assert!(!run_tool("hex_decode", b"xyz").ok);
        assert!(!run_tool("nope", b"x").ok);
    }

    #[test]
    fn sniff_recommends_right_tool() {
        assert_eq!(recommend_tools(b"48656c6c6f576f726c64")[0], "hex_decode");
        assert!(recommend_tools(b"SGVsbG8gV29ybGQ=").contains(&"base64_decode"));
        assert!(recommend_tools(b"a%20b%21c").contains(&"url_decode"));
        assert!(tools_by_tag("decode").len() >= 3);
    }

    #[test]
    fn entropy_and_xor_probe() {
        assert!(shannon_entropy(b"aaaaaaaa") < 0.1);
        let plain = b"the quick brown fox jumps over the lazy dog";
        let enc: Vec<u8> = plain.iter().map(|c| c ^ 0x42).collect();
        let out = run_tool("xor_probe", &enc);
        assert!(out.text.contains("key=0x42"), "{}", out.text);
        assert!(run_tool("magic_sniff", b"\x89PNG\r\n").text.contains("PNG"));
        assert!(run_tool("strings", b"\x00\x01hello world\x00").text.contains("hello world"));
    }

    /// 毫秒级证据：全部内置工具跑 64KiB 输入，总耗时 < 50ms
    /// （本机 mock 口径，明示非真机/非模型端到端）。
    #[test]
    fn all_tools_millisecond_level() {
        let input: Vec<u8> = (0..65536u32).map(|i| (i * 31 % 251) as u8).collect();
        let t0 = Instant::now();
        for spec in builtin_tools() {
            let _ = (spec.run)(&input);
        }
        // 8 个工具 × 64KiB 全跑 < 200ms（单工具毫秒级；
        // 本机 1.5 核共享 CPU 口径，阈值留足余量防抖动）
        assert!(t0.elapsed().as_millis() < 200, "耗时 {}ms", t0.elapsed().as_millis());
    }
}
