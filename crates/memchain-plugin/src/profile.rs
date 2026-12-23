//! Cordis profile 组合层：profile 决定一组 bundle 的加载顺序
//! 与覆盖（patch：启停 + config 覆盖），resolve 时与已安装
//! bundle 的 patch config 合并成最终生效表。
//!
//! 合并口径：
//! - profile.bundles 按声明顺序在前；未列入 profile 的已安装
//!   插件排在后面、保持原 enabled 与原 config；
//! - config 浅合并：bundle 自带 patch config 为底，profile
//!   patch config 同键覆盖；
//! - disabled 覆盖 enabled（`disabled:true` 停、`false` 启，
//!   未声明则保持已安装状态）；
//! - profile 引用未安装的 bundle（bundles 或 patch 里）报错
//!   并列出全部缺失名，不静默跳过——拼写错误要当场暴露。

use serde_json::{Map, Value};

/// 一个 profile：名字 + bundle 顺序 + patch 覆盖层。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Profile {
    pub name: String,
    /// bundle 名（加载顺序即声明顺序）。
    pub bundles: Vec<String>,
    pub patch: Vec<ProfilePatch>,
}

impl Profile {
    pub fn from_json(text: &str) -> Result<Profile, String> {
        parse_profile_json(text)
    }

    pub fn to_json(&self) -> String {
        serialize_profile_json(self)
    }
}

/// profile patch 覆盖层的一条（按 bundle 名对位）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ProfilePatch {
    pub name: String,
    /// Some(true)=停用、Some(false)=启用、None=不覆盖。
    pub disabled: Option<bool>,
    /// config 覆盖（浅合并覆盖 bundle 自带 patch config）。
    pub config: Map<String, Value>,
}

/// 已安装 bundle 的组合输入（name/enabled + 自带 patch config，
/// 即 cordis.patch.yml 里 config 标量解析出的 Map）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct InstalledBundle {
    pub name: String,
    pub enabled: bool,
    pub patch_config: Map<String, Value>,
}

/// resolve 后的生效一条（顺序即加载顺序）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ResolvedBundle {
    pub name: String,
    pub enabled: bool,
    /// 合并后的 config（bundle patch config 被 profile patch
    /// config 同键覆盖）。
    pub config: Map<String, Value>,
}

/// 解析 profile JSON：
/// `{"name":"...","bundles":["a","b"],"patch":[{"name":"a",
/// "disabled":true,"config":{...}}]}`。bundles/patch 可缺省
/// （空表）；重复 bundle、patch 缺 name、config 非对象、
/// disabled 非布尔都明确报错。
pub fn parse_profile_json(text: &str) -> Result<Profile, String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("profile 不是合法 JSON：{e}"))?;
    let obj = v
        .as_object()
        .ok_or_else(|| "profile 应为 JSON 对象（name/bundles/patch）".to_string())?;
    let name = obj
        .get("name")
        .and_then(|n| n.as_str())
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .ok_or_else(|| "profile 缺 name".to_string())?
        .to_string();
    let mut bundles: Vec<String> = Vec::new();
    if let Some(raw) = obj.get("bundles") {
        let arr = raw
            .as_array()
            .ok_or_else(|| "profile.bundles 应为字符串数组".to_string())?;
        for item in arr {
            let bundle = item
                .as_str()
                .map(str::trim)
                .filter(|b| !b.is_empty())
                .ok_or_else(|| "profile.bundles 里有非字符串/空条目".to_string())?;
            if bundles.iter().any(|b| b == bundle) {
                return Err(format!("profile.bundles 里 bundle 重复：{bundle}"));
            }
            bundles.push(bundle.to_string());
        }
    }
    let mut patch: Vec<ProfilePatch> = Vec::new();
    if let Some(raw) = obj.get("patch") {
        let arr = raw
            .as_array()
            .ok_or_else(|| "profile.patch 应为数组".to_string())?;
        for (i, item) in arr.iter().enumerate() {
            let entry = item
                .as_object()
                .ok_or_else(|| format!("profile.patch 第 {} 条应为对象", i + 1))?;
            let pname = entry
                .get("name")
                .and_then(|n| n.as_str())
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .ok_or_else(|| format!("profile.patch 第 {} 条缺 name", i + 1))?
                .to_string();
            let disabled = match entry.get("disabled") {
                None | Some(Value::Null) => None,
                Some(Value::Bool(b)) => Some(*b),
                Some(_) => {
                    return Err(format!("profile.patch 第 {} 条 disabled 应为布尔值", i + 1))
                }
            };
            let config = match entry.get("config") {
                None | Some(Value::Null) => Map::new(),
                Some(Value::Object(map)) => map.clone(),
                Some(_) => return Err(format!("profile.patch 第 {} 条 config 应为对象", i + 1)),
            };
            patch.push(ProfilePatch {
                name: pname,
                disabled,
                config,
            });
        }
    }
    Ok(Profile {
        name,
        bundles,
        patch,
    })
}

/// 序列化 profile 为 JSON（与 [`parse_profile_json`] 互逆；
/// disabled 未声明、config 为空时省略该字段）。
pub fn serialize_profile_json(profile: &Profile) -> String {
    let patch: Vec<Value> = profile
        .patch
        .iter()
        .map(|p| {
            let mut entry = Map::new();
            entry.insert("name".to_string(), Value::String(p.name.clone()));
            if let Some(disabled) = p.disabled {
                entry.insert("disabled".to_string(), Value::Bool(disabled));
            }
            if !p.config.is_empty() {
                entry.insert("config".to_string(), Value::Object(p.config.clone()));
            }
            Value::Object(entry)
        })
        .collect();
    serde_json::json!({
        "name": profile.name,
        "bundles": profile.bundles,
        "patch": patch,
    })
    .to_string()
}

/// 把 profile 与已安装 bundle 合并成生效表（顺序：profile
/// bundles 在前，未列入的已安装插件按原序排后）。profile
/// bundles/patch 引用了未安装的 bundle 时报错并列出全部。
/// patch 可覆盖未列入 bundles 的已安装插件（覆盖层语义）；
/// 同名 patch 多条按序叠加，后者覆盖前者。
pub fn resolve_profile(
    profile: &Profile,
    installed: &[InstalledBundle],
) -> Result<Vec<ResolvedBundle>, String> {
    let by_name: std::collections::HashMap<&str, &InstalledBundle> =
        installed.iter().map(|b| (b.name.as_str(), b)).collect();
    let mut missing: Vec<String> = Vec::new();
    for name in profile
        .bundles
        .iter()
        .chain(profile.patch.iter().map(|p| &p.name))
    {
        if !by_name.contains_key(name.as_str()) && !missing.contains(name) {
            missing.push(name.clone());
        }
    }
    if !missing.is_empty() {
        return Err(format!(
            "profile「{}」引用的插件未安装：{}",
            profile.name,
            missing.join(", ")
        ));
    }

    let resolve_one = |bundle: &InstalledBundle| {
        let mut enabled = bundle.enabled;
        let mut config = bundle.patch_config.clone();
        for patch in profile.patch.iter().filter(|p| p.name == bundle.name) {
            if let Some(disabled) = patch.disabled {
                enabled = !disabled;
            }
            for (k, v) in &patch.config {
                config.insert(k.clone(), v.clone());
            }
        }
        ResolvedBundle {
            name: bundle.name.clone(),
            enabled,
            config,
        }
    };

    let mut out: Vec<ResolvedBundle> = Vec::new();
    let mut seen: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for name in &profile.bundles {
        if seen.insert(name.as_str()) {
            out.push(resolve_one(by_name[name.as_str()]));
        }
    }
    for bundle in installed {
        if seen.insert(bundle.name.as_str()) {
            out.push(resolve_one(bundle));
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(pairs: &[(&str, Value)]) -> Map<String, Value> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect()
    }

    fn installed() -> Vec<InstalledBundle> {
        vec![
            InstalledBundle {
                name: "alpha".into(),
                enabled: true,
                patch_config: config(&[
                    ("prefix", Value::String("a-".into())),
                    ("retries", Value::from(3)),
                ]),
            },
            InstalledBundle {
                name: "beta".into(),
                enabled: false,
                patch_config: config(&[("level", Value::String("low".into()))]),
            },
            InstalledBundle {
                name: "gamma".into(),
                enabled: true,
                patch_config: Map::new(),
            },
        ]
    }

    #[test]
    fn profile_parse_serialize_roundtrip() {
        let text = r#"{"name":"work","bundles":["beta","alpha"],
            "patch":[{"name":"alpha","disabled":true,"config":{"prefix":"x-"}},
                     {"name":"beta","config":{"level":"high"}}]}"#;
        let profile = parse_profile_json(text).unwrap();
        assert_eq!(profile.name, "work");
        assert_eq!(profile.bundles, vec!["beta", "alpha"]);
        assert_eq!(profile.patch[0].disabled, Some(true));
        assert_eq!(profile.patch[1].disabled, None);
        // 往返一致
        let again = parse_profile_json(&serialize_profile_json(&profile)).unwrap();
        assert_eq!(again, profile);
        assert_eq!(
            Profile::from_json(text).unwrap().to_json(),
            profile.to_json()
        );
        // bundles/patch 缺省为空表
        let p = parse_profile_json(r#"{"name":"empty"}"#).unwrap();
        assert!(p.bundles.is_empty() && p.patch.is_empty());
        // 非法形态明确报错
        for bad in [
            "{oops",
            "[]",
            r#"{"bundles":[]}"#,
            r#"{"name":"x","bundles":["a","a"]}"#,
            r#"{"name":"x","bundles":[1]}"#,
            r#"{"name":"x","patch":[{"disabled":true}]}"#,
            r#"{"name":"x","patch":[{"name":"a","disabled":"yes"}]}"#,
            r#"{"name":"x","patch":[{"name":"a","config":[1]}]}"#,
        ] {
            assert!(parse_profile_json(bad).is_err(), "bad={bad}");
        }
    }

    #[test]
    fn resolve_merges_order_disabled_and_config() {
        let profile = parse_profile_json(
            r#"{"name":"work","bundles":["beta","alpha"],
                "patch":[{"name":"alpha","disabled":true,"config":{"prefix":"x-","extra":1}},
                         {"name":"beta","disabled":false,"config":{"level":"high"}}]}"#,
        )
        .unwrap();
        let resolved = resolve_profile(&profile, &installed()).unwrap();
        // profile 顺序在前，未列入的 gamma 排后保持原 enabled
        let names: Vec<&str> = resolved.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(names, vec!["beta", "alpha", "gamma"]);
        // beta 原停用，patch disabled:false 覆盖为启用；config 覆盖
        assert!(resolved[0].enabled);
        assert_eq!(resolved[0].config["level"], Value::String("high".into()));
        // alpha 原启用，patch disabled:true 停用；config 浅合并：
        // prefix 被覆盖、retries 保留、extra 新增
        assert!(!resolved[1].enabled);
        assert_eq!(resolved[1].config["prefix"], Value::String("x-".into()));
        assert_eq!(resolved[1].config["retries"], Value::from(3));
        assert_eq!(resolved[1].config["extra"], Value::from(1));
        // gamma 未被 profile 提及：原样
        assert!(resolved[2].enabled);
        assert!(resolved[2].config.is_empty());
    }

    #[test]
    fn resolve_missing_bundle_errors_and_patch_unlisted() {
        // bundles 里有未安装的：报错列出（多个全列）
        let profile =
            parse_profile_json(r#"{"name":"x","bundles":["alpha","ghost1","ghost2"]}"#).unwrap();
        let err = resolve_profile(&profile, &installed()).unwrap_err();
        assert!(err.contains("ghost1") && err.contains("ghost2"), "{err}");
        // patch 引用未安装的同样报错
        let profile = parse_profile_json(r#"{"name":"x","patch":[{"name":"ghost"}]}"#).unwrap();
        assert!(resolve_profile(&profile, &installed())
            .unwrap_err()
            .contains("ghost"));
        // patch 覆盖未列入 bundles 的已安装插件（覆盖层语义），
        // 顺序仍按已安装原序
        let profile = parse_profile_json(
            r#"{"name":"x","bundles":["alpha"],
                "patch":[{"name":"gamma","disabled":true}]}"#,
        )
        .unwrap();
        let resolved = resolve_profile(&profile, &installed()).unwrap();
        let names: Vec<&str> = resolved.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(names, vec!["alpha", "beta", "gamma"]);
        assert!(!resolved[2].enabled);
        assert!(!resolved[1].enabled, "beta 未被覆盖，保持原停用");
    }
}
