// 模型替补 mock 实测：主模型中途掉线（429/超时/连接失败）→
// 同轮切替补继续产出 FACT 入黑板 → 冷却期粘性走替补 →
// 冷却期满试探失败冷却翻倍 → 试探连续成功 2 次换回 →
// 全替补都挂逐个列明报错不假装。假时钟，输出时间戳序列。
// 运行：node tests/failover-mock-e2e.mjs
import assert from 'node:assert';
import {
  blankLaneState, classifyError, healthScore, runWithFailover,
} from '../sidecar/failover.mjs';
import { makeSuperBoard } from '../sidecar/super-board.mjs';

const MAIN = 'p1 / main-model';
const SUB = 'p2 / mini-flash'; // 弱于主选：替补应标降级
let clock = Date.UTC(2026, 11, 27, 0, 30, 0);
const now = () => clock;
const ts = () => new Date(clock).toISOString().slice(11, 19);
const log = [];
const say = (msg) => { log.push(`[${ts()}] ${msg}`); };

// 脚本化 mock 模型：按 slot 队列返回/抛错，记录调用序列
const scripts = new Map([
  [MAIN, [
    { text: 'FACT: A 首轮事实 | 证据：mock' },
    { err: '模型接口 429：too many requests', status: 429 },
    { err: '请求超时 timeout', status: 408 },
    { text: 'FACT: F 试探恢复1 | 证据：mock' },
    { text: 'FACT: G 试探恢复2 | 证据：mock' },
    { text: 'FACT: H 换回后主模型产出 | 证据：mock' },
  ]],
  [SUB, [
    { text: 'FACT: B 替补同轮续跑 | 证据：mock' },
    { text: 'FACT: C 冷却期粘性替补 | 证据：mock' },
    { text: 'FACT: D 试探失败回替补 | 证据：mock' },
    { text: 'FACT: E 冷却翻倍期替补 | 证据：mock' },
  ]],
]);
const calls = [];
const call = async (slot) => {
  calls.push(`${ts()} ${slot}`);
  clock += 3_000; // 模拟 3s 延迟（健康账 latencyEma）
  const item = scripts.get(slot)?.shift();
  assert(item, `${slot} 脚本耗尽（多调了不该调的模型）`);
  if (item.err) {
    const e = new Error(item.err);
    e.status = item.status;
    throw e;
  }
  return item.text;
};

const board = makeSuperBoard('mock 解题任务');
const state = blankLaneState(MAIN);
const health = {};
const round = async (label, advanceMs) => {
  clock += advanceMs;
  const r = await runWithFailover({
    chain: [MAIN, SUB], state, health, call, now,
    onEvent: (ev) => say(`事件 ${ev.text}`),
  });
  for (const line of r.text.split('\n')) board.ingestLine(line, '路1');
  say(`${label} → 实际模型 ${r.slot}${r.degraded ? '（替补中·降级）' : ''}，产出入黑板`);
  return r;
};

say('开始：主选 p1/main-model，替补 p2/mini-flash');
let r = await round('第1轮 主模型正常', 0);
assert.equal(r.slot, MAIN);

r = await round('第2轮 主模型 429 限流', 10_000);
assert.equal(r.slot, SUB, '同轮切替补');
assert.equal(r.degraded, true, '弱替补标降级');
assert.equal(state.active, SUB);
assert(state.cooldownUntil > clock, '主选进冷却');

const callsBefore = calls.length;
r = await round('第3轮 冷却期内', 10_000);
assert.equal(r.slot, SUB);
assert(!calls.slice(callsBefore).some((c) => c.includes(MAIN)),
  '冷却期不撞主模型');

r = await round('第4轮 冷却期满试探主模型超时', 70_000);
assert.equal(r.slot, SUB, '试探失败同轮回替补不中断');
assert.equal(state.primaryFails, 2);
assert(state.cooldownUntil >= clock + 85_000
  && state.cooldownUntil <= clock + 155_000,
  '冷却翻倍到约120s（V16 抖动±25% 区间）');

r = await round('第5轮 翻倍冷却期内', 20_000);
assert.equal(r.slot, SUB);

r = await round('第6轮 试探主模型成功 1/2', 130_000);
assert.equal(r.slot, MAIN, '试探轮真用主模型');
assert.equal(state.active, SUB, '只成功 1 次不正式换回（滞回）');

r = await round('第7轮 试探主模型成功 2/2', 10_000);
assert.equal(r.slot, MAIN);
assert.equal(state.active, MAIN, '连续成功 2 次换回');
assert.equal(state.primaryFails, 0);

r = await round('第8轮 换回后', 10_000);
assert.equal(r.slot, MAIN);

// 黑板事实一条不丢：A-H 全在
const factTexts = board.facts.map((f) => f.text).join('\n');
for (const k of ['A 首轮', 'B 替补', 'C 冷却', 'D 试探失败',
  'E 冷却翻倍', 'F 试探恢复1', 'G 试探恢复2', 'H 换回后'])
  assert(factTexts.includes(k), `黑板缺事实 ${k}`);
say(`黑板事实 ${board.facts.length - 1} 条全保留（切换不丢上下文）`);

// 健康账：分类计数/成功率/延迟/健康分
assert.equal(health[MAIN].categories.rate_limit, 1);
assert.equal(health[MAIN].categories.timeout, 1);
assert.equal(health[MAIN].ok, 4);
assert.equal(health[SUB].ok, 4);
assert(health[MAIN].latencyEmaMs > 0);
say(`健康账 主选 ok=${health[MAIN].ok} fail=${health[MAIN].fail} `
  + `限流×${health[MAIN].categories.rate_limit} 超时×${health[MAIN].categories.timeout} `
  + `延迟EMA=${health[MAIN].latencyEmaMs}ms 健康分=${healthScore(health[MAIN], clock)}；`
  + `替补 ok=${health[SUB].ok} 健康分=${healthScore(health[SUB], clock)}`);
say(`调用序列：${calls.join(' | ')}`);

// 全替补都挂：逐个列明，不假装
const downState = blankLaneState(MAIN);
await assert.rejects(
  runWithFailover({
    chain: [MAIN, SUB], state: downState, health: {}, now,
    call: async (slot) => {
      const e = new Error(slot === MAIN
        ? '模型接口连接失败：ECONNREFUSED' : '模型接口 429：限流');
      throw e;
    },
  }),
  /全不可用.*连接失败.*限流/s,
);
say('全挂明示：主选连接失败+替补限流逐个列明，未假装成功');

// 已产出正文后失败不切换（防拼接/重复入板）
let subCalled = false;
await assert.rejects(
  runWithFailover({
    chain: [MAIN, SUB], state: blankLaneState(MAIN), health: {}, now,
    call: async (slot) => {
      if (slot === SUB) subCalled = true;
      const e = new Error('模型接口 500：server error');
      e.partial = true;
      throw e;
    },
  }),
  /500/,
);
assert.equal(subCalled, false);
say('已出正文不切换：部分产出保留，不拼接第二段');

// 参数问题不切换（切了也白切）
subCalled = false;
await assert.rejects(
  runWithFailover({
    chain: [MAIN, SUB], state: blankLaneState(MAIN), health: {}, now,
    call: async (slot) => {
      if (slot === SUB) subCalled = true;
      throw new Error('模型接口 400：bad request');
    },
  }),
  /400/,
);
assert.equal(subCalled, false);
assert.equal(classifyError(0, '模型接口连接失败'), 'network');
say('参数问题（400）不切换替补');

console.log(log.join('\n'));
console.log('FAILOVER MOCK E2E: ALL PASS');
