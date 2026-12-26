//! 内置轻量侦察工具（recon_file）：确定性、零外部依赖、
//! 跨题通用。替代比赛机上常缺的 file/strings/xxd/checksec/
//! binwalk 基础层：魔数定型、熵、字符串、内嵌签名偏移、
//! ELF/PE 保护位、图片尺寸、ZIP 条目、pcap 头。
//! 重工具（sage/ghidra/gdb 等）仍走 env_check 检测+引导安装，
//! 本模块只做秒回的确定性画像，输出有界防爆上下文。

const SIGS: &[(&str, &[u8])] = &[
    ("ELF", b"\x7fELF"), ("PE/MZ", b"MZ"), ("ZIP", b"PK\x03\x04"),
    ("ZIP空包", b"PK\x05\x06"), ("gzip", b"\x1f\x8b"), ("xz", b"\xfd7zXZ\x00"),
    ("7z", b"7z\xbc\xaf\x27\x1c"), ("rar", b"Rar!\x1a\x07"),
    ("PNG", b"\x89PNG\r\n\x1a\n"), ("JPEG", b"\xff\xd8\xff"),
    ("GIF", b"GIF8"), ("PDF", b"%PDF"), ("SQLite", b"SQLite format 3\0"),
    ("WASM", b"\0asm"), ("pcap", b"\xd4\xc3\xb2\xa1"), ("pcapng", b"\x0a\x0d\x0d\x0a"),
    ("tar/ustar", b"ustar"), ("class", b"\xca\xfe\xba\xbe"),
    ("dex", b"dex\n"), ("zstd", b"\x28\xb5\x2f\xfd"), ("bzip2", b"BZh"),
];

pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
        0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
        0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
        0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
        0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
        0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
        0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
        0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    let mut h: [u32; 8] = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    let bitlen = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 { msg.push(0); }
    msg.extend_from_slice(&bitlen.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 { w[i] = u32::from_be_bytes([chunk[i*4],chunk[i*4+1],chunk[i*4+2],chunk[i*4+3]]); }
        for i in 16..64 {
            let s0 = w[i-15].rotate_right(7) ^ w[i-15].rotate_right(18) ^ (w[i-15] >> 3);
            let s1 = w[i-2].rotate_right(17) ^ w[i-2].rotate_right(19) ^ (w[i-2] >> 10);
            w[i] = w[i-16].wrapping_add(s0).wrapping_add(w[i-7]).wrapping_add(s1);
        }
        let (mut a,mut b,mut c,mut d,mut e,mut f,mut g,mut hh) = (h[0],h[1],h[2],h[3],h[4],h[5],h[6],h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh=g; g=f; f=e; e=d.wrapping_add(t1); d=c; c=b; b=a; a=t1.wrapping_add(t2);
        }
        for (i,v) in [a,b,c,d,e,f,g,hh].iter().enumerate() { h[i] = h[i].wrapping_add(*v); }
    }
    h.iter().map(|v| format!("{v:08x}")).collect()
}

fn entropy(data: &[u8]) -> f64 {
    if data.is_empty() { return 0.0; }
    let mut counts = [0usize; 256];
    for &b in data { counts[b as usize] += 1; }
    let n = data.len() as f64;
    counts.iter().filter(|&&c| c > 0).map(|&c| { let p = c as f64 / n; -p * p.log2() }).sum()
}

fn strings_of(data: &[u8], min: usize, cap: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = Vec::new();
    for &b in data {
        if (0x20..0x7f).contains(&b) { cur.push(b); } else {
            if cur.len() >= min { out.push(String::from_utf8_lossy(&cur).into_owned()); if out.len() >= cap { return out; } }
            cur.clear();
        }
    }
    if cur.len() >= min && out.len() < cap { out.push(String::from_utf8_lossy(&cur).into_owned()); }
    // UTF-16LE
    let mut cur16 = Vec::new();
    let mut i = 0;
    while i + 1 < data.len() && out.len() < cap {
        if (0x20..0x7f).contains(&data[i]) && data[i+1] == 0 { cur16.push(data[i]); i += 2; } else {
            if cur16.len() >= min { out.push(format!("[utf16] {}", String::from_utf8_lossy(&cur16))); }
            cur16.clear(); i += 1;
        }
    }
    out
}

fn u16le(d: &[u8], o: usize) -> u16 { d.get(o..o+2).map(|s| u16::from_le_bytes([s[0],s[1]])).unwrap_or(0) }
fn u32le(d: &[u8], o: usize) -> u32 { d.get(o..o+4).map(|s| u32::from_le_bytes([s[0],s[1],s[2],s[3]])).unwrap_or(0) }
fn u16be(d: &[u8], o: usize) -> u16 { d.get(o..o+2).map(|s| u16::from_be_bytes([s[0],s[1]])).unwrap_or(0) }
fn u32be(d: &[u8], o: usize) -> u32 { d.get(o..o+4).map(|s| u32::from_be_bytes([s[0],s[1],s[2],s[3]])).unwrap_or(0) }

fn elf_info(d: &[u8], lines: &mut Vec<String>) {
    let class = if d.get(4) == Some(&2) { 64 } else { 32 };
    let le = d.get(5) != Some(&2);
    let rd16 = |o: usize| if le { u16le(d,o) } else { u16be(d,o) };
    let rd32 = |o: usize| if le { u32le(d,o) } else { u32be(d,o) };
    let etype = rd16(16);
    let machine = rd16(18);
    let mname = match machine { 3=>"x86", 62=>"x86-64", 40=>"ARM", 183=>"AArch64", 243=>"RISC-V", 8=>"MIPS", _=>"?" };
    lines.push(format!("ELF{class} {} {mname} type={} ({})", if le {"LE"} else {"BE"}, etype,
        match etype { 2=>"EXEC 非PIE", 3=>"DYN PIE/共享库", 1=>"REL 目标文件", _=>"?" }));
    // program headers: GNU_STACK(0x6474e551) flags, GNU_RELRO(0x6474e552)
    let (phoff, phentsize, phnum) = if class == 64 {
        (u64::from_le_bytes(d.get(32..40).and_then(|s| s.try_into().ok()).unwrap_or([0;8])) as usize, rd16(54) as usize, rd16(56) as usize)
    } else { (rd32(28) as usize, rd16(42) as usize, rd16(44) as usize) };
    let (mut nx, mut relro) = (None, false);
    for i in 0..phnum.min(128) {
        let o = phoff + i * phentsize;
        let ptype = rd32(o);
        let flags = if class == 64 { rd32(o + 4) } else { rd32(o + 24) };
        if ptype == 0x6474_e551 { nx = Some(flags & 1 == 0); }
        if ptype == 0x6474_e552 { relro = true; }
    }
    let canary = d.windows(15).any(|w| w == b"__stack_chk_fail".as_slice());
    let fortify = d.windows(4).any(|w| w == b"_chk".as_slice());
    lines.push(format!("保护: PIE={} NX={} RELRO={} Canary={} FORTIFY痕迹={}",
        etype == 3, nx.map(|v| if v {"开"} else {"关(栈可执行)"}).unwrap_or("无GNU_STACK"),
        if relro {"有(全/半需readelf确认BIND_NOW)"} else {"无"},
        if canary {"有"} else {"未见"}, fortify));
}

fn pe_info(d: &[u8], lines: &mut Vec<String>) {
    let pe = u32le(d, 0x3c) as usize;
    if d.get(pe..pe+4) != Some(b"PE\0\0".as_slice()) { lines.push("MZ 头但无 PE 签名（DOS 程序或伪装）".into()); return; }
    let machine = u16le(d, pe + 4);
    let nsec = u16le(d, pe + 6);
    let opt_size = u16le(d, pe + 20) as usize;
    let opt = pe + 24;
    let magic = u16le(d, opt);
    let dll_chars = u16le(d, opt + if magic == 0x20b { 70 } else { 70 });
    lines.push(format!("PE machine=0x{machine:04x} 节数={nsec} {} ASLR={} NX={}",
        if magic == 0x20b {"PE32+"} else {"PE32"},
        dll_chars & 0x40 != 0, dll_chars & 0x100 != 0));
    let mut secs = Vec::new();
    for i in 0..(nsec as usize).min(32) {
        let o = opt + opt_size + i * 40;
        if let Some(name) = d.get(o..o+8) {
            secs.push(String::from_utf8_lossy(name).trim_end_matches('\0').to_string());
        }
    }
    if !secs.is_empty() { lines.push(format!("节: {}", secs.join(" "))); }
}

fn zip_entries(d: &[u8]) -> Vec<String> {
    // 中央目录扫描（不解压）：PK\x01\x02 + 文件名长在 +28
    let mut out = Vec::new();
    let mut i = 0;
    while i + 46 <= d.len() && out.len() < 100 {
        if &d[i..i+4] == b"PK\x01\x02" {
            let nlen = u16le(d, i + 28) as usize;
            let elen = u16le(d, i + 30) as usize;
            let clen = u16le(d, i + 32) as usize;
            let usize_ = u32le(d, i + 24);
            if let Some(name) = d.get(i+46..i+46+nlen) {
                out.push(format!("{}（{} 字节）", String::from_utf8_lossy(name), usize_));
            }
            i += 46 + nlen + elen + clen;
        } else { i += 1; }
    }
    out
}

/// 生成有界侦察报告。total 为文件全长（data 可能只是前段）。
pub fn recon_report(name: &str, data: &[u8], total: u64) -> String {
    let mut lines = Vec::new();
    let truncated = (data.len() as u64) < total;
    lines.push(format!("【recon {name}】大小 {total} 字节{}，sha256({})={}",
        if truncated { format!("（只读前 {} 字节画像）", data.len()) } else { String::new() },
        if truncated { "前段" } else { "全文" }, sha256_hex(data)));
    let kind = SIGS.iter().find(|(_, s)| data.starts_with(s)).map(|(n, _)| *n)
        .unwrap_or(if data.iter().take(4096).all(|&b| b == 9 || b == 10 || b == 13 || (0x20..0x7f).contains(&b)) { "纯文本/ASCII" } else { "未知二进制" });
    lines.push(format!("魔数定型: {kind}；熵 {:.2}/8（>7.5 疑加密/压缩）；可打印占比 {:.0}%",
        entropy(&data[..data.len().min(262_144)]),
        100.0 * data.iter().filter(|&&b| (0x20..0x7f).contains(&b) || b == 10).count() as f64 / data.len().max(1) as f64));
    lines.push(format!("头64字节 hex: {}", data.iter().take(64).map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(" ")));
    match kind {
        "ELF" => elf_info(data, &mut lines),
        "PE/MZ" => pe_info(data, &mut lines),
        "PNG" if data.len() >= 26 => lines.push(format!("PNG {}x{} 位深{} 色型{}", u32be(data,16), u32be(data,20), data[24], data[25])),
        "GIF" if data.len() >= 10 => lines.push(format!("GIF {}x{}", u16le(data,6), u16le(data,8))),
        "ZIP" | "ZIP空包" => { let e = zip_entries(data); if !e.is_empty() { lines.push(format!("ZIP 条目 {} 个: {}", e.len(), e.join("、"))); } }
        "pcap" if data.len() >= 24 => lines.push(format!("pcap 链路类型 {}（1=以太网）", u32le(data,20))),
        _ => {}
    }
    // 内嵌签名（binwalk-lite）：跳过 0 偏移自身
    // 单趟扫描按首字节分发（朴素逐签名 windows 是 O(n×签名数)，
    // 1MB 实测 285ms；单趟后毫秒级）
    let mut embedded = Vec::new();
    let mut per_sig = [0usize; 32];
    for i in 1..data.len() {
        for (idx, (n, sig)) in SIGS.iter().enumerate() {
            if sig.len() < 3 || per_sig[idx] >= 8 || data[i] != sig[0] { continue; }
            if data[i..].starts_with(sig) {
                embedded.push(format!("{n}@{i:#x}"));
                per_sig[idx] += 1;
            }
        }
        if embedded.len() >= 40 { break; }
    }
    if !embedded.is_empty() {
        embedded.truncate(40);
        lines.push(format!("内嵌签名偏移: {}", embedded.join(" ")));
    }
    let strs = strings_of(&data[..data.len().min(4_000_000)], 5, 400);
    let interesting: Vec<&String> = strs.iter().filter(|s| {
        let l = s.to_ascii_lowercase();
        ["flag","http","/bin/","password","secret","key","token","usage","error","correct","wrong","congrat"]
            .iter().any(|k| l.contains(k))
    }).take(30).collect();
    lines.push(format!("字符串共 {} 条（≥5字符，上限400）", strs.len()));
    if !interesting.is_empty() {
        lines.push(format!("关键字符串: {}", interesting.iter().map(|s| s.chars().take(120).collect::<String>()).collect::<Vec<_>>().join(" | ")));
    }
    let sample: Vec<String> = strs.iter().take(40).map(|s| s.chars().take(100).collect()).collect();
    if !sample.is_empty() { lines.push(format!("字符串样本: {}", sample.join(" | "))); }
    lines.push("下一步: 按题型用专用工具深挖（env_check 看清单）；本画像为确定性内置工具结果，可直接引用为事实。".into());
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sha256_vector() {
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }
    #[test]
    fn recon_elf_and_embedded() {
        let mut d = vec![0u8; 128];
        d[0..4].copy_from_slice(b"\x7fELF"); d[4] = 2; d[5] = 1;
        d[16..18].copy_from_slice(&3u16.to_le_bytes());
        d[18..20].copy_from_slice(&62u16.to_le_bytes());
        d.extend_from_slice(b"hello flag{test} world\0PK\x03\x04rest");
        let r = recon_report("a.out", &d, d.len() as u64);
        assert!(r.contains("ELF64") && r.contains("PIE=true") && r.contains("ZIP@"), "{r}");
        assert!(r.contains("flag{test}"));
    }
    #[test]
    fn recon_latency_ms() {
        // 毫秒级响应实测：1MB 伪二进制画像 20 次取中位
        let mut d = vec![0u8; 1_000_000];
        for (i, b) in d.iter_mut().enumerate() { *b = (i * 31 % 251) as u8; }
        d[0..4].copy_from_slice(b"\x7fELF");
        let mut times = Vec::new();
        for _ in 0..20 {
            let t = std::time::Instant::now();
            let r = recon_report("big.bin", &d, d.len() as u64);
            assert!(r.contains("ELF"));
            times.push(t.elapsed().as_secs_f64() * 1000.0);
        }
        times.sort_by(|a, b| a.partial_cmp(b).unwrap());
        eprintln!("recon 1MB median {:.2}ms p95 {:.2}ms", times[10], times[19]);
        assert!(times[10] < 100.0, "median {}ms", times[10]);
    }
    #[test]
    fn recon_text_and_zip() {
        let r = recon_report("x.txt", b"hello world\nsecond line\n", 24);
        assert!(r.contains("纯文本"));
        let mut z = b"PK\x03\x04".to_vec();
        z.extend_from_slice(&[0u8; 42]);
        z.extend_from_slice(b"PK\x01\x02");
        let mut cd = vec![0u8; 42];
        cd[24..28].copy_from_slice(&5u32.to_le_bytes());
        cd[28..30].copy_from_slice(&5u16.to_le_bytes());
        z.extend_from_slice(&cd);
        z.extend_from_slice(b"a.txt");
        let r = recon_report("x.zip", &z, z.len() as u64);
        assert!(r.contains("a.txt"), "{r}");
    }
}
