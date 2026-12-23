//! 集成测试共享 harness：起 memchain-core 二进制、走 stdin/stdout
//! 一行 JSON 请求 / 一行 JSON 响应协议（与 sidecar 长驻通道同口径），
//! 外加本地 mock HTTP 服务与 ustar/gzip 造包工具。
//!
//! 这些测试由 tests/*.mjs 等价迁移而来：原 JS 经 sidecar HTTP 或
//! 直调 core op 断言的业务逻辑全部在 Rust core，sidecar 只做
//! 路由转发/静态托管/进程监管（该层由 sidecar_http /
//! full_check 等 Rust 测试真起 sidecar 覆盖）。迁移后 cargo test 即可跑，不再
//! 需要先起隔离 sidecar、占固定端口。

#![allow(dead_code)]

pub mod cdp;

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

static COUNTER: AtomicU64 = AtomicU64::new(0);

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 唯一临时目录，Drop 时清理（测试隔离数据目录）。
pub struct TempDir(pub PathBuf);

impl TempDir {
    pub fn new(tag: &str) -> Self {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "memchain-it-{}-{tag}-{n}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        TempDir(dir)
    }
    pub fn path(&self) -> &Path {
        &self.0
    }
    pub fn join(&self, rel: &str) -> PathBuf {
        self.0.join(rel)
    }
    pub fn str_path(&self, rel: &str) -> String {
        self.join(rel).to_string_lossy().to_string()
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// 请求上下文口径：原 JS 直调 core 的只带 dbPath；经 sidecar 的
/// 带 sidecar coreData 附的整套上下文（dbPath/credPath/dataDir/
/// appRoot/workspace/codeVersion/nodePath/tzOffsetMin）。
#[derive(Clone, Copy, PartialEq)]
pub enum Ctx {
    DbOnly,
    Sidecar,
}

/// 一次 op 调用的归一化响应：路由 op 的 {httpStatus, body} 包装
/// 剥壳为 (status, body)，与 sidecar 回 HTTP 的口径一致；数据 op
/// 直接回响应体，status 取 ok?200:status 字段。
pub struct Resp {
    pub status: i64,
    pub body: Value,
    /// 流式事件行（chat.send 的 delta 等），终局行不含在内。
    pub events: Vec<Value>,
}

impl Resp {
    pub fn ok(&self) -> bool {
        self.body.get("ok").and_then(Value::as_bool) == Some(true)
    }
    pub fn hint(&self) -> &str {
        self.body.get("hint").and_then(Value::as_str).unwrap_or("")
    }
    /// 断言 ok 并返回 body（失败带 hint 便于定位）。
    pub fn expect_ok(&self) -> &Value {
        assert!(
            self.ok(),
            "op 应成功，status={} body={}",
            self.status,
            self.body
        );
        &self.body
    }
}

pub struct Core {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    ctx: Vec<(String, Value)>,
}

impl Core {
    pub fn spawn(dir: &Path, ctx_kind: Ctx) -> Self {
        Self::spawn_env(dir, ctx_kind, &[])
    }

    /// 带显式环境变量起 core（SMTP 发信 / embedding 配置走 env
    /// 的用例用；变量只进子进程，不继承宿主同名配置）。
    pub fn spawn_env(dir: &Path, ctx_kind: Ctx, env: &[(&str, &str)]) -> Self {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_memchain-core"));
        // 环境隔离：不继承 MEMCHAIN_* 等宿主配置（embedding/更新源
        // 等会改变被测行为），只留进程运行必需项。
        cmd.env_clear();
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
        for (k, v) in env {
            cmd.env(k, v);
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("起 memchain-core 子进程");
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let p = |rel: &str| Value::String(dir.join(rel).to_string_lossy().to_string());
        let mut ctx = vec![("dbPath".to_string(), p("memchain.db"))];
        if ctx_kind == Ctx::Sidecar {
            ctx.push(("credPath".into(), p("credentials.json")));
            ctx.push((
                "dataDir".into(),
                Value::String(dir.to_string_lossy().to_string()),
            ));
            ctx.push(("appRoot".into(), p("app")));
            ctx.push(("workspace".into(), p("workspace")));
            // sidecar 传自身 VERSION；此处仅作上下文占位，断言不依赖它
            ctx.push(("codeVersion".into(), json!("0.3.36")));
            ctx.push(("nodePath".into(), json!("")));
            ctx.push(("tzOffsetMin".into(), json!(-480)));
        }
        std::fs::create_dir_all(dir.join("workspace")).ok();
        std::fs::create_dir_all(dir.join("app")).ok();
        Core {
            child,
            stdin,
            stdout,
            ctx,
        }
    }

    /// 发一行请求、读终局行（流式事件行先收集，与 sidecar
    /// callCore 的 waiter 口径一致：event 非 done/error 为事件）。
    pub fn call(&mut self, mut req: Value) -> Resp {
        {
            let obj = req.as_object_mut().expect("请求须为 JSON 对象");
            for (k, v) in &self.ctx {
                obj.entry(k.clone()).or_insert_with(|| v.clone());
            }
        }
        writeln!(self.stdin, "{req}").expect("写 core stdin");
        self.stdin.flush().expect("flush core stdin");
        let mut events = Vec::new();
        loop {
            let mut line = String::new();
            let n = self.stdout.read_line(&mut line).expect("读 core stdout");
            assert!(n > 0, "core 进程提前退出，请求={req}");
            let v: Value = serde_json::from_str(line.trim())
                .unwrap_or_else(|e| panic!("core 响应非 JSON：{e} line={line}"));
            match v.get("event").and_then(Value::as_str) {
                Some(ev) if ev != "done" && ev != "error" => events.push(v),
                _ => {
                    let (status, body) = match (v.get("httpStatus"), v.get("body")) {
                        (Some(s), Some(b)) => (s.as_i64().unwrap_or(200), b.clone()),
                        _ => {
                            let ok = v.get("ok").and_then(Value::as_bool) == Some(true);
                            let status = if ok {
                                200
                            } else {
                                v.get("status").and_then(Value::as_i64).unwrap_or(500)
                            };
                            (status, v)
                        }
                    };
                    return Resp {
                        status,
                        body,
                        events,
                    };
                }
            }
        }
    }

    pub fn op(&mut self, op: &str) -> Resp {
        self.call(json!({ "op": op }))
    }
    pub fn op_body(&mut self, op: &str, body: Value) -> Resp {
        self.call(json!({ "op": op, "body": body }))
    }
}

impl Drop for Core {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

// ---------- mock HTTP 服务（模型/registry/codeload 替身） ----------

pub struct HttpRequest {
    pub method: String,
    pub path: String,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl HttpRequest {
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.body).unwrap_or(Value::Null)
    }
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .get(&name.to_ascii_lowercase())
            .map(String::as_str)
    }
}

pub struct HttpResponse {
    pub status: u16,
    pub content_type: &'static str,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn json(v: Value) -> Self {
        HttpResponse {
            status: 200,
            content_type: "application/json",
            body: v.to_string().into_bytes(),
        }
    }
    pub fn text(status: u16, body: impl Into<Vec<u8>>) -> Self {
        HttpResponse {
            status,
            content_type: "text/plain",
            body: body.into(),
        }
    }
    pub fn sse(body: impl Into<Vec<u8>>) -> Self {
        HttpResponse {
            status: 200,
            content_type: "text/event-stream",
            body: body.into(),
        }
    }
}

/// 本地 mock HTTP：127.0.0.1 随机端口，请求全部捕获供断言。
pub struct MockHttp {
    pub base: String,
    pub requests: Arc<Mutex<Vec<HttpRequest>>>,
}

impl MockHttp {
    pub fn start<F>(handler: F) -> Self
    where
        F: Fn(&HttpRequest) -> HttpResponse + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests: Arc<Mutex<Vec<HttpRequest>>> = Arc::new(Mutex::new(Vec::new()));
        let captured = requests.clone();
        let handler = Arc::new(handler);
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { continue };
                let captured = captured.clone();
                let handler = handler.clone();
                std::thread::spawn(move || handle_conn(stream, captured, handler));
            }
        });
        MockHttp {
            base: format!("http://127.0.0.1:{port}"),
            requests,
        }
    }

    pub fn take_requests(&self) -> Vec<HttpRequest> {
        std::mem::take(&mut *self.requests.lock().unwrap())
    }
    pub fn clear(&self) {
        self.requests.lock().unwrap().clear();
    }
}

fn handle_conn(
    mut stream: TcpStream,
    captured: Arc<Mutex<Vec<HttpRequest>>>,
    handler: Arc<dyn Fn(&HttpRequest) -> HttpResponse + Send + Sync>,
) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    // 请求行 + 头
    let mut first = String::new();
    if reader.read_line(&mut first).unwrap_or(0) == 0 {
        return;
    }
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let path = parts.next().unwrap_or("").to_string();
    let mut headers = HashMap::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    if headers.get("expect").map(|v| v.contains("100-continue")) == Some(true) {
        let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\n");
    }
    let len: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let mut body = vec![0u8; len];
    if len > 0 && reader.read_exact(&mut body).is_err() {
        return;
    }
    let req = HttpRequest {
        method,
        path,
        headers,
        body,
    };
    let resp = handler(&req);
    captured.lock().unwrap().push(req);
    let head = format!(
        "HTTP/1.1 {} X\r\ncontent-type: {}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        resp.status,
        resp.content_type,
        resp.body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(&resp.body);
    let _ = stream.flush();
}

// ---------- ustar + gzip 造包（插件 .tgz 替身，可造恶意条目） ----------

/// entries: (路径, typeflag, 内容)；typeflag '0'=文件 '2'=符号链接。
pub fn make_tgz(entries: &[(&str, u8, &[u8])]) -> Vec<u8> {
    let mut tar = Vec::new();
    for (name, typeflag, data) in entries {
        let mut header = [0u8; 512];
        header[..name.len()].copy_from_slice(name.as_bytes());
        header[100..108].copy_from_slice(b"0000644\0");
        let size = format!("{:011o}\0", data.len());
        header[124..136].copy_from_slice(size.as_bytes());
        header[156] = *typeflag;
        header[257..263].copy_from_slice(b"ustar\0");
        header[263..265].copy_from_slice(b"00");
        for b in &mut header[148..156] {
            *b = 0x20;
        }
        let sum: u32 = header.iter().map(|b| *b as u32).sum();
        let chk = format!("{sum:06o}\0 ");
        header[148..156].copy_from_slice(chk.as_bytes());
        tar.extend_from_slice(&header);
        tar.extend_from_slice(data);
        let pad = (512 - (data.len() % 512)) % 512;
        tar.extend(std::iter::repeat(0u8).take(pad));
    }
    tar.extend(std::iter::repeat(0u8).take(1024));
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    gz.write_all(&tar).unwrap();
    gz.finish().unwrap()
}

pub fn b64(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(data)
}
