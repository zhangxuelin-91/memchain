# 领域知识库

首次进入软件时选择 2 个使用领域（可跳过，设置 → 通用随时改）。
每轮对话，core 按本轮问题在所选领域知识包内检索最相关的行业
条目（最多 4 条、约 2600 字预算），与长期记忆并列注入 system，
让通用模型带上该领域的行话、方法论与检查清单作答；无命中不硬塞。

## 结构

- `crates/memchain-knowledge`：零依赖 Rust crate。
  - `DOMAINS`：12 个领域（编程开发 / CTF 攻防 / 网络安全 / 数据分析 /
    AI 与大模型 / 产品设计 / 写作办公 / 学习考试 / 商业运营 /
    硬件嵌入式 / 运维云计算 / 自媒体创作）。
  - `Entry { domain, title, keywords, body, steps }`：行业 skill 级条目，
    body 讲原理/坑/判断标准，steps 给可执行清单。
  - 首批 150 条（每领域 12–13 条），在 `src/entries_a.rs` /
    `src/entries_b.rs` 静态编译进 core，离线可用。
  - `search()`：关键词加权 + 中文二元组重叠打分，毫秒级；
    `injection_block()` 生成注入块。
- core op：`knowledge.domains`（清单+条目数）、`knowledge.search`
  （body `{domains, q, limit}`）；sidecar 路由
  `GET /api/knowledge/domains`、`POST /api/knowledge/search`。
- `chat.send` body 带 `domains: [id, id]` 时自动检索注入；
  旧 core 忽略未知字段，界面热更新先行不报错，知识注入随
  0.3.57 安装包生效。
- 前端：`lib/domains.ts` 目录镜像 + `components/DomainPicker.tsx`
  （首次引导弹窗 + 设置共用网格），选择存 localStorage
  `memchain-domains`（跳过也记完成，不重复弹）。

## 扩充

往 `entries_*.rs` 加条目即可（测试会校验每领域条目数与字段完整）。
后续可做在线知识包更新（热更新包下发条目 JSON）与用户自建条目，
结构已预留 domain/title/keywords/body/steps 五字段。

## 定位：主做推理

忆链不拼模型参数，拼推理链。DeepSeek 等模型单打独斗的短板——
领域行话不熟、验证习惯弱、旧错误反复犯、长任务跑偏——用四件套补：
领域知识库（方法论注入）+ 多智能体商讨/挑错/裁决 + 记错本纠正
优先 + TAG/RAG/SLC 分层记忆。知识注入块自带推理脚手架
（拆解→推导→自检反例/边界→结论标不确定），多智能体任务同样
注入，提案/挑错/裁决共用同一套检查清单。

对比海外智能体（Claude Code / Codex / Cursor / Devin 等）：
它们强在单模型编码与工具链，短板是记忆不可见不可审计、错了
不记账、无领域知识包、团队无法治理、换模型丢上下文。忆链的
差异点正是把推理过程做成可审计的链：记忆节点可看可改、
记错本防重犯、领域知识可检索注入、队长权威协同、换模型不换记忆。
