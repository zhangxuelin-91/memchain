// 三分片稳定前缀缓存拼装 + 缓存命中计量归一（0.7.21）。
// 布局（跨 provider 通用，不绑任何一家私有参数/字段分支）：
//   分片1 系统提示（方法论+协议，全路全轮逐字不变）
//   分片2 任务卡（F0 题面，任务内不变）
//   分片3 黑板摘要账本（事实/意图行只追加、旧行永不改写；
//          状态变化只进动态尾部，不回写账本行）
//   动态尾部（本路职责/intent/Hint/黑板状态，每轮可变）
// 依赖的是各家 OpenAI 兼容接口的自动前缀缓存（DeepSeek/
// OpenAI/Kimi/Qwen 等按最长公共前缀命中），不发 cache_control
// 等私有字段，未知 provider 也只是不命中、不报错。
// 智谱 GLM 方案已剔除：无 GLM 专属分支/字段/参数。
export const SHARD_HEADERS = {
  system: '【分片1·系统提示·稳定前缀】\n',
  task: '\n【分片2·任务卡·稳定前缀】\n',
  board: '\n【分片3·黑板摘要·只追加】\n',
  tail: '\n【动态尾部·本轮】\n',
};
// 截断标记恒定文案（不带原长/截断字数）：带变量数字的标记
// 拼进前缀会让每轮前缀在标记处分叉，缓存全失。
const CUT_NOTE = '\n…（超帽截断：稳定前缀保留头部，动态尾部保留尾部）…\n';

// 头尾保留截断：头部长度只由 cap 决定（append-only 内容
// 头部逐字稳定），尾部保本轮指令。cap<=0 返回空。
export function capKeepHeadTail(text, cap, tailReserve = 600) {
  const t = String(text ?? '');
  if (cap <= 0) return '';
  if (t.length <= cap) return t;
  if (cap <= CUT_NOTE.length + 20) return t.slice(0, cap);
  const keep = cap - CUT_NOTE.length;
  const tail = Math.min(tailReserve, Math.floor(keep / 2));
  const head = keep - tail;
  return t.slice(0, head) + CUT_NOTE + t.slice(t.length - tail);
}

// 三分片拼装。预算仲裁顺序（缓存友好）：
// 1) 分片1 全留（短且全路共享，截它等于全路缓存作废）；
// 2) 动态尾部预留 tailReserve（本轮指令不能丢）；
// 3) 分片2/3 按序占剩余预算，超限只截各自尾部（头部即
//    已缓存前缀，截尾不破坏已命中部分）；被截分片在动态
//    尾部恒定标记注明，不静默丢。
// 返回 {text, meta}：meta 供计量事件上屏（各分片字数、
// 稳定前缀字数、是否截断），不进提示正文。
export function assemblePromptShards({
  system = '', taskCard = '', board = '', tail = '',
  cap = 4000, tailReserve = 900,
} = {}) {
  const sys = String(system ?? '');
  const task = String(taskCard ?? '');
  const brd = String(board ?? '');
  const tal = String(tail ?? '');
  const head1 = SHARD_HEADERS.system + sys;
  // 尾部实际占用：预留与尾长取小，但尾本身超预留时先截尾
  // 头部保指令开头（职责/intent 在尾首）。
  const tailBudget = Math.min(tal.length, Math.max(0, tailReserve));
  const tailKept = tal.slice(0, tailBudget);
  const tailCut = tal.length > tailKept.length;
  const tailBlock = tal ? SHARD_HEADERS.tail + tailKept : '';
  let budget = cap - head1.length - tailBlock.length;
  const cuts = [];
  const take = (label, header, body) => {
    if (!body) return '';
    const room = budget - header.length;
    if (room <= 0) { cuts.push(label); return ''; }
    const kept = body.slice(0, room);
    if (kept.length < body.length) cuts.push(label);
    budget -= header.length + kept.length;
    return header + kept;
  };
  const taskBlock = take('任务卡', SHARD_HEADERS.task, task);
  const boardBlock = take('黑板摘要', SHARD_HEADERS.board, brd);
  const stable = head1 + taskBlock + boardBlock;
  const cutNote = cuts.length || tailCut
    ? `\n（提示帽 ${cap} 字：${[...cuts, ...(tailCut ? ['动态尾部'] : [])].join('/')}已截尾，稳定前缀头部保留）`
    : '';
  const text = stable + tailBlock + cutNote;
  return {
    text: text.length <= cap ? text : capKeepHeadTail(text, cap),
    meta: {
      cap,
      systemChars: head1.length,
      taskChars: taskBlock.length,
      boardChars: boardBlock.length,
      tailChars: tailBlock.length + cutNote.length,
      stablePrefixChars: stable.length,
      totalChars: Math.min(text.length, cap),
      truncated: cuts.length > 0 || tailCut,
      truncatedShards: cuts,
    },
  };
}

// 从已拼装文本反解分片字数（server 计量事件上屏用；
// 非三分片文本返回 null，不冒充分片数据）。
export function shardMetaOf(text) {
  const t = String(text ?? '');
  const i1 = t.indexOf(SHARD_HEADERS.system);
  if (i1 < 0) return null;
  const idx = [SHARD_HEADERS.task, SHARD_HEADERS.board, SHARD_HEADERS.tail]
    .map(h => t.indexOf(h, i1 + SHARD_HEADERS.system.length));
  const tailAt = idx[2];
  const stableEnd = tailAt >= 0 ? tailAt : t.length;
  return {
    systemChars: (idx[0] >= 0 ? idx[0] : idx[1] >= 0 ? idx[1] : stableEnd) - i1,
    taskChars: idx[0] >= 0
      ? (idx[1] >= 0 ? idx[1] : stableEnd) - idx[0] : 0,
    boardChars: idx[1] >= 0 ? stableEnd - idx[1] : 0,
    tailChars: tailAt >= 0 ? t.length - tailAt : 0,
    stablePrefixChars: stableEnd - i1,
    totalChars: t.length,
  };
}

// 两串最长公共前缀字数（计量/测试：相邻轮次前缀稳定度）。
export function commonPrefixChars(a, b) {
  const x = String(a ?? ''), y = String(b ?? '');
  const n = Math.min(x.length, y.length);
  let i = 0;
  while (i < n && x[i] === y[i]) i++;
  return i;
}

const num = v => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
};

// usage 缓存字段归一（跨 provider 通用形制，无厂商分支）：
// - OpenAI/Kimi/Qwen 等：prompt_tokens_details.cached_tokens
// - DeepSeek：prompt_cache_hit_tokens / prompt_cache_miss_tokens
// - Anthropic 兼容网关：cache_read_input_tokens /
//   cache_creation_input_tokens（input_tokens 为未缓存部分）
// - 通用顶层：cached_tokens / cache_read_tokens
// 上游没报缓存字段时 cachedTokens=null（未上报≠0 命中，
// 上屏明示，不编造）。promptTokens 缺失时用 hit+miss 兜底。
export function normalizeCacheUsage(usage) {
  const u = usage && typeof usage === 'object' ? usage : {};
  const details = u.prompt_tokens_details || u.input_tokens_details || {};
  const cached = num(details.cached_tokens)
    ?? num(u.prompt_cache_hit_tokens)
    ?? num(u.cache_read_input_tokens)
    ?? num(u.cached_tokens)
    ?? num(u.cache_read_tokens);
  const miss = num(u.prompt_cache_miss_tokens);
  const creation = num(u.cache_creation_input_tokens)
    ?? num(details.cache_creation_tokens)
    ?? num(u.cache_creation_tokens);
  let prompt = num(u.prompt_tokens) ?? num(u.input_tokens)
    ?? num(u.prompt) ?? null;
  if (prompt === null && cached !== null && miss !== null)
    prompt = cached + miss;
  // Anthropic 口径 input_tokens 不含缓存读/写：三者齐报时
  // 总输入 = input + cache_read + cache_creation。
  if (num(u.cache_read_input_tokens) !== null
      && num(u.input_tokens) !== null && miss === null
      && num(u.prompt_tokens) === null)
    prompt = num(u.input_tokens) + (cached || 0) + (creation || 0);
  const hitRate = cached !== null && prompt
    ? Math.min(1, cached / prompt) : null;
  return {
    promptTokens: prompt,
    cachedTokens: cached,
    cacheMissTokens: miss
      ?? (cached !== null && prompt !== null
        ? Math.max(0, prompt - cached) : null),
    cacheCreationTokens: creation,
    cacheHitRate: hitRate,
    cacheReported: cached !== null || creation !== null,
  };
}

// 缓存命中上屏文案（进度事件 text + 结构化字段同源）。
// agg 为本路/全路累计 {promptTokens, cachedTokens, calls}。
export function cacheUsageText(label, norm, agg = null) {
  if (!norm?.cacheReported)
    return `${label} 缓存命中：上游未上报缓存字段（不编造）`;
  const pct = norm.cacheHitRate === null ? '—'
    : `${Math.round(norm.cacheHitRate * 100)}%`;
  let s = `${label} 缓存命中 ${norm.cachedTokens ?? 0}`
    + `/${norm.promptTokens ?? '—'} 输入 token（${pct}）`;
  if (norm.cacheCreationTokens)
    s += `，新建缓存 ${norm.cacheCreationTokens}`;
  if (agg?.promptTokens > 0 && agg?.cachedTokens !== null
      && agg?.cachedTokens !== undefined)
    s += `；累计 ${agg.cachedTokens}/${agg.promptTokens}`
      + `（${Math.round(agg.cachedTokens / agg.promptTokens * 100)}%，${agg.calls || 0} 次调用）`;
  return s;
}
