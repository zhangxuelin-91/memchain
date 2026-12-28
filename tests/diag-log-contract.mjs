// 诊断日志契约：脱敏/分类/摘要/时间线/协同/单文件结构。
import assert from 'node:assert';
import {
  buildDiagLog, classifyTraceEvent, diagFilename, redactText,
  redactValue, renderDiagLog, toolMsFromText,
} from '../app/src/lib/diagLog.ts';

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log(`ok ${name}`); };

ok('脱敏密钥形态', () => {
  const s = redactText('key sk-abcdefgh12345678 Bearer abcdefgh1234 '
    + 'api_key=zzz999 token: qqq111 flag{real_flag_here} '
    + 'NSSCTF{abc123} mail avery123@qq.com');
  assert(!s.includes('sk-abcdefgh'));
  assert(!s.includes('abcdefgh1234'));
  assert(!s.includes('zzz999') && !s.includes('qqq111'));
  assert(!s.includes('real_flag_here') && !s.includes('abc123'));
  assert(s.includes('flag{«已脱敏»}'));
  assert(!s.includes('avery123'));
});
ok('脱敏敏感字段整值', () => {
  const v = redactValue({ apiKey: 'x', sealed: 'y', nested: { token: 'z', keep: '模型名' } });
  assert.equal(v.apiKey, '«已脱敏»');
  assert.equal(v.sealed, '«已脱敏»');
  assert.equal(v.nested.token, '«已脱敏»');
  assert.equal(v.nested.keep, '模型名');
});
ok('事件分类', () => {
  assert.equal(classifyTraceEvent('tool', '工具 run_command 46s'), 'tool');
  assert.equal(classifyTraceEvent('x', '副2 长尾剪枝 180s 放弃'), 'prune');
  assert.equal(classifyTraceEvent('x', '结论：本题无解'), 'no-solution');
  assert.equal(classifyTraceEvent('x', '模型调用超时失败'), 'error');
});
ok('工具耗时抽取', () => {
  assert.equal(toolMsFromText('工具 46s'), 46000);
  assert.equal(toolMsFromText('耗时 1.2s'), 1200);
  assert.equal(toolMsFromText('recon 44ms'), 44);
  assert.equal(toolMsFromText('无耗时'), null);
});
ok('文件名', () => {
  assert.match(diagFilename(new Date(2026, 11, 28, 9, 16, 5)),
    /^memchain-diag-20261228-091605\.json$/);
});

const t0 = 1_700_000_000_000;
const input = {
  exportedAt: t0 + 600_000,
  health: { ok: true, version: '0.6.9', core: true, shellVersion: '0.6.9' },
  sessionId: 's1', sessionTitle: '测试题',
  messages: [
    { role: 'user', text: '解题 sk-secretsecret123', created: t0 },
    { role: 'assistant', text: '未突破', created: t0 + 500_000,
      usage: { prompt: 1000, reply: 2000, total: 3000, estimated: false },
      trace: { startedAt: t0, endedAt: t0 + 500_000, events: [
        { kind: 'tool', text: '工具 recon_file 工具 2s', at: t0 + 1000 },
        { kind: 'tool', text: '工具 run_command 工具 46s', at: t0 + 50_000 },
        { kind: 'lane', text: '副2 长尾剪枝 180s 放弃', at: t0 + 230_000 },
        { kind: 'lane', text: '副2 长尾剪枝 180s 放弃', at: t0 + 231_000 },
        { kind: 'lane', text: '副2 长尾剪枝 180s 放弃', at: t0 + 232_000 },
        { kind: 'error', text: '模型调用超时失败', at: t0 + 300_000 },
        { kind: 'final', text: '结论本题无解', at: t0 + 500_000 },
      ] } },
  ],
  nodes: [{ id: 'n1', title: 'x', body: '', kind: 'TAG 关键点', tags: [],
    keys: [], score: 90, layer: 'L1', parent: null, created: t0 }],
  board: { seq: 9,
    facts: [{ id: 1, text: 'F1', source: '副1', evidence: '工具输出' },
      { id: 2, text: 'F2', source: '副2', evidence: null, refuted: true }],
    intents: [{ id: 1, text: 'I1', refs: [1], source: '主',
      eliminated: '证伪', claimedBy: null, done: false, doneBy: null }],
    hints: [], rejected: ['无证据结论被拒'], goal: null },
  lanes: { lanes: [{ lane: '副1', model: 'kimi', tokens: 66925,
      rate1s: 0, rate5s: 100, elapsedSecs: 572, estimated: false,
      done: false, failed: false, phase: '商讨第5轮',
      reasoningTokens: 37714, toolSecs: 46, modelSecs: 465 }],
    totalTokens: 66925, aggRate1s: 0, aggRate5s: 100,
    elapsedSecs: 572, estimated: false, active: true },
  teamRole: 'captain',
  teamEvents: [
    { seq: 1, type: 'super-request', memberId: 'member-x', at: t0 + 10_000,
      payload: { models: ['a', 'b'], sealed: 'should-hide' } },
    { seq: 2, type: 'super-response', memberId: 'member-x',
      at: t0 + 12_000, payload: { accepted: true, token: 'hide-me' } },
    { seq: 3, type: 'super-revoke', memberId: 'captain',
      at: t0 + 400_000, payload: {} },
  ],
  errors: [{ at: t0 + 310_000, kind: 'window-error', text: 'boom' }],
};

ok('摘要结论数', () => {
  const d = buildDiagLog(input);
  assert.equal(d.schema, 'memchain-diag/1');
  assert.equal(d.summary.wallMs, 500_000);
  assert.equal(d.summary.toolCalls, 2);
  assert.equal(d.summary.toolMsKnown, 48_000);
  assert.equal(d.summary.slowestTools[0].toolMs, 46_000);
  assert.equal(d.summary.pruneEvents, 3);
  assert.equal(d.summary.noSolutionEvents, 1);
  assert.equal(d.summary.errorEvents, 2); // trace 错误 + 前端错误
  assert.equal(d.summary.tokens.laneTotal, d.summary.lanes.totalTokens);
  assert.equal(d.summary.tokens.reply, d.summary.lanes.totalTokens);
  assert.ok(d.summary.tokens.total >= d.summary.lanes.totalTokens);
  assert.equal(d.summary.lanes.count, 1);
  assert.equal(d.summary.lanes.rows[0].toolSecs, 46);
  assert.equal(d.summary.board.facts, 2);
  assert.equal(d.summary.board.factsRefuted, 1);
  assert.equal(d.summary.board.intentsEliminated, 1);
  assert.equal(d.summary.team.eventsByType['super-request'], 1);
  assert.equal(d.summary.repeated[0].count, 3);
  assert(d.summary.stalls[0].gapMs >= 180_000);
});
ok('时间线统一排序带间隔', () => {
  const d = buildDiagLog(input);
  const ats = d.timeline.map((e) => e.at);
  assert.deepEqual(ats, [...ats].sort((a, b) => a - b));
  assert(d.timeline.some((e) => e.kind === 'team'
    && e.source === 'team:super-request'));
  assert(d.timeline.every((e) => typeof e.gapMs === 'number'));
});
ok('全文件无密钥', () => {
  const s = renderDiagLog(input);
  for (const secret of ['sk-secretsecret123', 'should-hide', 'hide-me']) {
    assert(!s.includes(secret), `泄漏 ${secret}`);
  }
  JSON.parse(s); // 单文件合法 JSON
});
ok('空输入不崩明说', () => {
  const d = buildDiagLog({});
  assert.equal(d.summary.wallMs, null);
  assert.equal(d.summary.lanes, null);
  assert.equal(d.timeline.length, 0);
});

console.log(`diag-log-contract ${pass}/${pass} pass`);
