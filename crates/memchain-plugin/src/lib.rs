//! 插件层纯逻辑（第一阶段）：DSH 插件包 manifest 校验。
//! 插件真加载（vm 沙箱执行 apply(ctx)）仍在 sidecar；本 crate 把
//! 安装入口的校验口径（name 必填、dsh.bundle 必备）抽成纯函数。

/// 插件 manifest 的校验相关字段（来自 package.json）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Manifest {
    pub name: String,
    pub version: String,
    /// `dsh.bundle` 入口（DSH 插件包标记；缺失即不是 DSH 插件包）。
    pub dsh_bundle: Option<String>,
}

/// 校验通过后的规范化结果（落库口径：name/version 原样，bundle 入口）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedPlugin {
    pub name: String,
    pub version: String,
    pub bundle: Option<String>,
}

/// 校验插件 manifest，与 sidecar `POST /api/plugins` 口径一致：
/// - name 缺失（请求 name 与 manifest.name 都没有）→「插件缺 name」；
/// - 无 dsh.bundle 且未显式 allow_plain →「package.json 里没有
///   dsh.bundle，不是 DSH 插件包」。
///
/// 额外安全口径（Rust 侧先行，sidecar 迁移时共用）：bundle 入口不得是
/// 绝对路径或含 `..` 穿越，插件文件只能落在插件目录内。
pub fn validate_manifest(
    request_name: Option<&str>,
    manifest: &Manifest,
    allow_plain: bool,
) -> Result<ValidatedPlugin, String> {
    let name = request_name
        .filter(|n| !n.is_empty())
        .unwrap_or(&manifest.name);
    if name.is_empty() {
        return Err("插件缺 name".to_string());
    }
    let bundle = manifest
        .dsh_bundle
        .as_deref()
        .map(str::trim)
        .filter(|b| !b.is_empty());
    if bundle.is_none() && !allow_plain {
        return Err("package.json 里没有 dsh.bundle，不是 DSH 插件包".to_string());
    }
    if let Some(bundle) = bundle {
        if is_unsafe_bundle_path(bundle) {
            return Err(format!(
                "dsh.bundle 入口不安全：{bundle}（只能是插件目录内的相对路径）"
            ));
        }
    }
    Ok(ValidatedPlugin {
        name: name.to_string(),
        version: manifest.version.clone(),
        bundle: bundle.map(|b| b.to_string()),
    })
}

/// bundle 入口路径是否逃逸插件目录：绝对路径（/、\、盘符）或含 `..` 段。
pub fn is_unsafe_bundle_path(bundle: &str) -> bool {
    let b = bundle.trim();
    if b.starts_with('/') || b.starts_with('\\') {
        return true;
    }
    // Windows 盘符 C:\ 或 C:/
    let bytes = b.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return true;
    }
    b.split(['/', '\\']).any(|seg| seg == "..")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(name: &str, bundle: Option<&str>) -> Manifest {
        Manifest {
            name: name.to_string(),
            version: "1.0.0".to_string(),
            dsh_bundle: bundle.map(|b| b.to_string()),
        }
    }

    #[test]
    fn validate_dsh_bundle_required() {
        let ok = validate_manifest(None, &manifest("demo", Some("dist/index.js")), false).unwrap();
        assert_eq!(ok.name, "demo");
        assert_eq!(ok.bundle.as_deref(), Some("dist/index.js"));
        // 无 bundle 且不允许 plain：拒绝，文案与 sidecar 一致
        let err = validate_manifest(None, &manifest("demo", None), false).unwrap_err();
        assert!(err.contains("dsh.bundle"), "err={err}");
        // allow_plain 放行无 bundle 的普通包
        assert!(validate_manifest(None, &manifest("demo", None), true).is_ok());
        // 空 bundle 字符串等同缺失
        assert!(validate_manifest(None, &manifest("demo", Some("  ")), false).is_err());
    }

    #[test]
    fn validate_name_fallback_and_missing() {
        // 请求 name 优先于 manifest.name（sidecar: b.name || manifest.name）
        let ok = validate_manifest(
            Some("req-name"),
            &manifest("manifest-name", Some("index.js")),
            false,
        )
        .unwrap();
        assert_eq!(ok.name, "req-name");
        let err = validate_manifest(None, &manifest("", Some("index.js")), false).unwrap_err();
        assert_eq!(err, "插件缺 name");
    }

    #[test]
    fn bundle_path_escape_rejected() {
        for bad in [
            "../evil.js",
            "dist/../../evil.js",
            "/abs/evil.js",
            "C:\\evil.js",
            "..\\evil.js",
        ] {
            assert!(is_unsafe_bundle_path(bad), "bad={bad}");
            assert!(
                validate_manifest(None, &manifest("demo", Some(bad)), false).is_err(),
                "bad={bad}"
            );
        }
        for good in ["index.js", "dist/index.js", "./dist/bundle.mjs"] {
            assert!(!is_unsafe_bundle_path(good), "good={good}");
        }
    }
}
