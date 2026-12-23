//! 插件层：DSH 插件包 manifest 校验（含权限声明）、插件
//! 注册表（安装/启停/卸载）、作用域白名单、JS bundle 沙箱执行。
//! 安装入口的校验口径（name 必填、dsh.bundle 必备）与落库口径
//! （plugins 表：enabled 默认 1、重装只更新 version/manifest 不动
//! enabled）抽成纯逻辑；真加载在 [`sandbox`]（rquickjs 替代
//! sidecar 的 node:vm，零宿主对象、时限中断、内存上限）。
//! 权限口径对齐沙箱：ctx 只给 tools.register / log / config，
//! 文件/网络/进程一律不在沙箱内，manifest 声明了这类危险权限
//! 默认拒绝、须用户显式授权才放行。
//! 作用域白名单（插件只在被作用到的对话里可用）父子只缩不扩：
//! 子作用域必须是父作用域的子集，扩权请求直接拒。

pub mod bundle;
pub mod download;
pub mod profile;
pub mod sandbox;

pub use bundle::{
    extract_archive, extract_tgz, inspect_archive, inspect_plugin_dir, inspect_tgz,
    parse_cordis_patch, parse_github_spec, parse_manifest_json, BundleInspection, GithubSpec,
    PatchEntry,
};

pub use download::{
    fetch_github_archive, fetch_npm_tarball, parse_npm_spec, verify_sha512_integrity, NpmDownload,
    DEFAULT_GITHUB_ARCHIVE_BASE, DEFAULT_NPM_REGISTRY, MAX_DOWNLOAD_BYTES,
};

pub use profile::{
    parse_profile_json, resolve_profile, serialize_profile_json, InstalledBundle, Profile,
    ProfilePatch, ResolvedBundle,
};

pub use sandbox::{
    load_plugin_from_dir, read_bundle, run_plugin_bundle, run_plugin_bundle_with_services,
    PluginLoadOutcome, RegisteredTool, SandboxLimits, INJECTABLE_SERVICES,
};

/// 插件 manifest 的校验相关字段（来自 package.json）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Manifest {
    pub name: String,
    pub version: String,
    pub description: String,
    /// 分类（`dsh.category` 或顶层 `category`；落库后市场筛选
    /// 按它走，不靠前端硬编码目录表猜）。
    pub category: String,
    /// `dsh.bundle` 入口（DSH 插件包标记；缺失即不是 DSH 插件包）。
    pub dsh_bundle: Option<String>,
    /// `dsh.client` browser 半入口（双面插件）；只识别报告、
    /// 不执行 browser 半 UI，但登记校验要求入口文件真存在
    /// （见 bundle::inspect_client）。
    pub dsh_client: Option<String>,
    /// manifest 声明的权限（`dsh.permissions` 字符串表，如
    /// `tools.register`/`fs.read`）；空表 = 未声明，落到沙箱基线权限。
    pub permissions: Vec<String>,
}

/// 校验通过后的规范化结果（落库口径：name/version 原样，bundle 入口）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedPlugin {
    pub name: String,
    pub version: String,
    pub description: String,
    pub category: String,
    /// 是否声明了 browser 半（双面插件，UI 半本轮不支持）。
    pub has_client: bool,
    pub bundle: Option<String>,
    /// 校验通过的权限声明（去重、排序；未声明时为沙箱基线权限）。
    pub permissions: Vec<Permission>,
}

/// 插件权限声明。基线三项是 sidecar vm 沙箱 ctx 实际给的东西
/// （tools.register 注册工具、log、config 只读）；其余为危险权限，
/// 沙箱内根本没有对应能力，声明即意味着要越出沙箱，必须用户显式
/// 授权（[`PermissionPolicy`]）才放行，默认拒绝。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Permission {
    ToolsRegister,
    Log,
    ConfigRead,
    FsRead,
    FsWrite,
    Network,
    ProcessExec,
    EnvRead,
}

impl Permission {
    /// manifest 里的声明字符串。
    pub fn as_str(&self) -> &'static str {
        match self {
            Permission::ToolsRegister => "tools.register",
            Permission::Log => "log",
            Permission::ConfigRead => "config.read",
            Permission::FsRead => "fs.read",
            Permission::FsWrite => "fs.write",
            Permission::Network => "network",
            Permission::ProcessExec => "process.exec",
            Permission::EnvRead => "env.read",
        }
    }

    /// 解析声明字符串（trim、大小写不敏感；未知返回 None，校验时拒）。
    pub fn parse(s: &str) -> Option<Permission> {
        match s.trim().to_ascii_lowercase().as_str() {
            "tools.register" => Some(Permission::ToolsRegister),
            "log" => Some(Permission::Log),
            "config.read" | "config" => Some(Permission::ConfigRead),
            "fs.read" => Some(Permission::FsRead),
            "fs.write" => Some(Permission::FsWrite),
            "network" | "net" => Some(Permission::Network),
            "process.exec" | "process" => Some(Permission::ProcessExec),
            "env.read" | "env" => Some(Permission::EnvRead),
            _ => None,
        }
    }

    /// 是否沙箱基线权限（无需额外授权）。
    pub fn is_baseline(&self) -> bool {
        matches!(
            self,
            Permission::ToolsRegister | Permission::Log | Permission::ConfigRead
        )
    }

    /// 未声明权限时的默认集 = 沙箱基线。
    pub fn baseline() -> Vec<Permission> {
        vec![
            Permission::ToolsRegister,
            Permission::Log,
            Permission::ConfigRead,
        ]
    }
}

/// 权限授权策略：允许插件声明哪些权限。默认只许基线；
/// 用户在界面上逐项授权后把对应权限加进来。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionPolicy {
    pub allowed: std::collections::BTreeSet<Permission>,
}

impl Default for PermissionPolicy {
    fn default() -> Self {
        PermissionPolicy {
            allowed: Permission::baseline().into_iter().collect(),
        }
    }
}

impl PermissionPolicy {
    /// 在默认基线之上额外授权（用户显式同意的危险权限）。
    pub fn granting(extra: impl IntoIterator<Item = Permission>) -> Self {
        let mut p = PermissionPolicy::default();
        p.allowed.extend(extra);
        p
    }

    pub fn allows(&self, perm: Permission) -> bool {
        self.allowed.contains(&perm)
    }
}

/// 校验权限声明表：未知声明拒、未授权（危险）权限拒、重复去重排序；
/// 空表落到沙箱基线。错误文案可直接作 hint 下发。
pub fn validate_permissions(
    declared: &[String],
    policy: &PermissionPolicy,
) -> Result<Vec<Permission>, String> {
    if declared.iter().all(|d| d.trim().is_empty()) {
        let base = Permission::baseline();
        for &perm in &base {
            if !policy.allows(perm) {
                return Err(format!("插件基线权限 {} 未被授权", perm.as_str()));
            }
        }
        return Ok(base);
    }
    let mut out = std::collections::BTreeSet::new();
    for raw in declared {
        if raw.trim().is_empty() {
            continue;
        }
        let perm = Permission::parse(raw)
            .ok_or_else(|| format!("未知插件权限声明：{}（不认识的权限一律拒绝）", raw.trim()))?;
        if !policy.allows(perm) {
            return Err(format!(
                "插件声明了未授权权限：{}（超出沙箱基线，需用户显式授权）",
                perm.as_str()
            ));
        }
        out.insert(perm);
    }
    Ok(out.into_iter().collect())
}

/// 校验插件 manifest，与 sidecar `POST /api/plugins` 口径一致：
/// - name 缺失（请求 name 与 manifest.name 都没有）→「插件缺 name」；
/// - 无 dsh.bundle 且未显式 allow_plain →「package.json 里没有
///   dsh.bundle，不是 DSH 插件包」。
///
/// 额外安全口径（Rust 侧先行，sidecar 迁移时共用）：bundle 入口不得是
/// 绝对路径或含 `..` 穿越，插件文件只能落在插件目录内；权限声明按
/// 默认策略校验（只许沙箱基线，危险权限拒）。
pub fn validate_manifest(
    request_name: Option<&str>,
    manifest: &Manifest,
    allow_plain: bool,
) -> Result<ValidatedPlugin, String> {
    validate_manifest_with(
        request_name,
        manifest,
        allow_plain,
        &PermissionPolicy::default(),
    )
}

/// 同 [`validate_manifest`]，但权限按给定策略校验（用户已授权的
/// 危险权限放行）。
pub fn validate_manifest_with(
    request_name: Option<&str>,
    manifest: &Manifest,
    allow_plain: bool,
    policy: &PermissionPolicy,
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
    let client = manifest
        .dsh_client
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty());
    if let Some(client) = client {
        if is_unsafe_bundle_path(client) {
            return Err(format!(
                "dsh.client 入口不安全：{client}（只能是插件目录内的相对路径）"
            ));
        }
    }
    let permissions = validate_permissions(&manifest.permissions, policy)?;
    Ok(ValidatedPlugin {
        name: name.to_string(),
        version: manifest.version.clone(),
        description: manifest.description.clone(),
        category: manifest.category.trim().to_string(),
        has_client: client.is_some(),
        bundle: bundle.map(|b| b.to_string()),
        permissions,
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
            ..Default::default()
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

// ================= 作用域白名单（父子只缩不扩） =================

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

/// 插件作用域白名单：插件只在被作用到的对话里可用。
/// `All` = 全部对话；`Only(set)` = 仅这些对话（空集 = 哪都不作用，
/// 新装插件的默认安全态由调用方决定，注册表默认 `All` 对齐
/// sidecar 现行「装了就能用」，收窄靠显式 set_scope）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scope {
    All,
    Only(BTreeSet<String>),
}

impl Scope {
    pub fn all() -> Scope {
        Scope::All
    }

    pub fn none() -> Scope {
        Scope::Only(BTreeSet::new())
    }

    pub fn only(ids: impl IntoIterator<Item = impl Into<String>>) -> Scope {
        Scope::Only(
            ids.into_iter()
                .map(Into::into)
                .filter(|s: &String| !s.trim().is_empty())
                .collect(),
        )
    }

    /// 该对话是否在白名单内。
    pub fn allows(&self, conversation_id: &str) -> bool {
        match self {
            Scope::All => true,
            Scope::Only(set) => set.contains(conversation_id),
        }
    }

    /// self 是否为 other 的子集（只缩不扩的判定核心）。
    pub fn is_subset_of(&self, other: &Scope) -> bool {
        match (self, other) {
            (_, Scope::All) => true,
            (Scope::All, Scope::Only(_)) => false,
            (Scope::Only(a), Scope::Only(b)) => a.is_subset(b),
        }
    }

    /// 交集（父子叠加时取更窄的那个）。
    pub fn intersect(&self, other: &Scope) -> Scope {
        match (self, other) {
            (Scope::All, s) | (s, Scope::All) => s.clone(),
            (Scope::Only(a), Scope::Only(b)) => Scope::Only(a.intersection(b).cloned().collect()),
        }
    }

    /// 在父作用域内收窄到 requested：requested 必须是父的子集，
    /// 否则拒并报出越界的对话 id（扩权一律不静默截断，让调用方知道）。
    pub fn narrow(&self, requested: &Scope) -> Result<Scope, PluginError> {
        if requested.is_subset_of(self) {
            return Ok(requested.clone());
        }
        let extra: Vec<String> = match (self, requested) {
            (Scope::Only(parent), Scope::Only(child)) => {
                child.difference(parent).cloned().collect()
            }
            // 父是 Only、子要 All：整体越界
            _ => vec!["*".to_string()],
        };
        Err(PluginError::ScopeExpansion { extra })
    }

    /// 白名单对话 id（All 返回 None，表示不受限）。
    pub fn conversation_ids(&self) -> Option<Vec<String>> {
        match self {
            Scope::All => None,
            Scope::Only(set) => Some(set.iter().cloned().collect()),
        }
    }
}

/// 插件层错误；文案可直接作 hint 下发。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PluginError {
    /// 注册表里没有这个插件。
    NotFound(String),
    /// 子作用域试图超出父作用域（只缩不扩被违反）。
    ScopeExpansion { extra: Vec<String> },
    /// 插件未声明/未获授某权限却要行使。
    PermissionDenied {
        plugin: String,
        permission: Permission,
    },
    /// 插件已停用却要行使能力。
    Disabled(String),
}

impl fmt::Display for PluginError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            PluginError::NotFound(name) => write!(f, "插件不存在：{name}"),
            PluginError::ScopeExpansion { extra } => {
                write!(f, "作用域只能缩小不能扩大，越界对话：{}", extra.join(", "))
            }
            PluginError::PermissionDenied { plugin, permission } => write!(
                f,
                "插件 {plugin} 没有 {} 权限（未声明或未授权）",
                permission.as_str()
            ),
            PluginError::Disabled(name) => write!(f, "插件已停用：{name}"),
        }
    }
}
impl std::error::Error for PluginError {}

pub type PluginResult<T> = Result<T, PluginError>;

// ================= 插件注册表 =================

/// 注册表里的一条插件记录（sidecar plugins 表 name/version/enabled/
/// installed_at + bundle/权限/作用域）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginRecord {
    pub name: String,
    pub version: String,
    /// 分类（manifest 声明，落库列 category）。
    pub category: String,
    /// 安装来源（npm 包名/github:owner/repo#ref/local/tarball…，
    /// 落库列 source，可回溯）。
    pub source: String,
    pub bundle: Option<String>,
    pub permissions: Vec<Permission>,
    pub enabled: bool,
    pub installed_at: u64,
    pub scope: Scope,
}

impl PluginRecord {
    pub fn has_permission(&self, perm: Permission) -> bool {
        self.permissions.contains(&perm)
    }

    /// 在某对话里是否可用：启用中且作用域覆盖该对话。
    pub fn usable_in(&self, conversation_id: &str) -> bool {
        self.enabled && self.scope.allows(conversation_id)
    }
}

/// install 结果：新建还是覆盖更新（sidecar ON CONFLICT 口径）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct InstallOutcome {
    pub created: bool,
}

/// 插件注册表（纯逻辑版 plugins 表）。
#[derive(Debug, Clone, Default)]
pub struct PluginRegistry {
    plugins: BTreeMap<String, PluginRecord>,
}

impl PluginRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.plugins.len()
    }

    pub fn is_empty(&self) -> bool {
        self.plugins.is_empty()
    }

    pub fn get(&self, name: &str) -> Option<&PluginRecord> {
        self.plugins.get(name)
    }

    /// 全部插件（按 name 排序，确定性；sidecar GET /api/plugins 口径）。
    pub fn list(&self) -> Vec<&PluginRecord> {
        self.plugins.values().collect()
    }

    /// 安装/重装：新装 enabled=true、作用域 All（sidecar 现行口径）；
    /// 重装只更新 version/bundle/权限，enabled 与作用域保留
    /// （sidecar ON CONFLICT 只更新 version/manifest，不动 enabled——
    /// 用户停用过的插件升级后不能自己复活）。
    pub fn install(&mut self, validated: ValidatedPlugin, now: u64) -> InstallOutcome {
        self.install_from(validated, now, "")
    }

    /// 同 [`PluginRegistry::install`]，并登记安装来源；重装时
    /// category 随新 manifest 更新，source 非空才覆盖（空来源
    /// 重装不抹掉可回溯的旧来源），enabled/作用域照旧保留。
    pub fn install_from(
        &mut self,
        validated: ValidatedPlugin,
        now: u64,
        source: &str,
    ) -> InstallOutcome {
        match self.plugins.get_mut(&validated.name) {
            Some(rec) => {
                rec.version = validated.version;
                rec.category = validated.category;
                if !source.trim().is_empty() {
                    rec.source = source.trim().to_string();
                }
                rec.bundle = validated.bundle;
                rec.permissions = validated.permissions;
                InstallOutcome { created: false }
            }
            None => {
                self.plugins.insert(
                    validated.name.clone(),
                    PluginRecord {
                        name: validated.name,
                        version: validated.version,
                        category: validated.category,
                        source: source.trim().to_string(),
                        bundle: validated.bundle,
                        permissions: validated.permissions,
                        enabled: true,
                        installed_at: now,
                        scope: Scope::All,
                    },
                );
                InstallOutcome { created: true }
            }
        }
    }

    /// 按分类/来源筛选（None 或空串 = 不限该项；市场筛选走
    /// 落库字段，不靠前端硬编码目录）。
    pub fn list_filtered(
        &self,
        category: Option<&str>,
        source: Option<&str>,
    ) -> Vec<&PluginRecord> {
        let cat = category.map(str::trim).filter(|c| !c.is_empty());
        let src = source.map(str::trim).filter(|c| !c.is_empty());
        self.plugins
            .values()
            .filter(|r| cat.map(|c| r.category == c).unwrap_or(true))
            .filter(|r| src.map(|s| r.source == s).unwrap_or(true))
            .collect()
    }

    /// 卸载（sidecar DELETE）；返回是否真删掉。
    pub fn uninstall(&mut self, name: &str) -> bool {
        self.plugins.remove(name).is_some()
    }

    /// 启停插件；返回变更后的 enabled。
    pub fn set_enabled(&mut self, name: &str, enabled: bool) -> PluginResult<bool> {
        let rec = self
            .plugins
            .get_mut(name)
            .ok_or_else(|| PluginError::NotFound(name.to_string()))?;
        rec.enabled = enabled;
        Ok(rec.enabled)
    }

    /// 翻转启停；返回变更后的 enabled。
    pub fn toggle(&mut self, name: &str) -> PluginResult<bool> {
        let cur = self
            .get(name)
            .ok_or_else(|| PluginError::NotFound(name.to_string()))?
            .enabled;
        self.set_enabled(name, !cur)
    }

    /// 设置作用域白名单（顶层设置，不受父约束）。
    pub fn set_scope(&mut self, name: &str, scope: Scope) -> PluginResult<()> {
        let rec = self
            .plugins
            .get_mut(name)
            .ok_or_else(|| PluginError::NotFound(name.to_string()))?;
        rec.scope = scope;
        Ok(())
    }

    /// 在父作用域内设置子作用域（父子只缩不扩）：requested 超出
    /// parent 直接拒、原作用域不动；通过则落 requested 本身。
    pub fn set_scope_under(
        &mut self,
        name: &str,
        parent: &Scope,
        requested: &Scope,
    ) -> PluginResult<Scope> {
        let narrowed = parent.narrow(requested)?;
        self.set_scope(name, narrowed.clone())?;
        Ok(narrowed)
    }

    /// 某对话里可用的插件（启用中 + 作用域覆盖），按 name 排序。
    pub fn plugins_for(&self, conversation_id: &str) -> Vec<&PluginRecord> {
        self.plugins
            .values()
            .filter(|r| r.usable_in(conversation_id))
            .collect()
    }

    /// 行使能力前校验：插件存在、启用中、且声明了该权限。
    pub fn require_permission(&self, name: &str, perm: Permission) -> PluginResult<&PluginRecord> {
        let rec = self
            .get(name)
            .ok_or_else(|| PluginError::NotFound(name.to_string()))?;
        if !rec.enabled {
            return Err(PluginError::Disabled(name.to_string()));
        }
        if !rec.has_permission(perm) {
            return Err(PluginError::PermissionDenied {
                plugin: name.to_string(),
                permission: perm,
            });
        }
        Ok(rec)
    }
}

#[cfg(test)]
mod registry_tests {
    use super::*;

    fn manifest_with_perms(perms: &[&str]) -> Manifest {
        Manifest {
            name: "demo".to_string(),
            version: "1.0.0".to_string(),
            category: "Tools".to_string(),
            dsh_bundle: Some("dist/index.js".to_string()),
            permissions: perms.iter().map(|s| s.to_string()).collect(),
            ..Default::default()
        }
    }

    fn install_demo(reg: &mut PluginRegistry) {
        let v = validate_manifest(None, &manifest_with_perms(&[]), false).unwrap();
        assert!(reg.install(v, 1_000).created);
    }

    #[test]
    fn permission_declaration_validation() {
        // 未声明 → 沙箱基线
        let v = validate_manifest(None, &manifest_with_perms(&[]), false).unwrap();
        assert_eq!(v.permissions, Permission::baseline());
        // 声明基线子集：去重排序、大小写/空白容忍
        let v = validate_manifest(
            None,
            &manifest_with_perms(&[" log ", "tools.register", "LOG"]),
            false,
        )
        .unwrap();
        assert_eq!(
            v.permissions,
            vec![Permission::ToolsRegister, Permission::Log]
        );
        // 危险权限默认拒（沙箱内没有 fs/network/process）
        for bad in ["fs.read", "fs.write", "network", "process.exec", "env.read"] {
            let err = validate_manifest(None, &manifest_with_perms(&[bad]), false).unwrap_err();
            assert!(err.contains("未授权"), "{bad}: {err}");
        }
        // 未知声明一律拒（不静默忽略）
        let err =
            validate_manifest(None, &manifest_with_perms(&["root.shell"]), false).unwrap_err();
        assert!(err.contains("未知插件权限声明"), "err={err}");
        // 用户显式授权后放行，且只放行授权的那项
        let policy = PermissionPolicy::granting([Permission::FsRead]);
        let v = validate_manifest_with(
            None,
            &manifest_with_perms(&["tools.register", "fs.read"]),
            false,
            &policy,
        )
        .unwrap();
        assert!(v.permissions.contains(&Permission::FsRead));
        assert!(
            validate_manifest_with(None, &manifest_with_perms(&["fs.write"]), false, &policy)
                .is_err()
        );
    }

    #[test]
    fn registry_install_toggle_uninstall() {
        let mut reg = PluginRegistry::new();
        install_demo(&mut reg);
        let rec = reg.get("demo").unwrap();
        assert!(rec.enabled && rec.installed_at == 1_000);
        assert_eq!(rec.scope, Scope::All);
        // 停用后重装（升级）：version 更新、enabled 不复活、installed_at 不变
        assert!(!reg.set_enabled("demo", false).unwrap());
        let mut m2 = manifest_with_perms(&["tools.register"]);
        m2.version = "2.0.0".to_string();
        let v2 = validate_manifest(None, &m2, false).unwrap();
        assert!(!reg.install(v2, 2_000).created);
        let rec = reg.get("demo").unwrap();
        assert_eq!(rec.version, "2.0.0");
        assert!(!rec.enabled, "重装不得让停用插件复活");
        assert_eq!(rec.installed_at, 1_000);
        // toggle / 不存在的插件
        assert!(reg.toggle("demo").unwrap());
        assert_eq!(
            reg.toggle("ghost"),
            Err(PluginError::NotFound("ghost".into()))
        );
        assert_eq!(reg.list().len(), 1);
        assert!(reg.uninstall("demo"));
        assert!(!reg.uninstall("demo"));
        assert!(reg.is_empty());
    }

    #[test]
    fn registry_category_source_filter() {
        let mut reg = PluginRegistry::new();
        let v = validate_manifest(None, &manifest_with_perms(&[]), false).unwrap();
        assert_eq!(v.category, "Tools");
        reg.install_from(v, 1_000, "github:owner/repo#v1");
        let rec = reg.get("demo").unwrap();
        assert_eq!(rec.category, "Tools");
        assert_eq!(rec.source, "github:owner/repo#v1");
        assert_eq!(reg.list_filtered(Some("Tools"), None).len(), 1);
        assert!(reg.list_filtered(Some("Web"), None).is_empty());
        assert_eq!(
            reg.list_filtered(None, Some("github:owner/repo#v1")).len(),
            1
        );
        assert_eq!(reg.list_filtered(Some(""), Some("")).len(), 1);
        // 空来源重装不抹旧来源
        let v2 = validate_manifest(None, &manifest_with_perms(&[]), false).unwrap();
        reg.install(v2, 2_000);
        assert_eq!(reg.get("demo").unwrap().source, "github:owner/repo#v1");
    }

    #[test]
    fn scope_whitelist_only_narrows() {
        let parent = Scope::only(["c1", "c2", "c3"]);
        assert!(parent.allows("c2") && !parent.allows("c9"));
        assert!(Scope::all().allows("anything"));
        assert!(!Scope::none().allows("c1"));
        // 子集放行、超集拒并报越界 id、All 子作用域对 Only 父整体越界
        assert_eq!(
            parent.narrow(&Scope::only(["c1", "c3"])).unwrap(),
            Scope::only(["c1", "c3"])
        );
        assert_eq!(
            parent.narrow(&Scope::only(["c1", "c9"])),
            Err(PluginError::ScopeExpansion {
                extra: vec!["c9".into()]
            })
        );
        assert_eq!(
            parent.narrow(&Scope::all()),
            Err(PluginError::ScopeExpansion {
                extra: vec!["*".into()]
            })
        );
        assert!(Scope::all().narrow(&parent).is_ok());
        assert!(Scope::only(["c1"]).is_subset_of(&parent));
        assert!(!parent.is_subset_of(&Scope::only(["c1"])));
        // 交集取更窄
        assert_eq!(
            parent.intersect(&Scope::only(["c2", "c9"])),
            Scope::only(["c2"])
        );
        assert_eq!(parent.intersect(&Scope::all()), parent);
        assert_eq!(Scope::all().conversation_ids(), None);
        assert_eq!(parent.conversation_ids().unwrap(), vec!["c1", "c2", "c3"]);
    }

    #[test]
    fn registry_scope_and_permission_gates() {
        let mut reg = PluginRegistry::new();
        install_demo(&mut reg);
        // 收窄到 c1：c1 可用、c2 不可用
        reg.set_scope("demo", Scope::only(["c1"])).unwrap();
        assert_eq!(reg.plugins_for("c1").len(), 1);
        assert!(reg.plugins_for("c2").is_empty());
        // 父作用域 c1+c2 内再收窄到 c2 放行；扩到 c3 拒且原作用域不动
        let parent = Scope::only(["c1", "c2"]);
        assert!(reg
            .set_scope_under("demo", &parent, &Scope::only(["c2"]))
            .is_ok());
        assert!(matches!(
            reg.set_scope_under("demo", &parent, &Scope::only(["c3"])),
            Err(PluginError::ScopeExpansion { .. })
        ));
        assert_eq!(reg.get("demo").unwrap().scope, Scope::only(["c2"]));
        assert_eq!(
            reg.set_scope("ghost", Scope::all()),
            Err(PluginError::NotFound("ghost".into()))
        );
        // 权限门：基线有、危险无；停用后连基线也拒
        assert!(reg
            .require_permission("demo", Permission::ToolsRegister)
            .is_ok());
        assert!(matches!(
            reg.require_permission("demo", Permission::FsWrite),
            Err(PluginError::PermissionDenied { .. })
        ));
        reg.set_enabled("demo", false).unwrap();
        assert_eq!(
            reg.require_permission("demo", Permission::ToolsRegister),
            Err(PluginError::Disabled("demo".into()))
        );
        assert!(reg.plugins_for("c2").is_empty(), "停用后作用域内也不可用");
    }
}
