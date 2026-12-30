//! 更新 manifest 解析与校验、sha256 校验（sidecar `validateManifest`
//! 与下载校验口径）。
//!
//! manifest 两种格式（sidecar 现行）：
//! - 新格式：`{version, packageUrl, sha256, notes}`，packageUrl
//!   相对 manifest 地址解析，指向代码包 JSON
//!   `{version, files:{path:{content,encoding,sha256}}}`；
//! - 旧格式：`{version, files:{rel:{url,sha256}}}`，逐文件下载。
//!
//! 大改重装（2026-12-23）：两种格式都可带可选顶层字段
//! `installer:{version,url,notes?,sha256?}`——壳/core 大改、
//! 热更新装不了时发布方写它：`version` 是新安装包（壳）版本，
//! `url` 是安装包地址（https 绝对地址，或相对 manifest 地址
//! 解析），`notes` 弹窗更新说明（缺省用顶层 notes），
//! `sha256` 可选完整性校验（给了就必须对上才启动安装）。
//! 当前壳版本低于 `installer.version` 时判定 needsReinstall：
//! 软件内弹窗点「立即更新」下载并启动安装包，不再静默热更新
//! （判定在 [`crate::plan::needs_reinstall`]，执行在
//! [`crate::exec::download_installer`]）。无此字段的旧清单
//! 完全兼容，照常静默热更新；字段写坏则整份 manifest 拒绝
//! （宁可不更新，也不能把大改当小更新热装过去）。
//!
//! 校验口径（`validateManifest`，顺序即口径）：
//! 1. 必须是对象且 `version` 匹配 `^\d+\.\d+\.\d+$`；
//! 2. 有 `files`（JS 真值）走旧格式：清单非空、每个 rel 必须在
//!    更新文件白名单内（见 [`is_allowed_update_file`]：固定两文件
//!    `frontend/index.html`、`sidecar/server.mjs` 兼容旧包，另加
//!    `frontend-dist/` 前缀下安全相对路径的静态资源）、
//!    每项 `url` 必须是字符串（可为空串，JS 只查类型）、
//!    `sha256` 匹配 `^[0-9a-f]{64}$/i`；
//! 3. 无 `files` 走新格式：`packageUrl` 非空字符串、`sha256` 合法。
//!
//! 与 JS 的细微差别（更严、只影响畸形输入）：`sha256`/`version`
//! 等字段在 JS 里经正则 `test` 会做字符串强制转换（如数组
//! `["<64位hex>"]` 能蒙混过关），这里要求必须是 JSON 字符串。
//! 合法发布方的 manifest 不受影响。
//!
//! 错误文案与 sidecar 抛出的 Error message 逐字一致，调用方
//! 可直接透传给界面（`plainUpdateError` 对校验类错误另有后缀，
//! 那是展示层的事，不在本模块）。

use std::collections::BTreeMap;

use serde_json::Value;
use sha2::{Digest, Sha256};

/// 热更新允许替换的固定文件（sidecar `UPDATE_FILES` 的 key，
/// 兼容旧包）。数据目录（SQLite/凭据/备份）永不在白名单内。
/// React 构建产物走 [`FRONTEND_DIST_PREFIX`] 前缀白名单，
/// 判定统一走 [`is_allowed_update_file`]。
pub const ALLOWED_UPDATE_FILES: [&str; 13] = [
    "frontend/index.html",
    "sidecar/server.mjs",
    "sidecar/super-board.mjs",
    "sidecar/strategy.mjs",
    "sidecar/efficiency.mjs",
    "sidecar/prompt-cache.mjs",
    "sidecar/failover.mjs",
    "sidecar/narration.mjs",
    "sidecar/innovation.mjs",
    "sidecar/pipeline.mjs",
    "sidecar/vision.mjs",
    "sidecar/solution-gate.mjs",
    "sidecar/keypoints.mjs",
];

/// React 前端构建产物目录前缀：该前缀下安全相对路径的静态
/// 资源可随热更新替换（落点 `<appRoot>/frontend-dist/...`）。
pub const FRONTEND_DIST_PREFIX: &str = "frontend-dist/";

/// `frontend-dist/` 下允许的静态资源扩展名（小写比对）。
pub const ALLOWED_UPDATE_EXTENSIONS: [&str; 11] = [
    "html", "js", "mjs", "css", "svg", "png", "ico", "json", "txt", "woff2", "wasm",
];

/// 更新文件白名单判定：固定两文件，或 `frontend-dist/` 前缀下
/// 安全相对路径 + 允许扩展名。安全相对路径口径（任一命中即拒）：
/// 反斜杠（含 `\\` 穿越）、绝对路径、`.`/`..` 段、空段
/// （`//`、尾随 `/`）、控制字符、Windows 盘符/ADS 的 `:`、
/// URL 转义/分隔的 `%?#`；扩展名取最后一段最后一个 `.` 之后
/// （大小写不敏感），点前文件名不能为空。
pub fn is_allowed_update_file(rel: &str) -> bool {
    if ALLOWED_UPDATE_FILES.contains(&rel) {
        return true;
    }
    let Some(rest) = rel.strip_prefix(FRONTEND_DIST_PREFIX) else {
        return false;
    };
    if rest.is_empty() || rel.len() > 1024 {
        return false;
    }
    if rel.chars().any(|c| {
        c == '\\'
            || c == ':'
            || c == '%'
            || c == '?'
            || c == '#'
            || (c as u32) < 0x20
            || c == '\u{7f}'
    }) {
        return false;
    }
    let mut segments = rest.split('/');
    let mut last = "";
    for seg in &mut segments {
        if seg.is_empty() || seg == "." || seg == ".." {
            return false;
        }
        last = seg;
    }
    let Some((stem, ext)) = last.rsplit_once('.') else {
        return false;
    };
    !stem.is_empty() && ALLOWED_UPDATE_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str())
}

/// 版本号格式校验：`^\d+\.\d+\.\d+$`（sidecar `SEMVER_RE`，
/// JS `\d` 是 ASCII 数字）。
pub fn is_valid_semver(version: &str) -> bool {
    let mut parts = version.split('.');
    for _ in 0..3 {
        match parts.next() {
            Some(p) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => {}
            _ => return false,
        }
    }
    parts.next().is_none()
}

/// sha256 hex 格式校验：`^[0-9a-f]{64}$/i`（sidecar `SHA_RE`）。
pub fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// sha256 hex（小写），等价 sidecar
/// `createHash('sha256').update(buf).digest('hex')`。
pub fn sha256_hex(data: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha256::digest(data);
    let mut out = String::with_capacity(64);
    for &b in digest.iter() {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// 校验数据 sha256 与期望值是否一致（期望值大小写不敏感，
/// sidecar 比对前 `toLowerCase()`；格式不合法的期望值恒为不一致，
/// 与 sidecar 拿合法摘要去比畸形串的结果相同）。
pub fn verify_sha256(data: &[u8], expected_hex: &str) -> bool {
    is_valid_sha256_hex(expected_hex) && sha256_hex(data) == expected_hex.to_ascii_lowercase()
}

/// 旧格式 manifest 的单文件条目。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestFile {
    pub url: String,
    pub sha256: String,
}

/// 大改重装的安装包信息（manifest 可选字段 `installer`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallerInfo {
    /// 新安装包（壳）版本；当前壳低于它即 needsReinstall。
    pub version: String,
    /// 安装包地址：https 绝对地址，或相对 manifest 地址的相对路径
    /// （调用方按候选来源 resolve 成绝对地址再下发/下载）。
    pub url: String,
    /// 弹窗更新说明（缺省回退 manifest 顶层 notes，见
    /// [`Manifest::installer_notes`]）。
    pub notes: Option<String>,
    /// 可选 sha256：给了则下载后必须校验一致才启动安装。
    pub sha256: Option<String>,
}

/// 解析校验通过的 manifest。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Manifest {
    pub version: String,
    /// 大改重装安装包（可选；无此字段 = 纯热更新，旧清单兼容）。
    pub installer: Option<InstallerInfo>,
    /// 新格式的包地址（相对 manifest 解析）；旧格式为 None。
    pub package_url: Option<String>,
    /// 顶层 sha256（新格式必填；旧格式若带也保留，供候选去重键用，
    /// 与 sidecar `m.sha256 || JSON.stringify(m.files)` 口径一致）。
    pub sha256: Option<String>,
    /// 更新说明（字符串才保留，sidecar `m.notes || ''`）。
    pub notes: Option<String>,
    /// 旧格式逐文件清单；新格式为 None。
    pub files: Option<BTreeMap<String, ManifestFile>>,
}

impl Manifest {
    /// 弹窗更新说明：installer.notes 优先，缺省回退顶层 notes。
    pub fn installer_notes(&self) -> String {
        self.installer
            .as_ref()
            .and_then(|i| i.notes.clone())
            .or_else(|| self.notes.clone())
            .unwrap_or_default()
    }

    /// 候选去重键（sidecar `m.version + '|' + (m.sha256 ||
    /// JSON.stringify(m.files || {}))`）：同版本同包的多路镜像
    /// 只试一次，同版本不同包（sha 变）视为不同候选逐个试。
    /// files 的 JSON 串行化用键排序的确定形式——去重只需本机
    /// 内部一致，不要求与 JS 的插入序逐字相同。
    pub fn candidate_key(&self) -> String {
        // installer 进去重键：同版本同包、仅 installer 不同的两路
        // manifest（镜像缓存新旧）不能互相顶掉，弹窗信息以新为准
        // 由择新顺序决定，但两份都要留作候选逐个试。
        let installer_key = match &self.installer {
            Some(i) => format!("|installer:{}:{}:{}", i.version, i.url, i.sha256.as_deref().unwrap_or("")),
            None => String::new(),
        };
        match &self.sha256 {
            Some(sha) if !sha.is_empty() => {
                format!("{}|{}{}", self.version, sha, installer_key)
            }
            _ => {
                let files_json = match &self.files {
                    Some(files) => {
                        let map: BTreeMap<&str, BTreeMap<&str, &str>> = files
                            .iter()
                            .map(|(rel, f)| {
                                (
                                    rel.as_str(),
                                    BTreeMap::from([
                                        ("sha256", f.sha256.as_str()),
                                        ("url", f.url.as_str()),
                                    ]),
                                )
                            })
                            .collect();
                        serde_json::to_string(&map).unwrap_or_else(|_| "{}".to_string())
                    }
                    None => "{}".to_string(),
                };
                format!("{}|{}{}", self.version, files_json, installer_key)
            }
        }
    }

    /// 坏版本 memo 的匹配键成分：`(version, sha256 或空串)`
    /// （sidecar memo 按 version + (sha256||'') 匹配）。
    pub fn memo_sha256(&self) -> &str {
        self.sha256.as_deref().unwrap_or("")
    }
}

/// manifest 解析/校验失败。Display 文案与 sidecar Error message 一致
/// （InvalidJson 除外：sidecar 那里是 JSON.parse 的原生报错，
/// 经 plainUpdateError 透传；这里给出等价的中文说明）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManifestError {
    InvalidJson(String),
    BadVersion,
    EmptyFiles,
    DisallowedFile(String),
    MissingFileUrlOrSha(String),
    MissingPackageUrl,
    MissingSha256,
    /// installer 字段写坏（括号内为具体哪项）：整份拒绝，
    /// 不能把大改当小更新热装过去。
    BadInstaller(String),
}

impl std::fmt::Display for ManifestError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ManifestError::InvalidJson(e) => {
                write!(f, "更新源返回内容不对（manifest 不是合法 JSON：{e}）")
            }
            ManifestError::BadVersion => {
                write!(f, "更新源返回内容不对（manifest 版本号不合法）")
            }
            ManifestError::EmptyFiles => {
                write!(f, "更新源返回内容不对（manifest 文件清单为空）")
            }
            ManifestError::DisallowedFile(rel) => {
                write!(f, "更新源返回内容不对（manifest 含不允许的文件：{rel}）")
            }
            ManifestError::MissingFileUrlOrSha(rel) => {
                write!(
                    f,
                    "更新源返回内容不对（manifest 缺文件地址或 sha256：{rel}）"
                )
            }
            ManifestError::MissingPackageUrl => {
                write!(f, "更新源返回内容不对（manifest 缺 packageUrl）")
            }
            ManifestError::MissingSha256 => {
                write!(f, "更新源返回内容不对（manifest 缺 sha256）")
            }
            ManifestError::BadInstaller(why) => {
                write!(f, "更新源返回内容不对（manifest installer {why}）")
            }
        }
    }
}

impl std::error::Error for ManifestError {}

/// JS 真值判断（JSON 值域内）：null/false/0/"" 为假，其余为真。
fn js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|x| x != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// 解析并校验 manifest JSON 文本（sidecar
/// `validateManifest(JSON.parse(buf))` 等价）。
pub fn parse_manifest(json: &str) -> Result<Manifest, ManifestError> {
    let value: Value =
        serde_json::from_str(json).map_err(|e| ManifestError::InvalidJson(e.to_string()))?;
    validate_manifest(&value)
}

/// 解析可选 `installer` 字段：缺失/null/false/空串 = 无（旧清单
/// 兼容）；给了就必须写对——version 合法 semver、url 非空且
/// https 绝对地址或安全相对路径（拒 http、协议相对 `//`、
/// 反斜杠、空白/控制字符、其它 scheme）、sha256 给了必须合法。
/// 写坏整份 manifest 拒绝（见 [`ManifestError::BadInstaller`]）。
fn parse_installer(
    obj: &serde_json::Map<String, Value>,
) -> Result<Option<InstallerInfo>, ManifestError> {
    let Some(raw) = obj.get("installer").filter(|v| js_truthy(v)) else {
        return Ok(None);
    };
    let bad = |why: &str| ManifestError::BadInstaller(why.to_string());
    let inst = raw.as_object().ok_or_else(|| bad("必须是对象"))?;
    let version = inst.get("version").and_then(Value::as_str).unwrap_or("");
    if !is_valid_semver(version) {
        return Err(bad("版本号不合法"));
    }
    let url = inst.get("url").and_then(Value::as_str).unwrap_or("");
    if url.is_empty()
        || url
            .chars()
            .any(|c| c.is_whitespace() || (c as u32) < 0x20 || c == '\\')
        || url.starts_with("//")
    {
        return Err(bad("下载地址不合法"));
    }
    if url.contains("://") {
        if !url.to_ascii_lowercase().starts_with("https://") {
            return Err(bad("下载地址必须是 https"));
        }
    } else if url
        .split(['/', '?', '#'])
        .next()
        .map(|head| head.contains(':'))
        .unwrap_or(false)
    {
        // javascript:/data:/file: 等非 https scheme 一律拒
        return Err(bad("下载地址必须是 https 或相对路径"));
    }
    let sha256 = match inst.get("sha256") {
        None | Some(Value::Null) => None,
        Some(v) => {
            let sha = v.as_str().unwrap_or("");
            if sha.is_empty() {
                None
            } else if is_valid_sha256_hex(sha) {
                Some(sha.to_ascii_lowercase())
            } else {
                return Err(bad("sha256 不合法"));
            }
        }
    };
    let notes = inst
        .get("notes")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    Ok(Some(InstallerInfo {
        version: version.to_string(),
        url: url.to_string(),
        notes,
        sha256,
    }))
}

/// 校验已解析的 manifest 值。
pub fn validate_manifest(value: &Value) -> Result<Manifest, ManifestError> {
    let obj = match value.as_object() {
        Some(obj) => obj,
        None => return Err(ManifestError::BadVersion),
    };
    let version = obj.get("version").and_then(Value::as_str).unwrap_or("");
    if !is_valid_semver(version) {
        return Err(ManifestError::BadVersion);
    }
    let notes = obj
        .get("notes")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let installer = parse_installer(obj)?;
    let top_sha = obj
        .get("sha256")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    let files_value = obj.get("files").filter(|v| js_truthy(v));
    if let Some(files_value) = files_value {
        // 旧格式：逐文件清单。JS 对非对象 files 做 Object.entries：
        // 空数组 → 清单为空；其余（数组/字符串等）的 key 是下标，
        // 不在允许清单内 → 不允许的文件。这里按同一结果归类。
        let entries = match files_value.as_object() {
            Some(map) => map,
            None => {
                if files_value
                    .as_array()
                    .map(|a| a.is_empty())
                    .unwrap_or(false)
                {
                    return Err(ManifestError::EmptyFiles);
                }
                return Err(ManifestError::DisallowedFile("0".to_string()));
            }
        };
        if entries.is_empty() {
            return Err(ManifestError::EmptyFiles);
        }
        let mut files = BTreeMap::new();
        for (rel, f) in entries {
            if !is_allowed_update_file(rel) {
                return Err(ManifestError::DisallowedFile(rel.clone()));
            }
            let url = f.get("url").and_then(Value::as_str);
            let sha = f.get("sha256").and_then(Value::as_str).unwrap_or("");
            match url {
                Some(url) if is_valid_sha256_hex(sha) => {
                    files.insert(
                        rel.clone(),
                        ManifestFile {
                            url: url.to_string(),
                            sha256: sha.to_string(),
                        },
                    );
                }
                _ => return Err(ManifestError::MissingFileUrlOrSha(rel.clone())),
            }
        }
        return Ok(Manifest {
            version: version.to_string(),
            installer,
            package_url: None,
            sha256: top_sha,
            notes,
            files: Some(files),
        });
    }

    // 新格式：packageUrl + 顶层 sha256
    let package_url = obj.get("packageUrl").and_then(Value::as_str).unwrap_or("");
    if package_url.is_empty() {
        return Err(ManifestError::MissingPackageUrl);
    }
    let sha = obj.get("sha256").and_then(Value::as_str).unwrap_or("");
    if !is_valid_sha256_hex(sha) {
        return Err(ManifestError::MissingSha256);
    }
    Ok(Manifest {
        version: version.to_string(),
        installer,
        package_url: Some(package_url.to_string()),
        sha256: Some(sha.to_string()),
        notes,
        files: None,
    })
}

/// 包内版本必须与 manifest 一致（sidecar 下载后校验）：
/// 不一致时返回 sidecar 同文案的错误说明。
pub fn check_package_version(
    manifest_version: &str,
    package_version: Option<&str>,
) -> Result<(), String> {
    if package_version == Some(manifest_version) {
        Ok(())
    } else {
        Err(format!(
            "更新包版本确认失败（manifest {}，包内 {}），已拒绝更新",
            manifest_version,
            package_version.unwrap_or("无")
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHA_A: &str = "9443bad0257ab910d07209029cf53c4777dfb491797f7ffda552a64e4c6dbcb8";

    #[test]
    fn parse_new_format_manifest() {
        // 与仓库 update/manifest.json 同形
        let json = format!(
            r#"{{"version":"0.3.26","packageUrl":"package-0.3.26.json","sha256":"{SHA_A}","notes":"说明"}}"#
        );
        let m = parse_manifest(&json).unwrap();
        assert_eq!(m.version, "0.3.26");
        assert_eq!(m.package_url.as_deref(), Some("package-0.3.26.json"));
        assert_eq!(m.sha256.as_deref(), Some(SHA_A));
        assert_eq!(m.notes.as_deref(), Some("说明"));
        assert!(m.files.is_none());
        assert_eq!(m.candidate_key(), format!("0.3.26|{SHA_A}"));
        assert_eq!(m.memo_sha256(), SHA_A);
    }

    #[test]
    fn parse_legacy_files_manifest() {
        let json = format!(
            r#"{{"version":"0.3.0","files":{{"frontend/index.html":{{"url":"index.html","sha256":"{SHA_A}"}},"sidecar/server.mjs":{{"url":"","sha256":"{}"}}}}}}"#,
            "A".repeat(64) // 大写 hex 合法（SHA_RE /i）；url 空串 JS 只查类型
        );
        let m = parse_manifest(&json).unwrap();
        let files = m.files.as_ref().unwrap();
        assert_eq!(files.len(), 2);
        assert_eq!(files["frontend/index.html"].url, "index.html");
        assert!(m.package_url.is_none());
        assert_eq!(m.memo_sha256(), "");
        // 去重键：同内容同键、sha 变键变
        let m2 = parse_manifest(&json).unwrap();
        assert_eq!(m.candidate_key(), m2.candidate_key());
    }

    #[test]
    fn allowed_update_file_whitelist() {
        // 固定两文件兼容旧包
        assert!(is_allowed_update_file("frontend/index.html"));
        assert!(is_allowed_update_file("sidecar/server.mjs"));
        // frontend-dist 静态资源（嵌套、哈希名、大写扩展名）
        for rel in [
            "frontend-dist/index.html",
            "frontend-dist/assets/index-Bx7_O_Uo.js",
            "frontend-dist/assets/pdf.worker.min-AbC123.mjs",
            "frontend-dist/assets/index-DgFnLJl_.css",
            "frontend-dist/assets/font.woff2",
            "frontend-dist/favicon.ico",
            "frontend-dist/img/logo.PNG",
            "frontend-dist/data/manifest.json",
            "frontend-dist/robots.txt",
            "frontend-dist/icon.svg",
        ] {
            assert!(is_allowed_update_file(rel), "{rel} 应放行");
        }
        // 穿越/绝对/反斜杠/空段/点段/盘符/转义一律拒绝
        for rel in [
            "frontend-dist/../sidecar/server.mjs",
            "frontend-dist/assets/../../data/x.js",
            "frontend-dist/..\\sidecar\\server.mjs",
            "frontend-dist/assets\\index.js",
            "/frontend-dist/index.html",
            "frontend-dist//index.html",
            "frontend-dist/./index.html",
            "frontend-dist/assets/",
            "frontend-dist",
            "frontend-dist/",
            "frontend-dist/C:/evil.js",
            "frontend-dist/index.html:ads",
            "frontend-dist/%2e%2e/x.js",
            "frontend-dist/index.html?x=1",
            // 扩展名不在白名单 / 无扩展名 / 点前为空
            "frontend-dist/assets/app.exe",
            "frontend-dist/assets/app.js.map",
            "frontend-dist/assets/noext",
            "frontend-dist/.js",
            "frontend-dist/index.html.",
            // 前缀之外一律不放行（数据/其它代码路径）
            "data/memchain.db",
            "sidecar/other.mjs",
            "frontend/other.html",
            "frontend-distx/index.html",
            "",
        ] {
            assert!(!is_allowed_update_file(rel), "{rel} 应拒绝");
        }
    }

    #[test]
    fn parse_legacy_manifest_with_frontend_dist() {
        let json = format!(
            r#"{{"version":"0.3.31","files":{{"sidecar/server.mjs":{{"url":"s.mjs","sha256":"{SHA_A}"}},"frontend-dist/index.html":{{"url":"dist/index.html","sha256":"{SHA_A}"}},"frontend-dist/assets/app-abc.js":{{"url":"dist/assets/app-abc.js","sha256":"{SHA_A}"}}}}}}"#
        );
        let m = parse_manifest(&json).unwrap();
        assert_eq!(m.files.as_ref().unwrap().len(), 3);
        // 穿越路径进 manifest 同样拒绝
        let bad = format!(
            r#"{{"version":"0.3.31","files":{{"frontend-dist/../sidecar/server.mjs":{{"url":"x","sha256":"{SHA_A}"}}}}}}"#
        );
        assert!(matches!(
            parse_manifest(&bad),
            Err(ManifestError::DisallowedFile(_))
        ));
    }

    #[test]
    fn reject_bad_manifests_like_sidecar() {
        // 非 JSON / 非对象 / 版本不合法
        assert!(matches!(
            parse_manifest("not json"),
            Err(ManifestError::InvalidJson(_))
        ));
        assert_eq!(parse_manifest("[1,2]"), Err(ManifestError::BadVersion));
        assert_eq!(parse_manifest("null"), Err(ManifestError::BadVersion));
        assert_eq!(
            parse_manifest(r#"{"version":"0.3","packageUrl":"p","sha256":"x"}"#),
            Err(ManifestError::BadVersion)
        );
        assert_eq!(
            parse_manifest(r#"{"version":"v0.3.26","packageUrl":"p"}"#),
            Err(ManifestError::BadVersion)
        );
        assert_eq!(
            parse_manifest(r#"{"packageUrl":"p"}"#),
            Err(ManifestError::BadVersion)
        );
        // 新格式缺 packageUrl / sha256
        assert_eq!(
            parse_manifest(r#"{"version":"0.3.26","sha256":"x"}"#),
            Err(ManifestError::MissingPackageUrl)
        );
        assert_eq!(
            parse_manifest(r#"{"version":"0.3.26","packageUrl":""}"#),
            Err(ManifestError::MissingPackageUrl)
        );
        assert_eq!(
            parse_manifest(r#"{"version":"0.3.26","packageUrl":"p.json"}"#),
            Err(ManifestError::MissingSha256)
        );
        assert_eq!(
            parse_manifest(r#"{"version":"0.3.26","packageUrl":"p.json","sha256":"abc"}"#),
            Err(ManifestError::MissingSha256)
        );
        // 旧格式：空清单 / 不允许文件 / 缺 url 或 sha
        assert_eq!(
            parse_manifest(r#"{"version":"0.3.26","files":{}}"#),
            Err(ManifestError::EmptyFiles)
        );
        assert_eq!(
            parse_manifest(r#"{"version":"0.3.26","files":[]}"#),
            Err(ManifestError::EmptyFiles)
        );
        assert_eq!(
            parse_manifest(&format!(
                r#"{{"version":"0.3.26","files":{{"etc/passwd":{{"url":"x","sha256":"{SHA_A}"}}}}}}"#
            )),
            Err(ManifestError::DisallowedFile("etc/passwd".to_string()))
        );
        assert_eq!(
            parse_manifest(&format!(
                r#"{{"version":"0.3.26","files":{{"frontend/index.html":{{"sha256":"{SHA_A}"}}}}}}"#
            )),
            Err(ManifestError::MissingFileUrlOrSha(
                "frontend/index.html".to_string()
            ))
        );
        assert_eq!(
            parse_manifest(
                r#"{"version":"0.3.26","files":{"sidecar/server.mjs":{"url":"s.mjs","sha256":"zz"}}}"#
            ),
            Err(ManifestError::MissingFileUrlOrSha(
                "sidecar/server.mjs".to_string()
            ))
        );
        // files 为 null/false 走新格式（JS 真值判断）
        let m = parse_manifest(&format!(
            r#"{{"version":"0.3.26","files":null,"packageUrl":"p.json","sha256":"{SHA_A}"}}"#
        ))
        .unwrap();
        assert!(m.files.is_none());
    }

    #[test]
    fn semver_and_sha_format() {
        assert!(is_valid_semver("0.3.26"));
        assert!(is_valid_semver("10.20.30"));
        assert!(!is_valid_semver("0.3"));
        assert!(!is_valid_semver("0.3.26.1"));
        assert!(!is_valid_semver("0.3.x"));
        assert!(!is_valid_semver(" 0.3.26"));
        assert!(!is_valid_semver(""));
        assert!(is_valid_sha256_hex(SHA_A));
        assert!(is_valid_sha256_hex(&SHA_A.to_uppercase()));
        assert!(!is_valid_sha256_hex(&SHA_A[..63]));
        assert!(!is_valid_sha256_hex(&format!("{}g", &SHA_A[..63])));
    }

    #[test]
    fn sha256_verify_known_vectors() {
        // sha256("abc") 标准向量；期望值大小写不敏感
        let digest = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert_eq!(sha256_hex(b"abc"), digest);
        assert!(verify_sha256(b"abc", digest));
        assert!(verify_sha256(b"abc", &digest.to_uppercase()));
        assert!(!verify_sha256(b"abd", digest));
        assert!(!verify_sha256(b"abc", "not-a-sha"));
        assert!(!verify_sha256(b"abc", ""));
    }

    #[test]
    fn package_version_must_match() {
        assert!(check_package_version("0.3.26", Some("0.3.26")).is_ok());
        let err = check_package_version("0.3.26", Some("0.3.25")).unwrap_err();
        assert!(err.contains("manifest 0.3.26，包内 0.3.25"));
        let err = check_package_version("0.3.26", None).unwrap_err();
        assert!(err.contains("包内 无"));
    }

    #[test]
    fn parse_installer_field_and_legacy_compat() {
        // 新格式带 installer：全字段保留，notes 优先 installer 的
        let json = format!(
            r#"{{"version":"0.4.0","packageUrl":"p.json","sha256":"{SHA_A}","notes":"顶层说明","installer":{{"version":"0.4.0","url":"https://example.com/MemChain-0.4.0-setup.exe","notes":"壳大改，需重装","sha256":"{}"}}}}"#,
            "B".repeat(64)
        );
        let m = parse_manifest(&json).unwrap();
        let inst = m.installer.as_ref().unwrap();
        assert_eq!(inst.version, "0.4.0");
        assert_eq!(inst.url, "https://example.com/MemChain-0.4.0-setup.exe");
        assert_eq!(inst.sha256.as_deref(), Some("b".repeat(64).as_str()));
        assert_eq!(m.installer_notes(), "壳大改，需重装");
        // installer 无 notes 时回退顶层 notes；相对 url 放行
        let json = format!(
            r#"{{"version":"0.4.0","packageUrl":"p.json","sha256":"{SHA_A}","notes":"顶层说明","installer":{{"version":"0.4.0","url":"MemChain-0.4.0-setup.exe"}}}}"#
        );
        let m = parse_manifest(&json).unwrap();
        assert_eq!(m.installer_notes(), "顶层说明");
        assert!(m.installer.as_ref().unwrap().sha256.is_none());
        // 旧清单无 installer：兼容，None（纯热更新）
        let json = format!(
            r#"{{"version":"0.3.32","packageUrl":"p.json","sha256":"{SHA_A}","notes":"小更新"}}"#
        );
        let m = parse_manifest(&json).unwrap();
        assert!(m.installer.is_none());
        assert_eq!(m.installer_notes(), "小更新");
        // installer:null/false 同无字段
        for raw in ["null", "false", "\"\""] {
            let json = format!(
                r#"{{"version":"0.3.32","packageUrl":"p.json","sha256":"{SHA_A}","installer":{raw}}}"#
            );
            assert!(parse_manifest(&json).unwrap().installer.is_none(), "{raw}");
        }
        // 旧格式 files 清单也可带 installer
        let json = format!(
            r#"{{"version":"0.4.0","files":{{"sidecar/server.mjs":{{"url":"s.mjs","sha256":"{SHA_A}"}}}},"installer":{{"version":"0.4.0","url":"https://example.com/setup.exe"}}}}"#
        );
        assert!(parse_manifest(&json).unwrap().installer.is_some());
        // 去重键：仅 installer 不同 → 键不同，不互相顶掉
        let with = parse_manifest(&format!(
            r#"{{"version":"0.4.0","packageUrl":"p.json","sha256":"{SHA_A}","installer":{{"version":"0.4.0","url":"https://example.com/setup.exe"}}}}"#
        ))
        .unwrap();
        let without = parse_manifest(&format!(
            r#"{{"version":"0.4.0","packageUrl":"p.json","sha256":"{SHA_A}"}}"#
        ))
        .unwrap();
        assert_ne!(with.candidate_key(), without.candidate_key());
    }

    #[test]
    fn reject_bad_installer_field() {
        let wrap = |inst: &str| {
            format!(
                r#"{{"version":"0.4.0","packageUrl":"p.json","sha256":"{SHA_A}","installer":{inst}}}"#
            )
        };
        for inst in [
            r#""https://example.com/setup.exe""#,         // 不是对象
            r#"{"url":"https://example.com/setup.exe"}"#, // 缺 version
            r#"{"version":"0.4","url":"https://example.com/setup.exe"}"#,
            r#"{"version":"0.4.0"}"#, // 缺 url
            r#"{"version":"0.4.0","url":""}"#,
            r#"{"version":"0.4.0","url":"http://example.com/setup.exe"}"#, // 非 https
            r#"{"version":"0.4.0","url":"//example.com/setup.exe"}"#,      // 协议相对
            r#"{"version":"0.4.0","url":"javascript:alert(1)"}"#,
            r#"{"version":"0.4.0","url":"file:///C:/setup.exe"}"#,
            r#"{"version":"0.4.0","url":"https://example.com/set up.exe"}"#,
            r#"{"version":"0.4.0","url":"https://example.com/setup.exe","sha256":"zz"}"#,
        ] {
            assert!(
                matches!(
                    parse_manifest(&wrap(inst)),
                    Err(ManifestError::BadInstaller(_))
                ),
                "{inst} 应拒绝"
            );
        }
    }

    #[test]
    fn error_messages_match_sidecar() {
        assert_eq!(
            ManifestError::BadVersion.to_string(),
            "更新源返回内容不对（manifest 版本号不合法）"
        );
        assert_eq!(
            ManifestError::MissingPackageUrl.to_string(),
            "更新源返回内容不对（manifest 缺 packageUrl）"
        );
        assert_eq!(
            ManifestError::DisallowedFile("x".into()).to_string(),
            "更新源返回内容不对（manifest 含不允许的文件：x）"
        );
    }
}
