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
    /// join 已签发但后续 pull/push 失败时回传的新令牌：
    /// 调用方必须先落盘再报错，否则队长机只存哈希、明文
    /// 随错误响应丢弃，成员同 id 永久锁死（0.4.12）。
    pub member_token: Option<String>,
    pub member_id: Option<String>,
    /// 队长机结构化原因（如 team_left 已不在房；旧队长机
    /// 的 team_banned 仍透传兼容），
    /// 前端据此提示并退出房间态，不靠 hint 文案猜。
    pub reason: Option<String>,
    /// 队长机为令牌轮换现发的一次性 nonce（team_token_invalid
    /// 时随错误回，见 token 模块挑战-应答）。
    pub rotation_nonce: Option<String>,
}

impl RemoteError {
    fn new(status: u16, hint: impl Into<String>) -> Self {
        RemoteError {
            status,
            hint: hint.into(),
            member_token: None,
            member_id: None,
            reason: None,
            rotation_nonce: None,
        }
    }
    fn with_issued(mut self, token: Option<&str>, member_id: Option<&str>) -> Self {
        if self.member_token.is_none() {
            self.member_token = token.filter(|t| !t.is_empty()).map(str::to_string);
        }
        if self.member_id.is_none() {
            self.member_id = member_id.filter(|m| !m.is_empty()).map(str::to_string);
        }
        self
    }
    /// 队长机错误体 -> RemoteError：reason 原样透传；
    /// 已不在房回 403（前端识别），其余保持 502 口径。
    fn from_body(v: &Value, fallback: &str) -> Self {
        let reason = v.get("reason").and_then(Value::as_str)
            .filter(|r| !r.is_empty()).map(str::to_string);
        let status = if matches!(reason.as_deref(),
            Some("team_banned") | Some("team_left")) { 403 } else { 502 };
        let rotation_nonce = v.get("rotationNonce").and_then(Value::as_str)
            .filter(|r| !r.is_empty()).map(str::to_string);
        RemoteError { reason, rotation_nonce, ..RemoteError::new(status, hint_of(v, fallback)) }
    }
}

fn client() -> Result<reqwest::blocking::Client, RemoteError> {
    // 全局复用连接池：每请求新建 Client 会丢 keep-alive，
    // 局域网每轮同步多付 TCP 握手（延迟大头之一）。
    static CLIENT: std::sync::OnceLock<reqwest::blocking::Client> = std::sync::OnceLock::new();
    if let Some(c) = CLIENT.get() {
        return Ok(c.clone());
    }
    let built = reqwest::blocking::Client::builder()
        // 不跟随重定向：直邀/探活/身份确认的目标先过
        // is_lan_url 校验，pull/push 带 memberToken、join
        // 带令牌哈希——跟随 307 会把 body/query 原样带到
        // 重定向目标（可为公网/内网任意地址），LAN 校验
        // 与凭据边界全被绕过。队长机/好友机都是直连
        // sidecar，正常响应从不重定向，3xx 按失败处理。
        .redirect(reqwest::redirect::Policy::none())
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

/// 队长机响应体积上限：全量 pull 含队长镜像（前端 8MB
/// 上限）+ 自己队员镜像（2MB）+ 1000 条事件，32MB 已宽裕；
/// 不设限时队长机异常/被冒充的地址可灌 GB 级响应把成员机
/// 内存撑爆（长轮询每轮都拉，放大效应明显）。
pub const MAX_RESPONSE_BYTES: usize = 32_000_000;

fn read_capped(resp: &mut impl Read, limit: usize) -> Result<Vec<u8>, RemoteError> {
    let mut bytes = Vec::new();
    resp.by_ref()
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| RemoteError::new(500, e.to_string()))?;
    if bytes.len() > limit {
        return Err(RemoteError::new(
            502,
            "队长机响应太大，已中断同步（确认队长机地址无误）",
        ));
    }
    Ok(bytes)
}

fn get_json_timeout(url: &str, timeout: Duration) -> Result<Value, RemoteError> {
    let mut resp = client()?
        .get(url)
        .timeout(timeout)
        .send()
        .map_err(|e| RemoteError::new(500, e.to_string()))?;
    let bytes = read_capped(&mut resp, MAX_RESPONSE_BYTES)?;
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
    // since 同样编码：原样拼进 query 时带 & 的值可注入
    // 额外参数（如伪造 memberId/memberToken 覆盖鉴权字段）
    let since_enc = percent_encode(since);
    let d = get_json(&format!(
        "{base}/api/team/pull?code={encoded}&since={since_enc}"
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

/// join 队长机。`member_token_hash` 为成员自生成令牌的
/// sha256：join 只送哈希不送明文——明文一旦发给冒充
/// 队长机（同邀请码+同 memberId 的另一间房），对方就能
/// 拿它冒充成员进真房间 pull/push。新队长机存/比对
/// 哈希即可（重连按哈希相等认人，pull/push 仍须明文
/// 鉴权，哈希本身不是凭据）。兼容旧队长机：旧版忽略
/// 哈希字段、已在册成员无明文回 team_token_invalid，
/// 此时才带明文重试一次（新成员旧版照常签发回传）。
fn join_captain(base: &str, code: &str, member_id: Option<&str>, member_token: Option<&str>, member_token_hash: Option<&str>, rotation_old_hash: Option<&str>, explicit_join: bool) -> Result<Value, RemoteError> {
    let token = member_token.filter(|s| !s.is_empty());
    let hash = member_token_hash.filter(|s| !s.is_empty());
    let attempt = |with_plaintext: bool,
                   proof: Option<(&str, &str)>|
     -> Result<Value, RemoteError> {
        let mut join_body = json!({ "code": code });
        // explicitJoin 只在用户手动加入时带（清队长机退出
        // 墓碑）；自动补 join 绝不带，leave 后在途同步命中
        // 墓碑回 team_left 不复活占席（0.4.19）
        if explicit_join {
            join_body["explicitJoin"] = json!(true);
        }
        if let Some(mid) = member_id.filter(|s| !s.is_empty()) {
            join_body["memberId"] = json!(mid);
        }
        if with_plaintext {
            if let Some(t) = token {
                join_body["memberToken"] = json!(t);
            }
        }
        if let Some(h) = hash {
            join_body["memberTokenHash"] = json!(h);
        }
        if let Some((nonce, proof)) = proof {
            join_body["memberTokenNonce"] = json!(nonce);
            join_body["memberTokenProof"] = json!(proof);
        }
        let mut resp = client()?
            .post(format!("{base}/api/team/join"))
            .timeout(Duration::from_secs(10))
            .header("content-type", "application/json")
            .header("x-memchain-client", "1")
            .body(join_body.to_string())
            .send()
            .map_err(|e| RemoteError::new(502, format!("连不上队长机：{e}")))?;
        let bytes = read_capped(&mut resp, MAX_RESPONSE_BYTES)?;
        let d: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));
        if !ok_flag(&d) {
            return Err(RemoteError::from_body(&d, "加入团队失败，邀请码不对或队长未建房"));
        }
        Ok(d)
    };
    if hash.is_none() {
        // 无自生成哈希（旧调用方）：维持旧口径带明文
        return attempt(true, None);
    }
    match attempt(false, None) {
        Err(e)
            if e.reason.as_deref() == Some("team_token_invalid") =>
        {
            // 队长换 IP 轮换（0.4.17）：队长机回一次性 nonce
            // 且本机按 code+memberId 索引找到旧令牌时，以
            // 旧哈希算绑定新哈希的 proof 重试，队长机验过
            // 才轮换存档哈希；不送旧明文/旧哈希原文。
            if let (Some(old_hash), Some(nonce), Some(mid), Some(new_hash)) = (
                rotation_old_hash.filter(|h| !h.is_empty()),
                e.rotation_nonce.as_deref(),
                member_id.filter(|m| !m.is_empty()),
                hash,
            ) {
                if old_hash != new_hash {
                    let proof = crate::token::token_rotation_proof(
                        old_hash, nonce, code, mid, new_hash);
                    return attempt(false, Some((nonce, &proof)));
                }
            }
            // 有旧令牌索引却没拿到 nonce（队长机旧版）：明文
            // 回退送的是新令牌、与存档旧哈希必对不上，只会
            // 把新明文白送给对方，直接报错走换标识入口。
            if rotation_old_hash.is_some() {
                return Err(e);
            }
            if token.is_some() {
                return attempt(true, None);
            }
            Err(e)
        }
        other => other,
    }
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
    mirror_wait(captain_url, code, member_id, None, None, None, since, 0)
}

/// pull 鉴权 query（memberId+memberToken 成对才带）。
fn auth_query(member_id: Option<&str>, token: Option<&str>) -> String {
    match (
        member_id.filter(|s| !s.is_empty()),
        token.filter(|s| !s.is_empty()),
    ) {
        (Some(mid), Some(t)) => format!(
            "&memberId={}&memberToken={}",
            percent_encode(mid),
            percent_encode(t)
        ),
        _ => String::new(),
    }
}

/// mirror 长轮询版：`wait_ms>0` 时队长机 sidecar 挂起 pull 请求，
/// 房间有新事件（join/push）立刻唤醒返回增量，无事件等满
/// wait_ms 回空增量。`light=1` 不带前端状态镜像大字段，
/// 只传 since 之后的变化。wait 上限 25s（sidecar 同口径钳制）。
pub fn mirror_wait(
    captain_url: &str,
    code: &str,
    member_id: Option<&str>,
    member_token: Option<&str>,
    member_token_hash: Option<&str>,
    rotation_old_hash: Option<&str>,
    since: &str,
    wait_ms: u64,
) -> Result<Value, RemoteError> {
    mirror_wait_explicit(captain_url, code, member_id, member_token,
        member_token_hash, rotation_old_hash, since, wait_ms, false)
}

/// mirror 长轮询 + 手动加入标记：`explicit_join` 只给
/// 用户点「加入房间」的首轮 join（清退出墓碑），同步
/// 循环/补 join 一律 false。
pub fn mirror_wait_explicit(
    captain_url: &str,
    code: &str,
    member_id: Option<&str>,
    member_token: Option<&str>,
    member_token_hash: Option<&str>,
    rotation_old_hash: Option<&str>,
    since: &str,
    wait_ms: u64,
    explicit_join: bool,
) -> Result<Value, RemoteError> {
    let wait_ms = wait_ms.min(25_000);
    let base = captain_url.trim_end_matches('/');
    // 已同步过（since>0）说明早已 join：跳过每轮重复 join
    // （原每轮 join+pull 两跳且 join 还落盘，是延迟大头）；
    // pull 失败时下方兜底补 join 再拉。
    let since_n: f64 = since.parse().unwrap_or(0.0);
    let since_enc = percent_encode(since);
    let mut join_member: Option<Value> = None;
    // 本轮 join 新签发的令牌/标识：后续任一步失败都要随
    // Err 回传（见 RemoteError.member_token），不能丢。
    let mut issued_token: Option<String> = None;
    let mut issued_id: Option<String> = None;
    // 生效身份：入参为准，join 新签发的 memberId（入参缺失
    // 时队长机生成）/memberToken 覆盖。每次补 join 后必须
    // 按最新身份重算鉴权 query——原实现 auth_q 只算一次，
    // 补 join 发了新令牌后仍带旧令牌拉取，队长机鉴权必拒，
    // 自愈路径自己把自己堵死。
    let mut effective_member: Option<String> =
        member_id.filter(|s| !s.is_empty()).map(str::to_string);
    let mut effective_token: Option<String> =
        member_token.filter(|s| !s.is_empty()).map(str::to_string);
    let absorb_join = |joined: &Value,
                           member: &mut Option<String>,
                           token: &mut Option<String>,
                           issued_token: &mut Option<String>,
                           issued_id: &mut Option<String>| {
        if let Some(t) = joined.get("memberToken").and_then(Value::as_str) {
            if !t.is_empty() { *issued_token = Some(t.to_string()); }
        }
        if let Some(mid) = joined.get("memberId").and_then(Value::as_str) {
            if !mid.is_empty() { *issued_id = Some(mid.to_string()); }
        }
        if let Some(mid) = joined.get("memberId").and_then(Value::as_str) {
            if !mid.is_empty() {
                *member = Some(mid.to_string());
            }
        }
        if let Some(t) = joined.get("memberToken").and_then(Value::as_str) {
            if !t.is_empty() {
                *token = Some(t.to_string());
            }
        }
    };
    if since_n <= 0.0 {
        let joined = join_captain(base, code, member_id, member_token, member_token_hash, rotation_old_hash, explicit_join)?;
        absorb_join(&joined, &mut effective_member, &mut effective_token, &mut issued_token, &mut issued_id);
        join_member = Some(joined);
    }
    let encoded = percent_encode(code);
    let pull_timeout = Duration::from_millis(wait_ms + 10_000);
    let auth_q = auth_query(effective_member.as_deref(), effective_token.as_deref());
    let mut d = get_json_timeout(
        &format!("{base}/api/team/pull?code={encoded}&since={since_enc}&wait={wait_ms}&light=1{auth_q}"),
        pull_timeout,
    )
    .map_err(|e| RemoteError::new(500, e.hint)
        .with_issued(issued_token.as_deref(), issued_id.as_deref()))?;
    if !ok_flag(&d) && since_n > 0.0 {
        // 队长重启/房间重建后成员表可能没我：补 join 后全量重拉
        // 补 join 是自动同步行为，永不带 explicitJoin
        let joined = join_captain(base, code, member_id, member_token, member_token_hash, rotation_old_hash, false)
            .map_err(|e| e.with_issued(issued_token.as_deref(), issued_id.as_deref()))?;
        absorb_join(&joined, &mut effective_member, &mut effective_token, &mut issued_token, &mut issued_id);
        join_member = Some(joined);
        let auth_q = auth_query(effective_member.as_deref(), effective_token.as_deref());
        d = get_json_timeout(
            &format!("{base}/api/team/pull?code={encoded}&since=0&wait=0&light=1{auth_q}"),
            Duration::from_secs(10),
        )
        .map_err(|e| RemoteError::new(500, e.hint)
            .with_issued(issued_token.as_deref(), issued_id.as_deref()))?;
    }
    if !ok_flag(&d) {
        return Err(RemoteError::from_body(&d, "队长机同步失败")
            .with_issued(issued_token.as_deref(), issued_id.as_deref()));
    }
    // pull 不验成员：队长恢复旧状态/落盘失败重启后成员表里
    // 可能没我，pull 照样成功但后续 push 全被拒「不在团队」，
    // 且 since>0 跳过 join 永远自愈不了。名单里没我就补
    // join 一次再增量拉（join 幂等，只在缺席时多一跳）。
    if let Some(mid) = effective_member.clone() {
        let listed = d
            .get("members")
            .and_then(Value::as_array)
            .map(|a| a.iter().any(|m| m.as_str() == Some(mid.as_str())));
        if listed == Some(false) {
            let joined = join_captain(base, code, Some(&mid), effective_token.as_deref(), member_token_hash, rotation_old_hash, false)
                .map_err(|e| e.with_issued(issued_token.as_deref(), issued_id.as_deref()))?;
            absorb_join(&joined, &mut effective_member, &mut effective_token, &mut issued_token, &mut issued_id);
            join_member = Some(joined);
            let auth_q = auth_query(effective_member.as_deref(), effective_token.as_deref());
            if let Ok(d1) = get_json(&format!(
                "{base}/api/team/pull?code={encoded}&since={since_enc}&light=1{auth_q}"
            )) {
                if ok_flag(&d1) {
                    d = d1;
                }
            }
        }
    }
    if seq_reset(&d, since) || d.get("truncated").and_then(Value::as_bool).unwrap_or(false) {
        // 序号重置/事件裁剪：全量重拉，别把空增量当已最新
        let auth_q = auth_query(effective_member.as_deref(), effective_token.as_deref());
        if let Ok(d0) = get_json(&format!(
            "{base}/api/team/pull?code={encoded}&since=0&light=1{auth_q}"
        )) {
            if ok_flag(&d0) {
                d = d0;
            }
        }
    }
    let mut out = serde_json::Map::new();
    // code 必须透传：队长改房间码别名期内凭旧码 pull 回
    // 当前新码，前端靠它迁移本地码、成员 core 靠它迁移
    // 令牌格；此前丢弃导致切新码后令牌对不上被拒
    for k in ["code", "seq", "events", "members", "truncated", "banned"] {
        if let Some(v) = d.get(k) {
            out.insert(k.to_string(), v.clone());
        }
    }
    if let Some(v) = join_member.as_ref().and_then(|j| j.get("memberToken")) {
        out.insert("memberToken".to_string(), v.clone());
    }
    if let Some(v) = join_member.as_ref().and_then(|j| j.get("memberId")) {
        out.insert("memberId".to_string(), v.clone());
    } else if let Some(mid) = effective_member.as_deref() {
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
    member_token: Option<&str>,
    member_token_hash: Option<&str>,
    rotation_old_hash: Option<&str>,
    kind: &str,
    payload_json: &str,
    client_event_id: Option<&str>,
) -> Result<Value, RemoteError> {
    let base = captain_url.trim_end_matches('/');
    // payload 不是合法 JSON 时直接报错：原实现静默变 null
    // 照发，队长机回 seq 成功、归约层却因标题/正文缺失把
    // 事件吞掉，队员以为子任务/聊天已发出实际丢了。
    let payload: Value = serde_json::from_str(payload_json)
        .map_err(|e| RemoteError::new(400, format!("事件内容不是合法 JSON：{e}")))?;
    let mut body = json!({
        "code": code,
        "type": kind,
        "memberId": member_id,
        "payload": payload,
    });
    if let Some(id) = client_event_id.filter(|s| !s.trim().is_empty()) {
        body["clientEventId"] = json!(id);
    }
    if let Some(t) = member_token.filter(|s| !s.is_empty()) {
        body["memberToken"] = json!(t);
    }
    let send = |body: &Value| -> Result<Value, RemoteError> {
        let resp = client()?
            .post(format!("{base}/api/team/push"))
            .timeout(Duration::from_secs(15))
            .header("content-type", "application/json")
            .header("x-memchain-client", "1")
            .body(body.to_string())
            .send()
            .map_err(|e| RemoteError::new(502, format!("连不上队长机：{e}")))?;
        let mut resp = resp;
        let bytes = read_capped(&mut resp, MAX_RESPONSE_BYTES)?;
        Ok(serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({})))
    };
    let mut d = send(&body)?;
    if !ok_flag(&d) && hint_of(&d, "").contains("不在这个团队") && !member_id.is_empty() {
        // 队长恢复旧状态/重启丢了我的成员记录：补 join 后
        // 原样重发一次（clientEventId 不变，队长侧幂等去重，
        // 不会重复入列），不用队员手动退出重加。
        let joined = join_captain(base, code, Some(member_id), member_token, member_token_hash, rotation_old_hash, false)?;
        let issued = joined.get("memberToken").and_then(Value::as_str)
            .filter(|t| !t.is_empty()).map(str::to_string);
        if let Some(t) = issued.as_deref() {
            body["memberToken"] = json!(t);
        }
        // 重发失败（网络/队长机拒）也要把新令牌随 Err 回传落盘
        d = send(&body).map_err(|e| e.with_issued(issued.as_deref(), Some(member_id)))?;
        if !ok_flag(&d) {
            return Err(RemoteError::from_body(&d, "发送到队长机失败，确认同一 WiFi 且队长已建房")
                .with_issued(issued.as_deref(), Some(member_id)));
        }
        if let Some(t) = joined.get("memberToken") {
            if let Some(obj) = d.as_object_mut() { obj.insert("memberToken".into(), t.clone()); }
        }
    }
    if !ok_flag(&d) {
        return Err(RemoteError::from_body(&d, "发送到队长机失败，确认同一 WiFi 且队长已建房"));
    }
    Ok(d)
}

/// 好友直邀：把房间邀请发到好友忆链的 /api/team/invite
/// （对方收件箱校验后界面弹接受/忽略）。目标与队长地址都
/// 须局域网形（invite::is_lan_url），防被当 SSRF 跳板；
/// 成功回对方响应原文，失败回人话（调用方退回复制邀请）。
pub fn send_invite(
    peer_url: &str,
    from_name: &str,
    captain_url: &str,
    code: &str,
) -> Result<Value, RemoteError> {
    send_invite_verified(peer_url, from_name, captain_url, code, "")
}

/// 直邀前身份确认：发现信标无签名，局域网任何机器都能
/// 广播好友的 id 把直邀地址劫持到自己机器、收走房间码。
/// 发送前先向目标机 GET /api/team/identity，要求它自报
/// 的发现 id 与好友绑定 id 一致才发邀请。注意 id 本身是
/// 公开的（信标里就有），这挡的是「只伪造信标、目标机
/// 是真忆链但不是好友本人」与地址被 DHCP 换人；自写
/// 服务冒充 identity 仍挡不住（无密钥体系），界面据此
/// 失败退回复制邀请由用户手动发，不假装已验明正身。
/// 身份核对三态（修复D）：旧版把「连不上/超时」与「身份
/// 不符」都回 false，网络一抖就误报身份对不上且不重试。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PeerIdentity {
    Verified,
    /// 对方应答了但 id 不符/不是忆链：真不符，不重试不直发。
    Mismatch,
    /// 连不上/超时/5xx：瞬时故障，可重试/进发件箱等恢复。
    Unreachable,
}

pub fn verify_peer_identity_detailed(
    peer_url: &str,
    expected_id: &str,
) -> Result<PeerIdentity, RemoteError> {
    let peer = crate::normalize_captain_url(peer_url)
        .filter(|u| crate::is_lan_url(u))
        .ok_or_else(|| RemoteError::new(400, "好友地址不对（应为局域网地址）"))?;
    let mut resp = match client()?
        .get(format!("{peer}/api/team/identity"))
        .timeout(Duration::from_secs(3))
        .send()
    {
        Ok(r) => r,
        Err(_) => return Ok(PeerIdentity::Unreachable),
    };
    let status = resp.status().as_u16();
    if status >= 500 || status == 429 {
        return Ok(PeerIdentity::Unreachable);
    }
    if status != 200 {
        return Ok(PeerIdentity::Mismatch);
    }
    let bytes = read_capped(&mut resp, 65_536).unwrap_or_default();
    let d: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));
    Ok(if d.get("app").and_then(Value::as_str) == Some("memchain")
        && d.get("id").and_then(Value::as_str) == Some(expected_id)
    { PeerIdentity::Verified } else { PeerIdentity::Mismatch })
}

pub fn verify_peer_identity(
    peer_url: &str,
    expected_id: &str,
) -> Result<bool, RemoteError> {
    Ok(verify_peer_identity_detailed(peer_url, expected_id)? == PeerIdentity::Verified)
}

/// 单次直邀尝试（发件箱轮询重试用，不内部循环堵通道）。
/// 回执对账：对方 ok 且 inviteId 与本地算的一致才算送达；
/// 回执丢/对不上按瞬时故障（对方收件箱去重，重发幂等）。
pub fn send_invite_once(
    peer_url: &str,
    from_name: &str,
    captain_url: &str,
    code: &str,
    expected_peer_id: &str,
) -> Result<Value, RemoteError> {
    let peer = crate::normalize_captain_url(peer_url)
        .filter(|u| crate::is_lan_url(u))
        .ok_or_else(|| RemoteError::new(400, "好友地址不对（应为局域网地址）"))?;
    let invite = crate::validate_invite(from_name, captain_url, code, "", 0)
        .map_err(|hint| RemoteError::new(400, hint))?;
    if !expected_peer_id.trim().is_empty() {
        match verify_peer_identity_detailed(&peer, expected_peer_id.trim())? {
            PeerIdentity::Verified => {}
            PeerIdentity::Mismatch => return Err(RemoteError::new(409,
                "对方机器身份对不上（可能不是好友本人或版本较旧），没直发邀请，改复制邀请手动发给他")),
            PeerIdentity::Unreachable => return Err(RemoteError::new(502,
                "暂时连不上好友的忆链确认身份，邀请已排队自动重试")),
        }
    }
    let body = json!({
        "fromName": from_name,
        "captainUrl": invite.captain_url,
        "code": invite.code,
    });
    let mut resp = client()?
        .post(format!("{peer}/api/team/invite"))
        .timeout(Duration::from_secs(4))
        .header("content-type", "application/json")
        .header("x-memchain-client", "1")
        .body(body.to_string())
        .send()
        .map_err(|e| RemoteError::new(502, format!("连不上好友的忆链：{e}")))?;
    let status = resp.status().as_u16();
    let bytes = read_capped(&mut resp, 65_536)?;
    let d: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));
    if status == 429 {
        return Err(RemoteError::new(429, hint_of(&d, "邀请发得太频繁，稍后自动重试")));
    }
    if !ok_flag(&d) {
        // 4xx 校验类不重试（status 透传供上层判定），5xx/无 ok 瞬时
        let st = if (400..500).contains(&status) { status } else { 502 };
        return Err(RemoteError::new(st,
            hint_of(&d, "好友的忆链没收下邀请（版本可能较旧），改复制邀请发给他")));
    }
    let ack_id = d.get("inviteId").and_then(Value::as_str).unwrap_or("");
    if ack_id != invite.id {
        return Err(RemoteError::new(502,
            "好友忆链回执对不上（可能版本较旧），邀请已排队自动重试"));
    }
    Ok(d)
}

/// 直邀带重试（修复D）：瞬时故障（连不上/超时/5xx/429/
/// 回执对不上）退避重试 4 次；身份不符/校验错误立即失败
/// 不重试。成功回执带 attempts/deduped/acked 供界面明示。
/// 仍失败由调用方落发件箱，后台轮询继续重试到送达/过期。
pub fn send_invite_verified(
    peer_url: &str,
    from_name: &str,
    captain_url: &str,
    code: &str,
    expected_peer_id: &str,
) -> Result<Value, RemoteError> {
    const BACKOFF_MS: [u64; 3] = [500, 1_500, 3_500];
    let mut last_err: Option<RemoteError> = None;
    for attempt in 0..=BACKOFF_MS.len() {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(BACKOFF_MS[attempt - 1]));
        }
        match send_invite_once(peer_url, from_name, captain_url, code, expected_peer_id) {
            Ok(mut d) => {
                if let Some(obj) = d.as_object_mut() {
                    obj.insert("acked".into(), json!(true));
                    obj.insert("attempts".into(), json!(attempt + 1));
                }
                return Ok(d);
            }
            Err(e) => {
                // 永久错误不重试：地址/码校验 400、身份不符 409
                if e.status == 400 || e.status == 409 {
                    return Err(e);
                }
                last_err = Some(e);
            }
        }
    }
    Err(last_err.unwrap_or_else(|| RemoteError::new(502, "邀请没送达，已排队自动重试")))
}

/// 好友探活（多信号之 HTTP 路）：先 identity（LAN 放行，
/// 带 id 供绑定好友核对，防 DHCP 换人冒充在线），identity
/// 不通再退 health 门禁标记。重试一次扛抖动。
/// 回 (online, identity_id)。
pub fn probe_peer(peer_url: &str) -> Result<(bool, Option<String>), RemoteError> {
    let peer = crate::normalize_captain_url(peer_url)
        .filter(|u| crate::is_lan_url(u))
        .ok_or_else(|| RemoteError::new(400, "好友地址不对（应为局域网地址）"))?;
    for attempt in 0..2 {
        if attempt > 0 { std::thread::sleep(Duration::from_millis(400)); }
        if let Ok(mut resp) = client()?
            .get(format!("{peer}/api/team/identity"))
            .timeout(Duration::from_secs(3)).send()
        {
            if resp.status().as_u16() == 200 {
                let bytes = read_capped(&mut resp, 65_536).unwrap_or_default();
                let d: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));
                if d.get("app").and_then(Value::as_str) == Some("memchain") {
                    let id = d.get("id").and_then(Value::as_str)
                        .filter(|x| !x.is_empty()).map(str::to_string);
                    return Ok((true, id));
                }
            }
        }
        // 旧版无 identity：health 门禁标记兜底（无 id）
        if ping_peer_once(&peer)? {
            return Ok((true, None));
        }
    }
    Ok((false, None))
}

fn ping_peer_once(peer: &str) -> Result<bool, RemoteError> {
    let mut resp = match client()?
        .get(format!("{peer}/api/health"))
        .timeout(Duration::from_secs(3))
        .send()
    {
        Ok(r) => r,
        Err(_) => return Ok(false),
    };
    let status = resp.status().as_u16();
    let bytes = read_capped(&mut resp, 65_536).unwrap_or_default();
    let d: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));
    Ok((status == 403
        && d.get("reason").and_then(Value::as_str) == Some("lan_forbidden"))
        || (status == 200
            && d.get("app").and_then(Value::as_str) == Some("memchain")))
}

/// 好友探活：GET 对方 /api/health。局域网来源会被门禁回
/// 403 lan_forbidden——这恰好证明对方 sidecar 在跑且是忆链
/// （回环自连时 200 app=memchain）。不走 team pull 探活：
/// 错码 pull 会记邀请码限速失败，探活几次把好友封一分钟。
pub fn ping_peer(peer_url: &str) -> Result<bool, RemoteError> {
    Ok(probe_peer(peer_url)?.0)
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
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    #[test]
    fn percent_encode_matches_encode_uri_component() {
        assert_eq!(percent_encode("123456"), "123456");
        assert_eq!(percent_encode("a b&c"), "a%20b%26c");
    }

    /// 回环 mock 队长机：按请求路径顺序回脚本响应，记录路径。
    fn mock_captain(
        script: Vec<(&'static str, &'static str)>,
    ) -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let seen2 = seen.clone();
        std::thread::spawn(move || {
            for (want_path, body) in script {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                reader.read_line(&mut first).unwrap();
                let path = first.split_whitespace().nth(1).unwrap_or("").to_string();
                assert!(path.starts_with(want_path), "want {want_path} got {path}");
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
                let mut req_body = String::new();
                if len > 0 {
                    let mut buf = vec![0u8; len];
                    reader.read_exact(&mut buf).unwrap();
                    req_body = String::from_utf8_lossy(&buf).to_string();
                }
                seen2.lock().unwrap().push(format!("{path}\n{req_body}"));
                let resp = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                stream.write_all(resp.as_bytes()).unwrap();
            }
        });
        (base, seen)
    }

    #[test]
    fn mirror_rejoins_when_member_missing_from_roster() {
        // since>0 跳过 join，但名单里没我（队长恢复旧状态）：
        // 补 join 后重拉，名单恢复有我
        let (base, seen) = mock_captain(vec![
            (
                "/api/team/pull",
                r#"{"ok":true,"seq":5,"members":["m2"],"events":[]}"#,
            ),
            (
                "/api/team/join",
                r#"{"ok":true,"memberId":"m1","members":["m2","m1"],"seq":6}"#,
            ),
            (
                "/api/team/pull",
                r#"{"ok":true,"seq":6,"members":["m2","m1"],"events":[{"seq":6,"type":"join","memberId":"m1"}]}"#,
            ),
        ]);
        let out = mirror_wait(&base, "123456", Some("m1"), None, None, None, "5", 0).unwrap();
        assert_eq!(out["members"].as_array().unwrap().len(), 2);
        assert_eq!(out["seq"], 6);
        assert_eq!(seen.lock().unwrap().len(), 3);
    }

    #[test]
    fn mirror_rejoin_pull_uses_newly_issued_token() {
        // 名单没我 -> 补 join 发新令牌 -> 重拉必须带新令牌
        // （原实现带旧令牌，队长机鉴权拒、自愈失效）
        let (base, seen) = mock_captain(vec![
            (
                "/api/team/pull",
                r#"{"ok":true,"seq":5,"members":["m2"],"events":[]}"#,
            ),
            (
                "/api/team/join",
                r#"{"ok":true,"memberId":"m1","memberToken":"new-token","members":["m2","m1"],"seq":6}"#,
            ),
            (
                "/api/team/pull",
                r#"{"ok":true,"seq":6,"members":["m2","m1"],"events":[]}"#,
            ),
        ]);
        let out = mirror_wait(&base, "123456", Some("m1"), Some("old-token"), None, None, "5", 0).unwrap();
        assert_eq!(out["memberToken"], "new-token");
        let paths = seen.lock().unwrap();
        assert!(paths[0].contains("memberToken=old-token"), "{}", paths[0]);
        assert!(paths[2].contains("memberToken=new-token"), "{}", paths[2]);
    }

    #[test]
    fn mirror_generated_member_id_used_for_pull_auth() {
        // 入参无 memberId：join 由队长机生成，pull 鉴权须带
        // 生成的 id+令牌（原实现不带，远程 pull 必被拒）
        let (base, seen) = mock_captain(vec![
            (
                "/api/team/join",
                r#"{"ok":true,"memberId":"m-new","memberToken":"tok-1","members":["m-new"],"seq":1}"#,
            ),
            (
                "/api/team/pull",
                r#"{"ok":true,"seq":1,"members":["m-new"],"events":[]}"#,
            ),
        ]);
        let out = mirror_wait(&base, "123456", None, None, None, None, "0", 0).unwrap();
        assert_eq!(out["memberId"], "m-new");
        let paths = seen.lock().unwrap();
        assert!(paths[1].contains("memberId=m-new"), "{}", paths[1]);
        assert!(paths[1].contains("memberToken=tok-1"), "{}", paths[1]);
    }

    #[test]
    fn mirror_error_carries_newly_issued_token() {
        // join 签发新令牌后 pull 失败：Err 必须回传令牌，
        // 调用方落盘后重试才不会被旧哈希锁死（0.4.12）
        let (base, _seen) = mock_captain(vec![
            ("/api/team/join", r#"{"ok":true,"memberId":"m1","memberToken":"tok-new","members":["m1"],"seq":1}"#),
            ("/api/team/pull", r#"{"ok":false,"hint":"房间不存在"}"#),
        ]);
        let err = mirror_wait(&base, "123456", Some("m1"), None, None, None, "0", 0).unwrap_err();
        assert_eq!(err.member_token.as_deref(), Some("tok-new"));
        assert_eq!(err.member_id.as_deref(), Some("m1"));
    }

    #[test]
    fn mirror_banned_reason_and_status_propagate() {
        let (base, _seen) = mock_captain(vec![
            ("/api/team/join", r#"{"ok":false,"reason":"team_banned","hint":"你已被队长移出这个团队，不能再加入"}"#),
        ]);
        let err = mirror_wait(&base, "123456", Some("m1"), None, None, None, "0", 0).unwrap_err();
        assert_eq!(err.status, 403);
        assert_eq!(err.reason.as_deref(), Some("team_banned"));
    }

    #[test]
    fn auto_rejoin_after_leave_hits_tombstone_team_left() {
        // leave 后在途长轮询：pull 名单没我 -> 自动补 join
        // 命中队长机墓碑回 team_left，不复活占席（0.4.19）；
        // 补 join 不带 explicitJoin
        let (base, seen) = mock_captain(vec![
            ("/api/team/pull", r#"{"ok":true,"seq":5,"members":["m2"],"events":[]}"#),
            ("/api/team/join", r#"{"ok":false,"reason":"team_left","hint":"你已退出这个团队，手动重新加入才会回来"}"#),
        ]);
        let err = mirror_wait(&base, "123456", Some("m1"), Some("tok"),
            None, None, "5", 0).unwrap_err();
        assert_eq!(err.status, 403);
        assert_eq!(err.reason.as_deref(), Some("team_left"));
        let seen = seen.lock().unwrap();
        assert!(!seen[1].contains("explicitJoin"),
            "自动补 join 不带 explicitJoin: {}", seen[1]);
        // 在途心跳 push：不在团队 -> 自动补 join 同样被挡
        let (base2, seen2) = mock_captain(vec![
            ("/api/team/push", r#"{"ok":false,"hint":"你还不在这个团队里，先凭邀请码加入再发送"}"#),
            ("/api/team/join", r#"{"ok":false,"reason":"team_left","hint":"你已退出这个团队，手动重新加入才会回来"}"#),
        ]);
        let err = push_remote(&base2, "123456", "m1", Some("tok"), None,
            None, "profile", r#"{"name":"甲"}"#, None).unwrap_err();
        assert_eq!(err.reason.as_deref(), Some("team_left"));
        assert!(!seen2.lock().unwrap()[1].contains("explicitJoin"));
        // 用户手动加入才带 explicitJoin 清墓碑
        let (base3, seen3) = mock_captain(vec![
            ("/api/team/join", r#"{"ok":true,"memberId":"m1","members":["m1"],"seq":6}"#),
            ("/api/team/pull", r#"{"ok":true,"seq":6,"members":["m1"],"events":[]}"#),
        ]);
        let out = mirror_wait_explicit(&base3, "123456", Some("m1"),
            Some("tok"), None, None, "0", 0, true).unwrap();
        assert_eq!(out["seq"], 6);
        assert!(seen3.lock().unwrap()[0].contains(r#""explicitJoin":true"#),
            "手动 join 带 explicitJoin");
    }

    #[test]
    fn push_remote_error_carries_rejoin_token() {
        // 不在团队 -> 补 join 发新令牌 -> 重发仍失败：
        // Err 回传新令牌，落盘后下次 push 带对令牌
        let (base, _seen) = mock_captain(vec![
            ("/api/team/push", r#"{"ok":false,"hint":"你还不在这个团队里，先凭邀请码加入再发送"}"#),
            ("/api/team/join", r#"{"ok":true,"memberId":"m1","memberToken":"tok-2","members":["m1"],"seq":1}"#),
            ("/api/team/push", r#"{"ok":false,"hint":"房间已解散"}"#),
        ]);
        let err = push_remote(&base, "123456", "m1", None, None, None, "chat",
            r#"{"id":"c1","text":"hi"}"#, Some("c1")).unwrap_err();
        assert_eq!(err.member_token.as_deref(), Some("tok-2"));
        assert_eq!(err.member_id.as_deref(), Some("m1"));
    }

    #[test]
    fn mirror_sends_self_generated_token_hash() {
        // 自生成令牌：join 只送哈希，新队长机不回明文也
        // 能 pull（明文在成员机本地，响应丢失不锁死）
        let hash = "a".repeat(64);
        let (base, seen) = mock_captain(vec![
            ("/api/team/join", r#"{"ok":true,"memberId":"m1","members":["m1"],"seq":1}"#),
            ("/api/team/pull", r#"{"ok":true,"seq":1,"members":["m1"],"events":[]}"#),
        ]);
        let out = mirror_wait(&base, "123456", Some("m1"), Some("tok-self"),
            Some(&hash), None, "0", 0).unwrap();
        assert!(out.get("memberToken").is_none());
        let seen = seen.lock().unwrap();
        assert!(seen[0].contains(&format!(r#""memberTokenHash":"{hash}""#)), "{}", seen[0]);
        assert!(!seen[0].contains(r#""memberToken":"#),
            "join 不得送令牌明文: {}", seen[0]);
        assert!(seen[1].contains("memberToken=tok-self"), "{}", seen[1]);
    }

    #[test]
    fn join_hash_only_falls_back_to_plaintext_for_old_captain() {
        // 旧队长机忽略哈希、已在册成员无明文回
        // team_token_invalid：才带明文重试一次兼容
        let hash = "b".repeat(64);
        let (base, seen) = mock_captain(vec![
            ("/api/team/join", r#"{"ok":false,"reason":"team_token_invalid","hint":"成员令牌不对"}"#),
            ("/api/team/join", r#"{"ok":true,"memberId":"m1","members":["m1"],"seq":1}"#),
            ("/api/team/pull", r#"{"ok":true,"seq":1,"members":["m1"],"events":[]}"#),
        ]);
        let out = mirror_wait(&base, "123456", Some("m1"), Some("tok-self"),
            Some(&hash), None, "0", 0).unwrap();
        assert_eq!(out["seq"], 1);
        let seen = seen.lock().unwrap();
        assert!(!seen[0].contains(r#""memberToken":"#), "首试只送哈希: {}", seen[0]);
        assert!(seen[1].contains(r#""memberToken":"tok-self""#),
            "旧队长机回退带明文: {}", seen[1]);
    }

    #[test]
    fn read_capped_and_invalid_payload() {
        let mut small: &[u8] = b"12345";
        assert_eq!(read_capped(&mut small, 5).unwrap(), b"12345");
        let mut big: &[u8] = b"123456";
        assert!(read_capped(&mut big, 5).is_err());
        // 无效 payload 在发网络前报错，不静默变 null 丢事件
        let err = push_remote(
            "http://127.0.0.1:1",
            "123456",
            "m1",
            None,
            None,
            None,
            "subtask",
            "{not json",
            None,
        )
        .unwrap_err();
        assert_eq!(err.status, 400);
    }

    #[test]
    fn send_invite_and_ping_peer() {
        // 公网目标本地先拒，不发网络
        assert!(send_invite("http://8.8.8.8:17890", "甲", "192.168.1.8", "123456").is_err());
        assert!(ping_peer("http://8.8.8.8:17890").is_err());
        let (base, seen) = mock_captain(vec![
            ("/api/team/invite", r#"{"ok":true,"inviteId":"inv-bcb802ae9b19d829","deduped":false}"#),
            ("/api/team/identity", r#"{"ok":true,"app":"memchain","id":"peer-x","port":17890}"#),
        ]);
        // mock 回 200，ping 认 lan_forbidden 标记（真机为 403 同体）
        let d = send_invite(&base, "甲", "192.168.1.8", "123456").unwrap();
        assert_eq!(d["inviteId"], "inv-bcb802ae9b19d829"); assert_eq!(d["acked"], true);
        // identity 探活（多信号 HTTP 路）认 memchain 自报
        assert!(ping_peer(&base).unwrap());
        assert_eq!(seen.lock().unwrap().len(), 2);
    }

    #[test]
    fn lan_requests_do_not_follow_redirects_off_lan() {
        // LAN 校验后跟随重定向等于没校验：307 会把邀请码
        // body（或 pull 的 memberToken query）带到重定向
        // 目标，目标可以是公网/内网任意地址。客户端必须
        // 不跟随，3xx 按失败处理、目标机不被联系。
        use std::sync::atomic::{AtomicBool, Ordering};
        let target = TcpListener::bind("127.0.0.1:0").unwrap();
        let target_addr = target.local_addr().unwrap();
        target.set_nonblocking(true).unwrap();
        let hit = Arc::new(AtomicBool::new(false));
        let hit2 = hit.clone();
        let stop = Arc::new(AtomicBool::new(false));
        let stop2 = stop.clone();
        std::thread::spawn(move || {
            while !stop2.load(Ordering::SeqCst) {
                match target.accept() {
                    Ok((mut stream, _)) => {
                        hit2.store(true, Ordering::SeqCst);
                        let body = r#"{"ok":true,"inviteId":"inv-redir"}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                            body.len(), body
                        );
                        let _ = stream.write_all(resp.as_bytes());
                    }
                    Err(_) => std::thread::sleep(Duration::from_millis(20)),
                }
            }
        });
        let first = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", first.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = first.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut len = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() { break; }
                if let Some(v) = line.to_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap_or(0);
                }
            }
            if len > 0 {
                let mut buf = vec![0u8; len];
                reader.read_exact(&mut buf).unwrap();
            }
            let resp = format!(
                "HTTP/1.1 307 Temporary Redirect\r\nlocation: http://{target_addr}/api/team/invite\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
            );
            stream.write_all(resp.as_bytes()).unwrap();
        });
        let out = send_invite(&base, "甲", "192.168.1.8", "123456");
        std::thread::sleep(Duration::from_millis(200));
        stop.store(true, Ordering::SeqCst);
        assert!(out.is_err(), "重定向响应不能当邀请成功: {out:?}");
        assert!(!hit.load(Ordering::SeqCst), "重定向目标不许被联系");
    }

    #[test]
    fn send_invite_verifies_peer_identity_first() {
        // 身份对不上：不发邀请（房间码不落到冒充者手里）
        let (base, seen) = mock_captain(vec![
            ("/api/team/identity", r#"{"ok":true,"app":"memchain","id":"peer-real","port":17890}"#),
        ]);
        let err = send_invite_verified(
            &base, "甲", "192.168.1.8", "123456", "peer-friend",
        ).unwrap_err();
        assert_eq!(err.status, 409);
        assert_eq!(seen.lock().unwrap().len(), 1, "只查身份、没发邀请");
        // 身份对上才发
        let (base2, seen2) = mock_captain(vec![
            ("/api/team/identity", r#"{"ok":true,"app":"memchain","id":"peer-friend","port":17890}"#),
            ("/api/team/invite", r#"{"ok":true,"inviteId":"inv-bcb802ae9b19d829","deduped":true}"#),
        ]);
        let d = send_invite_verified(
            &base2, "甲", "192.168.1.8", "123456", "peer-friend",
        ).unwrap();
        assert_eq!(d["inviteId"], "inv-bcb802ae9b19d829"); assert_eq!(d["deduped"], true);
        assert_eq!(seen2.lock().unwrap().len(), 2);
    }

    #[test]
    fn send_invite_retries_transient_then_acks() {
        // 网络波动：前两次回执对不上/没收下，第三次真回执
        // 才算送达；attempts 明示，收件箱去重保证不重复弹
        let (base, seen) = mock_captain(vec![
            ("/api/team/invite", r#"{"ok":false,"hint":"busy"}"#),
            ("/api/team/invite", r#"{"ok":true,"inviteId":"inv-wrong"}"#),
            ("/api/team/invite", r#"{"ok":true,"inviteId":"inv-bcb802ae9b19d829","deduped":true}"#),
        ]);
        let d = send_invite(&base, "甲", "192.168.1.8", "123456").unwrap();
        assert_eq!(d["attempts"], 3);
        assert_eq!(d["acked"], true);
        assert_eq!(seen.lock().unwrap().len(), 3);
    }

    #[test]
    fn push_remote_rejoins_and_retries_once_when_not_member() {
        let (base, seen) = mock_captain(vec![
            (
                "/api/team/push",
                r#"{"ok":false,"hint":"你还不在这个团队里，先凭邀请码加入再发送"}"#,
            ),
            (
                "/api/team/join",
                r#"{"ok":true,"memberId":"m1","members":["m1"],"seq":1}"#,
            ),
            ("/api/team/push", r#"{"ok":true,"seq":2,"deduped":false}"#),
        ]);
        let out = push_remote(
            &base,
            "123456",
            "m1",
            None,
            None,
            None,
            "chat",
            r#"{"id":"c1","text":"hi"}"#,
            Some("c1"),
        )
        .unwrap();
        assert_eq!(out["seq"], 2);
        assert_eq!(seen.lock().unwrap().len(), 3);
    }

    #[test]
    fn join_rotation_proof_retries_without_old_plaintext() {
        // 队长换 IP：新令牌哈希 join 被拒并回 nonce，本机
        // 以旧哈希算 proof 重试；全程不送旧明文/旧哈希原文
        let old_hash = crate::token::sha256_hex(b"old-token");
        let new_hash = crate::token::sha256_hex(b"new-token");
        let (base, seen) = mock_captain(vec![
            ("/api/team/join", r#"{"ok":false,"reason":"team_token_invalid","hint":"成员令牌不对","rotationNonce":"nonce-9"}"#),
            ("/api/team/join", r#"{"ok":true,"memberId":"m1","members":["m1"],"seq":3}"#),
            ("/api/team/pull", r#"{"ok":true,"seq":3,"members":["m1"],"events":[]}"#),
        ]);
        let out = mirror_wait(&base, "123456", Some("m1"), Some("new-token"),
            Some(&new_hash), Some(&old_hash), "0", 0).unwrap();
        assert_eq!(out["seq"], 3);
        let seen = seen.lock().unwrap();
        let proof = crate::token::token_rotation_proof(
            &old_hash, "nonce-9", "123456", "m1", &new_hash);
        assert!(seen[1].contains(&format!(r#""memberTokenProof":"{proof}""#)),
            "重试带绑定 proof: {}", seen[1]);
        assert!(seen[1].contains(r#""memberTokenNonce":"nonce-9""#));
        for req in seen.iter() {
            assert!(!req.contains("old-token"), "不送旧明文: {req}");
            assert!(!req.contains(&old_hash), "不送旧哈希原文: {req}");
        }
        // 有旧索引但队长机旧版不回 nonce：不把新明文白送出去
        let (base2, seen2) = mock_captain(vec![
            ("/api/team/join", r#"{"ok":false,"reason":"team_token_invalid","hint":"成员令牌不对"}"#),
        ]);
        let err = mirror_wait(&base2, "123456", Some("m1"), Some("new-token"),
            Some(&new_hash), Some(&old_hash), "0", 0).unwrap_err();
        assert_eq!(err.reason.as_deref(), Some("team_token_invalid"));
        assert_eq!(seen2.lock().unwrap().len(), 1, "不做明文回退");
    }
}
