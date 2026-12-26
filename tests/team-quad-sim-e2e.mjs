// 团队四机模拟全链路：本地四 sidecar + 四 core（队长机 +
// 三队员机，各自数据目录）模拟五排组队（队长+3，另以第
// 四个 memberId 验满员上限），真 HTTP 跑：
//   组队（手动码/好友直邀/错码拒绝/重复加入去重）-> 资料
//   -> 四人聊天 + 三队员并发聊天收敛（seq 唯一不丢不重、
//   各机拉到同一事件集）-> 队长逐人分配/子任务/状态/
//   改派 -> skill-scope 逐人共享 + 更新最新胜 + model-
//   assign -> 模型中继同授两人并发调用/用量分账/撤一不
//   影响另一/第三人拒绝 -> 队员离线（停进程）改派+聊天，
//   重启增量补齐不重 -> kick/黑名单重入拒绝/unban 重入
//   -> 满员（4 队员）第 5 人拒绝、leave 释放 -> 解散后
//   全员操作被拒。
// 注意：同机四实例模拟，未真四机。沙箱无私有网卡，UDP
// 发现互见与非回环远程越权（伪造队长事件）在此测不了
// （来源全回环，sidecar 按 IP 判 remote），如实 SKIP，
// 权限矩阵由 Rust collab 单测 + team-collab-e2e 越权段
// （有 LAN IP 时）覆盖；真机防火墙/AP 隔离/跨机广播仍
// 需多台电脑同 WiFi 实测。
// 运行：node tests/team-quad-sim-e2e.mjs
// 前置：cargo build -p memchain-core（或 MEMCHAIN_CORE_BIN）
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const CORE = process.env.MEMCHAIN_CORE_BIN
  || (existsSync(join(ROOT, 'target/debug/memchain-core'))
    ? join(ROOT, 'target/debug/memchain-core')
    : join(ROOT, 'target/release/memchain-core'));
let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`);
  ok ? pass++ : fail++;
};
if (!existsSync(CORE)) {
  console.log(`SKIP core 二进制不存在：${CORE}（先 cargo build -p memchain-core）`);
  process.exit(0);
}

// 模型中继 mock 上游（队长机密钥只到这里）
const SECRET = 'sk-captain-secret-quad';
let upstreamCalls = 0;
let upstreamAuthOk = 0;
const mock = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    upstreamCalls++;
    if ((req.headers.authorization || '').includes(SECRET)) upstreamAuthOk++;
    let parsed = null;
    try { parsed = JSON.parse(body); } catch { /* 非 JSON */ }
    if (parsed?.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"中继回复"}}]}\n\n');
      res.write('data: {"choices":[],"usage":{"prompt_tokens":5,'
        + '"completion_tokens":3,"total_tokens":8}}\n\n');
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: '中继回复' } }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      }));
    }
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${mock.address().port}/v1`;

const PORTS = { cap: 18961, m1: 18962, m2: 18963, m3: 18964 };
const procs = new Map();
const dirs = new Map();
async function startSidecar(tag) {
  if (!dirs.has(tag)) {
    dirs.set(tag, mkdtempSync(join(tmpdir(), `mc-quad-${tag}-`)));
  }
  const dir = dirs.get(tag);
  const proc = spawn(process.execPath, [join(ROOT, 'sidecar/server.mjs')], {
    env: {
      ...process.env,
      MEMCHAIN_PORT: String(PORTS[tag]),
      MEMCHAIN_DATA_DIR: join(dir, 'data'),
      MEMCHAIN_WORKSPACE: join(dir, 'workspace'),
      MEMCHAIN_CORE_BIN: CORE,
      MEMCHAIN_DISCOVERY_NAME: `四机模拟-${tag}`,
      MEMCHAIN_DISABLE_UPDATE: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.set(tag, proc);
  const base = `http://127.0.0.1:${PORTS[tag]}`;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return base;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`sidecar ${tag} 起不来`);
}
const post = async (base, path, body) => {
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  let parsed = {};
  try { parsed = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, body: parsed, text };
};
const get = async (base, path) => {
  const r = await fetch(base + path);
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MEMBERS = ['m1', 'm2', 'm3'];

try {
  // 端口预检：残留旧 sidecar 占端口时 health 会打到旧实例、
  // 房间/token 全串，宁可直接报错也不假测
  for (const port of Object.values(PORTS)) {
    let occupied = false;
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`,
        { signal: AbortSignal.timeout(800) });
      occupied = r.ok;
    } catch { /* 空闲 */ }
    if (occupied) throw new Error(`端口 ${port} 已有 sidecar 在跑，先清残留进程再测`);
  }
  const url = {};
  for (const tag of ['cap', ...MEMBERS]) url[tag] = await startSidecar(tag);
  console.log(`cap=${url.cap} m1=${url.m1} m2=${url.m2} m3=${url.m3}`
    + ` core=${CORE}（同机四实例模拟，未真四机）`);
  console.log('SKIP UDP 发现互见 + 非回环远程越权（沙箱无私有网卡，来源全回环）');

  // ---- 组队：建房 / 错码 / 手动加入 / 直邀加入 / 去重 ----
  const created = await post(url.cap, '/api/team/create', {});
  let code = created.body.code;
  check('队长建房', /^\d{6}$/.test(code ?? ''), JSON.stringify(created.body));
  const wrong = code === '000000' ? '000001' : '000000';
  const badJoin = await post(url.m3, '/api/team/mirror', {
    captainUrl: url.cap, code: wrong, since: 0, memberId: 'm3',
    explicitJoin: true,
  });
  check('错房间码加入被拒', badJoin.body.ok !== true,
    JSON.stringify(badJoin.body).slice(0, 160));

  const cursor = {};
  const joined1 = await post(url.m1, '/api/team/mirror', {
    captainUrl: `127.0.0.1:${PORTS.cap}`, code, since: 0,
    memberId: 'm1', explicitJoin: true,
  });
  check('m1 手动地址加入', joined1.body.ok === true
    && joined1.body.members?.includes('m1'),
  JSON.stringify(joined1.body).slice(0, 160));
  cursor.m1 = joined1.body.seq;

  const invite = await post(url.cap, '/api/team/invite-send', {
    toUrl: url.m2, fromName: '队长甲', captainUrl: url.cap, code,
  });
  const inbox = await get(url.m2, '/api/team/invites');
  const inv = inbox.body.invites?.[0];
  check('m2 收到好友直邀', invite.body.ok === true && inv?.code === code
    && inv?.captainUrl === url.cap, JSON.stringify(inbox.body).slice(0, 200));
  const joined2 = await post(url.m2, '/api/team/mirror', {
    captainUrl: inv.captainUrl, code: inv.code, since: 0,
    memberId: 'm2', explicitJoin: true,
  });
  check('m2 接受直邀进房', joined2.body.ok === true
    && joined2.body.members?.includes('m2'),
  JSON.stringify(joined2.body).slice(0, 160));
  cursor.m2 = joined2.body.seq;
  await post(url.m2, '/api/team/invites/dismiss', { id: inv.id });

  const joined3 = await post(url.m3, '/api/team/mirror', {
    captainUrl: url.cap, code, since: 0, memberId: 'm3',
    explicitJoin: true,
  });
  check('m3 凭码加入（错码后正码可入）', joined3.body.ok === true
    && MEMBERS.every((m) => joined3.body.members?.includes(m)),
  JSON.stringify(joined3.body.members));
  cursor.m3 = joined3.body.seq;

  const rejoin = await post(url.m1, '/api/team/mirror', {
    captainUrl: url.cap, code, since: cursor.m1, memberId: 'm1',
    explicitJoin: true,
  });
  check('m1 重复加入去重（名单不重）', rejoin.body.ok === true
    && rejoin.body.members?.filter((m) => m === 'm1').length === 1
    && rejoin.body.members?.length === 3,
  JSON.stringify(rejoin.body.members));
  cursor.m1 = rejoin.body.seq;

  // ---- 资料：三队员各报模型，队长全看到 ----
  const profiles = {
    m1: { name: '小明', model: 'ds / deepseek-chat', availableModels: ['ds / deepseek-chat'] },
    m2: { name: '小红', model: 'kimi / k2', availableModels: ['kimi / k2', 'ds / deepseek-chat'] },
    m3: { name: '小刚', model: '', availableModels: [] },
  };
  for (const m of MEMBERS) {
    await post(url[m], '/api/team/push-remote', {
      captainUrl: url.cap, code, memberId: m, type: 'profile',
      payload: profiles[m],
    });
  }
  const capPull0 = await get(url.cap, `/api/team/pull?code=${code}&since=0&light=1`);
  const profFrom = (capPull0.body.events ?? [])
    .filter((e) => e.type === 'profile').map((e) => e.memberId);
  check('队长看到三队员资料', MEMBERS.every((m) => profFrom.includes(m)),
    JSON.stringify(profFrom));

  // ---- 聊天：四人各一句 + 三队员并发 15 条收敛 ----
  await post(url.cap, '/api/team/push', {
    code, type: 'chat', memberId: 'captain',
    payload: { id: 'cap-hello', text: '全队开工' }, clientEventId: 'cap-hello',
  });
  for (const m of MEMBERS) {
    await post(url[m], '/api/team/push-remote', {
      captainUrl: url.cap, code, memberId: m, type: 'chat',
      payload: { id: `${m}-hello`, text: `${m} 到` },
      clientEventId: `${m}-hello`,
    });
  }
  const burst = [];
  for (const m of MEMBERS) {
    for (let i = 0; i < 5; i++) {
      burst.push(post(url[m], '/api/team/push-remote', {
        captainUrl: url.cap, code, memberId: m, type: 'chat',
        payload: { id: `${m}-burst-${i}`, text: `${m} 并发 ${i}` },
        clientEventId: `${m}-burst-${i}`,
      }));
    }
  }
  const burstRes = await Promise.all(burst);
  check('三队员并发 15 条聊天全受理', burstRes.every((r) => r.body.ok === true),
    JSON.stringify(burstRes.filter((r) => !r.body.ok).map((r) => r.body)));
  const burstSeqs = burstRes.map((r) => r.body.seq);
  check('并发聊天 seq 唯一不撞', new Set(burstSeqs).size === 15
    && burstSeqs.every((s) => Number.isInteger(s)),
  JSON.stringify(burstSeqs));

  // 同 clientEventId 重发去重（断线重试不双发）
  const dup = await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm1', type: 'chat',
    payload: { id: 'm1-burst-0', text: 'm1 并发 0' },
    clientEventId: 'm1-burst-0',
  });
  check('同 clientEventId 重发去重', dup.body.ok === true
    && dup.body.deduped === true, JSON.stringify(dup.body));

  // 各机增量拉取：聊天集一致（收敛），游标推进
  const chatIdsByMember = {};
  for (const m of MEMBERS) {
    const pull = await post(url[m], '/api/team/mirror', {
      captainUrl: url.cap, code, since: 0, memberId: m,
    });
    chatIdsByMember[m] = (pull.body.events ?? [])
      .filter((e) => e.type === 'chat')
      .map((e) => e.payload?.id).sort();
    cursor[m] = pull.body.seq;
  }
  const wantChats = ['cap-hello', ...MEMBERS.map((m) => `${m}-hello`),
    ...MEMBERS.flatMap((m) => [0, 1, 2, 3, 4].map((i) => `${m}-burst-${i}`))]
    .sort();
  check('三队员拉到同一聊天集（19 条不丢不重）',
    MEMBERS.every((m) => JSON.stringify(chatIdsByMember[m])
      === JSON.stringify(wantChats)),
  JSON.stringify(Object.fromEntries(MEMBERS.map(
    (m) => [m, chatIdsByMember[m].length]))));

  // ---- 分配：逐人任务 / 状态 / 子任务 / 改派 ----
  for (const m of MEMBERS) {
    const r = await post(url.cap, '/api/team/push', {
      code, type: 'task', memberId: 'captain',
      payload: {
        taskId: `t-${m}`, title: `${m} 的任务`, assignee: m,
        parentSessionTitle: '主对话', sessionId: `cap-sub-${m}`,
        at: Date.now(),
      },
      clientEventId: `t-${m}`,
    });
    if (!r.body.ok) check(`队长分配 t-${m}`, false, JSON.stringify(r.body));
  }
  const taskSeen = {};
  for (const m of MEMBERS) {
    const pull = await post(url[m], '/api/team/mirror', {
      captainUrl: url.cap, code, since: cursor[m], memberId: m, wait: 3000,
    });
    taskSeen[m] = (pull.body.events ?? []).some(
      (e) => e.type === 'task' && e.payload?.assignee === m);
    cursor[m] = pull.body.seq;
  }
  check('三队员各收到自己的分配', MEMBERS.every((m) => taskSeen[m]),
    JSON.stringify(taskSeen));
  await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm1', type: 'task-status',
    payload: { taskId: 't-m1', status: 'doing' },
  });
  await post(url.m2, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm2', type: 'subtask',
    payload: { subId: 's-m2-1', parentTaskId: 't-m2', title: '先查第一篇', assignee: 'm2' },
    clientEventId: 's-m2-1',
  });
  await post(url.m2, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm2', type: 'task-status',
    payload: { taskId: 't-m2', status: 'done' },
  });
  const capPull1 = await get(url.cap,
    `/api/team/pull?code=${code}&since=${cursor.m1}&light=1`);
  check('队长看到状态与子任务',
    (capPull1.body.events ?? []).some((e) => e.type === 'subtask')
    && (capPull1.body.events ?? []).some(
      (e) => e.type === 'task-status' && e.payload?.status === 'done'),
  JSON.stringify((capPull1.body.events ?? []).map((e) => e.type)));

  // ---- skill 共享：逐人作用域 + 更新最新胜 + model-assign ----
  const scopes = {
    m1: { skills: ['ctf-crypto'], mcp: ['alpha'] },
    m2: { skills: ['doc-write', 'ppt'], mcp: [] },
    m3: { skills: [], mcp: ['beta'] },
  };
  for (const m of MEMBERS) {
    await post(url.cap, '/api/team/push', {
      code, type: 'skill-scope', memberId: 'captain',
      payload: { memberId: m, ...scopes[m] },
    });
    await post(url.cap, '/api/team/push', {
      code, type: 'model-assign', memberId: 'captain',
      payload: { memberId: m, model: profiles[m].model || 'ds / deepseek-chat' },
    });
  }
  // m1 作用域更新一版：最新一条胜
  await post(url.cap, '/api/team/push', {
    code, type: 'skill-scope', memberId: 'captain',
    payload: { memberId: 'm1', skills: ['ctf-crypto', 'ctf-web'], mcp: ['alpha'] },
  });
  const scopeSeen = {};
  for (const m of MEMBERS) {
    const pull = await post(url[m], '/api/team/mirror', {
      captainUrl: url.cap, code, since: 0, memberId: m,
    });
    const mine = (pull.body.events ?? []).filter(
      (e) => e.type === 'skill-scope' && e.payload?.memberId === m);
    const latest = mine[mine.length - 1];
    const assign = (pull.body.events ?? []).filter(
      (e) => e.type === 'model-assign' && e.payload?.memberId === m);
    scopeSeen[m] = { latest: latest?.payload, assign: assign.length };
    cursor[m] = pull.body.seq;
  }
  check('三队员各收到自己的 skill-scope',
    JSON.stringify(scopeSeen.m2.latest?.skills) === '["doc-write","ppt"]'
    && JSON.stringify(scopeSeen.m3.latest?.mcp) === '["beta"]',
  JSON.stringify(scopeSeen));
  check('skill-scope 更新最新胜（m1 两技能）',
    JSON.stringify(scopeSeen.m1.latest?.skills) === '["ctf-crypto","ctf-web"]',
    JSON.stringify(scopeSeen.m1.latest));
  check('三队员各收到 model-assign',
    MEMBERS.every((m) => scopeSeen[m].assign >= 1), JSON.stringify(scopeSeen));

  // ---- 模型中继：同授 m1/m2 并发调用，m3 拒绝 ----
  const prov = await post(url.cap, '/api/providers', {
    id: 'mockcap', name: '队长Mock', baseUrl: mockBase,
    models: ['cap-model'], apiKey: SECRET, custom: true,
  });
  check('队长模型已配置', prov.body.ok !== false,
    JSON.stringify(prov.body).slice(0, 120));
  const grants = {};
  for (const m of MEMBERS) {
    const r = await post(url.cap, '/api/team/model-relay-grant-send', {
      roomCode: code, memberId: m, memberName: profiles[m].name,
      toUrl: url[m], captainUrl: url.cap, captainName: '队长甲',
      providerId: 'mockcap', providerName: '队长Mock', model: 'cap-model',
    });
    grants[m] = r.body.grant?.id;
    if (!(r.status === 200 && r.body.grant?.status === 'pending')) {
      check(`中继授权发给 ${m}`, false, JSON.stringify(r.body).slice(0, 160));
    }
    if (JSON.stringify(r.body).includes(SECRET)) {
      check(`中继授权响应不含密钥 ${m}`, false, '');
    }
  }
  check('中继授权同发三队员 pending', MEMBERS.every((m) => grants[m]),
    JSON.stringify(grants));
  for (const m of ['m1', 'm2']) {
    const st = await get(url[m], '/api/team/model-relay-state');
    const incoming = st.body.incoming?.[0];
    check(`${m} 待确认中继不含密钥/令牌`, incoming?.status === 'pending'
      && !JSON.stringify(st.body).includes(SECRET)
      && !('token' in (incoming ?? {})), JSON.stringify(incoming));
    const decide = await post(url[m], '/api/team/model-relay-offer-decide',
      { id: incoming?.id, accept: true });
    check(`${m} 接受中继`, decide.status === 200
      && decide.body.status === 'accepted', JSON.stringify(decide.body));
  }
  const st3 = await get(url.m3, '/api/team/model-relay-state');
  const decline = await post(url.m3, '/api/team/model-relay-offer-decide',
    { id: st3.body.incoming?.[0]?.id, accept: false });
  check('m3 拒绝中继', decline.status === 200
    && decline.body.status === 'declined', JSON.stringify(decline.body));
  const chat3 = await post(url.m3, '/api/chat', {
    slot: 'team-relay / cap-model', sessionId: 's-m3',
    messages: [{ role: 'user', content: '在吗' }],
  });
  check('m3 拒绝后调用被拒明示', chat3.status === 403,
    JSON.stringify(chat3.body).slice(0, 160));

  const relayChat = (m) => post(url[m], '/api/chat', {
    slot: 'team-relay / cap-model', sessionId: `s-${m}`,
    messages: [{ role: 'user', content: `${m} 经中继问` }],
  });
  const [rc1, rc2] = await Promise.all([relayChat('m1'), relayChat('m2')]);
  check('m1/m2 并发中继对话真回复', rc1.status === 200 && rc2.status === 200
    && rc1.text.includes('中继回复') && rc2.text.includes('中继回复'),
  `${rc1.status}/${rc2.status}`);
  check('上游两次都收到队长密钥', upstreamCalls === 2 && upstreamAuthOk === 2,
    `calls=${upstreamCalls} authOk=${upstreamAuthOk}`);
  const capRelay = await get(url.cap, '/api/team/model-relay-state');
  const usageBy = Object.fromEntries((capRelay.body.grants ?? [])
    .map((g) => [g.memberId, g.usage?.calls]));
  check('中继用量按队员分账', usageBy.m1 === 1 && usageBy.m2 === 1
    && (usageBy.m3 ?? 0) === 0, JSON.stringify(usageBy));

  const revoke1 = await post(url.cap, '/api/team/model-relay-grant-revoke',
    { id: grants.m1 });
  check('撤销 m1 中继', revoke1.status === 200
    && revoke1.body.grant?.status === 'revoked', JSON.stringify(revoke1.body));
  const rc1b = await relayChat('m1');
  check('m1 撤销后调用明示失效', rc1b.status === 403
    && /失效/.test(rc1b.body.hint || ''), JSON.stringify(rc1b.body));
  const rc2b = await relayChat('m2');
  check('撤 m1 不影响 m2 中继', rc2b.status === 200
    && rc2b.text.includes('中继回复'), `${rc2b.status}`);

  // ---- m2 离线：改派 + 聊天，重启增量补齐不重 ----
  const m2CursorBeforeOffline = cursor.m2;
  procs.get('m2').kill('SIGKILL');
  await sleep(500);
  const reassign = await post(url.cap, '/api/team/push', {
    code, type: 'reassign', memberId: 'captain',
    payload: { taskId: 't-m2', assignee: 'm3', at: Date.now() },
  });
  await post(url.cap, '/api/team/push', {
    code, type: 'chat', memberId: 'captain',
    payload: { id: 'cap-while-m2-off', text: 'm2 离线期间先改派' },
    clientEventId: 'cap-while-m2-off',
  });
  check('m2 离线队长改派其任务给 m3', reassign.body.ok === true,
    JSON.stringify(reassign.body));
  url.m2 = await startSidecar('m2');
  const m2Back = await post(url.m2, '/api/team/mirror', {
    captainUrl: url.cap, code, since: m2CursorBeforeOffline,
    memberId: 'm2', wait: 3000,
  });
  const backTypes = (m2Back.body.events ?? []).map((e) => e.type);
  const backSeqs = (m2Back.body.events ?? []).map((e) => e.seq);
  check('m2 重启增量补齐改派+聊天',
    backTypes.includes('reassign')
    && (m2Back.body.events ?? []).some(
      (e) => e.type === 'chat' && e.payload?.id === 'cap-while-m2-off'),
  JSON.stringify(backTypes));
  check('m2 补齐事件 seq 不重且在游标后',
    new Set(backSeqs).size === backSeqs.length
    && backSeqs.every((s) => s > m2CursorBeforeOffline),
  JSON.stringify(backSeqs));
  check('m2 离线不掉席', m2Back.body.members?.includes('m2'),
    JSON.stringify(m2Back.body.members));
  cursor.m2 = m2Back.body.seq;

  // ---- kick / 黑名单 / unban ----
  const kick = await post(url.cap, '/api/team/push', {
    code, type: 'kick', memberId: 'captain', payload: { memberId: 'm3' },
  });
  check('队长 kick m3', kick.body.ok === true, JSON.stringify(kick.body));
  const kickedRejoin = await post(url.m3, '/api/team/mirror', {
    captainUrl: url.cap, code, since: 0, memberId: 'm3',
    explicitJoin: true,
  });
  check('被 kick 者凭码重入被拒', kickedRejoin.body.ok !== true
    || !kickedRejoin.body.members?.includes('m3'),
  JSON.stringify(kickedRejoin.body).slice(0, 200));
  const unban = await post(url.cap, '/api/team/push', {
    code, type: 'unban', memberId: 'captain', payload: { memberId: 'm3' },
  });
  const rejoined3 = await post(url.m3, '/api/team/mirror', {
    captainUrl: url.cap, code, since: 0, memberId: 'm3',
    explicitJoin: true,
  });
  check('unban 后 m3 可重入', unban.body.ok === true
    && rejoined3.body.ok === true
    && rejoined3.body.members?.includes('m3'),
  JSON.stringify(rejoined3.body.members));
  cursor.m3 = rejoined3.body.seq;

  // ---- 满员：第四队员填满五排，第五人拒绝，leave 释放 ----
  const joined4 = await post(url.m1, '/api/team/mirror', {
    captainUrl: url.cap, code, since: 0, memberId: 'm4',
    explicitJoin: true,
  });
  check('第四队员加入填满（队长+4）', joined4.body.ok === true
    && joined4.body.members?.length === 4,
  JSON.stringify(joined4.body.members));
  const joined5 = await post(url.m1, '/api/team/mirror', {
    captainUrl: url.cap, code, since: 0, memberId: 'm5',
    explicitJoin: true,
  });
  check('满员后第五队员被拒', joined5.body.ok !== true
    || !joined5.body.members?.includes('m5'),
  JSON.stringify(joined5.body).slice(0, 200));
  const leave4 = await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm4', type: 'leave', payload: {},
  });
  const afterLeave = await get(url.cap,
    `/api/team/pull?code=${code}&since=0&light=1`);
  check('m4 leave 释放名额', leave4.body.ok === true
    && !afterLeave.body.members?.includes('m4')
    && afterLeave.body.members?.length === 3,
  JSON.stringify(afterLeave.body.members));

  // ---- 公告 / ready / 三人镜像快照 ----
  await post(url.cap, '/api/team/push', {
    code, type: 'announce', memberId: 'captain',
    payload: { text: '今晚九点集合' },
  });
  for (const m of MEMBERS) {
    await post(url[m], '/api/team/push-remote', {
      captainUrl: url.cap, code, memberId: m, type: 'ready',
      payload: { ready: true },
    });
    await post(url[m], '/api/team/push-remote', {
      captainUrl: url.cap, code, memberId: m, type: 'member-snapshot',
      payload: { snapshot: { kind: 'snapshot', at: Date.now(), sessions: [{ id: `${m}-s1`, title: `${m} 任务对话`, messages: [{ role: 'user', content: '进行中' }], nodes: [] }] } },
    });
  }
  const capPull2 = await get(url.cap, `/api/team/pull?code=${code}&since=0&light=1`);
  const snapFrom = (capPull2.body.events ?? [])
    .filter((e) => e.type === 'member-snapshot').map((e) => e.memberId);
  const readyFrom = (capPull2.body.events ?? [])
    .filter((e) => e.type === 'ready').map((e) => e.memberId);
  check('队长拉到三人镜像快照与 ready',
    MEMBERS.every((m) => snapFrom.includes(m) && readyFrom.includes(m)),
  JSON.stringify({ snapFrom, readyFrom }));
  const seqBeforeCapRestart = capPull2.body.seq;

  // ---- 队长机重启：房间/名单/事件持久，队员继续 ----
  procs.get('cap').kill('SIGKILL');
  await sleep(500);
  url.cap = await startSidecar('cap');
  const capPull3 = await get(url.cap, `/api/team/pull?code=${code}&since=0&light=1`);
  check('队长机重启房间持久（名单+seq 不丢）',
    MEMBERS.every((m) => capPull3.body.members?.includes(m))
    && capPull3.body.seq >= seqBeforeCapRestart,
  JSON.stringify({ members: capPull3.body.members, seq: capPull3.body.seq }));
  const chatAfterCapRestart = await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm1', type: 'chat',
    payload: { id: 'm1-after-cap-restart', text: '队长机回来了' },
    clientEventId: 'm1-after-cap-restart',
  });
  check('队长机重启后队员聊天照常', chatAfterCapRestart.body.ok === true,
    JSON.stringify(chatAfterCapRestart.body));

  // ---- 改房间码：全队凭新码继续，旧码失效 ----
  const newCode = code === '654321' ? '123456' : '654321';
  const changed = await post(url.cap, '/api/team/change-code',
    { code, newCode });
  check('队长改房间码', changed.body.ok === true,
    JSON.stringify(changed.body).slice(0, 200));
  // 设计口径：旧码别名保留 10 分钟，成员凭旧码仍 resolve
  // 到新房，并从响应 code / room-code 事件学到新码
  const oldCodePull = await get(url.cap,
    `/api/team/pull?code=${code}&since=0&light=1`);
  check('旧码别名期 pull 回新码（成员据此学新码）',
    oldCodePull.body.ok === true && oldCodePull.body.code === newCode,
    `${oldCodePull.status} code=${oldCodePull.body.code}`);
  // m3 不走旧码跟随、直接凭新码 mirror：令牌格按码分格，
  // 靠队长索引兜底算轮换 proof 自愈（改码后切新码不掉线）
  const m3Direct = await post(url.m3, '/api/team/mirror', {
    captainUrl: url.cap, code: newCode, since: 0, memberId: 'm3',
  });
  check('m3 改码后直接凭新码 mirror 自愈',
    m3Direct.body.ok === true && m3Direct.body.members?.includes('m3'),
  JSON.stringify(m3Direct.body).slice(0, 200));
  cursor.m3 = m3Direct.body.seq;
  const followOk = {};
  for (const m of ['m1', 'm2']) {
    const pull = await post(url[m], '/api/team/mirror', {
      captainUrl: url.cap, code, since: 0, memberId: m,
    });
    followOk[m] = {
      ok: pull.body.ok === true && pull.body.members?.includes(m),
      learned: pull.body.code === newCode
        || (pull.body.events ?? []).some((e) => e.type === 'room-code'
          && e.payload?.code === newCode),
      respCode: pull.body.code,
      roomCodeEv: (pull.body.events ?? [])
        .filter((e) => e.type === 'room-code').length,
    };
    cursor[m] = pull.body.seq;
  }
  check('m1/m2 凭旧码跟随并学到新码（响应 code 透传）',
    ['m1', 'm2'].every((m) => followOk[m].ok && followOk[m].learned
      && followOk[m].respCode === newCode),
  JSON.stringify(followOk));
  code = newCode;
  const newCodeMirror = await post(url.m1, '/api/team/mirror', {
    captainUrl: url.cap, code, since: 0, memberId: 'm1',
  });
  check('学到新码后凭新码 mirror 照常',
    newCodeMirror.body.ok === true
    && newCodeMirror.body.members?.includes('m1')
    && (newCodeMirror.body.events ?? []).some(
      (e) => e.type === 'room-code' && e.payload?.code === newCode),
  JSON.stringify({
    body: newCodeMirror.body,
    ok: newCodeMirror.body.ok, members: newCodeMirror.body.members,
    events: (newCodeMirror.body.events ?? []).length,
    roomCodeEv: (newCodeMirror.body.events ?? [])
      .filter((e) => e.type === 'room-code').length,
  }));
  const chatNewCode = await post(url.m2, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm2', type: 'chat',
    payload: { id: 'm2-new-code', text: '新码聊天' },
    clientEventId: 'm2-new-code',
  });
  check('改码后聊天照常', chatNewCode.body.ok === true,
    JSON.stringify(chatNewCode.body));

  // ---- 解散：全员操作被拒 ----
  const dissolve = await post(url.cap, '/api/team/push', {
    code, type: 'dissolve', memberId: 'captain', payload: { at: Date.now() },
  });
  check('队长解散', dissolve.body.ok === true, JSON.stringify(dissolve.body));
  const after = {};
  for (const m of MEMBERS) {
    const r = await post(url[m], '/api/team/push-remote', {
      captainUrl: url.cap, code, memberId: m, type: 'chat',
      payload: { id: `${m}-after`, text: '还在吗' },
      clientEventId: `${m}-after`,
    });
    after[m] = r.body.ok !== true;
  }
  check('解散后三队员聊天全被拒', MEMBERS.every((m) => after[m]),
    JSON.stringify(after));
} finally {
  for (const p of procs.values()) { try { p.kill('SIGKILL'); } catch { /* 已退出 */ } }
  mock.close();
  for (const d of dirs.values()) rmSync(d, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed（同机四实例模拟，未真四机）`);
process.exit(fail ? 1 : 0);
