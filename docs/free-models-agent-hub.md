# 免费模型聚合与智能体工具箱（0.3.54）

## 免费模型：合规口径

只聚合**官方免费层 + 用户自有 key（BYOK）**，多源容灾自动切换。
不做：共享/偷 key、批量注册账号、绕额度/地区/实名/绑卡、
抓网页聊天或 Copilot、内置开发者 key 给所有用户、队长向队员分发 key
（团队共享记忆与任务，key 各人自备、本机保存）。

**GitHub Models 已于 2026-07-30 官方退役**（playground、模型目录、
inference API、BYOK 全部不可用），目录中标「退役」禁用并给出迁移
说明，不提供一键添加。来源：
https://blog.github.com/changelog/2026-07-30-github-models-is-now-retired/

免费来源目录（`app/src/lib/freeModels.ts`，核查 2026-12-23，额度
为公开资料快照、可能调整，以各家控制台为准）：

| 来源 | 类型 | 说明 |
|---|---|---|
| 硅基流动 SiliconFlow | 免费 | 指定模型免费，需实名；国内首选 |
| OpenRouter | 免费 | `:free` 模型自动只勾免费；约 20/min、50/day |
| Groq | 免费 | 速度快，额度按组织计 |
| Google Gemini | 免费 | AI Studio key，额度按项目计；免费层内容可能用于改进产品 |
| Cloudflare Workers AI | 免费 | 需 Account ID 拼接口地址；10,000 Neurons/天 |
| Cerebras | 试用 | 无永久免费层，标试用不冒充免费 |
| GitHub Models | 退役 | 已退役，禁用 |

设置 → 模型「免费模型一键添加」：点来源预填官方接口地址，填自己
的 key 后自动拉模型列表；OpenRouter 只勾 `:free` 免费模型，
不会误选付费模型。key 只存本机、界面只显示尾号。

## 多源容灾与健康检查

- 智能体工具箱（Ctrl/Cmd+K）→ 免费模型与容灾：勾选最多 6 个备用
  模型；主模型限流/故障（429/5xx/网络/401/403/404/408）且
  **尚未出字**时，按健康分顺序自动切备用重试；已出部分回复不切换，
  避免两段拼接；主动停止不切换。切换时界面明说用了哪个备用模型。
- 健康账本：每次调用成败记账，失败进熔断冷却（15s 起翻倍、上限
  5min），成功清冷却；健康分 0–100，未测 60，冷却中封顶 20。
- 一键健康检查：对已配置提供商拉模型列表验活，不发对话、不耗
  对话额度，结果进健康账本。
- 免费额度多为账号/项目/组织级，多 key 不倍增额度，界面不做此承诺。

## 智能体工具箱（Ctrl/Cmd+K）

参照 Claude Code / Codex / Cursor / Windsurf-Devin / OpenHands /
Aider / Cline / Roo / Continue / OpenCode / Goose 的共同标配与
共同短板（记忆不可见、不可审计、会过期、跨工具不可迁移、团队
无法共同治理），本版落地 12 个真功能：

1. 免费模型一键添加（官方免费层目录）
2. OpenRouter 免费模型自动只勾 `:free`
3. 多源容灾故障链（健康分排序、熔断）
4. 一键健康检查（拉模型列表验活）
5. Ctrl/Cmd+K 命令面板 + 全局搜索（对话/消息/记忆节点）
6. 上下文透视（历史轮次、节点、token 估算、Top 节点）
7. 记忆体检（重复/疑似冲突/陈旧/缺 TAG）
8. 模型对比（2–3 模型同题，不注入记忆、结果不落库）
9. 检查点（保存对话快照，恢复到新对话）
10. 交接简报（本地生成，一键复制）
11. 提示词模板库（默认 5 个，可增删、插入输入框）
12. 用量账本（本地估算今日/累计）+ 离线发件箱（断连排队、连上自动发）

未做（需 core 专项，不做假按钮）：文件级 Checkpoint/Rewind、
Hooks 确定性门禁、Worktree 并行、Repo Map+LSP、OS 沙箱细粒度审批。

## 局域网延迟（0.3.54）

审计结论：延迟主因不是轮询间隔，而是串行通道排队——成员发送排在
自己 25s 长轮询后面（平均 +10s），队长机团队操作排在模型生成后面。
本版修复：

- sidecar 通道拆分：`teamSend`（成员发送专道）、`teamRoom`
  （队长房间四件套独占，防状态分叉）、update 检查移 update 通道、
  tasks/fires 与 update/status 移 aux 通道。
- 事件直回缓存：push/join 成功即缓存事件，长轮询唤醒直接回增量，
  省第二次 core pull；缓存盖不住 since 时回落 core 真值。
- 成员 mirror 首连后跳过重复 join；reqwest 客户端单例复用
  （keep-alive + tcp_nodelay）；sidecar keepAliveTimeout 75s +
  socket NoDelay。
- core：重连 join、去重 push 不再全量落盘；snapshot 去重键改
  sha256 摘要，不再把整份快照存两遍。

实测（双 sidecar + 双 core 回环，20 轮聊天长轮询）：
优化前 avg 60ms / p95 103ms → 0.3.54 avg 4.8ms / p95 9ms / max 9ms。
回环数据，真局域网另加 WiFi RTT（通常 0.5–3ms）。
