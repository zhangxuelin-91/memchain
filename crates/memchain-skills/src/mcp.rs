//! MCP 测试连接（sidecar `mcpTest` 迁移）：spawn 子进程、经
//! stdin 发 JSON-RPC `initialize`（protocolVersion 2024-11-05）、
//! 限时等 stdout 上 `id=1` 的 result、读 serverInfo、回收子进程。
//!
//! 口径与 sidecar 一致：命令为空报「先填启动命令」、spawn 失败
//! 报「启动失败：…」、8 秒无响应报「8 秒无响应：检查命令和
//! 参数是否正确」、成功报「连接成功：{name} {version}」；
//! 非 JSON 行、通知、其他 id 一律忽略继续等。两处增强：
//! - `id=1` 回 JSON-RPC error 时立即报「连接失败：…」
//!   （sidecar 会傻等到超时；服务器已明确拒绝，没必要等）；
//! - stderr 有排空线程（sidecar 只收集不设限；子进程往 stderr
//!   狂写时管道堵死会连 stdout 握手一起卡住）。
//!
//! env 语义同 sidecar：继承当前进程环境、请求 env 覆盖同名项。
//! 注意调用方纪律不变：env 值可能含密钥，只传给子进程、
//! 不落日志不回显（本模块不打印 env）。

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::sync::mpsc;
use std::time::Duration;

use serde_json::{json, Value};

/// MCP 测试请求（sidecar `POST /api/mcp/test` body + 版本/时限）。
#[derive(Debug, Clone)]
pub struct McpTestRequest {
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// initialize 的 clientInfo.version（sidecar 传代码 VERSION）。
    pub client_version: String,
    /// 握手时限，默认 8 秒（sidecar 口径）。
    pub timeout: Duration,
}

impl McpTestRequest {
    pub fn new(command: impl Into<String>, client_version: impl Into<String>) -> Self {
        McpTestRequest {
            command: command.into(),
            args: Vec::new(),
            env: BTreeMap::new(),
            client_version: client_version.into(),
            timeout: Duration::from_secs(8),
        }
    }
}

/// MCP 测试结果（sidecar `{ok, hint}` + 解析出的 serverInfo）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpTestResult {
    pub ok: bool,
    pub hint: String,
    pub server_name: Option<String>,
    pub server_version: Option<String>,
}

impl McpTestResult {
    fn fail(hint: String) -> Self {
        McpTestResult {
            ok: false,
            hint,
            server_name: None,
            server_version: None,
        }
    }
}

/// 执行一次 MCP initialize 握手测试。无论成败都回收子进程
/// （kill + wait，不留僵尸/残留进程占端口）。
pub fn mcp_test(req: &McpTestRequest) -> McpTestResult {
    if req.command.trim().is_empty() {
        return McpTestResult::fail("先填启动命令".to_string());
    }
    let mut cmd = std::process::Command::new(&req.command);
    cmd.args(&req.args)
        .envs(&req.env)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return McpTestResult::fail(format!("启动失败：{e}")),
    };
    // stderr 排空（防管道堵死），内容不回显（可能含密钥回声）
    if let Some(mut stderr) = child.stderr.take() {
        std::thread::spawn(move || {
            use std::io::Read;
            let mut sink = [0u8; 4096];
            while stderr.read(&mut sink).map(|n| n > 0).unwrap_or(false) {}
        });
    }
    let result = handshake(&mut child, req);
    let _ = child.kill();
    let _ = child.wait();
    result
}

fn handshake(child: &mut std::process::Child, req: &McpTestRequest) -> McpTestResult {
    let init = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": {"name": "memchain", "version": req.client_version},
        }
    });
    if let Some(stdin) = child.stdin.as_mut() {
        if writeln!(stdin, "{init}").is_err() || stdin.flush().is_err() {
            return McpTestResult::fail("启动失败：子进程 stdin 已关闭".to_string());
        }
    }
    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => return McpTestResult::fail("启动失败：子进程 stdout 不可用".to_string()),
    };
    // 读行线程 + recv_timeout 实现限时等待（std 无带超时的行读）
    let (tx, rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            match line {
                Ok(l) => {
                    if tx.send(l).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });
    let deadline = std::time::Instant::now() + req.timeout;
    loop {
        let remain = deadline.saturating_duration_since(std::time::Instant::now());
        if remain.is_zero() {
            return timeout_result(req.timeout);
        }
        match rx.recv_timeout(remain) {
            Ok(line) => {
                let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
                    continue; // 非 JSON 行忽略（启动横幅等）
                };
                if v.get("id").and_then(Value::as_i64) != Some(1) {
                    continue; // 通知/其他请求响应忽略
                }
                if let Some(result) = v.get("result") {
                    let info = result.get("serverInfo");
                    let name = info
                        .and_then(|i| i.get("name"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string());
                    let version = info
                        .and_then(|i| i.get("version"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string());
                    let hint = format!(
                        "连接成功：{} {}",
                        name.as_deref().unwrap_or("MCP 服务器"),
                        version.as_deref().unwrap_or("")
                    )
                    .trim()
                    .to_string();
                    return McpTestResult {
                        ok: true,
                        hint,
                        server_name: name,
                        server_version: version,
                    };
                }
                if let Some(error) = v.get("error") {
                    let msg = error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("服务器拒绝了 initialize");
                    return McpTestResult::fail(format!("连接失败：{msg}"));
                }
                // id=1 但既无 result 也无 error：继续等（sidecar 同）
            }
            Err(mpsc::RecvTimeoutError::Timeout) => return timeout_result(req.timeout),
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                // stdout 关闭 = 子进程已退出且没完成握手
                return McpTestResult::fail(
                    "启动失败：子进程已退出，未完成 MCP 握手（检查命令和参数）".to_string(),
                );
            }
        }
    }
}

fn timeout_result(timeout: Duration) -> McpTestResult {
    let secs = timeout.as_secs_f64();
    let shown = if secs.fract() == 0.0 {
        format!("{}", secs as u64)
    } else {
        format!("{secs}")
    };
    McpTestResult::fail(format!("{shown} 秒无响应：检查命令和参数是否正确"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 假 MCP 服务器入口：被 mcp_test 以 current_exe + 本测试名
    /// 过滤器 spawn 时（env MEMCHAIN_FAKE_MCP 标记模式），扮演
    /// MCP 服务器完成握手；正常 cargo test 跑到它时直接返回。
    /// harness 的输出行是非 JSON，会被握手解析忽略（正好覆盖
    /// 「启动横幅忽略」口径）。
    #[test]
    fn fake_mcp_server_entry() {
        let Ok(mode) = std::env::var("MEMCHAIN_FAKE_MCP") else {
            return;
        };
        use std::io::BufRead;
        let stdin = std::io::stdin();
        let mut line = String::new();
        let _ = stdin.lock().read_line(&mut line);
        // 校验 initialize 请求形状（不对就回 error 让外层测试失败）
        let req: Value = serde_json::from_str(line.trim()).unwrap_or(Value::Null);
        let shape_ok = req["method"] == "initialize"
            && req["id"] == 1
            && req["params"]["protocolVersion"] == "2024-11-05"
            && req["params"]["clientInfo"]["name"] == "memchain";
        println!(); // 结束 harness 的 "test ... " 同行前缀，让 JSON 独占一行
        match mode.as_str() {
            "ok" => {
                // 先吐横幅 + 通知 + 其他 id，再回 result
                println!("fake mcp server starting...");
                println!(r#"{{"jsonrpc":"2.0","method":"notifications/progress","params":{{}}}}"#);
                println!(
                    r#"{{"jsonrpc":"2.0","id":99,"result":{{"serverInfo":{{"name":"wrong"}}}}}}"#
                );
                if shape_ok {
                    println!(
                        r#"{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":"2024-11-05","serverInfo":{{"name":"fake-mcp","version":"1.2.3"}}}}}}"#
                    );
                } else {
                    println!(
                        r#"{{"jsonrpc":"2.0","id":1,"error":{{"code":-32600,"message":"bad initialize shape"}}}}"#
                    );
                }
            }
            "error" => {
                println!(
                    r#"{{"jsonrpc":"2.0","id":1,"error":{{"code":-32601,"message":"method not found"}}}}"#
                );
            }
            "no-server-info" => {
                println!(r#"{{"jsonrpc":"2.0","id":1,"result":{{}}}}"#);
            }
            "hang" => {
                std::thread::sleep(Duration::from_secs(30));
            }
            "exit" => {}
            "stderr-flood" => {
                // stderr 狂写 1MB：没有排空线程会堵死握手
                let chunk = "x".repeat(8192);
                for _ in 0..128 {
                    eprintln!("{chunk}");
                }
                println!(
                    r#"{{"jsonrpc":"2.0","id":1,"result":{{"serverInfo":{{"name":"flood","version":"0.1"}}}}}}"#
                );
            }
            _ => {}
        }
        let _ = std::io::stdout().flush();
    }

    fn fake_req(mode: &str) -> McpTestRequest {
        let exe = std::env::current_exe().unwrap();
        let mut req = McpTestRequest::new(exe.to_string_lossy().to_string(), "0.3.29");
        req.args = vec![
            "mcp::tests::fake_mcp_server_entry".to_string(),
            "--exact".to_string(),
            "--nocapture".to_string(),
            "--test-threads=1".to_string(),
        ];
        req.env
            .insert("MEMCHAIN_FAKE_MCP".to_string(), mode.to_string());
        req.timeout = Duration::from_secs(10);
        req
    }

    #[test]
    fn handshake_success_ignores_banner_and_notifications() {
        let r = mcp_test(&fake_req("ok"));
        assert!(r.ok, "hint={}", r.hint);
        assert_eq!(r.hint, "连接成功：fake-mcp 1.2.3");
        assert_eq!(r.server_name.as_deref(), Some("fake-mcp"));
        assert_eq!(r.server_version.as_deref(), Some("1.2.3"));
    }

    #[test]
    fn handshake_no_server_info_and_error_reply() {
        let r = mcp_test(&fake_req("no-server-info"));
        assert!(r.ok);
        assert_eq!(r.hint, "连接成功：MCP 服务器");
        let r = mcp_test(&fake_req("error"));
        assert!(!r.ok);
        assert_eq!(r.hint, "连接失败：method not found");
    }

    #[test]
    fn handshake_timeout_exit_and_stderr_flood() {
        let mut req = fake_req("hang");
        req.timeout = Duration::from_millis(600);
        let started = std::time::Instant::now();
        let r = mcp_test(&req);
        assert!(!r.ok);
        assert!(r.hint.contains("无响应"), "{}", r.hint);
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "超时必须回收子进程不干等"
        );
        let r = mcp_test(&fake_req("exit"));
        assert!(!r.ok);
        assert!(r.hint.contains("未完成 MCP 握手"), "{}", r.hint);
        let r = mcp_test(&fake_req("stderr-flood"));
        assert!(r.ok, "hint={}", r.hint);
    }

    #[test]
    fn empty_command_and_spawn_failure() {
        let r = mcp_test(&McpTestRequest::new("", "0.3.29"));
        assert_eq!(r.hint, "先填启动命令");
        let r = mcp_test(&McpTestRequest::new(
            "memchain-no-such-command-xyz",
            "0.3.29",
        ));
        assert!(!r.ok);
        assert!(r.hint.starts_with("启动失败："), "{}", r.hint);
    }
}
