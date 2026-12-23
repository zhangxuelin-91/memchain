# 忆链 MemChain

黑白三栏工作台：左会话树/团队/插件/多智能体，中对话流+SLC 上下文条，右记忆/文件/预览/轨迹/任务。
核心：TAG+RAG+SLC 分层记忆、多模型接入（不内置模型，换模型不换记忆）、主+副1+副2 多智能体、局域网团队。

## 架构
- `frontend/index.html` 界面层（单文件，开发期推手机 18090 预览，不打包）
- `sidecar/server.mjs` Node 本地服务（零第三方依赖，Node >= 22.5 用内置 node:sqlite）
  - SQLite 落盘：`data/memchain.db`（会话/消息/记忆节点/账号/提供商/插件）
  - 模型代理：OpenAI 兼容 chat completions 流式 SSE 转发、拉取模型列表（解决 CORS）
  - 记忆引擎：TAG 关键点+RAG 语义点（BM25 关键词检索，embedding 接口预留）+SLC L1/L2/L3 分层
  - 多智能体：商讨轮次 / 分方向并行 / 单主智能体，自动模式默认商讨
  - 邮箱验证码：原生 SMTP 客户端（465 TLS），环境变量配置
- `src-tauri/` Rust 薄壳（窗口/托盘/sidecar 监管/自动更新），发版时出 NSIS 安装包（最后打包）

## 本地运行
```bash
cd sidecar && node server.mjs        # http://127.0.0.1:17890
# 可选环境变量：
# MEMCHAIN_PORT=17890
# MEMCHAIN_DATA_DIR=../data
# MEMCHAIN_SMTP_HOST=smtp.qq.com MEMCHAIN_SMTP_USER=你的邮箱 MEMCHAIN_SMTP_PASS=SMTP授权码
# MEMCHAIN_KEY_<PROVIDER_ID大写>=密钥   # 也可在界面保存，进 data/credentials.json(0600)
```
浏览器打开 127.0.0.1:17890 即完整功能版；手机 18090 预览无 sidecar 时自动降级为本地状态并明确提示。

## 密钥纪律
- API key 不进数据库明文：DB 只存尾号引用，真实密钥存 `data/credentials.json`（0600）或环境变量
- SMTP 授权码只走环境变量，不写文件不进日志
- 账号密码 scrypt 哈希+盐；验证码只存哈希、5 分钟过期、最多试 5 次
- 配置了 SMTP 才强制验证码校验；未配置时注册明确返回 codeVerified:false，不假装校验

## API 一览
- `GET /api/health` 健康（含 mail 是否配置）
- `POST /api/auth/send-code|verify-code|register|login`
- `GET/POST /api/sessions`，`PATCH/DELETE /api/sessions/:id`，`GET/POST /api/sessions/:id/messages`
- `GET /api/memory/nodes?sessionId=`，`POST /api/memory/extract`，`GET /api/memory/search?q=`
- `GET/POST /api/providers`，`DELETE /api/providers/:id`，`POST /api/models/fetch`
- `POST /api/chat`（slot="provider / model"，流式 SSE，自动注入相关记忆）
- `POST /api/multi`（slots 三模型，mode=auto/discuss/split/single，rounds 商讨轮次）
- `GET/POST /api/plugins`，`DELETE /api/plugins/:name`（校验 dsh.bundle）
- `GET/PUT /api/state` 前端状态镜像（同步拆表落 SQLite）
- `POST /api/share/organize` 多对话记忆共享规整（提炼+跨对话去重+来源标注），`GET /api/share/groups`，`DELETE /api/share/:id`
- `GET /api/skills/detect?dirs=` 自动检测本机 Skill（~/.muse/skills、workspace/custom-skills、系统库、指定目录），`POST /api/skills/import` 按路径导入
- `GET/PUT /api/mcp/servers` MCP 可视化配置持久化（env 值回显打码），`POST /api/mcp/test` 真启动进程发 initialize 测连接
- `/api/chat` 带 sessionId 时记忆召回范围=本对话+祖先链（父/祖父）+共享组成员，注入时标注来源对话

## 已真通（2026-12-21 实测）
- sidecar 全部 API（mock 模型服务验证：注册/登录/验证码降级/提供商/拉模型/流式聊天/状态落库/记忆提炼+BM25 检索/多智能体商讨+分方向/插件校验）
- 前端接线：sidecar 检测、状态双向同步、真流式发送、多智能体发送、注册登录走 sidecar、提供商密钥送凭据文件
- 无头 Chrome 桌面 1280x800 + 移动 390x844 逐项点检零脚本错误
- 记忆协同 v39（2026-12-21 实测）：父子孙树+继承来源标注、Ctrl 多选/Shift 连选/Esc 取消、Ctrl+G 共享规整（去重+共享面板+徽标+解除）、多选右键批量菜单、MCP 可视化表单+测试连接（mock MCP 实测成功）、Skill 自动检测（本机检出 98 个）/浏览导入/路径导入/最多显示 25/最常用置顶/实时搜索计数

## 仍待
- SMTP 真发信：需在运行 sidecar 的机器上设置 MEMCHAIN_SMTP_* 环境变量（授权码在 Secure Vault，代码不读）
- 团队局域网真同步（当前为本地状态模拟）、插件真安装执行（当前校验+持久化）
- Tauri 打包 NSIS 安装包（按计划最后做）、embedding 向量检索（当前 BM25）

## 热更新介质（2026-12-21）
不用每次打包：Avery 电脑解压一次启动器（`dist-starter/`，zip 在 `~/workspace/your_files/忆链MemChain-启动器.zip`），
双击 `启动.bat` 起本地 sidecar（127.0.0.1:17890）即全功能（绑模型/读文件/执行命令，权限三档控制）。
- 更新：设置 → 关于 → 检查更新。sidecar 定时（30 分钟）与手动检查更新源 `MEMCHAIN_UPDATE_URL`（manifest JSON：
  `{version, files:{'frontend/index.html':{url,sha256},'sidecar/server.mjs':{url,sha256}}}`）；
  也可由推送方直接 `POST /api/update/apply` 下发代码包（content utf8/base64 + sha256）。
  校验 sha256 + sidecar 语法预检后原子替换，旧版备份 `data/backup-<时间>`，失败自动回滚，
  `POST /api/update/rollback` 手动回滚；含 sidecar 时自动重启，数据目录不动，刷新即新版。
- 文件/命令 API：`GET /api/files/list|read`、`POST /api/files/write`、`POST /api/exec`、`GET/PUT /api/perm`。
  仅可查看拒绝写与执行；工作区内修改限 `MEMCHAIN_WORKSPACE`（启动器默认包内 workspace/）；完全权限放行。
  界面权限菜单切换自动同步 sidecar。
- 实测（2026-12-21）：mock 厂商绑模型+拉列表+流式聊天、三档权限文件/命令拦截与放行、
  坏 sha 拒绝、热更新 UI 刷新即新版且会话保留、更新 sidecar 自重启后数据保留、无头 Chrome 零脚本错误。

## 软件版（Tauri 桌面壳，不是网页）
- `src-tauri/` Tauri 2 Rust 壳：启动拉起 sidecar 子进程、等 /api/health 后开窗（窗口内加载本地服务界面，不经浏览器）、关窗杀 sidecar、系统托盘（显示/退出）、单实例、图标为正式 Icon A
- 安装包内置 Node 运行时（CI 下载官方 win-x64 node.exe 随包），用户不用装 Node；数据在系统 AppData 的 cn.memchain.app/data
- 界面/功能热更新仍走 sidecar 更新接口（设置→关于→检查更新）；壳本身极少更新

### 拿到 Windows 安装包（两条路）
1. GitHub Actions（推荐）：把本目录推到 GitHub 仓库 → Actions → 「构建忆链 MemChain Windows 安装包」→ Run workflow → 完成后在 Artifacts 下载「忆链MemChain-安装包」，里面是 NSIS setup.exe，双击安装（当前用户安装，WebView2 缺失时自动引导下载）。
2. 本地 Windows：装 Rust（rustup）+ Node 24，把官方 node.exe 放 `src-tauri/node/`，在本目录执行 `npm install && npm run build`，产物在 `src-tauri/target/release/bundle/nsis/`。

## GitHub 实时更新（不用打包）
更新源是 GitHub 仓库 raw manifest：`https://raw.githubusercontent.com/<用户名>/memchain/main/update/manifest.json`
格式 `{version, packageUrl, sha256, notes}`，packageUrl 指向同目录代码包 JSON（frontend+sidecar，逐文件 sha256）。
- 通道：设置 → 关于 → 更新通道。调试通道 10 秒轮询、正式通道 30 分钟轮询；
  发现新版自动下载 → 校验 sha256 → 语法预检 → 原子替换 → 自动重启，界面 toast 提示并刷新；
  校验失败/坏包拒绝更新保持旧版，替换失败自动回滚备份。数据目录不动。
- 更新源配置三选一：环境变量 `MEMCHAIN_UPDATE_URL=<manifest 地址>`、
  `MEMCHAIN_GITHUB_REPO=<用户名>/memchain`、或界面 设置→关于→GitHub 更新源 填仓库名保存。
- 发布新版（团子侧）：`cargo run -p memchain-update --bin publish-update -- <版本号> "<说明>"` 生成
  `update/package-<版本>.json` + `update/manifest.json`，然后 `git add -A && git commit && git push`。
  推送后调试通道软件 10 秒内自动更新，正式通道 30 分钟内自动更新，不用重新打包安装。
- 接口：`GET /api/update/check|status|channel`、`PUT /api/update/channel`（{channel,repo,url}）、
  `POST /api/update/apply|rollback`。
- 大改需重装时 manifest 加 `installer:{version,url,notes?,sha256?}`：旧壳软件内弹窗，
  点「立即更新」下载并启动安装包（`POST /api/update/installer`），小更新仍静默热更新。
  字段/判定/发布参数见 `docs/update-installer.md`。

### Avery 操作（只做一次）
1. GitHub 建空仓库，名字 `memchain`（不要勾选初始化 README）。
2. 把本工程目录推上去（电脑装 Git 后在工程目录执行）：
   `git init && git add -A && git commit -m "memchain" && git branch -M main`
   `git remote add origin https://github.com/<你的用户名>/memchain.git && git push -u origin main`
   （推送时 GitHub 会让你登录授权，不用把密码/token 给任何人。）
3. 仓库页 Actions → 「构建忆链 MemChain Windows 安装包」→ Run workflow，
   跑完在 Artifacts 下载安装包，双击 setup.exe 安装。
4. 打开软件，设置 → 关于 → GitHub 更新源填 `<你的用户名>/memchain` 保存，
   通道选「调试」即可实时更新；以后团子推代码，你软件自动变新版。
- 实测（2026-12-21）：本地静态服务模拟 GitHub raw，旧版 0.3.0 切调试通道自动更新到 0.3.1、
  界面标记生效、会话数据保留；坏 sha256 包被拒绝、版本不变并记录错误事件。

## 2026-12-22 凌晨优化与实测
- 混合检索：BM25 + 本地哈希向量（256 维）融合，TAG 加权，作用域隔离（祖先链+共享组）
- SLC：预取缓存（沿因果指针）、层命中统计、降级回收接口 /api/memory/slc/rebalance
- 团队局域网真同步：/api/team/create|join|push|pull|sync-from（邀请码+队长权威）
- 插件真加载：/api/plugins/load vm 沙箱执行 apply(ctx) 注册工具
- Rust 核心 memchain-core/：文件/执行/沙箱三档/SLC 逻辑，cargo test 23/23
- 基准：tests/bench-memory.mjs（280 节点数据集，100 查询）结果 tests/bench-result.json
  混合 Top-1 100%、Precision/Recall@8 82.0%、平均 15.5ms/P95 23.7ms、注入省 96.2%
  报告 ~/workspace/your_files/忆链记忆检索SLC测试报告-20261222.xlsx
- GitHub 更新源默认 zhangxuelin-91/memchain；工程已 git init/commit，待授权 git push

## 2026-12-22 功能补全
- 检索改进：查询理解（同义词扩展/问句套话剥离）、值约束（X开头/结尾/包含）、实体-属性结构加权、精确子串+字段权重、哈希向量权重修正、文档索引缓存。难版 100 题复测：hybrid Acc@1 94%（昨晚 68%）、反查 88%（36%）、Recall@5 100%、均延迟约 9ms；纯 BM25 对照 70%/反查 40%。脚本 tests/bench-hard.mjs。
- 真 embedding 接口：配置 MEMCHAIN_EMBEDDING_PROVIDER + MEMCHAIN_EMBEDDING_MODEL 后走提供商 OpenAI 兼容 /embeddings（密钥走凭据文件），未配置/失败降级本地哈希并如实标注 vecSrc；mock 实测 memchain-core/tests/embed_mock.rs。无真实密钥，未声称真向量已通。
- Rust 核心接入运行软件：memchain-core CLI（stdin/stdout JSON 行协议，cargo test 28/28）；sidecar 文件 list/read/write 与 exec 优先走 Rust 核心沙箱（符号链接逃逸拦截），无二进制时 JS 降级，health.core 如实标注，响应 engine:"rust-core"。Tauri 打包随包 core/memchain-core.exe，CI 先构建核心。
- SMTP 配置入口：设置 → 账号 → 发信通道，填 SMTP 服务器/发信邮箱/授权码保存（授权码只存 data/credentials.json 0600，不回显、不进 DB），可发测试邮件；环境变量 MEMCHAIN_SMTP_* 仍优先。未填真实授权码前不声称真发信已通。
- 真实厂商模型：链路与报错就绪，待用户在设置 → 模型填真实密钥后实测。
