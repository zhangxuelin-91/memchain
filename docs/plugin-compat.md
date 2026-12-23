# DSH 插件兼容表

忆链对 DeepSeek Harness（DSH）插件包的兼容现状。校验与解包的
权威实现在 `crates/memchain-plugin/src/bundle.rs`，落库在
`memchain-storage` plugins 表，core op 在 `memchain-core`，
界面在 `app/src/components/PluginsPanel.tsx` +
`app/src/lib/pluginBundle.ts`（浏览器侧同口径校验）。

实测：`node tests/plugin-dsh-compat.mjs`（构造官方风格 bundle，
本地目录 + .tgz 全流程，47 项）+ `cargo test -p memchain-plugin`
（24 项）。

## 兼容表

| 能力 | 状态 | 说明 |
|---|---|---|
| manifest 校验（name / `dsh.bundle` 字符串或 `{path\|entry\|main}` 对象形） | ✅ | 缺 bundle 拒登记；入口路径穿越/绝对路径拒 |
| 权限声明 `dsh.permissions` | ✅ | 只许沙箱基线（tools.register/log/config.read），危险权限（fs/network/process/env）默认拒、未知声明拒 |
| `cordis.patch.yml` 解析 | ✅ 子集 | 条目列表（id/name/disabled/config 键名），含包裹键与流式映射；缺文件/缺 id+name/制表符缩进拒。config 值不解析、不做 patch 分层合并 |
| 本地目录真导入 | ✅ | core op `plugins.importLocal`：读 manifest+patch+bundle 入口、沙箱真加载、登记 install_dir。界面选文件夹走浏览器同口径校验+沙箱验证后登记（bundle 文件落盘待 sidecar 路由接 core op） |
| `.tgz` 离线包真解包 | ✅ | core op `plugins.importTarball`（path 或 dataBase64）：gzip+ustar/pax/GNU 长名自研解析，npm `package/` 前缀剥除，解包落 `plugins/<包名>`；界面用 DecompressionStream 同口径解包校验。防穿越/绝对路径/符号链接/硬链接/重复路径，体积（压缩 64MB/解压 128MB）/条目（4096）/单文件（32MB）上限，校验失败清解包目录不登记 |
| npm 安装 | ⚠️ 登记级 | 拉 registry package.json（支持 `name@版本`）校验 dsh.bundle 后登记，source=`npm:<spec>` 落库；不下载 tarball 落盘、不跑依赖安装 |
| GitHub 安装 | ⚠️ 登记级 | spec 支持 `github:owner/repo#分支/tag/commit[:子目录]`（裸 owner/repo、URL 形亦可），按 ref 拉 raw package.json 校验登记，source 带 ref 落库；`#semver:` 明确拒。不 clone、不落盘 |
| 分类/来源落库 | ✅ | plugins 表 category/source 列（旧库 ALTER 补列）；分类取 `dsh.category`/顶层 `category`/发现页目录，`plugins.list` 可按 category/source 筛选，界面筛选与徽标走落库字段（硬编码目录仅作旧登记兜底） |
| 启停/卸载 | ✅ | 重装保留 enabled/installed_at/scope，空来源重装不抹旧 source |
| 作用域白名单 | ✅ | scope 列（null=全部对话，数组=白名单）；界面可编辑；core op `plugins.scope` 与 PATCH 带 parentScope 时父子只缩不扩，扩权拒且原作用域不动。子对话运行时继承收窄未接对话链路 |
| 沙箱 `apply(ctx)` | ✅ 基线 ctx | rquickjs 真加载，ctx 只给 tools.register/log/config，时限/内存/栈上限，零宿主对象。导入时真加载证明可加载才登记 |
| 双面插件 browser 半（`dsh.client`） | ❌ 只识别 | manifest 解析识别并报告 hasClient，browser 半 UI 不加载、不渲染（本轮不做） |
| 完整 Cordis ctx（服务容器/inject 依赖/fiber 生命周期/settings namespace） | ❌ | 本轮不做；ctx.tools 之外的服务（llm/sessions/settings 等）插件拿不到，声明 inject 的插件只按基线 ctx 跑 apply |
| profile/bundle 组合与 patch 分层合并 | ❌ | 只解析单个 bundle 的 cordis.patch.yml 条目，不做 bundles 顺序、profile、全局 patch 的分层替换 |
| 插件依赖（dependencies）安装 | ❌ | 不跑 npm install；bundle 须自带构建产物 |

## 登记即可加载口径

本地目录与 .tgz 导入必须同时满足才登记：package.json 合法且
声明 `dsh.bundle`、包内有 `cordis.patch.yml` 且条目可解析、
bundle 入口文件真实存在于包内、沙箱 `apply(ctx)` 真加载成功。
任一步失败如实报错、不登记、不留半成品解包目录。

npm/GitHub 是登记级：只校验远端 package.json 的 dsh.bundle 与
权限声明，不下载包体；要真落盘加载，用 .tgz 或本地目录导入。
