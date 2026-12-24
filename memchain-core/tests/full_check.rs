//! 全面检查 + 语音/提示词（由 tests/full-check.mjs 31 项断言、
//! tests/voice-prompt-fold.mjs 8 项断言等价迁移，断言逐项一致、
//! 不弱化）：对象就是 Node sidecar 本身经真 HTTP 的全链行为
//! （CSRF、注册拒绝、会话/记忆/共享、模型配置与流式、多智能体、
//! MCP/Skill/插件沙箱/团队、权限三档、更新源/sha 必填/journal
//! 恢复；语音热词/纠错/转写、提示词本地与模型优化），故 Rust
//! 测试真起 sidecar 子进程、走真 HTTP，mock 模型/厂商用
//! common::MockHttp。原 JS 无无法等价部分，两文件迁移后删除
//! （voice 原 UI 段早已删、注释说明由 react-gaps-contract 覆盖）。
//!
//! 差异仅 hermetic 化（断言面不变，同 sidecar_http.rs 口径）：
//! 端口动态分配（原写死 17891/17895/17936）；health.core 用本次
//! cargo 构建的 core（MEMCHAIN_CORE_BIN，原靠 target/release 旧
//! 产物）；MEMCHAIN_DISABLE_UPDATE=1 关更新定时器（原 full-check
//! 未关、切换更新源后可能真联网轮询 someone/other；voice 的
//! MEMCHAIN_UPDATE_CHANNEL=formal 无代码消费，一并改此口径，
//! journal 恢复在 app.startup 里不受它影响）；子进程 env_clear
//! 只留 PATH/HOME 等必需项（防宿主 MEMCHAIN_SMTP_*/EMBEDDING_*/
//! UPDATE_* 污染「未配发信 503」「更新源切换」断言，同 common
//! 起 core 的隔离口径）；sidecar 与 frontend-dist/index.html 拷
//! 进临时沙盒作 appRoot（journal 回滚落沙盒，不改仓库文件，
//! 并行 cargo test 安全）；工作区外写路径改临时目录下 ws 的
//! 兄弟文件（原写死 /tmp/mc-outside-evil.txt，语义同为 ws 外）。
//! 无 node 的机器上跳过并打印原因（sidecar 本体是 Node 程序）。

mod common;

use common::{b64, now_ms, HttpResponse, MockHttp, TempDir};
use serde_json::{json, Value};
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

/// 最小 HTTP/1.1 客户端：Connection: close 读到 EOF，支持
/// content-length 与 chunked（按字节解 chunk，避免多字节
/// 字符被 chunk 边界切开时按 &str 切片失败）。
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

/// JS 真值口径（多智能体 final/conclusion 断言用）。
fn truthy(v: &Value) -> bool {
    match v {
        Value::Null | Value::Bool(false) => false,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

struct Sidecar {
    child: Child,
    port: u16,
    /// 沙盒 appRoot（sidecar/ + frontend-dist/ 的父目录）
    app: PathBuf,
}

impl Sidecar {
    /// 把 sidecar 与 frontend-dist/index.html 拷进 root/app 作
    /// 沙盒 appRoot（journal 回滚只落沙盒），data/ws 由调用方给。
    fn start(root: &Path, port: u16, data: &Path, ws: &Path) -> Sidecar {
        let repo = repo_root();
        let app = root.join("app");
        std::fs::create_dir_all(app.join("sidecar")).unwrap();
        std::fs::copy(
            repo.join("sidecar/server.mjs"),
            app.join("sidecar/server.mjs"),
        )
        .unwrap();
        std::fs::create_dir_all(app.join("frontend-dist")).unwrap();
        std::fs::copy(
            repo.join("frontend-dist/index.html"),
            app.join("frontend-dist/index.html"),
        )
        .unwrap();
        std::fs::create_dir_all(data).unwrap();
        std::fs::create_dir_all(ws).unwrap();
        let mut cmd = Command::new("node");
        cmd.arg(app.join("sidecar/server.mjs"))
            .current_dir(&app)
            // 环境隔离：不继承宿主 MEMCHAIN_*（SMTP/embedding/
            // 更新源会改变被测行为），只留进程运行必需项
            .env_clear()
            .env("MEMCHAIN_PORT", port.to_string())
            .env("MEMCHAIN_DATA_DIR", data)
            .env("MEMCHAIN_WORKSPACE", ws)
            .env("MEMCHAIN_DISABLE_UPDATE", "1")
            .env("MEMCHAIN_CORE_BIN", env!("CARGO_BIN_EXE_memchain-core"))
            .stdout(Stdio::null())
            .stderr(Stdio::null());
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
        let child = cmd.spawn().expect("起 sidecar 子进程");
        Sidecar { child, port, app }
    }

    fn wait_health(&self) -> Value {
        for _ in 0..100 {
            if let Some(resp) = http(self.port, "GET", "/api/health", &[], None) {
                let v = resp.json();
                if resp.status == 200 && v["ok"] == Value::Bool(true) {
                    return v;
                }
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        panic!("sidecar health 10 秒内未就绪（端口 {}）", self.port);
    }

    fn raw(&self, method: &str, path: &str, headers: &[(&str, &str)], body: Option<&str>) -> Resp {
        http(self.port, method, path, headers, body).expect("请求应有响应")
    }
    fn get(&self, path: &str) -> Resp {
        self.raw("GET", path, &[], None)
    }
    fn post(&self, path: &str, data: Value) -> Resp {
        self.raw(
            "POST",
            path,
            &[
                ("content-type", "application/json"),
                ("x-memchain-client", "1"),
            ],
            Some(&data.to_string()),
        )
    }
    fn put(&self, path: &str, data: Value) -> Resp {
        self.raw(
            "PUT",
            path,
            &[
                ("content-type", "application/json"),
                ("x-memchain-client", "1"),
            ],
            Some(&data.to_string()),
        )
    }

    /// 原 JS stop()：kill 后等 350ms（端口/core 子进程收尾）。
    fn stop(mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        std::thread::sleep(Duration::from_millis(350));
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// full-check.mjs 全量：后端功能 + 热更新链修复验证
/// （隔离 sidecar + mock OpenAI 兼容模型服务）。
#[test]
fn full_check() {
    if !node_available() {
        eprintln!("跳过 full_check：未找到 node");
        return;
    }
    // mock OpenAI 兼容服务：chat 流式 + models 列表
    let mock = MockHttp::start(|req| {
        if req.path.ends_with("/models") {
            return HttpResponse::json(json!({
                "data": [{ "id": "mock-1" }, { "id": "mock-2" }, { "id": "mock-3" }]
            }));
        }
        if req.path.ends_with("/chat/completions") {
            let j = req.json();
            let sys = j["messages"]
                .as_array()
                .map(|ms| {
                    ms.iter()
                        .filter_map(|m| m["content"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default();
            if j["stream"] == Value::Bool(false) {
                return HttpResponse::json(json!({
                    "choices": [{ "message": { "content": "方案：先检索记忆再执行，风险可控。" } }]
                }));
            }
            let txt = if sys.contains("商讨") || sys.contains("方案") {
                "方案：先检索记忆再执行，风险可控。"
            } else if sys.contains("拆解") {
                "方向一：检索\n方向二：执行"
            } else {
                "mock 回复：已收到。"
            };
            let chunk = json!({ "choices": [{ "delta": { "content": txt } }] });
            return HttpResponse::sse(format!("data: {chunk}\n\ndata: [DONE]\n\n"));
        }
        HttpResponse {
            status: 404,
            content_type: "application/json",
            body: b"{}".to_vec(),
        }
    });
    let mock_base = format!("{}/v1", mock.base);

    let root = TempDir::new("full-check");
    let data = root.join("data");
    let ws = root.join("ws");
    let port = free_port();
    let side = Sidecar::start(root.path(), port, &data, &ws);
    let h0 = side.wait_health();
    let pkg_version = std::fs::read_to_string(repo_root().join("package.json"))
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v["version"].as_str().map(|s| s.to_string()))
        .expect("根 package.json 应有 version");
    assert_eq!(
        h0["version"].as_str(),
        Some(pkg_version.as_str()),
        "health 版本与 package.json 一致 {h0}"
    );

    // CSRF：无客户端头 / 跨站 Origin 写操作拒绝
    let no_hdr = side.raw(
        "POST",
        "/api/sessions",
        &[("content-type", "application/json")],
        Some("{}"),
    );
    assert_eq!(no_hdr.status, 403, "CSRF 无客户端头拒绝");
    let x_origin = side.raw(
        "POST",
        "/api/update/apply",
        &[
            ("content-type", "text/plain"),
            ("origin", "https://evil.example"),
        ],
        Some("{}"),
    );
    assert_eq!(x_origin.status, 403, "CSRF 跨站 Origin 拒绝");

    // 注册登录：验证码强制，未配发信拒绝注册（全链见 auth_code_register.rs）
    let reg = side.post(
        "/api/auth/register",
        json!({ "email": "a@test.cn", "password": "secret1", "code": "123456" }),
    );
    assert_eq!(reg.status, 503, "未配发信注册拒绝 503 不降级 {}", reg.body);
    assert_eq!(reg.json()["reason"], "mail_not_configured", "{}", reg.body);
    let send_code = side.post("/api/auth/send-code", json!({ "email": "a@test.cn" }));
    assert_eq!(send_code.status, 503, "验证码未配置 503 {}", send_code.body);
    assert!(
        send_code.json()["hint"]
            .as_str()
            .unwrap_or("")
            .contains("发信"),
        "验证码未配置平实提示 {}",
        send_code.body
    );
    let no_acc = side.post(
        "/api/auth/login",
        json!({ "email": "a@test.cn", "password": "secret1" }),
    );
    assert_eq!(no_acc.status, 404, "未注册登录 404 引导注册");

    // 会话 + 消息 + 记忆
    side.post(
        "/api/sessions",
        json!({ "id": "parent", "title": "父对话" }),
    );
    side.post(
        "/api/sessions",
        json!({ "id": "child", "title": "子对话", "parent": "parent" }),
    );
    side.post(
        "/api/sessions",
        json!({ "id": "grand", "title": "孙对话", "parent": "child" }),
    );
    side.post(
        "/api/sessions/parent/messages",
        json!({ "role": "user",
            "text": "决定青岚项目预算是 3500 元，因为供应商报价上涨，所以必须控制成本，截止日期是周五。" }),
    );
    side.post(
        "/api/sessions/parent/messages",
        json!({ "role": "assistant",
            "text": "根因找到了：缓存未失效导致数据不一致，验证通过后问题已解决，这是关键突破。" }),
    );
    let ext = side.post("/api/memory/extract", json!({ "sessionId": "parent" }));
    assert!(
        ext.ok() && ext.json()["nodes"].as_array().map(|a| a.len()).unwrap_or(0) >= 1,
        "记忆提取生成节点 {}",
        ext.body
    );
    let search = side.get(&format!(
        "/api/memory/search?q={}&sessionId=grand",
        percent_encode("青岚项目预算多少")
    ));
    assert!(
        search.json()["results"]
            .as_array()
            .map(|rs| rs
                .iter()
                .any(|r| r["body"].as_str().unwrap_or("").contains("3500")))
            .unwrap_or(false),
        "孙对话继承祖先记忆检索 {}",
        search.body
    );
    let share = side.post(
        "/api/share/organize",
        json!({ "sessionIds": ["parent", "child"] }),
    );
    assert!(share.ok(), "Ctrl+G 共享规整 {}", share.body);

    // 模型配置 + 拉取 + 流式聊天
    let prov = side.post(
        "/api/providers",
        json!({ "id": "mockp", "name": "Mock", "baseUrl": mock_base,
            "apiKey": "sk-test-12345678", "models": ["mock-1", "mock-2", "mock-3"] }),
    );
    assert!(prov.ok(), "模型配置保存 {}", prov.body);
    let provs = side.get("/api/providers").json();
    let mp = provs["providers"]
        .as_array()
        .and_then(|ps| ps.iter().find(|p| p["id"] == "mockp").cloned());
    let mp = mp.expect("密钥只存尾号不回显明文：应能找到 mockp");
    assert!(
        !mp.to_string().contains("sk-test-12345678")
            && mp["key_tail"].as_str().unwrap_or("").contains("5678"),
        "密钥只存尾号不回显明文 {mp}"
    );
    let fetched = side.post(
        "/api/models/fetch",
        json!({ "baseUrl": mock_base, "apiKey": "sk-x" }),
    );
    assert!(
        fetched.ok()
            && fetched.json()["models"]
                .as_array()
                .map(|ms| ms.iter().any(|m| m == "mock-1"))
                .unwrap_or(false),
        "拉取模型列表 {}",
        fetched.body
    );
    let chat = side.post(
        "/api/chat",
        json!({ "sessionId": "parent", "providerId": "mockp", "model": "mock-1",
            "messages": [{ "role": "user", "content": "青岚项目预算多少？" }] }),
    );
    assert_eq!(chat.status, 200, "流式聊天 SSE {}", chat.body);
    assert!(
        chat.body.contains("mock 回复"),
        "流式聊天 SSE {}",
        chat.body
    );

    // 多智能体
    let multi = side.post(
        "/api/multi",
        json!({ "task": "商讨青岚项目推进方案", "mode": "discuss", "durationSecs": 0,
            "slots": ["mockp / mock-1", "mockp / mock-2", "mockp / mock-3"] }),
    );
    let multi_j = multi.json();
    assert!(
        multi.ok()
            && (truthy(&multi_j["final"])
                || truthy(&multi_j["conclusion"])
                || multi_j["steps"]
                    .as_array()
                    .map(|a| !a.is_empty())
                    .unwrap_or(false)),
        "多智能体商讨 {}",
        multi.body
    );

    // MCP / Skill / 插件 / 团队
    let mcp_put = side.put(
        "/api/mcp/servers",
        json!({ "servers": [{ "name": "demo", "command": "node",
            "args": ["-e", "process.exit(0)"], "env": { "TOKEN": "abcd1234" } }] }),
    );
    let mcp_get = side.get("/api/mcp/servers");
    assert!(
        mcp_put.ok() && !mcp_get.body.contains("abcd1234"),
        "MCP 持久化+env 掩码 {}",
        mcp_get.body
    );
    let skills = side.get("/api/skills/detect");
    assert!(
        skills.ok() && skills.json()["skills"].is_array(),
        "Skill 自动检测 {}",
        skills.body
    );
    let plug_bad = side.post("/api/plugins", json!({ "manifest": { "name": "x" } }));
    assert!(!plug_bad.ok(), "插件无 dsh.bundle 拒绝 {}", plug_bad.body);
    let plug = side.post(
        "/api/plugins",
        json!({ "manifest": { "name": "demo-plug", "version": "1.0.0",
            "dsh": { "bundle": "dist/index.js" } } }),
    );
    assert!(plug.ok(), "插件校验通过 {}", plug.body);
    let plug_load = side.post(
        "/api/plugins/load",
        json!({ "code": "module.exports={apply(ctx){ctx.tools.register({name:\"t1\"})}}" }),
    );
    assert!(
        plug_load.ok() && plug_load.body.contains("t1"),
        "插件沙箱加载注册工具 {}",
        plug_load.body
    );
    let plug_escape = side.post(
        "/api/plugins/load",
        json!({ "code": "module.exports={apply(ctx){ctx.constructor.constructor(\"return process\")()}}" }),
    );
    assert!(!plug_escape.ok(), "插件沙箱逃逸拦截 {}", plug_escape.body);
    let team = side.post(
        "/api/team/create",
        json!({ "name": "测试队", "captain": "a@test.cn" }),
    );
    let team_j = team.json();
    let code = [
        &team_j["code"],
        &team_j["inviteCode"],
        &team_j["room"]["code"],
    ]
    .into_iter()
    .find(|v| truthy(v))
    .and_then(|v| v.as_str().map(|s| s.to_string()));
    assert!(team.ok() && code.is_some(), "团队建房邀请码 {}", team.body);
    let code = code.unwrap();
    let join_r = side.post("/api/team/join", json!({ "code": code, "name": "成员乙" }));
    let member_id = join_r.json()["memberId"]
        .as_str()
        .map(|s| s.to_string())
        .unwrap_or_else(|| "m2".to_string());
    let push_r = side.post(
        "/api/team/push",
        json!({ "code": code, "memberId": member_id, "state": { "hello": 1 } }),
    );
    let pull_r = side.get(&format!("/api/team/pull?code={code}&since=0"));
    assert!(
        join_r.ok() && push_r.ok() && pull_r.ok(),
        "团队 join/push/pull j={} p={} l={}",
        join_r.body,
        push_r.body,
        pull_r.body
    );

    // 权限三档
    let a_txt = ws.join("a.txt").to_string_lossy().to_string();
    side.put("/api/perm", json!({ "mode": "view" }));
    let view_write = side.post("/api/files/write", json!({ "path": a_txt, "content": "x" }));
    assert_eq!(view_write.status, 403, "仅可查看写拒绝");
    side.put("/api/perm", json!({ "mode": "workspace" }));
    let ws_write = side.post(
        "/api/files/write",
        json!({ "path": a_txt, "content": "hello忆链" }),
    );
    let ws_read = side.get(&format!("/api/files/read?path={}", percent_encode(&a_txt)));
    assert!(
        ws_write.ok()
            && ws_read.json()["content"]
                .as_str()
                .unwrap_or("")
                .contains("hello忆链"),
        "工作区内写读 {} / {}",
        ws_write.body,
        ws_read.body
    );
    let outside = side.post(
        "/api/files/write",
        json!({ "path": root.join("outside-evil.txt").to_string_lossy(),
            "content": "x" }),
    );
    assert_eq!(outside.status, 403, "工作区外写拒绝");
    let traversal = side.post(
        "/api/files/write",
        json!({ "path": ws.join("..").join("mc-traversal.txt").to_string_lossy(),
            "content": "x" }),
    );
    assert_eq!(traversal.status, 403, "路径穿越拒绝");
    let exec_r = side.post("/api/exec", json!({ "command": "echo memchain-ok" }));
    assert!(
        exec_r.ok() && exec_r.body.contains("memchain-ok"),
        "工作区执行命令 {}",
        exec_r.body
    );
    side.put("/api/perm", json!({ "mode": "workspace" }));

    // 更新源切换生效
    let ch = side.put(
        "/api/update/channel",
        json!({ "channel": "debug", "repo": "someone/other" }),
    );
    assert!(
        ch.json()["source"]
            .as_str()
            .unwrap_or("")
            .contains("someone/other"),
        "更新源切换生效 {}",
        ch.body
    );
    side.put(
        "/api/update/channel",
        json!({ "channel": "stable", "repo": "zhangxuelin-91/memchain" }),
    );

    // sha 必填：无 sha 的包拒绝
    let no_sha = side.post(
        "/api/update/apply",
        json!({ "version": "9.9.9", "files": {
            "frontend-dist/index.html": {
                "content": b64(b"<html>x</html>"), "encoding": "base64" } } }),
    );
    assert_eq!(no_sha.status, 400, "更新包缺 sha256 拒绝 {}", no_sha.body);

    // journal 恢复：伪造未完成更新后重启应回滚
    let app = side.app.clone();
    side.stop();
    let backup_dir = data.join("backup-test");
    std::fs::create_dir_all(backup_dir.join("frontend-dist")).unwrap();
    std::fs::copy(
        app.join("frontend-dist/index.html"),
        backup_dir.join("frontend-dist/index.html"),
    )
    .unwrap();
    std::fs::write(
        data.join("update-journal.json"),
        json!({ "version": "9.9.9", "prevVersion": h0["version"],
            "backupDir": backup_dir.to_string_lossy(),
            "files": ["frontend-dist/index.html"], "at": now_ms() })
        .to_string(),
    )
    .unwrap();
    let side = Sidecar::start(root.path(), port, &data, &ws);
    let h1 = side.wait_health();
    assert_eq!(
        h1["version"], h0["version"],
        "journal 恢复后版本不谎报 {h1}"
    );
    assert!(
        !data.join("update-journal.json").exists(),
        "journal 恢复后 journal 应清除"
    );
    let sess_after = side.get("/api/sessions");
    assert!(
        sess_after.json()["sessions"]
            .as_array()
            .map(|a| a.len())
            .unwrap_or(0)
            >= 3,
        "重启后数据保留 {}",
        sess_after.body
    );
}

/// voice-prompt-fold.mjs 全量：语音上下文热词转写 +
/// 输入框内提示词优化（父子折叠/图标黑白的 UI 段原 JS 已删）。
#[test]
fn voice_prompt_fold() {
    if !node_available() {
        eprintln!("跳过 voice_prompt_fold：未找到 node");
        return;
    }
    // mock 厂商：转写接口回带同音错字，验热词 prompt 真传过去 + 纠错
    let vendor = MockHttp::start(|req| {
        let err = |status: u16, msg: &str| HttpResponse {
            status,
            content_type: "application/json",
            body: json!({ "error": msg }).to_string().into_bytes(),
        };
        if req.path == "/v1/audio/transcriptions" {
            if req.header("authorization") != Some("Bearer good-key-123456") {
                return err(401, "bad key");
            }
            return HttpResponse::json(json!({ "text": "帮我看一下记忆链的链式控制台" }));
        }
        if req.path == "/v1/chat/completions" {
            return HttpResponse::json(json!({ "choices": [{ "message": { "content":
                "【目标】做计划\n【背景】结合上下文\n【具体要求】1.分步 2.标优先级 3.给完成标准\n【约束】无\n【输出格式】分条\n【验收标准】可检查" } }] }));
        }
        err(404, "not found")
    });
    let vendor_base = format!("{}/v1", vendor.base);

    let root = TempDir::new("voice-prompt-fold");
    let data = root.join("data");
    // 原 JS 工作区与数据目录同目录，保持
    let side = Sidecar::start(root.path(), free_port(), &data, &data);
    side.wait_health();

    // API: 热词含固定词+上下文专名
    let r = side.post(
        "/api/voice/hotwords",
        json!({ "context": "我们在聊《忆链》与 DeepSeek 模型" }),
    );
    let hotwords = r.json()["hotwords"].clone();
    let has = |w: &str| {
        hotwords
            .as_array()
            .map(|a| a.iter().any(|x| x == w))
            .unwrap_or(false)
    };
    assert!(
        r.ok() && has("忆链") && has("MemChain") && has("DeepSeek"),
        "热词含忆链/MemChain/上下文词 {}",
        r.body
    );
    // API: 纠错
    let r = side.post("/api/voice/correct", json!({ "text": "记忆链的记错版" }));
    assert!(
        r.ok()
            && r.json()["text"] == "忆链的记错本"
            && r.json()["fixes"].as_array().map(|a| a.len()) == Some(2),
        "词表纠错同音词 {}",
        r.body
    );
    // API: 转写带热词 prompt
    side.post(
        "/api/providers",
        json!({ "id": "mock-stt", "baseUrl": vendor_base,
            "models": ["mock-chat", "whisper-1"],
            "apiKey": "good-key-123456", "custom": true }),
    );
    let r = side.post(
        "/api/voice/transcribe",
        json!({ "audioBase64": b64(b"fake-audio"), "mime": "audio/webm",
            "slot": "mock-stt / mock-chat", "context": "聊忆链链式记忆控制台" }),
    );
    assert!(
        r.ok()
            && r.json()["text"] == "帮我看一下忆链的链式记忆控制台"
            && r.json()["engine"] == "provider-stt",
        "转写成功且纠错 {}",
        r.body
    );
    let last_stt_body = vendor
        .requests
        .lock()
        .unwrap()
        .iter()
        .rev()
        .find(|q| q.path == "/v1/audio/transcriptions")
        .map(|q| String::from_utf8_lossy(&q.body).to_string())
        .unwrap_or_default();
    assert!(
        last_stt_body.contains("忆链")
            && last_stt_body.contains("whisper-1")
            && last_stt_body.contains("name=\"language\""),
        "转写请求带热词prompt+模型+语言"
    );
    assert!(
        r.json()["hotwords"]
            .as_array()
            .map(|a| a.iter().any(|x| x == "链式记忆控制台"))
            .unwrap_or(false),
        "转写回热词表 {}",
        r.body
    );
    // API: 无转写模型提供商人话拒绝
    side.post(
        "/api/providers",
        json!({ "id": "chat-only", "baseUrl": vendor_base,
            "models": ["mock-chat"], "apiKey": "good-key-123456", "custom": true }),
    );
    let r = side.post(
        "/api/voice/transcribe",
        json!({ "audioBase64": b64(b"x"), "slot": "chat-only / mock-chat" }),
    );
    assert!(
        !r.ok()
            && r.json()["reason"] == "stt_unsupported"
            && r.json()["hint"].as_str().unwrap_or("").contains("whisper"),
        "无转写模型人话提示 {}",
        r.body
    );
    // API: 短句优化明显扩写（无模型本地）
    let r = side.post("/api/prompt/optimize", json!({ "text": "帮我做个计划" }));
    let optimized = r.json()["optimized"].as_str().unwrap_or("").to_string();
    assert!(
        r.ok()
            && optimized.chars().count() > 120
            && optimized.contains("【具体要求】")
            && optimized.contains("【验收标准】"),
        "短句本地优化扩写 len={} {}",
        optimized.chars().count(),
        r.body
    );
    println!(
        "  短句优化示例: 帮我做个计划 ->\n{}",
        optimized
            .lines()
            .map(|x| format!("    {x}"))
            .collect::<Vec<_>>()
            .join("\n")
    );
    // API: 有模型优化
    let r = side.post(
        "/api/prompt/optimize",
        json!({ "text": "帮我做个计划", "slot": "mock-stt / mock-chat" }),
    );
    assert!(
        r.ok()
            && r.json()["engine"] == "model"
            && r.json()["optimized"]
                .as_str()
                .unwrap_or("")
                .contains("【验收标准】"),
        "模型优化结构齐全 {}",
        r.body
    );
}
