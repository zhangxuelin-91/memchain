//! 更新执行器：下载（限额+cache-bust）→ 校验（包 sha256/逐文件
//! sha256/版本确认）→ 冒烟 → 全量备份验真 → journal 原子落盘 →
//! 逐文件 tmp+fsync+rename 原子替换 → 读回校验；失败回滚并验真，
//! 回滚也失败保留 journal 待下次启动恢复。手动回滚与启动 journal
//! 恢复、备份轮转一并在此。
//!
//! 与 sidecar 现行链路（`fetchCapped` / `fetchUpdateCandidates` /
//! `downloadUpdatePackage` / `applyUpdateInner` / `rollbackUpdate` /
//! 启动 journal 恢复 / `pruneOldBackups`）口径一致，错误文案逐字
//! 对齐。差异只有落点：sidecar 写 kv 的部分（app-version /
//! prev-app-version / last-backup / update-pending /
//! update-ignore-version）不在本模块，执行结果以结构体返回，
//! 由调用方（core/壳）落 kv；冒烟的 node 路径与健康检查端口
//! 由调用方注入。
//!
//! 抓取层注意：sidecar 现行 `fetchUpdateCandidates` 已取消
//! 「raw 说没更新就早停」（raw CDN 会缓存旧 manifest，必须把镜像
//! 都问完择新），本模块同此；[`crate::plan::should_stop_after_source`]
//! 是旧口径的纯逻辑保留，执行层不要再用它早停。

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::manifest::{
    check_package_version, is_allowed_update_file, is_valid_semver, is_valid_sha256_hex,
    parse_manifest, sha256_hex, verify_sha256, InstallerInfo, Manifest, FRONTEND_DIST_PREFIX,
};
use crate::{cmp_ver, is_repair_candidate, rank_candidates_repair};
use std::cmp::Ordering;

/// 执行层错误：`status` 对齐 sidecar Error.status（400 坏包拒绝、
/// 409 并发忙、500 落地/回滚失败）；`message` 为人话文案，
/// 可直接作 hint 下发（网络类错误已过 [`plain_update_error`]）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateExecError {
    pub status: u16,
    pub message: String,
}

impl UpdateExecError {
    fn bad(message: impl Into<String>) -> Self {
        UpdateExecError {
            status: 400,
            message: message.into(),
        }
    }
    fn failed(message: impl Into<String>) -> Self {
        UpdateExecError {
            status: 500,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for UpdateExecError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for UpdateExecError {}

pub type ExecResult<T> = Result<T, UpdateExecError>;

/// 网络错误人话化（sidecar `plainUpdateError` 等价）：`code` 为
/// 底层错误码（ENOTFOUND/UND_ERR_CONNECT_TIMEOUT/EPERM 等，
/// reqwest 侧无对应码时传 None，靠 message 匹配）。
pub fn plain_update_error(message: &str, code: Option<&str>) -> String {
    let code = code.unwrap_or("");
    let msg = message;
    let lower = msg.to_ascii_lowercase();
    if lower.contains("timeout")
        || lower.contains("aborted")
        || lower.contains("timed out")
        || code == "UND_ERR_CONNECT_TIMEOUT"
    {
        return "连更新源超时（网络慢或更新源被拦），已自动换镜像重试；还不行检查网络后到设置→关于点「检查」重试".to_string();
    }
    if lower.contains("fetch failed")
        || [
            "ENOTFOUND",
            "ECONNRESET",
            "ECONNREFUSED",
            "EAI_AGAIN",
            "UND_ERR_SOCKET",
        ]
        .contains(&code)
        || lower.contains("dns error")
        || lower.contains("connection refused")
        || lower.contains("connection reset")
    {
        let shown = if code.is_empty() {
            "网络错误"
        } else {
            code
        };
        return format!(
            "连不上更新源（{shown}，raw.githubusercontent.com 在当前网络可能被拦），已自动换镜像重试；还不行换个网络或到设置→关于点「检查」重试"
        );
    }
    if ["校验失败", "版本确认失败", "语法错误", "冒烟", "不一致"]
        .iter()
        .any(|k| msg.contains(k))
    {
        return format!("{msg}；多半是镜像缓存还没同步，稍后自动重试");
    }
    if msg.contains("返回 404") || msg.contains("失败 404") {
        return "更新源上还没有这个版本文件（404，刚推送时镜像同步有延迟），稍后自动重试"
            .to_string();
    }
    if ["EPERM", "EACCES", "EBUSY"]
        .iter()
        .any(|k| msg.contains(k) || code == *k)
        || lower.contains("permission denied")
    {
        return format!(
            "更新文件被占用或没写入权限（杀毒软件可能在拦截），已保持旧版；关掉杀毒拦截或重启软件后到设置→关于点「检查」重试。原始错误：{msg}"
        );
    }
    msg.to_string()
}

// ================= 抓取层 =================

/// 限额下载抽象（测试可注入假抓取；生产用 [`ReqwestFetcher`]）。
/// 实现须满足 sidecar `fetchCapped` 口径：cache-bust 参数、
/// `cache-control: no-cache`、非 2xx 报「更新源返回 {status}」、
/// 超过 `max_bytes` 报「更新响应过大（超过 {MB}MB），已拒绝」。
pub trait Fetcher {
    fn fetch_capped(
        &self,
        url: &str,
        timeout: Duration,
        max_bytes: usize,
    ) -> Result<Vec<u8>, String>;

    /// 带下载进度（已收字节, 总字节[未知为 None]）。默认实现
    /// 抓完一次性报满；生产抓取逐块上报，更新弹窗进度条靠它。
    fn fetch_capped_progress(
        &self,
        url: &str,
        timeout: Duration,
        max_bytes: usize,
        progress: &mut dyn FnMut(u64, Option<u64>),
    ) -> Result<Vec<u8>, String> {
        let buf = self.fetch_capped(url, timeout, max_bytes)?;
        progress(buf.len() as u64, Some(buf.len() as u64));
        Ok(buf)
    }
}

/// reqwest 阻塞式抓取（rustls，与 memchain-model 同口径；
/// 调用方须在阻塞线程里用）。
pub struct ReqwestFetcher {
    client: reqwest::blocking::Client,
}

impl ReqwestFetcher {
    pub fn new() -> Result<Self, String> {
        let client = reqwest::blocking::Client::builder()
            // 连接不通 10s 就断：被墙的源不再
            // 吃满整段超时（旧版直连 github 串行等 150s 才切镜像，
            // 弹窗一直「正在连接更新源」像卡死，2026-12-24 实机）。
            .connect_timeout(Duration::from_secs(8))
            .build()
            .map_err(|e| e.to_string())?;
        Ok(ReqwestFetcher { client })
    }
}

impl Fetcher for ReqwestFetcher {
    fn fetch_capped(
        &self,
        url: &str,
        timeout: Duration,
        max_bytes: usize,
    ) -> Result<Vec<u8>, String> {
        self.fetch_capped_progress(url, timeout, max_bytes, &mut |_, _| {})
    }

    fn fetch_capped_progress(
        &self,
        url: &str,
        timeout: Duration,
        max_bytes: usize,
        progress: &mut dyn FnMut(u64, Option<u64>),
    ) -> Result<Vec<u8>, String> {
        let bust = format!(
            "{}{}t={}",
            url,
            if url.contains('?') { "&" } else { "?" },
            now_ms()
        );
        let mut resp = self
            .client
            .get(&bust)
            .timeout(timeout)
            .header("cache-control", "no-cache")
            .send()
            .map_err(|e| {
                if e.is_timeout() {
                    format!("timeout: {e}")
                } else {
                    e.to_string()
                }
            })?;
        if !resp.status().is_success() {
            return Err(format!("更新源返回 {}", resp.status().as_u16()));
        }
        let total = resp.content_length().filter(|v| *v > 0);
        progress(0, total);
        let mut buf = Vec::new();
        let mut chunk = [0u8; 64 * 1024];
        loop {
            let n = resp.read(&mut chunk).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            if buf.len() + n > max_bytes {
                return Err(format!(
                    "更新响应过大（超过 {}MB），已拒绝",
                    (max_bytes as f64 / 1_048_576.0).round() as u64
                ));
            }
            buf.extend_from_slice(&chunk[..n]);
            progress(buf.len() as u64, total);
        }
        progress(buf.len() as u64, Some(buf.len() as u64));
        Ok(buf)
    }
}

/// 一路镜像抓到的候选 manifest（sidecar 的 `m._src` / `m._sources`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    pub manifest: Manifest,
    /// 本候选来自哪一路源。
    pub source: String,
    /// 全部源列表（下载包时逐路兜底）。
    pub sources: Vec<String>,
}

/// 多路镜像抓 manifest 并择新（sidecar `fetchUpdateCandidates`）：
/// 每一路都问完（raw 不早停），高于 `threshold` 的去重降序；
/// 一路都没有新版时返回见过的最高版单个；全部失败抛最后一路
/// 错误（经 [`plain_update_error`]）；源列表为空返回空。
pub fn fetch_candidates<F: Fetcher + Send + Sync + 'static>(
    fetcher: &Arc<F>,
    sources: &[String],
    threshold: &str,
) -> ExecResult<Vec<Candidate>> {
    fetch_candidates_repair(fetcher, sources, threshold, threshold, "")
}

/// fetch_candidates + 同版修复包（current/installed_sha 见
/// plan::is_repair_candidate；同版 sha 不同也算候选触发竞速收尾）。
pub fn fetch_candidates_repair<F: Fetcher + Send + Sync + 'static>(
    fetcher: &Arc<F>,
    sources: &[String],
    current: &str,
    threshold: &str,
    installed_sha: &str,
) -> ExecResult<Vec<Candidate>> {
    if sources.is_empty() {
        return Ok(Vec::new());
    }
    // 0.3.99 竞速早退：旧版并行问全部源但 join 等最慢一路，
    // 被墙的源每轮吃满 10s，手动「检查」半天没反应。现各路
    // 独立线程回传：拿到高于阈值的新版后再等 700ms 收其他路
    // 的同版/更高版就返回；一路新版都没有则等全部或 6s 截止。
    // 慢线程脱离主流程自行结束（manifest 上限 256KB，无害）。
    let (tx, rx) = std::sync::mpsc::channel::<(String, Result<Manifest, String>)>();
    for src in sources {
        let tx = tx.clone();
        let fetcher = Arc::clone(fetcher);
        let src = src.clone();
        std::thread::spawn(move || {
            let attempt = fetcher
                .fetch_capped(&src, Duration::from_secs(6), 256 * 1024)
                .and_then(|buf| {
                    parse_manifest(&String::from_utf8_lossy(&buf))
                        .map_err(|e| e.to_string())
                });
            let _ = tx.send((src, attempt));
        });
    }
    drop(tx);
    let deadline = Instant::now() + Duration::from_secs(6);
    let mut found: Vec<(Manifest, String)> = Vec::new();
    let mut last_err: Option<String> = None;
    let mut received = 0usize;
    let mut fresh_responded = false;
    let mut grace_until: Option<Instant> = None;
    loop {
        if received >= sources.len() {
            break;
        }
        let wait_until = grace_until.map_or(deadline, |g| g.min(deadline));
        let now = Instant::now();
        if now >= wait_until {
            break;
        }
        match rx.recv_timeout(wait_until - now) {
            Ok((src, attempt)) => {
                received += 1;
                match attempt {
                    Ok(m) => {
                        // 新鲜源 = gh-proxy 回源 / raw 源站；jsDelivr
                        // 等 CDN 分支缓存可滞后数日，只剩它们应答
                        // 时「没新版」不可信（0.4.27 实机：gcore
                        // 停在 0.4.5，tick 每轮当已最新静默清零）
                        if src.contains("gh-proxy.com/")
                            || src.contains("raw.githubusercontent.com/")
                        {
                            fresh_responded = true;
                        }
                        if grace_until.is_none()
                            && (cmp_ver(&m.version, threshold) == Ordering::Greater
                                || is_repair_candidate(&m, current, installed_sha))
                        {
                            grace_until =
                                Some(Instant::now() + Duration::from_millis(700));
                        }
                        found.push((m, src));
                    }
                    Err(e) => last_err = Some(e),
                }
            }
            Err(_) => break,
        }
    }
    if found.is_empty() {
        let msg = last_err.unwrap_or_else(|| "timeout".to_string());
        return Err(UpdateExecError::failed(plain_update_error(&msg, None)));
    }
    // 择新/去重/降序复用纯逻辑 rank_candidates；来源按
    // candidate_key 对回（同 key 取先到者）。
    let mut src_by_key: BTreeMap<String, String> = BTreeMap::new();
    let mut manifests = Vec::new();
    for (m, src) in found {
        src_by_key.entry(m.candidate_key()).or_insert(src);
        manifests.push(m);
    }
    let ranked = rank_candidates_repair(manifests, current, threshold, installed_sha);
    if !fresh_responded
        && ranked
            .first()
            .map(|m| {
                cmp_ver(&m.version, threshold) != Ordering::Greater
                    && !is_repair_candidate(m, current, installed_sha)
            })
            .unwrap_or(true)
    {
        return Err(UpdateExecError::failed(
            "更新镜像还没同步到最新版（新鲜源连不上、只有缓存镜像应答），稍后自动重试"
                .to_string(),
        ));
    }
    Ok(ranked
        .into_iter()
        .map(|m| {
            let source = src_by_key
                .get(&m.candidate_key())
                .cloned()
                .unwrap_or_else(|| sources[0].clone());
            Candidate {
                manifest: m,
                source,
                sources: sources.to_vec(),
            }
        })
        .collect())
}

/// 更新代码包（sidecar pkg：`{version, files:{rel:{content,encoding,sha256}}}`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdatePackage {
    pub version: String,
    pub files: BTreeMap<String, PackageFile>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageFile {
    pub content: String,
    pub encoding: String,
    pub sha256: String,
}

/// 相对地址解析（sidecar `new URL(rel, base).href`）。
pub fn resolve_url(base: &str, rel: &str) -> Result<String, String> {
    let base_url = reqwest::Url::parse(base).map_err(|e| e.to_string())?;
    base_url
        .join(rel)
        .map(|u| u.to_string())
        .map_err(|e| e.to_string())
}

/// 下载并校验更新包（sidecar `downloadUpdatePackage`）：候选来源
/// 优先、其余镜像兜底逐路试；新格式先验整包 sha256 再解析，
/// 旧格式逐文件验 sha；包内版本必须与 manifest 一致、包非空。
/// 全部路失败抛最后一路错误（经 [`plain_update_error`]）。
pub fn download_package<F: Fetcher + Send + Sync + 'static>(
    fetcher: &Arc<F>,
    cand: &Candidate,
) -> ExecResult<UpdatePackage> {
    // 0.3.99：镜像优先序 = sources 顺序（gh-proxy/gcore 在前），
    // 不再候选来源优先（raw 给的 manifest 包也先走 raw 下载，
    // 大陆直连 11MB 包串行吃满 60s 才切镜像）。前两路并行
    // 竞速、先成功者胜，其余路串行兜底；sha 校验不变。
    let mut bases: Vec<String> = Vec::new();
    for s in cand.sources.iter().chain(std::iter::once(&cand.source)) {
        if !bases.contains(s) {
            bases.push(s.clone());
        }
    }
    let mut last_err: Option<String> = None;
    let race = bases.len().min(2);
    if race > 1 {
        let (tx, rx) = std::sync::mpsc::channel::<Result<UpdatePackage, String>>();
        for base in &bases[..race] {
            let tx = tx.clone();
            let fetcher = Arc::clone(fetcher);
            let manifest = cand.manifest.clone();
            let base = base.clone();
            std::thread::spawn(move || {
                let _ = tx.send(download_from_base(&*fetcher, &manifest, &base));
            });
        }
        drop(tx);
        let mut failed = 0;
        while failed < race {
            match rx.recv() {
                Ok(Ok(pkg)) => return Ok(pkg),
                Ok(Err(e)) => {
                    last_err = Some(e);
                    failed += 1;
                }
                Err(_) => break,
            }
        }
    }
    for base in &bases[race.max(1)..] {
        match download_from_base(&**fetcher, &cand.manifest, base) {
            Ok(pkg) => return Ok(pkg),
            Err(e) => last_err = Some(e),
        }
    }
    if race == 1 {
        match download_from_base(&**fetcher, &cand.manifest, &bases[0]) {
            Ok(pkg) => return Ok(pkg),
            Err(e) => last_err = Some(e),
        }
    }
    let msg = last_err.unwrap_or_default();
    Err(UpdateExecError::failed(plain_update_error(&msg, None)))
}

fn download_from_base<F: Fetcher>(
    fetcher: &F,
    m: &Manifest,
    base: &str,
) -> Result<UpdatePackage, String> {
    let pkg = if let Some(files) = &m.files {
        // 旧格式：逐文件下载并先验 sha，坏了换下一路镜像
        let mut out = BTreeMap::new();
        for (rel, f) in files {
            let url = resolve_url(base, &f.url)?;
            let buf = fetcher.fetch_capped(&url, Duration::from_secs(60), 12 << 20)?;
            if !verify_sha256(&buf, &f.sha256) {
                return Err(format!("{rel} 校验失败（sha256 不一致），已拒绝更新"));
            }
            out.insert(
                rel.clone(),
                PackageFile {
                    content: base64_encode(&buf),
                    encoding: "base64".to_string(),
                    sha256: f.sha256.clone(),
                },
            );
        }
        UpdatePackage {
            version: m.version.clone(),
            files: out,
        }
    } else {
        let package_url = m.package_url.as_deref().unwrap_or("");
        let url = resolve_url(base, package_url)?;
        let buf = fetcher.fetch_capped(&url, Duration::from_secs(60), 24 << 20)?;
        let expected = m.sha256.as_deref().unwrap_or("");
        if !verify_sha256(&buf, expected) {
            return Err("更新包校验失败（sha256 不一致），已拒绝更新".to_string());
        }
        parse_package_json(&String::from_utf8_lossy(&buf))?
    };
    check_package_version(&m.version, Some(&pkg.version))?;
    if pkg.files.is_empty() {
        return Err("更新包为空，已拒绝更新".to_string());
    }
    Ok(pkg)
}

// ================= 大改重装：安装包下载与启动 =================

/// 安装包大小上限（现行 NSIS 包约 26MB；256MB 封顶防异常源
/// 把内存/磁盘灌满，超限拒绝并走界面兜底打开下载页）。
pub const INSTALLER_MAX_BYTES: usize = 256 << 20;

/// 安装包下载结果。
/// 安装包更新进度（弹窗进度条）：phase 为
/// downloading/verifying/installing/done/failed。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallerProgress {
    pub phase: &'static str,
    pub received: u64,
    pub total: Option<u64>,
}

impl InstallerProgress {
    /// 百分比 0-100；总大小未知时 None（界面走不确定进度条）。
    /// installing 阶段下载已满，固定 100，靠文案区分。
    pub fn percent(&self) -> Option<u64> {
        match self.phase {
            "verifying" | "installing" | "done" => Some(100),
            _ => self.total.filter(|t| *t > 0)
                .map(|t| (self.received.saturating_mul(100) / t).min(100)),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallerOutcome {
    /// 落盘路径（`<dest_dir>/<文件名>`）。
    pub path: PathBuf,
    pub bytes: usize,
    /// 是否已启动安装程序（launch=false 时恒 false；
    /// 启动失败不算下载失败，path 仍可用，调用方给人话提示）。
    pub launched: bool,
    /// 是否静默覆盖安装（Windows NSIS /S /UPDATE /R，无向导要用户点）；
    /// 非 Windows/启动失败为 false，界面文案据此区分。
    pub silent: bool,
    /// 是否已挂自动重启助手：静默安装会关掉旧忆链，
    /// 装完助手把新版拉起来，用户不用再手动打开。
    pub auto_restart: bool,
}

/// 安装包文件名：取 URL 路径末段（去 query/fragment、百分号
/// 解码不做——只收安全字符集），必须是 .exe/.msi 且文件名
/// 安全（无路径分隔/盘符/控制字符）；不合规回退
/// `MemChain-<version>-setup.exe`，绝不让 URL 决定落盘路径。
pub fn installer_file_name(url: &str, version: &str) -> String {
    let fallback = format!("MemChain-{version}-setup.exe");
    let path = url.split(['?', '#']).next().unwrap_or("");
    let Some(name) = path.rsplit('/').next().filter(|n| !n.is_empty()) else {
        return fallback;
    };
    let lower = name.to_ascii_lowercase();
    let safe = name.len() <= 128
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+'));
    if safe && (lower.ends_with(".exe") || lower.ends_with(".msi")) {
        name.to_string()
    } else {
        fallback
    }
}

/// 下载大改安装包（无进度回调版，口径同
/// [`download_installer_progress`]）。
pub fn download_installer<F: Fetcher + Send + Sync + 'static>(
    fetcher: &Arc<F>,
    installer: &InstallerInfo,
    dest_dir: &Path,
    launch: bool,
) -> ExecResult<InstallerOutcome> {
    download_installer_progress(fetcher, installer, dest_dir, launch, &mut |_| {})
}

/// 安装包下载顺序：有 sha256 校验兜底时 gh-proxy 镜像优先
/// （大陆直连 github 常被墙/极慢，旧版直连串行等满 150s 才
/// 切镜像，弹窗长时间「正在连接更新源」像卡死，2026-12-24
/// Avery 0.3.65→0.3.76 实机）；直连作第二路。无 sha 不走
/// 第三方镜像（完整性无兜底），只直连。
pub fn installer_attempts(installer: &InstallerInfo) -> Vec<(String, Duration)> {
    // manifest 也可直接写 gh-proxy 镜像地址（旧 core 无镜像优先
    // 逻辑时靠它先走镜像）：剥前缀还原直连作第二路。
    let direct_url = installer
        .url
        .strip_prefix("https://gh-proxy.com/")
        .unwrap_or(&installer.url)
        .to_string();
    let direct = (direct_url.clone(), Duration::from_secs(90));
    if installer.sha256.is_some() && direct_url.starts_with("https://github.com/") {
        vec![
            (
                format!("https://gh-proxy.com/{direct_url}"),
                Duration::from_secs(300),
            ),
            direct,
        ]
    } else {
        vec![(installer.url.clone(), Duration::from_secs(90))]
    }
}

/// 下载大改安装包到 `dest_dir`（原子落盘：tmp+rename），
/// manifest 给了 sha256 必须校验一致否则删包拒绝；全程经
/// `progress` 报 downloading/verifying/installing（弹窗进度条）。
/// `launch=true` 时校验通过后直接静默覆盖安装（Windows NSIS /S /UPDATE /R，
/// 不弹向导）并挂自动重启助手：安装会关掉旧忆链，装完助手
/// 把新版拉起来，用户点一次「立即更新」就完事，不用再操作；
/// 静默启动失败回退普通启动（向导）。`installer.url` 须已是
/// 绝对 https 地址（相对地址由调用方按 manifest 来源 resolve）。
/// 失败文案可直接作 hint；界面兜底打开下载页。
pub fn download_installer_progress<F: Fetcher + Send + Sync + 'static>(
    fetcher: &Arc<F>,
    installer: &InstallerInfo,
    dest_dir: &Path,
    launch: bool,
    progress: &mut dyn FnMut(InstallerProgress),
) -> ExecResult<InstallerOutcome> {
    if !installer.url.to_ascii_lowercase().starts_with("https://") {
        return Err(UpdateExecError::bad(
            "安装包地址不是 https，已拒绝下载（请到设置→关于检查更新后重试）",
        ));
    }
    let attempts = installer_attempts(installer);
    let mut buf = Vec::new();
    let mut last_err = String::new();
    progress(InstallerProgress {
        phase: "downloading", received: 0, total: None,
    });
    // 0.3.99 双路竞速：镜像中途卡死不再串行吃满 300s 才切
    // 直连；两路并行先完整下载者胜，进度取已收字节多者。
    enum Msg {
        Prog(u64, Option<u64>),
        Done(Result<Vec<u8>, String>),
    }
    let (tx, rx) = std::sync::mpsc::channel::<Msg>();
    for (url, timeout) in &attempts {
        let tx = tx.clone();
        let fetcher = Arc::clone(fetcher);
        let url = url.clone();
        let timeout = *timeout;
        std::thread::spawn(move || {
            let tx_prog = tx.clone();
            let mut report = |received: u64, total: Option<u64>| {
                let _ = tx_prog.send(Msg::Prog(received, total));
            };
            let r = fetcher.fetch_capped_progress(
                &url, timeout, INSTALLER_MAX_BYTES, &mut report,
            );
            let _ = tx.send(Msg::Done(r));
        });
    }
    drop(tx);
    let mut failed = 0usize;
    let mut best_received = 0u64;
    while failed < attempts.len() {
        match rx.recv() {
            Ok(Msg::Prog(received, total)) => {
                if received >= best_received {
                    best_received = received;
                    progress(InstallerProgress {
                        phase: "downloading", received, total,
                    });
                }
            }
            Ok(Msg::Done(Ok(b))) if !b.is_empty() => {
                // 竞速逐路验 sha：镜像先回坏包（缓存未同步/错误页
                // 200）不能整轮判死，记失败继续等另一路；全部路
                // 都坏才在下面统一报校验失败。无 sha 时首路即胜
                // （口径不变，无 sha 只直连一路）。
                if let Some(expected) = &installer.sha256 {
                    if !verify_sha256(&b, expected) {
                        last_err = "安装包校验失败（sha256 不一致），已拒绝安装；多半是镜像缓存还没同步，稍后重试".to_string();
                        failed += 1;
                        continue;
                    }
                }
                buf = b;
                break;
            }
            Ok(Msg::Done(Ok(_))) => {
                last_err = "安装包下载为空".to_string();
                failed += 1;
            }
            Ok(Msg::Done(Err(e))) => {
                last_err = e;
                failed += 1;
            }
            Err(_) => break,
        }
    }
    if buf.is_empty() {
        return Err(UpdateExecError::failed(plain_update_error(
            &last_err,
            None,
        )));
    }
    progress(InstallerProgress {
        phase: "verifying",
        received: buf.len() as u64,
        total: Some(buf.len() as u64),
    });
    if let Some(expected) = &installer.sha256 {
        if !verify_sha256(&buf, expected) {
            return Err(UpdateExecError::failed(
                "安装包校验失败（sha256 不一致），已拒绝安装；多半是镜像缓存还没同步，稍后重试",
            ));
        }
    }
    std::fs::create_dir_all(dest_dir)
        .map_err(|e| UpdateExecError::failed(format!("安装包保存目录创建失败：{e}")))?;
    let path = dest_dir.join(installer_file_name(&installer.url, &installer.version));
    write_file_atomic(&path, &buf)
        .map_err(|e| UpdateExecError::failed(format!("安装包保存失败：{e}")))?;
    let (mut launched, mut silent, mut auto_restart) = (false, false, false);
    if launch {
        progress(InstallerProgress {
            phase: "installing",
            received: buf.len() as u64,
            total: Some(buf.len() as u64),
        });
        // 无 sha256 不静默执行（尤其镜像包），走普通向导让用户确认
        match if installer.sha256.is_some() { launch_installer_silent(&path, dest_dir) } else { Err("no sha".to_string()) } {
            Ok(restart) => {
                launched = true;
                silent = cfg!(target_os = "windows");
                auto_restart = restart;
            }
            Err(_) => {
                // 静默起不来回退普通向导，不让更新卡死
                launched = launch_installer(&path).is_ok();
            }
        }
    }
    progress(InstallerProgress {
        phase: "done",
        received: buf.len() as u64,
        total: Some(buf.len() as u64),
    });
    Ok(InstallerOutcome {
        path,
        bytes: buf.len(),
        launched,
        silent,
        auto_restart,
    })
}

/// 自动重启助手脚本（PowerShell）：等安装进程退出后，在安装
/// 目录找主程序拉起来。助手跑在系统 powershell 里、不在安装
/// 目录下，静默安装关旧忆链时杀不到它；安装失败也把旧版
/// 拉回来，不让用户对着桌面发呆。纯函数便于测试脚本口径。
pub fn relaunch_script(installer_pid: u32, install_root: &Path) -> String {
    relaunch_script_named(installer_pid, install_root, "")
}

/// 同上，另等同名安装进程（NSIS 会自复制到临时目录再跑，
/// 父进程很快退出，只等父 pid 会抢在装完前拉起旧版锁文件）
/// 与安装目录下的 uninstall.exe 全部退出；装完若 /R 已把
/// 新版拉起来（安装目录下已有主程序在跑）就不再拉第二个。
pub fn relaunch_script_named(
    installer_pid: u32, install_root: &Path, installer_name: &str,
) -> String {
    let root = install_root.to_string_lossy().replace('\'', "''");
    let name = installer_name.replace('\'', "''");
    format!(
        "$ErrorActionPreference='SilentlyContinue'\n\
         $root='{root}'\n\
         $setup='{name}'\n\
         $deadline=(Get-Date).AddMinutes(10)\n\
         function Busy{{ if(Get-Process -Id {installer_pid} -ErrorAction SilentlyContinue){{return $true}}; $ps=Get-CimInstance Win32_Process -ErrorAction SilentlyContinue; foreach($p in $ps){{ if($setup -and $p.Name -eq $setup){{return $true}}; if($p.ExecutablePath -and $p.ExecutablePath.StartsWith($root + [char]92,[System.StringComparison]::OrdinalIgnoreCase) -and $p.Name -match 'uninstall'){{return $true}} }}; return $false }}\n\
         while((Busy) -and (Get-Date) -lt $deadline){{ Start-Sleep -Milliseconds 500 }}\n\
         Start-Sleep -Seconds 1\n\
         $running=Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {{ $_.ExecutablePath -and $_.ExecutablePath.StartsWith($root + [char]92,[System.StringComparison]::OrdinalIgnoreCase) -and $_.Name -notmatch 'uninstall|node|memchain-core' }}\n\
         if($running){{ exit }}\n\
         $exe=Get-ChildItem -LiteralPath $root -Filter *.exe -ErrorAction SilentlyContinue | Where-Object {{ $_.Name -notmatch 'uninstall' }} | Sort-Object {{ if($_.Name -match 'MemChain'){{0}}else{{1}} }} | Select-Object -First 1\n\
         if($exe){{ Start-Process -FilePath $exe.FullName -WorkingDirectory $root }}\n"
    )
}

/// Tauri NSIS 更新模式参数：/S 静默、/UPDATE 跳过「先卸载
/// 再安装」重装页并保留快捷方式/数据、/R 装完自动拉起新版。
/// 只给 /S 时模板仍走重装判定，运行中还会弹关闭提示，
/// 用户被迫全程手动（Avery 0.3.63→0.3.65 实机反馈）。
pub fn nsis_update_args() -> [&'static str; 3] {
    ["/S", "/UPDATE", "/R"]
}

/// 当前进程推安装根目录：core 在 `<安装根>/core/` 下；
/// 开发环境（target/debug）推不出真安装根时返回父目录，
/// 助手找不到主程序就静默退出，不误拉别的程序。
fn install_root_guess() -> PathBuf {
    let exe = std::env::current_exe().unwrap_or_default();
    let parent = exe.parent().map(Path::to_path_buf).unwrap_or_default();
    if parent.file_name().map(|n| n == "core").unwrap_or(false) {
        parent.parent().map(Path::to_path_buf).unwrap_or(parent)
    } else {
        parent
    }
}

/// 静默启动安装并挂自动重启助手（仅 Windows NSIS /S /UPDATE /R；
/// .msi 用 /quiet /norestart）。返回是否挂上重启助手。
/// 非 Windows 直接普通启动、返回 false。
pub fn launch_installer_silent(
    path: &Path,
    dest_dir: &Path,
) -> Result<bool, String> {
    if !cfg!(target_os = "windows") {
        launch_installer(path)?;
        return Ok(false);
    }
    let is_msi = path.extension()
        .map(|e| e.eq_ignore_ascii_case("msi")).unwrap_or(false);
    let mut cmd = if is_msi {
        let mut c = std::process::Command::new("msiexec");
        c.arg("/i").arg(path).arg("/quiet").arg("/norestart");
        c
    } else {
        let mut c = std::process::Command::new(path);
        c.args(nsis_update_args());
        c
    };
    let child = cmd.spawn().map_err(|e| e.to_string())?;
    // 重启助手：脚本落数据目录（不在安装目录，不会被安装清理杀掉）
    let script_path = dest_dir.join("relaunch-after-update.ps1");
    let setup_name = path.file_name()
        .map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let script = relaunch_script_named(
        child.id(), &install_root_guess(), &setup_name);
    if std::fs::write(&script_path, script).is_err() {
        return Ok(false);
    }
    let spawned = std::process::Command::new("powershell")
        .args([
            "-NoProfile", "-ExecutionPolicy", "Bypass",
            "-WindowStyle", "Hidden", "-File",
        ])
        .arg(&script_path)
        .spawn();
    Ok(spawned.is_ok())
}

/// 启动安装程序：Windows 直接 spawn（.msi 交 msiexec）；
/// macOS `open`、Linux `xdg-open` 交系统。只 spawn 不等待
/// （安装过程由用户在安装向导里走，覆盖安装数据保留）。
pub fn launch_installer(path: &Path) -> Result<(), String> {
    let mut cmd = if cfg!(target_os = "windows") {
        if path
            .extension()
            .map(|e| e.eq_ignore_ascii_case("msi"))
            .unwrap_or(false)
        {
            let mut c = std::process::Command::new("msiexec");
            c.arg("/i").arg(path);
            c
        } else {
            std::process::Command::new(path)
        }
    } else if cfg!(target_os = "macos") {
        let mut c = std::process::Command::new("open");
        c.arg(path);
        c
    } else {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(path);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// 解析代码包 JSON。字段缺失按 sidecar 口径在 apply 阶段逐项报，
/// 这里只做形状提取：content 非字符串保留空串+标记由 apply 报
/// 「内容缺失」——为与 sidecar 一致，非字符串 content 直接在此
/// 保留为 `None` 语义的空串并在 apply 用 sha/大小兜底会误报，
/// 故此处就地报错，文案与 apply 阶段相同。
pub fn parse_package_json(text: &str) -> Result<UpdatePackage, String> {
    let v: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let version = v
        .get("version")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let mut files = BTreeMap::new();
    if let Some(obj) = v.get("files").and_then(Value::as_object) {
        for (rel, f) in obj {
            let content = match f.get("content").and_then(Value::as_str) {
                Some(c) => c.to_string(),
                None => return Err(format!("{rel} 内容缺失，已拒绝更新")),
            };
            files.insert(
                rel.clone(),
                PackageFile {
                    content,
                    encoding: f
                        .get("encoding")
                        .and_then(Value::as_str)
                        .unwrap_or("utf8")
                        .to_string(),
                    sha256: f
                        .get("sha256")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                },
            );
        }
    }
    Ok(UpdatePackage { version, files })
}

// ================= 落地执行 =================

/// 可替换文件的落点：固定两文件（sidecar `UPDATE_FILES`，兼容
/// 旧包）+ React 构建产物目录 `frontend-dist/`（白名单内静态
/// 资源按相对路径落到该目录下）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateTargets {
    pub frontend_index: PathBuf,
    pub sidecar_server: PathBuf,
    pub frontend_dist: PathBuf,
}

impl UpdateTargets {
    /// 应用根目录布局：`<root>/frontend/index.html` +
    /// `<root>/sidecar/server.mjs` + `<root>/frontend-dist/...`
    /// （sidecar here/root 口径）。
    pub fn from_app_root(root: &Path) -> Self {
        UpdateTargets {
            frontend_index: root.join("frontend").join("index.html"),
            sidecar_server: root.join("sidecar").join("server.mjs"),
            frontend_dist: root.join("frontend-dist"),
        }
    }

    /// 白名单内 rel 的落点；不在白名单返回 None。dist 路径逐段
    /// join（rel 已过 [`is_allowed_update_file`] 的安全相对路径
    /// 校验，无 `..`/绝对/反斜杠段，不会逃出 frontend_dist）。
    pub fn dest_for(&self, rel: &str) -> Option<PathBuf> {
        match rel {
            "frontend/index.html" => Some(self.frontend_index.clone()),
            "sidecar/server.mjs" => Some(self.sidecar_server.clone()),
            _ => {
                if !is_allowed_update_file(rel) {
                    return None;
                }
                let rest = rel.strip_prefix(FRONTEND_DIST_PREFIX)?;
                let mut dest = self.frontend_dist.clone();
                for seg in rest.split('/') {
                    dest.push(seg);
                }
                Some(dest)
            }
        }
    }
}

/// 并发去重门（sidecar `applyBusy`）：自动轮与手动撞车只跑一个，
/// 另一个明确报忙（409），不交错写文件。
#[derive(Debug, Default)]
pub struct ApplyGate {
    busy: AtomicBool,
}

#[derive(Debug)]
pub struct ApplyGuard<'a> {
    gate: &'a ApplyGate,
}

impl Drop for ApplyGuard<'_> {
    fn drop(&mut self) {
        self.gate.busy.store(false, AtomicOrdering::SeqCst);
    }
}

impl ApplyGate {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn try_acquire(&self) -> ExecResult<ApplyGuard<'_>> {
        if self
            .busy
            .compare_exchange(false, true, AtomicOrdering::SeqCst, AtomicOrdering::SeqCst)
            .is_err()
        {
            return Err(UpdateExecError {
                status: 409,
                message: "已有更新正在进行，请稍候再试".to_string(),
            });
        }
        Ok(ApplyGuard { gate: self })
    }
}

/// 冒烟钩子：入参为新 sidecar 代码与包版本，Ok 放行落地。
/// 生产用 [`smoke_test_sidecar`]，测试可注入假冒烟。
pub type SmokeFn<'a> = dyn Fn(&[u8], &str) -> Result<(), String> + 'a;

pub struct ApplyOptions<'a> {
    /// 当前版本（sidecar `curVersion()`，kv app-version 或代码 VERSION）。
    pub current_version: &'a str,
    pub allow_downgrade: bool,
    /// 数据目录（备份/journal 落这里，永不触碰数据文件本身）。
    pub data_dir: &'a Path,
    pub targets: &'a UpdateTargets,
    /// sidecar 文件冒烟；None 跳过（纯界面包或调用方已冒烟时）。
    pub smoke: Option<&'a SmokeFn<'a>>,
    /// 当前毫秒时间戳（备份目录名/meta/journal 的 at）。
    pub now_ms: i64,
    /// 备份目录随机后缀（sidecar randomBytes(3) hex）；空串自动生成。
    pub backup_suffix: &'a str,
}

/// apply 成功结果；kv 落点由调用方按字段写：
/// prev-app-version=prev_version、app-version=version、
/// last-backup=backup_dir、need_restart 时写 update-pending
/// {version,prevVersion,backupDir,at}，否则清 update-pending。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApplyOutcome {
    pub version: String,
    pub prev_version: String,
    pub files: Vec<String>,
    pub backup_dir: PathBuf,
    pub need_restart: bool,
    /// 纯界面更新读回校验已确认；含 sidecar 时重启后版本确认才算。
    pub confirmed: bool,
    pub at_ms: i64,
}

struct Staged {
    rel: String,
    dest: PathBuf,
    buf: Vec<u8>,
    digest: String,
}

/// 备份清单一条（backup-meta.json / journal meta 同形）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BackupMetaFile {
    pub rel: String,
    pub existed: bool,
    pub sha256: Option<String>,
}

impl BackupMetaFile {
    fn to_json(&self) -> Value {
        json!({"rel": self.rel, "existed": self.existed, "sha256": self.sha256})
    }
    fn from_json(v: &Value) -> Option<Self> {
        Some(BackupMetaFile {
            rel: v.get("rel")?.as_str()?.to_string(),
            existed: v.get("existed").and_then(Value::as_bool).unwrap_or(true),
            sha256: v
                .get("sha256")
                .and_then(Value::as_str)
                .map(|s| s.to_string()),
        })
    }
}

/// 应用更新包（sidecar `applyUpdateInner`）：全校验 → 冒烟 →
/// 备份验真 → journal → 原子替换+读回校验；替换中途失败回滚
/// 并验真、删 journal，回滚也失败保留 journal 并报错。
pub fn apply_update(pkg: &UpdatePackage, opts: &ApplyOptions) -> ExecResult<ApplyOutcome> {
    if !is_valid_semver(&pkg.version) {
        return Err(UpdateExecError::bad("更新包版本号不合法，已拒绝更新"));
    }
    let cur = opts.current_version;
    if cmp_ver(&pkg.version, cur) == Ordering::Less && !opts.allow_downgrade {
        return Err(UpdateExecError::bad(format!(
            "更新包版本 {} 低于当前 {cur}，不降级（回滚请用回滚功能）",
            pkg.version
        )));
    }
    if pkg.files.is_empty() {
        return Err(UpdateExecError::bad("更新包为空"));
    }
    let mut staged: Vec<Staged> = Vec::new();
    for (rel, f) in &pkg.files {
        let dest = opts
            .targets
            .dest_for(rel)
            .ok_or_else(|| UpdateExecError::bad(format!("更新包含不允许的文件：{rel}")))?;
        let enc = if f.encoding.is_empty() {
            "utf8"
        } else {
            &f.encoding
        };
        if enc != "base64" && enc != "utf8" {
            return Err(UpdateExecError::bad(format!(
                "{rel} 编码不合法（{enc}），已拒绝更新"
            )));
        }
        let buf = if enc == "base64" {
            if !is_valid_base64(&f.content) {
                return Err(UpdateExecError::bad(format!(
                    "{rel} 内容不是合法 base64，已拒绝更新"
                )));
            }
            base64_decode(&f.content).ok_or_else(|| {
                UpdateExecError::bad(format!("{rel} 内容不是合法 base64，已拒绝更新"))
            })?
        } else {
            f.content.as_bytes().to_vec()
        };
        if buf.is_empty() || buf.len() > (12 << 20) {
            return Err(UpdateExecError::bad(format!(
                "{rel} 大小不合法（{} 字节），已拒绝更新",
                buf.len()
            )));
        }
        let digest = sha256_hex(&buf);
        if !is_valid_sha256_hex(&f.sha256) || digest != f.sha256.to_ascii_lowercase() {
            return Err(UpdateExecError::bad(format!(
                "{rel} 校验失败（缺 sha256 或不一致），已拒绝更新"
            )));
        }
        if rel == "frontend/index.html" || rel == "frontend-dist/index.html" {
            let html = String::from_utf8_lossy(&buf).to_ascii_lowercase();
            let has_open = html.contains("<html>") || html.contains("<html ");
            if !has_open || !html.contains("</html>") {
                return Err(UpdateExecError::bad(
                    "新版界面文件不完整（缺 html 结构），已拒绝更新",
                ));
            }
        }
        staged.push(Staged {
            rel: rel.clone(),
            dest,
            buf,
            digest,
        });
    }
    // sidecar 语法+冒烟+版本确认，坏包不落地
    if let Some(smoke) = opts.smoke {
        for st in &staged {
            if st.rel == "sidecar/server.mjs" {
                smoke(&st.buf, &pkg.version).map_err(UpdateExecError::bad)?;
            }
        }
    }
    // 先全量备份并验真，再写 journal，最后才替换
    let suffix = if opts.backup_suffix.is_empty() {
        random_hex(3)
    } else {
        opts.backup_suffix.to_string()
    };
    let backup_dir = opts
        .data_dir
        .join(format!("backup-{}-{}", opts.now_ms, suffix));
    std::fs::create_dir_all(&backup_dir).map_err(|e| UpdateExecError::failed(e.to_string()))?;
    let mut meta_files: Vec<BackupMetaFile> = Vec::new();
    for st in &staged {
        let existed = st.dest.exists();
        let mut orig_sha = None;
        if existed {
            let sha = file_sha(&st.dest).map_err(UpdateExecError::failed)?;
            let backup_path = backup_dir.join(&st.rel);
            if let Some(parent) = backup_path.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| UpdateExecError::failed(e.to_string()))?;
            }
            std::fs::copy(&st.dest, &backup_path)
                .map_err(|e| UpdateExecError::failed(e.to_string()))?;
            if file_sha(&backup_path).map_err(UpdateExecError::failed)? != sha {
                return Err(UpdateExecError::failed(format!(
                    "备份 {} 校验失败，已取消更新（旧版未动）",
                    st.rel
                )));
            }
            orig_sha = Some(sha);
        }
        meta_files.push(BackupMetaFile {
            rel: st.rel.clone(),
            existed,
            sha256: orig_sha,
        });
    }
    let meta = json!({
        "version": pkg.version,
        "prevVersion": cur,
        "at": opts.now_ms,
        "files": meta_files.iter().map(|f| f.to_json()).collect::<Vec<_>>(),
    });
    write_file_atomic(
        &backup_dir.join("backup-meta.json"),
        meta.to_string().as_bytes(),
    )
    .map_err(UpdateExecError::failed)?;
    // 更新事务 journal：崩溃在替换中途时下次启动按 journal 回滚
    let journal_path = opts.data_dir.join("update-journal.json");
    let journal = json!({
        "version": pkg.version,
        "prevVersion": cur,
        "backupDir": backup_dir.to_string_lossy(),
        "files": staged.iter().map(|s| s.rel.clone()).collect::<Vec<_>>(),
        "meta": meta_files.iter().map(|f| f.to_json()).collect::<Vec<_>>(),
        "at": opts.now_ms,
    });
    write_file_atomic(&journal_path, journal.to_string().as_bytes())
        .map_err(UpdateExecError::failed)?;
    let replace = (|| -> Result<(), String> {
        for st in &staged {
            if let Some(parent) = st.dest.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            write_file_atomic(&st.dest, &st.buf)?;
            if file_sha(&st.dest)? != st.digest {
                return Err(format!("{} 替换后校验失败", st.rel));
            }
        }
        Ok(())
    })();
    if let Err(e) = replace {
        // 回滚并验真；回滚也失败则保留 journal，下次启动继续回滚
        match restore_from_backup(&backup_dir, &meta_files, opts.targets) {
            Ok(()) => {
                let _ = std::fs::remove_file(&journal_path);
            }
            Err(re) => {
                return Err(UpdateExecError::failed(format!(
                    "更新失败且回滚未完成（已保留恢复记录，重启软件将自动回滚）：{re}"
                )));
            }
        }
        return Err(UpdateExecError::failed(format!("更新失败已回滚旧版：{e}")));
    }
    let need_restart = staged.iter().any(|s| s.rel == "sidecar/server.mjs");
    let _ = std::fs::remove_file(&journal_path);
    let _ = prune_old_backups(opts.data_dir, &backup_dir);
    Ok(ApplyOutcome {
        version: pkg.version.clone(),
        prev_version: cur.to_string(),
        files: staged.iter().map(|s| s.rel.clone()).collect(),
        backup_dir,
        need_restart,
        confirmed: !need_restart,
        at_ms: opts.now_ms,
    })
}

/// 按备份清单恢复并逐文件验 sha（sidecar `restoreFromBackup`）：
/// 任一失败抛错，调用方保留 journal 待下次启动重试。
pub fn restore_from_backup(
    backup_dir: &Path,
    meta_files: &[BackupMetaFile],
    targets: &UpdateTargets,
) -> Result<(), String> {
    for f in meta_files {
        let dest = targets
            .dest_for(&f.rel)
            .ok_or_else(|| format!("备份清单含不允许的文件：{}", f.rel))?;
        if !f.existed {
            let _ = std::fs::remove_file(&dest);
            continue;
        }
        let src = backup_dir.join(&f.rel);
        let buf = std::fs::read(&src).map_err(|e| e.to_string())?; // 备份缺失直接抛错
        if let Some(sha) = &f.sha256 {
            if sha256_hex(&buf) != *sha {
                return Err(format!("备份文件校验失败：{}", f.rel));
            }
        }
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        write_file_atomic(&dest, &buf)?;
        if let Some(sha) = &f.sha256 {
            if file_sha(&dest)? != *sha {
                return Err(format!("回滚后校验失败：{}", f.rel));
            }
        }
    }
    Ok(())
}

/// 手动回滚结果；kv 落点由调用方写：update-ignore-version=
/// ignore_version（None 写空串）、app-version=version、
/// prev-app-version/last-backup/update-pending/update-failed 清空。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RollbackOutcome {
    pub version: String,
    pub from_version: String,
    pub need_restart: bool,
    pub ignore_version: Option<String>,
}

/// 无清单备份的实际文件扫描（旧版备份兜底）：递归备份目录，
/// 只认白名单 rel（固定两文件 + `frontend-dist/` 静态资源），
/// sha 现算现验；结果按 rel 排序保证恢复顺序确定。
fn scan_backup_files(dir: &Path) -> ExecResult<Vec<BackupMetaFile>> {
    fn walk(base: &Path, cur: &Path, depth: usize, out: &mut Vec<String>) {
        if depth > 8 {
            return;
        }
        let Ok(entries) = std::fs::read_dir(cur) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_dir() {
                walk(base, &path, depth + 1, out);
            } else if ft.is_file() {
                if let Ok(rel) = path.strip_prefix(base) {
                    let rel = rel
                        .components()
                        .map(|c| c.as_os_str().to_string_lossy().to_string())
                        .collect::<Vec<_>>()
                        .join("/");
                    if is_allowed_update_file(&rel) {
                        out.push(rel);
                    }
                }
            }
        }
    }
    let mut rels = Vec::new();
    walk(dir, dir, 0, &mut rels);
    rels.sort();
    let mut files = Vec::new();
    for rel in rels {
        let sha = file_sha(&dir.join(&rel)).map_err(UpdateExecError::failed)?;
        files.push(BackupMetaFile {
            rel,
            existed: true,
            sha256: Some(sha),
        });
    }
    Ok(files)
}

/// 手动回滚（sidecar `rollbackUpdate`）：按备份清单恢复+验真后
/// 才报目标版本；一次性语义靠调用方清 last-backup 保证。
/// `last_backup_dir` 为 kv last-backup（None/空 = 无可回滚备份），
/// `prev_version_kv` 为旧版无清单备份时的 kv prev-app-version，
/// `code_version` 为代码内 VERSION 兜底。
pub fn rollback_update(
    last_backup_dir: Option<&Path>,
    current_version: &str,
    prev_version_kv: Option<&str>,
    code_version: &str,
    targets: &UpdateTargets,
) -> ExecResult<RollbackOutcome> {
    let dir = match last_backup_dir {
        Some(d) if !d.as_os_str().is_empty() => d,
        _ => return Err(UpdateExecError::bad("没有可回滚的备份")),
    };
    let meta = std::fs::read_to_string(dir.join("backup-meta.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok());
    let (meta_files, prev_version) = match meta
        .as_ref()
        .and_then(|m| m.get("files"))
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
    {
        Some(arr) => {
            let files: Vec<BackupMetaFile> =
                arr.iter().filter_map(BackupMetaFile::from_json).collect();
            if files.len() != arr.len() {
                // 清单有坏条目时绝不部分恢复后报成功
                return Err(UpdateExecError::failed(
                    "备份清单损坏，无法回滚（当前版本未动）",
                ));
            }
            let prev = meta
                .as_ref()
                .and_then(|m| m.get("prevVersion"))
                .and_then(Value::as_str)
                .map(|s| s.to_string());
            (files, prev)
        }
        None => {
            // 旧版备份无清单：以备份目录里实际存在的白名单文件为准
            let files = scan_backup_files(dir)?;
            if files.is_empty() {
                return Err(UpdateExecError::bad(
                    "备份已损坏或不存在，无法回滚（当前版本未动）",
                ));
            }
            (files, prev_version_kv.map(|s| s.to_string()))
        }
    };
    restore_from_backup(dir, &meta_files, targets).map_err(UpdateExecError::failed)?;
    let target = prev_version
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| code_version.to_string());
    Ok(RollbackOutcome {
        ignore_version: crate::rollback_pin(current_version, &target),
        need_restart: meta_files.iter().any(|f| f.rel == "sidecar/server.mjs"),
        version: target,
        from_version: current_version.to_string(),
    })
}

/// 启动 journal 恢复结果；kv 落点由调用方写：app-version=
/// prev_version、ignore_version 有值时写 update-ignore-version、
/// prev-app-version/last-backup/update-pending 清空、update-event
/// 写回滚提示。`rolled_back_sidecar` 为真时本进程跑的还是新代码，
/// 调用方须重启一次让旧版生效（sidecar 同口径）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JournalRecovery {
    pub prev_version: String,
    pub ignore_version: Option<String>,
    pub rolled_back_sidecar: bool,
}

/// 启动时更新事务恢复（sidecar 启动处 journal 逻辑）：无 journal
/// 返回 Ok(None)；有则按备份清单回滚验真，成功删 journal；
/// 失败保留 journal 并抛错（下次启动重试，绝不假装恢复）。
pub fn recover_journal(
    data_dir: &Path,
    code_version: &str,
    targets: &UpdateTargets,
) -> ExecResult<Option<JournalRecovery>> {
    let jp = data_dir.join("update-journal.json");
    if !jp.exists() {
        return Ok(None);
    }
    let text = std::fs::read_to_string(&jp).map_err(|e| UpdateExecError::failed(e.to_string()))?;
    let j: Value =
        serde_json::from_str(&text).map_err(|e| UpdateExecError::failed(e.to_string()))?;
    let backup_dir = PathBuf::from(
        j.get("backupDir")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
    );
    let meta_arr = j
        .get("meta")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty());
    let mut meta_files: Vec<BackupMetaFile> = meta_arr
        .map(|arr| arr.iter().filter_map(BackupMetaFile::from_json).collect())
        .unwrap_or_default();
    if let Some(arr) = meta_arr {
        if meta_files.len() != arr.len() {
            // 清单有坏条目时保留 journal，绝不部分恢复后删 journal
            return Err(UpdateExecError::failed("journal 备份清单损坏"));
        }
    }
    if meta_files.is_empty() {
        // 旧格式 journal 无清单：以备份目录实际文件为准
        if let Some(files) = j.get("files").and_then(Value::as_array) {
            for rel in files.iter().filter_map(Value::as_str) {
                if is_allowed_update_file(rel) {
                    let p = backup_dir.join(rel);
                    if p.exists() {
                        let sha = file_sha(&p).map_err(UpdateExecError::failed)?;
                        meta_files.push(BackupMetaFile {
                            rel: rel.to_string(),
                            existed: true,
                            sha256: Some(sha),
                        });
                    }
                }
            }
        }
    }
    if meta_files.is_empty() {
        return Err(UpdateExecError::failed(
            "journal 备份清单为空或备份文件缺失",
        ));
    }
    restore_from_backup(&backup_dir, &meta_files, targets).map_err(UpdateExecError::failed)?;
    let prev = j
        .get("prevVersion")
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .unwrap_or(code_version)
        .to_string();
    let ignore_version = j
        .get("version")
        .and_then(Value::as_str)
        .and_then(|v| crate::rollback_pin(v, &prev));
    let rolled_back_sidecar = meta_files.iter().any(|f| f.rel == "sidecar/server.mjs");
    let _ = std::fs::remove_file(&jp);
    Ok(Some(JournalRecovery {
        prev_version: prev,
        ignore_version,
        rolled_back_sidecar,
    }))
}

/// 备份轮转（sidecar `pruneOldBackups`）：只留最近 3 份，
/// journal 引用的备份永不删。
pub fn prune_old_backups(data_dir: &Path, keep_dir: &Path) -> Result<(), String> {
    let mut keep: Vec<PathBuf> = vec![keep_dir.to_path_buf()];
    if let Ok(text) = std::fs::read_to_string(data_dir.join("update-journal.json")) {
        if let Ok(j) = serde_json::from_str::<Value>(&text) {
            if let Some(bd) = j.get("backupDir").and_then(Value::as_str) {
                keep.push(PathBuf::from(bd));
            }
        }
    }
    let mut dirs: Vec<(PathBuf, std::time::SystemTime)> = Vec::new();
    let entries = std::fs::read_dir(data_dir).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("backup-") {
            continue;
        }
        let full = entry.path();
        if let Ok(md) = std::fs::metadata(&full) {
            if md.is_dir() {
                dirs.push((full, md.modified().unwrap_or(std::time::UNIX_EPOCH)));
            }
        }
    }
    dirs.sort_by(|a, b| b.1.cmp(&a.1));
    let mut kept = 0usize;
    for (full, _) in dirs {
        if keep.contains(&full) {
            kept += 1;
            continue;
        }
        kept += 1;
        if kept > 3 {
            let _ = std::fs::remove_dir_all(&full);
        }
    }
    Ok(())
}

// ================= 原子写 / 冒烟 =================

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn random_hex(bytes: usize) -> String {
    let n = TMP_COUNTER.fetch_add(1, AtomicOrdering::SeqCst);
    let seed = (now_ms() as u64)
        ^ ((std::process::id() as u64) << 32)
        ^ n.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    let digest = sha256_hex(&seed.to_be_bytes());
    digest[..bytes * 2].to_string()
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn file_sha(path: &Path) -> Result<String, String> {
    let buf = std::fs::read(path).map_err(|e| e.to_string())?;
    Ok(sha256_hex(&buf))
}

/// tmp+fsync+rename 原子写（sidecar `writeFileAtomic` +
/// `renameWithRetry`）：Windows 文件占用/杀软扫描时 rename 重试
/// 5 次（400ms 递增），最后兜底直接覆盖写。
pub fn write_file_atomic(dest: &Path, buf: &[u8]) -> Result<(), String> {
    let tmp = PathBuf::from(format!("{}.tmp-{}", dest.to_string_lossy(), random_hex(4)));
    {
        let mut fh = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
        fh.write_all(buf).map_err(|e| e.to_string())?;
        fh.sync_all().map_err(|e| e.to_string())?;
    }
    match rename_with_retry(&tmp, dest) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            Err(e)
        }
    }
}

fn rename_with_retry(tmp: &Path, dest: &Path) -> Result<(), String> {
    let mut last_err = String::new();
    for i in 0..5 {
        match std::fs::rename(tmp, dest) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = e.to_string();
                std::thread::sleep(Duration::from_millis(400 * (i + 1)));
            }
        }
    }
    // 兜底直接覆盖写（sidecar copyFile + rm tmp）
    match std::fs::copy(tmp, dest) {
        Ok(_) => {
            let _ = std::fs::remove_file(tmp);
            Ok(())
        }
        Err(_) => Err(last_err),
    }
}

/// sidecar 冒烟（sidecar `smokeTestSidecar` 等价）：新代码先在
/// 隔离数据目录真启动一次，`node --check` 语法过、health 起来且
/// 代码版本与包一致才放行；端口撞车换一个重试一次。
/// `node_path` 为壳打包的 node（或 PATH 里的 node）。
pub fn smoke_test_sidecar(
    node_path: &Path,
    data_dir: &Path,
    buf: &[u8],
    pkg_version: &str,
) -> Result<(), String> {
    let tag = random_hex(4);
    let tmp = data_dir.join(format!(".update-check-{tag}.mjs"));
    let smoke_dir = data_dir.join(format!(".update-smoke-{tag}"));
    std::fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, buf).map_err(|e| e.to_string())?;
    let result = smoke_inner(node_path, &tmp, &smoke_dir, pkg_version);
    let _ = std::fs::remove_file(&tmp);
    let _ = std::fs::remove_dir_all(&smoke_dir);
    result
}

fn smoke_inner(
    node_path: &Path,
    tmp: &Path,
    smoke_dir: &Path,
    pkg_version: &str,
) -> Result<(), String> {
    let chk = std::process::Command::new(node_path)
        .arg("--check")
        .arg(tmp)
        .output()
        .map_err(|e| e.to_string())?;
    if !chk.status.success() {
        let err = String::from_utf8_lossy(&chk.stderr);
        let head: String = err.chars().take(200).collect();
        return Err(format!("新版服务代码语法错误，已拒绝：{head}"));
    }
    std::fs::create_dir_all(smoke_dir.join("ws")).map_err(|e| e.to_string())?;
    let mut last_err = String::new();
    for _attempt in 0..2 {
        let smoke_port = 20000 + (u32::from_str_radix(&random_hex(2), 16).unwrap_or(0) % 20000);
        let mut child = std::process::Command::new(node_path)
            .arg(tmp)
            .env("MEMCHAIN_PORT", smoke_port.to_string())
            .env("MEMCHAIN_DATA_DIR", smoke_dir)
            .env("MEMCHAIN_WORKSPACE", smoke_dir.join("ws"))
            .env("MEMCHAIN_DISABLE_UPDATE", "1")
            .env("MEMCHAIN_SUPERVISED", "")
            .env("MEMCHAIN_INSTANCE", "update-smoke")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .map_err(|e| e.to_string())?;
        // stderr 排空线程防管道堵死；保留尾部供报错
        let err_tail = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        if let Some(mut stderr) = child.stderr.take() {
            let tail = err_tail.clone();
            std::thread::spawn(move || {
                let mut s = String::new();
                let _ = stderr.read_to_string(&mut s);
                let keep: String = s
                    .chars()
                    .skip(s.chars().count().saturating_sub(2000))
                    .collect();
                *tail.lock().unwrap() = keep;
            });
        }
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let mut outcome: Result<(), String> =
            Err("新版服务冒烟启动超时（10 秒 health 未响应），已拒绝更新".to_string());
        let mut fatal = false; // 版本确认失败等不可重试错误
        while std::time::Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(status)) => {
                    std::thread::sleep(Duration::from_millis(100));
                    let tail = err_tail.lock().unwrap().clone();
                    let tail: String = tail
                        .chars()
                        .skip(tail.chars().count().saturating_sub(300))
                        .collect();
                    outcome = Err(format!(
                        "新版服务冒烟启动失败（退出码 {}），已拒绝更新：{}",
                        status.code().unwrap_or(-1),
                        tail.trim()
                    ));
                    break;
                }
                Ok(None) => {}
                Err(e) => {
                    outcome = Err(e.to_string());
                    break;
                }
            }
            if let Some(body) = http_get_health(smoke_port) {
                let code_version = serde_json::from_str::<Value>(&body).ok().and_then(|h| {
                    h.get("codeVersion")
                        .and_then(Value::as_str)
                        .map(|s| s.to_string())
                });
                match code_version {
                    Some(v) if v == pkg_version => outcome = Ok(()),
                    other => {
                        outcome = Err(format!(
                            "新版服务版本确认失败（包版本 {pkg_version}，代码内版本 {}，发布时忘改 VERSION？），已拒绝更新",
                            other.as_deref().unwrap_or("无")
                        ));
                        fatal = true;
                    }
                }
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        let _ = child.kill();
        let _ = child.wait();
        match outcome {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = e;
                if fatal || !(last_err.contains("EADDRINUSE") || last_err.contains("已被占用"))
                {
                    return Err(last_err);
                }
                // 端口撞车换一个重试
            }
        }
    }
    Err(last_err)
}

/// 冒烟 health 探活：裸 TCP HTTP/1.0 GET，避免为探活再起客户端。
fn http_get_health(port: u32) -> Option<String> {
    use std::io::Read as _;
    let addr = format!("127.0.0.1:{port}");
    let mut stream =
        std::net::TcpStream::connect_timeout(&addr.parse().ok()?, Duration::from_secs(1)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(1))).ok()?;
    stream
        .write_all(b"GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
        .ok()?;
    let mut resp = String::new();
    stream.read_to_string(&mut resp).ok()?;
    let (head, body) = resp.split_once("\r\n\r\n")?;
    if head.contains(" 200") {
        Some(body.to_string())
    } else {
        None
    }
}

// ================= base64（包内容编码） =================

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn base64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0] as u32,
            *chunk.get(1).unwrap_or(&0) as u32,
            *chunk.get(2).unwrap_or(&0) as u32,
        ];
        let n = (b[0] << 16) | (b[1] << 8) | b[2];
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            B64[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            B64[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// sidecar 校验口径：去空白后匹配 `^[A-Za-z0-9+/]+={0,2}$`。
pub fn is_valid_base64(s: &str) -> bool {
    let t: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    if t.is_empty() {
        return false;
    }
    let pad = t.bytes().rev().take_while(|&b| b == b'=').count();
    if pad > 2 || pad == t.len() {
        return false;
    }
    t[..t.len() - pad]
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let t: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    let val = |b: u8| -> Option<u32> {
        match b {
            b'A'..=b'Z' => Some((b - b'A') as u32),
            b'a'..=b'z' => Some((b - b'a' + 26) as u32),
            b'0'..=b'9' => Some((b - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity(t.len() / 4 * 3);
    for chunk in t.chunks(4) {
        if chunk.len() == 1 {
            return None;
        }
        let mut n: u32 = 0;
        let mut vals = [0u32; 4];
        let mut pad = 0;
        for (i, &b) in chunk.iter().enumerate() {
            if b == b'=' {
                pad += 1;
            } else {
                if pad > 0 {
                    return None;
                }
                vals[i] = val(b)?;
            }
        }
        for v in vals {
            n = (n << 6) | v;
        }
        // chunk 不足 4 时左移补齐（无填充的尾块）
        n <<= 6 * (4 - chunk.len());
        out.push((n >> 16) as u8);
        if chunk.len() > 2 && pad < 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 && pad < 1 {
            out.push(n as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::sync::Mutex;

    // ---- 测试脚手架：临时目录 + 假抓取 ----

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "memchain-update-test-{tag}-{}-{}",
                std::process::id(),
                random_hex(4)
            ));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[derive(Default)]
    struct FakeFetcher {
        routes: HashMap<String, Result<Vec<u8>, String>>,
        calls: Mutex<Vec<String>>,
        delays: HashMap<String, Duration>,
    }
    impl FakeFetcher {
        fn add(&mut self, url: &str, body: impl Into<Vec<u8>>) {
            self.routes.insert(url.to_string(), Ok(body.into()));
        }
        fn add_err(&mut self, url: &str, err: &str) {
            self.routes.insert(url.to_string(), Err(err.to_string()));
        }
    }
    impl Fetcher for FakeFetcher {
        fn fetch_capped(
            &self,
            url: &str,
            _timeout: Duration,
            max_bytes: usize,
        ) -> Result<Vec<u8>, String> {
            self.calls.lock().unwrap().push(url.to_string());
            if let Some(d) = self.delays.get(url) {
                std::thread::sleep(*d);
            }
            match self.routes.get(url) {
                Some(Ok(buf)) => {
                    if buf.len() > max_bytes {
                        Err(format!(
                            "更新响应过大（超过 {}MB），已拒绝",
                            (max_bytes as f64 / 1_048_576.0).round() as u64
                        ))
                    } else {
                        Ok(buf.clone())
                    }
                }
                Some(Err(e)) => Err(e.clone()),
                None => Err("更新源返回 404".to_string()),
            }
        }
    }

    fn manifest_json(version: &str, pkg: &[u8]) -> String {
        format!(
            r#"{{"version":"{version}","packageUrl":"package-{version}.json","sha256":"{}","notes":"n"}}"#,
            sha256_hex(pkg)
        )
    }

    fn package_json(version: &str, html: &str, server: &str) -> Vec<u8> {
        json!({
            "version": version,
            "files": {
                "frontend/index.html": {
                    "content": base64_encode(html.as_bytes()),
                    "encoding": "base64",
                    "sha256": sha256_hex(html.as_bytes()),
                },
                "sidecar/server.mjs": {
                    "content": base64_encode(server.as_bytes()),
                    "encoding": "base64",
                    "sha256": sha256_hex(server.as_bytes()),
                },
            }
        })
        .to_string()
        .into_bytes()
    }

    const HTML_OLD: &str = "<html><body>old</body></html>";
    const HTML_NEW: &str = "<html><body>new</body></html>";
    const SERVER_OLD: &str = "// old server\n";
    const SERVER_NEW: &str = "// new server\n";

    fn setup_app(dir: &Path) -> (UpdateTargets, PathBuf) {
        let targets = UpdateTargets::from_app_root(dir);
        std::fs::create_dir_all(targets.frontend_index.parent().unwrap()).unwrap();
        std::fs::create_dir_all(targets.sidecar_server.parent().unwrap()).unwrap();
        std::fs::write(&targets.frontend_index, HTML_OLD).unwrap();
        std::fs::write(&targets.sidecar_server, SERVER_OLD).unwrap();
        let data = dir.join("data");
        std::fs::create_dir_all(&data).unwrap();
        (targets, data)
    }

    fn pkg_of(version: &str, html: &str, server: &str) -> UpdatePackage {
        parse_package_json(&String::from_utf8(package_json(version, html, server)).unwrap())
            .unwrap()
    }

    // ---- plainUpdateError ----

    #[test]
    fn plain_error_mapping() {
        assert!(plain_update_error("fetch failed", Some("ENOTFOUND")).contains("连不上更新源"));
        assert!(
            plain_update_error("The operation was aborted due to timeout", None)
                .contains("连更新源超时")
        );
        assert!(
            plain_update_error("更新包校验失败（sha256 不一致），已拒绝更新", None)
                .contains("镜像缓存还没同步")
        );
        assert!(plain_update_error("更新源返回 404", None).contains("还没有这个版本文件"));
        assert!(plain_update_error("EPERM: operation not permitted", None).contains("杀毒软件"));
        assert_eq!(plain_update_error("别的错误", None), "别的错误");
    }

    // ---- 抓取择新 / 下载校验 ----

    #[test]
    fn fetch_candidates_asks_all_mirrors_and_ranks() {
        // raw 给旧版、镜像给新版：不早停，择新（0.3.29 折叠未到修复口径）
        let pkg = package_json("0.3.30", HTML_NEW, SERVER_NEW);
        let mut f = FakeFetcher::default();
        f.add(
            "https://raw.githubusercontent.com/o/r/main/update/manifest.json",
            manifest_json("0.3.29", &pkg),
        );
        f.add(
            "https://cdn.jsdelivr.net/gh/o/r@main/update/manifest.json",
            manifest_json("0.3.30", &pkg),
        );
        f.add_err(
            "https://gcore.jsdelivr.net/gh/o/r@main/update/manifest.json",
            "fetch failed",
        );
        let sources = crate::update_sources(
            "https://raw.githubusercontent.com/o/r/main/update/manifest.json",
        );
        let f = Arc::new(f);
        let cands = fetch_candidates(&f, &sources, "0.3.29").unwrap();
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0].manifest.version, "0.3.30");
        assert!(cands[0].source.contains("cdn.jsdelivr.net"));
        // 全部路都问过（6 路，含 gh-proxy 兜底）
        assert_eq!(f.calls.lock().unwrap().len(), 6);
        // 没有新版时返回见过的最高版
        let cands = fetch_candidates(&f, &sources, "0.3.30").unwrap();
        assert_eq!(cands.len(), 1);
        assert_eq!(cands[0].manifest.version, "0.3.30");
        // 空源空结果；全失败抛人话错误
        assert!(fetch_candidates(&f, &[], "0.3.29").unwrap().is_empty());
        let mut f2 = FakeFetcher::default();
        f2.add_err("https://a/m.json", "fetch failed");
        let err = fetch_candidates(&Arc::new(f2), &["https://a/m.json".into()], "0.3.29").unwrap_err();
        assert!(err.message.contains("连不上更新源"), "{}", err.message);
    }

    #[test]
    fn fetch_candidates_stale_mirror_only_is_error() {
        // 0.4.30：新鲜源全挂、只有 CDN 缓存镜像回旧版时，
        // 不能当「已最新」静默清零，必须报错走退避+明示
        let pkg = package_json("0.4.5", HTML_NEW, SERVER_NEW);
        let mut f = FakeFetcher::default();
        f.add(
            "https://gcore.jsdelivr.net/gh/o/r@main/update/manifest.json",
            manifest_json("0.4.5", &pkg),
        );
        let sources = crate::update_sources(
            "https://raw.githubusercontent.com/o/r/main/update/manifest.json",
        );
        let err = fetch_candidates(&Arc::new(f), &sources, "0.4.27").unwrap_err();
        assert!(err.message.contains("镜像还没同步"), "{}", err.message);
    }

    #[test]
    fn download_package_sha_fallback_across_mirrors() {
        let pkg = package_json("0.3.30", HTML_NEW, SERVER_NEW);
        let manifest = parse_manifest(&manifest_json("0.3.30", &pkg)).unwrap();
        let cand = Candidate {
            manifest,
            source: "https://bad.example/update/manifest.json".into(),
            sources: vec![
                "https://bad.example/update/manifest.json".into(),
                "https://good.example/update/manifest.json".into(),
            ],
        };
        let mut f = FakeFetcher::default();
        // 坏路：包内容被篡改，sha 对不上 → 换下一路
        f.add(
            "https://bad.example/update/package-0.3.30.json",
            b"{\"version\":\"0.3.30\",\"files\":{}}".to_vec(),
        );
        f.add("https://good.example/update/package-0.3.30.json", pkg);
        let got = download_package(&Arc::new(f), &cand).unwrap();
        assert_eq!(got.version, "0.3.30");
        assert_eq!(got.files.len(), 2);
        // 全路坏：抛校验失败人话错误
        let mut f2 = FakeFetcher::default();
        f2.add(
            "https://bad.example/update/package-0.3.30.json",
            b"x".to_vec(),
        );
        f2.add(
            "https://good.example/update/package-0.3.30.json",
            b"y".to_vec(),
        );
        let err = download_package(&Arc::new(f2), &cand).unwrap_err();
        assert!(err.message.contains("校验失败"), "{}", err.message);
    }

    #[test]
    fn download_package_legacy_files_and_version_mismatch() {
        // 旧格式逐文件
        let html_sha = sha256_hex(HTML_NEW.as_bytes());
        let manifest = parse_manifest(&format!(
            r#"{{"version":"0.3.30","files":{{"frontend/index.html":{{"url":"index.html","sha256":"{html_sha}"}}}}}}"#
        ))
        .unwrap();
        let cand = Candidate {
            manifest,
            source: "https://a.example/update/manifest.json".into(),
            sources: vec!["https://a.example/update/manifest.json".into()],
        };
        let mut f = FakeFetcher::default();
        f.add(
            "https://a.example/update/index.html",
            HTML_NEW.as_bytes().to_vec(),
        );
        let got = download_package(&Arc::new(f), &cand).unwrap();
        assert_eq!(
            base64_decode(&got.files["frontend/index.html"].content).unwrap(),
            HTML_NEW.as_bytes()
        );
        // 包内版本与 manifest 不一致拒绝
        let pkg = package_json("0.3.31", HTML_NEW, SERVER_NEW);
        let manifest = parse_manifest(&manifest_json("0.3.30", &pkg)).unwrap();
        let cand = Candidate {
            manifest,
            source: "https://a.example/update/manifest.json".into(),
            sources: vec!["https://a.example/update/manifest.json".into()],
        };
        let mut f = FakeFetcher::default();
        f.add("https://a.example/update/package-0.3.30.json", pkg);
        let err = download_package(&Arc::new(f), &cand).unwrap_err();
        assert!(err.message.contains("版本确认失败"), "{}", err.message);
    }

    #[test]
    fn fetch_candidates_slow_mirror_does_not_block() {
        // 0.3.99：快源给了新版，慢源（3s）不拖住检查
        let pkg = package_json("0.3.99", HTML_NEW, SERVER_NEW);
        let mut f = FakeFetcher::default();
        f.add("https://fast.example/manifest.json", manifest_json("0.3.99", &pkg));
        f.add("https://slow.example/manifest.json", manifest_json("0.3.98", &pkg));
        f.delays.insert(
            "https://slow.example/manifest.json".into(),
            Duration::from_secs(3),
        );
        let sources = vec![
            "https://fast.example/manifest.json".to_string(),
            "https://slow.example/manifest.json".to_string(),
        ];
        let started = Instant::now();
        let cands = fetch_candidates(&Arc::new(f), &sources, "0.3.98").unwrap();
        assert_eq!(cands[0].manifest.version, "0.3.99");
        assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
    }

    #[test]
    fn apply_package_with_mjs_worker() {
        // 0.3.99 回归：omni-doc-viewer 的 pdf.worker .mjs
        // 在包里时热更新必须能落地（0.3.90-0.3.98 白名单
        // 不放行 mjs，下载完必被拒、永远装不上）
        let dir = TempDir::new("mjs-worker");
        let (targets, data) = setup_app(dir.path());
        let worker = "export const x = 1;";
        let mut pkg = pkg_of("0.3.99", HTML_NEW, SERVER_NEW);
        pkg.files.insert(
            "frontend-dist/assets/pdf.worker.min-AbC123.mjs".to_string(),
            PackageFile {
                content: base64_encode(worker.as_bytes()),
                encoding: "base64".to_string(),
                sha256: sha256_hex(worker.as_bytes()),
            },
        );
        let out = apply_update(&pkg, &ApplyOptions {
            current_version: "0.3.98",
            allow_downgrade: false,
            data_dir: &data,
            targets: &targets,
            smoke: None,
            now_ms: 1_700_000_000_000,
            backup_suffix: "mjs",
        }).unwrap();
        assert_eq!(out.version, "0.3.99");
        assert_eq!(
            std::fs::read_to_string(
                dir.path().join("frontend-dist/assets/pdf.worker.min-AbC123.mjs")
            ).unwrap(),
            worker
        );
    }

    #[test]
    fn resolve_url_relative() {
        assert_eq!(
            resolve_url("https://a.example/update/manifest.json", "package-1.json").unwrap(),
            "https://a.example/update/package-1.json"
        );
        assert_eq!(
            resolve_url(
                "https://a.example/update/manifest.json",
                "https://b.example/p.json"
            )
            .unwrap(),
            "https://b.example/p.json"
        );
    }

    #[test]
    fn installer_attempts_mirror_first_with_sha() {
        let inst = InstallerInfo {
            version: "0.3.76".into(),
            url: "https://github.com/zhangxuelin-91/memchain/releases/download/v0.3.76/MemChain_0.3.76_x64-setup.exe".into(),
            notes: None,
            sha256: Some("0".repeat(64)),
        };
        let a = installer_attempts(&inst);
        assert_eq!(a.len(), 2);
        assert!(a[0].0.starts_with("https://gh-proxy.com/https://github.com/"), "{}", a[0].0);
        assert_eq!(a[1].0, inst.url);
        // manifest 直写镜像地址：仍镜像优先、直连兜底
        let proxied = InstallerInfo {
            url: format!("https://gh-proxy.com/{}", inst.url),
            ..inst.clone()
        };
        let a = installer_attempts(&proxied);
        assert_eq!(a.len(), 2);
        assert_eq!(a[1].0, inst.url);
        // 无 sha 不走第三方镜像
        let no_sha = InstallerInfo { sha256: None, ..inst.clone() };
        assert_eq!(installer_attempts(&no_sha).len(), 1);
    }

    #[test]
    fn download_installer_sha_name_and_rejects() {
        let dir = TempDir::new("installer");
        let dest = dir.path().join("update-installer");
        let body = b"MZ-fake-installer".to_vec();
        let inst = InstallerInfo {
            version: "0.4.0".into(),
            url: "https://example.com/releases/MemChain-0.4.0-setup.exe".into(),
            notes: None,
            sha256: Some(sha256_hex(&body)),
        };
        let mut f = FakeFetcher::default();
        f.add(&inst.url, body.clone());
        let f = Arc::new(f);
        let out = download_installer(&f, &inst, &dest, false).unwrap();
        assert_eq!(out.bytes, body.len());
        assert!(!out.launched);
        assert_eq!(out.path, dest.join("MemChain-0.4.0-setup.exe"));
        assert_eq!(std::fs::read(&out.path).unwrap(), body);
        // sha 不一致拒绝且不落盘
        let bad = InstallerInfo {
            sha256: Some("0".repeat(64)),
            ..inst.clone()
        };
        let dest2 = dir.path().join("bad");
        let err = download_installer(&f, &bad, &dest2, false).unwrap_err();
        assert!(err.message.contains("校验失败"), "{}", err.message);
        assert!(!dest2.join("MemChain-0.4.0-setup.exe").exists());
        // 非 https 拒绝（相对地址须调用方先 resolve）
        let rel = InstallerInfo {
            url: "MemChain-0.4.0-setup.exe".into(),
            sha256: None,
            ..inst.clone()
        };
        assert!(download_installer(&f, &rel, &dest, false).is_err());
        // 文件名安全：穿越/怪字符/非 exe 回退默认名，query 剥掉
        assert_eq!(
            installer_file_name("https://e.com/a/setup.exe?dl=1", "0.4.0"),
            "setup.exe"
        );
        assert_eq!(
            installer_file_name("https://e.com/../../evil.exe", "0.4.0"),
            "evil.exe"
        );
        assert_eq!(
            installer_file_name("https://e.com/a/b%20c.exe", "0.4.0"),
            "MemChain-0.4.0-setup.exe"
        );
        assert_eq!(
            installer_file_name("https://e.com/a/pkg.zip", "0.4.0"),
            "MemChain-0.4.0-setup.exe"
        );
        assert_eq!(
            installer_file_name("https://e.com/a/", "0.4.0"),
            "MemChain-0.4.0-setup.exe"
        );
    }

    #[test]
    fn download_installer_race_bad_mirror_falls_through_to_direct() {
        // 镜像先回坏包（sha 不符）不能整轮判死：继续等直连好包
        let dir = TempDir::new("installer-race");
        let dest = dir.path().join("update-installer");
        let body = b"MZ-good-installer".to_vec();
        let inst = InstallerInfo {
            version: "0.4.63".into(),
            url: "https://github.com/zhangxuelin-91/memchain/releases/download/v0.4.63/MemChain_0.4.63_x64-setup.exe".into(),
            notes: None,
            sha256: Some(sha256_hex(&body)),
        };
        let mut f = FakeFetcher::default();
        f.add(
            &format!("https://gh-proxy.com/{}", inst.url),
            b"<html>mirror cache stale</html>".to_vec(),
        );
        f.add(&inst.url, body.clone());
        // 直连故意慢一点，确保坏镜像先到（旧口径此时整轮失败）
        f.delays.insert(inst.url.clone(), Duration::from_millis(50));
        let out = download_installer(&Arc::new(f), &inst, &dest, false).unwrap();
        assert_eq!(std::fs::read(&out.path).unwrap(), body);
        // 两路都坏才报校验失败且不落盘
        let mut f2 = FakeFetcher::default();
        f2.add(&format!("https://gh-proxy.com/{}", inst.url), b"bad1".to_vec());
        f2.add(&inst.url, b"bad2".to_vec());
        let dest2 = dir.path().join("bad");
        let err = download_installer(&Arc::new(f2), &inst, &dest2, false).unwrap_err();
        assert!(err.message.contains("校验失败"), "{}", err.message);
        assert!(!dest2.join("MemChain_0.4.63_x64-setup.exe").exists());
    }

    #[test]
    fn installer_progress_phases_and_percent() {
        let dir = TempDir::new("installer-progress");
        let dest = dir.path().join("update-installer");
        let body = vec![7u8; 4096];
        let inst = InstallerInfo {
            version: "0.4.0".into(),
            url: "https://example.com/MemChain-0.4.0-setup.exe".into(),
            notes: None,
            sha256: Some(sha256_hex(&body)),
        };
        let mut f = FakeFetcher::default();
        f.add(&inst.url, body);
        let mut seen: Vec<InstallerProgress> = Vec::new();
        let out = download_installer_progress(
            &Arc::new(f), &inst, &dest, false, &mut |p| seen.push(p),
        ).unwrap();
        assert!(!out.launched && !out.silent && !out.auto_restart);
        let phases: Vec<&str> = seen.iter().map(|p| p.phase).collect();
        assert_eq!(phases.first(), Some(&"downloading"));
        assert!(phases.contains(&"verifying"), "{phases:?}");
        assert_eq!(phases.last(), Some(&"done"));
        // 下载满格与百分比口径
        let full = seen.iter().find(|p| p.phase == "downloading"
            && p.received == 4096).expect("downloading full");
        assert_eq!(full.percent(), Some(100));
        assert_eq!(InstallerProgress {
            phase: "downloading", received: 50, total: Some(200),
        }.percent(), Some(25));
        assert_eq!(InstallerProgress {
            phase: "downloading", received: 50, total: None,
        }.percent(), None);
        assert_eq!(InstallerProgress {
            phase: "installing", received: 1, total: None,
        }.percent(), Some(100));
    }

    #[test]
    fn nsis_update_args_skip_reinstall_page_and_relaunch() {
        assert_eq!(nsis_update_args(), ["/S", "/UPDATE", "/R"]);
        let named = relaunch_script_named(
            7, Path::new("C:\\MemChain"), "MemChain_0.3.73_x64-setup.exe");
        assert!(named.contains("MemChain_0.3.73_x64-setup.exe"));
        assert!(named.contains("if($running)"));
    }

    #[test]
    fn relaunch_script_waits_installer_and_finds_main_exe() {
        let s = relaunch_script(4242, Path::new("C:\\Users\\a'b\\MemChain"));
        assert!(s.contains("Get-Process -Id 4242"), "{s}");
        assert!(s.contains("a''b"), "单引号转义: {s}");
        assert!(s.contains("notmatch 'uninstall'"), "{s}");
        assert!(s.contains("Start-Process"), "{s}");
    }

    // ---- apply 落地 ----

    #[test]
    fn apply_happy_path_backup_journal_restart_flag() {
        let dir = TempDir::new("apply-ok");
        let (targets, data) = setup_app(dir.path());
        let pkg = pkg_of("0.3.30", HTML_NEW, SERVER_NEW);
        let smoke = |_: &[u8], v: &str| {
            assert_eq!(v, "0.3.30");
            Ok(())
        };
        let out = apply_update(
            &pkg,
            &ApplyOptions {
                current_version: "0.3.29",
                allow_downgrade: false,
                data_dir: &data,
                targets: &targets,
                smoke: Some(&smoke),
                now_ms: 1_700_000_000_000,
                backup_suffix: "abc123",
            },
        )
        .unwrap();
        assert_eq!(out.version, "0.3.30");
        assert_eq!(out.prev_version, "0.3.29");
        assert!(out.need_restart && !out.confirmed);
        assert_eq!(
            std::fs::read_to_string(&targets.frontend_index).unwrap(),
            HTML_NEW
        );
        assert_eq!(
            std::fs::read_to_string(&targets.sidecar_server).unwrap(),
            SERVER_NEW
        );
        // 备份含旧文件+meta，journal 已删
        assert_eq!(
            std::fs::read_to_string(out.backup_dir.join("frontend/index.html")).unwrap(),
            HTML_OLD
        );
        let meta: Value = serde_json::from_str(
            &std::fs::read_to_string(out.backup_dir.join("backup-meta.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(meta["prevVersion"], "0.3.29");
        assert!(!data.join("update-journal.json").exists());
        // 纯界面包：不需重启、直接确认
        let mut pkg2 = pkg_of("0.3.31", "<html>v31</html>", SERVER_NEW);
        pkg2.files.remove("sidecar/server.mjs");
        let out2 = apply_update(
            &pkg2,
            &ApplyOptions {
                current_version: "0.3.30",
                allow_downgrade: false,
                data_dir: &data,
                targets: &targets,
                smoke: None,
                now_ms: 1_700_000_100_000,
                backup_suffix: "def456",
            },
        )
        .unwrap();
        assert!(!out2.need_restart && out2.confirmed);
    }

    #[test]
    fn apply_rejects_bad_packages_without_touching_files() {
        let dir = TempDir::new("apply-bad");
        let (targets, data) = setup_app(dir.path());
        let opts = |cur: &'static str| ApplyOptions {
            current_version: cur,
            allow_downgrade: false,
            data_dir: &data,
            targets: &targets,
            smoke: None,
            now_ms: 1,
            backup_suffix: "x",
        };
        // 降级拒绝
        let err =
            apply_update(&pkg_of("0.3.28", HTML_NEW, SERVER_NEW), &opts("0.3.29")).unwrap_err();
        assert!(err.message.contains("不降级") && err.status == 400);
        // 不允许的文件
        let mut pkg = pkg_of("0.3.30", HTML_NEW, SERVER_NEW);
        pkg.files.insert(
            "data/memchain.db".into(),
            PackageFile {
                content: base64_encode(b"x"),
                encoding: "base64".into(),
                sha256: sha256_hex(b"x"),
            },
        );
        let err = apply_update(&pkg, &opts("0.3.29")).unwrap_err();
        assert!(err.message.contains("不允许的文件"), "{}", err.message);
        // sha 不一致
        let mut pkg = pkg_of("0.3.30", HTML_NEW, SERVER_NEW);
        pkg.files.get_mut("frontend/index.html").unwrap().sha256 = "a".repeat(64);
        let err = apply_update(&pkg, &opts("0.3.29")).unwrap_err();
        assert!(err.message.contains("校验失败"), "{}", err.message);
        // html 结构不完整
        let err =
            apply_update(&pkg_of("0.3.30", "not html", SERVER_NEW), &opts("0.3.29")).unwrap_err();
        assert!(err.message.contains("界面文件不完整"), "{}", err.message);
        // 冒烟失败不落地
        let smoke = |_: &[u8], _: &str| Err("新版服务冒烟启动失败".to_string());
        let mut o = opts("0.3.29");
        o.smoke = Some(&smoke);
        let err = apply_update(&pkg_of("0.3.30", HTML_NEW, SERVER_NEW), &o).unwrap_err();
        assert!(err.message.contains("冒烟"), "{}", err.message);
        // 旧文件原样、没留 journal
        assert_eq!(
            std::fs::read_to_string(&targets.frontend_index).unwrap(),
            HTML_OLD
        );
        assert_eq!(
            std::fs::read_to_string(&targets.sidecar_server).unwrap(),
            SERVER_OLD
        );
        assert!(!data.join("update-journal.json").exists());
    }

    #[test]
    fn apply_replace_failure_rolls_back() {
        let dir = TempDir::new("apply-rollback");
        let (mut targets, data) = setup_app(dir.path());
        // sidecar 落点父路径是个文件：替换 frontend 成功后 sidecar 必失败
        let blocker = dir.path().join("blocker");
        std::fs::write(&blocker, "x").unwrap();
        targets.sidecar_server = blocker.join("server.mjs");
        let pkg = pkg_of("0.3.30", HTML_NEW, SERVER_NEW);
        let err = apply_update(
            &pkg,
            &ApplyOptions {
                current_version: "0.3.29",
                allow_downgrade: false,
                data_dir: &data,
                targets: &targets,
                smoke: None,
                now_ms: 2,
                backup_suffix: "rb",
            },
        )
        .unwrap_err();
        assert!(err.message.contains("已回滚旧版"), "{}", err.message);
        // frontend 已被换过又回滚回旧版，journal 已删
        assert_eq!(
            std::fs::read_to_string(&targets.frontend_index).unwrap(),
            HTML_OLD
        );
        assert!(!data.join("update-journal.json").exists());
    }

    #[test]
    fn rollback_and_journal_recovery() {
        let dir = TempDir::new("rollback");
        let (targets, data) = setup_app(dir.path());
        let pkg = pkg_of("0.3.30", HTML_NEW, SERVER_NEW);
        let out = apply_update(
            &pkg,
            &ApplyOptions {
                current_version: "0.3.29",
                allow_downgrade: false,
                data_dir: &data,
                targets: &targets,
                smoke: None,
                now_ms: 3,
                backup_suffix: "bk",
            },
        )
        .unwrap();
        // 手动回滚：恢复旧文件、钉住 0.3.30
        let rb =
            rollback_update(Some(&out.backup_dir), "0.3.30", None, "0.3.30", &targets).unwrap();
        assert_eq!(rb.version, "0.3.29");
        assert_eq!(rb.from_version, "0.3.30");
        assert!(rb.need_restart);
        assert_eq!(rb.ignore_version.as_deref(), Some("0.3.30"));
        assert_eq!(
            std::fs::read_to_string(&targets.sidecar_server).unwrap(),
            SERVER_OLD
        );
        // 无备份报错
        assert!(rollback_update(None, "0.3.30", None, "0.3.30", &targets).is_err());
        // journal 恢复：模拟替换中途崩溃（文件已是新版、journal 还在）
        std::fs::write(&targets.frontend_index, HTML_NEW).unwrap();
        std::fs::write(&targets.sidecar_server, SERVER_NEW).unwrap();
        let journal = json!({
            "version": "0.3.30", "prevVersion": "0.3.29",
            "backupDir": out.backup_dir.to_string_lossy(),
            "files": ["frontend/index.html", "sidecar/server.mjs"],
            "meta": [
                {"rel": "frontend/index.html", "existed": true, "sha256": sha256_hex(HTML_OLD.as_bytes())},
                {"rel": "sidecar/server.mjs", "existed": true, "sha256": sha256_hex(SERVER_OLD.as_bytes())},
            ],
            "at": 4,
        });
        std::fs::write(data.join("update-journal.json"), journal.to_string()).unwrap();
        let rec = recover_journal(&data, "0.3.30", &targets).unwrap().unwrap();
        assert_eq!(rec.prev_version, "0.3.29");
        assert_eq!(rec.ignore_version.as_deref(), Some("0.3.30"));
        assert!(rec.rolled_back_sidecar);
        assert_eq!(
            std::fs::read_to_string(&targets.frontend_index).unwrap(),
            HTML_OLD
        );
        assert!(!data.join("update-journal.json").exists());
        // 无 journal 返回 None；坏 journal 保留并报错
        assert!(recover_journal(&data, "0.3.30", &targets)
            .unwrap()
            .is_none());
        std::fs::write(data.join("update-journal.json"), "{\"version\":\"0.3.30\"}").unwrap();
        assert!(recover_journal(&data, "0.3.30", &targets).is_err());
        assert!(
            data.join("update-journal.json").exists(),
            "坏 journal 必须保留"
        );
    }

    fn dist_pkg(version: &str) -> UpdatePackage {
        // frontend-dist 包：index + 已有 asset 改版 + 新增 asset
        let files = [
            (
                "frontend-dist/index.html",
                "<html><body>react new</body></html>",
            ),
            ("frontend-dist/assets/app-new.js", "console.log('new')"),
            ("frontend-dist/assets/extra.css", "body{color:red}"),
        ];
        UpdatePackage {
            version: version.to_string(),
            files: files
                .iter()
                .map(|(rel, content)| {
                    (
                        rel.to_string(),
                        PackageFile {
                            content: base64_encode(content.as_bytes()),
                            encoding: "base64".to_string(),
                            sha256: sha256_hex(content.as_bytes()),
                        },
                    )
                })
                .collect(),
        }
    }

    fn setup_dist(dir: &Path, targets: &UpdateTargets) {
        std::fs::create_dir_all(targets.frontend_dist.join("assets")).unwrap();
        std::fs::write(
            targets.frontend_dist.join("index.html"),
            "<html><body>react old</body></html>",
        )
        .unwrap();
        std::fs::write(
            targets.frontend_dist.join("assets/app-new.js"),
            "console.log('old')",
        )
        .unwrap();
        let _ = dir;
    }

    #[test]
    fn dest_for_frontend_dist_and_traversal() {
        let targets = UpdateTargets::from_app_root(Path::new("/app"));
        assert_eq!(
            targets.dest_for("frontend-dist/assets/app-abc.js").unwrap(),
            Path::new("/app/frontend-dist/assets/app-abc.js")
        );
        assert_eq!(
            targets.dest_for("frontend/index.html").unwrap(),
            Path::new("/app/frontend/index.html")
        );
        for rel in [
            "frontend-dist/../sidecar/server.mjs",
            "frontend-dist/..\\sidecar\\server.mjs",
            "frontend-dist/assets/app.exe",
            "data/memchain.db",
        ] {
            assert!(targets.dest_for(rel).is_none(), "{rel} 不应有落点");
        }
    }

    #[test]
    fn apply_frontend_dist_backup_and_rollback() {
        let dir = TempDir::new("apply-dist");
        let (targets, data) = setup_app(dir.path());
        setup_dist(dir.path(), &targets);
        let pkg = dist_pkg("0.3.31");
        let out = apply_update(
            &pkg,
            &ApplyOptions {
                current_version: "0.3.30",
                allow_downgrade: false,
                data_dir: &data,
                targets: &targets,
                smoke: None,
                now_ms: 10,
                backup_suffix: "dist",
            },
        )
        .unwrap();
        // 纯 dist 包：不需重启、直接确认，files 为 dist 清单
        assert!(!out.need_restart && out.confirmed);
        assert_eq!(out.files.len(), 3);
        assert!(out.files.iter().all(|f| f.starts_with("frontend-dist/")));
        assert_eq!(
            std::fs::read_to_string(targets.frontend_dist.join("index.html")).unwrap(),
            "<html><body>react new</body></html>"
        );
        assert_eq!(
            std::fs::read_to_string(targets.frontend_dist.join("assets/extra.css")).unwrap(),
            "body{color:red}"
        );
        // 旧固定两文件未动；备份含旧 dist、新增文件记 existed=false
        assert_eq!(
            std::fs::read_to_string(&targets.frontend_index).unwrap(),
            HTML_OLD
        );
        assert_eq!(
            std::fs::read_to_string(out.backup_dir.join("frontend-dist/index.html")).unwrap(),
            "<html><body>react old</body></html>"
        );
        let meta: Value = serde_json::from_str(
            &std::fs::read_to_string(out.backup_dir.join("backup-meta.json")).unwrap(),
        )
        .unwrap();
        let extra = meta["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["rel"] == "frontend-dist/assets/extra.css")
            .unwrap();
        assert_eq!(extra["existed"], false);
        // 回滚：旧 dist 恢复、新增 asset 删除、不需重启、钉住新版
        let rb =
            rollback_update(Some(&out.backup_dir), "0.3.31", None, "0.3.31", &targets).unwrap();
        assert_eq!(rb.version, "0.3.30");
        assert!(!rb.need_restart);
        assert_eq!(rb.ignore_version.as_deref(), Some("0.3.31"));
        assert_eq!(
            std::fs::read_to_string(targets.frontend_dist.join("assets/app-new.js")).unwrap(),
            "console.log('old')"
        );
        assert!(!targets.frontend_dist.join("assets/extra.css").exists());
    }

    #[test]
    fn apply_rejects_dist_traversal_and_bad_ext_without_touching() {
        let dir = TempDir::new("apply-dist-bad");
        let (targets, data) = setup_app(dir.path());
        setup_dist(dir.path(), &targets);
        for rel in [
            "frontend-dist/../sidecar/server.mjs",
            "frontend-dist/..\\sidecar\\server.mjs",
            "frontend-dist/assets/evil.exe",
            "/frontend-dist/index.html",
        ] {
            let mut pkg = dist_pkg("0.3.31");
            pkg.files.insert(
                rel.to_string(),
                PackageFile {
                    content: base64_encode(b"evil"),
                    encoding: "base64".to_string(),
                    sha256: sha256_hex(b"evil"),
                },
            );
            let err = apply_update(
                &pkg,
                &ApplyOptions {
                    current_version: "0.3.30",
                    allow_downgrade: false,
                    data_dir: &data,
                    targets: &targets,
                    smoke: None,
                    now_ms: 11,
                    backup_suffix: "bad",
                },
            )
            .unwrap_err();
            assert!(
                err.message.contains("不允许的文件"),
                "{rel}: {}",
                err.message
            );
            assert_eq!(err.status, 400);
        }
        // dist index 结构不完整同样拒绝
        let mut pkg = dist_pkg("0.3.31");
        let f = pkg.files.get_mut("frontend-dist/index.html").unwrap();
        f.content = base64_encode(b"not html");
        f.sha256 = sha256_hex(b"not html");
        let err = apply_update(
            &pkg,
            &ApplyOptions {
                current_version: "0.3.30",
                allow_downgrade: false,
                data_dir: &data,
                targets: &targets,
                smoke: None,
                now_ms: 12,
                backup_suffix: "bad2",
            },
        )
        .unwrap_err();
        assert!(err.message.contains("界面文件不完整"), "{}", err.message);
        // 全部拒绝后文件原样、无 journal、无备份目录残留
        assert_eq!(
            std::fs::read_to_string(targets.frontend_dist.join("index.html")).unwrap(),
            "<html><body>react old</body></html>"
        );
        assert!(!data.join("update-journal.json").exists());
        assert_eq!(std::fs::read_dir(&data).unwrap().count(), 0);
    }

    #[test]
    fn journal_recovery_frontend_dist() {
        let dir = TempDir::new("recover-dist");
        let (targets, data) = setup_app(dir.path());
        setup_dist(dir.path(), &targets);
        let out = apply_update(
            &dist_pkg("0.3.31"),
            &ApplyOptions {
                current_version: "0.3.30",
                allow_downgrade: false,
                data_dir: &data,
                targets: &targets,
                smoke: None,
                now_ms: 13,
                backup_suffix: "rec",
            },
        )
        .unwrap();
        // 模拟替换中途崩溃：dist 已是新版、journal 还在
        let meta: Value = serde_json::from_str(
            &std::fs::read_to_string(out.backup_dir.join("backup-meta.json")).unwrap(),
        )
        .unwrap();
        let journal = json!({
            "version": "0.3.31", "prevVersion": "0.3.30",
            "backupDir": out.backup_dir.to_string_lossy(),
            "files": out.files,
            "meta": meta["files"],
            "at": 14,
        });
        std::fs::write(data.join("update-journal.json"), journal.to_string()).unwrap();
        let rec = recover_journal(&data, "0.3.31", &targets).unwrap().unwrap();
        assert_eq!(rec.prev_version, "0.3.30");
        assert_eq!(rec.ignore_version.as_deref(), Some("0.3.31"));
        assert!(!rec.rolled_back_sidecar);
        assert_eq!(
            std::fs::read_to_string(targets.frontend_dist.join("index.html")).unwrap(),
            "<html><body>react old</body></html>"
        );
        assert!(!targets.frontend_dist.join("assets/extra.css").exists());
        assert!(!data.join("update-journal.json").exists());
    }

    #[test]
    fn rollback_legacy_backup_without_meta_scans_dist() {
        // 无清单旧备份里含 dist 文件：递归扫描认白名单文件恢复
        let dir = TempDir::new("rollback-legacy-dist");
        let (targets, data) = setup_app(dir.path());
        setup_dist(dir.path(), &targets);
        std::fs::write(
            targets.frontend_dist.join("index.html"),
            "<html><body>react new</body></html>",
        )
        .unwrap();
        let backup = data.join("backup-legacy");
        std::fs::create_dir_all(backup.join("frontend-dist/assets")).unwrap();
        std::fs::write(
            backup.join("frontend-dist/index.html"),
            "<html><body>react old</body></html>",
        )
        .unwrap();
        std::fs::write(
            backup.join("frontend-dist/assets/app-new.js"),
            "console.log('old')",
        )
        .unwrap();
        // 非白名单文件不参与恢复
        std::fs::write(backup.join("frontend-dist/evil.exe"), "evil").unwrap();
        let rb =
            rollback_update(Some(&backup), "0.3.31", Some("0.3.30"), "0.3.31", &targets).unwrap();
        assert_eq!(rb.version, "0.3.30");
        assert_eq!(
            std::fs::read_to_string(targets.frontend_dist.join("index.html")).unwrap(),
            "<html><body>react old</body></html>"
        );
        assert!(!targets.frontend_dist.join("evil.exe").exists());
    }

    #[test]
    fn prune_keeps_three_and_journal_backup() {
        let dir = TempDir::new("prune");
        let data = dir.path().join("data");
        std::fs::create_dir_all(&data).unwrap();
        let mut dirs = Vec::new();
        for i in 0..5 {
            let d = data.join(format!("backup-{i}-x"));
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("f"), "x").unwrap();
            dirs.push(d);
            std::thread::sleep(Duration::from_millis(15));
        }
        // journal 引用最旧一份：它和最新 3 份保留，其余删
        std::fs::write(
            data.join("update-journal.json"),
            json!({"backupDir": dirs[0].to_string_lossy()}).to_string(),
        )
        .unwrap();
        prune_old_backups(&data, &dirs[4]).unwrap();
        assert!(dirs[0].exists(), "journal 引用的备份永不删");
        assert!(dirs[4].exists() && dirs[3].exists() && dirs[2].exists());
        assert!(!dirs[1].exists());
    }

    #[test]
    fn apply_gate_busy_409() {
        let gate = ApplyGate::new();
        let _g = gate.try_acquire().unwrap();
        let err = gate.try_acquire().unwrap_err();
        assert_eq!(err.status, 409);
        drop(_g);
        assert!(gate.try_acquire().is_ok());
    }

    // ---- 真 HTTP 抓取（本地服务器） ----

    #[test]
    fn reqwest_fetcher_cap_status_and_cache_bust() {
        use std::io::{BufRead, BufReader};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
        let seen2 = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { break };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                let _ = reader.read_line(&mut line);
                seen2.lock().unwrap().push(line.clone());
                // 读完请求头
                loop {
                    let mut h = String::new();
                    if reader.read_line(&mut h).unwrap_or(0) == 0 || h == "\r\n" {
                        break;
                    }
                }
                let (status, body): (&str, Vec<u8>) = if line.contains("/big") {
                    ("200 OK", vec![b'x'; 300 * 1024])
                } else if line.contains("/missing") {
                    ("404 Not Found", b"nope".to_vec())
                } else {
                    ("200 OK", b"hello".to_vec())
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(&body);
            }
        });
        let fetcher = ReqwestFetcher::new().unwrap();
        let base = format!("http://127.0.0.1:{port}");
        let buf = fetcher
            .fetch_capped(&format!("{base}/m.json"), Duration::from_secs(5), 1 << 20)
            .unwrap();
        assert_eq!(buf, b"hello");
        let err = fetcher
            .fetch_capped(&format!("{base}/missing"), Duration::from_secs(5), 1 << 20)
            .unwrap_err();
        assert_eq!(err, "更新源返回 404");
        let err = fetcher
            .fetch_capped(&format!("{base}/big"), Duration::from_secs(5), 256 * 1024)
            .unwrap_err();
        assert!(err.contains("更新响应过大"), "{err}");
        // cache-bust 参数带上了
        assert!(seen.lock().unwrap()[0].contains("t="));
    }

    // ---- 真冒烟（node 在才跑） ----

    #[test]
    fn smoke_test_sidecar_real_node() {
        if std::process::Command::new("node")
            .arg("--version")
            .output()
            .is_err()
        {
            eprintln!("node 不在 PATH，跳过真冒烟测试");
            return;
        }
        let dir = TempDir::new("smoke");
        let data = dir.path().join("data");
        std::fs::create_dir_all(&data).unwrap();
        let server = r#"
import { createServer } from 'node:http';
const port = +(process.env.MEMCHAIN_PORT || 17890);
createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, codeVersion: '0.3.30' }));
}).listen(port, '127.0.0.1');
"#;
        smoke_test_sidecar(Path::new("node"), &data, server.as_bytes(), "0.3.30").unwrap();
        // 版本对不上拒绝
        let err =
            smoke_test_sidecar(Path::new("node"), &data, server.as_bytes(), "0.3.31").unwrap_err();
        assert!(err.contains("版本确认失败"), "{err}");
        // 语法错误拒绝
        let err = smoke_test_sidecar(Path::new("node"), &data, b"const = ;", "0.3.30").unwrap_err();
        assert!(err.contains("语法错误"), "{err}");
        // 冒烟临时文件清理干净
        assert_eq!(std::fs::read_dir(&data).unwrap().count(), 0);
    }

    #[test]
    fn base64_roundtrip_and_validation() {
        for data in [
            &b""[..],
            b"a",
            b"ab",
            b"abc",
            b"abcd",
            &[0u8, 255, 16, 99][..],
        ] {
            assert_eq!(base64_decode(&base64_encode(data)).unwrap(), data);
        }
        assert!(is_valid_base64("aGVsbG8="));
        assert!(is_valid_base64("aGVs\nbG8=")); // 空白容忍（sidecar 去空白后验）
        assert!(!is_valid_base64(""));
        assert!(!is_valid_base64("aGVsbG8==="));
        assert!(!is_valid_base64("aGV*"));
        assert_eq!(base64_decode("aGVsbG8=").unwrap(), b"hello");
    }
}
