//! 0.7.5-B M2 死路待确认队列：淘汰意图/证实死路蒸馏后先进
//! 待确认队列入记错本（带条件+证据+置信+过期），确认前只作
//! 「避开提示」注入、过期自动失效不再注入，防假死路全局毒化
//! （M3）。记错表无条件/置信/过期列（且本路不改迁移），故
//! 编码进既有字段：source = `distill-pending|conf=<0-100>|exp=<ms>`，
//! correct 正文带【待确认死路】条件与证据人话。生产端在
//! memchain-agent top2::queue_lessons（同格式，两边单测锁定），
//! 消费端 routes 检索时用 is_expired_pending_source 过滤。

/// 待确认死路 source 前缀（与 agent top2 编码口径一致）。
pub const PENDING_SOURCE_PREFIX: &str = "distill-pending";

/// 编码待确认 source。
pub fn pending_source(confidence_pct: u8, expires_at_ms: i64) -> String {
    format!("{PENDING_SOURCE_PREFIX}|conf={}|exp={}", confidence_pct.min(100), expires_at_ms)
}

/// 解析待确认 source → (置信%, 过期 ms)；非待确认条目 None。
pub fn parse_pending_source(source: &str) -> Option<(u8, i64)> {
    let rest = source.strip_prefix(PENDING_SOURCE_PREFIX)?.strip_prefix('|')?;
    let mut conf = None;
    let mut exp = None;
    for part in rest.split('|') {
        if let Some(v) = part.strip_prefix("conf=") {
            conf = v.parse::<u8>().ok();
        } else if let Some(v) = part.strip_prefix("exp=") {
            exp = v.parse::<i64>().ok();
        }
    }
    Some((conf?, exp?))
}

/// 是否已过期的待确认死路（过期不再注入避开提示，待复核/删除；
/// 普通记错永不过期，返回 false）。
pub fn is_expired_pending_source(source: &str, now_ms: i64) -> bool {
    match parse_pending_source(source) {
        Some((_, exp)) => exp > 0 && now_ms >= exp,
        None => false,
    }
}

/// 是否待确认死路条目（界面/日志标注用）。
pub fn is_pending_source(source: &str) -> bool {
    parse_pending_source(source).is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_source_roundtrip_and_expiry() {
        let src = pending_source(75, 1_800_000_000_000);
        assert_eq!(src, "distill-pending|conf=75|exp=1800000000000");
        assert_eq!(parse_pending_source(&src), Some((75, 1_800_000_000_000)));
        assert!(is_pending_source(&src));
        assert!(!is_expired_pending_source(&src, 1_799_999_999_999));
        assert!(is_expired_pending_source(&src, 1_800_000_000_000));
        // 普通记错不误判
        assert_eq!(parse_pending_source("手动修改"), None);
        assert!(!is_expired_pending_source("手动修改", i64::MAX));
        assert!(!is_pending_source("distill-pending|conf=x"));
    }
}
