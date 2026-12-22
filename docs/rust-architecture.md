# 忆链 MemChain 架构定版：Rust 为主（≥70%）

定版日期：2026-12-22。Avery 指示：Rust 大占比至少 70%，不用 Electron 为主。
前端 React+TypeScript 只做界面（约 30%），其余全部 Rust。

## 目标架构

```
┌─────────────────────────────────────────────────┐
│ 前端（约 30%）：React + TypeScript + Vite       │
│ Zustand 状态 / Tailwind 样式，只做界面与交互      │
│ 经 Tauri IPC + 本地 HTTP/SSE 调 Rust 后端        │
├─────────────────────────────────────────────────┤
│ Rust（≥70%）                                    │
│ Tauri 2 壳：窗口/红黄绿圆点/边缘缩放/托盘/单实例 │
│ memchain-core：记忆引擎 TAG+RAG+SLC、记错本、    │
│   检索（BM25+向量）、提示词优化、查询理解         │
│ memchain-store：SQLite（rusqlite）会话/节点/账号  │
│ memchain-model：模型调用（reqwest 流式 SSE）、    │
│   embedding、多智能体调度（tokio 并发）          │
│ memchain-host：插件宿主、MCP 客户端、Skill 检测   │
│ memchain-sync：团队局域网同步、热更新、邮箱 SMTP  │
│ 沙箱：文件/执行权限三档（已完成）                 │
└─────────────────────────────────────────────────┘
Node sidecar：迁移完成后删除，不再随软件打包 node.exe。
```

## 现状占比盘点（2026-12-22 实测行数）

| 部分 | 行数 | 说明 |
|---|---|---|
| Rust 壳 src-tauri | 464 | 窗口/启动/看门狗/圆点权限 |
| Rust 核心 memchain-core | 2,053 | 沙箱/执行/SLC 调度，28 项测试 |
| Node sidecar | 2,387 | 记忆/模型/账号/更新/团队/插件全在这 |
| 前端单文件 index.html | 5,897 | 界面+交互，含样式与补丁块 |
| React TS 骨架 app/ | 39 | 迁移起步 |

后端逻辑口径：Rust 2,517 / (2,517+2,387) = **51%**。
含前端口径：Rust 占 23%。离 70% 的差距主要在 sidecar 未迁、前端未组件化瘦身。

## 迁移顺序（每步功能不丢、逐项回归、API 契约不变）

前端与后端之间的本地 HTTP/SSE 接口保持不变，Rust 逐个模块接管
sidecar 的路由，sidecar 同步删对应逻辑，最后整删。用户无感切换。

1. **记忆引擎 → Rust**（memchain-core 新增 retrieval/mistake/prompt 模块）
   BM25+向量融合、查询理解、记错本拦截、SLC 预取/降级、提示词优化。
   验收：难版 100 题 Acc@1 不低于现行、记错本 20/20、SLC 套件全过。
2. **SQLite 存储 → Rust**（rusqlite，bundled）
   会话/消息/节点/账号/提供商/kv，坏库自愈、WAL。数据文件格式兼容现库。
3. **模型调用 + 多智能体 → Rust**（reqwest+rustls，tokio）
   流式 SSE、拉模型列表、embedding、商讨/分方向编排、成本熔断。
4. **账号/邮箱/更新/团队同步 → Rust**
   scrypt、SMTP（lettre）、热更新多镜像+sha 校验+回滚、局域网同步。
5. **插件宿主 + MCP + Skill → Rust**
   MCP 客户端（tokio 子进程 JSON-RPC）、Skill 检测导入；
   DSH 插件为 JS bundle，宿主用 rquickjs 嵌入执行 apply(ctx)，
   沙箱隔离对齐现 vm 方案（逃逸拦截套件复测）。
6. **删 sidecar**：Tauri 壳直接内嵌 Rust 后端（axum 本地服务或
   Tauri command），不再打包 node.exe，安装包更小、启动更快。
7. **前端组件化**（并行）：app/ React+TS+Zustand+Tailwind 逐组件
   替换单文件（左栏→中栏→右栏→设置→控制台→团队/插件），
   圆点/缩放/卡顿修复保留，界面只剩展示与交互。

完成后占比：后端 100% Rust；按职责计 Rust ≥70%、前端约 30%。

## 技术选型（成熟栈）

- 壳：Tauri 2（Rust），无边框窗口+原生边缘缩放，NSIS 安装包
- 异步：tokio；HTTP 服务：axum；HTTP 客户端：reqwest（rustls）
- 存储：rusqlite（bundled SQLite）；序列化：serde/serde_json
- 密码哈希：scrypt；校验：sha2；邮件：lettre
- 前端：React 19 + TypeScript + Vite + Zustand + Tailwind CSS 4
- 更新：现有 GitHub 热更新链保留，执行端迁 Rust

## 不变项

- 红黄绿圆点（黄最小化/绿最大化/红关闭）、边缘缩放、双击标题栏放大
- 卡顿优化（轮询降频、渲染上限）随组件化进一步解决
- 热更新链、调试通道、数据目录与用户数据不迁移不丢失
- 密钥纪律：只存尾号+本地凭据文件，不进仓库
