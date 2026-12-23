//! DSH bundle 真导入：本地目录 / `.tgz` 离线包的解包与校验、
//! `cordis.patch.yml` 解析、GitHub 安装 spec 解析。
//!
//! 口径（对齐 DSH 官方 bundle 形态）：一个可安装的 DSH 插件包
//! 必须同时具备
//! - `package.json`，且声明 `dsh.bundle` 入口（字符串，或
//!   `{path|entry|main}` 对象形）；
//! - 包内 `cordis.patch.yml`（bundle 贡献的插件行/配置覆盖层，
//!   至少一条带 `id` 或 `name` 的条目）；
//! - bundle 入口文件真实存在于包内，且能在沙箱里 `apply(ctx)`
//!   注册工具（登记即可加载，不登记跑不起来的包）。
//!
//! 安全纪律：tarball 解包拒绝绝对路径/`..` 穿越/符号链接/硬链接/
//! 设备文件/重复路径，压缩与解压体积、条目数、单文件大小都有
//! 上限（防 zip 炸弹）；本地目录读取走 canonicalize 双查，
//! 符号链接逃逸一律拒。双面插件的 browser 半（`dsh.client`）
//! 只识别并报告、不在本层执行，但声明了就必须真有入口文件
//! （存在 + ≤2MB），否则拒登记——不登记指向空气的双面声明。
//! GitHub archive（`repo-ref/` 顶层目录）走 [`inspect_archive`]：
//! 自动剥一层顶层目录，可只取仓库内子目录落到包根。

use std::collections::BTreeSet;
use std::io::Read;
use std::path::{Path, PathBuf};

use crate::sandbox::{read_bundle, run_plugin_bundle, RegisteredTool, SandboxLimits};
use crate::{validate_manifest, Manifest, ValidatedPlugin};

/// `cordis.patch.yml` 里的一条插件行（只解析组合层需要的字段）。
/// `config` 解析标量值（string/number/bool）供 profile 合并层
/// 用（见 [`crate::profile`]）；`config_keys` 保留键名清单
/// （含嵌套块的键，config Map 只收标量值）。
#[derive(Debug, Clone, PartialEq)]
pub struct PatchEntry {
    pub id: Option<String>,
    pub name: Option<String>,
    pub disabled: bool,
    pub config_keys: Vec<String>,
    pub config: serde_json::Map<String, serde_json::Value>,
}

/// 一个 bundle 校验通过后的完整结果（登记落库 + 可加载证明）。
#[derive(Debug, Clone, PartialEq)]
pub struct BundleInspection {
    pub validated: ValidatedPlugin,
    /// package.json 原文（落库 manifest 列）。
    pub manifest_text: String,
    pub patch_entries: Vec<PatchEntry>,
    /// bundle 入口相对路径（包内）。
    pub bundle_rel: String,
    /// 沙箱真加载 `apply(ctx)` 注册到的工具（可加载证明）。
    pub tools: Vec<RegisteredTool>,
    pub logs: Vec<String>,
    /// 是否声明了 browser 半（`dsh.client`）；只报告不执行。
    pub has_client: bool,
    /// browser 半入口相对路径（包内，已验存在且 ≤2MB）；
    /// 未声明为 None。
    pub client_rel: Option<String>,
    /// 包内文件相对路径清单（tgz 为解包清单，本地目录为遍历清单）。
    pub files: Vec<String>,
}

// ---------- manifest 解析 ----------

fn json_str(v: Option<&serde_json::Value>) -> String {
    v.and_then(|x| x.as_str()).unwrap_or("").trim().to_string()
}

/// `dsh.bundle` / `dsh.client` 的两种官方形态：字符串入口，或
/// `{path|entry|main|file: "..."}` 对象。其它形态按缺失处理，
/// 由 validate_manifest 报「不是 DSH 插件包」。
fn entry_of(v: Option<&serde_json::Value>) -> Option<String> {
    match v {
        Some(serde_json::Value::String(s)) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Some(serde_json::Value::Object(map)) => ["path", "entry", "main", "file"]
            .iter()
            .find_map(|k| map.get(*k).and_then(|x| x.as_str()))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        _ => None,
    }
}

/// 解析 package.json 文本为 [`Manifest`]（不做校验，校验走
/// [`validate_manifest`]）。分类取 `dsh.category`，其次顶层
/// `category`；权限取 `dsh.permissions` 字符串表。
pub fn parse_manifest_json(text: &str) -> Result<Manifest, String> {
    let v: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("package.json 不是合法 JSON：{e}"))?;
    let dsh = v.get("dsh");
    let permissions = dsh
        .and_then(|d| d.get("permissions"))
        .and_then(|p| p.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let category = {
        let from_dsh = json_str(dsh.and_then(|d| d.get("category")));
        if !from_dsh.is_empty() {
            from_dsh
        } else {
            json_str(v.get("category"))
        }
    };
    Ok(Manifest {
        name: json_str(v.get("name")),
        version: json_str(v.get("version")),
        description: json_str(v.get("description")),
        category,
        dsh_bundle: entry_of(dsh.and_then(|d| d.get("bundle"))),
        dsh_client: entry_of(dsh.and_then(|d| d.get("client"))),
        permissions,
    })
}

// ---------- cordis.patch.yml 解析（YAML 子集） ----------

fn strip_comment(line: &str) -> &str {
    let bytes = line.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    for i in 0..bytes.len() {
        match bytes[i] {
            b'\'' if !in_double => in_single = !in_single,
            b'"' if !in_single => in_double = !in_double,
            b'#' if !in_single && !in_double && (i == 0 || bytes[i - 1] == b' ') => {
                return line[..i].trim_end();
            }
            _ => {}
        }
    }
    line.trim_end()
}

fn scalar(raw: &str) -> String {
    let s = raw.trim();
    if s.len() >= 2
        && ((s.starts_with('\'') && s.ends_with('\'')) || (s.starts_with('"') && s.ends_with('"')))
    {
        s[1..s.len() - 1].to_string()
    } else {
        s.to_string()
    }
}

/// YAML 标量 → JSON 值：引号串为 string，true/false 为 bool，
/// 数字为 number，null/~/空为 Null，其余裸词为 string。
fn scalar_value(raw: &str) -> serde_json::Value {
    let s = raw.trim();
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(s) {
            return v;
        }
        return serde_json::Value::String(s[1..s.len() - 1].to_string());
    }
    if s.len() >= 2 && s.starts_with('\'') && s.ends_with('\'') {
        return serde_json::Value::String(s[1..s.len() - 1].replace("''", "'"));
    }
    match s.to_ascii_lowercase().as_str() {
        "true" | "yes" | "on" => return serde_json::Value::Bool(true),
        "false" | "no" | "off" => return serde_json::Value::Bool(false),
        "null" | "~" | "" => return serde_json::Value::Null,
        _ => {}
    }
    if let Ok(n) = s.parse::<serde_json::Number>() {
        return serde_json::Value::Number(n);
    }
    serde_json::Value::String(s.to_string())
}

fn record_config(entry: &mut PatchEntry, key: &str, value: &str) {
    let key = key.trim().trim_matches(['\'', '"']).to_string();
    if key.is_empty() {
        return;
    }
    if !entry.config_keys.contains(&key) {
        entry.config_keys.push(key.clone());
    }
    // 空值多为嵌套块的头（子键随后逐行进来、扁平记录），
    // 不往 config 里塞 Null 占位
    if !value.trim().is_empty() {
        entry.config.insert(key, scalar_value(value));
    }
}

/// 顶层逗号切分（尊重引号与 {} 嵌套），供流式映射解析。
fn split_flow_parts(inner: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut depth = 0i32;
    let mut in_single = false;
    let mut in_double = false;
    let mut cur = String::new();
    for c in inner.chars() {
        match c {
            '\'' if !in_double => in_single = !in_single,
            '"' if !in_single => in_double = !in_double,
            '{' | '[' if !in_single && !in_double => depth += 1,
            '}' | ']' if !in_single && !in_double => depth -= 1,
            ',' if depth == 0 && !in_single && !in_double => {
                parts.push(std::mem::take(&mut cur));
                continue;
            }
            _ => {}
        }
        cur.push(c);
    }
    if !cur.trim().is_empty() {
        parts.push(cur);
    }
    parts
}

fn apply_patch_kv(entry: &mut PatchEntry, key: &str, value: &str) {
    match key {
        "id" => entry.id = Some(scalar(value)).filter(|s| !s.is_empty()),
        "name" => entry.name = Some(scalar(value)).filter(|s| !s.is_empty()),
        "disabled" => {
            entry.disabled = matches!(
                scalar(value).to_ascii_lowercase().as_str(),
                "true" | "yes" | "on" | "1"
            )
        }
        "config" => {
            // 流式 config：config: {prefix: hi, retries: 3}
            let v = value.trim();
            if v.starts_with('{') && v.ends_with('}') {
                for part in split_flow_parts(&v[1..v.len() - 1]) {
                    if let Some((k, val)) = part.split_once(':') {
                        record_config(entry, k, val);
                    }
                }
            }
        }
        _ => {}
    }
}

/// 解析 `cordis.patch.yml`：顶层（或 `plugins:`/`patch:`/
/// `entries:` 包裹下）的条目列表，每条是带 `id`/`name`/
/// `disabled`/`config` 的映射。只实现组合层需要的 YAML 子集
/// （块映射/块列表/流式 `{...}`/引号标量/注释），不引入完整
/// YAML 引擎；解析不了的形态明确报错，不静默吞掉。
pub fn parse_cordis_patch(text: &str) -> Result<Vec<PatchEntry>, String> {
    let mut lines: Vec<(usize, String, usize)> = Vec::new(); // (缩进, 内容, 行号)
    for (idx, raw) in text.lines().enumerate() {
        if raw.contains('\t') {
            return Err(format!(
                "cordis.patch.yml 第 {} 行含制表符缩进（YAML 不允许）",
                idx + 1
            ));
        }
        let line = strip_comment(raw);
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed == "---" || trimmed == "..." {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        lines.push((indent, trimmed.to_string(), idx + 1));
    }
    // 条目起始行 = 最小缩进的 `- ` 行
    let base_indent = lines
        .iter()
        .filter(|(_, c, _)| c == "-" || c.starts_with("- "))
        .map(|(i, _, _)| *i)
        .min()
        .ok_or_else(|| "cordis.patch.yml 里没有插件条目列表（应为 - id/name 条目）".to_string())?;

    let mut entries: Vec<PatchEntry> = Vec::new();
    let mut cur: Option<PatchEntry> = None;
    let mut cur_key_indent: Option<usize> = None;
    let mut in_config = false;
    let mut config_indent = 0usize;

    let flush = |cur: &mut Option<PatchEntry>, entries: &mut Vec<PatchEntry>| {
        if let Some(e) = cur.take() {
            entries.push(e);
        }
    };

    for (indent, content, lineno) in &lines {
        let (indent, content, lineno) = (*indent, content.as_str(), *lineno);
        if indent == base_indent && (content == "-" || content.starts_with("- ")) {
            flush(&mut cur, &mut entries);
            let mut entry = PatchEntry {
                id: None,
                name: None,
                disabled: false,
                config_keys: Vec::new(),
                config: serde_json::Map::new(),
            };
            let rest = content[1..].trim();
            cur_key_indent = None;
            in_config = false;
            if rest.starts_with('{') && rest.ends_with('}') {
                // 流式映射：- {id: x, name: y, disabled: true}
                for part in split_flow_parts(&rest[1..rest.len() - 1]) {
                    if let Some((k, v)) = part.split_once(':') {
                        apply_patch_kv(&mut entry, k.trim(), v.trim());
                    }
                }
            } else if !rest.is_empty() {
                let (k, v) = rest.split_once(':').ok_or_else(|| {
                    format!("cordis.patch.yml 第 {lineno} 行条目不是 key: value 形态：{rest}")
                })?;
                apply_patch_kv(&mut entry, k.trim(), v.trim());
                if k.trim() == "config" {
                    in_config = true;
                    config_indent = indent + 2;
                }
                cur_key_indent = Some(indent + 2);
            }
            cur = Some(entry);
            continue;
        }
        let Some(entry) = cur.as_mut() else {
            continue; // 列表前的包裹键（plugins: 等）
        };
        if in_config && indent > config_indent {
            if let Some((k, v)) = content.split_once(':') {
                record_config(entry, k, v);
            }
            continue;
        }
        // 条目级 key：缩进深于条目起始行即可（首个 key 定基准）
        if indent > base_indent {
            if let Some((k, v)) = content.split_once(':') {
                let key = k.trim();
                in_config = key == "config";
                if in_config {
                    config_indent = indent;
                }
                apply_patch_kv(entry, key, v.trim());
                if cur_key_indent.is_none() {
                    cur_key_indent = Some(indent);
                }
            }
        }
    }
    flush(&mut cur, &mut entries);
    if entries.is_empty() {
        return Err("cordis.patch.yml 里没有插件条目".to_string());
    }
    for (i, e) in entries.iter().enumerate() {
        if e.id.is_none() && e.name.is_none() {
            return Err(format!(
                "cordis.patch.yml 第 {} 条插件行缺 id 和 name，无法登记",
                i + 1
            ));
        }
    }
    Ok(entries)
}

// ---------- 本地目录真导入 ----------

/// 安全读包内文件：相对路径校验 + canonicalize 双查（符号链接
/// 逃逸拒），与 sandbox::read_bundle 同纪律。
fn read_inside(dir: &Path, rel: &str, what: &str) -> Result<String, String> {
    if crate::is_unsafe_bundle_path(rel) {
        return Err(format!("{what} 路径不安全：{rel}"));
    }
    let base = dir
        .canonicalize()
        .map_err(|e| format!("插件目录不存在：{}（{e}）", dir.display()))?;
    let real = base
        .join(rel)
        .canonicalize()
        .map_err(|_| format!("插件包缺 {what}（{rel} 不存在）"))?;
    if !real.starts_with(&base) {
        return Err(format!("{what} 路径不安全：{rel}（符号链接逃逸插件目录）"));
    }
    std::fs::read_to_string(&real).map_err(|e| format!("{what} 读取失败：{e}"))
}

fn list_files(dir: &Path) -> Vec<String> {
    fn walk(base: &Path, cur: &Path, depth: usize, out: &mut Vec<String>) {
        if depth > 6 || out.len() >= 512 {
            return;
        }
        let Ok(rd) = std::fs::read_dir(cur) else {
            return;
        };
        let mut paths: Vec<PathBuf> = rd.filter_map(|e| e.ok().map(|e| e.path())).collect();
        paths.sort();
        for p in paths {
            let name = p.file_name().unwrap_or_default().to_string_lossy();
            if name == "node_modules" || name == ".git" {
                continue;
            }
            let ft = match p.symlink_metadata() {
                Ok(m) => m.file_type(),
                Err(_) => continue,
            };
            if ft.is_dir() {
                walk(base, &p, depth + 1, out);
            } else if ft.is_file() {
                if let Ok(rel) = p.strip_prefix(base) {
                    out.push(rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }
    let mut out = Vec::new();
    if let Ok(base) = dir.canonicalize() {
        walk(&base, &base, 0, &mut out);
    }
    out
}

/// browser 半入口上限（双面插件 client 入口文件）。
const MAX_CLIENT_BYTES: u64 = 2 << 20;

/// 声明了 `dsh.client` 就必须真有入口文件：相对路径安全、
/// canonicalize 双查不逃逸、存在且 ≤2MB，否则拒登记。
/// 返回规范化相对路径（剥 `./` 前缀）；未声明返回 None。
fn inspect_client(dir: &Path, manifest: &Manifest) -> Result<Option<String>, String> {
    let Some(rel) = manifest
        .dsh_client
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty())
    else {
        return Ok(None);
    };
    if crate::is_unsafe_bundle_path(rel) {
        return Err(format!(
            "dsh.client 入口不安全：{rel}（只能是插件目录内的相对路径）"
        ));
    }
    let base = dir
        .canonicalize()
        .map_err(|e| format!("插件目录不存在：{}（{e}）", dir.display()))?;
    let real = base
        .join(rel)
        .canonicalize()
        .map_err(|_| format!("声明了 dsh.client（{rel}）但包内没有这个入口文件，拒绝登记"))?;
    if !real.starts_with(&base) {
        return Err(format!(
            "dsh.client 入口不安全：{rel}（符号链接逃逸插件目录）"
        ));
    }
    let meta =
        std::fs::metadata(&real).map_err(|e| format!("dsh.client 入口不可读：{rel}（{e}）"))?;
    if !meta.is_file() {
        return Err(format!("dsh.client 入口不是文件：{rel}，拒绝登记"));
    }
    if meta.len() > MAX_CLIENT_BYTES {
        return Err(format!(
            "dsh.client 入口过大（上限 {}MB）：{rel}，拒绝登记",
            MAX_CLIENT_BYTES >> 20
        ));
    }
    Ok(Some(
        rel.strip_prefix("./").unwrap_or(rel).replace('\\', "/"),
    ))
}

/// 校验一个本地插件目录（manifest + cordis.patch.yml + bundle
/// 入口 + 沙箱真加载），全过才返回可登记结果。
pub fn inspect_plugin_dir(dir: &Path) -> Result<BundleInspection, String> {
    inspect_dir_with_files(dir, None)
}

fn inspect_dir_with_files(
    dir: &Path,
    files: Option<Vec<String>>,
) -> Result<BundleInspection, String> {
    if !dir.is_dir() {
        return Err(format!("插件目录不存在：{}", dir.display()));
    }
    let manifest_text = read_inside(dir, "package.json", "package.json")?;
    let manifest = parse_manifest_json(&manifest_text)?;
    let validated = validate_manifest(None, &manifest, false)?;
    // cordis.patch.yml 是 bundle 的组合层声明，缺失即不是完整
    // DSH bundle（.yaml 同认，优先 .yml）
    let patch_text = match read_inside(dir, "cordis.patch.yml", "cordis.patch.yml") {
        Ok(t) => t,
        Err(yml_err) => match read_inside(dir, "cordis.patch.yaml", "cordis.patch.yml") {
            Ok(t) => t,
            Err(_) => return Err(yml_err),
        },
    };
    let patch_entries = parse_cordis_patch(&patch_text)?;
    let bundle_rel = validated
        .bundle
        .clone()
        .ok_or_else(|| "package.json 里没有 dsh.bundle，不是 DSH 插件包".to_string())?;
    let client_rel = inspect_client(dir, &manifest)?;
    let code = read_bundle(dir, &bundle_rel)?;
    // 导入校验真加载用 bundle 自带 patch config（name 对位条目，
    // 无对位取首条），与 profile 加载的 config 分层口径一致，
    // 不让插件拿到空 config 注册出 undefined 工具名。
    let patch_config = patch_entries
        .iter()
        .find(|e| e.name.as_deref() == Some(validated.name.as_str()))
        .or_else(|| patch_entries.first())
        .map(|e| serde_json::Value::Object(e.config.clone()).to_string())
        .unwrap_or_else(|| "{}".to_string());
    let outcome = run_plugin_bundle(&code, &patch_config, SandboxLimits::default())
        .map_err(|e| format!("插件 bundle 沙箱加载失败：{e}"))?;
    Ok(BundleInspection {
        has_client: client_rel.is_some(),
        client_rel,
        validated,
        manifest_text,
        patch_entries,
        bundle_rel,
        tools: outcome.tools,
        logs: outcome.logs,
        files: files.unwrap_or_else(|| list_files(dir)),
    })
}

// ---------- .tgz 真解包 ----------

const MAX_TGZ_BYTES: usize = 64 << 20;
const MAX_UNPACKED_BYTES: usize = 128 << 20;
const MAX_TAR_ENTRIES: usize = 4096;
const MAX_TAR_FILE_BYTES: usize = 32 << 20;

struct TarEntry {
    path: String,
    data: Vec<u8>,
    is_dir: bool,
}

fn tar_octal(field: &[u8]) -> Result<u64, String> {
    if field.first().map(|b| b & 0x80 != 0).unwrap_or(false) {
        // GNU base-256 编码
        let mut v: u64 = (field[0] & 0x7f) as u64;
        for &b in &field[1..] {
            v = v
                .checked_shl(8)
                .and_then(|x| x.checked_add(b as u64))
                .ok_or_else(|| "tar 条目大小溢出".to_string())?;
        }
        return Ok(v);
    }
    let s = std::str::from_utf8(field)
        .map_err(|_| "tar 头不是合法文本".to_string())?
        .trim_matches(|c| c == '\0' || c == ' ');
    if s.is_empty() {
        return Ok(0);
    }
    u64::from_str_radix(s, 8).map_err(|_| format!("tar 头数字字段损坏：{s}"))
}

fn tar_text(field: &[u8]) -> String {
    let end = field.iter().position(|&b| b == 0).unwrap_or(field.len());
    String::from_utf8_lossy(&field[..end]).to_string()
}

/// 规范化 tar 条目路径：拒绝对路径/盘符/`..`，折叠 `.` 与空段。
fn safe_tar_path(raw: &str) -> Result<String, String> {
    let p = raw.trim().replace('\\', "/");
    if p.starts_with('/') || crate::is_unsafe_bundle_path(&p) {
        return Err(format!("tarball 条目路径不安全，已拒绝解包：{raw}"));
    }
    let parts: Vec<&str> = p
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    if parts.is_empty() {
        return Err(format!("tarball 条目路径为空：{raw}"));
    }
    Ok(parts.join("/"))
}

fn parse_tar(data: &[u8]) -> Result<Vec<TarEntry>, String> {
    let mut entries: Vec<TarEntry> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    let mut offset = 0usize;
    let mut long_name: Option<String> = None;
    let mut pax_path: Option<String> = None;
    loop {
        if offset + 512 > data.len() {
            if data[offset..].iter().all(|&b| b == 0) {
                break;
            }
            return Err("tarball 已截断（tar 数据不完整）".to_string());
        }
        let header = &data[offset..offset + 512];
        if header.iter().all(|&b| b == 0) {
            break; // 结尾零块
        }
        // 头校验和：chksum 字段按空格计
        let stored = tar_octal(&header[148..156])?;
        let computed: u64 = header
            .iter()
            .enumerate()
            .map(|(i, &b)| {
                if (148..156).contains(&i) {
                    b' ' as u64
                } else {
                    b as u64
                }
            })
            .sum();
        if stored != computed {
            return Err("tarball 已损坏（tar 头校验和不匹配）".to_string());
        }
        let size = tar_octal(&header[124..136])? as usize;
        let typeflag = header[156];
        let name = tar_text(&header[0..100]);
        let prefix = tar_text(&header[345..500]);
        let full_name = if prefix.is_empty() {
            name
        } else {
            format!("{prefix}/{name}")
        };
        offset += 512;
        if offset + size > data.len() {
            return Err("tarball 已截断（条目数据不完整）".to_string());
        }
        let body = &data[offset..offset + size];
        offset += size.div_ceil(512) * 512;

        match typeflag {
            b'x' => {
                // pax 扩展头：path 覆盖下一条目路径
                pax_path = parse_pax_path(body);
                continue;
            }
            b'g' => continue, // pax 全局头，忽略
            b'L' => {
                long_name = Some(tar_text(body));
                continue;
            }
            b'K' => continue, // GNU 长链接名：链接本身随后会被拒
            b'1' | b'2' => {
                return Err(format!(
                    "tarball 含{}条目，已拒绝解包：{full_name}",
                    if typeflag == b'1' {
                        "硬链接"
                    } else {
                        "符号链接"
                    }
                ));
            }
            b'0' | 0 | b'5' => {}
            other => {
                return Err(format!(
                    "tarball 含不支持的条目类型（{}），已拒绝解包：{full_name}",
                    other as char
                ));
            }
        }
        if entries.len() >= MAX_TAR_ENTRIES {
            return Err(format!("tarball 条目过多（上限 {MAX_TAR_ENTRIES}）"));
        }
        let raw_path = pax_path
            .take()
            .or_else(|| long_name.take())
            .unwrap_or(full_name);
        let path = safe_tar_path(&raw_path)?;
        let is_dir = typeflag == b'5';
        if !is_dir && size > MAX_TAR_FILE_BYTES {
            return Err(format!(
                "tarball 单文件过大（上限 {}MB）：{path}",
                MAX_TAR_FILE_BYTES >> 20
            ));
        }
        if !seen.insert(path.clone()) {
            return Err(format!("tarball 含重复路径，已拒绝解包：{path}"));
        }
        entries.push(TarEntry {
            path,
            data: if is_dir { Vec::new() } else { body.to_vec() },
            is_dir,
        });
    }
    Ok(entries)
}

fn parse_pax_path(body: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(body);
    let mut rest = text.as_ref();
    while !rest.is_empty() {
        let sp = rest.find(' ')?;
        let len: usize = rest[..sp].parse().ok()?;
        if len == 0 || len > rest.len() {
            return None;
        }
        let record = &rest[sp + 1..len];
        if let Some(v) = record.strip_prefix("path=") {
            return Some(v.trim_end_matches('\n').to_string());
        }
        rest = &rest[len..];
    }
    None
}

/// 真解包 `.tgz` 到 `dest`（须为不存在或空目录，防覆盖已有文件）。
/// npm pack 形态的 `package/` 前缀自动剥掉。返回解出的文件清单。
pub fn extract_tgz(bytes: &[u8], dest: &Path) -> Result<Vec<String>, String> {
    unpack_tgz(bytes, dest, |mut entries| {
        // npm pack 统一带 package/ 前缀；全条目同前缀才剥
        if entries
            .iter()
            .all(|e| e.path == "package" || e.path.starts_with("package/"))
        {
            for e in &mut entries {
                e.path = e.path.trim_start_matches("package/").to_string();
            }
            entries.retain(|e| !e.path.is_empty());
        }
        Ok(entries)
    })
}

/// 真解包 GitHub archive（tar.gz）到 `dest`：顶层 `repo-ref/`
/// 目录自动剥一层（全条目同顶层目录才剥）；`subdir` 给定时
/// 只取该子目录内容落到 dest 根（monorepo 插件包位置）。
/// 防穿越/链接/炸弹校验与 [`extract_tgz`] 同一套。返回文件清单。
pub fn extract_archive(
    bytes: &[u8],
    dest: &Path,
    subdir: Option<&str>,
) -> Result<Vec<String>, String> {
    let subdir = match subdir.map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        Some(sub) => {
            let sub = sub.trim_matches('/');
            if sub.is_empty() || crate::is_unsafe_bundle_path(sub) {
                return Err(format!("archive 子目录不合法：{sub}"));
            }
            // 折叠 . 段，与 tar 路径规范化口径一致
            let parts: Vec<&str> = sub.split('/').filter(|s| *s != ".").collect();
            if parts.is_empty() {
                None
            } else {
                Some(parts.join("/"))
            }
        }
    };
    unpack_tgz(bytes, dest, |mut entries| {
        // GitHub archive 全条目同顶层目录 repo-ref/：剥一层。
        // 顶层已有散文件（首段不一致）则不剥，按原样落。
        let top = entries
            .first()
            .map(|e| e.path.split('/').next().unwrap_or("").to_string());
        if let Some(top) = top.filter(|t| !t.is_empty()) {
            let prefix = format!("{top}/");
            if entries
                .iter()
                .all(|e| e.path == top || e.path.starts_with(&prefix))
                && entries.iter().any(|e| e.path.starts_with(&prefix))
            {
                for e in &mut entries {
                    e.path = e.path.strip_prefix(&prefix).unwrap_or("").to_string();
                }
                entries.retain(|e| !e.path.is_empty());
            }
        }
        if let Some(sub) = &subdir {
            let prefix = format!("{sub}/");
            entries.retain(|e| e.path == *sub || e.path.starts_with(&prefix));
            if !entries.iter().any(|e| !e.is_dir) {
                return Err(format!(
                    "archive 里没有子目录 {sub}（或子目录是空的），检查 GitHub spec 的子目录"
                ));
            }
            for e in &mut entries {
                e.path = e.path.strip_prefix(&prefix).unwrap_or("").to_string();
            }
            entries.retain(|e| !e.path.is_empty());
        }
        Ok(entries)
    })
}

/// 解包共用骨架：gzip 限额解压 → tar 解析（防穿越/链接/炸弹）
/// → transform 做前缀剥离/子目录选取 → 落盘（dest 须不存在
/// 或为空，防覆盖）。
fn unpack_tgz(
    bytes: &[u8],
    dest: &Path,
    transform: impl FnOnce(Vec<TarEntry>) -> Result<Vec<TarEntry>, String>,
) -> Result<Vec<String>, String> {
    if bytes.len() > MAX_TGZ_BYTES {
        return Err(format!("tarball 过大（上限 {}MB）", MAX_TGZ_BYTES >> 20));
    }
    let mut decoder = flate2::read::GzDecoder::new(bytes);
    let mut tar_data = Vec::new();
    decoder
        .by_ref()
        .take((MAX_UNPACKED_BYTES + 1) as u64)
        .read_to_end(&mut tar_data)
        .map_err(|e| format!("tarball 不是合法 gzip：{e}"))?;
    if tar_data.len() > MAX_UNPACKED_BYTES {
        return Err(format!(
            "tarball 解压后过大（上限 {}MB，疑似压缩炸弹）",
            MAX_UNPACKED_BYTES >> 20
        ));
    }
    let entries = parse_tar(&tar_data)?;
    if entries.is_empty() {
        return Err("tarball 是空的".to_string());
    }
    let entries = transform(entries)?;
    if entries.is_empty() {
        return Err("tarball 解包后是空的".to_string());
    }
    // 前缀剥离/子目录选取后可能撞路径（package/a 与 a 归一后同名），
    // 大小写不敏感文件系统（Windows/macOS）上 A.js/a.js 也会互覆；
    // 文件与目录同名祖先冲突（a 是文件、a/b 又要建目录）同样拒。
    // 全部在落盘前查，不留半成品。
    {
        let mut seen: BTreeSet<String> = BTreeSet::new();
        let mut file_paths: BTreeSet<String> = BTreeSet::new();
        for e in &entries {
            if !seen.insert(e.path.to_ascii_lowercase()) {
                return Err(format!("tarball 含重复路径，已拒绝解包：{}", e.path));
            }
            if !e.is_dir {
                file_paths.insert(e.path.to_ascii_lowercase());
            }
        }
        for e in &entries {
            let mut anc = e.path.as_str();
            while let Some(i) = anc.rfind('/') {
                anc = &anc[..i];
                if file_paths.contains(&anc.to_ascii_lowercase()) {
                    return Err(format!(
                        "tarball 条目路径冲突（{anc} 既是文件又是目录），已拒绝解包"
                    ));
                }
            }
        }
    }
    if dest.exists() {
        let non_empty = std::fs::read_dir(dest)
            .map(|mut rd| rd.next().is_some())
            .unwrap_or(true);
        if non_empty {
            return Err(format!("解包目标目录非空，拒绝覆盖：{}", dest.display()));
        }
    }
    std::fs::create_dir_all(dest).map_err(|e| format!("解包目录创建失败：{e}"))?;
    let base = dest
        .canonicalize()
        .map_err(|e| format!("解包目录不可用：{e}"))?;
    // 落盘中途失败清掉整个解包目录（dest 进来时不存在或为空，
    // 里面只可能是本次半成品），不留残缺插件目录冒充已安装。
    let write_all = |base: &Path| -> Result<Vec<String>, String> {
        let mut files = Vec::new();
        for entry in &entries {
            let target = base.join(&entry.path);
            if !target.starts_with(&base) {
                return Err(format!("tarball 条目路径不安全：{}", entry.path));
            }
            if entry.is_dir {
                std::fs::create_dir_all(&target)
                    .map_err(|e| format!("解包建目录失败 {}：{e}", entry.path))?;
            } else {
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| format!("解包建目录失败 {}：{e}", entry.path))?;
                }
                std::fs::write(&target, &entry.data)
                    .map_err(|e| format!("解包写文件失败 {}：{e}", entry.path))?;
                files.push(entry.path.clone());
            }
        }
        files.sort();
        Ok(files)
    };
    match write_all(&base) {
        Ok(files) => Ok(files),
        Err(e) => {
            let _ = std::fs::remove_dir_all(dest);
            Err(e)
        }
    }
}

/// 解包 `.tgz` 并按 bundle 口径全量校验（manifest/dsh.bundle/
/// cordis.patch.yml/bundle 入口/沙箱加载）；校验不过清掉解包
/// 目录，不留半成品登记。
pub fn inspect_tgz(bytes: &[u8], dest: &Path) -> Result<BundleInspection, String> {
    let files = extract_tgz(bytes, dest)?;
    match inspect_dir_with_files(dest, Some(files)) {
        Ok(insp) => Ok(insp),
        Err(e) => {
            let _ = std::fs::remove_dir_all(dest);
            Err(e)
        }
    }
}

/// 解包 GitHub archive 并按 bundle 口径全量校验（顶层
/// `repo-ref/` 自动剥一层，`subdir` 只取子目录）；校验不过
/// 清掉解包目录，不留半成品登记。
pub fn inspect_archive(
    bytes: &[u8],
    dest: &Path,
    subdir: Option<&str>,
) -> Result<BundleInspection, String> {
    let files = extract_archive(bytes, dest, subdir)?;
    match inspect_dir_with_files(dest, Some(files)) {
        Ok(insp) => Ok(insp),
        Err(e) => {
            let _ = std::fs::remove_dir_all(dest);
            Err(e)
        }
    }
}

// ---------- GitHub 安装 spec ----------

/// GitHub 插件来源 spec：`github:owner/repo[#ref[:子目录]]`，
/// 也认裸 `owner/repo#ref` 与 `https://github.com/owner/repo(.git)#ref`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GithubSpec {
    pub owner: String,
    pub repo: String,
    /// 分支/tag/commit；None = 默认分支（HEAD）。
    pub git_ref: Option<String>,
    /// 仓库内子目录（monorepo 里的插件包位置）。
    pub subdir: Option<String>,
}

impl GithubSpec {
    /// 拉 manifest 的 raw 地址（ref 进路径，分支名含 `/` 原样保留）。
    pub fn raw_package_json_url(&self) -> String {
        let git_ref = self.git_ref.as_deref().unwrap_or("HEAD");
        match &self.subdir {
            Some(sub) => format!(
                "https://raw.githubusercontent.com/{}/{}/{}/{}/package.json",
                self.owner, self.repo, git_ref, sub
            ),
            None => format!(
                "https://raw.githubusercontent.com/{}/{}/{}/package.json",
                self.owner, self.repo, git_ref
            ),
        }
    }

    /// codeload archive 下载地址（ref 缺省 HEAD；子目录不进
    /// URL——archive 是整仓，子目录在解包时选取）。
    pub fn archive_url(&self) -> String {
        format!(
            "https://codeload.github.com/{}/{}/tar.gz/{}",
            self.owner,
            self.repo,
            self.git_ref.as_deref().unwrap_or("HEAD")
        )
    }

    /// 落库 source 串（可回溯到确切 ref）。
    pub fn source_string(&self) -> String {
        let mut s = format!("github:{}/{}", self.owner, self.repo);
        if let Some(r) = &self.git_ref {
            s.push('#');
            s.push_str(r);
            if let Some(sub) = &self.subdir {
                s.push(':');
                s.push_str(sub);
            }
        }
        s
    }
}

fn valid_repo_part(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

pub fn parse_github_spec(spec: &str) -> Result<GithubSpec, String> {
    let raw = spec.trim();
    if raw.is_empty() {
        return Err("先填 GitHub 仓库 owner/repo".to_string());
    }
    let (path_part, frag) = match raw.split_once('#') {
        Some((p, f)) => (p, Some(f)),
        None => (raw, None),
    };
    let stripped = path_part
        .strip_prefix("github:")
        .or_else(|| path_part.strip_prefix("git+https://github.com/"))
        .or_else(|| path_part.strip_prefix("https://github.com/"))
        .or_else(|| path_part.strip_prefix("http://github.com/"))
        .unwrap_or(path_part)
        .trim_end_matches('/');
    let path_part = stripped.strip_suffix(".git").unwrap_or(stripped);
    let mut segs = path_part.split('/').filter(|s| !s.is_empty());
    let (owner, repo) = match (segs.next(), segs.next(), segs.next()) {
        (Some(o), Some(r), None) => (o.to_string(), r.to_string()),
        _ => {
            return Err(format!(
                "GitHub 仓库格式应为 owner/repo（可带 #分支/tag/commit）：{spec}"
            ))
        }
    };
    if !valid_repo_part(&owner) || !valid_repo_part(&repo) {
        return Err(format!("GitHub owner/repo 含非法字符：{spec}"));
    }
    let (git_ref, subdir) = match frag {
        None => (None, None),
        Some(f) => {
            let f = f.trim();
            if f.is_empty() {
                return Err("GitHub spec 的 # 后面要填分支/tag/commit".to_string());
            }
            if let Some(semver) = f.strip_prefix("semver:") {
                return Err(format!(
                    "GitHub spec 的 semver ref（{semver}）暂不支持，请直接填分支/tag/commit"
                ));
            }
            let (r, sub) = match f.split_once(':') {
                Some((r, sub)) => (r, Some(sub.trim_matches('/').to_string())),
                None => (f, None),
            };
            if r.is_empty()
                || r.starts_with('-')
                || r.contains("..")
                || !r
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/'))
            {
                return Err(format!("GitHub ref 不合法：{r}"));
            }
            if let Some(sub) = &sub {
                if sub.is_empty() || crate::is_unsafe_bundle_path(sub) {
                    return Err(format!("GitHub 子目录不合法：{sub}"));
                }
            }
            (Some(r.to_string()), sub)
        }
    };
    Ok(GithubSpec {
        owner,
        repo,
        git_ref,
        subdir,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manifest_parse_shapes() {
        let m = parse_manifest_json(
            r#"{"name":"@scope/demo","version":"1.2.3","description":"演示",
                "dsh":{"bundle":"dist/index.js","client":{"path":"dist/client.js"},
                       "category":"Tools","permissions":["tools.register","log"]}}"#,
        )
        .unwrap();
        assert_eq!(m.name, "@scope/demo");
        assert_eq!(m.dsh_bundle.as_deref(), Some("dist/index.js"));
        assert_eq!(m.dsh_client.as_deref(), Some("dist/client.js"));
        assert_eq!(m.category, "Tools");
        assert_eq!(m.permissions.len(), 2);
        // bundle 对象形 + 顶层 category 回退
        let m = parse_manifest_json(
            r#"{"name":"x","category":"Web","dsh":{"bundle":{"entry":"lib/main.js"}}}"#,
        )
        .unwrap();
        assert_eq!(m.dsh_bundle.as_deref(), Some("lib/main.js"));
        assert_eq!(m.category, "Web");
        assert!(parse_manifest_json("{oops").is_err());
        let m = parse_manifest_json(r#"{"name":"plain"}"#).unwrap();
        assert!(m.dsh_bundle.is_none());
    }

    #[test]
    fn cordis_patch_parse() {
        let entries = parse_cordis_patch(
            "# 注释\n- id: demo\n  name: '@scope/demo'\n  config:\n    prefix: hi # 行尾注释\n    retries: 3\n- id: other\n  disabled: true\n",
        )
        .unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].id.as_deref(), Some("demo"));
        assert_eq!(entries[0].name.as_deref(), Some("@scope/demo"));
        assert!(!entries[0].disabled);
        assert_eq!(entries[0].config_keys, vec!["prefix", "retries"]);
        // config 标量值真解析（string/number），供 profile 合并
        assert_eq!(
            entries[0].config["prefix"],
            serde_json::Value::String("hi".into())
        );
        assert_eq!(entries[0].config["retries"], serde_json::Value::from(3));
        assert!(entries[1].disabled);
        // 包裹键 + 流式映射
        let entries = parse_cordis_patch("plugins:\n  - {id: a, name: pkg-a}\n").unwrap();
        assert_eq!(entries[0].name.as_deref(), Some("pkg-a"));
        // 缺 id/name、空、纯文本都拒
        assert!(parse_cordis_patch("- config:\n    x: 1\n").is_err());
        assert!(parse_cordis_patch("").is_err());
        assert!(parse_cordis_patch("just text\n").is_err());
        assert!(parse_cordis_patch("- id: a\n\tname: b\n").is_err());
    }

    #[test]
    fn github_spec_ref() {
        let s = parse_github_spec("github:deepseek-ai/dsh-plugin-demo#v1.2.0").unwrap();
        assert_eq!(s.git_ref.as_deref(), Some("v1.2.0"));
        assert_eq!(
            s.raw_package_json_url(),
            "https://raw.githubusercontent.com/deepseek-ai/dsh-plugin-demo/v1.2.0/package.json"
        );
        assert_eq!(
            s.source_string(),
            "github:deepseek-ai/dsh-plugin-demo#v1.2.0"
        );
        // 无 ref 走 HEAD；分支含斜杠；子目录
        let s = parse_github_spec("owner/repo").unwrap();
        assert!(s.raw_package_json_url().contains("/HEAD/package.json"));
        let s = parse_github_spec("github:o/r#feat/new-ui:packages/demo").unwrap();
        assert_eq!(s.git_ref.as_deref(), Some("feat/new-ui"));
        assert_eq!(s.subdir.as_deref(), Some("packages/demo"));
        assert!(s
            .raw_package_json_url()
            .ends_with("/feat/new-ui/packages/demo/package.json"));
        // URL 形 + .git
        let s = parse_github_spec("https://github.com/o/r.git#main").unwrap();
        assert_eq!((s.owner.as_str(), s.repo.as_str()), ("o", "r"));
        // 非法形态
        for bad in [
            "",
            "justname",
            "a/b/c",
            "github:o/r#",
            "github:o/r#semver:^1.0.0",
            "github:o/r#../evil",
            "github:../r",
            "github:o/r#ref:../outside",
        ] {
            assert!(parse_github_spec(bad).is_err(), "bad={bad}");
        }
    }

    /// 手工拼一个 tar（ustar）再 gzip，供解包测试——不依赖外部 tar 命令。
    fn make_tgz(entries: &[(&str, u8, &[u8])]) -> Vec<u8> {
        let mut tar = Vec::new();
        for (name, typeflag, body) in entries {
            let mut header = [0u8; 512];
            header[..name.len()].copy_from_slice(name.as_bytes());
            let mode = b"0000644\0";
            header[100..108].copy_from_slice(mode);
            let size = format!("{:011o}\0", body.len());
            header[124..136].copy_from_slice(size.as_bytes());
            header[156] = *typeflag;
            header[257..263].copy_from_slice(b"ustar\0");
            header[263..265].copy_from_slice(b"00");
            for b in &mut header[148..156] {
                *b = b' ';
            }
            let sum: u64 = header.iter().map(|&b| b as u64).sum();
            let chksum = format!("{:06o}\0 ", sum);
            header[148..156].copy_from_slice(chksum.as_bytes());
            tar.extend_from_slice(&header);
            tar.extend_from_slice(body);
            let pad = (512 - body.len() % 512) % 512;
            tar.extend(std::iter::repeat_n(0u8, pad));
        }
        tar.extend(std::iter::repeat_n(0u8, 1024));
        let mut gz = Vec::new();
        {
            use flate2::write::GzEncoder;
            use std::io::Write;
            let mut enc = GzEncoder::new(&mut gz, flate2::Compression::default());
            enc.write_all(&tar).unwrap();
            enc.finish().unwrap();
        }
        gz
    }

    fn temp_dest(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "memchain-plugin-bundle-test-{}-{tag}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    const DEMO_MANIFEST: &str = r#"{"name":"@scope/demo","version":"1.0.0",
        "dsh":{"bundle":"dist/index.js","category":"Tools"}}"#;
    const DEMO_PATCH: &str = "- id: demo\n  name: '@scope/demo'\n";
    const DEMO_BUNDLE: &str =
        "module.exports.apply=(ctx)=>ctx.tools.register({name:'demo-echo',desc:'演示'});";

    #[test]
    fn tgz_extract_and_inspect() {
        let tgz = make_tgz(&[
            ("package/package.json", b'0', DEMO_MANIFEST.as_bytes()),
            ("package/cordis.patch.yml", b'0', DEMO_PATCH.as_bytes()),
            ("package/dist/index.js", b'0', DEMO_BUNDLE.as_bytes()),
        ]);
        let dest = temp_dest("ok");
        let insp = inspect_tgz(&tgz, &dest).unwrap();
        assert_eq!(insp.validated.name, "@scope/demo");
        assert_eq!(insp.validated.category, "Tools");
        assert_eq!(insp.patch_entries.len(), 1);
        assert_eq!(insp.tools[0].name, "demo-echo");
        assert_eq!(insp.files.len(), 3);
        assert!(dest.join("package.json").is_file());
        let _ = std::fs::remove_dir_all(&dest);
    }

    #[test]
    fn tgz_rejects_traversal_symlink_and_bad_bundles() {
        // 穿越
        let tgz = make_tgz(&[("../evil.js", b'0', b"x")]);
        assert!(extract_tgz(&tgz, &temp_dest("trav")).is_err());
        let tgz = make_tgz(&[("/abs/evil.js", b'0', b"x")]);
        assert!(extract_tgz(&tgz, &temp_dest("abs")).is_err());
        // 符号链接/硬链接
        let tgz = make_tgz(&[("package/link.js", b'2', b"")]);
        let err = extract_tgz(&tgz, &temp_dest("sym")).unwrap_err();
        assert!(err.contains("符号链接"), "{err}");
        // 重复路径
        let tgz = make_tgz(&[("package/a.js", b'0', b"1"), ("package/a.js", b'0', b"2")]);
        assert!(extract_tgz(&tgz, &temp_dest("dup")).is_err());
        // 大小写撞名（Windows/macOS 互覆）与文件/目录祖先冲突拒，
        // 且不留半成品目录
        let dest = temp_dest("case-dup");
        let tgz = make_tgz(&[("package/A.js", b'0', b"1"), ("package/a.js", b'0', b"2")]);
        assert!(extract_tgz(&tgz, &dest).is_err());
        assert!(!dest.exists());
        let dest = temp_dest("file-dir-conflict");
        let tgz = make_tgz(&[("package/a", b'0', b"1"), ("package/a/b.js", b'0', b"2")]);
        assert!(extract_tgz(&tgz, &dest).is_err());
        assert!(!dest.exists());
        // 非 gzip
        assert!(extract_tgz(b"not gzip at all", &temp_dest("gz")).is_err());
        // 缺 cordis.patch.yml：校验拒且清掉解包目录
        let tgz = make_tgz(&[
            ("package/package.json", b'0', DEMO_MANIFEST.as_bytes()),
            ("package/dist/index.js", b'0', DEMO_BUNDLE.as_bytes()),
        ]);
        let dest = temp_dest("nopatch");
        let err = inspect_tgz(&tgz, &dest).unwrap_err();
        assert!(err.contains("cordis.patch.yml"), "{err}");
        assert!(!dest.exists(), "校验失败不留半成品目录");
        // 缺 dsh.bundle
        let tgz = make_tgz(&[
            ("package/package.json", b'0', br#"{"name":"plain"}"#),
            ("package/cordis.patch.yml", b'0', DEMO_PATCH.as_bytes()),
        ]);
        let err = inspect_tgz(&tgz, &temp_dest("nobundle")).unwrap_err();
        assert!(err.contains("dsh.bundle"), "{err}");
        // bundle 文件不存在 / apply 缺失
        let tgz = make_tgz(&[
            ("package/package.json", b'0', DEMO_MANIFEST.as_bytes()),
            ("package/cordis.patch.yml", b'0', DEMO_PATCH.as_bytes()),
        ]);
        assert!(inspect_tgz(&tgz, &temp_dest("nofile")).is_err());
        let tgz = make_tgz(&[
            ("package/package.json", b'0', DEMO_MANIFEST.as_bytes()),
            ("package/cordis.patch.yml", b'0', DEMO_PATCH.as_bytes()),
            ("package/dist/index.js", b'0', b"module.exports={};"),
        ]);
        let err = inspect_tgz(&tgz, &temp_dest("noapply")).unwrap_err();
        assert!(err.contains("apply"), "{err}");
    }

    #[test]
    fn local_dir_inspect() {
        let dir = temp_dest("local");
        std::fs::create_dir_all(dir.join("dist")).unwrap();
        std::fs::write(dir.join("package.json"), DEMO_MANIFEST).unwrap();
        std::fs::write(dir.join("cordis.patch.yml"), DEMO_PATCH).unwrap();
        std::fs::write(dir.join("dist/index.js"), DEMO_BUNDLE).unwrap();
        let insp = inspect_plugin_dir(&dir).unwrap();
        assert_eq!(insp.validated.name, "@scope/demo");
        assert_eq!(insp.tools.len(), 1);
        assert!(insp.files.contains(&"dist/index.js".to_string()));
        // 删 patch 即拒
        std::fs::remove_file(dir.join("cordis.patch.yml")).unwrap();
        assert!(inspect_plugin_dir(&dir).is_err());
        let _ = std::fs::remove_dir_all(&dir);
        assert!(inspect_plugin_dir(&dir).is_err());
    }

    #[test]
    fn cordis_patch_config_scalars() {
        let entries = parse_cordis_patch(
            "- id: demo\n  config:\n    prefix: 'hi there'\n    retries: 3\n    ratio: 1.5\n    flag: true\n    quoted-num: \"0123\"\n- {id: flow, config: {x: 1, y: hi, z: false}}\n- id: inline\n  config: {a: 2}\n",
        )
        .unwrap();
        assert_eq!(entries.len(), 3);
        let c = &entries[0].config;
        assert_eq!(c["prefix"], serde_json::Value::String("hi there".into()));
        assert_eq!(c["retries"], serde_json::Value::from(3));
        assert_eq!(c["ratio"], serde_json::json!(1.5));
        assert_eq!(c["flag"], serde_json::Value::Bool(true));
        assert_eq!(c["quoted-num"], serde_json::Value::String("0123".into()));
        // 流式 config（条目流式映射内嵌套 + 条目级内联）
        assert_eq!(entries[1].config["x"], serde_json::Value::from(1));
        assert_eq!(
            entries[1].config["y"],
            serde_json::Value::String("hi".into())
        );
        assert_eq!(entries[1].config["z"], serde_json::Value::Bool(false));
        assert_eq!(entries[2].config["a"], serde_json::Value::from(2));
    }

    #[test]
    fn archive_strips_top_dir_and_subdir() {
        // GitHub archive 形态：repo-main/ 顶层 + monorepo 子目录
        let tgz = make_tgz(&[
            ("repo-main/", b'5', b""),
            ("repo-main/README.md", b'0', b"readme"),
            (
                "repo-main/packages/demo/package.json",
                b'0',
                DEMO_MANIFEST.as_bytes(),
            ),
            (
                "repo-main/packages/demo/cordis.patch.yml",
                b'0',
                DEMO_PATCH.as_bytes(),
            ),
            (
                "repo-main/packages/demo/dist/index.js",
                b'0',
                DEMO_BUNDLE.as_bytes(),
            ),
        ]);
        // 子目录选取：只取 packages/demo 落包根并全量校验
        let dest = temp_dest("archive-sub");
        let insp = inspect_archive(&tgz, &dest, Some("packages/demo")).unwrap();
        assert_eq!(insp.validated.name, "@scope/demo");
        assert_eq!(insp.files.len(), 3);
        assert!(dest.join("package.json").is_file());
        assert!(!dest.join("README.md").exists());
        let _ = std::fs::remove_dir_all(&dest);
        // 不带子目录：剥顶层后包根无 package.json，校验拒且清目录
        let dest = temp_dest("archive-root");
        assert!(inspect_archive(&tgz, &dest, None).is_err());
        assert!(!dest.exists());
        // 子目录不存在：明确报错
        let err =
            extract_archive(&tgz, &temp_dest("archive-nosub"), Some("packages/nope")).unwrap_err();
        assert!(err.contains("子目录"), "{err}");
        // 子目录穿越拒
        assert!(extract_archive(&tgz, &temp_dest("archive-trav"), Some("../outside")).is_err());
        // archive 内穿越/链接条目仍被同一套校验拒
        let evil = make_tgz(&[("repo-main/../evil.js", b'0', b"x")]);
        assert!(extract_archive(&evil, &temp_dest("archive-evil"), None).is_err());
        let link = make_tgz(&[("repo-main/link.js", b'2', b"")]);
        assert!(extract_archive(&link, &temp_dest("archive-link"), None).is_err());
        // 插件就在仓库根：剥顶层即包根
        let root_tgz = make_tgz(&[
            ("repo-v1/package.json", b'0', DEMO_MANIFEST.as_bytes()),
            ("repo-v1/cordis.patch.yml", b'0', DEMO_PATCH.as_bytes()),
            ("repo-v1/dist/index.js", b'0', DEMO_BUNDLE.as_bytes()),
        ]);
        let dest = temp_dest("archive-rootpkg");
        let insp = inspect_archive(&root_tgz, &dest, None).unwrap();
        assert_eq!(insp.tools[0].name, "demo-echo");
        let _ = std::fs::remove_dir_all(&dest);
    }

    #[test]
    fn client_entry_must_exist_and_fit() {
        const CLIENT_MANIFEST: &str = r#"{"name":"@scope/demo","version":"1.0.0",
            "dsh":{"bundle":"dist/index.js","client":"dist/client.js"}}"#;
        // 声明了 client 但包内没这个文件：拒登记且清解包目录
        let tgz = make_tgz(&[
            ("package/package.json", b'0', CLIENT_MANIFEST.as_bytes()),
            ("package/cordis.patch.yml", b'0', DEMO_PATCH.as_bytes()),
            ("package/dist/index.js", b'0', DEMO_BUNDLE.as_bytes()),
        ]);
        let dest = temp_dest("client-missing");
        let err = inspect_tgz(&tgz, &dest).unwrap_err();
        assert!(err.contains("dsh.client"), "{err}");
        assert!(!dest.exists(), "校验失败不留半成品目录");
        // client 入口真在：client_rel 报告、has_client 保留
        let tgz = make_tgz(&[
            ("package/package.json", b'0', CLIENT_MANIFEST.as_bytes()),
            ("package/cordis.patch.yml", b'0', DEMO_PATCH.as_bytes()),
            ("package/dist/index.js", b'0', DEMO_BUNDLE.as_bytes()),
            ("package/dist/client.js", b'0', b"export default {};"),
        ]);
        let dest = temp_dest("client-ok");
        let insp = inspect_tgz(&tgz, &dest).unwrap();
        assert!(insp.has_client);
        assert_eq!(insp.client_rel.as_deref(), Some("dist/client.js"));
        let _ = std::fs::remove_dir_all(&dest);
        // client 入口超 2MB：拒
        let big = vec![b'x'; (2 << 20) + 1];
        let tgz = make_tgz(&[
            ("package/package.json", b'0', CLIENT_MANIFEST.as_bytes()),
            ("package/cordis.patch.yml", b'0', DEMO_PATCH.as_bytes()),
            ("package/dist/index.js", b'0', DEMO_BUNDLE.as_bytes()),
            ("package/dist/client.js", b'0', &big),
        ]);
        let err = inspect_tgz(&tgz, &temp_dest("client-big")).unwrap_err();
        assert!(err.contains("dsh.client") && err.contains("过大"), "{err}");
        // 未声明 client：client_rel None、has_client false
        let tgz = make_tgz(&[
            ("package/package.json", b'0', DEMO_MANIFEST.as_bytes()),
            ("package/cordis.patch.yml", b'0', DEMO_PATCH.as_bytes()),
            ("package/dist/index.js", b'0', DEMO_BUNDLE.as_bytes()),
        ]);
        let dest = temp_dest("client-none");
        let insp = inspect_tgz(&tgz, &dest).unwrap();
        assert!(!insp.has_client);
        assert_eq!(insp.client_rel, None);
        let _ = std::fs::remove_dir_all(&dest);
    }
}
