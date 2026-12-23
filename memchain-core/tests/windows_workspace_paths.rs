//! Windows 工作区路径：假「旧 core」集成测（由
//! tests/windows-workspace-paths.mjs 等价迁移，23 项断言不弱化）。
//! 旧 core canonicalize workspace 为 \\?\ 形式、普通绝对路径
//! starts_with 必拒，模拟热更新换不了 core 的已装版本。断言：
//! workspace 内绝对路径转相对、默认 path/cwd 传 '.'、响应
//! workspace/path/cwd/hint 不露 \\?\、文件 content 原样不 scrub、
//! 工作区建不出来时回退数据目录下 workspace 并如实回报。
//! 纯字符串单测在 memchain-core sandbox（relativize/scrub）。

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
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

struct Resp {
    status: u16,
    body: String,
}

impl Resp {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body)
            .unwrap_or_else(|_| panic!("响应不是 JSON: {}", self.body))
    }
}

fn http(port: u16, method: &str, path: &str, body: Option<&Value>) -> Option<Resp> {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).ok()?;
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .ok()?;
    let payload = body.map(|b| b.to_string()).unwrap_or_default();
    let req = format!(
        "{method} {path} HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\nx-memchain-client: 1\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}",
        payload.len()
    );
    stream.write_all(req.as_bytes()).ok()?;
    let mut raw = String::new();
    stream.read_to_string(&mut raw).ok()?;
    let status: u16 = raw
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())?;
    let body = raw
        .split_once("\r\n\r\n")
        .map(|(_, b)| b.to_string())
        .unwrap_or_default();
    // chunked 传输时剥掉块长行（sidecar 用 content-length 为主，这里兜底）
    let body = if body.starts_with('{') || body.starts_with('[') {
        body
    } else {
        body.lines()
            .filter(|l| l.starts_with('{') || l.starts_with('['))
            .collect::<Vec<_>>()
            .join("\n")
    };
    Some(Resp { status, body })
}

struct Sidecar {
    child: Child,
    port: u16,
}

impl Sidecar {
    fn start(root: &Path, fake_core: &Path, log: &Path, data: &Path, ws: &Path) -> Sidecar {
        let port = free_port();
        let child = Command::new("node")
            .arg(root.join("sidecar/server.mjs"))
            .env("MEMCHAIN_PORT", port.to_string())
            .env("MEMCHAIN_CORE_BIN", fake_core)
            .env("MEMCHAIN_DISABLE_UPDATE", "1")
            .env("MEMCHAIN_DATA_DIR", data)
            .env("MEMCHAIN_WORKSPACE", ws)
            .env("FAKE_LOG", log)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("起 sidecar");
        let side = Sidecar { child, port };
        for _ in 0..60 {
            if let Some(r) = http(port, "GET", "/api/health", None) {
                if r.status == 200 {
                    return side;
                }
            }
            std::thread::sleep(Duration::from_millis(150));
        }
        panic!("sidecar health 未就绪");
    }
    fn get(&self, path: &str) -> Resp {
        http(self.port, "GET", path, None).expect("GET 应有响应")
    }
    fn post(&self, path: &str, body: Value) -> Resp {
        http(self.port, "POST", path, Some(&body)).expect("POST 应有响应")
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

const FAKE_CORE: &str = r#"#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const req = JSON.parse(line);
    appendFileSync(process.env.FAKE_LOG, JSON.stringify(req) + '\n');
    const canon = '\\\\?\\' + req.workspace;
    const body = req.body || {};
    const p = body.path ?? req.path;
    const cwd = body.cwd ?? req.cwd;
    const outside = (v) => typeof v === 'string' && v.startsWith('/')
      && !v.startsWith(canon);
    let out;
    if (req.op === 'app.startup')
      out = { ok: true, body: { logs: [], updateDisabled: true, pollBaseMs: 60000 } };
    else if (req.op === 'app.confirmPending') out = { ok: true, body: { logs: [] } };
    else if (req.op === 'app.health')
      out = { ok: true, body: { ok: true, workspace: canon, version: 'old' } };
    else if (req.op === 'perm.get')
      out = { ok: true, httpStatus: 200, body: { mode: 'workspace', workspace: canon } };
    else if (req.op.startsWith('files.') || req.op === 'exec.run') {
      const v = req.op === 'exec.run' ? cwd : p;
      if (outside(v))
        out = { ok: true, httpStatus: 403, body: { ok: false,
          hint: '当前是「工作区内修改」权限，只能访问工作区：' + canon + '（拒绝：' + v + '）' } };
      else if (req.op === 'files.list')
        out = { ok: true, httpStatus: 200, body: { path: v, workspace: canon, mode: 'workspace', files: [] } };
      else if (req.op === 'files.read')
        out = { ok: true, httpStatus: 200, body: { path: v, size: 3, content: '\\\\?\\C:\\keep-me' } };
      else if (req.op === 'files.write')
        out = { ok: true, httpStatus: 200, body: { path: v, bytes: 2 } };
      else
        out = { ok: true, httpStatus: 200, body: { ok: true, code: 0, out: '', err: '', cwd: v, mode: 'workspace' } };
    } else out = { ok: true, httpStatus: 200, body: { ok: true } };
    process.stdout.write(JSON.stringify(out) + '\n');
  }
});
"#;

#[test]
fn windows_workspace_paths_old_core_shim() {
    if !node_available() {
        eprintln!("无 node，跳过 sidecar 集成测");
        return;
    }
    let root = repo_root();
    let tmp = std::env::temp_dir().join(format!(
        "mc-winpath-rs-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis()
    ));
    let _ = std::fs::remove_dir_all(&tmp);
    std::fs::create_dir_all(&tmp).unwrap();
    let data_dir = tmp.join("data");
    let ws_dir = tmp.join("AppData").join("workspace");
    let ws = ws_dir.to_string_lossy().to_string();
    let log_path = tmp.join("core-requests.jsonl");
    let fake_core = tmp.join("fake-old-core.mjs");
    std::fs::write(&fake_core, FAKE_CORE).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake_core, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let reqs = |log: &Path| -> Vec<Value> {
        std::fs::read_to_string(log)
            .unwrap_or_default()
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    };
    let last_req = |log: &Path, op: &str| -> Value {
        reqs(log)
            .into_iter()
            .rev()
            .find(|r| r["op"] == op)
            .unwrap_or_else(|| panic!("缺 {op} 请求"))
    };

    let side = Sidecar::start(&root, &fake_core, &log_path, &data_dir, &ws_dir);
    let health = side.get("/api/health").json();
    assert_eq!(health["workspace"], json!(ws), "health workspace 普通形式: {health}");
    assert!(
        !health.to_string().contains(r"\\?\"),
        "health 不露 verbatim: {health}"
    );
    let perm = side.get("/api/perm").json();
    assert_eq!(perm["workspace"], json!(ws), "perm workspace 不露 verbatim: {perm}");

    // 默认 list：旧 core 默认回退绝对 workspace 必拒，sidecar 须显式传 '.'
    let r = side.get("/api/files/list").json();
    assert_eq!(r["path"], json!(ws), "默认 list 回显 workspace 根: {r}");
    assert_eq!(r["workspace"], json!(ws));
    assert_eq!(last_req(&log_path, "files.list")["path"], json!("."));

    let r = side
        .get(&format!(
            "/api/files/list?path={}",
            percent_encode(&format!("{ws}/sub"))
        ))
        .json();
    assert_eq!(r["path"], json!(format!("{ws}/sub")), "绝对子目录回显: {r}");
    assert_eq!(last_req(&log_path, "files.list")["path"], json!("sub"));

    let w = side
        .post(
            "/api/files/write",
            json!({ "path": format!("{ws}/attachments/x.txt"), "content": "hi" }),
        )
        .json();
    assert_eq!(w["path"], json!(format!("{ws}/attachments/x.txt")), "write 回显: {w}");
    assert_eq!(
        last_req(&log_path, "files.write")["body"]["path"],
        json!("attachments/x.txt")
    );

    let rd = side
        .get(&format!("/api/files/read?path={}", percent_encode("a.txt")))
        .json();
    assert_eq!(last_req(&log_path, "files.read")["path"], json!("a.txt"));
    assert_eq!(rd["content"], json!(r"\\?\C:\keep-me"), "content 不被 scrub");

    let ex = side.post("/api/exec", json!({ "command": "pwd" })).json();
    assert_eq!(ex["cwd"], json!(ws), "exec 缺省 cwd 回显 workspace: {ex}");
    assert_eq!(last_req(&log_path, "exec.run")["body"]["cwd"], json!("."));
    let ex = side
        .post(
            "/api/exec",
            json!({ "command": "pwd", "cwd": format!("{ws}/sub") }),
        )
        .json();
    assert_eq!(ex["cwd"], json!(format!("{ws}/sub")));
    assert_eq!(last_req(&log_path, "exec.run")["body"]["cwd"], json!("sub"));

    // workspace 外仍由 core 拒绝（sidecar 不越权），hint 不露 verbatim
    let out = side.get(&format!("/api/files/list?path={}", percent_encode("/etc")));
    assert_eq!(out.status, 403, "workspace 外仍被拒: {}", out.body);
    let out = out.json();
    assert_eq!(out["ok"], json!(false));
    let hint = out["hint"].as_str().unwrap_or("");
    assert!(!hint.contains(r"\\?\"), "hint 不露 verbatim: {hint}");
    assert!(hint.contains(&ws), "hint 带普通 workspace: {hint}");
    drop(side);

    // 工作区被同名文件占住：回退 data/workspace 并如实回报
    let blocked = tmp.join("blocked-workspace");
    std::fs::write(&blocked, "x").unwrap();
    let data2 = tmp.join("data2");
    let side2 = Sidecar::start(&root, &fake_core, &log_path, &data2, &blocked);
    let health = side2.get("/api/health").json();
    assert_eq!(
        health["workspace"],
        json!(data2.join("workspace").to_string_lossy().to_string()),
        "工作区不可用回退: {health}"
    );
    assert!(data2.join("workspace").exists());
    drop(side2);

    // 模型设置静态口径（紧凑布局 + 死控件修复）
    let psx = std::fs::read_to_string(root.join("app/src/components/ProviderSettings.tsx"))
        .unwrap();
    let css = std::fs::read_to_string(root.join("app/src/styles/settings.css")).unwrap();
    assert!(psx.contains("className=\"mp-page\"") && psx.contains("mp-addbar")
        && psx.contains("mp-form") && css.contains(".mp-page .mp-addbar"));
    assert!(psx.contains("＋ 第三方模型提供商") && psx.contains("＋ 自定义模型 API"));
    // 取消不被 busy 锁死；有未保存输入先二次确认再丢弃（0.3.43 反人类修复）
    assert!(psx.contains("确认放弃（丢弃输入）") && psx.contains("closeForm();"));
    assert!(!psx.contains("disabled={busy !== null}\n              onClick={() => {\n                const dirty"));
    assert!(psx.contains("已经添加过了") && psx.contains("改为编辑已有的"));
    assert!(css.contains("@media (max-width:560px)") && css.contains(".mp-page .mp-checks"));
    assert!(psx.contains("测试连接") && psx.contains("自动拉取模型")
        && psx.contains("model-check") && psx.contains("全不选"));

    let _ = std::fs::remove_dir_all(&tmp);
}
