//! 忆链 MemChain Rust 核心层。
//!
//! 独立 crate：零外部依赖、不依赖 Tauri/GTK，本机直接 `cargo test`。
//! 后续由 `src-tauri` 壳以 path 依赖引入，逐步承接 sidecar 的本地能力：
//!
//! - [`sandbox`]：权限沙箱三档（仅可查看 / 工作区内修改 / 完全权限）+ 文件读写、列目录
//! - [`exec`]：命令执行（权限把关、cwd confinement、超时、输出上限）
//! - [`slc`]：SLC 缓存调度纯逻辑（L1/L2/L3 分层判定、降级回收顺序）
//! - 记忆引擎在 workspace 的 `memchain-memory` crate，CLI 以
//!   `memory.search` / `prompt.optimize` op 暴露给 sidecar
//!
//! 语义对齐 `sidecar/server.mjs` 现行实现（权限档名、默认档、2MB 直读上限、
//! exec 30s/120s 超时与 200KB 输出上限、SLC `from_end<=4/<=12` 分层），
//! 并额外拦截符号链接逃逸。sidecar 与 frontend 不受本 crate 影响。

pub mod archive;
pub mod doctext;
pub mod envdeploy;
pub mod error;
pub mod exec;
pub mod loopguard;
pub mod policy;
pub mod recon;
pub mod sandbox;
pub mod schedule;
pub mod slc;

pub use error::{CoreError, CoreResult};
pub use exec::{ExecOutput, DEFAULT_TIMEOUT, MAX_OUTPUT_BYTES, MAX_TIMEOUT};
pub use sandbox::{
    relativize_to_workspace, scrub_verbatim_text, strip_verbatim_str, FileEntry, PermissionMode,
    Sandbox, MAX_READ_BYTES,
};
pub use schedule::{latest_at_or_before, next_after, parse_rule, Rule};
pub use slc::{
    classify, classify_index, plan_reclaim, ItemKind, Layer, MemoryItem, ReclaimAction,
    ReclaimPlan, SlcConfig,
};
