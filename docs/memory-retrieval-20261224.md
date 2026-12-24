# 记忆检索升级（0.3.90）参照与落地

参照（2026-12-24 查证）：
- N1nEmAn/nvwabase（女娲底座）：分层 fact-intent 图，title/summary/evidence 三层
  只注入摘要层、深度按需钻取；fact 不可变、intent 为边、状态由图结构编码；
  recall 语义检索复用经验；多 agent 共享一图、个体可死图存续。
  忆链对应：TAG 因果链+右栏关键点/SLC 分层已同构；本版补图邻居召回。
- Generative Agents / Mem0：score = 相关性 + 重要度 + 新近度融合。
  本版在词面/BM25/向量之上温和叠加重要度(score)与新近度(相对跨度衰减，
  查历史反转)，封顶 ±8% 不压证据。
- Zep/Graphiti：双时态边、矛盾失效不删除、BM25+向量+图遍历混合。
  忆链对应：时序取代+记错本拦截已同构；本版补图遍历邻居。
- Letta/MemGPT：core/recall/archival 三层分页。忆链对应 SLC L1/L2/L3。
- A-MEM：Zettelkasten 式互链。忆链对应 TAG/语义键邻居召回。

本版落地（crates/memchain-memory/src/search.rs）：
1. 重要度+新近度融合分；2. MMR 多样性重排防近重复占 TopK；
3. 图邻居召回：Top3 锚点共享 ≥2 TAG/语义键的节点衰减带回（vecSrc=graph-neighbor）。
未做：真 embedding 默认化（需用户配置）、双时态字段落库（大改攒批）、
跨会话全局图（作用域隔离优先，不串会话）。
