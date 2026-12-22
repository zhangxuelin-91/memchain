// 真 embedding 接口验证（本地 mock，无真实密钥）：
// 1) 配置 MEMCHAIN_EMBEDDING_PROVIDER/MODEL + 提供商后，检索走 OpenAI 兼容 /embeddings，
//    结果 vecSrc 由 local 变 remote，mock 收到正确的 model/input/Authorization。
// 2) 提供商未添加时降级本地并在 embedHint 平实说明；3) 未配置时纯本地、无报错提示。
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const SIDECAR = join(here, '../sidecar/server.mjs');
const MOCK_PORT = 17896, SIDE_PORT = 17897;
const base = `http://127.0.0.1:${SIDE_PORT}`;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let failures = 0;
const check = (name, ok, extra = '') => {
  console.log((ok ? 'PASS' : 'FAIL') + ' ' + name + (extra ? ' — ' + extra : ''));
  if (!ok) failures++;
};

// mock /embeddings：字符桶哈希向量，形状与 OpenAI 兼容接口一致
const mockCalls = [];
const mock = createServer((req, res) => {
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    const body = JSON.parse(b || '{}');
    mockCalls.push({ url: req.url, auth: req.headers.authorization, model: body.model, n: (body.input || []).length });
    const data = (body.input || []).map((text, index) => {
      const v = new Array(32).fill(0);
      for (const ch of String(text)) v[ch.charCodeAt(0) % 32] += 1;
      return { index, embedding: v };
    });
    res.writeHead(200, { 'content-type': 'application/json', 'x-memchain-client': '1' });
    res.end(JSON.stringify({ data }));
  });
});
await new Promise(r => mock.listen(MOCK_PORT, '127.0.0.1', r));

async function startSidecar(env) {
  const dataDir = mkdtempSync(join(tmpdir(), 'mc-embed-'));
  const srv = spawn('node', [SIDECAR], {
    env: { ...process.env, MEMCHAIN_PORT: SIDE_PORT, MEMCHAIN_DATA_DIR: dataDir,
           MEMCHAIN_WORKSPACE: join(dataDir, 'ws'), ...env },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(base + '/api/health'); if ((await r.json()).ok) break; } catch {}
    await sleep(100);
  }
  return srv;
}
const api = async (p, opt) => (await fetch(base + p, opt)).json();
const post = (p, d) => api(p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' }, body: JSON.stringify(d) });
async function seed() {
  const nodes = [
    { id: 'n1', title: '青岚计划预算', body: '青岚计划的预算是三千五百元。团队确认后记录在案。', kind: 'TAG 关键点', tags: [], keys: [], layer: 'L1', parent: null, created: Date.now() },
    { id: 'n2', title: '雾桥项目负责人', body: '雾桥项目的负责人是陈晓峰。后续工作围绕负责人展开。', kind: 'RAG 语义点', tags: [], keys: [], layer: 'L1', parent: null, created: Date.now() },
  ];
  await api('/api/state', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify({ state: { sessions: [{ id: 's1', title: '测试', created: Date.now(), updated: Date.now(), messages: [], nodes }] } }) });
}
const search = async q => (await api(`/api/memory/search?q=${encodeURIComponent(q)}&limit=5`)).results || [];

// 场景 1：配置齐全 → 真向量
let srv = await startSidecar({ MEMCHAIN_EMBEDDING_PROVIDER: 'mock', MEMCHAIN_EMBEDDING_MODEL: 'mock-embed' });
await post('/api/providers', { id: 'mock', name: 'Mock', baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
  models: ['mock-embed'], apiKey: 'test-key-123' });
await seed();
const first = await search('青岚计划的经费额度');
check('首查有结果且不阻塞', first.length > 0 && first[0].id === 'n1', JSON.stringify(first.map(x => x.id)));
await sleep(600); // 等后台填充真向量缓存
const second = await search('青岚计划的经费额度');
check('二查 vecSrc=remote', second[0]?.vecSrc === 'remote', 'vecSrc=' + second[0]?.vecSrc);
check('mock 收到 /v1/embeddings', mockCalls.length > 0 && mockCalls.every(c => c.url === '/v1/embeddings'),
  JSON.stringify(mockCalls.map(c => c.url)));
check('mock 收到 model 与 Bearer 密钥', mockCalls.every(c => c.model === 'mock-embed' && c.auth === 'Bearer test-key-123'));
check('mock 收到批量 input（查询+节点）', mockCalls.some(c => c.n >= 3), JSON.stringify(mockCalls.map(c => c.n)));
srv.kill(); await sleep(300);

// 场景 2：配置了但提供商没添加 → 降级本地 + 平实提示，不假装通
srv = await startSidecar({ MEMCHAIN_EMBEDDING_PROVIDER: 'nope', MEMCHAIN_EMBEDDING_MODEL: 'mock-embed' });
await seed();
await search('青岚计划的经费额度'); await sleep(400);
const degraded = await search('青岚计划的经费额度');
check('提供商未添加时 vecSrc=local', degraded[0]?.vecSrc === 'local', 'vecSrc=' + degraded[0]?.vecSrc);
check('embedHint 平实说明降级', /未配置|降级/.test(degraded[0]?.embedHint || ''), degraded[0]?.embedHint || '(无)');
srv.kill(); await sleep(300);

// 场景 3：未配置 embedding → 纯本地，无报错提示
srv = await startSidecar({});
await seed();
const local = await search('之前定的经费额度是三千开头的那个项目叫什么');
check('未配置时 vecSrc=local 且反查命中', local[0]?.vecSrc === 'local' && local[0]?.id === 'n1',
  JSON.stringify(local.map(x => [x.id, x.vecSrc])));
check('未配置时无 embedHint', !local[0]?.embedHint);
srv.kill(); mock.close();
console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
