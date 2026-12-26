// 0.4.70 好友系统双 sidecar 模拟 e2e：申请→同意双向好友→
// 私信收发/未读/已读→拒绝→陌生人私信拦截→好友邀请进房
// 收件。两台 sidecar 同机不同端口/数据目录模拟局域网双机。
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('..', import.meta.url).pathname;
let pass = 0, fail = 0;
const t = (n, ok, extra = '') => {
  ok ? pass++ : fail++;
  console.log(`${ok ? 'ok ' : 'FAIL '}${n}${extra ? ` ${extra}` : ''}`);
};
const procs = [];
function startSidecar(port) {
  const data = mkdtempSync(join(tmpdir(), `mc-friend-${port}-`));
  const p = spawn(process.execPath, [join(root, 'sidecar/server.mjs')], {
    env: {
      ...process.env, MEMCHAIN_PORT: String(port),
      MEMCHAIN_DATA_DIR: data, MEMCHAIN_DISABLE_UPDATE: '1',
      MEMCHAIN_WORKSPACE: join(data, 'workspace'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.push(p);
  return p;
}
const A = 'http://127.0.0.1:17901';
const B = 'http://127.0.0.1:17902';
async function call(base, path, body) {
  const r = await fetch(base + path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify(body),
  });
  let d = {};
  try { d = await r.json(); } catch { d = {}; }
  return { status: r.status, d };
}
async function waitUp(base) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return true;
    } catch { /* 还没起 */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}
try {
  startSidecar(17901);
  startSidecar(17902);
  t('双 sidecar 启动', await waitUp(A) && await waitUp(B));

  // A 向 B 发好友申请
  let r = await call(A, '/api/team/friend-request-send', {
    toUrl: B, toPeerId: 'peer-bbbb', toName: '小乙',
    fromName: '小甲', myPeerId: 'peer-aaaa',
  });
  t('A 申请发送成功 pending', r.status === 200 && r.d.pending === true,
    JSON.stringify(r.d));
  r = await call(B, '/api/team/friends-state');
  t('B 收到申请', r.d.requestsIn?.length === 1
    && r.d.requestsIn[0].fromName === '小甲');
  const reqId = r.d.requestsIn?.[0]?.id;

  // 同意前陌生人私信拦截（C 不是好友）
  r = await call(B, '/api/team/friend-dm', {
    fromPeerId: 'peer-cccc', fromName: '陌生人', text: 'hi', port: 17903,
  });
  t('非好友私信被拒 403', r.status === 403, JSON.stringify(r.d));

  // B 同意 → 双向好友
  r = await call(B, '/api/team/friend-request-decide', {
    id: reqId, accept: true, myPeerId: 'peer-bbbb', myName: '小乙',
  });
  t('B 同意成功无 warn', r.status === 200 && r.d.accepted === true
    && !r.d.warn, JSON.stringify(r.d));
  r = await call(A, '/api/team/friends-state');
  t('A 侧双向好友', r.d.friends?.some((f) => f.peerId === 'peer-bbbb')
    && r.d.requestsOut?.length === 0);
  r = await call(B, '/api/team/friends-state');
  t('B 侧双向好友', r.d.friends?.some((f) => f.peerId === 'peer-aaaa'));

  // A 私信 B → B 未读 1 → 已读清零 → B 回复 A 未读
  r = await call(A, '/api/team/friend-dm-send', {
    peerId: 'peer-bbbb', text: '雪梨在吗', fromName: '小甲',
    myPeerId: 'peer-aaaa',
  });
  t('A 私信发送成功', r.status === 200 && r.d.ok === true,
    JSON.stringify(r.d));
  r = await call(B, '/api/team/friends-state?peerId=peer-aaaa');
  t('B 未读 1 且历史有消息', r.d.unread?.['peer-aaaa'] === 1
    && r.d.dms?.some((m) => m.text === '雪梨在吗' && m.from === 'peer'));
  r = await call(B, '/api/team/friend-dm-read', { peerId: 'peer-aaaa' });
  r = await call(B, '/api/team/friends-state');
  t('B 已读清零', !r.d.unread?.['peer-aaaa']);
  r = await call(B, '/api/team/friend-dm-send', {
    peerId: 'peer-aaaa', text: '在呢', fromName: '小乙',
    myPeerId: 'peer-bbbb',
  });
  t('B 回复发送成功', r.status === 200);
  r = await call(A, '/api/team/friends-state?peerId=peer-bbbb');
  t('A 未读回复且历史双向', r.d.unread?.['peer-bbbb'] === 1
    && r.d.dms?.length === 2);

  // 拒绝流程：C 申请 A，A 拒绝
  r = await call(A, '/api/team/friend-request', {
    fromPeerId: 'peer-cccc', fromName: '小丙', port: 17903,
  });
  t('C 申请到达 A', r.status === 200);
  r = await call(A, '/api/team/friends-state');
  const cReq = r.d.requestsIn?.find((x) => x.fromPeerId === 'peer-cccc');
  r = await call(A, '/api/team/friend-request-decide', {
    id: cReq?.id, accept: false, myPeerId: 'peer-aaaa', myName: '小甲',
  });
  t('A 拒绝成功', r.status === 200 && r.d.accepted === false);
  r = await call(A, '/api/team/friends-state');
  t('拒绝后申请清空未成好友', r.d.requestsIn?.length === 0
    && !r.d.friends?.some((f) => f.peerId === 'peer-cccc'));

  // 冒名同意回执拦截：没发过申请的 peer 回执被拒
  r = await call(A, '/api/team/friend-accepted', {
    fromPeerId: 'peer-zzzz', fromName: '冒名', port: 17909,
  });
  t('冒名同意回执 403', r.status === 403);

  // 好友邀请进房链路：A 建房 → 直邀 B → B 收件箱有邀请
  r = await call(A, '/api/team/create', {});
  const code = r.d.code || r.d.body?.code;
  t('A 建房拿到房间码', !!code, JSON.stringify(r.d).slice(0, 160));
  if (code) {
    r = await call(A, '/api/team/invite-send', {
      toUrl: B, fromName: '小甲', captainUrl: A, code,
      expectedPeerId: 'peer-bbbb',
    });
    // expectedPeerId 核对走发现 id，模拟机发现 id 与手填
    // peer-bbbb 不一致时 core 会拒直发（防冒充），此时不带
    // expectedPeerId 重发验证收件链路本身
    if (r.status !== 200) {
      r = await call(A, '/api/team/invite-send', {
        toUrl: B, fromName: '小甲', captainUrl: A, code,
      });
    }
    t('好友直邀发送', r.status === 200, JSON.stringify(r.d).slice(0, 160));
    r = await call(B, '/api/team/invites');
    t('B 收件箱有组队邀请', (r.d.invites ?? [])
      .some((i) => i.code === code), JSON.stringify(r.d).slice(0, 200));
  }
} finally {
  for (const p of procs) p.kill('SIGKILL');
}
console.log(`${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
