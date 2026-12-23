//! 热更新链反复测试（由 tests/update-chain.mjs 等价迁移，
//! 50 项断言逐项一致、不弱化，原 JS 文件迁移后删除）：隔离
//! 沙盒（拷贝 sidecar+frontend-dist 到临时目录，绝不碰真实
//! 文件）+ 三路 mock 镜像（common::MockHttp，每路可独立设
//! manifest/package/故障，带下载计数），真起隔离 sidecar、
//! MEMCHAIN_SUPERVISED=1 模拟壳看门狗（exit 75 自动拉起），
//! 覆盖：镜像择新/旧 manifest 不挡新版、包与逐文件 sha
//! 校验、坏包拒绝（sha/语法/冒烟崩溃/版本不一致/不完整
//! 界面/未知文件/降级）、原子替换、失败退避去重与原地修包、
//! 并发去重、版本确认、多轮更新不丢数据、回滚钉版、
//! journal 中断恢复、旧格式 manifest、备份轮转。
//!
//! 差异仅 hermetic 化（断言面不变，同 sidecar_http.rs /
//! full_check.rs 先例）：sidecar 与 mock 镜像端口动态分配
//! （原写死 17893/17896）；health.core 用本次 cargo 构建的
//! core 二进制（MEMCHAIN_CORE_BIN，原 JS 靠
//! target/release 旧产物）；沙盒目录用唯一临时目录（原写死
//! /tmp/mc-update-chain-*，并行 cargo test 安全）；子进程
//! env_clear 只留 PATH/HOME 等必需项（防宿主 MEMCHAIN_*
//! 污染更新源/轮询口径，MC_DEBUG 仍可开 sidecar stderr）。
//! 无 node 的机器上跳过并打印原因（sidecar 本体是 Node
//! 程序）。

mod common;

use common::{b64, now_ms, HttpResponse, MockHttp, TempDir};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier, Mutex};
use std::time::{Duration, Instant};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

fn node_available() -> bool {
    Command::new("node")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn sha256_hex(buf: &[u8]) -> String {
    Sha256::digest(buf)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn sleep_ms(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}

// ---------- 最小 HTTP 客户端（同 full_check.rs 口径） ----------

struct Resp {
    status: u16,
    body: String,
}

impl Resp {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }
    fn ok(&self) -> bool {
        self.json()["ok"] == Value::Bool(true)
    }
}

/// Connection: close 读到 EOF，支持 content-length 与
/// chunked（按字节解 chunk）。连不上/超时回 None（原 JS
/// fetch 抛错、waitFor 捕获重试的分支）。
fn http(
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> Option<Resp> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).ok()?;
    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .ok()?;
    let mut req =
        format!("{method} {path} HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\nconnection: close\r\n");
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if let Some(body) = body {
        req.push_str(&format!("content-length: {}\r\n", body.len()));
    }
    req.push_str("\r\n");
    if let Some(body) = body {
        req.push_str(body);
    }
    stream.write_all(req.as_bytes()).ok()?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).ok()?;
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&raw[..split]).to_string();
    let mut body = raw[split + 4..].to_vec();
    let mut lines = head.lines();
    let status: u16 = lines.next()?.split_whitespace().nth(1)?.parse().ok()?;
    let chunked = lines
        .any(|l| l.to_ascii_lowercase().starts_with("transfer-encoding:") && l.contains("chunked"));
    if chunked {
        let mut decoded = Vec::new();
        let mut rest: &[u8] = &body;
        loop {
            let eol = rest.windows(2).position(|w| w == b"\r\n")?;
            let size =
                usize::from_str_radix(std::str::from_utf8(&rest[..eol]).ok()?.trim(), 16).ok()?;
            if size == 0 {
                break;
            }
            decoded.extend_from_slice(rest.get(eol + 2..eol + 2 + size)?);
            rest = rest.get(eol + 2 + size + 2..)?;
        }
        body = decoded;
    }
    Some(Resp {
        status,
        body: String::from_utf8_lossy(&body).to_string(),
    })
}

#[derive(Clone, Copy)]
struct Client {
    port: u16,
}

impl Client {
    /// 原 JS api()：回 {status, ...json}，此处拆为 (status, json)。
    fn api(&self, path: &str) -> (u16, Value) {
        match http(self.port, "GET", path, &[], None) {
            Some(r) => (r.status, r.json()),
            None => (0, Value::Null),
        }
    }
    fn post(&self, path: &str, data: Value) -> Resp {
        http(
            self.port,
            "POST",
            path,
            &[
                ("content-type", "application/json"),
                ("x-memchain-client", "1"),
            ],
            Some(&data.to_string()),
        )
        .unwrap_or_else(|| panic!("POST {path} 应有响应"))
    }
    fn health(&self) -> Value {
        self.api("/api/health").1
    }
    fn update_status(&self) -> Value {
        self.api("/api/update/status").1
    }
    fn frontend_marker(&self) -> String {
        http(self.port, "GET", "/", &[], None)
            .expect("GET / 应有响应")
            .body
    }
}

/// 原 JS waitFor：200ms 轮询、默认 20s 超时，超时抛错。
fn wait_for<T>(desc: &str, mut f: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(v) = f() {
            return v;
        }
        assert!(Instant::now() < deadline, "等待超时：{desc}");
        sleep_ms(200);
    }
}

fn wait_version(client: Client, v: &str, code_v: Option<&str>) -> Value {
    wait_for(&format!("version {v}"), || {
        let h = client.health();
        (h["ok"] == Value::Bool(true)
            && h["version"].as_str() == Some(v)
            && code_v.is_none_or(|c| h["codeVersion"].as_str() == Some(c)))
        .then_some(h)
    })
}

fn data_intact(client: Client, tag: &str) {
    let (_, s) = client.api("/api/sessions");
    let sessions = s["sessions"].as_array().cloned().unwrap_or_default();
    let keep = sessions.iter().any(|x| x["id"] == "keep");
    let msgs = if keep {
        client.api("/api/sessions/keep/messages").1
    } else {
        Value::Null
    };
    assert!(
        keep && msgs.to_string().contains("数据保全标记-3500"),
        "数据不丢（{tag}） :: sessions={}",
        sessions.len()
    );
}

// ---------- mock 三路镜像 ----------

#[derive(Default, Clone)]
struct Mirror {
    manifest: Option<Value>,
    manifest_status: Option<u16>,
    package_buf: Option<Vec<u8>>,
    package_status: Option<u16>,
    raw_files: HashMap<String, Vec<u8>>,
}

#[derive(Default)]
struct MockState {
    mirrors: HashMap<String, Mirror>,
    manifest_counts: HashMap<String, usize>,
    package_counts: HashMap<String, usize>,
}

const MIRROR_NAMES: [&str; 3] = ["m1", "m2", "m3"];

struct Mirrors {
    state: Arc<Mutex<MockState>>,
    _mock: MockHttp,
    base: String,
}

impl Mirrors {
    fn start() -> Mirrors {
        let state = Arc::new(Mutex::new(MockState::default()));
        let handler_state = state.clone();
        let mock = MockHttp::start(move |req| {
            // 路径 /<镜像名>/<文件>，查询串忽略（原 JS 取 pathname）
            let path = req.path.split('?').next().unwrap_or("");
            let mut segs = path.split('/').filter(|s| !s.is_empty());
            let (Some(name), Some(file)) = (segs.next(), segs.next()) else {
                return HttpResponse::text(404, "{}");
            };
            let mut st = handler_state.lock().unwrap();
            if !MIRROR_NAMES.contains(&name) {
                return HttpResponse::text(404, "{}");
            }
            let mir = st.mirrors.get(name).cloned().unwrap_or_default();
            if file == "manifest.json" {
                *st.manifest_counts.entry(name.to_string()).or_insert(0) += 1;
                if let Some(status) = mir.manifest_status {
                    return HttpResponse::text(status, "err");
                }
                return match mir.manifest {
                    Some(m) => HttpResponse::json(m),
                    None => HttpResponse::text(404, "{}"),
                };
            }
            if file.starts_with("package-") {
                *st.package_counts.entry(name.to_string()).or_insert(0) += 1;
                if let Some(status) = mir.package_status {
                    return HttpResponse::text(status, "err");
                }
                return match mir.package_buf {
                    Some(buf) => HttpResponse {
                        status: 200,
                        content_type: "application/json",
                        body: buf,
                    },
                    None => HttpResponse::text(404, "{}"),
                };
            }
            if file.starts_with("file-") {
                if let Some(buf) = mir.raw_files.get(file) {
                    return HttpResponse::text(200, buf.clone());
                }
            }
            HttpResponse::text(404, "{}")
        });
        let base = mock.base.clone();
        Mirrors {
            state,
            _mock: mock,
            base,
        }
    }

    fn sources(&self) -> String {
        MIRROR_NAMES
            .iter()
            .map(|n| format!("{}/{n}/manifest.json", self.base))
            .collect::<Vec<_>>()
            .join(",")
    }

    fn set(&self, name: &str, mirror: Mirror) {
        self.state
            .lock()
            .unwrap()
            .mirrors
            .insert(name.to_string(), mirror);
    }

    fn publish(&self, p: &Pkg, names: &[&str]) {
        for n in names {
            self.set(
                n,
                Mirror {
                    manifest: Some(p.manifest.clone()),
                    package_buf: Some(p.buf.clone()),
                    ..Default::default()
                },
            );
        }
    }

    fn package_counts(&self) -> [usize; 3] {
        let st = self.state.lock().unwrap();
        MIRROR_NAMES.map(|n| st.package_counts.get(n).copied().unwrap_or(0))
    }

    fn counts_summary(&self) -> (String, String) {
        let st = self.state.lock().unwrap();
        let fmt = |m: &HashMap<String, usize>| {
            MIRROR_NAMES
                .iter()
                .map(|n| format!("{n}:{}", m.get(*n).copied().unwrap_or(0)))
                .collect::<Vec<_>>()
                .join(",")
        };
        (fmt(&st.manifest_counts), fmt(&st.package_counts))
    }
}

// ---------- 造包 ----------

struct Pkg {
    pkg: Value,
    buf: Vec<u8>,
    manifest: Value,
}

#[derive(Default)]
struct PkgOpts {
    frontend_only: bool,
    with_sidecar: bool,
    sidecar_only: bool,
    crash: bool,
    syntax: bool,
    code_version: Option<String>,
    bad_html: bool,
}

fn html(marker: &str) -> String {
    format!(
        "<!DOCTYPE html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">\
         <title>忆链</title></head><body>{marker}</body></html>"
    )
}

/// 原 JS 正则 /const VERSION = '[^']+'/ 首处替换的等价实现。
fn replace_version(src: &str, version: &str) -> String {
    let marker = "const VERSION = '";
    let start = src.find(marker).expect("sidecar 应有 VERSION 常量") + marker.len();
    let end = start + src[start..].find('\'').expect("VERSION 应有闭合引号");
    format!("{}{version}{}", &src[..start], &src[end..])
}

fn parse_version(src: &str) -> String {
    let marker = "const VERSION = '";
    let start = src.find(marker).expect("sidecar 应有 VERSION 常量") + marker.len();
    let end = start + src[start..].find('\'').expect("VERSION 应有闭合引号");
    src[start..end].to_string()
}

fn bump(v: &str, n: u32) -> String {
    let parts: Vec<u32> = v.split('.').map(|p| p.parse().unwrap()).collect();
    format!("{}.{}.{}", parts[0], parts[1], parts[2] + n)
}

/// 造包：sidecar 默认用当前源码改 VERSION（模拟真发布），
/// 可注入坏代码（原 JS makePackage 逐项对应）。
fn make_package(server_src: &str, version: &str, marker: &str, opts: &PkgOpts) -> Pkg {
    let mut files = Map::new();
    if !opts.frontend_only || opts.with_sidecar {
        let code_version = opts.code_version.as_deref().unwrap_or(version);
        let mut src = replace_version(server_src, code_version);
        if opts.crash {
            src = src.replacen(
                &format!("const VERSION = '{code_version}';"),
                &format!("const VERSION = '{code_version}';\nthrow new Error('smoke-boom');"),
                1,
            );
        }
        if opts.syntax {
            src.push_str("\nconst broken = ;\n");
        }
        let buf = src.into_bytes();
        files.insert(
            "sidecar/server.mjs".to_string(),
            json!({ "content": b64(&buf), "encoding": "base64", "sha256": sha256_hex(&buf) }),
        );
    }
    if !opts.sidecar_only {
        let buf = if opts.bad_html {
            "<html><body>truncated".to_string()
        } else {
            html(marker)
        }
        .into_bytes();
        files.insert(
            "frontend-dist/index.html".to_string(),
            json!({ "content": b64(&buf), "encoding": "base64", "sha256": sha256_hex(&buf) }),
        );
    }
    let pkg = json!({ "version": version, "files": files });
    let buf = pkg.to_string().into_bytes();
    let manifest = json!({
        "version": version,
        "packageUrl": format!("package-{version}.json"),
        "sha256": sha256_hex(&buf),
        "notes": format!("test {version}"),
    });
    Pkg { pkg, buf, manifest }
}

// ---------- 沙盒 sidecar + 壳看门狗 ----------

struct SpawnCfg {
    app: PathBuf,
    data: PathBuf,
    ws: PathBuf,
    port: u16,
    sources: String,
}

struct Supervisor {
    stopping: Arc<AtomicBool>,
    pid: Arc<AtomicU32>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl Supervisor {
    /// MEMCHAIN_SUPERVISED=1 模拟壳看门狗：exit 75 自动拉起
    /// （200ms 后，原 JS 同口径），restarts 全局计数。
    fn start(cfg: Arc<SpawnCfg>, restarts: Arc<AtomicUsize>) -> Supervisor {
        let stopping = Arc::new(AtomicBool::new(false));
        let pid = Arc::new(AtomicU32::new(0));
        let (stop_flag, pid_slot) = (stopping.clone(), pid.clone());
        let handle = std::thread::spawn(move || loop {
            let mut cmd = Command::new("node");
            cmd.arg(cfg.app.join("sidecar/server.mjs"))
                .current_dir(&cfg.app)
                // 环境隔离：不继承宿主 MEMCHAIN_*，只留必需项
                .env_clear()
                .env("MEMCHAIN_PORT", cfg.port.to_string())
                .env("MEMCHAIN_DATA_DIR", &cfg.data)
                .env("MEMCHAIN_WORKSPACE", &cfg.ws)
                .env("MEMCHAIN_SUPERVISED", "1")
                .env("MEMCHAIN_CORE_BIN", env!("CARGO_BIN_EXE_memchain-core"))
                .env("MEMCHAIN_UPDATE_POLL_MS", "250")
                .env("MEMCHAIN_UPDATE_RETRY_BASE_MS", "1500")
                .env("MEMCHAIN_UPDATE_SOURCES", &cfg.sources)
                .stdout(Stdio::null())
                .stderr(if std::env::var_os("MC_DEBUG").is_some() {
                    Stdio::inherit()
                } else {
                    Stdio::null()
                });
            for k in [
                "PATH",
                "HOME",
                "TMPDIR",
                "TEMP",
                "TMP",
                "SystemRoot",
                "USERPROFILE",
            ] {
                if let Ok(v) = std::env::var(k) {
                    cmd.env(k, v);
                }
            }
            let mut child = cmd.spawn().expect("起沙盒 sidecar 子进程");
            pid_slot.store(child.id(), Ordering::SeqCst);
            let code = child.wait().ok().and_then(|s| s.code());
            if stop_flag.load(Ordering::SeqCst) || code != Some(75) {
                break;
            }
            restarts.fetch_add(1, Ordering::SeqCst);
            sleep_ms(200);
            if stop_flag.load(Ordering::SeqCst) {
                break;
            }
        });
        Supervisor {
            stopping,
            pid,
            handle: Some(handle),
        }
    }

    /// 原 JS stopping=true; srv.kill()：先置停止旗再杀当前
    /// 进程，看门狗线程见旗退出、不再拉起。
    fn stop(&mut self) {
        if self.handle.is_none() {
            return; // 已停过（显式 stop 后 Drop 再进来）
        }
        self.stopping.store(true, Ordering::SeqCst);
        let pid = self.pid.load(Ordering::SeqCst);
        if pid != 0 {
            #[cfg(unix)]
            {
                let _ = Command::new("kill").arg(pid.to_string()).status();
            }
            #[cfg(not(unix))]
            {
                let _ = Command::new("taskkill")
                    .args(["/PID", &pid.to_string(), "/F"])
                    .status();
            }
        }
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

impl Drop for Supervisor {
    fn drop(&mut self) {
        self.stop();
    }
}

#[test]
fn update_chain() {
    if !node_available() {
        eprintln!("跳过 update_chain：未找到 node");
        return;
    }
    let root = repo_root();
    // 沙盒三目录同原 JS APP/DATA/WS 布局，唯一临时目录隔离
    let sandbox = TempDir::new("update-chain");
    let (app, data, ws) = (
        sandbox.join("app"),
        sandbox.join("data"),
        sandbox.join("ws"),
    );
    std::fs::create_dir_all(app.join("sidecar")).unwrap();
    std::fs::create_dir_all(app.join("frontend-dist/assets")).unwrap();
    std::fs::create_dir_all(&ws).unwrap();
    std::fs::copy(
        root.join("sidecar/server.mjs"),
        app.join("sidecar/server.mjs"),
    )
    .unwrap();
    let server_src = std::fs::read_to_string(app.join("sidecar/server.mjs")).unwrap();
    let v0 = parse_version(&server_src);
    std::fs::write(app.join("frontend-dist/index.html"), html("MARKER-V0")).unwrap();
    std::fs::write(app.join("frontend-dist/assets/app.js"), "console.log(1)").unwrap();

    let mirrors = Mirrors::start();
    let port = free_port();
    let client = Client { port };
    let cfg = Arc::new(SpawnCfg {
        app: app.clone(),
        data: data.clone(),
        ws,
        port,
        sources: mirrors.sources(),
    });
    let restarts = Arc::new(AtomicUsize::new(0));
    let pkg = |version: &str, marker: &str| {
        make_package(&server_src, version, marker, &PkgOpts::default())
    };

    // 初始：镜像只有当前版，不更新；先种数据
    mirrors.publish(&pkg(&v0, "MARKER-V0"), &MIRROR_NAMES);
    let mut srv = Supervisor::start(cfg.clone(), restarts.clone());
    let h0 = wait_version(client, &v0, Some(&v0));
    assert!(
        h0["ok"] == Value::Bool(true) && h0["version"].as_str() == Some(v0.as_str()),
        "沙盒启动版本正确 :: {{\"v\":{},\"code\":{}}}",
        h0["version"],
        h0["codeVersion"]
    );
    client.post(
        "/api/sessions",
        json!({ "id": "keep", "title": "保全对话" }),
    );
    client.post(
        "/api/sessions/keep/messages",
        json!({ "role": "user", "text": "数据保全标记-3500，更新多少轮都不能丢。" }),
    );
    data_intact(client, "初始");

    // 1) 镜像择新：m1 故障、m2 旧 manifest（当前版）、m3 新版 → 必须装上新版
    let v1 = bump(&v0, 1);
    mirrors.set(
        "m1",
        Mirror {
            manifest_status: Some(500),
            ..Default::default()
        },
    );
    mirrors.publish(&pkg(&v0, "MARKER-V0"), &["m2"]); // m2 镜像缓存旧版
    mirrors.publish(&pkg(&v1, "MARKER-V1"), &["m3"]); // m3 已同步新版
    wait_version(client, &v1, Some(&v1));
    // 原 JS 此处 check(true) 记录 waitVersion 已达成
    assert_eq!(
        client.health()["version"].as_str(),
        Some(v1.as_str()),
        "旧镜像不挡新版（m1 故障+m2 旧+m3 新） :: version={v1}"
    );
    assert!(
        client.frontend_marker().contains("MARKER-V1"),
        "界面已热更新"
    );
    let st1 = client.update_status();
    assert!(
        st1["pending"].is_null()
            && st1["event"]["type"] == "updated"
            && st1["event"]["confirmed"] == Value::Bool(true)
            && st1["current"].as_str() == Some(v1.as_str()),
        "重启后版本确认（pending 清除+confirmed 事件） :: {{\"pending\":{},\"event\":{}}}",
        st1["pending"],
        st1["event"]
    );
    data_intact(client, "第1轮更新后");

    // 2) 已是最新不重复下载包
    let pkg_count_after_v1 = mirrors.package_counts();
    sleep_ms(900);
    assert_eq!(
        mirrors.package_counts(),
        pkg_count_after_v1,
        "无新版不重复下载包 :: {:?}",
        mirrors.package_counts()
    );

    // 3) 坏包 sha：manifest 指向好包 sha，三路都给坏内容 → 拒绝+退避去重
    let v2 = bump(&v0, 2);
    let good_v2 = pkg(&v2, "MARKER-V2");
    let mut bad_buf = good_v2.buf.clone();
    bad_buf[200] ^= 0xff; // 内容被篡改，sha 必不符
    for n in MIRROR_NAMES {
        mirrors.set(
            n,
            Mirror {
                manifest: Some(good_v2.manifest.clone()),
                package_buf: Some(bad_buf.clone()),
                ..Default::default()
            },
        );
    }
    wait_for("坏包 memo", || {
        (client.update_status()["failed"]["version"].as_str() == Some(v2.as_str())).then_some(())
    });
    assert!(
        client.health()["version"].as_str() == Some(v1.as_str())
            && client.frontend_marker().contains("MARKER-V1"),
        "包 sha 不符拒绝、保持旧版"
    );
    let pkg_count_bad = mirrors.package_counts();
    let ev_at = client.update_status()["event"]["at"].clone();
    sleep_ms(900); // 多个轮询周期内不应再下载（退避 1.5s 起）
    assert_eq!(
        mirrors.package_counts(),
        pkg_count_bad,
        "坏版本退避去重（不重复下载） :: {:?}",
        mirrors.package_counts()
    );
    assert_eq!(
        client.update_status()["event"]["at"],
        ev_at,
        "同一失败事件去重（不重复弹）"
    );
    data_intact(client, "坏包拒绝后");

    // 4) 原地修包（同版本、sha 变）→ memo 不挡，立即装上
    mirrors.publish(&good_v2, &MIRROR_NAMES);
    wait_version(client, &v2, Some(&v2));
    assert!(
        client.frontend_marker().contains("MARKER-V2"),
        "原地修包后自动装上"
    );
    data_intact(client, "第2轮更新后");

    // 5) 坏包三连拒：冒烟崩溃 / 语法错误 / 代码版本不一致（同版本换 sha 逐个试）
    let v3 = bump(&v0, 3);
    for (name, opts) in [
        (
            "冒烟崩溃",
            PkgOpts {
                crash: true,
                ..Default::default()
            },
        ),
        (
            "语法错误",
            PkgOpts {
                syntax: true,
                ..Default::default()
            },
        ),
        (
            "代码版本不一致",
            PkgOpts {
                code_version: Some(v2.clone()),
                ..Default::default()
            },
        ),
        (
            "界面文件不完整",
            PkgOpts {
                bad_html: true,
                ..Default::default()
            },
        ),
    ] {
        let p = make_package(&server_src, &v3, "MARKER-V3", &opts);
        let want_sha = p.manifest["sha256"].as_str().unwrap().to_string();
        mirrors.publish(&p, &MIRROR_NAMES);
        wait_for(&format!("{name} memo"), || {
            let f = &client.update_status()["failed"];
            (f["version"].as_str() == Some(v3.as_str())
                && f["sha256"].as_str() == Some(want_sha.as_str()))
            .then_some(())
        });
        let h = client.health();
        assert!(
            h["version"].as_str() == Some(v2.as_str())
                && h["codeVersion"].as_str() == Some(v2.as_str())
                && client.frontend_marker().contains("MARKER-V2"),
            "坏包拒绝：{name} :: version={}",
            h["version"]
        );
    }
    data_intact(client, "坏包三连拒后");

    // 6) 纯界面更新：不重启、版本前进、codeVersion 如实不变
    let restarts_before = restarts.load(Ordering::SeqCst);
    mirrors.publish(
        &make_package(
            &server_src,
            &v3,
            "MARKER-V3",
            &PkgOpts {
                frontend_only: true,
                ..Default::default()
            },
        ),
        &MIRROR_NAMES,
    );
    wait_version(client, &v3, Some(&v2));
    assert!(
        restarts.load(Ordering::SeqCst) == restarts_before
            && client.frontend_marker().contains("MARKER-V3"),
        "纯界面热更新不需重启 :: restarts={}",
        restarts.load(Ordering::SeqCst)
    );
    data_intact(client, "纯界面更新后");

    // 7) 多轮连续更新 V4→V5，数据始终在
    let (v4, v5) = (bump(&v0, 4), bump(&v0, 5));
    mirrors.publish(&pkg(&v4, "MARKER-V4"), &MIRROR_NAMES);
    wait_version(client, &v4, Some(&v4));
    mirrors.publish(&pkg(&v5, "MARKER-V5"), &MIRROR_NAMES);
    wait_version(client, &v5, Some(&v5));
    assert!(
        client.frontend_marker().contains("MARKER-V5"),
        "多轮更新到 {v5}"
    );
    data_intact(client, "多轮更新后");

    // 8) 回滚：回 V4、钉住 V5 不自动装回、二次回滚拒绝
    let rb = client.post("/api/update/rollback", json!({}));
    assert!(
        rb.ok() && rb.json()["version"].as_str() == Some(v4.as_str()),
        "回滚接口成功 :: {}",
        &rb.body[..rb.body.len().min(140)]
    );
    wait_version(client, &v4, Some(&v4));
    assert!(
        client.frontend_marker().contains("MARKER-V4"),
        "回滚后界面与代码都是旧版"
    );
    sleep_ms(900);
    assert_eq!(
        client.health()["version"].as_str(),
        Some(v4.as_str()),
        "回滚钉版：自动轮不装回 {v5}"
    );
    let rb2 = client.post("/api/update/rollback", json!({}));
    assert_eq!(
        rb2.status,
        400,
        "二次回滚拒绝（备份已作废） :: {}",
        &rb2.body[..rb2.body.len().min(120)]
    );
    assert_eq!(
        client.update_status()["ignoreVersion"].as_str(),
        Some(v5.as_str()),
        "二次回滚后钉版不被改低"
    );
    data_intact(client, "回滚后");

    // 9) 手动更新解除钉版，装回 V5
    let manual = client.post("/api/update/apply", json!({ "fromUrl": true }));
    assert!(
        manual.ok() && manual.json()["version"].as_str() == Some(v5.as_str()),
        "手动更新装回 {v5} :: {}",
        &manual.body[..manual.body.len().min(140)]
    );
    wait_version(client, &v5, Some(&v5));
    data_intact(client, "手动装回后");

    // 10) journal 中断恢复：伪造更新到 V6 中途崩溃（文件已半替换），重启应回滚并钉住 V6
    let v6 = bump(&v0, 6);
    mirrors.publish(&pkg(&v6, "MARKER-V6"), &MIRROR_NAMES);
    srv.stop();
    sleep_ms(500);
    let backup_dir = data.join("backup-journal-test");
    std::fs::create_dir_all(backup_dir.join("frontend-dist")).unwrap();
    std::fs::create_dir_all(backup_dir.join("sidecar")).unwrap();
    std::fs::copy(
        app.join("frontend-dist/index.html"),
        backup_dir.join("frontend-dist/index.html"),
    )
    .unwrap();
    std::fs::copy(
        app.join("sidecar/server.mjs"),
        backup_dir.join("sidecar/server.mjs"),
    )
    .unwrap();
    let meta: Vec<Value> = ["frontend-dist/index.html", "sidecar/server.mjs"]
        .iter()
        .map(|rel| {
            json!({
                "rel": rel,
                "existed": true,
                "sha256": sha256_hex(&std::fs::read(backup_dir.join(rel)).unwrap()),
            })
        })
        .collect();
    std::fs::write(
        app.join("frontend-dist/index.html"),
        html("MARKER-HALF-BROKEN"),
    )
    .unwrap();
    std::fs::write(
        data.join("update-journal.json"),
        json!({
            "version": v6,
            "prevVersion": v5,
            "backupDir": backup_dir.to_string_lossy(),
            "files": ["frontend-dist/index.html", "sidecar/server.mjs"],
            "meta": meta,
            "at": now_ms(),
        })
        .to_string(),
    )
    .unwrap();
    srv = Supervisor::start(cfg.clone(), restarts.clone());
    wait_version(client, &v5, Some(&v5));
    assert!(
        client.frontend_marker().contains("MARKER-V5")
            && !data.join("update-journal.json").exists(),
        "journal 中断恢复回滚半替换文件"
    );
    sleep_ms(900);
    assert!(
        client.health()["version"].as_str() == Some(v5.as_str())
            && client.update_status()["ignoreVersion"].as_str() == Some(v6.as_str()),
        "中断版本已钉住、不自动重装"
    );
    data_intact(client, "journal 恢复后");
    let manual6 = client.post("/api/update/apply", json!({ "fromUrl": true }));
    assert!(
        manual6.ok() && manual6.json()["version"].as_str() == Some(v6.as_str()),
        "手动更新可装中断版本 {v6} :: {}",
        manual6.body
    );
    wait_version(client, &v6, Some(&v6));
    data_intact(client, &format!("装上 {v6} 后"));

    // 11) 并发去重：两个手动更新同时打，只有一个成功
    let v7 = bump(&v0, 7);
    let pkg7 = pkg(&v7, "MARKER-V7").pkg;
    let barrier = Arc::new(Barrier::new(2));
    let handles: Vec<_> = (0..2)
        .map(|_| {
            let (barrier, pkg7) = (barrier.clone(), pkg7.clone());
            std::thread::spawn(move || {
                barrier.wait();
                client.post("/api/update/apply", pkg7).status
            })
        })
        .collect();
    let mut codes: Vec<u16> = handles.into_iter().map(|h| h.join().unwrap()).collect();
    codes.sort_unstable();
    assert_eq!(
        codes,
        [200, 409],
        "并发更新去重（一成一忙） :: codes={codes:?}"
    );
    wait_version(client, &v7, Some(&v7));
    data_intact(client, "并发更新后");

    // 12) 直接包坏形态逐个拒绝
    let v8 = bump(&v0, 8);
    let downgrade = client.post("/api/update/apply", pkg(&v6, "MARKER-V6").pkg);
    assert!(
        downgrade.status == 400
            && downgrade.json()["hint"]
                .as_str()
                .unwrap_or("")
                .contains("不降级"),
        "降级包拒绝 :: {}",
        downgrade.json()["hint"]
    );
    let mut unknown = pkg(&v8, "MARKER-V8").pkg;
    unknown["files"]["evil.exe"] =
        json!({ "content": "eA==", "encoding": "base64", "sha256": sha256_hex(b"x") });
    let unknown_r = client.post("/api/update/apply", unknown);
    assert_eq!(
        unknown_r.status,
        400,
        "未知文件拒绝 :: {}",
        unknown_r.json()["hint"]
    );
    let mut bad_sha = pkg(&v8, "MARKER-V8").pkg;
    bad_sha["files"]["frontend-dist/index.html"]["sha256"] = json!("0".repeat(64));
    let bad_sha_r = client.post("/api/update/apply", bad_sha);
    assert_eq!(
        bad_sha_r.status,
        400,
        "逐文件 sha 不符拒绝 :: {}",
        bad_sha_r.json()["hint"]
    );
    let empty_r = client.post("/api/update/apply", json!({ "version": v8, "files": {} }));
    assert_eq!(
        empty_r.status,
        400,
        "空包拒绝 :: {}",
        empty_r.json()["hint"]
    );
    assert_eq!(
        client.health()["version"].as_str(),
        Some(v7.as_str()),
        "坏形态拒绝后版本不变"
    );
    data_intact(client, "全部结束后");

    // 13) 镜像全挂：检查更新如实报错、版本不动；恢复后 hasUpdate=false
    for n in MIRROR_NAMES {
        mirrors.set(
            n,
            Mirror {
                manifest_status: Some(500),
                ..Default::default()
            },
        );
    }
    let chk_down = client.api("/api/update/check").1;
    assert!(
        chk_down["hint"].as_str().is_some_and(|h| !h.is_empty()) && chk_down["latest"].is_null(),
        "镜像全挂检查如实报错 :: {}",
        chk_down["hint"]
    );
    mirrors.publish(&pkg(&v7, "MARKER-V7"), &MIRROR_NAMES);
    let chk_ok = client.api("/api/update/check").1;
    assert!(
        chk_ok["latest"].as_str() == Some(v7.as_str()) && chk_ok["hasUpdate"] == Value::Bool(false),
        "镜像恢复后检查正常且无更新 :: {{\"latest\":{},\"hasUpdate\":{}}}",
        chk_ok["latest"],
        chk_ok["hasUpdate"]
    );

    // 14) 旧格式 manifest（逐文件 url+sha）仍可更新
    {
        let fe_buf = html("MARKER-V8").into_bytes();
        let sc_buf = replace_version(&server_src, &v8).into_bytes();
        mirrors.set(
            "m1",
            Mirror {
                manifest: Some(json!({
                    "version": v8,
                    "notes": "old-format",
                    "files": {
                        "frontend-dist/index.html": {
                            "url": "file-frontend.html",
                            "sha256": sha256_hex(&fe_buf),
                        },
                        "sidecar/server.mjs": {
                            "url": "file-server.mjs",
                            "sha256": sha256_hex(&sc_buf),
                        },
                    },
                })),
                raw_files: HashMap::from([
                    ("file-frontend.html".to_string(), fe_buf),
                    ("file-server.mjs".to_string(), sc_buf),
                ]),
                ..Default::default()
            },
        );
        mirrors.set(
            "m2",
            Mirror {
                manifest: Some(pkg(&v7, "MARKER-V7").manifest),
                ..Default::default()
            },
        );
        mirrors.set(
            "m3",
            Mirror {
                manifest_status: Some(500),
                ..Default::default()
            },
        );
    }
    wait_version(client, &v8, Some(&v8));
    assert!(
        client.frontend_marker().contains("MARKER-V8"),
        "旧格式 manifest 更新成功"
    );
    data_intact(client, "旧格式更新后");

    // 15) m1 manifest 缺 sha（坏镜像跳过）、m2 包内版本不一致（换下一路）、m3 好包
    let v9 = bump(&v0, 9);
    {
        let inner_mismatch = pkg(&v8, "MARKER-V8"); // 包内版本 V8
        mirrors.set(
            "m1",
            Mirror {
                // 缺 sha256
                manifest: Some(json!({
                    "version": v9,
                    "packageUrl": format!("package-{v9}.json"),
                })),
                ..Default::default()
            },
        );
        mirrors.set(
            "m2",
            Mirror {
                manifest: Some(json!({
                    "version": v9,
                    "packageUrl": format!("package-{v9}.json"),
                    "sha256": sha256_hex(&inner_mismatch.buf),
                })),
                package_buf: Some(inner_mismatch.buf),
                ..Default::default()
            },
        );
        mirrors.publish(&pkg(&v9, "MARKER-V9"), &["m3"]);
    }
    wait_version(client, &v9, Some(&v9));
    assert!(
        client.frontend_marker().contains("MARKER-V9"),
        "坏 manifest/包内版本不一致自动换镜像"
    );
    data_intact(client, "换镜像更新后");

    // 16) 备份轮转：多轮更新后备份目录不无限堆积
    let backups: Vec<String> = std::fs::read_dir(&data)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.starts_with("backup-"))
        .collect();
    assert!(
        backups.len() <= 4,
        "备份轮转只留最近几份 :: backups={} {}",
        backups.len(),
        backups.join(",")
    );

    srv.stop();
    let (manifest_req, package_req) = mirrors.counts_summary();
    eprintln!(
        "update-chain: 50 项断言全过 (restarts={}, manifestReq={{{manifest_req}}}, packageReq={{{package_req}}})",
        restarts.load(Ordering::SeqCst)
    );
}
