// 0.7.21 三分片稳定前缀缓存契约：系统提示/任务卡/黑板
// 账本只追加、动态尾部、缓存命中计量归一（无 GLM 分支）。
import { readFileSync } from 'node:fs';
import {
  assemblePromptShards, cacheUsageText, commonPrefixChars,
  normalizeCacheUsage, shardMetaOf,
} from '../sidecar/prompt-cache.mjs';
import {
  BOARD_PROTOCOL, METHODOLOGY, bootstrapPrompt, explorePrompt,
  makeSuperBoard, reasonPrompt,
} from '../sidecar/super-board.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`ok ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${detail}`); }
};

// 1 三分片顺序与共享前缀：不同路（职责/intent 不同）
// 公共前缀覆盖系统+任务+账本，动态尾部才分叉
{
  const b = makeSuperBoard('总任务题面XYZ 解题拿 flag');
  b.ingest('FACT: 入口 a.py | 证据：grep 命中第3行\nINTENT[F1]: 活方向\nINTENT[F1]: 死方向', 'bootstrap');
  const shards = b.renderCacheShards();
  const pExplore = explorePrompt({ id: 0, text: '活方向' }, shards, []);
  const pReason = reasonPrompt('总任务题面XYZ 解题拿 flag', shards, []);
  const pBoot = bootstrapPrompt('总任务题面XYZ 解题拿 flag', []);
  for (const [name, p] of [['explore', pExplore], ['reason', pReason], ['bootstrap', pBoot]]) {
    check(`${name} 三分片头齐全`, p.includes('【分片1·系统提示')
      && p.includes('【分片2·任务卡') && p.includes('【动态尾部'));
    check(`${name} 系统分片含方法论+协议`,
      p.includes(METHODOLOGY) && p.includes(BOARD_PROTOCOL));
    check(`${name} 入帽`, p.length <= 4000, `${p.length}`);
  }
  check('explore/reason 含黑板分片', pExplore.includes('【分片3·黑板摘要')
    && pReason.includes('【分片3·黑板摘要'));
  const meta = shardMetaOf(pExplore);
  check('分片计量反解', meta && meta.stablePrefixChars > 600
    && meta.tailChars > 0, JSON.stringify(meta));
  const common = commonPrefixChars(pExplore, pReason);
  check('跨路公共前缀覆盖稳定分片', common >= meta.stablePrefixChars - 2,
    `common=${common} stable=${meta.stablePrefixChars}`);
  check('任务卡只出现一次（F0 不重复塞）',
    pExplore.split('总任务题面XYZ').length - 1 === 1);
}

// 2 账本只追加：淘汰/证伪/认领/补证据不改旧行，
// 状态只进动态尾部；新事实追加在旧账本之后
{
  const b = makeSuperBoard('题面ABC');
  b.ingest('FACT: 入口 a.py\nINTENT[F1]: 活方向\nINTENT[F1]: 死方向', 'bootstrap');
  const p1 = explorePrompt({ id: 0, text: '活方向' }, b.renderCacheShards(), []);
  b.claimNext('路2');
  b.ingest('ELIMINATE I1: 与实测矛盾\nFACT: 入口 a.py | 证据：grep 补证命中\nFACT: 新参数 n=42 | 证据：运行输出 n=42', 'reason');
  const p2 = explorePrompt({ id: 0, text: '活方向' }, b.renderCacheShards(), []);
  const ledgerOf = p => p.slice(p.indexOf('【分片3'), p.indexOf('【动态尾部'));
  check('旧账本行逐字保留（淘汰/认领/补证据不回写）',
    ledgerOf(p2).startsWith(ledgerOf(p1).trimEnd().slice(0, -0) || ledgerOf(p1))
    || ledgerOf(p2).includes('I1 [bootstrap→F1] 死方向\n'));
  check('账本行无状态标记', !ledgerOf(p2).includes('已淘汰')
    && !ledgerOf(p2).includes('认领中'));
  check('状态进动态尾部', p2.slice(p2.indexOf('【动态尾部'))
    .includes('已淘汰意图（勿复活）：I1'));
  check('补证据进尾部不改旧行', p2.includes('补证据')
    && ledgerOf(p2).includes('F1 [bootstrap] 入口 a.py（缺证据）'));
  const common = commonPrefixChars(p1, p2);
  const stable1 = shardMetaOf(p1).stablePrefixChars;
  check('相邻轮公共前缀=旧稳定前缀（只追加）',
    common >= stable1 - 2, `common=${common} stable1=${stable1}`);
}

// 3 Hint 进动态尾部：Hint 变化不打断稳定前缀
{
  const b = makeSuperBoard('题面DEF');
  b.ingest('FACT: 入口 b.py | 证据：ls 命中', 'bootstrap');
  const shards = b.renderCacheShards();
  const p1 = explorePrompt({ id: 0, text: '方向' }, shards, []);
  const p2 = explorePrompt({ id: 0, text: '方向' }, shards, ['[user] 先看入口']);
  check('Hint 只进尾部', p2.indexOf('先看入口') > p2.indexOf('【动态尾部'));
  check('Hint 变化公共前缀=稳定前缀',
    commonPrefixChars(p1, p2) >= shardMetaOf(p1).stablePrefixChars - 2);
}

// 4 帽仲裁：超帽只截分片尾部，头部稳定前缀保留，
// 截断注明在尾部、标记不带变量数字进前缀
{
  const { text, meta } = assemblePromptShards({
    system: '系'.repeat(500), taskCard: '任'.repeat(3000),
    board: '板'.repeat(3000), tail: '尾'.repeat(500), cap: 4000 });
  check('超帽总量入帽', text.length <= 4000, `${text.length}`);
  check('超帽标记截断分片', meta.truncated
    && meta.truncatedShards.length > 0, JSON.stringify(meta));
  check('动态尾部保留', text.includes('尾'.repeat(100)));
  const again = assemblePromptShards({
    system: '系'.repeat(500), taskCard: '任'.repeat(3000),
    board: '板'.repeat(3000) + '新事实追加', tail: '尾'.repeat(500),
    cap: 4000 });
  check('账本追加后公共前缀不回退',
    commonPrefixChars(text, again.text) >= meta.stablePrefixChars - 60,
    `${commonPrefixChars(text, again.text)} vs ${meta.stablePrefixChars}`);
}

// 5 缓存计量归一：OpenAI/DeepSeek/Anthropic 形制，
// 未上报不编造；无 GLM 专属分支
{
  const oai = normalizeCacheUsage({ prompt_tokens: 2000,
    prompt_tokens_details: { cached_tokens: 1500 } });
  check('OpenAI 形命中率', oai.cachedTokens === 1500
    && oai.cacheHitRate === 0.75 && oai.cacheMissTokens === 500);
  const ds = normalizeCacheUsage({ prompt_tokens: 2000,
    prompt_cache_hit_tokens: 1800, prompt_cache_miss_tokens: 200 });
  check('DeepSeek 形命中', ds.cachedTokens === 1800
    && ds.cacheMissTokens === 200);
  const anth = normalizeCacheUsage({ input_tokens: 300,
    cache_read_input_tokens: 1500, cache_creation_input_tokens: 200 });
  check('Anthropic 形总量相加', anth.promptTokens === 2000
    && anth.cachedTokens === 1500 && anth.cacheCreationTokens === 200);
  const none = normalizeCacheUsage({ prompt_tokens: 100 });
  check('未上报不编造', none.cachedTokens === null
    && none.cacheHitRate === null && !none.cacheReported);
  check('未上报上屏明示', cacheUsageText('路1', none).includes('未上报'));
  check('命中上屏文案', cacheUsageText('路1', oai,
    { promptTokens: 4000, cachedTokens: 3000, calls: 2 })
    .includes('1500/2000'));
  const src = readFileSync(new URL('../sidecar/prompt-cache.mjs',
    import.meta.url), 'utf8');
  check('无 GLM 专属分支', !/glm|zhipu|bigmodel/i.test(
    src.replace(/智谱 GLM 方案已剔除[^\n]*/, '')));
}

// 6 server 接线：lane 提示走 renderCacheShards、
// cache-hit 事件与分片计量上屏
{
  const side = readFileSync(new URL('../sidecar/server.mjs',
    import.meta.url), 'utf8');
  check('server explore/reason 走三分片账本',
    side.includes('reasonPrompt(task, board.renderCacheShards()')
    && side.includes('explorePrompt(it, board.renderCacheShards()'));
  check('server cache-hit 计量事件', side.includes("kind: 'cache-hit'")
    && side.includes('recordCacheUsage'));
  check('server 稳定前缀字数上屏', side.includes('stable_prefix_chars'));
  check('汇总/验证保留紧凑渲染', side.includes('summaryPrompt(board.renderCompact()')
    && side.includes('verifyPrompt(board.renderCompact())'));
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
