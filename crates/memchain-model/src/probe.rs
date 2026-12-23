//! 提供商连接探测（sidecar `probeModels` 口径）：真发
//! `GET {base}/models` 验证地址与密钥，失败按状态码给人话原因，
//! 成功回模型 id 列表（去重保序）+ 延迟。地址/密钥的解析
//! （表单值 / 已存配置 / 内置目录）归调用方，本模块只做探测本身。

use std::io::Read;
use std::time::{Duration, Instant};

/// 探测结果：字段与 sidecar `/api/models/fetch` 响应逐项对应
/// （`status` 为 HTTP 状态口径，成功 200、配置问题 400、
/// 上游/网络问题 502）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeOutcome {
    pub ok: bool,
    pub status: u16,
    pub reason: Option<String>,
    pub hint: Option<String>,
    pub models: Vec<String>,
    pub base_url: String,
    pub latency_ms: Option<u64>,
}

impl ProbeOutcome {
    fn fail(
        status: u16,
        reason: &str,
        hint: String,
        base_url: String,
        latency_ms: Option<u64>,
    ) -> Self {
        ProbeOutcome {
            ok: false,
            status,
            reason: Some(reason.to_string()),
            hint: Some(hint),
            models: Vec::new(),
            base_url,
            latency_ms,
        }
    }
}

/// 探测 `{base}/models`。`base`/`key` 已由调用方 trim 并去掉
/// 尾斜杠；空地址/非 http(s) 在此按 sidecar 口径拒绝。
pub fn probe_models(base: &str, key: &str) -> ProbeOutcome {
    if base.is_empty() {
        return ProbeOutcome::fail(
            400,
            "no_base_url",
            "没有 API 地址：第三方提供商选好厂商自动带内置地址，自定义的先填 API 地址".to_string(),
            base.to_string(),
            None,
        );
    }
    let lower = base.to_ascii_lowercase();
    if !lower.starts_with("http://") && !lower.starts_with("https://") {
        return ProbeOutcome::fail(
            400,
            "bad_base_url",
            "API 地址不对，要以 http:// 或 https:// 开头，如 https://api.deepseek.com/v1"
                .to_string(),
            base.to_string(),
            None,
        );
    }
    let t0 = Instant::now();
    let elapsed = || t0.elapsed().as_millis() as u64;
    let client = match reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            return ProbeOutcome::fail(
                502,
                "network",
                format!("连不上 {base}：检查 API 地址有没有写错、网络/代理是否能到这个厂商（{e}）"),
                base.to_string(),
                Some(elapsed()),
            )
        }
    };
    let mut req = client
        .get(format!("{base}/models"))
        .timeout(Duration::from_secs(20));
    if !key.is_empty() {
        req = req.header("authorization", format!("Bearer {key}"));
    }
    let mut resp = match req.send() {
        Ok(r) => r,
        Err(e) => {
            let latency = elapsed();
            if e.is_timeout() {
                return ProbeOutcome::fail(
                    502,
                    "timeout",
                    format!(
                        "连接超时（20 秒没回应）：地址 {base} 可能不对，或网络到不了这个厂商，换个网络再试"
                    ),
                    base.to_string(),
                    Some(latency),
                );
            }
            return ProbeOutcome::fail(
                502,
                "network",
                format!("连不上 {base}：检查 API 地址有没有写错、网络/代理是否能到这个厂商（{e}）"),
                base.to_string(),
                Some(latency),
            );
        }
    };
    let latency = elapsed();
    let status = resp.status().as_u16();
    let mut bytes = Vec::new();
    let _ = resp.read_to_end(&mut bytes);
    let text = String::from_utf8_lossy(&bytes);
    if !(200..300).contains(&status) {
        let why = match status {
            401 | 403 => "密钥不对或没权限：检查 API 密钥有没有复制完整、是不是这个厂商的密钥",
            404 => "地址不对：这个地址下没有 /models 接口，检查 API 地址（通常以 /v1 结尾）",
            429 => "被厂商限流了（请求太频繁或额度用完），等一会儿再试，或检查账号额度",
            s if s >= 500 => "厂商服务器出错，稍后再试",
            _ => "厂商拒绝了请求",
        };
        return ProbeOutcome::fail(
            502,
            &format!("upstream_{status}"),
            format!("连接失败（{status}）：{why}"),
            base.to_string(),
            Some(latency),
        );
    }
    let parsed: Result<serde_json::Value, _> = serde_json::from_str(&text);
    let d = match parsed {
        Ok(v) => v,
        Err(_) => {
            return ProbeOutcome::fail(
                502,
                "bad_response",
                "对方返回的不是模型列表：API 地址可能填成了网页地址，要填 OpenAI 兼容接口地址（通常以 /v1 结尾）"
                    .to_string(),
                base.to_string(),
                Some(latency),
            )
        }
    };
    let items = d
        .get("data")
        .and_then(|v| v.as_array())
        .or_else(|| d.get("models").and_then(|v| v.as_array()));
    let mut models: Vec<String> = Vec::new();
    if let Some(items) = items {
        for m in items {
            let id = match m {
                serde_json::Value::String(s) => Some(s.clone()),
                _ => m
                    .get("id")
                    .and_then(|v| v.as_str())
                    .or_else(|| m.get("name").and_then(|v| v.as_str()))
                    .map(|s| s.to_string()),
            };
            if let Some(id) = id.filter(|s| !s.is_empty()) {
                if !models.contains(&id) {
                    models.push(id);
                }
            }
        }
    }
    if models.is_empty() {
        return ProbeOutcome::fail(
            502,
            "no_models",
            "连通了但对方没返回任何模型：检查这个密钥的账号下有没有开通模型，或 API 地址是不是 OpenAI 兼容接口"
                .to_string(),
            base.to_string(),
            Some(latency),
        );
    }
    ProbeOutcome {
        ok: true,
        status: 200,
        reason: None,
        hint: None,
        models,
        base_url: base.to_string(),
        latency_ms: Some(latency),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write as _;
    use std::net::TcpListener;

    #[test]
    fn empty_and_bad_base_rejected_without_network() {
        let r = probe_models("", "");
        assert!(!r.ok && r.status == 400 && r.reason.as_deref() == Some("no_base_url"));
        let r = probe_models("api.deepseek.com/v1", "");
        assert!(!r.ok && r.status == 400 && r.reason.as_deref() == Some("bad_base_url"));
    }

    // 以下断言原迁自 provider-test-fetch 的 API 段（mock 厂商口径
    // 一致：Bearer good-key-123456 才给模型列表、错密钥 401、未知路径 404）。
    // sidecar 路由接线与 React UI 段已迁 memchain-core/tests/
    // provider_test_fetch.rs（真起 sidecar + CDP）。
    fn mock_vendor() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { continue };
                let mut buf = [0u8; 4096];
                let n = s.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_lowercase();
                let (status, body) = if !req.starts_with("get /v1/models ") {
                    ("404 Not Found", r#"{"error":"not found"}"#)
                } else if !req.contains("authorization: bearer good-key-123456") {
                    ("401 Unauthorized", r#"{"error":"invalid api key"}"#)
                } else {
                    (
                        "200 OK",
                        r#"{"data":[{"id":"mock-chat"},{"id":"mock-reasoner"},{"id":"mock-vision"}]}"#,
                    )
                };
                let _ = write!(
                    s,
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        format!("http://127.0.0.1:{port}/v1")
    }

    #[test]
    fn probe_success_lists_models_in_order_with_latency() {
        let base = mock_vendor();
        let r = probe_models(&base, "good-key-123456");
        assert!(r.ok && r.status == 200, "{r:?}");
        assert_eq!(r.models, ["mock-chat", "mock-reasoner", "mock-vision"]);
        assert!(r.latency_ms.is_some());
        assert_eq!(r.base_url, base);
    }

    #[test]
    fn probe_wrong_key_and_wrong_path_give_plain_hints() {
        let base = mock_vendor();
        let r = probe_models(&base, "wrong-key-999999");
        assert!(
            !r.ok && r.reason.as_deref() == Some("upstream_401"),
            "{r:?}"
        );
        assert!(
            r.hint.as_deref().unwrap_or("").contains("密钥不对"),
            "{r:?}"
        );
        let r = probe_models(&format!("{base}/nope"), "good-key-123456");
        assert!(
            !r.ok && r.reason.as_deref() == Some("upstream_404"),
            "{r:?}"
        );
        assert!(
            r.hint.as_deref().unwrap_or("").contains("地址不对"),
            "{r:?}"
        );
    }

    #[test]
    fn probe_network_failure_gives_plain_hint() {
        // 先占后放拿一个确定没人听的端口（JS 版用 127.0.0.1:9 同义）
        let port = TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let r = probe_models(&format!("http://127.0.0.1:{port}/v1"), "good-key-123456");
        assert!(!r.ok && r.reason.as_deref() == Some("network"), "{r:?}");
        assert!(r.hint.as_deref().unwrap_or("").contains("连不上"), "{r:?}");
    }
}
