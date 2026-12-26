// 好友直邀真集成：双 sidecar + 双 core 真 HTTP——队长建房后
// 把邀请直发到好友忆链收件箱，好友列出/忽略/再收/接受进房，
// 探活认忆链 sidecar，公网邀请被拒，解散后队员能退出释放名额。
// 运行：node tests/team-invite-e2e.mjs
// 前置：cargo build -p memchain-core（或 MEMCHAIN_CORE_BIN 指定）
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const CORE = process.env.MEMCHAIN_CORE_BIN
  || join(ROOT, 'target/debug/memchain-core');
let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`);
  ok ? pass++ : fail++;
};
if (!existsSync(CORE)) {
  console.log(`SKIP core 二进制不存在：${CORE}`);
  process.exit(0);
}

const procs = [];
const dirs = [];
async function startSidecar(port) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-team-invite-'));
  dirs.push(dir);
  const proc = spawn(process.execPath, [join(ROOT, 'sidecar/server.mjs')], {
    env: {
      ...process.env,
      MEMCHAIN_PORT: String(port),
      MEMCHAIN_DATA_DIR: join(dir, 'data'),
      MEMCHAIN_WORKSPACE: join(dir, 'workspace'),
      MEMCHAIN_CORE_BIN: CORE,
      MEMCHAIN_DISCOVERY: '0',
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

const CAP_PORT = 18951, MEM_PORT = 18952;
try {
  const cap = await startSidecar(CAP_PORT);
  const mem = await startSidecar(MEM_PORT);

  const created = await post(cap, '/api/team/create', {});
  const code = created.body.code;
  check('队长建房', /^\d{6}$/.test(code ?? ''), JSON.stringify(created.body));

  // 探活：好友忆链在跑
  const ping = await post(cap, '/api/team/ping-friend', { address: mem });
  check('好友探活在线', ping.body.online === true, JSON.stringify(ping.body));
  const pingDead = await post(cap, '/api/team/ping-friend',
    { address: 'http://127.0.0.1:18959' });
  check('探活离线不冒充', pingDead.body.online === false,
    JSON.stringify(pingDead.body));
  const pingPublic = await post(cap, '/api/team/ping-friend',
    { address: 'http://8.8.8.8:17890' });
  check('探活公网地址拒绝', pingPublic.status === 400,
    `${pingPublic.status} ${JSON.stringify(pingPublic.body)}`);

  // 直邀：队长 -> 好友收件箱
  const sent = await post(cap, '/api/team/invite-send', {
    toUrl: mem, fromName: '队长甲', captainUrl: cap, code,
  });
  check('直邀发送成功', sent.body.ok === true && !!sent.body.inviteId,
    JSON.stringify(sent.body));
  const inbox = await get(mem, '/api/team/invites');
  const inv = inbox.body.invites?.[0];
  check('好友收件箱收到邀请', inbox.body.invites?.length === 1
    && inv.fromName === '队长甲' && inv.code === code
    && inv.captainUrl === cap && inv.expiresAt > Date.now(),
  JSON.stringify(inbox.body));

  // 重发同房间：去重刷新，不堆第二条
  await post(cap, '/api/team/invite-send', {
    toUrl: mem, fromName: '队长甲', captainUrl: cap, code,
  });
  const inbox2 = await get(mem, '/api/team/invites');
  check('重发邀请去重', inbox2.body.invites?.length === 1,
    JSON.stringify(inbox2.body));

  // 公网队长地址的邀请被收件箱拒绝（钓鱼入口防线）
  const evil = await post(mem, '/api/team/invite', {
    fromName: '坏人', captainUrl: 'http://8.8.8.8:17890', code: '123456',
  });
  check('公网邀请拒绝', evil.status === 400,
    `${evil.status} ${JSON.stringify(evil.body)}`);

  // 忽略后收件箱清空
  const dismissed = await post(mem, '/api/team/invites/dismiss',
    { id: inv.id });
  const inbox3 = await get(mem, '/api/team/invites');
  check('忽略邀请', dismissed.body.removed === true
    && inbox3.body.invites?.length === 0, JSON.stringify(inbox3.body));

  // 再邀一次并接受：凭邀请地址+码 mirror 进房
  await post(cap, '/api/team/invite-send', {
    toUrl: mem, fromName: '队长甲', captainUrl: cap, code,
  });
  const inbox4 = await get(mem, '/api/team/invites');
  const inv2 = inbox4.body.invites?.[0];
  const joined = await post(mem, '/api/team/mirror', {
    captainUrl: inv2.captainUrl, code: inv2.code, since: 0, memberId: 'm1',
  });
  check('接受邀请进房', joined.body.ok === true
    && joined.body.members?.includes('m1'),
  JSON.stringify(joined.body).slice(0, 200));
  await post(mem, '/api/team/invites/dismiss', { id: inv2.id });

  // 解散后队员 leave 放行、名额释放（幽灵成员不占五排）
  const dissolve = await post(cap, '/api/team/push', {
    code, type: 'dissolve', memberId: 'captain', payload: {},
  });
  check('队长解散房间', dissolve.body.ok === true,
    JSON.stringify(dissolve.body));
  const leave = await post(mem, '/api/team/push-remote', {
    captainUrl: cap, code, memberId: 'm1', type: 'leave', payload: {},
  });
  check('解散后队员可退出', leave.body.ok === true,
    JSON.stringify(leave.body));
  const pull = await get(cap, `/api/team/pull?code=${code}&since=0&light=1`);
  check('退出后名单释放', !pull.body.members?.includes('m1'),
    JSON.stringify(pull.body.members));
  // 解散后聊天仍被挡
  const chat = await post(cap, '/api/team/push', {
    code, type: 'chat', memberId: 'captain',
    payload: { id: 'x1', text: '解散后不该发' },
  });
  check('解散后操作仍拒绝', chat.status === 403,
    `${chat.status} ${JSON.stringify(chat.body)}`);
} finally {
  for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* 已退出 */ } }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
