//! 无头 Chromium CDP harness（Rust 版）：起 sidecar + chrome-headless-shell，
//! 手写最小 WebSocket 客户端走 DevTools 协议，真点界面断言。
//! 用途：把 tests/ui-v*.mjs 等 CDP UI 测试等价迁到 cargo test，
//! JS 只留被测对象本身是 TS 纯逻辑的契约测。无 chrome/node 时跳过。

#![allow(dead_code)]

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};

pub fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

pub fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

fn http_get(port: u16, path: &str) -> Option<String> {
    let mut s = TcpStream::connect(("127.0.0.1", port)).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    write!(
        s,
        "GET {path} HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\nconnection: close\r\n\r\n"
    )
    .ok()?;
    // 按 content-length / chunked 读完即返，不等服务端关连接
    let mut raw: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let text = String::from_utf8_lossy(&raw);
        let split = text
            .split_once("\r\n\r\n")
            .or_else(|| text.split_once("\n\n"));
        if let Some((head, body)) = split {
            let head_l = head.to_lowercase();
            if let Some(cl) = head_l
                .lines()
                .find_map(|l| l.strip_prefix("content-length:"))
                .and_then(|v| v.trim().parse::<usize>().ok())
            {
                if body.len() >= cl {
                    return Some(body[..cl].to_string());
                }
            } else if head_l.contains("transfer-encoding: chunked") {
                if body.contains("\r\n0\r\n") {
                    let mut out = String::new();
                    let mut rest = body;
                    while let Some((size, tail)) = rest.split_once("\r\n") {
                        let n = usize::from_str_radix(size.trim(), 16).unwrap_or(0);
                        if n == 0 || tail.len() < n {
                            break;
                        }
                        out.push_str(&tail[..n]);
                        rest = &tail[n..];
                        rest = rest.strip_prefix("\r\n").unwrap_or(rest);
                    }
                    return Some(out);
                }
            }
        }
        match s.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => raw.extend_from_slice(&chunk[..n]),
            Err(_) => break,
        }
    }
    let text = String::from_utf8_lossy(&raw).to_string();
    text.split_once("\r\n\r\n")
        .or_else(|| text.split_once("\n\n"))
        .map(|(_, b)| b.to_string())
}

pub fn chrome_bin() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("MEMCHAIN_CHROME") {
        // 显式指定即权威：指错就如实无 chrome（测试跳过），不悄悄换别的
        let p = PathBuf::from(p);
        return p.exists().then_some(p);
    }
    let cache = PathBuf::from(std::env::var("HOME").ok()?).join(".cache/ms-playwright");
    let mut found = Vec::new();
    for e in std::fs::read_dir(cache).ok()?.flatten() {
        let p = e.path();
        for rel in [
            "chrome-headless-shell-linux64/chrome-headless-shell",
            "chrome-linux/chrome",
        ] {
            let cand = p.join(rel);
            if cand.exists() {
                found.push(cand);
            }
        }
    }
    found.sort();
    found.pop()
}

pub struct Sidecar {
    child: Child,
    pub port: u16,
}

/// 最小 HTTP 客户端（JSON 进出）：写请求带 x-memchain-client
/// 头（sidecar 本机写门禁），与原 mjs 的 post() 同口径。
pub fn http_req(port: u16, method: &str, path: &str, body: Option<&Value>) -> Option<(u16, Value)> {
    let mut s = TcpStream::connect(("127.0.0.1", port)).ok()?;
    s.set_read_timeout(Some(Duration::from_secs(30))).ok()?;
    let payload = body.map(|b| b.to_string()).unwrap_or_default();
    write!(
        s,
        "{method} {path} HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\nconnection: close\r\n\
         content-type: application/json\r\nx-memchain-client: 1\r\ncontent-length: {}\r\n\r\n{payload}",
        payload.len()
    )
    .ok()?;
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).ok()?;
    let text = String::from_utf8_lossy(&raw).to_string();
    let (head, body_text) = text.split_once("\r\n\r\n")?;
    let status: u16 = head
        .lines()
        .next()?
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()?;
    let body_text = if head.to_lowercase().contains("transfer-encoding: chunked") {
        let mut out = String::new();
        let mut rest = body_text;
        while let Some((size, tail)) = rest.split_once("\r\n") {
            let n = usize::from_str_radix(size.trim(), 16).unwrap_or(0);
            if n == 0 || tail.len() < n {
                break;
            }
            out.push_str(&tail[..n]);
            rest = tail[n..].strip_prefix("\r\n").unwrap_or(&tail[n..]);
        }
        out
    } else {
        body_text.to_string()
    };
    Some((
        status,
        serde_json::from_str(&body_text).unwrap_or(Value::Null),
    ))
}

impl Sidecar {
    pub fn start(root: &Path, data: &Path) -> Option<Sidecar> {
        Self::start_on(root, data, free_port())
    }

    /// 指定端口起 sidecar（重启持久化用例：同端口同数据目录重起）。
    /// core 钉本次 cargo 构建的二进制、关更新定时器，hermetic；
    /// 宿主 MEMCHAIN_* 不继承（免串台），只留 MEMCHAIN_CHROME。
    pub fn start_on(root: &Path, data: &Path, port: u16) -> Option<Sidecar> {
        let mut cmd = Command::new("node");
        cmd.arg(root.join("sidecar/server.mjs"));
        for (k, _) in std::env::vars_os() {
            let k = k.to_string_lossy().to_string();
            if k.starts_with("MEMCHAIN_") && k != "MEMCHAIN_CHROME" {
                cmd.env_remove(&k);
            }
        }
        let child = cmd
            .env("MEMCHAIN_PORT", port.to_string())
            .env("MEMCHAIN_DATA_DIR", data)
            .env("MEMCHAIN_WORKSPACE", data)
            .env("MEMCHAIN_UPDATE_CHANNEL", "formal")
            .env("MEMCHAIN_DISABLE_UPDATE", "1")
            .env("MEMCHAIN_CORE_BIN", env!("CARGO_BIN_EXE_memchain-core"))
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let side = Sidecar { child, port };
        for _ in 0..60 {
            if let Some(b) = http_get(port, "/api/health") {
                if b.contains("\"ok\":true") || b.contains("\"ok\": true") {
                    return Some(side);
                }
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        eprintln!("sidecar 起不来（无 node 或端口被占）port={port}");
        None
    }
    pub fn base(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }
    pub fn kill(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
    pub fn get(&self, path: &str) -> Value {
        http_req(self.port, "GET", path, None)
            .unwrap_or_else(|| panic!("GET {path} 无响应"))
            .1
    }
    pub fn post(&self, path: &str, body: Value) -> Value {
        http_req(self.port, "POST", path, Some(&body))
            .unwrap_or_else(|| panic!("POST {path} 无响应"))
            .1
    }
    pub fn put(&self, path: &str, body: Value) -> Value {
        http_req(self.port, "PUT", path, Some(&body))
            .unwrap_or_else(|| panic!("PUT {path} 无响应"))
            .1
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// 最小 WebSocket 客户端：握手 + 文本帧收发（客户端帧掩码，服务端不掩码）。
struct Ws {
    stream: TcpStream,
    buf: Vec<u8>,
}

impl Ws {
    fn connect(url: &str) -> Option<Ws> {
        // ws://127.0.0.1:PORT/devtools/page/ID
        let rest = url.strip_prefix("ws://")?;
        let (hostport, path) = rest.split_once('/')?;
        let mut stream = TcpStream::connect(hostport).ok()?;
        stream
            .set_read_timeout(Some(Duration::from_secs(15)))
            .ok()?;
        write!(
            stream,
            "GET /{path} HTTP/1.1\r\nhost: {hostport}\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\nsec-websocket-version: 13\r\n\r\n"
        )
        .ok()?;
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            if stream.read(&mut byte).ok()? == 0 {
                return None;
            }
            head.push(byte[0]);
            if head.len() > 8192 {
                return None;
            }
        }
        if !String::from_utf8_lossy(&head).contains("101") {
            return None;
        }
        Some(Ws {
            stream,
            buf: Vec::new(),
        })
    }

    fn send_text(&mut self, text: &str) {
        let data = text.as_bytes();
        let mask = [0x37u8, 0xfa, 0x21, 0x3d];
        let mut frame = vec![0x81u8];
        if data.len() < 126 {
            frame.push(0x80 | data.len() as u8);
        } else if data.len() <= 0xffff {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(data.len() as u16).to_be_bytes());
        } else {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(data.len() as u64).to_be_bytes());
        }
        frame.extend_from_slice(&mask);
        frame.extend(data.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
        let _ = self.stream.write_all(&frame);
    }

    fn fill(&mut self, n: usize) -> bool {
        let mut chunk = [0u8; 16384];
        while self.buf.len() < n {
            match self.stream.read(&mut chunk) {
                Ok(0) | Err(_) => return false,
                Ok(m) => self.buf.extend_from_slice(&chunk[..m]),
            }
        }
        true
    }

    /// 读一整条文本消息（拼分片帧，ping 回 pong）。
    fn recv_text(&mut self) -> Option<String> {
        let mut payload = Vec::new();
        loop {
            if !self.fill(2) {
                return None;
            }
            let fin = self.buf[0] & 0x80 != 0;
            let opcode = self.buf[0] & 0x0f;
            let masked = self.buf[1] & 0x80 != 0;
            let mut len = (self.buf[1] & 0x7f) as usize;
            let mut head = 2usize;
            if len == 126 {
                if !self.fill(4) {
                    return None;
                }
                len = u16::from_be_bytes([self.buf[2], self.buf[3]]) as usize;
                head = 4;
            } else if len == 127 {
                if !self.fill(10) {
                    return None;
                }
                len = u64::from_be_bytes(self.buf[2..10].try_into().ok()?) as usize;
                head = 10;
            }
            let mask = if masked {
                if !self.fill(head + 4) {
                    return None;
                }
                let m = [
                    self.buf[head],
                    self.buf[head + 1],
                    self.buf[head + 2],
                    self.buf[head + 3],
                ];
                head += 4;
                Some(m)
            } else {
                None
            };
            if !self.fill(head + len) {
                return None;
            }
            let mut data: Vec<u8> = self.buf.drain(..head + len).skip(head).collect();
            if let Some(m) = mask {
                for (i, b) in data.iter_mut().enumerate() {
                    *b ^= m[i % 4];
                }
            }
            match opcode {
                0x9 => {
                    // ping → pong
                    let mut frame = vec![0x8au8, 0x80 | data.len().min(125) as u8];
                    frame.extend_from_slice(&[1, 2, 3, 4]);
                    frame.extend(
                        data.iter()
                            .take(125)
                            .enumerate()
                            .map(|(i, b)| b ^ [1u8, 2, 3, 4][i % 4]),
                    );
                    let _ = self.stream.write_all(&frame);
                }
                0x8 => return None,
                _ => {
                    payload.extend_from_slice(&data);
                    if fin {
                        return String::from_utf8(payload).ok();
                    }
                }
            }
        }
    }
}

pub struct Cdp {
    ws: Ws,
    chrome: Child,
    seq: u64,
    pub errors: Vec<String>,
}

impl Cdp {
    pub fn start(profile: &Path) -> Option<Cdp> {
        let bin = chrome_bin().or_else(|| {
            eprintln!("cdp: 无 chrome");
            None
        })?;
        let port = free_port();
        let chrome = Command::new(bin)
            .args([
                "--headless",
                "--disable-gpu",
                "--no-sandbox",
                &format!("--remote-debugging-port={port}"),
                &format!("--user-data-dir={}", profile.display()),
                "about:blank",
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let mut ws_url = None;
        for _ in 0..60 {
            if let Some(body) = http_get(port, "/json/list") {
                if let Ok(list) = serde_json::from_str::<Value>(&body) {
                    if let Some(u) = list[0]["webSocketDebuggerUrl"].as_str() {
                        ws_url = Some(u.to_string());
                        break;
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        let ws_url = ws_url.or_else(|| {
            eprintln!("cdp: 无 ws url");
            None
        })?;
        let ws = Ws::connect(&ws_url).or_else(|| {
            eprintln!("cdp: ws 连接失败 {ws_url}");
            None
        })?;
        let mut cdp = Cdp {
            ws,
            chrome,
            seq: 0,
            errors: Vec::new(),
        };
        cdp.call("Runtime.enable", json!({}));
        cdp.call("Page.enable", json!({}));
        Some(cdp)
    }

    pub fn call(&mut self, method: &str, params: Value) -> Value {
        self.seq += 1;
        let id = self.seq;
        self.ws
            .send_text(&json!({ "id": id, "method": method, "params": params }).to_string());
        loop {
            let Some(text) = self.ws.recv_text() else {
                panic!("CDP 连接断开（{method}）");
            };
            let msg: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            if msg["method"] == "Runtime.exceptionThrown" {
                self.errors.push(
                    msg["params"]["exceptionDetails"]["exception"]["description"]
                        .as_str()
                        .unwrap_or("")
                        .to_string(),
                );
                continue;
            }
            if msg["method"] == "Runtime.consoleAPICalled" && msg["params"]["type"] == "error" {
                self.errors
                    .push(format!("console.error: {}", msg["params"]["args"]));
                continue;
            }
            if msg["id"].as_u64() == Some(id) {
                return msg["result"].clone();
            }
        }
    }

    pub fn eval(&mut self, expr: &str) -> Value {
        let r = self.call(
            "Runtime.evaluate",
            json!({ "expression": expr, "awaitPromise": true, "returnByValue": true }),
        );
        if !r["exceptionDetails"].is_null() {
            panic!(
                "eval 异常: {} :: {}",
                &expr[..expr.len().min(80)],
                r["exceptionDetails"]["exception"]["description"]
                    .as_str()
                    .unwrap_or("")
            );
        }
        r["result"]["value"].clone()
    }

    pub fn navigate(&mut self, url: &str) {
        self.call("Page.navigate", json!({ "url": url }));
    }

    pub fn emulate(&mut self, w: u32, h: u32, mobile: bool) {
        self.emulate_dsf(w, h, mobile, 1);
    }

    pub fn emulate_dsf(&mut self, w: u32, h: u32, mobile: bool, dsf: u32) {
        self.call(
            "Emulation.setDeviceMetricsOverride",
            json!({ "width": w, "height": h, "deviceScaleFactor": dsf, "mobile": mobile }),
        );
    }

    /// eval 返回 JSON 字符串的表达式并解析（原 mjs 的
    /// JSON.parse(await evalJs('JSON.stringify(...)')) 同口径）。
    pub fn eval_json(&mut self, expr: &str) -> Value {
        let v = self.eval(expr);
        serde_json::from_str(v.as_str().unwrap_or("null"))
            .unwrap_or_else(|e| panic!("eval_json 解析失败 {e}: {v}"))
    }

    /// 轮询等表达式为真（原 mjs waitFor），超时返回 false 不 panic，
    /// 由调用方断言（断言数与原 check 对应）。
    pub fn wait_for(&mut self, expr: &str, timeout_ms: u64) -> bool {
        let mut waited = 0;
        loop {
            if self.eval(&format!(
                "(()=>{{try{{return !!({expr})}}catch(e){{return false}}}})()"
            )) == json!(true)
            {
                return true;
            }
            if waited >= timeout_ms {
                return false;
            }
            sleep_ms(200);
            waited += 200;
        }
    }

    /// 真鼠标点击坐标（Input 域）：图谱节点 onPointerDown 里有
    /// setPointerCapture，合成 PointerEvent 无活动指针会抛错
    /// 吞掉选中，必须真点。
    pub fn click_at(&mut self, x: f64, y: f64) {
        for ty in ["mouseMoved", "mousePressed", "mouseReleased"] {
            self.call(
                "Input.dispatchMouseEvent",
                json!({ "type": ty, "x": x, "y": y,
                        "button": "left", "clickCount": 1 }),
            );
        }
    }

    /// 真鼠标点表达式求得的元素中心（expr 须返回 Element）。
    pub fn click_el(&mut self, expr: &str) {
        let r = self.eval(&format!(
            "(()=>{{const e=({expr});if(!e)return null;\
             const b=e.getBoundingClientRect();\
             return [b.left+b.width/2,b.top+b.height/2]}})()"
        ));
        let (x, y) = (
            r[0].as_f64()
                .unwrap_or_else(|| panic!("click_el 元素不存在: {expr}")),
            r[1].as_f64().unwrap(),
        );
        self.click_at(x, y);
    }

    pub fn add_script(&mut self, source: &str) {
        self.call(
            "Page.addScriptToEvaluateOnNewDocument",
            json!({ "source": source }),
        );
    }
}

/// React 受控控件赋值片段：原生 setter + input/change 事件
/// （直接 el.value= 不触发 onChange）。用法：format!("({SET_VAL})(el, v)")。
pub const SET_VAL: &str =
    "(el,v)=>{const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype\
:el.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype;\
Object.getOwnPropertyDescriptor(proto,'value').set.call(el,v);\
el.dispatchEvent(new Event('input',{bubbles:true}));\
el.dispatchEvent(new Event('change',{bubbles:true}))}";

impl Drop for Cdp {
    fn drop(&mut self) {
        let _ = self.chrome.kill();
        let _ = self.chrome.wait();
    }
}

pub fn sleep_ms(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}
