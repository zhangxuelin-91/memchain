//! Office/PDF 附件文本抽取：docx/xlsx/pptx（zip+XML）与 pdf
//! （内容流文本算子）抽成纯文本进模型上下文。
//!
//! 不引新 crate：zip 条目复用 [`crate::archive::read_zip_entries`]
//! （store/deflate、CRC、加密/链接拒绝口径一致），XML 用最小
//! 事件扫描（只认文本节点与段落/行/单元格边界，不做完整 DOM），
//! pdf 解 FlateDecode 流后解析 Tj/TJ/'/" 文本算子，并用
//! ToUnicode CMap 还原 CID 字体的中文。抽不出（扫描件、加密、
//! 损坏、无 ToUnicode 的 CID 字体）一律明示原因，绝不回假文本。

use std::collections::HashMap;
use std::io::Read;

use crate::archive::read_zip_entries;

/// 文档本体读入上限（与附件落盘 20MB 对齐再留余量）。
pub const MAX_DOC_BYTES: u64 = 32_000_000;
const MAX_ENTRY: u64 = 64_000_000;
const MAX_TOTAL: u64 = 128_000_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocText {
    /// 抽出的文本（已按 max_chars 截断）。
    pub text: String,
    /// 截断前全文字符数。
    pub total_chars: usize,
    pub truncated: bool,
}

pub fn is_document_ext(ext: &str) -> bool {
    matches!(
        ext.trim_start_matches('.').to_lowercase().as_str(),
        "docx" | "xlsx" | "pptx" | "pdf"
    )
}

/// 按扩展名（pdf 另认 %PDF 魔数）抽文本；`max_chars` 为回注
/// 上限，超长截断并在结果里标注，调用方把标注带给模型。
pub fn extract_document_text(
    file_name: &str,
    bytes: &[u8],
    max_chars: usize,
) -> Result<DocText, String> {
    let ext = file_name
        .rsplit('.')
        .next()
        .unwrap_or("")
        .to_lowercase();
    let full = match ext.as_str() {
        "docx" => docx_text(bytes)?,
        "pptx" => pptx_text(bytes)?,
        "xlsx" => xlsx_text(bytes)?,
        "pdf" => pdf_text(bytes)?,
        _ if bytes.windows(5).take(1024).any(|w| w == b"%PDF-") => {
            pdf_text(bytes)?
        }
        _ => {
            return Err(format!(
                "不支持抽取文本的文档类型（.{ext}）：只支持 docx/xlsx/pptx/pdf"
            ))
        }
    };
    let full = tidy(&full);
    if full.trim().is_empty() {
        return Err(
            "文档里没抽到任何文本（可能是纯图片/扫描件，或内容在嵌入对象里）"
                .into(),
        );
    }
    let total_chars = full.chars().count();
    let truncated = total_chars > max_chars;
    let text = if truncated {
        full.chars().take(max_chars).collect()
    } else {
        full
    };
    Ok(DocText { text, total_chars, truncated })
}

/// 折叠过多空行、去行尾空白。
fn tidy(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut blank = 0;
    for line in s.lines() {
        let line = line.trim_end();
        if line.trim().is_empty() {
            blank += 1;
            if blank > 1 {
                continue;
            }
        } else {
            blank = 0;
        }
        out.push_str(line);
        out.push('\n');
    }
    out.trim().to_string()
}

// ---------- zip+XML 公共 ----------

fn zip_xml_entries(
    bytes: &[u8],
    kind: &str,
    want: &dyn Fn(&str) -> bool,
) -> Result<HashMap<String, String>, String> {
    if !bytes.starts_with(b"PK\x03\x04") && !bytes.starts_with(b"PK\x05\x06") {
        return Err(format!(
            "不是有效的 {kind} 文件（缺 zip 文件头，可能是旧版 .doc/.xls/.ppt 或文件损坏）"
        ));
    }
    let entries = read_zip_entries(bytes, want, MAX_ENTRY, MAX_TOTAL)
        .map_err(|e| format!("{kind} 内部结构读不了：{e}"))?;
    Ok(entries
        .into_iter()
        .map(|(name, data)| {
            (name, String::from_utf8_lossy(&data).into_owned())
        })
        .collect())
}

enum XmlEv<'a> {
    /// (标签名, 属性原文)；自闭合标签额外补发一个 End
    Start(&'a str, &'a str),
    End(&'a str),
    Text(String),
}

/// 最小 XML 事件扫描：够抽文本用（CDATA、注释、处理指令、
/// 实体解码都处理；不校验良构性，坏 XML 尽量多抽）。
fn xml_events(xml: &str) -> Vec<XmlEv<'_>> {
    let b = xml.as_bytes();
    let mut evs = Vec::new();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'<' {
            if xml[i..].starts_with("<!--") {
                i = xml[i..].find("-->").map(|p| i + p + 3).unwrap_or(b.len());
            } else if xml[i..].starts_with("<![CDATA[") {
                let start = i + 9;
                let end = xml[start..]
                    .find("]]>")
                    .map(|p| start + p)
                    .unwrap_or(b.len());
                evs.push(XmlEv::Text(xml[start..end].to_string()));
                i = (end + 3).min(b.len());
            } else if xml[i..].starts_with("<?") || xml[i..].starts_with("<!") {
                i = xml[i..].find('>').map(|p| i + p + 1).unwrap_or(b.len());
            } else if let Some(gt) = xml[i..].find('>') {
                let inner = &xml[i + 1..i + gt];
                if let Some(name) = inner.strip_prefix('/') {
                    evs.push(XmlEv::End(name.trim()));
                } else {
                    let self_closing = inner.ends_with('/');
                    let inner = inner.strip_suffix('/').unwrap_or(inner);
                    let (name, attrs) = match inner.find(char::is_whitespace) {
                        Some(p) => (&inner[..p], inner[p..].trim()),
                        None => (inner, ""),
                    };
                    evs.push(XmlEv::Start(name, attrs));
                    if self_closing {
                        evs.push(XmlEv::End(name));
                    }
                }
                i += gt + 1;
            } else {
                break;
            }
        } else {
            let end = xml[i..].find('<').map(|p| i + p).unwrap_or(b.len());
            evs.push(XmlEv::Text(decode_entities(&xml[i..end])));
            i = end;
        }
    }
    evs
}

fn decode_entities(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(p) = rest.find('&') {
        out.push_str(&rest[..p]);
        let tail = &rest[p..];
        let Some(semi) = tail.find(';').filter(|&q| q <= 12) else {
            out.push('&');
            rest = &tail[1..];
            continue;
        };
        let ent = &tail[1..semi];
        let decoded = match ent {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => ent
                .strip_prefix("#x")
                .and_then(|h| u32::from_str_radix(h, 16).ok())
                .or_else(|| {
                    ent.strip_prefix('#')
                        .and_then(|d| d.parse::<u32>().ok())
                })
                .and_then(char::from_u32),
        };
        match decoded {
            Some(c) => out.push(c),
            None => out.push_str(&tail[..=semi]),
        }
        rest = &tail[semi + 1..];
    }
    out.push_str(rest);
    out
}

/// 从属性原文取属性值（键按全名或去命名空间前缀匹配）。
fn xml_attr(attrs: &str, key: &str) -> Option<String> {
    let b = attrs.as_bytes();
    let mut i = 0;
    while i < b.len() {
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        let start = i;
        while i < b.len() && b[i] != b'=' && !b[i].is_ascii_whitespace() {
            i += 1;
        }
        let name = &attrs[start..i];
        while i < b.len() && (b[i].is_ascii_whitespace() || b[i] == b'=') {
            i += 1;
        }
        if i >= b.len() || (b[i] != b'"' && b[i] != b'\'') {
            break;
        }
        let quote = b[i];
        i += 1;
        let vstart = i;
        while i < b.len() && b[i] != quote {
            i += 1;
        }
        let value = &attrs[vstart..i.min(b.len())];
        i = (i + 1).min(b.len());
        if name == key || name.rsplit(':').next() == Some(key) {
            return Some(decode_entities(value));
        }
    }
    None
}

/// 收集指定文本标签（如 w:t / a:t）内容，段落标签结束换行。
fn collect_tag_text(xml: &str, text_tag: &str, para_tag: &str) -> String {
    let mut out = String::new();
    let mut in_text = false;
    for ev in xml_events(xml) {
        match ev {
            XmlEv::Start(name, _) if name == text_tag => in_text = true,
            XmlEv::End(name) if name == text_tag => in_text = false,
            XmlEv::Text(t) if in_text => out.push_str(&t),
            XmlEv::Start(name, _) if name.ends_with(":tab") => {
                out.push('\t')
            }
            XmlEv::Start(name, _)
                if name.ends_with(":br") || name.ends_with(":cr") =>
            {
                out.push('\n')
            }
            XmlEv::End(name) if name == para_tag => out.push('\n'),
            XmlEv::End(name) if name.ends_with(":tc") => out.push('\t'),
            _ => {}
        }
    }
    out
}

// ---------- docx / pptx ----------

fn docx_text(bytes: &[u8]) -> Result<String, String> {
    let parts = zip_xml_entries(bytes, "docx", &|n| {
        n == "word/document.xml"
            || n == "word/footnotes.xml"
            || n == "word/endnotes.xml"
            || (n.starts_with("word/header") && n.ends_with(".xml"))
            || (n.starts_with("word/footer") && n.ends_with(".xml"))
    })?;
    let main = parts.get("word/document.xml").ok_or(
        "不是有效的 docx（缺 word/document.xml，可能是改了扩展名的其它文件）",
    )?;
    let mut out = collect_tag_text(main, "w:t", "w:p");
    for (key, label) in [
        ("word/footnotes.xml", "脚注"),
        ("word/endnotes.xml", "尾注"),
    ] {
        if let Some(xml) = parts.get(key) {
            let t = collect_tag_text(xml, "w:t", "w:p");
            if !t.trim().is_empty() {
                out.push_str(&format!("\n【{label}】\n{t}"));
            }
        }
    }
    let mut hf: Vec<&String> = parts
        .keys()
        .filter(|k| k.starts_with("word/header") || k.starts_with("word/footer"))
        .collect();
    hf.sort();
    for key in hf {
        let t = collect_tag_text(&parts[key], "w:t", "w:p");
        if !t.trim().is_empty() {
            let label = if key.contains("header") { "页眉" } else { "页脚" };
            out.push_str(&format!("\n【{label}】\n{t}"));
        }
    }
    Ok(out)
}

fn slide_no(name: &str, prefix: &str) -> Option<u32> {
    name.strip_prefix(prefix)?
        .strip_suffix(".xml")?
        .parse()
        .ok()
}

fn pptx_text(bytes: &[u8]) -> Result<String, String> {
    let parts = zip_xml_entries(bytes, "pptx", &|n| {
        slide_no(n, "ppt/slides/slide").is_some()
            || slide_no(n, "ppt/notesSlides/notesSlide").is_some()
    })?;
    let mut slides: Vec<(u32, &String)> = parts
        .iter()
        .filter_map(|(k, v)| slide_no(k, "ppt/slides/slide").map(|n| (n, v)))
        .collect();
    if slides.is_empty() {
        return Err(
            "不是有效的 pptx（缺 ppt/slides/slide*.xml，可能是改了扩展名的其它文件）"
                .into(),
        );
    }
    slides.sort_by_key(|(n, _)| *n);
    let mut out = String::new();
    for (n, xml) in slides {
        out.push_str(&format!("\n【第{n}页】\n"));
        out.push_str(&collect_tag_text(xml, "a:t", "a:p"));
        if let Some(notes) = parts.get(&format!("ppt/notesSlides/notesSlide{n}.xml"))
        {
            let t = collect_tag_text(notes, "a:t", "a:p");
            // 备注页常混入页码占位数字，纯数字不算备注
            if t.trim().chars().any(|c| !c.is_ascii_digit() && !c.is_whitespace()) {
                out.push_str(&format!("\n【第{n}页备注】\n{t}"));
            }
        }
    }
    Ok(out)
}

// ---------- xlsx ----------

fn xlsx_text(bytes: &[u8]) -> Result<String, String> {
    let parts = zip_xml_entries(bytes, "xlsx", &|n| {
        n == "xl/sharedStrings.xml"
            || n == "xl/workbook.xml"
            || n == "xl/_rels/workbook.xml.rels"
            || (n.starts_with("xl/worksheets/") && n.ends_with(".xml"))
    })?;
    if !parts.keys().any(|k| k.starts_with("xl/worksheets/")) {
        return Err(
            "不是有效的 xlsx（缺 xl/worksheets/*.xml，可能是改了扩展名的其它文件）"
                .into(),
        );
    }
    // 共享字符串：每个 si 内所有 t 拼接（富文本多段）
    let mut shared: Vec<String> = Vec::new();
    if let Some(xml) = parts.get("xl/sharedStrings.xml") {
        let mut cur: Option<String> = None;
        let mut in_t = false;
        for ev in xml_events(xml) {
            match ev {
                XmlEv::Start("si", _) => cur = Some(String::new()),
                XmlEv::End("si") => {
                    if let Some(s) = cur.take() {
                        shared.push(s);
                    }
                }
                XmlEv::Start("t", _) => in_t = true,
                XmlEv::End("t") => in_t = false,
                XmlEv::Text(t) if in_t => {
                    if let Some(s) = cur.as_mut() {
                        s.push_str(&t);
                    }
                }
                _ => {}
            }
        }
    }
    // 工作表顺序与名字：workbook.xml 的 sheet(name,r:id) + rels 映射
    let mut rels: HashMap<String, String> = HashMap::new();
    if let Some(xml) = parts.get("xl/_rels/workbook.xml.rels") {
        for ev in xml_events(xml) {
            if let XmlEv::Start("Relationship", attrs) = ev {
                if let (Some(id), Some(target)) =
                    (xml_attr(attrs, "Id"), xml_attr(attrs, "Target"))
                {
                    let target = target.trim_start_matches('/');
                    let target = if target.starts_with("xl/") {
                        target.to_string()
                    } else {
                        format!("xl/{target}")
                    };
                    rels.insert(id, target);
                }
            }
        }
    }
    let mut sheets: Vec<(String, String)> = Vec::new(); // (表名, 条目名)
    if let Some(xml) = parts.get("xl/workbook.xml") {
        for ev in xml_events(xml) {
            if let XmlEv::Start("sheet", attrs) = ev {
                let name = xml_attr(attrs, "name").unwrap_or_default();
                if let Some(path) = xml_attr(attrs, "id")
                    .and_then(|id| rels.get(&id).cloned())
                {
                    sheets.push((name, path));
                }
            }
        }
    }
    if sheets.is_empty() {
        let mut files: Vec<&String> = parts
            .keys()
            .filter(|k| k.starts_with("xl/worksheets/"))
            .collect();
        files.sort();
        sheets = files
            .into_iter()
            .enumerate()
            .map(|(i, f)| (format!("工作表{}", i + 1), f.clone()))
            .collect();
    }
    let mut out = String::new();
    for (name, path) in sheets {
        let Some(xml) = parts.get(&path) else { continue };
        out.push_str(&format!("\n【工作表：{name}】\n"));
        out.push_str(&sheet_text(xml, &shared));
    }
    Ok(out)
}

/// 列字母 → 0 基列号（A=0、B=1、AA=26），无字母回 None。
fn col_index(cell_ref: &str) -> Option<usize> {
    let mut col: usize = 0;
    let mut any = false;
    for c in cell_ref.chars() {
        if c.is_ascii_alphabetic() {
            col = col * 26 + (c.to_ascii_uppercase() as usize - 'A' as usize + 1);
            any = true;
        } else {
            break;
        }
    }
    any.then(|| col - 1)
}

fn sheet_text(xml: &str, shared: &[String]) -> String {
    let mut out = String::new();
    let mut row: Vec<String> = Vec::new();
    let mut cell_type = String::new();
    let mut cell_col: Option<usize> = None;
    let mut cell_val = String::new();
    let mut capture: Option<&'static str> = None; // "v" | "t"
    for ev in xml_events(xml) {
        match ev {
            XmlEv::Start("row", _) => row.clear(),
            XmlEv::End("row") => {
                while row.last().map_or(false, |c| c.is_empty()) {
                    row.pop();
                }
                out.push_str(&row.join("\t"));
                out.push('\n');
            }
            XmlEv::Start("c", attrs) => {
                cell_type = xml_attr(attrs, "t").unwrap_or_default();
                cell_col = xml_attr(attrs, "r").and_then(|r| col_index(&r));
                cell_val.clear();
            }
            XmlEv::Start("v", _) => capture = Some("v"),
            XmlEv::Start("t", _) => capture = Some("t"),
            XmlEv::End("v") | XmlEv::End("t") => capture = None,
            XmlEv::Text(t) if capture.is_some() => cell_val.push_str(&t),
            XmlEv::End("c") => {
                let value = match cell_type.as_str() {
                    "s" => cell_val
                        .trim()
                        .parse::<usize>()
                        .ok()
                        .and_then(|i| shared.get(i).cloned())
                        .unwrap_or_default(),
                    "b" => {
                        if cell_val.trim() == "1" {
                            "TRUE".into()
                        } else {
                            "FALSE".into()
                        }
                    }
                    _ => cell_val.trim().to_string(),
                };
                if let Some(col) = cell_col {
                    if row.len() <= col {
                        row.resize(col + 1, String::new());
                    }
                    row[col] = value;
                } else {
                    row.push(value);
                }
            }
            _ => {}
        }
    }
    out
}

// ---------- pdf ----------

/// 扫描全部 stream…endstream，解 FlateDecode（zlib/raw deflate
/// 都试），跳过图片 XObject；无过滤器的原样返回。
fn pdf_streams(bytes: &[u8]) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let mut i = 0;
    while let Some(pos) = find_sub(&bytes[i..], b"stream") {
        let kw = i + pos;
        // endstream 里的 stream 不是起点
        if kw >= 3 && &bytes[kw - 3..kw] == b"end" {
            i = kw + 6;
            continue;
        }
        let mut start = kw + 6;
        if bytes[start..].starts_with(b"\r\n") {
            start += 2;
        } else if matches!(bytes.get(start), Some(b'\n') | Some(b'\r')) {
            start += 1;
        }
        let Some(end_rel) = find_sub(&bytes[start..], b"endstream") else {
            break;
        };
        let mut end = start + end_rel;
        while end > start && matches!(bytes[end - 1], b'\n' | b'\r') {
            end -= 1;
        }
        // 流字典在 stream 关键字前（<<…>>），回看 2KB 判过滤器/类型
        let dict_start = kw.saturating_sub(2048);
        let dict = &bytes[dict_start..kw];
        let is_image = find_sub(dict, b"/Image").is_some()
            && find_sub(dict, b"/Subtype").is_some();
        if !is_image {
            let raw = &bytes[start..end];
            if find_sub(dict, b"FlateDecode").is_some() {
                if let Some(dec) = inflate(raw) {
                    out.push(dec);
                }
            } else if find_sub(dict, b"/Filter").is_none() {
                out.push(raw.to_vec());
            }
            // 其它过滤器（LZW/ASCII85/JBIG2…）不支持，跳过不假装
        }
        i = start + end_rel + 9;
    }
    out
}

fn find_sub(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

fn inflate(raw: &[u8]) -> Option<Vec<u8>> {
    // PDF FlateDecode 是 zlib 封装；个别生成器写裸 deflate，两种都试
    let mut buf = Vec::new();
    if flate2::read::ZlibDecoder::new(raw)
        .take(MAX_TOTAL + 1)
        .read_to_end(&mut buf)
        .is_ok()
        && (buf.len() as u64) <= MAX_TOTAL
    {
        return Some(buf);
    }
    buf.clear();
    if flate2::read::DeflateDecoder::new(raw)
        .take(MAX_TOTAL + 1)
        .read_to_end(&mut buf)
        .is_ok()
        && (buf.len() as u64) <= MAX_TOTAL
    {
        return Some(buf);
    }
    None
}

/// ToUnicode CMap：bfchar/bfrange → 码点→文本。多个字体 CMap
/// 合并（同码冲突时先到先得，命中率判定兜底）。
fn parse_tounicode(streams: &[Vec<u8>]) -> HashMap<u32, String> {
    let mut map = HashMap::new();
    for s in streams {
        let text = String::from_utf8_lossy(s);
        if !text.contains("beginbf") {
            continue;
        }
        for line in text.lines() {
            let hexes: Vec<&str> = line
                .split(|c| c == '<' || c == '>')
                .filter(|p| {
                    !p.is_empty()
                        && p.chars().all(|c| c.is_ascii_hexdigit())
                        && p.len() % 2 == 0
                })
                .collect();
            if hexes.len() < 2 {
                continue;
            }
            let code = |h: &str| u32::from_str_radix(h, 16).unwrap_or(0);
            if line.contains('[') {
                // bfrange 数组式：<lo> <hi> [<d1> <d2> …]
                let lo = code(hexes[0]);
                for (i, dst) in hexes[2..].iter().enumerate() {
                    map.entry(lo + i as u32)
                        .or_insert_with(|| utf16be_hex(dst));
                }
            } else if hexes.len() == 2 {
                map.entry(code(hexes[0]))
                    .or_insert_with(|| utf16be_hex(hexes[1]));
            } else if hexes.len() == 3 {
                // bfrange 连续式：<lo> <hi> <dstStart>，dst 末码元递增
                let (lo, hi) = (code(hexes[0]), code(hexes[1]));
                if hi >= lo && hi - lo <= 0xFFFF {
                    let base = utf16be_units(hexes[2]);
                    for c in lo..=hi {
                        let mut units = base.clone();
                        if let Some(last) = units.last_mut() {
                            *last = last.wrapping_add((c - lo) as u16);
                        }
                        map.entry(c).or_insert_with(|| {
                            String::from_utf16_lossy(&units)
                        });
                    }
                }
            }
        }
    }
    map
}

fn utf16be_units(hex: &str) -> Vec<u16> {
    (0..hex.len())
        .step_by(4)
        .filter_map(|i| {
            let end = (i + 4).min(hex.len());
            u16::from_str_radix(&hex[i..end], 16).ok()
        })
        .collect()
}

fn utf16be_hex(hex: &str) -> String {
    String::from_utf16_lossy(&utf16be_units(hex))
}

/// PDF 字符串字节 → 文本：BOM UTF-16BE / ToUnicode 码（1 或
/// 2 字节宽，命中率 ≥60% 才用）/ Latin-1 直读。
fn decode_pdf_bytes(bytes: &[u8], cmap: &HashMap<u32, String>) -> String {
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    if !cmap.is_empty() && !bytes.is_empty() {
        for width in [2usize, 1] {
            if bytes.len() % width != 0 {
                continue;
            }
            let codes: Vec<u32> = bytes
                .chunks_exact(width)
                .map(|c| c.iter().fold(0u32, |a, &b| (a << 8) | b as u32))
                .collect();
            // 纯 ASCII 文本不走 CMap（英文 PDF 的 Tj 是直读字节）
            if width == 1 && bytes.iter().all(|&b| (0x20..0x7F).contains(&b)) {
                break;
            }
            let hits = codes.iter().filter(|c| cmap.contains_key(c)).count();
            if hits * 5 >= codes.len() * 3 {
                return codes
                    .iter()
                    .map(|c| {
                        cmap.get(c).cloned().unwrap_or_else(|| "�".into())
                    })
                    .collect();
            }
        }
    }
    // UTF-16BE 无 BOM：偶数长且高字节多为 0
    if bytes.len() >= 4
        && bytes.len() % 2 == 0
        && bytes.iter().step_by(2).filter(|&&b| b == 0).count() * 2
            >= bytes.len() / 2
    {
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    bytes.iter().map(|&b| b as char).collect()
}

enum Operand {
    Str(Vec<u8>),
    Num(f64),
    Arr(Vec<(Vec<u8>, f64)>), // (字符串, 其后字距调整)
    Other,
}

/// 解析一个内容流的文本算子（Tj/TJ/'/"/Td/TD/T*/ET）。
fn pdf_content_text(stream: &[u8], cmap: &HashMap<u32, String>) -> String {
    let mut out = String::new();
    let mut stack: Vec<Operand> = Vec::new();
    let mut i = 0;
    let b = stream;
    while i < b.len() {
        match b[i] {
            b'%' => {
                while i < b.len() && b[i] != b'\n' {
                    i += 1;
                }
            }
            b'(' => {
                let (s, next) = pdf_literal_string(b, i);
                stack.push(Operand::Str(s));
                i = next;
            }
            b'<' if b.get(i + 1) != Some(&b'<') => {
                let end = find_sub(&b[i..], b">").map(|p| i + p).unwrap_or(b.len());
                let hex: String = b[i + 1..end]
                    .iter()
                    .filter(|c| c.is_ascii_hexdigit())
                    .map(|&c| c as char)
                    .collect();
                let hex = if hex.len() % 2 == 1 {
                    format!("{hex}0")
                } else {
                    hex
                };
                let bytes: Vec<u8> = (0..hex.len())
                    .step_by(2)
                    .filter_map(|p| u8::from_str_radix(&hex[p..p + 2], 16).ok())
                    .collect();
                stack.push(Operand::Str(bytes));
                i = (end + 1).min(b.len());
            }
            b'[' => {
                // TJ 数组：字符串与字距数字交替
                let mut items: Vec<(Vec<u8>, f64)> = Vec::new();
                i += 1;
                let mut pending: Option<Vec<u8>> = None;
                while i < b.len() && b[i] != b']' {
                    match b[i] {
                        b'(' => {
                            let (s, next) = pdf_literal_string(b, i);
                            if let Some(p) = pending.take() {
                                items.push((p, 0.0));
                            }
                            pending = Some(s);
                            i = next;
                        }
                        b'<' if b.get(i + 1) != Some(&b'<') => {
                            let end = find_sub(&b[i..], b">")
                                .map(|p| i + p)
                                .unwrap_or(b.len());
                            let hex: String = b[i + 1..end]
                                .iter()
                                .filter(|c| c.is_ascii_hexdigit())
                                .map(|&c| c as char)
                                .collect();
                            let hex = if hex.len() % 2 == 1 {
                                format!("{hex}0")
                            } else {
                                hex
                            };
                            if let Some(p) = pending.take() {
                                items.push((p, 0.0));
                            }
                            pending = Some(
                                (0..hex.len())
                                    .step_by(2)
                                    .filter_map(|p| {
                                        u8::from_str_radix(&hex[p..p + 2], 16)
                                            .ok()
                                    })
                                    .collect(),
                            );
                            i = (end + 1).min(b.len());
                        }
                        c if c == b'-' || c == b'+' || c == b'.'
                            || c.is_ascii_digit() =>
                        {
                            let start = i;
                            while i < b.len()
                                && (b[i].is_ascii_digit()
                                    || matches!(b[i], b'-' | b'+' | b'.'))
                            {
                                i += 1;
                            }
                            let n: f64 = std::str::from_utf8(&b[start..i])
                                .unwrap_or("0")
                                .parse()
                                .unwrap_or(0.0);
                            if let Some(p) = pending.take() {
                                items.push((p, n));
                            }
                        }
                        _ => i += 1,
                    }
                }
                if let Some(p) = pending.take() {
                    items.push((p, 0.0));
                }
                i = (i + 1).min(b.len());
                stack.push(Operand::Arr(items));
            }
            c if c.is_ascii_whitespace() => i += 1,
            _ => {
                // 词元：名字 /X、数字、算子
                let start = i;
                while i < b.len()
                    && !b[i].is_ascii_whitespace()
                    && !matches!(b[i], b'(' | b')' | b'<' | b'>' | b'[' | b']'
                        | b'{' | b'}' | b'/' | b'%')
                {
                    i += 1;
                }
                if start == i {
                    // 单字符定界符（/名字、>> 等）：吞掉名字
                    if b[i] == b'/' {
                        i += 1;
                        while i < b.len()
                            && !b[i].is_ascii_whitespace()
                            && !matches!(b[i], b'(' | b'<' | b'[' | b'/' | b'%')
                        {
                            i += 1;
                        }
                        stack.push(Operand::Other);
                    } else {
                        i += 1;
                    }
                    continue;
                }
                let word = &b[start..i];
                if let Ok(n) = std::str::from_utf8(word)
                    .unwrap_or("")
                    .parse::<f64>()
                {
                    stack.push(Operand::Num(n));
                    continue;
                }
                // 算子：消费操作数栈
                match word {
                    b"Tj" | b"'" | b"\"" => {
                        if matches!(word, b"'" | b"\"") {
                            out.push('\n');
                        }
                        if let Some(Operand::Str(s)) = stack.pop() {
                            out.push_str(&decode_pdf_bytes(&s, cmap));
                        }
                    }
                    b"TJ" => {
                        if let Some(Operand::Arr(items)) = stack.pop() {
                            for (s, kern) in items {
                                out.push_str(&decode_pdf_bytes(&s, cmap));
                                // 字距调整为负=拉开间距，够大补空格
                                if kern <= -120.0 {
                                    out.push(' ');
                                }
                            }
                        }
                    }
                    b"Td" | b"TD" => {
                        let ty = match stack.pop() {
                            Some(Operand::Num(n)) => n,
                            _ => 0.0,
                        };
                        stack.pop();
                        if ty != 0.0 {
                            out.push('\n');
                        }
                    }
                    b"T*" | b"ET" => out.push('\n'),
                    _ => {}
                }
                stack.clear();
            }
        }
        if stack.len() > 64 {
            stack.drain(..32);
        }
    }
    out
}

/// PDF 字面字符串 (…)：转义、八进制、嵌套括号、续行。
fn pdf_literal_string(b: &[u8], start: usize) -> (Vec<u8>, usize) {
    let mut out = Vec::new();
    let mut depth = 1;
    let mut i = start + 1;
    while i < b.len() && depth > 0 {
        match b[i] {
            b'\\' => {
                i += 1;
                match b.get(i) {
                    Some(b'n') => out.push(b'\n'),
                    Some(b'r') => out.push(b'\r'),
                    Some(b't') => out.push(b'\t'),
                    Some(b'b') => out.push(8),
                    Some(b'f') => out.push(12),
                    Some(b'(') => out.push(b'('),
                    Some(b')') => out.push(b')'),
                    Some(b'\\') => out.push(b'\\'),
                    Some(b'\n') => {}
                    Some(b'\r') => {
                        if b.get(i + 1) == Some(&b'\n') {
                            i += 1;
                        }
                    }
                    Some(c) if (b'0'..=b'7').contains(c) => {
                        let mut v = (*c - b'0') as u32;
                        for _ in 0..2 {
                            match b.get(i + 1) {
                                Some(d) if (b'0'..=b'7').contains(d) => {
                                    v = v * 8 + (*d - b'0') as u32;
                                    i += 1;
                                }
                                _ => break,
                            }
                        }
                        out.push(v as u8);
                    }
                    Some(&c) => out.push(c),
                    None => {}
                }
                i += 1;
            }
            b'(' => {
                depth += 1;
                out.push(b'(');
                i += 1;
            }
            b')' => {
                depth -= 1;
                if depth > 0 {
                    out.push(b')');
                }
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    (out, i)
}

fn pdf_text(bytes: &[u8]) -> Result<String, String> {
    if find_sub(&bytes[..bytes.len().min(1024)], b"%PDF-").is_none() {
        return Err("不是有效的 PDF（缺 %PDF 文件头，可能是改了扩展名的其它文件）".into());
    }
    if find_sub(bytes, b"/Encrypt").is_some() {
        return Err("这是加密 PDF，抽不了文本：先解密或另存为未加密版本再发".into());
    }
    let streams = pdf_streams(bytes);
    let cmap = parse_tounicode(&streams);
    let mut out = String::new();
    for s in &streams {
        let text = String::from_utf8_lossy(s);
        if text.contains("beginbf") || !text.contains("BT") {
            continue; // CMap / 非内容流
        }
        let page = pdf_content_text(s, &cmap);
        if !page.trim().is_empty() {
            out.push_str(&page);
            out.push('\n');
        }
    }
    let total = out.chars().count();
    let bad = out
        .chars()
        .filter(|c| *c == '�' || (c.is_control() && !matches!(c, '\n' | '\t')))
        .count();
    if total == 0 || bad * 10 > total * 3 {
        return Err(
            "PDF 里没抽到可靠文本（可能是扫描件图片、或 CID 字体没有 ToUnicode 映射）：\
             可转成图片附件用 read_image 看，或用 OCR/另存文本版再发"
                .into(),
        );
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// 现造小 zip（store/deflate），与 archive 解析口径互验。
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
            let crc = crate::archive::crc32(data);
            let local_off = out.len() as u32;
            out.extend_from_slice(b"PK\x03\x04");
            out.extend_from_slice(&20u16.to_le_bytes());
            out.extend_from_slice(&0x800u16.to_le_bytes());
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

    #[test]
    fn docx_paragraphs_table_and_entities() {
        let doc = r#"<?xml version="1.0"?><w:document><w:body>
<w:p><w:r><w:t>第一章 &amp; 绪论</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">正文 </w:t></w:r><w:r><w:t>内容&#x4E2D;</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>甲</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>乙</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>"#;
        let zip = make_zip(&[
            ("word/document.xml", doc.as_bytes(), true),
            ("word/media/image1.png", &[0x89, 0x50, 0x4E, 0x47], false),
        ]);
        let r = extract_document_text("讲义.docx", &zip, 10_000).unwrap();
        assert!(r.text.contains("第一章 & 绪论"), "{}", r.text);
        assert!(r.text.contains("正文 内容中"), "{}", r.text);
        assert!(r.text.contains("甲") && r.text.contains("乙"));
        assert!(!r.truncated);
    }

    #[test]
    fn pptx_slides_in_numeric_order_with_notes() {
        let slide = |t: &str| {
            format!("<p:sld><a:p><a:r><a:t>{t}</a:t></a:r></a:p></p:sld>")
        };
        let zip = make_zip(&[
            ("ppt/slides/slide10.xml", slide("第十页").as_bytes(), true),
            ("ppt/slides/slide2.xml", slide("第二页").as_bytes(), true),
            (
                "ppt/notesSlides/notesSlide2.xml",
                slide("备注要点").as_bytes(),
                false,
            ),
        ]);
        let r = extract_document_text("汇报.pptx", &zip, 10_000).unwrap();
        let pos2 = r.text.find("第二页").unwrap();
        let pos10 = r.text.find("第十页").unwrap();
        assert!(pos2 < pos10, "{}", r.text);
        assert!(r.text.contains("【第2页备注】") && r.text.contains("备注要点"));
    }

    #[test]
    fn xlsx_shared_strings_numbers_and_sparse_cells() {
        let shared = r#"<sst><si><t>姓名</t></si><si><r><t>成</t></r><r><t>绩</t></r></si><si><t>张三</t></si></sst>"#;
        let workbook = r#"<workbook><sheets><sheet name="成绩表" sheetId="1" r:id="rId1"/></sheets></workbook>"#;
        let rels = r#"<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>"#;
        let sheet = r#"<worksheet><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>
<row r="2"><c r="A2" t="s"><v>2</v></c><c r="C2"><v>95</v></c></row>
</sheetData></worksheet>"#;
        let zip = make_zip(&[
            ("xl/sharedStrings.xml", shared.as_bytes(), true),
            ("xl/workbook.xml", workbook.as_bytes(), false),
            ("xl/_rels/workbook.xml.rels", rels.as_bytes(), false),
            ("xl/worksheets/sheet1.xml", sheet.as_bytes(), true),
        ]);
        let r = extract_document_text("成绩.xlsx", &zip, 10_000).unwrap();
        assert!(r.text.contains("【工作表：成绩表】"), "{}", r.text);
        assert!(r.text.contains("姓名\t\t成绩"), "{}", r.text);
        assert!(r.text.contains("张三\t\t95"), "{}", r.text);
    }

    fn make_pdf(streams: &[(&str, Vec<u8>)]) -> Vec<u8> {
        let mut out = b"%PDF-1.5\n".to_vec();
        for (i, (dict, data)) in streams.iter().enumerate() {
            out.extend_from_slice(
                format!("{} 0 obj\n<< {dict} /Length {} >>\nstream\n", i + 1, data.len())
                    .as_bytes(),
            );
            out.extend_from_slice(data);
            out.extend_from_slice(b"\nendstream\nendobj\n");
        }
        out.extend_from_slice(b"trailer\n%%EOF\n");
        out
    }

    fn zlib(data: &[u8]) -> Vec<u8> {
        let mut enc = flate2::write::ZlibEncoder::new(
            Vec::new(),
            flate2::Compression::default(),
        );
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    }

    #[test]
    fn pdf_flate_tj_and_tj_array() {
        let content =
            b"BT /F1 12 Tf (Hello PDF) Tj 0 -14 Td [(Sec) -200 (ond) 20 ( line)] TJ ET";
        let pdf = make_pdf(&[("/Filter /FlateDecode", zlib(content))]);
        let r = extract_document_text("a.pdf", &pdf, 10_000).unwrap();
        assert!(r.text.contains("Hello PDF"), "{}", r.text);
        assert!(r.text.contains("Sec ond line"), "{}", r.text);
    }

    #[test]
    fn pdf_cid_hex_with_tounicode() {
        // CID 码 0001=你 0002=好，经 ToUnicode 还原
        let cmap = b"/CIDInit /ProcSet findresource begin\nbegincmap\n\
            2 beginbfchar\n<0001> <4F60>\n<0002> <597D>\nendbfchar\nendcmap";
        let content = b"BT /F1 12 Tf <00010002> Tj ET";
        let pdf = make_pdf(&[
            ("/Filter /FlateDecode", zlib(cmap)),
            ("/Filter /FlateDecode", zlib(content)),
        ]);
        let r = extract_document_text("中文.pdf", &pdf, 10_000).unwrap();
        assert!(r.text.contains("你好"), "{}", r.text);
    }

    #[test]
    fn failures_are_explicit_and_truncation_marked() {
        // 损坏 docx / 假 pdf / 扫描件 pdf（无文本流）都明示失败
        assert!(extract_document_text("x.docx", b"not a zip", 100)
            .unwrap_err()
            .contains("不是有效的 docx"));
        assert!(extract_document_text("x.pdf", b"hello", 100)
            .unwrap_err()
            .contains("不是有效的 PDF"));
        let scan = make_pdf(&[(
            "/Subtype /Image /Filter /FlateDecode",
            zlib(b"\x00\x01\x02"),
        )]);
        assert!(extract_document_text("scan.pdf", &scan, 100)
            .unwrap_err()
            .contains("没抽到可靠文本"));
        // 超长截断标注
        let doc = format!(
            "<w:document><w:p><w:r><w:t>{}</w:t></w:r></w:p></w:document>",
            "长".repeat(500)
        );
        let zip = make_zip(&[("word/document.xml", doc.as_bytes(), true)]);
        let r = extract_document_text("长.docx", &zip, 100).unwrap();
        assert!(r.truncated && r.total_chars == 500);
        assert_eq!(r.text.chars().count(), 100);
    }
}
