//! MCP 真工具环 + Skill/MCP 作用域后端强制集成：
//! core 二进制 + mock 提供商（function calling 三轮）+
//! 假 MCP stdio 服务器（node 脚本，tools/list + tools/call）。
//! 覆盖：作用域内工具真发现/真调用/结果回注、模型报作用域
//! 外工具被拒不执行、子对话自报扩大名单被父上限剔除
//! （越界服务器不 spawn）、作用域内服务器启动失败人话报错。
//! 无 node 时跳过（假 MCP 服务器靠 node 跑）。

mod common;

use common::{Core, Ctx, HttpResponse, MockHttp, TempDir};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};

const FAKE_MCP_JS: &str = r#"
const readline = require('readline');
const rl = readline.createInterface({ input: process.stdin });
let initialized = false;
rl.on('line', (line) => {
  let req; try { req = JSON.parse(line); } catch { return; }
  const reply = (result) => process.stdout.write(
    JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n');
  if (req.method === 'initialize') {
    reply({ protocolVersion: '2024-11-05',
      serverInfo: { name: 'fake-alpha', version: '1.0' } });
  } else if (req.method === 'notifications/initialized') {
    initialized = true;
  } else if (req.method === 'tools/list') {
    if (!initialized) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id,
        error: { code: -32000, message: 'missing initialized' } }) + '\n');
      return;
    }
    reply({ tools: [{ name: 'echo', description: '回声工具',
      inputSchema: { type: 'object',
        properties: { text: { type: 'string' } }, required: ['text'] } }] });
  } else if (req.method === 'tools/call') {
    const text = (req.params.arguments || {}).text || '';
    reply({ content: [{ type: 'text', text: 'echo:' + text }], isError: false });
  }
});
"#;

fn tool_call_response(id: &str, name: &str, args: &str) -> HttpResponse {
    HttpResponse::json(json!({
        "choices": [{
            "message": { "role": "assistant", "content": null,
                "tool_calls": [{ "id": id, "type": "function",
                    "function": { "name": name, "arguments": args } }] },
            "finish_reason": "tool_calls"
        }],
        "usage": { "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15 }
    }))
}

#[test]
fn mcp_tool_loop_with_scope_enforcement() {
    if std::process::Command::new("node")
        .arg("--version")
        .output()
        .map(|o| !o.status.success())
        .unwrap_or(true)
    {
        eprintln!("SKIP 无 node，假 MCP 服务器跑不起来");
        return;
    }
    // mock 提供商三轮：1) 报作用域外工具 ghost__echo
    // 2) 收到拒绝结果后改报 alpha__echo 3) 收到 echo 结果给正文
    let round = AtomicUsize::new(0);
    let mock = MockHttp::start(move |req| {
        let body = req.json();
        let n = round.fetch_add(1, Ordering::SeqCst);
        match n {
            0 => {
                // 工具表只含作用域内 alpha 的工具，不含 beta
                let tools = body["tools"].as_array().cloned().unwrap_or_default();
                assert_eq!(tools.len(), 1, "工具表应只有 alpha__echo: {body}");
                assert_eq!(tools[0]["function"]["name"], "alpha__echo");
                // 注入里明说 beta 越界剔除
                let sys = body["messages"]
                    .as_array()
                    .map(|ms| {
                        ms.iter()
                            .filter_map(|m| m["content"].as_str())
                            .collect::<Vec<_>>()
                            .join("\n")
                    })
                    .unwrap_or_default();
                assert!(sys.contains("beta") && sys.contains("只缩不扩"), "{sys}");
                tool_call_response("call_ghost", "ghost__echo", r#"{"text":"x"}"#)
            }
            1 => {
                let msgs = body["messages"].as_array().cloned().unwrap_or_default();
                let tool_msg = msgs
                    .iter()
                    .find(|m| m["role"] == "tool")
                    .expect("第二轮应带 tool 结果消息");
                assert_eq!(tool_msg["tool_call_id"], "call_ghost");
                assert!(
                    tool_msg["content"]
                        .as_str()
                        .unwrap_or("")
                        .contains("不在本会话 MCP 作用域内"),
                    "作用域外工具拒绝结果回注: {tool_msg}"
                );
                tool_call_response("call_echo", "alpha__echo", r#"{"text":"你好"}"#)
            }
            _ => {
                let msgs = body["messages"].as_array().cloned().unwrap_or_default();
                let tool_msgs: Vec<&Value> = msgs.iter().filter(|m| m["role"] == "tool").collect();
                assert_eq!(tool_msgs.len(), 2, "两轮工具结果都在: {msgs:?}");
                assert_eq!(tool_msgs[1]["content"], "echo:你好", "真调用结果回注");
                HttpResponse::json(json!({
                    "choices": [{ "message": { "role": "assistant",
                        "content": "工具说 echo:你好" }, "finish_reason": "stop" }],
                    "usage": { "total_tokens": 20 }
                }))
            }
        }
    });

    let tmp = TempDir::new("mcp-tool-loop");
    let fake = tmp.join("fake-mcp.js");
    std::fs::write(&fake, FAKE_MCP_JS).unwrap();
    let mut core = Core::spawn(tmp.path(), Ctx::Sidecar);

    // 父 p 只开 alpha；子 c 自报 alpha+beta（scope.set 收窄）
    core.op_body("sessions.create", json!({ "id": "p", "title": "父" }));
    core.op_body(
        "sessions.create",
        json!({ "id": "c", "title": "子", "parent": "p" }),
    );
    let r = core.op_body(
        "scope.set",
        json!({ "scopes": {
            "p": { "mcp": ["alpha"], "skills": [] },
            "c": { "mcp": ["alpha", "beta"], "skills": [] }
        } }),
    );
    assert!(r.ok(), "scope.set: {}", r.body);
    // alpha 真服务器（node 假 MCP）；beta 命令不存在——
    // 若越界 beta 被 spawn，连接必失败整轮报错
    let r = core.op_body(
        "mcp.servers.put",
        json!({ "servers": [
            { "name": "alpha", "command": "node",
              "args": [fake.to_string_lossy()], "env": {} },
            { "name": "beta", "command": "memchain-no-such-mcp-xyz",
              "args": [], "env": {} }
        ] }),
    );
    assert!(r.ok(), "mcp.servers.put: {}", r.body);
    core.op_body(
        "providers.upsert",
        json!({ "id": "mock", "baseUrl": format!("{}/v1", mock.base),
            "models": ["m"], "custom": true }),
    );

    // 子对话 chat 自报 alpha+beta：beta 被父上限剔除不 spawn，
    // alpha 工具真调用三轮后给正文
    let r = core.op_body(
        "chat.send",
        json!({
            "providerId": "mock", "model": "m", "sessionId": "c",
            "messages": [{ "role": "user", "content": "用工具回声你好" }],
            "scope": { "mcp": ["alpha", "beta"], "skills": [] }
        }),
    );
    assert!(r.ok(), "chat.send 工具环应成功: {}", r.body);
    let delta: String = r
        .events
        .iter()
        .filter_map(|e| e["content"].as_str())
        .collect();
    assert!(
        delta.contains("工具说 echo:你好"),
        "最终正文 delta: {delta}"
    );
    let reasoning: String = r
        .events
        .iter()
        .filter_map(|e| e["reasoningContent"].as_str())
        .collect();
    assert!(
        reasoning.contains("正在调用 MCP 工具"),
        "工具活动可见: {reasoning}"
    );

    // 作用域内服务器启动失败：人话报错不假装工具可用
    let r = core.op_body(
        "chat.send",
        json!({
            "providerId": "mock", "model": "m", "sessionId": "p",
            "messages": [{ "role": "user", "content": "hi" }],
            "scope": { "mcp": ["beta"], "skills": [] }
        }),
    );
    assert!(!r.ok(), "beta 启动失败应报错: {}", r.body);
    assert!(r.hint().contains("启动失败"), "hint: {}", r.hint());
}
