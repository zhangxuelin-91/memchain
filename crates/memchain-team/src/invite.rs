//! 好友直邀收件箱：局域网发现到的好友上线后，队长可直接把
//! 房间邀请发到对方忆链（POST /api/team/invite，LAN 门禁只
//! 放行这一入口），对方界面弹出「接受/忽略」，接受才凭
//! 地址+邀请码走既有 join——邀请本身不构成加入凭据、不自动
//! 进房。收件箱只在内存（重启即清，邀请本就 5 分钟过期）：
//! 去重（同队长地址+邀请码只留最新）、上限、过期清理都在
//! 这里，core 路由只做形状转发，口径可单测。

use crate::lan::{is_private_ipv4, normalize_captain_url};
use crate::{is_valid_code, sanitize_name};

/// 邀请有效期：5 分钟。队长发完好友没及时看就过期重发，
/// 不让旧邀请在收件箱里躺到房间早已解散还被点开。
pub const INVITE_TTL_MS: i64 = 5 * 60 * 1000;
/// 收件箱上限：局域网里任何人都能发邀请，灌爆时淘汰最旧。
pub const MAX_INVITES: usize = 20;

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
}

/// 邀请目标/队长地址是否局域网可达形：私有 IPv4、回环、
/// 链路本地、*.local 主机名。公网地址拒绝——直邀是局域网
/// 功能，放行公网会把「点接受就连过去」变成钓鱼入口，
/// 也防 inviteSend 被当 SSRF 跳板打公网。
pub fn is_lan_url(url: &str) -> bool {
    let Some(normalized) = normalize_captain_url(url) else {
        return false;
    };
    let rest = normalized
        .strip_prefix("http://")
        .or_else(|| normalized.strip_prefix("https://"))
        .unwrap_or("");
    let authority = rest.split('/').next().unwrap_or("");
    let host = if let Some(stripped) = authority.strip_prefix('[') {
        stripped.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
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
    let code = code.trim();
    if !is_valid_code(code) {
        return Err("邀请里的房间码不对（应为 6 位数字）".into());
    }
    let captain_url = normalize_captain_url(captain_url)
        .filter(|u| is_lan_url(u))
        .ok_or("邀请里的队长机地址不对（应为局域网地址）")?;
    let from_name = sanitize_name(from_name)
        .map(|n| n.chars().take(32).collect::<String>())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| "队友".into());
    Ok(TeamInvite {
        id: invite_id(&captain_url, code),
        from_name,
        captain_url,
        code: code.to_string(),
        at: now,
        expires_at: now + INVITE_TTL_MS,
        source_ip: source_ip.trim().to_string(),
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
}

impl InviteInbox {
    pub fn new() -> Self {
        Self::default()
    }

    fn prune(&mut self, now: i64) {
        self.invites.retain(|i| i.expires_at > now);
    }

    /// 收一条邀请：先清过期，同 id 刷新（队长重发延长有效期、
    /// 更新昵称），超上限淘汰最旧。回是否新邀请（界面据此
    /// 只对新邀请弹一次通知，重发不反复打扰）。
    pub fn receive(&mut self, invite: TeamInvite, now: i64) -> bool {
        self.prune(now);
        let is_new = !self.invites.iter().any(|i| i.id == invite.id);
        self.invites.retain(|i| i.id != invite.id);
        self.invites.push(invite);
        while self.invites.len() > MAX_INVITES {
            self.invites.remove(0);
        }
        is_new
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
        assert!(validate_invite("x", "192.168.1.8", "012345", "", 0).is_err());
        // 回环/链路本地/.local 放行（同机双实例、直连、mDNS 名）
        assert!(is_lan_url("http://127.0.0.1:17890"));
        assert!(is_lan_url("http://169.254.1.2:17890"));
        assert!(is_lan_url("http://captain.local:17890"));
        assert!(!is_lan_url("http://192.168.1.999:17890"));
        // 昵称清洗：控制字符剥掉、超长截断、空回队友
        assert_eq!(invite("  ", "10.0.0.2", "123456", 0).from_name, "队友");
    }

    #[test]
    fn inbox_dedupe_expiry_cap_dismiss() {
        let mut inbox = InviteInbox::new();
        assert!(inbox.receive(invite("甲", "192.168.1.8", "111111", 0), 0));
        // 同房间重发：刷新同一条、不算新邀请
        assert!(!inbox.receive(invite("甲", "192.168.1.8", "111111", 60_000), 60_000));
        assert_eq!(inbox.list(60_000).len(), 1);
        assert_eq!(inbox.list(60_000)[0].expires_at, 60_000 + INVITE_TTL_MS);
        // 过期自动清
        assert!(inbox.list(60_000 + INVITE_TTL_MS + 1).is_empty());
        // 上限淘汰最旧
        for i in 0..(MAX_INVITES + 5) {
            inbox.receive(
                invite("x", "192.168.1.8", &format!("{}", 100_000 + i), 1_000),
                1_000,
            );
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
}
