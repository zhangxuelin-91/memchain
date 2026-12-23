//! 成员侧连队长机同步（sidecar `/api/team/sync-from` 与
//! `/api/team/mirror` 的 HTTP 代理部分）：局域网直连队长机
//! sidecar 的 team join/pull 接口。响应 JSON 原样以
//! [`serde_json::Value`] 返回，落库/镜像口径归调用方。

use std::io::Read;
use std::time::Duration;

use serde_json::{json, Value};

/// 远程同步失败：`status` 为 sidecar 原路由 HTTP 状态口径，
/// `hint` 为人话原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteError {
    pub status: u16,
    pub hint: String,
}

impl RemoteError {
    fn new(status: u16, hint: impl Into<String>) -> Self {
        RemoteError {
            status,
            hint: hint.into(),
        }
    }
}

fn client() -> Result<reqwest::blocking::Client, RemoteError> {
    // 全局复用连接池：每请求新建 Client 会丢 keep-alive，
    // 局域网每轮同步多付 TCP 握手（延迟大头之一）。
    static CLIENT: std::sync::OnceLock<reqwest::blocking::Client> =
        std::sync::OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c.clone());
    }
    let built = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .tcp_nodelay(true)
        .pool_idle_timeout(Duration::from_secs(90))
        .build()
        .map_err(|e| RemoteError::new(500, e.to_string()))?;
    Ok(CLIENT.get_or_init(|| built).clone())
}

/// GET 队长机 JSON；网络错误/非 JSON 按 sidecar fetch+`r.json()`
/// 抛错口径回 500（sync-from）或由调用方改写状态码。
fn get_json(url: &str) -> Result<Value, RemoteError> {
    get_json_timeout(url, Duration::from_secs(10))
}

fn get_json_timeout(url: &str, timeout: Duration) -> Result<Value, RemoteError> {
    let mut resp = client()?
        .get(url)
        .timeout(timeout)
        .send()
        .map_err(|e| RemoteError::new(500, e.to_string()))?;
    let mut bytes = Vec::new();
    resp.read_to_end(&mut bytes)
        .map_err(|e| RemoteError::new(500, e.to_string()))?;
    serde_json::from_slice(&bytes).map_err(|e| RemoteError::new(500, e.to_string()))
}

fn ok_flag(v: &Value) -> bool {
    v.get("ok").and_then(Value::as_bool).unwrap_or(false)
}

fn hint_of(v: &Value, fallback: &str) -> String {
    v.get("hint")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback)
        .to_string()
}

/// sync-from：直接拉队长机 pull（不登记加入）。`since` 为已
/// 格式化好的 query 值（sidecar `b.since || 0` 口径由调用方算）。
/// 成功回队长机响应原文（调用方取 state 落 kv、回 seq/events/members）。
pub fn sync_from(captain_url: &str, code: &str, since: &str) -> Result<Value, RemoteError> {
    let base = captain_url.strip_suffix('/').unwrap_or(captain_url);
    let encoded = percent_encode(code);
    let d = get_json(&format!(
        "{base}/api/team/pull?code={encoded}&since={since}"
    ))?;
    if !ok_flag(&d) {
        return Err(RemoteError::new(502, hint_of(&d, "队长机同步失败")));
    }
    // 队长重启/房间重建后 seq 从头计：since 比房间 seq 还大时
    // 增量为空但并不代表已最新，自动以 since=0 全量重拉。
    if seq_reset(&d, since) {
        let d0 = get_json(&format!("{base}/api/team/pull?code={encoded}&since=0"))?;
        if ok_flag(&d0) {
            return Ok(d0);
        }
    }
    Ok(d)
}

/// 响应 seq 小于请求 since = 房间序号已重置（或事件被裁到
/// since 之前由 truncated 标记，调用方同样应全量重拉）。
fn seq_reset(d: &Value, since: &str) -> bool {
    let since_n: f64 = since.parse().unwrap_or(0.0);
    if since_n <= 0.0 {
        return false;
    }
    match d.get("seq").and_then(Value::as_f64) {
        Some(seq) => seq < since_n,
        None => false,
    }
}

fn join_captain(
    base: &str,
    code: &str,
    member_id: Option<&str>,
) -> Result<Value, RemoteError> {
    let mut join_body = json!({ "code": code });
    if let Some(mid) = member_id.filter(|s| !s.is_empty()) {
        join_body["memberId"] = json!(mid);
    }
    let mut resp = client()?
        .post(format!("{base}/api/team/join"))
        .timeout(Duration::from_secs(10))
        .header("content-type", "application/json")
        .header("x-memchain-client", "1")
        .body(join_body.to_string())
        .send()
        .map_err(|e| RemoteError::new(502, format!("连不上队长机：{e}")))?;
    let mut bytes = Vec::new();
    let _ = resp.read_to_end(&mut bytes);
    let d: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));
    if !ok_flag(&d) {
        return Err(RemoteError::new(
            502,
            hint_of(&d, "加入团队失败，邀请码不对或队长未建房"),
        ));
    }
    Ok(d)
}

/// mirror：先在队长机登记加入（成员名单才有我），再拉事件含
/// 快照 payload。成功回 `{seq, events, members, memberId}`
/// （缺失字段不补，与 sidecar 响应口径一致）。
pub fn mirror(
    captain_url: &str,
    code: &str,
    member_id: Option<&str>,
    since: &str,
) -> Result<Value, RemoteError> {
    mirror_wait(captain_url, code, member_id, since, 0)
}

/// mirror 长轮询版：`wait_ms>0` 时队长机 sidecar 挂起 pull 请求，
/// 房间有新事件（join/push）立刻唤醒返回增量，无事件等满
/// wait_ms 回空增量。`light=1` 不带前端状态镜像大字段，
/// 只传 since 之后的变化。wait 上限 25s（sidecar 同口径钳制）。
pub fn mirror_wait(
    captain_url: &str,
    code: &str,
    member_id: Option<&str>,
    since: &str,
    wait_ms: u64,
) -> Result<Value, RemoteError> {
    let wait_ms = wait_ms.min(25_000);
    let base = captain_url.trim_end_matches('/');
    // 已同步过（since>0）说明早已 join：跳过每轮重复 join
    // （原每轮 join+pull 两跳且 join 还落盘，是延迟大头）；
    // pull 失败时下方兜底补 join 再拉。
    let since_n: f64 = since.parse().unwrap_or(0.0);
    let mut join_member: Option<Value> = None;
    if since_n <= 0.0 {
        join_member = Some(join_captain(base, code, member_id)?);
    }
    let encoded = percent_encode(code);
    let pull_timeout = Duration::from_millis(wait_ms + 10_000);
    let mut d = get_json_timeout(
        &format!("{base}/api/team/pull?code={encoded}&since={since}&wait={wait_ms}&light=1"),
        pull_timeout,
    )
    .map_err(|e| RemoteError::new(500, e.hint))?;
    if !ok_flag(&d) && since_n > 0.0 {
        // 队长重启/房间重建后成员表可能没我：补 join 后全量重拉
        join_member = Some(join_captain(base, code, member_id)?);
        d = get_json_timeout(
            &format!("{base}/api/team/pull?code={encoded}&since=0&wait=0&light=1"),
            Duration::from_secs(10),
        )
        .map_err(|e| RemoteError::new(500, e.hint))?;
    }
    if !ok_flag(&d) {
        return Err(RemoteError::new(502, hint_of(&d, "队长机同步失败")));
    }
    if seq_reset(&d, since) || d.get("truncated").and_then(Value::as_bool).unwrap_or(false) {
        // 序号重置/事件裁剪：全量重拉，别把空增量当已最新
        if let Ok(d0) = get_json(&format!(
            "{base}/api/team/pull?code={encoded}&since=0&light=1"
        )) {
            if ok_flag(&d0) {
                d = d0;
            }
        }
    }
    let mut out = serde_json::Map::new();
    for k in ["seq", "events", "members", "truncated"] {
        if let Some(v) = d.get(k) {
            out.insert(k.to_string(), v.clone());
        }
    }
    if let Some(v) = join_member.as_ref().and_then(|j| j.get("memberId")) {
        out.insert("memberId".to_string(), v.clone());
    } else if let Some(mid) = member_id.filter(|s| !s.is_empty()) {
        out.insert("memberId".to_string(), json!(mid));
    }
    Ok(Value::Object(out))
}

/// 成员回推队长机房间事件（聊天/资料/任务状态/子任务/队员
/// 快照/转让接任）：POST 队长机 `/api/team/push`，队长机
/// sidecar 按来源 IP 标 remote、core 按 collab 权限矩阵把关
/// （已加入成员 + 类型白名单）。成功回 `{seq,deduped}` 原文。
pub fn push_remote(
    captain_url: &str,
    code: &str,
    member_id: &str,
    kind: &str,
    payload_json: &str,
    client_event_id: Option<&str>,
) -> Result<Value, RemoteError> {
    let base = captain_url.trim_end_matches('/');
    let payload: Value =
        serde_json::from_str(payload_json).unwrap_or(Value::Null);
    let mut body = json!({
        "code": code,
        "type": kind,
        "memberId": member_id,
        "payload": payload,
    });
    if let Some(id) = client_event_id.filter(|s| !s.trim().is_empty()) {
        body["clientEventId"] = json!(id);
    }
    let resp = client()?
        .post(format!("{base}/api/team/push"))
        .timeout(Duration::from_secs(15))
        .header("content-type", "application/json")
        .header("x-memchain-client", "1")
        .body(body.to_string())
        .send()
        .map_err(|e| RemoteError::new(502, format!("连不上队长机：{e}")))?;
    let mut bytes = Vec::new();
    let mut resp = resp;
    let _ = resp.read_to_end(&mut bytes);
    let d: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));
    if !ok_flag(&d) {
        return Err(RemoteError::new(
            502,
            hint_of(&d, "发送到队长机失败，确认同一 WiFi 且队长已建房"),
        ));
    }
    Ok(d)
}

/// JS `encodeURIComponent` 等价（邀请码一般是纯数字，这里保底）。
fn percent_encode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_encode_matches_encode_uri_component() {
        assert_eq!(percent_encode("123456"), "123456");
        assert_eq!(percent_encode("a b&c"), "a%20b%26c");
    }
}
