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
use std::path::Path;
use std::time::Duration;

use std::collections::{HashMap, HashSet};

use memchain_core::{PermissionMode, Sandbox};
use memchain_memory::{
    local_optimize_prompt, search_memory, Mistake, Node, SearchHit, SearchMode, SearchOptions,
};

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

fn handle(req: &Json) -> Json {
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
                        "prompt.optimize",
                        "account.check",
                        "update.validate",
                        "team.code",
                        "plugin.validate",
                    ]
                    .iter()
                    .map(|s| Json::Str(s.to_string()))
                    .collect(),
                ),
            ),
        ]),
        "memory.search" => handle_memory_search(req),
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
            let manifest = memchain_plugin::Manifest { name: name.to_string(), version: String::new(), dsh_bundle: bundle.map(|b| b.to_string()), permissions: Vec::new() };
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
            "未知 op：{other}（支持 health/list/read/write/exec/memory.search/prompt.optimize）"
        )),
    }
}

fn handle_line(line: &str) -> String {
    match Parser::parse(line) {
        Ok(req @ Json::Obj(_)) => handle(&req).to_line(),
        Ok(_) => err("请求必须是 JSON 对象").to_line(),
        Err(e) => err(e).to_line(),
    }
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
                 op: health | list | read | write | exec | memory.search | prompt.optimize\n\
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

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());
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
        if writeln!(out, "{}", handle_line(&line)).is_err() || out.flush().is_err() {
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
}
