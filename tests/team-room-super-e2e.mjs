// 进房申请队友全部模型多实例真进程 e2e（2026-12-28）：
// 3 个 sidecar 真进程（队长 A + 队员 B + 队员 C）+ mock
// 上游。验证：凭码进房→profile 上报全部模型→队长不给
// 地址（不用 IP 添加）经房间事件申请全部→同意授权全部
// →每模型各调用一次（上游收到对应 model、密钥只在队员
// 机）→拒绝可再申请→单模型撤销失效其他可用→整队友
// 撤销→踢后自动同步被拒/手动凭码重进→模型恢复→再申请
// 调用成功。房间事件传输/落账按前端同路径模拟
// （push/pull + super-agent-room-apply）。
// 运行：MEMCHAIN_CORE_BIN=<新core> node tests/team-room-super-e2e.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
const CORE = process.env.MEMCHAIN_CORE_BIN
  || join(root, 'target/release/memchain-core');
let pass = 0, fail = 0;
const t = (n, ok, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'ok ' : 'FAIL '}${n}${extra ? ` ${extra}` : ''}`);
};
if (!existsSync(CORE)) {
  console.log(`SKIP core 二进制不存在：${CORE}（须用含 super 房间事件的新 core）`);
  process.exit(2);
}
const SECRET_B = 'mock-secret-b-000';
const SECRET_C = 'mock-secret-c-000';
const upstreamCalls = [];
const mock = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let d = {};
    try { d = JSON.parse(body); } catch { /* ignore */ }
    upstreamCalls.push({ model: d.model || '',
      auth: req.headers.authorization || '' });
    const content = `mock回复:${d.model || '?'}`;
    if (d.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({
        choices: [{ delta: { content } }] })}\n\n`);
      res.write('data: {"choices":[],"usage":{"prompt_tokens":5,'
        + '"completion_tokens":3,"total_tokens":8}}\n\n');
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 5, completion_tokens: 3,
          total_tokens: 8 },
      }));
    }
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${mock.address().port}/v1`;

const procs = [], dirs = [];
function startSidecar(port) {
  const data = mkdtempSync(join(tmpdir(), `mc-super-${port}-`));
  dirs.push(data);
  const p = spawn(process.execPath, [join(root, 'sidecar/server.mjs')], {
    env: { ...process.env, MEMCHAIN_PORT: String(port),
      MEMCHAIN_DATA_DIR: data, MEMCHAIN_DISABLE_UPDATE: '1',
      MEMCHAIN_WORKSPACE: join(data, 'workspace'),
      MEMCHAIN_CORE_BIN: CORE },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.stderr.on('data', (d) => process.stderr.write(`[sidecar ${port}] ${d}`));
  procs.push(p);
}
const A = 'http://127.0.0.1:17921'; // 队长
const B = 'http://127.0.0.1:17922'; // 队员乙（3 模型）
const C = 'http://127.0.0.1:17923'; // 队员丙（拒绝场景）
async function call(base, path, body) {
  const r = await fetch(base + path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'content-type': 'application/json',
      'x-memchain-client': '1' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let d = {};
  try { d = JSON.parse(text); } catch { d = {}; }
  return { status: r.status, d, text };
}
async function waitUp(base) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return true;
    } catch { /* 还没起 */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
const B_MODELS = ['mockb / m1', 'mockb / m2', 'mockb / m3'];
const modelObjs = (slots) => slots.map((slot) => {
  const [providerId, model] = slot.split(' / ');
  return { slot, providerId, providerName: providerId, model };
});
let code = '';
const seqOf = { A: 0, B: 0, C: 0 };
// 拉房间新事件并把发给我的 super-* 落账本机（前端同路径）
async function syncRoom(who, base, myId) {
  const r = who === 'A'
    ? await call(A, '/api/team/pull',
      undefined).catch(() => null)
    : null;
  let events = [];
  if (who === 'A') {
    const resp = await fetch(
      `${A}/api/team/pull?code=${encodeURIComponent(code)}&since=${seqOf.A}`);
    const d = await resp.json().catch(() => ({}));
    events = d.events || [];
    if (d.seq) seqOf.A = d.seq;
  } else {
    const m = await call(base, '/api/team/mirror', {
      captainUrl: A, code, since: seqOf[who], memberId: myId,
    });
    events = m.d.events || [];
    if (m.d.seq) seqOf[who] = m.d.seq;
  }
  const applied = [];
  for (const ev of events) {
    if (!String(ev.type || '').startsWith('super-')) continue;
    const a = await call(base, '/api/team/super-agent-room-apply',
      { myId, roomCode: code, event: ev });
    applied.push({ type: ev.type, ...a.d });
  }
  return { events, applied };
}
async function pushCaptain(type, payload, clientEventId) {
  return call(A, '/api/team/push', { code, type, payload,
    memberId: 'captain', clientEventId });
}
async function pushMember(base, memberId, type, payload, clientEventId) {
  return call(base, '/api/team/push-remote', { captainUrl: A, code,
    memberId, type, payload, clientEventId });
}
async function profile(base, memberId, name, models) {
  return pushMember(base, memberId, 'profile', {
    name, model: models[0], multiModels: [],
    availableModels: models, at: Date.now(),
  });
}
async function requestAll(memberId, memberName, models, sessionId) {
  // 不给 toUrl：不用 IP 添加，纯房间事件申请
  const r = await call(A, '/api/team/super-agent-request-send', {
    roomCode: code, memberId, memberName, requesterId: 'captain',
    captainName: '队长甲', captainUrl: '', sessionId, // 地址全缺席，纯房间路径
    sessionTitle: '解题对话', models,
  });
  if (r.d.roomPayload) {
    const p = await pushCaptain('super-request', r.d.roomPayload,
      r.d.roomPayload.requestId);
    r.pushStatus = p.status; r.pushBody = p.d;
  }
  return r;
}
async function decide(base, memberId, reqId, accept, slots, memberUrl) {
  const r = await call(base, '/api/team/super-agent-decide', {
    id: reqId, accept,
    models: accept ? modelObjs(slots) : undefined, memberUrl,
  });
  if (r.d.roomPayload) {
    const p = await pushMember(base, memberId, 'super-response',
      r.d.roomPayload, `${reqId}-resp`);
    r.pushStatus = p.status;
  }
  return r;
}
async function chatSuper(incomingId) {
  return call(A, '/api/chat', {
    slot: `team-super / ${incomingId}`, sessionId: 's-cap',
    messages: [{ role: 'user', content: '在吗' }],
  });
}
const stateA = async () =>
  (await call(A, '/api/team/model-relay-state')).d;
const stateOf = async (base) =>
  (await call(base, '/api/team/model-relay-state')).d;

try {
  startSidecar(17921); startSidecar(17922); startSidecar(17923);
  t('三 sidecar 真进程启动',
    await waitUp(A) && await waitUp(B) && await waitUp(C));

  // 队员配置模型（密钥只进各自机器）
  let r = await call(B, '/api/providers', { id: 'mockb',
    name: 'mockb', baseUrl: mockBase,
    models: ['m1', 'm2', 'm3'], apiKey: SECRET_B, custom: true });
  t('队员B 三模型已配置', r.d.ok !== false, JSON.stringify(r.d).slice(0, 100));
  r = await call(C, '/api/providers', { id: 'mockc',
    name: 'mockc', baseUrl: mockBase,
    models: ['c1'], apiKey: SECRET_C, custom: true });
  t('队员C 模型已配置', r.d.ok !== false);

  // 队长建房，队员凭码进房（explicitJoin=手动加入）
  r = await call(A, '/api/team/create', {});
  code = r.d.code || '';
  t('队长建房拿到房间码', !!code, JSON.stringify(r.d).slice(0, 120));
  r = await call(B, '/api/team/mirror', { captainUrl: A, code,
    since: 0, memberId: 'member-b', explicitJoin: true });
  t('队员B 凭码进房', r.status === 200, JSON.stringify(r.d).slice(0, 160));
  seqOf.B = r.d.seq || 0;
  r = await call(C, '/api/team/mirror', { captainUrl: A, code,
    since: 0, memberId: 'member-c', explicitJoin: true });
  t('队员C 凭码进房', r.status === 200);
  seqOf.C = r.d.seq || 0;

  // profile 上报全部模型，队长侧可见全部
  await profile(B, 'member-b', '小乙', B_MODELS);
  await profile(C, 'member-c', '小丙', ['mockc / c1']);
  const pull = await fetch(
    `${A}/api/team/pull?code=${encodeURIComponent(code)}&since=0`);
  const pullD = await pull.json();
  const profB = (pullD.events || []).filter(e => e.type === 'profile'
    && e.memberId === 'member-b').pop();
  t('进房即见队友全部模型（profile 上报 3 个）',
    JSON.stringify(profB?.payload?.availableModels) === JSON.stringify(B_MODELS),
    JSON.stringify(profB?.payload?.availableModels));
  seqOf.A = pullD.seq || 0;

  // 队长不给地址、经房间事件一键申请全部
  r = await requestAll('member-b', '小乙', B_MODELS, 'sess-1');
  t('无地址申请不被阻断（房间主路径）',
    r.status === 200 && !!r.d.roomPayload
    && r.d.request?.via === 'room', JSON.stringify(r.d).slice(0, 200));
  t('申请事件进房间日志', r.pushStatus === 200,
    JSON.stringify(r.pushBody).slice(0, 160));
  const reqB = r.d.roomPayload.requestId;
  t('申请响应不含私钥/密钥',
    !JSON.stringify(r.d).includes('privateKey')
    && !JSON.stringify(r.d).includes(SECRET_B));

  const syncB = await syncRoom('B', B, 'member-b');
  t('队员B 经房间事件收到申请',
    syncB.applied.some(a => a.type === 'super-request' && a.applied),
    JSON.stringify(syncB.applied));
  let stB = await stateOf(B);
  const pendB = (stB.superRequests || []).find(x => x.id === reqB);
  t('申请弹窗数据含全部模型清单',
    pendB?.status === 'pending'
    && JSON.stringify(pendB.models) === JSON.stringify(B_MODELS),
    JSON.stringify(pendB));

  // 同意授权全部，密封回执经房间事件回队长
  r = await decide(B, 'member-b', reqB, true, B_MODELS, B);
  t('队员B 同意授权全部模型',
    r.status === 200 && r.d.models?.length === 3,
    JSON.stringify(r.d).slice(0, 200));
  t('回执令牌密封不进明文',
    !!r.d.roomPayload?.sealed
    && !JSON.stringify(r.d.roomPayload).includes(SECRET_B));
  const syncA = await syncRoom('A', A, 'captain');
  t('队长经房间事件收到密封授权',
    syncA.applied.some(a => a.type === 'super-response'
      && a.applied && a.models?.length === 3),
    JSON.stringify(syncA.applied));
  let stA = await stateA();
  const incB = (stA.incoming || []).filter(g => g.kind === 'super'
    && g.requestId === reqB && g.status === 'accepted');
  t('队长侧每模型一路（3 路可勾选并行）', incB.length === 3,
    JSON.stringify(incB.map(g => g.slot)));
  t('队长状态不含队员密钥',
    !JSON.stringify(stA).includes(SECRET_B));

  // 每模型各调用一次成功，上游收到对应 model+队员密钥
  upstreamCalls.length = 0;
  for (const g of incB) {
    const cr = await chatSuper(g.id);
    t(`模型 ${g.slot} 中转调用成功`,
      cr.status === 200 && cr.text.includes(`mock回复:${g.model}`),
      `${cr.status} ${cr.text.slice(0, 120)}`);
  }
  t('上游收到 3 个对应 model 且密钥为队员机密钥',
    upstreamCalls.length === 3
    && upstreamCalls.every(c => c.auth.includes(SECRET_B))
    && JSON.stringify(upstreamCalls.map(c => c.model).sort())
      === JSON.stringify(['m1', 'm2', 'm3']),
    JSON.stringify(upstreamCalls));

  // 伪造令牌直打中转被拒
  r = await call(B, '/api/team/model-relay-chat', {
    id: reqB, token: 'forged-token', modelSlot: 'mockb / m1',
    messages: [{ role: 'user', content: '偷用' }],
  });
  t('伪造令牌中转被拒 403', r.status === 403, JSON.stringify(r.d));

  // 拒绝场景：C 拒绝→队长 outgoing declined→可再申请成功
  r = await requestAll('member-c', '小丙', ['mockc / c1'], 'sess-1');
  const reqC1 = r.d.roomPayload.requestId;
  await syncRoom('C', C, 'member-c');
  r = await decide(C, 'member-c', reqC1, false, [], C);
  t('队员C 拒绝明示可再申请',
    r.status === 200 && /可再申请/.test(r.d.hint || ''),
    JSON.stringify(r.d));
  await syncRoom('A', A, 'captain');
  stA = await stateA();
  t('队长侧拒绝状态落账',
    (stA.superOutgoing || []).find(x => x.id === reqC1)
      ?.status === 'declined');
  r = await requestAll('member-c', '小丙', ['mockc / c1'], 'sess-1');
  const reqC2 = r.d.roomPayload.requestId;
  await syncRoom('C', C, 'member-c');
  r = await decide(C, 'member-c', reqC2, true, ['mockc / c1'], C);
  await syncRoom('A', A, 'captain');
  stA = await stateA();
  const incC = (stA.incoming || []).find(g => g.requestId === reqC2
    && g.status === 'accepted');
  t('拒绝后再申请授权成功', !!incC);
  if (incC) {
    const cr = await chatSuper(incC.id);
    t('再申请模型调用成功',
      cr.status === 200 && cr.text.includes('mock回复:c1'),
      `${cr.status} ${cr.text.slice(0, 100)}`);
  }

  // 单模型撤销：B 撤 m2，立即失效，m1 仍可用
  r = await call(B, '/api/team/super-agent-revoke',
    { id: reqB, modelSlot: 'mockb / m2' });
  t('单模型撤销成功', r.status === 200
    && /立即失效/.test(r.d.hint || ''), JSON.stringify(r.d));
  if (r.d.roomPayload)
    await pushMember(B, 'member-b', 'super-revoke',
      r.d.roomPayload, `${reqB}-revoke-m2`);
  await syncRoom('A', A, 'captain');
  const incM2 = incB.find(g => g.slot === 'mockb / m2');
  const incM1 = incB.find(g => g.slot === 'mockb / m1');
  let cr = await chatSuper(incM2.id);
  t('单撤模型调用失效', cr.status === 403,
    `${cr.status} ${cr.text.slice(0, 120)}`);
  cr = await chatSuper(incM1.id);
  t('单撤后其他模型仍可用',
    cr.status === 200 && cr.text.includes('mock回复:m1'));

  // 整队友撤销：B 撤全部
  r = await call(B, '/api/team/super-agent-revoke',
    { id: reqB, scope: 'all' });
  t('整队友撤销成功', r.status === 200);
  if (r.d.roomPayload)
    await pushMember(B, 'member-b', 'super-revoke',
      r.d.roomPayload, `${reqB}-revoke-all`);
  await syncRoom('A', A, 'captain');
  cr = await chatSuper(incM1.id);
  t('整撤后调用全部失效', cr.status === 403,
    `${cr.status} ${cr.text.slice(0, 120)}`);

  // 踢后重进：自动同步被拒，手动凭码重进成功
  r = await pushCaptain('kick', { memberId: 'member-b' },
    `kick-${Date.now()}`);
  t('队长踢出队员B', r.status === 200, JSON.stringify(r.d));
  r = await call(B, '/api/team/mirror', { captainUrl: A, code,
    since: seqOf.B, memberId: 'member-b' });
  t('被踢后自动同步被拒（不自动复活）',
    r.status !== 200 || r.d.ok === false,
    `${r.status} ${JSON.stringify(r.d).slice(0, 160)}`);
  r = await call(B, '/api/team/mirror', { captainUrl: A, code,
    since: 0, memberId: 'member-b', explicitJoin: true });
  t('被踢后手动凭码重进成功（黑名单不误挡）',
    r.status === 200, `${r.status} ${JSON.stringify(r.d).slice(0, 160)}`);
  seqOf.B = r.d.seq || 0;
  await profile(B, 'member-b', '小乙', B_MODELS);
  const pull2 = await fetch(
    `${A}/api/team/pull?code=${encodeURIComponent(code)}&since=${seqOf.A}`);
  const pull2D = await pull2.json();
  seqOf.A = pull2D.seq || seqOf.A;
  const profB2 = (pull2D.events || []).filter(e => e.type === 'profile'
    && e.memberId === 'member-b').pop();
  t('重进后全部模型恢复可见',
    JSON.stringify(profB2?.payload?.availableModels)
      === JSON.stringify(B_MODELS));
  t('重进后 banned 名单无队员B',
    !(pull2D.banned || []).includes('member-b'),
    JSON.stringify(pull2D.banned));

  // 重进后再申请→同意→调用成功
  r = await requestAll('member-b', '小乙', B_MODELS, 'sess-2');
  const reqB2 = r.d.roomPayload.requestId;
  await syncRoom('B', B, 'member-b');
  r = await decide(B, 'member-b', reqB2, true, B_MODELS, B);
  await syncRoom('A', A, 'captain');
  stA = await stateA();
  const incB2 = (stA.incoming || []).filter(g => g.requestId === reqB2
    && g.status === 'accepted');
  t('重进后再申请授权全部 3 路', incB2.length === 3);
  if (incB2.length) {
    cr = await chatSuper(incB2[0].id);
    t('重进后再申请调用成功',
      cr.status === 200 && cr.text.includes('mock回复:'),
      `${cr.status} ${cr.text.slice(0, 100)}`);
  }
} finally {
  for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* 已退出 */ } }
  mock.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`\nteam-room-super-e2e ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
