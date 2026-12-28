// 禁无证据判无解 + 提速文献机制验证（2026-12-28）：
// 侦察画像先行/假设锦标赛/Observer 纠偏/工具输出摘要/
// 零突破换路/结论证据门控，跨题型多场景断言；末尾同题
// 对照墙钟（mock 明示口径：旧机制=判无解即收尾，新机制=
// 门控拦截+换路再跑；延迟为模拟常量，只证机制行为与
// 相对开销，不冒充真模型速度）。
// 运行：node tests/solution-gate-contract.mjs
import { makeSuperBoard } from '../sidecar/super-board.mjs';
import {
  detectNoSolutionClaim, assessNoSolutionEvidence,
  guardConclusion, shouldPivot, reconProfile,
  tournamentIntents, observerHints, summarizeToolOutput,
} from '../sidecar/solution-gate.mjs';

let pass = 0, fail = 0;
const t = (n, ok, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'ok ' : 'FAIL '}${n}${extra ? ` ${extra}` : ''}`);
};

// 1 假无解拦截：FACT/GOAL 判无解不入板、补换路意图
{
  const b = makeSuperBoard('RSA 加密题求 flag');
  const factsBefore = b.snapshot().facts.length;
  const intentsBefore = b.snapshot().intents.length;
  b.ingest('FACT: 此题无解 | 证据：试了半天', '路1');
  const snap = b.snapshot();
  t('假无解 FACT 被拦截不入板',
    snap.facts.length === factsBefore
    && !snap.facts.some(f => f.text.includes('无解')));
  t('拦截后自动补换思路意图',
    snap.intents.length > intentsBefore
    && snap.intents.some(i => i.text.includes('出题人角度')));
  b.ingest('GOAL[F1]: 没有解，放弃', '路2');
  t('假无解 GOAL 不早停', !b.goal);
}
// 2 跨题型判无解措辞都拦（通用非特定题）
for (const [name, text] of [
  ['crypto', '结论：不存在解法'],
  ['pwn', '这道题无法解出'],
  ['web', '没有办法拿到 flag'],
  ['en', 'There is no solution'],
  ['reverse', '该题不可解'],
]) t(`判无解识别 ${name}`, !!detectNoSolutionClaim(text));
// 3 不误拦：否定之否定/方向级排除/示例
for (const [name, text] of [
  ['不是无解', '不是无解，还没试完关键点'],
  ['方向级', '此路无解，换假设继续'],
  ['未突破', '未突破不等于无解，下一步换入口'],
  ['示例', '例如输出无解时要换思路'],
]) t(`不误拦 ${name}`, !detectNoSolutionClaim(text));
// 4 汇总门控：证据不齐改写未突破，无断言残留
{
  const board = { facts: [{ id: 0, text: '题' },
    { id: 1, text: 'f', evidence: '工具' }],
    intents: [{ done: false }], toolEvents: [] };
  const g = guardConclusion('试过了，此题无解。', board);
  t('汇总判无解证据不齐被改写',
    g.intercepted && g.text.includes('未突破')
    && g.text.includes('结论门控'));
  t('改写后无判无解断言残留',
    !detectNoSolutionClaim(g.text.replace('不下否定结论', '')));
}
// 5 证据齐备放行并附穷尽清单
{
  const board = {
    facts: [0, 1, 2, 3, 4].map(id => ({ id, text: `f${id}`,
      evidence: id ? '工具关键行' : '' })),
    intents: [{ done: true },
      { eliminated: '探针证伪该方向' }, { done: true }],
    toolEvents: [{}, {}, {}],
  };
  const a = assessNoSolutionEvidence(board);
  t('穷尽证据评估通过', a.allowed, JSON.stringify(a.missing));
  const g = guardConclusion('已穷尽，此题无解。', board);
  t('证据齐否定结论附清单放行',
    !g.intercepted && g.text.includes('否定结论证据清单'));
}
// 6 零突破换路判定
t('零突破应换路', shouldPivot({ claimable: 0, evidencedRounds: [1, 1] }));
t('有新事实不换路', !shouldPivot({ claimable: 2, evidencedRounds: [1, 2] }));
t('已达成不换路', !shouldPivot({ goal: true, claimable: 0 }));
{
  const b = makeSuperBoard('web 注入题');
  const n = b.addPivotIntents();
  t('addPivotIntents 新增互斥方向', n >= 3, `新增 ${n}`);
}
// 7 侦察画像先行 + 假设锦标赛
{
  const p = reconProfile('RSA 加密 n=123 附件 chall.py 求 flag{x}');
  t('侦察画像定型 crypto', p.category === 'crypto'
    && p.text.includes('子目标'));
  const b = makeSuperBoard('pwn 溢出题 checksec 看保护');
  b.seedReconTournament();
  const snap = b.snapshot();
  t('画像事实开局入板',
    snap.facts.some(f => f.source === 'recon'));
  t('假设锦标赛三路开局',
    snap.intents.filter(i => i.source === 'tournament').length === 3);
  t('锦标赛意图可证伪',
    tournamentIntents(p, 1).every(i => i.text.includes('证伪条件')));
}
// 8 Observer 纠偏触发条件
{
  const hints = observerHints(
    { facts: [{ id: 0 }], intents: [] },
    { roundsNoNewFact: 2, totalRounds: 3, toolRounds: 0 });
  t('Observer 停滞+空转纠偏', hints.length >= 2, hints.join('；'));
  const none = observerHints(
    { facts: [{ id: 1, evidence: 'x' }],
      intents: [{ text: '方向甲' }] },
    { roundsNoNewFact: 0, totalRounds: 1, toolRounds: 1 });
  t('Observer 正常推进不打扰', none.length === 0);
}
// 9 工具输出摘要先行：关键行保留、丢弃明示、预算封顶
{
  const long = Array.from({ length: 400 },
    (_, i) => `noise ${i} ${'x'.repeat(40)}`)
    .concat(['flag{keep_me}', 'Error: boom at 0xdeadbeef'])
    .join('\n');
  const s = summarizeToolOutput(long, 1200);
  t('摘要保留关键行', s.text.includes('flag{keep_me}')
    && s.text.includes('0xdeadbeef'));
  t('摘要丢弃明示+哈希', s.dropped > 0 && s.text.includes(s.hash));
  t('摘要预算封顶', s.text.length <= 1200, `${s.text.length}`);
  const b = makeSuperBoard('misc 题');
  b.ingest(`FACT: 关键事实 | 证据：工具行\n${long}`, '路1');
  t('长产出协议行保留入板',
    b.snapshot().facts.some(f => f.text.includes('关键事实')));
}

// 10 同题对照墙钟（mock 明示）：同一场景、同一 mock 路
// 延迟/ token 计数。旧机制：首轮判无解即收尾（假阴性）。
// 新机制：门控拦截→换路意图→次轮命中新事实。墙钟为
// 本机实测脚本耗时，mock 延迟常量相同；结论只证机制
// 行为（旧=错误收尾，新=继续并命中）与相对开销。
const MOCK_LANE_MS = 30;
const lane = (tokens) => new Promise(r =>
  setTimeout(() => r(tokens), MOCK_LANE_MS));
async function oldMechanism() {
  const t0 = Date.now(); let tokens = 0, facts = 0;
  tokens += await lane(800); // 首轮：判无解
  const conclusion = '此题无解';
  return { wallMs: Date.now() - t0, tokens, facts,
    solved: false, conclusion };
}
async function newMechanism() {
  const t0 = Date.now(); let tokens = 0;
  const b = makeSuperBoard('同题：RSA 参数异常求 flag');
  tokens += await lane(800); // 首轮同产出：判无解
  b.ingest('FACT: 此题无解 | 证据：试了', '路1');
  const intercepted = !b.snapshot().facts
    .some(f => f.text.includes('无解'));
  tokens += await lane(600); // 换路轮：关键点探针命中
  b.ingest('FACT: 模数两素数接近可分解 | 证据：工具输出差值小', '路2');
  const facts = b.snapshot().facts
    .filter(f => f.id > 0 && f.evidence
      && f.source === '路2').length;
  return { wallMs: Date.now() - t0, tokens, facts,
    solved: intercepted && facts > 0,
    conclusion: intercepted ? '未突破→换路命中新事实' : '未拦截' };
}
const oldR = await oldMechanism();
const newR = await newMechanism();
console.log(`\n同题对照（mock 口径，mock 路延迟 ${MOCK_LANE_MS}ms/轮，`
  + 'token 为 mock 计数，非真模型）：');
console.log(`旧机制 墙钟 ${oldR.wallMs}ms token ${oldR.tokens} `
  + `新事实 ${oldR.facts} 结论「${oldR.conclusion}」解出=${oldR.solved}`);
console.log(`新机制 墙钟 ${newR.wallMs}ms token ${newR.tokens} `
  + `新事实 ${newR.facts} 结论「${newR.conclusion}」解出=${newR.solved}`);
t('对照：旧机制假无解错误收尾', !oldR.solved && oldR.facts === 0);
t('对照：新机制拦截并换路命中', newR.solved && newR.facts >= 1);
t('对照：新机制多花一轮换正确结论（墙钟/token 明示）',
  newR.wallMs >= oldR.wallMs && newR.tokens > oldR.tokens);

console.log(`\nsolution-gate-contract ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
