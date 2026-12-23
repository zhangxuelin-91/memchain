# DSH 插件兼容表

忆链对 DeepSeek Harness（DSH）插件包的兼容现状。校验与解包的
权威实现在 `crates/memchain-plugin/src/bundle.rs`，落库在
`memchain-storage` plugins 表，core op 在 `memchain-core`，
界面在 `app/src/components/PluginsPanel.tsx` +
`app/src/lib/pluginBundle.ts`（浏览器侧同口径校验）。

实测：`cargo test -p memchain-core --test plugin_dsh_compat`
（构造官方风格 bundle，本地目录 + .tgz 全流程，47 项）+
`cargo test -p memchain-core --test plugin_download_profile`
（mock npm registry/GitHub codeload 真下载+双面+profile，10 项）+
`cargo test -p memchain-plugin`（38 项）。

## 兼容表

| 能力 | 状态 | 说明 |
|---|---|---|
| manifest 校验（name / `dsh.bundle` 字符串或 `{path\|entry\|main}` 对象形） | ✅ | 缺 bundle 拒登记；入口路径穿越/绝对路径拒 |
| 权限声明 `dsh.permissions` | ✅ | 只许沙箱基线（tools.register/log/config.read），危险权限（fs/network/process/env）默认拒、未知声明拒 |
| `cordis.patch.yml` 解析 | ✅ 子集 | 条目列表（id/name/disabled/config 键名），含包裹键与流式映射；缺文件/缺 id+name/制表符缩进拒。config 值不解析、不做 patch 分层合并 |
| 本地目录真导入 | ✅ | core op `plugins.importLocal`：读 manifest+patch+bundle 入口、沙箱真加载、登记 install_dir。界面选文件夹走浏览器同口径校验+沙箱验证后登记（bundle 文件落盘待 sidecar 路由接 core op） |
| `.tgz` 离线包真解包 | ✅ | core op `plugins.importTarball`（path 或 dataBase64）：gzip+ustar/pax/GNU 长名自研解析，npm `package/` 前缀剥除，解包落 `plugins/<包名>`；界面用 DecompressionStream 同口径解包校验。防穿越/绝对路径/符号链接/硬链接/重复路径，体积（压缩 64MB/解压 128MB）/条目（4096）/单文件（32MB）上限，校验失败清解包目录不登记 |
| npm 安装 | ✅ 真下载 | core op `plugins.importNpm`：registry metadata 解析 exact 版本/dist-tag，下载 dist.tarball（64MB 上限），`dist.integrity` sha512 必校验（无 integrity 如实标注未校验），解包落 `plugins/<包名>` 沙箱真加载后登记，source=`npm:<name>@<实际版本>`。不跑依赖安装 |
| GitHub 安装 | ✅ 真下载 | core op `plugins.importGithub`：spec `github:owner/repo#分支/tag/commit[:子目录]`，codeload archive tar.gz 真下载（64MB 上限），剥顶层 `repo-ref/`、子目录只取该目录落盘，沙箱真加载后登记；`#semver:` 明确拒。不 clone、不构建 |
| 分类/来源落库 | ✅ | plugins 表 category/source 列（旧库 ALTER 补列）；分类取 `dsh.category`/顶层 `category`/发现页目录，`plugins.list` 可按 category/source 筛选，界面筛选与徽标走落库字段（硬编码目录仅作旧登记兜底） |
| 启停/卸载 | ✅ | 重装保留 enabled/installed_at/scope，空来源重装不抹旧 source |
| 作用域白名单 | ✅ | scope 列（null=全部对话，数组=白名单）；界面可编辑；core op `plugins.scope` 与 PATCH 带 parentScope 时父子只缩不扩，扩权拒且原作用域不动。子对话运行时继承收窄未接对话链路 |
| 沙箱 `apply(ctx)` | ✅ 基线 ctx | rquickjs 真加载，ctx 只给 tools.register/log/config，时限/内存/栈上限，零宿主对象。导入时真加载证明可加载才登记 |
| 双面插件 browser 半（`dsh.client`） | ✅ | 声明 client 时入口必须存在于包内（≤2MB）否则拒登记；core op `plugins.client` 取代码，界面 iframe sandbox（allow-scripts、无 same-origin）宿主桥执行 apply(ctx)，`ctx.ui.register({slot,title,html|render})` 黑白渲染，log/config 透传，抛错回传人话。React 组件形 slot 不支持，须 html/render 字符串 |
| Cordis ctx（inject/effect/settings/sessions/llm） | ✅ 子集 | `exports.inject` 校验（tools/log/config/settings/sessions/llm，未知拒）；`ctx.settings.namespace(name)` get/set/all，跨加载 kv 持久；`ctx.sessions.list()`/`ctx.llm.models()` 只读快照；`ctx.effect(fn)` disposer 逆序执行；`ctx.plugin(child)` 嵌套 apply。无常驻 fiber/热重载，加载为一次性执行 |
| profile/bundle 组合与 patch 分层合并 | ✅ | profile（kv `plugin-profile`）：bundles 顺序、patch disabled/config 覆盖 bundle 自带 cordis.patch.yml config（标量真解析）；core op `plugins.profile.get/put`、`plugins.loadProfile` 按序加载聚合工具（重名冲突保留先到并报告）、settings 写回；界面可排序/加入/保存/按 profile 加载。引用未安装 bundle 明确报错 |
| 插件依赖（dependencies）安装 | ❌ | 不跑 npm install；bundle 须自带构建产物 |

## 登记即可加载口径

本地目录与 .tgz 导入必须同时满足才登记：package.json 合法且
声明 `dsh.bundle`、包内有 `cordis.patch.yml` 且条目可解析、
bundle 入口文件真实存在于包内、沙箱 `apply(ctx)` 真加载成功。
任一步失败如实报错、不登记、不留半成品解包目录。

npm/GitHub 已真下载落盘（见上表），与本地/.tgz 同一登记口径；
旧登记级插件（install_dir 空）双面界面取不到代码，界面会提示
重新真安装。

## 本地 .tgz 真导入契约（后端）

`POST /api/plugins/import-tarball {dataBase64, source?, category?, fileName?}`
（或 core op `plugins.importTarball {path|dataBase64}`）：core 真解包
（防穿越/链接/炸弹/重复与大小写撞名/文件目录冲突）→ 全量校验 →
落盘 `plugins/<包名>`（清洗名带哈希后缀防撞目录，包名 `..` 等
绝不逃出 plugins/）→ 登记；登记失败回滚旧目录，坏包不登记、
不留解包目录。响应含 `name/version/source/installDir/hasClient/
tools/downloaded:false`。sidecar 该路由请求体上限单独放宽到
约 90M 字符（对应 core 64MB 包上限），超限回 413 人话。
