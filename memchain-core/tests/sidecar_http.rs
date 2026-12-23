//! sidecar HTTP 薄层回归（由 tests/react-default-route.mjs、
//! tests/rust-memory-engine.mjs、tests/stale-cleanup.mjs 等价
//! 迁移）：这批断言的对象就是 Node sidecar 本身（静态托管/
//! 重定向/穿越拒绝、core 缺失 503 不降级 JS、残留进程占端口
//! 时 health pid 自清理），无法直调 core op 替代，故 Rust 测试
//! 真起 sidecar 子进程、走真 HTTP 断言，断言逐项与原 JS 一致。
//! 差异仅三处（更 hermetic）：端口动态分配（原 stale-cleanup
//! 写死 17890，改空闲端口，逻辑不变）、health.core 用本次
//! cargo 构建的 core 二进制（原 JS 靠 target/release 旧产物）、
//! 关更新定时器（MEMCHAIN_DISABLE_UPDATE=1，断言面不变）。
//! 无 node 的机器上跳过并打印原因（sidecar 本体是 Node 程序）。

mod common;

use common::TempDir;
use serde_json::Value;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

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

struct Resp {
    status: u16,
    headers: Vec<(String, String)>,
    body: String,
}

impl Resp {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }
}

/// 最小 HTTP/1.1 客户端：Connection: close 读到 EOF，
/// 支持 content-length 与 chunked 两种响应体。
fn http(
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
) -> Option<Resp> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).ok()?;
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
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
    let text = String::from_utf8_lossy(&raw).to_string();
    let (head, body) = text.split_once("\r\n\r\n")?;
    let mut body = body.to_string();
    let mut lines = head.lines();
    let status: u16 = lines.next()?.split_whitespace().nth(1)?.parse().ok()?;
    let headers: Vec<(String, String)> = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
        .collect();
    if headers
        .iter()
        .any(|(k, v)| k == "transfer-encoding" && v.contains("chunked"))
    {
        let mut decoded = String::new();
        let mut rest = body.as_str();
        loop {
            let (size_line, after) = rest.split_once("\r\n")?;
            let size = usize::from_str_radix(size_line.trim(), 16).ok()?;
            if size == 0 {
                break;
            }
            decoded.push_str(after.get(..size)?);
            rest = after.get(size + 2..)?;
        }
        body = decoded;
    }
    Some(Resp {
        status,
        headers,
        body,
    })
}

fn percent_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

struct Sidecar {
    child: Child,
    port: u16,
}

impl Sidecar {
    fn start(cwd: &Path, script: &Path, port: u16, envs: &[(&str, String)]) -> Sidecar {
        let mut cmd = Command::new("node");
        cmd.arg(script)
            .current_dir(cwd)
            .env("MEMCHAIN_PORT", port.to_string())
            .env("MEMCHAIN_DISABLE_UPDATE", "1")
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        for (k, v) in envs {
            cmd.env(k, v);
        }
        let child = cmd.spawn().expect("起 sidecar 子进程");
        Sidecar { child, port }
    }

    fn health(&self) -> Option<Value> {
        let resp = http(self.port, "GET", "/api/health", &[], None)?;
        if resp.status != 200 {
            return None;
        }
        let v = resp.json();
        if v["ok"] == Value::Bool(true) {
            Some(v)
        } else {
            None
        }
    }

    fn wait_health(&self) -> Value {
        for _ in 0..60 {
            if let Some(h) = self.health() {
                return h;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        panic!("sidecar health 6 秒内未就绪（端口 {}）", self.port);
    }

    fn get(&self, path: &str) -> Resp {
        http(self.port, "GET", path, &[], None).expect("GET 请求应有响应")
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// React 切默认路由回归：/ 与 /index.html 发 frontend-dist，
/// /assets/* 资产、/react/ 重定向兼容、穿越拒绝、dist 缺失
/// 人话 503 不白屏。隔离沙盒拷贝 sidecar + 造 frontend-dist
/// 夹具（无单文件 frontend/index.html）。
#[test]
fn react_default_route() {
    if !node_available() {
        eprintln!("跳过 react_default_route：未找到 node");
        return;
    }
    let root = repo_root();
    for with_dist in [true, false] {
        let app = TempDir::new(if with_dist {
            "react-default"
        } else {
            "react-nodist"
        });
        std::fs::create_dir_all(app.join("sidecar")).unwrap();
        std::fs::copy(
            root.join("sidecar/server.mjs"),
            app.join("sidecar/server.mjs"),
        )
        .unwrap();
        if with_dist {
            std::fs::create_dir_all(app.join("frontend-dist/assets")).unwrap();
            std::fs::write(
                app.join("frontend-dist/index.html"),
                "<!doctype html><html><head><script type=\"module\" src=\"./assets/app.js\"></script>\
                 <link rel=\"stylesheet\" href=\"./assets/app.css\"></head><body>REACT-DEFAULT</body></html>",
            )
            .unwrap();
            std::fs::write(
                app.join("frontend-dist/assets/app.js"),
                "console.log(\"react\")",
            )
            .unwrap();
            std::fs::write(app.join("frontend-dist/assets/app.css"), "body{color:#111}").unwrap();
        }
        let side = Sidecar::start(
            app.path(),
            &app.join("sidecar/server.mjs"),
            free_port(),
            &[
                ("MEMCHAIN_DATA_DIR", app.str_path("data")),
                ("MEMCHAIN_WORKSPACE", app.str_path("ws")),
                (
                    "MEMCHAIN_CORE_BIN",
                    "/nonexistent/memchain-core".to_string(),
                ),
            ],
        );
        side.wait_health();
        if with_dist {
            let r = side.get("/");
            assert_eq!(r.status, 200);
            assert!(r.body.contains("REACT-DEFAULT"), "{}", r.body);
            assert!(
                r.header("content-type").unwrap_or("").contains("text/html"),
                "{:?}",
                r.headers
            );
            let r = side.get("/index.html");
            assert_eq!(r.status, 200);
            assert!(r.body.contains("REACT-DEFAULT"));
            let r = side.get("/assets/app.js");
            assert_eq!(r.status, 200);
            assert!(r
                .header("content-type")
                .unwrap_or("")
                .contains("javascript"));
            assert!(r.body.contains("react"));
            let r = side.get("/assets/app.css");
            assert_eq!(r.status, 200);
            assert!(r.header("content-type").unwrap_or("").contains("text/css"));
            let r = side.get("/react/");
            assert_eq!(r.status, 302);
            assert_eq!(r.header("location"), Some("/"));
            let r = side.get("/react/assets/app.js");
            assert_eq!(r.status, 302);
            assert_eq!(r.header("location"), Some("/assets/app.js"));
            let r = side.get("/assets/%2e%2e%2fsidecar%2fserver.mjs");
            assert_eq!(r.status, 403, "资产路径穿越应拒绝");
            let r = side.get("/assets/nope.js");
            assert_eq!(r.status, 404);
            assert!(r.body.contains("不存在"), "{}", r.body);
        } else {
            let r = side.get("/");
            assert_eq!(r.status, 503);
            assert!(r.body.contains("界面文件还没就绪"), "{}", r.body);
            assert!(r.body.contains("数据没有丢"), "{}", r.body);
        }
    }
}

/// sidecar 专属冒烟：health.core 回报 + core 缺失时检索/提炼
/// 503 core_outdated 不降级 JS。记忆引擎业务断言在
/// memory_engine_wiring.rs。
#[test]
fn core_missing_no_js_fallback() {
    if !node_available() {
        eprintln!("跳过 core_missing_no_js_fallback：未找到 node");
        return;
    }
    let root = repo_root();
    let script = root.join("sidecar/server.mjs");

    // core 在场（本次 cargo 构建的二进制）：health.core 为 true
    let dir = TempDir::new("rust-engine");
    let side = Sidecar::start(
        &root,
        &script,
        free_port(),
        &[
            ("MEMCHAIN_DATA_DIR", dir.str_path("data")),
            ("MEMCHAIN_WORKSPACE", dir.str_path("ws")),
            (
                "MEMCHAIN_CORE_BIN",
                env!("CARGO_BIN_EXE_memchain-core").to_string(),
            ),
        ],
    );
    let health = side.wait_health();
    assert_eq!(health["core"], Value::Bool(true), "{health}");
    drop(side);

    // core 缺失：检索/提炼 503 core_outdated，不降级 JS
    let dir = TempDir::new("rust-engine-nocore");
    let side = Sidecar::start(
        &root,
        &script,
        free_port(),
        &[
            ("MEMCHAIN_DATA_DIR", dir.str_path("data")),
            ("MEMCHAIN_WORKSPACE", dir.str_path("ws")),
            (
                "MEMCHAIN_CORE_BIN",
                "/nonexistent/memchain-core".to_string(),
            ),
        ],
    );
    side.wait_health();
    let q = percent_encode("青岚计划的经费额度");
    let r = side.get(&format!("/api/memory/search?q={q}"));
    assert_eq!(r.status, 503);
    let body = r.json();
    assert_eq!(body["reason"], "core_outdated", "{body}");
    assert!(
        body["hint"].as_str().unwrap_or("").contains("安装最新版"),
        "{body}"
    );
    let r = http(
        side.port,
        "POST",
        "/api/memory/extract",
        &[
            ("content-type", "application/json"),
            ("x-memchain-client", "1"),
        ],
        Some("{\"sessionId\":\"main\"}"),
    )
    .expect("POST 应有响应");
    assert_eq!(r.status, 503);
    assert_eq!(r.json()["reason"], "core_outdated");
}

/// 模拟 Avery 实机：旧 sidecar 残留占端口 -> 探 health 拿 pid
/// -> 自动结束 -> 新 sidecar 正常启动（端口动态分配，逻辑同
/// 原写死 17890 的 JS 测试）。
#[test]
fn stale_sidecar_cleanup() {
    if !node_available() {
        eprintln!("跳过 stale_sidecar_cleanup：未找到 node");
        return;
    }
    let root = repo_root();
    let script = root.join("sidecar/server.mjs");
    // 期望版本读根 package.json，升版不用再改测试
    let expected_version = std::fs::read_to_string(root.join("package.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v["version"].as_str().map(|s| s.to_string()))
        .expect("根 package.json 应有 version");
    let data = TempDir::new("stale");
    let port = free_port();
    let envs = |instance: &str| -> Vec<(&str, String)> {
        vec![
            ("MEMCHAIN_DATA_DIR", data.str_path(instance)),
            ("MEMCHAIN_WORKSPACE", data.str_path("ws")),
            ("MEMCHAIN_INSTANCE", instance.to_string()),
            ("MEMCHAIN_SUPERVISED", "1".to_string()),
        ]
    };

    // 1. 旧残留占端口
    let mut old = Sidecar::start(&root, &script, port, &envs("mc-old-stale"));
    let h1 = old.wait_health();
    assert_eq!(h1["app"], "memchain");
    assert_eq!(h1["instance"], "mc-old-stale");
    assert_eq!(h1["pid"].as_u64(), Some(old.child.id() as u64));

    // 2. 新 sidecar 直接起会 exit 4（复现故障）
    let mut blocked = Sidecar::start(&root, &script, port, &envs("mc-new-shell"));
    let mut blocked_code = None;
    for _ in 0..100 {
        if let Some(status) = blocked.child.try_wait().unwrap() {
            blocked_code = status.code();
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(blocked_code, Some(4), "新 sidecar 应被残留挡住 exit 4");
    drop(blocked);

    // 3. 壳自清理逻辑：health app=memchain 且 instance 不是本次
    //    -> 按 health 回报的 pid 结束残留
    let h2 = old.health().expect("残留 health 应可达");
    assert_eq!(h2["app"], "memchain");
    assert_ne!(h2["instance"], "mc-new-shell");
    let pid = h2["pid"].as_u64().expect("health 应回报 pid");
    assert_ne!(pid, std::process::id() as u64);
    #[cfg(unix)]
    {
        let status = Command::new("kill")
            .arg(pid.to_string())
            .status()
            .expect("kill 残留进程");
        assert!(status.success());
    }
    #[cfg(not(unix))]
    {
        let _ = old.child.kill();
    }
    let _ = old.child.wait();
    drop(old);
    // 端口释放：health 不再可达
    let mut released = false;
    for _ in 0..40 {
        if http(port, "GET", "/api/health", &[], None).is_none() {
            released = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert!(released, "残留已清理端口应释放");

    // 4. 清理后新 sidecar 正常启动
    let new_side = Sidecar::start(&root, &script, port, &envs("mc-new-shell"));
    let mut h3 = None;
    for _ in 0..40 {
        if let Some(h) = new_side.health() {
            if h["instance"] == "mc-new-shell" {
                h3 = Some(h);
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(250));
    }
    let h3 = h3.expect("新版 sidecar 应启动就绪");
    assert_eq!(h3["version"].as_str(), Some(expected_version.as_str()));
}
