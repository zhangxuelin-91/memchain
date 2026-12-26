//! 模型层：内置提供商目录与默认上下文窗口（第一阶段纯逻辑）
//! + OpenAI 兼容调用（第二阶段）：流式 SSE 对话、非流式对话、
//! 拉模型列表、embedding。口径对齐 sidecar 的 chatComplete /
//! `/api/chat` / `/api/models/fetch` / embedRemote。
//!
//! 传输层用 reqwest 阻塞客户端 + rustls（真 TLS，非 std 裸 HTTP）；
//! 请求构建/响应解析/SSE 解析都是纯函数，可离线测；客户端本身
//! 以回环 mock 服务器做集成测试。

pub mod b64;
pub mod client;
pub mod effort;
pub mod error;
pub mod mail;
pub mod probe;
pub mod sse;
pub mod types;
pub mod voice;

pub use client::{
    chat_timeout_for, HttpRequestSpec, OpenAiClient, ProviderConfig, ResolvedProvider,
    STREAM_IDLE_TIMEOUT,
};
pub use effort::{apply_reasoning_effort, EffortOutcome, ReasoningEffort};
pub use error::ModelError;
pub use mail::{send_mail, smtp_dialogue, MailError, MailMessage, SmtpConfig};
pub use probe::{probe_models, ProbeOutcome};
pub use sse::{parse_sse, SseEvent, SseParser};
pub use types::{
    build_chat_body, build_chat_body_with_tools, build_embedding_body, parse_chat_chunk,
    parse_chat_completion, parse_embedding_response, parse_model_list, sse_error_event,
    ChatChunk, ChatCompletion, ChatMessage, ChatOptions, ToolCall, Usage,
};

/// 内置目录提供商默认 API 地址（OpenAI 兼容），与 sidecar CATALOG_BASE
/// 逐项一致。用户在设置里填了自定义地址时以自定义为准。
pub const CATALOG_BASE: &[(&str, &str)] = &[
    ("deepseek", "https://api.deepseek.com/v1"),
    ("openai", "https://api.openai.com/v1"),
    ("moonshot", "https://api.moonshot.cn/v1"),
    ("kimi", "https://api.moonshot.cn/v1"),
    ("zhipu", "https://open.bigmodel.cn/api/paas/v4"),
    ("glm", "https://open.bigmodel.cn/api/paas/v4"),
    ("qwen", "https://dashscope.aliyuncs.com/compatible-mode/v1"),
    (
        "dashscope",
        "https://dashscope.aliyuncs.com/compatible-mode/v1",
    ),
    ("anthropic", "https://api.anthropic.com/v1"),
    ("ollama", "http://127.0.0.1:11434/v1"),
    ("siliconflow", "https://api.siliconflow.cn/v1"),
    ("openrouter", "https://openrouter.ai/api/v1"),
    ("groq", "https://api.groq.com/openai/v1"),
    ("xai", "https://api.x.ai/v1"),
    (
        "google",
        "https://generativelanguage.googleapis.com/v1beta/openai",
    ),
    (
        "gemini",
        "https://generativelanguage.googleapis.com/v1beta/openai",
    ),
    ("cerebras", "https://api.cerebras.ai/v1"),
    ("mistral", "https://api.mistral.ai/v1"),
    ("huggingface", "https://router.huggingface.co/v1"),
    ("together", "https://api.together.xyz/v1"),
    ("fireworks", "https://api.fireworks.ai/inference/v1"),
    ("nvidia", "https://integrate.api.nvidia.com/v1"),
];

/// 目录默认地址（id 大小写不敏感，与 sidecar 一致）。
pub fn catalog_base(provider_id: &str) -> Option<&'static str> {
    let id = provider_id.to_lowercase();
    CATALOG_BASE.iter().find(|(k, _)| *k == id).map(|(_, v)| *v)
}

/// 解析提供商实际 API 地址：自定义地址优先（去首尾空白与尾部斜杠），
/// 为空时回落目录默认；都无则空串（调用方据此报「没有 API 地址」）。
/// 对应 sidecar baseUrlOf。
pub fn base_url_of(provider_id: &str, custom_base_url: &str) -> String {
    let u = custom_base_url.trim().trim_end_matches('/');
    if !u.is_empty() {
        return u.to_string();
    }
    catalog_base(provider_id).unwrap_or("").to_string()
}

/// 是否本地地址（无密钥也可调用，sidecar 对 127.0.0.1/localhost 放行）。
pub fn is_local_base(base_url: &str) -> bool {
    base_url.contains("127.0.0.1") || base_url.contains("localhost")
}

/// 未知模型时的保守默认上下文窗口（token）。只是 UI/预算估算的兜底值，
/// 不是对任何厂商的承诺；已知模型族走下表。
pub const DEFAULT_CONTEXT_WINDOW: u64 = 32_768;

/// 已知模型族默认上下文窗口（按模型名前缀匹配，小写）。
/// 数值取各厂商公开规格的保守档，用于 SLC 预算与注入量估算；
/// 厂商调规格时改这里一处。
const MODEL_WINDOWS: &[(&str, u64)] = &[
    ("gpt-4o", 128_000),
    ("gpt-4.1", 1_000_000),
    ("o1", 200_000),
    ("o3", 200_000),
    ("o4", 200_000),
    ("claude", 200_000),
    ("deepseek", 128_000),
    ("kimi", 128_000),
    ("moonshot", 128_000),
    ("glm-4", 128_000),
    ("qwen", 131_072),
    ("gemini", 1_000_000),
    ("llama", 128_000),
];

/// 模型默认上下文窗口估算：先按模型名前缀匹配已知族，
/// 再按提供商给保守档（ollama 本地模型窗口普遍较小），
/// 都不认识时返回 [`DEFAULT_CONTEXT_WINDOW`]。
pub fn default_context_window(provider_id: &str, model: &str) -> u64 {
    let m = model.to_lowercase();
    // 取最长前缀匹配，避免 "o1" 误吞更具体的条目
    let mut best: Option<(usize, u64)> = None;
    for (prefix, window) in MODEL_WINDOWS {
        if m.starts_with(prefix) && best.map_or(true, |(len, _)| prefix.len() > len) {
            best = Some((prefix.len(), *window));
        }
    }
    if let Some((_, window)) = best {
        return window;
    }
    match provider_id.to_lowercase().as_str() {
        "ollama" => 8_192,
        "anthropic" => 200_000,
        "google" | "gemini" => 1_000_000,
        _ => DEFAULT_CONTEXT_WINDOW,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_and_base_url_resolution() {
        assert_eq!(base_url_of("deepseek", ""), "https://api.deepseek.com/v1");
        assert_eq!(
            base_url_of("DeepSeek", "  https://example.com/v1///  "),
            "https://example.com/v1",
            "自定义优先且去尾斜杠"
        );
        assert_eq!(base_url_of("unknown-provider", ""), "");
        assert_eq!(base_url_of("ollama", ""), "http://127.0.0.1:11434/v1");
        assert!(is_local_base("http://127.0.0.1:11434/v1"));
        assert!(!is_local_base("https://api.deepseek.com/v1"));
    }

    #[test]
    fn context_window_defaults() {
        assert_eq!(default_context_window("openai", "gpt-4o-mini"), 128_000);
        assert_eq!(
            default_context_window("anthropic", "claude-sonnet-4"),
            200_000
        );
        assert_eq!(default_context_window("deepseek", "deepseek-chat"), 128_000);
        assert_eq!(default_context_window("ollama", "some-local-model"), 8_192);
        assert_eq!(
            default_context_window("custom", "totally-unknown"),
            DEFAULT_CONTEXT_WINDOW
        );
    }
}
