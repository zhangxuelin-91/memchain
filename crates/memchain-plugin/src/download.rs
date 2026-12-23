//! 插件真下载：npm registry tarball（带 sha512 integrity 校验）
//! 与 GitHub codeload archive。只负责把字节拉回来并验真，
//! 解包/校验/登记走 [`crate::bundle`]（npm 字节喂
//! [`crate::bundle::inspect_tgz`]，GitHub 字节喂
//! [`crate::bundle::inspect_archive`]，子目录取 spec.subdir）。
//!
//! 纪律：
//! - 下载上限 64MB，流式读、超限即停（不先全量进内存再判）；
//! - npm `dist.integrity` 有 sha512 就必须校验通过才返回，
//!   没有 integrity 时 `integrity_verified=false` 如实报告，
//!   不假装验过；
//! - registry/archive 基址可覆盖（镜像源 / 本地 mock 测试），
//!   默认官方源；
//! - 错误文案人话中文，可直接作 hint 下发。
//!
//! 阻塞 API（reqwest blocking + rustls，同 memchain-model）：
//! 调用方须在阻塞线程里用，不要在 async 运行时线程上直接调用。

use std::io::Read;
use std::time::Duration;

use base64::Engine;
use sha2::{Digest, Sha512};

use crate::bundle::GithubSpec;

/// 默认 npm registry。
pub const DEFAULT_NPM_REGISTRY: &str = "https://registry.npmjs.org";
/// 默认 GitHub archive 基址（codeload）。
pub const DEFAULT_GITHUB_ARCHIVE_BASE: &str = "https://codeload.github.com";
/// tarball / archive 下载上限。
pub const MAX_DOWNLOAD_BYTES: usize = 64 << 20;
/// npm metadata 上限（大包的版本表可达数 MB，给足但防无界）。
const MAX_METADATA_BYTES: usize = 32 << 20;

// ---------- npm spec 解析 ----------

fn valid_npm_name_part(part: &str) -> bool {
    !part.is_empty()
        && part.len() <= 214
        && !part.starts_with('.')
        && !part.starts_with('_')
        && part.chars().all(|c| {
            c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '.' | '_' | '~')
        })
}

/// 解析 npm 安装 spec：`@scope/name@1.2.3`、`name@latest`、裸名
/// （版本为 None，下载时走 dist-tags.latest）。版本位只认确切
/// 版本号或 dist-tag 名，范围表达式（`^1.0.0`/`>=1`/`*`）拒绝——
/// 插件登记要可回溯到确切版本，不做 semver 求解。
pub fn parse_npm_spec(spec: &str) -> Result<(String, Option<String>), String> {
    let raw = spec.trim();
    if raw.is_empty() {
        return Err("先填 npm 包名".to_string());
    }
    let bad = |why: &str| format!("npm 包名不合法：{spec}（{why}）");
    if raw.chars().any(|c| c.is_whitespace()) {
        return Err(bad("不能含空格"));
    }
    let (name, version) = if let Some(scoped) = raw.strip_prefix('@') {
        let (scope, rest) = scoped
            .split_once('/')
            .ok_or_else(|| bad("scoped 包名应为 @scope/name"))?;
        if !valid_npm_name_part(scope) {
            return Err(bad("scope 不合法"));
        }
        let (pkg, version) = split_version(rest);
        if !valid_npm_name_part(pkg) {
            return Err(bad("包名不合法"));
        }
        (format!("@{scope}/{pkg}"), version)
    } else {
        if raw.contains('/') || raw.contains(':') {
            return Err(bad("应为 name 或 @scope/name，URL/git 形态不支持"));
        }
        let (pkg, version) = split_version(raw);
        if !valid_npm_name_part(pkg) {
            return Err(bad("包名不合法（小写字母/数字/-._~，不以 . 或 _ 开头）"));
        }
        (pkg.to_string(), version)
    };
    let version = match version {
        None => None,
        Some(v) => {
            if v.is_empty() {
                return Err(bad("@ 后面要填版本号或 dist-tag"));
            }
            if !v
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '+' | '_'))
            {
                return Err(format!(
                    "npm 版本只认确切版本号或 dist-tag（如 1.2.3 / latest），不支持范围表达式：{v}"
                ));
            }
            Some(v.to_string())
        }
    };
    Ok((name, version))
}

fn split_version(s: &str) -> (&str, Option<&str>) {
    match s.split_once('@') {
        Some((name, version)) => (name, Some(version)),
        None => (s, None),
    }
}

// ---------- integrity 校验 ----------

/// 校验 npm SRI integrity 串里的 sha512 项：`sha512-<base64>`
/// （可与其它算法项空格并列，取 sha512 那项；带 `?options`
/// 后缀的按 SRI 规范剥掉再比）。校验不过/格式损坏都报错，
/// 不静默放行。
pub fn verify_sha512_integrity(bytes: &[u8], integrity: &str) -> Result<(), String> {
    let entry = integrity
        .split_whitespace()
        .find(|e| e.starts_with("sha512-"))
        .ok_or_else(|| format!("npm integrity 里没有 sha512 项，无法校验：{integrity}"))?;
    let b64 = entry["sha512-".len()..]
        .split('?')
        .next()
        .unwrap_or_default();
    let expected = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|_| "npm integrity 的 sha512 不是合法 base64，校验失败".to_string())?;
    let actual = Sha512::digest(bytes);
    let matches = expected.len() == actual.len()
        && expected
            .iter()
            .zip(actual.iter())
            .fold(0u8, |acc, (a, b)| acc | (a ^ b))
            == 0;
    if !matches {
        return Err(
            "npm tarball sha512 校验失败（下载内容与 registry 记录不一致，已拒绝）".to_string(),
        );
    }
    Ok(())
}

// ---------- HTTP（限额流式读） ----------

struct FetchError {
    status: Option<u16>,
    message: String,
}

fn http_client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(180))
        .user_agent(concat!("memchain-plugin/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("HTTP 客户端初始化失败：{e}"))
}

/// GET 并流式限额读回字节。`what` 是人话对象名（如「npm 包
/// @scope/demo」），错误文案带它。
fn http_get_limited(
    client: &reqwest::blocking::Client,
    url: &str,
    limit: usize,
    what: &str,
) -> Result<Vec<u8>, FetchError> {
    let mut resp = client.get(url).send().map_err(|e| FetchError {
        status: None,
        message: if e.is_timeout() {
            format!("下载{what}超时，检查网络或稍后重试")
        } else if e.is_connect() {
            format!("连不上下载地址（{what}），检查网络或镜像源设置")
        } else {
            format!("下载{what}失败（网络错误）：{e}")
        },
    })?;
    let status = resp.status();
    if !status.is_success() {
        return Err(FetchError {
            status: Some(status.as_u16()),
            message: format!("下载{what}失败：服务器返回 HTTP {}", status.as_u16()),
        });
    }
    if let Some(len) = resp.content_length() {
        if len > limit as u64 {
            return Err(FetchError {
                status: None,
                message: format!("{what}过大（上限 {}MB），已拒绝下载", limit >> 20),
            });
        }
    }
    let mut buf = Vec::new();
    let mut chunk = [0u8; 64 << 10];
    loop {
        let n = resp.read(&mut chunk).map_err(|e| FetchError {
            status: None,
            message: format!("下载{what}中断（网络错误）：{e}"),
        })?;
        if n == 0 {
            break;
        }
        if buf.len() + n > limit {
            return Err(FetchError {
                status: None,
                message: format!("{what}过大（上限 {}MB），已拒绝下载", limit >> 20),
            });
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    Ok(buf)
}

// ---------- npm 真下载 ----------

/// npm tarball 下载结果（字节未解包，喂 inspect_tgz 登记）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NpmDownload {
    pub name: String,
    /// 实际解析到的确切版本（dist-tag 已展开）。
    pub version: String,
    pub tarball_url: String,
    pub bytes: Vec<u8>,
    /// 是否真校验过 dist.integrity 的 sha512；registry 没给
    /// integrity 时为 false（如实报告，不假装验过）。
    pub integrity_verified: bool,
}

/// 从 npm registry 下载插件包 tarball：先拉 metadata 按确切
/// 版本或 dist-tag 解析，再下 `dist.tarball` 并校验
/// `dist.integrity`（有则必须过）。`registry_base` 为 None 用
/// 官方源，给定则用镜像/mock（`{base}/{urlencoded name}`，
/// scope 的 `/` 编码为 `%2f`）。
pub fn fetch_npm_tarball(spec: &str, registry_base: Option<&str>) -> Result<NpmDownload, String> {
    let (name, wanted) = parse_npm_spec(spec)?;
    let registry = registry_base
        .map(|b| b.trim().trim_end_matches('/'))
        .filter(|b| !b.is_empty())
        .unwrap_or(DEFAULT_NPM_REGISTRY);
    let client = http_client()?;
    let encoded = name.replace('/', "%2f");
    let meta_url = format!("{registry}/{encoded}");
    let meta_bytes = http_get_limited(
        &client,
        &meta_url,
        MAX_METADATA_BYTES,
        &format!("npm 包 {name} 的版本信息"),
    )
    .map_err(|e| {
        if e.status == Some(404) {
            format!("找不到 npm 包：{name}（registry 里没有这个包，检查包名拼写）")
        } else {
            e.message
        }
    })?;
    let meta: serde_json::Value = serde_json::from_slice(&meta_bytes)
        .map_err(|e| format!("npm 包 {name} 的版本信息不是合法 JSON：{e}"))?;
    let versions = meta.get("versions").and_then(|v| v.as_object());
    let dist_tags = meta.get("dist-tags").and_then(|v| v.as_object());
    let tag_version = |tag: &str| {
        dist_tags
            .and_then(|t| t.get(tag))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
    };
    let version = match &wanted {
        None => tag_version("latest")
            .ok_or_else(|| format!("npm 包 {name} 没有 latest 版本标记，请在包名后加 @版本号"))?,
        Some(w) => {
            if versions.map(|v| v.contains_key(w)).unwrap_or(false) {
                w.clone()
            } else if let Some(tagged) = tag_version(w) {
                tagged
            } else {
                let tags: Vec<&str> = dist_tags
                    .map(|t| t.keys().map(|k| k.as_str()).collect())
                    .unwrap_or_default();
                return Err(format!(
                    "npm 包 {name} 没有版本 {w}（版本不存在；可用 dist-tag：{}）",
                    if tags.is_empty() {
                        "无".to_string()
                    } else {
                        tags.join(", ")
                    }
                ));
            }
        }
    };
    let dist = versions
        .and_then(|v| v.get(&version))
        .and_then(|v| v.get("dist"))
        .ok_or_else(|| format!("npm 包 {name}@{version} 缺 dist 信息，无法下载"))?;
    let tarball_url = dist
        .get("tarball")
        .and_then(|t| t.as_str())
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .ok_or_else(|| format!("npm 包 {name}@{version} 缺 dist.tarball 下载地址"))?
        .to_string();
    let integrity = dist
        .get("integrity")
        .and_then(|i| i.as_str())
        .map(str::trim)
        .filter(|i| !i.is_empty())
        .map(|i| i.to_string());
    // tarball 一般是绝对 URL；相对路径按 registry 基址拼
    let download_url = if tarball_url.starts_with("http://") || tarball_url.starts_with("https://")
    {
        tarball_url.clone()
    } else {
        format!("{registry}/{}", tarball_url.trim_start_matches('/'))
    };
    let bytes = http_get_limited(
        &client,
        &download_url,
        MAX_DOWNLOAD_BYTES,
        &format!("npm 包 {name}@{version}"),
    )
    .map_err(|e| e.message)?;
    let integrity_verified = match &integrity {
        Some(integrity) => {
            verify_sha512_integrity(&bytes, integrity)?;
            true
        }
        None => false,
    };
    Ok(NpmDownload {
        name: meta
            .get("name")
            .and_then(|n| n.as_str())
            .map(|s| s.to_string())
            .unwrap_or(name),
        version,
        tarball_url,
        bytes,
        integrity_verified,
    })
}

// ---------- GitHub 真下载 ----------

/// 下载 GitHub 仓库 archive（tar.gz 字节，未解包，喂
/// inspect_archive；子目录取 spec.subdir）。`archive_base` 为
/// None 用 codeload 官方源，给定则按
/// `{base}/{owner}/{repo}/tar.gz/{ref}` 拼（镜像/mock）。
pub fn fetch_github_archive(
    spec: &GithubSpec,
    archive_base: Option<&str>,
) -> Result<Vec<u8>, String> {
    let url = match archive_base
        .map(|b| b.trim().trim_end_matches('/'))
        .filter(|b| !b.is_empty())
    {
        Some(base) => format!(
            "{base}/{}/{}/tar.gz/{}",
            spec.owner,
            spec.repo,
            spec.git_ref.as_deref().unwrap_or("HEAD")
        ),
        None => spec.archive_url(),
    };
    let client = http_client()?;
    http_get_limited(
        &client,
        &url,
        MAX_DOWNLOAD_BYTES,
        &format!("GitHub 仓库 {}/{}", spec.owner, spec.repo),
    )
    .map_err(|e| {
        if e.status == Some(404) {
            format!(
                "找不到 GitHub 仓库或 ref：{}/{}#{}（检查 owner/repo 与分支/tag 名）",
                spec.owner,
                spec.repo,
                spec.git_ref.as_deref().unwrap_or("HEAD")
            )
        } else {
            e.message
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::io::Write;
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    #[test]
    fn npm_spec_parse() {
        assert_eq!(
            parse_npm_spec("@scope/name@1.2.3").unwrap(),
            ("@scope/name".to_string(), Some("1.2.3".to_string()))
        );
        assert_eq!(
            parse_npm_spec("name@latest").unwrap(),
            ("name".to_string(), Some("latest".to_string()))
        );
        assert_eq!(parse_npm_spec("name").unwrap(), ("name".into(), None));
        assert_eq!(
            parse_npm_spec("  @scope/name  ").unwrap(),
            ("@scope/name".into(), None)
        );
        assert_eq!(
            parse_npm_spec("name@1.0.0-beta.1+build")
                .unwrap()
                .1
                .as_deref(),
            Some("1.0.0-beta.1+build")
        );
        for bad in [
            "",
            "   ",
            "@scope",
            "@scope/",
            "@/name",
            "name@",
            "@scope/name@",
            "name@^1.0.0",
            "name@*",
            "name@>=1.0.0",
            "UPPER",
            "na me",
            "a/b",
            "https://example.com/pkg.tgz",
            ".hidden",
            "_under",
            "@scope/name@1.0.0@extra",
            "name@1.0.0/latest",
        ] {
            assert!(parse_npm_spec(bad).is_err(), "bad={bad}");
        }
    }

    fn integrity_of(bytes: &[u8]) -> String {
        format!(
            "sha512-{}",
            base64::engine::general_purpose::STANDARD.encode(Sha512::digest(bytes))
        )
    }

    #[test]
    fn integrity_verify() {
        let bytes = b"fake tarball bytes";
        assert!(verify_sha512_integrity(bytes, &integrity_of(bytes)).is_ok());
        // 与其它算法项并列、带 ?options 都认
        let mixed = format!("sha1-AAAA {}?foo=bar", integrity_of(bytes));
        assert!(verify_sha512_integrity(bytes, &mixed).is_ok());
        // 内容对不上：拒
        let err = verify_sha512_integrity(b"tampered", &integrity_of(bytes)).unwrap_err();
        assert!(err.contains("校验失败"), "{err}");
        // 没有 sha512 项 / base64 损坏：拒，不静默放行
        assert!(verify_sha512_integrity(bytes, "sha1-AAAA").is_err());
        assert!(verify_sha512_integrity(bytes, "sha512-!!!not-base64!!!").is_err());
        assert!(verify_sha512_integrity(bytes, "").is_err());
    }

    /// 本地 mock HTTP：按 path 路由 (status, body)，记录请求路径。
    /// 线程常驻 accept，测试进程退出即随之结束。
    fn spawn_mock(
        make_routes: impl FnOnce(&str) -> HashMap<String, (u16, Vec<u8>)>,
    ) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let base = format!("http://127.0.0.1:{port}");
        let routes = make_routes(&base);
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen_thread = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut req = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    match stream.read(&mut buf) {
                        Ok(0) => break,
                        Ok(n) => {
                            req.extend_from_slice(&buf[..n]);
                            if req.windows(4).any(|w| w == b"\r\n\r\n") {
                                break;
                            }
                        }
                        Err(_) => break,
                    }
                }
                let text = String::from_utf8_lossy(&req);
                let path = text
                    .lines()
                    .next()
                    .and_then(|l| l.split_whitespace().nth(1))
                    .unwrap_or("/")
                    .to_string();
                seen_thread.lock().unwrap().push(path.clone());
                let (status, body) = routes
                    .get(&path)
                    .cloned()
                    .unwrap_or((404, b"not found".to_vec()));
                let head = format!(
                    "HTTP/1.1 {status} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes());
                let _ = stream.write_all(&body);
                let _ = stream.flush();
            }
        });
        (base, seen)
    }

    #[test]
    fn npm_fetch_via_mock_registry() {
        let tarball = b"tarball-bytes-v123".to_vec();
        let old_tarball = b"tarball-bytes-v100".to_vec();
        let (base, seen) = spawn_mock(|base| {
            let meta = serde_json::json!({
                "name": "@scope/demo",
                "dist-tags": {"latest": "1.2.3", "beta": "2.0.0-beta.1"},
                "versions": {
                    "1.2.3": {"dist": {
                        "tarball": format!("{base}/@scope/demo/-/demo-1.2.3.tgz"),
                        "integrity": integrity_of(b"tarball-bytes-v123"),
                    }},
                    "1.0.0": {"dist": {
                        "tarball": format!("{base}/@scope/demo/-/demo-1.0.0.tgz"),
                    }},
                    "2.0.0-beta.1": {"dist": {
                        "tarball": format!("{base}/@scope/demo/-/demo-2.0.0-beta.1.tgz"),
                        "integrity": integrity_of(b"different bytes"),
                    }},
                }
            })
            .to_string()
            .into_bytes();
            HashMap::from([
                ("/@scope%2fdemo".to_string(), (200, meta)),
                (
                    "/@scope/demo/-/demo-1.2.3.tgz".to_string(),
                    (200, b"tarball-bytes-v123".to_vec()),
                ),
                (
                    "/@scope/demo/-/demo-1.0.0.tgz".to_string(),
                    (200, b"tarball-bytes-v100".to_vec()),
                ),
                (
                    "/@scope/demo/-/demo-2.0.0-beta.1.tgz".to_string(),
                    (200, b"whatever".to_vec()),
                ),
            ])
        });

        // 裸名走 latest，integrity 真校验
        let dl = fetch_npm_tarball("@scope/demo", Some(&base)).unwrap();
        assert_eq!(dl.name, "@scope/demo");
        assert_eq!(dl.version, "1.2.3");
        assert_eq!(dl.bytes, tarball);
        assert!(dl.integrity_verified);
        assert!(dl.tarball_url.ends_with("demo-1.2.3.tgz"));
        // metadata 请求路径 scope 编码 %2f
        assert!(seen.lock().unwrap().contains(&"/@scope%2fdemo".to_string()));
        // 确切旧版本无 integrity：如实 false
        let dl = fetch_npm_tarball("@scope/demo@1.0.0", Some(&base)).unwrap();
        assert_eq!(dl.version, "1.0.0");
        assert_eq!(dl.bytes, old_tarball);
        assert!(!dl.integrity_verified);
        // dist-tag 解析到 beta 版，integrity 对不上：拒
        let err = fetch_npm_tarball("@scope/demo@beta", Some(&base)).unwrap_err();
        assert!(err.contains("校验失败"), "{err}");
        // 版本不存在
        let err = fetch_npm_tarball("@scope/demo@9.9.9", Some(&base)).unwrap_err();
        assert!(err.contains("版本不存在"), "{err}");
        // 包不存在（metadata 404）
        let err = fetch_npm_tarball("no-such-pkg", Some(&base)).unwrap_err();
        assert!(err.contains("找不到 npm 包"), "{err}");
    }

    #[test]
    fn github_fetch_via_mock_archive() {
        let archive = b"github-archive-bytes".to_vec();
        let (base, seen) = spawn_mock(|_| {
            HashMap::from([(
                "/owner/repo/tar.gz/v1.0.0".to_string(),
                (200, archive.clone()),
            )])
        });
        let spec = crate::parse_github_spec("github:owner/repo#v1.0.0").unwrap();
        assert_eq!(
            spec.archive_url(),
            "https://codeload.github.com/owner/repo/tar.gz/v1.0.0"
        );
        let bytes = fetch_github_archive(&spec, Some(&base)).unwrap();
        assert_eq!(bytes, archive);
        assert!(seen
            .lock()
            .unwrap()
            .contains(&"/owner/repo/tar.gz/v1.0.0".to_string()));
        // 无 ref 走 HEAD（mock 无此路由 → 404 人话）
        let spec = crate::parse_github_spec("owner/repo").unwrap();
        assert_eq!(
            spec.archive_url(),
            "https://codeload.github.com/owner/repo/tar.gz/HEAD"
        );
        let err = fetch_github_archive(&spec, Some(&base)).unwrap_err();
        assert!(err.contains("找不到 GitHub 仓库或 ref"), "{err}");
    }
}
