//! 更新层：版本号比较、更新源多镜像列表、manifest 解析校验与
//! sha256 校验、更新计划决策（渠道/退避/回滚钉版），以及热更新
//! 执行器（下载校验/journal 原子替换/冒烟/回滚落盘）。
//! 决策口径抽成纯函数与 sidecar 共用、行为不变；执行口径对齐
//! sidecar 现行链路，kv 落点由调用方按执行结果写。
//!
//! - 本模块：`cmpVer`、`hasUpdate`（含回滚钉版）、多镜像源列表；
//! - [`manifest`]：manifest 双格式解析校验、sha256 校验；
//! - [`plan`]：渠道（debug/stable）、轮询与坏版本退避、
//!   坏版本 memo、候选择新排序、单候选安装决策、回滚钉版；
//! - [`exec`]：限额下载、多镜像择新抓取、包下载校验、apply
//!   原子替换+回滚、手动回滚、journal 恢复、备份轮转、冒烟。

pub mod exec;
pub mod manifest;
pub mod plan;

pub use exec::{
    apply_update, download_installer, download_installer_progress, download_package, fetch_candidates,
    fetch_candidates_repair, installer_file_name,
    launch_installer, launch_installer_silent, plain_update_error, relaunch_script, prune_old_backups, recover_journal, resolve_url,
    restore_from_backup, rollback_update, smoke_test_sidecar, write_file_atomic, ApplyGate,
    ApplyOptions, ApplyOutcome, BackupMetaFile, Candidate, Fetcher, InstallerOutcome,
    InstallerProgress, JournalRecovery, PackageFile, ReqwestFetcher, RollbackOutcome, SmokeFn, UpdateExecError,
    UpdatePackage, UpdateTargets, INSTALLER_MAX_BYTES,
};

pub use manifest::{
    check_package_version, is_allowed_update_file, is_valid_semver, is_valid_sha256_hex,
    parse_manifest, sha256_hex, validate_manifest, verify_sha256, InstallerInfo, Manifest,
    ManifestError, ManifestFile, ALLOWED_UPDATE_EXTENSIONS, ALLOWED_UPDATE_FILES,
    FRONTEND_DIST_PREFIX,
};
pub use plan::{
    candidate_threshold, check_manual_apply, decide, decide_repair, is_backing_off,
    is_repair_candidate, needs_reinstall, note_failure, parse_custom_sources,
    rank_candidates, rank_candidates_repair, rollback_pin, should_stop_after_source, Channel,
    FailedMemo, UpdateDecision,
};

use std::cmp::Ordering;

/// 版本号比较（sidecar cmpVer 等价）：按 `.` 切分逐段数值比较，
/// 只看前三段，缺段按 0，非数字段按 0（JS `Number(x) || 0` 口径，
/// NaN 为 falsy）。返回 a 相对 b 的大小。
pub fn cmp_ver(a: &str, b: &str) -> Ordering {
    let parse = |s: &str| -> [f64; 3] {
        let mut out = [0.0; 3];
        for (i, part) in s.split('.').take(3).enumerate() {
            // JS Number(): 空串为 0，纯数字（含小数/指数）为数值，其余 NaN→0
            out[i] = part.trim().parse::<f64>().unwrap_or(0.0);
            if !out[i].is_finite() {
                out[i] = 0.0;
            }
        }
        out
    };
    let (x, y) = (parse(a), parse(b));
    for i in 0..3 {
        if x[i] != y[i] {
            return if x[i] > y[i] {
                Ordering::Greater
            } else {
                Ordering::Less
            };
        }
    }
    Ordering::Equal
}

/// 是否有可用更新：manifest 版本高于当前，且未被回滚钉住
/// （ignore 版本 >= manifest 时不自动装回，与 sidecar 口径一致）。
pub fn has_update(manifest_version: &str, current: &str, ignore_version: Option<&str>) -> bool {
    has_update_repair(manifest_version, "", current, "", ignore_version)
}

/// has_update + 同版修复包（manifest 与当前同版、包 sha 与
/// 已装 sha 已知且不同 → 有更新；已装 sha 未知不判防循环）。
pub fn has_update_repair(
    manifest_version: &str,
    manifest_sha: &str,
    current: &str,
    installed_sha: &str,
    ignore_version: Option<&str>,
) -> bool {
    let repair = cmp_ver(manifest_version, current) == Ordering::Equal
        && !installed_sha.is_empty()
        && !manifest_sha.is_empty()
        && manifest_sha != installed_sha;
    if cmp_ver(manifest_version, current) != Ordering::Greater && !repair {
        return false;
    }
    match ignore_version {
        Some(ignore) if !ignore.is_empty() => {
            cmp_ver(manifest_version, ignore) == Ordering::Greater
        }
        _ => true,
    }
}

/// 更新源多路兜底列表（sidecar updateSources 等价）：主源为
/// raw.githubusercontent.com 时追加 jsDelivr 等 CDN 镜像（同一仓库
/// 同一路径），逐个试、任一成功即可；包文件 sha256 校验兜底。
/// 主源为空返回空列表；结果去重保序。
pub fn update_sources(primary: &str) -> Vec<String> {
    if primary.is_empty() {
        return Vec::new();
    }
    let mut list = vec![primary.to_string()];
    if let Some((owner, repo, branch, path)) = parse_raw_github(primary) {
        // 顺序按实测新鲜度：gcore 与 gh-proxy 回源快；cdn.jsdelivr
        // 与 statically 的分支缓存可滞后数日（2026-12-23 实测停在
        // 0.3.29），只作最后兜底。gh-proxy 是第三方加速镜像，
        // manifest/包/安装包全程 sha256 校验，完整性不靠它。
        // 0.3.99：gh-proxy 排第一——大陆实测回源最快且新鲜；
        // raw 直连常被墙、jsDelivr 分支缓存滞后，只作兜底。
        // 抓取层竞速早退（见 exec::fetch_candidates），顺序即
        // 包下载的镜像优先序。
        list.remove(0);
        list.push(format!("https://gh-proxy.com/{primary}"));
        list.push(format!(
            "https://gcore.jsdelivr.net/gh/{owner}/{repo}@{branch}/{path}"
        ));
        list.push(primary.to_string());
        list.push(format!(
            "https://fastly.jsdelivr.net/gh/{owner}/{repo}@{branch}/{path}"
        ));
        list.push(format!(
            "https://cdn.jsdelivr.net/gh/{owner}/{repo}@{branch}/{path}"
        ));
        list.push(format!(
            "https://cdn.statically.io/gh/{owner}/{repo}/{branch}/{path}"
        ));
    }
    let mut seen = std::collections::HashSet::new();
    list.retain(|u| seen.insert(u.clone()));
    list
}

/// 更新源列表（含自定义多源覆盖，sidecar `updateSources` 完整口径）：
/// `custom_env` 对应 `MEMCHAIN_UPDATE_SOURCES`，非空解析结果直接
/// 用作源列表（不再追加 CDN 镜像）；否则走 [`update_sources`]。
pub fn update_sources_with_custom(primary: &str, custom_env: Option<&str>) -> Vec<String> {
    if let Some(custom) = custom_env {
        let parsed = plan::parse_custom_sources(custom);
        if !parsed.is_empty() {
            return parsed;
        }
        // sidecar：env 设了但全是空项时 split 后 filter 为空列表，
        // fetchUpdateCandidates 对空源直接返回 []（不回落默认源）。
        // 这里保持同一结果：显式传 Some 即尊重其解析结果。
        if !custom.is_empty() {
            return parsed;
        }
    }
    update_sources(primary)
}

/// 解析 `raw.githubusercontent.com/<owner>/<repo>/<branch>/<path...>`
/// （JS 正则 `raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$`）。
fn parse_raw_github(url: &str) -> Option<(String, String, String, String)> {
    let idx = url.find("raw.githubusercontent.com/")?;
    let rest = &url[idx + "raw.githubusercontent.com/".len()..];
    let mut parts = rest.splitn(4, '/');
    let owner = parts.next().filter(|s| !s.is_empty())?;
    let repo = parts.next().filter(|s| !s.is_empty())?;
    let branch = parts.next().filter(|s| !s.is_empty())?;
    let path = parts.next().filter(|s| !s.is_empty())?;
    Some((
        owner.to_string(),
        repo.to_string(),
        branch.to_string(),
        path.to_string(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cmp_ver_numeric_segments() {
        assert_eq!(cmp_ver("0.3.17", "0.3.9"), Ordering::Greater);
        assert_eq!(cmp_ver("0.3.9", "0.3.17"), Ordering::Less);
        assert_eq!(cmp_ver("1.0.0", "1.0.0"), Ordering::Equal);
        assert_eq!(cmp_ver("1.0", "1.0.0"), Ordering::Equal);
        assert_eq!(cmp_ver("2", "1.9.9"), Ordering::Greater);
        // 只看前三段
        assert_eq!(cmp_ver("1.0.0.9", "1.0.0.1"), Ordering::Equal);
        // 非数字段按 0（JS Number NaN || 0）
        assert_eq!(cmp_ver("1.0.x", "1.0.0"), Ordering::Equal);
        assert_eq!(cmp_ver("", "0.0.0"), Ordering::Equal);
    }

    #[test]
    fn has_update_with_rollback_pin() {
        assert!(has_update("0.3.18", "0.3.17", None));
        assert!(!has_update("0.3.17", "0.3.17", None));
        assert!(!has_update("0.3.16", "0.3.17", None));
        // 回滚后钉住该版，不自动装回
        assert!(!has_update("0.3.18", "0.3.17", Some("0.3.18")));
        assert!(has_update("0.3.19", "0.3.17", Some("0.3.18")));
    }

    #[test]
    fn update_sources_mirrors() {
        let primary =
            "https://raw.githubusercontent.com/zhangxuelin-91/memchain/main/update/manifest.json";
        let sources = update_sources(primary);
        assert_eq!(sources.len(), 6);
        assert_eq!(sources[0], format!("https://gh-proxy.com/{primary}"));
        assert_eq!(
            sources[1],
            "https://gcore.jsdelivr.net/gh/zhangxuelin-91/memchain@main/update/manifest.json"
        );
        assert_eq!(sources[2], primary);
        assert!(sources[5].contains("cdn.statically.io/gh/zhangxuelin-91/memchain/main/"));
        // 非 GitHub 主源不加镜像；空主源空列表
        assert_eq!(update_sources("https://example.com/m.json").len(), 1);
        assert!(update_sources("").is_empty());
    }

    #[test]
    fn update_sources_custom_override() {
        // 自定义多源直接用，不追加镜像
        assert_eq!(
            update_sources_with_custom(
                "https://raw.githubusercontent.com/o/r/main/update/manifest.json",
                Some("https://a/m.json, https://b/m.json")
            ),
            vec!["https://a/m.json", "https://b/m.json"]
        );
        // 未设 env / 空 env 走默认多镜像
        assert_eq!(
            update_sources_with_custom("https://example.com/m.json", None),
            vec!["https://example.com/m.json"]
        );
        assert_eq!(
            update_sources_with_custom("https://example.com/m.json", Some("")),
            vec!["https://example.com/m.json"]
        );
        // env 设了但全空项：空列表，不回落（sidecar 同口径）
        assert!(update_sources_with_custom("https://example.com/m.json", Some(" , ,")).is_empty());
    }
}
