# 局域网协同设计（队长权威星型 + seq 事件日志 + 长轮询）

> 适用：忆链 MemChain 团队协作（Tauri 壳 + Rust core + sidecar HTTP）。
> 结论先行：**不引入 CRDT/Yjs/Automerge/OT 库**；沿用已有「队长权威 +
> 成员镜像 + 邀请码 + LAN 地址」，把房间做成一条队长机定序的增量
> 事件日志，传输用 HTTP 长轮询（sidecar 挂起等待、push 即唤醒）。
> 毫秒级靠三件事：本地回显（发送方 0ms 上屏）、增量 seq 游标
> （只传变化）、长轮询唤醒（无轮询间隔延迟）。

## 1. 查到的成熟方法与取舍

| 方法 | 解决什么 | 代价 | 本项目判定 |
|---|---|---|---|
| WebSocket 全双工 | 双向高频推送、最低延迟 | 要在 sidecar 新起 WS 服务与消息协议、心跳/重连自理；core 是串行 op 通道，WS 仍要桥接 | 暂不用。长轮询在 LAN 上延迟同量级（唤醒即回），且复用现有 HTTP 门禁/邀请码/代理链 |
| SSE 单向推送 | 服务端→客户端通知 | 客户端→服务端仍走普通请求；长连接管理同 WS | 不用。长轮询语义等价且断线恢复就是带游标重拉 |
| 长轮询（long polling） | 挂起请求、有数据立即返回 | 每成员占一条挂起 HTTP；超时要重发 | **采用**。成员数个位数，挂起成本可忽略；sidecar 进程内 waiter 注册表 push 即唤醒 |
| 短轮询 | 实现最简 | 延迟 = 轮询间隔、空请求浪费 | 不用（只作长轮询失败时的退避兜底，间隔指数退避） |
| OT（Operational Transformation，Google Docs 路线） | 多人同改一段文本时变换并发操作 | 变换矩阵难写对、强依赖中心定序 | 不需要。我们的并发对象不是同一段文本：聊天/任务/状态都是追加或字段级 LWW，中心定序后无冲突可变换 |
| CRDT（Yjs=YATA、Automerge=RGA） | 无中心、离线编辑后任意顺序合并收敛 | 每字符元数据+墓碑膨胀、引入 JS/WASM 依赖与文档模型改造；权限只能到文档级 | 暂不用。已有队长权威星型拓扑，中心定序天然给出全序；将来若做「多人同编一份文档/同一对话输入框」再评估 Yjs（前端）或 Automerge（Rust/WASM） |
| 队长权威星型拓扑 | 单点定序、权限清晰、成员只连队长机 | 队长机离线则房间不可达 | **采用**（现状）。队长转让 = 新队长建新房 + 事件广播新地址/邀请码，成员自动迁移，缓解单点 |
| 增量同步（seq 游标/状态向量） | 只传变化、断线补齐、去重 | 要维护游标与保留窗口 | **采用**。单调 seq 即一维版本向量；`since` 游标拉增量，事件裁剪/序号重置时 `truncated` 触发全量重同步；`clientEventId` 幂等去重防重发双记 |

依据（查证来源）：

- 实时同步选型（短轮询/长轮询/SSE/WebSocket、增量操作记录须带
  唯一 ID+序号做幂等与排序、OT vs CRDT、断线重连退避）：
  <https://blog.csdn.net/weixin_30702441/article/details/168571783>
- 协同编辑系统设计（OT 需中心定序、CRDT 靠可交换合并收敛、
  状态向量做增量同步、乐观本地渲染把感知延迟降到 0）：
  <https://plumephp.com/design-collaborative-editing-crdt/>
- Local-first/CRDT 实践（服务端权威确认会让每次击键等一个 RTT，
  故本地先行+异步同步；Automerge 偏 JSON 文档与历史、Yjs 偏文本）：
  <https://www.sfeyhi.com/blog/local-first-crdts-collaborative-editing>
- OT vs CRDT 对比（OT 变换函数易错且必须有中心、CRDT 元数据/
  墓碑膨胀；已有单权威服务器时优先中心定序）：
  <https://crackedjava.com/track/java-backend/module/high-level-design/topic/google-docs/question/solution>
- 协同编辑器设计（CRDT 合并可交换/结合/幂等、离线代价是标识与
  墓碑、权限只能到文档级）：
  <https://soundscode.com/system-design/sd-design-collab-editor>

## 2. 本项目落地形态

```
队员机前端 ──HTTP──> 队员机 sidecar ──LAN HTTP──> 队长机 sidecar ──op──> 队长机 core（房间事件日志，kv 持久化）
队长机前端 ──HTTP──> 队长机 sidecar ──op──> 队长机 core
```

- **定序**：所有事件进队长机房间日志，core 分配单调 `seq`；
  客户端只按 seq 增量合并（`mergeTeamEvents` 去重+排序），
  同一事件集合在任何到达顺序下收敛到同一视图（reducer 纯函数，
  Rust `memchain-team::collab` 与前端 `lib/teamCollab.ts` 同口径）。
- **长轮询**：`GET /api/team/pull?code&since&wait=20000&light=1`
  在队长机 sidecar 挂起；任一 join/push 成功即唤醒该房间全部
  waiter 立刻回增量。成员侧经本机 sidecar 代理
  （`POST /api/team/mirror {wait}`，走独立 `team` core 通道，
  不堵本机业务主通道）。超时回空增量，客户端立刻再挂。
- **本地回显**：聊天发送先以 `clientEventId` 本地入列上屏，
  事件回流时按 id 对账去重；失败保留并标可重试，不假装已达。
- **增量/防抖**：pull 只带 `since` 之后事件，`light=1` 不带
  前端状态镜像（大字段）；资料（昵称/所用模型/多智能体模型）
  变化防抖 800ms 合并发布且内容不变不发；快照手动发布、
  内容去重（已有 snapshot dedup）。
- **权限**：局域网只放行 team join/pull/push/invite 四个入口；远程
  push 由队长机 sidecar 注入 `teamRemote` 标记（客户端改不了），
  core 按 `collab::authorize_push` 把关：远程必须是已加入成员，
  且只能推白名单类型（chat/profile/task-status/subtask/
  member-snapshot/transfer-accept），队长专属类型
  （snapshot/task/transfer）远程一律拒绝；聊天/快照有大小上限。
- **事件类型**：`join`、`profile`（昵称+当前模型+多智能体模型）、
  `chat`、`task`（队长把主对话拆子对话分派：指派人+状态）、
  `subtask`（队员在自己任务下再分工）、`task-status`
  （todo/doing/done，指派人或队长可改）、`snapshot`（队长镜像）、
  `member-snapshot`（队员发布自己工作区，队长只读看）、
  `transfer`/`transfer-accept`（队长转让：新队长建新房后广播
  新地址+邀请码，全员自动迁移，权限随之切换）。
- **多智能体**：每位队员在自己机器上用现有 multi 配置
  （团队页入口直达多智能体面板），所用模型经 profile 事件
  显示在成员资料里；模型密钥不出本机，只同步模型名。

## 3. 一致性与延迟口径（测试见 §4）

- 一致性：事件日志全序 + reducer 纯函数 ⇒ 任意成员只要拉到
  同一 seq，任务/聊天/资料视图逐字一致；乱序/重复到达由
  seq 去重排序吸收；游标落后且事件已被裁剪（保留最近 1000 条）
  时 `truncated=true`，客户端全量重拉，不把空增量当已最新。
- 延迟预算（LAN）：发送方本地回显 0ms；队长机定序+落盘为
  本机 op（毫秒级）；长轮询唤醒无间隔等待；成员收到即渲染。
  端到端以真双 sidecar 集成测试实测为准，不拿模拟数字冒充
  真机：2026-12-23 本机双 sidecar 双 core（回环）聊天
  队员→队长长轮询唤醒 20 轮 avg 60ms / p95 103ms（含队员机
  代理与队长机落盘；真 LAN 两台机器待 Avery 实机验）。

## 4. 测试

- Rust：`crates/memchain-team/src/collab.rs` 单测——权限矩阵、
  reducer 收敛（乱序/重复/多成员同集合）、多成员同步延迟与
  一致性模拟（虚拟时钟下 seq 游标增量 vs 全量字节数）。
- 前端纯逻辑：`tests/team-collab.mjs`——reducer/增量合并/
  本地回显对账/防抖合并（编译 `app/src/lib/teamCollab.ts` 真跑）。
- 真集成：`tests/team-collab-e2e.mjs`——双 sidecar 双 core
  （队长机/队员机各一份数据目录）真 HTTP：建房/加入/资料/
  聊天长轮询延迟实测/分派/子任务/状态/远程越权拒绝/队长转让。
- 既有门禁契约：`tests/team-lan-address.mjs`（局域网放行面
  join/pull/push/invite，其余仍 403）。
- 好友直邀：`tests/team-invite-e2e.mjs`——双 sidecar 真 HTTP
  直发邀请到好友收件箱（去重/忽略/接受进房）、探活、公网
  邀请拒绝、解散后队员退出释放名额。邀请只进收件箱不自动
  进房，5 分钟过期，队长地址须局域网形（`memchain-team::invite`）。
