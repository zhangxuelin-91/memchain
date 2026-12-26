// 真并发实测（时间戳证据）：
// 1) 多智能体生成中，其他对话 chat 可发送且真并行完成；
// 2) 生成中健康检查与团队 push 落盘通道不被阻塞；
// 3) 超级各路（本机2+队友2）同一时刻发出，非逐路排队；
// 4) 同任务双击 multi 第二份 409 去重；
// 5) 超级撤销路由真生效（原 RELAY_PATHS 缺失恒 404）。
// 假 core 只模拟模型耗时与落盘回执，sidecar 编排/通道/
// 路由全是真代码；真 core 团队落盘另见 team-race-day-e2e。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};
const tmp = mkdtempSync(join(tmpdir(), 'memchain-conc-'));
const logFile = join(tmp, 'core-log.jsonl');
writeFileSync(logFile, '');
// 假 core：chat.send 按 slot 耗时（slow/lane 1200ms，汇总
// 10ms，其余 60ms），multi.send 2500ms，team.push 即回
// persisted。每次调用先记开始时间戳再耗时。
const fakeCore = join(tmp, 'fake-core.mjs');
writeFileSync(fakeCore, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const log = process.env.FAKE_CORE_LOG;
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', async (line) => {
  let req; try { req = JSON.parse(line); } catch { return; }
  const op = req.op || '';
  const body = req.body || {};
  const slot = body.slot || '';
  const text = JSON.stringify(body.messages || body.task || '');
  appendFileSync(log, JSON.stringify({
    at: Date.now(), pid: process.pid, op, slot,
    sessionId: body.sessionId || '',
    summary: text.includes('汇总裁决'),
  }) + '\\n');
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  if (op === 'app.health') {
    return send({ ok: true, httpStatus: 200, body: { ok: true, version: '0.5.3' } });
  }
  if (op === 'chat.send') {
    const ms = text.includes('汇总裁决') ? 10
      : (slot.includes('lane') && text.includes('LANE')) ? 1200
      : text.includes('SLOWCHAT') ? 1500 : 60;
    await delay(ms);
    send({ event: 'delta', content: 'ok-' + (slot || 'chat') });
    return send({ ok: true, body: { ok: true } });
  }
  if (op === 'multi.send') {
    send({ event: 'progress', kind: 'lane-start', agent: '主智能体',
      text: '多智能体执行中' });
    await delay(2500);
    return send({ ok: true, body: { ok: true, mode: 'execute',
      steps: [{ agent: '主智能体', phase: '执行', text: 'done' }],
      final: 'multi-done' } });
  }
  if (op === 'team.push') {
    return send({ ok: true, httpStatus: 200, body: { ok: true, seq: 1,
      persisted: true, code: body.code || 'TEST' } });
  }
  if (op === 'update.tick') {
    return send({ ok: true, body: { ok: true, nextDelayMs: 3600000 } });
  }
  return send({ ok: true, httpStatus: 200, body: { ok: true } });
});
`);
chmodSync(fakeCore, 0o755);

const procs = [];
async function startSidecar(name, port, relayState) {
  const dataDir = join(tmp, name);
  const { mkdirSync } = await import('node:fs');
  mkdirSync(dataDir, { recursive: true });
  if (relayState) {
    writeFileSync(join(dataDir, 'team-model-relay.json'),
      JSON.stringify(relayState));
  }
  const proc = spawn(process.execPath, [join(ROOT, 'sidecar/server.mjs')], {
    env: {
      ...process.env,
      MEMCHAIN_PORT: String(port),
      MEMCHAIN_DATA_DIR: dataDir,
      MEMCHAIN_WORKSPACE: join(dataDir, 'workspace'),
      MEMCHAIN_CORE_BIN: fakeCore,
      FAKE_CORE_LOG: logFile,
      MEMCHAIN_DISCOVERY: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.push(proc);
  let err = '';
  proc.stderr.on('data', (d) => { err += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) {
        const h = await r.json();
        if (!h.starting) return base;
      }
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`sidecar ${name} 起不来: ${err.slice(-500)}`);
}
const post = async (base, path, body) => {
  const t0 = Date.now();
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, text, ms: Date.now() - t0, t0, t1: Date.now() };
};
const readLog = () => readFileSync(logFile, 'utf8').trim().split('\n')
  .filter(Boolean).map((l) => JSON.parse(l));

try {
  const capPort = 21000 + (process.pid % 4000) * 2;
  const memPort = capPort + 1;
  const tokens = [1, 2].map((i) => String(i).repeat(48));
  const tokenHashes = tokens.map((t) =>
    createHash('sha256').update(t).digest('hex'));
  // 队员机：两份已同意超级授权（不同模型）；队长机：对应 incoming
  const member = await startSidecar('member', memPort, {
    grants: [1, 2].map((i) => ({
      id: `super-${i}`, roomCode: 'TEST', memberId: 'captain',
      memberName: '队长', providerId: 'fake', providerName: 'fake',
      model: `mate-model-${i}`, slot: `fake / lane-mate-${i}`,
      tokenHash: tokenHashes[i - 1], toUrl: `http://127.0.0.1:${capPort}`,
      status: 'accepted', kind: 'super',
      usage: { calls: 0, prompt: 0, reply: 0, total: 0, lastAt: 0 },
      createdAt: 1, acceptedAt: 1,
    })),
    incoming: [], superRequests: [1, 2].map((i) => ({
      id: `super-${i}`, roomCode: 'TEST', captainName: '队长',
      sessionId: 'sess-super', sessionTitle: '超级对话',
      status: 'accepted', at: 1,
    })), superOutgoing: [],
  });
  const captain = await startSidecar('captain', capPort, {
    grants: [],
    incoming: [1, 2].map((i) => ({
      id: `super-${i}`, roomCode: 'TEST', captainName: `队友${i}`,
      captainUrl: member, providerName: 'fake',
      model: `mate-model-${i}`, token: tokens[i - 1], status: 'accepted', at: 1,
      kind: 'super', memberName: `队友${i}`,
      sessionId: 'sess-super', sessionTitle: '超级对话',
    })),
    superRequests: [],
    superOutgoing: [1, 2].map((i) => ({
      id: `super-${i}`, roomCode: 'TEST', memberId: `m${i}`,
      memberName: `队友${i}`, sessionId: 'sess-super',
      sessionTitle: '超级对话', status: 'accepted',
      model: `mate-model-${i}`, at: 1,
    })),
  });

  // 预热通道池/队员中转 core 进程，计时不含进程冷启动
  await Promise.all([1, 2, 3].map((i) => post(captain, '/api/chat', {
    slot: 'fake / fast', sessionId: `warm-${i}`,
    messages: [{ role: 'user', content: 'warm' }],
  })));
  await post(captain, '/api/multi', {
    slots: ['team-super / super-1', 'team-super / super-2'],
    task: 'warm', sessionId: 'sess-super',
  });
  await post(captain, '/api/team/push', {
    code: 'TEST', type: 'chat', memberId: 'captain',
    payload: { text: 'warm' },
  });

  // 1) 多智能体生成中：其他对话发送 + 健康 + 团队 push
  const multiP = post(captain, '/api/multi', {
    slots: ['fake / lane-own-1'], task: '长任务', durationMin: 30,
    sessionId: 'sess-multi',
  });
  await new Promise((r) => setTimeout(r, 300));
  const chatB = await post(captain, '/api/chat', {
    slot: 'fake / fast', sessionId: 'sess-b',
    messages: [{ role: 'user', content: '你好' }],
  });
  check('多智能体生成中其他对话可发送并完成',
    chatB.status === 200 && chatB.text.includes('ok-') && chatB.ms < 2000,
    `chatB ${chatB.ms}ms（multi 还在跑 2500ms）`);
  const tHealth = Date.now();
  const health = await fetch(`${captain}/api/health`);
  check('生成中健康检查不阻塞', health.ok && Date.now() - tHealth < 1000,
    `${Date.now() - tHealth}ms`);
  const push = await post(captain, '/api/team/push', {
    code: 'TEST', type: 'chat', memberId: 'captain',
    payload: { text: '生成中落盘' },
  });
  check('生成中团队 push 落盘不阻塞',
    push.status === 200 && push.text.includes('"persisted":true')
      && push.ms < 2000, `push ${push.ms}ms ${push.text.slice(0, 120)}`);
  // 双击同 multi 任务去重
  const dup = await post(captain, '/api/multi', {
    slots: ['fake / lane-own-1'], task: '长任务', durationMin: 30,
    sessionId: 'sess-multi',
  });
  check('同任务双击 multi 第二份 409', dup.status === 409
    && dup.text.includes('multi_duplicate'), `status=${dup.status}`);
  const multi = await multiP;
  check('多智能体本身完成', multi.text.includes('multi-done'),
    `${multi.ms}ms`);

  // 1b) 两对话多智能体真并行（各 2500ms）
  const tMulti2 = Date.now();
  const [m1, m2] = await Promise.all([
    post(captain, '/api/multi', { slots: ['fake / lane-own-1'],
      task: '任务甲', durationMin: 30, sessionId: 'sess-m1' }),
    post(captain, '/api/multi', { slots: ['fake / lane-own-2'],
      task: '任务乙', durationMin: 30, sessionId: 'sess-m2' }),
  ]);
  check('两对话多智能体真并行',
    m1.text.includes('multi-done') && m2.text.includes('multi-done')
      && Date.now() - tMulti2 < 4200,
    `墙钟 ${Date.now() - tMulti2}ms（串行应约 5000ms）`);

  // 2) 两对话 chat 真并行（各 1500ms，总时长远小于串行 3000）
  const t0 = Date.now();
  const [c1, c2] = await Promise.all([
    post(captain, '/api/chat', { slot: 'fake / a', sessionId: 'sess-1',
      messages: [{ role: 'user', content: 'SLOWCHAT' }] }),
    post(captain, '/api/chat', { slot: 'fake / b', sessionId: 'sess-2',
      messages: [{ role: 'user', content: 'SLOWCHAT' }] }),
  ]);
  const wall = Date.now() - t0;
  check('两对话生成真并行', c1.status === 200 && c2.status === 200
    && wall < 2600, `墙钟 ${wall}ms（串行应约 3000ms）`);

  // 3) 超级四路同发：本机2 + 队友2，每路 1200ms
  const before = readLog().length;
  const tSuper = Date.now();
  const sup = await post(captain, '/api/multi', {
    slots: ['fake / lane-own-1', 'fake / lane-own-2',
      'team-super / super-1', 'team-super / super-2'],
    task: 'LANE 逆向 chall.elf 拿 flag 破解变换校验', durationMin: 30, sessionId: 'sess-super', // 难题才全路（第5轮难度路由）
  });
  const supWall = Date.now() - tSuper;
  const lanes = readLog().slice(before)
    .filter((x) => x.op === 'chat.send' && !x.summary);
  const starts = lanes.map((x) => x.at).sort((a, b) => a - b);
  const spread = starts.length ? starts[starts.length - 1] - starts[0] : -1;
  check('超级四路同一时刻发出', lanes.length === 4 && spread < 900,
    `路数=${lanes.length} 开始时刻极差=${spread}ms `
    + lanes.map((x) => `${x.slot}@+${x.at - tSuper}ms`).join(' '));
  check('超级四路并行墙钟', supWall < 3200,
    `墙钟 ${supWall}ms（逐路排队应约 4800ms+汇总）`);
  check('超级进度带队友名+模型名',
    sup.text.includes('队友1 · mate-model-1')
    && sup.text.includes('队友2 · mate-model-2')
    && sup.text.includes('本机 · fake / lane-own-1'),
    sup.text.slice(0, 200).replace(/\n/g, ' '));
  check('超级结果含四路步骤', sup.text.includes('multi_result')
    && (sup.text.match(/并行执行/g) || []).length >= 4);

  // 4) 超级撤销真生效 + 通知队员同步失效
  const revoke = await post(captain, '/api/team/super-agent-revoke',
    { id: 'super-1' });
  check('超级撤销路由真生效', revoke.status === 200
    && revoke.text.includes('"ok":true'),
    `status=${revoke.status} ${revoke.text.slice(0, 120)}`);
  const memState = await (await fetch(
    `${member}/api/team/model-relay-state`)).json();
  const g1 = (memState.grants || []).find((g) => g.id === 'super-1');
  check('撤销已通知队员同步失效', g1?.status === 'revoked',
    `队员侧 grant status=${g1?.status}`);
  const again = await post(captain, '/api/multi', {
    slots: ['team-super / super-1'], task: 'LANE 再试',
    sessionId: 'sess-super',
  });
  check('撤销后该路调用明示失败', again.text.includes('失败')
    && !again.text.includes('ok-fake'),
    again.text.slice(0, 200).replace(/\n/g, ' '));
} finally {
  for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* 已退 */ } }
  rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
