//! 好友直邀收件箱：局域网发现到的好友上线后，队长可直接把
//! 房间邀请发到对方忆链（POST /api/team/invite，LAN 门禁只
//! 放行这一入口），对方界面弹出「接受/忽略」，接受才凭
//! 地址+邀请码走既有 join——邀请本身不构成加入凭据、不自动
//! 进房。收件箱/发件箱可序列化落 kv（修复D：退出重进/重启
//! 后未过期邀请与未送达重试队列恢复，不再内存即清）：
//! 去重（同队长地址+邀请码只留最新）、上限、过期清理都在
//! 这里，core 路由只做形状转发，口径可单测。

use crate::lan::{is_private_ipv4, normalize_captain_url};
use crate::{normalize_room_code, sanitize_name};

/// 邀请有效期：15 分钟（修复D 由 5 分钟放宽：网络波动/退出
/// 重进/重启恢复都要窗口；仍过期清理，不无限躺）。队长发完好友没及时看就过期重发，
/// 不让旧邀请在收件箱里躺到房间早已解散还被点开。
pub const INVITE_TTL_MS: i64 = 15 * 60 * 1000;
/// 收件箱上限：局域网里任何人都能发邀请，灌爆时淘汰最旧。
pub const MAX_INVITES: usize = 20;
/// 同一来源 IP 直邀限流：1 分钟最多 6 条。直邀入口对
/// 局域网开放且无身份凭据，不限流时任何人可刷爆收件箱
/// （淘汰真邀请）并反复弹通知骚扰；正常队长重发远低于此。
pub const INVITE_RATE_MAX: usize = 6;
/// 同一来源 IP 在收件箱里同时最多占的条数（0.4.17
/// 防洪泛挤真邀请）：正常队长一间房一条、转邀至多两间；
/// 同 IP 发第 3 条不同邀请时只淘汰自己最旧那条，
/// 不占别人的格子。来源为空（本机直调）不限。
pub const MAX_INVITES_PER_IP: usize = 2;
pub const INVITE_RATE_WINDOW_MS: i64 = 60_000;

/// 一条待处理邀请（captain_url 已规范化，code 已校验）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamInvite {
    pub id: String,
    pub from_name: String,
    pub captain_url: String,
    pub code: String,
    pub at: i64,
    pub expires_at: i64,
    /// 来源 IP（sidecar 按 socket 注入，只作限流/排查，不回界面）。
    pub source_ip: String,
    /// captain_url 主机与来源 IP 不一致：邀请不是队长机
    /// 本人发的（可能是队员转邀，也可能是冒名把人骗去连
    /// 别人的房间）。不拒绝（转邀是正当用法），界面必须
    /// 警告、由接受者确认是队友发的再进房。
    pub host_mismatch: bool,
}

/// 规范化 URL 的主机部分（小写、去括号）。
fn url_host(normalized: &str) -> String {
    let rest = normalized
        .strip_prefix("http://")
        .or_else(|| normalized.strip_prefix("https://"))
        .unwrap_or("");
    let authority = rest.split('/').next().unwrap_or("");
    if let Some(stripped) = authority.strip_prefix('[') {
        stripped.split(']').next().unwrap_or("").to_lowercase()
    } else {
        authority.split(':').next().unwrap_or("").to_lowercase()
    }
}

/// 来源 IP 归一：去括号/zone、IPv4-mapped IPv6 还原 IPv4，
/// 与 captain_url 主机同口径比较。
fn normalize_source_ip(ip: &str) -> String {
    let ip = ip.trim().trim_start_matches('[').trim_end_matches(']');
    let ip = ip.split('%').next().unwrap_or("");
    let lower = ip.to_lowercase();
    lower.strip_prefix("::ffff:").unwrap_or(&lower).to_string()
}

/// 邀请目标/队长地址是否局域网可达形：私有 IPv4、回环、
/// 链路本地、*.local 主机名。公网地址拒绝——直邀是局域网
/// 功能，放行公网会把「点接受就连过去」变成钓鱼入口，
/// 也防 inviteSend 被当 SSRF 跳板打公网。
pub fn is_lan_url(url: &str) -> bool {
    let Some(normalized) = normalize_captain_url(url) else {
        return false;
    };
    let host = url_host(&normalized);
    let host = host.as_str();
    if host == "localhost" || host == "::1" || host.ends_with(".local") {
        return true;
    }
    if is_private_ipv4(host) {
        return true;
    }
    // 回环 127/8 与链路本地 169.254/16（同机双实例/直连网线）
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() == 4 {
        if let (Ok(a), Ok(b)) = (parts[0].parse::<u32>(), parts[1].parse::<u32>()) {
            return a == 127 || (a == 169 && b == 254);
        }
    }
    false
}

/// 校验并规范化一条邀请入参；不合法回人话原因。
/// from_name 清洗截断（信标昵称同口径），空时回「队友」。
pub fn validate_invite(
    from_name: &str,
    captain_url: &str,
    code: &str,
    source_ip: &str,
    now: i64,
) -> Result<TeamInvite, String> {
    // 自定义房间码直邀可用：规范化大写后存，接受方凭
    // 规范形 join（旧 6 位数字不受影响）
    let code = normalize_room_code(code)
        .ok_or("邀请里的房间码不对（4-12 位字母、数字或连字符）")?;
    let captain_url = normalize_captain_url(captain_url)
        .filter(|u| is_lan_url(u))
        .ok_or("邀请里的队长机地址不对（应为局域网地址）")?;
    let from_name = sanitize_name(from_name)
        .map(|n| n.chars().take(32).collect::<String>())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "队友".into());
    let source_ip = normalize_source_ip(source_ip);
    // 身份绑定校验：队长本人直邀时 captain_url 主机应
    // 等于来源 IP；不等（队员转邀/主机名无法核对/冒名）
    // 标 host_mismatch，界面警告后由接受者确认。来源
    // 为空是本机直调（发送侧自校验），不标。
    let host_mismatch =
        !source_ip.is_empty() && url_host(&captain_url) != source_ip;
    Ok(TeamInvite {
        id: invite_id(&captain_url, &code),
        from_name,
        captain_url,
        code,
        at: now,
        expires_at: now + INVITE_TTL_MS,
        source_ip,
        host_mismatch,
    })
}

/// 邀请 id：队长地址+邀请码的 FNV-1a 指纹（去重键同源，
/// 同房间重复邀请刷新同一条，不在界面堆一排）。
pub fn invite_id(captain_url: &str, code: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in captain_url.bytes().chain([0]).chain(code.bytes()) {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("inv-{hash:016x}")
}

/// 内存收件箱（core aux 通道进程内单例持有）。
#[derive(Debug, Default)]
pub struct InviteInbox {
    invites: Vec<TeamInvite>,
    /// per-IP 限流记录 (source_ip, at)，窗口外自动清。
    hits: Vec<(String, i64)>,
}

impl InviteInbox {
    pub fn new() -> Self {
        Self::default()
    }

    fn prune(&mut self, now: i64) {
        self.invites.retain(|i| i.expires_at > now);
    }

    /// 收一条邀请：先 per-IP 限流（超限回 Err，调用方
    /// 429，不入箱不弹通知），再清过期、同 id 刷新（队长
    /// 重发延长有效期、更新昵称），超上限淘汰最旧。回
    /// 是否新邀请（界面据此只对新邀请弹一次通知）。
    /// 来源为空（本机直调）不限流。
    pub fn receive(&mut self, invite: TeamInvite, now: i64) -> Result<InviteReceipt, String> {
        self.hits
            .retain(|(_, at)| now - at < INVITE_RATE_WINDOW_MS);
        if !invite.source_ip.is_empty() {
            let recent = self
                .hits
                .iter()
                .filter(|(ip, _)| ip == &invite.source_ip)
                .count();
            if recent >= INVITE_RATE_MAX {
                return Err(
                    "邀请发得太频繁了，稍等一分钟再发".into()
                );
            }
            self.hits.push((invite.source_ip.clone(), now));
        }
        self.prune(now);
        let is_new = !self.invites.iter().any(|i| i.id == invite.id);
        self.invites.retain(|i| i.id != invite.id);
        // 每 IP 上限：超限只淘汰该 IP 自己最旧的邀请
        if !invite.source_ip.is_empty() {
            while self
                .invites
                .iter()
                .filter(|i| i.source_ip == invite.source_ip)
                .count()
                >= MAX_INVITES_PER_IP
            {
                let Some(at) = self
                    .invites
                    .iter()
                    .position(|i| i.source_ip == invite.source_ip)
                else {
                    break;
                };
                self.invites.remove(at);
            }
        }
        self.invites.push(invite);
        while self.invites.len() > MAX_INVITES {
            // 全局超限先淘汰占格最多的 IP 的最旧条（洪泛
            // 来源先让位），各 IP 都只占 1 格时才淘汰最旧
            let mut counts: Vec<(&str, usize)> = Vec::new();
            for i in &self.invites {
                match counts.iter_mut().find(|(ip, _)| *ip == i.source_ip) {
                    Some(slot) => slot.1 += 1,
                    None => counts.push((&i.source_ip, 1)),
                }
            }
            let hog = counts
                .iter()
                .filter(|(ip, n)| !ip.is_empty() && *n > 1)
                .max_by_key(|(_, n)| *n)
                .map(|(ip, _)| ip.to_string());
            let at = hog
                .and_then(|ip| {
                    self.invites.iter().position(|i| i.source_ip == ip)
                })
                .unwrap_or(0);
            self.invites.remove(at);
        }
        Ok(InviteReceipt {
            invite_id: self.invites.last().map(|i| i.id.clone()).unwrap_or_default(),
            is_new,
            deduped: !is_new,
            expires_at: self.invites.last().map(|i| i.expires_at).unwrap_or(now),
            received_at: now,
        })
    }

    /// 当前未过期邀请（新到在前，界面直接渲染）。
    pub fn list(&mut self, now: i64) -> Vec<TeamInvite> {
        self.prune(now);
        self.invites.iter().rev().cloned().collect()
    }

    /// 忽略/接受后移除；回是否真的移除了。
    pub fn dismiss(&mut self, id: &str, now: i64) -> bool {
        self.prune(now);
        let before = self.invites.len();
        self.invites.retain(|i| i.id != id);
        self.invites.len() != before
    }
}

/// 收件回执（修复D）：发送方凭 invite_id 对账确认真送达，
/// 重试同一邀请回 deduped=true 仍算送达（幂等），界面据
/// is_new 只弹一次通知。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InviteReceipt {
    pub invite_id: String,
    pub is_new: bool,
    pub deduped: bool,
    pub expires_at: i64,
    pub received_at: i64,
}

impl InviteInbox {
    /// 序列化落 kv（只存未过期邀请本体；限流 hits 不落盘，
    /// 重启后限流窗口重置可接受，邀请本身不丢才是重点）。
    pub fn to_json(&mut self, now: i64) -> String {
        self.prune(now);
        let arr: Vec<serde_json::Value> = self.invites.iter().map(|i| serde_json::json!({
            "id": i.id, "fromName": i.from_name, "captainUrl": i.captain_url,
            "code": i.code, "at": i.at, "expiresAt": i.expires_at,
            "sourceIp": i.source_ip, "hostMismatch": i.host_mismatch,
        })).collect();
        serde_json::json!({"v":1,"invites":arr}).to_string()
    }
    /// 从 kv 恢复：逐条重新校验（坏条目丢弃不整箱报废），
    /// 过期丢弃、同 id 只留过期最晚一条、上限截断。
    pub fn from_json(raw: &str, now: i64) -> InviteInbox {
        let mut inbox = InviteInbox::new();
        let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) else { return inbox };
        let Some(arr) = v.get("invites").and_then(|x| x.as_array()) else { return inbox };
        for item in arr {
            let g = |k: &str| item.get(k).and_then(|x| x.as_str()).unwrap_or("");
            let at = item.get("at").and_then(|x| x.as_i64()).unwrap_or(now);
            let expires = item.get("expiresAt").and_then(|x| x.as_i64()).unwrap_or(0);
            if expires <= now { continue; }
            let Ok(mut inv) = validate_invite(g("fromName"), g("captainUrl"), g("code"), g("sourceIp"), at) else { continue };
            inv.expires_at = expires;
            inv.host_mismatch = item.get("hostMismatch").and_then(|x| x.as_bool()).unwrap_or(inv.host_mismatch);
            if let Some(prev) = inbox.invites.iter_mut().find(|i| i.id == inv.id) {
                if inv.expires_at > prev.expires_at { *prev = inv; }
            } else { inbox.invites.push(inv); }
        }
        inbox.invites.sort_by_key(|i| i.at);
        while inbox.invites.len() > MAX_INVITES { inbox.invites.remove(0); }
        inbox
    }
}

/// 发件箱一条待送达邀请（修复D）：发送失败/对方离线/网络
/// 波动时落 kv，之后轮询/重启恢复自动重试，收到回执才删。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutboxInvite {
    pub to_url: String,
    pub from_name: String,
    pub captain_url: String,
    pub code: String,
    pub expected_peer_id: String,
    pub attempts: u32,
    pub created_at: i64,
    pub next_retry_at: i64,
    pub last_error: String,
}
pub const OUTBOX_MAX_ATTEMPTS: u32 = 12;
pub const OUTBOX_MAX: usize = 20;
/// 退避表（毫秒）：快重试扛抖动，慢重试等对方上线/网络恢复。
pub fn outbox_backoff_ms(attempts: u32) -> i64 {
    match attempts { 0|1 => 1_000, 2 => 3_000, 3 => 8_000, 4 => 20_000, 5 => 45_000, _ => 90_000 }
}
#[derive(Debug, Default)]
pub struct InviteOutbox { pub entries: Vec<OutboxInvite> }
impl InviteOutbox {
    pub fn new() -> Self { Self::default() }
    fn key(e: &OutboxInvite) -> String { format!("{}|{}|{}", e.to_url, e.captain_url, e.code) }
    /// 入队去重：同目标同房间只留一条（刷新昵称/身份绑定）。
    pub fn enqueue(&mut self, mut e: OutboxInvite, now: i64) {
        if let Some(prev) = self.entries.iter_mut().find(|x| Self::key(x) == Self::key(&e)) {
            prev.from_name = e.from_name; prev.expected_peer_id = e.expected_peer_id;
            prev.next_retry_at = prev.next_retry_at.min(e.next_retry_at);
            return;
        }
        e.created_at = if e.created_at > 0 { e.created_at } else { now };
        self.entries.push(e);
        while self.entries.len() > OUTBOX_MAX { self.entries.remove(0); }
    }
    pub fn remove(&mut self, to_url: &str, captain_url: &str, code: &str) {
        self.entries.retain(|e| !(e.to_url == to_url && e.captain_url == captain_url && e.code == code));
    }
    /// 到期可重试条目（超次数/超 TTL 窗口的先清掉）。
    pub fn due(&mut self, now: i64) -> Vec<OutboxInvite> {
        self.entries.retain(|e| e.attempts < OUTBOX_MAX_ATTEMPTS && now - e.created_at < INVITE_TTL_MS);
        self.entries.iter().filter(|e| e.next_retry_at <= now).cloned().collect()
    }
    pub fn mark_failed(&mut self, to_url: &str, captain_url: &str, code: &str, err: &str, now: i64) {
        if let Some(e) = self.entries.iter_mut().find(|e| e.to_url == to_url && e.captain_url == captain_url && e.code == code) {
            e.attempts += 1; e.last_error = err.chars().take(200).collect();
            e.next_retry_at = now + outbox_backoff_ms(e.attempts);
        }
        self.entries.retain(|e| e.attempts < OUTBOX_MAX_ATTEMPTS);
    }
    pub fn to_json(&self) -> String {
        let arr: Vec<serde_json::Value> = self.entries.iter().map(|e| serde_json::json!({
            "toUrl":e.to_url,"fromName":e.from_name,"captainUrl":e.captain_url,"code":e.code,
            "expectedPeerId":e.expected_peer_id,"attempts":e.attempts,"createdAt":e.created_at,
            "nextRetryAt":e.next_retry_at,"lastError":e.last_error})).collect();
        serde_json::json!({"v":1,"entries":arr}).to_string()
    }
    pub fn from_json(raw: &str, now: i64) -> InviteOutbox {
        let mut out = InviteOutbox::new();
        let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) else { return out };
        let Some(arr) = v.get("entries").and_then(|x| x.as_array()) else { return out };
        for item in arr {
            let g = |k: &str| item.get(k).and_then(|x| x.as_str()).unwrap_or("").to_string();
            let created = item.get("createdAt").and_then(|x| x.as_i64()).unwrap_or(now);
            if now - created >= INVITE_TTL_MS { continue; }
            // 恢复时逐条校验地址/码，坏条目不复活
            if validate_invite(&g("fromName"), &g("captainUrl"), &g("code"), "", now).is_err()
                || !is_lan_url(&g("toUrl")) { continue; }
            out.enqueue(OutboxInvite {
                to_url: g("toUrl"), from_name: g("fromName"), captain_url: g("captainUrl"),
                code: normalize_room_code(&g("code")).unwrap_or_else(|| g("code")),
                expected_peer_id: g("expectedPeerId"),
                attempts: item.get("attempts").and_then(|x| x.as_u64()).unwrap_or(0) as u32,
                created_at: created,
                next_retry_at: item.get("nextRetryAt").and_then(|x| x.as_i64()).unwrap_or(now),
                last_error: g("lastError"),
            }, now);
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn invite(from: &str, url: &str, code: &str, now: i64) -> TeamInvite {
        validate_invite(from, url, code, "192.168.1.8", now).unwrap()
    }

    #[test]
    fn validate_invite_guards() {
        let ok = invite("小明", "192.168.1.8", "123456", 1_000);
        assert_eq!(ok.captain_url, "http://192.168.1.8:17890");
        assert_eq!(ok.expires_at, 1_000 + INVITE_TTL_MS);
        // 公网/畸形地址、坏码全拒（直邀只走局域网）
        assert!(validate_invite("x", "http://8.8.8.8:17890", "123456", "", 0).is_err());
        assert!(validate_invite("x", "https://example.com", "123456", "", 0).is_err());
        assert!(validate_invite("x", "192.168.1.8", "123", "", 0).is_err());
        assert!(validate_invite("x", "192.168.1.8", "-team1", "", 0).is_err());
        assert!(validate_invite("x", "192.168.1.8", "team 1", "", 0).is_err());
        // 自定义房间码直邀：小写输入规范化大写存
        assert_eq!(invite("甲", "192.168.1.8", "team-2026", 0).code, "TEAM-2026");
        assert_eq!(invite("甲", "192.168.1.8", "012345", 0).code, "012345");
        // 回环/链路本地/.local 放行（同机双实例、直连、mDNS 名）
        assert!(is_lan_url("http://127.0.0.1:17890"));
        assert!(is_lan_url("http://169.254.1.2:17890"));
        assert!(is_lan_url("http://captain.local:17890"));
        assert!(!is_lan_url("http://192.168.1.999:17890"));
        // 昵称清洗：控制字符剥掉、超长截断、空回队友
        assert_eq!(invite("  ", "10.0.0.2", "123456", 0).from_name, "队友");
        // 身份绑定：captain 主机=来源 IP 不警告；不等标
        // host_mismatch（转邀/冒名，界面警告不拒绝）
        assert!(!invite("甲", "192.168.1.8", "123456", 0).host_mismatch);
        let forwarded =
            validate_invite("乙", "192.168.1.8", "123456", "192.168.1.9", 0).unwrap();
        assert!(forwarded.host_mismatch);
        // IPv4-mapped 来源与主机名 captain：前者归一后相等，
        // 后者无法核对按不一致警告
        let mapped = validate_invite(
            "甲", "192.168.1.8", "123456", "::ffff:192.168.1.8", 0).unwrap();
        assert!(!mapped.host_mismatch);
        let named = validate_invite(
            "甲", "captain.local", "123456", "192.168.1.8", 0).unwrap();
        assert!(named.host_mismatch);
        // 本机直调无来源不标
        assert!(!validate_invite("甲", "192.168.1.8", "123456", "", 0)
            .unwrap().host_mismatch);
    }

    #[test]
    fn inbox_per_ip_rate_limit() {
        let mut inbox = InviteInbox::new();
        for i in 0..INVITE_RATE_MAX {
            let inv = validate_invite(
                "x", "192.168.1.8", &format!("{}", 200_000 + i),
                "192.168.1.8", 1_000).unwrap();
            assert!(inbox.receive(inv, 1_000).is_ok(), "第 {i} 条应放行");
        }
        let over = validate_invite(
            "x", "192.168.1.8", "299999", "192.168.1.8", 2_000).unwrap();
        assert!(inbox.receive(over, 2_000).is_err(), "同 IP 超限拒绝");
        // 别的 IP 不受影响；窗口过后同 IP 恢复
        let other = validate_invite(
            "x", "192.168.1.8", "299998", "192.168.1.9", 2_000).unwrap();
        assert!(inbox.receive(other, 2_000).is_ok());
        let later = validate_invite(
            "x", "192.168.1.8", "299997", "192.168.1.8",
            1_000 + INVITE_RATE_WINDOW_MS).unwrap();
        assert!(inbox.receive(later, 1_000 + INVITE_RATE_WINDOW_MS).is_ok());
    }

    #[test]
    fn inbox_dedupe_expiry_cap_dismiss() {
        let mut inbox = InviteInbox::new();
        assert!(inbox.receive(invite("甲", "192.168.1.8", "111111", 0), 0).unwrap().is_new);
        // 同房间重发：刷新同一条、不算新邀请
        let r=inbox.receive(invite("甲", "192.168.1.8", "111111", 60_000), 60_000).unwrap(); assert!(!r.is_new && r.deduped);
        assert_eq!(inbox.list(60_000).len(), 1);
        assert_eq!(inbox.list(60_000)[0].expires_at, 60_000 + INVITE_TTL_MS);
        // 过期自动清
        assert!(inbox.list(60_000 + INVITE_TTL_MS + 1).is_empty());
        // 上限淘汰最旧
        for i in 0..(MAX_INVITES + 5) {
            // 不同来源 IP（同 IP 会先被限流，见下个测试）
            let inv = validate_invite(
                "x", "192.168.1.8", &format!("{}", 100_000 + i),
                &format!("192.168.1.{}", 10 + i), 1_000,
            ).unwrap();
            inbox.receive(inv, 1_000).unwrap();
        }
        let list = inbox.list(1_000);
        assert_eq!(list.len(), MAX_INVITES);
        assert_eq!(list[0].code, format!("{}", 100_000 + MAX_INVITES + 4));
        // dismiss
        let id = list[0].id.clone();
        assert!(inbox.dismiss(&id, 1_000));
        assert!(!inbox.dismiss(&id, 1_000));
        assert_eq!(inbox.list(1_000).len(), MAX_INVITES - 1);
    }

    #[test]
    fn inbox_per_ip_cap_protects_real_invite() {
        // 单 IP 洪泛不同房间邀请：只占 2 格、淘汰自己最旧，
        // 真邀请不被挤（0.4.17）
        let mut inbox = InviteInbox::new();
        let real = validate_invite("真队长", "192.168.1.8", "111111",
            "192.168.1.8", 0).unwrap();
        assert!(inbox.receive(real, 0).unwrap().is_new);
        for i in 0..10 {
            // 绕开每分钟限流用间隔时刻，验的是占格上限
            let at = (i as i64 + 1) * INVITE_RATE_WINDOW_MS;
            let inv = validate_invite("伪造", "192.168.1.99",
                &format!("{}", 200_000 + i), "192.168.1.99", at).unwrap();
            inbox.receive(inv, at).unwrap();
            let list = inbox.list(at);
            assert!(list.iter().any(|x| x.code == "111111")
                || at >= INVITE_TTL_MS, "真邀请未过期前不被挤");
            assert!(list.iter()
                .filter(|x| x.source_ip == "192.168.1.99").count()
                <= MAX_INVITES_PER_IP, "单 IP 占格封顶");
        }
        // 同 IP 第 3 条淘汰自己最旧、保留最新两条
        let mut inbox2 = InviteInbox::new();
        for (i, code) in ["300001", "300002", "300003"].iter().enumerate() {
            let at = i as i64 * INVITE_RATE_WINDOW_MS;
            let inv = validate_invite("甲", "192.168.1.8", code,
                "192.168.1.8", at).unwrap();
            inbox2.receive(inv, at).unwrap();
        }
        let codes: Vec<String> = inbox2.list(2 * INVITE_RATE_WINDOW_MS)
            .iter().map(|i| i.code.clone()).collect();
        assert_eq!(codes, ["300003", "300002"]);
    }

    #[test]
    fn inbox_persist_restore_dedupe_expiry() {
        let mut inbox = InviteInbox::new();
        inbox.receive(invite("甲", "192.168.1.8", "111111", 0), 0).unwrap();
        let raw = inbox.to_json(0);
        // 退出重进：新进程从 kv 恢复，未过期邀请还在
        let mut restored = InviteInbox::from_json(&raw, 60_000);
        assert_eq!(restored.list(60_000).len(), 1);
        assert_eq!(restored.list(60_000)[0].code, "111111");
        // 过期后恢复为空；坏数据不整箱报废
        assert!(InviteInbox::from_json(&raw, INVITE_TTL_MS + 1).list(INVITE_TTL_MS + 1).is_empty());
        assert!(InviteInbox::from_json("garbage", 0).list(0).is_empty());
        assert!(InviteInbox::from_json(r#"{"invites":[{"captainUrl":"http://8.8.8.8","code":"111111","expiresAt":999999999}]}"#, 0).list(0).is_empty());
    }
    #[test]
    fn outbox_dedupe_backoff_restore() {
        let mut out = InviteOutbox::new();
        let e = OutboxInvite { to_url: "http://192.168.1.9:17890".into(), from_name: "甲".into(),
            captain_url: "http://192.168.1.8:17890".into(), code: "111111".into(),
            expected_peer_id: "peer-1".into(), attempts: 0, created_at: 0, next_retry_at: 0, last_error: String::new() };
        out.enqueue(e.clone(), 0); out.enqueue(e, 0);
        assert_eq!(out.entries.len(), 1, "同目标同房间去重");
        assert_eq!(out.due(0).len(), 1);
        out.mark_failed("http://192.168.1.9:17890", "http://192.168.1.8:17890", "111111", "连不上", 0);
        assert!(out.due(0).is_empty(), "退避期内不重试");
        assert_eq!(out.due(outbox_backoff_ms(1)).len(), 1);
        let raw = out.to_json();
        let mut restored = InviteOutbox::from_json(&raw, 1_000);
        assert_eq!(restored.entries.len(), 1);
        assert_eq!(restored.entries[0].expected_peer_id, "peer-1");
        restored.remove("http://192.168.1.9:17890", "http://192.168.1.8:17890", "111111");
        assert!(restored.entries.is_empty());
        // 超 TTL 窗口不恢复
        assert!(InviteOutbox::from_json(&raw, INVITE_TTL_MS + 1).entries.is_empty());
    }
}
