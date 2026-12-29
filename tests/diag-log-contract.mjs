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
  assert.equal(classifyTraceEvent('tool-done', '工具 run_command 完成（46s）'), 'tool');
  assert.equal(classifyTraceEvent('x', '副2 长尾剪枝 180s 放弃'), 'prune');
  assert.equal(classifyTraceEvent('final', '结论：本题无解'), 'no-solution');
  // G9：error 只认 tool-error/lane-failed，正文提失败不算
  assert.equal(classifyTraceEvent('tool-error', '工具 run_command 出错（1s）'), 'error');
  assert.equal(classifyTraceEvent('lane-failed', '副1 并行执行 失败（248s）'), 'error');
  assert.equal(classifyTraceEvent('tool-start',
    '调用工具 run_command {"timeout_ms":200000}'), 'tool');
  assert.equal(classifyTraceEvent('narration',
    '主路失败（原文：并行执行 失败），其余路继续。已用时 1656s。'), 'narration');
  assert.equal(classifyTraceEvent('step-done',
    'FACT: 调用两次超时，改用 python 解析'), 'model');
  // G9：非/不判无解与未突破不是判无解
  assert.equal(classifyTraceEvent('step-done',
    '淘汰弱假设，不扩大为整体判无解'), 'model');
  assert.equal(classifyTraceEvent('step-done',
    '动态分支未突破，非整体无解'), 'model');
  // thinking/播报提到工具不算工具调用
  assert.equal(classifyTraceEvent('thinking',
    '中途共享：主智能体 工具 run_command 结论入黑板'), 'model');
});
ok('工具耗时抽取只认完成文案', () => {
  assert.equal(toolMsFromText('工具 run_command 完成（46s）'), 46000);
  assert.equal(toolMsFromText('工具 write_file 完成（0s）已写入 x.py'), 0);
  assert.equal(toolMsFromText('工具 recon_file 完成（44ms）'), 44);
  assert.equal(toolMsFromText('工具 46s'), 46000); // 旧式完成简写
  // G8 回归：已用时是整轮墙钟、timeout_ms 是参数上限，
  // 耗时/用时泛称与裸 ms 都不是工具完成耗时
  assert.equal(toolMsFromText('副路执行中。已用时 1640s。'), null);
  assert.equal(toolMsFromText('调用工具 run_command {"timeout_ms":200000}'), null);
  assert.equal(toolMsFromText('耗时 1.2s'), null);
  assert.equal(toolMsFromText('recon 44ms'), null);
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
        { kind: 'lane-failed', text: '副1 并行执行 失败（248s）', at: t0 + 300_000 },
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
ok('G8/G9合成回归：已用时/旧协同/正文失败不误报', () => {
  const d = buildDiagLog({
    exportedAt: t0 + 600_000,
    messages: [{ role: 'assistant', text: 'x', trace: {
      startedAt: t0, endedAt: t0 + 500_000, events: [
        { kind: 'tool-start', at: t0 + 1000,
          text: '调用工具 run_command {"timeout_ms":200000}' },
        { kind: 'tool-done', at: t0 + 3000,
          text: '工具 run_command 完成（2s）' },
        { kind: 'narration', at: t0 + 4000,
          text: '副路实测拿到：工具 run_command 完成（2s）。已用时 1640s。' },
        { kind: 'step-done', at: t0 + 5000,
          text: 'FACT: 两次超时，非整体无解，未突破' },
        { kind: 'tool-error', at: t0 + 6000,
          text: '工具 run_command 出错（1s）' },
      ] } }],
    // 两天前的旧协同事件：不进 stalls、不撑 gap
    teamEvents: [{ seq: 1, type: 'join', memberId: 'old',
      at: t0 - 2 * 86_400_000, payload: {} }],
  });
  assert.equal(d.summary.toolMsKnown, 2000);
  assert.equal(d.summary.slowestTools[0].toolMs, 2000);
  assert.equal(d.summary.errorEvents, 1);
  assert.equal(d.summary.noSolutionEvents, 0);
  assert.ok(d.summary.stalls.every((s) => s.gapMs <= 500_000));
  assert.ok(d.timeline.every((e) => e.gapMs <= 500_000));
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

// G10：真实诊断日志回归（2026-12-29 Avery 实测那份）。
// 从已导出日志的 timeline 反推输入重跑 buildDiagLog，
// summary 必须落合理区间；文件不在本机时明说跳过，
// 合成回归（上一条）保证口径在任何机器都被测。
{
  const { existsSync, readFileSync } = await import('node:fs');
  const { homedir } = await import('node:os');
  const candidates = [
    process.env.MEMCHAIN_DIAG_FIXTURE,
    `${homedir()}/workspace/user/files/memchain-diag-20261229-112919.json`,
    new URL('../../../user/files/memchain-diag-20261229-112919.json',
      import.meta.url).pathname,
  ].filter(Boolean);
  const path = candidates.find((p) => existsSync(p));
  if (!path) {
    console.log('skip G10真实日志回归（本机无该日志文件）');
  } else {
    ok('G10真实日志回归 summary合理区间', () => {
      const orig = JSON.parse(readFileSync(path, 'utf8'));
      const trace = orig.messages.find((m) => m.trace)?.trace;
      const events = orig.timeline
        .filter((e) => e.source.startsWith('trace:'))
        .map((e) => ({ kind: e.source.slice(6), text: e.text, at: e.at }));
      const teamEvents = orig.timeline
        .filter((e) => e.source.startsWith('team:'))
        .map((e, i) => ({ seq: i + 1, type: e.source.slice(5),
          memberId: 'm', at: e.at, payload: {} }));
      const d = buildDiagLog({
        exportedAt: Date.parse(orig.exportedAt),
        messages: [{ role: 'assistant', text: '',
          trace: { startedAt: trace.startedAt,
            endedAt: trace.endedAt, events } }],
        teamEvents, errors: orig.errors ?? [],
      });
      const s = d.summary;
      console.log(`  G10实测 toolMsKnown=${s.toolMsKnown} `
        + `slowest=${s.slowestTools[0]?.toolMs} toolCalls=${s.toolCalls} `
        + `error=${s.errorEvents} noSolution=${s.noSolutionEvents} `
        + `stallMax=${s.stalls[0]?.gapMs} wallMs=${s.wallMs}`);
      // 旧口径：toolMsKnown=36006041 slowest=1845000
      // error=41 noSolution=2 stallMax=92369434 toolCalls=116
      assert.ok(s.toolMsKnown >= 0 && s.toolMsKnown <= 120_000);
      assert.ok(s.toolMsKnown < s.wallMs);
      assert.ok((s.slowestTools[0]?.toolMs ?? 0) <= 60_000);
      assert.ok(s.toolCalls >= 20 && s.toolCalls <= 50);
      assert.ok(s.errorEvents >= 5 && s.errorEvents <= 15);
      assert.equal(s.noSolutionEvents, 0);
      assert.ok(s.stalls.every((x) => x.gapMs <= s.wallMs));
      assert.ok((s.stalls[0]?.gapMs ?? 0) < 300_000);
    });
  }
}

console.log(`diag-log-contract ${pass}/${pass} pass`);
