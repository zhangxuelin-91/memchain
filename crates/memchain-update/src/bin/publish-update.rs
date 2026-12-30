//! 发布热更新（原 `scripts/publish-update.mjs` 等价迁移）：打包
//! frontend-dist 全部文件 + sidecar/server.mjs
//! -> update/package-<version>.json，写 update/manifest.json。
//!
//! 用法（工程根目录）：
//!   cargo run -p memchain-update --bin publish-update -- 0.3.1 "更新说明"
//!   MEMCHAIN_GITHUB_REPO=用户名/memchain cargo run -p memchain-update \
//!     --bin publish-update -- 0.3.1 "说明"
//! 大改需重装（壳/core 大改）：加 installer 字段，旧壳软件内弹窗
//! 点「立即更新」下载安装包，不再静默热更新：
//!   cargo run -p memchain-update --bin publish-update -- 0.4.0 "大改说明" \
//!     --installer-version 0.4.0 \
//!     --installer-url https://github.com/<用户名>/memchain/releases/download/v0.4.0/MemChain-0.4.0-setup.exe \
//!     --installer-notes "弹窗里显示的更新说明" \
//!     --installer-sha256 <安装包 sha256，可选，给了就校验>
//! 之后的小更新默认沿用旧 installer（旧壳用户还没重装时弹窗
//! 不能消失）：本地上一份 manifest 与远端 manifest（回填过
//! installer 时本地可能没有）都查，取版本高者、同版取远端；
//! 确认不再需要时加 --no-installer 清掉。远端查不到且本地也
//! 没有 installer 时默认中止（怕把远端回填的 installer 覆盖
//! 没了），确属离线发布加 --offline。MEMCHAIN_MANIFEST_URL
//! 可指定远端 manifest 地址（测试/镜像）；工程根目录默认从
//! 当前目录向上找含 sidecar/server.mjs 与 package.json 的目录，
//! MEMCHAIN_PUBLISH_ROOT 可显式指定。
//! 前置：先构建 React 界面（cd app && npm run build，产物 frontend-dist/）。
//!
//! 参数解析、installer 校验、沿用/拦截口径、日志与报错文案与原
//! JS 脚本逐项一致（发布侧校验比 core 的 manifest 解析更严：
//! notes/sha256 类型写错也拦，不原样传播到用户端）。沙盒测试
//! 在本文件 #[cfg(test)]，等价原 tests/publish-update.mjs。

use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use memchain_update::{
    cmp_ver, is_allowed_update_file, is_valid_semver, is_valid_sha256_hex, sha256_hex,
    InstallerInfo,
};
use serde_json::Value;

const VALUE_FLAGS: [&str; 4] = [
    "--installer-version",
    "--installer-url",
    "--installer-notes",
    "--installer-sha256",
];
const BOOL_FLAGS: [&str; 3] = ["--no-installer", "--offline", "--core-change"];

const USAGE: &str = "用法：cargo run -p memchain-update --bin publish-update -- \
<版本号 如 0.3.1> [更新说明] [--installer-version X --installer-url https://... \
[--installer-notes 说明] [--installer-sha256 hex] | --no-installer] [--offline]";

struct Args {
    version: String,
    notes: String,
    /// flag -> 值（bool flag 为 None，靠 contains_key 判存在）
    flags: HashMap<String, Option<String>>,
}

impl Args {
    fn flag(&self, name: &str) -> Option<&str> {
        self.flags.get(name).and_then(|v| v.as_deref())
    }
    fn has(&self, name: &str) -> bool {
        self.flags.contains_key(name)
    }
}

/// 参数解析：重复 flag / 缺值 / 未知 flag 都当场报错，不静默取首个
/// （与原 JS 逐项一致，含 notes 为空串时不跳过、按未知参数报错）。
fn parse_args(args: &[String]) -> Result<Args, String> {
    let version = args.first().cloned().unwrap_or_default();
    if !is_valid_semver(&version) {
        return Err(USAGE.to_string());
    }
    let notes = match args.get(1) {
        Some(s) if !s.starts_with("--") => s.clone(),
        _ => String::new(),
    };
    let mut flags: HashMap<String, Option<String>> = HashMap::new();
    let mut i = 1;
    while i < args.len() {
        if i == 1 && !notes.is_empty() {
            i += 1;
            continue;
        }
        let arg = &args[i];
        if BOOL_FLAGS.contains(&arg.as_str()) {
            if flags.contains_key(arg) {
                return Err(format!("参数 {arg} 重复"));
            }
            flags.insert(arg.clone(), None);
        } else if VALUE_FLAGS.contains(&arg.as_str()) {
            if flags.contains_key(arg) {
                return Err(format!("参数 {arg} 重复"));
            }
            match args.get(i + 1) {
                Some(v) if !v.starts_with("--") => {
                    flags.insert(arg.clone(), Some(v.clone()));
                    i += 1;
                }
                _ => return Err(format!("参数 {arg} 缺值")),
            }
        } else {
            return Err(format!("未知参数：{arg}"));
        }
        i += 1;
    }
    Ok(Args {
        version,
        notes,
        flags,
    })
}

/// JS `JSON.stringify(v)` 的报错展示：字段缺失（undefined）原样。
fn js_json(v: Option<&Value>) -> String {
    match v {
        None => "undefined".to_string(),
        Some(v) => serde_json::to_string(v).unwrap_or_else(|_| "undefined".to_string()),
    }
}

/// JS `\s` 字符集（installer.url 禁空白口径）。
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        ' ' | '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// installer 校验口径与 Rust manifest 解析一致（version semver、
/// url https 或安全相对路径、sha256 给了必须 64 hex）；沿用旧
/// installer 也走同一校验并只保留已知字段，写坏的旧字段在这里
/// 拦下，不原样传播到用户端让整份 manifest 被拒。
fn validate_installer(raw: &Value, from: &str) -> Result<InstallerInfo, String> {
    let Some(obj) = raw.as_object() else {
        return Err(format!(
            "{from} installer 不是对象，拒绝发布：先修好或加 --no-installer 明确清掉"
        ));
    };
    let iv = obj.get("version");
    let Some(version) = iv.and_then(Value::as_str).filter(|v| is_valid_semver(v)) else {
        return Err(format!(
            "{from} installer.version 不合法（{}），拒绝发布",
            js_json(iv)
        ));
    };
    let url_v = obj.get("url");
    let url_ok = |url: &str| {
        !url.is_empty()
            && !url.chars().any(|c| is_js_space(c) || c == '\\')
            && !url.starts_with("//")
            && (!url.contains("://")
                || url
                    .get(..8)
                    .map(|p| p.eq_ignore_ascii_case("https://"))
                    .unwrap_or(false))
            && (url.contains("://")
                || !url
                    .split(['/', '?', '#'])
                    .next()
                    .map(|head| head.contains(':'))
                    .unwrap_or(false))
    };
    let Some(url) = url_v.and_then(Value::as_str).filter(|u| url_ok(u)) else {
        return Err(format!(
            "{from} installer.url 不合法（须 https 或相对路径）：{}",
            js_json(url_v)
        ));
    };
    let sha = match obj.get("sha256") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(Value::String(s)) if is_valid_sha256_hex(s) => Some(s.to_ascii_lowercase()),
        Some(_) => {
            return Err(format!(
                "{from} installer.sha256 不合法（须 64 位 hex），拒绝发布"
            ))
        }
    };
    let notes = match obj.get("notes") {
        None => None,
        Some(Value::String(s)) if s.is_empty() => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(_) => return Err(format!("{from} installer.notes 必须是字符串，拒绝发布")),
    };
    Ok(InstallerInfo {
        version: version.to_string(),
        url: url.to_string(),
        notes,
        sha256: sha,
    })
}

/// JS 真值判断（旧 manifest 的 installer 字段是否算「有」）。
fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null | Value::Bool(false) => false,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

/// 标准 base64 编码（等价 Node `buf.toString('base64')`）。
fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0] as u32,
            *chunk.get(1).unwrap_or(&0) as u32,
            *chunk.get(2).unwrap_or(&0) as u32,
        ];
        let n = (b[0] << 16) | (b[1] << 8) | b[2];
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// 远端 manifest 抓取（原 JS fetch 口径：加时间戳防缓存、
/// cache-control: no-cache、8 秒超时、非 2xx 报 HTTP 状态）。
fn fetch_remote_manifest(remote_url: &str) -> Result<Value, String> {
    let sep = if remote_url.contains('?') { '&' } else { '?' };
    let full = format!("{remote_url}{sep}t={}", now_ms());
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_millis(8000))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(&full)
        .header("cache-control", "no-cache")
        .send()
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let text = resp.text().map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

fn walk_files(dir: &Path, out: &mut Vec<PathBuf>) -> Result<(), String> {
    let entries = std::fs::read_dir(dir).map_err(|e| e.to_string())?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let file_type = entry.file_type().map_err(|e| e.to_string())?;
        if file_type.is_dir() {
            walk_files(&entry.path(), out)?;
        } else if file_type.is_file() {
            out.push(entry.path());
        }
        // 符号链接等非常规条目跳过（原 JS Dirent 同口径）
    }
    Ok(())
}

fn json_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string())
}

/// 发布主流程：日志进 `logs`（调用方打 stdout），失败返回报错
/// 文案（调用方打 stderr 并以 1 退出），与原 JS die 口径一致。
/// `fetch` 为远端 manifest 抓取（生产走 fetch_remote_manifest，
/// 测试注入 mock）。
fn run_publish(
    root: &Path,
    args: &[String],
    remote_url: &str,
    fetch: &dyn Fn(&str) -> Result<Value, String>,
    logs: &mut Vec<String>,
) -> Result<(), String> {
    let args = parse_args(args)?;
    let version = &args.version;
    let notes = &args.notes;

    // 0.4.26 死循环根治：0.4.22 安装包 src-tauri/Cargo.toml
    // 漏升（壳自报 0.4.21）而 manifest installer=0.4.22，
    // needsReinstall 恒真、装完还判旧、无限重装。五处版本
    // （壳 Cargo/tauri.conf/app package/根 package/sidecar
    // VERSION；根 package 曾漏升停在 0.4.25 到 0.4.61）必须
    // 与发布版本一致，漏升一处直接拦下不发布。
    for (rel, needle) in [
        ("src-tauri/Cargo.toml", format!("version = \"{version}\"")),
        ("src-tauri/tauri.conf.json", format!("\"version\": \"{version}\"")),
        ("app/package.json", format!("\"version\": \"{version}\"")),
        ("package.json", format!("\"version\": \"{version}\"")),
        ("sidecar/server.mjs", format!("const VERSION = '{version}';")),
        ("memchain-core/Cargo.toml", format!("version = \"{version}\"")),
    ] {
        if let Ok(text) = std::fs::read_to_string(root.join(rel)) {
            if !text.contains(&needle) {
                return Err(format!(
                    "{rel} 版本与发布版本 {version} 不一致（漏升会导致更新死循环）：先统一六处版本（含 core）再发布"
                ));
            }
        }
    }

    // 本地上一份 manifest（可能缺 installer：远端回填过而本地没同步）
    let prev_local: Option<Value> =
        std::fs::read_to_string(root.join("update").join("manifest.json"))
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok());
    // 远端 manifest：默认仓库与 core 更新源一致；查不到不立刻失败，
    // 由下面按「本地有没有 installer 兜底」决定是否中止。
    let mut prev_remote: Option<Value> = None;
    let mut remote_error = String::new();
    if !args.has("--offline") {
        match fetch(remote_url) {
            Ok(v) => prev_remote = Some(v),
            Err(e) => remote_error = e,
        }
    }
    // 版本必须比本地/远端都新：同版重发用户端不会更新、降版会
    // 让择新逻辑混乱，都在这里拦下（重发同版修包请升一位）。
    for (prev, from) in [(&prev_local, "本地"), (&prev_remote, "远端")] {
        if let Some(prev_version) = prev
            .as_ref()
            .and_then(|p| p.get("version"))
            .and_then(Value::as_str)
            .filter(|v| is_valid_semver(v))
        {
            if cmp_ver(version, prev_version) != Ordering::Greater {
                return Err(format!(
                    "新版本 {version} 不高于{from} manifest 的 {prev_version}：升一位版本号再发布"
                ));
            }
        }
    }

    let has_installer_flags = VALUE_FLAGS.iter().any(|f| args.has(f));
    let installer: Option<InstallerInfo>;
    if args.has("--no-installer") && has_installer_flags {
        return Err("--no-installer 与 --installer-* 不能同时给".to_string());
    } else if args.has("--no-installer") {
        installer = None;
        logs.push("已明确清掉 installer（--no-installer）：本次为纯热更新".to_string());
    } else if has_installer_flags {
        let mut raw = serde_json::Map::new();
        raw.insert(
            "version".into(),
            Value::String(args.flag("--installer-version").unwrap_or("").to_string()),
        );
        raw.insert(
            "url".into(),
            Value::String(args.flag("--installer-url").unwrap_or("").to_string()),
        );
        if let Some(n) = args.flag("--installer-notes") {
            raw.insert("notes".into(), Value::String(n.to_string()));
        }
        raw.insert(
            "sha256".into(),
            Value::String(args.flag("--installer-sha256").unwrap_or("").to_string()),
        );
        let inst = validate_installer(&Value::Object(raw), "参数")?;
        // 原 JS /^https:\/\/\S+$/（大小写敏感，空白已在校验里拦）
        if !inst.url.starts_with("https://") || inst.url.len() <= "https://".len() {
            return Err("--installer-url 必须是 https 地址（安装包直链）".to_string());
        }
        if cmp_ver(&inst.version, version) == Ordering::Less {
            return Err(format!(
                "--installer-version {} 低于热更新版本 {version}：大改安装包版本应 >= 本次版本，否则旧壳判定不到重装",
                inst.version
            ));
        }
        installer = Some(inst);
    } else {
        // 沿用旧 installer：本地与远端都查，取版本高者、同版取远端
        // （远端回填的 url/sha 更新）；小更新不覆盖它。
        let mut candidates: Vec<(InstallerInfo, &str)> = Vec::new();
        if let Some(raw) = prev_local
            .as_ref()
            .and_then(|p| p.get("installer"))
            .filter(|v| js_truthy(v))
        {
            candidates.push((validate_installer(raw, "本地旧 manifest")?, "本地"));
        }
        if let Some(raw) = prev_remote
            .as_ref()
            .and_then(|p| p.get("installer"))
            .filter(|v| js_truthy(v))
        {
            candidates.push((validate_installer(raw, "远端 manifest")?, "远端"));
        }
        if !candidates.is_empty() {
            let mut picked = if candidates.len() == 2
                && cmp_ver(&candidates[0].0.version, &candidates[1].0.version) == Ordering::Greater
            {
                candidates.into_iter().next().unwrap()
            } else {
                candidates.into_iter().last().unwrap()
            };
            // 同版 installer 合并 sha：本地预填无 sha、远端回填有
            // sha（或反之）时保留有 sha 的一份，sha 被覆盖没了
            // 弹窗下载就走不了镜像静默装（0.4.28 实锤）。
            if picked.0.sha256.is_none() {
                let other_sha = if picked.1 == "本地" {
                    prev_remote
                        .as_ref()
                        .and_then(|p| p.get("installer"))
                        .filter(|v| js_truthy(v))
                        .and_then(|raw| validate_installer(raw, "远端 manifest").ok())
                } else {
                    prev_local
                        .as_ref()
                        .and_then(|p| p.get("installer"))
                        .filter(|v| js_truthy(v))
                        .and_then(|raw| validate_installer(raw, "本地旧 manifest").ok())
                };
                if let Some(other) = other_sha {
                    if other.version == picked.0.version {
                        picked.0.sha256 = other.sha256;
                    }
                }
            }
            logs.push(format!(
                "沿用{}大改 installer {}（旧壳仍弹窗重装；不再需要加 --no-installer）",
                picked.1, picked.0.version
            ));
            if !remote_error.is_empty() {
                logs.push(format!(
                    "提醒：远端 manifest 没查到（{remote_error}），已按本地 installer 沿用"
                ));
            }
            installer = Some(picked.0);
        } else if !remote_error.is_empty() && !args.has("--offline") {
            return Err(format!(
                "远端 manifest 查不到（{remote_error}）且本地没有 installer：怕把远端回填的 installer 覆盖没了，已中止。联网重试，或确认无大改后加 --no-installer / --offline"
            ));
        } else {
            installer = None;
        }
    }

    // 版本不一致门（0.7.19）：含 core 改动时 installer 必须
    // 同版，否则用户装到的不是新内核、不得宣称生效；
    // 未标 --core-change 时沿用旧 installer 只警告明示。
    match &installer {
        Some(inst) if cmp_ver(&inst.version, version) == Ordering::Less => {
            if args.has("--core-change") {
                return Err(format!(
                    "含 core 改动但 installer {} < 发布版本 {version}：先出同版安装包回填 installer+sha 再发布，不得宣称新内核生效",
                    inst.version));
            }
            logs.push(format!(
                "警告：installer {} < 发布版本 {version}，含 core 改动须装同版包才生效（发版加 --core-change 拦截）",
                inst.version));
        }
        None if args.has("--core-change") => {
            return Err(format!(
                "含 core 改动但无 installer：先出 {version} 同版安装包回填再发布"));
        }
        _ => {}
    }
    let dist_root = root.join("frontend-dist");
    if !dist_root.join("index.html").exists() {
        return Err(
            "frontend-dist/index.html 缺失：先构建 React 界面（cd app && npm run build）再发布热更新"
                .to_string(),
        );
    }
    let mut dist_files = Vec::new();
    walk_files(&dist_root, &mut dist_files)?;
    dist_files.sort();
    let rel_of = |f: &Path| -> String {
        f.strip_prefix(&dist_root)
            .unwrap_or(f)
            .components()
            .map(|c| c.as_os_str().to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join("/")
    };
    if !dist_files.iter().any(|f| rel_of(f).starts_with("assets/")) {
        return Err(
            "frontend-dist/assets 为空，构建产物不完整：重新 cd app && npm run build".to_string(),
        );
    }
    let mut rels: Vec<String> = dist_files
        .iter()
        .map(|f| format!("frontend-dist/{}", rel_of(f)))
        .collect();
    rels.push("sidecar/server.mjs".to_string());
    rels.push("sidecar/super-board.mjs".to_string());
    rels.push("sidecar/strategy.mjs".to_string());
    rels.push("sidecar/efficiency.mjs".to_string());
    rels.push("sidecar/prompt-cache.mjs".to_string());
    rels.push("sidecar/failover.mjs".to_string());
    rels.push("sidecar/narration.mjs".to_string());
    rels.push("sidecar/innovation.mjs".to_string());
    rels.push("sidecar/pipeline.mjs".to_string());
    rels.push("sidecar/vision.mjs".to_string());
    rels.push("sidecar/solution-gate.mjs".to_string());
    rels.push("sidecar/keypoints.mjs".to_string());

    // 0.3.99 发布侧白名单校验：包里有 core 不放行的文件
    // （如 0.3.90 起 omni-doc-viewer 的 pdf.worker .mjs）
    // 必须当场拦下——旧版照常发包，用户端下载 11MB 后
    // apply 整包被拒，热更新永远装不上还反复重试。
    let disallowed: Vec<&String> =
        rels.iter().filter(|r| !is_allowed_update_file(r)).collect();
    if !disallowed.is_empty() {
        return Err(format!(
            "更新包含 core 白名单不放行的文件（发出去用户端必被拒）：{}",
            disallowed
                .iter()
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }

    // package JSON 紧凑格式、键序与原 JS JSON.stringify 一致
    let mut pkg = String::new();
    pkg.push_str("{\"version\":");
    pkg.push_str(&json_str(version));
    pkg.push_str(",\"files\":{");
    for (i, rel) in rels.iter().enumerate() {
        let buf = std::fs::read(root.join(rel)).map_err(|e| e.to_string())?;
        if i > 0 {
            pkg.push(',');
        }
        pkg.push_str(&json_str(rel));
        pkg.push_str(":{\"content\":");
        pkg.push_str(&json_str(&base64_encode(&buf)));
        pkg.push_str(",\"encoding\":\"base64\",\"sha256\":");
        pkg.push_str(&json_str(&sha256_hex(&buf)));
        pkg.push('}');
    }
    pkg.push_str("}}");
    let pkg_name = format!("package-{version}.json");
    let update_dir = root.join("update");
    std::fs::create_dir_all(&update_dir).map_err(|e| e.to_string())?;
    std::fs::write(update_dir.join(&pkg_name), &pkg).map_err(|e| e.to_string())?;

    // manifest 2 空格缩进、键序与原 JS 一致；无 installer 字段
    // =小更新静默热更新（旧清单兼容）
    let mut manifest = String::new();
    manifest.push_str("{\n  \"version\": ");
    manifest.push_str(&json_str(version));
    // 相对路径：sidecar 按 manifest 地址解析，GitHub raw 下即同目录文件
    manifest.push_str(",\n  \"packageUrl\": ");
    manifest.push_str(&json_str(&pkg_name));
    manifest.push_str(",\n  \"sha256\": ");
    manifest.push_str(&json_str(&sha256_hex(pkg.as_bytes())));
    manifest.push_str(",\n  \"notes\": ");
    manifest.push_str(&json_str(notes));
    if let Some(inst) = &installer {
        manifest.push_str(",\n  \"installer\": {\n    \"version\": ");
        manifest.push_str(&json_str(&inst.version));
        manifest.push_str(",\n    \"url\": ");
        manifest.push_str(&json_str(&inst.url));
        if let Some(n) = &inst.notes {
            manifest.push_str(",\n    \"notes\": ");
            manifest.push_str(&json_str(n));
        }
        if let Some(sha) = &inst.sha256 {
            manifest.push_str(",\n    \"sha256\": ");
            manifest.push_str(&json_str(sha));
        }
        manifest.push_str("\n  }");
    }
    manifest.push_str("\n}\n");
    std::fs::write(update_dir.join("manifest.json"), &manifest).map_err(|e| e.to_string())?;

    // 剪枝历史热更新包：每版 package-*.json 约 10MB（base64 全量
    // frontend-dist），120 版堆到 380MB，推送 zip 超浏览器上限
    // （0.4.17 的 132MB 被拒）。manifest 只指向当前版，旧客户端
    // 跳版直达最新包，不逐版走；只留当前版 + 上一版（回滚兜底），
    // 其余删除。knowledge-pack.json / manifest.json 不动。
    let pruned = prune_old_packages(&update_dir, version);
    if pruned > 0 {
        logs.push(format!(
            "已剪枝 {pruned} 个历史热更新包（只留当前版与上一版）"
        ));
    }

    logs.push(format!(
        "已生成 update/{pkg_name}（{} 字节，{} 个文件：frontend-dist {} + sidecar）与 update/manifest.json，版本 {version}",
        pkg.len(),
        rels.len(),
        dist_files.len()
    ));
    logs.push(format!("更新源：{remote_url}"));
    logs.push("\n下一步推送到 GitHub（在工程根目录执行）：".to_string());
    logs.push("  git add -A".to_string());
    logs.push(format!("  git commit -m \"memchain {version} {notes}\""));
    logs.push("  git push".to_string());
    logs.push("推送后：调试通道软件 10 秒内自动更新，正式通道 30 分钟内自动更新。".to_string());
    if let Some(inst) = &installer {
        logs.push(format!(
            "大改重装：壳低于 {} 的软件会弹窗，点「立即更新」下载 {} 并启动安装，不再静默热更新。",
            inst.version, inst.url
        ));
    }
    Ok(())
}

/// 删除 update/ 下除当前版与最高旧版外的 package-<semver>.json，
/// 返回删除数。文件名不合 package-<semver>.json 的一律不碰；
/// 删除失败不阻断发布（下次发布再剪）。
fn prune_old_packages(update_dir: &Path, current: &str) -> usize {
    let Ok(entries) = std::fs::read_dir(update_dir) else {
        return 0;
    };
    let mut pkgs: Vec<(String, PathBuf)> = Vec::new();
    for e in entries.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if let Some(ver) = name
            .strip_prefix("package-")
            .and_then(|s| s.strip_suffix(".json"))
        {
            if is_valid_semver(ver) {
                pkgs.push((ver.to_string(), e.path()));
            }
        }
    }
    // 旧版按版本降序，第一名是回滚兜底，保留
    let mut old: Vec<&(String, PathBuf)> =
        pkgs.iter().filter(|(v, _)| v != current).collect();
    old.sort_by(|a, b| cmp_ver(&b.0, &a.0));
    let mut pruned = 0;
    for (_, path) in old.iter().skip(1) {
        if std::fs::remove_file(path).is_ok() {
            pruned += 1;
        }
    }
    pruned
}

/// 工程根目录：MEMCHAIN_PUBLISH_ROOT 显式指定，否则从当前目录
/// 向上找含 sidecar/server.mjs 与 package.json 的目录（原 JS 用
/// 脚本自身位置定位，Rust bin 无此锚点），找不到回退当前目录
/// （随后 dist 缺失报错如实指出）。
fn find_root() -> PathBuf {
    if let Ok(root) = std::env::var("MEMCHAIN_PUBLISH_ROOT") {
        if !root.is_empty() {
            return PathBuf::from(root);
        }
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut dir: Option<&Path> = Some(&cwd);
    while let Some(d) = dir {
        if d.join("sidecar").join("server.mjs").exists() && d.join("package.json").exists() {
            return d.to_path_buf();
        }
        dir = d.parent();
    }
    cwd
}

fn main() {
    let args: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|a| a.to_string_lossy().to_string())
        .collect();
    let repo = std::env::var("MEMCHAIN_GITHUB_REPO")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "zhangxuelin-91/memchain".to_string());
    let remote_url = std::env::var("MEMCHAIN_MANIFEST_URL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            format!("https://raw.githubusercontent.com/{repo}/main/update/manifest.json")
        });
    let mut logs = Vec::new();
    let result = run_publish(
        &find_root(),
        &args,
        &remote_url,
        &fetch_remote_manifest,
        &mut logs,
    );
    for line in &logs {
        println!("{line}");
    }
    if let Err(msg) = result {
        eprintln!("{msg}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);
    const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    /// 沙盒 sidecar 内容：含测试用两个发布版本的 VERSION 行
    /// 过五处版本校验（0.3.35 小更新 / 0.4.0 大改用例）。
    const SIDECAR_FIXTURE: &str =
        "// sidecar\nconst VERSION = '0.3.35';\nconst VERSION = '0.4.0';\n";

    struct Sandbox(PathBuf);
    impl Sandbox {
        /// 最小 frontend-dist/sidecar + 可选本地旧 manifest
        /// （等价原 JS 测试 sandbox()）。
        fn new(local_manifest: Option<Value>) -> Self {
            let n = COUNTER.fetch_add(1, AtomicOrdering::SeqCst);
            let dir =
                std::env::temp_dir().join(format!("mc-publish-update-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(dir.join("frontend-dist/assets")).unwrap();
            std::fs::create_dir_all(dir.join("sidecar")).unwrap();
            std::fs::create_dir_all(dir.join("update")).unwrap();
            std::fs::write(dir.join("frontend-dist/index.html"), "<html>x</html>").unwrap();
            std::fs::write(dir.join("frontend-dist/assets/app.js"), "console.log(1)").unwrap();
            // 五处版本校验（0.4.26 起）：sidecar VERSION 写
            // 同版才过校验（旧 fixture 只写注释致 9 个测试
            // 全挂）；其余版本文件缺失跳过。
            std::fs::write(dir.join("sidecar/server.mjs"), SIDECAR_FIXTURE).unwrap();
            std::fs::write(dir.join("sidecar/super-board.mjs"), "// board").unwrap();
            for f in ["strategy", "efficiency", "failover", "narration", "innovation", "pipeline", "vision", "solution-gate", "keypoints"] {
                std::fs::write(dir.join(format!("sidecar/{f}.mjs")), "// x").unwrap();
            }
            if let Some(m) = local_manifest {
                std::fs::write(dir.join("update/manifest.json"), m.to_string()).unwrap();
            }
            Sandbox(dir)
        }
        fn manifest(&self) -> Option<Value> {
            std::fs::read_to_string(self.0.join("update/manifest.json"))
                .ok()
                .and_then(|t| serde_json::from_str(&t).ok())
        }
    }
    impl Drop for Sandbox {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn inst(v: &str) -> Value {
        json!({"version": v, "url": format!("https://example.com/MemChain-{v}-setup.exe"),
               "sha256": SHA})
    }

    /// 远端 mock：Some 清单 / None 模拟 HTTP 404。
    fn publish(
        sandbox: &Sandbox,
        args: &[&str],
        remote: Option<Value>,
    ) -> (Result<(), String>, Vec<String>) {
        let mut logs = Vec::new();
        let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
        let fetch = |_url: &str| match &remote {
            Some(v) => Ok(v.clone()),
            None => Err("HTTP 404".to_string()),
        };
        let result = run_publish(
            &sandbox.0,
            &args,
            "http://127.0.0.1:9/manifest.json",
            &fetch,
            &mut logs,
        );
        (result, logs)
    }

    #[test]
    fn remote_backfilled_installer_is_carried_over() {
        // 1. 本地缺 installer、远端 0.3.34 已回填 -> 小更新沿用远端
        let sb = Sandbox::new(Some(json!({"version": "0.3.34",
            "packageUrl": "package-0.3.34.json", "sha256": SHA, "notes": "x"})));
        let remote = json!({"version": "0.3.34", "packageUrl": "package-0.3.34.json",
            "sha256": SHA, "installer": inst("0.3.34")});
        let (result, _) = publish(&sb, &["0.3.35", "小更新"], Some(remote));
        assert!(result.is_ok(), "{result:?}");
        let m = sb.manifest().unwrap();
        assert_eq!(m["installer"]["version"], "0.3.34");
        assert_eq!(m["installer"]["sha256"], SHA);
        assert_eq!(m["version"], "0.3.35");
        assert_eq!(m["notes"], "小更新");
    }

    #[test]
    fn core_change_rejects_stale_installer() {
        let sb = Sandbox::new(Some(json!({"version": "0.3.34", "sha256": SHA,
            "installer": inst("0.3.34")})));
        let remote = json!({"version": "0.3.34", "sha256": SHA,
            "installer": inst("0.3.34")});
        let (result, _) = publish(&sb,
            &["0.3.35", "core改动", "--core-change"], Some(remote));
        assert!(result.unwrap_err().contains("installer 0.3.34 < 发布版本 0.3.35"));
    }
    #[test]
    fn higher_installer_version_wins_and_tie_takes_remote() {
        // 2. 本地旧 installer vs 远端新 installer -> 取版本高者
        let sb = Sandbox::new(Some(json!({"version": "0.3.34", "sha256": SHA,
            "installer": inst("0.3.33")})));
        let mut remote_inst = inst("0.3.34");
        remote_inst["notes"] = json!("远端说明");
        let remote = json!({"version": "0.3.34", "sha256": SHA, "installer": remote_inst});
        let (result, _) = publish(&sb, &["0.3.35", "小更新"], Some(remote));
        assert!(result.is_ok(), "{result:?}");
        let m = sb.manifest().unwrap();
        assert_eq!(m["installer"]["version"], "0.3.34");
        assert_eq!(m["installer"]["notes"], "远端说明");

        // 3. 同版 installer 本地/远端 url 不同 -> 取远端（回填更新）
        let mut local_inst = inst("0.3.34");
        local_inst["url"] = json!("https://example.com/old.exe");
        let sb = Sandbox::new(Some(json!({"version": "0.3.34", "sha256": SHA,
            "installer": local_inst})));
        let remote = json!({"version": "0.3.34", "sha256": SHA, "installer": inst("0.3.34")});
        let (result, _) = publish(&sb, &["0.3.35", "小更新"], Some(remote));
        assert!(result.is_ok(), "{result:?}");
        let url = sb.manifest().unwrap()["installer"]["url"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(url.ends_with("MemChain-0.3.34-setup.exe"), "{url}");
    }

    #[test]
    fn bad_carried_installer_is_rejected() {
        // 4. 沿用的 installer 写坏（sha 不合法）-> 中止，不传播
        let mut bad = inst("0.3.34");
        bad["sha256"] = json!("zz");
        let sb = Sandbox::new(Some(json!({"version": "0.3.34", "sha256": SHA,
            "installer": bad})));
        let remote = json!({"version": "0.3.34", "sha256": SHA});
        let (result, _) = publish(&sb, &["0.3.35", "小更新"], Some(remote));
        let err = result.unwrap_err();
        assert!(err.contains("sha256"), "{err}");
    }

    #[test]
    fn no_installer_clears_and_conflicts_are_rejected() {
        // 5. --no-installer 明确清掉；与 --installer-* 冲突报错
        let sb = Sandbox::new(Some(json!({"version": "0.3.34", "sha256": SHA,
            "installer": inst("0.3.34")})));
        let remote = json!({"version": "0.3.34", "sha256": SHA, "installer": inst("0.3.34")});
        let (result, _) = publish(&sb, &["0.3.35", "小更新", "--no-installer"], Some(remote));
        assert!(result.is_ok(), "{result:?}");
        assert!(sb.manifest().unwrap().get("installer").is_none());

        let sb = Sandbox::new(Some(json!({"version": "0.3.34", "sha256": SHA})));
        let (result, _) = publish(
            &sb,
            &[
                "0.3.35",
                "x",
                "--no-installer",
                "--installer-version",
                "0.3.35",
            ],
            Some(json!({"version": "0.3.34", "sha256": SHA})),
        );
        assert!(result.is_err());
    }

    #[test]
    fn unreachable_remote_without_local_installer_aborts() {
        // 6. 远端查不到 + 本地无 installer -> 中止；--offline 放行
        let sb = Sandbox::new(Some(json!({"version": "0.3.34", "sha256": SHA})));
        let (result, _) = publish(&sb, &["0.3.35", "小更新"], None);
        let err = result.unwrap_err();
        assert!(err.contains("覆盖"), "{err}");
        let (result, _) = publish(&sb, &["0.3.35", "小更新", "--offline"], None);
        assert!(result.is_ok(), "{result:?}");
        assert!(sb.manifest().unwrap().get("installer").is_none());
    }

    #[test]
    fn non_increasing_version_is_rejected() {
        // 7. 版本不递增拦截（本地/远端）
        let sb = Sandbox::new(Some(json!({"version": "0.3.35", "sha256": SHA})));
        let (result, _) = publish(
            &sb,
            &["0.3.35", "同版"],
            Some(json!({"version": "0.3.34", "sha256": SHA})),
        );
        let err = result.unwrap_err();
        assert!(err.contains("不高于"), "{err}");
    }

    #[test]
    fn explicit_installer_validation() {
        // 8. 显式 installer 校验：http url / 版本低于热更新 / 缺值 / 未知参数
        let remote = || Some(json!({"version": "0.3.34", "sha256": SHA}));
        let sb = Sandbox::new(Some(json!({"version": "0.3.34", "sha256": SHA})));
        let (result, _) = publish(
            &sb,
            &[
                "0.4.0",
                "大改",
                "--installer-version",
                "0.4.0",
                "--installer-url",
                "http://example.com/setup.exe",
            ],
            remote(),
        );
        assert!(result.is_err(), "http url 应拦截");
        let (result, _) = publish(
            &sb,
            &[
                "0.4.0",
                "大改",
                "--installer-version",
                "0.3.9",
                "--installer-url",
                "https://example.com/setup.exe",
            ],
            remote(),
        );
        assert!(result.is_err(), "installer 版本低于热更新应拦截");
        let (result, _) = publish(&sb, &["0.4.0", "大改", "--installer-version"], remote());
        assert!(result.is_err(), "参数缺值应拦截");
        let (result, _) = publish(&sb, &["0.4.0", "大改", "--bogus"], remote());
        assert!(result.is_err(), "未知参数应拦截");
        let (result, _) = publish(
            &sb,
            &[
                "0.4.0",
                "大改",
                "--installer-version",
                "0.4.0",
                "--installer-url",
                "https://example.com/setup.exe",
                "--installer-sha256",
                &SHA.to_uppercase(),
            ],
            remote(),
        );
        assert!(result.is_ok(), "{result:?}");
        assert_eq!(sb.manifest().unwrap()["installer"]["sha256"], SHA);
    }

    #[test]
    fn package_contents_and_manifest_sha() {
        // 包内文件清单/base64/sha 与 manifest 顶层 sha 互洽
        let sb = Sandbox::new(Some(json!({"version": "0.3.34", "sha256": SHA})));
        let (result, logs) = publish(&sb, &["0.3.35", "小更新", "--offline"], None);
        assert!(result.is_ok(), "{result:?}");
        assert!(logs
            .iter()
            .any(|l| l.contains("已生成 update/package-0.3.35.json")));
        let pkg_text = std::fs::read_to_string(sb.0.join("update/package-0.3.35.json")).unwrap();
        let pkg: Value = serde_json::from_str(&pkg_text).unwrap();
        assert_eq!(pkg["version"], "0.3.35");
        let files = pkg["files"].as_object().unwrap();
        assert_eq!(files.len(), 13);
        // base64("console.log(1)") 与逐文件 sha
        assert_eq!(
            files["frontend-dist/assets/app.js"]["content"],
            base64_encode(b"console.log(1)")
        );
        assert_eq!(
            files["sidecar/server.mjs"]["sha256"],
            sha256_hex(SIDECAR_FIXTURE.as_bytes())
        );
        assert_eq!(files["frontend-dist/index.html"]["encoding"], "base64");
        let m = sb.manifest().unwrap();
        assert_eq!(m["packageUrl"], "package-0.3.35.json");
        assert_eq!(m["sha256"], sha256_hex(pkg_text.as_bytes()));
    }

    #[test]
    fn publish_prunes_old_packages_keeping_current_and_previous() {
        // 历史包堆积曾让推送 zip 超限：发布后只留当前版+上一版，
        // 非 package-<semver>.json（如 knowledge-pack）不动
        let sb = Sandbox::new(Some(json!({"version": "0.3.34", "sha256": SHA})));
        for v in ["0.3.30", "0.3.33", "0.3.34"] {
            std::fs::write(sb.0.join(format!("update/package-{v}.json")), "{}").unwrap();
        }
        std::fs::write(sb.0.join("update/knowledge-pack.json"), "{}").unwrap();
        let (result, logs) = publish(&sb, &["0.3.35", "小更新", "--offline"], None);
        assert!(result.is_ok(), "{result:?}");
        assert!(logs.iter().any(|l| l.contains("已剪枝 2 个")));
        assert!(sb.0.join("update/package-0.3.35.json").exists());
        assert!(sb.0.join("update/package-0.3.34.json").exists());
        assert!(!sb.0.join("update/package-0.3.33.json").exists());
        assert!(!sb.0.join("update/package-0.3.30.json").exists());
        assert!(sb.0.join("update/knowledge-pack.json").exists());
    }

    #[test]
    fn arg_parse_edges() {
        assert!(parse_args(&[]).is_err());
        assert!(parse_args(&["0.3".into()]).is_err());
        // notes 为空串不跳过，按未知参数报错（原 JS 同口径）
        assert!(parse_args(&["0.3.35".into(), "".into()]).is_err());
        // 重复 flag 报错
        assert!(parse_args(&["0.3.35".into(), "--offline".into(), "--offline".into()]).is_err());
        assert!(parse_args(&[
            "0.3.35".into(),
            "--installer-url".into(),
            "https://a/b.exe".into(),
            "--installer-url".into(),
            "https://a/c.exe".into(),
        ])
        .is_err());
        // 无 notes 直接带 flag
        let a = parse_args(&["0.3.35".into(), "--offline".into()]).unwrap();
        assert_eq!(a.notes, "");
        assert!(a.has("--offline"));
    }

    #[test]
    fn base64_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64_encode(&[0xff, 0xfe, 0xfd]), "//79");
        assert_eq!(base64_encode("忆链".as_bytes()), "5b+G6ZO+");
    }

    #[test]
    fn version_mismatch_in_any_of_five_places_is_rejected() {
        // 根 package.json 漏升（曾停 0.4.25）与 sidecar
        // VERSION 漏升都必须拦下，防更新死循环/版本假报。
        let sb = Sandbox::new(None);
        std::fs::write(
            sb.0.join("package.json"),
            "{\"name\":\"memchain\",\"version\": \"0.3.34\"}",
        )
        .unwrap();
        let (result, _) = publish(&sb, &["0.3.35", "小更新", "--offline"], None);
        let err = result.unwrap_err();
        assert!(err.contains("package.json"), "{err}");
        std::fs::remove_file(sb.0.join("package.json")).unwrap();
        std::fs::write(
            sb.0.join("sidecar/server.mjs"),
            "const VERSION = '0.3.34';\n",
        )
        .unwrap();
        let (result, _) = publish(&sb, &["0.3.35", "小更新", "--offline"], None);
        let err = result.unwrap_err();
        assert!(err.contains("sidecar/server.mjs"), "{err}");
    }

    #[test]
    fn fetch_remote_manifest_http() {
        // 真 HTTP mock：404 报 HTTP 状态，200 解析 JSON，
        // 请求带时间戳参数防缓存。
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for (status, body) in [
                ("404 Not Found", "{}".to_string()),
                ("200 OK", json!({"version": "0.3.34"}).to_string()),
            ] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap();
                requests.push(String::from_utf8_lossy(&buf[..n]).to_string());
                let resp = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(resp.as_bytes()).unwrap();
            }
            requests
        });
        let url = format!("http://127.0.0.1:{port}/manifest.json");
        assert_eq!(fetch_remote_manifest(&url).unwrap_err(), "HTTP 404");
        let v = fetch_remote_manifest(&url).unwrap();
        assert_eq!(v["version"], "0.3.34");
        let requests = server.join().unwrap();
        assert!(requests[0].contains("/manifest.json?t="), "{}", requests[0]);
        assert!(
            requests[0]
                .to_ascii_lowercase()
                .contains("cache-control: no-cache"),
            "{}",
            requests[0]
        );
    }
}
