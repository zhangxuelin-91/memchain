// 团队双机模拟全链路：本地双 sidecar + 双 core（双端口、
// 双数据目录）模拟队长机/队员机，真 HTTP + 真 UDP 信标跑
// 协议/发现/分配/镜像/接管全链：
//   发现互见（含房间码指纹）-> 手动地址兜底加入（裸
//   host:port）-> 资料/聊天 -> 队长分配子对话任务 ->
//   队员快照镜像 -> skill-scope/model-assign -> 队员离线
//   （停进程）队长接管 -> 改派 -> 队员重启回归看到接管
//   与改派 -> 队长快照镜像队员拉到 -> 解散。
// 注意：这是同机双实例模拟，未真双机（真机防火墙/AP 隔离/
// 跨机广播仍需两台电脑同 WiFi 实测，界面已给核查清单）。
// 运行：node tests/team-dual-sim-e2e.mjs
// 前置：cargo build -p memchain-core（或 MEMCHAIN_CORE_BIN）
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const CORE = process.env.MEMCHAIN_CORE_BIN
  || (existsSync(join(ROOT, 'target/release/memchain-core'))
    ? join(ROOT, 'target/release/memchain-core')
    : join(ROOT, 'target/debug/memchain-core'));
let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`);
  ok ? pass++ : fail++;
};
if (!existsSync(CORE)) {
  console.log(`SKIP core 二进制不存在：${CORE}（先 cargo build -p memchain-core）`);
  process.exit(0);
}

const CAP_PORT = 18951, MEM_PORT = 18952;
const procs = new Map();
const dirs = [];
async function startSidecar(tag, port, name, dir) {
  const proc = spawn(process.execPath, [join(ROOT, 'sidecar/server.mjs')], {
    env: {
      ...process.env,
      MEMCHAIN_PORT: String(port),
      MEMCHAIN_DATA_DIR: join(dir, 'data'),
      MEMCHAIN_WORKSPACE: join(dir, 'workspace'),
      MEMCHAIN_CORE_BIN: CORE,
      MEMCHAIN_DISCOVERY_NAME: name,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.set(tag, proc);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return base;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`sidecar ${port} 起不来`);
}
const post = async (base, path, body) => {
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const get = async (base, path) => {
  const r = await fetch(base + path);
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const capDir = mkdtempSync(join(tmpdir(), 'mc-dual-cap-'));
const memDir = mkdtempSync(join(tmpdir(), 'mc-dual-mem-'));
dirs.push(capDir, memDir);
try {
  const cap = await startSidecar('cap', CAP_PORT, '队长机模拟', capDir);
  let mem = await startSidecar('mem', MEM_PORT, '队员机模拟', memDir);
  console.log(`captain=${cap} member=${mem} core=${CORE}（同机双实例模拟，未真双机）`);

  // 队长建房（发现信标带房间码指纹的前提）
  const created = await post(cap, '/api/team/create', {});
  const code = created.body.code;
  check('队长建房', /^\d{6}$/.test(code ?? ''), JSON.stringify(created.body));

  // 发现：双实例 UDP 信标互见（同机回环信标 + 广播），
  // 队员看到队长 peer 且 roomHash 与房间码指纹一致
  const { createHash } = await import('node:crypto');
  const roomHash = createHash('sha256').update(code).digest('hex').slice(0, 16);
  let capPeer = null, memPeer = null;
  for (let i = 0; i < 16 && (!capPeer || !memPeer); i++) {
    const dMem = await get(mem, '/api/team/discover?name=' + encodeURIComponent('队员机模拟'));
    capPeer = (dMem.body.peers ?? []).find((p) => p.port === CAP_PORT) ?? capPeer;
    const dCap = await get(cap, '/api/team/discover?name=' + encodeURIComponent('队长机模拟'));
    memPeer = (dCap.body.peers ?? []).find((p) => p.port === MEM_PORT) ?? memPeer;
    if (!capPeer || !memPeer) await sleep(500);
  }
  if (capPeer && memPeer) {
    check('发现：队员看到队长机', true, JSON.stringify(capPeer));
    check('发现：队长看到队员机', true, JSON.stringify(memPeer));
    check('发现：队长信标带房间码指纹', capPeer?.roomHash === roomHash,
      `peer=${capPeer?.roomHash} want=${roomHash}`);
  } else {
    // 沙箱/虚拟机常禁 UDP 广播发送（EPERM）或无私有网卡，
    // 信标发不出去时发现必然为空——如实 SKIP 不假 PASS，
    // 改验 discover 接口形状 + 下方手动地址兜底全链；
    // 信标编解码/peer 表/指纹匹配由 Rust 协议模拟单测覆盖，
    // 真发现需两台电脑同 WiFi（未真双机）。
    const d = await get(mem, '/api/team/discover?name=' + encodeURIComponent('队员机模拟'));
    console.log('SKIP 发现互见（本机 UDP 广播不可用或无私有网卡，信标发不出；未真双机）');
    check('发现接口形状（self/hint/peers）', d.body.ok === true
      && d.body.self?.port === MEM_PORT && Array.isArray(d.body.peers),
    JSON.stringify(d.body).slice(0, 200));
  }

  // 手动地址兜底：裸 host:port（无 scheme）加入
  const joined = await post(mem, '/api/team/mirror', {
    captainUrl: `127.0.0.1:${CAP_PORT}`, code, since: 0,
    memberId: 'm1', explicitJoin: true,
  });
  check('手动地址兜底加入（裸 host:port）', joined.body.ok === true
    && joined.body.members?.includes('m1'),
  JSON.stringify(joined.body).slice(0, 200));
  let cursor = joined.body.seq;
  const capUrl = `http://127.0.0.1:${CAP_PORT}`;

  // 资料 + 聊天双向
  await post(mem, '/api/team/push-remote', {
    captainUrl: capUrl, code, memberId: 'm1', type: 'profile',
    payload: { name: '小明', model: 'ds / deepseek-chat', availableModels: ['ds / deepseek-chat', 'kimi / k2'] },
  });
  await post(cap, '/api/team/push', {
    code, type: 'chat', memberId: 'captain',
    payload: { id: 'cap-c1', text: '开工了' }, clientEventId: 'cap-c1',
  });
  const memPull1 = await post(mem, '/api/team/mirror', {
    captainUrl: capUrl, code, since: cursor, memberId: 'm1', wait: 3000,
  });
  check('队员收到队长聊天', memPull1.body.events?.some(
    (e) => e.type === 'chat' && e.payload?.text === '开工了'),
  JSON.stringify(memPull1.body.events ?? []).slice(0, 200));
  cursor = memPull1.body.seq;

  // 分配：队长把子对话任务分给 m1，队员收到并回状态+子任务
  const task = await post(cap, '/api/team/push', {
    code, type: 'task', memberId: 'captain',
    payload: {
      taskId: 't1', title: '查三篇资料', assignee: 'm1',
      parentSessionTitle: '主对话', sessionId: 'cap-sub-1', at: Date.now(),
    },
    clientEventId: 't1',
  });
  check('队长分配任务', task.body.ok === true, JSON.stringify(task.body));
  const memPull2 = await post(mem, '/api/team/mirror', {
    captainUrl: capUrl, code, since: cursor, memberId: 'm1', wait: 3000,
  });
  check('队员收到分配', memPull2.body.events?.some(
    (e) => e.type === 'task' && e.payload?.assignee === 'm1'),
  JSON.stringify(memPull2.body.events ?? []).slice(0, 200));
  cursor = memPull2.body.seq;
  await post(mem, '/api/team/push-remote', {
    captainUrl: capUrl, code, memberId: 'm1', type: 'task-status',
    payload: { taskId: 't1', status: 'doing' },
  });

  // 镜像：队员发布工作区快照，队长增量拉到（只读看队员对话）
  const msnap = await post(mem, '/api/team/push-remote', {
    captainUrl: capUrl, code, memberId: 'm1', type: 'member-snapshot',
    payload: { snapshot: { kind: 'snapshot', at: Date.now(), sessions: [{ id: 'mem-s1', title: '队员任务对话', messages: [{ role: 'user', content: '查资料中' }], nodes: [] }] } },
  });
  check('队员发布镜像快照', msnap.body.ok === true, JSON.stringify(msnap.body));
  const capPull1 = await get(cap, `/api/team/pull?code=${code}&since=0&light=1`);
  check('队长拉到队员镜像与进行中状态',
    capPull1.body.events?.some((e) => e.type === 'member-snapshot')
    && capPull1.body.events?.some(
      (e) => e.type === 'task-status' && e.payload?.status === 'doing'),
    JSON.stringify((capPull1.body.events ?? []).map((e) => e.type)));

  // 队长定 Skill/MCP 作用域 + 指定模型，队员收到
  await post(cap, '/api/team/push', {
    code, type: 'skill-scope', memberId: 'captain',
    payload: { memberId: 'm1', skills: ['demo-skill'], mcp: ['alpha'] },
  });
  await post(cap, '/api/team/push', {
    code, type: 'model-assign', memberId: 'captain',
    payload: { memberId: 'm1', model: 'kimi / k2' },
  });
  const memPull3 = await post(mem, '/api/team/mirror', {
    captainUrl: capUrl, code, since: cursor, memberId: 'm1', wait: 3000,
  });
  check('队员收到 skill-scope 与 model-assign',
    memPull3.body.events?.some((e) => e.type === 'skill-scope'
      && e.payload?.skills?.includes('demo-skill'))
    && memPull3.body.events?.some((e) => e.type === 'model-assign'
      && e.payload?.model === 'kimi / k2'),
    JSON.stringify(memPull3.body.events ?? []).slice(0, 300));
  cursor = memPull3.body.seq;

  // 队员离线（停队员机进程）：队长接管 t1，再改派给 m2 占位
  procs.get('mem').kill('SIGKILL');
  await sleep(500);
  const takeover = await post(cap, '/api/team/push', {
    code, type: 'takeover', memberId: 'captain',
    payload: { taskId: 't1', fromMemberId: 'm1', assignee: 'captain', at: Date.now() },
  });
  check('队员离线队长接管', takeover.body.ok === true, JSON.stringify(takeover.body));
  const reassign = await post(cap, '/api/team/push', {
    code, type: 'reassign', memberId: 'captain',
    payload: { taskId: 't1', assignee: 'm2', at: Date.now() },
  });
  check('接管后改派', reassign.body.ok === true, JSON.stringify(reassign.body));

  // 队员机重启（同数据目录）：增量拉到接管+改派，不丢不重
  mem = await startSidecar('mem', MEM_PORT, '队员机模拟', memDir);
  const memPull4 = await post(mem, '/api/team/mirror', {
    captainUrl: capUrl, code, since: cursor, memberId: 'm1', wait: 3000,
  });
  const kinds = (memPull4.body.events ?? []).map((e) => e.type);
  check('队员回归看到接管与改派',
    kinds.includes('takeover') && kinds.includes('reassign'),
    JSON.stringify(kinds));
  check('队员回归仍在名单（离线不掉席）',
    memPull4.body.members?.includes('m1'),
    JSON.stringify(memPull4.body.members));
  cursor = memPull4.body.seq;

  // 队长快照镜像：队长推 snapshot，队员 pull 拉到
  const snap = await post(cap, '/api/team/push', {
    code, type: 'snapshot', memberId: 'captain',
    payload: { kind: 'snapshot', at: Date.now(), sessions: [{ id: 'cap-s1', title: '队长主对话', messages: [], nodes: [] }] },
  });
  check('队长发布镜像', snap.body.ok === true, JSON.stringify(snap.body));
  const memPull5 = await post(mem, '/api/team/mirror', {
    captainUrl: capUrl, code, since: cursor, memberId: 'm1', wait: 3000,
  });
  check('队员拉到队长镜像事件', memPull5.body.events?.some(
    (e) => e.type === 'snapshot'),
  JSON.stringify((memPull5.body.events ?? []).map((e) => e.type)));

  // 错误地址兜底口径：连不存在的队长机回人话错误不假成功
  const dead = await post(mem, '/api/team/mirror', {
    captainUrl: 'http://127.0.0.1:18999', code, since: 0, memberId: 'm1',
  });
  check('错地址加入如实失败', dead.body.ok !== true && !!dead.body.hint,
    JSON.stringify(dead.body).slice(0, 200));

  // 解散：队长解散后队员操作被拒
  const dissolve = await post(cap, '/api/team/push', {
    code, type: 'dissolve', memberId: 'captain', payload: { at: Date.now() },
  });
  check('队长解散', dissolve.body.ok === true, JSON.stringify(dissolve.body));
  const afterChat = await post(mem, '/api/team/push-remote', {
    captainUrl: capUrl, code, memberId: 'm1', type: 'chat',
    payload: { id: 'after', text: '还在吗' },
  });
  check('解散后队员聊天被拒', afterChat.body.ok !== true,
    JSON.stringify(afterChat.body).slice(0, 200));
} finally {
  for (const p of procs.values()) { try { p.kill('SIGKILL'); } catch { /* 已退出 */ } }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed（同机双实例模拟，未真双机）`);
process.exit(fail ? 1 : 0);
