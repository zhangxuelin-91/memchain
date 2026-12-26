//! 附件压缩包解压（内置工具 extract_archive 的真实现）：
//! zip（store/deflate）/ tar / tar.gz / tgz / gz 单文件。
//! 不引 zip/tar crate：解析口径自控——条目路径防穿越
//! （绝对路径/盘符/`..` 一律拒）、链接条目拒、加密 zip 拒、
//! 条目数与解压总量封顶防炸弹；落盘逐条走 [`Sandbox`]
//! write_bytes，权限档（view 拒写、workspace 限工作区）
//! 与其它写文件同口径，不另开后门。7z/rar 不支持，如实
//! 报错让模型改用 run_command 调本机工具。

use std::io::Read;
use std::path::{Path, PathBuf};

use crate::sandbox::Sandbox;

/// 压缩包本体读入上限（附件落盘上限 20MB，这里给工作区
/// 里已有的大包留余量；再大让模型用 run_command 流式解）。
pub const MAX_ARCHIVE_BYTES: u64 = 64_000_000;
/// 条目数上限（防条目炸弹把工作区刷爆）。
pub const MAX_ENTRIES: usize = 5_000;
/// 解压总量上限（防 zip 炸弹）。
pub const MAX_TOTAL_OUT: u64 = 512_000_000;
/// 单条目解压上限。
pub const MAX_ENTRY_OUT: u64 = 256_000_000;

/// 解压结果：落盘相对清单（dest 内相对路径 + 字节数）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractReport {
    pub dest: PathBuf,
    pub files: Vec<(String, u64)>,
    pub total_bytes: u64,
}

/// 条目路径清洗：反斜杠转正斜杠，拒绝绝对路径、盘符、
/// `..` 段与空路径；`.` 段折叠。返回 dest 内相对路径。
fn safe_rel(name: &str) -> Result<PathBuf, String> {
    let norm = name.replace('\\', "/");
    if norm.starts_with('/') || norm.starts_with("//") {
        return Err(format!("压缩包条目是绝对路径，已拒绝解压：{name}"));
    }
    let bytes = norm.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return Err(format!("压缩包条目带盘符，已拒绝解压：{name}"));
    }
    let mut out = PathBuf::new();
    for seg in norm.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                return Err(format!(
                    "压缩包条目含 .. 穿越路径，已拒绝解压：{name}"
                ));
            }
            s => out.push(s),
        }
    }
    if out.as_os_str().is_empty() {
        return Err(format!("压缩包条目路径为空，已拒绝解压：{name}"));
    }
    Ok(out)
}

struct Sink<'a> {
    sb: &'a Sandbox,
    dest: PathBuf,
    files: Vec<(String, u64)>,
    total: u64,
}

impl Sink<'_> {
    fn put(&mut self, name: &str, data: &[u8]) -> Result<(), String> {
        if self.files.len() >= MAX_ENTRIES {
            return Err(format!(
                "压缩包条目超过 {MAX_ENTRIES} 个，已停止解压（已解出 {} 个）",
                self.files.len()
            ));
        }
        if data.len() as u64 > MAX_ENTRY_OUT {
            return Err(format!(
                "条目 {name} 解压后超过 {}MB，已拒绝",
                MAX_ENTRY_OUT / 1_000_000
            ));
        }
        self.total = self.total.saturating_add(data.len() as u64);
        if self.total > MAX_TOTAL_OUT {
            return Err(format!(
                "压缩包解压总量超过 {}MB（疑似压缩炸弹），已停止",
                MAX_TOTAL_OUT / 1_000_000
            ));
        }
        let rel = safe_rel(name)?;
        let target = self.dest.join(&rel);
        self.sb
            .write_bytes(&target, data)
            .map_err(|e| format!("解压写入 {} 失败：{e}", rel.display()))?;
        self.files
            .push((rel.to_string_lossy().replace('\\', "/"), data.len() as u64));
        Ok(())
    }
}

/// 解压 `path` 到 `dest`（相对路径以工作区为基准，同沙箱口径）。
pub fn extract_archive(
    sb: &Sandbox,
    path: &Path,
    dest: &Path,
) -> Result<ExtractReport, String> {
    let bytes = sb
        .read_bytes_capped(path, MAX_ARCHIVE_BYTES)
        .map_err(|e| format!("压缩包读不了：{e}"))?;
    let dest_abs = sb
        .resolve(dest, true)
        .map_err(|e| format!("解压目标目录不合法：{e}"))?;
    let mut sink = Sink {
        sb,
        dest: dest_abs.clone(),
        files: Vec::new(),
        total: 0,
    };
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    if bytes.starts_with(b"PK\x03\x04") || bytes.starts_with(b"PK\x05\x06") {
        walk_zip(&bytes, &|_| true, &mut |name, data| sink.put(name, data))?;
    } else if bytes.starts_with(&[0x1f, 0x8b]) {
        // gzip：.tar.gz/.tgz 内层是 tar；.gz 单文件剥 .gz 落盘
        let mut dec = flate2::read::GzDecoder::new(&bytes[..]);
        let mut inner = Vec::new();
        dec.by_ref()
            .take(MAX_TOTAL_OUT + 1)
            .read_to_end(&mut inner)
            .map_err(|e| format!("gzip 解压失败：{e}"))?;
        if inner.len() as u64 > MAX_TOTAL_OUT {
            return Err("gzip 解压总量超限（疑似压缩炸弹），已停止".into());
        }
        if name.ends_with(".tar.gz") || name.ends_with(".tgz")
            || looks_like_tar(&inner)
        {
            extract_tar(&inner, &mut sink)?;
        } else {
            let stem = name.strip_suffix(".gz").unwrap_or("解压文件");
            sink.put(stem, &inner)?;
        }
    } else if looks_like_tar(&bytes) || name.ends_with(".tar") {
        extract_tar(&bytes, &mut sink)?;
    } else if bytes.starts_with(b"7z\xbc\xaf\x27\x1c")
        || bytes.starts_with(b"Rar!")
    {
        // 7z/rar 无内置解码器：调本机 7z/unrar/bsdtar 兜底
        // （附件照常收、落盘给路径；本机没装工具如实报错并
        // 给安装指引，不假装解开）
        return extract_external(sb, path, &dest_abs);
    } else {
        return Err(format!(
            "认不出压缩格式（{}）：内置只解 zip/tar/tar.gz/tgz/gz",
            if name.is_empty() { "无文件名" } else { &name }
        ));
    }
    if sink.files.is_empty() {
        return Err("压缩包里没有可解出的文件（空包或只有目录）".into());
    }
    Ok(ExtractReport {
        dest: dest_abs,
        total_bytes: sink.total,
        files: sink.files,
    })
}

/// shell 参数引用：unix 单引号、Windows 双引号（路径含
/// 空格/中文附件名常见；引号本身转义/剔除防注入）。
fn shell_quote(s: &str) -> String {
    #[cfg(windows)]
    {
        format!("\"{}\"", s.replace('"', ""))
    }
    #[cfg(not(windows))]
    {
        format!("'{}'", s.replace('\'', "'\\''"))
    }
}

/// 7z/rar 外部工具解压：依次试 7z / 7zz / unrar / bsdtar，
/// 任一成功且 dest 里真有文件才算解开；全失败汇总原因 +
/// 安装指引。权限：exec 走沙箱（view 拒、workspace cwd
/// 限工作区），dest 已过 resolve 写判定。
fn extract_external(
    sb: &Sandbox,
    path: &Path,
    dest: &Path,
) -> Result<ExtractReport, String> {
    let src = sb
        .resolve(path, false)
        .map_err(|e| format!("压缩包路径不合法：{e}"))?;
    std::fs::create_dir_all(dest)
        .map_err(|e| format!("解压目标目录建不起来：{e}"))?;
    let q_src = shell_quote(&src.to_string_lossy());
    let q_dest = shell_quote(&dest.to_string_lossy());
    let attempts: Vec<String> = vec![
        format!("7z x -y -o{q_dest} {q_src}"),
        format!("7zz x -y -o{q_dest} {q_src}"),
        format!("unrar x -o+ {q_src} {q_dest}/"),
        format!("bsdtar -xf {q_src} -C {q_dest}"),
    ];
    let mut errors: Vec<String> = Vec::new();
    for cmd in &attempts {
        match sb.exec(
            cmd,
            None,
            Some(std::time::Duration::from_secs(120)),
        ) {
            Ok(out) if out.code == Some(0) => {
                // 真有文件落 dest 才算成功（工具空转不算）
                let mut files = Vec::new();
                let mut total = 0u64;
                collect_files(dest, dest, &mut files, &mut total);
                if !files.is_empty() {
                    return Ok(ExtractReport {
                        dest: dest.to_path_buf(),
                        files,
                        total_bytes: total,
                    });
                }
                errors.push(format!("{cmd} 退出 0 但没解出文件"));
            }
            Ok(out) => {
                let tail: String = format!("{}{}", out.stdout, out.stderr)
                    .chars()
                    .rev()
                    .take(200)
                    .collect::<String>()
                    .chars()
                    .rev()
                    .collect();
                errors.push(format!("{cmd} 退出 {:?}：{tail}", out.code));
            }
            Err(e) => errors.push(format!("{cmd} 未执行：{e}")),
        }
    }
    Err(format!(
        "7z/rar 本机没有可用解压工具（已试 7z/7zz/unrar/bsdtar）：{}。装 7-Zip 后重试（Windows: winget install 7zip.7zip），或让用户转 zip 再发；附件本身已落工作区，路径可用。",
        errors.join("；")
    ))
}

fn collect_files(
    root: &Path,
    dir: &Path,
    files: &mut Vec<(String, u64)>,
    total: &mut u64,
) {
    if files.len() >= MAX_ENTRIES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.is_dir() {
            collect_files(root, &p, files, total);
        } else if let Ok(meta) = entry.metadata() {
            *total = total.saturating_add(meta.len());
            files.push((
                p.strip_prefix(root)
                    .unwrap_or(&p)
                    .to_string_lossy()
                    .replace('\\', "/"),
                meta.len(),
            ));
            if files.len() >= MAX_ENTRIES {
                return;
            }
        }
    }
}

fn looks_like_tar(bytes: &[u8]) -> bool {
    bytes.len() >= 512 && &bytes[257..262] == b"ustar"
}

// ---------- zip ----------

fn u16le(b: &[u8], off: usize) -> u16 {
    u16::from_le_bytes([b[off], b[off + 1]])
}
fn u32le(b: &[u8], off: usize) -> u32 {
    u32::from_le_bytes([b[off], b[off + 1], b[off + 2], b[off + 3]])
}

pub(crate) fn crc32(data: &[u8]) -> u32 {
    let mut table = [0u32; 256];
    for (i, slot) in table.iter_mut().enumerate() {
        let mut c = i as u32;
        for _ in 0..8 {
            c = if c & 1 != 0 { 0xEDB8_8320 ^ (c >> 1) } else { c >> 1 };
        }
        *slot = c;
    }
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in data {
        crc = table[((crc ^ byte as u32) & 0xFF) as usize] ^ (crc >> 8);
    }
    crc ^ 0xFFFF_FFFF
}

/// 只读内存里取 zip 条目（Office 文档抽文本用，见 doctext）：
/// `want` 命中的条目才解压（嵌入图片等大条目不进内存），
/// 单条目/总量封顶防炸弹，口径与解压一致（加密/链接/CRC）。
pub fn read_zip_entries(
    bytes: &[u8],
    want: &dyn Fn(&str) -> bool,
    max_entry: u64,
    max_total: u64,
) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut out: Vec<(String, Vec<u8>)> = Vec::new();
    let mut total: u64 = 0;
    walk_zip(bytes, want, &mut |name, data| {
        if data.len() as u64 > max_entry {
            return Err(format!(
                "条目 {name} 解压后超过 {}MB，已拒绝读取",
                max_entry / 1_000_000
            ));
        }
        total = total.saturating_add(data.len() as u64);
        if total > max_total {
            return Err(format!(
                "文档内部条目解压总量超过 {}MB（疑似压缩炸弹），已停止",
                max_total / 1_000_000
            ));
        }
        out.push((name.to_string(), data.to_vec()));
        Ok(())
    })?;
    Ok(out)
}

/// 遍历 zip 中央目录：`want(name)` 为假的条目只校验目录
/// 结构、不解压数据；命中的解压+CRC 校验后回调。
fn walk_zip(
    bytes: &[u8],
    want: &dyn Fn(&str) -> bool,
    on_entry: &mut dyn FnMut(&str, &[u8]) -> Result<(), String>,
) -> Result<(), String> {
    // 找 EOCD（尾部扫描，注释最长 64KB）
    let scan = bytes.len().min(65_557);
    let tail = &bytes[bytes.len() - scan..];
    let eocd_rel = tail
        .windows(4)
        .rposition(|w| w == b"PK\x05\x06")
        .ok_or("zip 中央目录找不到（文件可能损坏或截断）")?;
    let eocd = bytes.len() - scan + eocd_rel;
    if eocd + 22 > bytes.len() {
        return Err("zip 中央目录截断".into());
    }
    let count = u16le(bytes, eocd + 10) as usize;
    let cd_size = u32le(bytes, eocd + 12) as usize;
    let cd_off = u32le(bytes, eocd + 16) as usize;
    if count == 0xFFFF || cd_off == 0xFFFF_FFFF || cd_size == 0xFFFF_FFFF {
        return Err("zip64 大包内置解压不支持：用 run_command 调本机工具解".into());
    }
    if cd_off.checked_add(cd_size).map_or(true, |end| end > bytes.len()) {
        return Err("zip 中央目录越界（文件可能损坏）".into());
    }
    let mut off = cd_off;
    for _ in 0..count {
        if off + 46 > bytes.len() || &bytes[off..off + 4] != b"PK\x01\x02" {
            return Err("zip 中央目录条目损坏".into());
        }
        let flags = u16le(bytes, off + 8);
        let method = u16le(bytes, off + 10);
        let crc = u32le(bytes, off + 16);
        let comp_size = u32le(bytes, off + 20) as usize;
        let raw_size = u32le(bytes, off + 24) as u64;
        let name_len = u16le(bytes, off + 28) as usize;
        let extra_len = u16le(bytes, off + 30) as usize;
        let comment_len = u16le(bytes, off + 32) as usize;
        let ext_attrs = u32le(bytes, off + 38);
        let local_off = u32le(bytes, off + 42) as usize;
        let name_start = off + 46;
        let name_end = name_start + name_len;
        if name_end + extra_len + comment_len > bytes.len() {
            return Err("zip 中央目录条目越界".into());
        }
        // 文件名：UTF-8 标记或按 UTF-8 容错解（GBK 名会乱码但不丢文件）
        let name = String::from_utf8_lossy(&bytes[name_start..name_end]).into_owned();
        off = name_end + extra_len + comment_len;
        if name.ends_with('/') {
            continue; // 目录条目，落文件时自动建父目录
        }
        if !want(&name) {
            continue; // 不需要的条目不解压（Office 嵌入媒体等）
        }
        if flags & 0x1 != 0 {
            return Err(format!("条目 {name} 已加密，内置解压不支持加密 zip"));
        }
        // unix 符号链接（external attrs 高 16 位文件类型 0o120000）
        if (ext_attrs >> 16) & 0o170000 == 0o120000 {
            return Err(format!("条目 {name} 是符号链接，已拒绝解压"));
        }
        if raw_size > MAX_ENTRY_OUT {
            return Err(format!(
                "条目 {name} 解压后 {} 字节，超过单条目上限，已拒绝",
                raw_size
            ));
        }
        // 本地头定位数据区
        if local_off + 30 > bytes.len()
            || &bytes[local_off..local_off + 4] != b"PK\x03\x04"
        {
            return Err(format!("条目 {name} 本地头损坏"));
        }
        let l_name = u16le(bytes, local_off + 26) as usize;
        let l_extra = u16le(bytes, local_off + 28) as usize;
        let data_start = local_off + 30 + l_name + l_extra;
        let data_end = data_start
            .checked_add(comp_size)
            .filter(|end| *end <= bytes.len())
            .ok_or_else(|| format!("条目 {name} 数据越界（文件截断）"))?;
        let comp = &bytes[data_start..data_end];
        let data: Vec<u8> = match method {
            0 => comp.to_vec(),
            8 => {
                let mut dec = flate2::read::DeflateDecoder::new(comp);
                let mut out = Vec::with_capacity(raw_size.min(1 << 20) as usize);
                dec.by_ref()
                    .take(MAX_ENTRY_OUT + 1)
                    .read_to_end(&mut out)
                    .map_err(|e| format!("条目 {name} deflate 解压失败：{e}"))?;
                out
            }
            m => {
                return Err(format!(
                    "条目 {name} 压缩方法 {m} 内置不支持（只支持 store/deflate）"
                ));
            }
        };
        if data.len() as u64 != raw_size {
            return Err(format!(
                "条目 {name} 解压大小对不上（期望 {raw_size}，实际 {}），包可能损坏",
                data.len()
            ));
        }
        if crc32(&data) != crc {
            return Err(format!("条目 {name} CRC 校验失败，包可能损坏"));
        }
        on_entry(&name, &data)?;
    }
    Ok(())
}

// ---------- tar ----------

fn tar_octal(field: &[u8]) -> u64 {
    // GNU base-256：首字节高位置位
    if field.first().map_or(false, |b| b & 0x80 != 0) {
        let mut v: u64 = (field[0] & 0x7F) as u64;
        for &b in &field[1..] {
            v = v.saturating_mul(256).saturating_add(b as u64);
        }
        return v;
    }
    let text: String = field
        .iter()
        .take_while(|b| **b != 0 && **b != b' ')
        .map(|b| *b as char)
        .collect();
    u64::from_str_radix(text.trim(), 8).unwrap_or(0)
}

fn tar_str(field: &[u8]) -> String {
    let end = field.iter().position(|b| *b == 0).unwrap_or(field.len());
    String::from_utf8_lossy(&field[..end]).into_owned()
}

fn extract_tar(bytes: &[u8], sink: &mut Sink) -> Result<(), String> {
    let mut off = 0usize;
    let mut long_name: Option<String> = None;
    let mut pax_path: Option<String> = None;
    while off + 512 <= bytes.len() {
        let block = &bytes[off..off + 512];
        if block.iter().all(|b| *b == 0) {
            break;
        }
        let size = tar_octal(&block[124..136]) as usize;
        let typeflag = block[156];
        let data_start = off + 512;
        let data_end = data_start
            .checked_add(size)
            .filter(|end| *end <= bytes.len())
            .ok_or("tar 条目数据越界（文件截断）")?;
        let data = &bytes[data_start..data_end];
        let mut name = tar_str(&block[0..100]);
        let prefix = tar_str(&block[345..500]);
        if !prefix.is_empty() {
            name = format!("{prefix}/{name}");
        }
        match typeflag {
            b'L' => long_name = Some(tar_str(data)),
            b'x' | b'g' => {
                // pax 扩展头：找 path= 覆盖条目名
                let text = String::from_utf8_lossy(data);
                for rec in text.split('\n') {
                    if let Some(rest) = rec.split_once(' ').map(|(_, r)| r) {
                        if let Some(p) = rest.strip_prefix("path=") {
                            pax_path = Some(p.to_string());
                        }
                    }
                }
            }
            b'5' => {} // 目录
            b'0' | 0 => {
                let real = pax_path
                    .take()
                    .or_else(|| long_name.take())
                    .unwrap_or(name);
                sink.put(&real, data)?;
            }
            b'1' | b'2' => {
                return Err(format!("tar 条目 {name} 是链接，已拒绝解压"));
            }
            other => {
                return Err(format!(
                    "tar 条目 {name} 类型 {} 内置不支持",
                    other as char
                ));
            }
        }
        if typeflag != b'L' && typeflag != b'x' && typeflag != b'g' {
            long_name = None;
            pax_path = None;
        }
        off = data_start + size.div_ceil(512) * 512;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sandbox::PermissionMode;
    use std::io::Write;

    fn temp_sb(tag: &str) -> (Sandbox, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "memchain-archive-test-{}-{tag}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        (Sandbox::new(PermissionMode::Workspace, &dir).unwrap(), dir)
    }

    /// 手工拼 zip（store + deflate 各一条），与解析口径互验。
    fn make_zip(entries: &[(&str, &[u8], bool)]) -> Vec<u8> {
        let mut out = Vec::new();
        let mut central = Vec::new();
        for (name, data, deflate) in entries {
            let comp: Vec<u8> = if *deflate {
                let mut enc = flate2::write::DeflateEncoder::new(
                    Vec::new(),
                    flate2::Compression::default(),
                );
                enc.write_all(data).unwrap();
                enc.finish().unwrap()
            } else {
                data.to_vec()
            };
            let method: u16 = if *deflate { 8 } else { 0 };
            let crc = crc32(data);
            let local_off = out.len() as u32;
            out.extend_from_slice(b"PK\x03\x04");
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0x800u16.to_le_bytes()); // UTF-8
            out.extend_from_slice(&method.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(&crc.to_le_bytes());
            out.extend_from_slice(&(comp.len() as u32).to_le_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&(name.len() as u16).to_le_bytes());
            out.extend_from_slice(&0u16.to_le_bytes());
            out.extend_from_slice(name.as_bytes());
            out.extend_from_slice(&comp);

            central.extend_from_slice(b"PK\x01\x02");
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&20u16.to_le_bytes());
            central.extend_from_slice(&0x800u16.to_le_bytes());
            central.extend_from_slice(&method.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes());
            central.extend_from_slice(&crc.to_le_bytes());
            central.extend_from_slice(&(comp.len() as u32).to_le_bytes());
            central.extend_from_slice(&(data.len() as u32).to_le_bytes());
            central.extend_from_slice(&(name.len() as u16).to_le_bytes());
            central.extend_from_slice(&0u16.to_le_bytes()); // extra
            central.extend_from_slice(&0u16.to_le_bytes()); // comment
            central.extend_from_slice(&0u16.to_le_bytes()); // disk
            central.extend_from_slice(&0u16.to_le_bytes()); // int attrs
            central.extend_from_slice(&0u32.to_le_bytes()); // ext attrs
            central.extend_from_slice(&local_off.to_le_bytes());
            central.extend_from_slice(name.as_bytes());
        }
        let cd_off = out.len() as u32;
        out.extend_from_slice(&central);
        out.extend_from_slice(b"PK\x05\x06");
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        out.extend_from_slice(&(central.len() as u32).to_le_bytes());
        out.extend_from_slice(&cd_off.to_le_bytes());
        out.extend_from_slice(&0u16.to_le_bytes());
        out
    }

    fn make_tar(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = Vec::new();
        for (name, data) in entries {
            let mut block = [0u8; 512];
            block[..name.len()].copy_from_slice(name.as_bytes());
            let size = format!("{:011o}\0", data.len());
            block[124..124 + size.len()].copy_from_slice(size.as_bytes());
            block[156] = b'0';
            block[257..262].copy_from_slice(b"ustar");
            out.extend_from_slice(&block);
            out.extend_from_slice(data);
            let pad = (512 - data.len() % 512) % 512;
            out.extend(std::iter::repeat_n(0u8, pad));
        }
        out.extend(std::iter::repeat_n(0u8, 1024));
        out
    }

    #[test]
    fn zip_store_and_deflate_extract() {
        let (sb, dir) = temp_sb("zip");
        let zip = make_zip(&[
            ("a.txt", b"hello", false),
            ("sub/b.txt", "你好世界".repeat(50).as_bytes(), true),
        ]);
        sb.write_bytes(Path::new("attachments/t.zip"), &zip).unwrap();
        let r = extract_archive(
            &sb,
            Path::new("attachments/t.zip"),
            Path::new("attachments/t-extracted"),
        )
        .unwrap();
        assert_eq!(r.files.len(), 2);
        assert_eq!(
            std::fs::read_to_string(dir.join("attachments/t-extracted/a.txt"))
                .unwrap(),
            "hello"
        );
        assert_eq!(
            std::fs::read_to_string(
                dir.join("attachments/t-extracted/sub/b.txt")
            )
            .unwrap()
            .chars()
            .count(),
            200
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn zip_traversal_and_bad_crc_rejected() {
        let (sb, dir) = temp_sb("evil");
        let zip = make_zip(&[("../evil.txt", b"x", false)]);
        sb.write_bytes(Path::new("e.zip"), &zip).unwrap();
        let err = extract_archive(&sb, Path::new("e.zip"), Path::new("out"))
            .unwrap_err();
        assert!(err.contains("穿越"), "{err}");
        assert!(!dir.parent().unwrap().join("evil.txt").exists());
        // 篡改数据区字节 -> CRC 对不上
        let mut zip = make_zip(&[("a.txt", b"hello", false)]);
        let pos = zip.windows(5).position(|w| w == b"hello").unwrap();
        zip[pos] = b'H';
        sb.write_bytes(Path::new("c.zip"), &zip).unwrap();
        let err = extract_archive(&sb, Path::new("c.zip"), Path::new("out2"))
            .unwrap_err();
        assert!(err.contains("CRC"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tar_and_tgz_extract_view_mode_rejected() {
        let (sb, dir) = temp_sb("tar");
        let tar = make_tar(&[("x/y.md", b"# hi")]);
        sb.write_bytes(Path::new("a.tar"), &tar).unwrap();
        let r = extract_archive(&sb, Path::new("a.tar"), Path::new("o1"))
            .unwrap();
        assert_eq!(r.files[0].0, "x/y.md");
        let mut gz = flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::default(),
        );
        gz.write_all(&tar).unwrap();
        sb.write_bytes(Path::new("a.tgz"), &gz.finish().unwrap())
            .unwrap();
        let r = extract_archive(&sb, Path::new("a.tgz"), Path::new("o2"))
            .unwrap();
        assert_eq!(r.files.len(), 1);
        // view 档：解压是写操作，必须被沙箱拒
        let view = Sandbox::new(PermissionMode::View, &dir).unwrap();
        let err = extract_archive(&view, Path::new("a.tar"), Path::new("o3"))
            .unwrap_err();
        assert!(err.contains("仅可查看"), "{err}");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
