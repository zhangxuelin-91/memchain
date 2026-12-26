// 忆链第9轮稳定性模拟故障实测（mock 明示：假时钟/脚本化模型，
// 不打真模型、不连真服务）。覆盖：停止不罚主选、Retry-After
// 限流冷却、健康冷却替补降序、降级路线规划、热更新不打断/
// 假更新显形、草稿崩溃恢复合并。
// 运行：node tests/stability-round9.mjs
import assert from 'node:assert';
import {
  attemptOrder, blankLaneState, parseRetryAfterMs, runWithFailover,
} from '../sidecar/failover.mjs';
import { planDegrade } from '../app/src/lib/degradePlan.ts';
import {
  fakeUpdateNotice, reloadDecision, reloadOutcome, shouldDeferReload,
  uiSignature,
} from '../app/src/lib/hotUpdate.ts';
import {
  decodeCrashDraft, encodeCrashDraft, mergeCrashDraft,
} from '../app/src/lib/draftCrash.ts';

let pass = 0;
const ok = (name, cond) => {
  assert(cond, name);
  pass++;
  console.log(`PASS ${name}`);
};
const MAIN = 'p1 / main-model';
const SUB = 'p2 / mini-flash';
let clock = Date.UTC(2026, 11, 27, 3, 30, 0);
const now = () => clock;

// --- 1 停止/参数问题不罚主选 ---
for (const [label, err] of [
  ['停止', Object.assign(new Error('已停止生成'), { reason: 'aborted' })],
  ['参数400', Object.assign(new Error('模型接口 400：bad'), { status: 400 })],
]) {
  const state = blankLaneState(MAIN);
  const health = {};
  const calls = [];
  let first = true;
  const call = async (slot) => {
    calls.push(slot);
    if (first) { first = false; throw err; }
    return 'FACT: 下一轮主选产出';
  };
  await assert.rejects(
    runWithFailover({ chain: [MAIN, SUB], state, health, call, now }));
  ok(`${label}后主选不进冷却`, state.active === MAIN
    && state.primaryFails === 0 && state.cooldownUntil === 0);
  ok(`${label}不记健康账`, !health[MAIN] || health[MAIN].fail === 0);
  const r = await runWithFailover(
    { chain: [MAIN, SUB], state, health, call, now });
  ok(`${label}下一轮仍走主选`, r.slot === MAIN && !calls.includes(SUB));
}

// --- 2 Retry-After 限流冷却 ---
ok('Retry-After 解析秒', parseRetryAfterMs('模型接口 429：x（Retry-After: 120s）') === 120_000);
ok('retry_after_ms 解析', parseRetryAfterMs('retry_after_ms=90500') === 90_500);
ok('Retry-After 封顶1h', parseRetryAfterMs('Retry-After: 99999s') === 3_600_000);
ok('无头返回0', parseRetryAfterMs('普通错误') === 0);
{
  const state = blankLaneState(MAIN);
  const health = {};
  const call = async (slot) => {
    if (slot === MAIN) {
      const e = new Error('模型接口 429：限流（Retry-After: 900s）');
      e.status = 429;
      throw e;
    }
    return 'FACT: 替补续跑';
  };
  const r = await runWithFailover(
    { chain: [MAIN, SUB], state, health, call, now });
  ok('429同轮切替补', r.slot === SUB);
  ok('冷却尊重Retry-After 900s（非60s退避）',
    state.cooldownUntil >= clock + 890_000);
  ok('健康冷却同步尊重Retry-After',
    health[MAIN].cooldownUntil >= clock + 890_000);
}

// --- 3 健康冷却替补降序 ---
{
  const chain = [MAIN, 'p2 / sub-a', 'p3 / sub-b'];
  const health = { 'p2 / sub-a': { cooldownUntil: clock + 60_000 } };
  const { order } = attemptOrder(chain, blankLaneState(MAIN), clock, health);
  ok('健康冷却替补排温暖替补后',
    order.join() === [MAIN, 'p3 / sub-b', 'p2 / sub-a'].join());
  const st = { ...blankLaneState(MAIN), active: 'p2 / sub-a',
    cooldownUntil: clock + 60_000 };
  const o2 = attemptOrder(chain, st, clock, health).order;
  ok('冷却期active替补健康冷却时让位温暖替补、主选垫底',
    o2.join() === ['p3 / sub-b', 'p2 / sub-a', MAIN].join());
}

// --- 4 降级路线规划 ---
{
  const base = {
    ownSlots: ['a / m1', 'b / m2', 'c / m3'],
    superSlots: ['team-super / mate1', 'team-super / mate2'],
    toolRan: false, aborted: false, connOnline: true,
    errorText: '超级智能体各路全部失败：路1 限流；路2 连接失败',
  };
  const stages = planDegrade(base);
  ok('超级失败→本机三路→单路',
    stages.length === 2 && stages[0].kind === 'own'
    && stages[0].slots.length === 3 && stages[1].kind === 'single'
    && stages[1].slots[0] === 'a / m1');
  ok('工具已执行不降级重试（防副作用重跑）',
    planDegrade({ ...base, toolRan: true }).length === 0);
  ok('用户停止不降级复活',
    planDegrade({ ...base, aborted: true }).length === 0);
  ok('本地断连不降级空转',
    planDegrade({ ...base, connOnline: false }).length === 0);
  ok('参数问题不降级',
    planDegrade({ ...base, errorText: '请求参数问题 400' }).length === 0);
  const ownOnly = planDegrade({ ...base, superSlots: [] });
  ok('本机三路失败→单路',
    ownOnly.length === 1 && ownOnly[0].kind === 'single');
  ok('本来单路无处可降',
    planDegrade({ ...base, ownSlots: ['a / m1'], superSlots: [] })
      .length === 0);
}

// --- 5 热更新不打断 / 假更新显形 ---
ok('生成中推迟reload', shouldDeferReload(
  { busyCount: 1, activeTag: 'BODY', activeEditable: false, dialogOpen: false }));
ok('输入中推迟reload', shouldDeferReload(
  { busyCount: 0, activeTag: 'TEXTAREA', activeEditable: false, dialogOpen: false }));
ok('弹窗开着推迟reload', shouldDeferReload(
  { busyCount: 0, activeTag: 'BODY', activeEditable: false, dialogOpen: true }));
ok('空闲可reload', !shouldDeferReload(
  { busyCount: 0, activeTag: 'BODY', activeEditable: false, dialogOpen: false }));
ok('版本一致不reload', reloadDecision('0.5.9', '0.5.9', 0) === 'none');
ok('新版首次reload', reloadDecision('0.5.8', '0.5.9', 0) === 'reload');
ok('刷新2次仍旧版→giveup明示', reloadDecision('0.5.8', '0.5.9', 2) === 'giveup');
ok('假更新文案明说不是已更新',
  fakeUpdateNotice('0.5.8', '0.5.9').includes('不是已更新'));
{
  const sigOld = uiSignature(['/assets/app-aaa.js', '/assets/app-aaa.css']);
  const sigNew = uiSignature(['/assets/app-bbb.js', '/assets/app-bbb.css']);
  ok('reload后资产签名变=真更新',
    reloadOutcome({ version: '0.5.9', sig: sigOld }, '0.5.9', sigNew) === 'landed');
  ok('reload后签名没变=假更新stale',
    reloadOutcome({ version: '0.5.9', sig: sigOld }, '0.5.9', sigOld) === 'stale');
}

// --- 6 草稿崩溃恢复合并 ---
{
  // 模拟：防抖全量草稿是旧文本，崩溃小键是最后输入
  const drafts = new Map([['s1', { text: '旧草稿', attachments: [] }]]);
  const crash = decodeCrashDraft(encodeCrashDraft('s1', '旧草稿+最后几字', clock));
  ok('崩溃小键覆盖防抖旧草稿',
    mergeCrashDraft(drafts, crash, (text) => ({ text, attachments: [] }))
    && drafts.get('s1').text === '旧草稿+最后几字');
  // 全量草稿损坏（空表）时小键救回
  const drafts2 = new Map();
  mergeCrashDraft(drafts2, crash, (text) => ({ text, attachments: [] }));
  ok('全量损坏靠小键救回当前草稿',
    drafts2.get('s1')?.text === '旧草稿+最后几字');
  // 已清空/已发送：小键空文本清残留防复活
  const drafts3 = new Map([['s1', { text: '已发送残留', attachments: [] }]]);
  mergeCrashDraft(drafts3,
    decodeCrashDraft(encodeCrashDraft('s1', '', clock)),
    (text) => ({ text, attachments: [] }));
  ok('已发送草稿不复活', !drafts3.has('s1'));
  ok('超长文本不进同步小键',
    encodeCrashDraft('s1', 'x'.repeat(200_001), clock) === null);
  ok('损坏小键安全忽略', decodeCrashDraft('{bad json') === null);
}

console.log(`\nstability-round9 mock: ${pass} passed, 0 failed`);
