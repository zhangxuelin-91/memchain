//! 模型调用错误与映射。文案口径与 sidecar 一致：
//! 配置问题（未配置/无地址/无密钥）→ 400 类，用户可自行修复；
//! 上游接口/网络/解析问题 → 502 类。错误文本可直接作 UI hint 展示，
//! 绝不包含密钥。

use std::fmt;

/// 一次模型调用的失败。`Display` 即给用户看的平实原因（sidecar hint 口径）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelError {
    /// 配置问题：提供商未配置、没有 API 地址、没有可用密钥、参数缺失。
    /// 对应 sidecar `resolveProvider` 抛的 status 400。
    Config(String),
    /// 上游返回非 2xx。`message` 已按上下文拼好（如「模型接口 401：…」），
    /// 正文只保留截断摘录，不回吐整页 HTML。
    Http { status: u16, message: String },
    /// 连接/超时/TLS 等传输层失败（sidecar fetch 抛错口径）。
    Transport(String),
    /// 上游返回了无法解析或结构不对的内容。
    Parse(String),
    /// 调用方取消（剪枝/早停，0.7.5 B3）：在途调用被放弃，
    /// 不是模型故障，不记健康账、不切替补。
    Cancelled,
}

impl ModelError {
    /// 对外 HTTP 状态码口径（sidecar：配置 400，上游问题 502）。
    pub fn status_code(&self) -> u16 {
        match self {
            ModelError::Config(_) => 400,
            ModelError::Cancelled => 499,
            _ => 502,
        }
    }

    /// 上游真实状态码（容灾分类用）：Http 原样（429/402/401…），
    /// 配置 400，传输/解析 502。不能一律压成 502，否则前端分不清
    /// 限流（该切备用）与请求本身有问题（切了也白切）。
    pub fn upstream_status(&self) -> u16 {
        match self {
            ModelError::Http { status, .. } => *status,
            ModelError::Cancelled => 499,
            ModelError::Config(_) => 400,
            _ => 502,
        }
    }

    /// 是否配置问题（UI 可引导用户去设置 → 模型修复）。
    pub fn is_config(&self) -> bool {
        matches!(self, ModelError::Config(_))
    }
    pub fn is_cancelled(&self) -> bool {
        matches!(self, ModelError::Cancelled)
    }
}

impl fmt::Display for ModelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ModelError::Config(m) | ModelError::Transport(m) | ModelError::Parse(m) => {
                f.write_str(m)
            }
            ModelError::Http { message, .. } => f.write_str(message),
            ModelError::Cancelled => f.write_str("已取消（cancelled，剪枝/早停）"),
        }
    }
}

impl std::error::Error for ModelError {}

/// 截断到至多 `max_chars` 个字符（按 char 边界，不切碎中文），
/// 与 sidecar `text.slice(0, 300)` 的意图一致。
pub(crate) fn excerpt(text: &str, max_chars: usize) -> String {
    let t = text.trim();
    if t.chars().count() <= max_chars {
        return t.to_string();
    }
    t.chars().take(max_chars).collect()
}

/// 从上游错误正文里提取可读原因：优先 OpenAI 兼容的
/// `{"error":{"message":…}}`（也有厂商把 error 直接放字符串），
/// 否则用正文摘录。
pub(crate) fn upstream_reason(body: &str, max_chars: usize) -> String {
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(body) {
        if let Some(msg) = v
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
        {
            return excerpt(msg, max_chars);
        }
        if let Some(msg) = v.get("error").and_then(|e| e.as_str()) {
            return excerpt(msg, max_chars);
        }
        if let Some(msg) = v.get("message").and_then(|m| m.as_str()) {
            return excerpt(msg, max_chars);
        }
    }
    excerpt(body, max_chars)
}

/// 非 2xx → ModelError。`context` 是 sidecar 各处的前缀口径：
/// 对话「模型接口」、拉模型「拉取失败」、embedding「embedding 接口」。
#[allow(dead_code)] // 无 Retry-After 的旧入口，单测与回退路径保留
pub(crate) fn http_error(context: &str, status: u16, body: &str, max_chars: usize) -> ModelError {
    http_error_retry(context, status, body, max_chars, None)
}

/// 带 Retry-After 的非 2xx 映射（第9轮限流）：响应头秒数优先，
/// 其次正文 error.retry_after / retry_after_ms；拼进错误串
/// 「（Retry-After: Ns）」供替补层解析冷却，不提前撞限流。
/// 封顶 3600s，畸形/HTTP-date 形态忽略不猜。
pub(crate) fn http_error_retry(
    context: &str,
    status: u16,
    body: &str,
    max_chars: usize,
    retry_after_secs: Option<u64>,
) -> ModelError {
    let reason = upstream_reason(body, max_chars);
    let mut message = if reason.is_empty() {
        format!("{context} {status}")
    } else {
        format!("{context} {status}：{reason}")
    };
    let secs = retry_after_secs
        .filter(|v| *v > 0)
        .or_else(|| body_retry_after_secs(body));
    if let Some(secs) = secs {
        message.push_str(&format!("（Retry-After: {}s）", secs.min(3600)));
    }
    ModelError::Http { status, message }
}

fn body_retry_after_secs(body: &str) -> Option<u64> {
    let v = serde_json::from_str::<serde_json::Value>(body).ok()?;
    let err = v.get("error");
    let pick = |o: Option<&serde_json::Value>, k: &str| {
        o.and_then(|x| x.get(k)).and_then(|x| x.as_f64())
    };
    if let Some(ms) = pick(err, "retry_after_ms").or_else(|| pick(Some(&v), "retry_after_ms")) {
        if ms > 0.0 {
            return Some(((ms / 1000.0).ceil() as u64).max(1));
        }
    }
    let secs = pick(err, "retry_after").or_else(|| pick(Some(&v), "retry_after"))?;
    if secs > 0.0 {
        Some((secs.ceil() as u64).max(1))
    } else {
        None
    }
}

/// reqwest 错误 → ModelError。`context` 如「模型接口连接失败」；
/// 超时单独点明，方便用户判断是网络还是模型慢。
pub(crate) fn transport_error(context: &str, e: &reqwest::Error) -> ModelError {
    if e.is_timeout() {
        ModelError::Transport(format!("{context}：请求超时，检查网络或稍后重试"))
    } else if e.is_connect() {
        ModelError::Transport(format!("{context}：连接不上接口地址，检查 API 地址与网络"))
    } else {
        // reqwest 的 Display 只含 URL 与原因分类，不含请求头/密钥
        ModelError::Transport(format!("{context}：{e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_code_mapping_matches_sidecar() {
        assert_eq!(ModelError::Config("x".into()).status_code(), 400);
        assert_eq!(
            ModelError::Http {
                status: 401,
                message: "m".into()
            }
            .status_code(),
            502
        );
        assert_eq!(ModelError::Transport("x".into()).status_code(), 502);
        assert_eq!(ModelError::Parse("x".into()).status_code(), 502);
        // 容灾分类要真实上游状态：429 不能被压成 502
        assert_eq!(
            ModelError::Http {
                status: 429,
                message: "m".into()
            }
            .upstream_status(),
            429
        );
        assert_eq!(ModelError::Transport("x".into()).upstream_status(), 502);
        assert!(ModelError::Config("x".into()).is_config());
    }

    #[test]
    fn http_error_extracts_provider_message() {
        let body =
            r#"{"error":{"message":"Incorrect API key provided","type":"invalid_request_error"}}"#;
        let e = http_error("模型接口", 401, body, 300);
        assert_eq!(e.to_string(), "模型接口 401：Incorrect API key provided");
        // 非 JSON 正文走摘录
        let e = http_error("拉取失败", 502, "<html>Bad Gateway</html>", 200);
        assert_eq!(e.to_string(), "拉取失败 502：<html>Bad Gateway</html>");
        // 空正文只留状态码
        let e = http_error("模型接口", 500, "", 300);
        assert_eq!(e.to_string(), "模型接口 500");
    }

    #[test]
    fn http_error_carries_retry_after() {
        // 响应头优先
        let e = http_error_retry(
            "模型接口", 429,
            r#"{"error":{"message":"slow down","retry_after":5}}"#, 300, Some(120));
        assert_eq!(
            e.to_string(),
            "模型接口 429：slow down（Retry-After: 120s）");
        // 无头时读正文 retry_after_ms
        let e = http_error(
            "模型接口", 429,
            r#"{"error":{"message":"slow down","retry_after_ms":90500}}"#, 300);
        assert!(e.to_string().contains("Retry-After: 91s"), "{e}");
        // 封顶 3600、零/负忽略
        let e = http_error_retry("模型接口", 429, "", 300, Some(99999));
        assert!(e.to_string().contains("Retry-After: 3600s"), "{e}");
        let e = http_error_retry("模型接口", 429, "", 300, Some(0));
        assert_eq!(e.to_string(), "模型接口 429");
    }

    #[test]
    fn excerpt_never_splits_characters() {
        let s = "忆".repeat(400);
        let out = excerpt(&s, 300);
        assert_eq!(out.chars().count(), 300);
        assert_eq!(excerpt("  短  ", 300), "短");
    }
}
