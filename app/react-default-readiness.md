# React 切默认就绪清单（0.3.29 基线）

真源对照：单文件 `frontend/index.html`（6423 行）↔ `app/src`（React+TS，
产物 `frontend-dist/`）。本文只做覆盖核对与前端补缺口记录；
切默认本身（sidecar 托管、Tauri `frontendDist`、热更新多文件）不在本文执行，
步骤与回滚见 `docs/react-default.md` 第 4、5 节（该文基线 0.3.28，
本文更新其第 3 节缺口状态）。

## 1. 覆盖清单（单文件功能区 → React 现状）

| 功能区 | React 覆盖 | 证据位置 |
|---|---|---|
| 左栏会话树：父子折叠+计数、56px 轨道、搜索、归档视图、置顶 | ✅ | `components/Sidebar.tsx` |
| 多选 Ctrl/Shift、Ctrl+G 共享规整、共享徽标/面板/解除、多选右键批量归档/删除 | ✅ | `App.tsx`、`store/useAppStore.ts`、`/api/share/*` |
| 对话右键菜单全项（置顶/重命名/复制 ID/打开/图谱/子对话/纵横表/作用域/工作路径/索引/排序/删除/归档）+ 快捷键 Ctrl+Alt+G、Ctrl+Shift+A 真接 | ✅ | `App.tsx` |
| 头像菜单：登录/设置/意见反馈（本机记录明说）/退出 | ✅ | `Sidebar.tsx`、`App.tsx` |
| 中栏对话：流式、Markdown 安全渲染、附件 chips/折叠、消息复制/编辑重发/重试/导出 | ✅ | `ChatView.tsx`、`lib/markdown.tsx`、`lib/compose.ts` |
| 输入框：目标条、回退、附件粘贴/拖入、@引用（会话/记忆/文件）、斜杠命令 8 个、发送快捷键偏好真生效 | ✅ | `Composer.tsx` |
| 权限三档上弹、完全权限风险确认、沙箱/审批旋钮 | ✅ | `Composer.tsx`、`App.tsx` 设置→权限 |
| 提示词优化：单击「优化」框内优化、可编辑、可还原（2026-12-23 口径，非停顿自动） | ✅ | `Composer.tsx`、`/api/prompt/optimize` |
| 语音：波形实时绘制+计时+停止、转写重试、上下文热词 | ✅ | `lib/voice.ts`、`Composer.tsx` |
| 右栏五页签：记忆/文件/预览/轨迹/任务；语义修改、记错本 | ✅ | `RightPanel.tsx`、`RightPanes.tsx` |
| 链式控制台：9 类分色、树形/图谱拖拽缩放/Fit、Hint 注入、节点增删改、纵横表、Snapshot 导出 | ✅ | `ChainConsole.tsx` |
| 设置六页：通用/模型/账号/权限/连接器/关于，左竖排固定长宽 | ✅ | `SettingsModal.tsx`、`App.tsx` |
| 模型配置：只显示已添加提供商、填密钥自动拉模型、测试连接、逐模型设置、密钥只存尾号 | ✅ | `ProviderSettings.tsx` |
| 账号：邮箱注册（验证码）/登录、发信通道预填、导出数据、模型用量估算 | ✅ | `AccountSettings.tsx` |
| 团队协作：建房/加入/镜像/分派/导入 | ✅ | `TeamPanel.tsx`、`/api/team/*` |
| 插件：市场分类/启停/本地导入、MCP 表单+测试、Skill 检测/导入/搜索 | ✅ | `PluginsPanel.tsx` |
| 多智能体：≤3 模型、商讨轮数、开关 | ✅ | `MultiPanel.tsx`、`/api/multi` |
| 更新：手动检查/通道/更新源、后台轮询 `/api/update/status` 事件提示 | ✅ | `App.tsx` UpdateRows + 轮询 |
| 窗口：黄绿红圆点、八向缩放、禁右键/F5、三栏拖宽持久化、黑白昼夜、线性 SVG 图标 | ✅ | `TrafficLights.tsx`、`lib/window.ts`、`icons.tsx` |
| 打开配置文件下载（不含 Key） | ✅ | `App.tsx` SettingsModal onOpenConfig |

接口面：单文件调用的 `/api/*` React 全部覆盖且为超集
（另有 `/api/sessions*`、`/api/files/*`、`/api/tasks`、`/api/team/*`、
`/api/share/groups`、`/api/memory/slc` 等结构化接口替代单文件的
`/api/state` 镜像口径）。`app/src` 内已无「还没接进来」死提示。

## 2. 本轮补齐的明显缺口（原 docs/react-default.md 第 3 节 + 新发现）

1. **Plan 模式真门控**（原缺口 1）：`/plan` 开关 Plan 模式（目标条显示
   「Plan 已开启 ✕」可关）；开启后发送先弹 Plan 审阅卡（需求/检索记忆/
   分步执行/自检四步），**批准后才真正发送**，拒绝保留输入与附件。
   单文件是先发送再弹卡、批准不执行（假门控），React 版不复刻。
2. **敏感操作审批卡**（新发现，docs 未列）：单文件有审批卡、React 原先
   只有 CSS 残留，且权限文案承诺「工作区内修改：敏感操作先询问」却无实现。
   现：工作区档 + 审批策略「询问」+ 文本含删除/运行/执行/修改文件/安装/
   部署/发送邮件时，发送前弹卡（允许一次/本会话总是允许/拒绝）；
   本会话总是允许按会话存本机；拒绝不发送、输入保留。
   Plan 与审批同时触发时先 Plan 后审批。仅可查看/完全权限不弹，与文案一致。
3. **MCP/Skill 作用域可视化开关面板**（原缺口 5）：右键菜单不再是逗号
   文本输入，改为开关面板——候选来自真接口 `/api/mcp/servers`、
   `/api/skills/detect`（Skill 搜索+最多显示 25），开关即时存作用域；
   接口拉不到如实报错，已启用项仍可关、仍可手动添加名称。
4. **清除本机偏好**（原缺口 4 的前端可做部分）：设置→账号新增，
   自绘确认后只清 `memchain-*` localStorage（主题/偏好/作用域/反馈/
   登录标记）并刷新，明说不删本地服务里的对话、记忆与账号。
5. **过期文案修正**：设置→通用与优化开关 toast 原写「停顿/发送前自动
   优化」，与 2026-12-23 手动单击口径矛盾，已改。

## 3. 仍存缺口（切默认前须知，不冒充完成）

1. **自动化任务调度**：任务存 sidecar kv、重启不丢，到点自动执行未接，
   界面已明说；单文件同样未真调度，切默认不改变现状。
2. **本机偏好的后端强制**：语言文案、会话日志上传、遥测、Agent Loop/
   Shell/Web Search/记忆引擎配置行与单文件同口径——存本机偏好，
   core 未逐项读取强制。真生效的：发送快捷键、沙箱↔权限三档、主题、
   提示词优化、审批策略（本轮起前端门控）。
3. **清除服务端数据**：一键清全部对话/记忆是服务器侧破坏性操作，未做；
   本轮只补了清本机偏好。要做须先定清哪些表、是否保留账号/提供商。
4. **作用域的执行强制**：作用域开关存本机并在右栏展示，发送时是否由
   core 按作用域过滤 MCP/Skill 工具不在前端范围，未验证。
5. **真机未验**：本轮只做构建与产物静态冒烟。Windows 壳内圆点/缩放/
   托盘/热更新、WebView2 语音、Plan/审批卡在壳内实测，仍以 Avery
   电脑为准。
6. 单文件已隐藏/废弃的旧演示元素（模型中心演示卡、终端页签、目标
   右键暂停等）不迁移，不算缺口。

## 4. 构建结果（本轮）

- `cd app && npm run build`（tsc -b && vite build）通过，63 modules。
- 产物已更新 `frontend-dist/`：`index.html` 0.37 kB、
  `assets/index-Bx7_O_Uo.js` 412.44 kB（gzip 130.34 kB）、
  `assets/index-DgFnLJl_.css` 72.61 kB（gzip 13.84 kB），base 为相对路径。
- 静态冒烟：`frontend-dist/index.html` 引用的 JS/CSS 均存在；
  产物含「Plan 审阅 / 需要你的批准 / 作用域开关 / 清除本机偏好」。
- 未改 sidecar/Rust、未升版、未提交；`frontend-dist/` 为 gitignore 产物。

## 5. 切默认判定

前端功能面已可切默认：主链路（登录/发送/语音/记忆/团队/插件/多智能体/
更新）与单文件对齐，本轮补齐 Plan、审批、作用域面板、清本机偏好后，
无已知死控件与「还没接进来」提示。剩余缺口（任务调度、偏好后端强制、
服务端清除、真机验证）单文件同样存在或属壳/core 侧，不构成 React
切默认的额外回退。切换执行与回滚按 `docs/react-default.md` 第 4、5 节，
壳改动攒批、只让 Avery 装一次。
