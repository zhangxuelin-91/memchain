// 比赛前协同真实验（2026-12-26）：同机四实例（四 sidecar
// + 各自 core 子进程、独立端口/数据目录）真 HTTP 协议，
// 覆盖既有 e2e 空白：分配继承内容、skill 生效/越界、镜像
// 父子层级、接管握手、离线/队长掉线恢复、超级智能体同意
// 握手+真队友模型并发、12 路并发、一路失败、取消重发、
// 记忆共享/父子继承/召回准确率/记错本、聊天刷屏一致性、
// 关键延迟中位值。未真四机/未 Windows 实机，如实标注。
// 运行：node tests/team-race-day-e2e.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const CORE = process.env.MEMCHAIN_CORE_BIN
  || join(ROOT, 'target/debug/memchain-core');
let pass = 0, fail = 0;
const results = [];
const check = (section, n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${section}] ${n}${d ? '  :: ' + String(d).slice(0, 300) : ''}`);
  ok ? pass++ : fail++;
  results.push({ section, name: n, ok, detail: String(d).slice(0, 500) });
};
const timings = {};
const timeit = async (key, fn) => {
  const t0 = performance.now();
  const r = await fn();
  (timings[key] ??= []).push(Math.round(performance.now() - t0));
  return r;
};
const median = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
if (!existsSync(CORE)) { console.log(`SKIP core 不存在 ${CORE}`); process.exit(0); }

// ---- mock 模型上游：按 apiKey 区分是哪台机的密钥、按
// model 名区分行为（boom=500、slow=1.5s、其余 60ms）----
const mockCalls = [];
const mock = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let p = {}; try { p = JSON.parse(body); } catch { /* */ }
    const key = (req.headers.authorization || '').replace('Bearer ', '');
    const model = p.model || '?';
    mockCalls.push({ key, model, at: Date.now() });
    const reply = () => {
      if (model.includes('boom')) {
        res.writeHead(500, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'mock boom' } }));
      }
      const content = `MOCK[${model}|key=${key}] 结论`;
      if (p.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`);
        res.write('data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}}\n\n');
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ message: { content } }],
          usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }));
      }
    };
    setTimeout(reply, model.includes('slow') ? 1500 : 60);
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${mock.address().port}/v1`;

const PORTS = { cap: 19061, m1: 19062, m2: 19063, m3: 19064 };
const procs = new Map(); const dirs = new Map();
async function startSidecar(tag) {
  if (!dirs.has(tag)) dirs.set(tag, mkdtempSync(join(tmpdir(), `mc-race-${tag}-`)));
  const dir = dirs.get(tag);
  const proc = spawn(process.execPath, [join(ROOT, 'sidecar/server.mjs')], {
    env: { ...process.env, MEMCHAIN_PORT: String(PORTS[tag]),
      MEMCHAIN_DATA_DIR: join(dir, 'data'),
      MEMCHAIN_WORKSPACE: join(dir, 'workspace'),
      MEMCHAIN_CORE_BIN: CORE, MEMCHAIN_DISCOVERY_NAME: `比赛实验-${tag}`,
      MEMCHAIN_DISABLE_UPDATE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.set(tag, proc);
  const base = `http://127.0.0.1:${PORTS[tag]}`;
  for (let i = 0; i < 150; i++) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) return base; }
    catch { /* */ }
    await sleep(200);
  }
  throw new Error(`sidecar ${tag} 起不来`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function killSidecar(tag) {
  const p = procs.get(tag);
  if (p) { p.kill('SIGKILL'); procs.delete(tag); await sleep(400); }
}
const post = async (base, path, body) => {
  const r = await fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify(body) });
  const text = await r.text();
  let parsed = {}; try { parsed = JSON.parse(text); } catch { /* */ }
  return { status: r.status, body: parsed, text };
};
const get = async (base, path) => {
  const r = await fetch(base + path);
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
// SSE 请求：逐帧解析，记录首帧延迟与全部事件
async function ssePost(base, path, body, { signal } = {}) {
  const t0 = performance.now();
  const r = await fetch(base + path, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify(body), signal });
  const ctype = r.headers.get('content-type') || '';
  if (!ctype.includes('event-stream')) {
    const text = await r.text();
    let parsed = {}; try { parsed = JSON.parse(text); } catch { /* */ }
    return { status: r.status, json: parsed, events: [], content: '',
      firstMs: Math.round(performance.now() - t0),
      totalMs: Math.round(performance.now() - t0) };
  }
  const events = []; let content = ''; let firstMs = null;
  const reader = r.body.getReader(); const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const frame = buf.slice(0, idx); buf = buf.slice(idx + 2);
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim();
        if (!d || d === '[DONE]') continue;
        if (firstMs === null) firstMs = Math.round(performance.now() - t0);
        try {
          const j = JSON.parse(d); events.push(j);
          content += j.choices?.[0]?.delta?.content || '';
        } catch { /* 坏帧 */ }
      }
    }
  }
  return { status: r.status, events, content, firstMs,
    totalMs: Math.round(performance.now() - t0) };
}
const pullAll = async (capBase, code, since = 0) =>
  (await get(capBase, `/api/team/pull?code=${code}&since=${since}&light=1`)).body;

const url = {};
try {
  for (const port of Object.values(PORTS)) {
    let occupied = false;
    try { const r = await fetch(`http://127.0.0.1:${port}/api/health`,
      { signal: AbortSignal.timeout(800) }); occupied = r.ok; } catch { /* */ }
    if (occupied) throw new Error(`端口 ${port} 已有 sidecar，先清残留`);
  }
  for (const tag of Object.keys(PORTS)) url[tag] = await startSidecar(tag);
  console.log(`四实例就绪 cap=${url.cap}（同机多实例，未真四机）`);

  // 每台机配自己的 mock 提供商（密钥带机名，验真用谁的模型）
  for (const tag of Object.keys(PORTS)) {
    const r = await post(url[tag], '/api/providers', {
      id: `mock${tag}`, name: `mock${tag}`, baseUrl: mockBase,
      models: [`${tag}-a`, `${tag}-b`, `${tag}-c`, `${tag}-slow`, `${tag}-boom`],
      apiKey: `sk-${tag}`, custom: true });
    check('配置', `${tag} 提供商保存`, r.body.ok !== false, JSON.stringify(r.body).slice(0, 120));
  }

  // ===== A 组队异常路径 =====
  const created = await timeit('createRoom', () => post(url.cap, '/api/team/create', {}));
  const code = created.body.code;
  check('组队', '建房拿 6 位房间码', /^\d{6}$/.test(code ?? ''), JSON.stringify(created.body));
  const joinOne = (tag) => post(url[tag], '/api/team/mirror', {
    captainUrl: url.cap, code, since: 0, memberId: tag, explicitJoin: true });
  const joins = await timeit('joinConcurrent3', () =>
    Promise.all(['m1', 'm2', 'm3'].map(joinOne)));
  check('组队', '三队员并发加入全成功',
    joins.every((j) => j.body.ok === true),
    joins.map((j) => `${j.status}:${j.body.ok}`).join(' '));
  const dupJoin = await joinOne('m1');
  const afterDup = await pullAll(url.cap, code);
  check('组队', '重复加入不产生重复成员',
    dupJoin.body.ok === true
    && afterDup.members.filter((m) => m === 'm1').length === 1,
    `members=${JSON.stringify(afterDup.members)}`);
  const wrong = await post(url.m1, '/api/team/mirror', {
    captainUrl: url.cap, code: code === '000000' ? '111111' : '000000',
    since: 0, memberId: 'm1', explicitJoin: true });
  check('组队', '错房间码加入被拒', wrong.body.ok !== true,
    `${wrong.status} ${JSON.stringify(wrong.body).slice(0, 160)}`);

  // 聊天刷屏：3 队员并发各 10 条
  const flood = [];
  for (const tag of ['m1', 'm2', 'm3'])
    for (let i = 0; i < 10; i++)
      flood.push(post(url[tag], '/api/team/push-remote', {
        captainUrl: url.cap, code, memberId: tag, type: 'chat',
        clientEventId: `flood-${tag}-${i}`,
        payload: { text: `刷屏 ${tag} 第${i}条`, name: tag } }));
  const floodRes = await timeit('chatFlood30', () => Promise.all(flood));
  const room1 = await pullAll(url.cap, code);
  const chats = room1.events.filter((e) => e.type === 'chat');
  const seqs = room1.events.map((e) => e.seq);
  check('聊天', '刷屏 30 条全落盘不丢',
    floodRes.every((r) => r.body.ok === true) && chats.length === 30,
    `ok=${floodRes.filter((r) => r.body.ok).length}/30 chats=${chats.length}`);
  check('聊天', '事件序号唯一且单调递增',
    new Set(seqs).size === seqs.length
    && seqs.every((s, i) => i === 0 || s > seqs[i - 1]),
    `seq ${seqs[0]}..${seqs[seqs.length - 1]} n=${seqs.length}`);
  // 同 clientEventId 重发去重
  const resend = await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm1', type: 'chat',
    clientEventId: 'flood-m1-0', payload: { text: '刷屏 m1 第0条', name: 'm1' } });
  const room1b = await pullAll(url.cap, code);
  check('聊天', '同 clientEventId 重发去重不重复消息',
    room1b.events.filter((e) => e.type === 'chat').length === 30,
    `deduped=${resend.body.deduped} chats=${room1b.events.filter((e) => e.type === 'chat').length}`);

  // ===== B 分配对话继承 + 队员自己模型 =====
  const snapSessions = [
    { id: 'cap-parent', title: '强网杯主对话', goal: '解题', parent: null,
      updated: Date.now(),
      messages: [{ role: 'user', text: '主对话背景：PWN 题附件在共享盘' }],
      nodes: [] },
    { id: 'cap-child', title: 'PWN 子任务', goal: '拿 flag', parent: 'cap-parent',
      updated: Date.now(),
      messages: [{ role: 'user', text: '子任务细节：checksec 显示 Full RELRO，入口函数 vuln' }],
      nodes: [] },
  ];
  await post(url.cap, '/api/team/push', { code, type: 'snapshot',
    memberId: 'captain',
    payload: { kind: 'snapshot', at: Date.now(), sessions: snapSessions } });
  const assign = await timeit('assignPush', () => post(url.cap, '/api/team/push', {
    code, type: 'task', memberId: 'captain', clientEventId: 'task-pwn-1',
    payload: { taskId: 'task-pwn-1', title: 'PWN 子任务', assignee: 'm1',
      parentSessionId: 'cap-parent', parentSessionTitle: '强网杯主对话',
      childSessionId: 'cap-child', at: Date.now() } }));
  check('分配', '队长分配子对话给 m1', assign.body.ok === true, JSON.stringify(assign.body));
  const m1View = await post(url.m1, '/api/team/mirror',
    { captainUrl: url.cap, code, since: 0, memberId: 'm1' });
  const evs = m1View.body.events || [];
  const snapEv = evs.find((e) => e.type === 'snapshot');
  const childInSnap = snapEv?.payload?.sessions?.find((s) => s.id === 'cap-child');
  const taskEv = evs.find((e) => e.type === 'task'
    && e.payload?.taskId === 'task-pwn-1');
  check('分配', 'm1 收到分配且快照含子对话内容（继承）',
    !!taskEv && taskEv.payload.childSessionId === 'cap-child'
    && childInSnap?.messages?.[0]?.text?.includes('Full RELRO')
    && childInSnap?.parent === 'cap-parent',
    `task=${!!taskEv} child=${JSON.stringify(childInSnap?.messages)}`);
  // 分配时队员掉线：先分配给 m3，再杀 m3，重启后应看到
  await post(url.cap, '/api/team/push', { code, type: 'task',
    memberId: 'captain', clientEventId: 'task-off-1',
    payload: { taskId: 'task-off-1', title: '离线期间的任务', assignee: 'm3',
      parentSessionId: 'cap-parent', childSessionId: 'cap-child', at: Date.now() } });
  const m3Cursor = (await pullAll(url.cap, code)).seq;
  await killSidecar('m3');
  await post(url.cap, '/api/team/push', { code, type: 'chat',
    memberId: 'captain', payload: { text: 'm3 离线期间队长消息', name: '队长' } });
  url.m3 = await startSidecar('m3');
  const m3Back = await post(url.m3, '/api/team/mirror',
    { captainUrl: url.cap, code, since: 0, memberId: 'm3' });
  const m3Tasks = (m3Back.body.events || [])
    .filter((e) => e.type === 'task' && e.payload?.taskId === 'task-off-1');
  check('分配', '队员离线期间的分配，上线后补齐且不重复',
    m3Back.body.ok === true && m3Tasks.length === 1
    && (m3Back.body.members || []).includes('m3'),
    `tasks=${m3Tasks.length} members=${JSON.stringify(m3Back.body.members)}`);
  // m1 用自己模型跑任务对话
  const beforeKeys = mockCalls.length;
  const m1Chat = await ssePost(url.m1, '/api/chat', {
    slot: 'mockm1 / m1-a', sessionId: 'cap-child',
    messages: [{ role: 'user', content: '分析这个 PWN 题' }] });
  check('分配', 'm1 用自己模型回复（密钥=m1 的）',
    m1Chat.content.includes('key=sk-m1'),
    `content=${m1Chat.content.slice(0, 120)} calls=${JSON.stringify(mockCalls.slice(beforeKeys))}`);

  // ===== C skill 作用域生效/越界 =====
  await post(url.cap, '/api/team/push', { code, type: 'skill-scope',
    memberId: 'captain',
    payload: { memberId: 'm1', skills: ['ctf-pwn', 'ctf-crypto'], mcp: [] } });
  // m1 本机先有父子对话（导入分配对话后的形态），父作用域
  // 为队长给的名单，子作用域试图越界扩权应被收窄
  const m1Parent = (await post(url.m1, '/api/sessions', { title: '导入主对话' })).body.session?.id;
  const m1Child = (await post(url.m1, '/api/sessions',
    { title: '导入子对话', parent: m1Parent })).body.session?.id;
  await post(url.m1, '/api/scope', { scopes: {
    [m1Parent]: { skills: ['ctf-pwn', 'ctf-crypto'], mcp: [] } } });
  const scopeSet = await post(url.m1, '/api/scope', { scopes: {
    [m1Parent]: { skills: ['ctf-pwn', 'ctf-crypto'], mcp: [] },
    [m1Child]: { skills: ['ctf-pwn', 'ctf-crypto', '越界-skill'], mcp: ['越界-mcp'] },
  } });
  const scopeGet = await get(url.m1, '/api/scope');
  check('skill', '作用域落库且越界项被剔除明示',
    scopeSet.body.ok === true
    && JSON.stringify(scopeSet.body.dropped || []).includes('越界')
    && !(scopeGet.body.scopes?.[m1Child]?.skills || []).includes('越界-skill'),
    `set=${JSON.stringify(scopeSet.body).slice(0, 200)} get=${JSON.stringify(scopeGet.body).slice(0, 200)}`);
  const forged = await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm1', type: 'skill-scope',
    payload: { memberId: 'm1', skills: ['全都要'], mcp: [] } });
  check('skill', '队员伪造 skill-scope 被拒', forged.body.ok !== true,
    `${forged.status} ${JSON.stringify(forged.body).slice(0, 160)}`);

  // ===== D 上帝视角镜像父子层级 + 高频刷新 =====
  const memberSnap = { kind: 'snapshot', at: Date.now(), sessions: [
    { id: 'm1-parent', title: 'm1 主对话', goal: '', parent: null,
      updated: Date.now(), messages: [{ role: 'user', text: 'm1 在看 crypto' }], nodes: [] },
    { id: 'm1-child', title: 'm1 RSA 子对话', goal: '', parent: 'm1-parent',
      updated: Date.now(),
      messages: [{ role: 'assistant', text: '已分解 n，p=...' }], nodes: [] },
    { id: 'm1-grand', title: 'm1 孙对话', goal: '', parent: 'm1-child',
      updated: Date.now(), messages: [{ role: 'user', text: '孙层细节' }], nodes: [] },
  ] };
  for (let i = 0; i < 5; i++) {
    await timeit('mirrorRefresh', async () => {
      await post(url.m1, '/api/team/push-remote', { captainUrl: url.cap, code,
        memberId: 'm1', type: 'member-snapshot',
        payload: { snapshot: memberSnap } });
      return pullAll(url.cap, code);
    });
  }
  const godView = await pullAll(url.cap, code);
  const msEv = [...godView.events].reverse()
    .find((e) => e.type === 'member-snapshot' && e.memberId === 'm1');
  const sess = msEv?.payload?.snapshot?.sessions || [];
  check('镜像', '队长镜像看到 m1 父子孙三层层级完整',
    sess.length === 3
    && sess.find((s) => s.id === 'm1-child')?.parent === 'm1-parent'
    && sess.find((s) => s.id === 'm1-grand')?.parent === 'm1-child'
    && sess.find((s) => s.id === 'm1-child')?.messages?.[0]?.text?.includes('分解'),
    `sessions=${sess.map((s) => `${s.id}<-${s.parent}`).join(' ')}`);

  // ===== E 接管握手：拒绝 / 同意 / 冒名回执 =====
  const reqId1 = `tk-${Date.now()}-1`;
  await post(url.cap, '/api/team/push', { code, type: 'takeover-request',
    memberId: 'captain',
    payload: { requestId: reqId1, toMemberId: 'm2',
      taskIds: ['task-pwn-1'], taskTitles: ['PWN 子任务'],
      expiresAt: Date.now() + 60000 } });
  const refuse = await post(url.m2, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm2', type: 'takeover-response',
    payload: { requestId: reqId1, accept: false } });
  check('接管', 'm2 拒绝接管申请回执送达', refuse.body.ok === true, JSON.stringify(refuse.body));
  const reqId2 = `tk-${Date.now()}-2`;
  await post(url.cap, '/api/team/push', { code, type: 'takeover-request',
    memberId: 'captain',
    payload: { requestId: reqId2, toMemberId: 'm2',
      taskIds: ['task-pwn-1'], taskTitles: ['PWN 子任务'],
      expiresAt: Date.now() + 60000 } });
  // m3 冒名替 m2 同意（应被归约忽略；事件层先记录）
  await post(url.m3, '/api/team/push-remote', { captainUrl: url.cap, code,
    memberId: 'm3', type: 'takeover-response',
    payload: { requestId: reqId2, accept: true } });
  const accept = await post(url.m2, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm2', type: 'takeover-response',
    payload: { requestId: reqId2, accept: true } });
  const takeover = await post(url.cap, '/api/team/push', { code,
    type: 'takeover', memberId: 'captain',
    payload: { taskId: 'task-pwn-1', fromMemberId: 'm2',
      assignee: 'captain', at: Date.now() } });
  const roomE = await pullAll(url.cap, code);
  const respEvs = roomE.events.filter((e) => e.type === 'takeover-response');
  check('接管', 'm2 同意后队长接管事件落盘',
    accept.body.ok === true && takeover.body.ok === true
    && respEvs.some((e) => e.memberId === 'm2' && e.payload?.accept === true),
    `responses=${JSON.stringify(respEvs.map((e) => [e.memberId, e.payload?.accept]))}`);
  console.log('NOTE 冒名回执在事件层会被记录，归约层只认本人（Rust collab 单测覆盖）；前端弹窗纪律见报告');

  // ===== F 队长掉线 =====
  await killSidecar('cap');
  const t0 = performance.now();
  let capDownErr = '';
  try {
    const r = await post(url.m1, '/api/team/push-remote', {
      captainUrl: url.cap, code, memberId: 'm1', type: 'chat',
      payload: { text: '队长在吗', name: 'm1' } });
    capDownErr = `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`;
    check('掉线', '队长掉线时队员发送如实失败不假成功',
      r.body.ok !== true, capDownErr);
  } catch (e) {
    check('掉线', '队长掉线时队员发送如实失败不假成功', true, String(e).slice(0, 160));
  }
  console.log(`NOTE 队长掉线失败耗时 ${Math.round(performance.now() - t0)}ms`);
  url.cap = await startSidecar('cap');
  const roomF = await pullAll(url.cap, code);
  check('掉线', '队长重启后房间/成员/历史完整',
    roomF.ok !== false && (roomF.members || []).length >= 3
    && roomF.events.filter((e) => e.type === 'chat').length >= 30,
    `members=${JSON.stringify(roomF.members)} seq=${roomF.seq}`);

  // ===== G 超级智能体握手 + 真队友模型并发 =====
  const superSend = (tag, name) => post(url.cap, '/api/team/super-agent-request-send', {
    toUrl: url[tag], captainUrl: url.cap, memberId: tag, memberName: name,
    roomCode: code, sessionId: 'cap-parent', sessionTitle: '强网杯主对话',
    captainName: '队长' });
  const sReq = {};
  for (const tag of ['m1', 'm2', 'm3']) {
    sReq[tag] = await timeit('superRequestSend', () => superSend(tag, tag));
    check('超级', `向 ${tag} 发超级智能体申请`, sReq[tag].body.ok === true,
      JSON.stringify(sReq[tag].body).slice(0, 160));
  }
  for (const tag of ['m1', 'm2', 'm3']) {
    const st = await get(url[tag], '/api/team/model-relay-state');
    const pend = (st.body.superRequests || []).filter((r) => r.status === 'pending');
    check('超级', `${tag} 收到待同意申请（弹窗数据源）`, pend.length >= 1,
      `pending=${pend.length} from=${pend[0]?.captainName} session=${pend[0]?.sessionTitle}`);
  }
  // m3 拒绝，m1/m2 同意（各自选自己模型）
  const decide = async (tag, accept) => {
    const st = await get(url[tag], '/api/team/model-relay-state');
    const pend = (st.body.superRequests || []).find((r) => r.status === 'pending');
    return post(url[tag], '/api/team/super-agent-decide', accept
      ? { id: pend.id, accept: true, providerId: `mock${tag}`,
          model: `${tag}-a`, providerName: `mock${tag}`, memberUrl: url[tag] }
      : { id: pend.id, accept: false });
  };
  const d3 = await decide('m3', false);
  const d1 = await decide('m1', true);
  const d2 = await decide('m2', true);
  check('超级', 'm3 拒绝 / m1 m2 同意握手完成',
    d3.body.status === 'declined' && d1.body.status === 'accepted'
    && d2.body.status === 'accepted',
    `m3=${d3.body.status} m1=${d1.body.status} m2=${d2.body.status}`);
  const capState = await get(url.cap, '/api/team/model-relay-state');
  const outgoing = capState.body.superOutgoing || [];
  check('超级', '队长侧状态：m1/m2 accepted、m3 declined',
    outgoing.find((r) => r.memberId === 'm1')?.status === 'accepted'
    && outgoing.find((r) => r.memberId === 'm2')?.status === 'accepted'
    && outgoing.find((r) => r.memberId === 'm3')?.status === 'declined',
    JSON.stringify(outgoing.map((r) => [r.memberId, r.status, r.model])));
  const superSlots = outgoing.filter((r) => r.status === 'accepted')
    .map((r) => `team-super / ${r.id}`);
  const callsBefore = mockCalls.length;
  const superMulti = await ssePost(url.cap, '/api/multi', {
    slots: ['mockcap / cap-a', ...superSlots],
    task: '并发解这道 PWN 题，给结论', durationMin: 1, mode: 'auto',
    sessionId: 'cap-parent' });
  (timings.multiFirstEvent ??= []).push(superMulti.firstMs);
  const laneEvents = superMulti.events
    .map((e) => e.memchain_event).filter(Boolean);
  const multiResult = superMulti.events.find((e) => e.multi_result)?.multi_result;
  const newCalls = mockCalls.slice(callsBefore);
  check('超级', '发送后真用队友模型并发（m1/m2 密钥被调用）',
    newCalls.some((c) => c.key === 'sk-m1')
    && newCalls.some((c) => c.key === 'sk-m2')
    && !newCalls.some((c) => c.key === 'sk-m3'),
    `calls=${JSON.stringify(newCalls)}`);
  check('超级', '三路进度事件齐全（lane-start/done 各 3）',
    laneEvents.filter((e) => e.kind === 'lane-start').length === 3
    && laneEvents.filter((e) => e.kind === 'lane-done').length === 3,
    JSON.stringify(laneEvents.map((e) => `${e.kind}:${e.agent}:${e.text}`)).slice(0, 400));
  // Cairn 黑板架构：steps = 3 路 + 1 黑板 fact-intent 步
  check('超级', '汇总 steps=3路+黑板 且 final 非空不重复',
    multiResult?.steps?.length === 4
    && multiResult.steps.filter((x) => x.phase === 'fact-intent').length === 1
    && !!multiResult?.final,
    `steps=${multiResult?.steps?.map((s) => s.agent)} final=${String(multiResult?.final).slice(0, 120)}`);
  // 被选队友离线：一路失败不拖死全队
  await killSidecar('m2');
  const superOffline = await ssePost(url.cap, '/api/multi', {
    slots: ['mockcap / cap-a', ...superSlots],
    task: '队友离线时并发', durationMin: 1, mode: 'auto' });
  const offEvents = superOffline.events.map((e) => e.memchain_event).filter(Boolean);
  const offResult = superOffline.events.find((e) => e.multi_result)?.multi_result;
  check('超级', '一路队友离线：该路失败明示、其余完成、仍有汇总',
    offEvents.some((e) => e.kind === 'lane-failed')
    && offResult?.steps?.some((x) => x.phase === '失败')
    && offResult?.steps?.some((x) => x.phase === 'fact-intent')
    && !!offResult?.final,
    `events=${JSON.stringify(offEvents.map((e) => e.kind))} steps=${JSON.stringify(offResult?.steps?.map((s) => s.phase))}`);
  url.m2 = await startSidecar('m2');
  // 未同意直接用 team-super 槽位应被拒
  const fakeSuper = await ssePost(url.cap, '/api/chat', {
    slot: 'team-super / super-nonexistent', sessionId: 'cap-parent',
    messages: [{ role: 'user', content: 'hi' }] });
  check('超级', '未同意的超级槽位调用被拒明示',
    fakeSuper.status === 403 || fakeSuper.json?.ok === false,
    `${fakeSuper.status} ${JSON.stringify(fakeSuper.json).slice(0, 160)}`);

  // ===== H 12 路并发（4 实例各 3 路）+ 一路 boom =====
  const callsH = mockCalls.length;
  const hRuns = await timeit('multi12Concurrent', () => Promise.all(
    Object.keys(PORTS).map((tag) => ssePost(url[tag], '/api/multi', {
      slots: [`mock${tag} / ${tag}-a`, `mock${tag} / ${tag}-b`,
        tag === 'm3' ? `mock${tag} / ${tag}-boom` : `mock${tag} / ${tag}-c`],
      task: `${tag} 的并发任务`, durationMin: 1, mode: 'execute' }))));
  let hOk = 0; const hDetail = [];
  Object.keys(PORTS).forEach((tag, i) => {
    const r = hRuns[i];
    const mr = r.events.find((e) => e.multi_result)?.multi_result;
    const lanes = r.events.map((e) => e.memchain_event).filter(Boolean);
    const ok = !!mr?.final && mr.steps?.length >= 3;
    if (ok) hOk++;
    hDetail.push(`${tag}:steps=${mr?.steps?.length},laneDone=${lanes.filter((e) => e.kind === 'lane-done').length},laneFail=${lanes.filter((e) => e.kind === 'lane-failed').length},final=${!!mr?.final}`);
  });
  check('并发', '4 实例各 3 路共 12 路并发全部出汇总（m3 一路 boom 不拖死）',
    hOk === 4, hDetail.join(' | '));
  const hCalls = mockCalls.slice(callsH);
  check('并发', '12 路调用不串机（每台密钥只跑自己模型）',
    hCalls.every((c) => c.model.startsWith(c.key.replace('sk-', ''))),
    `calls=${hCalls.length} ${JSON.stringify(hCalls.map((c) => `${c.key}:${c.model}`)).slice(0, 300)}`);

  // ===== I 多智能体去重/取消重发 =====
  const slowBody = { slots: ['mockcap / cap-slow', 'mockcap / cap-a'],
    task: '取消重发实验', durationMin: 1, mode: 'execute' };
  const ctl = new AbortController();
  const first = ssePost(url.cap, '/api/multi', slowBody, { signal: ctl.signal })
    .then((r) => ({ done: r }), (e) => ({ aborted: String(e) }));
  await sleep(500);
  const dup = await ssePost(url.cap, '/api/multi', slowBody);
  check('并发', '在途重复提交 409 multi_duplicate',
    dup.status === 409 && dup.json?.reason === 'multi_duplicate',
    `${dup.status} ${JSON.stringify(dup.json || {}).slice(0, 160)} events=${dup.events.length}`);
  ctl.abort();
  await first;
  await sleep(300);
  const second = await ssePost(url.cap, '/api/multi', slowBody);
  const secondResult = second.events.find((e) => e.multi_result)?.multi_result;
  check('并发', '取消后同任务重发真跑通出汇总',
    second.status === 200 && !!secondResult?.final,
    `${second.status} final=${String(secondResult?.final).slice(0, 100)}`);

  // ===== J 记忆：共享/继承/召回/记错本/压力 =====
  const mkSession = async (title, parent) => {
    const r = await post(url.cap, '/api/sessions',
      { title, ...(parent ? { parent } : {}) });
    return r.body.session?.id;
  };
  const memParent = await mkSession('记忆父对话');
  const memChild = await mkSession('记忆子对话', memParent);
  const memGrand = await mkSession('记忆孙对话', memChild);
  const memSibling = await mkSession('无关对话');
  check('记忆', '父子孙对话创建', !!(memParent && memChild && memGrand),
    `${memParent} ${memChild} ${memGrand}`);
  // 20 条带唯一关键词事实 + 20 条干扰，写进父对话节点
  const facts = [];
  for (let i = 0; i < 20; i++) {
    const kw = `密钥词${i}号`;
    facts.push(kw);
    await post(url.cap, '/api/memory/nodes', { sessionId: memParent,
      title: `事实${i}：${kw} 对应值 VAL${i}`,
      body: `比赛备忘：${kw} 的值是 VAL${i}，只在父对话记录。`,
      kind: 'fact', tags: ['比赛'], keys: [kw] });
    await post(url.cap, '/api/memory/nodes', { sessionId: memParent,
      title: `干扰${i}：日常闲聊记录`,
      body: `今天天气不错，食堂排队，密钥词${i}号附近的话题但没有值。`,
      kind: 'note', tags: [], keys: [] });
  }
  await post(url.cap, '/api/sessions/' + memParent + '/messages',
    { role: 'user', text: '父对话关键事实：flag 格式是 QWB{...}，提交平台在内网' });
  const share = await timeit('shareOrganize', () => post(url.cap, '/api/share/organize',
    { sessionIds: [memParent, memChild, memGrand], treeRootId: memParent,
      name: '比赛记忆共享' }));
  check('记忆', '整棵树共享 organize 成功',
    share.body.ok === true || !!share.body.group,
    JSON.stringify(share.body).slice(0, 240));
  // 孙对话召回父事实（继承）
  let hit = 0; const missList = [];
  for (let i = 0; i < 20; i++) {
    const r = await timeit('memorySearch', () => get(url.cap,
      `/api/memory/search?q=${encodeURIComponent(facts[i] + ' 的值')}&sessionId=${memGrand}&limit=5`));
    const res = r.body.results || [];
    if (res.some((x) => JSON.stringify(x).includes(`VAL${i}`))) hit++;
    else missList.push(i);
  }
  check('记忆', `孙对话召回父事实命中率 ${hit}/20（带 20 条干扰）`,
    hit >= 16, `miss=${JSON.stringify(missList)}`);
  // 无关对话隔离：不带共享域不应召回父事实（或明显更少）
  const iso = await get(url.cap,
    `/api/memory/search?q=${encodeURIComponent('密钥词3号 的值')}&sessionId=${memSibling}&limit=5`);
  console.log(`NOTE 无关对话检索结果数=${(iso.body.results || []).length} `
    + `含VAL3=${JSON.stringify(iso.body.results || []).includes('VAL3')}`);
  // 记错本
  const mistake = await post(url.cap, '/api/memory/mistakes', {
    sessionId: memParent, wrong: 'flag 格式是 FLAG{...}',
    correct: 'flag 格式是 QWB{...}', note: '别再写错格式' });
  const mistakes = await get(url.cap,
    `/api/memory/mistakes?sessionId=${memParent}`);
  check('记忆', '记错本写入并可查',
    mistake.body.ok !== false
    && JSON.stringify(mistakes.body).includes('QWB'),
    `post=${JSON.stringify(mistake.body).slice(0, 160)} list=${JSON.stringify(mistakes.body).slice(0, 200)}`);
  // 长上下文压力：再灌 200 节点后检索延迟
  for (let i = 0; i < 200; i++)
    await post(url.cap, '/api/memory/nodes', { sessionId: memParent,
      title: `压力节点${i}`, body: `填充内容 ${i} `.repeat(20),
      kind: 'note', tags: [], keys: [] });
  const pressure = [];
  for (let i = 0; i < 10; i++) {
    const t = performance.now();
    await get(url.cap, `/api/memory/search?q=${encodeURIComponent('密钥词7号 的值')}&sessionId=${memGrand}&limit=8`);
    pressure.push(Math.round(performance.now() - t));
  }
  check('记忆', '240+ 节点压力下检索不卡（中位 <2000ms）',
    median(pressure) < 2000, `samples=${JSON.stringify(pressure)} median=${median(pressure)}ms`);

  // ===== K 延迟汇总 =====
  console.log('\n--- 延迟中位值（ms，同机回环，含进程/落盘开销）---');
  for (const [k, v] of Object.entries(timings))
    console.log(`LATENCY ${k}: median=${median(v)} samples=${JSON.stringify(v)}`);
} finally {
  for (const tag of [...procs.keys()]) await killSidecar(tag);
  mock.close();
  for (const dir of dirs.values()) rmSync(dir, { recursive: true, force: true });
}
writeFileSync('/tmp/testlab-logs/race-day-results.json',
  JSON.stringify({ pass, fail, results, timings }, null, 2));
console.log(`\n${pass} passed, ${fail} failed（同机四实例真进程，未真四机/未 Windows 实机）`);
process.exit(fail ? 1 : 0);
