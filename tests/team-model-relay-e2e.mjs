// 0.4.71 队长分配模型中转双 sidecar 模拟 e2e：队长 A 配
// mock 上游模型 → 分配给没配模型的队友 B → B 待确认 →
// 接受 → B 经 team-relay slot 对话真中转（mock 收到队长
// 密钥、用量记 A 侧）→ 撤销 → B 调用明示失效。密钥只在
// A 与上游之间，B 侧状态/响应不含密钥。
// 运行：node tests/team-model-relay-e2e.mjs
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
  console.log(`SKIP core 二进制不存在：${CORE}`);
  process.exit(0);
}
const SECRET = 'sk-captain-secret-0471';
let upstreamAuth = '';
let upstreamBody = null;
const mock = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    upstreamAuth = req.headers.authorization || '';
    try { upstreamBody = JSON.parse(body); } catch { upstreamBody = null; }
    if (upstreamBody?.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"队长模型回复"}}]}\n\n');
      res.write('data: {"choices":[],"usage":{"prompt_tokens":11,'
        + '"completion_tokens":7,"total_tokens":18}}\n\n');
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: '队长模型回复' } }],
        usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
      }));
    }
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${mock.address().port}/v1`;

const procs = [];
const dirs = [];
function startSidecar(port) {
  const data = mkdtempSync(join(tmpdir(), `mc-relay-${port}-`));
  dirs.push(data);
  const p = spawn(process.execPath, [join(root, 'sidecar/server.mjs')], {
    env: {
      ...process.env, MEMCHAIN_PORT: String(port),
      MEMCHAIN_DATA_DIR: data, MEMCHAIN_DISABLE_UPDATE: '1',
      MEMCHAIN_WORKSPACE: join(data, 'workspace'),
      MEMCHAIN_CORE_BIN: CORE,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  procs.push(p);
  return p;
}
const A = 'http://127.0.0.1:17911';
const B = 'http://127.0.0.1:17912';
async function call(base, path, body) {
  const r = await fetch(base + path, body === undefined ? {} : {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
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
try {
  startSidecar(17911);
  startSidecar(17912);
  t('双 sidecar 启动', await waitUp(A) && await waitUp(B));

  // 队长 A 配置 mock 模型（密钥只进 A）
  let r = await call(A, '/api/providers', {
    id: 'mockcap', name: '队长Mock', baseUrl: mockBase,
    models: ['cap-model'], apiKey: SECRET, custom: true,
  });
  t('队长模型已配置', r.d.ok !== false, JSON.stringify(r.d).slice(0, 120));

  // A 分配给 B
  r = await call(A, '/api/team/model-relay-grant-send', {
    roomCode: 'TEAM-71', memberId: 'member-b', memberName: '小乙',
    toUrl: B, captainUrl: A, captainName: '队长甲',
    providerId: 'mockcap', providerName: '队长Mock', model: 'cap-model',
  });
  t('分配发送成功 pending', r.status === 200
    && r.d.grant?.status === 'pending', JSON.stringify(r.d).slice(0, 160));
  const grantId = r.d.grant?.id;
  t('分配响应不含密钥', !JSON.stringify(r.d).includes(SECRET));

  r = await call(B, '/api/team/model-relay-state');
  t('B 收到待确认分配', r.d.incoming?.length === 1
    && r.d.incoming[0].status === 'pending'
    && r.d.incoming[0].model === 'cap-model');
  t('B 状态不含密钥/令牌', !JSON.stringify(r.d).includes(SECRET)
    && !('token' in (r.d.incoming?.[0] ?? {})));

  // 未接受先调用应明示
  r = await call(B, '/api/chat', {
    slot: 'team-relay / cap-model', sessionId: 's-b',
    messages: [{ role: 'user', content: '你好' }],
  });
  t('未接受调用被拒明示', r.status === 403
    && /失效|还没接受/.test(r.d.hint || ''), JSON.stringify(r.d));

  // B 接受
  const incomingId = (await call(B, '/api/team/model-relay-state'))
    .d.incoming[0].id;
  r = await call(B, '/api/team/model-relay-offer-decide',
    { id: incomingId, accept: true });
  t('B 接受成功', r.status === 200 && r.d.status === 'accepted',
    JSON.stringify(r.d));
  r = await call(A, '/api/team/model-relay-state');
  t('A 侧授权已接受', r.d.grants?.[0]?.status === 'accepted');

  // B 经中转对话
  r = await call(B, '/api/chat', {
    slot: 'team-relay / cap-model', sessionId: 's-b',
    messages: [{ role: 'user', content: '队长模型在吗' }],
  });
  t('中转对话真回复', r.status === 200
    && r.text.includes('队长模型回复'), r.text.slice(0, 200));
  t('上游收到队长密钥（密钥只在队长机→上游）',
    upstreamAuth.includes(SECRET));
  t('中转不带队友 session/scope 给上游',
    !JSON.stringify(upstreamBody).includes('s-b'));

  r = await call(A, '/api/team/model-relay-state');
  t('用量记队长侧', r.d.grants?.[0]?.usage?.calls === 1
    && r.d.grants[0].usage.total > 0,
    JSON.stringify(r.d.grants?.[0]?.usage));

  // 伪造令牌直打队长中转被拒
  r = await call(A, '/api/team/model-relay-chat', {
    token: 'f'.repeat(48),
    messages: [{ role: 'user', content: '偷用' }],
  });
  t('伪造令牌中转被拒 403', r.status === 403, JSON.stringify(r.d));

  // 队长撤销 → B 明示失效
  r = await call(A, '/api/team/model-relay-grant-revoke', { id: grantId });
  t('撤销成功', r.status === 200 && r.d.grant?.status === 'revoked');
  r = await call(B, '/api/team/model-relay-state');
  t('B 侧收到撤销失效', r.d.incoming?.[0]?.status === 'revoked');
  r = await call(B, '/api/chat', {
    slot: 'team-relay / cap-model', sessionId: 's-b',
    messages: [{ role: 'user', content: '还在吗' }],
  });
  t('撤销后调用明示失效不假成功', r.status === 403
    && /失效/.test(r.d.hint || ''), JSON.stringify(r.d));
} finally {
  for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* 已退出 */ } }
  mock.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
console.log(`\nteam-model-relay-e2e ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
