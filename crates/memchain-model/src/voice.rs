//! 语音上下文偏置（contextual biasing / 热词）纯逻辑，口径对齐
//! sidecar `/api/voice/*`：固定专有名词 + 上下文抽词作转写 prompt，
//! 同音词表纠错，转写模型挑选。sidecar 退役后由 Rust 直接服务。

pub const VOICE_FIXED_TERMS: &[&str] = &[
    "忆链",
    "MemChain",
    "链式记忆控制台",
    "TAG",
    "RAG",
    "SLC",
    "记错本",
    "提示词优化",
    "多智能体协同",
    "DeepSeek",
    "DSH",
    "凌盾研习社",
    "济南职业学院",
];

const VOICE_VARIANTS: &[(&str, &[&str])] = &[
    ("忆链", &["记忆链", "一链", "意链", "亿链", "易链", "忆练"]),
    (
        "MemChain",
        &["mem chain", "memory chain", "梦chain", "memchain"],
    ),
    ("链式记忆控制台", &["链式控制台", "链式记忆控制太"]),
    ("记错本", &["记错版", "记错表"]),
    ("提示词优化", &["提示词优话", "提示词油画"]),
    ("多智能体协同", &["多智能体鞋同", "多智能体协通"]),
    ("凌盾研习社", &["凌盾研习射", "灵盾研习社"]),
];

/// 组热词表：固定词 + 调用方 extra + 上下文里《》引号词与英文专名，去重封顶 40。
pub fn voice_hotwords(context: &str, extra: &[String]) -> Vec<String> {
    let mut terms: Vec<String> = VOICE_FIXED_TERMS.iter().map(|s| s.to_string()).collect();
    let push = |t: &str, terms: &mut Vec<String>| {
        let t = t.trim();
        if t.chars().count() >= 2 && t.chars().count() <= 24 && !terms.iter().any(|x| x == t) {
            terms.push(t.to_string());
        }
    };
    for e in extra {
        push(e, &mut terms);
    }
    // 《》「」“” 引号内词
    let mut cur: Option<String> = None;
    for ch in context.chars() {
        match ch {
            '《' | '「' | '“' => cur = Some(String::new()),
            '》' | '」' | '”' => {
                if let Some(t) = cur.take() {
                    push(&t, &mut terms);
                }
            }
            _ => {
                if let Some(t) = cur.as_mut() {
                    t.push(ch);
                }
            }
        }
    }
    // 英文专名 token
    let mut tok = String::new();
    for ch in context.chars().chain(std::iter::once(' ')) {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            tok.push(ch);
        } else {
            if tok.len() >= 3 && tok.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) {
                push(&tok.clone(), &mut terms);
            }
            tok.clear();
        }
    }
    terms.truncate(40);
    terms
}

/// 转写 prompt：Whisper 类模型把 prompt 作前文上下文偏置拼写（上限约 224 token）。
pub fn transcription_prompt(hotwords: &[String]) -> String {
    let s = format!("以下是中文对话，可能出现这些词：{}。", hotwords.join("、"));
    s.chars().take(380).collect()
}

/// 同音/近音词表纠错，返回 (纠正后文本, 修正清单)。
pub fn correct_voice_text(text: &str) -> (String, Vec<String>) {
    let mut out = text.to_string();
    let mut fixes = Vec::new();
    for (term, vars) in VOICE_VARIANTS {
        for v in *vars {
            if out.contains(v) {
                out = out.replace(v, term);
                fixes.push(format!("{v}→{term}"));
            }
        }
    }
    (out, fixes)
}

/// 挑转写模型：提供商模型列表里找 whisper/transcribe/asr 类，
/// 没有则按已知厂商默认（OpenAI/Groq/硅基流动），再没有返回 None。
pub fn pick_stt_model(models: &[String], base_url: &str) -> Option<String> {
    let hit = models.iter().find(|id| {
        let l = id.to_lowercase();
        [
            "whisper",
            "transcribe",
            "asr",
            "paraformer",
            "sensevoice",
            "funasr",
        ]
        .iter()
        .any(|k| l.contains(k))
    });
    if let Some(m) = hit {
        return Some(m.clone());
    }
    if base_url.contains("api.openai.com") {
        Some("whisper-1".into())
    } else if base_url.contains("api.groq.com") {
        Some("whisper-large-v3-turbo".into())
    } else if base_url.contains("siliconflow") {
        Some("FunAudioLLM/SenseVoiceSmall".into())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hotwords_fixed_and_context() {
        let hw = voice_hotwords("我们在聊《忆链》与 DeepSeek 模型", &[]);
        assert!(hw.contains(&"忆链".to_string()));
        assert!(hw.contains(&"MemChain".to_string()));
        assert!(hw.contains(&"DeepSeek".to_string()));
        assert!(hw.len() <= 40);
    }

    #[test]
    fn correct_homophones() {
        let (text, fixes) = correct_voice_text("记忆链的记错版");
        assert_eq!(text, "忆链的记错本");
        assert_eq!(fixes.len(), 2);
    }

    #[test]
    fn pick_stt() {
        assert_eq!(
            pick_stt_model(&["chat".into(), "whisper-1".into()], "https://x/v1"),
            Some("whisper-1".into())
        );
        assert_eq!(
            pick_stt_model(&["chat".into()], "https://api.openai.com/v1"),
            Some("whisper-1".into())
        );
        assert_eq!(
            pick_stt_model(&["chat".into()], "https://api.deepseek.com/v1"),
            None
        );
    }

    #[test]
    fn prompt_contains_terms() {
        let p = transcription_prompt(&voice_hotwords("", &[]));
        assert!(p.contains("忆链") && p.contains("链式记忆控制台"));
    }
}

// ---------- 转写调用（sidecar transcribeWithProvider 口径） ----------

use std::fmt;

/// 转写失败：status/reason 与 sidecar `/api/voice/transcribe` 逐项一致
/// （422 stt_unsupported/stt_empty、502 stt_upstream_<码>/stt_network）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscribeError {
    pub status: u16,
    pub reason: String,
    pub message: String,
    /// 上游 5xx/网络类可重试一次（sidecar 口径）。
    pub retryable: bool,
}

impl TranscribeError {
    pub fn new(status: u16, reason: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            reason: reason.into(),
            message: message.into(),
            retryable: false,
        }
    }
}

impl fmt::Display for TranscribeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for TranscribeError {}

/// 一次转写结果（纠错前原文；纠错由调用方 correct_voice_text 做，
/// 与 sidecar 路由分工一致）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Transcription {
    pub text: String,
    pub model: String,
    pub prompt: String,
}

/// mime → 文件扩展名（sidecar 口径：mp4/m4a→m4a、ogg、wav，其余 webm）。
pub fn audio_ext(mime: &str) -> &'static str {
    let m = mime.to_lowercase();
    if m.contains("mp4") || m.contains("m4a") {
        "m4a"
    } else if m.contains("ogg") {
        "ogg"
    } else if m.contains("wav") {
        "wav"
    } else {
        "webm"
    }
}

/// 组 multipart/form-data 正文（纯函数，不引入 reqwest multipart 特性）：
/// file/model/language=zh/prompt/temperature=0，字段顺序与 sidecar 一致。
/// 返回 (content-type 头值, 正文)。
pub fn build_transcription_multipart(
    audio: &[u8],
    mime: &str,
    model: &str,
    prompt: &str,
    boundary: &str,
) -> (String, Vec<u8>) {
    let mime = if mime.is_empty() { "audio/webm" } else { mime };
    let mut body: Vec<u8> = Vec::with_capacity(audio.len() + 512);
    let field = |name: &str, value: &str, body: &mut Vec<u8>| {
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n")
                .as_bytes(),
        );
    };
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"voice.{}\"\r\nContent-Type: {mime}\r\n\r\n",
            audio_ext(mime)
        )
        .as_bytes(),
    );
    body.extend_from_slice(audio);
    body.extend_from_slice(b"\r\n");
    field("model", model, &mut body);
    field("language", "zh", &mut body);
    field("prompt", prompt, &mut body);
    field("temperature", "0", &mut body);
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

/// 解析转写响应：JSON 取 text， 非 JSON 按纯文本（sidecar 口径）；
/// 空文本 → 422 stt_empty。
pub fn parse_transcription_response(
    body: &str,
    model: &str,
    prompt: &str,
) -> Result<Transcription, TranscribeError> {
    let text = match serde_json::from_str::<serde_json::Value>(body) {
        Ok(v) => v
            .get("text")
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .trim()
            .to_string(),
        Err(_) => body.trim().to_string(),
    };
    if text.is_empty() {
        return Err(TranscribeError::new(
            422,
            "stt_empty",
            "转写没识别到文字，靠近麦克风再录一次",
        ));
    }
    Ok(Transcription {
        text,
        model: model.to_string(),
        prompt: prompt.to_string(),
    })
}

/// 上游非 2xx → 转写错误（sidecar hint 口径；5xx 可重试）。
pub fn transcription_http_error(provider_id: &str, status: u16, body: &str) -> TranscribeError {
    let message = match status {
        401 | 403 => "转写接口密钥不对，检查设置 → 模型里的密钥".to_string(),
        404 => format!(
            "提供商 {provider_id} 没有转写接口（/audio/transcriptions），换带转写的提供商或用浏览器识别"
        ),
        _ => format!("转写接口 {status}：{}", crate::error::excerpt(body, 200)),
    };
    TranscribeError {
        status: 502,
        reason: format!("stt_upstream_{status}"),
        message,
        retryable: status >= 500,
    }
}

#[cfg(test)]
mod transcribe_tests {
    use super::*;

    #[test]
    fn multipart_shape_and_ext() {
        assert_eq!(audio_ext("audio/mp4"), "m4a");
        assert_eq!(audio_ext("audio/ogg; codecs=opus"), "ogg");
        assert_eq!(audio_ext("audio/wav"), "wav");
        assert_eq!(audio_ext("audio/webm"), "webm");
        assert_eq!(audio_ext(""), "webm");
        let (ct, body) = build_transcription_multipart(
            b"\x1a\x45\xdf\xa3fake-audio",
            "audio/webm",
            "whisper-1",
            "以下是中文对话",
            "BOUNDARY",
        );
        assert_eq!(ct, "multipart/form-data; boundary=BOUNDARY");
        let text = String::from_utf8_lossy(&body);
        assert!(
            text.contains("name=\"file\"; filename=\"voice.webm\""),
            "{text}"
        );
        assert!(text.contains("Content-Type: audio/webm"));
        assert!(text.contains("name=\"model\"\r\n\r\nwhisper-1"));
        assert!(text.contains("name=\"language\"\r\n\r\nzh"));
        assert!(text.contains("name=\"prompt\"\r\n\r\n以下是中文对话"));
        assert!(text.contains("name=\"temperature\"\r\n\r\n0"));
        assert!(text.ends_with("--BOUNDARY--\r\n"));
        assert!(body.windows(10).any(|w| w == b"fake-audio"));
    }

    #[test]
    fn parse_response_and_http_errors() {
        let r = parse_transcription_response(r#"{"text":" 忆链你好 "}"#, "whisper-1", "p").unwrap();
        assert_eq!(r.text, "忆链你好");
        // 非 JSON 按纯文本；空 → 422 stt_empty
        assert_eq!(
            parse_transcription_response("纯文本结果", "m", "p")
                .unwrap()
                .text,
            "纯文本结果"
        );
        let e = parse_transcription_response(r#"{"text":"  "}"#, "m", "p").unwrap_err();
        assert_eq!((e.status, e.reason.as_str()), (422, "stt_empty"));

        let e = transcription_http_error("deepseek", 404, "not found");
        assert_eq!(e.reason, "stt_upstream_404");
        assert!(e.message.contains("没有转写接口"));
        assert!(!e.retryable);
        let e = transcription_http_error("openai", 401, "");
        assert!(e.message.contains("密钥不对"));
        let e = transcription_http_error("openai", 503, "busy");
        assert!(e.retryable && e.message.contains("转写接口 503"));
    }
}
