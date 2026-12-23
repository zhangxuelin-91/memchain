# 忆链 MemChain 架构对照文档

> 日期：2026-12-22。本文是对照与目标架构说明，与既有
> [`rust-architecture.md`](rust-architecture.md)（Rust ≥70% 定版）和
> [`ts-migration.md`](ts-migration.md)（前端 TS 迁移）配套：那两份定方向，
> 本文回答「对照 DSH 与成熟 Tauri 项目，忆链现在差在哪、目标长什么样、
> 语言占比怎么诚实地算、按什么阶段迁」。
>
> 证据口径：忆链现状为 2026-12-22 对本仓库的实测（行数/字节/`git ls-files`）；
> 本机 `/tmp/dsh` 不存在，DSH 部分以公开资料核实并在文末标注来源，
> DSH 处于快速迭代期，包名/API 有版本漂移（见 §1.5），引用时须钉版本复核。

## 0. 结论先行

| 维度 | DSH（DeepSeek Harness） | 成熟 Tauri 项目 | 忆链现状 | 忆链目标 |
|---|---|---|---|---|
| 组织单位 | `packages/*` 多包 monorepo，能力即包 | Cargo workspace 多 crate + 前端工程 | 单文件前端 + 单文件 sidecar + 两个孤立 Rust 工程 | Cargo workspace 多 crate + React/TS 前端工程 |
| 扩展机制 | Cordis：everything is a plugin，`ctx` 服务容器 + `inject` 依赖声明 | Tauri plugin（Rust crate + JS API + capability） | sidecar 内 `vm` 沙箱跑 DSH 插件，宿主逻辑与业务混在一起 | Rust 插件宿主（`memchain-plugin`）兼容 DSH 双面插件清单，内部模块用 crate/trait，不搞全插件化 |
| 前端 | `packages/client/ui-*`，每块 UI 是一个 Cordis 插件，slot 组合 | Vite + React/TS，组件/CSS 模块，`src/` 与 `src-tauri/` 分离 | `frontend/index.html` 单文件 5,897 行，21 个 `<style>`、30 个 `<script>` 补丁块叠加 | `app/` React+TS 组件化（对齐 ui-* 的切分粒度，不必拆成多包），CSS 模块去重 |
| 后端 | Node host 插件树（`packages/host/*` 等） | `src-tauri` 薄壳，业务在 workspace crate | Node sidecar 单文件 2,387 行承载全部业务；Rust 壳 564 行 + `memchain-core` 独立 exe | 业务全 Rust crate，壳只做窗口/托盘/生命周期，删 sidecar 与打包的 `node.exe` |
| 配置 | bundle/profile/cordis.patch.yml 分层 + settings namespace 运行时设置 | `tauri.conf.json` + capabilities ACL | sidecar 内散落 kv/文件，设置页与存储耦合 | 设置按 namespace 注册（借鉴 DSH 语义），存储归 `memchain-storage` |
| 语言占比 | TS 为主（产品定位即插件生态） | Rust 后端 + TS 前端 | GitHub Languages Rust 约 6.8%（本地复算 7.0%） | 后端 100% Rust；GitHub 字节口径冲 70% 的条件与诚实路径见 §5 |

一句话：**借 DSH 的「分包粒度 + 插件契约 + 设置命名空间」，借 Tauri 的
「workspace 多 crate + 薄壳 + Vite 前端」，不借 DSH 的 Node 运行时。**
忆链的差异化是分层记忆引擎（TAG+RAG+SLC），它应该是一个可独立测试的
Rust crate，而不是 sidecar 里的几段函数。

---

## 1. DSH（DeepSeek Harness）开源架构

DSH 是 DeepSeek 开源的智能体框架（命令行 `dsh`），底层组合内核是
Cordis（源自 Koishi 生态的插件元框架，非 DeepSeek 从零自研）。
理解它要分四层看：packages 分层、Cordis 插件模型、bundle/profile 组合、
settings namespace；插件本身是「双面」的（host 半 + browser 半）。

### 1.1 packages 分层

DSH 是多包 monorepo，`packages/` 按「能力在哪一侧运行」分层，包名带
目录组前缀（如 `packages/client/ui-layout` → `@deepseek-ai/dsh-client-ui-layout`）：

- **`packages/host/*`**：只提供 host 侧（Node 进程）能力——agent loop、
  工具注册表、会话、LLM 适配、存储等工程核心。
- **`packages/client/*`**：只提供 client 侧（浏览器）能力，每个包保持
  单侧。内部再分三类：
  - *纯库（plain packages）*：`ui-slots`、`web-react`、`ui-primitives`、
    client modules 加载器等——模块系统自身的地基，静态打进 shell；
  - *静态到达的入口包*：`connection`、`runtime`、`ui-theme`、`i18n`、`hmr`
    ——shell 打包其 `src/client/` 半并注册进插件图；
  - *按需拉取的插件包*：`ui-layout`、`ui-sidebar`、`ui-conversation`、
    `ui-trajectory` 等——双入口，根入口是给 host Loader 治理生命周期的
    空 `apply`，实现在 `src/client/`，以 `./client` 子路径发布。
- **`packages/bundle/*`**：组合包，如 `bundle/base` 的 `cordis.patch.yml`
  是整个产品的地基（LLM 运行时、存储栈等逐条声明）。
- **`packages/settings/*`** 等横切子系统包：如 `settings/settings`
  提供 `ctx.settings` 服务（见 §1.5）。

一条硬纪律：**client 包永不 import host 包的运行时**，只消费浏览器安全的
`/api` 与 `/client` 子路径；插件与插件之间禁止值导入（构建期报错），
协作只能走 Cordis 服务（`ctx.<service>`）或类型导入。这条纪律是
「everything is a plugin」能成立的前提——没有它，插件树会退化成
普通 import 图，热插拔与替换（如第三方插件接管官方条目）就无从谈起。

对忆链的映射：crate 之间同样要单向依赖、禁止跨层直连（见 §4.2 依赖方向），
前端组件之间不互相掏内部状态、只走 store 与 API 客户端。

### 1.2 client ui-* 包：UI 按块切包

浏览器界面由几十个 `ui-*` 模块拼成，每个是一个 Cordis 插件，通过
slot（插槽）声明自己渲染/拥有的区域，框架把 runtime/store/inject 等
份额注入组件 props。代表性包与忆链前端的对应关系：

| DSH ui-* 包 | 职责 | 忆链对应组件（目标，见 §4.3） |
|---|---|---|
| `ui-layout` | `root` AppFrame：侧栏+对话+详情三栏、`shell.overlay`、面板服务 `ctx.layout` | `components/layout/AppFrame`（三栏骨架、圆点/缩放保留） |
| `ui-sidebar` | 导航壳：品牌行、新建会话、会话树浏览区、底部设置入口 | `components/sidebar/`（会话树、团队协作/插件/多智能体入口） |
| `ui-conversation` | 对话骨架、composer/输入坞、详情壳、消息流座位 | `components/conversation/`（消息流、composer、模型座位） |
| `ui-settings`（及 `ui-settings-models`、`ui-settings-plugins` 等子页） | 设置页框架与各设置卡片，插件卡片按 namespace 配对（§1.6） | `components/settings/`（通用/模型/账号/权限/连接器/关于六页） |
| `ui-model-selection` | 模型选择：`/model` 弹窗与 composer 模型座位共用同一 per-session 目录，选模型+推理等级 | `components/conversation/ModelSeat` + 设置→模型页共用同一目录状态 |
| `ui-slots` / `ui-primitives` / `web-react` | 插槽核心（无 React 无 Cordis 的纯库）、基础组件、渲染器接缝 | `components/ui/` 基础组件 + 槽位约定（单工程内即可，不必拆包） |
| `ui-theme` / `i18n` / `connection` / `runtime` | 主题、国际化、连接控制、客户端运行时服务 | `lib/` 下 theme、api 客户端、状态层 |

要点不在包的数量，而在**切分粒度**：布局、侧栏、对话、设置、模型选择
各自独立成块，块与块之间只有声明式契约（slot 名、服务键、namespace）。
忆链单文件里这五块是 30 个 script 块互相摸全局变量——这正是要拆的。

### 1.3 Cordis：everything is a plugin

Cordis 的核心概念只有几个，但组合起来很彻底：

- **插件**：一个接收 `ctx` 的函数（`apply(ctx, config)`），或对象
  `{ name, inject, apply }`，或提供服务的 class。三种形状等价。
- **Context（`ctx`）即服务容器**：插件把能力注册到 `ctx.<key>`
  （如 `ctx.llm`、`ctx.tools`、`ctx.sessions`、`ctx.settings`），
  消费方按 key 取用，不 import 实现。
- **`inject` 声明依赖**：插件声明需要哪些服务，框架等服务齐备才调用
  `apply`；服务消失时消费方自动卸载、回来时重载。加载顺序由依赖决定，
  不靠文件顺序或 bootstrap 脚本手排。
- **注册即 effect，可逆**：一切注册（事件监听、工具、设置命名空间…）
  都挂在插件的 fiber 上，卸载时逆序自动清理。fiber 状态机
  PENDING → LOADING → ACTIVE → UNLOADING → DISPOSED。
- **无特权核心**：模型适配、工具注册表、会话日志、agent loop 本身
  都是普通插件，可被 patch 禁用/替换——第三方插件接管官方
  `llm-pi-ai`、`ui-model-selection` 等条目靠的就是这条。

对忆链的取舍：**插件契约层照单全收**（忆链要兼容 DSH 插件生态，
`apply(ctx)`、服务键、effect 清理语义必须对齐）；**内部架构不照搬
全插件化**——记忆引擎、存储、模型调用是忆链自己的确定性模块，
用 Rust crate + trait 表达依赖即可，把它们做成运行时可插拔插件只会
增加故障面。DSH 全插件化是为「生态可替换」付的税，忆链只在
插件宿主边界上付这份税。

### 1.4 bundle / profile：组合与分发

- **bundle（组合包）**：带配置层的 npm/Git 包，在 `package.json` 里声明
  `dsh.bundle`，贡献插件行与配置覆盖层（包内 `cordis.patch.yml`）。
- **profile（配置档案）**：`$DSH_HOME/profiles/<name>/` 下可启动的组合，
  其 `package.json` 声明 `dsh.profile` 与有序 `bundles` 列表
  （如官方 `web`、`headless` 模板都含 `@deepseek-ai/dsh-base`）；
  `dsh plugin --profile <name> add <pkg>` 把包装进 profile 并自动
  调和进 bundles 列表。
- **patch 分层**（同 id 条目后层整行替换前层），由低到高：
  1. bundles 层（按 `dsh.profile.bundles` 顺序，base 在先）；
  2. profile 自身的 `cordis.patch.yml`；
  3. 全局 `$DSH_HOME/cordis.patch.yml`（多 profile 共享）；
  4. 单次启动 `--patch <file>`（按参数顺序）。
- **三种「配置」不要混**：组合配置（bundle/patch/profile，决定进程里
  有哪些插件）、运行时设置（settings，§1.5，用户在 UI 里改的）、
  agent preset（单个会话的 agent 由哪些插件组成）。

对忆链的映射：插件安装/启停/作用域（对话级 MCP/Skill 作用域）应落在
`memchain-plugin` 的清单与组合层，而不是散落在 sidecar 路由里；
「官方条目可被禁用替换」对应忆链插件页的启停与冲突时**响亮失败**
（见 §1.5 重复注册）而非静默覆盖。

### 1.5 settings namespace：运行时用户设置

- `ctx.settings` 是运行时用户配置服务：UI 里改的值存进
  `$DSH_HOME/settings.yaml`（默认文件 provider `dsh-settings-file`
  热发布外部编辑），`settings/document-updated` 事件保持 UI 与插件同步。
  它与 patch 静态层是两个互补的配置接缝：patch 是部署者的，settings 是用户的。
- 每个插件注册一个 **namespace**（小写连字符标识）+ schemastery schema：
  `ctx.settings.register(ns, schema, { base, applies })` 返回 owner scope
  （`get`/`watch`/`update`/`replace`）。解析顺序：
  schema 默认值 → 组合 base → 用户层。
- 注册是 fiber 上的 effect：插件卸载，namespace 与观察者一并移除；
  **重复 namespace 注册响亮失败**，schema 拒绝已存段也失败——不静默吞。
- 内置 namespace 例：`agent-default-model`（部署默认写在插件 config 作
  base，用户选择覆盖其上，下一次读取生效）。
- **版本漂移警告**：公开资料显示 `settingsNamespace()` /
  `installSettingsSection()` 等 helper 已在某次重构中从
  `@deepseek-ai/dsh-settings` 导出面移除，迁移路径是直接用
  `ctx.settings.register(...)`；不同时期的教程写法不一致。
  忆链插件宿主必须钉 DSH 版本并以该版本的类型导出为准，
  不能照抄任意一篇教程。

对忆链的映射：设置六页（通用/模型/账号/权限/连接器/关于）与插件设置卡
都应走 namespace 注册表——schema 定默认值与校验，UI 由描述符渲染或
按 namespace 配对卡片；密钥类字段只存尾号展示、真值进本地凭据文件，
不进设置文档、不进仓库（既有纪律不变）。

### 1.6 双面插件：一个包，host 半 + browser 半

DSH 插件（尤其带 UI 的）是双面的，两半在同一包内、两个入口：

- **host 半**（`src/`，根入口）：在 Node 进程里 `apply(ctx)`，
  注册服务、工具、settings namespace；
- **browser 半**（`src/client/`，`./client` 子路径导出，
  `package.json` 声明 `dsh.client`）：在浏览器 Cordis 树里 `apply`，
  把组件注册进 slot。
- 两半靠**同一个 namespace 常量**配对：host 注册 namespace，
  browser 把设置卡注册进 `settings.plugin.item` slot 且 `key` 等于该
  namespace，设置页自动把卡片与它编辑的段配上——改名打错字卡片就消失，
  所以 namespace 必须是两半共引的常量。
- `ui-model-selection` 是典型：browser 半提供 `/model` 弹窗与 composer
  座位两个入口，共用 host 侧目录服务的状态，经 RPC
  （`session.models` / `session.selectModel`）提交选择，
  host 快照为单一事实源。

对忆链的映射：`memchain-plugin` 宿主必须同时懂两半——host 半在
Rust 嵌入的 JS 运行时里执行 `apply(ctx)` 并把服务键桥接到 Rust 能力；
browser 半的 bundle 由前端按 slot 契约加载（设置卡、座位）。
只实现一半，插件要么没 UI 要么没能力，这是兼容层最容易做假的地方，
验收时须以一个真实双面插件（如带设置卡的插件）端到端验证。

### 1.7 DSH 借鉴清单（收束）

| 借 | 不借 / 改造 |
|---|---|
| packages 分层与单向依赖纪律 | Node 运行时与 TS 全栈（忆链后端 Rust） |
| ui-* 切分粒度与 slot 契约思想 | 几十个前端包的 monorepo 运维（忆链单前端工程内分目录即可） |
| Cordis 插件契约：`apply(ctx)`/`inject`/effect/响亮失败 | 内部模块全插件化（crate+trait 足够） |
| bundle/profile/patch 分层语义 | profile 目录布局原样照搬（忆链是桌面软件，数据目录自有约定） |
| settings namespace + schema + 分层解析 | 教程级 API 写法（钉版本、以类型导出为准） |
| 双面插件清单（`dsh.bundle`/`dsh.client`） | — |

---

## 2. 成熟 Tauri 项目结构

Tauri 2 的标准工程是「两个子工程并排」：前端是普通 Vite 工程
（可独立部署为网页），后端是普通 Cargo 工程，`tauri.conf.json` 缝合两者；
`tauri dev` 同时拉起 Vite dev server 与窗口，构建时前端产物进
`frontendDist`。生产级项目在此之上把 Rust 侧长成 workspace：

```
my-app/
├── package.json / vite.config.ts / tsconfig.json   # 前端工程根
├── index.html                                      # Vite 入口（挂载点）
├── src/                                            # React+TS：main.tsx、App.tsx、components/、lib/、styles/
├── src-tauri/                                      # Tauri 壳 crate
│   ├── Cargo.toml            # tauri 2 + 插件 crate 依赖
│   ├── tauri.conf.json       # 窗口/打包/更新配置
│   ├── build.rs              # tauri-build
│   ├── capabilities/         # Tauri 2 ACL：按窗口授予的权限集
│   ├── icons/
│   └── src/
│       ├── main.rs           # 薄入口：调 lib::run()
│       └── lib.rs            # 壳逻辑：窗口、托盘、命令注册、插件挂载
├── crates/                   # workspace 业务 crate（成熟项目的做法）
│   ├── <domain-a>/           # 纯逻辑，可独立 cargo test，不依赖 Tauri
│   └── <domain-b>/
└── Cargo.toml                # workspace 根：members + 共享依赖版本
```

成熟项目的几条共识：

1. **`src-tauri` 是薄壳**：只做窗口/托盘/单实例/命令转发/插件挂载，
   业务逻辑在 workspace crate 里——这样业务可脱离 GUI 独立测试、
   独立复用（CLI、测试 harness），壳的改动面也小。
2. **`main.rs`/`lib.rs` 分离**：`main.rs` 只是垫片，`lib.rs::run()`
   是真入口（移动端入口点也挂这里），桌面-only 也建议照做。
3. **边界只有一条**：前端 `invoke()` ↔ Rust `#[tauri::command]`
   （或本地 HTTP/SSE 服务）。前端不 import Rust，Rust 不 import npm；
   两套依赖图（package.json / Cargo.toml）独立演进。
4. **capabilities 最小授权**：Tauri 2 用 capabilities JSON 按窗口授予
   插件权限，替代 1.x 的 allowlist；只装用到的插件 crate，
   包体不为没用到的能力买单。
5. **workspace 共享版本**：根 `Cargo.toml` 用 `[workspace.dependencies]`
   统一依赖版本，`Cargo.lock` 入仓保证可复现构建，`target/` 不入仓。
6. **前端就是普通 Vite 工程**：组件/CSS 模块/状态库自由选，
   Tauri 不强加结构；`beforeDevCommand`/`beforeBuildCommand`
   把前后端构建串起来。

忆链与之的差距不在「没用 Tauri」（壳已是 Tauri 2），而在：
壳与业务之间还隔着一个 Node sidecar 进程，`memchain-core` 是
独立 exe 以 resource 形式打包、靠进程调用，而不是 workspace crate
被壳直接依赖；前端还不是 Vite 工程的产物（`app/` 骨架已起，
`frontendDist` 仍指向单文件目录）。

---

## 3. 忆链现状问题（2026-12-22 实测）

### 3.1 规模与形态

| 部分 | 实测 | 形态问题 |
|---|---|---|
| `frontend/index.html` | 5,897 行 / 396,880 B；21 个 `<style>`、30 个 `<script>` | 版本补丁块叠加：样式重复定义靠顺序覆盖，脚本靠全局变量耦合；改一处要全文件排查，卡顿与「改了没效果」多源于此 |
| `sidecar/server.mjs` | 2,387 行 / 134,828 B，单文件 | 记忆/模型/账号/邮箱/更新/团队/插件/MCP/Skill/文件/执行全部挤在一个 `createServer` 路由表里；无模块边界，任何改动全量回归 |
| `src-tauri/src/main.rs` | 564 行 / 21,523 B | 壳兼做启动编排：拉起 sidecar、看门狗、健康等待、窗口控制——壳不薄，且与 sidecar 生命周期强耦合（白屏事故即源于此链） |
| `memchain-core/src/*.rs` | 5 文件共 2,053 行 / 75,155 B（sandbox/exec/slc/error/lib）+ `main.rs` 735 行 | 逻辑本身是好的（零依赖、28 项测试），但以独立 exe 打包、进程间调用，未被壳以 crate 依赖；且只覆盖沙箱/执行/SLC 调度，记忆引擎本体不在 Rust |
| `app/`（React+TS 骨架） | `main.tsx` 6 行 + TrafficLights/api/types/window 共约 2.7 KB | 迁移起步，尚未承载任何真实界面；`frontendDist` 仍指向 `../frontend` |
| `tests/*.mjs` | 26 个文件约 204 KB（JS） | 测试全在 JS 侧：后端迁 Rust 后若测试不迁，JS 字节占比被测试拖住（见 §5） |
| `dist-starter/` | 入仓副本含 `frontend/index.html` + `sidecar/server.mjs` 的完整拷贝，合计约 532 KB | 与源文件双份入仓：改源忘改副本即不一致，且双份计入语言统计（§5） |
| `update/package-*.json` | 18 个热更新包共约 11.7 MB 入仓 | JSON 属 data 类不计语言占比，但仓库体积与克隆成本实打实；长期应迁 Release 资产 |

### 3.2 结构性问题

1. **业务重心在最难测的一层**：记忆检索、记错本、SLC 预取、模型流式、
   多智能体编排都在 sidecar 单文件里，只能靠整机联调与 JS 脚本测；
   Rust 侧反而只有沙箱与调度。效率/速度/长上下文不卡顿的目标，
   恰恰需要记忆引擎是可独立 bench 的 crate。
2. **进程拓扑过重**：壳 → node.exe sidecar → memchain-core.exe，
   三个进程、两段 IPC、打包带 node 运行时；启动健康等待、端口
   （17890）、看门狗、失败兜底全是为这条链付的税。
3. **前端无组件边界**：布局/侧栏/对话/设置/模型选择（对照 §1.2 的
   五块）在单文件里互相摸 DOM 与全局状态；样式 21 块叠加使
   「哪条规则生效」靠顺序猜。
4. **配置无命名空间**：设置散落在 kv 与各路由里，没有 schema、
   没有默认值层与用户层分离，插件设置卡无处配对。
5. **插件宿主与业务同文件**：DSH 插件的 `vm` 沙箱、MCP 客户端、
   Skill 检测与账号/更新路由同处一文件，逃逸拦截、作用域等
   安全边界难以单独审计与复测。
6. **语言占比被形态拖累**：Rust 6.8% 不是「Rust 写得少」一句话——
   是 HTML 内嵌全部 CSS/JS、sidecar 与测试全 JS、且源文件双份入仓
   三件事叠加（量化见 §5）。

### 3.3 现行 API 面（迁移时必须保的契约）

sidecar 在 `127.0.0.1:17890`（`MEMCHAIN_PORT` 可改）提供本地 HTTP API，
前端与之耦合的路由按域分组如下（实测自 `server.mjs` 路由表）：

- 健康/状态：`/api/health`、`/api/state`（GET/PUT）
- 账号/邮箱：`/api/auth/send-code|verify-code|register|login`、
  `/api/mail/config|test`
- 会话：`/api/sessions`（GET/POST）
- 记忆：`/api/memory/nodes|extract|semantic-edit|mistakes|search|slc|slc/rebalance`、
  `/api/prompt/optimize`
- 模型/对话：`/api/providers`、`/api/models/fetch`、`/api/chat`（流式）、`/api/multi`
- 插件/Skill/MCP：`/api/plugins`、`/api/plugins/load`、
  `/api/skills/detect|import`、`/api/mcp/servers|test`
- 共享/团队：`/api/share/groups|organize`、
  `/api/team/create|join|push|pull|sync-from`
- 文件/执行/权限：`/api/files/list|read|write`、`/api/exec`、`/api/perm`
- 更新：`/api/update/check|apply|rollback|status|channel`

---

## 4. 目标架构

### 4.1 总图

```
┌──────────────────────────────────────────────────────────────────┐
│ 前端 app/（React + TypeScript + Vite，只做界面与交互）            │
│  layout/ sidebar/ conversation/ settings/ console/ team/ plugin/ │
│  lib/api.ts（唯一 API 客户端）· lib/store（状态）· styles/*.css   │
└──────────────────────────┬───────────────────────────────────────┘
              本地 HTTP/SSE 127.0.0.1:17890（契约不变，§4.4）
              + Tauri IPC（窗口控制/圆点/缩放等壳能力）
┌──────────────────────────▼───────────────────────────────────────┐
│ Tauri 2 薄壳 src-tauri/（窗口/托盘/单实例/生命周期/命令转发）     │
│  内嵌启动 Rust 后端服务，不再拉起 node.exe、不再有 sidecar 进程   │
├──────────────────────────────────────────────────────────────────┤
│ Rust workspace（crates/）                                        │
│  memchain-memory   记忆引擎 TAG+RAG+SLC、检索、记错本、提示词优化 │
│  memchain-storage  SQLite：会话/节点/账号/提供商/kv、设置文档     │
│  memchain-model    模型调用（流式 SSE）、embedding、拉模型列表    │
│  memchain-agent    多智能体编排、会话推进、工具执行调度           │
│  memchain-plugin   DSH 双面插件宿主、MCP 客户端、Skill 检测/导入  │
│  memchain-update   热更新检查/多镜像下载/校验/回滚、渠道          │
│  memchain-team     局域网团队同步、共享组规整                     │
│  memchain-core     类型/错误、权限沙箱三档、文件/命令执行、SLC 基础│
└──────────────────────────────────────────────────────────────────┘
Node sidecar：迁移完成后整删；安装包不再含 node.exe 与 core 独立 exe。
```

与 `rust-architecture.md` 命名对照：其 `memchain-store`→`memchain-storage`、
`memchain-host`→`memchain-plugin`、`memchain-sync` 拆为
`memchain-update` + `memchain-team`；其余一致，本文命名为准。

### 4.2 Rust workspace：crate 职责与依赖方向

```
Cargo.toml                  # [workspace] members + [workspace.dependencies]
crates/
├── memchain-core/          # 无业务依赖的地基：共享类型、错误、沙箱、执行
├── memchain-storage/       # 依赖 core
├── memchain-memory/        # 依赖 core + storage
├── memchain-model/         # 依赖 core（+ storage 读提供商配置）
├── memchain-agent/         # 依赖 memory + model + storage + core
├── memchain-plugin/        # 依赖 core + storage；JS 运行时嵌入在此
├── memchain-update/        # 依赖 core
└── memchain-team/          # 依赖 storage + core
src-tauri/                  # 依赖全部 crate，组装服务与窗口；业务 crate 不依赖 tauri
app/                        # 前端工程（Vite），产物 frontend-dist/
```

| crate | 职责 | 关键选型（沿用定版） | 独立验收方式 |
|---|---|---|---|
| `memchain-core` | 共享类型/错误、文件与命令执行、权限三档沙箱（仅查看/工作区修改/完全权限）、SLC 调度纯逻辑 | 纯 std 起步，现零依赖纪律保留在核心逻辑层 | 现有 28 项测试全过；沙箱逃逸套件 |
| `memchain-storage` | SQLite 落盘：会话/消息/记忆节点/账号/提供商/kv/设置文档；WAL、坏库自愈；数据文件兼容现库 | rusqlite（bundled） | 旧库打开/迁移测试、并发读写、坏库恢复 |
| `memchain-memory` | TAG+RAG+SLC 三层记忆：抽取、BM25+向量融合检索、查询理解、记错本拦截、SLC 预取/降级、提示词优化、语义编辑 | 纯 Rust 检索；embedding 经 model crate | 难版 100 题 Acc@1/Recall@5 不低于现行、记错本套件、SLC 套件、bench |
| `memchain-model` | 提供商配置、拉模型列表、流式对话（SSE 转发）、embedding、多厂商适配 | reqwest + rustls、tokio | mock 上游流式/断流/重试测试；真厂商以用户密钥实测 |
| `memchain-agent` | 会话推进、多智能体（主+两副）商讨/分方向编排、成本熔断、工具调用调度（经 core 沙箱执行） | tokio 并发 | 编排状态机测试、熔断与超时测试 |
| `memchain-plugin` | DSH 双面插件宿主：清单解析（`dsh.bundle`/`dsh.client`）、host 半 `apply(ctx)` 执行与服务桥、browser 半 bundle 供给、settings namespace 注册表、MCP 客户端（子进程 JSON-RPC）、Skill 检测/导入/作用域 | 嵌入式 JS 运行时（如 rquickjs）执行插件 host 半，沙箱隔离对齐现 `vm` 方案 | 真实双面插件端到端（设置卡配对）、逃逸拦截复测、重复 namespace 响亮失败 |
| `memchain-update` | 热更新：manifest 检查、多镜像兜底、sha 校验、应用/回滚、调试/正式渠道 | reqwest + sha2 | 镜像全挂/校验失败/回滚演练 |
| `memchain-team` | 局域网团队同步（create/join/push/pull）、共享组组织规整 | tokio + storage | 双实例同步与冲突测试 |
| `src-tauri`（壳） | 无边框窗口、红黄绿圆点、边缘缩放、托盘、单实例、启动页、内嵌后端服务启停、Tauri command（窗口类） | Tauri 2 + capabilities 最小授权 | 装机启动/白屏回归、圆点与缩放实测 |

依赖纪律（对照 §1.1）：依赖单向向下，`core` 不依赖任何业务 crate，
业务 crate 不依赖 `tauri`；跨 crate 只走公开 trait/类型，
不掏对方内部模块。账号/邮箱（scrypt、SMTP lettre）归
`memchain-storage`（账号数据）+ `memchain-agent` 侧服务组装，
或在组装层（壳内嵌服务）实现路由时调用——不为它单开 crate，
避免 crate 爆炸；若后续膨胀再拆。

### 4.3 前端：React+TS 组件与 CSS 模块

对照 §1.2 的 ui-* 粒度，在单工程内分目录（不拆多包）：

```
app/
├── index.html / vite.config.ts / tsconfig.json
└── src/
    ├── main.tsx
    ├── components/
    │   ├── layout/        # AppFrame 三栏、圆点、缩放手柄（ui-layout 对应）
    │   ├── sidebar/       # 会话树、团队协作/插件/多智能体入口（ui-sidebar）
    │   ├── conversation/  # 消息流、composer、模型座位（ui-conversation + ui-model-selection）
    │   ├── settings/      # 六页 + 插件设置卡容器（ui-settings）
    │   ├── console/       # 链式控制台（Cairn 全屏）
    │   ├── team/ plugin/  # 团队、插件页
    │   └── ui/            # 基础组件（ui-primitives 对应）
    ├── lib/
    │   ├── api.ts         # 唯一 API 客户端（契约类型与 §4.4 对齐）
    │   ├── store.ts       # 状态层（会话/记忆/设置镜像）
    │   └── window.ts      # Tauri 窗口控制
    └── styles/            # 21 个 style 块合并去重后的 CSS 模块
```

纪律：组件只做展示与交互——检索、规整、编排等逻辑一律在 Rust，
前端不复制一份业务规则（这是 §5 占比能成立的真实前提，也是卡顿治理）；
组件间不摸彼此 DOM，共享状态走 store；插件 browser 半经 slot 契约
挂载进 settings/conversation 等容器，不直接改宿主组件。

### 4.4 API 契约不变

迁移期间与完成后，**本地 HTTP/SSE 契约保持不变**：

- 地址与端口不变：`127.0.0.1:17890`（`MEMCHAIN_PORT` 覆盖保留），
  手机预览等既有接入方式不受影响；
- §3.3 全部路由的方法、路径、请求/响应字段、错误形状不变，
  `/api/chat` 流式事件格式不变；
- Rust 逐域接管路由时，sidecar 同步删除对应逻辑——同一路由
  任一时刻只有一个实现，不双写；
- 契约以金标测试冻结：迁移前录制各路由的请求/响应样本，
  每域切换后跑同一套契约测试，差异即失败；
- 前端只认 `lib/api.ts` 一个客户端，契约类型集中一处，
  后端换实现前端零改动。

是否最终把本地 HTTP 换成纯 Tauri command，是迁移完成后的独立决策，
不在本轮范围内——先保契约、换实现。

---

## 5. 语言占比：口径与达 70% 的诚实路径

### 5.1 口径（GitHub Languages / Linguist）

- 百分比按**字节**算，不是行数、不是文件数；先排除二进制、vendored、
  generated、documentation，以及 data（如 JSON、YAML、TOML）与
  prose（如 Markdown）类语言，再对剩余文件逐个定语言。
- **HTML 内嵌的 CSS/JS 全计 HTML**：单文件 `index.html` 的 397 KB
  无论里面多少是样式与脚本，在统计上都是 HTML。拆成 `.tsx`/`.css`
  后分别计 TypeScript/TSX 与 CSS——拆分本身不减少字节，
  减少字节靠去重补丁块与逻辑下沉 Rust。
- `.mjs` 计 JavaScript，`.rs` 计 Rust，`.tsx` 计 TSX；
  `update/package-*.json`（11.7 MB）与 README 等不进分母，
  它们影响仓库体积，不影响占比。
- `.gitattributes` 的 `linguist-vendored` / `linguist-generated` /
  `linguist-language` 能改统计，但只应用于**名副其实**的情形
  （真生成的产物、真第三方的 vendored 代码）。给自研代码改标签、
  把自研测试标 vendored、灌注释/空行凑字节，都属注水，本文路径
  一概不用；占比靠真实迁移达成，达不到就如实报告实际值。

### 5.2 现状复算（2026-12-22，`git ls-files` 字节）

| 语言 | 字节 | 占比（本地复算） | 构成 |
|---|---:|---:|---|
| HTML | 798,873 | 58.1% | `frontend/index.html` 396,880 + `dist-starter` 副本 396,880 + loading/app 入口 |
| JavaScript | 475,654 | 34.6% | sidecar 134,828 + `dist-starter` 副本 134,828 + tests 约 203,734 + scripts |
| Rust | 96,717 | **7.0%** | `memchain-core` 75,155 + 壳 21,523（余为 build.rs 等） |
| TypeScript/TSX | 2,704 | 0.2% | `app/` 骨架 |
| 合计（计入分母） | 1,373,948 | 100% | 与 GitHub 显示的 Rust 约 6.8% 基本吻合（差为 Linguist 细节判定） |

三个拖累一目了然：HTML 内嵌全前端、JS 承载全部后端与测试、
**源文件双份入仓**（`dist-starter` 副本约 532 KB 占分母 39%）。

### 5.3 迁移后的预估（情景表，假设明示）

假设：sidecar 135 KB JS 迁 Rust 后约 170 KB（类型与错误处理使
Rust 同逻辑通常为 JS 的 1.2–1.6 倍，取中低）；前端组件化后
TSX+CSS 约 280 KB（21/30 补丁块去重有收益，React 写法有成本，
不假设魔法瘦身）；测试迁 Rust 后约 180 KB、残留 JS e2e 约 40 KB。

| 阶段 | Rust | 非 Rust（计入分母） | Rust 占比 | 说明 |
|---|---:|---:|---:|---|
| 现状 | 97 KB | 1,277 KB | 7.0% | §5.2 实测 |
| ① 去重：`dist-starter` 副本改构建时生成、不入仓 | 97 KB | 745 KB | 11.5% | 零新代码，纯去双份；副本本就不该是第二份源 |
| ② sidecar 全迁 Rust 并删除 | 267 KB | 611 KB | 30.4% | 记忆引擎/存储/模型/agent/plugin/update/team 落 crate |
| ③ 前端组件化（HTML→TSX/CSS） | 267 KB | 489 KB | 35.3% | 单文件删除；占比升幅小，因为字节只是换了语言名 |
| ④ 测试主体迁 Rust（cargo test） | 447 KB | 320 KB | 58.3% | JS 只留少量 e2e/脚本 |
| ⑤ 前端真瘦身至约 200 KB（逻辑全下沉、样式去重到底） | 447 KB | 240 KB | 65.1% | 仍差一口气 |

**诚实结论**：把现有代码等量翻译一遍，GitHub 字节口径到不了 70%，
落点约 58–65%。70% 的数学条件是 `Rust ≥ 2.33 × 非 Rust`：

| 非 Rust 字节 | 达 70% 需 Rust 至少 |
|---:|---:|
| 320 KB（③④后现状外推） | 747 KB |
| 270 KB | 630 KB |
| 240 KB（前端 200 + 残留 40） | 560 KB |

达标的真实路径只有两条腿一起走，且都不是注水：

1. **非 Rust 压到 ≤270 KB**：前端只剩展示与交互（预算：TSX ≤170 KB、
   CSS ≤60 KB、lib ≤20 KB，合计 ≤240 KB 上限）、残留 JS ≤30 KB。
   前提是 §4.3 纪律——业务规则不许在前端复制一份。
2. **Rust 真实长到 ≥630 KB**：不是把 135 KB sidecar 翻译完就停，
   而是各 crate 按完整职责落地并带测试。规划预算（实现+crate 内测试）：
   memory 90、storage 60、model 70、agent 60、plugin 80、update 40、
   team 40、core 85、壳 30、跨 crate 集成测试 75，合计约 630 KB。
   这是**预算不是保证**：哪个 crate 实际更小，就如实记更小，
   不许用注释/死代码补齐。

按预算落点：Rust 约 630–655 KB、非 Rust 约 270 KB，占比约 70–71%。
若前端最终停在 320 KB 或 Rust 只长到 550 KB，实际占比就是
63–67%——届时报告实际值并说明差在哪，不改标签、不凑数。
另注意两个口径别混：**后端职责口径**在 ② 完成后即 100% Rust
（`rust-architecture.md` 的 ≥70% 指职责分配）；**GitHub 字节口径**
是本节的账，两者都报、各报各的。

每阶段验收时用同一脚本复算（`git ls-files` 字节按扩展名分组，
或 GitHub Languages API），与本表对照，偏差写进阶段报告。

---

## 6. 迁移阶段与验收

总原则：契约先冻结、逐域切换、单实现、每阶段可回滚
（旧实现保留至该域验收通过，切换靠路由归属而非双写）；
前端组件化与后端迁移并行但互不阻塞；用户数据目录与格式不迁移不丢失。

| 阶段 | 内容 | 验收（全过才进下一阶段） | 回滚 |
|---|---|---|---|
| 0. 冻结与去重 | 录制 §3.3 全部路由契约金标；`dist-starter` 改构建生成、副本出仓；workspace 根 `Cargo.toml` 立起，`memchain-core` 进 workspace 被壳以 path 依赖 | 契约测试套件可跑；仓库无双份源；`cargo test --workspace` 过；占比复算 ≈11.5% | 副本可由构建脚本再生 |
| 1. 存储 + 记忆引擎 | `memchain-storage`（rusqlite，兼容现库）+ `memchain-memory`（检索/记错本/SLC/提示词优化）接管 `/api/memory/*`、`/api/sessions`、`/api/state`、`/api/share/*` | 契约金标全过；难版 100 题 Acc@1/Recall@5 不低于现行、记错本与 SLC 套件全过；旧库直开无损；bench 不劣于 sidecar | 路由切回 sidecar 实现 |
| 2. 模型 + agent | `memchain-model` + `memchain-agent` 接管 `/api/providers`、`/api/models/fetch`、`/api/chat`、`/api/multi`、`/api/prompt/optimize` | 流式事件与金标一致；mock 上游断流/重试过；多智能体编排与熔断测试过；真厂商以用户密钥实测一轮 | 同上 |
| 3. 账号/邮箱/更新/团队 | 账号与 SMTP、`/api/auth/*`、`/api/mail/*`；`memchain-update` 接管 `/api/update/*`；`memchain-team` 接管 `/api/team/*` | 注册/登录/验证码真发信实测；更新多镜像/校验失败/回滚演练过；双实例团队同步过 | 同上 |
| 4. 插件宿主 | `memchain-plugin` 接管 `/api/plugins*`、`/api/skills/*`、`/api/mcp/*`；settings namespace 注册表落地，设置读写改走注册表 | 真实双面 DSH 插件端到端（host 能力 + 设置卡按 namespace 配对）；逃逸拦截套件复测过；重复 namespace 响亮失败；MCP/Skill 作用域与现行一致 | 同上 |
| 5. 删 sidecar | 文件/执行/权限路由（`/api/files/*`、`/api/exec`、`/api/perm`）归 core+组装层；壳内嵌后端服务；删 `sidecar/`、打包去 `node.exe` 与 core 独立 exe | 全路由契约金标过；装机启动无白屏、失败有窗内报错与日志；安装包体积与启动时间实测记录；占比复算 ≈30%（前端未迁完时） | 保留上一版安装包 |
| 6. 前端组件化 | `app/` 按 §4.3 逐块替换：layout→sidebar→conversation→settings→console→team/plugin；21 style 块合并为 CSS 模块；`frontendDist` 切 `frontend-dist`，热更新包改多文件 | 每块与单文件版逐项对照（桌面/手机、昼/夜）；圆点/缩放/卡顿修复不回退；单文件删除后全功能点检无死控件；占比复算对照 §5.3 ③ | 单文件版保留一版兜底，切换可逆 |
| 7. 测试迁移与收官 | JS 测试主体迁 cargo test（crate 内 + 集成），JS 只留 e2e；`update/package-*.json` 评估迁 Release 资产 | `cargo test --workspace` 覆盖原 JS 套件等价断言；占比终算并如实报告（对照 §5.3 ④⑤ 与 70% 条件）；文档与 README 同步 | — |

阶段顺序说明：先存储与记忆（差异化本体、收益最大、契约面清晰），
插件宿主放后面（兼容面最宽、最需要钉 DSH 版本），删 sidecar 必须等
全部路由有 Rust 归属；前端组件化可从阶段 1 起并行推进，
但单文件删除（阶段 6 收尾）不早于其全部块验收。

---

## 7. 来源

忆链现状：本仓库实测（2026-12-22，行数/字节/`git ls-files`），
及既有 [`rust-architecture.md`](rust-architecture.md)、
[`ts-migration.md`](ts-migration.md)。

DSH / Cordis（本机 `/tmp/dsh` 不存在，以下为公开资料，2026-12-22 检索；
DSH 迭代快，包名与 API 以钉定版本的类型导出为准）：

- DSH client 插件加载模型（plain/plugin 包、ui-* 清单、`dsh.client` 声明）：
  <https://git.rsrun.org/mat-mgm/deepseek-harness/src/commit/6ff2c536612b11c493ca5d0761024d522a242314/.agents/notes/implemented/architecture/2026-07-23-client-plugin-loading-model.md>
- DSH GUI 分层（`packages/host/*` vs `packages/client/*`、双入口、依赖纪律）：
  <https://git.rsrun.org/mat-mgm/deepseek-harness/src/commit/d4ccfbd80ff7e19279c9851bd8c1ed16816aac30/.agents/notes/implemented/architecture/2026-07-19-gui-layering-and-rpc-protocol.md>
- DSH ui-* 模块清单与 slot 模式（ui-layout/ui-sidebar/ui-conversation 等）：
  <https://dsh-in-depth.com/frontend/ui-modules>
- `ui-model-selection` 双入口与目录服务：
  <https://socket.dev/npm/package/@deepseek-ai/dsh-client-ui-model-selection>
- settings namespace 语义与解析分层：
  <https://deepseekdocs.com/en/docs/user-guide/settings>、
  <https://github.com/supersyh-sss/deepseek-harness/blob/HEAD/docs/subsystems/settings.md>
- settings API 版本漂移（helper 移除、`ctx.settings.register` 迁移）：
  <https://github.com/deepseek-ai/deepseek-harness/discussions/5599>
- 双面插件与设置卡 namespace 配对：
  <https://dsh-plugin.org/tutorials/develop-plugin-ui>
- bundle/profile/patch 分层：
  <https://juejin.cn/post/7719335441975705640>、
  <https://blog.csdn.net/chuhx/article/details/172664728>
- Cordis 核心概念（ctx/inject/effect/fiber、everything is a plugin）：
  <https://dshx.dev/en/docs/introduction/cordis-core>、
  <https://findharness.com/blog/cordis-framework-explained>

Tauri 项目结构：

- Tauri 2 工程布局（src/ + src-tauri/、lib.rs/main.rs、capabilities）：
  <https://www.codegiz.com/blog/hzt754lj/>、
  <https://techxcelerate.ntxm.org/docs/tauri/project-structure/overall-layout/typical-directory-tree/>

GitHub Languages 口径：

- Linguist（按字节、排除 vendored/generated/documentation/data/prose、
  `.gitattributes` 覆盖规则）：<https://github.com/octocat/linguist>

## 2026-12-23 定版：先定架构，再选语言（主 Rust，JS 清零）

对照 GitHub 成熟 Tauri+Rust+React TS Agent 项目（2026-12-23 查）：
- Omni（Rust+Tauri v2+React）：crates 分层 omni-core/llm/guardian/extensions，
  依赖单向向下，src-tauri 只桥接，React 19+TS+Vite+Zustand。
  https://github.com/Omni-App-AI/Omni
- Local AI Studio：Cargo workspace 专注 crate + 薄 Tauri 壳，
  「All logic lives in Rust crates; the UI only renders」。
- Virlen：agent loop 在零 tauri 依赖的 Rust core，GUI/CLI 双薄壳，
  SQLite 单写者，OS 级沙箱。
  https://github.com/WeiChens/virlen-app
- goose（Block/AAIF）：Rust workspace 多 crate（core/cli/server/mcp/sdk），
  MCP 为扩展总线，TS 只做桌面 UI。
- AI00-X：Tauri 2 + crates/core + ai-adapters + transport + React 前端。
  https://github.com/cgisky1980/AI00-X

忆链定版（与上同构，后发优势在记忆层）：
```
React 19 + TypeScript + Vite + Zustand（只渲染/交互，CSS 模块）
        │ Tauri IPC / 本地 HTTP（过渡期）
src-tauri 薄壳（窗口/圆点/缩放/托盘/生命周期，零业务）
        │
Rust workspace crates（业务全在此，依赖单向向下）
  memchain-memory  TAG+RAG+SLC/记错本/检索/提示词优化
  memchain-storage SQLite/坏库自愈
  memchain-model   厂商适配/流式/embedding/语音转写热词
  memchain-agent   多智能体商讨/共同推理/分方向
  memchain-plugin  DSH bundle 宿主/MCP/Skill 作用域
  memchain-team    局域网队长权威同步
  memchain-update  热更新/镜像/回滚
Node sidecar：过渡层，逐项迁 Rust 后删除（JS 清零，不打包 node.exe）
单文件 frontend/index.html：过渡 UI，React 组件接管后删除（HTML 大头消失）
```

### 先进点对照（做得晚，后发优势）
| 能力 | 市面 Agent 常见 | 忆链 |
|---|---|---|
| 记忆 | 上下文压缩/向量库外挂 | TAG+RAG+SLC 三层：因果链标签+语义召回+三级缓存降级，注入量恒定不随历史膨胀 |
| 记忆可视 | 黑盒 | 链式控制台（仿 Cairn）：节点分色/树形/语义修改，记错本纠正参与检索拦截旧错 |
| 会话组织 | 平铺列表 | 父子孙会话树：折叠像文件夹、记忆继承、Ctrl+G 多对话共享规整 |
| 语音 | 浏览器识别无上下文 | 上下文偏置 ASR：对话+记忆关键词作热词 prompt 走转写接口，同音纠错，录音保留可重试 |
| 多智能体 | 单模型或固定角色 | 最多 3 模型主+双副，商讨/共同推理/分方向按任务自动选，防幻觉引用记忆链 |
| 插件 | 全局开关 | DSH 兼容 bundle + 每对话 Skill/MCP 作用域，子对话只缩小不放大 |
| 模型 | 绑定厂商 | 无内置模型，第三方导入，换模型不换记忆；测试连接+自动拉模型 |
| 核心 | Electron/Node 为主 | 本地优先 Rust 核心：沙箱三档权限、SQLite、热更新不重装，JS 逐步清零 |

### 语言占比（本地字节复算，含过渡期重复副本，不注水）
2026-12-23：HTML 40.2% / JavaScript 29.1% / Rust 19.5% / TypeScript 7.9% / CSS 3.3%。
HTML+JS 大头是单文件 UI 与 sidecar 各两份副本（frontend+dist-starter）；
删 sidecar、删单文件、测试迁 Rust 后 Rust 才过 70%。每阶段报占比。
本轮推进：语音热词/纠错/转写模型挑选迁入 memchain-model::voice（Rust 单测 4/4），
TS 侧 transcribeAudio 客户端入 app/src/lib/voice.ts。
