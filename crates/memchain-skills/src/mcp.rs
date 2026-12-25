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

// ---------- MCP 真工具环：会话 + 作用域工具注册表 ----------
//
// mcp_test 只验握手；聊天工具环需要长会话：initialize ->
// notifications/initialized -> tools/list（分页）-> tools/call
// 多轮，轮末统一回收。作用域强制执行在注册表层：只 spawn
// 作用域内服务器、只暴露其工具，模型报出作用域外/不存在的
// 工具名一律拒绝（不 spawn、不调用、回人话错误给模型纠正）。

use crate::scope::ChatScope;

/// 一个已添加 MCP 服务器的启动配置（kv mcp-servers 行）。
/// env 可能含密钥：只传子进程，不落日志不回显。
#[derive(Debug, Clone)]
pub struct McpServerConfig {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

/// 发现到的一个工具。`qualified` 是给模型的唯一函数名
/// （服务器名__工具名，清洗到 OpenAI 工具名口径、去重）。
#[derive(Debug, Clone, PartialEq)]
pub struct McpTool {
    pub server: String,
    pub name: String,
    pub qualified: String,
    pub description: String,
    pub input_schema: Value,
}

/// 一次 tools/call 的结果（文本化后回注模型）。
#[derive(Debug, Clone, PartialEq)]
pub struct McpCallOutcome {
    pub text: String,
    pub is_error: bool,
}

/// 工具结果回注上限（字符）：防单个工具把上下文撑爆。
pub const MAX_TOOL_RESULT_CHARS: usize = 24_000;
/// 单服务器/全部工具数上限：防异常服务器灌爆工具表。
pub const MAX_TOOLS_PER_SERVER: usize = 64;
pub const MAX_TOOLS_TOTAL: usize = 128;

/// OpenAI 工具名清洗：只留 [A-Za-z0-9_-]，其余转下划线，
/// 上限 64 字符。中文服务器名会变下划线串，靠注册表映射
/// 表回查真名，不靠名字反解。
fn qualified_name(server: &str, tool: &str) -> String {
    let clean = |s: &str| -> String {
        s.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect()
    };
    let mut name = format!("{}__{}", clean(server), clean(tool));
    name.truncate(64);
    if name.is_empty() {
        name = "mcp_tool".to_string();
    }
    name
}

/// tools/call 结果文本化：content 里 text 分片拼接；图片/
/// 资源分片给占位说明（模型看不到二进制，不假装看过）；
/// structuredContent 附 JSON；isError 原样透传。
fn call_result_text(result: &Value) -> McpCallOutcome {
    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let mut parts: Vec<String> = Vec::new();
    if let Some(content) = result.get("content").and_then(Value::as_array) {
        for item in content {
            match item.get("type").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(t) = item.get("text").and_then(Value::as_str) {
                        parts.push(t.to_string());
                    }
                }
                Some("image") => parts.push("（工具返回了一张图片，当前通道不能把图片给模型看）".to_string()),
                Some("audio") => parts.push("（工具返回了一段音频，当前通道不能把音频给模型听）".to_string()),
                Some("resource") => {
                    let uri = item
                        .get("resource")
                        .and_then(|r| r.get("uri"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let text = item
                        .get("resource")
                        .and_then(|r| r.get("text"))
                        .and_then(Value::as_str);
                    match text {
                        Some(t) => parts.push(t.to_string()),
                        None => parts.push(format!("（工具返回了资源 {uri}，无文本内容）")),
                    }
                }
                Some(other) => parts.push(format!("（工具返回了 {other} 类型内容，未展开）")),
                None => {}
            }
        }
    }
    if let Some(structured) = result.get("structuredContent") {
        if !structured.is_null() {
            parts.push(structured.to_string());
        }
    }
    let mut text = parts.join("\n");
    if text.trim().is_empty() {
        text = if is_error {
            "工具执行失败（服务器没给错误详情）".to_string()
        } else {
            "（工具执行成功，无文本输出）".to_string()
        };
    }
    if text.chars().count() > MAX_TOOL_RESULT_CHARS {
        text = text.chars().take(MAX_TOOL_RESULT_CHARS).collect();
        text.push_str("\n…（工具结果已截断）");
    }
    McpCallOutcome { text, is_error }
}

/// 一个 MCP stdio 会话：子进程 + 行通道。Drop 即 kill+wait
/// 回收，不留残留进程。请求串行（聊天工具环本来串行），
/// 每请求独立超时；服务器反向请求（sampling 等）回
/// -32601 不支持，不挂死等它。
pub struct McpSession {
    server_name: String,
    child: std::process::Child,
    stdin: std::process::ChildStdin,
    rx: mpsc::Receiver<String>,
    next_id: i64,
    request_timeout: Duration,
}

impl McpSession {
    /// spawn + initialize 握手 + initialized 通知 + tools/list
    /// 全量发现（分页 cursor 跟到底，上限见常量）。任一步
    /// 失败回人话错误并回收子进程，不给半开会话。
    pub fn connect(
        cfg: &McpServerConfig,
        client_version: &str,
        connect_timeout: Duration,
        request_timeout: Duration,
    ) -> Result<(McpSession, Vec<McpTool>), String> {
        if cfg.command.trim().is_empty() {
            return Err(format!(
                "MCP 服务器「{}」没填启动命令：到设置 → 连接器补上，或在对话作用域里关掉它",
                cfg.name
            ));
        }
        let mut cmd = std::process::Command::new(&cfg.command);
        cmd.args(&cfg.args)
            .envs(&cfg.env)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "MCP 服务器「{}」启动失败：{e}（检查设置 → 连接器里的命令和参数）",
                cfg.name
            )
        })?;
        if let Some(mut stderr) = child.stderr.take() {
            std::thread::spawn(move || {
                use std::io::Read;
                let mut sink = [0u8; 4096];
                while stderr.read(&mut sink).map(|n| n > 0).unwrap_or(false) {}
            });
        }
        let stdin = match child.stdin.take() {
            Some(s) => s,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("MCP 服务器「{}」启动失败：stdin 不可用", cfg.name));
            }
        };
        let stdout = match child.stdout.take() {
            Some(s) => s,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("MCP 服务器「{}」启动失败：stdout 不可用", cfg.name));
            }
        };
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
        let mut session = McpSession {
            server_name: cfg.name.clone(),
            child,
            stdin,
            rx,
            next_id: 1,
            request_timeout: connect_timeout,
        };
        let init = session.request(
            "initialize",
            json!({
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "memchain", "version": client_version},
            }),
        )?;
        let _ = init;
        session.notify("notifications/initialized", json!({}))?;
        session.request_timeout = request_timeout;
        let tools = session.list_tools()?;
        Ok((session, tools))
    }

    fn send_line(&mut self, v: &Value) -> Result<(), String> {
        writeln!(self.stdin, "{v}")
            .and_then(|()| self.stdin.flush())
            .map_err(|_| {
                format!(
                    "MCP 服务器「{}」已退出（stdin 关闭），工具调用中断",
                    self.server_name
                )
            })
    }

    fn notify(&mut self, method: &str, params: Value) -> Result<(), String> {
        self.send_line(&json!({"jsonrpc": "2.0", "method": method, "params": params}))
    }

    /// 发一个请求并等同 id 响应：通知/横幅/其他 id 忽略；
    /// 服务器反向请求回 -32601；error 回人话；超时/退出报错。
    fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        self.send_line(&json!({
            "jsonrpc": "2.0", "id": id, "method": method, "params": params,
        }))?;
        let deadline = std::time::Instant::now() + self.request_timeout;
        loop {
            let remain = deadline.saturating_duration_since(std::time::Instant::now());
            if remain.is_zero() {
                return Err(format!(
                    "MCP 服务器「{}」{} 秒无响应（{method}），工具调用中断",
                    self.server_name,
                    self.request_timeout.as_secs()
                ));
            }
            match self.rx.recv_timeout(remain) {
                Ok(line) => {
                    let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
                        continue;
                    };
                    // 服务器反向请求：明确回不支持，别让它等
                    if v.get("method").is_some() && v.get("id").is_some() {
                        let rid = v.get("id").cloned().unwrap_or(Value::Null);
                        let _ = self.send_line(&json!({
                            "jsonrpc": "2.0", "id": rid,
                            "error": {"code": -32601, "message": "memchain 不支持服务器反向请求"},
                        }));
                        continue;
                    }
                    if v.get("id").and_then(Value::as_i64) != Some(id) {
                        continue;
                    }
                    if let Some(result) = v.get("result") {
                        return Ok(result.clone());
                    }
                    if let Some(error) = v.get("error") {
                        let msg = error
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("服务器拒绝了请求");
                        return Err(format!(
                            "MCP 服务器「{}」{method} 失败：{msg}",
                            self.server_name
                        ));
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    return Err(format!(
                        "MCP 服务器「{}」{} 秒无响应（{method}），工具调用中断",
                        self.server_name,
                        self.request_timeout.as_secs()
                    ));
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(format!(
                        "MCP 服务器「{}」已退出，未完成 {method}（检查命令和参数）",
                        self.server_name
                    ));
                }
            }
        }
    }

    fn list_tools(&mut self) -> Result<Vec<McpTool>, String> {
        let mut tools: Vec<McpTool> = Vec::new();
        let mut cursor: Option<String> = None;
        for _page in 0..10 {
            let params = match &cursor {
                Some(c) => json!({"cursor": c}),
                None => json!({}),
            };
            let result = self.request("tools/list", params)?;
            if let Some(items) = result.get("tools").and_then(Value::as_array) {
                for item in items {
                    let Some(name) = item
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    if tools.iter().any(|t: &McpTool| t.name == name) {
                        continue;
                    }
                    tools.push(McpTool {
                        server: self.server_name.clone(),
                        name: name.to_string(),
                        qualified: qualified_name(&self.server_name, name),
                        description: item
                            .get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .chars()
                            .take(1024)
                            .collect(),
                        input_schema: item
                            .get("inputSchema")
                            .cloned()
                            .filter(|v| v.is_object())
                            .unwrap_or_else(|| json!({"type": "object", "properties": {}})),
                    });
                    if tools.len() >= MAX_TOOLS_PER_SERVER {
                        break;
                    }
                }
            }
            cursor = result
                .get("nextCursor")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string());
            if cursor.is_none() || tools.len() >= MAX_TOOLS_PER_SERVER {
                break;
            }
        }
        Ok(tools)
    }

    /// 真调用一个工具。参数不是对象时按空对象传（MCP 口径
    /// arguments 应为对象；模型偶发传字符串时上层先解析）。
    pub fn call_tool(
        &mut self,
        tool: &str,
        arguments: Value,
    ) -> Result<McpCallOutcome, String> {
        let arguments = if arguments.is_object() {
            arguments
        } else if arguments.is_null() {
            json!({})
        } else {
            json!({"value": arguments})
        };
        let result = self.request(
            "tools/call",
            json!({"name": tool, "arguments": arguments}),
        )?;
        Ok(call_result_text(&result))
    }
}

impl Drop for McpSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// 作用域工具注册表：一轮聊天内作用域服务器的会话集合。
/// 构造时只连接作用域内的服务器（作用域外的配置连 spawn
/// 都不会发生）；execute 只认注册表里暴露过的 qualified
/// 名，作用域外/伪造工具名拒绝执行。
pub struct McpToolRegistry {
    sessions: Vec<McpSession>,
    tools: Vec<McpTool>,
}

impl McpToolRegistry {
    /// 按作用域连接：scope 名单里有、配置里没有的服务器
    /// 直接报错（开关不能假生效）；配置里有、作用域外的
    /// 不连接。任一作用域服务器启动/发现失败整轮报错明说，
    /// 不悄悄少一个工具让模型瞎编。
    pub fn connect_scoped(
        configs: &[McpServerConfig],
        scope: &ChatScope,
        client_version: &str,
    ) -> Result<McpToolRegistry, String> {
        let mut sessions = Vec::new();
        let mut tools: Vec<McpTool> = Vec::new();
        for name in &scope.mcp {
            let Some(cfg) = configs.iter().find(|c| &c.name == name) else {
                return Err(format!(
                    "本会话作用域启用了没添加的 MCP 服务器「{name}」：到设置 → 连接器添加它，或在对话右键 MCP 作用域里关掉它再发送"
                ));
            };
            let (session, found) = McpSession::connect(
                cfg,
                client_version,
                Duration::from_secs(10),
                Duration::from_secs(60),
            )?;
            sessions.push(session);
            for mut tool in found {
                if tools.len() >= MAX_TOOLS_TOTAL {
                    break;
                }
                // qualified 去重（清洗后撞名加序号后缀）
                if tools.iter().any(|t| t.qualified == tool.qualified) {
                    let base = tool.qualified.clone();
                    let mut i = 2;
                    loop {
                        let candidate = format!("{base}_{i}");
                        if !tools.iter().any(|t| t.qualified == candidate) {
                            tool.qualified = candidate;
                            break;
                        }
                        i += 1;
                    }
                }
                tools.push(tool);
            }
        }
        Ok(McpToolRegistry { sessions, tools })
    }

    pub fn tools(&self) -> &[McpTool] {
        &self.tools
    }

    pub fn is_empty(&self) -> bool {
        self.tools.is_empty()
    }

    /// OpenAI function calling 工具表（只含作用域内工具）。
    pub fn openai_tools(&self) -> Vec<Value> {
        self.tools
            .iter()
            .map(|t| {
                json!({
                    "type": "function",
                    "function": {
                        "name": t.qualified,
                        "description": if t.description.is_empty() {
                            format!("MCP 服务器「{}」的工具 {}", t.server, t.name)
                        } else {
                            t.description.clone()
                        },
                        "parameters": t.input_schema,
                    },
                })
            })
            .collect()
    }

    /// 执行模型报出的工具调用。qualified 不在注册表 =
    /// 作用域外或伪造：拒绝执行、回人话错误（is_error），
    /// 不 spawn 任何服务器。工具真失败（JSON-RPC error/
    /// 超时/退出）同样以 is_error 结果回注模型纠正，
    /// 不整轮聊天崩掉。
    /// `arguments_json` 为模型给的参数 JSON 字符串原文：
    /// 解析失败不调用工具、回 is_error 让模型改参数重试。
    pub fn execute(&mut self, qualified: &str, arguments_json: &str) -> McpCallOutcome {
        let arguments: Value = if arguments_json.trim().is_empty() {
            json!({})
        } else {
            match serde_json::from_str(arguments_json) {
                Ok(v) => v,
                Err(e) => {
                    return McpCallOutcome {
                        text: format!(
                            "工具「{qualified}」参数不是合法 JSON（{e}），未执行。请按工具参数 schema 重新给出 JSON 参数。"
                        ),
                        is_error: true,
                    };
                }
            }
        };
        let Some(tool) = self.tools.iter().find(|t| t.qualified == qualified).cloned()
        else {
            return McpCallOutcome {
                text: format!(
                    "工具「{qualified}」不在本会话 MCP 作用域内，未执行。只能调用本轮提供的工具列表里的工具。"
                ),
                is_error: true,
            };
        };
        let Some(session) = self
            .sessions
            .iter_mut()
            .find(|s| s.server_name == tool.server)
        else {
            return McpCallOutcome {
                text: format!("MCP 服务器「{}」会话已断开，工具未执行", tool.server),
                is_error: true,
            };
        };
        match session.call_tool(&tool.name, arguments) {
            Ok(outcome) => outcome,
            Err(hint) => McpCallOutcome {
                text: hint,
                is_error: true,
            },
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
        if mode == "tools" {
            fake_tools_server();
            return;
        }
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

    /// 假 MCP 工具服务器：多轮 JSON-RPC 循环。initialize ->
    /// tools/list 两页（cursor 分页）-> tools/call echo/fail。
    /// 校验 initialized 通知与 call 参数形状，不对就回 error
    /// 让外层断言失败。stdin EOF 即退出（会话回收口径）。
    fn fake_tools_server() {
        use std::io::BufRead;
        let stdin = std::io::stdin();
        let mut saw_initialized = false;
        println!(); // 结束 harness 同行前缀，JSON 独占一行
        for line in stdin.lock().lines() {
            let Ok(line) = line else { break };
            let Ok(req) = serde_json::from_str::<Value>(line.trim()) else {
                continue;
            };
            let id = req.get("id").cloned().unwrap_or(Value::Null);
            match req.get("method").and_then(Value::as_str) {
                Some("initialize") => {
                    println!(
                        r#"{{"jsonrpc":"2.0","id":{id},"result":{{"protocolVersion":"2024-11-05","serverInfo":{{"name":"fake-tools","version":"2.0"}}}}}}"#
                    );
                }
                Some("notifications/initialized") => saw_initialized = true,
                Some("tools/list") => {
                    if !saw_initialized {
                        println!(
                            r#"{{"jsonrpc":"2.0","id":{id},"error":{{"code":-32000,"message":"missing initialized notification"}}}}"#
                        );
                    } else if req["params"]["cursor"] == "page2" {
                        println!(
                            r#"{{"jsonrpc":"2.0","id":{id},"result":{{"tools":[{{"name":"fail","description":"总是失败","inputSchema":{{"type":"object","properties":{{}}}}}}]}}}}"#
                        );
                    } else {
                        println!(
                            r#"{{"jsonrpc":"2.0","id":{id},"result":{{"tools":[{{"name":"echo","description":"回声工具","inputSchema":{{"type":"object","properties":{{"text":{{"type":"string"}}}},"required":["text"]}}}}],"nextCursor":"page2"}}}}"#
                        );
                    }
                }
                Some("tools/call") => {
                    let name = req["params"]["name"].as_str().unwrap_or("");
                    let text = req["params"]["arguments"]["text"]
                        .as_str()
                        .unwrap_or("");
                    match name {
                        "echo" => println!(
                            r#"{{"jsonrpc":"2.0","id":{id},"result":{{"content":[{{"type":"text","text":"echo:{text}"}}],"isError":false}}}}"#
                        ),
                        "fail" => println!(
                            r#"{{"jsonrpc":"2.0","id":{id},"result":{{"content":[{{"type":"text","text":"工具内部爆炸"}}],"isError":true}}}}"#
                        ),
                        other => println!(
                            r#"{{"jsonrpc":"2.0","id":{id},"error":{{"code":-32602,"message":"unknown tool {other}"}}}}"#
                        ),
                    }
                }
                _ => {
                    if !id.is_null() {
                        println!(
                            r#"{{"jsonrpc":"2.0","id":{id},"error":{{"code":-32601,"message":"method not found"}}}}"#
                        );
                    }
                }
            }
            let _ = std::io::stdout().flush();
        }
    }

    fn fake_cfg(name: &str, mode: &str) -> McpServerConfig {
        let exe = std::env::current_exe().unwrap();
        let mut env = BTreeMap::new();
        env.insert("MEMCHAIN_FAKE_MCP".to_string(), mode.to_string());
        McpServerConfig {
            name: name.to_string(),
            command: exe.to_string_lossy().to_string(),
            args: vec![
                "mcp::tests::fake_mcp_server_entry".to_string(),
                "--exact".to_string(),
                "--nocapture".to_string(),
                "--test-threads=1".to_string(),
            ],
            env,
        }
    }

    #[test]
    fn registry_discovers_paginated_tools_and_calls_them() {
        let configs = vec![fake_cfg("alpha", "tools")];
        let scope = ChatScope::normalized(&["alpha".to_string()], &[]);
        let mut reg = McpToolRegistry::connect_scoped(&configs, &scope, "test").unwrap();
        let names: Vec<&str> = reg.tools().iter().map(|t| t.qualified.as_str()).collect();
        assert_eq!(names, vec!["alpha__echo", "alpha__fail"], "分页两页都发现");
        let tools_json = reg.openai_tools();
        assert_eq!(tools_json[0]["function"]["name"], "alpha__echo");
        assert_eq!(
            tools_json[0]["function"]["parameters"]["required"][0], "text",
            "inputSchema 原样进工具表"
        );
        // 真调用 + 结果回注文本
        let out = reg.execute("alpha__echo", r#"{"text":"你好"}"#);
        assert!(!out.is_error);
        assert_eq!(out.text, "echo:你好");
        // 工具 isError 原样透传
        let out = reg.execute("alpha__fail", "{}");
        assert!(out.is_error);
        assert_eq!(out.text, "工具内部爆炸");
        // 同一会话多轮调用（进程不重启）
        let out = reg.execute("alpha__echo", r#"{"text":"第二轮"}"#);
        assert_eq!(out.text, "echo:第二轮");
        // 参数不是合法 JSON：不调用、回错误让模型纠正
        let out = reg.execute("alpha__echo", "{text:");
        assert!(out.is_error && out.text.contains("不是合法 JSON"), "{}", out.text);
    }

    #[test]
    fn registry_never_spawns_or_calls_out_of_scope() {
        // 作用域外服务器命令根本不存在：若被 spawn 必报错，
        // connect 成功即证明没 spawn；其工具名执行被拒绝。
        let mut ghost = fake_cfg("ghost", "tools");
        ghost.command = "memchain-no-such-mcp-command-xyz".to_string();
        let configs = vec![fake_cfg("alpha", "tools"), ghost];
        let scope = ChatScope::normalized(&["alpha".to_string()], &[]);
        let mut reg = McpToolRegistry::connect_scoped(&configs, &scope, "test").unwrap();
        assert!(reg.tools().iter().all(|t| t.server == "alpha"));
        for forged in ["ghost__echo", "alpha__nope", "rm_rf"] {
            let out = reg.execute(forged, "{}");
            assert!(out.is_error, "{forged}");
            assert!(out.text.contains("不在本会话 MCP 作用域内"), "{}", out.text);
        }
        // 作用域里有、配置里没有：整轮报错不假生效
        let scope = ChatScope::normalized(&["missing".to_string()], &[]);
        let err = McpToolRegistry::connect_scoped(&configs, &scope, "test")
            .err()
            .unwrap();
        assert!(err.contains("没添加的 MCP"), "{err}");
        // 作用域内服务器启动失败：人话报错
        let mut broken = fake_cfg("broken", "tools");
        broken.command = "memchain-no-such-mcp-command-xyz".to_string();
        let scope = ChatScope::normalized(&["broken".to_string()], &[]);
        let err = McpToolRegistry::connect_scoped(&[broken], &scope, "test")
            .err()
            .unwrap();
        assert!(err.contains("启动失败"), "{err}");
    }

    #[test]
    fn call_result_text_shapes_and_truncation() {
        let out = call_result_text(&json!({
            "content": [
                {"type": "text", "text": "第一行"},
                {"type": "image", "data": "base64..."},
                {"type": "resource", "resource": {"uri": "file:///x", "text": "资源正文"}},
            ],
            "structuredContent": {"n": 1},
            "isError": false,
        }));
        assert!(out.text.contains("第一行"));
        assert!(out.text.contains("图片"), "图片占位明说: {}", out.text);
        assert!(out.text.contains("资源正文"));
        assert!(out.text.contains(r#"{"n":1}"#));
        let empty = call_result_text(&json!({"content": [], "isError": true}));
        assert!(empty.is_error && empty.text.contains("执行失败"));
        let long = call_result_text(&json!({
            "content": [{"type": "text", "text": "长".repeat(30_000)}],
        }));
        assert!(long.text.chars().count() <= MAX_TOOL_RESULT_CHARS + 20);
        assert!(long.text.contains("已截断"));
        // qualified 清洗：中文/空格转下划线、上限 64
        assert_eq!(qualified_name("文件 服务", "read file"), "_______read_file");
        assert!(qualified_name(&"a".repeat(80), "t").len() <= 64);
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
