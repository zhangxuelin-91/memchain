//! 增量 SSE（Server-Sent Events）解析器。
//!
//! 网络分片任意切：可以按任意字节块 `feed`（包括把一行、一个多字节
//! 汉字切在中间），凑齐一帧（空行分隔）才产出事件。遵循 SSE 规范：
//! `data:` 多行以 `\n` 拼接、冒号后单个空格剥除、`:` 开头是注释心跳、
//! `event:`/`id:` 记录、`retry:` 忽略、无冒号行整行作字段名。

/// 一个 SSE 事件帧。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SseEvent {
    pub event: Option<String>,
    pub data: String,
    pub id: Option<String>,
}

#[derive(Debug, Default)]
pub struct SseParser {
    /// 未凑齐一行的原始字节（UTF-8 多字节可能被分片切开，先攒字节）。
    buf: Vec<u8>,
    /// 当前帧已收集的 data 行。
    data_lines: Vec<String>,
    event: Option<String>,
    id: Option<String>,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// 喂一块字节，返回本次凑齐的事件（可能 0 个或多个）。
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<SseEvent> {
        self.buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        while let Some(pos) = self.buf.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=pos).collect();
            // 去掉行尾 \n 与可选 \r（CRLF）
            let line = &line[..line.len() - 1];
            let line = if line.last() == Some(&b'\r') {
                &line[..line.len() - 1]
            } else {
                line
            };
            // 一行已完整，UTF-8 边界必在行内；非法字节 lossy 兜底，
            // 后续 JSON 解析会如实报错，不静默吞。
            let line = String::from_utf8_lossy(line).into_owned();
            if let Some(ev) = self.handle_line(&line) {
                out.push(ev);
            }
        }
        out
    }

    /// 流结束时调用：把残留的未换行内容当最后一行，并冲刷未以空行
    /// 结尾的最后一帧（部分接口发完 [DONE] 就断开、不补空行）。
    pub fn finish(&mut self) -> Vec<SseEvent> {
        let mut out = Vec::new();
        if !self.buf.is_empty() {
            let rest = std::mem::take(&mut self.buf);
            let line = String::from_utf8_lossy(&rest)
                .trim_end_matches('\r')
                .to_string();
            if let Some(ev) = self.handle_line(&line) {
                out.push(ev);
            }
        }
        if let Some(ev) = self.dispatch() {
            out.push(ev);
        }
        out
    }

    fn handle_line(&mut self, line: &str) -> Option<SseEvent> {
        if line.is_empty() {
            return self.dispatch();
        }
        if line.starts_with(':') {
            return None; // 注释/心跳
        }
        let (field, value) = match line.find(':') {
            Some(i) => {
                let v = &line[i + 1..];
                (&line[..i], v.strip_prefix(' ').unwrap_or(v))
            }
            None => (line, ""),
        };
        match field {
            "data" => self.data_lines.push(value.to_string()),
            "event" => self.event = Some(value.to_string()),
            "id" => {
                if !value.contains('\0') {
                    self.id = Some(value.to_string());
                }
            }
            _ => {} // retry 等字段忽略
        }
        None
    }

    fn dispatch(&mut self) -> Option<SseEvent> {
        if self.data_lines.is_empty() && self.event.is_none() {
            // 纯空行/只有注释：不是事件。id 按规范跨帧保留，不清。
            return None;
        }
        let ev = SseEvent {
            event: self.event.take(),
            data: std::mem::take(&mut self.data_lines).join("\n"),
            id: self.id.clone(),
        };
        Some(ev)
    }
}

/// 把一段完整 SSE 文本一次性解析成事件（测试/非流式场景用）。
pub fn parse_sse(text: &str) -> Vec<SseEvent> {
    let mut p = SseParser::new();
    let mut out = p.feed(text.as_bytes());
    out.extend(p.finish());
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn basic_frames_and_done() {
        let events = parse_sse("data: {\"a\":1}\n\ndata: {\"b\":2}\n\ndata: [DONE]\n\n");
        assert_eq!(events.len(), 3);
        assert_eq!(events[0].data, "{\"a\":1}");
        assert_eq!(events[2].data, "[DONE]");
    }

    #[test]
    fn byte_by_byte_feed_splits_multibyte_and_lines() {
        let text = "data: {\"content\":\"忆链你好\"}\r\n\r\ndata: [DONE]\r\n\r\n";
        let mut p = SseParser::new();
        let mut events = Vec::new();
        for b in text.as_bytes() {
            events.extend(p.feed(&[*b]));
        }
        events.extend(p.finish());
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].data, "{\"content\":\"忆链你好\"}");
        assert_eq!(events[1].data, "[DONE]");
    }

    #[test]
    fn multiline_data_comments_event_id() {
        let events = parse_sse(
            ": heartbeat\nid: 7\nevent: message\ndata: line1\ndata:line2\ndata:  keep-one-space\n\n",
        );
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event.as_deref(), Some("message"));
        assert_eq!(events[0].id.as_deref(), Some("7"));
        assert_eq!(events[0].data, "line1\nline2\n keep-one-space");
    }

    #[test]
    fn trailing_frame_without_blank_line_flushed_on_finish() {
        let mut p = SseParser::new();
        assert!(p.feed(b"data: [DONE]").is_empty());
        let events = p.finish();
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].data, "[DONE]");
        // 空流不产事件
        assert!(parse_sse("\n\n: ping\n\n").is_empty());
    }
}
