# memchain-core — 忆链 Rust 核心层

独立 crate，**零外部依赖、不依赖 Tauri/GTK**，本机直接跑测试：

```bash
cd memchain-core
cargo test
```

## 内容

| 模块 | 职责 |
|---|---|
| `src/sandbox.rs` | 权限沙箱三档 + 文件读/写/列目录 |
| `src/exec.rs` | 命令执行（权限把关、超时、输出上限） |
| `src/slc.rs` | SLC 缓存调度纯逻辑（分层判定、降级回收计划） |
| `src/error.rs` | 统一错误类型 |
| `src/main.rs` | CLI 二进制 `memchain-core`（stdin/stdout JSON 行协议） |

## 权限三档（与 sidecar `/api/perm` 对齐）

| 档位 | 读/列目录 | 写文件 | 执行命令 |
|---|---|---|---|
| `view` 仅可查看 | 放行 | 拒绝 | 拒绝（不 spawn） |
| `workspace` 工作区内修改（默认） | 仅 workspace 内 | 仅 workspace 内 | cwd 仅 workspace 内 |
| `full` 完全权限 | 放行 | 放行 | 放行 |

workspace 内判定：组件级 `starts_with`（同前缀兄弟目录不算内）+ 词法归一化
消解 `..` + 最深已存在祖先 `canonicalize` 复查，拦截 `../` 穿越、绝对路径
越界与符号链接逃逸。直读上限 2MB、exec 默认超时 30s（封顶 120s）、
stdout/stderr 各保留 200KB，与 sidecar 一致。

边界说明：exec 是 cwd 级 confinement，不是 OS 级进程沙箱——命令本身仍可
用绝对路径访问外部（与 sidecar 现状一致），不假装做到进程隔离。

## SLC 调度

- 分层：距最新 `from_end<=4 → L1`（近期原文）、`<=12 → L2`（摘要）、其余 `L3`（索引），对齐 sidecar 记忆引擎。
- 降级回收顺序（`plan_reclaim` 纯函数，超预算才动、达标即停）：
  1. 先清 RAG 片段（深层/旧/低分优先）；
  2. 再 L1 远端原文压 L2 摘要（保留 1/4，可配）；
  3. 最后压原 L2 至索引级。
  L3 TAG 索引永不回收；三相位耗尽仍超预算时 `satisfied=false` 如实标记。

## CLI 二进制（接入运行软件的通道）

```bash
cargo build --release   # 产物 target/release/memchain-core（Windows 为 .exe）
echo '{"op":"health"}' | ./target/release/memchain-core
```

stdin 一行 JSON 请求 → stdout 一行 JSON 响应，持续读到 EOF、每行立即
flush，既可单次调用，也可由 sidecar/壳长驻子进程逐行调用。零依赖手写
JSON 解析/转义，中文 UTF-8 原样输出。`perm` 缺省 `workspace`；除
health 外 `workspace` 必填（相对 path 以它为基准，构造时确保目录存在）。

| 请求 | 成功响应 |
|---|---|
| `{"op":"health"}` | `{"ok":true,"op":"health","name":"memchain-core","version":"0.1.0","perms":["view","workspace","full"]}` |
| `{"op":"list","path":"可空","perm":..,"workspace":..}` | `{"ok":true,"entries":[{"name":"a.txt","isDir":false,"size":3}]}` |
| `{"op":"read","path":"a.txt","perm":..,"workspace":..}` | `{"ok":true,"content":"..."}` |
| `{"op":"write","path":"a.txt","content":"...","perm":..,"workspace":..}` | `{"ok":true,"bytes":3}` |
| `{"op":"exec","command":"printf hi","cwd":"可选","timeoutMs":30000,"perm":..,"workspace":..}` | `{"ok":true,"code":0,"stdout":"hi","stderr":"","timedOut":false,"truncated":false}` |

失败一律 `{"ok":false,"error":"平实中文原因"}`。exec 命令非零退出仍是
`ok:true`（看 `code`），超时 `code:null` 且 `timedOut:true`。权限三档、
`..` 穿越与符号链接逃逸拦截与库内 `Sandbox` 完全一致（见上表）；
`--help`/`--version` 供人工查看。

## 接入方式（后续）

两条路任选：① sidecar/壳 spawn 上面的 CLI 二进制走 JSON 行协议；
② `src-tauri/Cargo.toml` 加 `memchain-core = { path = "../memchain-core" }`，
壳侧把 Tauri command 转调本 crate。frontend 不动。
