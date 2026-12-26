// 团队功能矩阵补测（fix2-A，2026-12-26）：同机四实例
// （四 sidecar + 各自 core、独立端口/数据目录）真 HTTP，
// 补 race-day/quad/dual/collab/invite/friends/relay 未覆盖
// 或只断言形状的项：自定义码建房、改码后新成员凭新码入、
// 附近发现真 peer、历史队员在线/变灰判定（真 profile 事件
// + 前端 isOnline 同口径）、用量查看数据、改派不产生重复
// 任务、接管拒绝后指派不变/同意后接管、离线直接接管+
// 上线恢复无重复、解散->reopen 恢复、退出释放、队长退出
// 删房、重连聊天不重、上帝视角四窗数据源（父子孙层级+
// 离线快照保留）。未真四机/未 Windows 实机，如实标注。
// 运行：node tests/team-matrix-fix2a-e2e.mjs
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const CORE = process.env.MEMCHAIN_CORE_BIN
  || join(ROOT, 'target/debug/memchain-core');
if (!existsSync(CORE)) { console.log(`SKIP core 不存在 ${CORE}`); process.exit(0); }
let pass = 0, fail = 0;
const check = (section, n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  [${section}] ${n}${d ? '  :: ' + String(d).slice(0, 260) : ''}`);
  ok ? pass++ : fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 编译前端归约层（与界面同一份 teamCollab），对真事件流断言
const outDir = '/tmp/mc-matrix-fix2a/compiled';
rmSync('/tmp/mc-matrix-fix2a', { recursive: true, force: true });
execFileSync(join(ROOT, 'app/node_modules/.bin/tsc'), [
  'src/lib/teamCollab.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: join(ROOT, 'app'), stdio: 'pipe' });
const tc = createRequire(join(ROOT, 'app/package.json'))(
  join(outDir, 'teamCollab.js'));

const PORTS = { cap: 19161, m1: 19162, m2: 19163, m3: 19164 };
const procs = new Map(); const dirs = new Map();
async function startSidecar(tag) {
  if (!dirs.has(tag)) dirs.set(tag, mkdtempSync(join(tmpdir(), `mc-matrix-${tag}-`)));
  const dir = dirs.get(tag);
  const proc = spawn(process.execPath, [join(ROOT, 'sidecar/server.mjs')], {
    env: { ...process.env, MEMCHAIN_PORT: String(PORTS[tag]),
      MEMCHAIN_DATA_DIR: join(dir, 'data'),
      MEMCHAIN_WORKSPACE: join(dir, 'workspace'),
      MEMCHAIN_CORE_BIN: CORE,
      MEMCHAIN_DISCOVERY_NAME: `矩阵实验-${tag}`,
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
const url = {};
const pullAll = async (code) =>
  (await get(url.cap, `/api/team/pull?code=${code}&since=0&light=1`)).body;
const reduce = async (code) => tc.reduceTeamEvents((await pullAll(code)).events ?? []);

try {
  for (const port of Object.values(PORTS)) {
    let occupied = false;
    try { const r = await fetch(`http://127.0.0.1:${port}/api/health`,
      { signal: AbortSignal.timeout(800) }); occupied = r.ok; } catch { /* */ }
    if (occupied) throw new Error(`端口 ${port} 已有 sidecar，先清残留`);
  }
  for (const tag of Object.keys(PORTS)) url[tag] = await startSidecar(tag);
  console.log('四实例就绪（同机多实例，未真四机）');

  // ===== 建房（自定义码）/ 凭码加入 / 邀请好友 =====
  const created = await post(url.cap, '/api/team/create',
    { desiredCode: 'TEAM-A1' });
  let code = created.body.code;
  check('建房', '自定义房间码建房', created.body.ok === true && code === 'TEAM-A1',
    JSON.stringify(created.body));
  const join = (tag, c = code) => post(url[tag], '/api/team/mirror', {
    captainUrl: url.cap, code: c, since: 0, memberId: tag,
    explicitJoin: true });
  const j1 = await join('m1');
  check('加入', 'm1 凭码加入', j1.body.ok === true
    && j1.body.members?.includes('m1'), JSON.stringify(j1.body).slice(0, 160));
  // 好友申请/同意（m2 -> cap）再直邀进房
  const fr = await post(url.m2, '/api/team/friend-request-send', {
    toUrl: url.cap, fromName: '队员二' });
  const capFriends = await get(url.cap, '/api/team/friends-state');
  const reqIn = capFriends.body.requestsIn?.[0];
  check('邀请好友', '好友申请到达队长机', !!reqIn,
    `send=${JSON.stringify(fr.body).slice(0, 120)} req=${JSON.stringify(reqIn).slice(0, 160)}`);
  if (reqIn) {
    const dec = await post(url.cap, '/api/team/friend-request-decide',
      { id: reqIn.id, accept: true });
    check('邀请好友', '队长同意好友申请', dec.body.ok === true,
      JSON.stringify(dec.body).slice(0, 160));
  }
  const inv = await post(url.cap, '/api/team/invite-send', {
    toUrl: url.m2, fromName: '队长甲', captainUrl: url.cap, code });
  const inbox = await get(url.m2, '/api/team/invites');
  const inv0 = inbox.body.invites?.[0];
  check('邀请好友', '直邀到达 m2 收件箱', inv.body.ok === true
    && inv0?.code === code, JSON.stringify(inbox.body).slice(0, 200));
  const j2 = await join('m2');
  check('邀请好友', 'm2 接受直邀进房', j2.body.ok === true
    && j2.body.members?.includes('m2'), JSON.stringify(j2.body).slice(0, 160));

  // ===== 附近发现：真 peer（UDP 信标；沙箱可能挡广播） =====
  let peerFound = null;
  for (let i = 0; i < 10 && !peerFound; i++) {
    const d = await get(url.m1,
      '/api/team/discover?name=' + encodeURIComponent('队员一'));
    peerFound = (d.body.peers ?? []).find(
      (p) => p.port === PORTS.cap) ?? null;
    if (!peerFound) await sleep(1000);
  }
  if (peerFound) {
    check('附近发现', 'm1 发现队长机 peer（真 UDP 信标）', true,
      JSON.stringify(peerFound).slice(0, 200));
    check('附近发现', 'peer 新鲜度判定在线（isPeerFresh 同口径）',
      tc.isPeerFresh({ id: peerFound.id ?? '', url: '',
        lastSeen: peerFound.lastSeen }, Date.now()) === true
      && tc.isPeerFresh({ id: '', url: '',
        lastSeen: peerFound.lastSeen }, Date.now() + 60_000) === false,
      `lastSeen=${peerFound.lastSeen}`);
  } else {
    console.log('NOTE 附近发现：同机沙箱 UDP 广播未互达（peer 未出现），'
      + '发现接口形状由 dual-sim 覆盖；真机同 WiFi 待 Avery 实机验');
    const d = await get(url.m1, '/api/team/discover?name=x');
    check('附近发现', '发现接口形状 ok（peer 待真机）',
      d.body.ok === true && Array.isArray(d.body.peers),
      JSON.stringify(d.body).slice(0, 200));
  }

  // ===== 资料心跳：历史队员在线/变灰 + 用量查看 =====
  const usage = { sessions: 7, messages: 42, nodes: 13, chars: 9001 };
  await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm1', type: 'profile',
    payload: { name: '队员一', model: 'mock / m1-a',
      availableModels: ['mock / m1-a'], usage } });
  let st = await reduce(code);
  const prof = st.profiles.m1;
  check('在线状态', '队长侧收到 m1 资料（昵称/模型）',
    prof?.name === '队员一' && prof?.model === 'mock / m1-a',
    JSON.stringify(prof).slice(0, 200));
  check('在线状态', '心跳新鲜判在线、35 秒后判离线变灰（isOnline 同口径）',
    tc.isOnline(st.profiles, 'm1', Date.now()) === true
    && tc.isOnline(st.profiles, 'm1', Date.now() + 40_000) === false,
    `profile.at=${prof?.at} now=${Date.now()}`);
  check('用量查看', '用量随资料到达队长侧（对话/消息/节点/字数）',
    prof?.usage?.sessions === 7 && prof?.usage?.messages === 42
    && prof?.usage?.nodes === 13 && prof?.usage?.chars === 9001,
    JSON.stringify(prof?.usage));

  // ===== 分配 / 改派不重复 =====
  await post(url.cap, '/api/team/push', { code, type: 'task',
    memberId: 'captain', clientEventId: 't-a',
    payload: { taskId: 't-a', title: 'PWN 入口分析', assignee: 'm1',
      parentSessionTitle: '强网杯主对话', childSessionId: 'cap-sub-a',
      at: Date.now() } });
  await post(url.cap, '/api/team/push', { code, type: 'reassign',
    memberId: 'captain', payload: { taskId: 't-a', assignee: 'm2' } });
  // 重复改派同一人（双击/重试）不产生第二条任务
  await post(url.cap, '/api/team/push', { code, type: 'reassign',
    memberId: 'captain', payload: { taskId: 't-a', assignee: 'm2' } });
  st = await reduce(code);
  const ta = st.tasks.filter((t) => t.id === 't-a');
  check('改派', '改派 m1->m2 且重复改派不产生重复任务',
    ta.length === 1 && ta[0].assignee === 'm2'
    && ta[0].childSessionId === 'cap-sub-a',
    JSON.stringify(ta).slice(0, 200));

  // ===== skill 分配与越界拒绝 =====
  await post(url.cap, '/api/team/push', { code, type: 'skill-scope',
    memberId: 'captain',
    payload: { memberId: 'm2', skills: ['ctf-pwn'], mcp: [] } });
  const forged = await post(url.m2, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm2', type: 'skill-scope',
    payload: { memberId: 'm2', skills: ['越界-skill'], mcp: [] } });
  st = await reduce(code);
  check('skill', '队长 skill 分配生效、队员伪造被拒不覆盖',
    st.skillScopes.m2?.skills?.join() === 'ctf-pwn'
    && forged.body.ok !== true,
    `scope=${JSON.stringify(st.skillScopes.m2)} forged=${forged.status}`);

  // ===== 队伍聊天 + 重连不重 =====
  for (let i = 0; i < 5; i++) {
    await post(url.m1, '/api/team/push-remote', {
      captainUrl: url.cap, code, memberId: 'm1', type: 'chat',
      payload: { id: `mx-${i}`, text: `矩阵消息 ${i}` },
      clientEventId: `mx-${i}` });
  }
  await killSidecar('m2');
  url.m2 = await startSidecar('m2');
  const rejoin = await join('m2');
  const chatIds = (rejoin.body.events ?? [])
    .filter((e) => e.type === 'chat').map((e) => e.payload?.id);
  check('上线恢复', 'm2 重启重连：成员不重复、聊天不重不丢',
    rejoin.body.ok === true
    && rejoin.body.members?.filter((m) => m === 'm2').length === 1
    && chatIds.filter((id) => id?.startsWith('mx-')).length === 5
    && new Set(chatIds).size === chatIds.length,
    `members=${JSON.stringify(rejoin.body.members)} chats=${chatIds.length}`);

  // ===== 上帝视角数据源：父子孙层级 + 离线快照保留 =====
  const snapSess = (id, parent, title) => ({ id, title, goal: '',
    parent, updated: Date.now(),
    messages: [{ role: 'user', text: `${title} 内容`, meta: '' }],
    nodes: [] });
  await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm1', type: 'member-snapshot',
    payload: { snapshot: { kind: 'snapshot', at: Date.now(), sessions: [
      snapSess('g-parent', null, '主对话'),
      snapSess('g-child', 'g-parent', '子对话'),
      snapSess('g-grand', 'g-child', '孙对话'),
    ] } } });
  const j3 = await join('m3');
  check('加入', 'm3 加入（四窗满员）', j3.body.ok === true,
    JSON.stringify(j3.body.members));
  await post(url.cap, '/api/team/push', { code, type: 'task',
    memberId: 'captain', clientEventId: 't-m3',
    payload: { taskId: 't-m3', title: 'm3 的任务', assignee: 'm3',
      at: Date.now() } });
  await post(url.m3, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm3', type: 'member-snapshot',
    payload: { snapshot: { kind: 'snapshot', at: Date.now(), sessions: [
      snapSess('m3-sess', null, 'm3 对话') ] } } });
  st = await reduce(code);
  const m1Snap = st.memberSnapshots.m1?.sessions ?? [];
  const chain = Object.fromEntries(m1Snap.map((s) => [s.id, s.parent]));
  check('上帝视角', '四窗数据源：m1 父子孙层级完整',
    chain['g-parent'] === null && chain['g-child'] === 'g-parent'
    && chain['g-grand'] === 'g-child',
    JSON.stringify(chain));
  check('上帝视角', '四窗数据源：队长+m1+m3 快照齐（2x2 组合素材）',
    !!st.memberSnapshots.m1 && !!st.memberSnapshots.m3,
    `snapshots=${Object.keys(st.memberSnapshots)}`);

  // ===== 接管拒绝 / 同意 =====
  await post(url.cap, '/api/team/push', { code, type: 'takeover-request',
    memberId: 'captain',
    payload: { requestId: 'tk-1', toMemberId: 'm2', taskIds: ['t-a'],
      taskTitles: ['PWN 入口分析'], expiresAt: Date.now() + 600_000 } });
  await post(url.m2, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm2', type: 'takeover-response',
    payload: { requestId: 'tk-1', accept: false } });
  st = await reduce(code);
  check('接管拒绝', '拒绝回执落盘且任务指派不变',
    st.takeoverRequests['tk-1']?.status === 'refused'
    && st.tasks.find((t) => t.id === 't-a')?.assignee === 'm2',
    JSON.stringify(st.takeoverRequests['tk-1']).slice(0, 200));
  await post(url.cap, '/api/team/push', { code, type: 'takeover-request',
    memberId: 'captain',
    payload: { requestId: 'tk-2', toMemberId: 'm2', taskIds: ['t-a'],
      taskTitles: ['PWN 入口分析'], expiresAt: Date.now() + 600_000 } });
  await post(url.m2, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm2', type: 'takeover-response',
    payload: { requestId: 'tk-2', accept: true } });
  // 队长端收到同意后自动执行真接管（前端握手 effect 的事件口径）
  await post(url.cap, '/api/team/push', { code, type: 'takeover',
    memberId: 'captain', payload: { taskId: 't-a', assignee: 'captain' } });
  st = await reduce(code);
  check('接管同意', '同意回执后接管生效、指派回队长',
    st.takeoverRequests['tk-2']?.status === 'accepted'
    && st.tasks.find((t) => t.id === 't-a')?.assignee === 'captain',
    JSON.stringify(st.tasks.find((t) => t.id === 't-a')).slice(0, 200));

  // ===== 离线变灰队长直接接管 + 上线恢复 =====
  await killSidecar('m3');
  await post(url.cap, '/api/team/push', { code, type: 'takeover',
    memberId: 'captain', payload: { taskId: 't-m3', assignee: 'captain' } });
  st = await reduce(code);
  check('离线接管', 'm3 离线（进程停）队长直接接管其任务',
    st.tasks.find((t) => t.id === 't-m3')?.assignee === 'captain'
    && !!st.memberSnapshots.m3,
    `assignee=${st.tasks.find((t) => t.id === 't-m3')?.assignee} 离线快照保留=${!!st.memberSnapshots.m3}`);
  url.m3 = await startSidecar('m3');
  const j3b = await join('m3');
  check('上线恢复', 'm3 上线重连看到接管、席位不重复',
    j3b.body.ok === true
    && j3b.body.members?.filter((m) => m === 'm3').length === 1
    && (j3b.body.events ?? []).some((e) => e.type === 'takeover'
      && e.payload?.taskId === 't-m3'),
    `members=${JSON.stringify(j3b.body.members)}`);

  // ===== 改房间码：旧码别名 + 新成员凭新码 =====
  const changed = await post(url.cap, '/api/team/change-code',
    { code, newCode: 'TEAM-B2' });
  check('改房间码', '队长改码成功', changed.body.ok === true
    && changed.body.code === 'TEAM-B2', JSON.stringify(changed.body));
  const oldPull = await get(url.cap,
    `/api/team/pull?code=${code}&since=0&light=1`);
  check('改房间码', '旧码别名期 pull 回新码（成员自动迁移依据）',
    oldPull.body.code === 'TEAM-B2', `code=${oldPull.body.code}`);
  code = 'TEAM-B2';
  const j1b = await join('m1');
  check('改房间码', '改码后成员凭新码照常同步、席位不重',
    j1b.body.ok === true
    && j1b.body.members?.filter((m) => m === 'm1').length === 1,
    JSON.stringify(j1b.body.members));

  // ===== 踢人 / 解散 / reopen / 退出 =====
  await post(url.cap, '/api/team/push', { code, type: 'kick',
    memberId: 'captain', payload: { memberId: 'm3' } });
  const kicked = await join('m3');
  check('踢人', 'kick 后凭码重入被拒',
    kicked.body.ok !== true || !kicked.body.members?.includes('m3'),
    JSON.stringify(kicked.body).slice(0, 200));
  await post(url.cap, '/api/team/push', { code, type: 'dissolve',
    memberId: 'captain', payload: { at: Date.now() } });
  const chatAfterDissolve = await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm1', type: 'chat',
    payload: { id: 'mx-dissolved', text: '解散后消息' },
    clientEventId: 'mx-dissolved' });
  st = await reduce(code);
  check('解散', '解散后队员聊天被拒、归约 dissolved',
    chatAfterDissolve.body.ok !== true && st.dissolved === true,
    `chat=${chatAfterDissolve.status} dissolved=${st.dissolved}`);
  await post(url.cap, '/api/team/push', { code, type: 'reopen',
    memberId: 'captain', payload: {} });
  const chatAfterReopen = await post(url.m1, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm1', type: 'chat',
    payload: { id: 'mx-reopen', text: '重开后消息' },
    clientEventId: 'mx-reopen' });
  st = await reduce(code);
  check('解散', 'reopen 后恢复聊天、归约不再 dissolved',
    chatAfterReopen.body.ok === true && st.dissolved === false,
    `chat=${JSON.stringify(chatAfterReopen.body).slice(0, 120)}`);
  const leave = await post(url.m2, '/api/team/push-remote', {
    captainUrl: url.cap, code, memberId: 'm2', type: 'leave',
    payload: {} });
  const afterLeave = await pullAll(code);
  check('退出', 'm2 退出释放席位',
    leave.body.ok === true && !afterLeave.members?.includes('m2'),
    `members=${JSON.stringify(afterLeave.members)}`);
  // 队长退出删房：队员再同步得房间不存在明示
  await post(url.cap, '/api/team/push', { code, type: 'leave',
    memberId: 'captain', payload: {} });
  const gone = await post(url.m1, '/api/team/mirror', {
    captainUrl: url.cap, code, since: 0, memberId: 'm1' });
  check('退出', '队长退出删房后队员同步如实报房间不存在',
    gone.body.ok !== true,
    `${gone.status} ${JSON.stringify(gone.body).slice(0, 200)}`);
} finally {
  for (const tag of Object.keys(PORTS)) await killSidecar(tag);
  for (const dir of dirs.values()) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* */ }
  }
}
console.log(`\n${pass} passed, ${fail} failed（同机四实例真进程，未真四机/未 Windows 实机）`);
process.exit(fail ? 1 : 0);
