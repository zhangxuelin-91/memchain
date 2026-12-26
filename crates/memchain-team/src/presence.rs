//! 在线多信号校准（修复D）：旧判定单靠 UDP 信标新鲜度
//! （15s 过期/20s 新鲜窗），校园网广播过滤、AP 隔离、信标
//! 丢包时人明明 HTTP 可达却被判离线（邀请发不出/误触发
//! 接管）。新判定合并四路信号任一新鲜即在线：
//! UDP 信标、HTTP identity 探活（带 id 核对）、房间资料
//! 心跳、邀请回执。防抖：曾在线者信号全过期后先进入
//! suspect 宽限窗（仍按在线呈现、不触发离线动作），宽限
//! 过后才判离线；从未在线者无宽限，不冒充在线。
//! 前端 teamCollab.presenceVerdict 同规则镜像，改一处同步。

/// 信标新鲜窗（信标 3s 一条）。
pub const BEACON_FRESH_MS: i64 = 20_000;
/// HTTP 探活新鲜窗（探活是主动动作，60s 内算数）。
pub const HTTP_FRESH_MS: i64 = 60_000;
/// 房间资料心跳新鲜窗（心跳约 15s 一条，容忍丢两条）。
pub const PROFILE_FRESH_MS: i64 = 45_000;
/// 邀请回执新鲜窗（刚回执证明对方进程活着）。
pub const ACK_FRESH_MS: i64 = 60_000;
/// 曾在线者防抖宽限：信号全过期后 75s 内仍 suspect。
pub const OFFLINE_GRACE_MS: i64 = 75_000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PresenceSignals {
    pub beacon_at: i64,
    pub http_at: i64,
    pub profile_at: i64,
    pub ack_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PresenceState {
    Online,
    /// 信号刚过期但在防抖宽限内：呈现按在线，不触发接管等离线动作。
    Suspect,
    Offline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PresenceVerdict {
    pub state: PresenceState,
    /// 呈现口径：Online/Suspect 都 true。
    pub online: bool,
    /// 命中的信号名（beacon/http/profile/ack/grace/none）。
    pub via: &'static str,
    /// 最新信号年龄毫秒（无信号 -1）。
    pub newest_age_ms: i64,
}

fn fresh(at: i64, now: i64, window: i64) -> bool {
    at > 0 && now - at <= window && now - at >= -window
}

pub fn presence_verdict(s: &PresenceSignals, prev_online: bool, now: i64) -> PresenceVerdict {
    let newest = [s.beacon_at, s.http_at, s.profile_at, s.ack_at]
        .into_iter().max().unwrap_or(0);
    let age = if newest > 0 { now - newest } else { -1 };
    for (at, window, via) in [
        (s.beacon_at, BEACON_FRESH_MS, "beacon"),
        (s.http_at, HTTP_FRESH_MS, "http"),
        (s.profile_at, PROFILE_FRESH_MS, "profile"),
        (s.ack_at, ACK_FRESH_MS, "ack"),
    ] {
        if fresh(at, now, window) {
            return PresenceVerdict { state: PresenceState::Online, online: true, via, newest_age_ms: age };
        }
    }
    // 防抖：曾在线且最新信号在宽限内（未来时刻的时钟回拨也容忍）
    if prev_online && newest > 0 && age <= OFFLINE_GRACE_MS && age >= -OFFLINE_GRACE_MS {
        return PresenceVerdict { state: PresenceState::Suspect, online: true, via: "grace", newest_age_ms: age };
    }
    PresenceVerdict { state: PresenceState::Offline, online: false, via: "none", newest_age_ms: age }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn udp_filtered_but_http_reachable_is_online() {
        // 检索不到（无信标）但 HTTP 探活刚成功：在线，不误判
        let s = PresenceSignals { http_at: 100_000, ..Default::default() };
        let v = presence_verdict(&s, false, 130_000);
        assert!(v.online && v.via == "http");
    }
    #[test]
    fn jitter_grace_then_offline() {
        let s = PresenceSignals { beacon_at: 0 + 100_000, ..Default::default() };
        // 信标过期 30s：曾在线 -> suspect 仍呈现线
        let v = presence_verdict(&s, true, 150_000);
        assert_eq!(v.state, PresenceState::Suspect); assert!(v.online);
        // 超宽限 -> 离线
        assert!(!presence_verdict(&s, true, 100_000 + OFFLINE_GRACE_MS + 1).online);
        // 从未在线无宽限
        assert!(!presence_verdict(&s, false, 150_000).online);
        // 无信号恒离线
        assert!(!presence_verdict(&PresenceSignals::default(), true, 150_000).online);
    }
    #[test]
    fn profile_and_ack_signals_count() {
        let s = PresenceSignals { profile_at: 100_000, ..Default::default() };
        assert!(presence_verdict(&s, false, 140_000).online);
        let s = PresenceSignals { ack_at: 100_000, ..Default::default() };
        assert_eq!(presence_verdict(&s, false, 150_000).via, "ack");
    }
}
