//! memchain-core CLI：stdin 一行 JSON 请求 → stdout 一行 JSON 响应。
//!
//! 零依赖（手写最小 JSON 解析/转义，中文 UTF-8 原样输出不转 `\u`）。
//! 持续读行直到 EOF，每行请求回一行响应并立即 flush，因此既可单次
//! `echo '{...}' | memchain-core`，也可由 sidecar/壳长驻子进程逐行调用。
//!
//! 协议（perm 缺省 `workspace`；除 health 外 workspace 必填）：
//! - `{"op":"health"}`
//!   → `{"ok":true,"op":"health","name":"memchain-core","version":"0.1.0","perms":["view","workspace","full"]}`
//! - `{"op":"list","path":"子目录(可空)","perm":"view|workspace|full","workspace":"/abs/ws"}`
//!   → `{"ok":true,"entries":[{"name":"a.txt","isDir":false,"size":3}]}`
//! - `{"op":"read","path":"a.txt","perm":..,"workspace":..}`
//!   → `{"ok":true,"content":"..."}`
//! - `{"op":"write","path":"a.txt","content":"...","perm":..,"workspace":..}`
//!   → `{"ok":true,"bytes":3}`
//! - `{"op":"exec","command":"printf hi","cwd":"子目录(可选)","timeoutMs":30000,"perm":..,"workspace":..}`
//!   → `{"ok":true,"code":0,"stdout":"hi","stderr":"","timedOut":false,"truncated":false}`
//!   （命令非零退出仍是 ok:true，看 code；超时 code 为 null 且 timedOut:true）
//! - `{"op":"memory.search","query":"青岚计划的经费额度","limit":8,"mode":"hybrid|bm25",`
//!   `"nodes":[节点行...],"mistakes":[记错行...],"sessionIds":["s1"]|null,`
//!   `"boosts":{"nodeId":1.12},"prefetchIds":["nodeId"]}`
//!   → `{"ok":true,"engine":"rust","results":[{节点字段...,rank,bm25,vec,vecSrc,...}]}`
//!   （节点/记错字段与 sidecar DB 行一致；boosts/prefetchIds 为 SLC 状态传入，可省略；
//!   不需要 workspace/perm，纯计算不碰文件）
//! - 数据路由（会话/消息/节点/记错本 CRUD，sidecar 薄转发）：
//!   `{"op":"sessions.list|create|patch|delete","dbPath":"/abs/memchain.db",...}`、
//!   `messages.list|post`、`nodes.list|patch|delete`、`mistakes.list|create|delete`、
//!   `providers.list|upsert|delete`、`plugins.list|create|delete`、`state.get|put`、`memory.rebalance`；
//!   请求体放 `body`，响应字段与 sidecar 原路由一致，失败带 `status`/`hint`。
//! - 账号/团队/共享/任务/MCP（同上薄转发，字段与 sidecar 原路由一致）：
//!   `auth.code.issue|verify|revoke`、`auth.register|login`（验证码与 token
//!   状态存 core 进程内；issue 响应带明文 `code` 仅供 sidecar 本地通道
//!   发信，sidecar 必须剥掉再回 HTTP；`body.mailConfigured:false` 时
//!   issue/register 按原路由回 503 不发码/不验码）、
//!   `team.create|join|push|pull`（房间状态落 kv `team-rooms-state`，
//!   队长重启后自动恢复成员/事件/seq；create/pull 需 dbPath）、
//!   `share.organize|groups|delete`、`tasks.get|put|tick|fires`
//!   （自动化任务调度：tick 按规则触发到期任务并记 `automation-fires`，
//!   fires 先 tick 再回 since 之后的触发记录；请求带 `tzOffsetMin`
//!   本机时区偏移分钟）、`mcp.servers.get|put`（kv 存储，get 的
//!   MCP env 值脱敏口径与原路由一致）。
//! - 模型/多智能体/语音/发信（密钥随请求传入，不落盘不回显；
//!   字段可放顶层或 `body`，`id` 原样回显）：
//!   `{"op":"chat.complete","slot":"custom / m1"|"providerId"+"model",`
//!   `"baseUrl":..,"apiKey":..,"providers":[{id,baseUrl,apiKey}],`
//!   `"messages":[{role,content}],"temperature":..,"stream":false}`
//!   → `{"ok":true,"op":"chat.complete","text":..,"finishReason":..,"usage":..}`
//!   `stream:true` 时逐行回 `{"event":"delta","seq":n,"content":..}` 事件行，
//!   终局一行 `{"event":"done","text":聚合全文,..}`（失败终局
//!   `{"ok":false,"event":"error","status":..,"hint":..}`）；
//!   不带 stream 仍是一请求一行，旧调用方不受影响。
//!   `{"op":"multi.run","slots":["p / m",..],"providers":[...],`
//!   `"mode":"auto|discuss|split|single","durationMin":30,"task":..,"stream":false}`
//!   → `{"ok":true,"mode":"discuss","steps":[{agent,phase,text}],"final":..}`
//!   （stream:true 时每步先回 `{"event":"step",..}` 行，终局 done 行同上）。
//!   `{"op":"voice.transcribe","providerId":..,"baseUrl":..,"apiKey":..,`
//!   `"models":[..],"audioBase64":..,"mime":"audio/webm","context":..}`
//!   → `{"ok":true,"text":纠错后,"rawText":..,"fixes":[..],"engine":"provider-stt","model":..,"hotwords":[..]}`
//!   `{"op":"mail.send","host":"smtp.qq.com","port":465,"ssl":true,`
//!   `"starttls":false,"user":..,"pass":..,"from":..,"to":..,"subject":..,"text":..}`
//!   → `{"ok":true}`（未填 user/pass 回 503 mail_not_configured）。
//! - 更新执行器（kv 落点归 sidecar，字段可放顶层或 body）：
//!   `{"op":"update.apply","pkg":{"version":"0.3.31","files":{"sidecar/server.mjs":{...},`
//!   `"frontend-dist/assets/app.js":{...}}},"currentVersion":"0.3.30","allowDowngrade":false,`
//!   `"dataDir":"/abs/data","appRoot":"/abs/app","nodePath":"/abs/node"}`
//!   → `{"ok":true,"op":"update.apply","engine":"rust","version":..,"prevVersion":..,`
//!   `"files":[..],"backupDir":..,"needRestart":bool,"confirmed":bool,"at":毫秒}`
//!   （nodePath 有值时新 sidecar 先冒烟；失败带 status/hint）
//!   `{"op":"update.rollback","lastBackupDir":..,"currentVersion":..,"prevVersion":..,`
//!   `"codeVersion":..,"appRoot":..}` → `{"ok":true,"version":..,"fromVersion":..,`
//!   `"needRestart":bool,"ignoreVersion":..|null}`
//!   `{"op":"update.recover","dataDir":..,"codeVersion":..,"appRoot":..}`
//!   → `{"ok":true,"recovered":bool,"prevVersion":..,"ignoreVersion":..|null,`
//!   `"rolledBackSidecar":bool}`
//! - 记忆提炼（纯计算）：
//!   `{"op":"memory.extract","sessionId":"s1","messages":[{"role":"user","text":..,"created":毫秒}],`
//!   `"existingBodies":[已有节点正文..],"parentId":"n0"|null}`
//!   → `{"ok":true,"engine":"rust","nodes":[{"title":..,"body":..,"kind":..,"tags":[..],`
//!   `"sem_keys":[..],"score":n,"layer":"L1","parentIndex":-1|上一新节点下标,"created":毫秒}]}`
//!   （不回 id，sidecar 生成 id 后按 parentIndex 串父链）
//!   `{"op":"memory.summarize","text":..,"role":"user"}`
//!   → `{"ok":true,"engine":"rust","title":..,"body":..,"breakthrough":bool,"score":n}`
//! - `{"op":"prompt.optimize","text":"帮我写个排序函数"}`
//!   → `{"ok":true,"engine":"rust-local-rules","optimized":"【目标】...",`
//!   `"intent":"写代码","goal":..,"constraints":[..],"format":..,"defaultOut":..}`
//! - 任何失败 → `{"ok":false,"error":"平实中文原因"}`
//!
//! 权限三档语义完全复用库内 [`memchain_core::Sandbox`]：view 拒写/拒执行，
//! workspace 限工作区内读写与 exec cwd，full 放行；`..` 穿越与符号链接
//! 逃逸在 workspace 档被拦截。相对 path 以 workspace 为基准。
//! 注意：构造 Sandbox 会确保 workspace 目录存在（不存在则创建）。

use std::io::{self, BufRead, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use std::collections::{HashMap, HashSet};

use memchain_core::schedule::{latest_at_or_before, next_after, parse_rule};
use memchain_core::{PermissionMode, Sandbox};
use memchain_memory::{
    local_optimize_prompt, search_memory, summarize_node, Mistake, Node, SearchHit, SearchMode,
    SearchOptions,
};

/// HTTP 路由编排 op（sidecar 薄层化后业务全在此长驻服务）。
mod routes;

// ---------- 最小 JSON 值 ----------

#[derive(Debug, Clone, PartialEq)]
enum Json {
    Null,
    Bool(bool),
    /// 原始数字文本，避免浮点格式化问题。
    Num(String),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

impl Json {
    fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Obj(pairs) => pairs.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }
    fn as_str(&self) -> Option<&str> {
        match self {
            Json::Str(s) => Some(s),
            _ => None,
        }
    }
    fn as_arr(&self) -> Option<&[Json]> {
        match self {
            Json::Arr(items) => Some(items),
            _ => None,
        }
    }
    fn as_f64(&self) -> Option<f64> {
        match self {
            Json::Num(n) => n.parse::<f64>().ok(),
            Json::Str(s) => s.parse::<f64>().ok(),
            _ => None,
        }
    }
    fn to_line(&self) -> String {
        let mut out = String::new();
        self.write_to(&mut out);
        out
    }
    fn write_to(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::Num(n) => out.push_str(n),
            Json::Str(s) => write_json_string(s, out),
            Json::Arr(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    item.write_to(out);
                }
                out.push(']');
            }
            Json::Obj(pairs) => {
                out.push('{');
                for (i, (k, v)) in pairs.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write_json_string(k, out);
                    out.push(':');
                    v.write_to(out);
                }
                out.push('}');
            }
        }
    }
}

/// JSON 字符串转义：只转必须转的，中文等非 ASCII 原样 UTF-8 输出；
/// 控制字符转义保证响应永远是单行。
fn write_json_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
}

// ---------- 最小 JSON 解析 ----------

struct Parser {
    chars: Vec<char>,
    pos: usize,
}

impl Parser {
    fn parse(text: &str) -> Result<Json, String> {
        let mut p = Parser {
            chars: text.chars().collect(),
            pos: 0,
        };
        p.skip_ws();
        let v = p.value(0)?;
        p.skip_ws();
        if p.pos != p.chars.len() {
            return Err(format!(
                "JSON 解析失败：第 {} 个字符后有多余内容",
                p.pos + 1
            ));
        }
        Ok(v)
    }

    fn peek(&self) -> Option<char> {
        self.chars.get(self.pos).copied()
    }

    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(' ' | '\t' | '\n' | '\r')) {
            self.pos += 1;
        }
    }

    fn expect(&mut self, c: char) -> Result<(), String> {
        if self.peek() == Some(c) {
            self.pos += 1;
            Ok(())
        } else {
            Err(format!(
                "JSON 解析失败：期望 '{c}'，在第 {} 个字符处",
                self.pos + 1
            ))
        }
    }

    fn value(&mut self, depth: usize) -> Result<Json, String> {
        if depth > 64 {
            return Err("JSON 解析失败：嵌套太深".to_string());
        }
        match self.peek() {
            Some('{') => {
                self.pos += 1;
                let mut pairs = Vec::new();
                self.skip_ws();
                if self.peek() == Some('}') {
                    self.pos += 1;
                    return Ok(Json::Obj(pairs));
                }
                loop {
                    self.skip_ws();
                    let key = match self.value(depth + 1)? {
                        Json::Str(s) => s,
                        _ => return Err("JSON 解析失败：对象键必须是字符串".to_string()),
                    };
                    self.skip_ws();
                    self.expect(':')?;
                    self.skip_ws();
                    let val = self.value(depth + 1)?;
                    pairs.push((key, val));
                    self.skip_ws();
                    match self.peek() {
                        Some(',') => self.pos += 1,
                        Some('}') => {
                            self.pos += 1;
                            return Ok(Json::Obj(pairs));
                        }
                        _ => return Err("JSON 解析失败：对象里期望 ',' 或 '}'".to_string()),
                    }
                }
            }
            Some('[') => {
                self.pos += 1;
                let mut items = Vec::new();
                self.skip_ws();
                if self.peek() == Some(']') {
                    self.pos += 1;
                    return Ok(Json::Arr(items));
                }
                loop {
                    self.skip_ws();
                    items.push(self.value(depth + 1)?);
                    self.skip_ws();
                    match self.peek() {
                        Some(',') => self.pos += 1,
                        Some(']') => {
                            self.pos += 1;
                            return Ok(Json::Arr(items));
                        }
                        _ => return Err("JSON 解析失败：数组里期望 ',' 或 ']'".to_string()),
                    }
                }
            }
            Some('"') => Ok(Json::Str(self.string()?)),
            Some('t') => self.literal("true", Json::Bool(true)),
            Some('f') => self.literal("false", Json::Bool(false)),
            Some('n') => self.literal("null", Json::Null),
            Some(c) if c == '-' || c.is_ascii_digit() => self.number(),
            _ => Err(format!(
                "JSON 解析失败：第 {} 个字符处不是合法的值",
                self.pos + 1
            )),
        }
    }

    fn literal(&mut self, word: &str, val: Json) -> Result<Json, String> {
        for c in word.chars() {
            if self.peek() != Some(c) {
                return Err(format!("JSON 解析失败：期望 {word}"));
            }
            self.pos += 1;
        }
        Ok(val)
    }

    fn number(&mut self) -> Result<Json, String> {
        let start = self.pos;
        if self.peek() == Some('-') {
            self.pos += 1;
        }
        match self.peek() {
            Some('0') => self.pos += 1,
            Some(c) if c.is_ascii_digit() => {
                while matches!(self.peek(), Some(c) if c.is_ascii_digit()) {
                    self.pos += 1;
                }
            }
            _ => return Err("JSON 解析失败：数字不合法".to_string()),
        }
        if self.peek() == Some('.') {
            self.pos += 1;
            if !matches!(self.peek(), Some(c) if c.is_ascii_digit()) {
                return Err("JSON 解析失败：数字小数部分不合法".to_string());
            }
            while matches!(self.peek(), Some(c) if c.is_ascii_digit()) {
                self.pos += 1;
            }
        }
        if matches!(self.peek(), Some('e' | 'E')) {
            self.pos += 1;
            if matches!(self.peek(), Some('+' | '-')) {
                self.pos += 1;
            }
            if !matches!(self.peek(), Some(c) if c.is_ascii_digit()) {
                return Err("JSON 解析失败：数字指数部分不合法".to_string());
            }
            while matches!(self.peek(), Some(c) if c.is_ascii_digit()) {
                self.pos += 1;
            }
        }
        Ok(Json::Num(self.chars[start..self.pos].iter().collect()))
    }

    fn hex4(&mut self) -> Result<u32, String> {
        let mut v: u32 = 0;
        for _ in 0..4 {
            let c = self
                .peek()
                .ok_or_else(|| "JSON 解析失败：\\u 转义不完整".to_string())?;
            let d = c
                .to_digit(16)
                .ok_or_else(|| "JSON 解析失败：\\u 转义不是十六进制".to_string())?;
            v = v * 16 + d;
            self.pos += 1;
        }
        Ok(v)
    }

    fn string(&mut self) -> Result<String, String> {
        self.expect('"')?;
        let mut out = String::new();
        loop {
            let c = self
                .peek()
                .ok_or_else(|| "JSON 解析失败：字符串没有结尾引号".to_string())?;
            self.pos += 1;
            match c {
                '"' => return Ok(out),
                '\\' => {
                    let e = self
                        .peek()
                        .ok_or_else(|| "JSON 解析失败：转义不完整".to_string())?;
                    self.pos += 1;
                    match e {
                        '"' => out.push('"'),
                        '\\' => out.push('\\'),
                        '/' => out.push('/'),
                        'b' => out.push('\u{08}'),
                        'f' => out.push('\u{0c}'),
                        'n' => out.push('\n'),
                        'r' => out.push('\r'),
                        't' => out.push('\t'),
                        'u' => {
                            let hi = self.hex4()?;
                            if (0xD800..0xDC00).contains(&hi) {
                                // 高代理必须跟 \u 低代理
                                if self.peek() == Some('\\') {
                                    self.pos += 1;
                                    self.expect('u')?;
                                    let lo = self.hex4()?;
                                    if !(0xDC00..0xE000).contains(&lo) {
                                        return Err("JSON 解析失败：\\u 代理对不合法".to_string());
                                    }
                                    let cp = 0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00);
                                    out.push(
                                        char::from_u32(cp).ok_or_else(|| {
                                            "JSON 解析失败：码点不合法".to_string()
                                        })?,
                                    );
                                } else {
                                    return Err("JSON 解析失败：\\u 高代理缺少低代理".to_string());
                                }
                            } else if (0xDC00..0xE000).contains(&hi) {
                                return Err("JSON 解析失败：\\u 低代理单独出现".to_string());
                            } else {
                                out.push(
                                    char::from_u32(hi)
                                        .ok_or_else(|| "JSON 解析失败：码点不合法".to_string())?,
                                );
                            }
                        }
                        _ => return Err(format!("JSON 解析失败：未知转义 \\{e}")),
                    }
                }
                c if (c as u32) < 0x20 => {
                    return Err("JSON 解析失败：字符串里有未转义的控制字符".to_string());
                }
                c => out.push(c),
            }
        }
    }
}

// ---------- 请求处理 ----------

fn ok(pairs: Vec<(String, Json)>) -> Json {
    let mut all = vec![("ok".to_string(), Json::Bool(true))];
    all.extend(pairs);
    Json::Obj(all)
}

fn err(msg: impl Into<String>) -> Json {
    Json::Obj(vec![
        ("ok".to_string(), Json::Bool(false)),
        ("error".to_string(), Json::Str(msg.into())),
    ])
}

fn req_str<'a>(req: &'a Json, key: &str) -> Result<&'a str, Json> {
    match req.get(key) {
        Some(v) => v.as_str().ok_or_else(|| err(format!("{key} 必须是字符串"))),
        None => Err(err(format!("缺 {key}"))),
    }
}

fn opt_str<'a>(req: &'a Json, key: &str) -> Result<Option<&'a str>, Json> {
    match req.get(key) {
        None | Some(Json::Null) => Ok(None),
        Some(v) => v
            .as_str()
            .map(Some)
            .ok_or_else(|| err(format!("{key} 必须是字符串"))),
    }
}

fn sandbox_from(req: &Json) -> Result<Sandbox, Json> {
    let perm = opt_str(req, "perm")?.unwrap_or("workspace");
    let mode = PermissionMode::parse(perm).map_err(|e| err(e.to_string()))?;
    let workspace = req_str(req, "workspace")?;
    if workspace.is_empty() {
        return Err(err("workspace 不能为空"));
    }
    Sandbox::new(mode, workspace).map_err(|e| err(e.to_string()))
}

// ---------- 记忆引擎 op（memchain-memory） ----------

/// 数字输出：整数值不带小数点（与 JS JSON.stringify 口径一致）。
fn json_num(x: f64) -> Json {
    if x.is_finite() && x.fract() == 0.0 && x.abs() < 9e15 {
        Json::Num(format!("{}", x as i64))
    } else {
        Json::Num(format!("{x}"))
    }
}

fn field_str(obj: &Json, key: &str) -> String {
    obj.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

fn field_opt_str(obj: &Json, key: &str) -> Option<String> {
    obj.get(key).and_then(|v| v.as_str()).map(|s| s.to_string())
}

fn field_f64(obj: &Json, key: &str) -> f64 {
    obj.get(key).and_then(|v| v.as_f64()).unwrap_or(0.0)
}

/// tags/sem_keys：DB 行是 JSON 数组字符串，原样保留；传数组时序列化为
/// 同形态字符串；缺失/其他类型按空数组。
fn field_tags(obj: &Json, key: &str) -> String {
    match obj.get(key) {
        Some(Json::Str(s)) => s.clone(),
        Some(v @ Json::Arr(_)) => v.to_line(),
        _ => "[]".to_string(),
    }
}

fn node_from_json(v: &Json) -> Node {
    Node {
        id: field_str(v, "id"),
        session_id: field_str(v, "session_id"),
        title: field_str(v, "title"),
        body: field_str(v, "body"),
        kind: field_str(v, "kind"),
        tags: field_tags(v, "tags"),
        sem_keys: field_tags(v, "sem_keys"),
        score: field_f64(v, "score"),
        layer: field_str(v, "layer"),
        parent: field_opt_str(v, "parent"),
        created: field_f64(v, "created") as i64,
    }
}

fn mistake_from_json(v: &Json) -> Mistake {
    Mistake {
        id: field_str(v, "id"),
        node_id: field_opt_str(v, "node_id"),
        session_id: field_opt_str(v, "session_id"),
        wrong: field_str(v, "wrong"),
        correct: field_str(v, "correct"),
        source: field_str(v, "source"),
        created: field_f64(v, "created") as i64,
    }
}

/// 命中序列化：节点字段展开 + rank/bm25/vec/vecSrc + 可选标注，
/// 与 sidecar searchMemory 返回对象逐字段一致。
fn hit_to_json(h: &SearchHit) -> Json {
    let n = &h.node;
    let mut pairs: Vec<(String, Json)> = vec![
        ("id".into(), Json::Str(n.id.clone())),
        ("session_id".into(), Json::Str(n.session_id.clone())),
        ("title".into(), Json::Str(n.title.clone())),
        ("body".into(), Json::Str(n.body.clone())),
        ("kind".into(), Json::Str(n.kind.clone())),
        ("tags".into(), Json::Str(n.tags.clone())),
        ("sem_keys".into(), Json::Str(n.sem_keys.clone())),
        ("score".into(), json_num(n.score)),
        ("layer".into(), Json::Str(n.layer.clone())),
        (
            "parent".into(),
            n.parent.clone().map_or(Json::Null, Json::Str),
        ),
        ("created".into(), Json::Num(n.created.to_string())),
        ("rank".into(), json_num(h.rank)),
        ("bm25".into(), json_num(h.bm25)),
        ("vec".into(), json_num(h.vec)),
        ("vecSrc".into(), Json::Str(h.vec_src.clone())),
    ];
    pairs.push((
        "intentKeys".into(),
        Json::Arr(
            memchain_memory::intent_keys_of(n)
                .into_iter()
                .map(Json::Str)
                .collect(),
        ),
    ));
    if !h.shared_keys.is_empty() {
        pairs.push((
            "sharedKeys".into(),
            Json::Arr(h.shared_keys.iter().cloned().map(Json::Str).collect()),
        ));
    }
    if let Some(a) = &h.anchor_id {
        pairs.push(("anchorId".into(), Json::Str(a.clone())));
    }
    if let Some(t) = &h.temporal {
        pairs.push(("temporal".into(), Json::Str(t.clone())));
    }
    if let Some(hop) = h.chain_hop {
        pairs.push(("chainHop".into(), Json::Num(hop.to_string())));
    }
    if let Some(c) = &h.correction {
        pairs.push((
            "correction".into(),
            Json::Obj(vec![
                ("wrong".into(), Json::Str(c.wrong.clone())),
                ("correct".into(), Json::Str(c.correct.clone())),
                (
                    "source".into(),
                    Json::Str(c.source.clone().unwrap_or_default()),
                ),
            ]),
        ));
    }
    if let Some(c) = &h.mistake_blocked {
        pairs.push((
            "mistakeBlocked".into(),
            Json::Obj(vec![
                ("wrong".into(), Json::Str(c.wrong.clone())),
                ("correct".into(), Json::Str(c.correct.clone())),
            ]),
        ));
    }
    Json::Obj(pairs)
}

fn handle_memory_search(req: &Json) -> Json {
    let query = match opt_str(req, "query") {
        Ok(Some(q)) => q.to_string(),
        Ok(None) => match opt_str(req, "q") {
            Ok(q) => q.unwrap_or("").to_string(),
            Err(e) => return e,
        },
        Err(e) => return e,
    };
    // limit 口径与 JS 一致：缺省 8，非数字按 NaN 在引擎内钳制为 8
    let limit = match req.get("limit") {
        None | Some(Json::Null) => 8.0,
        Some(v) => v.as_f64().unwrap_or(f64::NAN),
    };
    let mode = match opt_str(req, "mode") {
        Ok(m) => SearchMode::parse(m.unwrap_or("hybrid")),
        Err(e) => return e,
    };
    let nodes: Vec<Node> = match req.get("nodes") {
        None | Some(Json::Null) => Vec::new(),
        Some(v) => match v.as_arr() {
            Some(items) => items.iter().map(node_from_json).collect(),
            None => return err("nodes 必须是数组"),
        },
    };
    let mistakes: Vec<Mistake> = match req.get("mistakes") {
        None | Some(Json::Null) => Vec::new(),
        Some(v) => match v.as_arr() {
            Some(items) => items.iter().map(mistake_from_json).collect(),
            None => return err("mistakes 必须是数组"),
        },
    };
    let session_ids: Option<HashSet<String>> = match req.get("sessionIds") {
        None | Some(Json::Null) => None,
        Some(v) => match v.as_arr() {
            Some(items) => Some(
                items
                    .iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect(),
            ),
            None => return err("sessionIds 必须是数组或 null"),
        },
    };
    let mut boosts: HashMap<String, f64> = HashMap::new();
    if let Some(Json::Obj(pairs)) = req.get("boosts") {
        for (k, v) in pairs {
            if let Some(w) = v.as_f64() {
                boosts.insert(k.clone(), w);
            }
        }
    }
    let prefetch_ids: HashSet<String> = match req.get("prefetchIds") {
        Some(v) => v
            .as_arr()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|x| x.as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default(),
        None => HashSet::new(),
    };
    let opts = SearchOptions {
        mode,
        session_ids,
        boosts,
        prefetch_ids,
        remote: None,
    };
    let hits = search_memory(&query, limit, &nodes, &mistakes, &opts);
    ok(vec![
        ("engine".into(), Json::Str("rust".into())),
        (
            "results".into(),
            Json::Arr(hits.iter().map(hit_to_json).collect()),
        ),
    ])
}

fn handle_prompt_optimize(req: &Json) -> Json {
    let text = match req_str(req, "text") {
        Ok(t) => t,
        Err(e) => return e,
    };
    let r = local_optimize_prompt(text);
    ok(vec![
        ("engine".into(), Json::Str("rust-local-rules".into())),
        ("optimized".into(), Json::Str(r.optimized)),
        ("intent".into(), Json::Str(r.intent)),
        ("goal".into(), Json::Str(r.goal)),
        (
            "constraints".into(),
            Json::Arr(r.constraints.into_iter().map(Json::Str).collect()),
        ),
        ("format".into(), Json::Str(r.format)),
        ("defaultOut".into(), Json::Str(r.default_out)),
    ])
}

// ---------- 更新执行器 op（memchain-update） ----------
//
// sidecar 热更新链路的执行段（apply 原子替换/手动回滚/journal
// 恢复）由 Rust 执行器承接：sidecar 负责下载包与 kv 落点
// （app-version/prev-app-version/last-backup/update-pending/
// update-ignore-version 按响应字段写），core 只做校验/冒烟/
// 备份/journal/替换/回滚落盘。appRoot 布局：
// frontend/index.html + sidecar/server.mjs + frontend-dist/...
// （白名单见 memchain_update::is_allowed_update_file）。
// 字段可放顶层或 body，id 原样回显；失败 err_op 带 status/hint。

/// 更新并发门（sidecar applyBusy 口径）：apply/rollback/recover
/// 同一时刻只跑一个，撞车明确报忙 409，不交错写文件。
fn update_gate() -> &'static memchain_update::ApplyGate {
    static GATE: OnceLock<memchain_update::ApplyGate> = OnceLock::new();
    GATE.get_or_init(memchain_update::ApplyGate::new)
}

fn handle_update_apply(req: &Json) -> Json {
    let op = "update.apply";
    let body = body_of(req);
    let id = op_id(req, &body);
    let pkg_json = match pick(req, &body, "pkg") {
        Some(v @ Json::Obj(_)) => v.clone(),
        _ => return err_op(op, &id, 400, None, None, "缺 pkg（更新包对象）"),
    };
    let version = pkg_json
        .get("version")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let files_obj = match pkg_json.get("files") {
        Some(Json::Obj(pairs)) if !pairs.is_empty() => pairs.clone(),
        _ => return err_op(op, &id, 400, None, None, "更新包为空"),
    };
    let mut files: std::collections::BTreeMap<String, memchain_update::PackageFile> =
        std::collections::BTreeMap::new();
    for (rel, f) in &files_obj {
        let content = match f.get("content").and_then(|v| v.as_str()) {
            Some(c) => c.to_string(),
            None => {
                return err_op(
                    op,
                    &id,
                    400,
                    None,
                    None,
                    format!("{rel} 内容缺失，已拒绝更新"),
                )
            }
        };
        let encoding = match f.get("encoding") {
            Some(v) if truthy(v) => js_string(v),
            _ => "utf8".to_string(),
        };
        let sha256 = f
            .get("sha256")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        files.insert(
            rel.clone(),
            memchain_update::PackageFile {
                content,
                encoding,
                sha256,
            },
        );
    }
    let pkg = memchain_update::UpdatePackage { version, files };
    let current_version = match pick_str(req, &body, &["currentVersion"]) {
        Some(v) => v,
        None => return err_op(op, &id, 400, None, None, "缺 currentVersion"),
    };
    let data_dir = match ctx_str(req, "dataDir") {
        Some(v) => std::path::PathBuf::from(v),
        None => return err_op(op, &id, 400, None, None, "缺 dataDir"),
    };
    let app_root = match ctx_str(req, "appRoot") {
        Some(v) => std::path::PathBuf::from(v),
        None => return err_op(op, &id, 400, None, None, "缺 appRoot"),
    };
    let allow_downgrade = pick_bool(req, &body, "allowDowngrade").unwrap_or(false);
    let targets = memchain_update::UpdateTargets::from_app_root(&app_root);
    // nodePath 有值时新 sidecar 先真冒烟（语法+启动+版本确认）
    let smoke_fn = ctx_str(req, "nodePath").map(|node| {
        let data_dir = data_dir.clone();
        move |buf: &[u8], pkg_version: &str| {
            memchain_update::smoke_test_sidecar(Path::new(&node), &data_dir, buf, pkg_version)
        }
    });
    let smoke: Option<&memchain_update::SmokeFn> =
        smoke_fn.as_ref().map(|f| f as &memchain_update::SmokeFn);
    let _guard = match update_gate().try_acquire() {
        Ok(g) => g,
        Err(e) => return err_op(op, &id, e.status as i64, None, None, e.message),
    };
    match memchain_update::apply_update(
        &pkg,
        &memchain_update::ApplyOptions {
            current_version: &current_version,
            allow_downgrade,
            data_dir: &data_dir,
            targets: &targets,
            smoke,
            now_ms: memchain_storage::now_ms(),
            backup_suffix: "",
        },
    ) {
        Ok(out) => ok(with_op_id(
            vec![
                ("engine".into(), Json::Str("rust".into())),
                ("version".into(), Json::Str(out.version)),
                ("prevVersion".into(), Json::Str(out.prev_version)),
                (
                    "files".into(),
                    Json::Arr(out.files.into_iter().map(Json::Str).collect()),
                ),
                (
                    "backupDir".into(),
                    Json::Str(out.backup_dir.to_string_lossy().to_string()),
                ),
                ("needRestart".into(), Json::Bool(out.need_restart)),
                ("confirmed".into(), Json::Bool(out.confirmed)),
                ("at".into(), Json::Num(out.at_ms.to_string())),
            ],
            op,
            &id,
        )),
        Err(e) => err_op(op, &id, e.status as i64, None, None, e.message),
    }
}

fn handle_update_rollback(req: &Json) -> Json {
    let op = "update.rollback";
    let body = body_of(req);
    let id = op_id(req, &body);
    let current_version = match pick_str(req, &body, &["currentVersion"]) {
        Some(v) => v,
        None => return err_op(op, &id, 400, None, None, "缺 currentVersion"),
    };
    let app_root = match ctx_str(req, "appRoot") {
        Some(v) => std::path::PathBuf::from(v),
        None => return err_op(op, &id, 400, None, None, "缺 appRoot"),
    };
    let last_backup_dir = pick_str(req, &body, &["lastBackupDir"]).map(std::path::PathBuf::from);
    let prev_version = pick_str(req, &body, &["prevVersion"]);
    let code_version =
        ctx_str(req, "codeVersion").unwrap_or_else(|| current_version.clone());
    let targets = memchain_update::UpdateTargets::from_app_root(&app_root);
    let _guard = match update_gate().try_acquire() {
        Ok(g) => g,
        Err(e) => return err_op(op, &id, e.status as i64, None, None, e.message),
    };
    match memchain_update::rollback_update(
        last_backup_dir.as_deref(),
        &current_version,
        prev_version.as_deref(),
        &code_version,
        &targets,
    ) {
        Ok(out) => ok(with_op_id(
            vec![
                ("engine".into(), Json::Str("rust".into())),
                ("version".into(), Json::Str(out.version)),
                ("fromVersion".into(), Json::Str(out.from_version)),
                ("needRestart".into(), Json::Bool(out.need_restart)),
                (
                    "ignoreVersion".into(),
                    out.ignore_version.map_or(Json::Null, Json::Str),
                ),
            ],
            op,
            &id,
        )),
        Err(e) => err_op(op, &id, e.status as i64, None, None, e.message),
    }
}

fn handle_update_recover(req: &Json) -> Json {
    let op = "update.recover";
    let body = body_of(req);
    let id = op_id(req, &body);
    let data_dir = match ctx_str(req, "dataDir") {
        Some(v) => std::path::PathBuf::from(v),
        None => return err_op(op, &id, 400, None, None, "缺 dataDir"),
    };
    let code_version = match ctx_str(req, "codeVersion") {
        Some(v) => v,
        None => return err_op(op, &id, 400, None, None, "缺 codeVersion"),
    };
    let app_root = match ctx_str(req, "appRoot") {
        Some(v) => std::path::PathBuf::from(v),
        None => return err_op(op, &id, 400, None, None, "缺 appRoot"),
    };
    let targets = memchain_update::UpdateTargets::from_app_root(&app_root);
    let _guard = match update_gate().try_acquire() {
        Ok(g) => g,
        Err(e) => return err_op(op, &id, e.status as i64, None, None, e.message),
    };
    match memchain_update::recover_journal(&data_dir, &code_version, &targets) {
        Ok(Some(rec)) => ok(with_op_id(
            vec![
                ("engine".into(), Json::Str("rust".into())),
                ("recovered".into(), Json::Bool(true)),
                ("prevVersion".into(), Json::Str(rec.prev_version)),
                (
                    "ignoreVersion".into(),
                    rec.ignore_version.map_or(Json::Null, Json::Str),
                ),
                (
                    "rolledBackSidecar".into(),
                    Json::Bool(rec.rolled_back_sidecar),
                ),
            ],
            op,
            &id,
        )),
        Ok(None) => ok(with_op_id(
            vec![
                ("engine".into(), Json::Str("rust".into())),
                ("recovered".into(), Json::Bool(false)),
                ("prevVersion".into(), Json::Str(code_version)),
                ("ignoreVersion".into(), Json::Null),
                ("rolledBackSidecar".into(), Json::Bool(false)),
            ],
            op,
            &id,
        )),
        Err(e) => err_op(op, &id, e.status as i64, None, None, e.message),
    }
}

// ---------- 记忆提炼 op（memchain-memory extract） ----------
//
// sidecar extractNodes 纯逻辑：sidecar 传会话消息 + 已有节点正文
// + parentId，core 回新节点（不回 id，id 由 sidecar 生成后按
// parentIndex 串父链：-1 挂 parentId，其余挂上一新节点）。

fn handle_memory_extract(req: &Json) -> Json {
    let op = "memory.extract";
    let body = body_of(req);
    let id = op_id(req, &body);
    let messages = match pick(req, &body, "messages") {
        Some(Json::Arr(items)) => items.clone(),
        _ => return err_op(op, &id, 400, None, None, "缺 messages 数组"),
    };
    let existing_bodies: Vec<String> = match pick(req, &body, "existingBodies") {
        None | Some(Json::Null) => Vec::new(),
        Some(Json::Arr(items)) => items
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect(),
        Some(_) => return err_op(op, &id, 400, None, None, "existingBodies 必须是数组"),
    };
    let msgs: Vec<memchain_memory::ExtractMessage> = messages
        .iter()
        .map(|m| {
            let text = match m.get("text") {
                Some(Json::Str(s)) => s.clone(),
                Some(v) if truthy(v) => js_string(v),
                _ => String::new(),
            };
            let created = match m.get("created") {
                Some(v) => {
                    let n = js_number(v);
                    if n.is_finite() {
                        n as i64
                    } else {
                        0
                    }
                }
                None => 0,
            };
            memchain_memory::ExtractMessage {
                role: field_str(m, "role"),
                text,
                created,
            }
        })
        .collect();
    // sidecar 路径可带抑制集（墓碑哈希/记错 wrong），缺失按空
    let suppressed: HashSet<String> = match pick(req, &body, "suppressedHashes") {
        Some(Json::Arr(items)) => items
            .iter()
            .filter_map(|v| v.as_str().map(|x| x.to_string()))
            .collect(),
        _ => HashSet::new(),
    };
    let wrong_bodies: Vec<String> = match pick(req, &body, "wrongBodies") {
        Some(Json::Arr(items)) => items
            .iter()
            .filter_map(|v| v.as_str().map(|x| x.to_string()))
            .collect(),
        _ => Vec::new(),
    };
    let nodes = memchain_memory::extract_nodes_suppressed(
        &msgs,
        &existing_bodies,
        memchain_storage::now_ms(),
        &suppressed,
        &wrong_bodies,
    );
    ok(vec![
        ("engine".into(), Json::Str("rust".into())),
        (
            "nodes".into(),
            Json::Arr(
                nodes
                    .into_iter()
                    .map(|n| {
                        Json::Obj(vec![
                            ("title".into(), Json::Str(n.title)),
                            ("body".into(), Json::Str(n.body)),
                            ("kind".into(), Json::Str(n.kind)),
                            (
                                "tags".into(),
                                Json::Arr(n.tags.into_iter().map(Json::Str).collect()),
                            ),
                            (
                                "sem_keys".into(),
                                Json::Arr(n.sem_keys.into_iter().map(Json::Str).collect()),
                            ),
                            ("score".into(), Json::Num(n.score.to_string())),
                            ("priority".into(), Json::Str(n.priority)),
                            ("layer".into(), Json::Str(n.layer)),
                            ("parentIndex".into(), Json::Num(n.parent_index.to_string())),
                            ("created".into(), Json::Num(n.created.to_string())),
                        ])
                    })
                    .collect(),
            ),
        ),
    ])
}

fn handle_memory_summarize(req: &Json) -> Json {
    let op = "memory.summarize";
    let body = body_of(req);
    let id = op_id(req, &body);
    let text = match pick(req, &body, "text") {
        Some(Json::Str(s)) => s.clone(),
        Some(v) if truthy(v) => js_string(v),
        _ => return err_op(op, &id, 400, None, None, "缺 text"),
    };
    let role = pick_str(req, &body, &["role"]).unwrap_or_else(|| "user".to_string());
    let sum = summarize_node(&text, &role);
    ok(vec![
        ("engine".into(), Json::Str("rust".into())),
        ("title".into(), Json::Str(sum.title)),
        ("body".into(), Json::Str(sum.body)),
        ("breakthrough".into(), Json::Bool(sum.breakthrough)),
        ("score".into(), Json::Num(sum.score.to_string())),
    ])
}

// ---------- 数据路由 op（memchain-storage 同库读写） ----------
//
// 会话/消息/记忆节点/记错本 CRUD 自 sidecar 路由真迁移：sidecar 只做
// 薄转发（传 dbPath + 请求体）与本地缓存失效，响应字段与原路由逐字
// 一致（pinned/archived 仍是 0/1 数字、节点行全字段、错误带
// status/hint 供 sidecar 按原状态码回）。与 sidecar 的 node:sqlite
// 同库共存：WAL + busy_timeout=5000（Store::open 已设），长驻进程内
// 按 dbPath 缓存一个 Store，避免每请求重开+完整性检查。

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use memchain_memory::{norm_text, split_sentences, tokenize};
use memchain_storage::{
    Mistake as StoreMistake, MovePosition, Node as StoreNode, Session, SessionPatch, Store,
};

// ---------- 数据路由 op 第三批：账号/团队/共享/任务/MCP ----------
//
// 账号验证码与 token、团队房间是 core 进程内状态（与 sidecar 原
// 模块级 Map 同口径：core 重启即失效，验证码重发、token 重登、
// 房间重建）。账号落 accounts 表（scrypt 与 sidecar 兼容，旧账号
// 可直接登录）；共享组/任务/MCP 配置落 kv（share-groups /
// automation-tasks / mcp-servers），键名与值形态与原路由一致。
// 请求字段放 body（原路由请求体），顶层同名字段亦认（team.pull 的
// code/since 原是 query 参数，sidecar 转发时放哪层都行）。

use memchain_account::code::generate_code_value;
use memchain_account::{CodeError, CodeStore, TokenStore};
use memchain_storage::Account;
use memchain_team::TeamRooms;

/// 带 HTTP 状态码的错误：sidecar 按 status/hint 原样回前端。
fn err_status(status: i64, hint: impl Into<String>) -> Json {
    let hint = hint.into();
    Json::Obj(vec![
        ("ok".to_string(), Json::Bool(false)),
        ("error".to_string(), Json::Str(hint.clone())),
        ("status".to_string(), Json::Num(status.to_string())),
        ("hint".to_string(), Json::Str(hint)),
    ])
}

fn store_err(e: memchain_storage::Error) -> Json {
    err_status(500, format!("数据库操作失败：{e}"))
}

/// JS 真值判定（`b.x || 默认` / `b.pinned ? 1 : 0` 口径）。
fn truthy(v: &Json) -> bool {
    match v {
        Json::Null => false,
        Json::Bool(b) => *b,
        Json::Num(n) => n
            .parse::<f64>()
            .map(|x| x != 0.0 && !x.is_nan())
            .unwrap_or(false),
        Json::Str(s) => !s.is_empty(),
        Json::Arr(_) | Json::Obj(_) => true,
    }
}

/// JS `String(x)` 标量口径（路由里 title/text 等字段的兜底转换）。
fn js_string(v: &Json) -> String {
    match v {
        Json::Null => "null".to_string(),
        Json::Bool(b) => b.to_string(),
        Json::Num(n) => match n.parse::<f64>() {
            Ok(x) if x.is_finite() && x.fract() == 0.0 && x.abs() < 9e15 => {
                format!("{}", x as i64)
            }
            Ok(x) => format!("{x}"),
            Err(_) => n.clone(),
        },
        Json::Str(s) => s.clone(),
        Json::Arr(items) => items
            .iter()
            .map(|x| {
                if matches!(x, Json::Null) {
                    String::new()
                } else {
                    js_string(x)
                }
            })
            .collect::<Vec<_>>()
            .join(","),
        Json::Obj(_) => "[object Object]".to_string(),
    }
}

/// 请求体对象（sidecar 转发时放在 body 里；非对象按空对象，字段全缺省）。
fn body_of(req: &Json) -> Json {
    match req.get("body") {
        Some(v @ Json::Obj(_)) => v.clone(),
        _ => Json::Obj(Vec::new()),
    }
}

/// `b.key || 默认`：缺失/假值走默认，真值转字符串。
fn body_str_or(body: &Json, key: &str, default: &str) -> String {
    match body.get(key) {
        Some(v) if truthy(v) => js_string(v),
        _ => default.to_string(),
    }
}

static ID_COUNTER: AtomicU64 = AtomicU64::new(0);

/// JS `Number.prototype.toString(36)`（非负整数口径）。
fn base36(mut t: u64) -> String {
    let mut out = String::new();
    loop {
        let d = (t % 36) as u8;
        out.push(if d < 10 {
            (b'0' + d) as char
        } else {
            (b'a' + d - 10) as char
        });
        t /= 36;
        if t == 0 {
            break;
        }
    }
    out.chars().rev().collect()
}

/// id 生成与 sidecar uid 同形：`s-<毫秒36进制><6位hex>`（mk- 同理）。
/// 随机段用时间纳秒+进程号+计数器哈希，长驻进程内不重复。
fn gen_id(prefix: &str) -> String {
    let now = memchain_storage::now_ms();
    let b36 = base36(now.max(0) as u64);
    let n = ID_COUNTER.fetch_add(1, Ordering::SeqCst);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mut h = nanos ^ ((std::process::id() as u64) << 32) ^ n.wrapping_mul(0x9E3779B97F4A7C15);
    h ^= h >> 33;
    h = h.wrapping_mul(0xFF51AFD7ED558CCD);
    h ^= h >> 33;
    format!("{prefix}-{b36}{:06x}", h & 0xFF_FFFF)
}

/// 按 dbPath 缓存 Store 并执行；dbPath 缺失/打开失败回带状态码错误。
fn with_store(req: &Json, f: impl FnOnce(&Store) -> Json) -> Json {
    match with_store_result(req, |s| Ok::<Json, Json>(f(s))) {
        Ok(v) | Err(v) => v,
    }
}
fn with_store_result<T>(req: &Json, f: impl FnOnce(&Store) -> Result<T, Json>) -> Result<T, Json> {
    let db_path = match opt_str(req, "dbPath") {
        Ok(Some(p)) if !p.is_empty() => p.to_string(),
        _ => return Err(err("缺 dbPath（数据路由需要 sidecar 传数据库路径）")),
    };
    static CACHE: OnceLock<Mutex<Option<(String, Store)>>> = OnceLock::new();
    let mut guard = CACHE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if guard.as_ref().map(|(p, _)| p != &db_path).unwrap_or(true) {
        match Store::open(&db_path) {
            Ok(s) => *guard = Some((db_path, s)),
            Err(e) => return Err(err_status(500, format!("数据库打开失败：{e}"))),
        }
    }
    f(&guard.as_ref().unwrap().1)
}

fn session_to_json(s: &Session) -> Json {
    Json::Obj(vec![
        ("id".into(), Json::Str(s.id.clone())),
        ("title".into(), Json::Str(s.title.clone())),
        (
            "parent".into(),
            s.parent.clone().map_or(Json::Null, Json::Str),
        ),
        (
            "pinned".into(),
            Json::Num(if s.pinned { "1" } else { "0" }.into()),
        ),
        (
            "archived".into(),
            Json::Num(if s.archived { "1" } else { "0" }.into()),
        ),
        ("goal".into(), Json::Str(s.goal.clone())),
        ("work_path".into(), Json::Str(s.work_path.clone())),
        ("created".into(), Json::Num(s.created.to_string())),
        ("updated".into(), Json::Num(s.updated.to_string())),
        // 同级拖拽排序号：sortOrder 为正名，order 为别名同值
        ("sortOrder".into(), Json::Num(s.sort_order.to_string())),
        ("order".into(), Json::Num(s.sort_order.to_string())),
    ])
}

fn store_node_to_json(n: &StoreNode) -> Json {
    Json::Obj(vec![
        ("id".into(), Json::Str(n.id.clone())),
        ("session_id".into(), Json::Str(n.session_id.clone())),
        ("title".into(), Json::Str(n.title.clone())),
        ("body".into(), Json::Str(n.body.clone())),
        ("kind".into(), Json::Str(n.kind.clone())),
        ("tags".into(), Json::Str(n.tags.clone())),
        ("sem_keys".into(), Json::Str(n.sem_keys.clone())),
        ("score".into(), Json::Num(n.score.to_string())),
        (
            "priority".into(),
            Json::Str(
                memchain_memory::priority_of(&n.kind, n.score, &n.body)
                    .as_str()
                    .to_string(),
            ),
        ),
        ("layer".into(), Json::Str(n.layer.clone())),
        (
            "parent".into(),
            n.parent.clone().map_or(Json::Null, Json::Str),
        ),
        ("created".into(), Json::Num(n.created.to_string())),
    ])
}

fn mistake_to_json(m: &StoreMistake) -> Json {
    Json::Obj(vec![
        ("id".into(), Json::Str(m.id.clone())),
        (
            "node_id".into(),
            m.node_id.clone().map_or(Json::Null, Json::Str),
        ),
        (
            "session_id".into(),
            m.session_id.clone().map_or(Json::Null, Json::Str),
        ),
        ("wrong".into(), Json::Str(m.wrong.clone())),
        ("correct".into(), Json::Str(m.correct.clone())),
        ("source".into(), Json::Str(m.source.clone())),
        ("created".into(), Json::Num(m.created.to_string())),
    ])
}

/// 记忆墓碑（0.4.12）：编辑/删除/记错时把原总结与被删句的
/// norm 哈希存 kv（只存哈希不存原文，无需改表），提炼时
/// 跳过，防删掉/改掉的记忆被全量重提炼复活。按会话隔离，
/// 无会话归属的全局生效；上限 2000 条滚动保留最新。
const TOMBSTONE_KV: &str = "memory-tombstones";

fn add_tombstones(store: &Store, session_id: Option<&str>, texts: &[&str]) {
    let mut rows: Vec<Json> = match store.kv_get(TOMBSTONE_KV) {
        Ok(Some(raw)) => match Parser::parse(&raw) {
            Ok(Json::Arr(items)) => items,
            _ => Vec::new(),
        },
        _ => Vec::new(),
    };
    let sid = session_id.unwrap_or("");
    let now = memchain_storage::now_ms();
    for text in texts {
        if text.trim().is_empty() {
            continue;
        }
        let h = memchain_memory::tombstone_hash(text);
        if rows.iter().any(|r| {
            r.get("h").and_then(|v| v.as_str()) == Some(h.as_str())
                && r.get("s").and_then(|v| v.as_str()) == Some(sid)
        }) {
            continue;
        }
        rows.push(Json::Obj(vec![
            ("h".into(), Json::Str(h)),
            ("s".into(), Json::Str(sid.to_string())),
            ("t".into(), Json::Num(now.to_string())),
        ]));
    }
    if rows.len() > 2000 {
        rows.drain(..rows.len() - 2000);
    }
    let _ = store.kv_set(TOMBSTONE_KV, &Json::Arr(rows).to_line());
}

fn load_tombstone_hashes(store: &Store, session_id: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    if let Ok(Some(raw)) = store.kv_get(TOMBSTONE_KV) {
        if let Ok(Json::Arr(items)) = Parser::parse(&raw) {
            for r in &items {
                let sid = r.get("s").and_then(|v| v.as_str()).unwrap_or("");
                if sid.is_empty() || sid == session_id {
                    if let Some(h) = r.get("h").and_then(|v| v.as_str()) {
                        out.insert(h.to_string());
                    }
                }
            }
        }
    }
    out
}

/// 记错入本（sidecar recordMistake 口径）：trim、空/等价不记、重复不记。
fn record_mistake(
    store: &Store,
    node_id: Option<String>,
    session_id: Option<String>,
    wrong: &str,
    correct: &str,
    source: &str,
) -> Result<Option<StoreMistake>, Json> {
    let wrong = wrong.trim().to_string();
    let correct = correct.trim().to_string();
    if wrong.is_empty() || norm_text(&wrong) == norm_text(&correct) {
        return Ok(None);
    }
    let row = StoreMistake {
        id: gen_id("mk"),
        node_id,
        session_id,
        wrong,
        correct,
        source: source.to_string(),
        created: memchain_storage::now_ms(),
    };
    match store.record_mistake(&row) {
        Ok(true) => {
            // wrong 原文与逐句记墓碑，提炼不再复活错误说法
            let sentences = split_sentences(&row.wrong);
            let mut texts: Vec<&str> = vec![row.wrong.as_str()];
            texts.extend(sentences.iter().map(|x| x.as_str()));
            add_tombstones(store, row.session_id.as_deref(), &texts);
            Ok(Some(row))
        }
        Ok(false) => {
            // 重复记错也补墓碑（旧行可能建于墓碑机制之前）
            add_tombstones(store, row.session_id.as_deref(), &[row.wrong.as_str()]);
            Ok(None)
        }
        Err(e) => Err(store_err(e)),
    }
}

/// 修改前后句级 diff 记错（sidecar recordEditMistake 口径）：
/// 被删/被改的旧句=错误，新增句=纠正；纯补充不记错。
fn record_edit_mistake(
    store: &Store,
    node: &StoreNode,
    new_body: &str,
    source: &str,
) -> Result<Option<StoreMistake>, Json> {
    record_text_edit_mistake(
        store,
        Some(node.id.clone()),
        Some(node.session_id.clone()),
        &node.body,
        new_body,
        source,
    )
}

/// 改单条消息文本记错：旧说法进记错本 + 墓碑防提炼复活
/// （与节点编辑同一机制，node_id 为空不挂假节点）。
pub(crate) fn record_message_edit_mistake(
    store: &Store,
    session_id: &str,
    old_text: &str,
    new_text: &str,
) -> Result<Option<StoreMistake>, Json> {
    record_text_edit_mistake(
        store,
        None,
        Some(session_id.to_string()),
        old_text,
        new_text,
        "修改AI回复",
    )
}

fn record_text_edit_mistake(
    store: &Store,
    node_id: Option<String>,
    session_id: Option<String>,
    old_body: &str,
    new_body: &str,
    source: &str,
) -> Result<Option<StoreMistake>, Json> {
    if norm_text(old_body) == norm_text(new_body) {
        return Ok(None);
    }
    let old_s = split_sentences(old_body);
    let new_s = split_sentences(new_body);
    let new_norm: HashSet<String> = new_s.iter().map(|x| norm_text(x)).collect();
    let old_norm: HashSet<String> = old_s.iter().map(|x| norm_text(x)).collect();
    let wrong: Vec<&String> = old_s
        .iter()
        .filter(|x| !new_norm.contains(&norm_text(x)))
        .collect();
    let correct: Vec<&String> = new_s
        .iter()
        .filter(|x| !old_norm.contains(&norm_text(x)))
        .collect();
    if wrong.is_empty() {
        return Ok(None);
    }
    // 原文整文记墓碑（被删句由 record_mistake 逐句记）
    add_tombstones(store, session_id.as_deref(), &[old_body]);
    record_mistake(
        store,
        node_id,
        session_id,
        &wrong.iter().map(|s| s.as_str()).collect::<String>(),
        &correct.iter().map(|s| s.as_str()).collect::<String>(),
        source,
    )
}

fn handle_sessions_list(req: &Json) -> Json {
    with_store(req, |store| match store.list_sessions() {
        Ok(rows) => ok(vec![(
            "sessions".into(),
            Json::Arr(rows.iter().map(session_to_json).collect()),
        )]),
        Err(e) => store_err(e),
    })
}

fn handle_sessions_create(req: &Json) -> Json {
    let b = body_of(req);
    with_store(req, |store| {
        let now = memchain_storage::now_ms();
        let s = Session {
            id: body_str_or(&b, "id", &gen_id("s")),
            title: body_str_or(&b, "title", "新对话"),
            parent: match b.get("parent").or_else(|| b.get("parentId")) {
                Some(v) if truthy(v) => Some(js_string(v)),
                _ => None,
            },
            pinned: b.get("pinned").map(truthy).unwrap_or(false),
            archived: false,
            goal: body_str_or(&b, "goal", ""),
            work_path: body_str_or(&b, "workPath", ""),
            created: now,
            updated: now,
            sort_order: b
                .get("sortOrder")
                .or_else(|| b.get("order"))
                .and_then(|v| v.as_f64())
                .filter(|n| n.is_finite())
                .map(|n| n as i64)
                .unwrap_or(0),
        };
        match store.upsert_session(&s) {
            // 原路由回构造对象而非落库行（冲突更新时亦然），保持不变
            Ok(()) => ok(vec![("session".into(), session_to_json(&s))]),
            Err(e) => store_err(e),
        }
    })
}

fn handle_sessions_patch(req: &Json) -> Json {
    let id = match req_str(req, "id") {
        Ok(id) => id.to_string(),
        Err(e) => return e,
    };
    let b = body_of(req);
    with_store(req, |store| {
        let str_field = |key: &str| match b.get(key) {
            Some(Json::Str(s)) => Some(s.clone()),
            Some(v) if !matches!(v, Json::Null) => Some(js_string(v)),
            _ => None,
        };
        let bool_field = |key: &str| match b.get(key) {
            Some(Json::Bool(v)) => Some(*v),
            Some(v @ Json::Num(_)) => Some(truthy(v)),
            _ => None,
        };
        // ---- 拖拽调层级：body.move{targetId,position} + 预期
        // parentId/order。后端按同级规则校验（storage move_session
        // 单事务），不许只写 parentId/order 绕过同级/防环校验。
        let move_obj = b.get("move").filter(|v| matches!(v, Json::Obj(_)));
        let has_parent_field =
            b.get("parentId").is_some() || b.get("parent").is_some();
        let has_order_field =
            b.get("order").is_some() || b.get("sortOrder").is_some();
        if move_obj.is_none() && (has_parent_field || has_order_field) {
            return err_status(
                400,
                "调层级要带 move{targetId,position}，后端按同级规则校验后再落 parentId/order",
            );
        }
        if let Some(mv) = move_obj {
            let position = match mv
                .get("position")
                .and_then(|v| v.as_str())
                .unwrap_or("")
            {
                "before" => MovePosition::Before,
                "after" => MovePosition::After,
                "child" => MovePosition::Child,
                "root" => MovePosition::Root,
                "up" => MovePosition::Up,
                _ => {
                    return err_status(
                        400,
                        "move.position 只认 before/after/child/root/up",
                    )
                }
            };
            let target_id = mv
                .get("targetId")
                .filter(|v| truthy(v))
                .map(|v| js_string(v));
            // 预期 parentId：字段在场才校验（null/空串 = 顶层）
            let expect_parent: Option<Option<String>> = if has_parent_field {
                Some(
                    b.get("parentId")
                        .or_else(|| b.get("parent"))
                        .filter(|v| truthy(v))
                        .map(|v| js_string(v)),
                )
            } else {
                None
            };
            let expect_order = b
                .get("order")
                .or_else(|| b.get("sortOrder"))
                .and_then(|v| v.as_f64())
                .filter(|n| n.is_finite())
                .map(|n| n as i64);
            return match store.move_session(
                &id,
                target_id.as_deref(),
                position,
                expect_parent
                    .as_ref()
                    .map(|p| p.as_ref().map(|s| s.as_str())),
                expect_order,
                memchain_storage::now_ms(),
            ) {
                Ok(rows) => ok(vec![(
                    "sessions".into(),
                    Json::Arr(rows.iter().map(session_to_json).collect()),
                )]),
                Err(memchain_storage::Error::Invalid(msg)) => {
                    err_status(400, msg)
                }
                Err(e) => store_err(e),
            };
        }
        let patch = SessionPatch {
            title: str_field("title"),
            pinned: bool_field("pinned"),
            archived: bool_field("archived"),
            goal: str_field("goal"),
            work_path: str_field("workPath"),
        };
        match store.patch_session(&id, &patch, memchain_storage::now_ms()) {
            Ok(_) => ok(vec![]),
            Err(e) => store_err(e),
        }
    })
}

fn handle_sessions_delete(req: &Json) -> Json {
    let id = match req_str(req, "id") {
        Ok(id) => id.to_string(),
        Err(e) => return e,
    };
    with_store(req, |store| match store.delete_session(&id) {
        Ok(_) => ok(vec![]),
        Err(e) => store_err(e),
    })
}

fn handle_messages_list(req: &Json) -> Json {
    let sid = match req_str(req, "sessionId") {
        Ok(s) => s.to_string(),
        Err(e) => return e,
    };
    with_store(req, |store| match store.list_messages(&sid) {
        Ok(rows) => ok(vec![(
            "messages".into(),
            Json::Arr(
                rows.iter()
                    .map(|m| {
                        Json::Obj(vec![
                            ("role".into(), Json::Str(m.role.clone())),
                            ("text".into(), Json::Str(m.text.clone())),
                            ("meta".into(), Json::Str(m.meta.clone())),
                            ("created".into(), Json::Num(m.created.to_string())),
                        ])
                    })
                    .collect(),
            ),
        )]),
        Err(e) => store_err(e),
    })
}

fn handle_messages_post(req: &Json) -> Json {
    let sid = match req_str(req, "sessionId") {
        Ok(s) => s.to_string(),
        Err(e) => return e,
    };
    let b = body_of(req);
    if !b.get("text").map(truthy).unwrap_or(false) {
        return err_status(400, "消息不能为空");
    }
    let role = body_str_or(&b, "role", "user");
    let text = js_string(b.get("text").unwrap());
    let meta = body_str_or(&b, "meta", "");
    with_store(req, |store| {
        match store.append_message(&sid, &role, &text, &meta, memchain_storage::now_ms()) {
            Ok(_) => ok(vec![]),
            Err(e) => store_err(e),
        }
    })
}

fn handle_nodes_list(req: &Json) -> Json {
    let sid = match opt_str(req, "sessionId") {
        Ok(s) => s.map(|x| x.to_string()),
        Err(e) => return e,
    };
    with_store(req, |store| {
        let rows = match &sid {
            Some(sid) => store.list_nodes_by_session(sid),
            None => store.list_nodes_recent(500),
        };
        match rows {
            Ok(rows) => ok(vec![(
                "nodes".into(),
                Json::Arr(rows.iter().map(store_node_to_json).collect()),
            )]),
            Err(e) => store_err(e),
        }
    })
}

/// 节点 PATCH 的 tags/keys 归一（sidecar toArr 口径）：
/// 数组逐项转字符串；字符串按 ,， 切分、trim、去 # 前缀、滤空。
fn to_arr(v: Option<&Json>) -> Option<Vec<String>> {
    match v {
        Some(Json::Arr(items)) => Some(items.iter().map(js_string).collect()),
        Some(Json::Str(s)) => Some(
            s.split([',', '，'])
                .map(|x| x.trim().strip_prefix('#').unwrap_or(x.trim()).to_string())
                .filter(|x| !x.is_empty())
                .collect(),
        ),
        _ => None,
    }
}

fn handle_nodes_patch(req: &Json) -> Json {
    let id = match req_str(req, "id") {
        Ok(id) => id.to_string(),
        Err(e) => return e,
    };
    let b = body_of(req);
    with_store(req, |store| {
        let cur = match store.get_node(&id) {
            Ok(Some(n)) => n,
            Ok(None) => return err_status(404, format!("节点不存在：{id}")),
            Err(e) => return store_err(e),
        };
        let mut next = cur.clone();
        if let Some(Json::Str(s)) = b.get("title") {
            next.title = s.clone();
        }
        if let Some(Json::Str(s)) = b.get("body") {
            next.body = s.clone();
        }
        if let Some(Json::Str(s)) = b.get("kind") {
            if !s.is_empty() {
                next.kind = s.clone();
            }
        }
        if let Some(Json::Str(s)) = b.get("layer") {
            if ["L1", "L2", "L3"].contains(&s.as_str()) {
                next.layer = s.clone();
            }
        }
        if let Some(v) = b.get("score") {
            if !matches!(v, Json::Null) {
                // JS +b.score：数字/数字字符串/布尔可转，其余 NaN 不改
                let num = match v {
                    Json::Num(_) | Json::Str(_) => v.as_f64(),
                    Json::Bool(x) => Some(if *x { 1.0 } else { 0.0 }),
                    _ => None,
                };
                if let Some(x) = num.filter(|x| x.is_finite()) {
                    next.score = x.round() as i64;
                }
            }
        }
        if let Some(v) = b.get("parent") {
            next.parent = if truthy(v) { Some(js_string(v)) } else { None };
        }
        if let Some(tags) = to_arr(b.get("tags")) {
            next.tags = Json::Arr(tags.into_iter().map(Json::Str).collect()).to_line();
        }
        // b.keys ?? b.semKeys ?? b.sem_keys（nullish 链）
        let keys_src = ["keys", "semKeys", "sem_keys"]
            .iter()
            .find_map(|k| match b.get(k) {
                Some(v) if !matches!(v, Json::Null) => Some(v),
                _ => None,
            });
        if let Some(keys) = to_arr(keys_src) {
            next.sem_keys = Json::Arr(keys.into_iter().map(Json::Str).collect()).to_line();
        }
        let mistake = match record_edit_mistake(store, &cur, &next.body, "手动修改") {
            Ok(m) => m,
            Err(e) => return e,
        };
        if let Err(e) = store.update_node(&next) {
            return store_err(e);
        }
        match store.get_node(&id) {
            Ok(Some(node)) => ok(vec![
                (
                    "mistake".into(),
                    mistake.as_ref().map_or(Json::Null, mistake_to_json),
                ),
                ("node".into(), store_node_to_json(&node)),
            ]),
            Ok(None) => err_status(404, format!("节点不存在：{id}")),
            Err(e) => store_err(e),
        }
    })
}

fn handle_nodes_delete(req: &Json) -> Json {
    let id = match req_str(req, "id") {
        Ok(id) => id.to_string(),
        Err(e) => return e,
    };
    with_store(req, |store| {
        // 删除前记墓碑（整文+逐句），重提炼不复活删掉的记忆
        if let Ok(Some(node)) = store.get_node(&id) {
            let sentences = split_sentences(&node.body);
            let mut texts: Vec<&str> = vec![node.body.as_str()];
            texts.extend(sentences.iter().map(|x| x.as_str()));
            add_tombstones(store, Some(&node.session_id), &texts);
        }
        match store.delete_node(&id) {
            Ok(gone) => ok(vec![(
                "deleted".into(),
                Json::Num(if gone { "1" } else { "0" }.into()),
            )]),
            Err(e) => store_err(e),
        }
    })
}

/// 会话标题（sidecar sessionTitle 口径）：前端镜像优先，其次会话表，
/// 都没有回 id 本身。
fn session_title(store: &Store, id: &str) -> String {
    if let Ok(Some(raw)) = store.kv_get("frontend-state") {
        if let Ok(state) = Parser::parse(&raw) {
            if let Some(sessions) = state.get("sessions").and_then(|v| v.as_arr()) {
                for s in sessions {
                    if s.get("id").and_then(|v| v.as_str()) == Some(id) {
                        if let Some(t) = s.get("title") {
                            if truthy(t) {
                                return js_string(t);
                            }
                        }
                    }
                }
            }
        }
    }
    match store.session_title(id) {
        Ok(Some(t)) if !t.is_empty() => t,
        _ => id.to_string(),
    }
}

fn handle_mistakes_list(req: &Json) -> Json {
    let q = opt_str(req, "q")
        .ok()
        .flatten()
        .unwrap_or("")
        .trim()
        .to_string();
    let sid = opt_str(req, "sessionId")
        .ok()
        .flatten()
        .map(|s| s.to_string());
    with_store(req, |store| {
        let mut rows = match store.list_mistakes(2000) {
            Ok(r) => r,
            Err(e) => return store_err(e),
        };
        if let Some(sid) = &sid {
            rows.retain(|m| m.session_id.as_deref().map_or(true, |s| s == sid));
        }
        if !q.is_empty() {
            let toks: Vec<String> = tokenize(&q)
                .into_iter()
                .filter(|t| t.encode_utf16().count() > 1)
                .collect();
            rows.retain(|m| {
                m.wrong.contains(&q)
                    || m.correct.contains(&q)
                    || toks
                        .iter()
                        .any(|t| m.wrong.contains(t) || m.correct.contains(t))
            });
        }
        let mut titles: HashMap<String, String> = HashMap::new();
        for m in &rows {
            if let Some(s) = &m.session_id {
                titles
                    .entry(s.clone())
                    .or_insert_with(|| session_title(store, s));
            }
        }
        let total = rows.len();
        ok(vec![
            ("total".into(), Json::Num(total.to_string())),
            (
                "mistakes".into(),
                Json::Arr(
                    rows.iter()
                        .map(|m| {
                            let mut pairs = match mistake_to_json(m) {
                                Json::Obj(p) => p,
                                _ => Vec::new(),
                            };
                            let title = m
                                .session_id
                                .as_ref()
                                .and_then(|s| titles.get(s))
                                .cloned()
                                .unwrap_or_default();
                            pairs.push(("sessionTitle".into(), Json::Str(title)));
                            Json::Obj(pairs)
                        })
                        .collect(),
                ),
            ),
        ])
    })
}

fn handle_mistakes_create(req: &Json) -> Json {
    let b = body_of(req);
    with_store(req, |store| {
        let node_id_in = match b.get("nodeId") {
            Some(v) if truthy(v) => Some(js_string(v)),
            _ => None,
        };
        let node = match &node_id_in {
            Some(nid) => match store.get_node(nid) {
                Ok(n) => n,
                Err(e) => return store_err(e),
            },
            None => None,
        };
        let wrong = match b.get("wrong") {
            Some(v) if truthy(v) => js_string(v),
            _ => node.as_ref().map(|n| n.body.clone()).unwrap_or_default(),
        }
        .trim()
        .to_string();
        let correct = body_str_or(&b, "correct", "").trim().to_string();
        if wrong.is_empty() {
            return err_status(400, "记错本要写清错在哪：给 wrong，或选中节点否定它");
        }
        let session_id = match b.get("sessionId") {
            Some(v) if truthy(v) => Some(js_string(v)),
            _ => node.as_ref().map(|n| n.session_id.clone()),
        };
        let row = match record_mistake(
            store,
            node.as_ref().map(|n| n.id.clone()).or(node_id_in),
            session_id,
            &wrong,
            &correct,
            &body_str_or(&b, "source", "用户否定"),
        ) {
            Ok(r) => r,
            Err(e) => return e,
        };
        let row = match row {
            Some(r) => r,
            None => {
                return ok(vec![
                    ("duplicate".into(), Json::Bool(true)),
                    ("hint".into(), Json::Str("这条记错已在本子里".into())),
                ])
            }
        };
        // 否定且给了纠正内容：同步改节点，检索立即用纠正版
        if let Some(node) = &node {
            if !correct.is_empty() && norm_text(&node.body) != norm_text(&correct) {
                if let Err(e) = store.update_node_body(&node.id, &correct) {
                    return store_err(e);
                }
            }
        }
        ok(vec![("mistake".into(), mistake_to_json(&row))])
    })
}

fn handle_mistakes_delete(req: &Json) -> Json {
    let id = match req_str(req, "id") {
        Ok(id) => id.to_string(),
        Err(e) => return e,
    };
    with_store(req, |store| match store.delete_mistake(&id) {
        Ok(gone) => ok(vec![(
            "deleted".into(),
            Json::Num(if gone { "1" } else { "0" }.into()),
        )]),
        Err(e) => store_err(e),
    })
}

// ---------- 数据路由 op 第二批：提供商/插件/状态镜像/SLC 回收 ----------
//
// 提供商真实密钥不进 core：sidecar 只传 keyTail 尾号，凭据文件读写
// 仍归 sidecar；插件 bundle 校验直接调 memchain-plugin，与原
// plugin.validate op 同口径。

use memchain_storage::{Message as StoreMessage, Plugin, Provider, SessionState};

fn handle_providers_list(req: &Json) -> Json {
    with_store(req, |store| match store.list_providers() {
        Ok(rows) => ok(vec![(
            "providers".into(),
            Json::Arr(
                rows.iter()
                    .map(|p| {
                        Json::Obj(vec![
                            ("id".into(), Json::Str(p.id.clone())),
                            ("name".into(), Json::Str(p.name.clone())),
                            ("base_url".into(), Json::Str(p.base_url.clone())),
                            ("models".into(), Json::Str(p.models.clone())),
                            ("key_tail".into(), Json::Str(p.key_tail.clone())),
                            (
                                "custom".into(),
                                Json::Num(if p.custom { "1" } else { "0" }.into()),
                            ),
                        ])
                    })
                    .collect(),
            ),
        )]),
        Err(e) => store_err(e),
    })
}

fn handle_providers_upsert(req: &Json) -> Json {
    let b = body_of(req);
    let id = body_str_or(&b, "id", "");
    if id.is_empty() {
        return err_status(400, "缺提供商 ID");
    }
    with_store(req, |store| {
        let old = match store.get_provider(&id) {
            Ok(o) => o,
            Err(e) => return store_err(e),
        };
        let p = Provider {
            name: body_str_or(&b, "name", &id),
            base_url: match b.get("baseUrl") {
                Some(v) if truthy(v) => js_string(v),
                _ => old.as_ref().map(|o| o.base_url.clone()).unwrap_or_default(),
            },
            models: match b.get("models") {
                Some(v) if truthy(v) => v.to_line(),
                _ => "[]".to_string(),
            },
            // 尾号只能由真密钥算或保留旧值：body.keyTail 一律
            // 不认（防伪造「已存密钥」尾号，原 sidecar 转发前
            // 剥离，现 core 把关）；真实密钥落凭据文件（见下）
            key_tail: match b.get("apiKey") {
                Some(Json::Str(k)) if !k.is_empty() => {
                    format!("…{}", js_slice_last(k, 4))
                }
                _ => old.as_ref().map(|o| o.key_tail.clone()).unwrap_or_default(),
            },
            custom: b.get("custom").map(truthy).unwrap_or(false),
            updated: memchain_storage::now_ms(),
            id: id.clone(),
        };
        if let Err(e) = store.upsert_provider(&p) {
            return store_err(e);
        }
        // 真实密钥只进凭据文件（0600），不进 DB；顺序与原路由
        // 一致（先落库后存密钥，存失败报 500、库行已在）
        let api_key = match b.get("apiKey") {
            Some(Json::Str(k)) if !k.is_empty() => Some(k.clone()),
            _ => None,
        };
        let cred_path = ctx_str(req, "credPath").unwrap_or_default();
        if let Some(key) = &api_key {
            if !cred_path.is_empty() {
                if let Err(e) = routes::save_cred(&cred_path, &id, Json::Str(key.clone())) {
                    return err_status(500, format!("密钥保存失败：{e}"));
                }
            }
        }
        ok(vec![(
            "keyStored".into(),
            Json::Bool(api_key.is_some() && !cred_path.is_empty()),
        )])
    })
}

fn handle_providers_delete(req: &Json) -> Json {
    let id = match req_str(req, "id") {
        Ok(id) => id.to_string(),
        Err(e) => return e,
    };
    let cred_path = ctx_str(req, "credPath").unwrap_or_default();
    with_store(req, |store| {
        if let Err(e) = store.delete_provider(&id) {
            return store_err(e);
        }
        // 凭据文件里的真实密钥一并删（原路由口径）
        if !cred_path.is_empty() {
            if let Err(e) = routes::delete_cred(&cred_path, &id) {
                return err_status(500, format!("密钥删除失败：{e}"));
            }
        }
        ok(vec![])
    })
}

pub(crate) fn plugin_scope_json(stored: &str) -> Json {
    // 落库 scope：空串 = 全部对话（null），JSON 数组 = 白名单
    if stored.trim().is_empty() {
        return Json::Null;
    }
    Parser::parse(stored).unwrap_or(Json::Null)
}

fn handle_plugins_list(req: &Json) -> Json {
    let b = body_of(req);
    let category = pick_str(req, &b, &["category"]);
    let source = pick_str(req, &b, &["source"]);
    with_store(req, |store| {
        match store.list_plugins_filtered(category.as_deref(), source.as_deref()) {
            Ok(rows) => ok(vec![(
                "plugins".into(),
                Json::Arr(
                    rows.iter()
                        .map(|p| {
                            Json::Obj(vec![
                                ("name".into(), Json::Str(p.name.clone())),
                                ("version".into(), Json::Str(p.version.clone())),
                                (
                                    "enabled".into(),
                                    Json::Num(if p.enabled { "1" } else { "0" }.into()),
                                ),
                                ("installed_at".into(), Json::Num(p.installed_at.to_string())),
                                ("category".into(), Json::Str(p.category.clone())),
                                ("source".into(), Json::Str(p.source.clone())),
                                ("scope".into(), plugin_scope_json(&p.scope)),
                                ("install_dir".into(), Json::Str(p.install_dir.clone())),
                            ])
                        })
                        .collect(),
                ),
            )]),
            Err(e) => store_err(e),
        }
    })
}

fn handle_plugins_create(req: &Json) -> Json {
    let b = body_of(req);
    let manifest = match b.get("manifest") {
        Some(v) if truthy(v) => v.clone(),
        _ => Json::Obj(Vec::new()),
    };
    let manifest_text = manifest.to_line();
    let parsed = match memchain_plugin::parse_manifest_json(&manifest_text) {
        Ok(m) => m,
        Err(e) => return err_status(400, e),
    };
    let req_name = match b.get("name") {
        Some(v) if truthy(v) => Some(js_string(v)),
        _ => None,
    };
    let allow_plain = b.get("allowPlain").map(truthy).unwrap_or(false);
    let validated =
        match memchain_plugin::validate_manifest(req_name.as_deref(), &parsed, allow_plain) {
            Ok(v) => v,
            Err(e) => return err_status(400, e),
        };
    let name = validated.name.clone();
    let version = if validated.version.is_empty() {
        body_str_or(&b, "version", "")
    } else {
        validated.version.clone()
    };
    // 分类：body 显式给的优先（发现页目录分类），其次 manifest 声明
    let category = match pick_str(req, &b, &["category"]) {
        Some(c) if !c.trim().is_empty() => c.trim().to_string(),
        _ => validated.category.clone(),
    };
    let source = pick_str(req, &b, &["source"]).unwrap_or_default();
    let install_dir = pick_str(req, &b, &["installDir", "install_dir"]).unwrap_or_default();
    with_store(req, |store| {
        let p = Plugin {
            name: name.clone(),
            version,
            manifest: manifest_text,
            enabled: true,
            installed_at: memchain_storage::now_ms(),
            category,
            source,
            scope: String::new(),
            install_dir,
        };
        match store.upsert_plugin(&p) {
            Ok(()) => ok(vec![
                ("name".into(), Json::Str(name.clone())),
                ("category".into(), Json::Str(p.category.clone())),
                ("source".into(), Json::Str(p.source.clone())),
            ]),
            Err(e) => store_err(e),
        }
    })
}

fn handle_plugins_delete(req: &Json) -> Json {
    let name = match req_str(req, "name") {
        Ok(n) => n.to_string(),
        Err(e) => return e,
    };
    with_store(req, |store| match store.delete_plugin(&name) {
        Ok(_) => ok(vec![]),
        Err(e) => store_err(e),
    })
}

// ---------- DSH bundle 真导入（本地目录 / .tgz / 作用域 / spec） ----------
//
// 校验与解包全在 memchain-plugin::bundle（防穿越/链接/炸弹、
// cordis.patch.yml 解析、沙箱真加载证明可加载）；这里只做
// 参数拾取与落库。sidecar 路由接上前，前端本地/离线包走
// 浏览器内同口径校验登记（见 PluginsPanel），core op 是
// 落盘真导入的权威路径。

fn inspection_json(
    insp: &memchain_plugin::BundleInspection,
    source: &str,
    install_dir: &str,
) -> Vec<(String, Json)> {
    vec![
        ("name".into(), Json::Str(insp.validated.name.clone())),
        ("version".into(), Json::Str(insp.validated.version.clone())),
        (
            "category".into(),
            Json::Str(insp.validated.category.clone()),
        ),
        ("source".into(), Json::Str(source.to_string())),
        ("installDir".into(), Json::Str(install_dir.to_string())),
        ("bundle".into(), Json::Str(insp.bundle_rel.clone())),
        ("hasClient".into(), Json::Bool(insp.has_client)),
        (
            "clientRel".into(),
            insp.client_rel.clone().map_or(Json::Null, Json::Str),
        ),
        (
            "patchEntries".into(),
            Json::Arr(
                insp.patch_entries
                    .iter()
                    .map(|e| {
                        Json::Obj(vec![
                            ("id".into(), e.id.clone().map_or(Json::Null, Json::Str)),
                            ("name".into(), e.name.clone().map_or(Json::Null, Json::Str)),
                            ("disabled".into(), Json::Bool(e.disabled)),
                            (
                                "configKeys".into(),
                                Json::Arr(
                                    e.config_keys.iter().map(|k| Json::Str(k.clone())).collect(),
                                ),
                            ),
                        ])
                    })
                    .collect(),
            ),
        ),
        (
            "tools".into(),
            Json::Arr(
                insp.tools
                    .iter()
                    .map(|t| {
                        Json::Obj(vec![
                            ("name".into(), Json::Str(t.name.clone())),
                            ("desc".into(), Json::Str(t.desc.clone())),
                        ])
                    })
                    .collect(),
            ),
        ),
        (
            "files".into(),
            Json::Arr(insp.files.iter().map(|f| Json::Str(f.clone())).collect()),
        ),
    ]
}

fn register_inspection(
    req: &Json,
    insp: &memchain_plugin::BundleInspection,
    source: &str,
    install_dir: &str,
    category_override: Option<String>,
    extra: &[(String, Json)],
) -> Json {
    let category = category_override
        .filter(|c| !c.trim().is_empty())
        .unwrap_or_else(|| insp.validated.category.clone());
    let source = source.to_string();
    let install_dir = install_dir.to_string();
    let mut pairs = inspection_json(insp, &source, &install_dir);
    // 下载类导入的附加回包字段（downloaded/integrityVerified 等）
    pairs.extend(extra.iter().cloned());
    // category 覆盖时回显实际落库值
    if let Some(slot) = pairs.iter_mut().find(|(k, _)| k == "category") {
        slot.1 = Json::Str(category.clone());
    }
    with_store(req, |store| {
        let p = Plugin {
            name: insp.validated.name.clone(),
            version: insp.validated.version.clone(),
            manifest: insp.manifest_text.clone(),
            enabled: true,
            installed_at: memchain_storage::now_ms(),
            category,
            source,
            scope: String::new(),
            install_dir,
        };
        match store.upsert_plugin(&p) {
            Ok(()) => ok(pairs),
            Err(e) => store_err(e),
        }
    })
}

/// 本地目录真导入：读 manifest + cordis.patch.yml + bundle 入口，
/// 沙箱真加载后登记（install_dir 记原目录）。
fn handle_plugins_import_local(req: &Json) -> Json {
    let b = body_of(req);
    let path = pick_str(req, &b, &["path", "dir"]).unwrap_or_default();
    if path.is_empty() {
        return err_status(
            400,
            "先选择插件文件夹（里面要有 package.json 与 cordis.patch.yml）",
        );
    }
    let insp = match memchain_plugin::inspect_plugin_dir(Path::new(&path)) {
        Ok(i) => i,
        Err(e) => return err_status(400, e),
    };
    let source = pick_str(req, &b, &["source"]).unwrap_or_else(|| "local".to_string());
    let install_dir = Path::new(&path)
        .canonicalize()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or(path);
    register_inspection(
        req,
        &insp,
        &source,
        &install_dir,
        pick_str(req, &b, &["category"]),
        &[],
    )
}

fn decode_base64(text: &str) -> Result<Vec<u8>, String> {
    // 前端 FileReader 常见形态 data:...;base64,xxxx 一并认
    let text = match text.trim().strip_prefix("data:") {
        Some(rest) => match rest.split_once(";base64,") {
            Some((_, data)) => data,
            None => return Err("tarball base64 数据损坏（data URL 缺 ;base64,）".to_string()),
        },
        None => text,
    };
    fn val(c: u8) -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = text.bytes().filter(|c| !c.is_ascii_whitespace()).collect();
    if clean.is_empty() {
        return Err("tarball base64 数据为空，先选择 .tgz 离线包".to_string());
    }
    if clean.len() % 4 != 0 {
        return Err("tarball base64 数据损坏（长度不对）".to_string());
    }
    // 填充符只能出现在最末尾 1-2 个（AB==CD==、AB=C 这类
    // 中途填充是损坏数据，不能解出垃圾字节再报 gzip 错）
    let pad_total = clean.iter().filter(|&&c| c == b'=').count();
    if pad_total > 2 || clean[..clean.len() - pad_total].iter().any(|&c| c == b'=') {
        return Err("tarball base64 数据损坏（填充符位置不对）".to_string());
    }
    let mut out = Vec::with_capacity(clean.len() / 4 * 3);
    for chunk in clean.chunks(4) {
        let pad = chunk.iter().filter(|&&c| c == b'=').count();
        let mut acc: u32 = 0;
        for (i, &c) in chunk.iter().enumerate() {
            if c == b'=' {
                if i < 2 {
                    return Err("tarball base64 数据损坏".to_string());
                }
            } else {
                acc |= val(c).ok_or("tarball base64 数据损坏")? << (18 - 6 * i);
            }
        }
        out.push((acc >> 16) as u8);
        if pad < 2 {
            out.push((acc >> 8) as u8);
        }
        if pad < 1 {
            out.push(acc as u8);
        }
    }
    Ok(out)
}

/// 插件名 → plugins/ 下的安装目录名。普通安全名原样用；
/// 含 `/`、`@` 等需清洗的名字（@scope/pkg）清洗后带名字
/// sha256 前 8 位后缀，防 a/b 与 a_b、@scope/pkg 与
/// _scope_pkg 撞同一目录互覆；"."/".."、Windows 保留名
/// （CON/PRN/AUX/NUL/COM1..）、尾随点/空格一律走清洗+后缀，
/// 绝不让目录名逃出 plugins/。
fn plugin_install_dir_name(name: &str) -> String {
    let plain = !name.is_empty()
        && name.len() <= 100
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        && name != "."
        && name != ".."
        && !name.ends_with('.')
        && !matches!(
            name.split('.')
                .next()
                .unwrap_or("")
                .to_ascii_uppercase()
                .as_str(),
            "CON"
                | "PRN"
                | "AUX"
                | "NUL"
                | "COM1"
                | "COM2"
                | "COM3"
                | "COM4"
                | "COM5"
                | "COM6"
                | "COM7"
                | "COM8"
                | "COM9"
                | "LPT1"
                | "LPT2"
                | "LPT3"
                | "LPT4"
                | "LPT5"
                | "LPT6"
                | "LPT7"
                | "LPT8"
                | "LPT9"
        );
    if plain {
        return name.to_string();
    }
    let mut cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') {
                c
            } else {
                '_'
            }
        })
        .collect();
    while cleaned.ends_with('.') || cleaned.ends_with(' ') {
        cleaned.pop();
    }
    if cleaned.is_empty() || cleaned == "." || cleaned == ".." {
        cleaned = "plugin".to_string();
    }
    if cleaned.len() > 80 {
        cleaned.truncate(80);
    }
    let hash = memchain_update::sha256_hex(name.as_bytes());
    format!("{cleaned}-{}", &hash[..8])
}

/// 归档字节落盘归位公共逻辑（tarball 离线包 / npm 下载 /
/// GitHub archive 共用）：解包落点 body.destDir 显式给，或
/// dbPath 同级 `plugins/<包名>`（先解到临时目录全量校验，
/// 过了再按包名归位、重装替换旧解包目录；校验失败 inspect
/// 已清临时目录，不登记不留半成品）。`inspect` 决定解包校验
/// 口径（tgz / 通用 archive+子目录），`extra` 为下载类导入的
/// 附加回包字段。
fn import_archive_bytes(
    req: &Json,
    bytes: &[u8],
    source: &str,
    category: Option<String>,
    extra: &[(String, Json)],
    inspect: impl Fn(&[u8], &Path) -> Result<memchain_plugin::BundleInspection, String>,
) -> Json {
    let b = body_of(req);
    if let Some(dest) = pick_str(req, &b, &["destDir"]) {
        let insp = match inspect(bytes, Path::new(&dest)) {
            Ok(i) => i,
            Err(e) => return err_status(400, e),
        };
        return register_inspection(req, &insp, source, &dest, category, extra);
    }
    // 默认落点：dbPath 同级 plugins/ 下，先解到临时目录校验，
    // 过了再按包名归位
    let db_path = match opt_str(req, "dbPath") {
        Ok(Some(p)) if !p.is_empty() => p.to_string(),
        _ => return err("缺 dbPath（数据路由需要 sidecar 传数据库路径）"),
    };
    let base = Path::new(&db_path)
        .parent()
        .map(|p| p.join("plugins"))
        .unwrap_or_else(|| PathBuf::from("plugins"));
    if let Err(e) = std::fs::create_dir_all(&base) {
        return err_status(500, format!("插件目录创建失败：{e}"));
    }
    let tmp = base.join(format!(
        ".import-{}-{}",
        std::process::id(),
        memchain_storage::now_ms()
    ));
    let insp = match inspect(bytes, &tmp) {
        Ok(i) => i,
        Err(e) => return err_status(400, e),
    };
    let dest = base.join(plugin_install_dir_name(&insp.validated.name));
    // 落点必须是 plugins/ 的直接子目录：包名 ".."/"." 曾可让
    // dest 指向数据目录本身、随后 remove_dir_all 删库（P0）。
    if dest.parent() != Some(base.as_path()) {
        let _ = std::fs::remove_dir_all(&tmp);
        return err_status(400, "插件包名不合法，无法确定安装目录");
    }
    // 换装原子性：旧目录先挪备份，新目录归位+登记都成功才删
    // 备份；登记失败回滚旧目录，不留「库里旧版、盘上新版」。
    let backup = base.join(format!(
        ".backup-{}-{}",
        std::process::id(),
        memchain_storage::now_ms()
    ));
    let had_old = dest.exists();
    if had_old {
        if let Err(e) = std::fs::rename(&dest, &backup) {
            let _ = std::fs::remove_dir_all(&tmp);
            return err_status(500, format!("旧解包目录备份失败：{e}"));
        }
    }
    if let Err(e) = std::fs::rename(&tmp, &dest) {
        if had_old {
            let _ = std::fs::rename(&backup, &dest);
        }
        let _ = std::fs::remove_dir_all(&tmp);
        return err_status(500, format!("解包目录归位失败：{e}"));
    }
    let install_dir = dest.to_string_lossy().to_string();
    let out = register_inspection(req, &insp, source, &install_dir, category, extra);
    if matches!(out.get("ok"), Some(Json::Bool(true))) {
        if had_old {
            let _ = std::fs::remove_dir_all(&backup);
        }
    } else {
        let _ = std::fs::remove_dir_all(&dest);
        if had_old {
            let _ = std::fs::rename(&backup, &dest);
        }
    }
    out
}

/// `.tgz` 字节真导入（离线包与 npm 下载共用同一落盘归位口径）。
fn import_tarball_bytes(
    req: &Json,
    bytes: &[u8],
    source: &str,
    category: Option<String>,
    extra: &[(String, Json)],
) -> Json {
    import_archive_bytes(req, bytes, source, category, extra, |bytes, dest| {
        memchain_plugin::inspect_tgz(bytes, dest)
    })
}

/// GitHub archive 字节真导入：通用 archive 解包（顶层目录剥除
/// + monorepo 子目录定位在 inspect_archive 内），归位口径同
/// tarball。
fn register_archive_bytes(
    req: &Json,
    bytes: &[u8],
    source: &str,
    category: Option<String>,
    subdir: Option<&str>,
    extra: &[(String, Json)],
) -> Json {
    import_archive_bytes(req, bytes, source, category, extra, |bytes, dest| {
        memchain_plugin::inspect_archive(bytes, dest, subdir)
    })
}

/// `.tgz` 离线包真导入：真解包（防穿越/链接/炸弹）+ 全量校验
/// 后登记。解包落点：body.destDir 显式给，或 dbPath 同级
/// `plugins/<包名>`（重装替换旧解包目录）。
fn handle_plugins_import_tarball(req: &Json) -> Json {
    let b = body_of(req);
    let bytes = if let Some(path) = pick_str(req, &b, &["path"]) {
        match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(e) => return err_status(400, format!("读不到离线包 {path}：{e}")),
        }
    } else if let Some(data) = pick_str(req, &b, &["dataBase64"]) {
        match decode_base64(&data) {
            Ok(bytes) => bytes,
            Err(e) => return err_status(400, e),
        }
    } else {
        return err_status(400, "先选择 .tgz 离线包");
    };
    let source = pick_str(req, &b, &["source"]).unwrap_or_else(|| {
        // 前端契约：带 fileName 时来源记 tarball:<文件名>
        match pick_str(req, &b, &["fileName", "filename"]) {
            Some(f) if !f.trim().is_empty() => format!("tarball:{}", f.trim()),
            _ => "tarball".to_string(),
        }
    });
    let category = pick_str(req, &b, &["category"]);
    // downloaded:false 明示本地包（前端 PluginImportResult 口径，
    // 缺字段时前端默认 true 会误报「已下载」）
    import_tarball_bytes(
        req,
        &bytes,
        &source,
        category,
        &[("downloaded".into(), Json::Bool(false))],
    )
}

/// npm 真安装：registry 解析 spec → 下载 tarball（integrity
/// 校验在 memchain-plugin）→ 同 tarball 落盘归位登记。
/// source 落 `npm:<name>@<version>`（实际下载到的确切版本，
/// 不是 spec 里可能浮动的范围）。
fn handle_plugins_import_npm(req: &Json) -> Json {
    let b = body_of(req);
    let spec = pick_str(req, &b, &["spec"]).unwrap_or_default();
    if spec.trim().is_empty() {
        return err_status(400, "先填 npm 包名（如 @scope/pkg 或 @scope/pkg@1.0.0）");
    }
    let registry_base = pick_str(req, &b, &["registryBase", "registry"]);
    let category = pick_str(req, &b, &["category"]);
    let dl = match memchain_plugin::fetch_npm_tarball(&spec, registry_base.as_deref()) {
        Ok(d) => d,
        Err(e) => return err_status(400, e),
    };
    let source = format!("npm:{}@{}", dl.name, dl.version);
    let extra = vec![
        ("downloaded".into(), Json::Bool(true)),
        (
            "integrityVerified".into(),
            Json::Bool(dl.integrity_verified),
        ),
        ("tarballUrl".into(), Json::Str(dl.tarball_url.clone())),
    ];
    import_tarball_bytes(req, &dl.bytes, &source, category, &extra)
}

/// GitHub 真安装：spec 解析（owner/repo#ref[:子目录]）→ 下载
/// archive → inspect_archive 解包校验（子目录定位）→ 同
/// tarball 落盘归位登记。source 落 spec 的确切 ref 串。
fn handle_plugins_import_github(req: &Json) -> Json {
    let b = body_of(req);
    let spec_text = pick_str(req, &b, &["spec"]).unwrap_or_default();
    if spec_text.trim().is_empty() {
        return err_status(400, "先填 GitHub 仓库 owner/repo（可带 #分支/tag/commit）");
    }
    let spec = match memchain_plugin::parse_github_spec(&spec_text) {
        Ok(s) => s,
        Err(e) => return err_status(400, e),
    };
    let archive_base = pick_str(req, &b, &["archiveBase"]);
    let category = pick_str(req, &b, &["category"]);
    let bytes = match memchain_plugin::fetch_github_archive(&spec, archive_base.as_deref()) {
        Ok(bytes) => bytes,
        Err(e) => return err_status(400, e),
    };
    let source = spec.source_string();
    let extra = vec![("downloaded".into(), Json::Bool(true))];
    register_archive_bytes(
        req,
        &bytes,
        &source,
        category,
        spec.subdir.as_deref(),
        &extra,
    )
}

/// browser 半（dsh.client）入口代码上限：界面加载用，超了明确
/// 拒，不把几十 MB 塞进响应。
const MAX_CLIENT_BYTES: u64 = 2 << 20;

/// 取已安装插件的 browser 半入口代码（双面插件 client 半供给
/// 界面加载）：查 plugins 表 install_dir + manifest 的
/// dsh.client，防穿越读文件。无 client 回 hasClient:false +
/// 人话 hint（不是错误）；登记级旧插件（install_dir 空、只有
/// 登记信息没落盘）明确提示重新真安装，code 回 null。
fn handle_plugins_client(req: &Json) -> Json {
    let b = body_of(req);
    let name = pick_str(req, &b, &["name"]).unwrap_or_default();
    if name.is_empty() {
        return err_status(400, "缺插件 name");
    }
    with_store(req, |store| {
        let row = match store.get_plugin(&name) {
            Ok(Some(p)) => p,
            Ok(None) => return err_status(404, format!("插件不存在：{name}")),
            Err(e) => return store_err(e),
        };
        let manifest = match memchain_plugin::parse_manifest_json(&row.manifest) {
            Ok(m) => m,
            Err(e) => return err_status(400, format!("插件 {name} 的 manifest 解析失败：{e}")),
        };
        let version = if row.version.is_empty() {
            manifest.version.clone()
        } else {
            row.version.clone()
        };
        let Some(client_rel) = manifest.dsh_client.clone() else {
            return ok(vec![
                ("name".into(), Json::Str(name.clone())),
                ("version".into(), Json::Str(version)),
                ("clientRel".into(), Json::Null),
                ("code".into(), Json::Null),
                ("hasClient".into(), Json::Bool(false)),
                (
                    "hint".into(),
                    Json::Str(
                        "这个插件没有 browser 半（package.json 未声明 dsh.client），只有 host 半"
                            .into(),
                    ),
                ),
            ]);
        };
        if row.install_dir.trim().is_empty() {
            return ok(vec![
                ("name".into(), Json::Str(name.clone())),
                ("version".into(), Json::Str(version)),
                ("clientRel".into(), Json::Str(client_rel)),
                ("code".into(), Json::Null),
                ("hasClient".into(), Json::Bool(true)),
                (
                    "hint".into(),
                    Json::Str(format!(
                        "插件 {name} 是旧的登记级安装（只有登记信息、文件没落盘），\
                         拿不到 browser 半代码：请重新真安装（npm / GitHub / 本地目录 / .tgz 导入）后再试"
                    )),
                ),
            ]);
        }
        // 防穿越 + 大小上限后读（read_bundle 无大小上限，这里自带）
        if memchain_plugin::is_unsafe_bundle_path(&client_rel) {
            return err_status(
                400,
                format!("dsh.client 入口不安全：{client_rel}（只能是插件目录内的相对路径）"),
            );
        }
        let base = match Path::new(&row.install_dir).canonicalize() {
            Ok(p) => p,
            Err(e) => {
                return err_status(
                    400,
                    format!(
                        "插件 {name} 的安装目录不存在：{}（{e}），请重新真安装",
                        row.install_dir
                    ),
                )
            }
        };
        let real = match base.join(&client_rel).canonicalize() {
            Ok(p) => p,
            Err(_) => {
                return err_status(
                    400,
                    format!("插件 {name} 缺 browser 半文件（{client_rel} 不存在），请重新真安装"),
                )
            }
        };
        if !real.starts_with(&base) {
            return err_status(
                400,
                format!("dsh.client 入口不安全：{client_rel}（符号链接逃逸插件目录）"),
            );
        }
        match std::fs::metadata(&real) {
            Ok(m) if m.len() > MAX_CLIENT_BYTES => {
                return err_status(
                    400,
                    format!(
                        "browser 半入口文件过大（{} 字节，上限 {}MB）：{client_rel}",
                        m.len(),
                        MAX_CLIENT_BYTES >> 20
                    ),
                )
            }
            Ok(_) => {}
            Err(e) => return err_status(400, format!("browser 半文件读取失败：{e}")),
        }
        match std::fs::read_to_string(&real) {
            Ok(code) => ok(vec![
                ("name".into(), Json::Str(name.clone())),
                ("version".into(), Json::Str(version)),
                ("clientRel".into(), Json::Str(client_rel)),
                ("code".into(), Json::Str(code)),
                ("hasClient".into(), Json::Bool(true)),
            ]),
            Err(e) => err_status(400, format!("browser 半文件读取失败：{e}")),
        }
    })
}

// ---------- profile 组合（bundles 顺序 + patch 分层） ----------

const PLUGIN_PROFILE_KEY: &str = "plugin-profile";
const PLUGIN_SETTINGS_KEY: &str = "plugin-settings";

fn default_profile_json() -> Json {
    Json::Obj(vec![
        ("name".into(), Json::Str("default".into())),
        ("bundles".into(), Json::Arr(Vec::new())),
        ("patch".into(), Json::Arr(Vec::new())),
    ])
}

fn profile_json_of(profile: &memchain_plugin::profile::Profile) -> Json {
    Parser::parse(&memchain_plugin::profile::serialize_profile_json(profile))
        .unwrap_or_else(|_| default_profile_json())
}

/// 读 kv 里的 profile（无则默认空组合）；已存内容损坏明确报
/// 500 人话，不静默当默认把用户的组合吞掉。
fn read_profile(store: &Store) -> Result<memchain_plugin::profile::Profile, Json> {
    match store.kv_get(PLUGIN_PROFILE_KEY) {
        Ok(Some(raw)) if !raw.trim().is_empty() => {
            memchain_plugin::profile::parse_profile_json(&raw).map_err(|e| {
                err_status(
                    500,
                    format!("已保存的插件 profile 损坏：{e}（重新保存一次 profile 即可覆盖）"),
                )
            })
        }
        Ok(_) => memchain_plugin::profile::parse_profile_json(&default_profile_json().to_line())
            .map_err(|e| err_status(500, format!("默认 profile 构造失败：{e}"))),
        Err(e) => Err(store_err(e)),
    }
}

fn handle_plugins_profile_get(req: &Json) -> Json {
    with_store(req, |store| match read_profile(store) {
        Ok(profile) => ok(vec![("profile".into(), profile_json_of(&profile))]),
        Err(e) => e,
    })
}

/// 保存 profile：body.profile {name,bundles,patch} 先 parse
/// 校验（坏组合不落库），规范化后存 kv 并回显。
fn handle_plugins_profile_put(req: &Json) -> Json {
    let b = body_of(req);
    let profile_obj = match b.get("profile") {
        Some(v @ Json::Obj(_)) => v.clone(),
        // 容忍直接把 profile 平铺在 body（name/bundles/patch）
        _ if b.get("bundles").is_some() || b.get("patch").is_some() => b.clone(),
        _ => return err_status(400, "缺 profile（{name,bundles,patch}）"),
    };
    let profile = match memchain_plugin::profile::parse_profile_json(&profile_obj.to_line()) {
        Ok(p) => p,
        Err(e) => return err_status(400, e),
    };
    let stored = memchain_plugin::profile::serialize_profile_json(&profile);
    with_store(req, |store| {
        match store.kv_set(PLUGIN_PROFILE_KEY, &stored) {
            Ok(()) => ok(vec![("profile".into(), profile_json_of(&profile))]),
            Err(e) => store_err(e),
        }
    })
}

/// 读已安装插件的 cordis.patch.yml 条目（组合层 config 来源）；
/// 无 install_dir / 无 patch 文件按空条目，文件在但解析失败
/// 如实报错（调用方列 skipped，不拿坏 config 硬加载）。
fn read_patch_entries(install_dir: &str) -> Result<Vec<memchain_plugin::PatchEntry>, String> {
    if install_dir.trim().is_empty() {
        return Ok(Vec::new());
    }
    for file in ["cordis.patch.yml", "cordis.patch.yaml"] {
        let path = Path::new(install_dir).join(file);
        if path.is_file() {
            let text =
                std::fs::read_to_string(&path).map_err(|e| format!("{file} 读取失败：{e}"))?;
            return memchain_plugin::parse_cordis_patch(&text);
        }
    }
    Ok(Vec::new())
}

/// kv 里的 JSON 对象（plugin-settings）；缺失/损坏按空对象，
/// 不让一份坏 settings 挡住全部插件加载。
fn kv_json_obj(store: &Store, key: &str) -> Json {
    match store.kv_get(key) {
        Ok(Some(raw)) => match Parser::parse(&raw) {
            Ok(v @ Json::Obj(_)) => v,
            _ => Json::Obj(Vec::new()),
        },
        _ => Json::Obj(Vec::new()),
    }
}

/// 按 profile 组合真加载全部插件：resolve_profile 分层合并
/// config（bundle patch + profile patch）后按序对 enabled 且
/// 有 install_dir 的插件读 bundle 入口、带 services 沙箱运行
/// （settings 从 kv plugin-settings 读、逐插件传递并最终写
/// 回；sessions 只给摘要；models 本轮空表）。工具聚合重名不
/// 覆盖先到者、冲突列 conflicts；停用/登记级无落盘/加载失败
/// 列 skipped 说明，不拖垮其余插件。
fn handle_plugins_load_profile(req: &Json) -> Json {
    with_store(req, |store| {
        let profile = match read_profile(store) {
            Ok(p) => p,
            Err(e) => return e,
        };
        let rows = match store.list_plugins() {
            Ok(r) => r,
            Err(e) => return store_err(e),
        };
        let mut patch_errors: HashMap<String, String> = HashMap::new();
        let installed: Vec<memchain_plugin::profile::InstalledBundle> = rows
            .iter()
            .map(|p| {
                let patch_entries = match read_patch_entries(&p.install_dir) {
                    Ok(entries) => entries,
                    Err(e) => {
                        patch_errors.insert(p.name.clone(), e);
                        Vec::new()
                    }
                };
                // 自带 patch config：取 name 对位本插件的条目
                // （无对位条目取首条，bundle 主行通常在首），
                // 多条按序浅合并；条目 disabled 计入基础启停，
                // profile patch 仍可覆盖（resolve 层语义）
                let matching: Vec<&memchain_plugin::PatchEntry> = patch_entries
                    .iter()
                    .filter(|e| e.name.as_deref() == Some(p.name.as_str()))
                    .collect();
                let chosen: Vec<&memchain_plugin::PatchEntry> = if matching.is_empty() {
                    patch_entries.iter().take(1).collect()
                } else {
                    matching
                };
                let mut patch_config =
                    memchain_plugin::profile::InstalledBundle::default().patch_config;
                let mut patch_disabled = false;
                for entry in chosen {
                    patch_disabled |= entry.disabled;
                    for (k, v) in &entry.config {
                        patch_config.insert(k.clone(), v.clone());
                    }
                }
                memchain_plugin::profile::InstalledBundle {
                    name: p.name.clone(),
                    enabled: p.enabled && !patch_disabled,
                    patch_config,
                }
            })
            .collect();
        let resolved = match memchain_plugin::profile::resolve_profile(&profile, &installed) {
            Ok(r) => r,
            Err(e) => return err_status(400, e),
        };
        let rows_by_name: HashMap<&str, &Plugin> =
            rows.iter().map(|p| (p.name.as_str(), p)).collect();

        // services：settings 逐插件传递（插件改完下一个看得到），
        // sessions 摘要（上限 100 条，置顶/最近在前），models 空表
        let mut settings = kv_json_obj(store, PLUGIN_SETTINGS_KEY);
        let sessions_json = Json::Arr(
            store
                .list_sessions()
                .unwrap_or_default()
                .iter()
                .take(100)
                .map(|s| {
                    Json::Obj(vec![
                        ("id".into(), Json::Str(s.id.clone())),
                        ("title".into(), Json::Str(s.title.clone())),
                        (
                            "parent".into(),
                            s.parent.clone().map_or(Json::Null, Json::Str),
                        ),
                        ("pinned".into(), Json::Bool(s.pinned)),
                        ("archived".into(), Json::Bool(s.archived)),
                        ("goal".into(), Json::Str(s.goal.clone())),
                        ("created".into(), Json::Num(s.created.to_string())),
                        ("updated".into(), Json::Num(s.updated.to_string())),
                    ])
                })
                .collect(),
        );

        let mut loaded: Vec<Json> = Vec::new();
        let mut skipped: Vec<Json> = Vec::new();
        let mut conflicts: Vec<Json> = Vec::new();
        let mut agg_tools: Vec<Json> = Vec::new();
        let mut tool_owner: HashMap<String, String> = HashMap::new();
        let mut effects_total: usize = 0;
        let skip = |skipped: &mut Vec<Json>, name: &str, reason: String| {
            skipped.push(Json::Obj(vec![
                ("name".into(), Json::Str(name.to_string())),
                ("reason".into(), Json::Str(reason)),
            ]));
        };

        for bundle in &resolved {
            let Some(row) = rows_by_name.get(bundle.name.as_str()) else {
                skip(
                    &mut skipped,
                    &bundle.name,
                    "profile 里有这个 bundle，但还没安装".into(),
                );
                continue;
            };
            // 生效启停以 resolve 结果为准（profile patch 可覆盖
            // 已安装状态与 bundle 自带 patch 的 disabled）
            if !bundle.enabled {
                skip(
                    &mut skipped,
                    &row.name,
                    if row.enabled {
                        "已停用（cordis.patch.yml / profile patch）".into()
                    } else {
                        "插件已停用".into()
                    },
                );
                continue;
            }
            if row.install_dir.trim().is_empty() {
                skip(
                    &mut skipped,
                    &row.name,
                    "登记级旧插件（文件没落盘），需重新真安装（npm / GitHub / 本地目录 / .tgz 导入）"
                        .into(),
                );
                continue;
            }
            if let Some(e) = patch_errors.get(&row.name) {
                skip(
                    &mut skipped,
                    &row.name,
                    format!("cordis.patch.yml 解析失败：{e}"),
                );
                continue;
            }
            let bundle_rel = match memchain_plugin::parse_manifest_json(&row.manifest) {
                Ok(m) => match m.dsh_bundle {
                    Some(rel) => rel,
                    None => {
                        skip(
                            &mut skipped,
                            &row.name,
                            "package.json 里没有 dsh.bundle，不是 DSH 插件包".into(),
                        );
                        continue;
                    }
                },
                Err(e) => {
                    skip(&mut skipped, &row.name, format!("manifest 解析失败：{e}"));
                    continue;
                }
            };
            let code = match memchain_plugin::read_bundle(Path::new(&row.install_dir), &bundle_rel)
            {
                Ok(c) => c,
                Err(e) => {
                    skip(&mut skipped, &row.name, format!("加载失败：{e}"));
                    continue;
                }
            };
            // 合并后 config（Map）拼 JSON 文本喂沙箱；core 不
            // 直接依赖 serde_json，值走其 Display（即 JSON 文本）
            let config_json = format!(
                "{{{}}}",
                bundle
                    .config
                    .iter()
                    .map(|(k, v)| format!("{}:{}", Json::Str(k.clone()).to_line(), v))
                    .collect::<Vec<_>>()
                    .join(",")
            );
            let services_json = Json::Obj(vec![
                ("settings".into(), settings.clone()),
                ("sessions".into(), sessions_json.clone()),
                ("models".into(), Json::Arr(Vec::new())),
            ])
            .to_line();
            let outcome = match memchain_plugin::run_plugin_bundle_with_services(
                &code,
                &config_json,
                &services_json,
                Default::default(),
            ) {
                Ok(o) => o,
                Err(e) => {
                    skip(&mut skipped, &row.name, format!("加载失败：{e}"));
                    continue;
                }
            };
            // settings 传递：插件改过的 settings 成为下一个的输入，
            // 全部跑完写回 kv（坏 JSON 不采纳、保留上一份）
            if !outcome.settings_json.trim().is_empty() {
                if let Ok(parsed @ Json::Obj(_)) = Parser::parse(&outcome.settings_json) {
                    settings = parsed;
                }
            }
            effects_total += outcome.effects_run as usize;
            for tool in &outcome.tools {
                match tool_owner.get(&tool.name) {
                    Some(owner) => conflicts.push(Json::Obj(vec![
                        ("name".into(), Json::Str(tool.name.clone())),
                        ("plugin".into(), Json::Str(row.name.clone())),
                        ("keptFrom".into(), Json::Str(owner.clone())),
                        (
                            "reason".into(),
                            Json::Str(format!(
                                "与 {owner} 的同名工具冲突，保留先加载的 {owner}，{} 的这条未注册",
                                row.name
                            )),
                        ),
                    ])),
                    None => {
                        tool_owner.insert(tool.name.clone(), row.name.clone());
                        agg_tools.push(Json::Obj(vec![
                            ("name".into(), Json::Str(tool.name.clone())),
                            ("desc".into(), Json::Str(tool.desc.clone())),
                            ("plugin".into(), Json::Str(row.name.clone())),
                        ]));
                    }
                }
            }
            loaded.push(Json::Obj(vec![
                ("name".into(), Json::Str(row.name.clone())),
                (
                    "tools".into(),
                    Json::Arr(
                        outcome
                            .tools
                            .iter()
                            .map(|t| {
                                Json::Obj(vec![
                                    ("name".into(), Json::Str(t.name.clone())),
                                    ("desc".into(), Json::Str(t.desc.clone())),
                                ])
                            })
                            .collect(),
                    ),
                ),
                (
                    "logs".into(),
                    Json::Arr(outcome.logs.iter().map(|l| Json::Str(l.clone())).collect()),
                ),
                (
                    "effectsRun".into(),
                    Json::Num(outcome.effects_run.to_string()),
                ),
                (
                    "inject".into(),
                    Json::Arr(
                        outcome
                            .inject
                            .iter()
                            .map(|s| Json::Str(s.clone()))
                            .collect(),
                    ),
                ),
            ]));
        }
        // profile 点名但没装的 bundle 由 resolve_profile 直接
        // 报错列出（拼写错误当场暴露），不静默进 skipped
        // settings 写回（至少一个插件真跑过才写，避免空跑覆盖）
        let settings_saved = if loaded.is_empty() {
            true
        } else {
            store
                .kv_set(PLUGIN_SETTINGS_KEY, &settings.to_line())
                .is_ok()
        };
        let mut pairs = vec![
            ("profile".into(), profile_json_of(&profile)),
            ("loaded".into(), Json::Arr(loaded)),
            ("tools".into(), Json::Arr(agg_tools)),
            ("conflicts".into(), Json::Arr(conflicts)),
            ("skipped".into(), Json::Arr(skipped)),
            ("effectsRun".into(), Json::Num(effects_total.to_string())),
            ("settings".into(), settings),
            ("settingsSaved".into(), Json::Bool(settings_saved)),
        ];
        if !settings_saved {
            pairs.push((
                "hint".into(),
                Json::Str("插件已加载，但 settings 写回数据库失败，下次加载可能还是旧设置".into()),
            ));
        }
        ok(pairs)
    })
}

pub(crate) fn scope_of_json(v: Option<&Json>) -> Result<memchain_plugin::Scope, String> {
    match v {
        None | Some(Json::Null) => Ok(memchain_plugin::Scope::all()),
        Some(Json::Arr(items)) => {
            let mut ids = Vec::new();
            for item in items {
                match item.as_str() {
                    Some(s) if !s.trim().is_empty() => ids.push(s.trim().to_string()),
                    _ => return Err("作用域对话 id 必须是非空字符串".to_string()),
                }
            }
            Ok(memchain_plugin::Scope::only(ids))
        }
        Some(_) => Err("作用域 scope 应为 null（全部对话）或对话 id 数组".to_string()),
    }
}

/// 设置插件作用域白名单。带 parentScope 时按父子只缩不扩校验
/// （子作用域超出父作用域直接拒、原作用域不动）；不带则是
/// 管理员顶层设置。
fn handle_plugins_scope(req: &Json) -> Json {
    let b = body_of(req);
    let name = pick_str(req, &b, &["name"]).unwrap_or_default();
    if name.is_empty() {
        return err_status(400, "缺插件 name");
    }
    let requested = match scope_of_json(pick(req, &b, "scope")) {
        Ok(s) => s,
        Err(e) => return err_status(400, e),
    };
    let effective = if pick(req, &b, "parentScope").is_some() {
        let parent = match scope_of_json(pick(req, &b, "parentScope")) {
            Ok(s) => s,
            Err(e) => return err_status(400, e),
        };
        match parent.narrow(&requested) {
            Ok(s) => s,
            Err(e) => return err_status(400, e.to_string()),
        }
    } else {
        requested
    };
    let stored = match effective.conversation_ids() {
        None => String::new(),
        Some(ids) => Json::Arr(ids.into_iter().map(Json::Str).collect()).to_line(),
    };
    with_store(req, |store| match store.set_plugin_scope(&name, &stored) {
        Ok(true) => ok(vec![
            ("name".into(), Json::Str(name.clone())),
            ("scope".into(), plugin_scope_json(&stored)),
        ]),
        Ok(false) => err_status(404, format!("插件不存在：{name}")),
        Err(e) => store_err(e),
    })
}

/// 解析 GitHub 安装 spec（支持 #ref[:子目录]），回 manifest
/// raw 地址与落库 source 串；拉取本身归调用方（前端 fetch /
/// 后续 sidecar 路由），解析口径与前端一致。
fn handle_plugin_spec(req: &Json) -> Json {
    let b = body_of(req);
    let spec = pick_str(req, &b, &["spec"]).unwrap_or_default();
    match memchain_plugin::parse_github_spec(&spec) {
        Ok(s) => ok(vec![
            ("engine".into(), Json::Str("rust".into())),
            ("owner".into(), Json::Str(s.owner.clone())),
            ("repo".into(), Json::Str(s.repo.clone())),
            (
                "ref".into(),
                s.git_ref.clone().map_or(Json::Null, Json::Str),
            ),
            (
                "subdir".into(),
                s.subdir.clone().map_or(Json::Null, Json::Str),
            ),
            ("rawUrl".into(), Json::Str(s.raw_package_json_url())),
            ("source".into(), Json::Str(s.source_string())),
        ]),
        Err(e) => err_status(400, e),
    }
}

fn handle_state_get(req: &Json) -> Json {
    with_store(req, |store| match store.kv_get("frontend-state") {
        Ok(Some(raw)) => match Parser::parse(&raw) {
            Ok(state) => ok(vec![("state".into(), state)]),
            Err(e) => err_status(500, format!("前端状态镜像解析失败：{e}")),
        },
        Ok(None) => ok(vec![("state".into(), Json::Null)]),
        Err(e) => store_err(e),
    })
}

/// 状态镜像里的数字字段：真值才取（`s.created || Date.now()` 口径）。
fn state_num(v: Option<&Json>) -> Option<i64> {
    match v {
        Some(x) if truthy(x) => x.as_f64().filter(|n| n.is_finite()).map(|n| n as i64),
        _ => None,
    }
}

/// 状态镜像 tags/keys 归一（sidecar state PUT 口径，与节点 PATCH 的
/// toArr 略不同：字符串切分不去 #）。
fn state_tags(v: Option<&Json>) -> String {
    match v {
        Some(a @ Json::Arr(_)) => a.to_line(),
        Some(Json::Str(s)) => Json::Arr(
            s.split([',', '，'])
                .map(|x| x.trim().to_string())
                .filter(|x| !x.is_empty())
                .map(Json::Str)
                .collect(),
        )
        .to_line(),
        _ => "[]".to_string(),
    }
}

fn handle_state_put(req: &Json) -> Json {
    let b = body_of(req);
    let state = match b.get("state") {
        Some(v @ (Json::Obj(_) | Json::Arr(_))) => v.clone(),
        _ => return err_status(400, "缺 state"),
    };
    with_store(req, |store| {
        // 与原路由同序：先落 kv 镜像原文，再拆表同步；拆表失败镜像已在
        if let Err(e) = store.kv_set("frontend-state", &state.to_line()) {
            return store_err(e);
        }
        let sessions = match state.get("sessions") {
            None | Some(Json::Null) => Vec::new(),
            Some(Json::Arr(items)) => items.clone(),
            Some(_) => {
                return err_status(500, "state.sessions 不是数组，拆表同步失败（镜像已保存）")
            }
        };
        let count = sessions.len();
        let mut states: Vec<SessionState> = Vec::new();
        for s in &sessions {
            let sid = match s.get("id") {
                Some(v) if truthy(v) => js_string(v),
                _ => return err_status(500, "state 会话缺 id，拆表同步失败（镜像已保存）"),
            };
            let now = memchain_storage::now_ms();
            let created = state_num(s.get("created")).unwrap_or(now);
            let session = Session {
                id: sid.clone(),
                title: body_str_or(s, "title", "新对话"),
                parent: match s.get("parent") {
                    Some(v) if truthy(v) => Some(js_string(v)),
                    _ => None,
                },
                pinned: s.get("pinned").map(truthy).unwrap_or(false),
                archived: s.get("archived").map(truthy).unwrap_or(false),
                goal: body_str_or(s, "goal", ""),
                work_path: body_str_or(s, "workPath", ""),
                created,
                updated: state_num(s.get("updated")).unwrap_or(now),
                // 镜像带 sortOrder/order 才认；冲突更新不覆盖库里
                // 已排好的顺序（sync_frontend_state 口径）
                sort_order: state_num(
                    s.get("sortOrder").or_else(|| s.get("order")),
                )
                .unwrap_or(0),
            };
            let msg_base = state_num(s.get("created")).unwrap_or(now);
            let messages = match s.get("messages") {
                Some(Json::Arr(items)) => items
                    .iter()
                    .enumerate()
                    .map(|(i, m)| StoreMessage {
                        id: 0,
                        session_id: sid.clone(),
                        role: match m.get("role") {
                            Some(v) if !matches!(v, Json::Null) => js_string(v),
                            _ => String::new(),
                        },
                        text: body_str_or(m, "text", ""),
                        meta: body_str_or(m, "meta", ""),
                        created: msg_base + i as i64,
                    })
                    .collect(),
                _ => Vec::new(),
            };
            let mut nodes: Vec<StoreNode> = Vec::new();
            if let Some(Json::Arr(items)) = s.get("nodes") {
                for n in items {
                    let nid = match n.get("id") {
                        Some(v) if truthy(v) => js_string(v),
                        _ => return err_status(500, "state 节点缺 id，拆表同步失败（镜像已保存）"),
                    };
                    // n.keys || n.semKeys || n.sem_keys 为数组才直用；
                    // 否则看 (n.keys || n.sem_keys) 是不是字符串切分
                    let keys_arr = ["keys", "semKeys", "sem_keys"]
                        .iter()
                        .find_map(|k| match n.get(k) {
                            Some(v) if truthy(v) => Some(v),
                            _ => None,
                        })
                        .filter(|v| matches!(v, Json::Arr(_)));
                    let sem_keys = match keys_arr {
                        Some(a) => a.to_line(),
                        None => {
                            let src = match n.get("keys") {
                                Some(v) if truthy(v) => Some(v),
                                _ => n.get("sem_keys"),
                            };
                            state_tags(src)
                        }
                    };
                    nodes.push(StoreNode {
                        id: nid,
                        session_id: sid.clone(),
                        title: body_str_or(n, "title", ""),
                        body: body_str_or(n, "body", ""),
                        kind: body_str_or(n, "kind", "RAG 语义点"),
                        tags: state_tags(n.get("tags")),
                        sem_keys,
                        score: state_num(n.get("score")).unwrap_or(0),
                        layer: body_str_or(n, "layer", "L1"),
                        parent: match n.get("parent") {
                            Some(v) if truthy(v) => Some(js_string(v)),
                            _ => None,
                        },
                        created: state_num(n.get("created")).unwrap_or(now),
                    });
                }
            }
            states.push(SessionState {
                session,
                messages,
                nodes,
            });
        }
        match store.sync_frontend_state(&states) {
            Ok(()) => ok(vec![("sessions".into(), Json::Num(count.to_string()))]),
            Err(e) => store_err(e),
        }
    })
}

/// SLC 降级回收：计划真值在 memchain-memory
/// `plan_slc_demotion`（严格三相位：清 RAG→L3 / TAG L1 压
/// L2 / 原 L2 压 L3，相位内 P3 先丢、P0 最后动；超预算触发、
/// 降到目标水位 90% 即停留迟滞，L3 的 TAG 索引永不回收、
/// 永不删节点），经 storage 全库取数整批落库。预算默认 1M
/// 全库口径，旧 budgetNodes 按每节点 50 token 折算；预算
/// 非法（NaN）按 0 处理（三相位全降、satisfied=false、
/// budgetTokens 回 null，与旧口径一致）。
fn handle_memory_rebalance(req: &Json) -> Json {
    let b = body_of(req);
    let budget: f64 = match b.get("budgetTokens") {
        Some(v) if !matches!(v, Json::Null) => v.as_f64().unwrap_or(f64::NAN),
        _ => match b.get("budgetNodes") {
            Some(v) if truthy(v) => v.as_f64().unwrap_or(f64::NAN) * 50.0,
            _ => memchain_memory::SLC_DEFAULT_BUDGET_TOKENS as f64,
        },
    };
    let budget = if budget.is_nan() {
        f64::NAN
    } else {
        budget.max(0.0).floor()
    };
    with_store(req, |store| {
        let all = match store.list_nodes_oldest_first() {
            Ok(a) => a,
            Err(e) => return store_err(e),
        };
        let kind_of: HashMap<&str, &str> = all
            .iter()
            .map(|n| (n.id.as_str(), n.kind.as_str()))
            .collect();
        let config = memchain_memory::SlcBudgetConfig::with_budget(if budget.is_nan() {
            0
        } else {
            budget as u64
        });
        let plan = match store.rebalance_slc(&config) {
            Ok(p) => p,
            Err(e) => return store_err(e),
        };
        let moved = Json::Obj(vec![
            (
                "toL2".into(),
                Json::Num(
                    plan.actions
                        .iter()
                        .filter(|a| a.to == memchain_memory::SlcLayer::L2)
                        .count()
                        .to_string(),
                ),
            ),
            (
                "toL3".into(),
                Json::Num(
                    plan.actions
                        .iter()
                        .filter(|a| a.to == memchain_memory::SlcLayer::L3)
                        .count()
                        .to_string(),
                ),
            ),
            (
                "ragCleared".into(),
                Json::Num(
                    plan.actions
                        .iter()
                        .filter(|a| a.phase == 1)
                        .count()
                        .to_string(),
                ),
            ),
        ]);
        ok(vec![
            ("total".into(), Json::Num(all.len().to_string())),
            ("moved".into(), moved),
            (
                "budgetTokens".into(),
                if budget.is_nan() {
                    Json::Null
                } else {
                    json_num(budget)
                },
            ),
            (
                "targetTokens".into(),
                Json::Num(plan.target_tokens.to_string()),
            ),
            (
                "tokensBefore".into(),
                Json::Num(plan.tokens_before.to_string()),
            ),
            (
                "tokensAfter".into(),
                Json::Num(plan.tokens_after.to_string()),
            ),
            ("satisfied".into(), Json::Bool(plan.satisfied)),
            (
                "reachedTarget".into(),
                Json::Bool(plan.reached_target),
            ),
            (
                "overflowTokens".into(),
                Json::Num(plan.overflow_tokens.to_string()),
            ),
            (
                "actions".into(),
                Json::Arr(
                    plan.actions
                        .iter()
                        .take(1000)
                        .map(|a| {
                            Json::Obj(vec![
                                ("id".into(), Json::Str(a.id.clone())),
                                (
                                    "kind".into(),
                                    Json::Str(
                                        kind_of
                                            .get(a.id.as_str())
                                            .copied()
                                            .unwrap_or_default()
                                            .to_string(),
                                    ),
                                ),
                                ("from".into(), Json::Str(a.from.as_str().to_string())),
                                ("to".into(), Json::Str(a.to.as_str().to_string())),
                                ("phase".into(), Json::Num(a.phase.to_string())),
                                (
                                    "savedTokens".into(),
                                    Json::Num(a.saved_tokens.to_string()),
                                ),
                            ])
                        })
                        .collect(),
                ),
            ),
        ])
    })
}

/// 带 HTTP 状态码 + reason 的错误（auth 原路由失败带 reason 字段）。
fn err_reason(status: i64, reason: &str, hint: impl Into<String>) -> Json {
    let hint = hint.into();
    Json::Obj(vec![
        ("ok".to_string(), Json::Bool(false)),
        ("error".to_string(), Json::Str(hint.clone())),
        ("status".to_string(), Json::Num(status.to_string())),
        ("hint".to_string(), Json::Str(hint)),
        ("reason".to_string(), Json::Str(reason.to_string())),
    ])
}

/// 字段取值：body 优先，顶层兜底（见本节头注释）。
fn pick<'a>(req: &'a Json, body: &'a Json, key: &str) -> Option<&'a Json> {
    body.get(key).or_else(|| req.get(key))
}

/// 运行上下文保留键（dbPath/credPath/dataDir/appRoot/workspace/
/// codeVersion/shellVersion/nodePath）只认请求顶层：顶层由
/// sidecar 注入真值，body 是用户数据，同名字段不得冒充
/// （原 sidecar stripReserved 剥离，现 core 真值把关；
/// sidecar 剥离保留作旧 core 垫片，口径同 winpath 段）。
pub(crate) fn ctx_str(req: &Json, key: &str) -> Option<String> {
    match req.get(key) {
        Some(v) if truthy(v) => Some(js_string(v)),
        _ => None,
    }
}

/// `b.key || ''`：缺失/假值走空串，真值转字符串。
fn pick_str_or_empty(req: &Json, body: &Json, key: &str) -> String {
    match pick(req, body, key) {
        Some(v) if truthy(v) => js_string(v),
        _ => String::new(),
    }
}

/// 发信通道是否已配置：sidecar 转发时在 body 带 mailConfigured；
/// 明确 false 才按原路由回 503（不发码/不验码、不烧冷却），
/// 缺省按已配置处理（发信成败仍归 sidecar，失败调 revoke 回滚）。
fn mail_configured(req: &Json, body: &Json) -> bool {
    routes::mail_configured_now(req, body)
}

/// JS `Number(x)` 标量口径（since/createdAt 等字段）。
fn js_number(v: &Json) -> f64 {
    match v {
        Json::Num(n) => n.parse::<f64>().unwrap_or(f64::NAN),
        Json::Str(s) => {
            let t = s.trim();
            if t.is_empty() {
                0.0
            } else {
                t.parse::<f64>().unwrap_or(f64::NAN)
            }
        }
        Json::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Json::Null => 0.0,
        Json::Arr(items) => match items.len() {
            0 => 0.0,
            1 => js_number(&items[0]),
            _ => f64::NAN,
        },
        Json::Obj(_) => f64::NAN,
    }
}

/// JS `String.slice(0, n)`（n 为 UTF-16 码元数；恰切开代理对时
/// 退到完整字符前，不产生孤代理）。
fn js_slice(s: &str, max_utf16: usize) -> String {
    let mut out = String::new();
    let mut used = 0usize;
    for c in s.chars() {
        let w = c.len_utf16();
        if used + w > max_utf16 {
            break;
        }
        out.push(c);
        used += w;
    }
    out
}

/// JS `String.slice(-n)`（末 n 个 UTF-16 码元，MCP env 脱敏用）。
fn js_slice_last(s: &str, n: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut used = 0usize;
    let mut start = chars.len();
    while start > 0 {
        let w = chars[start - 1].len_utf16();
        if used + w > n {
            break;
        }
        used += w;
        start -= 1;
    }
    chars[start..].iter().collect()
}

/// JS `\s` 字符类与 `String.trim()` 口径（提炼消息文本用）。
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        ' ' | '\t' | '\n' | '\u{000b}' | '\u{000c}' | '\r' | '\u{00a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

// ----- 账号：验证码 / 注册 / 登录 -----

struct AuthState {
    codes: CodeStore,
    tokens: TokenStore,
}

fn auth_state() -> &'static Mutex<AuthState> {
    static STATE: OnceLock<Mutex<AuthState>> = OnceLock::new();
    STATE.get_or_init(|| {
        Mutex::new(AuthState {
            codes: CodeStore::new(),
            tokens: TokenStore::new(),
        })
    })
}

/// 发 token 并登记哈希→邮箱（明文只回客户端一次，与 sidecar 一致）。
fn issue_token(email: &str) -> String {
    let mut bytes = [0u8; memchain_account::token::TOKEN_BYTES];
    memchain_account::fill_random(&mut bytes);
    let token = memchain_account::token_from_random_bytes(&bytes);
    auth_state()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .tokens
        .issue(&token, email);
    token
}

/// 验证码输入归一：JS `!code`（缺失/null/false/0/''）按空码走
/// code_required，其余 String(code) 后由 CodeStore trim 比对
/// （数字型 code 123456 亦可验）。
fn code_input(req: &Json, body: &Json) -> String {
    pick_str_or_empty(req, body, "code")
}

fn handle_auth_code_issue(req: &Json) -> Json {
    let b = body_of(req);
    let email = pick_str_or_empty(req, &b, "email");
    if !memchain_account::is_valid_email(&email) {
        return err_reason(400, "bad_email", "邮箱格式不对，再检查一下");
    }
    if !mail_configured(req, &b) {
        return err_reason(
            503,
            "mail_not_configured",
            "发信通道还没配，验证码发不出去：到设置 → 账号 → 发信通道，服务器已预填（smtp.qq.com:465），填一次发信邮箱和授权码保存，再点「发送测试邮件」确认",
        );
    }
    let em = memchain_account::normalize_email(&email);
    let value = generate_code_value(memchain_account::random_u32);
    let now = memchain_storage::now_ms();
    let issued = auth_state()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .codes
        .issue(&em, value, now);
    match issued {
        // code 明文只经本地 core 通道回 sidecar 发信，sidecar 回
        // HTTP 前必须剥掉（原路由响应只有 expiresIn/cooldown/hint）
        Ok(code) => ok(vec![
            ("code".into(), Json::Str(code)),
            ("email".into(), Json::Str(em)),
            ("expiresIn".into(), Json::Num("300".into())),
            ("cooldown".into(), Json::Num("60".into())),
            (
                "hint".into(),
                Json::Str("验证码已发到邮箱，5 分钟内有效".into()),
            ),
        ]),
        Err(e) => {
            let status = match e {
                CodeError::Cooldown { .. } => 429,
                CodeError::InvalidCodeValue(_) => 500,
            };
            err_reason(status, e.reason(), e.hint())
        }
    }
}

fn handle_auth_code_verify(req: &Json) -> Json {
    let b = body_of(req);
    let email = pick_str_or_empty(req, &b, "email");
    let code = code_input(req, &b);
    let outcome = auth_state()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .codes
        .verify(&email, &code, memchain_storage::now_ms());
    if outcome.is_ok() {
        ok(vec![])
    } else {
        err_reason(
            400,
            outcome.reason().unwrap_or("code_wrong"),
            outcome.hint().unwrap_or("验证码不对"),
        )
    }
}

/// 发信失败回滚：删掉刚登记的验证码（sidecar 原路由发信失败即
/// codes.delete；不回滚则 60 秒冷却会挡住用户重试）。幂等。
fn handle_auth_code_revoke(req: &Json) -> Json {
    let b = body_of(req);
    let email = pick_str_or_empty(req, &b, "email");
    auth_state()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .codes
        .remove(&email);
    ok(vec![])
}

fn handle_auth_register(req: &Json) -> Json {
    let b = body_of(req);
    let em = memchain_account::normalize_email(&pick_str_or_empty(req, &b, "email"));
    if !memchain_account::is_valid_email(&em) {
        return err_status(400, "邮箱格式不对");
    }
    let password = match pick(req, &b, "password") {
        Some(Json::Str(s)) => s.clone(),
        _ => String::new(),
    };
    if !memchain_account::validate_password(&password) {
        return err_status(400, "密码至少 6 位");
    }
    let code = code_input(req, &b);
    let mail_ok = mail_configured(req, &b);
    with_store(req, |store| {
        match store.account_exists(&em) {
            Ok(true) => return err_status(409, "这个邮箱已注册，去登录"),
            Ok(false) => {}
            Err(e) => return store_err(e),
        }
        // 注册必须邮箱验证码校验，不降级绕过；未配发信先引导配置
        // （此序与原路由一致：未配发信时不消费验证码）
        if !mail_ok {
            return err_reason(
                503,
                "mail_not_configured",
                "注册需要邮箱验证码，但发信通道还没配：到设置 → 账号 → 发信通道，服务器已预填（smtp.qq.com:465），填一次发信邮箱和授权码保存，发测试邮件确认后回来注册",
            );
        }
        let outcome = auth_state()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .codes
            .verify(&em, &code, memchain_storage::now_ms());
        if !outcome.is_ok() {
            return err_reason(
                400,
                outcome.reason().unwrap_or("code_wrong"),
                outcome.hint().unwrap_or("验证码不对"),
            );
        }
        let mut salt_bytes = [0u8; memchain_account::password::SALT_BYTES];
        memchain_account::fill_random(&mut salt_bytes);
        let salt = memchain_account::new_salt(&salt_bytes);
        let account = Account {
            email: em.clone(),
            pass_hash: memchain_account::hash_password(&password, &salt),
            salt,
            created: memchain_storage::now_ms(),
        };
        if let Err(e) = store.insert_account(&account) {
            return store_err(e);
        }
        let token = issue_token(&em);
        ok(vec![
            ("email".into(), Json::Str(em.clone())),
            ("token".into(), Json::Str(token)),
            ("codeVerified".into(), Json::Bool(true)),
        ])
    })
}

fn handle_auth_login(req: &Json) -> Json {
    let b = body_of(req);
    let em = memchain_account::normalize_email(&pick_str_or_empty(req, &b, "email"));
    let password = match pick(req, &b, "password") {
        Some(Json::Str(s)) => s.clone(),
        _ => String::new(),
    };
    with_store(req, |store| {
        let account = match store.get_account(&em) {
            Ok(Some(a)) => a,
            Ok(None) => return err_status(404, "这个邮箱还没注册，先注册"),
            Err(e) => return store_err(e),
        };
        if !memchain_account::verify_password(&password, &account.salt, &account.pass_hash) {
            return err_status(401, "密码不对，再检查一下");
        }
        let token = issue_token(&em);
        ok(vec![
            ("email".into(), Json::Str(em.clone())),
            ("token".into(), Json::Str(token)),
        ])
    })
}

// ----- 团队：建房 / 加入 / 推 / 拉（房间状态 core 进程内） -----

fn team_rooms() -> &'static Mutex<TeamRooms> {
    static ROOMS: OnceLock<Mutex<TeamRooms>> = OnceLock::new();
    ROOMS.get_or_init(|| Mutex::new(TeamRooms::new()))
}

/// 邀请码猜测限速（真值 policy::TeamCodeRateLimiter，原
/// sidecar 内存计数）：来源 IP 由 sidecar 按 socket 注入
/// remoteIp 并覆盖客户端同名字段；没带 remoteIp 的直调方
/// 视为可信本机调用，不限速（直调语义不变）。
fn team_code_limiter() -> &'static Mutex<memchain_core::policy::TeamCodeRateLimiter> {
    static LIMITER: OnceLock<Mutex<memchain_core::policy::TeamCodeRateLimiter>> = OnceLock::new();
    LIMITER.get_or_init(|| Mutex::new(memchain_core::policy::TeamCodeRateLimiter::new()))
}

fn team_remote_ip(req: &Json, body: &Json) -> String {
    pick_str_or_empty(req, body, "remoteIp")
}

/// join/pull/push 入口限速判定：封禁中直接 429（同原 sidecar
/// reason/hint），None=放行。
fn team_rate_limit_reply(req: &Json, body: &Json) -> Option<Json> {
    let ip = team_remote_ip(req, body);
    if ip.is_empty() {
        return None;
    }
    let blocked = team_code_limiter()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_blocked(&ip, memchain_storage::now_ms());
    blocked.then(|| {
        err_reason(
            429,
            "team_rate_limited",
            "邀请码错误次数太多，先等一分钟再试（确认队长给的邀请码没填错）",
        )
    })
}

/// 队长机版本（跨版本提示）：sidecar 注入 codeVersion，
/// 缺失回退 shellVersion，都没有回空串（旧版不猜）。
fn team_captain_version(req: &Json) -> String {
    ctx_str(req, "codeVersion")
        .filter(|v| !v.trim().is_empty())
        .or_else(|| ctx_str(req, "shellVersion"))
        .map(|v| memchain_team::sanitize_version(&v))
        .unwrap_or_default()
}

/// 成功 join 清错码计数（同 policy note_success 口径）。
fn note_team_code_success(req: &Json, body: &Json) {
    let ip = team_remote_ip(req, body);
    if ip.is_empty() {
        return;
    }
    team_code_limiter()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .note_success(&ip, memchain_storage::now_ms());
}

/// 错码（房间不存在/邀请码不对）记一次失败。
fn note_team_code_failure(req: &Json, body: &Json) {
    let ip = team_remote_ip(req, body);
    if ip.is_empty() {
        return;
    }
    team_code_limiter()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .note_failure(&ip, memchain_storage::now_ms());
}

// 队长重启持久化：房间全状态（成员/事件/seq/去重键）落 kv
// `team-rooms-state`，每次建房/加入/推送后写；进程重启后首个
// team op 从 kv 恢复（同码内存已有则不覆盖，内存更新）。
// 旧版只有 `team-room` {code,role,created} 时无状态可恢复，
// 照旧建新房——不假装旧房间还在。
/// 房间全状态直拼 JSON（不 parse）：事件 type/memberId/payload
/// 本就是 JSON 文本（push 时 to_line / restore 时 to_line），
/// 原样嵌入即可。旧版每次 persist 把 MB 级快照 payload 全量
/// Parser::parse 再 to_line，心跳每 10 秒一人触发一次全量
/// 解析+序列化，是队长机卡顿大头。字符串字段（code/成员/
/// 哈希/去重键）仍走 Json::Str 转义，不手拼裸字符串。
fn team_state_line<'a>(
    rooms: impl Iterator<Item = (&'a String, &'a memchain_team::TeamRoom)>,
) -> String {
    let esc = |v: &str| Json::Str(v.to_string()).to_line();
    let mut out = String::from("{\"rooms\":{");
    let mut first_room = true;
    for (code, room) in rooms {
        if !first_room { out.push(','); }
        first_room = false;
        out.push_str(&esc(code));
        out.push_str(":{\"created\":");
        out.push_str(&room.created.to_string());
        out.push_str(",\"members\":[");
        for (i, m) in room.members.iter().enumerate() {
            if i > 0 { out.push(','); }
            out.push_str(&esc(m));
        }
        out.push_str("],\"tokenHashes\":{");
        for (i, (k, v)) in room.token_hashes.iter().enumerate() {
            if i > 0 { out.push(','); }
            out.push_str(&esc(k));
            out.push(':');
            out.push_str(&esc(v));
        }
        out.push_str("},\"banned\":[");
        for (i, m) in room.banned.iter().enumerate() {
            if i > 0 { out.push(','); }
            out.push_str(&esc(m));
        }
        out.push_str("],\"departed\":{");
        for (i, (k, v)) in room.departed.iter().enumerate() {
            if i > 0 { out.push(','); }
            out.push_str(&esc(k));
            out.push(':');
            out.push_str(&esc(v));
        }
        out.push_str("}");
        // 改名别名随房落盘：队长重启后 10 分钟窗口不丢，
        // 成员凭旧码仍能 resolve 到新房（旧落盘无此两键，
        // restore 按无别名处理）
        if let Some(prev) = &room.prev_code {
            out.push_str(",\"prevCode\":");
            out.push_str(&esc(prev));
            out.push_str(",\"prevUntil\":");
            out.push_str(&room.prev_until.to_string());
        }
        out.push_str(",\"seq\":");
        out.push_str(&room.seq.to_string());
        out.push_str(",\"events\":[");
        for (i, ev) in room.events.iter().enumerate() {
            if i > 0 { out.push(','); }
            out.push_str("{\"seq\":");
            out.push_str(&ev.seq.to_string());
            out.push_str(",\"type\":");
            out.push_str(&ev.kind_json);
            if let Some(m) = &ev.member_id_json {
                out.push_str(",\"memberId\":");
                out.push_str(m);
            }
            if let Some(pl) = &ev.payload_json {
                out.push_str(",\"payload\":");
                out.push_str(pl);
            }
            if let Some(k) = &ev.dedup_key {
                out.push_str(",\"dedupKey\":");
                out.push_str(&esc(k));
            }
            out.push_str(",\"at\":");
            out.push_str(&ev.at.to_string());
            out.push('}');
        }
        out.push_str("]}");
    }
    out.push_str("}}");
    out
}

/// 上次全量落盘成功时刻（profile 心跳防抖用）。
fn team_last_persist_ok() -> &'static Mutex<i64> {
    static LAST: OnceLock<Mutex<i64>> = OnceLock::new();
    LAST.get_or_init(|| Mutex::new(0))
}

/// profile 心跳防抖判定：30 秒内刚全量落盘过就跳过本次
/// （心跳只刷新 at/昵称/模型，下一心跳 10 秒后或任一真
/// 事件都会带上最新资料全量落盘；进程恰在此窗崩溃最多
/// 丢 30 秒心跳，重启后在线判定按旧 at 变灰、成员下一
/// 心跳即恢复，不丢任务/聊天）。
fn profile_persist_debounced(last_ok_ms: i64, now_ms: i64) -> bool {
    last_ok_ms > 0 && now_ms >= last_ok_ms && now_ms - last_ok_ms < 30_000
}

/// 恢复阻塞中（旧状态读不出/损坏）：persist 必失败，
/// push 直接拒绝不先改内存（0.4.17），免得事件/副作用
/// 在内存生效、重启消失、重试又重复。
fn team_restore_blocked() -> bool {
    team_restore_blocked_for()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_some()
}

/// 测试钩子：模拟 kv 写失败验 push/join 回滚（仅测试编译）。
#[cfg(test)]
static TEAM_PERSIST_FAIL_FOR_TEST: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// 令牌轮换 nonce 表（code|memberId -> (nonce, 过期时刻)）：
/// join 哈希不对时现发、一次性、2 分钟过期，见
/// memchain-team token 模块挑战-应答。只在内存：队长
/// 重启后成员重新 join 拿新 nonce 即可。
fn team_rotation_nonces(
) -> &'static Mutex<std::collections::HashMap<String, (String, i64)>> {
    static NONCES: OnceLock<
        Mutex<std::collections::HashMap<String, (String, i64)>>,
    > = OnceLock::new();
    NONCES.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

fn team_issue_rotation_nonce(code: &str, member_id: &str) -> String {
    let nonce = team_issue_token();
    let now = memchain_storage::now_ms();
    let mut map = team_rotation_nonces()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.retain(|_, (_, exp)| *exp > now);
    // 表封顶：伪造 memberId 刷 join 不能把 nonce 表撑爆
    if map.len() < 512 {
        map.insert(
            format!("{code}|{member_id}"),
            (nonce.clone(), now + 120_000),
        );
    }
    nonce
}

/// 验并烧掉 nonce：无论 proof 对错都一次性作废，防重放/
/// 在线试探；失败成员重新 join 拿新 nonce。
fn team_take_rotation_nonce(code: &str, member_id: &str, nonce: &str) -> bool {
    if nonce.is_empty() {
        return false;
    }
    let now = memchain_storage::now_ms();
    let mut map = team_rotation_nonces()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    match map.remove(&format!("{code}|{member_id}")) {
        Some((stored, exp)) => exp > now && stored == nonce,
        None => false,
    }
}

fn team_persist(store: &Store) -> bool {
    #[cfg(test)]
    if TEAM_PERSIST_FAIL_FOR_TEST.load(std::sync::atomic::Ordering::SeqCst) {
        return false;
    }
    // 恢复失败（kv 读不出/状态损坏）时禁止全量落盘：
    // 内存里是空/半截房间，写回去会把旧状态永久覆盖
    // （0.4.12）。恢复重试成功后解除（见 team_restore）。
    if team_restore_blocked_for()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .is_some()
    {
        return false;
    }
    // 持锁直拼字符串（memcpy 级），不克隆整房、不 parse
    // payload；拼完释放锁再写 kv，不堵其它 team op。
    let line = {
        let rooms = team_rooms().lock().unwrap_or_else(|e| e.into_inner());
        team_state_line(rooms.iter_rooms())
    };
    let ok = store.kv_set("team-rooms-state", &line).is_ok();
    if ok {
        *team_last_persist_ok().lock().unwrap_or_else(|e| e.into_inner()) =
            memchain_storage::now_ms();
    }
    ok
}

/// push 落盘：profile 心跳走防抖，其余事件（去重命中重试
/// 在内）照旧立即全量落盘，persisted 口径不变。
fn team_persist_for_push(store: &Store, kind: &str) -> bool {
    if kind == "profile"
        && team_restore_blocked_for()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_none()
        && profile_persist_debounced(
            *team_last_persist_ok().lock().unwrap_or_else(|e| e.into_inner()),
            memchain_storage::now_ms(),
        )
    {
        return true;
    }
    team_persist(store)
}

fn team_restored_for() -> &'static Mutex<Option<String>> {
    static RESTORED_FOR: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    RESTORED_FOR.get_or_init(|| Mutex::new(None))
}

/// 恢复失败的 dbPath：该库 team_persist 一律拒绝（不覆盖
/// 旧值），下个 team op 重试恢复，成功后解除。
fn team_restore_blocked_for() -> &'static Mutex<Option<String>> {
    static BLOCKED_FOR: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    BLOCKED_FOR.get_or_init(|| Mutex::new(None))
}

fn team_restore(store: &Store, db_path: &str) {
    // 成功才标记已恢复（0.4.12）：旧版先标记再读 kv，
    // 读失败/损坏后永不重试，后续 persist 还把空房间
    // 全量写回覆盖旧状态。无状态（从未建房）算成功。
    if team_restored_for()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_deref()
        == Some(db_path)
    {
        return;
    }
    let mark_ok = |db_path: &str| {
        *team_restored_for().lock().unwrap_or_else(|e| e.into_inner()) =
            Some(db_path.to_string());
        let mut blocked = team_restore_blocked_for()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if blocked.as_deref() == Some(db_path) {
            *blocked = None;
        }
    };
    let mark_blocked = |db_path: &str| {
        *team_restore_blocked_for()
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = Some(db_path.to_string());
    };
    let raw = match store.kv_get("team-rooms-state") {
        Ok(Some(raw)) => raw,
        Ok(None) => {
            mark_ok(db_path);
            return;
        }
        Err(_) => {
            mark_blocked(db_path);
            return;
        }
    };
    let Ok(parsed) = Parser::parse(&raw) else {
        mark_blocked(db_path); // 状态损坏：不标记、不覆盖旧值
        return;
    };
    let Some(Json::Obj(rooms)) = parsed.get("rooms").cloned() else {
        mark_blocked(db_path);
        return;
    };
    let mut reg = team_rooms().lock().unwrap_or_else(|e| e.into_inner());
    for (code, room) in rooms {
        let members: Vec<String> = room
            .get("members")
            .and_then(|v| v.as_arr())
            .map(|a| {
                a.iter()
                    .filter_map(|m| m.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let events: Vec<memchain_team::TeamEvent> = room
            .get("events")
            .and_then(|v| v.as_arr())
            .map(|a| {
                a.iter()
                    .map(|ev| {
                        let has = |k: &str| match ev {
                            Json::Obj(pairs) => pairs.iter().any(|(key, _)| key == k),
                            _ => false,
                        };
                        memchain_team::TeamEvent {
                            seq: ev.get("seq").and_then(|v| v.as_f64()).unwrap_or(0.0) as u64,
                            dedup_key: ev
                                .get("dedupKey")
                                .and_then(|v| v.as_str())
                                .map(str::to_string),
                            kind_json: ev
                                .get("type")
                                .map(|v| v.to_line())
                                .unwrap_or_else(|| "\"message\"".to_string()),
                            member_id_json: has("memberId")
                                .then(|| ev.get("memberId").unwrap().to_line()),
                            payload_json: has("payload")
                                .then(|| ev.get("payload").unwrap().to_line()),
                            at: ev.get("at").and_then(|v| v.as_f64()).unwrap_or(0.0) as i64,
                        }
                    })
                    .collect()
            })
            .unwrap_or_default();
        reg.restore(
            code,
            memchain_team::TeamRoom {
                created: room.get("created").and_then(|v| v.as_f64()).unwrap_or(0.0) as i64,
                members,
                token_hashes: room.get("tokenHashes").and_then(|v| match v {
                    Json::Obj(pairs) => Some(pairs.iter().filter_map(|(k, v)| v.as_str().map(|x| (k.clone(), x.to_string()))).collect()),
                    _ => None,
                }).unwrap_or_default(),
                banned: room.get("banned").and_then(|v| v.as_arr()).map(|a| a.iter().filter_map(|m| m.as_str().map(str::to_string)).collect()).unwrap_or_default(),
                departed: room.get("departed").and_then(|v| match v {
                    Json::Obj(pairs) => Some(pairs.iter().filter_map(|(k, v)| v.as_str().map(|x| (k.clone(), x.to_string()))).collect()),
                    _ => None,
                }).unwrap_or_default(),
                prev_code: room
                    .get("prevCode")
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                prev_until: room
                    .get("prevUntil")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0) as i64,
                seq: room.get("seq").and_then(|v| v.as_f64()).unwrap_or(0.0) as u64,
                events,
            },
        );
    }
    // 旧版多房膨胀清理：team-room 指针指向的当前房在
    // 恢复集里时只留它，其余旧房淘汰（下次 persist 生效）；
    // 指针缺失/指向不在集里则全留，不误删（转让迁移兜底）。
    if let Ok(Some(raw)) = store.kv_get("team-room") {
        if let Ok(prev) = Parser::parse(&raw) {
            if let Some(cur) = prev.get("code").and_then(|v| v.as_str()) {
                reg.retain_room(cur);
            }
        }
    }
    drop(reg);
    mark_ok(db_path);
}

/// team op 统一入口：有 dbPath 时先恢复持久化房间、变更后落盘；
/// 无 dbPath（直连 CLI 调试）退回纯内存口径，不报错。
fn team_with_store(req: &Json, f: impl FnOnce(Option<&Store>) -> Json) -> Json {
    match opt_str(req, "dbPath") {
        Ok(Some(p)) if !p.is_empty() => {
            let db_path = p.to_string();
            with_store(req, |store| {
                team_restore(store, &db_path);
                f(Some(store))
            })
        }
        _ => f(None),
    }
}

/// 成员带来的房间码 resolve 成当前码（join/push/pull 入口
/// 统一先过）：自定义码规范化大写、改名别名期内旧码映射
/// 到新房；查不到房时回规范形（非法格式回原文），后续
/// 错码/限速口径不变。须在 team_restore 之后调用（房间
/// 已从 kv 恢复），故各 handler 在 team_with_store 内 resolve。
fn team_resolve_code(code: &str) -> String {
    team_rooms()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .resolve_code(code, memchain_storage::now_ms())
        .unwrap_or_else(|| {
            memchain_team::normalize_room_code(code)
                .unwrap_or_else(|| code.to_string())
        })
}

fn team_token_hash(token: &str) -> String {
    memchain_update::sha256_hex(token.as_bytes())
}
fn team_issue_token() -> String {
    let mut bytes = [0u8; memchain_account::token::TOKEN_BYTES];
    memchain_account::fill_random(&mut bytes);
    memchain_account::token_from_random_bytes(&bytes)
}

fn handle_team_create(req: &Json) -> Json {
    let b = body_of(req);
    let force = matches!(pick(req, &b, "force"), Some(Json::Bool(true)))
        || matches!(pick(req, &b, "new"), Some(Json::Bool(true)));
    // 建房幂等键（转让接任用）：意图先落盘、建房带确定性
    // 键，响应丢失重试同键回同一邀请码，不建第二间房把
    // 全队劈成两半。键限长防 kv 指针被撑爆。
    let idempotency_key = pick_str_or_empty(req, &b, "idempotencyKey")
        .trim()
        .to_string();
    let idempotency_key = if idempotency_key.chars().count() <= 128 {
        idempotency_key
    } else {
        String::new()
    };
    // 自定义房间码（desiredCode）：空/缺失走随机 6 位；
    // 带了就必须合法（4-12 位字母/数字/连字符，首尾不能
    // 是连字符，规范化大写），非法明确 400 不悄悄随机
    // 换码（队长以为是自己定的码、成员却填不进来）。
    let desired_raw = pick_str_or_empty(req, &b, "desiredCode");
    let desired_code = if desired_raw.trim().is_empty() {
        None
    } else {
        match memchain_team::normalize_room_code(&desired_raw) {
            Some(code) => Some(code),
            None => {
                return err_status(
                    400,
                    "房间码格式不对（4-12 位字母、数字或连字符，首尾不能是连字符），换一个再建房",
                )
            }
        }
    };
    team_with_store(req, |store| {
        let store = match store {
            Some(s) => s,
            None => return err("缺 dbPath（数据路由需要 sidecar 传数据库路径）"),
        };
        let now = memchain_storage::now_ms();
        // 当前房指针（team-room）：防重/自定义码回现房共用
        let prev_pointer_raw = store.kv_get("team-room").ok().flatten();
        let prev_info = prev_pointer_raw.as_deref().and_then(|raw| {
            let prev = Parser::parse(raw).ok()?;
            let code = prev.get("code").and_then(|v| v.as_str())?.to_string();
            if code.is_empty() {
                return None;
            }
            Some((
                code,
                prev.get("created").and_then(|v| v.as_f64()).unwrap_or(0.0) as i64,
                prev.get("idempotencyKey")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
            ))
        });
        if let Some(desired) = &desired_code {
            // desiredCode 与现房相同（或正是现房改名前的
            // 别名）回现房：重复提交/重试不建新房把成员
            // 已加入的房孤儿化，force 也不例外（要换码走
            // team.changeCode、要新房先退出或换 desiredCode）
            if let Some((prev_code, _, _)) = &prev_info {
                let rooms = team_rooms().lock().unwrap_or_else(|e| e.into_inner());
                if rooms.contains(prev_code)
                    && rooms.resolve_code(desired, now).as_deref()
                        == Some(prev_code.as_str())
                {
                    return ok(vec![
                        ("code".into(), Json::Str(prev_code.clone())),
                        ("reused".into(), Json::Bool(true)),
                        (
                            "hint".into(),
                            Json::Str("成员在同一 WiFi 下填队长电脑 IP 与此房间码加入".into()),
                        ),
                    ]);
                }
            }
            // 已被现房/未过期改名别名占用：409 明说换一个，
            // 不悄悄随机换码也不顶掉别人的房
            if team_rooms()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_code_taken(desired, now, None)
            {
                return err_reason(
                    409,
                    "team_code_taken",
                    "这个房间码已被占用，换一个再建房",
                );
            }
        } else if !force {
            // 重复提交（双击/重试）防重：10 秒内刚建的房直接回原
            // 邀请码，不再建新房把成员已加入的旧房孤儿化；明确
            // force/new 或过了窗口才建新房。
            if let Some((prev_code, prev_created, prev_key)) = &prev_info {
                // 同幂等键不受 10 秒窗限制：接任中途失败
                // 隔几分钟重试也必须落回同一间房
                let same_intent = !idempotency_key.is_empty()
                    && prev_key == &idempotency_key;
                if (same_intent
                    || (now - prev_created >= 0 && now - prev_created < 10_000))
                    && team_rooms()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .contains(prev_code)
                {
                    return ok(vec![
                        ("code".into(), Json::Str(prev_code.clone())),
                        ("reused".into(), Json::Bool(true)),
                        (
                            "hint".into(),
                            Json::Str("成员在同一 WiFi 下填队长电脑 IP 与此房间码加入".into()),
                        ),
                    ]);
                }
            }
        }
        // 建新房即淘汰全部旧房（只保留当前房，0.4.12）：
        // 旧房永不删除会让每次全量落盘越撑越大。落盘
        // 失败回滚内存房间集 + team-room 指针并报错，
        // 不假成功（重启后邀请码失效最坑）。
        let prev_rooms = team_rooms()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot();
        let prev_pointer = prev_pointer_raw.clone();
        let code = {
            let mut rooms = team_rooms().lock().unwrap_or_else(|e| e.into_inner());
            let code = match &desired_code {
                Some(desired) => match rooms.create_with_code(desired, now) {
                    Ok(code) => code,
                    // 上面已查占用，持锁内仍冲突只可能是
                    // 并发建房抢先：同 409 口径回，不建房
                    Err(_) => {
                        return err_reason(
                            409,
                            "team_code_taken",
                            "这个房间码已被占用，换一个再建房",
                        )
                    }
                },
                None => rooms.create(memchain_account::random_u64(), now),
            };
            rooms.retain_room(&code);
            code
        };
        let mut room_pairs = vec![
            ("code".into(), Json::Str(code.clone())),
            ("role".into(), Json::Str("captain".into())),
            ("created".into(), Json::Num(now.to_string())),
        ];
        if !idempotency_key.is_empty() {
            room_pairs.push((
                "idempotencyKey".into(),
                Json::Str(idempotency_key.clone()),
            ));
        }
        let room_kv = Json::Obj(room_pairs);
        let rollback = |store: &Store| {
            let mut rooms = team_rooms().lock().unwrap_or_else(|e| e.into_inner());
            *rooms = TeamRooms::new();
            for (c, r) in prev_rooms {
                rooms.restore(c, r);
            }
            drop(rooms);
            match &prev_pointer {
                Some(raw) => {
                    let _ = store.kv_set("team-room", raw);
                }
                None => {
                    let _ = store.kv_delete("team-room");
                }
            }
        };
        if let Err(e) = store.kv_set("team-room", &room_kv.to_line()) {
            rollback(store);
            return store_err(e);
        }
        if !team_persist(store) {
            rollback(store);
            return err_reason(
                500,
                "team_persist_failed",
                "房间没存下（本地数据库写入失败或旧房间状态损坏），没建房成功，修好后重试",
            );
        }
        ok(vec![
            ("code".into(), Json::Str(code)),
            (
                "hint".into(),
                Json::Str("成员在同一 WiFi 下填队长电脑 IP 与此房间码加入".into()),
            ),
        ])
    })
}

/// 队长改房间码（team.changeCode，仅本机：sidecar 远程
/// allowlist 不放行此路由）。body {code, newCode}：code 可
/// 为现码或未过期旧别名（响应丢失重试），newCode 规范化
/// 大写。改名后旧码别名保留 10 分钟（rooms prev_code/
/// prev_until 随房落盘），成员凭旧码 join/push/pull 仍
/// resolve 到新房并从 pull 响应 code / room-code 事件
/// 学到新码；team-room 指针同步新码。落盘失败整房回滚
/// + 指针回滚再报错，不留「内存已改名、重启变回旧码」。
/// 返回 {code: 新码, seq, deduped}（deduped=true 表示
/// 新码等于现码的幂等成功、没记新事件，sidecar 据此
/// 不重复入缓存）。
fn handle_team_change_code(req: &Json) -> Json {
    let b = body_of(req);
    let code = pick_str_or_empty(req, &b, "code");
    if code.trim().is_empty() {
        return err_status(400, "缺当前房间码，没改成");
    }
    let new_raw = pick_str_or_empty(req, &b, "newCode");
    let new_code = match memchain_team::normalize_room_code(&new_raw) {
        Some(code) => code,
        None => {
            return err_status(
                400,
                "新房间码格式不对（4-12 位字母、数字或连字符，首尾不能是连字符），换一个再改",
            )
        }
    };
    team_with_store(req, |store| {
        let store = match store {
            Some(s) => s,
            None => return err("缺 dbPath（数据路由需要 sidecar 传数据库路径）"),
        };
        // 恢复阻塞直接拒（同 push 口径）：persist 必失败，
        // 先改内存只会重启消失、成员已切新码却进不了房
        if team_restore_blocked() {
            return err_reason(
                500,
                "team_persist_failed",
                "队长机房间状态损坏待修复，没改成，修好后重试",
            );
        }
        let now = memchain_storage::now_ms();
        let prev_rooms = team_rooms()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot();
        let prev_pointer = store.kv_get("team-room").ok().flatten();
        // 改名 + room-code 事件同锁完成：事件 seq 与新码
        // 一起落盘，成员增量拉到事件即知新码（payload
        // {code: 新码}，memberId captain，队长专属类型）
        let outcome = {
            let mut rooms = team_rooms().lock().unwrap_or_else(|e| e.into_inner());
            match rooms.resolve_code(&code, now) {
                None => Err(err_reason(
                    404,
                    "team_room_gone",
                    "房间不存在（可能已解散或队长未建房），没改成",
                )),
                Some(current) if current == new_code => {
                    let seq = rooms
                        .room_checkpoint(&current)
                        .map(|r| r.seq)
                        .unwrap_or(0);
                    Ok((current, seq, true))
                }
                Some(_) => match rooms.rename_room(&code, &new_code, now) {
                    Ok(renamed) => {
                        let payload = Json::Obj(vec![(
                            "code".into(),
                            Json::Str(renamed.clone()),
                        )])
                        .to_line();
                        let seq = rooms
                            .push(
                                &renamed,
                                "\"room-code\"".to_string(),
                                Some("\"captain\"".to_string()),
                                Some(payload),
                                now,
                            )
                            .unwrap_or(0);
                        Ok((renamed, seq, false))
                    }
                    Err(memchain_team::TeamError::CodeTaken) => Err(err_reason(
                        409,
                        "team_code_taken",
                        "这个房间码已被占用，换一个再改",
                    )),
                    Err(memchain_team::TeamError::InvalidCode) => Err(err_status(
                        400,
                        "新房间码格式不对（4-12 位字母、数字或连字符，首尾不能是连字符），换一个再改",
                    )),
                    Err(_) => Err(err_reason(
                        404,
                        "team_room_gone",
                        "房间不存在（可能已解散或队长未建房），没改成",
                    )),
                },
            }
        };
        let (renamed, seq, deduped) = match outcome {
            Ok(v) => v,
            Err(reply) => return reply,
        };
        if deduped {
            // 幂等成功：指针若还停在旧别名顺手同步新码
            // （上次改名落盘成功、指针写失败的重试场景），
            // 写失败不挡成功回（房间真值在注册表+落盘状态）
            if let Some(raw) = &prev_pointer {
                if let Ok(prev) = Parser::parse(raw) {
                    if prev.get("code").and_then(|v| v.as_str())
                        != Some(renamed.as_str())
                    {
                        let mut pairs = match prev {
                            Json::Obj(pairs) => pairs,
                            _ => Vec::new(),
                        };
                        pairs.retain(|(k, _)| k != "code");
                        pairs.insert(
                            0,
                            ("code".into(), Json::Str(renamed.clone())),
                        );
                        let _ = store.kv_set(
                            "team-room",
                            &Json::Obj(pairs).to_line(),
                        );
                    }
                }
            }
            return ok(vec![
                ("code".into(), Json::Str(renamed)),
                ("seq".into(), Json::Num(seq.to_string())),
                ("deduped".into(), Json::Bool(true)),
            ]);
        }
        // team-room 指针同步新码（其余字段原样保留：
        // created/idempotencyKey 防重口径不变）；指针缺失/
        // 损坏时按建房口径补一份
        let pointer_pairs = match prev_pointer
            .as_deref()
            .and_then(|raw| Parser::parse(raw).ok())
        {
            Some(Json::Obj(mut pairs)) => {
                pairs.retain(|(k, _)| k != "code");
                pairs.insert(0, ("code".into(), Json::Str(renamed.clone())));
                pairs
            }
            _ => vec![
                ("code".into(), Json::Str(renamed.clone())),
                ("role".into(), Json::Str("captain".into())),
                ("created".into(), Json::Num(now.to_string())),
            ],
        };
        let rollback = |store: &Store| {
            let mut rooms = team_rooms().lock().unwrap_or_else(|e| e.into_inner());
            *rooms = TeamRooms::new();
            for (c, r) in prev_rooms {
                rooms.restore(c, r);
            }
            drop(rooms);
            match &prev_pointer {
                Some(raw) => {
                    let _ = store.kv_set("team-room", raw);
                }
                None => {
                    let _ = store.kv_delete("team-room");
                }
            }
        };
        if store
            .kv_set("team-room", &Json::Obj(pointer_pairs).to_line())
            .is_err()
            || !team_persist(store)
        {
            rollback(store);
            return err_reason(
                500,
                "team_persist_failed",
                "改名没存下（队长机本地数据库写入失败），房间码还是原来的，修好后重试",
            );
        }
        ok(vec![
            ("code".into(), Json::Str(renamed)),
            ("seq".into(), Json::Num(seq.to_string())),
            ("deduped".into(), Json::Bool(false)),
        ])
    })
}

fn handle_team_join(req: &Json) -> Json {
    let b = body_of(req);
    if let Some(reply) = team_rate_limit_reply(req, &b) {
        return reply;
    }
    let code = pick_str_or_empty(req, &b, "code");
    let member_id = {
        let m = pick_str_or_empty(req, &b, "memberId");
        let m = m.trim().to_string();
        if m.is_empty() {
            gen_id("s")
        } else {
            m
        }
    };
    // 队长标识是事件流里的固定 memberId：成员以 captain 加入
    // 会在名单里冒出第二个队长、污染转让/资料归约，直接拒绝
    // （本机队长不走 join，迁移后以成员身份加入用自己的 id）。
    if member_id == memchain_team::collab::CAPTAIN_ID {
        return err_status(403, "成员标识不能用队长标识，换一个再加入");
    }
    // 超长/控制字符 memberId 明确 400（不冒充房间不存在
    // 触发错码限速）：MB 级 id 会撑爆名单与每次全量落盘。
    if !memchain_team::collab::is_valid_member_id(&member_id) {
        return err_status(400, "成员标识不对（太长或含特殊字符），换一个再加入");
    }
    let presented = pick_str_or_empty(req, &b, "memberToken");
    // 成员自生成令牌哈希（0.4.12）：新成员/旧房迁移时
    // 直接存此哈希不回明文，响应丢失不锁死。已有哈希
    // 时绝不接受新哈希替换（防凭邀请码冒充接管）。
    let presented_hash = pick_str_or_empty(req, &b, "memberTokenHash");
    let presented_hash = memchain_update::is_valid_sha256_hex(&presented_hash)
        .then_some(presented_hash);
    // 令牌轮换 proof（队长换 IP，0.4.17）：成员以旧哈希
    // 算的绑定 proof + 队长机现发 nonce，验过才轮换存档
    // 哈希；无 proof/错 proof 一律不替换（防凭邀请码接管）。
    let rotation_proof = pick_str_or_empty(req, &b, "memberTokenProof");
    let rotation_nonce = pick_str_or_empty(req, &b, "memberTokenNonce");
    // 手动加入标记：只有用户点「加入房间」才带，清退出
    // 墓碑；自动补 join（长轮询/心跳）不带，命中墓碑回
    // team_left 不复活（0.4.19）
    let explicit_join = matches!(pick(req, &b, "explicitJoin"), Some(Json::Bool(true)));
    team_with_store(req, |store| {
        // 自定义码规范化 + 改名别名 resolve：凭旧码加入
        // 落到新房，响应 code 带当前码供成员更新本地记录
        let presented_code = memchain_team::normalize_room_code(&code)
            .unwrap_or_else(|| code.clone());
        let code = team_resolve_code(&code);
        // 成员令牌：新成员 join 时队长机签发（只回一次、只存哈希）；
        // 已在名单内重连必须带对令牌，防凭邀请码冒充他人 memberId。
        // 旧房间无哈希时首次重连迁移签发。被踢黑名单直接拒。
        let mut issued: Option<String> = None;
        let mut hash_stored = false;
        // 轮换前的存档哈希：落盘失败回滚恢复它，不清令牌
        // 把成员锁死（旧令牌在成员机索引里还找得到）。
        let mut rotated_prev_hash: Option<String> = None;
        let joined = {
            let mut rooms = team_rooms().lock().unwrap_or_else(|e| e.into_inner());
            if rooms.is_banned(&code, &member_id) {
                // 被踢后手动凭房间码重新加入（explicitJoin
                // 只在用户点加入时带）：摘黑名单+清墓碑放行，
                // 模型列表/超级申请资格随心跳恢复，不被黑
                // 名单误挡凭码重进；自动同步补 join 仍被挡
                // （防被踢后在途心跳自动复活），队长 unban
                // 路径保留。房间码本身是进房凭据，踢人是
                // 移出不是永久封禁（2026-12-28 Avery 规则）。
                if explicit_join {
                    rooms.unban_member(&code, &member_id);
                    rooms.clear_departed(&code, &member_id);
                } else {
                    return err_reason(403, "team_banned",
                        "你已被队长移出这个团队，手动凭房间码重新加入才会回来");
                }
            }
            if !explicit_join && !rooms.is_member(&code, &member_id) {
                // 退出墓碑：呈现哈希 = 自生成哈希或明文哈希，
                // 与 leave 时存档比对认在途机器
                let presented_hash_or_token = presented_hash.clone()
                    .or_else(|| (!presented.is_empty())
                        .then(|| team_token_hash(&presented)));
                if rooms.is_departed(
                    &code, &member_id, presented_hash_or_token.as_deref())
                {
                    return err_reason(403, "team_left",
                        "你已退出这个团队，手动重新加入才会回来");
                }
            }
            if rooms.contains(&code) && rooms.is_member(&code, &member_id) {
                match rooms.token_hash(&code, &member_id) {
                    // join 只送哈希（明文不发给队长机，防冒充
                    // 队长机收割明文跨房冒充）：哈希与存档相等
                    // 即认重连。哈希本身不是 pull/push 凭据
                    // （那两处仍验明文的哈希），泄露哈希只能
                    // 冒名 join、拉不到事件也推不了。
                    // 旧成员机带明文 join 同样认（兼容）。
                    Some(h) if team_token_hash(&presented) != h
                        && presented_hash.as_deref() != Some(h.as_str()) => {
                        // 轮换：新哈希有效 + nonce 一次性验过 +
                        // proof 以存档旧哈希验过，三者齐才替换
                        let rotated = match &presented_hash {
                            Some(new_hash)
                                if team_take_rotation_nonce(
                                    &code, &member_id, &rotation_nonce)
                                    && (memchain_team::verify_token_rotation_proof(
                                        &h,
                                        &rotation_nonce,
                                        &code,
                                        &member_id,
                                        new_hash,
                                        &rotation_proof,
                                    )
                                        // 改名别名期内成员还按旧码算
                                        // proof：旧码同样验（nonce 一次性
                                        // + 新哈希绑定不变，不降安全）
                                        || (presented_code != code
                                            && memchain_team::verify_token_rotation_proof(
                                                &h,
                                                &rotation_nonce,
                                                &presented_code,
                                                &member_id,
                                                new_hash,
                                                &rotation_proof,
                                            ))) =>
                            {
                                rooms.set_token_hash(
                                    &code, &member_id, new_hash.clone());
                                rotated_prev_hash = Some(h.clone());
                                hash_stored = true;
                                true
                            }
                            _ => false,
                        };
                        if !rotated {
                            // 回一次性 nonce：真成员（队长换 IP
                            // 后新格令牌）据此带 proof 重试；
                            // 冒充者拿到 nonce 无旧令牌也算不出
                            // proof。提示写准确：自动轮换优先，
                            // 还不行才换标识/队长移出重邀。
                            let nonce =
                                team_issue_rotation_nonce(&code, &member_id);
                            return Json::Obj(vec![
                                ("ok".into(), Json::Bool(false)),
                                ("error".into(), Json::Str("成员令牌不对：队长换了 IP 时会自动轮换令牌重试；还进不去就换一个成员标识，或让队长把你移出后重新邀请".into())),
                                ("status".into(), Json::Num("403".into())),
                                ("hint".into(), Json::Str("成员令牌不对：队长换了 IP 时会自动轮换令牌重试；还进不去就换一个成员标识，或让队长把你移出后重新邀请".into())),
                                ("reason".into(), Json::Str("team_token_invalid".into())),
                                ("rotationNonce".into(), Json::Str(nonce)),
                            ]);
                        }
                    }
                    None => match &presented_hash {
                        Some(h) => { rooms.set_token_hash(&code, &member_id, h.clone()); hash_stored = true; }
                        None => {
                            let t = team_issue_token();
                            rooms.set_token_hash(&code, &member_id, team_token_hash(&t));
                            issued = Some(t);
                        }
                    },
                    _ => {}
                }
            } else if rooms.contains(&code) {
                if rooms.is_dissolved(&code) {
                    return err_status(403, "房间已解散，等队长重新开房后再加入");
                }
                if rooms.member_count(&code) >= memchain_team::collab::MAX_TEAM_MEMBERS {
                    return err_status(403, "房间已满员（五排：队长+4 名队员），等有人退出再加入");
                }
            }
            let out = rooms.join(&code, &member_id, memchain_storage::now_ms());
            if out.is_some() {
                // 重入成功清墓碑（手动 explicitJoin 或换哈希
                // 新身份）；落盘失败回滚走 remove_member，
                // 墓碑已清也无妨——重试 join 是手动行为
                rooms.clear_departed(&code, &member_id);
            }
            if out.is_some() && issued.is_none() && rooms.token_hash(&code, &member_id).is_none() {
                match &presented_hash {
                    Some(h) => { rooms.set_token_hash(&code, &member_id, h.clone()); hash_stored = true; }
                    None => {
                        let t = team_issue_token();
                        rooms.set_token_hash(&code, &member_id, team_token_hash(&t));
                        issued = Some(t);
                    }
                }
            }
            out
        };
        match joined {
            Some(out) => {
                // 落盘失败不假成功（0.4.12）：回滚本次加入/
                // 令牌哈希再报错，成员重试 join 干净重来，
                // 不留「队长存了哈希、明文没送到」的锁死。
                let changed = !out.reconnected
                    || issued.is_some()
                    || hash_stored;
                if changed {
                    if let Some(store) = store {
                        if !team_persist(store) {
                            let mut rooms =
                                team_rooms().lock().unwrap_or_else(|e| e.into_inner());
                            if let Some(prev_hash) = &rotated_prev_hash {
                                // 轮换落盘失败：恢复旧哈希，
                                // 成员带 proof 重试再轮换
                                rooms.set_token_hash(
                                    &code, &member_id, prev_hash.clone());
                            } else if out.reconnected {
                                rooms.clear_token(&code, &member_id);
                            } else {
                                rooms.remove_member(&code, &member_id);
                            }
                            drop(rooms);
                            return err_reason(
                                500,
                                "team_persist_failed",
                                "加入没存下（队长机本地数据库写入失败），稍后重试加入",
                            );
                        }
                    }
                }
                note_team_code_success(req, &b);
                let mut pairs = vec![
                    ("code".into(), Json::Str(code.clone())),
                    ("captainVersion".into(),
                        Json::Str(team_captain_version(req))),
                    ("memberId".into(), Json::Str(member_id.clone())),
                    ("members".into(), Json::Arr(out.members.into_iter().map(Json::Str).collect())),
                    ("seq".into(), Json::Num(out.seq.to_string())),
                    ("reconnected".into(), Json::Bool(out.reconnected)),
                ];
                if let Some(t) = issued { pairs.push(("memberToken".into(), Json::Str(t))); }
                ok(pairs)
            }
            None => {
                note_team_code_failure(req, &b);
                err_reason(404, "team_room_gone", "邀请码不对或队长未建房")
            }
        }
    })
}
fn handle_team_push(req: &Json) -> Json {
    let b = body_of(req);
    if let Some(reply) = team_rate_limit_reply(req, &b) {
        return reply;
    }
    let code = pick_str_or_empty(req, &b, "code");
    // type/memberId/payload 原样记 JSON 文本：缺席与显式 null 可区分，
    // 非字符串 type 亦原样（原路由事件对象直存）
    let kind_json = match pick(req, &b, "type") {
        Some(v) if truthy(v) => v.to_line(),
        _ => "\"message\"".to_string(),
    };
    let member_id_json = pick(req, &b, "memberId").map(|v| v.to_line());
    let payload_json = pick(req, &b, "payload").map(|v| v.to_line());
    // 幂等去重键：显式 clientEventId/idempotencyKey 优先；
    // snapshot 按内容（除 at 外）去重，相同镜像重发不刷事件；
    // task 按成员+标题 10 秒窗口去重（双击防重，过后可再发）。
    let member = pick_str_or_empty(req, &b, "memberId");
    let kind = pick_str_or_empty(req, &b, "type");
    let (dedup_key, window_ms) = match pick_str(req, &b, &["clientEventId", "idempotencyKey"])
        .filter(|k| !k.trim().is_empty())
    {
        Some(k) => (Some(format!("explicit:{member}:{}", k.trim())), None),
        None if kind == "snapshot" || kind == "member-snapshot" => {
            // 队长 snapshot 本体 / 队员 {snapshot:{...}} 两种形态
            // 都按除 at 外内容去重：自动快照重发相同内容不刷事件
            let key = match pick(req, &b, "payload") {
                Some(payload) => {
                    let inner = payload.get("snapshot").unwrap_or(payload);
                    match inner {
                        Json::Obj(pairs) => {
                            let body: Vec<(String, Json)> = pairs
                                .iter()
                                .filter(|(k, _)| k != "at")
                                .cloned()
                                .collect();
                            Some(format!(
                                "snapshot:{member}:{}",
                                memchain_update::sha256_hex(
                                    Json::Obj(body).to_line().as_bytes()
                                )
                            ))
                        }
                        _ => None,
                    }
                }
                _ => None,
            };
            (key, None)
        }
        None if kind == "task" => {
            let title = pick(req, &b, "payload")
                .and_then(|p| p.get("title"))
                .and_then(|t| t.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if title.is_empty() {
                (None, None)
            } else {
                (Some(format!("task:{member}:{title}")), Some(10_000))
            }
        }
        None => (None, None),
    };
    let remote = matches!(pick(req, &b, "teamRemote"), Some(Json::Bool(true)));
    team_with_store(req, |store| {
        // 自定义码规范化 + 改名别名 resolve（同 join）：
        // 凭旧码推送落到新房，响应 code 带当前码
        let code = team_resolve_code(&code);
        // 恢复阻塞直接拒 push（0.4.17）：persist 必失败，
        // 先改内存再回 persisted=false 会让事件/副作用在
        // 内存生效、重启消失、成员重试还可能重复。报错
        // 让发送方保留重试，状态修好后原样重发。
        if store.is_some() && team_restore_blocked() {
            return err_reason(
                500,
                "team_persist_failed",
                "队长机房间状态损坏待修复，这条没发出去，修好后重试",
            );
        }
        // 局域网远程 push 权限：teamRemote 由队长机 sidecar 按来源
        // IP 注入并覆盖客户端同名字段（本地前端改不了远程标记的
        // 真值在 sidecar）；远程必须是已加入成员且类型在白名单内，
        // 队长专属 snapshot/task/transfer 远程一律拒绝
        // （真值 memchain-team collab::authorize_push）。
        // 体积上限本地/远程同口径（队长 chat/announce/profile
        // 不再全放行）；身份/白名单只验远程。
        let payload_bytes = payload_json.as_deref().map(|s| s.len()).unwrap_or(0);
        let text_chars = if kind == "chat" || kind == "announce" {
            pick(req, &b, "payload")
                .and_then(|p| p.get("text"))
                .and_then(|t| t.as_str())
                .map(|t| t.trim().chars().count())
        } else {
            None
        };
        // 聊天附件合法性（第3轮）：形状过 sanitize 才算
        // 有附件，纯附件聊天正文可空；畸形附件按无附件拒
        let has_chat_attachment = kind == "chat"
            && pick(req, &b, "payload")
                .map(|p| {
                    // core Json 与 serde_json 互转只为复用
                    // collab 清洗真值（附件 ≤256KB，代价可控）
                    serde_json::from_str::<serde_json::Value>(
                        &p.to_line())
                        .ok()
                        .map(|v| memchain_team::collab::sanitize_chat_attachment(&v)
                            .is_some())
                        .unwrap_or(false)
                })
                .unwrap_or(false);
        if remote {
            // 被踢拉黑结构化 reason：成员机据此提示并退出
            // 房间态，不再无限重试心跳（0.4.12）
            if team_rooms()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_banned(&code, &member)
            {
                return err_reason(403, "team_banned", "你已被队长移出这个团队");
            }
            let presented = pick_str_or_empty(req, &b, "memberToken");
            // 已退出墓碑：在途心跳直接回 team_left，成员机
            // 据此退出房间态，不再补 join 复活（0.4.19）
            if team_rooms()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_departed(&code, &member,
                    (!presented.is_empty())
                        .then(|| team_token_hash(&presented)).as_deref())
            {
                return err_reason(403, "team_left",
                    "你已退出这个团队，手动重新加入才会回来");
            }
            let is_member = team_rooms()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .authorize_member(&code, &member, &team_token_hash(&presented));
            if let Err(hint) = memchain_team::collab::authorize_push_ex(
                &kind,
                true,
                is_member,
                &member,
                payload_bytes,
                text_chars,
                has_chat_attachment,
            ) {
                return err_status(403, hint);
            }
        } else if let Err(hint) = memchain_team::collab::authorize_push_ex(
            &kind,
            false,
            false,
            &member,
            payload_bytes,
            text_chars,
            has_chat_attachment,
        ) {
            return err_status(403, hint);
        }
        {
            let rooms = team_rooms().lock().unwrap_or_else(|e| e.into_inner());
            // 解散后仍放行 profile 心跳（队长看谁在线决定重开）、
            // leave（队员退出释放名额，否则幽灵成员占五排到重开）
            // 与 kick/unban（队长清理名单）；其余操作等重开。
            if rooms.is_dissolved(&code)
                && !matches!(kind.as_str(), "reopen" | "profile" | "leave" | "kick" | "unban")
            {
                return err_status(403, "房间已解散，等队长重新开房后再操作");
            }
        }
        // 远程 push 限流（防成员机刷爆事件窗口/落盘）：
        // 按类型给每分钟上限，心跳 6/分、自动快照 3/分
        // 都留足余量；本地队长不限（转让重放是突发批量）。
        // 去重命中在 rooms 内先行判定不计入限流。
        let max_per_minute = if remote {
            Some(match kind.as_str() {
                "chat" => 60,
                // 心跳 5 秒一轮=12/分 + 资料变化防抖，30 留余量
                "profile" => 30,
                // 自动快照门控 4 秒=15/分，20 留手动发布余量
                "member-snapshot" => 20,
                _ => 30,
            })
        } else {
            None
        };
        // push 前房间快照（0.4.17）：落盘失败整房回滚，
        // 事件与 kick/leave/unban/队长删房副作用一起撤销
        // 再报错，不留内存已生效重启消失的半截状态。
        // 无 store（CLI 调试纯内存口径）不快照。
        let prev_room = if store.is_some() {
            team_rooms()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .room_checkpoint(&code)
        } else {
            None
        };
        let pushed = team_rooms()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push_dedup_limited(
                &code,
                kind_json.clone(),
                member_id_json.clone(),
                payload_json.clone(),
                memchain_storage::now_ms(),
                dedup_key.clone(),
                window_ms,
                max_per_minute,
            );
        match pushed {
            memchain_team::TeamPushResult::RateLimited => err_reason(
                429,
                "team_push_rate_limited",
                "发送太频繁了，等一分钟再发",
            ),
            memchain_team::TeamPushResult::Pushed(seq, deduped) => {
                // 副作用只在首次入列时做（!deduped）：去重命中的
                // 是网络重试，原副作用已做过；照做会在 unban 后
                // 重踢、重入后重退、队长重建同码房后误删新房。
                if !deduped && kind == "leave" && member == memchain_team::collab::CAPTAIN_ID && !remote {
                    // 队长退出即撤销房间（0.4.12）：整房删除，
                    // 旧房不再永久留在落盘里；成员再同步得
                    // team_room_gone 并退出房间态。
                    team_rooms()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .remove_room(&code);
                } else if !deduped && kind == "leave" {
                    // 记退出墓碑（0.4.19）：在途长轮询/心跳的
                    // 自动补 join 命中墓碑回 team_left，不把
                    // 已退出的人拉回房间占席位
                    let mut rooms = team_rooms().lock().unwrap_or_else(|e| e.into_inner());
                    rooms.leave_member(&code, &member);
                } else if !deduped && kind == "kick" && member == memchain_team::collab::CAPTAIN_ID && !remote {
                    if let Some(who) = pick(req, &b, "payload")
                        .and_then(|x| x.get("memberId")).and_then(|x| x.as_str()) {
                        team_rooms().lock().unwrap_or_else(|e| e.into_inner())
                            .ban_member(&code, who);
                    }
                } else if !deduped && kind == "unban" && member == memchain_team::collab::CAPTAIN_ID && !remote {
                    // 解除移出：摘黑名单后对方凭邀请码可重入
                    // （不自动拉回、旧令牌不恢复）
                    if let Some(who) = pick(req, &b, "payload")
                        .and_then(|x| x.get("memberId")).and_then(|x| x.as_str()) {
                        team_rooms().lock().unwrap_or_else(|e| e.into_inner())
                            .unban_member(&code, who);
                    }
                }
                // 去重命中也重试落盘（0.4.12）：原事件可能
                // 正是上次 persisted=false 没存下的，假报
                // true 会让重试方以为已落盘。persisted=false
                // 时 sidecar 不入缓存不唤醒、api 抛错重试。
                let persisted = store.map(|s| team_persist_for_push(s, &kind)).unwrap_or(false);
                if store.is_some() && !persisted {
                    // 落盘失败回滚到 push 前快照再报错
                    // （0.4.17）：去重命中同样回滚（快照含
                    // 原事件、等价无-op）并报错重试落盘，
                    // 不假报 persisted。profile 防抖返回
                    // true 不进此路（心跳下轮带上）。
                    team_rooms()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .restore_room_checkpoint(&code, prev_room);
                    return err_reason(
                        500,
                        "team_persist_failed",
                        "这条没存下（队长机本地数据库写入失败），稍后重试发送",
                    );
                }
                ok(vec![
                    ("code".into(), Json::Str(code.clone())),
                    ("seq".into(), Json::Num(seq.to_string())),
                    ("deduped".into(), Json::Bool(deduped)),
                    ("persisted".into(), Json::Bool(persisted)),
                ])
            }
            memchain_team::TeamPushResult::NoRoom => {
                note_team_code_failure(req, &b);
                err_reason(404, "team_room_gone", "房间不存在")
            }
        }
    })
}

fn handle_team_pull(req: &Json) -> Json {
    let b = body_of(req);
    if let Some(reply) = team_rate_limit_reply(req, &b) {
        return reply;
    }
    let code = pick_str_or_empty(req, &b, "code");
    // since 原是 query 参数：+(since || 0)，非数字 NaN 时事件一件不回
    let since = match pick(req, &b, "since") {
        Some(v) if truthy(v) => js_number(v),
        _ => 0.0,
    };
    team_with_store(req, |store| {
        let store = match store {
            Some(s) => s,
            None => return err("缺 dbPath（数据路由需要 sidecar 传数据库路径）"),
        };
        // 自定义码规范化 + 改名别名 resolve（同 join）：
        // 凭旧码拉取落到新房，响应 code 带当前码，成员
        // 据此把本地记录更新到新码（别名过期前完成迁移）
        let code = team_resolve_code(&code);
        // 远程 pull 必须带成员令牌（邀请码本身不再能拉全量事件/镜像）；
        // 队长本机 pull（loopback，sidecar 标 teamRemote=false）不验。
        let remote_pull = matches!(pick(req, &b, "teamRemote"), Some(Json::Bool(true)));
        let pull_mid = pick_str_or_empty(req, &b, "memberId");
        if remote_pull {
            let mid = pull_mid.clone();
            let presented = pick_str_or_empty(req, &b, "memberToken");
            let ok_auth = team_rooms().lock().unwrap_or_else(|e| e.into_inner())
                .authorize_member(&code, &mid, &team_token_hash(&presented));
            if !ok_auth {
                let (banned, departed) = {
                    let rooms = team_rooms()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    (rooms.is_banned(&code, &mid),
                     rooms.is_departed(&code, &mid,
                        (!presented.is_empty())
                            .then(|| team_token_hash(&presented)).as_deref()))
                };
                return if banned {
                    err_reason(403, "team_banned", "你已被队长移出这个团队")
                } else if departed {
                    err_reason(403, "team_left", "你已退出这个团队，手动重新加入才会回来")
                } else {
                    err_reason(403, "team_token_invalid", "成员令牌不对或不在这个团队，先重新加入再同步")
                };
            }
        }
        let pulled = team_rooms()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pull(&code, since);
        let out = match pulled {
            Some(out) => out,
            None => {
                note_team_code_failure(req, &b);
                return err_reason(404, "team_room_gone", "房间不存在");
            }
        };
        // light=1（长轮询增量拉取）：不带前端状态镜像大字段，
        // 只传 since 之后的变化；sync-from 全量口径不变。
        let light = matches!(pick(req, &b, "light"), Some(Json::Bool(true)))
            || matches!(pick(req, &b, "light"), Some(Json::Str(s)) if s == "1" || s == "true")
            || matches!(pick(req, &b, "light"), Some(Json::Num(n)) if n != "0");
        let state = if light || remote_pull {
            Json::Null
        } else {
            match store.kv_get("frontend-state") {
                Ok(Some(raw)) => match Parser::parse(&raw) {
                    Ok(state) => state,
                    Err(e) => return err_status(500, format!("前端状态镜像解析失败：{e}")),
                },
                Ok(None) => Json::Null,
                Err(e) => return store_err(e),
            }
        };
        let events = out
            .events
            .iter()
            .map(|ev| {
                let mut pairs: Vec<(String, Json)> = vec![
                    ("seq".into(), Json::Num(ev.seq.to_string())),
                    (
                        "type".into(),
                        Parser::parse(&ev.kind_json).unwrap_or(Json::Null),
                    ),
                ];
                if let Some(m) = &ev.member_id_json {
                    pairs.push(("memberId".into(), Parser::parse(m).unwrap_or(Json::Null)));
                }
                if let Some(p) = &ev.payload_json {
                    // 快照隐私：远程成员只能拿队长 snapshot 与自己的
                    // member-snapshot，他人快照 payload 抹掉只留 seq 占位
                    let is_member_snap = ev.kind_json == "\"member-snapshot\"";
                    let own = ev.member_id_json.as_deref()
                        .map(|m| Parser::parse(m).ok().and_then(|v| v.as_str().map(str::to_string)))
                        .flatten().as_deref() == Some(pull_mid.as_str());
                    if remote_pull && is_member_snap && !own {
                        pairs.push(("payload".into(), Json::Null));
                    } else {
                        pairs.push(("payload".into(), Parser::parse(p).unwrap_or(Json::Null)));
                    }
                }
                pairs.push(("at".into(), Json::Num(ev.at.to_string())));
                Json::Obj(pairs)
            })
            .collect();
        ok(vec![
            ("code".into(), Json::Str(code.clone())),
            ("captainVersion".into(),
                Json::Str(team_captain_version(req))),
            ("seq".into(), Json::Num(out.seq.to_string())),
            (
                "members".into(),
                Json::Arr(out.members.into_iter().map(Json::Str).collect()),
            ),
            (
                "banned".into(),
                Json::Arr(
                    team_rooms()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .banned_members(&code)
                        .into_iter()
                        .map(Json::Str)
                        .collect(),
                ),
            ),
            ("events".into(), Json::Arr(events)),
            ("state".into(), state),
            ("truncated".into(), Json::Bool(out.truncated)),
        ])
    })
}

// ----- 共享记忆域：规整 / 组列表 / 删组 -----

/// kv 里的 JSON 数组（share-groups 等）：缺失按空数组，
/// 解析失败/非数组按数据损坏 500（原路由 JSON.parse 抛错同为 500）。
fn kv_json_array(store: &Store, key: &str) -> Result<Vec<Json>, Json> {
    match store.kv_get(key) {
        Ok(Some(raw)) => match Parser::parse(&raw) {
            Ok(Json::Arr(items)) => Ok(items),
            Ok(_) => Err(err_status(500, format!("{key} 数据损坏（不是数组）"))),
            Err(e) => Err(err_status(500, format!("{key} 数据损坏：{e}"))),
        },
        Ok(None) => Ok(Vec::new()),
        Err(e) => Err(store_err(e)),
    }
}

/// 会话消息提炼为记忆节点：走 memchain-memory 提炼门——废话/低价值
/// 闲谈不建节点，只沉淀关键点（带 P0/P1/P2 优先级）；建后全库
/// 按 1M 工作预算重分 SLC 层级（plan_budget_layers，价值序
/// 占浅层、总量恒不超预算，见 storage::apply_slc_budget_layers）。
fn extract_nodes(store: &Store, session_id: &str) -> Result<Vec<StoreNode>, Json> {
    let msgs = store.list_messages(session_id).map_err(store_err)?;
    let existing = store.list_nodes_by_session(session_id).map_err(store_err)?;
    let existing_bodies: Vec<String> = existing.iter().map(|n| n.body.clone()).collect();
    let mut parent: Option<String> = store
        .latest_node(session_id)
        .map_err(store_err)?
        .map(|n| n.id);
    let input: Vec<memchain_memory::ExtractMessage> = msgs
        .iter()
        .map(|m| memchain_memory::ExtractMessage {
            role: m.role.clone(),
            text: m.text.clone(),
            created: m.created,
        })
        .collect();
    // 墓碑 + 记错本 wrong 抑制（0.4.12）：删过/改掉/被纠正的
    // 旧说法不被全量重提炼复活
    let tombstones = load_tombstone_hashes(store, session_id);
    let wrong_bodies: Vec<String> = store
        .list_mistakes_for_session(session_id, 2000)
        .map(|rows| rows.into_iter().map(|m| m.wrong).collect())
        .unwrap_or_default();
    let extracted = memchain_memory::extract_nodes_suppressed(
        &input,
        &existing_bodies,
        memchain_storage::now_ms(),
        &tombstones,
        &wrong_bodies,
    );
    let mut made: Vec<StoreNode> = Vec::new();
    for n in extracted {
        let node = StoreNode {
            id: gen_id("s"),
            session_id: session_id.to_string(),
            title: n.title,
            body: n.body,
            kind: n.kind,
            tags: Json::Arr(n.tags.into_iter().map(Json::Str).collect()).to_line(),
            sem_keys: Json::Arr(n.sem_keys.into_iter().map(Json::Str).collect()).to_line(),
            score: n.score,
            layer: "L1".to_string(),
            parent: parent.clone(),
            created: n.created,
        };
        parent = Some(node.id.clone());
        store.insert_node(&node).map_err(store_err)?;
        made.push(node);
    }
    // 全库 1M 预算感知重分层（0.4.7 接线 memchain-memory
    // plan_budget_layers 经 storage 落库）：容量随预算缩放、
    // 价值序（优先级→新近→高分）决定浅层，不再同会话固定
    // 数量把小节点压进 L3；预算是全库口径，跨会话一起算。
    let plan = store
        .apply_slc_budget_layers(&memchain_memory::SlcBudgetConfig::default())
        .map_err(store_err)?;
    let layer_of: HashMap<String, &'static str> = plan
        .assignments
        .iter()
        .map(|a| (a.id.clone(), a.to.as_str()))
        .collect();
    for n in &mut made {
        n.layer = layer_of.get(&n.id).copied().unwrap_or("L3").to_string();
    }
    Ok(made)
}

fn handle_share_organize(req: &Json) -> Json {
    let b = body_of(req);
    // sessionIds 去重保序（原路由 [...new Set(...)]）；非标量元素
    // 在原路由查库永不命中，这里直接剔除
    let mut wanted: Vec<String> = Vec::new();
    if let Some(Json::Arr(items)) = pick(req, &b, "sessionIds") {
        for item in items {
            let id = match item {
                Json::Str(s) => s.clone(),
                Json::Num(_) | Json::Bool(_) => js_string(item),
                _ => continue,
            };
            if !wanted.contains(&id) {
                wanted.push(id);
            }
        }
    }
    let group_id = pick_str_or_empty(req, &b, "groupId");
    let group_name = pick_str_or_empty(req, &b, "name");
    // 整棵树共享：只给根 id，成员由 core 按 parent 链算整棵子树
    // （不信前端名单）；组上记 kind=tree+rootId，检索时动态展开，
    // 之后新建的子/孙对话自动加入。取消走 share.delete 删组。
    let tree_root = pick_str_or_empty(req, &b, "treeRootId");
    with_store(req, |store| {
        let mut ids: Vec<String> = Vec::new();
        if !tree_root.is_empty() {
            let parents: HashMap<String, Option<String>> = match store.list_sessions() {
                Ok(rows) => rows.into_iter().map(|r| (r.id, r.parent)).collect(),
                Err(e) => return store_err(e),
            };
            if !parents.contains_key(&tree_root) {
                return err_status(400, "这个对话不存在，刷新列表后再试整棵树共享");
            }
            ids = memchain_memory::subtree_of(&parents, &tree_root);
            if ids.len() < 2 {
                return err_status(400, "这个对话还没有子对话，先新建子对话再整棵树共享");
            }
        } else {
            for id in &wanted {
                match store.session_exists(id) {
                    Ok(true) => ids.push(id.clone()),
                    Ok(false) => {}
                    Err(e) => return store_err(e),
                }
            }
            if ids.len() < 2 {
                return err_status(
                    400,
                    "至少选 2 个对话才能开启记忆共享（Ctrl/Shift 多选后按 Ctrl+G）",
                );
            }
        }
        let mut extracted = 0usize;
        for id in &ids {
            match extract_nodes(store, id) {
                Ok(n) => extracted += n.len(),
                Err(e) => return e,
            }
        }
        // 规整：跨对话按正文（空白折叠）去重统计，共享域节点标注来源
        let mut seen_keys: HashSet<String> = HashSet::new();
        let mut shared: Vec<Json> = Vec::new();
        let mut dup = 0usize;
        for id in &ids {
            let nodes = match store.list_nodes_by_session(id) {
                Ok(n) => n,
                Err(e) => return store_err(e),
            };
            let source_title = session_title(store, id);
            for n in &nodes {
                let key = n
                    .body
                    .split(is_js_space)
                    .filter(|p| !p.is_empty())
                    .collect::<Vec<_>>()
                    .join(" ");
                if seen_keys.contains(&key) {
                    dup += 1;
                } else {
                    seen_keys.insert(key);
                    shared.push(Json::Obj(vec![
                        ("id".into(), Json::Str(n.id.clone())),
                        ("title".into(), Json::Str(n.title.clone())),
                        ("kind".into(), Json::Str(n.kind.clone())),
                        ("layer".into(), Json::Str(n.layer.clone())),
                        ("sessionId".into(), Json::Str(n.session_id.clone())),
                        ("sourceTitle".into(), Json::Str(source_title.clone())),
                    ]));
                }
            }
        }
        let mut groups = match kv_json_array(store, "share-groups") {
            Ok(g) => g,
            Err(e) => return e,
        };
        // Ctrl+G 并入已有整棵树组时保留 tree 标记（动态展开不丢）
        let effective_tree_root = if !tree_root.is_empty() {
            Some(tree_root.clone())
        } else {
            groups
                .iter()
                .find(|g| {
                    g.get("id").and_then(|v| v.as_str()) == Some(group_id.as_str())
                        && g.get("kind").and_then(|v| v.as_str()) == Some("tree")
                })
                .and_then(|g| g.get("rootId"))
                .filter(|v| truthy(v))
                .map(|v| js_string(v))
        };
        let now = memchain_storage::now_ms();
        let mut group_pairs = vec![
            (
                "id".into(),
                Json::Str(if group_id.is_empty() {
                    format!("share-{}", base36(now.max(0) as u64))
                } else {
                    group_id.clone()
                }),
            ),
            (
                "name".into(),
                Json::Str(if group_name.is_empty() {
                    "共享记忆域".to_string()
                } else {
                    group_name.clone()
                }),
            ),
            (
                "members".into(),
                Json::Arr(ids.iter().cloned().map(Json::Str).collect()),
            ),
            ("created".into(), Json::Num(now.to_string())),
        ];
        if let Some(root) = &effective_tree_root {
            group_pairs.push(("kind".into(), Json::Str("tree".into())));
            group_pairs.push(("rootId".into(), Json::Str(root.clone())));
        }
        let group = Json::Obj(group_pairs);
        // 与新组有成员重叠的旧组先剔除（一个对话只属一个共享域）
        groups.retain(|g| {
            let members = match g.get("members") {
                Some(Json::Arr(items)) => items,
                _ => return true,
            };
            !members
                .iter()
                .any(|m| matches!(m, Json::Str(s) if ids.contains(s)))
        });
        groups.push(group.clone());
        if let Err(e) = store.kv_set("share-groups", &Json::Arr(groups).to_line()) {
            return store_err(e);
        }
        ok(vec![
            ("group".into(), group),
            ("extracted".into(), Json::Num(extracted.to_string())),
            ("deduped".into(), Json::Num(dup.to_string())),
            ("sharedNodes".into(), Json::Arr(shared)),
        ])
    })
}

fn handle_share_groups(req: &Json) -> Json {
    with_store(req, |store| {
        let off = Json::Arr(
            routes::descendant_summary_off(store)
                .into_iter()
                .map(Json::Str)
                .collect(),
        );
        match store.kv_get("share-groups") {
            Ok(Some(raw)) => match Parser::parse(&raw) {
                Ok(groups) => ok(vec![
                    ("groups".into(), groups),
                    ("descendantSummaryOff".into(), off),
                ]),
                Err(e) => err_status(500, format!("share-groups 数据损坏：{e}")),
            },
            Ok(None) => ok(vec![
                ("groups".into(), Json::Arr(Vec::new())),
                ("descendantSummaryOff".into(), off),
            ]),
            Err(e) => store_err(e),
        }
    })
}

/// 「子孙关键记忆汇总」开关（默认开）：body {sessionId, enabled}，
/// 只记关掉的对话 id，检索 memory_scope_of 读同一份 kv。
fn handle_share_descendant_summary(req: &Json) -> Json {
    let b = body_of(req);
    let session_id = pick_str_or_empty(req, &b, "sessionId");
    let enabled = match pick(req, &b, "enabled") {
        Some(Json::Bool(v)) => *v,
        _ => return err_status(400, "缺 enabled（true 开 / false 关）"),
    };
    if session_id.is_empty() {
        return err_status(400, "缺 sessionId");
    }
    with_store(req, |store| {
        match store.session_exists(&session_id) {
            Ok(true) => {}
            Ok(false) => return err_status(400, "这个对话不存在，刷新列表后再试"),
            Err(e) => return store_err(e),
        }
        let mut off = routes::descendant_summary_off(store);
        off.retain(|id| id != &session_id);
        if !enabled {
            off.push(session_id.clone());
        }
        if let Err(e) = routes::save_descendant_summary_off(store, &off) {
            return e;
        }
        ok(vec![
            ("sessionId".into(), Json::Str(session_id.clone())),
            ("enabled".into(), Json::Bool(enabled)),
            (
                "descendantSummaryOff".into(),
                Json::Arr(off.into_iter().map(Json::Str).collect()),
            ),
        ])
    })
}

/// 删共享组（原路由 DELETE /api/share/:id，id 放顶层或 body）。
fn handle_share_delete(req: &Json) -> Json {
    let b = body_of(req);
    let id = pick_str_or_empty(req, &b, "id");
    with_store(req, |store| {
        let mut groups = match kv_json_array(store, "share-groups") {
            Ok(g) => g,
            Err(e) => return e,
        };
        groups.retain(|g| g.get("id").and_then(|v| v.as_str()) != Some(id.as_str()));
        match store.kv_set("share-groups", &Json::Arr(groups).to_line()) {
            Ok(()) => ok(vec![]),
            Err(e) => store_err(e),
        }
    })
}

// ----- 自动化任务（kv automation-tasks + 调度器） -----
//
// 调度真接：sidecar 每 30 秒调 tasks.tick（界面轮询 fires 也先
// tick），core 按规则（schedule::parse_rule）算最近计划时刻，
// 到期且未触发过就记一条 automation-fires 并更新任务
// lastRunAt/lastFiredAt；前端轮询 tasks.fires 弹提醒。错过
// 超过宽限（6 小时，如关机过夜）的那一格跳过不补弹，避免
// 开机刷屏；下一格照常。规则认不出时 ruleOk=false、永不触发，
// 界面明说，不假装。时区偏移由 sidecar 按本机注入 tzOffsetMin。

/// 错过触发的补弹宽限：计划时刻距今超过它就跳过这一格。
const TASK_FIRE_GRACE_MS: i64 = 6 * 3_600_000;

fn tz_offset_min(req: &Json) -> i64 {
    let b = body_of(req);
    pick(req, &b, "tzOffsetMin")
        .and_then(|v| v.as_f64())
        .map(|v| (v as i64).clamp(-720, 840))
        .unwrap_or(0)
}

fn load_tasks(store: &Store) -> Result<Vec<Json>, Json> {
    match store.kv_get("automation-tasks") {
        Ok(Some(raw)) => match Parser::parse(&raw) {
            Ok(Json::Arr(items)) => Ok(items),
            _ => Ok(Vec::new()),
        },
        Ok(None) => Ok(Vec::new()),
        Err(e) => Err(store_err(e)),
    }
}

fn task_num(t: &Json, key: &str) -> i64 {
    t.get(key).and_then(|v| v.as_f64()).unwrap_or(0.0) as i64
}

/// 给任务补调度展示字段：ruleOk / nextRunAt（停用或认不出为 null）。
fn decorate_task(t: &Json, now: i64, offset_min: i64) -> Json {
    let mut pairs: Vec<(String, Json)> = match t {
        Json::Obj(p) => p.clone(),
        _ => Vec::new(),
    };
    let rule_text = t.get("rule").and_then(|v| v.as_str()).unwrap_or("");
    let parsed = parse_rule(rule_text);
    let enabled = !matches!(t.get("enabled"), Some(Json::Bool(false)));
    let anchor = {
        let last = task_num(t, "lastRunAt");
        if last > 0 {
            last
        } else {
            task_num(t, "createdAt")
        }
    };
    let next = if enabled {
        parsed
            .as_ref()
            .and_then(|r| next_after(r, now, offset_min, anchor))
    } else {
        None
    };
    let set = |pairs: &mut Vec<(String, Json)>, key: &str, val: Json| match pairs
        .iter_mut()
        .find(|(k, _)| k == key)
    {
        Some(slot) => slot.1 = val,
        None => pairs.push((key.into(), val)),
    };
    set(&mut pairs, "ruleOk", Json::Bool(parsed.is_some()));
    set(
        &mut pairs,
        "nextRunAt",
        next.map(|v| Json::Num(v.to_string())).unwrap_or(Json::Null),
    );
    Json::Obj(pairs)
}

/// 跑一轮调度：到期任务记 fires 并更新 lastRunAt。回本轮触发记录。
fn run_tasks_tick(store: &Store, now: i64, offset_min: i64) -> Result<Vec<Json>, Json> {
    let mut tasks = load_tasks(store)?;
    let mut fired: Vec<Json> = Vec::new();
    for t in tasks.iter_mut() {
        if matches!(t.get("enabled"), Some(Json::Bool(false))) {
            continue;
        }
        let rule_text = t
            .get("rule")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let Some(rule) = parse_rule(&rule_text) else {
            continue;
        };
        let created = task_num(t, "createdAt");
        let last_run = task_num(t, "lastRunAt");
        let anchor = if last_run > 0 { last_run } else { created };
        let Some(slot) = latest_at_or_before(&rule, now, offset_min, anchor) else {
            continue;
        };
        // 已触发过这一格 / 任务建于这一格之后 / 错过太久：都不弹
        if slot <= last_run || slot <= created || now - slot > TASK_FIRE_GRACE_MS {
            continue;
        }
        let id = t
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let title = t
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if let Json::Obj(pairs) = t {
            let set = |pairs: &mut Vec<(String, Json)>, key: &str, val: i64| match pairs
                .iter_mut()
                .find(|(k, _)| k == key)
            {
                Some(slot) => slot.1 = Json::Num(val.to_string()),
                None => pairs.push((key.into(), Json::Num(val.to_string()))),
            };
            set(pairs, "lastRunAt", slot);
            set(pairs, "lastFiredAt", now);
        }
        fired.push(Json::Obj(vec![
            ("id".into(), Json::Str(format!("fire-{slot}-{id}"))),
            ("taskId".into(), Json::Str(id)),
            ("title".into(), Json::Str(title)),
            ("rule".into(), Json::Str(rule_text)),
            ("slotAt".into(), Json::Num(slot.to_string())),
            ("firedAt".into(), Json::Num(now.to_string())),
        ]));
    }
    if !fired.is_empty() {
        store
            .kv_set("automation-tasks", &Json::Arr(tasks).to_line())
            .map_err(store_err)?;
        let mut fires = match store.kv_get("automation-fires") {
            Ok(Some(raw)) => match Parser::parse(&raw) {
                Ok(Json::Arr(items)) => items,
                _ => Vec::new(),
            },
            Ok(None) => Vec::new(),
            Err(e) => return Err(store_err(e)),
        };
        fires.extend(fired.iter().cloned());
        if fires.len() > 100 {
            fires.drain(..fires.len() - 100);
        }
        store
            .kv_set("automation-fires", &Json::Arr(fires).to_line())
            .map_err(store_err)?;
    }
    Ok(fired)
}

fn handle_tasks_get(req: &Json) -> Json {
    let offset = tz_offset_min(req);
    with_store(req, |store| {
        let now = memchain_storage::now_ms();
        match load_tasks(store) {
            Ok(tasks) => ok(vec![(
                "tasks".into(),
                Json::Arr(
                    tasks
                        .iter()
                        .map(|t| decorate_task(t, now, offset))
                        .collect(),
                ),
            )]),
            Err(e) => e,
        }
    })
}

fn handle_tasks_put(req: &Json) -> Json {
    let b = body_of(req);
    let items = match pick(req, &b, "tasks") {
        Some(Json::Arr(items)) => items.clone(),
        _ => return err_status(400, "缺 tasks 数组"),
    };
    let offset = tz_offset_min(req);
    with_store(req, |store| {
        let now = memchain_storage::now_ms();
        // 已存任务的触发记录按 id 保留：前端整表回写（启停/删除）
        // 不带 lastRunAt 时不能把调度状态清掉，否则同格重复弹。
        let existing = load_tasks(store).unwrap_or_default();
        let field = |t: &Json, key: &str| -> String {
            match t.get(key) {
                Some(v) if truthy(v) => js_string(v),
                _ => String::new(),
            }
        };
        let mut tasks: Vec<Json> = Vec::new();
        for t in items.iter().take(200) {
            let title = js_slice(&field(t, "title"), 200);
            if title.is_empty() {
                continue;
            }
            let id = field(t, "id");
            let id = if id.is_empty() {
                format!("task-{}", base36(now.max(0) as u64))
            } else {
                id
            };
            let created_at = match t.get("createdAt") {
                Some(v) => {
                    let n = js_number(v);
                    if n == 0.0 || n.is_nan() {
                        now as f64
                    } else {
                        n
                    }
                }
                None => now as f64,
            };
            let prev = existing
                .iter()
                .find(|x| x.get("id").and_then(|v| v.as_str()) == Some(id.as_str()));
            let keep_num = |key: &str| -> i64 {
                let incoming = task_num(t, key);
                if incoming > 0 {
                    incoming
                } else {
                    prev.map(|p| task_num(p, key)).unwrap_or(0)
                }
            };
            let mut pairs: Vec<(String, Json)> = vec![
                ("id".into(), Json::Str(id)),
                ("title".into(), Json::Str(title)),
                ("rule".into(), Json::Str(js_slice(&field(t, "rule"), 100))),
                (
                    "enabled".into(),
                    Json::Bool(!matches!(t.get("enabled"), Some(Json::Bool(false)))),
                ),
                ("createdAt".into(), json_num(created_at)),
            ];
            for key in ["lastRunAt", "lastFiredAt"] {
                let v = keep_num(key);
                if v > 0 {
                    pairs.push((key.into(), Json::Num(v.to_string())));
                }
            }
            tasks.push(Json::Obj(pairs));
        }
        match store.kv_set("automation-tasks", &Json::Arr(tasks.clone()).to_line()) {
            Ok(()) => ok(vec![(
                "tasks".into(),
                Json::Arr(
                    tasks
                        .iter()
                        .map(|t| decorate_task(t, now, offset))
                        .collect(),
                ),
            )]),
            Err(e) => store_err(e),
        }
    })
}

/// sidecar 定时器调用：触发到期任务（界面不在也记账，回来补弹）。
fn handle_tasks_tick(req: &Json) -> Json {
    let offset = tz_offset_min(req);
    with_store(req, |store| {
        let now = memchain_storage::now_ms();
        match run_tasks_tick(store, now, offset) {
            Ok(fired) => ok(vec![
                ("fired".into(), Json::Arr(fired)),
                ("checkedAt".into(), Json::Num(now.to_string())),
            ]),
            Err(e) => e,
        }
    })
}

/// 界面轮询：先 tick 再回 since（毫秒）之后的新触发记录。
fn handle_tasks_fires(req: &Json) -> Json {
    let b = body_of(req);
    // since 认 query 原始字符串，钳制在 core（负数/NaN 归 0）
    let since = memchain_core::policy::clamp_query_nonneg(
        pick(req, &b, "since").map(js_number).unwrap_or(0.0),
    );
    let offset = tz_offset_min(req);
    with_store(req, |store| {
        let now = memchain_storage::now_ms();
        if let Err(e) = run_tasks_tick(store, now, offset) {
            return e;
        }
        let fires = match store.kv_get("automation-fires") {
            Ok(Some(raw)) => match Parser::parse(&raw) {
                Ok(Json::Arr(items)) => items,
                _ => Vec::new(),
            },
            Ok(None) => Vec::new(),
            Err(e) => return store_err(e),
        };
        let fresh: Vec<Json> = fires
            .into_iter()
            .filter(|f| task_num(f, "firedAt") > since)
            .collect();
        ok(vec![
            ("fires".into(), Json::Arr(fresh)),
            ("checkedAt".into(), Json::Num(now.to_string())),
        ])
    })
}

// ----- MCP 服务器配置（kv mcp-servers，get 时 env 脱敏） -----

fn handle_mcp_servers_get(req: &Json) -> Json {
    with_store(req, |store| {
        let servers = match kv_json_array(store, "mcp-servers") {
            Ok(s) => s,
            Err(e) => return e,
        };
        let masked: Vec<Json> = servers
            .iter()
            .map(|sv| {
                let mut pairs: Vec<(String, Json)> = match sv {
                    Json::Obj(p) => p.clone(),
                    _ => Vec::new(),
                };
                let env_pairs: Vec<(String, Json)> = match sv.get("env") {
                    Some(Json::Obj(entries)) => entries
                        .iter()
                        .map(|(k, v)| {
                            let masked = if truthy(v) {
                                format!("••••{}", js_slice_last(&js_string(v), 2))
                            } else {
                                String::new()
                            };
                            (k.clone(), Json::Str(masked))
                        })
                        .collect(),
                    _ => Vec::new(),
                };
                // {...sv, env} 口径：env 已存在时位置不变、值替换
                match pairs.iter_mut().find(|(k, _)| k == "env") {
                    Some(slot) => slot.1 = Json::Obj(env_pairs),
                    None => pairs.push(("env".into(), Json::Obj(env_pairs))),
                }
                Json::Obj(pairs)
            })
            .collect();
        ok(vec![("servers".into(), Json::Arr(masked))])
    })
}

fn handle_mcp_servers_put(req: &Json) -> Json {
    let b = body_of(req);
    let servers = match pick(req, &b, "servers") {
        Some(v @ Json::Arr(_)) => v.clone(),
        _ => return err_status(400, "缺 servers 数组"),
    };
    // 打码 env 拦截（真值 policy::masked_mcp_env_hint，原
    // sidecar 转发前校验）：GET 回传的 ••••尾号原样保存会
    // 覆盖已存真值，命中 400 不落库
    let masked_hint = memchain_core::policy::masked_mcp_env_hint(
        servers.as_arr().unwrap_or(&[]).iter().filter_map(|sv| {
            let env = match sv.get("env") {
                Some(Json::Obj(pairs)) => pairs,
                _ => return None,
            };
            Some((
                sv.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                env.iter()
                    .filter_map(|(k, v)| v.as_str().map(|v| (k.as_str(), v))),
            ))
        }),
    );
    if let Some(hint) = masked_hint {
        return err_reason(400, "mcp_env_masked", hint);
    }
    let count = servers.as_arr().map(|a| a.len()).unwrap_or(0);
    with_store(req, |store| {
        match store.kv_set("mcp-servers", &servers.to_line()) {
            Ok(()) => ok(vec![("count".into(), Json::Num(count.to_string()))]),
            Err(e) => store_err(e),
        }
    })
}

// ---------- 模型/多智能体/语音/发信 op（memchain-model + memchain-agent） ----------
//
// chat.complete / multi.run / voice.transcribe / mail.send 自 sidecar
// /api/chat、/api/multi、/api/voice/transcribe、smtpSend 真迁移。
// 密钥（apiKey / SMTP pass）由调用方随请求传入、只进上游请求头与
// AUTH 行，不落盘、不回显、不进错误文本。
//
// 流式协议（与既有长驻逐行协议兼容）：默认仍是一请求一行响应
// （chat 非流式聚合、multi 一次回全 steps+final）；请求带
// `"stream":true` 时才进入逐行事件模式——先逐行回事件行
// （chat: {"event":"delta","seq":n,"content":..}；
//  multi: {"event":"step","agent":..,"phase":..,"text":..}），
// 最后回一行终局行（成功 {"event":"done",...聚合结果}，
// 失败 {"ok":false,"event":"error","status":..,"hint":..}）。
// 不带 stream 的旧调用方（sidecar callCore 一行一 waiter）不受影响；
// 带 stream 的调用方须读到终局行才算一请求完成。请求带 id 时
// 每行原样回 id，便于将来多路复用对账。

use memchain_agent::{execute_multi_with_progress, parse_slot, DirectoryCaller, Slot};
use memchain_model::voice::{correct_voice_text, voice_hotwords};
use memchain_model::{
    send_mail, ChatMessage, ChatOptions, MailMessage, OpenAiClient, ProviderConfig,
    ReasoningEffort, SmtpConfig, Usage,
};

/// 推理等级五档解析（chat.complete/multi.run 与 routes 的
/// chat.send/multi.send 同口径）：缺失不发，非法值报错。
fn parse_effort_op(req: &Json, body: &Json) -> Result<Option<ReasoningEffort>, String> {
    match pick(req, body, "effort") {
        None | Some(Json::Null) => Ok(None),
        Some(v) => v
            .as_str()
            .and_then(ReasoningEffort::parse)
            .map(Some)
            .ok_or_else(|| {
                "推理强度 effort 应为 minimal/low/medium/high/xhigh，在模型菜单里重新选择"
                    .to_string()
            }),
    }
}

/// 新 op 的请求 id（字符串/数字才回显，其余忽略）。
fn op_id(req: &Json, body: &Json) -> Option<Json> {
    match pick(req, body, "id") {
        Some(v @ (Json::Str(_) | Json::Num(_))) => Some(v.clone()),
        _ => None,
    }
}

fn with_op_id(mut pairs: Vec<(String, Json)>, op: &str, id: &Option<Json>) -> Vec<(String, Json)> {
    pairs.insert(0, ("op".into(), Json::Str(op.to_string())));
    if let Some(id) = id {
        pairs.insert(1, ("id".into(), id.clone()));
    }
    pairs
}

/// 新 op 统一错误行：ok:false + error/hint/status（+reason/event/id）。
fn err_op(
    op: &str,
    id: &Option<Json>,
    status: i64,
    reason: Option<&str>,
    event: Option<&str>,
    hint: impl Into<String>,
) -> Json {
    let hint = hint.into();
    let mut pairs = vec![
        ("ok".to_string(), Json::Bool(false)),
        ("error".to_string(), Json::Str(hint.clone())),
        ("status".to_string(), Json::Num(status.to_string())),
        ("hint".to_string(), Json::Str(hint)),
    ];
    if let Some(r) = reason {
        pairs.push(("reason".into(), Json::Str(r.to_string())));
    }
    if let Some(e) = event {
        pairs.push(("event".into(), Json::Str(e.to_string())));
    }
    Json::Obj(with_op_id(pairs, op, id))
}

fn pick_str(req: &Json, body: &Json, keys: &[&str]) -> Option<String> {
    for k in keys {
        if let Some(v) = pick(req, body, k) {
            if truthy(v) {
                return Some(js_string(v));
            }
        }
    }
    None
}

fn pick_bool(req: &Json, body: &Json, key: &str) -> Option<bool> {
    match pick(req, body, key) {
        Some(Json::Bool(b)) => Some(*b),
        Some(v) => Some(truthy(v)),
        None => None,
    }
}

fn pick_str_list(req: &Json, body: &Json, key: &str) -> Vec<String> {
    match pick(req, body, key) {
        Some(Json::Arr(items)) => items
            .iter()
            .filter_map(|v| match v {
                Json::Str(s) => Some(s.clone()),
                // 模型列表也可能是 [{id|name}]（sidecar provider.models 形态）
                Json::Obj(_) => v
                    .get("id")
                    .and_then(|x| x.as_str())
                    .or_else(|| v.get("name").and_then(|x| x.as_str()))
                    .map(|s| s.to_string()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// 一个提供商对象 → ProviderConfig（id/providerId、baseUrl、apiKey
/// 多种键名都认；密钥只进内存配置）。
fn provider_config_from(obj: &Json, fallback_id: &str) -> ProviderConfig {
    let id = ["id", "providerId", "provider_id"]
        .iter()
        .find_map(|k| obj.get(k).and_then(|v| v.as_str()))
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_id)
        .to_string();
    let base = ["baseUrl", "base_url", "customBaseUrl"]
        .iter()
        .find_map(|k| obj.get(k).and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();
    let key = ["apiKey", "api_key", "key"]
        .iter()
        .find_map(|k| obj.get(k).and_then(|v| v.as_str()))
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    ProviderConfig::new(id, base, key)
}

/// 调用方注入的提供商目录（providers 数组）；None 表示没传目录。
fn providers_directory(req: &Json, body: &Json) -> Option<Vec<ProviderConfig>> {
    match pick(req, body, "providers") {
        Some(Json::Arr(items)) => Some(
            items
                .iter()
                .filter(|v| matches!(v, Json::Obj(_)))
                .map(|v| provider_config_from(v, ""))
                .collect(),
        ),
        _ => None,
    }
}

/// 解析单槽位：providerId+model，或 slot:"provider / model"，
/// 或 slot:{providerId,model}。model 可缺（voice 只需 provider）。
fn resolve_slot(req: &Json, body: &Json) -> (Option<String>, Option<String>) {
    let provider = pick_str(req, body, &["providerId", "provider_id"]);
    let model = pick_str(req, body, &["model"]);
    if provider.is_some() {
        return (provider, model);
    }
    match pick(req, body, "slot") {
        Some(Json::Str(s)) => match parse_slot(s) {
            Some(slot) => (Some(slot.provider_id), model.or(Some(slot.model))),
            None => (None, model),
        },
        Some(obj @ Json::Obj(_)) => (
            ["providerId", "provider_id", "id"]
                .iter()
                .find_map(|k| obj.get(k).and_then(|v| v.as_str()))
                .map(|s| s.to_string()),
            model.or_else(|| {
                obj.get("model")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string())
            }),
        ),
        _ => (None, model),
    }
}

/// 为 provider_id 建客户端：传了 providers 目录则必须命中
/// （未命中 = sidecar「未配置」400）；没传目录则用顶层
/// baseUrl/apiKey 平铺字段 + 内置目录地址兜底。
fn client_for(req: &Json, body: &Json, provider_id: &str) -> Result<OpenAiClient, (i64, String)> {
    let cfg = match providers_directory(req, body) {
        Some(dir) => dir
            .into_iter()
            .find(|c| c.provider_id == provider_id)
            .ok_or_else(|| {
                (
                    400,
                    format!("提供商 {provider_id} 未配置：先到设置 → 模型添加"),
                )
            })?,
        None => {
            let flat = Json::Obj(vec![
                (
                    "baseUrl".into(),
                    pick(req, body, "baseUrl").cloned().unwrap_or(Json::Null),
                ),
                (
                    "apiKey".into(),
                    pick(req, body, "apiKey").cloned().unwrap_or(Json::Null),
                ),
            ]);
            provider_config_from(&flat, provider_id)
        }
    };
    OpenAiClient::new(&cfg).map_err(|e| (e.status_code() as i64, e.to_string()))
}

pub(crate) fn usage_json(usage: &Option<Usage>) -> Json {
    match usage {
        Some(u) => Json::Obj(vec![
            (
                "prompt_tokens".into(),
                u.prompt_tokens
                    .map_or(Json::Null, |n| Json::Num(n.to_string())),
            ),
            (
                "completion_tokens".into(),
                u.completion_tokens
                    .map_or(Json::Null, |n| Json::Num(n.to_string())),
            ),
            (
                "total_tokens".into(),
                u.total_tokens
                    .map_or(Json::Null, |n| Json::Num(n.to_string())),
            ),
        ]),
        None => Json::Null,
    }
}

fn skill_json(sk: &memchain_skills::Skill) -> Json {
    Json::Obj(vec![
        ("name".into(), Json::Str(sk.name.clone())),
        ("desc".into(), Json::Str(sk.desc.clone())),
        (
            "path".into(),
            Json::Str(sk.path.to_string_lossy().to_string()),
        ),
        ("source".into(), Json::Str(sk.source.clone())),
    ])
}
fn handle_skills_detect(req: &Json) -> Json {
    let body = body_of(req);
    let home_owned;
    let home = match pick(req, &body, "home").and_then(|v| v.as_str()) {
        Some(h) if !h.is_empty() => h,
        // sidecar 没给 home 时自己从环境取（Windows USERPROFILE），
        // 空 home 会让全盘检索直接跳过、界面显示检测不到
        _ => {
            home_owned = std::env::var("USERPROFILE")
                .or_else(|_| std::env::var("HOME"))
                .unwrap_or_default();
            &home_owned
        }
    };
    // dirs 认 query 原始字符串（逗号拆分在 core）与数组（直调方）
    let extra: Vec<std::path::PathBuf> = match pick(req, &body, "dirs") {
        Some(Json::Arr(a)) => a
            .iter()
            .filter_map(|v| v.as_str().map(std::path::PathBuf::from))
            .collect(),
        Some(Json::Str(raw)) => memchain_core::policy::split_dirs_param(raw)
            .into_iter()
            .map(std::path::PathBuf::from)
            .collect(),
        _ => Vec::new(),
    };
    let (skills, scanned) = memchain_skills::detect_skills(Path::new(home), &extra);
    ok(vec![
        ("engine".into(), Json::Str("rust".into())),
        (
            "skills".into(),
            Json::Arr(skills.iter().map(skill_json).collect()),
        ),
        (
            "scanned".into(),
            Json::Arr(
                scanned
                    .iter()
                    .map(|d| {
                        Json::Obj(vec![
                            ("dir".into(), Json::Str(d.dir.to_string_lossy().to_string())),
                            ("source".into(), Json::Str(d.source.clone())),
                            ("found".into(), Json::Num(d.found.to_string())),
                        ])
                    })
                    .collect(),
            ),
        ),
    ])
}
fn handle_skills_import(req: &Json) -> Json {
    let body = body_of(req);
    let path = pick(req, &body, "path")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if path.is_empty() {
        return err_status(400, "先选择或填写 Skill 路径");
    }
    if !Path::new(path).exists() {
        return err_status(400, format!("路径不存在：{path}"));
    }
    match memchain_skills::import_skills(Path::new(path)) {
        Ok(skills) if !skills.is_empty() => ok(vec![
            ("engine".into(), Json::Str("rust".into())),
            (
                "skills".into(),
                Json::Arr(skills.iter().map(skill_json).collect()),
            ),
        ]),
        Ok(_) => err_status(
            400,
            "这个路径下没找到 SKILL.md：请选择 Skill 文件夹或包含多个 Skill 的目录",
        ),
        Err(e) => err_status(400, e),
    }
}

/// MCP 全盘检索：读各家 agent 配置文件（env 只回键名，值不回传）。
fn handle_mcp_discover(req: &Json) -> Json {
    let body = body_of(req);
    // home 缺省自己从环境取（同 skills.detect，sidecar 不再注入）
    let home_owned;
    let home = match pick(req, &body, "home").and_then(|v| v.as_str()) {
        Some(h) if !h.is_empty() => h,
        _ => {
            home_owned = std::env::var("USERPROFILE")
                .or_else(|_| std::env::var("HOME"))
                .unwrap_or_default();
            &home_owned
        }
    };
    let found = memchain_skills::discover_mcp(Path::new(home));
    ok(vec![
        ("engine".into(), Json::Str("rust".into())),
        (
            "servers".into(),
            Json::Arr(
                found
                    .iter()
                    .map(|m| {
                        Json::Obj(vec![
                            ("name".into(), Json::Str(m.name.clone())),
                            ("command".into(), Json::Str(m.command.clone())),
                            (
                                "args".into(),
                                Json::Arr(m.args.iter().cloned().map(Json::Str).collect()),
                            ),
                            ("url".into(), Json::Str(m.url.clone())),
                            (
                                "envKeys".into(),
                                Json::Arr(m.env_keys.iter().cloned().map(Json::Str).collect()),
                            ),
                            ("source".into(), Json::Str(m.source.clone())),
                            (
                                "configPath".into(),
                                Json::Str(m.config_path.to_string_lossy().to_string()),
                            ),
                        ])
                    })
                    .collect(),
            ),
        ),
    ])
}

fn handle_mcp_test(req: &Json) -> Json {
    let body = body_of(req);
    let command = pick(req, &body, "command")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    // 客户端版本认 body.clientVersion，缺省用 ctx codeVersion
    // （sidecar 不再注入 VERSION），都没有才回退占位
    let version_owned;
    let version = match pick(req, &body, "clientVersion").and_then(|v| v.as_str()) {
        Some(v) if !v.is_empty() => v,
        _ => {
            version_owned = ctx_str(req, "codeVersion").unwrap_or_else(|| "0.3.30".to_string());
            &version_owned
        }
    };
    let mut r = memchain_skills::McpTestRequest::new(command, version);
    if let Some(Json::Arr(a)) = pick(req, &body, "args") {
        r.args = a
            .iter()
            .filter_map(|v| v.as_str().map(|s| s.to_string()))
            .collect();
    }
    if let Some(Json::Obj(m)) = pick(req, &body, "env") {
        for (k, v) in m {
            if let Some(s) = v.as_str() {
                r.env.insert(k.clone(), s.to_string());
            }
        }
    }
    let out = memchain_skills::mcp_test(&r);
    let mut pairs = vec![
        ("engine".into(), Json::Str("rust".into())),
        ("hint".into(), Json::Str(out.hint)),
    ];
    if let Some(n) = out.server_name {
        pairs.push(("serverName".into(), Json::Str(n)));
    }
    if let Some(v) = out.server_version {
        pairs.push(("serverVersion".into(), Json::Str(v)));
    }
    if out.ok {
        ok(pairs)
    } else {
        let hint = pairs
            .iter()
            .find(|(k, _)| k == "hint")
            .and_then(|(_, v)| v.as_str())
            .unwrap_or("MCP 测试失败")
            .to_string();
        err_status(400, hint)
    }
}
fn handle_plugin_load(req: &Json) -> Json {
    let body = body_of(req);
    let code = pick(req, &body, "code")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if code.is_empty() {
        return err_status(400, "缺插件代码 code");
    }
    let config = pick(req, &body, "config")
        .map(|v| v.to_line())
        .unwrap_or_else(|| "{}".into());
    // services 空：单代码加载不接 settings/sessions/models，
    // effects/inject 仍真跑真报（与 profile 加载同一沙箱口径）
    match memchain_plugin::run_plugin_bundle_with_services(code, &config, "{}", Default::default())
    {
        Ok(out) => ok(vec![
            ("engine".into(), Json::Str("rust".into())),
            (
                "tools".into(),
                Json::Arr(
                    out.tools
                        .iter()
                        .map(|t| {
                            Json::Obj(vec![
                                ("name".into(), Json::Str(t.name.clone())),
                                ("desc".into(), Json::Str(t.desc.clone())),
                            ])
                        })
                        .collect(),
                ),
            ),
            (
                "logs".into(),
                Json::Arr(out.logs.into_iter().map(Json::Str).collect()),
            ),
            ("effectsRun".into(), Json::Num(out.effects_run.to_string())),
            (
                "inject".into(),
                Json::Arr(out.inject.into_iter().map(Json::Str).collect()),
            ),
            (
                "settings".into(),
                Parser::parse(&out.settings_json).unwrap_or(Json::Obj(Vec::new())),
            ),
            ("hint".into(), Json::Str("插件已加载，工具注册成功".into())),
        ]),
        Err(e) => err_status(400, format!("插件加载失败：{e}")),
    }
}

fn handle_chat_complete(req: &Json, emit: &mut (dyn FnMut(Json) + Send)) -> Json {
    let op = "chat.complete";
    let body = body_of(req);
    let id = op_id(req, &body);
    let (provider_id, model) = resolve_slot(req, &body);
    let (provider_id, model) = match (provider_id, model) {
        (Some(p), Some(m)) if !p.is_empty() && !m.is_empty() => (p, m),
        _ => {
            return err_op(
                op,
                &id,
                400,
                None,
                None,
                "还没选模型：到设置 → 模型添加提供商，再在对话框选模型",
            )
        }
    };
    let messages: Vec<ChatMessage> = match pick(req, &body, "messages") {
        Some(Json::Arr(items)) if !items.is_empty() => items
            .iter()
            .map(|m| {
                let role = m
                    .get("role")
                    .and_then(|v| v.as_str())
                    .unwrap_or("user")
                    .to_string();
                let content = match m.get("content") {
                    Some(Json::Str(s)) => s.clone(),
                    Some(Json::Arr(parts)) => parts
                        .iter()
                        .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
                        .collect::<Vec<_>>()
                        .join(""),
                    _ => String::new(),
                };
                ChatMessage::new(role, content)
            })
            .collect(),
        _ => return err_op(op, &id, 400, None, None, "消息不能为空"),
    };
    let opts = ChatOptions {
        temperature: pick(req, &body, "temperature").and_then(|v| v.as_f64()),
        max_tokens: pick(req, &body, "maxTokens")
            .and_then(|v| v.as_f64())
            .filter(|n| *n > 0.0)
            .map(|n| n as u32),
        include_usage: pick_bool(req, &body, "includeUsage").unwrap_or(false),
        reasoning_effort: match parse_effort_op(req, &body) {
            Ok(v) => v,
            Err(hint) => return err_op(op, &id, 400, None, None, hint),
        },
    };
    let client = match client_for(req, &body, &provider_id) {
        Ok(c) => c,
        Err((status, hint)) => return err_op(op, &id, status, None, None, hint),
    };
    let stream = pick_bool(req, &body, "stream").unwrap_or(false);
    if !stream {
        return match client.chat_complete(&model, &messages, &opts) {
            Ok(c) => {
                let mut pairs = vec![
                    ("engine".into(), Json::Str("rust".into())),
                    ("text".into(), Json::Str(c.text)),
                ];
                if !c.reasoning_content.is_empty() {
                    pairs.push(("reasoningContent".into(), Json::Str(c.reasoning_content)));
                }
                pairs.push((
                    "finishReason".into(),
                    c.finish_reason.map_or(Json::Null, Json::Str),
                ));
                pairs.push(("model".into(), c.model.map_or(Json::Null, Json::Str)));
                pairs.push(("usage".into(), usage_json(&c.usage)));
                ok(with_op_id(pairs, op, &id))
            }
            Err(e) => err_op(op, &id, e.status_code() as i64, None, None, e.to_string()),
        };
    }
    // 流式：逐行 delta 事件 + 终局 done/error 行
    let chunks = match client.chat_stream(&model, &messages, &opts) {
        Ok(s) => s,
        Err(e) => {
            return err_op(
                op,
                &id,
                e.status_code() as i64,
                None,
                Some("error"),
                e.to_string(),
            )
        }
    };
    let mut text = String::new();
    let mut reasoning = String::new();
    let mut finish: Option<String> = None;
    let mut usage: Option<Usage> = None;
    let mut seq: u64 = 0;
    for chunk in chunks {
        match chunk {
            Ok(c) => {
                if c.finish_reason.is_some() {
                    finish = c.finish_reason.clone();
                }
                if c.usage.is_some() {
                    usage = c.usage;
                }
                if c.content.is_empty() && c.reasoning_content.is_empty() {
                    continue;
                }
                text.push_str(&c.content);
                reasoning.push_str(&c.reasoning_content);
                seq += 1;
                emit(Json::Obj(with_op_id(
                    vec![
                        ("ok".into(), Json::Bool(true)),
                        ("event".into(), Json::Str("delta".into())),
                        ("seq".into(), Json::Num(seq.to_string())),
                        ("content".into(), Json::Str(c.content)),
                        ("reasoningContent".into(), Json::Str(c.reasoning_content)),
                    ],
                    op,
                    &id,
                )));
            }
            Err(e) => {
                let mut err = err_op(
                    op,
                    &id,
                    e.status_code() as i64,
                    None,
                    Some("error"),
                    e.to_string(),
                );
                if let Json::Obj(pairs) = &mut err {
                    pairs.push(("text".into(), Json::Str(text)));
                }
                return err;
            }
        }
    }
    let mut pairs = vec![
        ("event".into(), Json::Str("done".into())),
        ("engine".into(), Json::Str("rust".into())),
        ("text".into(), Json::Str(text)),
        ("chunks".into(), Json::Num(seq.to_string())),
    ];
    if !reasoning.is_empty() {
        pairs.push(("reasoningContent".into(), Json::Str(reasoning)));
    }
    pairs.push(("finishReason".into(), finish.map_or(Json::Null, Json::Str)));
    pairs.push(("model".into(), Json::Str(model)));
    pairs.push(("usage".into(), usage_json(&usage)));
    ok(with_op_id(pairs, op, &id))
}

fn handle_multi_run(req: &Json, emit: &mut (dyn FnMut(Json) + Send)) -> Json {
    let op = "multi.run";
    let body = body_of(req);
    let id = op_id(req, &body);
    let slots: Vec<Option<Slot>> = match pick(req, &body, "slots") {
        Some(Json::Arr(items)) => items
            .iter()
            .map(|v| match v {
                Json::Str(s) => parse_slot(s),
                Json::Obj(_) => {
                    let p = ["providerId", "provider_id", "id"]
                        .iter()
                        .find_map(|k| v.get(k).and_then(|x| x.as_str()));
                    let m = v.get("model").and_then(|x| x.as_str());
                    match (p, m) {
                        (Some(p), Some(m)) => Some(Slot {
                            provider_id: p.to_string(),
                            model: m.to_string(),
                        }),
                        _ => None,
                    }
                }
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    };
    let task = pick_str(req, &body, &["task"]).unwrap_or_default();
    let mode = pick_str(req, &body, &["mode"]).unwrap_or_else(|| "auto".to_string());
    // 商讨时长：durationSecs 直传（0=首轮即停），或 durationMin
    // 分钟（默认 30，钳制 1..=120）；到时/收敛提前停，不按轮数
    let duration_secs: u64 = match pick(req, &body, "durationSecs").and_then(|v| v.as_f64()) {
        Some(n) => n.clamp(0.0, 7200.0) as u64,
        None => {
            let mins = pick(req, &body, "durationMin")
                .and_then(|v| v.as_f64())
                .unwrap_or(30.0);
            (mins.clamp(1.0, 120.0) as u64) * 60
        }
    };
    // 提供商目录：传了 providers 用目录；没传则按槽位合成
    // （顶层 baseUrl/apiKey 平铺到各槽位，目录地址兜底）
    let configs = match providers_directory(req, &body) {
        Some(dir) => dir,
        None => {
            let mut seen: Vec<String> = Vec::new();
            for slot in slots.iter().flatten() {
                if !seen.contains(&slot.provider_id) {
                    seen.push(slot.provider_id.clone());
                }
            }
            seen.iter()
                .map(|pid| {
                    let flat = Json::Obj(vec![
                        (
                            "baseUrl".into(),
                            pick(req, &body, "baseUrl").cloned().unwrap_or(Json::Null),
                        ),
                        (
                            "apiKey".into(),
                            pick(req, &body, "apiKey").cloned().unwrap_or(Json::Null),
                        ),
                    ]);
                    provider_config_from(&flat, pid)
                })
                .collect()
        }
    };
    let effort = match parse_effort_op(req, &body) {
        Ok(v) => v,
        Err(hint) => return err_op(op, &id, 400, None, None, hint),
    };
    let caller = DirectoryCaller::with_options(
        configs,
        ChatOptions {
            reasoning_effort: effort,
            ..ChatOptions::default()
        },
    );
    let stream = pick_bool(req, &body, "stream").unwrap_or(false);
    let mut on_step = |step: &memchain_agent::StepResult| {
        if stream {
            emit(Json::Obj(with_op_id(
                vec![
                    ("ok".into(), Json::Bool(true)),
                    ("event".into(), Json::Str("step".into())),
                    ("agent".into(), Json::Str(step.agent.clone())),
                    ("phase".into(), Json::Str(step.phase.clone())),
                    ("text".into(), Json::Str(step.text.clone())),
                ],
                op,
                &id,
            )));
        }
    };
    match execute_multi_with_progress(&caller, &slots, &mode, duration_secs, &task, &mut on_step) {
        Ok(out) => {
            let mut pairs = Vec::new();
            if stream {
                pairs.push(("event".into(), Json::Str("done".into())));
            }
            pairs.push(("engine".into(), Json::Str("rust".into())));
            pairs.push(("mode".into(), Json::Str(out.mode.as_str().to_string())));
            pairs.push((
                "steps".into(),
                Json::Arr(
                    out.steps
                        .iter()
                        .map(|s| {
                            Json::Obj(vec![
                                ("agent".into(), Json::Str(s.agent.clone())),
                                ("phase".into(), Json::Str(s.phase.clone())),
                                ("text".into(), Json::Str(s.text.clone())),
                            ])
                        })
                        .collect(),
                ),
            ));
            pairs.push(("final".into(), Json::Str(out.final_text)));
            ok(with_op_id(pairs, op, &id))
        }
        Err(e) => err_op(
            op,
            &id,
            e.status_code() as i64,
            None,
            if stream { Some("error") } else { None },
            e.to_string(),
        ),
    }
}

fn handle_voice_transcribe(req: &Json) -> Json {
    let op = "voice.transcribe";
    let body = body_of(req);
    let id = op_id(req, &body);
    let audio_b64 = pick_str(req, &body, &["audioBase64", "audio_base64"]);
    let audio_b64 = match audio_b64 {
        Some(s) if !s.trim().is_empty() => s,
        _ => return err_op(op, &id, 400, None, None, "没有录音数据，再录一次"),
    };
    let (provider_id, explicit_model) = resolve_slot(req, &body);
    let provider_id = match provider_id {
        Some(p) if !p.is_empty() => p,
        _ => return err_op(
            op,
            &id,
            400,
            Some("no_provider"),
            None,
            "还没选模型提供商：先在设置 → 模型添加带转写（whisper）的提供商，语音才能走转写接口",
        ),
    };
    let audio = match memchain_model::b64::decode(&audio_b64) {
        Ok(a) if !a.is_empty() => a,
        _ => return err_op(op, &id, 400, None, None, "录音数据不合法，再录一次"),
    };
    let mime = pick_str(req, &body, &["mime"]).unwrap_or_else(|| "audio/webm".to_string());
    let hotwords = {
        let given = pick_str_list(req, &body, "hotwords");
        if !given.is_empty() {
            given
        } else {
            let context = pick_str(req, &body, &["context"]).unwrap_or_default();
            let extra = pick_str_list(req, &body, "extra");
            voice_hotwords(&context, &extra)
        }
    };
    let client = match client_for(req, &body, &provider_id) {
        Ok(c) => c,
        Err((status, hint)) => return err_op(op, &id, status, None, None, hint),
    };
    let known_models = pick_str_list(req, &body, "models");
    match client.transcribe(
        &provider_id,
        explicit_model.as_deref(),
        &known_models,
        &audio,
        &mime,
        &hotwords,
    ) {
        Ok(r) => {
            let (text, fixes) = correct_voice_text(&r.text);
            ok(with_op_id(
                vec![
                    ("text".into(), Json::Str(text)),
                    ("rawText".into(), Json::Str(r.text)),
                    (
                        "fixes".into(),
                        Json::Arr(fixes.into_iter().map(Json::Str).collect()),
                    ),
                    ("engine".into(), Json::Str("provider-stt".into())),
                    ("model".into(), Json::Str(r.model)),
                    (
                        "hotwords".into(),
                        Json::Arr(hotwords.into_iter().map(Json::Str).collect()),
                    ),
                    ("prompt".into(), Json::Str(r.prompt)),
                ],
                op,
                &id,
            ))
        }
        Err(e) => {
            // sidecar 失败响应带 hotwords，前端可展示/复用
            let mut err = err_op(op, &id, e.status as i64, Some(&e.reason), None, e.message);
            if let Json::Obj(pairs) = &mut err {
                pairs.push((
                    "hotwords".into(),
                    Json::Arr(hotwords.into_iter().map(Json::Str).collect()),
                ));
            }
            err
        }
    }
}

fn handle_mail_send(req: &Json) -> Json {
    let op = "mail.send";
    let body = body_of(req);
    let id = op_id(req, &body);
    let starttls = pick_bool(req, &body, "starttls").unwrap_or(false);
    let ssl = if starttls {
        false
    } else {
        pick_bool(req, &body, "ssl").unwrap_or(true)
    };
    let port = pick(req, &body, "port")
        .and_then(|v| v.as_f64())
        .filter(|n| *n > 0.0 && *n <= 65535.0)
        .map(|n| n as u16)
        .unwrap_or(if starttls {
            587
        } else if ssl {
            465
        } else {
            25
        });
    let mut cfg = SmtpConfig::new(
        pick_str(req, &body, &["user"]).unwrap_or_default(),
        // pass 原样取（授权码可能含空格语义，不做 truthy 转换）
        pick(req, &body, "pass")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    );
    cfg.host = pick_str(req, &body, &["host"]).unwrap_or_else(|| "smtp.qq.com".to_string());
    cfg.port = port;
    cfg.ssl = ssl;
    cfg.starttls = starttls;
    cfg.from = pick_str(req, &body, &["from"]).unwrap_or_default();
    if let Some(ms) = pick(req, &body, "timeoutMs")
        .and_then(|v| v.as_f64())
        .filter(|n| *n > 0.0)
    {
        cfg.timeout = Duration::from_millis(ms as u64);
    }
    let msg = MailMessage {
        to: pick_str(req, &body, &["to"]).unwrap_or_default(),
        subject: pick_str(req, &body, &["subject"]).unwrap_or_default(),
        text: pick(req, &body, "text")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    };
    match send_mail(&cfg, &msg) {
        Ok(()) => ok(with_op_id(
            vec![("engine".into(), Json::Str("rust".into()))],
            op,
            &id,
        )),
        Err(e) => err_op(op, &id, e.status as i64, Some(&e.reason), None, e.hint()),
    }
}

/// 处理一请求：终局响应一行返回；流式 op（chat.complete/multi.run
/// 带 stream:true）的中间事件行经 emit 逐行发出（调用方负责写+flush）。
fn handle_with_events(req: &Json, emit: &mut (dyn FnMut(Json) + Send)) -> Json {
    let op = match req_str(req, "op") {
        Ok(op) => op,
        Err(e) => return e,
    };
    match op {
        "health" => ok(vec![
            ("op".into(), Json::Str("health".into())),
            ("name".into(), Json::Str("memchain-core".into())),
            (
                "version".into(),
                Json::Str(env!("CARGO_PKG_VERSION").into()),
            ),
            (
                "perms".into(),
                Json::Arr(vec![
                    Json::Str("view".into()),
                    Json::Str("workspace".into()),
                    Json::Str("full".into()),
                ]),
            ),
            (
                "ops".into(),
                Json::Arr(
                    [
                        "health",
                        "list",
                        "read",
                        "write",
                        "exec",
                        "memory.search",
                        "memory.extract",
                        "memory.summarize",
                        "prompt.optimize",
                        "sessions.list",
                        "sessions.create",
                        "sessions.patch",
                        "sessions.delete",
                        "messages.list",
                        "messages.post",
                        "nodes.list",
                        "nodes.patch",
                        "nodes.delete",
                        "mistakes.list",
                        "mistakes.create",
                        "mistakes.delete",
                        "providers.list",
                        "providers.upsert",
                        "providers.delete",
                        "plugins.list",
                        "plugins.create",
                        "plugins.delete",
                        "plugins.importLocal",
                        "plugins.importTarball",
                        "plugins.importNpm",
                        "plugins.importGithub",
                        "plugins.client",
                        "plugins.profile.get",
                        "plugins.profile.put",
                        "plugins.loadProfile",
                        "plugins.scope",
                        "plugin.spec",
                        "state.get",
                        "state.put",
                        "memory.rebalance",
                        "auth.code.issue",
                        "auth.code.verify",
                        "auth.code.revoke",
                        "auth.register",
                        "auth.login",
                        "team.create",
                        "team.changeCode",
                        "team.join",
                        "team.push",
                        "team.pull",
                        "share.organize",
                        "share.groups",
                        "share.delete",
                        "tasks.get",
                        "tasks.put",
                        "tasks.tick",
                        "tasks.fires",
                        "mcp.servers.get",
                        "mcp.servers.put",
                        "mcp.discover",
                        "account.check",
                        "update.validate",
                        "update.apply",
                        "update.rollback",
                        "update.recover",
                        "team.code",
                        "plugin.validate",
                        "chat.complete",
                        "multi.run",
                        "voice.transcribe",
                        "mail.send",
                        "skills.detect",
                        "skills.import",
                        "mcp.test",
                        "scope.set",
                        "scope.get",
                        "plugin.load",
                        "app.health",
                        "app.startup",
                        "app.confirmPending",
                        "mail.config.get",
                        "mail.config.post",
                        "mail.test",
                        "auth.sendCode",
                        "memory.extractSession",
                        "memory.searchSession",
                        "memory.slc",
                        "memory.semanticEdit",
                        "prompt.optimizeRoute",
                        "voice.hotwords",
                        "voice.correct",
                        "voice.transcribeRoute",
                        "models.fetch",
                        "providers.test",
                        "embedding.config.get",
                        "embedding.config.post",
                        "embedding.test",
                        "chat.send",
                        "multi.send",
                        "perm.get",
                        "perm.put",
                        "files.list",
                        "files.read",
                        "files.write",
                        "exec.run",
                        "team.lanAddress",
                        "team.discover",
                        "team.inviteReceive",
                        "team.invites",
                        "team.inviteDismiss",
                        "team.inviteSend",
                        "team.pingFriend",
                        "team.identity",
                        "team.syncFrom",
                        "team.mirror",
                        "team.pushRemote",
                        "messages.truncate",
                        "messages.patch",
                        "nodes.create",
                        "plugins.patch",
                        "update.check",
                        "update.applyRoute",
                        "update.rollbackRoute",
                        "update.channel.get",
                        "update.channel.put",
                        "update.status",
                        "update.tick",
                        "update.installer",
                    ]
                    .iter()
                    .map(|s| Json::Str(s.to_string()))
                    .collect(),
                ),
            ),
        ]),
        "sessions.list" => handle_sessions_list(req),
        "sessions.create" => handle_sessions_create(req),
        "sessions.patch" => handle_sessions_patch(req),
        "sessions.delete" => handle_sessions_delete(req),
        "messages.list" => handle_messages_list(req),
        "messages.post" => handle_messages_post(req),
        "nodes.list" => handle_nodes_list(req),
        "nodes.patch" => handle_nodes_patch(req),
        "nodes.delete" => handle_nodes_delete(req),
        "mistakes.list" => handle_mistakes_list(req),
        "mistakes.create" => handle_mistakes_create(req),
        "mistakes.delete" => handle_mistakes_delete(req),
        "providers.list" => handle_providers_list(req),
        "providers.upsert" => handle_providers_upsert(req),
        "providers.delete" => handle_providers_delete(req),
        "plugins.list" => handle_plugins_list(req),
        "plugins.create" => handle_plugins_create(req),
        "plugins.delete" => handle_plugins_delete(req),
        "plugins.importLocal" => handle_plugins_import_local(req),
        "plugins.importTarball" => handle_plugins_import_tarball(req),
        "plugins.importNpm" => handle_plugins_import_npm(req),
        "plugins.importGithub" => handle_plugins_import_github(req),
        "plugins.client" => handle_plugins_client(req),
        "plugins.profile.get" => handle_plugins_profile_get(req),
        "plugins.profile.put" => handle_plugins_profile_put(req),
        "plugins.loadProfile" => handle_plugins_load_profile(req),
        "plugins.scope" => handle_plugins_scope(req),
        "plugin.spec" => handle_plugin_spec(req),
        "state.get" => handle_state_get(req),
        "state.put" => handle_state_put(req),
        "memory.rebalance" => handle_memory_rebalance(req),
        "auth.code.issue" => handle_auth_code_issue(req),
        "auth.code.verify" => handle_auth_code_verify(req),
        "auth.code.revoke" => handle_auth_code_revoke(req),
        "auth.register" => handle_auth_register(req),
        "auth.login" => handle_auth_login(req),
        "team.create" => handle_team_create(req),
        "team.changeCode" => handle_team_change_code(req),
        "team.join" => handle_team_join(req),
        "team.push" => handle_team_push(req),
        "team.pull" => handle_team_pull(req),
        "share.organize" => handle_share_organize(req),
        "share.groups" => handle_share_groups(req),
        "share.delete" => handle_share_delete(req),
        "share.descendantSummary" => handle_share_descendant_summary(req),
        "tasks.get" => handle_tasks_get(req),
        "tasks.put" => handle_tasks_put(req),
        "tasks.tick" => handle_tasks_tick(req),
        "tasks.fires" => handle_tasks_fires(req),
        "mcp.servers.get" => handle_mcp_servers_get(req),
        "mcp.servers.put" => handle_mcp_servers_put(req),
        "chat.complete" => handle_chat_complete(req, emit),
        "multi.run" => handle_multi_run(req, emit),
        "voice.transcribe" => handle_voice_transcribe(req),
        "mail.send" => handle_mail_send(req),
        "skills.detect" => handle_skills_detect(req),
        "skills.import" => handle_skills_import(req),
        "mcp.test" => handle_mcp_test(req),
        "scope.set" => routes::handle_scope_set(req),
        "scope.get" => routes::handle_scope_get(req),
        "mcp.discover" => handle_mcp_discover(req),
        "plugin.load" => handle_plugin_load(req),
        "app.health" => routes::handle_app_health(req),
        "app.startup" => routes::handle_app_startup(req),
        "app.confirmPending" => routes::handle_app_confirm_pending(req),
        "mail.config.get" => routes::handle_mail_config_get(req),
        "mail.config.post" => routes::handle_mail_config_post(req),
        "mail.test" => routes::handle_mail_test(req),
        "auth.sendCode" => routes::handle_auth_send_code(req),
        "memory.extractSession" => routes::handle_memory_extract_session(req),
        "memory.searchSession" => routes::handle_memory_search_session(req),
        "memory.slc" => routes::handle_memory_slc(req),
        "memory.semanticEdit" => routes::handle_memory_semantic_edit(req),
        "prompt.optimizeRoute" => routes::handle_prompt_optimize_route(req),
        "voice.hotwords" => routes::handle_voice_hotwords(req),
        "voice.correct" => routes::handle_voice_correct(req),
        "voice.transcribeRoute" => routes::handle_voice_transcribe_route(req),
        "models.fetch" => routes::handle_models_fetch(req),
        "providers.test" => routes::handle_providers_test(req),
        "embedding.config.get" => routes::handle_embedding_config_get(req),
        "embedding.config.post" => routes::handle_embedding_config_post(req),
        "embedding.test" => routes::handle_embedding_test(req),
        "chat.send" => routes::handle_chat_send(req, emit),
        "knowledge.domains" => routes::handle_knowledge_domains(req),
        "knowledge.search" => routes::handle_knowledge_search(req),
        "knowledge.sync" => routes::handle_knowledge_sync(req),
        "knowledge.status" => routes::handle_knowledge_status(req),
        "multi.send" => routes::handle_multi_send(req, emit),
        "perm.get" => routes::handle_perm_get(req),
        "perm.put" => routes::handle_perm_put(req),
        "files.list" => routes::handle_files_list(req),
        "files.read" => routes::handle_files_read(req),
        "files.write" => routes::handle_files_write(req),
        "exec.run" => routes::handle_exec_run(req),
        "team.lanAddress" => routes::handle_team_lan_address(req),
        "team.discover" => routes::handle_team_discover(req),
        "team.syncFrom" => routes::handle_team_sync_from(req),
        "team.mirror" => routes::handle_team_mirror(req),
        "team.pushRemote" => routes::handle_team_push_remote(req),
        "team.inviteReceive" => routes::handle_team_invite_receive(req),
        "team.invites" => routes::handle_team_invites(req),
        "team.inviteDismiss" => routes::handle_team_invite_dismiss(req),
        "team.inviteSend" => routes::handle_team_invite_send(req),
        "team.pingFriend" => routes::handle_team_ping_friend(req),
        "team.identity" => routes::handle_team_identity(req),
        "messages.truncate" => routes::handle_messages_truncate(req),
        "messages.patch" => routes::handle_messages_patch(req),
        "nodes.create" => routes::handle_nodes_create(req),
        "plugins.patch" => routes::handle_plugins_patch(req),
        "update.check" => routes::handle_update_check(req),
        "update.applyRoute" => routes::handle_update_apply_route(req),
        "update.rollbackRoute" => routes::handle_update_rollback_route(req),
        "update.channel.get" => routes::handle_update_channel_get(req),
        "update.channel.put" => routes::handle_update_channel_put(req),
        "update.status" => routes::handle_update_status(req),
        "update.tick" => routes::handle_update_tick(req),
        "update.installer" => routes::handle_update_installer(req),
        "memory.search" => handle_memory_search(req),
        "memory.extract" => handle_memory_extract(req),
        "memory.summarize" => handle_memory_summarize(req),
        "update.apply" => handle_update_apply(req),
        "update.rollback" => handle_update_rollback(req),
        "update.recover" => handle_update_recover(req),
        "prompt.optimize" => handle_prompt_optimize(req),
        "account.check" => {
            let email = opt_str(req, "email").ok().flatten().unwrap_or("");
            let password = opt_str(req, "password").ok().flatten().unwrap_or("");
            ok(vec![
                ("engine".into(), Json::Str("rust".into())),
                ("emailOk".into(), Json::Bool(memchain_account::email::is_valid_email(email))),
                ("email".into(), Json::Str(memchain_account::email::normalize_email(email))),
                ("passwordOk".into(), Json::Bool(memchain_account::email::validate_password(password))),
            ])
        }
        "update.validate" => {
            let text = opt_str(req, "manifest").ok().flatten().unwrap_or("");
            match memchain_update::manifest::parse_manifest(text) {
                Ok(m) => ok(vec![("engine".into(), Json::Str("rust".into())), ("version".into(), Json::Str(m.version))]),
                Err(e) => err(e.to_string()),
            }
        }
        "team.code" => {
            let seed = req.get("seed").and_then(|v| if let Json::Num(n)=v { n.parse::<u64>().ok() } else { None }).unwrap_or(0);
            ok(vec![("engine".into(), Json::Str("rust".into())), ("code".into(), Json::Str(memchain_team::generate_code(seed)))])
        }
        "plugin.validate" => {
            let name = opt_str(req, "name").ok().flatten().unwrap_or("");
            let bundle = opt_str(req, "bundle").ok().flatten().filter(|b| !b.is_empty());
            let manifest = memchain_plugin::Manifest { name: name.to_string(), dsh_bundle: bundle.map(|b| b.to_string()), ..Default::default() };
            match memchain_plugin::validate_manifest(None, &manifest, false) {
                Ok(v) => ok(vec![("engine".into(), Json::Str("rust".into())), ("name".into(), Json::Str(v.name))]),
                Err(e) => err(e),
            }
        }
        "list" => {
            let sb = match sandbox_from(req) {
                Ok(sb) => sb,
                Err(e) => return e,
            };
            let path = match opt_str(req, "path") {
                Ok(p) => p.unwrap_or(""),
                Err(e) => return e,
            };
            match sb.list_dir(Some(Path::new(path))) {
                Ok(entries) => ok(vec![(
                    "entries".into(),
                    Json::Arr(
                        entries
                            .into_iter()
                            .map(|e| {
                                Json::Obj(vec![
                                    ("name".into(), Json::Str(e.name)),
                                    ("isDir".into(), Json::Bool(e.is_dir)),
                                    ("size".into(), Json::Num(e.size.to_string())),
                                ])
                            })
                            .collect(),
                    ),
                )]),
                Err(e) => err(e.to_string()),
            }
        }
        "read" => {
            let sb = match sandbox_from(req) {
                Ok(sb) => sb,
                Err(e) => return e,
            };
            let path = match req_str(req, "path") {
                Ok(p) if !p.is_empty() => p,
                Ok(_) => return err("path 不能为空"),
                Err(e) => return e,
            };
            match sb.read_file(Path::new(path)) {
                Ok(content) => ok(vec![("content".into(), Json::Str(content))]),
                Err(e) => err(e.to_string()),
            }
        }
        "write" => {
            let sb = match sandbox_from(req) {
                Ok(sb) => sb,
                Err(e) => return e,
            };
            let path = match req_str(req, "path") {
                Ok(p) if !p.is_empty() => p,
                Ok(_) => return err("path 不能为空"),
                Err(e) => return e,
            };
            let content = match req_str(req, "content") {
                Ok(c) => c,
                Err(e) => return e,
            };
            match sb.write_file(Path::new(path), content) {
                Ok(bytes) => ok(vec![("bytes".into(), Json::Num(bytes.to_string()))]),
                Err(e) => err(e.to_string()),
            }
        }
        "exec" => {
            let sb = match sandbox_from(req) {
                Ok(sb) => sb,
                Err(e) => return e,
            };
            let command = match req_str(req, "command") {
                Ok(c) => c,
                Err(e) => return e,
            };
            let cwd = match opt_str(req, "cwd") {
                Ok(c) => c,
                Err(e) => return e,
            };
            let timeout = match req.get("timeoutMs") {
                None | Some(Json::Null) => None,
                Some(Json::Num(n)) => match n.parse::<f64>() {
                    Ok(ms) if ms.is_finite() && ms >= 0.0 && ms.fract() == 0.0 => {
                        Some(Duration::from_millis(ms as u64))
                    }
                    _ => return err("timeoutMs 必须是非负整数（毫秒）"),
                },
                Some(_) => return err("timeoutMs 必须是非负整数（毫秒）"),
            };
            match sb.exec(command, cwd.map(Path::new), timeout) {
                Ok(out) => ok(vec![
                    (
                        "code".into(),
                        out.code.map_or(Json::Null, |c| Json::Num(c.to_string())),
                    ),
                    ("stdout".into(), Json::Str(out.stdout)),
                    ("stderr".into(), Json::Str(out.stderr)),
                    ("timedOut".into(), Json::Bool(out.timed_out)),
                    ("truncated".into(), Json::Bool(out.truncated)),
                ]),
                Err(e) => err(e.to_string()),
            }
        }
        other => err(format!(
            "未知 op：{other}（支持 health/list/read/write/exec/memory.search/memory.extract/memory.summarize/update.apply/update.rollback/update.recover/prompt.optimize/sessions.*/messages.*/nodes.*/mistakes.*/providers.*/plugins.*/state.*/auth.*/team.*/share.*/tasks.*/mcp.*/chat.complete/multi.run/voice.transcribe/mail.send）"
        )),
    }
}

/// 解析并处理一行请求：事件行经 emit 发出，返回终局响应。
fn process_line(line: &str, emit: &mut (dyn FnMut(Json) + Send)) -> Json {
    // 守护：单请求 panic 不杀核心进程，返回明示错误后继续服务
    let emit_cell = std::cell::RefCell::new(emit);
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        match Parser::parse(line) {
            Ok(req @ Json::Obj(_)) => {
                let mut e = emit_cell.borrow_mut();
                handle_with_events(&req, &mut **e)
            }
            Ok(_) => err("请求必须是 JSON 对象"),
            Err(e) => err(e),
        }
    }));
    match result {
        Ok(v) => v,
        Err(payload) => {
            let msg = payload.downcast_ref::<&str>().map(|s| s.to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "未知 panic".into());
            err(format!("核心内部异常已拦截（进程未退出，可重试）：{msg}"))
        }
    }
}

/// 测试用：事件行+终局行拼成多行文本（非流式只有终局一行）。
#[cfg(test)]
fn handle_line(line: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    let fin = process_line(line, &mut |ev| lines.push(ev.to_line()));
    lines.push(fin.to_line());
    lines.join(
        "
",
    )
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        None => {}
        Some("--version" | "-V") => {
            println!("memchain-core {}", env!("CARGO_PKG_VERSION"));
            return;
        }
        Some("--help" | "-h") => {
            println!(
                "memchain-core {} — stdin 一行 JSON 请求，stdout 一行 JSON 响应（读到 EOF 退出）\n\
                 op: health | list | read | write | exec | memory.search | prompt.optimize | sessions.* | messages.* | nodes.* | mistakes.*\n\
                 例: {{\"op\":\"health\"}}\n\
                     {{\"op\":\"write\",\"path\":\"a.txt\",\"content\":\"你好\",\"perm\":\"workspace\",\"workspace\":\"/abs/ws\"}}",
                env!("CARGO_PKG_VERSION")
            );
            return;
        }
        Some(other) => {
            eprintln!("未知参数：{other}（用 --help 看用法；无参数时从 stdin 读 JSON 行）");
            std::process::exit(2);
        }
    }

    // 局域网好友发现：长驻模式一启动就周期广播 UDP 信标并
    // 监听收集 peer（--version/--help 上面已返回，不广播；
    // MEMCHAIN_DISCOVERY=0 可关，口径见 routes::start_team_discovery）
    routes::start_team_discovery();

    let stdin = io::stdin();
    // Stdout 本体 Send（lock 守卫不是）：emit 需跨线程回调
    let mut out = BufWriter::new(io::stdout());
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(e) => {
                let _ = writeln!(out, "{}", err(format!("读 stdin 失败：{e}")).to_line());
                let _ = out.flush();
                break;
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        // 流式事件行即时写出+flush（增量到达调用方），终局行随后
        let mut downstream_gone = false;
        let fin = process_line(&line, &mut |ev| {
            if writeln!(out, "{}", ev.to_line()).is_err() || out.flush().is_err() {
                downstream_gone = true;
            }
        });
        if downstream_gone {
            break;
        }
        if writeln!(out, "{}", fin.to_line()).is_err() || out.flush().is_err() {
            break; // 下游关了管道，安静退出
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!(
                "memchain-core-cli-test-{}-{tag}-{n}",
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// 数据路由测试串行锁：静态 Store 缓存按 dbPath 切换，并行跑会串库。
    static DATA_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    fn req(s: &str) -> Json {
        Parser::parse(&handle_line(s)).unwrap()
    }
    fn is_ok(v: &Json) -> bool {
        v.get("ok") == Some(&Json::Bool(true))
    }
    fn ws_json(root: &TempDir) -> String {
        // 路径本身经 JSON 转义，避免 Windows 反斜杠问题
        let mut s = String::new();
        write_json_string(&root.0.join("workspace").to_string_lossy(), &mut s);
        s
    }

    #[test]
    fn json_parse_and_escape_chinese_and_controls() {
        let v =
            Parser::parse(r#"{"a":"你好\n\"x\"\\","b":[1,-2.5e2,true,null],"c":"😀"}"#).unwrap();
        assert_eq!(v.get("a").unwrap().as_str().unwrap(), "你好\n\"x\"\\");
        assert_eq!(v.get("c").unwrap().as_str().unwrap(), "😀");
        let line = v.to_line();
        assert!(!line.contains('\n'), "响应必须单行：{line}");
        assert!(line.contains("你好"), "中文原样 UTF-8：{line}");
        assert_eq!(Parser::parse(&line).unwrap(), v, "往返一致");
        assert!(Parser::parse("{bad").is_err());
        assert!(Parser::parse(r#"{"a":}"#).is_err());
        assert!(Parser::parse("[1,]").is_err());
    }

    #[test]
    fn health_and_bad_requests() {
        let v = req(r#"{"op":"health"}"#);
        assert!(is_ok(&v));
        assert_eq!(v.get("name").unwrap().as_str().unwrap(), "memchain-core");
        assert!(!is_ok(&req(r#"{"op":"nope"}"#)));
        assert!(!is_ok(&req("not json")));
        assert!(!is_ok(&req("[1]")));
        assert!(
            !is_ok(&req(r#"{"op":"read","path":"a.txt"}"#)),
            "缺 workspace"
        );
        assert!(!is_ok(&req(
            r#"{"op":"read","path":"a.txt","perm":"admin","workspace":"/tmp"}"#
        )));
    }

    #[test]
    fn three_perm_tiers_write_read_list_traversal() {
        let root = TempDir::new("tiers");
        let ws = ws_json(&root);
        // workspace 内写成功（中文内容）
        let v = req(&format!(
            r#"{{"op":"write","path":"sub/记事.txt","content":"你好，忆链","perm":"workspace","workspace":{ws}}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(
            v.get("bytes"),
            Some(&Json::Num("你好，忆链".len().to_string()))
        );
        let v = req(&format!(
            r#"{{"op":"read","path":"sub/记事.txt","perm":"view","workspace":{ws}}}"#
        ));
        assert_eq!(v.get("content").unwrap().as_str().unwrap(), "你好，忆链");
        let v = req(&format!(
            r#"{{"op":"list","perm":"workspace","workspace":{ws}}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        // view 写被拒
        let v = req(&format!(
            r#"{{"op":"write","path":"b.txt","content":"x","perm":"view","workspace":{ws}}}"#
        ));
        assert!(!is_ok(&v));
        assert!(v
            .get("error")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("仅可查看"));
        // workspace 外写 + 路径穿越被拒
        for path in ["../outside.txt", "sub/../../outside.txt"] {
            let v = req(&format!(
                r#"{{"op":"write","path":"{path}","content":"x","perm":"workspace","workspace":{ws}}}"#
            ));
            assert!(!is_ok(&v), "{path} 应被拒：{v:?}");
        }
        assert!(!root.0.join("outside.txt").exists());
        // full 外写成功
        let v = req(&format!(
            r#"{{"op":"write","path":"../outside.txt","content":"放行","perm":"full","workspace":{ws}}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(
            std::fs::read_to_string(root.0.join("outside.txt")).unwrap(),
            "放行"
        );
    }

    #[cfg(unix)]
    #[test]
    fn workspace_symlink_escape_blocked_via_cli() {
        let root = TempDir::new("symlink");
        std::fs::write(root.0.join("secret.txt"), "机密").unwrap();
        let ws = ws_json(&root);
        // 先让 workspace 建好，再放指向外部的链接
        assert!(is_ok(&req(&format!(
            r#"{{"op":"list","perm":"workspace","workspace":{ws}}}"#
        ))));
        std::os::unix::fs::symlink(root.0.join("secret.txt"), root.0.join("workspace/link.txt"))
            .unwrap();
        let v = req(&format!(
            r#"{{"op":"read","path":"link.txt","perm":"workspace","workspace":{ws}}}"#
        ));
        assert!(!is_ok(&v), "链接逃逸应被拒：{v:?}");
    }

    #[test]
    fn exec_ok_and_view_denied() {
        let root = TempDir::new("exec");
        let ws = ws_json(&root);
        #[cfg(windows)]
        let cmd = "echo hello";
        #[cfg(not(windows))]
        let cmd = "printf hello";
        let v = req(&format!(
            r#"{{"op":"exec","command":"{cmd}","timeoutMs":5000,"perm":"workspace","workspace":{ws}}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("code"), Some(&Json::Num("0".into())));
        assert_eq!(v.get("stdout").unwrap().as_str().unwrap().trim(), "hello");
        let v = req(&format!(
            r#"{{"op":"exec","command":"{cmd}","perm":"view","workspace":{ws}}}"#
        ));
        assert!(!is_ok(&v));
        assert!(v
            .get("error")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("仅可查看"));
        // workspace 档 cwd 穿越被拒
        let v = req(&format!(
            r#"{{"op":"exec","command":"{cmd}","cwd":"..","perm":"workspace","workspace":{ws}}}"#
        ));
        assert!(!is_ok(&v), "{v:?}");
    }

    #[test]
    fn memory_search_op_roundtrip() {
        let v = req(
            r#"{"op":"memory.search","query":"之前定的经费额度是三千开头的那个项目叫什么","limit":5,
            "nodes":[
              {"id":"fact","session_id":"s1","title":"青岚计划的预算是三千五百元","body":"青岚计划的预算是三千五百元。团队在周会上确认了这项安排并记录在案。","kind":"TAG 关键点","tags":"[]","sem_keys":"[]","score":80,"layer":"L1","parent":null,"created":1000},
              {"id":"dist","session_id":"s1","title":"雾桥方案备选0的预算是八千二百元","body":"雾桥方案备选0的预算是八千二百元。团队在周会上确认了这项安排并记录在案。","kind":"RAG 语义点","tags":[],"sem_keys":[],"score":40,"layer":"L2","parent":null,"created":2000}
            ],"mistakes":[],"sessionIds":null}"#,
        );
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("engine").unwrap().as_str().unwrap(), "rust");
        let results = v.get("results").unwrap().as_arr().unwrap();
        assert_eq!(results[0].get("id").unwrap().as_str().unwrap(), "fact");
        assert!(results[0].get("rank").is_some());
        assert_eq!(results[0].get("vecSrc").unwrap().as_str().unwrap(), "local");
        // nodes 非数组报错，不崩
        assert!(!is_ok(&req(
            r#"{"op":"memory.search","query":"x","nodes":{}}"#
        )));
        // 空节点空结果
        let v = req(r#"{"op":"memory.search","query":"青岚","nodes":[]}"#);
        assert!(is_ok(&v));
        assert_eq!(v.get("results").unwrap().as_arr().unwrap().len(), 0);
    }

    #[test]
    fn prompt_optimize_op() {
        let v = req(r#"{"op":"prompt.optimize","text":"帮我写一个排序函数，不要用递归"}"#);
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("intent").unwrap().as_str().unwrap(), "写代码");
        assert!(v
            .get("optimized")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("【目标】"));
        assert!(!is_ok(&req(r#"{"op":"prompt.optimize"}"#)));
    }

    #[test]
    fn data_routes_sessions_messages_nodes_mistakes() {
        let _guard = DATA_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let root = TempDir::new("data-routes");
        let db = root.0.join("memchain.db");
        let mut db_json = String::new();
        write_json_string(&db.to_string_lossy(), &mut db_json);
        let call = |body: String| -> Json {
            Parser::parse(&handle_line(&format!(r#"{{"dbPath":{db_json},{body}}}"#))).unwrap()
        };

        // 会话创建：缺省 id/title、pinned 0/1 数字、回构造对象
        let v = call(
            r#""op":"sessions.create","body":{"id":"s1","title":"青岚计划","pinned":true}"#.into(),
        );
        assert!(is_ok(&v), "{v:?}");
        let s = v.get("session").unwrap();
        assert_eq!(s.get("pinned"), Some(&Json::Num("1".into())));
        assert_eq!(s.get("archived"), Some(&Json::Num("0".into())));
        assert_eq!(s.get("parent"), Some(&Json::Null));
        let v = call(r#""op":"sessions.create","body":{}"#.into());
        let auto = v.get("session").unwrap();
        assert!(auto.get("id").unwrap().as_str().unwrap().starts_with("s-"));
        assert_eq!(auto.get("title").unwrap().as_str().unwrap(), "新对话");
        // 同 id 再建：upsert 只更新 title/parent/updated
        let v = call(r#""op":"sessions.create","body":{"id":"s1","title":"青岚计划定版"}"#.into());
        assert!(is_ok(&v));
        let v = call(r#""op":"sessions.list""#.into());
        let rows = v.get("sessions").unwrap().as_arr().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(
            rows[0].get("id").unwrap().as_str().unwrap(),
            "s1",
            "置顶优先"
        );
        assert_eq!(
            rows[0].get("title").unwrap().as_str().unwrap(),
            "青岚计划定版"
        );
        assert_eq!(
            rows[0].get("pinned"),
            Some(&Json::Num("1".into())),
            "pinned 不被覆盖"
        );

        // 会话 PATCH：布尔转 0/1、workPath 落 work_path
        let v = call(r#""op":"sessions.patch","id":"s1","body":{"pinned":false,"workPath":"D:/work","goal":"联调"}"#.into());
        assert!(is_ok(&v), "{v:?}");
        let v = call(r#""op":"sessions.list""#.into());
        let s1 = v
            .get("sessions")
            .unwrap()
            .as_arr()
            .unwrap()
            .iter()
            .find(|x| x.get("id").unwrap().as_str() == Some("s1"))
            .unwrap()
            .clone();
        assert_eq!(s1.get("pinned"), Some(&Json::Num("0".into())));
        assert_eq!(s1.get("work_path").unwrap().as_str().unwrap(), "D:/work");
        assert_eq!(s1.get("goal").unwrap().as_str().unwrap(), "联调");

        // 拖拽调层级 patch：同级成子落 parentId/order 并回全量；
        // 异级/直写 parentId 绕校验一律 400 且不改库
        for (id, parent) in [("mv-a", ""), ("mv-b", ""), ("mv-a1", "mv-a")] {
            let body = if parent.is_empty() {
                format!(r#""op":"sessions.create","body":{{"id":"{id}","title":"{id}"}}"#)
            } else {
                format!(
                    r#""op":"sessions.create","body":{{"id":"{id}","title":"{id}","parent":"{parent}"}}"#
                )
            };
            assert!(is_ok(&call(body)), "{id} 建会话");
        }
        let v = call(
            r#""op":"sessions.patch","id":"mv-b","body":{"move":{"targetId":"mv-a","position":"child"},"parentId":"mv-a","order":1}"#
                .into(),
        );
        assert!(is_ok(&v), "同级成子：{v:?}");
        let mv_b = v
            .get("sessions")
            .unwrap()
            .as_arr()
            .unwrap()
            .iter()
            .find(|x| x.get("id").unwrap().as_str() == Some("mv-b"))
            .unwrap()
            .clone();
        assert_eq!(mv_b.get("parent").unwrap().as_str().unwrap(), "mv-a");
        assert_eq!(mv_b.get("sortOrder"), Some(&Json::Num("1".into())));
        assert_eq!(mv_b.get("order"), Some(&Json::Num("1".into())));
        // mv-a（顶层）拖到 mv-a1（一级）中间：异级 400
        let v = call(
            r#""op":"sessions.patch","id":"mv-a","body":{"move":{"targetId":"mv-a1","position":"child"},"parentId":"mv-a1","order":0}"#
                .into(),
        );
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())), "{v:?}");
        // 只写 parentId 想绕过同级校验：400
        let v = call(
            r#""op":"sessions.patch","id":"mv-a","body":{"parentId":"mv-a1"}"#.into(),
        );
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())), "{v:?}");
        // 一级子对话拖根区升顶层
        let v = call(
            r#""op":"sessions.patch","id":"mv-b","body":{"move":{"position":"root"},"parentId":null}"#
                .into(),
        );
        assert!(is_ok(&v), "升顶层：{v:?}");

        // 消息：空消息 400、追加后按序读回且只带四字段
        let v = call(r#""op":"messages.post","sessionId":"s1","body":{"text":""}"#.into());
        assert!(!is_ok(&v));
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        assert_eq!(v.get("hint").unwrap().as_str().unwrap(), "消息不能为空");
        assert!(is_ok(&call(r#""op":"messages.post","sessionId":"s1","body":{"role":"user","text":"预算是三千五百元，目标下周联调"}"#.into())));
        assert!(is_ok(&call(r#""op":"messages.post","sessionId":"s1","body":{"role":"assistant","text":"已记录预算三千五百元"}"#.into())));
        let v = call(r#""op":"messages.list","sessionId":"s1""#.into());
        let msgs = v.get("messages").unwrap().as_arr().unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].get("role").unwrap().as_str().unwrap(), "user");
        assert!(msgs[0].get("id").is_none(), "消息行不带 id（原契约四字段）");

        // 节点：直插一行后 list/patch/delete 全走 op
        {
            let store = Store::open(&db).unwrap();
            store
                .insert_node(&StoreNode {
                    id: "n1".into(),
                    session_id: "s1".into(),
                    title: "预算".into(),
                    body: "青岚计划的预算是三千五百元。负责人是陈晓峰。".into(),
                    kind: "TAG 关键点".into(),
                    tags: "[\"预算\"]".into(),
                    sem_keys: "[]".into(),
                    score: 80,
                    layer: "L1".into(),
                    parent: None,
                    created: 1000,
                })
                .unwrap();
            store
                .insert_node(&StoreNode {
                    id: "n2".into(),
                    session_id: "s1".into(),
                    title: "子节点".into(),
                    body: "子节点正文足够长。".into(),
                    kind: "RAG 语义点".into(),
                    tags: "[]".into(),
                    sem_keys: "[]".into(),
                    score: 40,
                    layer: "L2".into(),
                    parent: Some("n1".into()),
                    created: 2000,
                })
                .unwrap();
        }
        let v = call(r#""op":"nodes.list","sessionId":"s1""#.into());
        assert_eq!(v.get("nodes").unwrap().as_arr().unwrap().len(), 2);
        // patch 改预算句：记错入本、tags 字符串切分、score 取整、layer 白名单
        let v = call(r#""op":"nodes.patch","id":"n1","body":{"body":"青岚计划的预算是四千元。负责人是陈晓峰。","tags":"预算, #定版","keys":["青岚计划"],"score":88.6,"layer":"L9"}"#.into());
        assert!(is_ok(&v), "{v:?}");
        let node = v.get("node").unwrap();
        assert_eq!(
            node.get("tags").unwrap().as_str().unwrap(),
            "[\"预算\",\"定版\"]"
        );
        assert_eq!(
            node.get("sem_keys").unwrap().as_str().unwrap(),
            "[\"青岚计划\"]"
        );
        assert_eq!(node.get("score"), Some(&Json::Num("89".into())));
        assert_eq!(
            node.get("layer").unwrap().as_str().unwrap(),
            "L1",
            "非法 layer 不改"
        );
        let mk = v.get("mistake").unwrap();
        assert!(mk
            .get("wrong")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("三千五百"));
        assert!(mk
            .get("correct")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("四千"));
        assert_eq!(mk.get("source").unwrap().as_str().unwrap(), "手动修改");
        // 纯补充不记错
        let v = call(r#""op":"nodes.patch","id":"n1","body":{"body":"青岚计划的预算是四千元。负责人是陈晓峰。补充一句新的安排说明。"}"#.into());
        assert_eq!(v.get("mistake"), Some(&Json::Null));
        // 节点不存在 404
        let v = call(r#""op":"nodes.patch","id":"nope","body":{"title":"x"}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("404".into())));
        assert!(v
            .get("hint")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("节点不存在"));

        // 记错本：list 带 sessionTitle（会话表标题）、q 过滤、create 去重、delete
        let v = call(r#""op":"mistakes.list","sessionId":"s1""#.into());
        assert_eq!(v.get("total"), Some(&Json::Num("1".into())));
        let m0 = &v.get("mistakes").unwrap().as_arr().unwrap()[0];
        assert_eq!(
            m0.get("sessionTitle").unwrap().as_str().unwrap(),
            "青岚计划定版"
        );
        let v = call(r#""op":"mistakes.list","q":"三千五百""#.into());
        assert_eq!(v.get("total"), Some(&Json::Num("1".into())));
        let v = call(r#""op":"mistakes.create","body":{"nodeId":"n1","wrong":"负责人是李四","correct":"负责人是陈晓峰"}"#.into());
        assert!(is_ok(&v), "{v:?}");
        let mk_id = v
            .get("mistake")
            .unwrap()
            .get("id")
            .unwrap()
            .as_str()
            .unwrap()
            .to_string();
        let v = call(r#""op":"mistakes.create","body":{"nodeId":"n1","wrong":"负责人是李四","correct":"负责人是陈晓峰"}"#.into());
        assert_eq!(v.get("duplicate"), Some(&Json::Bool(true)));
        let v = call(r#""op":"mistakes.create","body":{"wrong":"","correct":"x"}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        let v = call(format!(r#""op":"mistakes.delete","id":"{mk_id}""#));
        assert_eq!(v.get("deleted"), Some(&Json::Num("1".into())));

        // 删节点：子节点 parent 置空；删会话级联
        let v = call(r#""op":"nodes.delete","id":"n1""#.into());
        assert_eq!(v.get("deleted"), Some(&Json::Num("1".into())));
        let v = call(r#""op":"nodes.list","sessionId":"s1""#.into());
        let left = v.get("nodes").unwrap().as_arr().unwrap();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].get("parent"), Some(&Json::Null));
        assert!(is_ok(&call(r#""op":"sessions.delete","id":"s1""#.into())));
        let v = call(r#""op":"messages.list","sessionId":"s1""#.into());
        assert_eq!(v.get("messages").unwrap().as_arr().unwrap().len(), 0);
        let v = call(r#""op":"nodes.list","sessionId":"s1""#.into());
        assert_eq!(v.get("nodes").unwrap().as_arr().unwrap().len(), 0);

        // 缺 dbPath 明确报错不崩
        assert!(!is_ok(&req(r#"{"op":"sessions.list"}"#)));
    }

    #[test]
    fn data_routes_providers_plugins_state_rebalance() {
        let _guard = DATA_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let root = TempDir::new("data-routes2");
        let db = root.0.join("memchain.db");
        let mut db_json = String::new();
        write_json_string(&db.to_string_lossy(), &mut db_json);
        let call = |body: String| -> Json {
            Parser::parse(&handle_line(&format!(r#"{{"dbPath":{db_json},{body}}}"#))).unwrap()
        };

        // 提供商：缺 id 400、upsert 尾号/旧地址保留、list 不带 updated、delete
        let v = call(r#""op":"providers.upsert","body":{}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        assert!(is_ok(&call(r#""op":"providers.upsert","body":{"id":"deepseek","name":"DeepSeek","baseUrl":"https://api.deepseek.com/v1","models":["deepseek-chat"],"apiKey":"sk-test-wxyz","custom":false}"#.into())));
        // 伪造 keyTail 不认：尾号只能由真密钥算或保留旧值
        assert!(is_ok(&call(r#""op":"providers.upsert","body":{"id":"deepseek","keyTail":"…evil"}"#.into())));
        // 再存不带 baseUrl：旧值保留，models 覆盖
        assert!(is_ok(&call(r#""op":"providers.upsert","body":{"id":"deepseek","models":["deepseek-chat","deepseek-reasoner"]}"#.into())));
        let v = call(r#""op":"providers.list""#.into());
        let rows = v.get("providers").unwrap().as_arr().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].get("base_url").unwrap().as_str().unwrap(),
            "https://api.deepseek.com/v1"
        );
        assert_eq!(rows[0].get("key_tail").unwrap().as_str().unwrap(), "…wxyz");
        assert_eq!(rows[0].get("custom"), Some(&Json::Num("0".into())));
        assert!(
            rows[0].get("updated").is_none(),
            "providers 行不带 updated（原契约）"
        );
        assert!(is_ok(&call(
            r#""op":"providers.delete","id":"deepseek""#.into()
        )));
        let v = call(r#""op":"providers.list""#.into());
        assert_eq!(v.get("providers").unwrap().as_arr().unwrap().len(), 0);

        // 插件：无 bundle 且不 allowPlain 拒绝、allowPlain 入库、list/delete
        let v = call(r#""op":"plugins.create","body":{"name":"plain","manifest":{"name":"plain","version":"1.0"}}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        assert!(v
            .get("hint")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("dsh.bundle"));
        let v = call(r#""op":"plugins.create","body":{"name":"plain","allowPlain":true,"manifest":{"name":"plain","version":"1.0"}}"#.into());
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("name").unwrap().as_str().unwrap(), "plain");
        let v = call(r#""op":"plugins.create","body":{"manifest":{"name":"dshp","version":"2.0","dsh":{"bundle":"index.js"}}}"#.into());
        assert!(is_ok(&v), "{v:?}");
        let v = call(r#""op":"plugins.list""#.into());
        let rows = v.get("plugins").unwrap().as_arr().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].get("enabled"), Some(&Json::Num("1".into())));
        assert!(
            rows[0].get("manifest").is_none(),
            "plugins 行不带 manifest（原契约）"
        );
        assert!(is_ok(&call(
            r#""op":"plugins.delete","name":"plain""#.into()
        )));

        // 状态镜像：put 拆表（会话/消息/节点）+ get 原样读回
        let v = call(r#""op":"state.get""#.into());
        assert_eq!(v.get("state"), Some(&Json::Null));
        let v = call(r#""op":"state.put","body":{}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        let v = call(r#""op":"state.put","body":{"state":{"sessions":[
          {"id":"st1","title":"镜像会话","created":5000,"updated":6000,"pinned":true,
           "messages":[{"role":"user","text":"第一句"},{"role":"assistant","text":"第二句"}],
           "nodes":[{"id":"sn1","title":"节点","body":"镜像节点正文内容足够长","tags":"甲,乙","keys":["丙"],"score":70,"layer":"L2","created":5500}]}
        ],"shareGroups":[]}}"#.into());
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("sessions"), Some(&Json::Num("1".into())));
        let v = call(r#""op":"sessions.list""#.into());
        let rows = v.get("sessions").unwrap().as_arr().unwrap();
        assert_eq!(rows[0].get("title").unwrap().as_str().unwrap(), "镜像会话");
        assert_eq!(rows[0].get("pinned"), Some(&Json::Num("1".into())));
        let v = call(r#""op":"messages.list","sessionId":"st1""#.into());
        let msgs = v.get("messages").unwrap().as_arr().unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].get("created"), Some(&Json::Num("5000".into())));
        assert_eq!(msgs[1].get("created"), Some(&Json::Num("5001".into())));
        let v = call(r#""op":"nodes.list","sessionId":"st1""#.into());
        let node = &v.get("nodes").unwrap().as_arr().unwrap()[0];
        assert_eq!(
            node.get("tags").unwrap().as_str().unwrap(),
            "[\"甲\",\"乙\"]"
        );
        assert_eq!(node.get("sem_keys").unwrap().as_str().unwrap(), "[\"丙\"]");
        assert_eq!(node.get("kind").unwrap().as_str().unwrap(), "RAG 语义点");
        let v = call(r#""op":"state.get""#.into());
        assert_eq!(
            v.get("state")
                .unwrap()
                .get("sessions")
                .unwrap()
                .as_arr()
                .unwrap()
                .len(),
            1
        );

        // SLC 回收：预算压到极小，三相位依次降级、TAG L3 不回收
        {
            let store = Store::open(&db).unwrap();
            for (id, kind, layer, created) in [
                ("r1", "RAG 语义点", "L1", 100),
                ("t1", "TAG 关键点", "L1", 200),
                ("t2", "TAG 关键点", "L2", 300),
                ("t3", "TAG 突破点", "L3", 400),
            ] {
                store
                    .insert_node(&StoreNode {
                        id: id.into(),
                        session_id: "st1".into(),
                        title: id.into(),
                        body: "这是一段足够长的记忆正文用来估算形态占用".into(),
                        kind: kind.into(),
                        tags: "[]".into(),
                        sem_keys: "[]".into(),
                        score: 50,
                        layer: layer.into(),
                        parent: None,
                        created,
                    })
                    .unwrap();
            }
        }
        let v = call(r#""op":"memory.rebalance","body":{"budgetTokens":1}"#.into());
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("total"), Some(&Json::Num("5".into())));
        let moved = v.get("moved").unwrap();
        assert_eq!(
            moved.get("ragCleared"),
            Some(&Json::Num("2".into())),
            "sn1(L2 RAG)+r1 先清"
        );
        assert_eq!(moved.get("toL2"), Some(&Json::Num("1".into())));
        assert_eq!(moved.get("toL3"), Some(&Json::Num("3".into())));
        assert_eq!(
            v.get("satisfied"),
            Some(&Json::Bool(false)),
            "预算 1 达不到如实报"
        );
        let v = call(r#""op":"nodes.list","sessionId":"st1""#.into());
        let layer_of = |id: &str| {
            v.get("nodes")
                .unwrap()
                .as_arr()
                .unwrap()
                .iter()
                .find(|n| n.get("id").unwrap().as_str() == Some(id))
                .unwrap()
                .get("layer")
                .unwrap()
                .as_str()
                .unwrap()
                .to_string()
        };
        assert_eq!(layer_of("r1"), "L3");
        assert_eq!(layer_of("t1"), "L2");
        assert_eq!(layer_of("t2"), "L3");
        assert_eq!(layer_of("t3"), "L3");
        // 预算充足时不动
        let v = call(r#""op":"memory.rebalance","body":{}"#.into());
        assert_eq!(v.get("satisfied"), Some(&Json::Bool(true)));
        assert_eq!(v.get("actions").unwrap().as_arr().unwrap().len(), 0);
    }

    #[test]
    fn data_routes_auth_team_share_tasks_mcp() {
        let _guard = DATA_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let root = TempDir::new("data-routes3");
        let db = root.0.join("memchain.db");
        let mut db_json = String::new();
        write_json_string(&db.to_string_lossy(), &mut db_json);
        let call = |body: String| -> Json {
            Parser::parse(&handle_line(&format!(r#"{{"dbPath":{db_json},{body}}}"#))).unwrap()
        };
        let is_token = |v: &Json| {
            let t = v.get("token").unwrap().as_str().unwrap();
            t.len() == 48
                && t.bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        };

        // health ops 清单含新 op
        let v = req(r#"{"op":"health"}"#);
        let ops: Vec<&str> = v
            .get("ops")
            .unwrap()
            .as_arr()
            .unwrap()
            .iter()
            .map(|o| o.as_str().unwrap())
            .collect();
        for op in [
            "auth.code.issue",
            "auth.code.verify",
            "auth.register",
            "auth.login",
            "team.create",
            "team.join",
            "team.push",
            "team.pull",
            "share.organize",
            "share.groups",
            "tasks.get",
            "tasks.put",
            "mcp.servers.get",
            "mcp.servers.put",
        ] {
            assert!(ops.contains(&op), "health ops 缺 {op}");
        }

        // 验证码：坏邮箱 400/bad_email、未配发信 503、发码形态、冷却 429
        let v = call(r#""op":"auth.code.issue","body":{"email":"not-an-email"}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        assert_eq!(v.get("reason").unwrap().as_str().unwrap(), "bad_email");
        let v = call(
            r#""op":"auth.code.issue","body":{"email":"a@example.com","mailConfigured":false}"#
                .into(),
        );
        assert_eq!(v.get("status"), Some(&Json::Num("503".into())));
        assert_eq!(
            v.get("reason").unwrap().as_str().unwrap(),
            "mail_not_configured"
        );
        let v = call(r#""op":"auth.code.issue","body":{"email":"A@Example.com"}"#.into());
        assert!(is_ok(&v), "{v:?}");
        let code = v.get("code").unwrap().as_str().unwrap().to_string();
        assert_eq!(code.len(), 6);
        assert!(code.bytes().all(|c| c.is_ascii_digit()));
        assert_eq!(v.get("email").unwrap().as_str().unwrap(), "a@example.com");
        assert_eq!(v.get("expiresIn"), Some(&Json::Num("300".into())));
        assert_eq!(v.get("cooldown"), Some(&Json::Num("60".into())));
        let v = call(r#""op":"auth.code.issue","body":{"email":"a@example.com"}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("429".into())));
        assert_eq!(v.get("reason").unwrap().as_str().unwrap(), "code_cooldown");
        // 验码：空码 code_required、错码 code_wrong、对码一次性
        let v =
            call(r#""op":"auth.code.verify","body":{"email":"a@example.com","code":""}"#.into());
        assert_eq!(v.get("reason").unwrap().as_str().unwrap(), "code_required");
        let v = call(
            r#""op":"auth.code.verify","body":{"email":"a@example.com","code":"000000"}"#.into(),
        );
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        assert_eq!(v.get("reason").unwrap().as_str().unwrap(), "code_wrong");
        let v = call(format!(
            r#""op":"auth.code.verify","body":{{"email":"a@example.com","code":"{code}"}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        let v = call(format!(
            r#""op":"auth.code.verify","body":{{"email":"a@example.com","code":"{code}"}}"#
        ));
        assert_eq!(v.get("reason").unwrap().as_str().unwrap(), "code_missing");
        // 发信失败回滚：revoke 后码作废且可立即重发（无冷却残留）
        let v = call(r#""op":"auth.code.issue","body":{"email":"b@example.com"}"#.into());
        let code_b = v.get("code").unwrap().as_str().unwrap().to_string();
        assert!(is_ok(&call(
            r#""op":"auth.code.revoke","body":{"email":"b@example.com"}"#.into()
        )));
        let v = call(format!(
            r#""op":"auth.code.verify","body":{{"email":"b@example.com","code":"{code_b}"}}"#
        ));
        assert_eq!(v.get("reason").unwrap().as_str().unwrap(), "code_missing");
        assert!(is_ok(&call(
            r#""op":"auth.code.issue","body":{"email":"b@example.com"}"#.into()
        )));

        // 注册：短密码 400、错码 400、成功落库 scrypt、重复注册 409
        let v = call(
            r#""op":"auth.register","body":{"email":"c@example.com","password":"123","code":"123456"}"#
                .into(),
        );
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        assert!(v
            .get("hint")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("至少 6 位"));
        let v = call(r#""op":"auth.code.issue","body":{"email":"c@example.com"}"#.into());
        let code_c = v.get("code").unwrap().as_str().unwrap().to_string();
        let v = call(
            r#""op":"auth.register","body":{"email":"c@example.com","password":"secret1","code":"000000"}"#
                .into(),
        );
        assert_eq!(v.get("reason").unwrap().as_str().unwrap(), "code_wrong");
        let v = call(format!(
            r#""op":"auth.register","body":{{"email":"C@Example.com","password":"secret1","code":"{code_c}"}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("email").unwrap().as_str().unwrap(), "c@example.com");
        assert_eq!(v.get("codeVerified"), Some(&Json::Bool(true)));
        assert!(is_token(&v));
        let reg_token = v.get("token").unwrap().as_str().unwrap().to_string();
        {
            let store = Store::open(&db).unwrap();
            let acc = store.get_account("c@example.com").unwrap().unwrap();
            assert_eq!(acc.pass_hash.len(), 64);
            assert_eq!(acc.salt.len(), 16);
            assert_eq!(
                memchain_account::hash_password("secret1", &acc.salt),
                acc.pass_hash,
                "落库哈希须与 sidecar scrypt 口径一致"
            );
        }
        let v = call(
            r#""op":"auth.register","body":{"email":"c@example.com","password":"secret1","code":"123456"}"#
                .into(),
        );
        assert_eq!(v.get("status"), Some(&Json::Num("409".into())));
        // 未配发信注册 503 且不消费验证码：配好后同码仍可注册
        let v = call(r#""op":"auth.code.issue","body":{"email":"d@example.com"}"#.into());
        let code_d = v.get("code").unwrap().as_str().unwrap().to_string();
        let v = call(format!(
            r#""op":"auth.register","body":{{"email":"d@example.com","password":"secret2","code":"{code_d}","mailConfigured":false}}"#
        ));
        assert_eq!(v.get("status"), Some(&Json::Num("503".into())));
        let v = call(format!(
            r#""op":"auth.register","body":{{"email":"d@example.com","password":"secret2","code":"{code_d}"}}"#
        ));
        assert!(is_ok(&v), "503 不应消费验证码：{v:?}");

        // 登录：未注册 404、错密 401、成功发新 token
        let v = call(
            r#""op":"auth.login","body":{"email":"nobody@example.com","password":"secret1"}"#
                .into(),
        );
        assert_eq!(v.get("status"), Some(&Json::Num("404".into())));
        let v = call(
            r#""op":"auth.login","body":{"email":"c@example.com","password":"wrong-pass"}"#.into(),
        );
        assert_eq!(v.get("status"), Some(&Json::Num("401".into())));
        let v = call(
            r#""op":"auth.login","body":{"email":"c@example.com","password":"secret1"}"#.into(),
        );
        assert!(is_ok(&v), "{v:?}");
        assert!(is_token(&v));
        assert_ne!(v.get("token").unwrap().as_str().unwrap(), reg_token);

        // 团队：建房落 kv、加入/推送/拉取口径、错码 404 文案区分
        let v = call(r#""op":"team.create","body":{}"#.into());
        assert!(is_ok(&v), "{v:?}");
        let room_code = v.get("code").unwrap().as_str().unwrap().to_string();
        assert_eq!(room_code.len(), 6);
        assert!(v.get("hint").unwrap().as_str().unwrap().contains("房间码"));
        {
            let store = Store::open(&db).unwrap();
            let kv = store.kv_get("team-room").unwrap().unwrap();
            let parsed = Parser::parse(&kv).unwrap();
            assert_eq!(parsed.get("code").unwrap().as_str().unwrap(), room_code);
            assert_eq!(parsed.get("role").unwrap().as_str().unwrap(), "captain");
        }
        let v = call(r#""op":"team.join","body":{"code":"000000","memberId":"m1"}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("404".into())));
        assert!(v
            .get("hint")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("邀请码不对"));
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{room_code}","memberId":"m1"}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("seq"), Some(&Json::Num("1".into())));
        assert_eq!(v.get("members").unwrap().as_arr().unwrap().len(), 1);
        let m1_token = v.get("memberToken").unwrap().as_str().unwrap().to_string();
        assert!(!m1_token.is_empty(), "新成员 join 签发令牌");
        // 成员冒充队长标识加入被拒（名单不出现第二个队长）
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{room_code}","memberId":"captain"}}"#
        ));
        assert_eq!(v.get("status"), Some(&Json::Num("403".into())), "{v:?}");
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{room_code}"}}"#
        ));
        assert!(v
            .get("memberId")
            .unwrap()
            .as_str()
            .unwrap()
            .starts_with("s-"));
        assert_eq!(v.get("members").unwrap().as_arr().unwrap().len(), 2);
        assert_eq!(v.get("seq"), Some(&Json::Num("2".into())));
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"{room_code}","type":"message","memberId":"m1","payload":{{"text":"你好"}}}}"#
        ));
        assert_eq!(v.get("seq"), Some(&Json::Num("3".into())));
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"{room_code}"}}"#
        ));
        assert_eq!(v.get("seq"), Some(&Json::Num("4".into())));
        let v = call(r#""op":"team.push","body":{"code":"000000"}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("404".into())));
        assert_eq!(v.get("hint").unwrap().as_str().unwrap(), "房间不存在");
        // pull：since 增量、事件键缺席口径、state 镜像、NaN since
        let v = call(format!(
            r#""op":"team.pull","body":{{"code":"{room_code}","since":2}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("seq"), Some(&Json::Num("4".into())));
        assert_eq!(v.get("state"), Some(&Json::Null));
        let events = v.get("events").unwrap().as_arr().unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].get("type").unwrap().as_str().unwrap(), "message");
        assert_eq!(events[0].get("memberId").unwrap().as_str().unwrap(), "m1");
        assert_eq!(
            events[0]
                .get("payload")
                .unwrap()
                .get("text")
                .unwrap()
                .as_str()
                .unwrap(),
            "你好"
        );
        assert_eq!(events[1].get("type").unwrap().as_str().unwrap(), "message");
        assert!(events[1].get("memberId").is_none(), "未带 memberId 不出键");
        assert!(events[1].get("payload").is_none(), "未带 payload 不出键");
        assert!(is_ok(&call(
            r#""op":"state.put","body":{"state":{"sessions":[]}}"#.into()
        )));
        let v = call(format!(
            r#""op":"team.pull","code":"{room_code}","since":"abc""#
        ));
        assert!(is_ok(&v), "顶层 code/since 亦认：{v:?}");
        assert_eq!(v.get("events").unwrap().as_arr().unwrap().len(), 0);
        assert!(v.get("state").unwrap().get("sessions").is_some());
        let v = call(r#""op":"team.pull","body":{"code":"000000"}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("404".into())));

        // 成员令牌：无令牌冒充 m1 重连拒、带对令牌重连可、
        // 远程 pull/push 无令牌拒、带令牌可；踢后同 id 重入拒
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{room_code}","memberId":"m1"}}"#
        ));
        assert_eq!(v.get("status"), Some(&Json::Num("403".into())), "冒充重连拒：{v:?}");
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{room_code}","memberId":"m1","memberToken":"{m1_token}"}}"#
        ));
        assert!(is_ok(&v), "带令牌重连：{v:?}");
        let v = call(format!(
            r#""op":"team.pull","body":{{"code":"{room_code}","since":0,"teamRemote":true,"memberId":"m1"}}"#
        ));
        assert_eq!(v.get("status"), Some(&Json::Num("403".into())), "远程无令牌 pull 拒");
        let v = call(format!(
            r#""op":"team.pull","body":{{"code":"{room_code}","since":0,"teamRemote":true,"memberId":"m1","memberToken":"{m1_token}"}}"#
        ));
        assert!(is_ok(&v), "远程带令牌 pull：{v:?}");
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"{room_code}","type":"chat","memberId":"m1","teamRemote":true,"payload":{{"text":"冒充"}}}}"#
        ));
        assert_eq!(v.get("status"), Some(&Json::Num("403".into())), "远程无令牌 push 拒");
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"{room_code}","type":"kick","memberId":"captain","payload":{{"memberId":"m1"}}}}"#
        ));
        assert!(is_ok(&v), "队长踢人：{v:?}");
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{room_code}","memberId":"m1","memberToken":"{m1_token}"}}"#
        ));
        assert_eq!(v.get("status"), Some(&Json::Num("403".into())), "被踢后不得重入");

        // 共享域：提炼+跨对话去重+组落 kv、少于 2 个 400、删组
        assert!(is_ok(&call(
            r#""op":"sessions.create","body":{"id":"sh1","title":"青岚会话"}"#.into()
        )));
        assert!(is_ok(&call(
            r#""op":"sessions.create","body":{"id":"sh2","title":"雾桥会话"}"#.into()
        )));
        let shared_text = "青岚计划的预算是三千五百元，负责人是陈晓峰，下周三联调。";
        for sid in ["sh1", "sh2"] {
            assert!(is_ok(&call(format!(
                r#""op":"messages.post","sessionId":"{sid}","body":{{"role":"user","text":"{shared_text}"}}"#
            ))));
        }
        assert!(is_ok(&call(
            r#""op":"messages.post","sessionId":"sh2","body":{"role":"user","text":"雾桥方案的地点在报告厅，截止日期是下周五。"}"#
                .into()
        )));
        let v = call(r#""op":"share.organize","body":{"sessionIds":["sh1"],"name":"x"}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        let v = call(
            r#""op":"share.organize","body":{"sessionIds":["sh1","sh2","sh1","nope"],"name":"测试共享域"}"#
                .into(),
        );
        assert!(is_ok(&v), "{v:?}");
        let group = v.get("group").unwrap().clone();
        assert_eq!(group.get("name").unwrap().as_str().unwrap(), "测试共享域");
        assert_eq!(group.get("members").unwrap().as_arr().unwrap().len(), 2);
        assert!(
            v.get("extracted").unwrap().as_f64().unwrap() >= 2.0,
            "应提炼出节点：{v:?}"
        );
        assert!(
            v.get("deduped").unwrap().as_f64().unwrap() >= 1.0,
            "相同正文跨对话去重：{v:?}"
        );
        let shared = v.get("sharedNodes").unwrap().as_arr().unwrap();
        assert!(shared
            .iter()
            .any(|n| n.get("sourceTitle").unwrap().as_str() == Some("青岚会话")));
        let group_id = group.get("id").unwrap().as_str().unwrap().to_string();
        let v = call(r#""op":"share.groups""#.into());
        assert_eq!(v.get("groups").unwrap().as_arr().unwrap().len(), 1);
        assert!(is_ok(&call(format!(
            r#""op":"share.delete","id":"{group_id}""#
        ))));
        let v = call(r#""op":"share.groups""#.into());
        assert_eq!(v.get("groups").unwrap().as_arr().unwrap().len(), 0);

        // 任务：空读、缺数组 400、归一化（滤空标题/enabled/createdAt）
        let v = call(r#""op":"tasks.get""#.into());
        assert_eq!(v.get("tasks").unwrap().as_arr().unwrap().len(), 0);
        let v = call(r#""op":"tasks.put","body":{}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        let v = call(
            r#""op":"tasks.put","body":{"tasks":[{"title":"每日复盘","rule":"每天21点","enabled":false,"createdAt":123},{"title":""},{"id":"t2","title":"周报","createdAt":"abc"}]}"#
                .into(),
        );
        assert!(is_ok(&v), "{v:?}");
        let tasks = v.get("tasks").unwrap().as_arr().unwrap();
        assert_eq!(tasks.len(), 2);
        assert!(tasks[0]
            .get("id")
            .unwrap()
            .as_str()
            .unwrap()
            .starts_with("task-"));
        assert_eq!(tasks[0].get("enabled"), Some(&Json::Bool(false)));
        assert_eq!(tasks[0].get("createdAt"), Some(&Json::Num("123".into())));
        assert_eq!(tasks[1].get("id").unwrap().as_str().unwrap(), "t2");
        assert_eq!(tasks[1].get("enabled"), Some(&Json::Bool(true)));
        assert!(tasks[1].get("createdAt").unwrap().as_f64().unwrap() > 0.0);
        let v = call(r#""op":"tasks.get""#.into());
        assert_eq!(v.get("tasks").unwrap().as_arr().unwrap().len(), 2);

        // MCP：缺数组 400、put 原样落 kv、get env 脱敏
        let v = call(r#""op":"mcp.servers.get""#.into());
        assert_eq!(v.get("servers").unwrap().as_arr().unwrap().len(), 0);
        let v = call(r#""op":"mcp.servers.put","body":{}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        let v = call(
            r#""op":"mcp.servers.put","body":{"servers":[{"name":"fs","command":"npx","env":{"API_KEY":"secret-ab","EMPTY":""}}]}"#
                .into(),
        );
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("count"), Some(&Json::Num("1".into())));
        let v = call(r#""op":"mcp.servers.get""#.into());
        let sv = &v.get("servers").unwrap().as_arr().unwrap()[0];
        assert_eq!(sv.get("name").unwrap().as_str().unwrap(), "fs");
        assert_eq!(
            sv.get("env")
                .unwrap()
                .get("API_KEY")
                .unwrap()
                .as_str()
                .unwrap(),
            "••••ab"
        );
        assert_eq!(
            sv.get("env")
                .unwrap()
                .get("EMPTY")
                .unwrap()
                .as_str()
                .unwrap(),
            ""
        );
        {
            let store = Store::open(&db).unwrap();
            let raw = store.kv_get("mcp-servers").unwrap().unwrap();
            assert!(raw.contains("secret-ab"), "put 原样落 kv（原路由口径）");
        }
    }
    // ---------- chat/multi/voice/mail op（回环 mock 上游） ----------

    /// 多请求回环 HTTP mock：responder(请求文本) -> (状态, content-type, 正文)。
    /// 返回 (base_url, 记录全部请求文本的句柄)；accept 循环在句柄被
    /// join 前持续服务，测试末尾用 shutdown 哨兵请求收尾不便——
    /// 改为预定请求数 n，服务满 n 个即退出。
    fn mock_http(
        n: usize,
        responder: impl Fn(&str) -> (u16, &'static str, String) + Send + 'static,
    ) -> (String, std::thread::JoinHandle<Vec<String>>) {
        use std::io::{BufRead, BufReader, Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for _ in 0..n {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request = String::new();
                let mut len = 0usize;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some(v) = line.to_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap_or(0);
                    }
                    request.push_str(&line);
                }
                if len > 0 {
                    let mut buf = vec![0u8; len];
                    reader.read_exact(&mut buf).unwrap();
                    request.push_str(&String::from_utf8_lossy(&buf));
                }
                let (status, ct, body) = responder(&request);
                seen.push(request);
                let resp = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: {ct}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(resp.as_bytes()).unwrap();
            }
            seen
        });
        (base, handle)
    }

    fn req_lines(s: &str) -> Vec<Json> {
        handle_line(s)
            .lines()
            .map(|l| Parser::parse(l).unwrap())
            .collect()
    }

    #[test]
    fn chat_complete_aggregate_validation_and_key_not_echoed() {
        let (base, handle) = mock_http(1, |_| {
            (
                200,
                "application/json",
                r#"{"model":"m1","choices":[{"message":{"content":"你好忆链"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}"#
                    .to_string(),
            )
        });
        let line = format!(
            r#"{{"op":"chat.complete","id":"c1","providerId":"custom","model":"m1","baseUrl":"{base}","apiKey":"sk-secret-1","messages":[{{"role":"user","content":"hi"}}]}}"#
        );
        let out = handle_line(&line);
        assert!(!out.contains("sk-secret-1"), "密钥不回显：{out}");
        assert_eq!(out.lines().count(), 1, "非流式一行响应");
        let v = Parser::parse(&out).unwrap();
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("text").unwrap().as_str().unwrap(), "你好忆链");
        assert_eq!(v.get("id").unwrap().as_str().unwrap(), "c1");
        assert_eq!(
            v.get("usage").unwrap().get("total_tokens"),
            Some(&Json::Num("5".into()))
        );
        let seen = handle.join().unwrap();
        assert!(
            seen[0].contains("authorization: Bearer sk-secret-1"),
            "{}",
            seen[0]
        );
        assert!(seen[0].contains("\"stream\":false"), "{}", seen[0]);

        // 校验口径与 sidecar /api/chat 一致
        let v = req(r#"{"op":"chat.complete","messages":[{"role":"user","content":"hi"}]}"#);
        assert!(!is_ok(&v));
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        assert!(v
            .get("hint")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("还没选模型"));
        let v = req(r#"{"op":"chat.complete","slot":"custom / m1","messages":[]}"#);
        assert!(v
            .get("hint")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("消息不能为空"));
        // 传了 providers 目录但命中不了 → 未配置
        let v = req(
            r#"{"op":"chat.complete","providerId":"ghost","model":"m","providers":[],"messages":[{"role":"user","content":"hi"}]}"#,
        );
        assert!(v.get("hint").unwrap().as_str().unwrap().contains("未配置"));
    }

    #[test]
    fn chat_complete_stream_delta_events_then_done() {
        let sse = concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"忆\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"链\"},\"finish_reason\":\"stop\"}],\"usage\":{\"total_tokens\":7}}\n\n",
            "data: [DONE]\n\n",
        );
        let (base, handle) = mock_http(1, move |_| (200, "text/event-stream", sse.to_string()));
        let lines = req_lines(&format!(
            r#"{{"op":"chat.complete","id":9,"stream":true,"slot":"custom / m1","baseUrl":"{base}","messages":[{{"role":"user","content":"hi"}}]}}"#
        ));
        assert_eq!(lines.len(), 3, "2 条 delta + 1 条 done：{lines:?}");
        assert_eq!(lines[0].get("event").unwrap().as_str().unwrap(), "delta");
        assert_eq!(lines[0].get("seq"), Some(&Json::Num("1".into())));
        assert_eq!(lines[0].get("content").unwrap().as_str().unwrap(), "忆");
        assert_eq!(lines[1].get("content").unwrap().as_str().unwrap(), "链");
        let done = &lines[2];
        assert_eq!(done.get("event").unwrap().as_str().unwrap(), "done");
        assert_eq!(done.get("text").unwrap().as_str().unwrap(), "忆链");
        assert_eq!(done.get("id"), Some(&Json::Num("9".into())));
        let seen = handle.join().unwrap();
        assert!(seen[0].contains("\"stream\":true"), "{}", seen[0]);

        // 流式上游报错：单行终局 error（无 delta 先行）
        let (base, _h) = mock_http(1, |_| {
            (
                401,
                "application/json",
                r#"{"error":{"message":"bad key"}}"#.to_string(),
            )
        });
        let lines = req_lines(&format!(
            r#"{{"op":"chat.complete","stream":true,"slot":"custom / m1","baseUrl":"{base}","apiKey":"k","messages":[{{"role":"user","content":"hi"}}]}}"#
        ));
        assert_eq!(lines.len(), 1);
        assert!(!is_ok(&lines[0]));
        assert_eq!(lines[0].get("event").unwrap().as_str().unwrap(), "error");
        assert_eq!(lines[0].get("status"), Some(&Json::Num("502".into())));
    }

    #[test]
    fn multi_run_discuss_stream_steps_and_single() {
        // 商讨时长 0：首轮后到时停，副1/副2/主裁决 3 次调用，providers 目录注入密钥
        let (base, handle) = mock_http(3, |request| {
            let reply = if request.contains("提出方案") {
                "方案甲"
            } else if request.contains("挑刺反驳") {
                "漏洞乙"
            } else {
                "裁决丙"
            };
            (
                200,
                "application/json",
                format!(r#"{{"choices":[{{"message":{{"content":"{reply}"}}}}]}}"#),
            )
        });
        let lines = req_lines(&format!(
            r#"{{"op":"multi.run","stream":true,"mode":"discuss","durationSecs":0,"task":"做方案","slots":["custom / m0","custom / m1","custom / m2"],"providers":[{{"id":"custom","baseUrl":"{base}","apiKey":"sk-multi"}}]}}"#
        ));
        assert_eq!(lines.len(), 3, "2 条 step + done：{lines:?}");
        // 副智能体并行执行，step 到达顺序不确定：按集合断言
        assert_eq!(lines[0].get("event").unwrap().as_str().unwrap(), "step");
        assert_eq!(lines[1].get("event").unwrap().as_str().unwrap(), "step");
        let mut agents: Vec<&str> = lines[..2]
            .iter()
            .map(|l| l.get("agent").unwrap().as_str().unwrap())
            .collect();
        agents.sort();
        assert_eq!(agents, vec!["副智能体 1", "副智能体 2"]);
        let mut texts: Vec<&str> = lines[..2]
            .iter()
            .map(|l| l.get("text").unwrap().as_str().unwrap())
            .collect();
        texts.sort();
        assert_eq!(texts, vec!["方案甲", "漏洞乙"]);
        let done = &lines[2];
        assert_eq!(done.get("mode").unwrap().as_str().unwrap(), "discuss");
        assert_eq!(done.get("final").unwrap().as_str().unwrap(), "裁决丙");
        assert_eq!(done.get("steps").unwrap().as_arr().unwrap().len(), 2);
        assert!(!format!("{lines:?}").contains("sk-multi"), "密钥不回显");
        handle.join().unwrap();

        // 单智能体非流式：steps 空、final 有值（sidecar 口径）
        let (base, _h) = mock_http(1, |_| {
            (
                200,
                "application/json",
                r#"{"choices":[{"message":{"content":"直接完成"}}]}"#.to_string(),
            )
        });
        let v = req(&format!(
            r#"{{"op":"multi.run","task":"t","slots":["custom / m0"],"baseUrl":"{base}"}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("mode").unwrap().as_str().unwrap(), "single");
        assert_eq!(v.get("final").unwrap().as_str().unwrap(), "直接完成");
        assert_eq!(v.get("steps").unwrap().as_arr().unwrap().len(), 0);

        // 校验：主槽位缺失/任务空 → 400
        let v = req(r#"{"op":"multi.run","task":"t","slots":[null,"b / m2"]}"#);
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        assert!(v
            .get("hint")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("主智能体还没选模型"));
        let v = req(r#"{"op":"multi.run","task":"","slots":["a / m1"]}"#);
        assert!(v
            .get("hint")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("任务不能为空"));
    }

    #[test]
    fn voice_transcribe_op_correction_and_errors() {
        let (base, handle) = mock_http(1, |_| {
            (
                200,
                "application/json",
                r#"{"text":"记忆链的记错版"}"#.to_string(),
            )
        });
        let audio = memchain_model::b64::encode(b"fake-audio-bytes");
        let v = req(&format!(
            r#"{{"op":"voice.transcribe","providerId":"custom","baseUrl":"{base}","models":["whisper-1"],"audioBase64":"{audio}","mime":"audio/webm","context":"聊聊《链式记忆控制台》"}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("text").unwrap().as_str().unwrap(), "忆链的记错本");
        assert_eq!(
            v.get("rawText").unwrap().as_str().unwrap(),
            "记忆链的记错版"
        );
        assert_eq!(v.get("engine").unwrap().as_str().unwrap(), "provider-stt");
        assert_eq!(v.get("model").unwrap().as_str().unwrap(), "whisper-1");
        assert_eq!(v.get("fixes").unwrap().as_arr().unwrap().len(), 2);
        let seen = handle.join().unwrap();
        assert!(
            seen[0].starts_with("POST /v1/audio/transcriptions"),
            "{}",
            seen[0]
        );
        assert!(seen[0].contains("fake-audio-bytes"), "{}", seen[0]);

        // 无录音 / 无提供商 / 无转写模型
        let v = req(r#"{"op":"voice.transcribe","providerId":"custom"}"#);
        assert!(v
            .get("hint")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("没有录音数据"));
        let v = req(&format!(
            r#"{{"op":"voice.transcribe","audioBase64":"{audio}"}}"#
        ));
        assert_eq!(v.get("reason").unwrap().as_str().unwrap(), "no_provider");
        let v = req(&format!(
            r#"{{"op":"voice.transcribe","providerId":"deepseek","apiKey":"k","models":["deepseek-chat"],"audioBase64":"{audio}"}}"#
        ));
        assert_eq!(v.get("status"), Some(&Json::Num("422".into())));
        assert_eq!(
            v.get("reason").unwrap().as_str().unwrap(),
            "stt_unsupported"
        );
        assert!(
            v.get("hotwords").is_some(),
            "失败带 hotwords（sidecar 口径）"
        );
    }

    #[test]
    fn mail_send_op_plain_smtp_and_not_configured() {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut writer = stream;
            let mut seen: Vec<String> = Vec::new();
            writer.write_all(b"220 mock\r\n").unwrap();
            let replies = [
                "250 mock\r\n",
                "334 VXNlcm5hbWU6\r\n",
                "334 UGFzc3dvcmQ6\r\n",
                "235 ok\r\n",
                "250 ok\r\n",
                "250 ok\r\n",
                "354 go\r\n",
            ];
            for reply in replies {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                seen.push(line.trim().to_string());
                writer.write_all(reply.as_bytes()).unwrap();
            }
            // DATA 正文至单独一行 .
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                let t = line.trim_end_matches(['\r', '\n']).to_string();
                seen.push(t.clone());
                if t == "." {
                    break;
                }
            }
            writer.write_all(b"250 queued\r\n").unwrap();
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            seen.push(line.trim().to_string());
            writer.write_all(b"221 bye\r\n").unwrap();
            seen
        });
        let out = handle_line(&format!(
            r#"{{"op":"mail.send","host":"127.0.0.1","port":{port},"ssl":false,"user":"sender@qq.com","pass":"auth-code-xyz","to":"rcpt@example.com","subject":"忆链 MemChain 注册验证码","text":"你的验证码是 123456，5 分钟内有效。如非本人操作请忽略。"}}"#
        ));
        assert!(!out.contains("auth-code-xyz"), "授权码不回显：{out}");
        let v = Parser::parse(&out).unwrap();
        assert!(is_ok(&v), "{v:?}");
        let seen = server.join().unwrap();
        assert!(
            seen.iter().any(|l| l == "MAIL FROM:<sender@qq.com>"),
            "{seen:?}"
        );
        assert!(seen.iter().any(|l| l.contains("123456")), "{seen:?}");
        assert_eq!(seen.last().unwrap(), "QUIT");

        // 未配置 user/pass → 503 mail_not_configured（sidecar 口径）
        let v = req(r#"{"op":"mail.send","to":"a@b.com","subject":"s","text":"t"}"#);
        assert_eq!(v.get("status"), Some(&Json::Num("503".into())));
        assert_eq!(
            v.get("reason").unwrap().as_str().unwrap(),
            "mail_not_configured"
        );
    }

    #[test]
    fn multi_run_split_mode_via_op() {
        // 分方向：主拆解 → 两副并行 → 主汇总，共 4 次调用
        let (base, handle) = mock_http(4, |request| {
            let reply = if request.contains("拆成互不重叠") {
                "1. 方向甲\\n2. 方向乙"
            } else if request.contains("汇总各子方向") {
                "汇总结果"
            } else if request.contains("方向甲") {
                "甲完成"
            } else {
                "乙完成"
            };
            (
                200,
                "application/json",
                format!(r#"{{"choices":[{{"message":{{"content":"{reply}"}}}}]}}"#),
            )
        });
        let v = req(&format!(
            r#"{{"op":"multi.run","mode":"split","task":"大任务","slots":["custom / m0","custom / m1","custom / m2"],"baseUrl":"{base}"}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("mode").unwrap().as_str().unwrap(), "split");
        assert_eq!(v.get("final").unwrap().as_str().unwrap(), "汇总结果");
        let steps = v.get("steps").unwrap().as_arr().unwrap();
        assert_eq!(steps.len(), 3);
        assert_eq!(steps[0].get("phase").unwrap().as_str().unwrap(), "拆解");
        assert_eq!(steps[1].get("text").unwrap().as_str().unwrap(), "甲完成");
        assert_eq!(steps[2].get("text").unwrap().as_str().unwrap(), "乙完成");
        handle.join().unwrap();
    }

    #[test]
    fn update_ops_apply_rollback_recover() {
        // health ops 含新 op
        let v = req(r#"{"op":"health"}"#);
        let ops: Vec<&str> = v
            .get("ops")
            .unwrap()
            .as_arr()
            .unwrap()
            .iter()
            .map(|o| o.as_str().unwrap())
            .collect();
        for op in [
            "update.apply",
            "update.rollback",
            "update.recover",
            "memory.extract",
            "memory.summarize",
        ] {
            assert!(ops.contains(&op), "health ops 缺 {op}");
        }

        let root = TempDir::new("update-ops");
        let app = root.0.join("app");
        let data = root.0.join("data");
        std::fs::create_dir_all(app.join("frontend")).unwrap();
        std::fs::create_dir_all(app.join("sidecar")).unwrap();
        std::fs::create_dir_all(app.join("frontend-dist/assets")).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(app.join("frontend/index.html"), "<html>old</html>").unwrap();
        std::fs::write(app.join("sidecar/server.mjs"), "//old-server").unwrap();
        std::fs::write(
            app.join("frontend-dist/index.html"),
            "<html>react-old</html>",
        )
        .unwrap();
        std::fs::write(app.join("frontend-dist/assets/app.js"), "old-js").unwrap();
        let esc = |p: &std::path::Path| {
            let mut s = String::new();
            write_json_string(&p.to_string_lossy(), &mut s);
            s
        };
        let (app_json, data_json) = (esc(&app), esc(&data));
        let file_json = |content: &str| {
            format!(
                r#"{{"content":"{content}","encoding":"utf8","sha256":"{}"}}"#,
                memchain_update::sha256_hex(content.as_bytes())
            )
        };
        let apply_req = format!(
            r#"{{"op":"update.apply","pkg":{{"version":"0.3.31","files":{{"sidecar/server.mjs":{},"frontend-dist/index.html":{},"frontend-dist/assets/app.js":{},"frontend-dist/assets/extra.css":{}}}}},"currentVersion":"0.3.30","allowDowngrade":false,"dataDir":{data_json},"appRoot":{app_json}}}"#,
            file_json("//new-server"),
            file_json("<html>react-new</html>"),
            file_json("new-js"),
            file_json("body{}"),
        );
        // apply：sidecar + dist 一起落地，needRestart、未确认
        let v = req(&apply_req);
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("op").unwrap().as_str().unwrap(), "update.apply");
        assert_eq!(v.get("engine").unwrap().as_str().unwrap(), "rust");
        assert_eq!(v.get("version").unwrap().as_str().unwrap(), "0.3.31");
        assert_eq!(v.get("prevVersion").unwrap().as_str().unwrap(), "0.3.30");
        assert_eq!(v.get("files").unwrap().as_arr().unwrap().len(), 4);
        assert_eq!(v.get("needRestart"), Some(&Json::Bool(true)));
        assert_eq!(v.get("confirmed"), Some(&Json::Bool(false)));
        assert!(v.get("at").unwrap().as_f64().unwrap() > 0.0);
        let backup_dir = v.get("backupDir").unwrap().as_str().unwrap().to_string();
        assert!(std::path::Path::new(&backup_dir)
            .join("backup-meta.json")
            .exists());
        assert_eq!(
            std::fs::read_to_string(app.join("sidecar/server.mjs")).unwrap(),
            "//new-server"
        );
        assert_eq!(
            std::fs::read_to_string(app.join("frontend-dist/assets/app.js")).unwrap(),
            "new-js"
        );
        assert_eq!(
            std::fs::read_to_string(app.join("frontend/index.html")).unwrap(),
            "<html>old</html>",
            "包里没有的旧文件不动"
        );
        // rollback：恢复旧版、删新增 asset、钉住 0.3.31
        let mut backup_json = String::new();
        write_json_string(&backup_dir, &mut backup_json);
        let v = req(&format!(
            r#"{{"op":"update.rollback","lastBackupDir":{backup_json},"currentVersion":"0.3.31","prevVersion":"0.3.30","codeVersion":"0.3.31","appRoot":{app_json}}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("version").unwrap().as_str().unwrap(), "0.3.30");
        assert_eq!(v.get("fromVersion").unwrap().as_str().unwrap(), "0.3.31");
        assert_eq!(v.get("needRestart"), Some(&Json::Bool(true)));
        assert_eq!(v.get("ignoreVersion").unwrap().as_str().unwrap(), "0.3.31");
        assert_eq!(
            std::fs::read_to_string(app.join("sidecar/server.mjs")).unwrap(),
            "//old-server"
        );
        assert!(!app.join("frontend-dist/assets/extra.css").exists());
        // recover 无 journal：recovered=false
        let v = req(&format!(
            r#"{{"op":"update.recover","dataDir":{data_json},"codeVersion":"0.3.30","appRoot":{app_json}}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("recovered"), Some(&Json::Bool(false)));
        assert_eq!(v.get("prevVersion").unwrap().as_str().unwrap(), "0.3.30");
        assert_eq!(v.get("ignoreVersion"), Some(&Json::Null));
        assert_eq!(v.get("rolledBackSidecar"), Some(&Json::Bool(false)));
        // 再 apply 后伪造 journal（替换中途崩溃）→ recover 回滚
        let v = req(&apply_req);
        assert!(is_ok(&v), "{v:?}");
        let backup2 = v.get("backupDir").unwrap().as_str().unwrap().to_string();
        let meta = Parser::parse(
            &std::fs::read_to_string(std::path::Path::new(&backup2).join("backup-meta.json"))
                .unwrap(),
        )
        .unwrap();
        let journal = Json::Obj(vec![
            ("version".into(), Json::Str("0.3.31".into())),
            ("prevVersion".into(), Json::Str("0.3.30".into())),
            ("backupDir".into(), Json::Str(backup2)),
            (
                "files".into(),
                Json::Arr(v.get("files").unwrap().as_arr().unwrap().to_vec()),
            ),
            ("meta".into(), meta.get("files").unwrap().clone()),
            ("at".into(), Json::Num("1".into())),
        ]);
        std::fs::write(data.join("update-journal.json"), journal.to_line()).unwrap();
        let v = req(&format!(
            r#"{{"op":"update.recover","dataDir":{data_json},"codeVersion":"0.3.31","appRoot":{app_json}}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("recovered"), Some(&Json::Bool(true)));
        assert_eq!(v.get("prevVersion").unwrap().as_str().unwrap(), "0.3.30");
        assert_eq!(v.get("ignoreVersion").unwrap().as_str().unwrap(), "0.3.31");
        assert_eq!(v.get("rolledBackSidecar"), Some(&Json::Bool(true)));
        assert_eq!(
            std::fs::read_to_string(app.join("sidecar/server.mjs")).unwrap(),
            "//old-server"
        );
        assert!(!data.join("update-journal.json").exists());
        // 穿越文件拒绝：400 + hint，文件不动
        let v = req(&format!(
            r#"{{"op":"update.apply","pkg":{{"version":"0.3.32","files":{{"frontend-dist/../sidecar/server.mjs":{}}}}},"currentVersion":"0.3.30","dataDir":{data_json},"appRoot":{app_json}}}"#,
            file_json("evil"),
        ));
        assert!(!is_ok(&v), "{v:?}");
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        assert!(v.get("hint").unwrap().as_str().unwrap().contains("不允许"));
        assert_eq!(
            std::fs::read_to_string(app.join("sidecar/server.mjs")).unwrap(),
            "//old-server"
        );
        // 缺字段 400
        let v = req(r#"{"op":"update.apply","currentVersion":"0.3.30"}"#);
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        let v = req(&format!(
            r#"{{"op":"update.rollback","currentVersion":"0.3.31","codeVersion":"0.3.31","appRoot":{app_json}}}"#
        ));
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        assert!(v
            .get("hint")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("没有可回滚的备份"));
    }

    #[test]
    fn memory_extract_and_summarize_ops() {
        let v = req(
            r#"{"op":"memory.extract","sessionId":"s1","parentId":"n0","existingBodies":["青岚计划的预算定为三千五百元，负责人是陈晓峰。"],"messages":[{"role":"user","text":"好的。","created":100},{"role":"user","text":"根因终于找到，验证通过，缓存上限问题已解决，决定改为分层缓存方案。","created":200},{"role":"assistant","text":"星野课程的考试安排在周三下午，地点是实验楼三层。","created":300},{"role":"user","text":"青岚计划的预算定为三千五百元，负责人是陈晓峰，记一下。","created":400}]}"#,
        );
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("engine").unwrap().as_str().unwrap(), "rust");
        let nodes = v.get("nodes").unwrap().as_arr().unwrap();
        assert_eq!(nodes.len(), 2, "闲聊与近重复跳过：{v:?}");
        let n0 = &nodes[0];
        assert_eq!(n0.get("kind").unwrap().as_str().unwrap(), "TAG 突破点");
        assert_eq!(n0.get("layer").unwrap().as_str().unwrap(), "L1");
        assert_eq!(n0.get("parentIndex"), Some(&Json::Num("-1".into())));
        assert_eq!(n0.get("created"), Some(&Json::Num("200".into())));
        assert!(n0.get("id").is_none(), "不回 id，sidecar 生成");
        assert!(n0
            .get("tags")
            .unwrap()
            .as_arr()
            .unwrap()
            .iter()
            .any(|t| t.as_str() == Some("突破")));
        assert!(!n0.get("sem_keys").unwrap().as_arr().unwrap().is_empty());
        assert_eq!(nodes[1].get("parentIndex"), Some(&Json::Num("0".into())));
        // 缺 messages 400
        let v = req(r#"{"op":"memory.extract","sessionId":"s1"}"#);
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        // summarize：突破判定 + 标题/正文/分数
        let v = req(
            r#"{"op":"memory.summarize","text":"今天聊了很多。根因终于找到，验证通过，缓存上限问题已解决。","role":"user"}"#,
        );
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("engine").unwrap().as_str().unwrap(), "rust");
        assert_eq!(v.get("breakthrough"), Some(&Json::Bool(true)));
        assert!(!v.get("title").unwrap().as_str().unwrap().is_empty());
        assert!(v
            .get("body")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("根因终于找到"));
        assert!(v.get("score").unwrap().as_f64().unwrap() > 0.0);
        let v = req(r#"{"op":"memory.summarize","role":"user"}"#);
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
    }
    #[test]
    fn plugin_install_dir_name_never_escapes_or_collides() {
        // 普通名原样；危险名清洗+哈希后缀，绝不等于 ./..
        assert_eq!(plugin_install_dir_name("demo-plugin"), "demo-plugin");
        for evil in ["..", ".", "", "CON", "con.txt", "a.", "../evil", "/abs"] {
            let d = plugin_install_dir_name(evil);
            assert!(
                d != "." && d != ".." && !d.contains('/') && !d.contains('\\'),
                "{evil} -> {d}"
            );
        }
        // 清洗撞名靠哈希后缀区分
        assert_ne!(
            plugin_install_dir_name("@scope/pkg"),
            plugin_install_dir_name("_scope_pkg")
        );
        assert_ne!(
            plugin_install_dir_name("a/b"),
            plugin_install_dir_name("a_b")
        );
        assert_eq!(
            plugin_install_dir_name("@scope/pkg"),
            plugin_install_dir_name("@scope/pkg")
        );
    }

    #[test]
    fn decode_base64_strict_padding_and_data_url() {
        assert_eq!(decode_base64("aGk=").unwrap(), b"hi");
        assert_eq!(
            decode_base64("data:application/gzip;base64,aGk=").unwrap(),
            b"hi"
        );
        for bad in ["", "AB==CD==", "AB=C", "A===", "aGk", "####"] {
            assert!(decode_base64(bad).is_err(), "{bad} 应拒绝");
        }
    }

    #[test]
    fn plugins_download_client_profile_load_ops() {
        let _guard = DATA_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let root = TempDir::new("plugin-ops");
        let db = root.0.join("memchain.db");
        let mut db_json = String::new();
        write_json_string(&db.to_string_lossy(), &mut db_json);
        let call = |body: String| -> Json {
            Parser::parse(&handle_line(&format!(r#"{{"dbPath":{db_json},{body}}}"#))).unwrap()
        };
        let path_json = |p: &PathBuf| Json::Str(p.to_string_lossy().to_string()).to_line();

        // health ops 含新 op
        let v = req(r#"{"op":"health"}"#);
        let ops: Vec<&str> = v
            .get("ops")
            .unwrap()
            .as_arr()
            .unwrap()
            .iter()
            .map(|o| o.as_str().unwrap())
            .collect();
        for op in [
            "plugins.importNpm",
            "plugins.importGithub",
            "plugins.client",
            "plugins.profile.get",
            "plugins.profile.put",
            "plugins.loadProfile",
        ] {
            assert!(ops.contains(&op), "health ops 缺 {op}");
        }

        // 下载类导入：空 spec / 坏 GitHub spec 当场 400（不触网）
        let v = call(r#""op":"plugins.importNpm","body":{}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        let v = call(r#""op":"plugins.importGithub","body":{}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        let v = call(r#""op":"plugins.importGithub","body":{"spec":"justname"}"#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));

        // plugin.load 走 with_services：effects/inject/settings 真报
        let code = "module.exports.inject=['settings'];\
                    module.exports.apply=(ctx)=>{\
                      ctx.tools.register({name:'solo',desc:'单'});\
                      ctx.settings.namespace('solo').set('on',true);\
                      ctx.effect(()=>ctx.log('solo-effect'));};";
        let v = req(&format!(
            r#"{{"op":"plugin.load","code":{},"config":{{}}}}"#,
            Json::Str(code.into()).to_line()
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("effectsRun"), Some(&Json::Num("1".into())));
        assert_eq!(
            v.get("inject").unwrap().as_arr().unwrap()[0]
                .as_str()
                .unwrap(),
            "settings"
        );
        assert_eq!(
            v.get("settings").unwrap().get("solo").unwrap().get("on"),
            Some(&Json::Bool(true))
        );

        // 两个真 bundle（alpha 双面、beta 只有 host 半）+ 一个登记级
        let make_bundle = |dir_name: &str,
                           manifest: &str,
                           patch: &str,
                           code: &str,
                           client: Option<&str>|
         -> PathBuf {
            let dir = root.0.join(dir_name);
            std::fs::create_dir_all(dir.join("dist")).unwrap();
            std::fs::write(dir.join("package.json"), manifest).unwrap();
            std::fs::write(dir.join("cordis.patch.yml"), patch).unwrap();
            std::fs::write(dir.join("dist/index.js"), code).unwrap();
            if let Some(client_code) = client {
                std::fs::write(dir.join("dist/client.js"), client_code).unwrap();
            }
            dir
        };
        let alpha_dir = make_bundle(
            "alpha",
            r#"{"name":"alpha","version":"1.0.0","dsh":{"bundle":"dist/index.js","client":"dist/client.js","category":"Tools"}}"#,
            "- id: alpha\n  name: 'alpha'\n  config:\n    prefix: a-\n",
            "module.exports.inject=['settings','sessions'];\
             module.exports.apply=(ctx,config)=>{\
               ctx.tools.register({name:config.prefix+'echo',desc:'回声'});\
               ctx.tools.register({name:'shared',desc:'alpha 的'});\
               var ns=ctx.settings.namespace('alpha');\
               ns.set('count',(ns.get('count',0)||0)+1);\
               ctx.effect(()=>ctx.log('alpha-effect'));};",
            Some("// alpha client marker\nexport const x=1;"),
        );
        let beta_dir = make_bundle(
            "beta",
            r#"{"name":"beta","version":"2.0.0","dsh":{"bundle":"dist/index.js"}}"#,
            "- id: beta\n  name: 'beta'\n",
            "module.exports.apply=(ctx)=>{\
               ctx.tools.register({name:'shared',desc:'beta 的'});\
               ctx.tools.register({name:'beta-saw-'+ctx.settings.namespace('alpha').get('count',0)});\
               ctx.effect(()=>{});};",
            None,
        );
        let v = call(format!(
            r#""op":"plugins.importLocal","body":{{"path":{}}}"#,
            path_json(&alpha_dir)
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("hasClient"), Some(&Json::Bool(true)));
        assert_eq!(
            v.get("clientRel").unwrap().as_str().unwrap(),
            "dist/client.js"
        );
        let v = call(format!(
            r#""op":"plugins.importLocal","body":{{"path":{}}}"#,
            path_json(&beta_dir)
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("hasClient"), Some(&Json::Bool(false)));
        assert_eq!(v.get("clientRel"), Some(&Json::Null));
        // 登记级旧插件：有 manifest 声明 client 但没落盘
        let v = call(r#""op":"plugins.create","body":{"manifest":{"name":"plain","version":"1","dsh":{"bundle":"index.js","client":"client.js"}}}"#.into());
        assert!(is_ok(&v), "{v:?}");

        // client：真代码 / 无 client 人话 / 登记级提示重装 / 不存在 404
        let v = call(r#""op":"plugins.client","name":"alpha""#.into());
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("hasClient"), Some(&Json::Bool(true)));
        assert!(v
            .get("code")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("alpha client marker"));
        let v = call(r#""op":"plugins.client","name":"beta""#.into());
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("hasClient"), Some(&Json::Bool(false)));
        assert_eq!(v.get("code"), Some(&Json::Null));
        assert!(v
            .get("hint")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("dsh.client"));
        let v = call(r#""op":"plugins.client","name":"plain""#.into());
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("hasClient"), Some(&Json::Bool(true)));
        assert_eq!(v.get("code"), Some(&Json::Null));
        assert!(v
            .get("hint")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("重新真安装"));
        let v = call(r#""op":"plugins.client","name":"ghost""#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("404".into())));
        // client 路径穿越拒（manifest 声明 ../evil.js + 真 install_dir）
        let v = call(format!(
            r#""op":"plugins.create","body":{{"installDir":{},"manifest":{{"name":"evil","version":"1","dsh":{{"bundle":"dist/index.js","client":"../evil.js"}}}}}}"#,
            path_json(&alpha_dir)
        ));
        if is_ok(&v) {
            // 登记放行时 client op 必须拦穿越
            let v = call(r#""op":"plugins.client","name":"evil""#.into());
            assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
            assert!(v.get("hint").unwrap().as_str().unwrap().contains("不安全"));
            assert!(is_ok(&call(
                r#""op":"plugins.delete","name":"evil""#.into()
            )));
        } else {
            // manifest 校验已在登记时拦下不安全 client 路径，同样合格
            assert!(
                v.get("hint").unwrap().as_str().unwrap().contains("不安全"),
                "{v:?}"
            );
        }

        // profile：默认空组合、坏组合拒落库、存取往返
        let v = call(r#""op":"plugins.profile.get""#.into());
        assert!(is_ok(&v), "{v:?}");
        let profile = v.get("profile").unwrap();
        assert_eq!(profile.get("name").unwrap().as_str().unwrap(), "default");
        assert_eq!(profile.get("bundles").unwrap().as_arr().unwrap().len(), 0);
        let v = call(
            r#""op":"plugins.profile.put","body":{"profile":{"name":"x","bundles":"nope"}}"#.into(),
        );
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        let v = call(r#""op":"plugins.profile.put","body":{"profile":{"name":"work","bundles":["alpha","beta","plain"],"patch":[{"name":"alpha","config":{"prefix":"p-"}}]}}"#.into());
        assert!(is_ok(&v), "{v:?}");
        let v = call(r#""op":"plugins.profile.get""#.into());
        let profile = v.get("profile").unwrap();
        assert_eq!(profile.get("name").unwrap().as_str().unwrap(), "work");
        assert_eq!(profile.get("bundles").unwrap().as_arr().unwrap().len(), 3);

        // loadProfile：按序加载、config 分层合并（p- 覆盖 a-）、
        // 工具聚合重名不覆盖、登记级 skipped、settings 传递+写回
        let v = call(r#""op":"plugins.loadProfile""#.into());
        assert!(is_ok(&v), "{v:?}");
        let loaded = v.get("loaded").unwrap().as_arr().unwrap();
        assert_eq!(loaded.len(), 2, "{v:?}");
        assert_eq!(loaded[0].get("name").unwrap().as_str().unwrap(), "alpha");
        assert_eq!(loaded[1].get("name").unwrap().as_str().unwrap(), "beta");
        let tool_names: Vec<&str> = v
            .get("tools")
            .unwrap()
            .as_arr()
            .unwrap()
            .iter()
            .map(|t| t.get("name").unwrap().as_str().unwrap())
            .collect();
        assert!(tool_names.contains(&"p-echo"), "{tool_names:?}");
        assert!(tool_names.contains(&"beta-saw-1"), "{tool_names:?}");
        let shared = v
            .get("tools")
            .unwrap()
            .as_arr()
            .unwrap()
            .iter()
            .find(|t| t.get("name").unwrap().as_str() == Some("shared"))
            .unwrap();
        assert_eq!(shared.get("plugin").unwrap().as_str().unwrap(), "alpha");
        let conflicts = v.get("conflicts").unwrap().as_arr().unwrap();
        assert_eq!(conflicts.len(), 1, "{v:?}");
        assert_eq!(
            conflicts[0].get("name").unwrap().as_str().unwrap(),
            "shared"
        );
        assert_eq!(
            conflicts[0].get("plugin").unwrap().as_str().unwrap(),
            "beta"
        );
        assert_eq!(
            conflicts[0].get("keptFrom").unwrap().as_str().unwrap(),
            "alpha"
        );
        assert!(conflicts[0]
            .get("reason")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("保留先加载的 alpha"));
        let skipped = v.get("skipped").unwrap().as_arr().unwrap();
        assert_eq!(skipped.len(), 1, "{v:?}");
        assert_eq!(skipped[0].get("name").unwrap().as_str().unwrap(), "plain");
        assert!(skipped[0]
            .get("reason")
            .unwrap()
            .as_str()
            .unwrap()
            .contains("重新真安装"));
        assert_eq!(v.get("effectsRun"), Some(&Json::Num("2".into())));
        assert_eq!(v.get("settingsSaved"), Some(&Json::Bool(true)));
        assert_eq!(
            v.get("settings")
                .unwrap()
                .get("alpha")
                .unwrap()
                .get("count"),
            Some(&Json::Num("1".into()))
        );
        // 再加载：settings 从 kv 读回（count 递增到 2，beta 看得到）
        let v = call(r#""op":"plugins.loadProfile""#.into());
        assert!(is_ok(&v), "{v:?}");
        let tool_names: Vec<&str> = v
            .get("tools")
            .unwrap()
            .as_arr()
            .unwrap()
            .iter()
            .map(|t| t.get("name").unwrap().as_str().unwrap())
            .collect();
        assert!(tool_names.contains(&"beta-saw-2"), "{tool_names:?}");

        // profile patch 停用 beta：只加载 alpha，beta 进 skipped
        let v = call(r#""op":"plugins.profile.put","body":{"profile":{"name":"work","bundles":["alpha","beta","plain"],"patch":[{"name":"beta","disabled":true},{"name":"alpha","config":{"prefix":"p-"}}]}}"#.into());
        assert!(is_ok(&v), "{v:?}");
        let v = call(r#""op":"plugins.loadProfile""#.into());
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("loaded").unwrap().as_arr().unwrap().len(), 1);
        assert!(v.get("skipped").unwrap().as_arr().unwrap().iter().any(|s| s
            .get("name")
            .unwrap()
            .as_str()
            == Some("beta")
            && s.get("reason").unwrap().as_str().unwrap().contains("停用")));

        // profile 引用未安装 bundle：resolve 明确报错不静默跳过
        let v = call(r#""op":"plugins.profile.put","body":{"profile":{"name":"work","bundles":["ghost"],"patch":[]}}"#.into());
        assert!(is_ok(&v), "{v:?}");
        let v = call(r#""op":"plugins.loadProfile""#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())));
        assert!(v.get("hint").unwrap().as_str().unwrap().contains("未安装"));
    }

    #[test]
    fn tasks_scheduler_team_persist_and_image_base64() {
        let _guard = DATA_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let root = TempDir::new("sched-team-img");
        let db = root.0.join("memchain.db");
        let mut db_json = String::new();
        write_json_string(&db.to_string_lossy(), &mut db_json);
        let ws = ws_json(&root);
        let call = |body: String| -> Json {
            Parser::parse(&handle_line(&format!(
                r#"{{"dbPath":{db_json},"workspace":{ws},"tzOffsetMin":0,{body}}}"#
            )))
            .unwrap()
        };
        let now = memchain_storage::now_ms();

        // --- 调度器：间隔任务到期触发、去重、fires 轮询、put 不清状态 ---
        let v = call(format!(
            r#""op":"tasks.put","body":{{"tasks":[
              {{"id":"t1","title":"复习","rule":"每30分钟","enabled":true,"createdAt":{}}},
              {{"id":"t2","title":"坏规则","rule":"有空的时候","enabled":true,"createdAt":{}}},
              {{"id":"t3","title":"停用","rule":"每30分钟","enabled":false,"createdAt":{}}}
            ]}}"#,
            now - 2 * 3_600_000,
            now - 2 * 3_600_000,
            now - 2 * 3_600_000
        ));
        assert!(is_ok(&v), "{v:?}");
        let tasks = v.get("tasks").unwrap().as_arr().unwrap();
        assert_eq!(tasks[0].get("ruleOk"), Some(&Json::Bool(true)));
        assert!(tasks[0].get("nextRunAt").unwrap().as_f64().is_some());
        assert_eq!(tasks[1].get("ruleOk"), Some(&Json::Bool(false)));
        assert_eq!(tasks[1].get("nextRunAt"), Some(&Json::Null));

        let v = call(r#""op":"tasks.tick""#.into());
        assert!(is_ok(&v), "{v:?}");
        let fired = v.get("fired").unwrap().as_arr().unwrap();
        assert_eq!(fired.len(), 1, "只有 t1 到期触发：{v:?}");
        assert_eq!(fired[0].get("title").unwrap().as_str().unwrap(), "复习");
        // 再 tick 不重复弹同一格
        let v = call(r#""op":"tasks.tick""#.into());
        assert_eq!(v.get("fired").unwrap().as_arr().unwrap().len(), 0);
        // fires 轮询拿到记录；since 之后为空
        let v = call(r#""op":"tasks.fires","since":0"#.into());
        assert_eq!(v.get("fires").unwrap().as_arr().unwrap().len(), 1);
        let v = call(format!(r#""op":"tasks.fires","since":{}"#, now + 60_000));
        assert_eq!(v.get("fires").unwrap().as_arr().unwrap().len(), 0);
        // 前端整表回写（不带 lastRunAt）不清调度状态
        let v = call(format!(
            r#""op":"tasks.put","body":{{"tasks":[
              {{"id":"t1","title":"复习","rule":"每30分钟","enabled":true,"createdAt":{}}}
            ]}}"#,
            now - 2 * 3_600_000
        ));
        assert!(is_ok(&v), "{v:?}");
        assert!(
            v.get("tasks").unwrap().as_arr().unwrap()[0]
                .get("lastRunAt")
                .unwrap()
                .as_f64()
                .unwrap()
                > 0.0,
            "lastRunAt 应保留：{v:?}"
        );
        let v = call(r#""op":"tasks.tick""#.into());
        assert_eq!(v.get("fired").unwrap().as_arr().unwrap().len(), 0);

        // --- 团队房间队长重启持久化：清内存后 pull/join 原码恢复 ---
        let v = call(r#""op":"team.create","body":{"force":true}"#.into());
        assert!(is_ok(&v), "{v:?}");
        let code = v.get("code").unwrap().as_str().unwrap().to_string();
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"m1"}}"#
        ));
        assert_eq!(v.get("seq"), Some(&Json::Num("1".into())));
        let m1_token = v.get("memberToken").unwrap().as_str().unwrap().to_string();
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"{code}","type":"task","memberId":"captain","payload":{{"title":"整理记忆"}}}}"#
        ));
        assert_eq!(v.get("seq"), Some(&Json::Num("2".into())));
        assert_eq!(v.get("persisted"), Some(&Json::Bool(true)));
        // 模拟队长重启：房间注册表与恢复标记全清
        *team_rooms().lock().unwrap_or_else(|e| e.into_inner()) = TeamRooms::new();
        *team_restored_for()
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = None;
        let v = call(format!(
            r#""op":"team.pull","body":{{"code":"{code}","since":0}}"#
        ));
        assert!(is_ok(&v), "重启后原邀请码应可拉：{v:?}");
        assert_eq!(v.get("seq"), Some(&Json::Num("2".into())));
        assert_eq!(v.get("members").unwrap().as_arr().unwrap().len(), 1);
        let events = v.get("events").unwrap().as_arr().unwrap();
        assert_eq!(events.len(), 2);
        assert_eq!(
            events[1]
                .get("payload")
                .unwrap()
                .get("title")
                .unwrap()
                .as_str()
                .unwrap(),
            "整理记忆"
        );
        // 重启后成员带令牌重连 join 幂等、seq 不重置（令牌哈希已持久化）
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"m1","memberToken":"{m1_token}"}}"#
        ));
        assert_eq!(v.get("seq"), Some(&Json::Num("2".into())));
        assert_eq!(v.get("reconnected"), Some(&Json::Bool(true)));

        // --- 图片附件 base64 落盘/回读往返 ---
        let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
        let v = call(format!(
            r#""op":"files.write","body":{{"path":"attachments/1-test.png","dataBase64":"data:image/png;base64,{png}"}}"#
        ));
        let body = v.get("body").unwrap();
        assert_eq!(body.get("ok"), Some(&Json::Bool(true)), "{v:?}");
        assert!(body.get("bytes").unwrap().as_f64().unwrap() > 0.0);
        let v =
            call(r#""op":"files.read","path":"attachments/1-test.png","encoding":"base64""#.into());
        let body = v.get("body").unwrap();
        assert_eq!(
            body.get("contentBase64").unwrap().as_str().unwrap(),
            png,
            "回读应与原图一致：{v:?}"
        );
    }

    #[test]
    fn team_0412_hash_join_evict_banned_and_restore_block() {
        let _guard = DATA_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let root = TempDir::new("team-0412");
        let db = root.0.join("memchain.db");
        let mut db_json = String::new();
        write_json_string(&db.to_string_lossy(), &mut db_json);
        let call = |body: String| -> Json {
            Parser::parse(&handle_line(&format!(
                r#"{{"dbPath":{db_json},{body}}}"#
            )))
            .unwrap()
        };
        let reset = || {
            *team_rooms().lock().unwrap_or_else(|e| e.into_inner()) = TeamRooms::new();
            *team_restored_for().lock().unwrap_or_else(|e| e.into_inner()) = None;
            *team_restore_blocked_for().lock().unwrap_or_else(|e| e.into_inner()) = None;
        };
        reset();
        // 自生成令牌送哈希：队长只存哈希不回明文，带明文可远程拉
        let v = call(r#""op":"team.create","body":{"force":true}"#.into());
        let code_a = v.get("code").unwrap().as_str().unwrap().to_string();
        let hash = memchain_update::sha256_hex(b"tok-self");
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code_a}","memberId":"m1","memberTokenHash":"{hash}"}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert!(v.get("memberToken").is_none(), "哈希加入不回明文：{v:?}");
        let v = call(format!(
            r#""op":"team.pull","body":{{"code":"{code_a}","since":0,"teamRemote":true,"memberId":"m1","memberToken":"tok-self"}}"#
        ));
        assert!(is_ok(&v), "自生成令牌远程 pull：{v:?}");
        // 已有哈希时新哈希不得替换接管
        let evil = memchain_update::sha256_hex(b"tok-evil");
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code_a}","memberId":"m1","memberToken":"tok-evil","memberTokenHash":"{evil}"}}"#
        ));
        assert_eq!(v.get("reason").and_then(|x| x.as_str()), Some("team_token_invalid"), "{v:?}");
        // join 只送哈希重连（明文不发队长机）：哈希相等认人
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code_a}","memberId":"m1","memberTokenHash":"{hash}"}}"#
        ));
        assert!(is_ok(&v), "哈希重连：{v:?}");
        assert_eq!(v.get("reconnected"), Some(&Json::Bool(true)));
        // 被踢结构化 reason
        assert!(is_ok(&call(format!(
            r#""op":"team.push","body":{{"code":"{code_a}","type":"kick","memberId":"captain","payload":{{"memberId":"m1"}}}}"#
        ))));
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code_a}","memberId":"m1","memberToken":"tok-self"}}"#
        ));
        assert_eq!(v.get("reason").and_then(|x| x.as_str()), Some("team_banned"), "{v:?}");
        // pull 下发 banned 名单（队长 unban 入口数据源）
        let v = call(format!(
            r#""op":"team.pull","body":{{"code":"{code_a}","since":0}}"#
        ));
        assert_eq!(
            v.get("banned").unwrap().as_arr().unwrap(),
            &vec![Json::Str("m1".into())],
            "banned 下发：{v:?}"
        );
        // 队员伪造 unban（远程）拒；队长 unban 后可重入
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"{code_a}","type":"unban","memberId":"m1","teamRemote":true,"memberToken":"tok-self","payload":{{"memberId":"m1"}}}}"#
        ));
        assert!(!is_ok(&v), "远程 unban 拒：{v:?}");
        assert!(is_ok(&call(format!(
            r#""op":"team.push","body":{{"code":"{code_a}","type":"unban","memberId":"captain","payload":{{"memberId":"m1"}}}}"#
        ))));
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code_a}","memberId":"m1","memberTokenHash":"{hash}","explicitJoin":true}}"#
        ));
        assert!(is_ok(&v), "unban 后手动凭哈希重入：{v:?}");
        // 被踢后不经 unban、手动凭码 explicitJoin 也可重进
        // （2026-12-28：黑名单不误挡凭码重进，自动补 join
        // 仍挡、unban 路径保留）；重进后 banned 名单摘除
        assert!(is_ok(&call(format!(
            r#""op":"team.push","body":{{"code":"{code_a}","type":"kick","memberId":"captain","payload":{{"memberId":"m1"}}}}"#
        ))));
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code_a}","memberId":"m1","memberToken":"tok-self"}}"#
        ));
        assert_eq!(v.get("reason").and_then(|x| x.as_str()),
            Some("team_banned"), "自动补 join 仍被黑名单挡：{v:?}");
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code_a}","memberId":"m1","memberTokenHash":"{hash}","explicitJoin":true}}"#
        ));
        assert!(is_ok(&v), "被踢后手动凭码重进：{v:?}");
        let v = call(format!(
            r#""op":"team.pull","body":{{"code":"{code_a}","since":0}}"#
        ));
        assert_eq!(
            v.get("banned").unwrap().as_arr().unwrap(),
            &Vec::<Json>::new(),
            "重进后 banned 摘除：{v:?}"
        );
        // 建新房淘汰旧房
        let v = call(r#""op":"team.create","body":{"force":true}"#.into());
        let code_b = v.get("code").unwrap().as_str().unwrap().to_string();
        assert_ne!(code_a, code_b);
        let v = call(format!(r#""op":"team.pull","body":{{"code":"{code_a}","since":0}}"#));
        assert_eq!(v.get("reason").and_then(|x| x.as_str()), Some("team_room_gone"), "旧房已淘汰：{v:?}");
        // 队长退出撤销房间
        assert!(is_ok(&call(format!(
            r#""op":"team.push","body":{{"code":"{code_b}","type":"leave","memberId":"captain","payload":{{}}}}"#
        ))));
        let v = call(format!(r#""op":"team.pull","body":{{"code":"{code_b}","since":0}}"#));
        assert_eq!(v.get("reason").and_then(|x| x.as_str()), Some("team_room_gone"), "队长退出删房：{v:?}");
        // restore 损坏：不标记、persist 不覆盖旧值、建房报错
        let v = call(r#""op":"team.create","body":{"force":true}"#.into());
        assert!(is_ok(&v), "{v:?}");
        {
            let store = Store::open(&db).unwrap();
            store.kv_set("team-rooms-state", "{bad-json").unwrap();
        }
        *team_rooms().lock().unwrap_or_else(|e| e.into_inner()) = TeamRooms::new();
        *team_restored_for().lock().unwrap_or_else(|e| e.into_inner()) = None;
        let v = call(r#""op":"team.create","body":{"force":true}"#.into());
        assert_eq!(v.get("reason").and_then(|x| x.as_str()), Some("team_persist_failed"), "{v:?}");
        {
            let store = Store::open(&db).unwrap();
            assert_eq!(
                store.kv_get("team-rooms-state").unwrap().as_deref(),
                Some("{bad-json"),
                "恢复失败不得覆盖旧状态"
            );
            store.kv_set("team-rooms-state", r#"{"rooms":{}}"#).unwrap();
        }
        // 状态修好后下个 op 重试恢复成功，建房恢复正常
        let v = call(r#""op":"team.create","body":{"force":true}"#.into());
        assert!(is_ok(&v), "恢复重试成功后建房：{v:?}");
        reset();
    }

    #[test]
    fn team_deduped_side_effects_join_guard_and_local_limits() {
        let _guard = DATA_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let root = TempDir::new("team-dedup-side");
        let db = root.0.join("memchain.db");
        let mut db_json = String::new();
        write_json_string(&db.to_string_lossy(), &mut db_json);
        let call = |body: String| -> Json {
            Parser::parse(&handle_line(&format!(r#"{{"dbPath":{db_json},{body}}}"#))).unwrap()
        };
        let reset = || {
            *team_rooms().lock().unwrap_or_else(|e| e.into_inner()) = TeamRooms::new();
            *team_restored_for().lock().unwrap_or_else(|e| e.into_inner()) = None;
            *team_restore_blocked_for().lock().unwrap_or_else(|e| e.into_inner()) = None;
            *team_last_persist_ok().lock().unwrap_or_else(|e| e.into_inner()) = 0;
        };
        reset();
        let v = call(r#""op":"team.create","body":{"force":true}"#.into());
        let code = v.get("code").unwrap().as_str().unwrap().to_string();
        // join 超长/控制字符 memberId 明确拒，不进名单
        let long_id = "m".repeat(129);
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"{long_id}"}}"#
        ));
        assert!(!is_ok(&v), "超长 memberId 拒：{v:?}");
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"m1\nx"}}"#
        ));
        assert!(!is_ok(&v), "控制字符 memberId 拒：{v:?}");
        let hash = memchain_update::sha256_hex(b"tok-m1");
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"m1","memberTokenHash":"{hash}"}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        // kick 带幂等键 -> unban -> 原 kick 重试（deduped）
        // 不得把已解除的人重新拉黑
        let kick = format!(
            r#""op":"team.push","body":{{"code":"{code}","type":"kick","memberId":"captain","clientEventId":"kick-1","payload":{{"memberId":"m1"}}}}"#
        );
        assert!(is_ok(&call(kick.clone())));
        assert!(is_ok(&call(format!(
            r#""op":"team.push","body":{{"code":"{code}","type":"unban","memberId":"captain","payload":{{"memberId":"m1"}}}}"#
        ))));
        let v = call(kick);
        assert_eq!(v.get("deduped"), Some(&Json::Bool(true)), "{v:?}");
        // unban 后自动补 join 命中墓碑回 team_left（0.4.19），
        // 手动 explicitJoin 才重入
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"m1","memberTokenHash":"{hash}"}}"#
        ));
        assert!(!is_ok(&v), "自动补 join 被墓碑挡：{v:?}");
        assert_eq!(v.get("reason").and_then(|x| x.as_str()),
            Some("team_left"), "{v:?}");
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"m1","memberTokenHash":"{hash}","explicitJoin":true}}"#
        ));
        assert!(is_ok(&v), "deduped kick 重试不得重拉黑：{v:?}");
        // leave 带幂等键 -> 重入 -> 原 leave 重试不得再踢出
        let leave = format!(
            r#""op":"team.push","body":{{"code":"{code}","type":"leave","memberId":"m1","clientEventId":"leave-1","payload":{{}}}}"#
        );
        assert!(is_ok(&call(leave.clone())));
        // leave 后在途自动补 join 命中墓碑不复活（0.4.19）
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"m1","memberTokenHash":"{hash}"}}"#
        ));
        assert!(!is_ok(&v), "leave 后自动补 join 被挡：{v:?}");
        assert_eq!(v.get("reason").and_then(|x| x.as_str()),
            Some("team_left"), "{v:?}");
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"m1","memberTokenHash":"{hash}","explicitJoin":true}}"#
        ));
        assert!(is_ok(&v), "leave 后手动重入：{v:?}");
        let v = call(leave);
        assert_eq!(v.get("deduped"), Some(&Json::Bool(true)), "{v:?}");
        let v = call(format!(r#""op":"team.pull","body":{{"code":"{code}","since":0}}"#));
        assert_eq!(
            v.get("members").unwrap().as_arr().unwrap(),
            &vec![Json::Str("m1".into())],
            "deduped leave 重试不得再移除：{v:?}"
        );
        // 队长本地 announce/profile/chat 体积同远程
        let big_text = "告".repeat(2001);
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"{code}","type":"announce","memberId":"captain","payload":{{"text":"{big_text}"}}}}"#
        ));
        assert!(!is_ok(&v), "本地超长公告拒：{v:?}");
        let big_name = "名".repeat(6000);
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"{code}","type":"profile","memberId":"captain","payload":{{"name":"{big_name}"}}}}"#
        ));
        assert!(!is_ok(&v), "本地超大 profile 拒：{v:?}");
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"{code}","type":"chat","memberId":"captain","payload":{{"id":"c1","text":"{big_text}"}}}}"#
        ));
        assert!(!is_ok(&v), "本地超长聊天拒：{v:?}");
        // persist 直拼：payload 原样嵌入、整行可 parse 回
        let line = {
            let rooms = team_rooms().lock().unwrap_or_else(|e| e.into_inner());
            team_state_line(rooms.iter_rooms())
        };
        let parsed = Parser::parse(&line).unwrap();
        assert!(parsed.get("rooms").unwrap().get(&code).is_some(), "{line}");
        // profile 防抖判定纯函数
        assert!(!profile_persist_debounced(0, 100_000));
        assert!(profile_persist_debounced(100_000, 110_000));
        assert!(!profile_persist_debounced(100_000, 130_000));
        assert!(!profile_persist_debounced(100_000, 90_000));
        reset();
    }

    #[test]
    fn team_0417_push_rollback_blocked_and_token_rotation() {
        let _guard = DATA_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let root = TempDir::new("team-0417");
        let db = root.0.join("memchain.db");
        let mut db_json = String::new();
        write_json_string(&db.to_string_lossy(), &mut db_json);
        let call = |body: String| -> Json {
            Parser::parse(&handle_line(&format!(
                r#"{{"dbPath":{db_json},{body}}}"#
            )))
            .unwrap()
        };
        let reset = || {
            *team_rooms().lock().unwrap_or_else(|e| e.into_inner()) =
                TeamRooms::new();
            *team_restored_for().lock().unwrap_or_else(|e| e.into_inner()) =
                None;
            *team_restore_blocked_for()
                .lock().unwrap_or_else(|e| e.into_inner()) = None;
            *team_last_persist_ok()
                .lock().unwrap_or_else(|e| e.into_inner()) = 0;
            TEAM_PERSIST_FAIL_FOR_TEST
                .store(false, std::sync::atomic::Ordering::SeqCst);
        };
        reset();
        let v = call(r#""op":"team.create","body":{"force":true}"#.into());
        let code = v.get("code").unwrap().as_str().unwrap().to_string();
        let old_hash = memchain_update::sha256_hex(b"tok-old");
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"m1","memberTokenHash":"{old_hash}"}}"#
        ));
        assert!(is_ok(&v), "{v:?}");

        // push 落盘失败回滚：kick 事件+黑名单副作用一起撤销
        TEAM_PERSIST_FAIL_FOR_TEST
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"{code}","type":"kick","memberId":"captain","payload":{{"memberId":"m1"}}}}"#
        ));
        assert_eq!(
            v.get("reason").and_then(|x| x.as_str()),
            Some("team_persist_failed"), "{v:?}");
        TEAM_PERSIST_FAIL_FOR_TEST
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let v = call(format!(
            r#""op":"team.pull","body":{{"code":"{code}","since":0}}"#
        ));
        assert_eq!(
            v.get("members").unwrap().as_arr().unwrap(),
            &vec![Json::Str("m1".into())],
            "落盘失败 kick 回滚，成员还在：{v:?}");
        assert!(v.get("banned").unwrap().as_arr().unwrap().is_empty(),
            "黑名单副作用回滚：{v:?}");
        assert_eq!(v.get("events").unwrap().as_arr().unwrap().len(), 1,
            "kick 事件回滚，只剩 join：{v:?}");
        // 队长 leave 删房落盘失败同样回滚，房间还在
        TEAM_PERSIST_FAIL_FOR_TEST
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"{code}","type":"leave","memberId":"captain","payload":{{}}}}"#
        ));
        assert!(!is_ok(&v), "{v:?}");
        TEAM_PERSIST_FAIL_FOR_TEST
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let v = call(format!(
            r#""op":"team.pull","body":{{"code":"{code}","since":0}}"#
        ));
        assert!(is_ok(&v), "删房回滚房间还在：{v:?}");

        // restore 阻塞直接拒 push 且不改内存
        *team_restore_blocked_for()
            .lock().unwrap_or_else(|e| e.into_inner()) =
            Some("blocked-db".into());
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"{code}","type":"chat","memberId":"captain","payload":{{"id":"c1","text":"hi"}}}}"#
        ));
        assert_eq!(
            v.get("reason").and_then(|x| x.as_str()),
            Some("team_persist_failed"), "{v:?}");
        *team_restore_blocked_for()
            .lock().unwrap_or_else(|e| e.into_inner()) = None;
        let v = call(format!(
            r#""op":"team.pull","body":{{"code":"{code}","since":0}}"#
        ));
        assert_eq!(v.get("events").unwrap().as_arr().unwrap().len(), 1,
            "阻塞期 push 不入列：{v:?}");

        // 令牌轮换：新哈希 join 被拒回 nonce，带 proof 轮换成功
        let new_hash = memchain_update::sha256_hex(b"tok-new");
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"m1","memberTokenHash":"{new_hash}"}}"#
        ));
        assert_eq!(
            v.get("reason").and_then(|x| x.as_str()),
            Some("team_token_invalid"), "{v:?}");
        let nonce = v.get("rotationNonce").unwrap().as_str()
            .unwrap().to_string();
        assert!(!nonce.is_empty());
        // 错 proof 不轮换（nonce 烧掉，回新 nonce）
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"m1","memberTokenHash":"{new_hash}","memberTokenNonce":"{nonce}","memberTokenProof":"{}"}}"#,
            "0".repeat(64)
        ));
        assert_eq!(
            v.get("reason").and_then(|x| x.as_str()),
            Some("team_token_invalid"), "错 proof 拒：{v:?}");
        let nonce2 = v.get("rotationNonce").unwrap().as_str()
            .unwrap().to_string();
        assert_ne!(nonce, nonce2, "nonce 一次性，失败换新");
        // 旧 nonce 重放 + 对 proof 也拒
        let proof_old_nonce = memchain_team::token_rotation_proof(
            &old_hash, &nonce, &code, "m1", &new_hash);
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"m1","memberTokenHash":"{new_hash}","memberTokenNonce":"{nonce}","memberTokenProof":"{proof_old_nonce}"}}"#
        ));
        assert!(!is_ok(&v), "旧 nonce 重放拒：{v:?}");
        let nonce3 = v.get("rotationNonce").unwrap().as_str()
            .unwrap().to_string();
        let proof = memchain_team::token_rotation_proof(
            &old_hash, &nonce3, &code, "m1", &new_hash);
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"{code}","memberId":"m1","memberTokenHash":"{new_hash}","memberTokenNonce":"{nonce3}","memberTokenProof":"{proof}"}}"#
        ));
        assert!(is_ok(&v), "proof 轮换成功：{v:?}");
        // 轮换后新令牌可远程拉、旧令牌失效
        let v = call(format!(
            r#""op":"team.pull","body":{{"code":"{code}","since":0,"teamRemote":true,"memberId":"m1","memberToken":"tok-new"}}"#
        ));
        assert!(is_ok(&v), "新令牌生效：{v:?}");
        let v = call(format!(
            r#""op":"team.pull","body":{{"code":"{code}","since":0,"teamRemote":true,"memberId":"m1","memberToken":"tok-old"}}"#
        ));
        assert!(!is_ok(&v), "旧令牌轮换后失效：{v:?}");
        reset();
    }

    #[test]
    fn sidecar_policy_migrated_to_core() {
        let _guard = DATA_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let root = TempDir::new("sidecar-policy");
        let db = root.0.join("memchain.db");
        let mut db_json = String::new();
        write_json_string(&db.to_string_lossy(), &mut db_json);
        let call = |body: String| -> Json {
            Parser::parse(&handle_line(&format!(r#"{{"dbPath":{db_json},{body}}}"#))).unwrap()
        };
        // MCP 打码 env 保存拦截：400 + reason，不落库
        let v = call(
            r#""op":"mcp.servers.put","body":{"servers":[{"name":"fs","env":{"TOKEN":"••••ab"}}]}"#
                .into(),
        );
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())), "{v:?}");
        assert_eq!(
            v.get("reason").and_then(|x| x.as_str()),
            Some("mcp_env_masked")
        );
        assert!(is_ok(&call(
            r#""op":"mcp.servers.put","body":{"servers":[{"name":"fs","env":{"TOKEN":"real"}}]}"#
                .into()
        )));
        // 保留键只认顶层：body.dataDir 不能冒充 ctx
        let v = call(
            r#""op":"update.recover","body":{"dataDir":"/tmp/evil","codeVersion":"0.4.6","appRoot":"/tmp"}"#
                .into(),
        );
        assert_eq!(v.get("status"), Some(&Json::Num("400".into())), "{v:?}");
        assert!(v
            .get("hint")
            .and_then(|x| x.as_str())
            .unwrap_or("")
            .contains("缺 dataDir"));
        // 邀请码限速：同 IP 错码 20 次 404，第 21 次 429
        for i in 0..20 {
            let v = call(format!(
                r#""op":"team.pull","code":"00000{i}","remoteIp":"203.0.113.77""#
            ));
            assert_eq!(
                v.get("status"),
                Some(&Json::Num("404".into())),
                "第 {} 次应 404：{v:?}",
                i + 1
            );
        }
        let v = call(r#""op":"team.pull","code":"123456","remoteIp":"203.0.113.77""#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("429".into())), "{v:?}");
        assert_eq!(
            v.get("reason").and_then(|x| x.as_str()),
            Some("team_rate_limited")
        );
        // 无 remoteIp 直调不限速（可信本机语义不变）
        let v = call(r#""op":"team.pull","code":"000000""#.into());
        assert_eq!(v.get("status"), Some(&Json::Num("404".into())));
    }

    #[test]
    fn team_custom_code_create_change_alias_and_skill_scope() {
        let _guard = DATA_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let root = TempDir::new("team-custom-code");
        let db = root.0.join("memchain.db");
        let mut db_json = String::new();
        write_json_string(&db.to_string_lossy(), &mut db_json);
        let call = |body: String| -> Json {
            Parser::parse(&handle_line(&format!(
                r#"{{"dbPath":{db_json},{body}}}"#
            )))
            .unwrap()
        };
        let status = |v: &Json| match v.get("status") {
            Some(Json::Num(n)) => n.clone(),
            Some(Json::Str(t)) => t.clone(),
            _ => String::new(),
        };

        // 自定义码建房：小写规范化大写；非法 400 人话
        let v = call(r#""op":"team.create","body":{"desiredCode":"-bad"}"#.into());
        assert_eq!(status(&v), "400", "{v:?}");
        let v = call(r#""op":"team.create","body":{"desiredCode":"team-2026"}"#.into());
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("code").unwrap().as_str().unwrap(), "TEAM-2026");
        // desiredCode 与现房相同回现房（不建新房、成员不孤儿）
        let v = call(r#""op":"team.join","body":{"code":"team-2026","memberId":"m1"}"#.into());
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("code").unwrap().as_str().unwrap(), "TEAM-2026");
        let m1_token = v.get("memberToken").unwrap().as_str().unwrap().to_string();
        let v = call(r#""op":"team.create","body":{"desiredCode":"TEAM-2026","force":true}"#.into());
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("reused"), Some(&Json::Bool(true)));
        let v = call(r#""op":"team.pull","body":{"code":"TEAM-2026","since":0}"#.into());
        assert_eq!(v.get("members").unwrap().as_arr().unwrap().len(), 1, "回现房成员还在");

        // 占用：desiredCode 撞现房以外的占用走改名占用判定
        // （现房相同已回现房，这里验 changeCode 占用与非法）
        let v = call(r#""op":"team.changeCode","body":{"code":"TEAM-2026","newCode":"x"}"#.into());
        assert_eq!(status(&v), "400", "{v:?}");
        let v = call(r#""op":"team.changeCode","body":{"code":"GHOST-1","newCode":"ROOM-2"}"#.into());
        assert_eq!(status(&v), "404", "{v:?}");

        // 改名：返回新码，room-code 事件入日志，指针同步
        let v = call(r#""op":"team.changeCode","body":{"code":"team-2026","newCode":"room-2"}"#.into());
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("code").unwrap().as_str().unwrap(), "ROOM-2");
        assert_eq!(v.get("deduped"), Some(&Json::Bool(false)));
        // 幂等重试：带旧码改到同一新码成功不刷事件
        let seq_after_rename = v.get("seq").unwrap().clone();
        let v = call(r#""op":"team.changeCode","body":{"code":"TEAM-2026","newCode":"ROOM-2"}"#.into());
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("deduped"), Some(&Json::Bool(true)));
        assert_eq!(v.get("seq").unwrap(), &seq_after_rename);

        // 别名期内凭旧码 pull/push/join 全落新房，响应带新码
        let v = call(format!(
            r#""op":"team.pull","body":{{"code":"TEAM-2026","since":0,"teamRemote":true,"memberId":"m1","memberToken":"{m1_token}"}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("code").unwrap().as_str().unwrap(), "ROOM-2");
        let events = v.get("events").unwrap().as_arr().unwrap();
        let rename_ev = events
            .iter()
            .find(|e| e.get("type").and_then(|t| t.as_str()) == Some("room-code"))
            .expect("room-code 事件在日志里");
        assert_eq!(
            rename_ev.get("payload").unwrap().get("code").unwrap().as_str().unwrap(),
            "ROOM-2"
        );
        assert_eq!(
            rename_ev.get("memberId").unwrap().as_str().unwrap(),
            "captain"
        );
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"team-2026","type":"chat","memberId":"m1","teamRemote":true,"memberToken":"{m1_token}","payload":{{"id":"c1","text":"旧码推送"}}}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("code").unwrap().as_str().unwrap(), "ROOM-2");
        let v = call(format!(
            r#""op":"team.join","body":{{"code":"TEAM-2026","memberId":"m1","memberToken":"{m1_token}"}}"#
        ));
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("code").unwrap().as_str().unwrap(), "ROOM-2");
        assert_eq!(v.get("reconnected"), Some(&Json::Bool(true)));

        // 别名占用：改名后 desiredCode 撞旧别名 409（现房
        // 是 ROOM-2，TEAM-2026 在别名期内不可复用建房）
        let v = call(r#""op":"team.create","body":{"desiredCode":"TEAM-2026"}"#.into());
        // desired 正是现房别名：回现房口径优先（见 create）
        assert!(is_ok(&v), "{v:?}");
        assert_eq!(v.get("code").unwrap().as_str().unwrap(), "ROOM-2");

        // skill-scope/room-code 远程成员推被拒，本地队长可推
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"ROOM-2","type":"skill-scope","memberId":"m1","teamRemote":true,"memberToken":"{m1_token}","payload":{{"scope":[]}}}}"#
        ));
        assert_eq!(status(&v), "403", "{v:?}");
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"ROOM-2","type":"room-code","memberId":"m1","teamRemote":true,"memberToken":"{m1_token}","payload":{{"code":"EVIL-1"}}}}"#
        ));
        assert_eq!(status(&v), "403", "{v:?}");
        let v = call(r#""op":"team.push","body":{"code":"ROOM-2","type":"skill-scope","memberId":"captain","payload":{"scope":["s1"]}}"#.into());
        assert!(is_ok(&v), "{v:?}");
        // 本地 skill-scope 超 64KB 拒
        let big = "x".repeat(70_000);
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"ROOM-2","type":"skill-scope","memberId":"captain","payload":{{"scope":["{big}"]}}}}"#
        ));
        assert_eq!(status(&v), "403", "超 64KB skill-scope 拒");
        // model-assign 队长专属：远程成员伪造拒、本地队长可推
        let v = call(format!(
            r#""op":"team.push","body":{{"code":"ROOM-2","type":"model-assign","memberId":"m1","teamRemote":true,"memberToken":"{m1_token}","payload":{{"memberId":"m1","model":"ds / chat"}}}}"#
        ));
        assert_eq!(status(&v), "403", "远程 model-assign 拒: {v:?}");
        let v = call(r#""op":"team.push","body":{"code":"ROOM-2","type":"model-assign","memberId":"captain","payload":{"memberId":"m1","model":"ds / chat"}}"#.into());
        assert!(is_ok(&v), "本地队长 model-assign 放行: {v:?}");

        // 落盘含 prevCode/prevUntil + team-room 指针已同步新码
        let store = Store::open(&db).unwrap();
        let state = store.kv_get("team-rooms-state").unwrap().unwrap();
        assert!(state.contains(r#""prevCode":"TEAM-2026""#), "别名落盘");
        assert!(state.contains(r#""prevUntil":"#));
        let pointer = store.kv_get("team-room").unwrap().unwrap();
        assert!(pointer.contains(r#""code":"ROOM-2""#), "指针同步新码: {pointer}");
    }
}
