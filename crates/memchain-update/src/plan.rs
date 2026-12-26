//! 更新计划决策：渠道、轮询/失败退避、坏版本 memo、回滚钉版、
//! 候选排序与单候选安装决策（sidecar `autoUpdateTick` /
//! `startUpdateLoop` / `noteUpdateFailure` / `fetchUpdateCandidates`
//! / `rollbackUpdate` 的纯逻辑部分）。
//!
//! sidecar 现行口径：
//! - 渠道只有 `debug`（默认，10 秒轮询，实时同步）与 `stable`
//!   （30 分钟轮询）；存量值缺失按 debug，写入时只接受这两者。
//! - 轮询退避：`delay = min(base * 2^min(failCount,5), cap)`，
//!   cap 调试为 `max(base, 5 分钟)`、正式为 2 小时，再乘
//!   `0.9 + random*0.2` 的 ±10% 抖动。base 可被环境变量
//!   `MEMCHAIN_UPDATE_POLL_MS` 覆盖（解析为 0/NaN 时用默认）。
//! - 坏版本 memo：同一 version+sha 失败后记一条，退避
//!   `min(base * 2^min(fails-1,6), 10 分钟)`，base 调试 15 秒、
//!   正式 60 秒，可被 `MEMCHAIN_UPDATE_RETRY_BASE_MS` 覆盖；
//!   memo 只保留 24 小时内、最多最近 8 条。退避期内自动轮
//!   跳过该候选（换其他镜像候选试），发布方修包（sha 变）或
//!   发新版不受 memo 阻挡。
//! - 回滚钉版：手动回滚后把被回滚掉的版本写入
//!   `update-ignore-version`（仅当它高于回滚目标），自动轮
//!   对 `manifest <= ignore` 不装；更高版发布仍自动更新。
//!   手动检查更新成功后清钉版与 memo（用户明确意图）。
//! - 候选择新：阈值 = max(当前版, 钉住版)；高于阈值的按
//!   version+sha 去重、版本降序逐个试；一路都没有新版时
//!   返回见过的最高版 manifest 供界面展示「已是最新」。
//!   raw 源站说没更新即可信、不再逐个敲镜像（抓取层行为，
//!   见 [`should_stop_after_source`]）。
//!
//! 时间一律由调用方以毫秒时间戳注入；抖动因子由调用方注入
//! （0.9..=1.1）。本模块不读时钟、不读环境变量、不落盘。

use std::cmp::Ordering;

use crate::cmp_ver;
use crate::manifest::Manifest;

/// 更新渠道（sidecar `updateChannel()`，kv `update-channel`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Channel {
    /// 调试通道：10 秒轮询，实时同步（默认）。
    Debug,
    /// 正式通道：30 分钟轮询。
    Stable,
}

impl Channel {
    /// 从存储值解析：`"stable"` 为正式，其余（含缺失/空/未知）
    /// 一律调试——sidecar `kvGet('update-channel') || 'debug'`，
    /// 且写入端只允许 debug/stable，存量不会出现第三种值。
    pub fn from_stored(stored: Option<&str>) -> Channel {
        match stored {
            Some("stable") => Channel::Stable,
            _ => Channel::Debug,
        }
    }

    /// 写入校验（sidecar PUT /api/update/channel）：
    /// 只接受 `"debug"` / `"stable"`。
    pub fn parse_for_write(s: &str) -> Option<Channel> {
        match s {
            "debug" => Some(Channel::Debug),
            "stable" => Some(Channel::Stable),
            _ => None,
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            Channel::Debug => "debug",
            Channel::Stable => "stable",
        }
    }

    /// 轮询基础间隔（毫秒）：调试 10 秒、正式 30 分钟；
    /// `env_override_ms` 对应 `MEMCHAIN_UPDATE_POLL_MS`
    /// （sidecar `+env || 默认`：0 或解析失败都回默认，
    /// 调用方把解析失败传 None、把 0 原样传 Some(0) 均可）。
    pub fn poll_base_ms(&self, env_override_ms: Option<u64>) -> u64 {
        match env_override_ms {
            Some(v) if v > 0 => v,
            _ => match self {
                Channel::Debug => 10_000,
                Channel::Stable => 30 * 60 * 1000,
            },
        }
    }

    /// 下一轮轮询延迟（毫秒）：连续失败指数退避 + ±10% 抖动。
    /// `fail_count` 为连续失败轮数（成功清零）；
    /// `jitter_factor` 应为 `0.9 + random*0.2`，越界时钳制。
    pub fn poll_delay_ms(
        &self,
        fail_count: u32,
        env_override_ms: Option<u64>,
        jitter_factor: f64,
    ) -> u64 {
        let base = self.poll_base_ms(env_override_ms);
        let cap = match self {
            Channel::Debug => base.max(5 * 60 * 1000),
            Channel::Stable => 2 * 60 * 60 * 1000,
        };
        let grown = base.saturating_mul(1u64 << fail_count.min(5));
        let delay = grown.min(cap);
        let jitter = jitter_factor.clamp(0.9, 1.1);
        (delay as f64 * jitter).round() as u64
    }

    /// 坏版本重试基础间隔（毫秒）：调试 15 秒、正式 60 秒；
    /// `env_override_ms` 对应 `MEMCHAIN_UPDATE_RETRY_BASE_MS`。
    pub fn retry_base_ms(&self, env_override_ms: Option<u64>) -> u64 {
        match env_override_ms {
            Some(v) if v > 0 => v,
            _ => match self {
                Channel::Debug => 15_000,
                Channel::Stable => 60_000,
            },
        }
    }

    /// 坏版本第 `fails` 次失败后的退避时长（毫秒）：
    /// `min(base * 2^min(fails-1,6), 10 分钟)`，fails 从 1 计。
    pub fn failure_delay_ms(&self, fails: u32, env_override_ms: Option<u64>) -> u64 {
        let base = self.retry_base_ms(env_override_ms);
        let exp = fails.saturating_sub(1).min(6);
        base.saturating_mul(1u64 << exp).min(10 * 60 * 1000)
    }
}

/// 坏版本 memo 一条（sidecar kv `update-failed` 数组元素）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailedMemo {
    pub version: String,
    /// 包 sha256（旧格式 manifest 无顶层 sha 时为空串）。
    pub sha256: String,
    /// 累计失败次数（同 version+sha）。
    pub fails: u32,
    /// 退避截止时间（毫秒时间戳），此前自动轮跳过该候选。
    pub next_retry_at_ms: i64,
    /// 人话错误提示（sidecar `plainUpdateError` 结果）。
    pub hint: String,
    /// 最近一次失败时间（毫秒时间戳）。
    pub at_ms: i64,
}

/// memo 保留时长：24 小时（sidecar `Date.now()-x.at < 24h` 才留）。
pub const MEMO_RETENTION_MS: i64 = 24 * 60 * 60 * 1000;
/// memo 最多保留条数（sidecar `list.slice(-8)`）。
pub const MEMO_MAX_ENTRIES: usize = 8;

/// 记录一次候选失败，返回新的 memo 列表（sidecar
/// `noteUpdateFailure` 等价）：先剔除 24 小时前的旧条目，
/// 同 version+sha 的 fails+1 并刷新退避，否则新增 fails=1；
/// 最后只留最近 8 条。`hint` 由调用方经 plainUpdateError 生成。
pub fn note_failure(
    memos: &[FailedMemo],
    manifest: &Manifest,
    hint: &str,
    channel: Channel,
    env_retry_base_ms: Option<u64>,
    now_ms: i64,
) -> Vec<FailedMemo> {
    let mut list: Vec<FailedMemo> = memos
        .iter()
        .filter(|x| now_ms - x.at_ms < MEMO_RETENTION_MS)
        .cloned()
        .collect();
    let sha = manifest.memo_sha256();
    let idx = list
        .iter()
        .position(|x| x.version == manifest.version && x.sha256 == sha);
    let fails = match idx {
        Some(i) => list[i].fails + 1,
        None => 1,
    };
    let entry = FailedMemo {
        version: manifest.version.clone(),
        sha256: sha.to_string(),
        fails,
        next_retry_at_ms: now_ms + channel.failure_delay_ms(fails, env_retry_base_ms) as i64,
        hint: hint.to_string(),
        at_ms: now_ms,
    };
    match idx {
        Some(i) => list[i] = entry,
        None => list.push(entry),
    }
    if list.len() > MEMO_MAX_ENTRIES {
        list.drain(..list.len() - MEMO_MAX_ENTRIES);
    }
    list
}

/// 该候选是否处于坏版本退避期（自动轮应跳过、试其他候选）。
/// sha 变（发布方原地修包）不匹配 memo，立即重试。
pub fn is_backing_off(memos: &[FailedMemo], manifest: &Manifest, now_ms: i64) -> bool {
    memos
        .iter()
        .find(|x| x.version == manifest.version && x.sha256 == manifest.memo_sha256())
        .map(|memo| now_ms < memo.next_retry_at_ms)
        .unwrap_or(false)
}

/// 候选择新阈值：`max(当前版, 钉住版)`（sidecar
/// `threshold = ignore && cmpVer(ignore, cur) > 0 ? ignore : cur`）。
/// 高于阈值才算真有更新，镜像的旧 manifest 挡不住新版。
pub fn candidate_threshold<'a>(current: &'a str, ignore_version: Option<&'a str>) -> &'a str {
    match ignore_version {
        Some(ignore) if !ignore.is_empty() && cmp_ver(ignore, current) == Ordering::Greater => {
            ignore
        }
        _ => current,
    }
}

/// 对一路镜像抓到的 manifest 列表做择新排序（sidecar
/// `fetchUpdateCandidates` 的排序部分）：高于阈值的按
/// version+sha 去重（保先到者）、版本降序；一路都没有新版时
/// 返回见过的最高版单个（供界面展示最新版）；输入为空返回空。
pub fn rank_candidates(manifests: Vec<Manifest>, threshold: &str) -> Vec<Manifest> {
    rank_candidates_repair(manifests, threshold, threshold, "")
}

/// 同版修复包判定（第9轮假更新显形）：manifest 与当前同版、
/// 包 sha 与已装包 sha 已知且不同 = 发布方原地修包，应装；
/// 已装 sha 未知（存量安装未记录）不判，避免每轮重装同版循环。
pub fn is_repair_candidate(
    manifest: &Manifest,
    current: &str,
    installed_sha: &str,
) -> bool {
    cmp_ver(&manifest.version, current) == Ordering::Equal
        && !installed_sha.is_empty()
        && !manifest.memo_sha256().is_empty()
        && manifest.memo_sha256() != installed_sha
}

/// rank_candidates + 同版修复包：同版 sha 不同的候选也进
/// 候选表（排在更高版本之后）；回滚钉住版不被修复包绕过
/// （threshold 高于 current 时同版修复不进表）。
pub fn rank_candidates_repair(
    manifests: Vec<Manifest>,
    current: &str,
    threshold: &str,
    installed_sha: &str,
) -> Vec<Manifest> {
    let mut candidates: Vec<Manifest> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    let mut best: Option<Manifest> = None;
    for m in manifests {
        if cmp_ver(&m.version, threshold) == Ordering::Greater
            || (cmp_ver(threshold, current) == Ordering::Equal
                && is_repair_candidate(&m, current, installed_sha))
        {
            let key = m.candidate_key();
            if !seen.contains(&key) {
                seen.push(key);
                candidates.push(m);
            }
        } else if best
            .as_ref()
            .map(|b| cmp_ver(&m.version, &b.version) == Ordering::Greater)
            .unwrap_or(true)
        {
            best = Some(m);
        }
    }
    if !candidates.is_empty() {
        // JS Array.sort 稳定排序：同版本不同包保持先到顺序
        candidates.sort_by(|a, b| cmp_ver(&b.version, &a.version));
        candidates
    } else {
        best.into_iter().collect()
    }
}

/// 抓取层早停判断：raw.githubusercontent.com 是源站（带
/// cache-bust），它说没更新就可信，不再逐个敲镜像；
/// 但已找到新版候选时不早停（还要收集其他路的好包兜底）。
pub fn should_stop_after_source(source_url: &str, candidates_found: bool) -> bool {
    source_url.contains("raw.githubusercontent.com/") && !candidates_found
}

/// 大改重装判定：manifest 带 `installer` 且当前壳版本低于
/// `installer.version`。`shell_version` 是壳（安装包）版本——
/// 调用方有真壳版本就传真值；没有时传 codeVersion 兜底
/// （热更新会抬 codeVersion，所以 needsReinstall 时自动轮
/// 必须拦住热更新，否则新前端先装上、弹窗被版本号掩盖）。
/// 无 installer 字段（旧清单/小更新）恒 false，静默热更新；
/// 壳等于/高于 installer.version 恒 false（已重装过或更新）。
pub fn needs_reinstall(manifest: &Manifest, shell_version: &str) -> bool {
    match &manifest.installer {
        Some(inst) => cmp_ver(&inst.version, shell_version) == Ordering::Greater,
        None => false,
    }
}

/// 单候选自动更新决策（sidecar `autoUpdateTick` 逐候选判断）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpdateDecision {
    /// 大改需重装：不热更新，界面弹窗让用户点「立即更新」
    /// 下载安装包（判定优先于其余分支：哪怕热更新版本已是
    /// 最新、或被回滚钉住，壳太旧仍要弹窗）。
    NeedsReinstall,
    /// manifest 不高于当前版：已是最新（或镜像未同步）。
    UpToDate,
    /// manifest 不高于回滚钉住版：不自动装回，手动检查可装。
    PinnedByRollback,
    /// 坏版本退避期内：跳过本候选，试其他镜像候选。
    BackingOff { next_retry_at_ms: i64 },
    /// 可以下载并应用。
    Install,
}

/// 对一个候选 manifest 做自动更新决策：先大改重装
/// （`shell_version` 为壳版本，缺真值时调用方传 codeVersion
/// 兜底），其余顺序与 sidecar 一致：当前版、钉版、退避 memo。
pub fn decide(
    manifest: &Manifest,
    current: &str,
    shell_version: &str,
    ignore_version: Option<&str>,
    memos: &[FailedMemo],
    now_ms: i64,
) -> UpdateDecision {
    decide_repair(manifest, current, shell_version, ignore_version, memos, now_ms, "")
}

/// decide + 同版修复包：同版 sha 不同（已装 sha 已知）按
/// Install 走（仍受钉版/退避 memo 约束），不再报「已是最新」
/// 让修复包永远落不了地。
#[allow(clippy::too_many_arguments)]
pub fn decide_repair(
    manifest: &Manifest,
    current: &str,
    shell_version: &str,
    ignore_version: Option<&str>,
    memos: &[FailedMemo],
    now_ms: i64,
    installed_sha: &str,
) -> UpdateDecision {
    if needs_reinstall(manifest, shell_version) {
        return UpdateDecision::NeedsReinstall;
    }
    if cmp_ver(&manifest.version, current) != Ordering::Greater
        && !is_repair_candidate(manifest, current, installed_sha)
    {
        return UpdateDecision::UpToDate;
    }
    if let Some(ignore) = ignore_version {
        if !ignore.is_empty() && cmp_ver(&manifest.version, ignore) != Ordering::Greater {
            return UpdateDecision::PinnedByRollback;
        }
    }
    if let Some(memo) = memos
        .iter()
        .find(|x| x.version == manifest.version && x.sha256 == manifest.memo_sha256())
    {
        if now_ms < memo.next_retry_at_ms {
            return UpdateDecision::BackingOff {
                next_retry_at_ms: memo.next_retry_at_ms,
            };
        }
    }
    UpdateDecision::Install
}

/// 手动更新降级检查（sidecar POST /api/update/apply）：
/// 手动是用户明确意图，同版重装允许、钉版不拦，但低于当前版
/// 默认拒绝（`allow_downgrade` 为真才放行，如回滚包手动装）。
/// 拒绝时返回 sidecar 同文案说明。
pub fn check_manual_apply(
    manifest_version: &str,
    current: &str,
    allow_downgrade: bool,
) -> Result<(), String> {
    if !allow_downgrade && cmp_ver(manifest_version, current) == Ordering::Less {
        Err(format!(
            "更新源版本 {manifest_version} 低于当前 {current}，不降级"
        ))
    } else {
        Ok(())
    }
}

/// 手动回滚后应钉住的版本（sidecar `rollbackUpdate`）：
/// 被回滚掉的版本高于回滚目标时钉住它（自动轮不装回），
/// 否则清钉版（返回 None，对应 kv 写空串）。
pub fn rollback_pin(from_version: &str, target_version: &str) -> Option<String> {
    if cmp_ver(from_version, target_version) == Ordering::Greater {
        Some(from_version.to_string())
    } else {
        None
    }
}

/// 自定义多源解析（sidecar `MEMCHAIN_UPDATE_SOURCES`）：
/// 逗号分隔、逐项 trim、去空项；有自定义源时不再追加 CDN 镜像。
pub fn parse_custom_sources(env_value: &str) -> Vec<String> {
    env_value
        .split(',')
        .map(|x| x.trim())
        .filter(|x| !x.is_empty())
        .map(|x| x.to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::parse_manifest;

    const SHA_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const SHA_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const T0: i64 = 1_700_000_000_000;

    fn manifest(version: &str, sha: &str) -> Manifest {
        parse_manifest(&format!(
            r#"{{"version":"{version}","packageUrl":"p.json","sha256":"{sha}"}}"#
        ))
        .unwrap()
    }

    #[test]
    fn channel_parse_and_defaults() {
        assert_eq!(Channel::from_stored(None), Channel::Debug);
        assert_eq!(Channel::from_stored(Some("")), Channel::Debug);
        assert_eq!(Channel::from_stored(Some("debug")), Channel::Debug);
        assert_eq!(Channel::from_stored(Some("stable")), Channel::Stable);
        assert_eq!(Channel::parse_for_write("debug"), Some(Channel::Debug));
        assert_eq!(Channel::parse_for_write("stable"), Some(Channel::Stable));
        assert_eq!(Channel::parse_for_write("beta"), None);
        assert_eq!(Channel::Debug.as_str(), "debug");
        assert_eq!(Channel::Stable.as_str(), "stable");
    }

    #[test]
    fn poll_base_and_backoff() {
        assert_eq!(Channel::Debug.poll_base_ms(None), 10_000);
        assert_eq!(Channel::Stable.poll_base_ms(None), 1_800_000);
        // 环境变量覆盖；0 回默认（sidecar +env || 默认）
        assert_eq!(Channel::Debug.poll_base_ms(Some(3_000)), 3_000);
        assert_eq!(Channel::Debug.poll_base_ms(Some(0)), 10_000);
        // 调试：10s→20→40→80→160→320 钳到 cap 5 分钟
        assert_eq!(Channel::Debug.poll_delay_ms(0, None, 1.0), 10_000);
        assert_eq!(Channel::Debug.poll_delay_ms(1, None, 1.0), 20_000);
        assert_eq!(Channel::Debug.poll_delay_ms(4, None, 1.0), 160_000);
        assert_eq!(Channel::Debug.poll_delay_ms(5, None, 1.0), 300_000);
        assert_eq!(Channel::Debug.poll_delay_ms(99, None, 1.0), 300_000);
        // 正式：30 分钟起，cap 2 小时
        assert_eq!(Channel::Stable.poll_delay_ms(0, None, 1.0), 1_800_000);
        assert_eq!(Channel::Stable.poll_delay_ms(2, None, 1.0), 7_200_000);
        assert_eq!(Channel::Stable.poll_delay_ms(5, None, 1.0), 7_200_000);
        // 抖动 ±10%，越界钳制
        assert_eq!(Channel::Debug.poll_delay_ms(0, None, 0.9), 9_000);
        assert_eq!(Channel::Debug.poll_delay_ms(0, None, 1.1), 11_000);
        assert_eq!(Channel::Debug.poll_delay_ms(0, None, 5.0), 11_000);
    }

    #[test]
    fn failure_delay_backoff() {
        // 调试 base 15s：15→30→60→120→240→480→960 钳 10 分钟
        assert_eq!(Channel::Debug.failure_delay_ms(1, None), 15_000);
        assert_eq!(Channel::Debug.failure_delay_ms(2, None), 30_000);
        assert_eq!(Channel::Debug.failure_delay_ms(6, None), 480_000);
        assert_eq!(Channel::Debug.failure_delay_ms(7, None), 600_000);
        assert_eq!(Channel::Debug.failure_delay_ms(99, None), 600_000);
        // 正式 base 60s
        assert_eq!(Channel::Stable.failure_delay_ms(1, None), 60_000);
        assert_eq!(Channel::Stable.failure_delay_ms(4, None), 480_000);
        assert_eq!(Channel::Stable.failure_delay_ms(5, None), 600_000);
        // 环境变量覆盖 base
        assert_eq!(Channel::Debug.failure_delay_ms(1, Some(1_000)), 1_000);
        assert_eq!(Channel::Debug.failure_delay_ms(3, Some(1_000)), 4_000);
        assert_eq!(Channel::Debug.failure_delay_ms(1, Some(0)), 15_000);
    }

    #[test]
    fn memo_note_prune_and_backoff() {
        let m = manifest("0.3.27", SHA_A);
        let memos = note_failure(&[], &m, "坏包", Channel::Debug, None, T0);
        assert_eq!(memos.len(), 1);
        assert_eq!(memos[0].fails, 1);
        assert_eq!(memos[0].next_retry_at_ms, T0 + 15_000);
        assert!(is_backing_off(&memos, &m, T0 + 14_999));
        assert!(!is_backing_off(&memos, &m, T0 + 15_000));
        // 同 version+sha 再失败：fails 累加、退避加倍
        let memos = note_failure(&memos, &m, "又坏", Channel::Debug, None, T0 + 20_000);
        assert_eq!(memos.len(), 1);
        assert_eq!(memos[0].fails, 2);
        assert_eq!(memos[0].next_retry_at_ms, T0 + 20_000 + 30_000);
        // 发布方修包 sha 变：不受旧 memo 阻挡，另记一条
        let fixed = manifest("0.3.27", SHA_B);
        assert!(!is_backing_off(&memos, &fixed, T0 + 21_000));
        // 24 小时前的条目被剔除
        let later = T0 + MEMO_RETENTION_MS + 100_000;
        let memos = note_failure(&memos, &fixed, "x", Channel::Debug, None, later);
        assert_eq!(memos.len(), 1);
        assert_eq!(memos[0].sha256, SHA_B);
        // 最多保留最近 8 条
        let mut memos = Vec::new();
        for i in 0..10 {
            let mi = manifest(&format!("0.3.{}", 30 + i), SHA_A);
            memos = note_failure(&memos, &mi, "x", Channel::Debug, None, T0 + i);
        }
        assert_eq!(memos.len(), MEMO_MAX_ENTRIES);
        assert_eq!(memos[0].version, "0.3.32");
        assert_eq!(memos[7].version, "0.3.39");
    }

    #[test]
    fn decide_order_current_pin_backoff_install() {
        let m = manifest("0.3.27", SHA_A);
        // 不高于当前 → UpToDate（哪怕也被钉住，先报这个）
        assert_eq!(
            decide(&m, "0.3.27", "0.3.27", Some("0.3.27"), &[], T0),
            UpdateDecision::UpToDate
        );
        assert_eq!(
            decide(&m, "0.3.28", "0.3.28", None, &[], T0),
            UpdateDecision::UpToDate
        );
        // 高于当前但不高于钉版 → PinnedByRollback
        assert_eq!(
            decide(&m, "0.3.26", "0.3.26", Some("0.3.27"), &[], T0),
            UpdateDecision::PinnedByRollback
        );
        assert_eq!(
            decide(&m, "0.3.26", "0.3.26", Some("0.3.28"), &[], T0),
            UpdateDecision::PinnedByRollback
        );
        // 高于钉版 → 可装
        assert_eq!(
            decide(&m, "0.3.26", "0.3.26", Some("0.3.26"), &[], T0),
            UpdateDecision::Install
        );
        assert_eq!(
            decide(&m, "0.3.26", "0.3.26", None, &[], T0),
            UpdateDecision::Install
        );
        assert_eq!(
            decide(&m, "0.3.26", "0.3.26", Some(""), &[], T0),
            UpdateDecision::Install
        );
        // 退避期内 → BackingOff；退避结束 → Install
        let memos = note_failure(&[], &m, "坏包", Channel::Stable, None, T0);
        assert_eq!(
            decide(&m, "0.3.26", "0.3.26", None, &memos, T0 + 1_000),
            UpdateDecision::BackingOff {
                next_retry_at_ms: T0 + 60_000
            }
        );
        assert_eq!(
            decide(&m, "0.3.26", "0.3.26", None, &memos, T0 + 60_000),
            UpdateDecision::Install
        );
    }

    #[test]
    fn needs_reinstall_below_equal_above_and_no_field() {
        let big = parse_manifest(&format!(
            r#"{{"version":"0.4.0","packageUrl":"p.json","sha256":"{SHA_A}","installer":{{"version":"0.4.0","url":"https://example.com/setup.exe"}}}}"#
        ))
        .unwrap();
        // 壳低于 installer 版本 → 需重装弹窗
        assert!(needs_reinstall(&big, "0.3.32"));
        assert!(needs_reinstall(&big, "0.3.99"));
        // 壳等于 → 已重装，不弹；高于 → 更新，不弹
        assert!(!needs_reinstall(&big, "0.4.0"));
        assert!(!needs_reinstall(&big, "0.4.1"));
        assert!(!needs_reinstall(&big, "1.0.0"));
        // 无 installer 字段（旧清单/小更新）→ 恒不弹，静默热更新
        let small = manifest("0.4.0", SHA_A);
        assert!(!needs_reinstall(&small, "0.3.32"));
        assert!(!needs_reinstall(&small, "0.0.1"));
        // decide：NeedsReinstall 优先于 UpToDate/钉版
        // （热版已最新但壳太旧，仍要弹窗；钉版也不挡重装提示）
        assert_eq!(
            decide(&big, "0.4.0", "0.3.32", None, &[], T0),
            UpdateDecision::NeedsReinstall
        );
        assert_eq!(
            decide(&big, "0.3.32", "0.3.32", Some("0.4.0"), &[], T0),
            UpdateDecision::NeedsReinstall
        );
        // 壳已新：同 manifest 回到正常热更新决策
        assert_eq!(
            decide(&big, "0.3.32", "0.4.0", None, &[], T0),
            UpdateDecision::Install
        );
        assert_eq!(
            decide(&big, "0.4.0", "0.4.0", None, &[], T0),
            UpdateDecision::UpToDate
        );
    }

    #[test]
    fn threshold_and_rank_candidates() {
        assert_eq!(candidate_threshold("0.3.26", None), "0.3.26");
        assert_eq!(candidate_threshold("0.3.26", Some("")), "0.3.26");
        assert_eq!(candidate_threshold("0.3.26", Some("0.3.25")), "0.3.26");
        assert_eq!(candidate_threshold("0.3.26", Some("0.3.27")), "0.3.27");

        // 多路镜像：旧版不挡新版、同版同包去重、同版不同包都留、降序
        let ranked = rank_candidates(
            vec![
                manifest("0.3.26", SHA_A), // 旧（=阈值）
                manifest("0.3.27", SHA_A),
                manifest("0.3.28", SHA_A),
                manifest("0.3.27", SHA_A), // 重复
                manifest("0.3.27", SHA_B), // 同版不同包
            ],
            "0.3.26",
        );
        let versions: Vec<&str> = ranked.iter().map(|m| m.version.as_str()).collect();
        assert_eq!(versions, vec!["0.3.28", "0.3.27", "0.3.27"]);
        assert_eq!(ranked[1].sha256.as_deref(), Some(SHA_A));
        assert_eq!(ranked[2].sha256.as_deref(), Some(SHA_B));
        // 一路都没有新版：返回见过的最高版
        let ranked = rank_candidates(
            vec![manifest("0.3.25", SHA_A), manifest("0.3.26", SHA_B)],
            "0.3.26",
        );
        assert_eq!(ranked.len(), 1);
        assert_eq!(ranked[0].version, "0.3.26");
        // 空输入空输出
        assert!(rank_candidates(vec![], "0.3.26").is_empty());
    }

    #[test]
    fn same_version_repair_package_installs() {
        // 同版修包：已装 sha 已知且不同 → Install；未知/相同 → UpToDate
        let m = manifest("0.5.9", SHA_B);
        assert_eq!(
            decide_repair(&m, "0.5.9", "0.5.9", None, &[], T0, SHA_A),
            UpdateDecision::Install);
        assert_eq!(
            decide_repair(&m, "0.5.9", "0.5.9", None, &[], T0, SHA_B),
            UpdateDecision::UpToDate);
        assert_eq!(
            decide_repair(&m, "0.5.9", "0.5.9", None, &[], T0, ""),
            UpdateDecision::UpToDate);
        // 回滚钉住更高版时修复包不绕过钉版
        assert_eq!(
            decide_repair(&m, "0.5.9", "0.5.9", Some("0.6.0"), &[], T0, SHA_A),
            UpdateDecision::PinnedByRollback);
        // rank：修复包进候选表；钉版阈值更高时不进
        let ranked = rank_candidates_repair(
            vec![manifest("0.5.9", SHA_B)], "0.5.9", "0.5.9", SHA_A);
        assert_eq!(ranked.len(), 1);
        assert_eq!(ranked[0].sha256.as_deref(), Some(SHA_B));
        let ranked = rank_candidates_repair(
            vec![manifest("0.5.9", SHA_B)], "0.5.9", "0.6.0", SHA_A);
        assert_eq!(ranked.len(), 1); // 仅作最高版展示，decide 仍钉住
    }

    #[test]
    fn rollback_pin_and_manual_apply() {
        // 回滚 0.3.27→0.3.26：钉住 0.3.27
        assert_eq!(rollback_pin("0.3.27", "0.3.26"), Some("0.3.27".to_string()));
        // 同版/反向不钉
        assert_eq!(rollback_pin("0.3.26", "0.3.26"), None);
        assert_eq!(rollback_pin("0.3.25", "0.3.26"), None);

        assert!(check_manual_apply("0.3.27", "0.3.26", false).is_ok());
        assert!(check_manual_apply("0.3.26", "0.3.26", false).is_ok()); // 同版重装
        let err = check_manual_apply("0.3.25", "0.3.26", false).unwrap_err();
        assert_eq!(err, "更新源版本 0.3.25 低于当前 0.3.26，不降级");
        assert!(check_manual_apply("0.3.25", "0.3.26", true).is_ok());
    }

    #[test]
    fn custom_sources_and_raw_early_stop() {
        assert_eq!(
            parse_custom_sources(" https://a/m.json ,https://b/m.json,, "),
            vec!["https://a/m.json", "https://b/m.json"]
        );
        assert!(parse_custom_sources("").is_empty());
        assert!(should_stop_after_source(
            "https://raw.githubusercontent.com/o/r/main/update/manifest.json",
            false
        ));
        assert!(!should_stop_after_source(
            "https://raw.githubusercontent.com/o/r/main/update/manifest.json",
            true
        ));
        assert!(!should_stop_after_source(
            "https://cdn.jsdelivr.net/gh/o/r@main/update/manifest.json",
            false
        ));
    }
}
