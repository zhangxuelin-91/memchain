// 局域网协同真集成：双 sidecar + 双 core（队长机/队员机各一份
// 数据目录）真 HTTP 跑全流程——建房/加入/资料模型/聊天长轮询
// 延迟实测/拆分分派/子任务/状态/远程越权拒绝/队长转让迁移。
// 队员连队长机走本机 LAN IP（非回环来源），队长机 sidecar 的
// teamRemote 标记与 core 权限矩阵真生效；无 LAN IP 时越权段
// 如实 SKIP。运行：node tests/team-collab-e2e.mjs
// 前置：cargo build --release -p memchain-core
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const CORE = process.env.MEMCHAIN_CORE_BIN
  || join(ROOT, 'target/release/memchain-core');
let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`);
  ok ? pass++ : fail++;
};
if (!existsSync(CORE)) {
  console.log(`SKIP core 二进制不存在：${CORE}（先 cargo build --release -p memchain-core）`);
  process.exit(0);
}
const lanIp = Object.values(networkInterfaces()).flat()
  .find((a) => a && !a.internal && (a.family === 'IPv4' || a.family === 4))
  ?.address;

const procs = [];
const dirs = [];
async function startSidecar(port) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-team-e2e-'));
  dirs.push(dir);
  const proc = spawn(process.execPath, [join(ROOT, 'sidecar/server.mjs')], {
    env: {
      ...process.env,
      MEMCHAIN_PORT: String(port),
      MEMCHAIN_DATA_DIR: join(dir, 'data'),
      MEMCHAIN_WORKSPACE: join(dir, 'workspace'),
      MEMCHAIN_CORE_BIN: CORE,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.push(proc);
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

const CAP_PORT = 18931, MEM_PORT = 18932;
try {
  const cap = await startSidecar(CAP_PORT);
  const mem = await startSidecar(MEM_PORT);
  // LAN IP 可达性探测：health 非本机应回 403（证明真从非回环
  // 来源连上）；隧道/虚拟网卡自连不通时回环跑全流程、越权段
  // SKIP（权限矩阵由 memchain-team collab 单测覆盖，同
  // team_lan.rs 的非回环不可达 SKIP 口径）。
  let lanReachable = false;
  if (lanIp) {
    try {
      const r = await fetch(`http://${lanIp}:${CAP_PORT}/api/health`,
        { signal: AbortSignal.timeout(3000) });
      lanReachable = r.status === 403;
    } catch { lanReachable = false; }
  }
  const capLan = lanReachable ? `http://${lanIp}:${CAP_PORT}` : cap;
  const memLan = lanReachable ? `http://${lanIp}:${MEM_PORT}` : mem;
  console.log(`captain=${cap} member=${mem} lanIp=${lanIp ?? '无'} lanReachable=${lanReachable}`);

  // 建房 + 加入
  const created = await post(cap, '/api/team/create', {});
  const code = created.body.code;
  check('队长建房拿邀请码', /^\d{6}$/.test(code ?? ''), JSON.stringify(created.body));
  const joined = await post(mem, '/api/team/mirror', {
    captainUrl: capLan, code, since: 0, memberId: 'm1',
  });
  check('队员凭邀请码加入', joined.body.ok === true
    && joined.body.members?.includes('m1'), JSON.stringify(joined.body).slice(0, 200));
  let cursor = joined.body.seq;

  // 资料（所用模型）回推，队长增量拉到
  const prof = await post(mem, '/api/team/push-remote', {
    captainUrl: capLan, code, memberId: 'm1', type: 'profile',
    payload: { name: '小明', model: 'kimi / k2', multiModels: ['kimi / k2', 'ds / deepseek-chat', ''] },
  });
  check('队员资料回推', prof.body.ok === true, JSON.stringify(prof.body));
  const pull1 = await get(cap, `/api/team/pull?code=${code}&since=${cursor}&light=1`);
  const profEv = pull1.body.events?.find((e) => e.type === 'profile');
  check('队长增量拉到队员模型资料', profEv?.payload?.model === 'kimi / k2'
    && pull1.body.state === null, JSON.stringify(profEv));
  cursor = pull1.body.seq;

  // 聊天长轮询延迟：队长挂起 pull，队员发聊天，测唤醒耗时 ×20
  const lat = [];
  for (let i = 0; i < 20; i++) {
    const t0 = Date.now();
    const waiting = get(cap, `/api/team/pull?code=${code}&since=${cursor}&wait=8000&light=1`);
    await new Promise((r) => setTimeout(r, 30)); // 确保 waiter 已挂上
    const sent = await post(mem, '/api/team/push-remote', {
      captainUrl: capLan, code, memberId: 'm1', type: 'chat',
      payload: { id: `c${i}`, text: `延迟测试 ${i}` },
      clientEventId: `c${i}`,
    });
    const got = await waiting;
    lat.push(Date.now() - t0 - 30);
    if (!sent.body.ok || !got.body.events?.some((e) => e.type === 'chat')) {
      check(`聊天长轮询第 ${i} 轮`, false, JSON.stringify(got.body).slice(0, 200));
      break;
    }
    cursor = got.body.seq;
  }
  lat.sort((a, b) => a - b);
  const avg = lat.reduce((a, b) => a + b, 0) / lat.length;
  const p95 = lat[Math.min(lat.length - 1, Math.floor(lat.length * 0.95))];
  check('聊天长轮询 20 轮全达', lat.length === 20);
  console.log(`LATENCY chat member->captain long-poll wake: avg=${avg.toFixed(1)}ms p50=${lat[10]}ms p95=${p95}ms max=${lat[lat.length - 1]}ms (含队员机代理+队长机落盘)`);
  check('聊天延迟 p95 < 500ms（LAN 毫秒级）', p95 < 500, `p95=${p95}ms`);

  // 队长拆分分派 -> 队员长轮询收到 -> 子任务+状态回推
  const task = await post(cap, '/api/team/push', {
    code, type: 'task', memberId: 'captain',
    payload: {
      taskId: 't1', title: '查三篇资料', assignee: 'm1',
      parentSessionTitle: '主对话', at: Date.now(),
    },
    clientEventId: 't1',
  });
  check('队长分派任务', task.body.ok === true, JSON.stringify(task.body));
  const memPull = await post(mem, '/api/team/mirror', {
    captainUrl: capLan, code, since: cursor, memberId: 'm1', wait: 5000,
  });
  check('队员增量收到分派', memPull.body.events?.some(
    (e) => e.type === 'task' && e.payload?.assignee === 'm1'),
  JSON.stringify(memPull.body.events ?? memPull.body).slice(0, 200));
  cursor = memPull.body.seq;
  await post(mem, '/api/team/push-remote', {
    captainUrl: capLan, code, memberId: 'm1', type: 'subtask',
    payload: { subId: 's1', parentTaskId: 't1', title: '先查第一篇', assignee: 'm1' },
    clientEventId: 's1',
  });
  await post(mem, '/api/team/push-remote', {
    captainUrl: capLan, code, memberId: 'm1', type: 'task-status',
    payload: { taskId: 't1', status: 'doing' },
  });
  const pull2 = await get(cap, `/api/team/pull?code=${code}&since=${cursor}&light=1`);
  check('队长看到子任务与进行中状态',
    pull2.body.events?.some((e) => e.type === 'subtask')
    && pull2.body.events?.some(
      (e) => e.type === 'task-status' && e.payload?.status === 'doing'),
    JSON.stringify(pull2.body.events ?? pull2.body).slice(0, 300));
  cursor = pull2.body.seq;

  // 队员快照（队长只读看队员对话）
  const msnap = await post(mem, '/api/team/push-remote', {
    captainUrl: capLan, code, memberId: 'm1', type: 'member-snapshot',
    payload: { snapshot: { kind: 'snapshot', at: Date.now(), sessions: [{ id: 'x', title: '队员对话', messages: [], nodes: [] }] } },
  });
  check('队员发布工作区快照', msnap.body.ok === true, JSON.stringify(msnap.body));

  // 远程越权：队员伪造队长专属类型 / 非成员聊天（需非回环来源）
  if (lanReachable) {
    const forged = await post(mem, '/api/team/push-remote', {
      captainUrl: capLan, code, memberId: 'm1', type: 'snapshot',
      payload: { kind: 'snapshot', sessions: [] },
    });
    check('队员伪造队长镜像被拒', forged.body.ok !== true,
      JSON.stringify(forged.body).slice(0, 200));
    const forgedTask = await post(mem, '/api/team/push-remote', {
      captainUrl: capLan, code, memberId: 'm1', type: 'task',
      payload: { taskId: 'evil', title: '伪造分派', assignee: 'm1' },
    });
    check('队员伪造分派被拒', forgedTask.body.ok !== true,
      JSON.stringify(forgedTask.body).slice(0, 200));
    const ghost = await post(capLan, '/api/team/push', {
      code, type: 'chat', memberId: 'ghost',
      payload: { id: 'g1', text: '我是外人' },
    });
    check('非成员局域网聊天被拒 403', ghost.status === 403,
      `${ghost.status} ${JSON.stringify(ghost.body).slice(0, 160)}`);
    const lanForbidden = await get(capLan, '/api/sessions');
    check('局域网其余接口仍 403', lanForbidden.status === 403,
      `${lanForbidden.status}`);
  } else {
    console.log('SKIP 远程越权段（LAN IP 不可达自连，来源回环无法区分远程；权限矩阵见 Rust collab 单测）');
  }

  // 队长转让：transfer -> 队员建新房 -> transfer-accept -> 旧队长迁移
  const beforeTransfer = (await get(cap, `/api/team/pull?code=${code}&since=0&light=1`)).body.seq;
  await post(cap, '/api/team/push', {
    code, type: 'transfer', memberId: 'captain',
    payload: { toMemberId: 'm1', at: Date.now() },
  });
  const newRoom = await post(mem, '/api/team/create', {});
  const newCode = newRoom.body.code;
  check('接任者本机建新房', /^\d{6}$/.test(newCode ?? ''), JSON.stringify(newRoom.body));
  const accept = await post(mem, '/api/team/push-remote', {
    captainUrl: capLan, code, memberId: 'm1', type: 'transfer-accept',
    payload: { fromMemberId: 'm1', captainUrl: memLan, code: newCode },
  });
  check('接任广播新房间地址', accept.body.ok === true, JSON.stringify(accept.body));
  const oldPull = await get(cap, `/api/team/pull?code=${code}&since=${beforeTransfer}&light=1`);
  const accEv = oldPull.body.events?.find((e) => e.type === 'transfer-accept');
  check('旧队长收到转让完成事件', accEv?.payload?.code === newCode
    && accEv?.payload?.captainUrl === memLan, JSON.stringify(accEv));
  const migrated = await post(cap, '/api/team/mirror', {
    captainUrl: memLan, code: newCode, since: 0, memberId: 'old-captain',
  });
  check('旧队长以成员身份加入新房间（权限切换）',
    migrated.body.ok === true && migrated.body.members?.includes('old-captain'),
    JSON.stringify(migrated.body).slice(0, 200));
} finally {
  for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* 已退出 */ } }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
