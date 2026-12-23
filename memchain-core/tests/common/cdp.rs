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
        let p = PathBuf::from(p);
        if p.exists() {
            return Some(p);
        }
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

impl Sidecar {
    pub fn start(root: &Path, data: &Path) -> Option<Sidecar> {
        let port = free_port();
        let child = Command::new("node")
            .arg(root.join("sidecar/server.mjs"))
            .env("MEMCHAIN_PORT", port.to_string())
            .env("MEMCHAIN_DATA_DIR", data)
            .env("MEMCHAIN_WORKSPACE", data)
            .env("MEMCHAIN_UPDATE_CHANNEL", "formal")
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
        None
    }
    pub fn base(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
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
        let bin = chrome_bin().or_else(|| { eprintln!("cdp: 无 chrome"); None })?;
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
        let ws_url = ws_url.or_else(|| { eprintln!("cdp: 无 ws url"); None })?;
        let ws = Ws::connect(&ws_url).or_else(|| { eprintln!("cdp: ws 连接失败 {ws_url}"); None })?;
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
        self.call(
            "Emulation.setDeviceMetricsOverride",
            json!({ "width": w, "height": h, "deviceScaleFactor": 1, "mobile": mobile }),
        );
    }
}

impl Drop for Cdp {
    fn drop(&mut self) {
        let _ = self.chrome.kill();
        let _ = self.chrome.wait();
    }
}

pub fn sleep_ms(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms));
}
