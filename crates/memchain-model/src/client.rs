//! OpenAI 兼容阻塞式客户端（reqwest + rustls）。
//!
//! 超时口径（0.6.4 长推理自适应无硬停）：对话按推理档
//! 自适应（极低/低 180s、中/未选 600s、高 1200s、极高
//! 2700s），流式同口径（旧固定 180s 硬掐长推理）；
//! 拉模型/embedding 20s 不变。
//! 阻塞 API：调用方须在阻塞线程里用（Tauri 侧 `spawn_blocking`），
//! 不要在 async 运行时的工作线程上直接调用。

use std::collections::VecDeque;
use std::fmt;
use std::io::Read;
use std::time::Duration;

use crate::effort::apply_reasoning_effort;
use crate::error::{http_error_retry, transport_error, ModelError};
use crate::sse::SseParser;
use crate::types::{
    build_chat_body, build_chat_body_with_tools, build_embedding_body, parse_chat_chunk,
    parse_chat_completion, parse_embedding_response, parse_model_list, sse_error_event,
    ChatChunk, ChatCompletion, ChatMessage, ChatOptions,
};
use crate::voice::{
    build_transcription_multipart, parse_transcription_response, pick_stt_model,
    transcription_http_error, transcription_prompt, TranscribeError, Transcription,
};
use crate::{base_url_of, is_local_base};

/// 旧固定对话超时（0.6.4 起仅作低档下限口径，实际按
/// 推理档自适应，见 [`chat_timeout_for`]）。
pub const CHAT_TIMEOUT: Duration = Duration::from_secs(180);
/// 流式最长档超时（极高推理档）：与 chat_timeout_for
/// 同口径按档自适应，不再固定 180s 硬掐长推理。
pub const STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(2700);
pub const STREAM_TIMEOUT: Duration = STREAM_IDLE_TIMEOUT;

/// 对话超时按推理档自适应：档越高允许静默思考越久。
pub fn chat_timeout_for(opts: &ChatOptions) -> Duration {
    use crate::ReasoningEffort::*;
    Duration::from_secs(match opts.reasoning_effort {
        Some(Minimal) | Some(Low) => 180,
        Some(Medium) | None => 600,
        Some(High) => 1200,
        Some(XHigh) => 2700,
    })
}
pub const MODELS_TIMEOUT: Duration = Duration::from_secs(20);
pub const EMBEDDING_TIMEOUT: Duration = Duration::from_secs(20);
pub const TRANSCRIBE_TIMEOUT: Duration = Duration::from_secs(60);

/// 提供商连接配置。`custom_base_url` 为空时回落内置目录地址；
/// 密钥只进 Authorization 头，Debug 输出脱敏。
#[derive(Clone)]
pub struct ProviderConfig {
    pub provider_id: String,
    pub custom_base_url: String,
    pub api_key: Option<String>,
}

impl ProviderConfig {
    pub fn new(
        provider_id: impl Into<String>,
        custom_base_url: impl Into<String>,
        api_key: Option<String>,
    ) -> Self {
        Self {
            provider_id: provider_id.into(),
            custom_base_url: custom_base_url.into(),
            api_key: api_key.filter(|k| !k.is_empty()),
        }
    }

    /// 解析并校验（sidecar resolveProvider 口径）：无地址、无密钥
    /// （本地地址除外）都是 Config 错误，文案可直接给用户看。
    pub fn resolve(&self) -> Result<ResolvedProvider, ModelError> {
        let base = base_url_of(&self.provider_id, &self.custom_base_url);
        if base.is_empty() {
            return Err(ModelError::Config(format!(
                "提供商 {} 没有 API 地址：自定义提供商需填写 API 地址",
                self.provider_id
            )));
        }
        if self.api_key.is_none() && !is_local_base(&base) {
            return Err(ModelError::Config(format!(
                "提供商 {} 没有可用密钥：在设置 → 模型重新保存一次密钥（密钥存本地凭据文件，不进数据库）",
                self.provider_id
            )));
        }
        Ok(ResolvedProvider {
            provider_id: self.provider_id.clone(),
            base_url: base,
            api_key: self.api_key.clone(),
        })
    }
}

impl fmt::Debug for ProviderConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProviderConfig")
            .field("provider_id", &self.provider_id)
            .field("custom_base_url", &self.custom_base_url)
            .field("api_key", &self.api_key.as_ref().map(|_| "…（已设置）"))
            .finish()
    }
}

/// 校验通过的连接参数（地址已解析、密钥按需存在）。
#[derive(Clone)]
pub struct ResolvedProvider {
    /// 配置里的提供商 id（推理等级按厂商映射时用；自定义
    /// 地址指向已知厂商时 effort 模块也会按域名识别）。
    pub provider_id: String,
    pub base_url: String,
    pub api_key: Option<String>,
}

impl fmt::Debug for ResolvedProvider {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ResolvedProvider")
            .field("provider_id", &self.provider_id)
            .field("base_url", &self.base_url)
            .field("api_key", &self.api_key.as_ref().map(|_| "…（已设置）"))
            .finish()
    }
}

/// 一次 HTTP 请求的完整规格（请求构建的纯产物，便于测试与审计）。
/// Debug 对 Authorization 脱敏。
#[derive(Clone, PartialEq, Eq)]
pub struct HttpRequestSpec {
    pub method: &'static str,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

impl fmt::Debug for HttpRequestSpec {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let headers: Vec<(&str, &str)> = self
            .headers
            .iter()
            .map(|(k, v)| {
                if k.eq_ignore_ascii_case("authorization") {
                    (k.as_str(), "Bearer …（脱敏）")
                } else {
                    (k.as_str(), v.as_str())
                }
            })
            .collect();
        f.debug_struct("HttpRequestSpec")
            .field("method", &self.method)
            .field("url", &self.url)
            .field("headers", &headers)
            .field("body", &self.body)
            .finish()
    }
}

impl ResolvedProvider {
    fn spec(&self, method: &'static str, path: &str, body: Option<String>) -> HttpRequestSpec {
        let mut headers = Vec::new();
        if body.is_some() {
            headers.push(("content-type".to_string(), "application/json".to_string()));
        }
        if let Some(key) = &self.api_key {
            headers.push(("authorization".to_string(), format!("Bearer {key}")));
        }
        HttpRequestSpec {
            method,
            url: format!("{}{}", self.base_url, path),
            headers,
            body,
        }
    }

    pub fn chat_request(
        &self,
        model: &str,
        messages: &[ChatMessage],
        stream: bool,
        opts: &ChatOptions,
    ) -> HttpRequestSpec {
        let mut body = build_chat_body(model, messages, stream, opts);
        // 推理等级按厂商/模型映射成真参数（普通流式与工具环
        // 共用此路，多智能体每路也经此发出）。
        if let Some(effort) = opts.reasoning_effort {
            apply_reasoning_effort(
                &mut body,
                &self.provider_id,
                &self.base_url,
                model,
                effort,
            );
        }
        self.spec("POST", "/chat/completions", Some(body.to_string()))
    }

    /// 带工具表的非流式对话请求（MCP 工具环轮次）。
    pub fn chat_tools_request(
        &self,
        model: &str,
        messages: &[ChatMessage],
        opts: &ChatOptions,
        tools: &[serde_json::Value],
    ) -> HttpRequestSpec {
        let mut body = build_chat_body_with_tools(model, messages, opts, tools);
        if let Some(effort) = opts.reasoning_effort {
            apply_reasoning_effort(
                &mut body,
                &self.provider_id,
                &self.base_url,
                model,
                effort,
            );
        }
        self.spec("POST", "/chat/completions", Some(body.to_string()))
    }

    pub fn models_request(&self) -> HttpRequestSpec {
        self.spec("GET", "/models", None)
    }

    pub fn embedding_request(&self, model: &str, texts: &[&str]) -> HttpRequestSpec {
        let body = build_embedding_body(model, texts).to_string();
        self.spec("POST", "/embeddings", Some(body))
    }
}

/// OpenAI 兼容客户端。一个提供商一个实例；内部连接池可复用，
/// `Clone` 便宜（reqwest Client 本身是 Arc）。
#[derive(Clone)]
pub struct OpenAiClient {
    http: reqwest::blocking::Client,
    provider: ResolvedProvider,
}

impl OpenAiClient {
    pub fn new(config: &ProviderConfig) -> Result<Self, ModelError> {
        let provider = config.resolve()?;
        let http = reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .build()
            .map_err(|e| ModelError::Transport(format!("HTTP 客户端初始化失败：{e}")))?;
        Ok(Self { http, provider })
    }

    /// 注入现成 reqwest 客户端（自定义代理/连接池，或测试）。
    pub fn with_http(http: reqwest::blocking::Client, provider: ResolvedProvider) -> Self {
        Self { http, provider }
    }

    pub fn base_url(&self) -> &str {
        &self.provider.base_url
    }

    fn send(
        &self,
        spec: &HttpRequestSpec,
        timeout: Duration,
        context: &str,
    ) -> Result<reqwest::blocking::Response, ModelError> {
        let method = if spec.method == "GET" {
            reqwest::Method::GET
        } else {
            reqwest::Method::POST
        };
        let mut req = self.http.request(method, &spec.url).timeout(timeout);
        for (k, v) in &spec.headers {
            req = req.header(k, v);
        }
        if let Some(body) = &spec.body {
            req = req.body(body.clone());
        }
        req.send().map_err(|e| transport_error(context, &e))
    }

    /// 发请求并读完整正文；非 2xx 按上下文映射错误
    /// （`err_context`/`err_excerpt` 对齐 sidecar 各处前缀与截断长度）。
    fn retry_after_secs(resp: &reqwest::blocking::Response) -> Option<u64> {
        resp.headers()
            .get(reqwest::header::RETRY_AFTER)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|v| *v > 0)
    }

    fn send_text(
        &self,
        spec: &HttpRequestSpec,
        timeout: Duration,
        conn_context: &str,
        err_context: &str,
        err_excerpt: usize,
    ) -> Result<String, ModelError> {
        let mut resp = self.send(spec, timeout, conn_context)?;
        let status = resp.status().as_u16();
        let retry_after = Self::retry_after_secs(&resp);
        let mut bytes = Vec::new();
        resp.read_to_end(&mut bytes)
            .map_err(|e| ModelError::Transport(format!("{conn_context}：读取响应失败（{e}）")))?;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        if !(200..300).contains(&status) {
            return Err(http_error_retry(
                err_context, status, &text, err_excerpt, retry_after));
        }
        Ok(text)
    }

    /// 非流式对话（sidecar chatComplete）。
    pub fn chat_complete(
        &self,
        model: &str,
        messages: &[ChatMessage],
        opts: &ChatOptions,
    ) -> Result<ChatCompletion, ModelError> {
        let spec = self.provider.chat_request(model, messages, false, opts);
        let text = self.send_text(&spec, chat_timeout_for(opts), "模型接口连接失败", "模型接口", 300)?;
        parse_chat_completion(&text)
    }

    /// 带工具表的非流式对话（MCP 工具环）：结果带
    /// `tool_calls`，调用方执行后以 tool 消息回注再调。
    /// 提供商不支持 tools 时上游会报错，原样透传不假装。
    pub fn chat_complete_with_tools(
        &self,
        model: &str,
        messages: &[ChatMessage],
        opts: &ChatOptions,
        tools: &[serde_json::Value],
    ) -> Result<ChatCompletion, ModelError> {
        let spec = self.provider.chat_tools_request(model, messages, opts, tools);
        let text = self.send_text(&spec, chat_timeout_for(opts), "模型接口连接失败", "模型接口", 300)?;
        parse_chat_completion(&text)
    }

    /// 流式对话：返回增量迭代器，逐块产出 [`ChatChunk`]；
    /// `[DONE]` 后结束。连接/上游非 2xx 在此处就报错，
    /// 中途断流以迭代器里的 Err 产出一次后结束。
    pub fn chat_stream(
        &self,
        model: &str,
        messages: &[ChatMessage],
        opts: &ChatOptions,
    ) -> Result<ChatStream, ModelError> {
        self.chat_stream_timeout(model, messages, opts, chat_timeout_for(opts))
    }

    fn chat_stream_timeout(
        &self,
        model: &str,
        messages: &[ChatMessage],
        opts: &ChatOptions,
        total_timeout: Duration,
    ) -> Result<ChatStream, ModelError> {
        let spec = self.provider.chat_request(model, messages, true, opts);
        let mut resp = self.send(&spec, total_timeout, "模型接口连接失败")?;
        let status = resp.status().as_u16();
        if !(200..300).contains(&status) {
            let retry_after = Self::retry_after_secs(&resp);
            let mut bytes = Vec::new();
            let _ = resp.read_to_end(&mut bytes);
            let text = String::from_utf8_lossy(&bytes);
            return Err(http_error_retry(
                "模型接口", status, &text, 300, retry_after));
        }
        Ok(ChatStream {
            resp,
            parser: SseParser::new(),
            pending: VecDeque::new(),
            done: false,
            saw_terminal: false,
            saw_content: false,
        })
    }

    /// 可取消执行（0.7.5 B3）：请求在独立线程跑，cancel
    /// 置位后 ≤10ms 返回 Cancelled，不等整段超时（600–
    /// 2700s）。诚实边界：reqwest blocking 无 abort 句柄，
    /// 底层 socket/上游生成被放弃而非真掐断，响应丢弃、
    /// 线程在原超时后自灭；本路墙钟与汇总不再被绑架。
    /// cancel 已置位时根本不发请求。
    fn run_cancellable<T: Send + 'static>(
        cancel: &std::sync::atomic::AtomicBool,
        f: impl FnOnce() -> Result<T, ModelError> + Send + 'static,
    ) -> Result<T, ModelError> {
        use std::sync::atomic::Ordering;
        if cancel.load(Ordering::SeqCst) {
            return Err(ModelError::Cancelled);
        }
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || { let _ = tx.send(f()); });
        loop {
            match rx.recv_timeout(Duration::from_millis(10)) {
                Ok(r) => return r,
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if cancel.load(Ordering::SeqCst) {
                        return Err(ModelError::Cancelled);
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(ModelError::Transport(
                        "模型接口连接失败：调用线程异常退出".to_string()));
                }
            }
        }
    }

    /// 非流式对话可取消版（剪枝/早停真达在途调用）。
    pub fn chat_complete_cancellable(
        &self,
        model: &str,
        messages: &[ChatMessage],
        opts: &ChatOptions,
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<ChatCompletion, ModelError> {
        let client = self.clone();
        let (model, messages, opts) =
            (model.to_string(), messages.to_vec(), opts.clone());
        Self::run_cancellable(cancel, move || {
            client.chat_complete(&model, &messages, &opts)
        })
    }

    /// 工具环单轮可取消版：工具环非流式整轮最长绑架墙钟
    /// 的一环，cancel 置位即刻返回。
    pub fn chat_complete_with_tools_cancellable(
        &self,
        model: &str,
        messages: &[ChatMessage],
        opts: &ChatOptions,
        tools: &[serde_json::Value],
        cancel: &std::sync::atomic::AtomicBool,
    ) -> Result<ChatCompletion, ModelError> {
        let client = self.clone();
        let (model, messages, opts, tools) = (model.to_string(),
            messages.to_vec(), opts.clone(), tools.to_vec());
        Self::run_cancellable(cancel, move || {
            client.chat_complete_with_tools(&model, &messages, &opts, &tools)
        })
    }

    /// 流式可取消版：reader 线程逐 chunk 转 channel，迭代
    /// 器 50ms 轮询 cancel 与 idle（无 chunk 静默超推理档
    /// 超时判 idle 断流）；cancel 置位即刻产出 Cancelled
    /// 而非阻塞在 socket read。总时长放宽（长流不被总
    /// 超时掐），静默上限与旧总超时同口径。
    pub fn chat_stream_cancellable(
        &self,
        model: &str,
        messages: &[ChatMessage],
        opts: &ChatOptions,
        cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    ) -> CancellableChatStream {
        let client = self.clone();
        let (model, messages, opts) =
            (model.to_string(), messages.to_vec(), opts.clone());
        let idle = chat_timeout_for(&opts);
        let (tx, rx) = std::sync::mpsc::sync_channel(64);
        std::thread::spawn(move || {
            match client.chat_stream_timeout(&model, &messages, &opts,
                Duration::from_secs(7200)) {
                Ok(stream) => {
                    for chunk in stream {
                        if tx.send(chunk).is_err() { break; }
                    }
                }
                Err(e) => { let _ = tx.send(Err(e)); }
            }
        });
        CancellableChatStream {
            rx, cancel, idle,
            last_chunk: std::time::Instant::now(), done: false,
        }
    }

    /// 语音转写（sidecar transcribeWithProvider）：按提供商模型列表/
    /// 已知厂商默认挑 whisper 类模型（`explicit_model` 优先），
    /// 带热词 prompt 上传 multipart；上游 5xx/网络失败自动重试一次
    /// （间隔 800ms，与 sidecar 一致）。错误带 status/reason 口径。
    pub fn transcribe(
        &self,
        provider_id: &str,
        explicit_model: Option<&str>,
        known_models: &[String],
        audio: &[u8],
        mime: &str,
        hotwords: &[String],
    ) -> Result<Transcription, TranscribeError> {
        let model = explicit_model
            .map(|m| m.trim())
            .filter(|m| !m.is_empty())
            .map(|m| m.to_string())
            .or_else(|| pick_stt_model(known_models, &self.provider.base_url))
            .ok_or_else(|| {
                TranscribeError::new(
                    422,
                    "stt_unsupported",
                    format!(
                        "提供商 {provider_id} 没有语音转写模型：在设置 → 模型给它添加 whisper 类模型，或换 OpenAI/Groq/硅基流动等带转写的提供商"
                    ),
                )
            })?;
        let prompt = transcription_prompt(hotwords);
        let mut last_err: Option<TranscribeError> = None;
        for attempt in 0..2 {
            match self.transcribe_once(provider_id, &model, &prompt, audio, mime) {
                Ok(r) => return Ok(r),
                Err(e) => {
                    let retryable = e.retryable;
                    last_err = Some(e);
                    if !retryable || attempt == 1 {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(800));
                }
            }
        }
        let e = last_err.unwrap();
        if e.reason == "stt_network" {
            return Err(TranscribeError::new(
                502,
                "stt_network",
                "语音转写服务器连不上（已自动重试一次），录音还在，点「重新转写」或检查网络",
            ));
        }
        Err(e)
    }

    fn transcribe_once(
        &self,
        provider_id: &str,
        model: &str,
        prompt: &str,
        audio: &[u8],
        mime: &str,
    ) -> Result<Transcription, TranscribeError> {
        // boundary：进程+时刻+长度拼的唯一串，不与音频内容冲突即可
        let boundary = format!(
            "memchain-voice-{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
            audio.len()
        );
        let (content_type, body) =
            build_transcription_multipart(audio, mime, model, prompt, &boundary);
        let mut req = self
            .http
            .post(format!("{}/audio/transcriptions", self.provider.base_url))
            .timeout(TRANSCRIBE_TIMEOUT)
            .header("content-type", content_type)
            .body(body);
        if let Some(key) = &self.provider.api_key {
            req = req.header("authorization", format!("Bearer {key}"));
        }
        let mut resp = req.send().map_err(|e| TranscribeError {
            status: 502,
            reason: "stt_network".to_string(),
            message: format!("语音转写连接失败：{e}"),
            retryable: true,
        })?;
        let status = resp.status().as_u16();
        let mut bytes = Vec::new();
        resp.read_to_end(&mut bytes).map_err(|e| TranscribeError {
            status: 502,
            reason: "stt_network".to_string(),
            message: format!("语音转写读取响应失败：{e}"),
            retryable: true,
        })?;
        let text = String::from_utf8_lossy(&bytes).into_owned();
        if !(200..300).contains(&status) {
            return Err(transcription_http_error(provider_id, status, &text));
        }
        parse_transcription_response(&text, model, prompt)
    }

    /// 拉模型列表（sidecar /api/models/fetch）。
    pub fn list_models(&self) -> Result<Vec<String>, ModelError> {
        let spec = self.provider.models_request();
        let text = self.send_text(
            &spec,
            MODELS_TIMEOUT,
            "拉取模型列表连接失败",
            "拉取失败",
            200,
        )?;
        parse_model_list(&text)
    }

    /// embedding（sidecar embedRemote）：返回 L2 归一化向量，顺序与输入一致。
    /// 空输入直接返回空，不打接口。
    pub fn embed(&self, model: &str, texts: &[&str]) -> Result<Vec<Vec<f32>>, ModelError> {
        if texts.is_empty() {
            return Ok(Vec::new());
        }
        let spec = self.provider.embedding_request(model, texts);
        let text = self.send_text(
            &spec,
            EMBEDDING_TIMEOUT,
            "embedding 接口连接失败",
            "embedding 接口",
            200,
        )?;
        parse_embedding_response(&text, texts.len())
    }
}

/// 流式对话增量迭代器。drop 即断开连接（上游停止生成）。
pub struct ChatStream {
    resp: reqwest::blocking::Response,
    parser: SseParser,
    pending: VecDeque<Result<ChatChunk, ModelError>>,
    done: bool,
    /// 已收到正常终局标记（[DONE] 或 finish_reason）。EOF 时
    /// 没有它 = 中途断流，不能当完整回复假成功。
    saw_terminal: bool,
    saw_content: bool,
}

impl ChatStream {
    /// 把已解析的 SSE 事件转成待产出的 chunk（跳过 [DONE]/空帧，
    /// 解析错误作为 Err 入队并标记结束）。
    fn enqueue(&mut self, events: Vec<crate::sse::SseEvent>) {
        for ev in events {
            if self.done {
                // 已终局（[DONE]/错误）后的帧一律丢弃：错误后
                // 再产出内容会让调用方先报错又收到正文。
                break;
            }
            // 厂商以 SSE event: error 中断：事件名即错误信号，
            // data 形态各异（JSON/纯文本/空）都如实透传。
            if ev
                .event
                .as_deref()
                .map(|e| e.trim().eq_ignore_ascii_case("error"))
                .unwrap_or(false)
            {
                self.pending.push_back(Err(sse_error_event(&ev.data)));
                self.done = true;
                break;
            }
            match parse_chat_chunk(&ev.data) {
                Ok(Some(chunk)) => {
                    if chunk.finish_reason.is_some() {
                        self.saw_terminal = true;
                    }
                    if !chunk.content.is_empty() || !chunk.reasoning_content.is_empty() {
                        self.saw_content = true;
                    }
                    if !chunk.is_empty() {
                        self.pending.push_back(Ok(chunk));
                    }
                }
                Ok(None) => {
                    if ev.data.trim() == "[DONE]" {
                        self.saw_terminal = true;
                        self.done = true;
                    }
                }
                Err(e) => {
                    self.pending.push_back(Err(e));
                    self.done = true;
                }
            }
        }
    }
}

impl Iterator for ChatStream {
    type Item = Result<ChatChunk, ModelError>;

    fn next(&mut self) -> Option<Self::Item> {
        loop {
            if let Some(item) = self.pending.pop_front() {
                return Some(item);
            }
            if self.done {
                return None;
            }
            let mut buf = [0u8; 8192];
            match self.resp.read(&mut buf) {
                Ok(0) => {
                    // EOF：冲刷最后一帧；没有 [DONE]/finish_reason
                    // 终局标记就是中途断流（或空流），如实报错，
                    // 不把半截/空回复当完整成功。
                    let events = self.parser.finish();
                    self.enqueue(events);
                    if !self.done && !self.saw_terminal {
                        self.pending.push_back(Err(ModelError::Transport(
                            if self.saw_content {
                                "模型接口连接失败：流式回复中途中断（未收到结束标记），已收到的内容不完整，请重试"
                                    .to_string()
                            } else {
                                "模型接口连接失败：流式回复没有返回内容就中断了，请重试"
                                    .to_string()
                            },
                        )));
                    }
                    self.done = true;
                }
                Ok(n) => {
                    let events = self.parser.feed(&buf[..n]);
                    self.enqueue(events);
                }
                Err(e) => {
                    self.done = true;
                    return Some(Err(ModelError::Transport(format!(
                        "模型接口连接失败：流式读取中断（{e}）"
                    ))));
                }
            }
        }
    }
}

/// 可取消流式迭代器（见 chat_stream_cancellable）。
pub struct CancellableChatStream {
    rx: std::sync::mpsc::Receiver<Result<ChatChunk, ModelError>>,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    idle: Duration,
    last_chunk: std::time::Instant,
    done: bool,
}

impl Iterator for CancellableChatStream {
    type Item = Result<ChatChunk, ModelError>;
    fn next(&mut self) -> Option<Self::Item> {
        use std::sync::atomic::Ordering;
        if self.done { return None; }
        loop {
            if self.cancel.load(Ordering::SeqCst) {
                self.done = true;
                return Some(Err(ModelError::Cancelled));
            }
            match self.rx.recv_timeout(Duration::from_millis(50)) {
                Ok(item) => {
                    self.last_chunk = std::time::Instant::now();
                    if item.is_err() { self.done = true; }
                    return Some(item);
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                    if self.last_chunk.elapsed() >= self.idle {
                        self.done = true;
                        return Some(Err(ModelError::Transport(format!(
                            "模型接口连接失败：流式回复静默超过 {}s（idle 超时），请重试",
                            self.idle.as_secs()))));
                    }
                }
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                    self.done = true;
                    return None;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::thread;

    /// 一次性回环 mock 服务器：收一个请求（记录请求行/头/体），
    /// 按给定状态与正文回复。返回 (base_url, 接收请求文本的句柄)。
    fn mock_server(
        status: u16,
        content_type: &str,
        body: String,
    ) -> (String, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let content_type = content_type.to_string();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut request = String::new();
            let mut content_length = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                if let Some(v) = line.to_lowercase().strip_prefix("content-length:") {
                    content_length = v.trim().parse().unwrap_or(0);
                }
                request.push_str(&line);
            }
            if content_length > 0 {
                let mut buf = vec![0u8; content_length];
                reader.read_exact(&mut buf).unwrap();
                request.push_str(&String::from_utf8_lossy(&buf));
            }
            let reason = if status == 200 { "OK" } else { "Error" };
            let resp = format!(
                "HTTP/1.1 {status} {reason}\r\ncontent-type: {content_type}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
            request
        });
        (format!("http://{addr}/v1"), handle)
    }

    fn client_for(base: &str) -> OpenAiClient {
        // 本地地址无密钥也可调用（ollama 口径）
        OpenAiClient::new(&ProviderConfig::new("custom", base, None)).unwrap()
    }

    #[test]
    fn config_resolution_and_key_rules() {
        // 目录地址回落 + 无密钥报错（非本地）
        let cfg = ProviderConfig::new("deepseek", "", None);
        let e = cfg.resolve().unwrap_err();
        assert!(e.is_config());
        assert!(e.to_string().contains("没有可用密钥"));
        // 有密钥通过，地址为目录默认
        let cfg = ProviderConfig::new("deepseek", "", Some("sk-test".into()));
        assert_eq!(
            cfg.resolve().unwrap().base_url,
            "https://api.deepseek.com/v1"
        );
        // 未知提供商无地址
        let cfg = ProviderConfig::new("nope", "", Some("k".into()));
        assert!(cfg
            .resolve()
            .unwrap_err()
            .to_string()
            .contains("没有 API 地址"));
        // 本地地址无密钥放行
        let cfg = ProviderConfig::new("ollama", "", None);
        assert!(cfg.resolve().is_ok());
        // Debug 不漏密钥
        let cfg = ProviderConfig::new("deepseek", "", Some("sk-secret-value".into()));
        assert!(!format!("{cfg:?}").contains("sk-secret-value"));
    }

    /// 慢服务器：收请求后睡 delay 再回复（取消测试用）。
    fn slow_server(delay_ms: u64, body: String) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            let mut content_length = 0usize;
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap() == 0 { break; }
                if let Some(v) = line.to_ascii_lowercase()
                    .strip_prefix("content-length:") {
                    content_length = v.trim().parse().unwrap_or(0);
                }
                if line == "\r\n" { break; }
            }
            let mut buf = vec![0u8; content_length];
            let _ = reader.read_exact(&mut buf);
            thread::sleep(std::time::Duration::from_millis(delay_ms));
            let resp = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n{}",
                body.len(), body);
            let _ = stream.write_all(resp.as_bytes());
        });
        format!("http://{addr}/v1")
    }

    #[test]
    fn cancellable_complete_returns_promptly_on_cancel() {
        // B3：上游 10s 不回，cancel 后 ≤2s 返回 Cancelled，
        // 不等整段超时绑架墙钟
        let base = slow_server(10_000,
            r#"{"choices":[{"message":{"content":"hi"}}]}"#.to_string());
        let cancel = std::sync::atomic::AtomicBool::new(false);
        let t0 = std::time::Instant::now();
        let client = client_for(&base);
        let cancel_ref = &cancel;
        let result = std::thread::scope(|scope| {
            let h = scope.spawn(|| client.chat_complete_cancellable(
                "m1", &[ChatMessage::user("hi")],
                &ChatOptions::default(), cancel_ref));
            thread::sleep(std::time::Duration::from_millis(150));
            cancel.store(true, std::sync::atomic::Ordering::SeqCst);
            h.join().unwrap()
        });
        assert!(result.unwrap_err().is_cancelled());
        assert!(t0.elapsed() < std::time::Duration::from_secs(2),
            "取消应即刻返回，实际 {:?}", t0.elapsed());
        // cancel 已置位不发请求直接取消
        let r = client_for(&base).chat_complete_cancellable(
            "m1", &[ChatMessage::user("hi")],
            &ChatOptions::default(), &cancel);
        assert!(r.unwrap_err().is_cancelled());
    }

    #[test]
    fn cancellable_stream_cancel_and_chunks() {
        // 流式：先收 chunk，cancel 后迭代器即刻产出
        // Cancelled 而非阻塞 socket read
        let sse = "data: {\"choices\":[{\"delta\":{\"content\":\"你\"}}]}\n\n";
        let base = slow_server(0, sse.to_string());
        let cancel = std::sync::Arc::new(
            std::sync::atomic::AtomicBool::new(true));
        let mut stream = client_for(&base).chat_stream_cancellable(
            "m1", &[ChatMessage::user("hi")],
            &ChatOptions::default(), cancel);
        let t0 = std::time::Instant::now();
        let first = stream.next().unwrap();
        assert!(first.unwrap_err().is_cancelled());
        assert!(t0.elapsed() < std::time::Duration::from_secs(2));
        assert!(stream.next().is_none());
    }

    #[test]
    fn chat_timeout_adapts_to_reasoning_effort() {
        // 0.6.4 长推理无硬停：档越高静默思考额度越长，
        // 流式只有读空闲上限、无总时限
        let at = |e| chat_timeout_for(&ChatOptions {
            reasoning_effort: e, ..ChatOptions::default() }).as_secs();
        assert_eq!(at(Some(crate::ReasoningEffort::Minimal)), 180);
        assert_eq!(at(Some(crate::ReasoningEffort::Low)), 180);
        assert_eq!(at(Some(crate::ReasoningEffort::Medium)), 600);
        assert_eq!(at(None), 600);
        assert_eq!(at(Some(crate::ReasoningEffort::High)), 1200);
        assert_eq!(at(Some(crate::ReasoningEffort::XHigh)), 2700);
        assert_eq!(STREAM_IDLE_TIMEOUT.as_secs(), 2700);
    }

    #[test]
    fn request_spec_shape_and_redaction() {
        let provider = ResolvedProvider {
            provider_id: "deepseek".into(),
            base_url: "https://api.deepseek.com/v1".into(),
            api_key: Some("sk-secret-value".into()),
        };
        let spec = provider.chat_request(
            "deepseek-chat",
            &[ChatMessage::user("hi")],
            true,
            &ChatOptions::default(),
        );
        assert_eq!(spec.method, "POST");
        assert_eq!(spec.url, "https://api.deepseek.com/v1/chat/completions");
        assert!(spec
            .headers
            .iter()
            .any(|(k, v)| k == "authorization" && v == "Bearer sk-secret-value"));
        assert!(
            !format!("{spec:?}").contains("sk-secret-value"),
            "Debug 必须脱敏"
        );
        assert_eq!(
            provider.models_request().url,
            "https://api.deepseek.com/v1/models"
        );
        assert_eq!(
            provider.embedding_request("m", &["x"]).url,
            "https://api.deepseek.com/v1/embeddings"
        );
        // 推理等级经 client 层按厂商映射：DeepSeek 极高→max、
        // 中档显式发 high（不再省略/压档）；工具环同路。
        for (effort, want) in [
            (crate::ReasoningEffort::Minimal, "none"),
            (crate::ReasoningEffort::Medium, "high"),
            (crate::ReasoningEffort::XHigh, "max"),
        ] {
            let opts = ChatOptions {
                reasoning_effort: Some(effort),
                ..ChatOptions::default()
            };
            let spec = provider.chat_request(
                "deepseek-v4-flash",
                &[ChatMessage::user("hi")],
                false,
                &opts,
            );
            let body: serde_json::Value =
                serde_json::from_str(spec.body.as_deref().unwrap()).unwrap();
            assert_eq!(body["reasoning_effort"], want, "{effort:?}");
            let spec = provider.chat_tools_request(
                "deepseek-v4-flash",
                &[ChatMessage::user("hi")],
                &opts,
                &[],
            );
            let body: serde_json::Value =
                serde_json::from_str(spec.body.as_deref().unwrap()).unwrap();
            assert_eq!(body["reasoning_effort"], want, "工具环 {effort:?}");
        }
    }

    #[test]
    fn chat_complete_against_mock_server() {
        let (base, handle) = mock_server(
            200,
            "application/json",
            r#"{"choices":[{"message":{"content":"你好，忆链"},"finish_reason":"stop"}],"usage":{"total_tokens":9}}"#.into(),
        );
        let out = client_for(&base)
            .chat_complete("m1", &[ChatMessage::user("hi")], &ChatOptions::default())
            .unwrap();
        assert_eq!(out.text, "你好，忆链");
        let request = handle.join().unwrap();
        assert!(
            request.starts_with("POST /v1/chat/completions"),
            "{request}"
        );
        assert!(request.contains("\"stream\":false"), "{request}");
    }

    #[test]
    fn chat_stream_against_mock_server() {
        let sse = concat!(
            ": heartbeat\n\n",
            "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"忆\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"链\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n\n",
        );
        let (base, handle) = mock_server(200, "text/event-stream", sse.into());
        let stream = client_for(&base)
            .chat_stream("m1", &[ChatMessage::user("hi")], &ChatOptions::default())
            .unwrap();
        let chunks: Vec<ChatChunk> = stream.map(|r| r.unwrap()).collect();
        let text: String = chunks.iter().map(|c| c.content.as_str()).collect();
        assert_eq!(text, "忆链");
        assert_eq!(
            chunks.last().unwrap().finish_reason.as_deref(),
            Some("stop")
        );
        let request = handle.join().unwrap();
        assert!(request.contains("\"stream\":true"), "{request}");
    }

    #[test]
    fn chat_stream_error_event_and_truncation_not_swallowed() {
        let collect = |sse: &str| -> Vec<Result<ChatChunk, ModelError>> {
            let (base, _h) = mock_server(200, "text/event-stream", sse.into());
            client_for(&base)
                .chat_stream("m1", &[ChatMessage::user("hi")], &ChatOptions::default())
                .unwrap()
                .collect()
        };
        // event: error（data 无 error 字段）如实透传，错误后内容不再产出
        let out = collect(concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"半\"}}]}\n\n",
            "event: error\ndata: {\"message\":\"upstream overloaded\"}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"截\"}}]}\n\n",
            "data: [DONE]\n\n",
        ));
        assert_eq!(out.len(), 2, "{out:?}");
        assert!(out[1]
            .as_ref()
            .unwrap_err()
            .to_string()
            .contains("overloaded"));
        // data 内嵌 error 帧
        let out = collect("data: {\"error\":{\"message\":\"rate limited\"}}\n\n");
        assert_eq!(out.len(), 1);
        assert!(out[0]
            .as_ref()
            .unwrap_err()
            .to_string()
            .contains("rate limited"));
        // 中途断流：有内容无终局标记 -> Err，不是假成功
        let out = collect("data: {\"choices\":[{\"delta\":{\"content\":\"半截\"}}]}\n\n");
        assert_eq!(out.len(), 2, "{out:?}");
        assert!(out[1]
            .as_ref()
            .unwrap_err()
            .to_string()
            .contains("中途中断"));
        // 空流 EOF -> Err
        let out = collect("");
        assert_eq!(out.len(), 1);
        assert!(out[0].is_err());
        // 无 [DONE] 但有 finish_reason = 正常终局
        let out = collect(
            "data: {\"choices\":[{\"delta\":{\"content\":\"好\"},\"finish_reason\":\"stop\"}]}\n\n",
        );
        assert_eq!(out.len(), 1);
        assert!(out[0].is_ok());
    }

    #[test]
    fn chat_stream_non_2xx_surfaces_provider_message() {
        let (base, _h) = mock_server(
            429,
            "application/json",
            r#"{"error":{"message":"too many requests"}}"#.into(),
        );
        let e = client_for(&base)
            .chat_stream("m1", &[ChatMessage::user("hi")], &ChatOptions::default())
            .err()
            .unwrap();
        assert_eq!(e.to_string(), "模型接口 429：too many requests");
    }

    #[test]
    fn upstream_error_mapped_with_provider_message() {
        let (base, _h) = mock_server(
            401,
            "application/json",
            r#"{"error":{"message":"Incorrect API key"}}"#.into(),
        );
        let e = client_for(&base)
            .chat_complete("m1", &[ChatMessage::user("hi")], &ChatOptions::default())
            .unwrap_err();
        assert_eq!(e.to_string(), "模型接口 401：Incorrect API key");
        assert_eq!(e.status_code(), 502);
    }

    #[test]
    fn transcribe_against_mock_server_and_unsupported() {
        let (base, handle) = mock_server(
            200,
            "application/json",
            r#"{"text":"忆链的链式记忆控制台"}"#.into(),
        );
        let hotwords = crate::voice::voice_hotwords("", &[]);
        let out = client_for(&base)
            .transcribe(
                "custom",
                None,
                &["whisper-1".to_string()],
                b"fake-audio",
                "audio/webm",
                &hotwords,
            )
            .unwrap();
        assert_eq!(out.text, "忆链的链式记忆控制台");
        assert_eq!(out.model, "whisper-1");
        assert!(out.prompt.contains("忆链"));
        let request = handle.join().unwrap();
        assert!(
            request.starts_with("POST /v1/audio/transcriptions"),
            "{request}"
        );
        assert!(
            request.contains("multipart/form-data; boundary="),
            "{request}"
        );
        assert!(request.contains("filename=\"voice.webm\""), "{request}");
        assert!(request.contains("fake-audio"), "{request}");

        // 无转写模型 → 422 stt_unsupported，不打接口
        let e = client_for("http://127.0.0.1:1/v1")
            .transcribe(
                "deepseek",
                None,
                &["deepseek-chat".to_string()],
                b"x",
                "audio/webm",
                &hotwords,
            )
            .unwrap_err();
        assert_eq!((e.status, e.reason.as_str()), (422, "stt_unsupported"));
        assert!(e.message.contains("没有语音转写模型"));
    }

    #[test]
    fn transcribe_retries_once_on_upstream_5xx() {
        // 两段式 mock：第一次 503、第二次 200（sidecar 自动重试一次口径）
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let mut count = 0;
            for (status, body) in [(503, "busy"), (200, r#"{"text":"重试成功"}"#)] {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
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
                }
                let mut buf = vec![0u8; len];
                reader.read_exact(&mut buf).unwrap();
                count += 1;
                let resp = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(resp.as_bytes()).unwrap();
            }
            count
        });
        let out = client_for(&base)
            .transcribe(
                "custom",
                Some("whisper-1"),
                &[],
                b"audio",
                "audio/webm",
                &[],
            )
            .unwrap();
        assert_eq!(out.text, "重试成功");
        assert_eq!(server.join().unwrap(), 2, "应恰好请求两次");
    }

    #[test]
    fn list_models_and_embed_against_mock_server() {
        let (base, _h) = mock_server(
            200,
            "application/json",
            r#"{"data":[{"id":"a-model"},{"id":"b-model"}]}"#.into(),
        );
        assert_eq!(
            client_for(&base).list_models().unwrap(),
            vec!["a-model", "b-model"]
        );

        let (base, handle) = mock_server(
            200,
            "application/json",
            r#"{"data":[{"index":0,"embedding":[1,0]},{"index":1,"embedding":[0,5]}]}"#.into(),
        );
        let vecs = client_for(&base).embed("emb", &["甲", "乙"]).unwrap();
        assert_eq!(vecs, vec![vec![1.0, 0.0], vec![0.0, 1.0]]);
        assert!(handle.join().unwrap().starts_with("POST /v1/embeddings"));
        // 空输入不打接口（此处无服务器也不会失败）
        assert!(client_for("http://127.0.0.1:1/v1")
            .embed("emb", &[])
            .unwrap()
            .is_empty());
    }
}
