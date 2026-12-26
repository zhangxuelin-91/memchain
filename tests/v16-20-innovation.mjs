// V16-V20 创新机制单测+同题对照（mock，零模型调用）。
// 对照口径：同一合成输入，基线行为（无抖动/丢弃部分产出/
// 无证据链/无留出门）在本文件内复刻，量新机制增量。
import assert from 'node:assert';
import {
  jitteredCooldown, parseRetryAfterMs, resumePlan, salvagePartial,
  boardCheckpoint, checkpointValid, evidenceChainWp,
  narrationConfidence, overfitAudit, holdoutGate, makeVariants,
} from '../sidecar/innovation.mjs';
import { makeSuperBoard } from '../sidecar/super-board.mjs';
import { triageTask } from '../sidecar/strategy.mjs';
import { runWithFailover } from '../sidecar/failover.mjs';
import { createNarrator } from '../sidecar/narration.mjs';
import { readFileSync } from 'node:fs';

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log(`ok ${name}`); };

/* V16 稳定性 */
ok('抖动退避:同slot确定性、不同slot错开、封顶', () => {
  assert.equal(jitteredCooldown('a', 2), jitteredCooldown('a', 2));
  const vals = new Set(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']
    .map((s) => jitteredCooldown(s, 1)));
  assert.ok(vals.size >= 4, `错开不足 ${[...vals]}`);
  assert.ok(jitteredCooldown('a', 99) <= 600_000);
  // 对照：基线无抖动 6 路冷却期满同一时刻试探（碰撞=6），
  // 新机制同输入碰撞显著下降
  const base = new Set(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map(() => 60_000));
  console.log(`  对照 试探时刻种数 基线=${base.size} 新=${vals.size}`);
  assert.ok(vals.size > base.size);
});
ok('Retry-After 解析秒/毫秒/文本', () => {
  assert.equal(parseRetryAfterMs('Retry-After: 30'), 30_000);
  assert.equal(parseRetryAfterMs('retry after 500ms'), 500);
  assert.equal(parseRetryAfterMs('请等待 5 秒'), 5_000);
  assert.equal(parseRetryAfterMs('无提示'), 0);
});
ok('续跑计划:主/试探/替补三态永不无路', () => {
  const now = 1_000_000;
  assert.equal(resumePlan(['a', 'b'], { active: 'a' }, now).action, 'primary');
  assert.equal(resumePlan(['a', 'b'],
    { active: 'b', cooldownUntil: now - 1 }, now).action, 'probe');
  const r = resumePlan(['a', 'b'],
    { active: 'b', cooldownUntil: now + 30_000 }, now);
  assert.equal(r.action, 'substitute'); assert.equal(r.waitMs, 30_000);
  assert.equal(resumePlan([], {}, now).action, 'none');
});
ok('部分产出打捞:完整行保留、半截尾行丢弃', () => {
  const partial = 'FACT: 入口在 main | 证据：strings 输出\n'
    + 'INTENT[F1]: 检查校验函数\nFACT: 半截事';
  const s = salvagePartial(partial);
  assert.equal(s.lines.length, 2);
  assert.ok(s.droppedTail.includes('半截'));
  console.log(`  对照 打捞行数 基线(整段丢弃)=0 新=${s.lines.length}`);
});
ok('黑板检查点可校验、引用完整', () => {
  const b = makeSuperBoard('检查附件文件并运行验证脚本，拿到 flag');
  b.ingest('FACT: 文件是 ELF | 证据：file 输出 ELF 64-bit\nINTENT[F1]: 运行 checksec', '路1');
  const cp = boardCheckpoint(b.snapshot());
  assert.ok(checkpointValid(cp));
  assert.ok(cp.facts.length >= 2 && cp.intents.length >= 1);
  assert.ok(!checkpointValid({ v: 1, facts: [], intents: [] }));
});
ok('替补链集成:主挂切替补不中断、Retry-After 进冷却', async () => {});
{
  const state = {}; const health = {};
  const r = await runWithFailover({
    chain: ['primary-x', 'sub-y'], state, health,
    call: async (slot) => {
      if (slot === 'primary-x') {
        const e = new Error('模型接口 429：Retry-After: 90');
        e.status = 429; throw e;
      }
      return '替补产出 FACT: 已继续';
    },
  });
  assert.equal(r.slot, 'sub-y');
  assert.ok(state.cooldownUntil - Date.now() >= 85_000,
    'Retry-After 90s 应压过默认 60s 退避');
  console.log('ok 替补集成:429+Retry-After 切替补且冷却≥85s');
  pass++;
}

/* V18 播报+WP */
ok('证据链WP:目标←事实强度标注、无支撑明示', () => {
  const wp = evidenceChainWp({
    facts: [
      { id: 0, text: '题面' },
      { id: 1, text: '入口确认', evidence: 'grep 输出 main' },
      { id: 2, text: '猜测参数', evidence: null },
    ],
    intents: [{ id: 0, text: 'x', refs: [1] }],
    goal: { text: '结论', refs: [1, 2] },
  });
  assert.ok(wp.includes('工具实测') && wp.includes('无证据'));
  assert.ok(wp.includes('覆盖率 50%'));
  const bare = evidenceChainWp({ facts: [{ id: 0, text: 't' }],
    intents: [], goal: { text: 'g', refs: [] } });
  assert.ok(bare.includes('无支撑'));
});
ok('播报置信:无事实不装懂、实测占比明示', () => {
  assert.equal(narrationConfidence({ facts: [{ id: 0 }] }).pct, 0);
  const c = narrationConfidence({ facts: [
    { id: 1, evidence: 'curl 返回 200' }, { id: 2, evidence: null }] });
  assert.equal(c.pct, 50);
  const n = createNarrator({ lanes: ['主路'] });
  const frame = n.push({ type: 'start' });
  assert.ok(frame.narration.confidence.text.includes('尚无'));
});

/* V19 泛化 */
ok('过拟合审计:具体flag/单题文件告警、通用协议放行', () => {
  assert.ok(!overfitAudit('const x = "flag{abc12345xyz}";').pass);
  assert.ok(!overfitAudit("open('challenge-01.zip')").pass);
  assert.ok(overfitAudit(
    "const p = 'FACT: 事实 | 证据：工具输出，INTENT 必须引用已有事实，GOAL 须有支撑';").pass);
  // 自审本轮新增模块：不含具体题目内容
  const src = readFileSync(new URL('../sidecar/innovation.mjs', import.meta.url), 'utf8');
  const audit = overfitAudit(src);
  console.log(`  自审 innovation.mjs hits=${JSON.stringify(audit.hits)}`);
  assert.ok(audit.pass);
});
ok('留出门:训练涨留出崩被拦、双涨放行', () => {
  assert.ok(!holdoutGate({ trainBase: .5, trainNew: .9,
    holdBase: .5, holdNew: .3 }).pass);
  assert.ok(holdoutGate({ trainBase: .5, trainNew: .7,
    holdBase: .5, holdNew: .65 }).pass);
  assert.ok(holdoutGate({ trainBase: .5, trainNew: .55,
    holdBase: .5, holdNew: .5 }).pass);
});
ok('留出变体:分诊在同义/数值/乱序变体上不崩', () => {
  const task = '检查附件文件，运行脚本验证校验函数，读取 3 个参数后查找入口，目标 flag';
  const base = triageTask(task);
  let stable = 0;
  for (const v of makeVariants(task)) {
    const t = triageTask(v.text);
    if (t.solving === base.solving) stable++;
    console.log(`  变体 ${v.kind}: type=${t.type} solving=${t.solving}`);
  }
  assert.equal(stable, 3);
  const gate = holdoutGate({ trainBase: 1, trainNew: 1,
    holdBase: 1, holdNew: stable / 3 });
  assert.ok(gate.pass, gate.verdict);
});

console.log(`\nV16-V20 innovation: ${pass} 组全过（mock，零模型调用）`);
