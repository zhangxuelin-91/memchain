//! V15 协同：多成员超级索要（同意门控）+ 聚合计量 + 镜像接管
//! 判定。创新点：把「超级智能体借队友模型」做成显式租约——
//! 索要→对方同意（可撤销、带到期）→租约内聚合多路 tok/s
//! 实时计量、弱路自动剪枝（速率低于中位数一半且无进展的路
//! 停掉省 token）、命中早停（任一路过 V14 三查即全队停）。
//! 密钥永不出队友机：租约只含模型名与额度，不含凭据。
//! 与 Cairn 差异：Cairn 是单机黑板；忆链 V15 是多机租约式
//! 协同——同意、可撤销、计量、剪枝、早停全在结构层，
//! 不是靠提示词自觉。通用机制：只看同意状态/速率/进展。

use std::collections::HashMap;

/// 租约状态机：Requested → Granted/Denied → Revoked/Expired。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeaseState {
    Requested,
    Granted,
    Denied,
    Revoked,
    Expired,
}

/// 一次模型索要租约（不含任何凭据字段——结构上杜绝密钥外流）。
#[derive(Debug, Clone)]
pub struct ModelLease {
    pub lease_id: String,
    pub requester: String,
    pub owner: String,
    pub model: String,
    pub state: LeaseState,
    /// 到期时刻 ms（Granted 后有效；0 = 未授予）。
    pub expires_at_ms: i64,
    /// 额度：最多借用 token 数（0 = 不限，仍受剪枝/早停管）。
    pub token_quota: u64,
    pub tokens_used: u64,
}

/// 租约簿：索要/同意/拒绝/撤销/到期判定，纯逻辑可测。
#[derive(Debug, Default)]
pub struct LeaseBook {
    leases: HashMap<String, ModelLease>,
    seq: u64,
}

impl LeaseBook {
    pub fn new() -> Self {
        LeaseBook::default()
    }

    /// 发起索要：自己借自己直接拒绝（无意义且掩盖配置错误）。
    pub fn request(&mut self, requester: &str, owner: &str, model: &str) -> Result<String, String> {
        if requester == owner {
            return Err("不能向自己索要模型".into());
        }
        if model.trim().is_empty() {
            return Err("索要须指明模型".into());
        }
        self.seq += 1;
        let id = format!("lease-{}", self.seq);
        self.leases.insert(id.clone(), ModelLease {
            lease_id: id.clone(),
            requester: requester.to_string(),
            owner: owner.to_string(),
            model: model.to_string(),
            state: LeaseState::Requested,
            expires_at_ms: 0,
            token_quota: 0,
            tokens_used: 0,
        });
        Ok(id)
    }

    /// 只有被索要者本人能同意/拒绝（冒名同意无效）。
    pub fn respond(&mut self, lease_id: &str, by: &str, grant: bool, ttl_ms: i64, quota: u64, now_ms: i64) -> Result<(), String> {
        let lease = self.leases.get_mut(lease_id).ok_or("租约不存在")?;
        if lease.owner != by {
            return Err("只有被索要者本人能同意/拒绝".into());
        }
        if lease.state != LeaseState::Requested {
            return Err("该索要已定局，不能重复回应".into());
        }
        if grant {
            lease.state = LeaseState::Granted;
            lease.expires_at_ms = now_ms + ttl_ms.max(1);
            lease.token_quota = quota;
        } else {
            lease.state = LeaseState::Denied;
        }
        Ok(())
    }

    /// 出借者随时可撤销（撤销后立即不可用）。
    pub fn revoke(&mut self, lease_id: &str, by: &str) -> Result<(), String> {
        let lease = self.leases.get_mut(lease_id).ok_or("租约不存在")?;
        if lease.owner != by {
            return Err("只有出借者能撤销".into());
        }
        lease.state = LeaseState::Revoked;
        Ok(())
    }

    /// 当前是否可用：Granted + 未到期 + 未超额度。
    pub fn usable(&mut self, lease_id: &str, now_ms: i64) -> bool {
        match self.leases.get_mut(lease_id) {
            Some(l) => {
                if l.state == LeaseState::Granted && now_ms >= l.expires_at_ms {
                    l.state = LeaseState::Expired;
                }
                l.state == LeaseState::Granted
                    && (l.token_quota == 0 || l.tokens_used < l.token_quota)
            }
            None => false,
        }
    }

    /// 计量扣额度：超额度返回 false（调用方须停该路）。
    pub fn charge(&mut self, lease_id: &str, tokens: u64, now_ms: i64) -> bool {
        if !self.usable(lease_id, now_ms) {
            return false;
        }
        let l = self.leases.get_mut(lease_id).unwrap();
        l.tokens_used += tokens;
        l.token_quota == 0 || l.tokens_used <= l.token_quota
    }

    pub fn state(&self, lease_id: &str) -> Option<LeaseState> {
        self.leases.get(lease_id).map(|l| l.state)
    }
}

/// 一路聚合计量（超级智能体每路的实时账）。
#[derive(Debug, Clone)]
pub struct LaneMeter {
    pub lane_id: String,
    pub owner: String,
    pub tokens: u64,
    pub elapsed_ms: u64,
    /// 有效进展数（新 fact/过三查结论等，由调用方计数）。
    pub progress: u64,
}

impl LaneMeter {
    pub fn tok_per_sec(&self) -> f64 {
        if self.elapsed_ms == 0 { 0.0 }
        else { self.tokens as f64 * 1000.0 / self.elapsed_ms as f64 }
    }
}

/// 聚合裁决：总速率 + 应剪枝的弱路 + 是否早停。
#[derive(Debug, Clone, PartialEq)]
pub struct AggregateVerdict {
    pub total_tok_per_sec: f64,
    /// 弱路：速率 < 中位数一半且零进展——停掉省 token。
    pub prune: Vec<String>,
    /// 任一路已有过三查的进展（progress>0 且调用方标记命中）
    /// 时早停全队。
    pub early_stop: bool,
}

pub fn aggregate(lanes: &[LaneMeter], hit_lane: Option<&str>) -> AggregateVerdict {
    let total: f64 = lanes.iter().map(|l| l.tok_per_sec()).sum();
    let mut rates: Vec<f64> = lanes.iter().map(|l| l.tok_per_sec()).collect();
    rates.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let median = if rates.is_empty() { 0.0 }
        else if rates.len() % 2 == 1 { rates[rates.len() / 2] }
        else { (rates[rates.len() / 2 - 1] + rates[rates.len() / 2]) / 2.0 };
    let prune: Vec<String> = if lanes.len() >= 3 {
        lanes.iter()
            .filter(|l| l.progress == 0 && median > 0.0 && l.tok_per_sec() < median * 0.5)
            .map(|l| l.lane_id.clone())
            .collect()
    } else {
        Vec::new() // 路太少不剪，防误杀
    };
    AggregateVerdict {
        total_tok_per_sec: total,
        prune,
        early_stop: hit_lane.is_some(),
    }
}

/// 镜像接管判定：队长可接管的充要条件（结构层，不靠自觉）：
/// 对方离线（心跳超时）或已同意接管请求；对方在线且未同意
/// → 不可接管（防抢活/防误触）。返回 (可否, 人话理由)。
pub fn takeover_allowed(
    owner_online: bool,
    owner_consented: bool,
    heartbeat_age_ms: i64,
    offline_threshold_ms: i64,
) -> (bool, String) {
    if owner_consented {
        return (true, "对方已同意接管".into());
    }
    if !owner_online || heartbeat_age_ms > offline_threshold_ms {
        return (true, "对方离线（心跳超时），队长可接管，上线后恢复".into());
    }
    (false, "对方在线且未同意：不可接管，先发接管请求等同意".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lease_consent_flow_and_revoke() {
        let mut book = LeaseBook::new();
        assert!(book.request("captain", "captain", "m1").is_err(), "不能借自己");
        let id = book.request("captain", "member-a", "model-x").unwrap();
        assert!(!book.usable(&id, 1000), "未同意不可用");
        assert!(book.respond(&id, "member-b", true, 60_000, 1000, 1000).is_err(), "冒名同意无效");
        book.respond(&id, "member-a", true, 60_000, 1000, 1000).unwrap();
        assert!(book.usable(&id, 2000));
        assert!(book.charge(&id, 600, 2000));
        assert!(!book.charge(&id, 600, 2000), "超额度停路");
        book.revoke(&id, "member-a").unwrap();
        assert!(!book.usable(&id, 2000), "撤销立即不可用");
        assert_eq!(book.state(&id), Some(LeaseState::Revoked));
    }

    #[test]
    fn lease_expires() {
        let mut book = LeaseBook::new();
        let id = book.request("c", "m", "model-y").unwrap();
        book.respond(&id, "m", true, 5_000, 0, 10_000).unwrap();
        assert!(book.usable(&id, 14_999));
        assert!(!book.usable(&id, 15_000), "到期不可用");
        assert_eq!(book.state(&id), Some(LeaseState::Expired));
    }

    /// 同题对照：4 路聚合速率 = 各路之和（真并发计量），
    /// 弱路被剪、命中早停；基线单路只有一路速率。
    #[test]
    fn aggregate_prune_and_early_stop() {
        let lanes = vec![
            LaneMeter { lane_id: "l1".into(), owner: "a".into(), tokens: 5000, elapsed_ms: 10_000, progress: 2 },
            LaneMeter { lane_id: "l2".into(), owner: "b".into(), tokens: 4800, elapsed_ms: 10_000, progress: 1 },
            LaneMeter { lane_id: "l3".into(), owner: "c".into(), tokens: 5200, elapsed_ms: 10_000, progress: 0 },
            LaneMeter { lane_id: "weak".into(), owner: "d".into(), tokens: 500, elapsed_ms: 10_000, progress: 0 },
        ];
        let v = aggregate(&lanes, None);
        assert!((v.total_tok_per_sec - 1550.0).abs() < 1.0, "聚合 {} tok/s", v.total_tok_per_sec);
        assert_eq!(v.prune, vec!["weak".to_string()], "弱路剪枝");
        assert!(!v.early_stop);
        let v2 = aggregate(&lanes, Some("l1"));
        assert!(v2.early_stop, "命中早停全队");
    }

    #[test]
    fn takeover_rules() {
        assert!(takeover_allowed(true, true, 0, 30_000).0, "同意可接管");
        assert!(takeover_allowed(false, false, 99_000, 30_000).0, "离线可接管");
        assert!(!takeover_allowed(true, false, 1_000, 30_000).0, "在线未同意不可接管");
    }
}
