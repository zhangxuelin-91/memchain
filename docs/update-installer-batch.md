# core 攒批安装包 + 全自动更新验收（0.4.63 批次，分片 A 存档）

本文只存档不进软件。版本号/manifest 由父级统一集成时升，
本文以 0.4.63 为例，实际版本以父级定版为准。

## 现状核查（0.4.62 干净树）

- `update/manifest.json` installer 仍指向 0.4.31（含 sha256，
  gh-proxy 镜像 url）。0.4.32–0.4.59 全是前端热更新；
  core 改动集中在 0.4.60/0.4.61，攒批未进安装包：
  - 0.4.60 token usage 真值：`memchain-core/src/routes.rs`
    chat.send `include_usage: true` + usage 事件帧；
    sidecar 透传 usage 帧（热更新可达，旧 core 不发则前端估算）。
  - 0.4.61 消息 patch：`crates/memchain-storage` `patch_message`
    + routes `handle_messages_patch` + main op `messages.patch`。
  - 0.4.61 TAG 门槛瘦身：`crates/memchain-memory`
    extract/priority/context + `tests/tag_slimming.rs`。
  - 0.4.61 引用定向检索：memory context
    `split_quote_blocks`/`quote_aware_query`/`quote_related`
    + routes 注入标注「与引用相关」。
  - 0.4.61 知识库 310 条：entries_a 72 + b 78 + c 36 +
    d 124 = 310 静态条目编译进 core；在线包
    `update/knowledge-pack.json` 60 条运行时同步，不进安装包。
- 上述 crate 全部是 `memchain-core` 的 path 依赖
  （memory/storage/knowledge/update 等十个），
  `cargo build --release --manifest-path memchain-core/Cargo.toml`
  产物在 workspace 根 `target/release/memchain-core.exe`，
  与 `src-tauri/tauri.conf.json` bundle.resources
  `../target/release/memchain-core.exe -> core/memchain-core.exe`
  对齐；sidecar/server.mjs、frontend-dist、node/node.exe、
  frontend/loading.html 同在 resources。壳自 0.4.31 起除
  版本号无改动（src-tauri diff 只有 Cargo.toml/tauri.conf.json）。

## 出包断点与修复（本批）

1. `.github/workflows/build-windows.yml` 旧版只
   upload-artifact，不建 Release、不改名、不算 sha256：
   Tauri NSIS 产物名带产品名「忆链 MemChain_版本_x64-setup.exe」，
   manifest 期望 `MemChain_<版本>_x64-setup.exe`，靠人工改名
   上传。已修：五处版本一致校验（壳 Cargo/tauri.conf/
   app package/根 package/sidecar VERSION，tag 须等于
   v<版本>）→ core 构建后核查二进制落点 → 资产改名
   `MemChain_<版本>_x64-setup.exe` + 生成 `.sha256` →
   artifact 上传 → tag 推送时 `gh release create/upload
   --clobber` 建 Release 传资产（permissions: contents: write），
   sha256 同时写进 Release notes 与 Actions summary。
2. 安装包竞速下载逐路验 sha（`crates/memchain-update`
   exec.rs）：旧口径镜像先回坏包（缓存未同步/错误页 200）
   即整轮校验失败，不等直连。已修：一路 sha 不符记失败
   继续等另一路，两路都坏才报校验失败；回归测试
   `download_installer_race_bad_mirror_falls_through_to_direct`。
   注意：此修复在新 core 里，救的是下一次大改；本次从
   0.4.31 旧 core 升上来仍走旧竞速口径，镜像坏包时弹窗
   重试即可（直连兜底在旧口径要等镜像整轮失败后重试）。
3. publish-update 五处版本校验补根 package.json
   （曾漏升停 0.4.25 到 0.4.61）；沙盒 fixture 跟上校验
   （旧 fixture 致 9 个 publish 测试全挂），新增漏升拦截测试。

## 全自动更新链路（读代码核查结论）

检查：sidecar 定时 tick（debug 10s）/手动 check →
core fetch_candidates 多镜像择新 → sync_installer_kv
（不降级覆盖、sha 保留）→ needs_reinstall 按壳版本判定
（shellVersion ctx > MEMCHAIN_SHELL_VERSION 环境变量 >
codeVersion 回退；壳启动 sidecar 时注入真值）→ 大改时
拦住热更新防掩盖弹窗，status 轮询（前端 15s）弹窗。
下载：点「立即更新」→ POST /api/update/installer
（update 通道，600s）→ core 只认 kv 大改信息（不接受
前端任意 URL），无 sha 先刷新 manifest 拿回填 sha →
镜像+直连竞速（有 sha 才走镜像）、256MB 上限、进度
写 dataDir/update-installer/progress.json 供 aux 通道
status 轮询画真进度条（500ms）。
校验/安装/重启：sha256 必验（逐路验，见上）→ 原子落盘
→ NSIS `/S /UPDATE /R` 静默覆盖（preinstall hook 杀
安装目录旧进程）→ PowerShell 重启助手等安装进程与
uninstall 退出、/R 没拉起时自己拉主程序；无 sha 不静默
走向导。版本真变：新壳自报新版、sidecar VERSION 新版、
cur_version 取 kv 与 codeVersion 高者回写 kv，
needsReinstall 自动消失，后续热更新照常。
未实机：以上为代码核查 + 本地测试，Windows 真机
静默安装/自动重启以 Avery 明早验收为准，不宣称已通。

## 父级推送后出包与回填确切步骤

1. 父级集成升版 0.4.63：五处版本同步
   （src-tauri/Cargo.toml、src-tauri/tauri.conf.json、
   app/package.json、根 package.json、sidecar/server.mjs
   VERSION），构建前端（cd app && npm run build）。
2. 先推 main，再打 tag `v0.4.63` 推送（tag 与版本不一致
   workflow 直接失败）。Actions 自动：版本校验 → core
   release 构建 → 前端构建 → Tauri NSIS → 资产改名
   `MemChain_0.4.63_x64-setup.exe` + sha256 → 建 Release
   v0.4.63 上传资产与 .sha256。
3. Actions 成功后从 Release notes / summary / .sha256
   资产取 sha256，回填 manifest 并发布热更新包：
   `cargo run -p memchain-update --bin publish-update -- 0.4.63 "<说明>" --installer-version 0.4.63 --installer-url https://gh-proxy.com/https://github.com/zhangxuelin-91/memchain/releases/download/v0.4.63/MemChain_0.4.63_x64-setup.exe --installer-notes "<弹窗说明>" --installer-sha256 <sha256>`
   （installer.url 保留 gh-proxy 镜像勿改直连；有 sha 才
   镜像竞速+静默安装。publish 会校验五处版本与
   installer-version >= 热更新版本。）
4. 推 manifest/package 后验收：远端 manifest installer
   version/url/sha256 三项齐；Release 资产名与 url 末段
   一致；sha256 与资产实算一致（下 .sha256 资产比对）。
   顺序不可反：先有 Release 资产再发 manifest，否则
   弹窗下载 404。旧壳（0.4.31）tick 抓到新 manifest 后
   拦热更新、弹窗；装完新壳后热更新恢复。

## Avery 明早一步验收法

打开忆链，等弹窗「发现新版本 0.4.63」出现（没弹就到
设置→关于点「检查」），点「立即更新」，然后只等待：
进度条走完 → 软件自动关闭 → 自动重新打开。
打开后看设置→关于版本变 0.4.63、对话记忆都在，即通过。
若弹窗下载失败：点「重试更新」再试一次；仍失败把弹窗
红字截图发回，不要自己找链接手动装（先定位是镜像、
sha 还是安装环节）。
装完顺手验 core 新功能各一处：发一条消息看 token 用量
是真值；改一条 AI 回复能保存；引用一条旧消息提问能答
到引用内容。

## Rust 占比实测（0.4.62 干净树，HEAD 口径）

口径：git HEAD 全部文件，排除 target/node_modules/dist/
dist-starter/frontend-dist/update/data/workspace，
统计 rs/ts/tsx/js/mjs/css/html 代码字节。
总 5,354,274 B，Rust 3,201,613 B，占比 59.80%
（tsx 922,603 / mjs 430,977 含 tests 352,551 /
ts 402,131 / css 384,164 / html 12,786）。
排除 tests 的产品代码口径：总 5,001,723 B，
Rust 占比 64.01%。未达 80%，不注水。
本批未做 JS->Rust 迁移：候选领域目录 TS 镜像
（app/src/lib/domains.ts，Rust DOMAINS/ROLES 已有真源、
core 已有 knowledge.domains 路由）牵动 App/store/
DomainPicker/PluginsPanel 四处同步渲染改异步，且并行
分片正在改 api.ts/routes.rs/sidecar，今晚硬迁易冲突
或让选择器空转；sidecar 剩余逻辑（LAN 门禁、长轮询
缓存、多智能体去重、winpath 垫片）均有 documented
必须留 sidecar 的理由（请求进 core 前把关/省 core
往返/旧 core 兼容）。迁移留待单独批次做领域目录。
