//! 更新层纯逻辑（第一阶段）：版本号比较与更新源多镜像列表。
//! 热更新执行（下载/sha256 校验/journal 回滚）仍在 sidecar；
//! 本 crate 把 cmpVer 与 updateSources 口径抽成纯函数，迁移时共用。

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
    if cmp_ver(manifest_version, current) != Ordering::Greater {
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
        list.push(format!(
            "https://cdn.jsdelivr.net/gh/{owner}/{repo}@{branch}/{path}"
        ));
        list.push(format!(
            "https://gcore.jsdelivr.net/gh/{owner}/{repo}@{branch}/{path}"
        ));
        list.push(format!(
            "https://fastly.jsdelivr.net/gh/{owner}/{repo}@{branch}/{path}"
        ));
        list.push(format!(
            "https://cdn.statically.io/gh/{owner}/{repo}/{branch}/{path}"
        ));
    }
    let mut seen = std::collections::HashSet::new();
    list.retain(|u| seen.insert(u.clone()));
    list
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
        assert_eq!(sources.len(), 5);
        assert_eq!(sources[0], primary);
        assert_eq!(
            sources[1],
            "https://cdn.jsdelivr.net/gh/zhangxuelin-91/memchain@main/update/manifest.json"
        );
        assert!(sources[4].contains("cdn.statically.io/gh/zhangxuelin-91/memchain/main/"));
        // 非 GitHub 主源不加镜像；空主源空列表
        assert_eq!(update_sources("https://example.com/m.json").len(), 1);
        assert!(update_sources("").is_empty());
    }
}
