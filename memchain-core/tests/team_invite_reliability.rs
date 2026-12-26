//! 修复D 多实例真进程真 HTTP：3 个隔离 sidecar+core（队长/
//! 成员/被邀者），关 UDP 发现模拟「检索不到」，断言：
//! 手动 IP:端口直邀+房间码手动加入、邀请回执/去重、对方
//! 离线排队→上线自动送达、退出重进（重启进程）恢复待处理
//! 邀请/房间成员/分配、网络波动（目标先关后开）恢复。
//! mock 边界：同机回环多进程，非真四机/真校园网，未验明示。

mod common;
use common::TempDir;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
}
fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}
struct Resp { #[allow(dead_code)] status: u16, body: Value }
impl Resp {
    fn ok(&self) -> bool { self.body.get("ok").and_then(Value::as_bool) == Some(true) }
}
fn http(port: u16, method: &str, path: &str, body: Option<&Value>) -> Option<Resp> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(40))).ok()?;
    let payload = body.map(|b| b.to_string());
    let mut req = format!("{method} {path} HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\nconnection: close\r\ncontent-type: application/json\r\nx-memchain-client: 1\r\n");
    if let Some(p) = &payload { req.push_str(&format!("content-length: {}\r\n", p.len())); }
    req.push_str("\r\n");
    if let Some(p) = &payload { req.push_str(p); }
    stream.write_all(req.as_bytes()).ok()?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).ok()?;
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&raw[..split]).to_string();
    let mut body_bytes = raw[split + 4..].to_vec();
    let mut lines = head.lines();
    let status: u16 = lines.next()?.split_whitespace().nth(1)?.parse().ok()?;
    if lines.any(|l| l.to_ascii_lowercase().starts_with("transfer-encoding:") && l.contains("chunked")) {
        let mut decoded = Vec::new();
        let mut rest: &[u8] = &body_bytes;
        loop {
            let nl = rest.windows(2).position(|w| w == b"\r\n")?;
            let size = usize::from_str_radix(std::str::from_utf8(&rest[..nl]).ok()?.trim(), 16).ok()?;
            if size == 0 { break; }
            decoded.extend_from_slice(rest.get(nl + 2..nl + 2 + size)?);
            rest = rest.get(nl + 2 + size + 2..)?;
        }
        body_bytes = decoded;
    }
    Some(Resp { status, body: serde_json::from_slice(&body_bytes).unwrap_or_else(|_| json!({})) })
}

struct Inst { child: Option<Child>, port: u16, dir: TempDir, root: PathBuf }
impl Inst {
    fn new(root: &Path, label: &str) -> Inst {
        Inst { child: None, port: free_port(), dir: TempDir::new(label), root: root.to_path_buf() }
    }
    fn start(&mut self) {
        std::fs::create_dir_all(self.dir.join("workspace")).unwrap();
        let child = Command::new("node")
            .arg(self.root.join("sidecar/server.mjs"))
            .current_dir(&self.root)
            .env_clear()
            .env("PATH", std::env::var("PATH").unwrap_or_default())
            .env("HOME", std::env::var("HOME").unwrap_or_default())
            .env("MEMCHAIN_PORT", self.port.to_string())
            .env("MEMCHAIN_DATA_DIR", self.dir.str_path("data"))
            .env("MEMCHAIN_WORKSPACE", self.dir.str_path("workspace"))
            .env("MEMCHAIN_DISABLE_UPDATE", "1")
            .env("MEMCHAIN_DISCOVERY", "0") // 模拟检索不到：无 UDP 信标
            .env("MEMCHAIN_CORE_BIN", env!("CARGO_BIN_EXE_memchain-core"))
            .stdout(Stdio::null()).stderr(Stdio::null())
            .spawn().expect("起 sidecar");
        self.child = Some(child);
        for _ in 0..100 {
            if let Some(r) = http(self.port, "GET", "/api/health", None) {
                if r.ok() { return; }
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        panic!("sidecar {} 未起活", self.port);
    }
    fn stop(&mut self) {
        if let Some(mut c) = self.child.take() { let _ = c.kill(); let _ = c.wait(); }
        std::thread::sleep(Duration::from_millis(300));
    }
    fn base(&self) -> String { format!("http://127.0.0.1:{}", self.port) }
    fn get(&self, path: &str) -> Resp { http(self.port, "GET", path, None).expect("GET 响应") }
    fn post(&self, path: &str, body: Value) -> Resp {
        http(self.port, "POST", path, Some(&body)).expect("POST 响应")
    }
}
impl Drop for Inst { fn drop(&mut self) { self.stop(); } }

fn check(name: &str, ok: bool, detail: &str) {
    assert!(ok, "FAIL {name} :: {detail}");
    eprintln!("PASS {name} :: {detail}");
}

#[test]
fn lan_invite_reliability_multi_instance() {
    if Command::new("node").arg("--version").stdout(Stdio::null()).status()
        .map(|s| !s.success()).unwrap_or(true) {
        eprintln!("SKIP 未找到 node");
        return;
    }
    let root = repo_root();
    let mut captain = Inst::new(&root, "fixd-captain");
    let mut member = Inst::new(&root, "fixd-member");
    let mut invitee = Inst::new(&root, "fixd-invitee");
    captain.start(); member.start();
    // invitee 先离线（网络波动/没开软件）

    let room = captain.post("/api/team/create", json!({ "desiredCode": "FIXD-01" }));
    let code = room.body["code"].as_str().unwrap_or("").to_string();
    check("队长建房(自定义码)", room.ok() && code == "FIXD-01", &room.body.to_string());

    // 检索不到（发现关）：discover 应为空/提示，手动路兜底
    let disc = member.get("/api/team/discover");
    check("发现关闭模拟检索不到", disc.ok()
        && disc.body["peers"].as_array().map(|a| a.is_empty()).unwrap_or(false),
        &disc.body.to_string());

    // 手动 IP:端口 + 房间码加入（不依赖 UDP）
    let mirror = member.post("/api/team/mirror", json!({
        "captainUrl": captain.base(), "code": code, "since": 0,
        "memberId": "member-fixd", "explicitJoin": true }));
    check("手动地址+房间码加入", mirror.ok()
        && mirror.body["members"].as_array()
            .map(|a| a.iter().any(|m| m == "member-fixd")).unwrap_or(false),
        &mirror.body.to_string());

    // 队长分配任务事件
    let task = captain.post("/api/team/push", json!({
        "code": code, "type": "task", "memberId": "captain",
        "payload": { "title": "修复D分配", "assignee": "member-fixd" } }));
    check("队长分配任务", task.ok(), &task.body.to_string());

    // 对方离线直邀：应排队 queued，不假装送达
    let queued = captain.post("/api/team/invite-send", json!({
        "toUrl": invitee.base(), "fromName": "队长",
        "captainUrl": captain.base(), "code": code }));
    check("对方离线邀请排队", queued.ok() && queued.body["queued"] == true
        && queued.body["acked"] == false, &queued.body.to_string());

    // 对方上线（网络恢复）：队长轮询 invites 触发发件箱重试送达
    invitee.start();
    let mut delivered = false;
    for _ in 0..30 {
        let poll = captain.get("/api/team/invites");
        if poll.body["pendingOutbox"].as_i64() == Some(0) { delivered = true; break; }
        std::thread::sleep(Duration::from_millis(700));
    }
    check("上线后排队邀请自动送达", delivered, "");
    let inv = invitee.get("/api/team/invites");
    let list = inv.body["invites"].as_array().cloned().unwrap_or_default();
    check("被邀者收到待处理邀请", list.len() == 1 && list[0]["code"] == "FIXD-01",
        &inv.body.to_string());

    // 重复直邀：回执 deduped，收件箱仍一条
    let again = captain.post("/api/team/invite-send", json!({
        "toUrl": invitee.base(), "fromName": "队长",
        "captainUrl": captain.base(), "code": code }));
    check("重复邀请回执去重", again.ok() && again.body["acked"] == true
        && again.body["deduped"] == true, &again.body.to_string());
    let inv2 = invitee.get("/api/team/invites");
    check("去重后收件箱仍一条",
        inv2.body["invites"].as_array().map(|a| a.len() == 1).unwrap_or(false),
        &inv2.body.to_string());

    // 退出重进：被邀者重启进程，待处理邀请恢复
    invitee.stop(); invitee.start();
    let inv3 = invitee.get("/api/team/invites");
    check("重启后待处理邀请恢复",
        inv3.body["invites"].as_array().map(|a| a.len() == 1).unwrap_or(false),
        &inv3.body.to_string());

    // 被邀者凭邀请手动加入
    let join2 = invitee.post("/api/team/mirror", json!({
        "captainUrl": captain.base(), "code": code, "since": 0,
        "memberId": "invitee-fixd", "explicitJoin": true }));
    check("被邀者加入房间", join2.ok(), &join2.body.to_string());

    // 成员退出重进：重启后同 memberId 重新同步，成员+分配恢复
    member.stop(); member.start();
    let back = member.post("/api/team/mirror", json!({
        "captainUrl": captain.base(), "code": code, "since": 0,
        "memberId": "member-fixd", "explicitJoin": true }));
    let events = back.body["events"].as_array().cloned().unwrap_or_default();
    check("成员重进恢复成员名单+分配", back.ok()
        && back.body["members"].as_array().map(|a|
            a.iter().any(|m| m == "member-fixd")
            && a.iter().any(|m| m == "invitee-fixd")).unwrap_or(false)
        && events.iter().any(|e| e["type"] == "task"
            && e["payload"]["title"] == "修复D分配"),
        &back.body.to_string());

    // HTTP 探活多信号：发现关时 ping 仍判在线且带 identity
    let ping = captain.post("/api/team/ping-friend",
        json!({ "address": invitee.base() }));
    check("无信标时HTTP探活在线", ping.ok() && ping.body["online"] == true
        && !ping.body["identityId"].as_str().unwrap_or("").is_empty(),
        &ping.body.to_string());
}
