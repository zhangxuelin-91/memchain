// 协同可靠性集成：单 sidecar + core 真 HTTP 验证
// 1) 邀请码猜测限速：同来源错码满 20 次后 429（正确码也
//    先等一分钟，防 6 位码被局域网扫出拉走镜像）；
// 2) 多智能体中止后同任务重发不被在途去重 409 挡住
//    （慢 mock 提供商让首轮真在途，客户端断开后重发）。
// 运行：node tests/team-reliability.mjs
// 前置：cargo build --release -p memchain-core
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
  console.log(`SKIP core 二进制不存在：${CORE}`);
  process.exit(0);
}

// 慢 mock 提供商：每次对话睡 1.2s，让 multi 首轮真在途
let mockCalls = 0;
const mock = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    mockCalls += 1;
    setTimeout(() => {
      const out = JSON.stringify({
        choices: [{ message: { content: `回复${mockCalls}` } }],
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(out);
    }, 1200);
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockBase = `http://127.0.0.1:${mock.address().port}/v1`;

const dir = mkdtempSync(join(tmpdir(), 'mc-team-rel-'));
const PORT = 18941;
const proc = spawn(process.execPath, [join(ROOT, 'sidecar/server.mjs')], {
  env: {
    ...process.env,
    MEMCHAIN_PORT: String(PORT),
    MEMCHAIN_DATA_DIR: join(dir, 'data'),
    MEMCHAIN_WORKSPACE: join(dir, 'workspace'),
    MEMCHAIN_CORE_BIN: CORE,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const base = `http://127.0.0.1:${PORT}`;
const post = async (path, body, signal) => {
  const r = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify(body),
    signal,
  });
  const text = await r.text();
  // /api/multi 自 0.4.98 起回 SSE：解析 multi_result 帧，
  // 与旧 JSON 形 {final} 对齐断言口径
  if ((r.headers.get('content-type') || '').includes('event-stream')) {
    let result = {};
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue;
      try {
        const j = JSON.parse(line.slice(5).trim());
        if (j.multi_result) result = j.multi_result;
      } catch { /* [DONE]/坏帧 */ }
    }
    return { status: r.status, body: result };
  }
  let parsed = {};
  try { parsed = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: r.status, body: parsed };
};
const get = async (path) => {
  const r = await fetch(base + path);
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
try {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) break;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 200));
  }

  // --- 多智能体中止重发（先跑，限速段会封 team 接口） ---
  const saved = await post('/api/providers', {
    id: 'slowmock', name: 'slowmock', baseUrl: mockBase,
    models: ['m0', 'm1'], apiKey: 'sk-test', custom: true,
  });
  check('慢 mock 提供商已保存', saved.body.ok !== false,
    JSON.stringify(saved.body).slice(0, 160));
  const multiBody = {
    slots: ['slowmock / m0', 'slowmock / m1'], task: '中止重发测试',
    durationMin: 1, mode: 'auto',
  };
  const ctl = new AbortController();
  const first = post('/api/multi', multiBody, ctl.signal)
    .then((r) => ({ done: r }), (e) => ({ aborted: String(e) }));
  await new Promise((r) => setTimeout(r, 400)); // 首轮在途
  // 在途重复提交仍 409（双击防重不回退）
  const dup = await post('/api/multi', multiBody);
  check('在途重复提交仍 409', dup.status === 409
    && dup.body.reason === 'multi_duplicate', JSON.stringify(dup.body));
  ctl.abort(); // 用户点停止
  await first;
  await new Promise((r) => setTimeout(r, 200));
  // 中止后同任务重发：不能再被 409 挡（旧轮在 core 串行
  // 通道跑完后新轮真执行并回结论）
  const second = await post('/api/multi', multiBody);
  check('中止后同任务重发真跑通', second.status === 200
    && typeof second.body.final === 'string' && second.body.final.length > 0,
    `${second.status} ${JSON.stringify(second.body).slice(0, 200)}`);

  // --- 邀请码猜测限速 ---
  const created = await post('/api/team/create', {});
  const code = created.body.code;
  check('建房拿邀请码', /^\d{6}$/.test(code ?? ''), JSON.stringify(created.body));
  let lastStatus = 0;
  for (let i = 0; i < 20; i++) {
    const wrong = String(100000 + i) === code ? '999999' : String(100000 + i);
    const r = await get(`/api/team/pull?code=${wrong}&since=0&light=1`);
    lastStatus = r.status;
    if (r.status !== 404) break;
  }
  check('错码 pull 前 20 次回 404', lastStatus === 404, `last=${lastStatus}`);
  const blocked = await get(`/api/team/pull?code=${code}&since=0&light=1`);
  check('错码满 20 次后限速 429', blocked.status === 429
    && blocked.body.reason === 'team_rate_limited',
    `${blocked.status} ${JSON.stringify(blocked.body).slice(0, 160)}`);
} finally {
  try { proc.kill('SIGKILL'); } catch { /* 已退出 */ }
  mock.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
