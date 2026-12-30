//! OpenAI 兼容接口的请求构建与响应解析（纯函数，可离线测）。
//! 口径对齐 sidecar：`chatComplete` / `/api/models/fetch` / `embedRemote`。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::effort::ReasoningEffort;
use crate::error::{excerpt, ModelError};

/// 模型报出的一次工具调用（OpenAI function calling 口径）。
/// `arguments` 是模型给的 JSON 字符串原文（可能不是合法
/// JSON，解析与容错归调用方工具环，不在此吞掉）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

/// 一条对话消息。普通消息只带 role/content（与 sidecar
/// messages 口径一致）；工具环消息额外带 tool_calls
/// （assistant 报调用）或 tool_call_id（tool 回结果），
/// 无值时不进请求体，不认工具字段的提供商不受影响。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_calls: Vec<ToolCallWire>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    /// 图片分片（data URL 或 http URL）：非空时 build_chat_body
    /// 把 content 拼成多模态 part 数组。0.4.96 前图片分片在
    /// core 解析层被剥掉，视觉模型也看不到图。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub image_urls: Vec<String>,
}

/// tool_calls 的线格式（OpenAI：{id,type:"function",
/// function:{name,arguments}}）。与 [`ToolCall`] 分开：
/// 线格式嵌套 function 对象，内部口径拍平。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCallWire {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub function: ToolCallFunction,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolCallFunction {
    pub name: String,
    #[serde(default)]
    pub arguments: String,
}

impl From<&ToolCall> for ToolCallWire {
    fn from(c: &ToolCall) -> Self {
        ToolCallWire {
            id: c.id.clone(),
            kind: "function".to_string(),
            function: ToolCallFunction {
                name: c.name.clone(),
                arguments: c.arguments.clone(),
            },
        }
    }
}

impl ChatMessage {
    pub fn new(role: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: role.into(),
            content: content.into(),
            tool_calls: Vec::new(),
            tool_call_id: None,
            image_urls: Vec::new(),
        }
    }
    /// assistant 报工具调用的消息（回注下一轮时原样带上，
    /// 提供商靠 tool_calls 与后续 tool 结果配对）。
    pub fn assistant_tool_calls(content: impl Into<String>, calls: &[ToolCall]) -> Self {
        Self {
            role: "assistant".to_string(),
            content: content.into(),
            tool_calls: calls.iter().map(ToolCallWire::from).collect(),
            tool_call_id: None,
            image_urls: Vec::new(),
        }
    }
    /// 工具执行结果消息（role=tool，tool_call_id 对应调用）。
    pub fn tool_result(tool_call_id: impl Into<String>, content: impl Into<String>) -> Self {
        Self {
            role: "tool".to_string(),
            content: content.into(),
            tool_calls: Vec::new(),
            tool_call_id: Some(tool_call_id.into()),
            image_urls: Vec::new(),
        }
    }
    pub fn system(content: impl Into<String>) -> Self {
        Self::new("system", content)
    }
    pub fn user(content: impl Into<String>) -> Self {
        Self::new("user", content)
    }
    pub fn assistant(content: impl Into<String>) -> Self {
        Self::new("assistant", content)
    }
}

/// 对话可选参数。None 的字段不进请求体（sidecar 只在有值时带 temperature，
/// 避免某些兼容接口对未知/空字段报错）。
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct ChatOptions {
    pub temperature: Option<f64>,
    pub max_tokens: Option<u32>,
    /// 流式时请求上游在末尾带 usage（`stream_options.include_usage`）。
    /// 部分兼容接口不支持该字段，默认关。
    pub include_usage: bool,
    /// 推理等级滑杆五档。None = 调用方没选（内部调用），不发
    /// 任何推理参数；Some 时由 client 层按厂商/模型映射成真
    /// 参数（见 [`crate::effort`]），中档也显式发，不再省略
    /// 冒充默认、极低/极高不再压成低/高。
    pub reasoning_effort: Option<ReasoningEffort>,
}

impl ChatOptions {
    pub fn with_temperature(temperature: f64) -> Self {
        Self {
            temperature: Some(temperature),
            ..Self::default()
        }
    }
}

/// token 用量（上游可能不返回，字段也可能缺一二，全部可选）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Usage {
    #[serde(default)]
    pub prompt_tokens: Option<u64>,
    #[serde(default)]
    pub completion_tokens: Option<u64>,
    #[serde(default)]
    pub total_tokens: Option<u64>,
    /// 推理 token 明细（completion 的子集）：厂商形制不一，
    /// from_value 统一归一到这里；缺明细为 None（不编造）。
    #[serde(default, skip_serializing)]
    pub reasoning_tokens: Option<u64>,
    /// 缓存命中输入 token（prompt 的子集，0.7.21 三分片
    /// 稳定前缀计量）：各家形制在 from_value 归一，未上报
    /// 为 None（未上报≠0 命中，上屏明示不编造）。
    #[serde(default, skip_serializing)]
    pub cached_tokens: Option<u64>,
    /// 缓存未命中输入 token（DeepSeek 明报；其余家由
    /// prompt-cached 推导，推导口径在 usage_json 标注）。
    #[serde(default, skip_serializing)]
    pub cache_miss_tokens: Option<u64>,
    /// 新建缓存输入 token（Anthropic 兼容网关明报）。
    #[serde(default, skip_serializing)]
    pub cache_creation_tokens: Option<u64>,
}

impl Usage {
    /// 缓存命中率（cached/prompt）；未上报或 prompt 缺失
    /// 返回 None，不拿估算冒充。
    pub fn cache_hit_rate(&self) -> Option<f64> {
        match (self.cached_tokens, self.prompt_tokens) {
            (Some(c), Some(p)) if p > 0 => {
                Some((c as f64 / p as f64).min(1.0))
            }
            _ => None,
        }
    }
}

impl Usage {
    pub(crate) fn from_value(v: &Value) -> Option<Usage> {
        let mut u: Usage = serde_json::from_value(v.clone()).ok()?;
        // DeepSeek/OpenAI: completion_tokens_details.reasoning_tokens
        // 部分厂商顶层 reasoning_tokens / reasoning_content_tokens
        u.reasoning_tokens = v
            .get("completion_tokens_details")
            .and_then(|d| d.get("reasoning_tokens"))
            .and_then(|n| n.as_u64())
            .or_else(|| v.get("reasoning_tokens").and_then(|n| n.as_u64()))
            .or_else(|| {
                v.get("reasoning_content_tokens")
                    .and_then(|n| n.as_u64())
            });
        // 缓存命中归一（跨 provider 通用形制，无厂商分支；
        // 智谱 GLM 专属方案已剔除，不设 GLM 字段/参数）：
        // OpenAI/Kimi/Qwen 等 prompt_tokens_details.cached_tokens；
        // DeepSeek prompt_cache_hit/miss_tokens；Anthropic 兼容
        // 网关 cache_read/creation_input_tokens；通用顶层
        // cached_tokens/cache_read_tokens。
        let detail = |key: &str| {
            v.get("prompt_tokens_details")
                .and_then(|d| d.get(key))
                .and_then(|n| n.as_u64())
                .or_else(|| {
                    v.get("input_tokens_details")
                        .and_then(|d| d.get(key))
                        .and_then(|n| n.as_u64())
                })
        };
        let top = |key: &str| v.get(key).and_then(|n| n.as_u64());
        u.cached_tokens = detail("cached_tokens")
            .or_else(|| top("prompt_cache_hit_tokens"))
            .or_else(|| top("cache_read_input_tokens"))
            .or_else(|| top("cached_tokens"))
            .or_else(|| top("cache_read_tokens"));
        u.cache_miss_tokens = top("prompt_cache_miss_tokens");
        u.cache_creation_tokens = top("cache_creation_input_tokens")
            .or_else(|| detail("cache_creation_tokens"))
            .or_else(|| top("cache_creation_tokens"));
        // Anthropic 口径：input_tokens 不含缓存读/写，总输入
        // 三者相加；其余家 input_tokens 即 prompt 总量。
        if u.prompt_tokens.is_none() {
            u.prompt_tokens = match (
                top("input_tokens"),
                top("cache_read_input_tokens"),
            ) {
                (Some(input), Some(_)) => Some(
                    input
                        + u.cached_tokens.unwrap_or(0)
                        + u.cache_creation_tokens.unwrap_or(0),
                ),
                (Some(input), None) => Some(input),
                _ => match (u.cached_tokens, u.cache_miss_tokens) {
                    (Some(hit), Some(miss)) => Some(hit + miss),
                    _ => None,
                },
            };
        }
        if u.completion_tokens.is_none() {
            u.completion_tokens = top("output_tokens");
        }
        if u.total_tokens.is_none() {
            if let (Some(p), Some(c)) =
                (u.prompt_tokens, u.completion_tokens)
            {
                u.total_tokens = Some(p + c);
            }
        }
        Some(u)
    }
}

/// 非流式对话结果（sidecar chatComplete 的 {text, usage} + finish/model）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ChatCompletion {
    pub text: String,
    /// 推理模型单独给的思考内容（reasoning_content），没有则空。
    pub reasoning_content: String,
    pub finish_reason: Option<String>,
    pub model: Option<String>,
    pub usage: Option<Usage>,
    /// 模型报出的工具调用（带 tools 请求时才有；普通对话为空）。
    pub tool_calls: Vec<ToolCall>,
}

/// 流式增量一块（一个 SSE data 帧解析结果）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ChatChunk {
    pub content: String,
    pub reasoning_content: String,
    pub finish_reason: Option<String>,
    pub usage: Option<Usage>,
}

impl ChatChunk {
    pub fn is_empty(&self) -> bool {
        self.content.is_empty()
            && self.reasoning_content.is_empty()
            && self.finish_reason.is_none()
            && self.usage.is_none()
    }
}

/// 构建 `/chat/completions` 请求体。
pub fn build_chat_body(
    model: &str,
    messages: &[ChatMessage],
    stream: bool,
    opts: &ChatOptions,
) -> Value {
    let mut body = json!({
        "model": model,
        "messages": messages,
        "stream": stream,
    });
    // 多模态：带图消息 content 改 part 数组（text+image_url）
    if let Some(arr) = body["messages"].as_array_mut() {
        for (i, m) in messages.iter().enumerate() {
            if !m.image_urls.is_empty() {
                let mut parts = Vec::new();
                if !m.content.is_empty() {
                    parts.push(json!({"type":"text","text":m.content}));
                }
                for u in &m.image_urls {
                    parts.push(json!({"type":"image_url","image_url":{"url":u}}));
                }
                arr[i]["content"] = Value::Array(parts);
                if let Some(o) = arr[i].as_object_mut() { o.remove("image_urls"); }
            }
        }
    }
    if let Some(t) = opts.temperature {
        body["temperature"] = json!(t);
    }
    if let Some(m) = opts.max_tokens {
        body["max_tokens"] = json!(m);
    }
    // 推理等级不在这里无差别塞 reasoning_effort：各厂商参数
    // 形制不同（thinking_budget/thinking 对象/reasoning 对象
    // 等），由 client 层拿到提供商后经 effort 模块映射。
    if stream && opts.include_usage {
        body["stream_options"] = json!({ "include_usage": true });
    }
    body
}

/// 构建带工具表的 `/chat/completions` 请求体（MCP 工具环
/// 非流式轮次）。tools 为空时与 [`build_chat_body`] 一致、
/// 不带 tools 字段（不认该字段的提供商不受影响）。
pub fn build_chat_body_with_tools(
    model: &str,
    messages: &[ChatMessage],
    opts: &ChatOptions,
    tools: &[Value],
) -> Value {
    let mut body = build_chat_body(model, messages, false, opts);
    if !tools.is_empty() {
        body["tools"] = Value::Array(tools.to_vec());
        body["tool_choice"] = json!("auto");
    }
    body
}

/// 解析 message.tool_calls（OpenAI 口径）。缺 id 的调用
/// 补序号 id（个别兼容接口不给 id，后续 tool 结果仍要
/// 配对）；缺 function.name 的条目丢弃（没法执行）。
fn parse_tool_calls(message: Option<&Value>) -> Vec<ToolCall> {
    let Some(items) = message
        .and_then(|m| m.get("tool_calls"))
        .and_then(|v| v.as_array())
    else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for (i, item) in items.iter().enumerate() {
        let function = item.get("function");
        let Some(name) = function
            .and_then(|f| f.get("name"))
            .and_then(|n| n.as_str())
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        // arguments 正常是 JSON 字符串；个别接口直接给对象，
        // 统一转回字符串口径给工具环解析
        let arguments = match function.and_then(|f| f.get("arguments")) {
            Some(Value::String(s)) => s.clone(),
            Some(v) if !v.is_null() => v.to_string(),
            _ => "{}".to_string(),
        };
        let id = item
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("memchain_call_{i}"));
        out.push(ToolCall {
            id,
            name: name.to_string(),
            arguments,
        });
    }
    out
}

/// content 字段两种形态都收：纯字符串，或多模态分片数组
/// `[{"type":"text","text":…}]`（只拼 text 分片）。
fn content_text(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

/// 流式帧/非流式响应里若带错误（HTTP 200 里塞错误，部分厂商
/// 如此），映射成 Http 类错误（无真实状态码，记 502）。覆盖
/// 常见厂商形态：`{"error":{"message":…}}`、`{"error":"…"}`、
/// Anthropic 式 `{"type":"error","error":{…}}`、只有顶层
/// `{"message":…,"code"/"type":…}` 的错误帧（无 choices 时）。
/// 正常增量帧带 choices，不会被顶层 message 误伤。
fn embedded_error(v: &Value) -> Option<ModelError> {
    let msg_of = |err: &Value| -> Option<String> {
        err.get("message")
            .and_then(|m| m.as_str())
            .or_else(|| err.get("detail").and_then(|m| m.as_str()))
            .or_else(|| err.as_str())
            .map(|m| m.to_string())
    };
    if let Some(err) = v.get("error").filter(|e| !e.is_null()) {
        let msg = msg_of(err).unwrap_or_else(|| "上游返回错误".to_string());
        return Some(ModelError::Http {
            status: 502,
            message: format!("模型接口报错：{}", excerpt(&msg, 300)),
        });
    }
    let is_error_frame = v.get("type").and_then(|t| t.as_str()) == Some("error")
        || v.get("event").and_then(|t| t.as_str()) == Some("error");
    if is_error_frame {
        let msg = msg_of(v).unwrap_or_else(|| "上游返回错误".to_string());
        return Some(ModelError::Http {
            status: 502,
            message: format!("模型接口报错：{}", excerpt(&msg, 300)),
        });
    }
    // 无 choices、只有 message+code 的帧是厂商错误帧，不是增量；
    // 吞掉它会把失败当空回复假成功。
    if v.get("choices").is_none() && v.get("code").is_some() {
        if let Some(msg) = v.get("message").and_then(|m| m.as_str()) {
            if !msg.trim().is_empty() {
                return Some(ModelError::Http {
                    status: 502,
                    message: format!("模型接口报错：{}", excerpt(msg, 300)),
                });
            }
        }
    }
    None
}

/// SSE `event: error` 帧的错误（data 可能是 JSON、纯文本或空）。
/// 与 data 内嵌 error 分开：事件名本身就是错误信号，不能因为
/// data 里没有 `error` 字段就吞掉。
pub fn sse_error_event(data: &str) -> ModelError {
    let data = data.trim();
    if !data.is_empty() {
        if let Ok(v) = serde_json::from_str::<Value>(data) {
            if let Some(e) = embedded_error(&v) {
                return e;
            }
            if let Some(msg) = v.get("message").and_then(|m| m.as_str()) {
                if !msg.trim().is_empty() {
                    return ModelError::Http {
                        status: 502,
                        message: format!("模型接口报错：{}", excerpt(msg, 300)),
                    };
                }
            }
        }
        return ModelError::Http {
            status: 502,
            message: format!("模型接口报错：{}", excerpt(data, 300)),
        };
    }
    ModelError::Http {
        status: 502,
        message: "模型接口报错：上游以 error 事件中断了流式回复".to_string(),
    }
}

/// 解析非流式 `/chat/completions` 响应正文。
pub fn parse_chat_completion(body: &str) -> Result<ChatCompletion, ModelError> {
    let v: Value = serde_json::from_str(body)
        .map_err(|_| ModelError::Parse("模型接口返回不是 JSON".to_string()))?;
    if let Some(e) = embedded_error(&v) {
        return Err(e);
    }
    let choice = v
        .get("choices")
        .and_then(|c| c.get(0))
        .ok_or_else(|| ModelError::Parse("模型接口返回没有 choices".to_string()))?;
    let message = choice.get("message");
    let text = content_text(message.and_then(|m| m.get("content")));
    let reasoning = content_text(message.and_then(|m| m.get("reasoning_content")));
    let tool_calls = parse_tool_calls(message);
    // 只报工具调用、正文为空是工具环的正常形态，不是空回复
    if text.trim().is_empty() && reasoning.trim().is_empty() && tool_calls.is_empty() {
        return Err(ModelError::Parse(
            "模型接口返回了空回复（没有正文），检查模型或稍后重试".to_string(),
        ));
    }
    Ok(ChatCompletion {
        text,
        reasoning_content: reasoning,
        finish_reason: choice
            .get("finish_reason")
            .and_then(|f| f.as_str())
            .map(|s| s.to_string()),
        model: v
            .get("model")
            .and_then(|m| m.as_str())
            .map(|s| s.to_string()),
        usage: v.get("usage").and_then(Usage::from_value),
        tool_calls,
    })
}

/// 解析一个流式 SSE `data:` 载荷。`[DONE]` 与空载荷返回 Ok(None)；
/// 正常增量返回 Ok(Some(chunk))（可能 content 为空但带 finish/usage）。
pub fn parse_chat_chunk(data: &str) -> Result<Option<ChatChunk>, ModelError> {
    let data = data.trim();
    if data.is_empty() || data == "[DONE]" {
        return Ok(None);
    }
    let v: Value = serde_json::from_str(data)
        .map_err(|_| ModelError::Parse(format!("模型流式返回不是 JSON：{}", excerpt(data, 200))))?;
    if let Some(e) = embedded_error(&v) {
        return Err(e);
    }
    let mut chunk = ChatChunk {
        usage: v.get("usage").and_then(Usage::from_value),
        ..ChatChunk::default()
    };
    if let Some(choice) = v.get("choices").and_then(|c| c.get(0)) {
        // delta 是流式口径；个别接口首帧给 message，一并兼容
        let delta = choice.get("delta").or_else(|| choice.get("message"));
        chunk.content = content_text(delta.and_then(|d| d.get("content")));
        chunk.reasoning_content = content_text(delta.and_then(|d| d.get("reasoning_content")));
        chunk.finish_reason = choice
            .get("finish_reason")
            .and_then(|f| f.as_str())
            .map(|s| s.to_string());
    }
    Ok(Some(chunk))
}

/// 解析 `/models` 响应：`data` 或 `models` 数组，取每项 id（缺则 name），
/// 过滤空值。口径与 sidecar 一致，顺序保留上游顺序。
pub fn parse_model_list(body: &str) -> Result<Vec<String>, ModelError> {
    let v: Value = serde_json::from_str(body)
        .map_err(|_| ModelError::Parse("拉取模型列表返回不是 JSON".to_string()))?;
    if let Some(e) = embedded_error(&v) {
        return Err(e);
    }
    let rows = v
        .get("data")
        .or_else(|| v.get("models"))
        .and_then(|d| d.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(rows
        .iter()
        .filter_map(|m| {
            m.get("id")
                .and_then(|i| i.as_str())
                .or_else(|| m.get("name").and_then(|n| n.as_str()))
        })
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
        .collect())
}

/// 构建 `/embeddings` 请求体（input 为文本数组，sidecar 口径）。
pub fn build_embedding_body(model: &str, texts: &[&str]) -> Value {
    json!({ "model": model, "input": texts })
}

/// 解析 `/embeddings` 响应：按 index 排序、校验数量与向量形态、
/// L2 归一化（与 sidecar embedRemote 一致，余弦检索可直接点积）。
/// `expected` 为请求文本数。
pub fn parse_embedding_response(body: &str, expected: usize) -> Result<Vec<Vec<f32>>, ModelError> {
    let v: Value = serde_json::from_str(body).map_err(|_| {
        ModelError::Parse("embedding 接口返回不是 JSON，已降级本地哈希向量".to_string())
    })?;
    if let Some(e) = embedded_error(&v) {
        return Err(e);
    }
    let mut rows: Vec<(usize, &Value)> = v
        .get("data")
        .and_then(|d| d.as_array())
        .map(|arr| {
            arr.iter()
                .enumerate()
                .map(|(i, row)| {
                    (
                        row.get("index")
                            .and_then(|x| x.as_u64())
                            .unwrap_or(i as u64) as usize,
                        row,
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    rows.sort_by_key(|(index, _)| *index);
    let bad =
        || ModelError::Parse("embedding 接口返回向量数量不对，已降级本地哈希向量".to_string());
    if rows.len() != expected {
        return Err(bad());
    }
    let mut out = Vec::with_capacity(rows.len());
    for (_, row) in rows {
        let emb = row
            .get("embedding")
            .and_then(|e| e.as_array())
            .ok_or_else(bad)?;
        let mut vec: Vec<f32> = Vec::with_capacity(emb.len());
        for x in emb {
            vec.push(x.as_f64().ok_or_else(bad)? as f32);
        }
        if vec.is_empty() {
            return Err(bad());
        }
        let norm = vec.iter().map(|x| x * x).sum::<f32>().sqrt();
        let norm = if norm == 0.0 { 1.0 } else { norm };
        out.push(vec.iter().map(|x| x / norm).collect());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_body_omits_unset_options() {
        let msgs = vec![ChatMessage::system("s"), ChatMessage::user("hi")];
        let body = build_chat_body("deepseek-chat", &msgs, true, &ChatOptions::default());
        assert_eq!(body["model"], "deepseek-chat");
        assert_eq!(body["stream"], true);
        assert_eq!(body["messages"][1]["content"], "hi");
        assert!(
            body.get("temperature").is_none(),
            "未设 temperature 不进请求体"
        );
        assert!(body.get("stream_options").is_none());

        let opts = ChatOptions {
            temperature: Some(0.7),
            max_tokens: Some(512),
            include_usage: true,
            reasoning_effort: Some(ReasoningEffort::High),
        };
        let body = build_chat_body("m", &msgs, true, &opts);
        assert_eq!(body["temperature"], 0.7);
        assert_eq!(body["max_tokens"], 512);
        assert_eq!(body["stream_options"]["include_usage"], true);
        // 推理参数由 client 层按厂商映射，纯构建层不塞假字段。
        assert!(body.get("reasoning_effort").is_none());
        // 非流式不带 stream_options
        let body = build_chat_body("m", &msgs, false, &opts);
        assert!(body.get("stream_options").is_none());
    }

    #[test]
    fn usage_cache_shapes_normalized_no_vendor_branch() {
        // OpenAI/Kimi/Qwen 形：details.cached_tokens
        let u = Usage::from_value(&json!({
            "prompt_tokens": 2000, "completion_tokens": 10,
            "prompt_tokens_details": {"cached_tokens": 1500}
        })).unwrap();
        assert_eq!(u.cached_tokens, Some(1500));
        assert_eq!(u.cache_hit_rate(), Some(0.75));
        // DeepSeek 形：hit/miss 明报
        let u = Usage::from_value(&json!({
            "prompt_tokens": 2000, "completion_tokens": 10,
            "prompt_cache_hit_tokens": 1800,
            "prompt_cache_miss_tokens": 200
        })).unwrap();
        assert_eq!(u.cached_tokens, Some(1800));
        assert_eq!(u.cache_miss_tokens, Some(200));
        // Anthropic 兼容网关形：input 不含缓存读/写，总量相加
        let u = Usage::from_value(&json!({
            "input_tokens": 300, "output_tokens": 10,
            "cache_read_input_tokens": 1500,
            "cache_creation_input_tokens": 200
        })).unwrap();
        assert_eq!(u.prompt_tokens, Some(2000));
        assert_eq!(u.cached_tokens, Some(1500));
        assert_eq!(u.cache_creation_tokens, Some(200));
        assert_eq!(u.completion_tokens, Some(10));
        // 未上报缓存字段：None 不编造 0 命中
        let u = Usage::from_value(&json!({
            "prompt_tokens": 100, "completion_tokens": 5
        })).unwrap();
        assert_eq!(u.cached_tokens, None);
        assert_eq!(u.cache_hit_rate(), None);
    }

    #[test]
    fn parse_completion_string_and_parts_content() {
        let body = r#"{"model":"deepseek-chat","choices":[{"message":{"role":"assistant","content":"你好","reasoning_content":"想了想"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13}}"#;
        let c = parse_chat_completion(body).unwrap();
        assert_eq!(c.text, "你好");
        assert_eq!(c.reasoning_content, "想了想");
        assert_eq!(c.finish_reason.as_deref(), Some("stop"));
        assert_eq!(c.usage.unwrap().total_tokens, Some(13));

        let body = r#"{"choices":[{"message":{"content":[{"type":"text","text":"甲"},{"type":"text","text":"乙"}]}}]}"#;
        assert_eq!(parse_chat_completion(body).unwrap().text, "甲乙");

        assert!(matches!(
            parse_chat_completion("not json"),
            Err(ModelError::Parse(_))
        ));
        assert!(matches!(
            parse_chat_completion(r#"{"error":{"message":"quota exceeded"}}"#),
            Err(ModelError::Http { status: 502, .. })
        ));
        assert!(parse_chat_completion(r#"{"choices":[]}"#).is_err());
    }

    #[test]
    fn tool_calls_parse_body_and_message_wire() {
        // 只报工具调用、正文为空不是空回复
        let body = r#"{"choices":[{"message":{"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"alpha__echo","arguments":"{\"text\":\"hi\"}"}},{"type":"function","function":{"name":"alpha__fail","arguments":{"x":1}}},{"type":"function","function":{"arguments":"{}"}}]},"finish_reason":"tool_calls"}]}"#;
        let c = parse_chat_completion(body).unwrap();
        assert_eq!(c.tool_calls.len(), 2, "缺 name 的条目丢弃");
        assert_eq!(c.tool_calls[0].id, "call_1");
        assert_eq!(c.tool_calls[0].arguments, r#"{"text":"hi"}"#);
        assert_eq!(c.tool_calls[1].id, "memchain_call_1", "缺 id 补序号");
        assert_eq!(c.tool_calls[1].arguments, r#"{"x":1}"#, "对象形 arguments 转字符串");
        assert_eq!(c.finish_reason.as_deref(), Some("tool_calls"));

        // 工具表进请求体；空工具表不带字段
        let msgs = vec![
            ChatMessage::user("hi"),
            ChatMessage::assistant_tool_calls("", &c.tool_calls[..1]),
            ChatMessage::tool_result("call_1", "echo:hi"),
        ];
        let tools = vec![json!({"type":"function","function":{"name":"alpha__echo","parameters":{"type":"object"}}})];
        let body = build_chat_body_with_tools("m", &msgs, &ChatOptions::default(), &tools);
        assert_eq!(body["tools"][0]["function"]["name"], "alpha__echo");
        assert_eq!(body["tool_choice"], "auto");
        assert_eq!(body["messages"][1]["tool_calls"][0]["function"]["name"], "alpha__echo");
        assert_eq!(body["messages"][2]["role"], "tool");
        assert_eq!(body["messages"][2]["tool_call_id"], "call_1");
        // 普通消息不带工具字段（不认字段的提供商不受影响）
        assert!(body["messages"][0].get("tool_calls").is_none());
        assert!(body["messages"][0].get("tool_call_id").is_none());
        let body = build_chat_body_with_tools("m", &msgs[..1], &ChatOptions::default(), &[]);
        assert!(body.get("tools").is_none() && body.get("tool_choice").is_none());
    }

    #[test]
    fn parse_chunk_delta_done_and_usage_only_frame() {
        let chunk = parse_chat_chunk(
            r#"{"choices":[{"delta":{"role":"assistant","content":"你"},"finish_reason":null}]}"#,
        )
        .unwrap()
        .unwrap();
        assert_eq!(chunk.content, "你");
        assert_eq!(chunk.finish_reason, None);

        let chunk = parse_chat_chunk(
            r#"{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"total_tokens":42}}"#,
        )
        .unwrap()
        .unwrap();
        assert_eq!(chunk.finish_reason.as_deref(), Some("stop"));
        assert_eq!(chunk.usage.unwrap().total_tokens, Some(42));

        assert!(parse_chat_chunk("[DONE]").unwrap().is_none());
        assert!(parse_chat_chunk("  ").unwrap().is_none());
        assert!(parse_chat_chunk("{oops").is_err());
        assert!(matches!(
            parse_chat_chunk(r#"{"error":{"message":"rate limited"}}"#),
            Err(ModelError::Http { .. })
        ));
        // Anthropic 式 type:error / 只有 message+code 的错误帧不吞
        for frame in [
            r#"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#,
            r#"{"type":"error","message":"stream broke"}"#,
            r#"{"message":"quota exceeded","code":"insufficient_quota"}"#,
        ] {
            let e = parse_chat_chunk(frame).unwrap_err();
            assert!(e.to_string().contains("模型接口报错"), "{frame} -> {e}");
        }
        assert!(sse_error_event(r#"{"message":"boom"}"#)
            .to_string()
            .contains("boom"));
        assert!(sse_error_event("plain failure")
            .to_string()
            .contains("plain failure"));
        assert!(sse_error_event("").to_string().contains("error 事件"));
        // 空回复不是成功
        assert!(parse_chat_completion(
            r#"{"choices":[{"message":{"content":""},"finish_reason":"stop"}]}"#
        )
        .is_err());
    }

    #[test]
    fn parse_models_data_or_models_field() {
        let body = r#"{"data":[{"id":"deepseek-chat"},{"id":"deepseek-reasoner"},{"name":"fallback"},{"id":""},{}]}"#;
        assert_eq!(
            parse_model_list(body).unwrap(),
            vec!["deepseek-chat", "deepseek-reasoner", "fallback"]
        );
        let body = r#"{"models":[{"name":"llama3.1"}]}"#;
        assert_eq!(parse_model_list(body).unwrap(), vec!["llama3.1"]);
        assert!(parse_model_list("nope").is_err());
        assert_eq!(parse_model_list(r#"{"data":[]}"#).unwrap().len(), 0);
    }

    #[test]
    fn embedding_body_and_response_normalized_sorted() {
        let body = build_embedding_body("text-embedding-3-small", &["甲", "乙"]);
        assert_eq!(body["model"], "text-embedding-3-small");
        assert_eq!(body["input"][1], "乙");

        // index 乱序也要按 index 还原；向量 L2 归一化
        let resp = r#"{"data":[{"index":1,"embedding":[0,2]},{"index":0,"embedding":[3,4]}]}"#;
        let vecs = parse_embedding_response(resp, 2).unwrap();
        assert!((vecs[0][0] - 0.6).abs() < 1e-6);
        assert!((vecs[0][1] - 0.8).abs() < 1e-6);
        assert_eq!(vecs[1], vec![0.0, 1.0]);

        // 数量不对 / 非 JSON → Parse（文案含降级提示，sidecar 口径）
        let e = parse_embedding_response(resp, 3).unwrap_err();
        assert!(e.to_string().contains("降级本地哈希向量"));
        assert!(parse_embedding_response("nope", 1).is_err());
        assert!(parse_embedding_response(r#"{"data":[{"embedding":"x"}]}"#, 1).is_err());
    }
}
