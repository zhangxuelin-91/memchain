// 忆链 SLC 缓存机制实测：分层 / 因果预取真实计数 / 降级顺序 / 注入恒定 /
// 1000+ 节点延迟 / 重启与事件流重建。隔离数据目录 + mock 模型捕获注入量。
// 运行：node tests/slc-test.mjs（sidecar 端口 17893，mock 模型 17894）
import { spawn } from 'node:child_process';
import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const BASE = 'http://127.0.0.1:17893';
const DATA = '/tmp/mc-test-c', DATA_REB = '/tmp/mc-test-c-reb';
const rows = []; let failures = 0;
function check(name, cond, detail) {
  rows.push({ name, pass: !!cond, detail });
  if (!cond) failures++;
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} :: ${detail}`);
}
let srv = null, mockPayloads = [];
const mock = http.createServer((req, res) => {
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    mockPayloads.push(JSON.parse(b || '{}'));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
  });
});
await new Promise(r => mock.listen(17894, '127.0.0.1', r));
async function start(dataDir) {
  srv = spawn('node', [join(here, '../sidecar/server.mjs')],
    { env: { ...process.env, MEMCHAIN_DATA_DIR: dataDir, MEMCHAIN_PORT: '17893' }, stdio: 'ignore' });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('sidecar 未启动');
}
async function stop() { if (srv) { srv.kill(); await new Promise(r => setTimeout(r, 300)); srv = null; } }
const api = async (p, o) => (await fetch(BASE + p, o)).json();
const post = (p, d) => api(p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' }, body: JSON.stringify(d) });
const cnt = a => a.reduce((m, n) => (m[n.layer] = (m[n.layer] || 0) + 1, m), {});

// ---------- 主实例：1) 分层 2) 预取 4) 注入 5) 延迟 6) 重建 ----------
rmSync(DATA, { recursive: true, force: true });
await start(DATA);
const stateSessions = [];
async function putState(sess) {
  const i = stateSessions.findIndex(s => s.id === sess.id);
  if (i >= 0) stateSessions[i] = sess; else stateSessions.push(sess);
  return api('/api/state', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify({ state: { sessions: stateSessions, shareGroups: [] } }) });
}

// 1) L1/L2/L3 分层：新近=L1，历史增长后旧节点渐远降级
await post('/api/sessions', { id: 's-layer', title: 'layer' });
for (let i = 0; i < 20; i++)
  await post('/api/sessions/s-layer/messages', { role: 'user', text: `决定事项编号${i} 重要方案记录内容填充文字${i}` });
await post('/api/memory/extract', { sessionId: 's-layer' });
let nodes = (await api('/api/memory/nodes?sessionId=s-layer')).nodes;
check('1a 20条分层 L1=4/L2=8/L3=8', JSON.stringify(cnt(nodes)) === '{"L3":8,"L2":8,"L1":4}', JSON.stringify(cnt(nodes)));
const formerNewest = nodes.at(-1).id;
for (let i = 20; i < 40; i++)
  await post('/api/sessions/s-layer/messages', { role: 'user', text: `决定事项编号${i} 重要方案记录内容填充文字${i}` });
await post('/api/memory/extract', { sessionId: 's-layer' });
nodes = (await api('/api/memory/nodes?sessionId=s-layer')).nodes;
check('1b 40条分层 L1=4/L2=8/L3=28（旧节点降级）',
  JSON.stringify(cnt(nodes)) === '{"L3":28,"L2":8,"L1":4}' &&
  nodes.find(n => n.id === formerNewest).layer === 'L3',
  `${JSON.stringify(cnt(nodes))} 昔日最新节点现=${nodes.find(n => n.id === formerNewest).layer}`);
check('1c 最新4=L1 次新8=L2',
  nodes.slice(-4).every(n => n.layer === 'L1') && nodes.slice(-12, -4).every(n => n.layer === 'L2'),
  nodes.slice(-12).map(n => n.layer).join(','));

// 2) 因果预取真实命中：沿 parent 链预取、消费式计数、重复查询不刷数
const chain = ['alphaone', 'bravotwo', 'charliethree', 'deltafour'].map((w, i) => ({
  id: 'c' + i, title: w, body: `因果链节点 ${w} 独特内容记录`, kind: 'TAG 关键点',
  tags: [w], keys: [w], score: 80, layer: 'L2', parent: i ? 'c' + (i - 1) : null, created: 1000 + i }));
await putState({ id: 's-chain', title: 'chain', messages: [], nodes: chain });
let r = await api('/api/memory/search?q=alphaone&limit=1&sessionId=s-chain');
let slc = await api('/api/memory/slc');
check('2a 查A命中A，预取子节点B（added=1,hits=0）',
  r.results[0]?.id === 'c0' && slc.stats.prefetchAdded === 1 && slc.stats.prefetchHits === 0,
  `hit=${r.results.map(x => x.id)} stats=${JSON.stringify(slc.stats)}`);
r = await api('/api/memory/search?q=bravotwo&limit=1&sessionId=s-chain');
slc = await api('/api/memory/slc');
check('2b 查B命中预取（hits=1，消费后预取A/C）',
  r.results[0]?.id === 'c1' && slc.stats.prefetchHits === 1 && slc.stats.prefetchHitQueries === 1 &&
  slc.stats.prefetchAdded === 3 && slc.prefetchSize === 2,
  `hit=${r.results.map(x => x.id)} stats=${JSON.stringify(slc.stats)} size=${slc.prefetchSize}`);
for (let k = 0; k < 3; k++) await api('/api/memory/search?q=bravotwo&limit=1&sessionId=s-chain');
slc = await api('/api/memory/slc');
check('2c 重复查B×3 不重复计数（hits仍=1）',
  slc.stats.prefetchHits === 1 && slc.stats.prefetchHitQueries === 1,
  `queries=${slc.stats.queries} stats=${JSON.stringify(slc.stats)}`);
r = await api('/api/memory/search?q=charliethree&limit=1&sessionId=s-chain');
slc = await api('/api/memory/slc');
check('2d 查C命中预取（hits=2/added=5，命中率0.4）',
  r.results[0]?.id === 'c2' && slc.stats.prefetchHits === 2 && slc.stats.prefetchAdded === 5 &&
  slc.prefetchHitRate === 0.4,
  `hit=${r.results.map(x => x.id)} stats=${JSON.stringify(slc.stats)} rate=${slc.prefetchHitRate}`);

// 4) 注入恒定：历史 10/200/1200 节点，mock 捕获单次注入记忆字数
await post('/api/providers', { id: 'mock', baseUrl: 'http://127.0.0.1:17894/v1', models: ['m'], custom: true });
async function injectedChars(sessionId, q) {
  mockPayloads = [];
  const cr = await fetch(BASE + '/api/chat', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify({ providerId: 'mock', model: 'm', sessionId,
      messages: [{ role: 'user', content: q }] }) });
  await cr.text();
  return (mockPayloads[0]?.messages?.find(m => m.role === 'system')?.content || '').length;
}
const seedNodes = (prefix, n, layer = 'L2') => Array.from({ length: n }, (_, i) => ({
  id: prefix + i, title: '主题' + (i % 50),
  body: `injectkw 主题${i % 50} 记忆节点编号${i} 预算方案结论记录细节填充`,
  kind: i % 3 ? 'RAG 语义点' : 'TAG 关键点', tags: ['主题' + (i % 50)], keys: [],
  score: 50, layer, parent: i ? prefix + (i - 1) : null, created: 10000 + i }));
await putState({ id: 's-inj10', title: 'inj10', messages: [], nodes: seedNodes('a', 10) });
await putState({ id: 's-inj200', title: 'inj200', messages: [], nodes: seedNodes('b', 200) });
const many = seedNodes('m', 1200).map((n, i) => ({ ...n, layer: i >= 1196 ? 'L1' : i >= 1188 ? 'L2' : 'L3' }));
await putState({ id: 's-many', title: 'many', messages: [], nodes: many });
const inj10 = await injectedChars('s-inj10', 'injectkw 预算方案');
const inj200 = await injectedChars('s-inj200', 'injectkw 预算方案');

// 5) 1200 节点检索延迟（首查冷缓存 + 99 次热查）
const lat = []; let cold = null;
for (let i = 0; i < 100; i++) {
  const t0 = performance.now();
  await api(`/api/memory/search?q=${encodeURIComponent('主题' + (i % 50) + ' 预算方案')}&limit=8&sessionId=s-many`);
  const ms = performance.now() - t0;
  if (i === 0) cold = ms; else lat.push(ms);
}
lat.sort((a, b) => a - b);
const mean = lat.reduce((a, b) => a + b, 0) / lat.length, p95 = lat[Math.floor(lat.length * 0.95)];
check('5 1200节点检索延迟', p95 < 200,
  `cold=${cold.toFixed(1)}ms warmMean=${mean.toFixed(2)}ms P95=${p95.toFixed(2)}ms max=${lat.at(-1).toFixed(2)}ms (n=99热查)`);

const inj1200 = await injectedChars('s-many', 'injectkw 预算方案');
check('4a 注入量不随历史线性增长（10/200/1200节点）',
  inj1200 <= 4100 && inj1200 <= inj10 * 1.5 + 200,
  `10节点=${inj10}字 200节点=${inj200}字 1200节点=${inj1200}字`);
const longNodes = Array.from({ length: 5 }, (_, i) => ({
  id: 'long' + i, title: 'longkw', body: `longkw 编号${i} ` + '长'.repeat(3000), kind: 'TAG 关键点',
  tags: ['longkw'], keys: ['longkw'], score: 90, layer: 'L1', parent: null, created: 20000 + i }));
await putState({ id: 's-long', title: 'long', messages: [], nodes: longNodes });
const injLong = await injectedChars('s-long', 'longkw');
await putState({ id: 's-long3', title: 'long3', messages: [], nodes: [{ ...longNodes[0], id: 'longL3', layer: 'L3' }] });
const injLong3 = await injectedChars('s-long3', 'longkw');
check('4b 超长body按层截断（5×L1×3000字 / 1×L3×3000字）',
  injLong <= 4100 && injLong3 <= 200, `L1组注入=${injLong}字 L3单条注入=${injLong3}字`);

// 6) 重启一致性快照（停机后在降级实例之后验证）
const slcBefore = await api('/api/memory/slc');
const searchBefore = (await api('/api/memory/search?q=alphaone&limit=3&sessionId=s-chain'))
  .results.map(x => x.id + ':' + x.layer);
const layerBodiesBefore = (await api('/api/memory/nodes?sessionId=s-layer')).nodes.map(n => n.body).sort();
await stop();

// ---------- 降级实例：3) 预算收紧顺序 ----------
rmSync(DATA_REB, { recursive: true, force: true });
await start(DATA_REB);
const rebNodes = [];
for (let i = 0; i < 10; i++) rebNodes.push({ id: 'rag' + i, title: 'r' + i, body: '语义片段'.repeat(25), kind: 'RAG 语义点', tags: [], keys: [], score: 30, layer: 'L2', parent: null, created: 4000 + i });
for (let i = 0; i < 10; i++) rebNodes.push({ id: 'tagl1-' + i, title: 'u' + i, body: '关键原文'.repeat(25), kind: 'TAG 关键点', tags: [], keys: [], score: 90, layer: 'L1', parent: null, created: 5000 + i });
for (let i = 0; i < 10; i++) rebNodes.push({ id: 'tagl2-' + i, title: 't' + i, body: '关键摘要'.repeat(25), kind: 'TAG 关键点', tags: [], keys: [], score: 90, layer: 'L2', parent: null, created: 6000 + i });
for (let i = 0; i < 5; i++) rebNodes.push({ id: 'tagl3-' + i, title: 'v' + i, body: '关键索引'.repeat(25), kind: 'TAG 关键点', tags: [], keys: [], score: 90, layer: 'L3', parent: null, created: 3000 + i });
const rebState = { id: 's-reb', title: 'reb', messages: [], nodes: rebNodes };
await api('/api/state', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
  body: JSON.stringify({ state: { sessions: [rebState], shareGroups: [] } }) });
const phases = reb => reb.actions.map(a => a.phase).join(',');
let reb = await post('/api/memory/slc/rebalance', { budgetTokens: 1400 });
check('3a 预算1535→1400 只清RAG（相位1×8）',
  reb.tokensBefore === 1535 && phases(reb) === '1,1,1,1,1,1,1,1' && reb.moved.ragCleared === 8 && reb.satisfied,
  `before=${reb.tokensBefore} after=${reb.tokensAfter} phases=${phases(reb)} moved=${JSON.stringify(reb.moved)}`);
reb = await post('/api/memory/slc/rebalance', { budgetTokens: 1000 });
let rn = (await api('/api/memory/nodes?sessionId=s-reb')).nodes;
check('3b →1000 清完RAG后L1远端压L2（相位1×2+2×5，不动L2）',
  phases(reb) === '1,1,2,2,2,2,2' &&
  rn.filter(n => n.id.startsWith('tagl1-')).slice(0, 5).every(n => n.layer === 'L2') &&
  rn.filter(n => n.id.startsWith('tagl1-')).slice(5).every(n => n.layer === 'L1') &&
  rn.filter(n => n.id.startsWith('tagl2-')).every(n => n.layer === 'L2'),
  `after=${reb.tokensAfter} phases=${phases(reb)} L1远端5=${rn.filter(n => n.id.startsWith('tagl1-')).slice(0, 5).map(n => n.layer)}`);
reb = await post('/api/memory/slc/rebalance', { budgetTokens: 500 });
check('3c →500 压完L1才压L2（相位2×5+3×6）',
  phases(reb) === '2,2,2,2,2,3,3,3,3,3,3' && reb.satisfied,
  `after=${reb.tokensAfter} phases=${phases(reb)} moved=${JSON.stringify(reb.moved)}`);
reb = await post('/api/memory/slc/rebalance', { budgetTokens: 10 });
rn = (await api('/api/memory/nodes?sessionId=s-reb')).nodes;
check('3d →10 三相位耗尽如实satisfied=false，节点不删（35个全在L3）',
  reb.satisfied === false && rn.length === 35 && rn.every(n => n.layer === 'L3'),
  `after=${reb.tokensAfter} satisfied=${reb.satisfied} nodes=${rn.length} layers=${JSON.stringify(cnt(rn))}`);
// 状态同步恢复层级后单次大收紧：相位单调
await api('/api/state', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
  body: JSON.stringify({ state: { sessions: [rebState], shareGroups: [] } }) });
reb = await post('/api/memory/slc/rebalance', { budgetTokens: 500 });
const ph = reb.actions.map(a => a.phase);
check('3e 单次收紧1535→500 相位单调（1×10→2×10→3×6）',
  ph.every((p, i) => i === 0 || p >= ph[i - 1]) && phases(reb) ===
  [...Array(10).fill(1), ...Array(10).fill(2), ...Array(6).fill(3)].join(','),
  `before=${reb.tokensBefore} after=${reb.tokensAfter} phases=${phases(reb)}`);
await stop();

// ---------- 主实例重启：6) 缓存可重建 ----------
await start(DATA);
const slcAfter = await api('/api/memory/slc');
const searchAfter = (await api('/api/memory/search?q=alphaone&limit=3&sessionId=s-chain'))
  .results.map(x => x.id + ':' + x.layer);
check('6a 重启后分层/检索一致（预取缓存清空、统计归零）',
  JSON.stringify(slcAfter.layers) === JSON.stringify(slcBefore.layers) &&
  JSON.stringify(searchAfter) === JSON.stringify(searchBefore) &&
  slcAfter.prefetchSize === 0 && slcAfter.stats.queries === 0,
  `layers=${JSON.stringify(slcAfter.layers)} search=${searchAfter} prefetchSize=${slcAfter.prefetchSize}`);
await stop();
// 删节点缓存、留事件流（messages）→ 重启 extract 重建
const db = new DatabaseSync(join(DATA, 'memchain.db'));
db.prepare("DELETE FROM nodes WHERE session_id='s-layer'").run(); db.close();
await start(DATA);
await post('/api/memory/extract', { sessionId: 's-layer' });
nodes = (await api('/api/memory/nodes?sessionId=s-layer')).nodes;
check('6b 删节点后从消息事件流重建（40节点，分层/正文一致）',
  nodes.length === 40 && JSON.stringify(cnt(nodes)) === '{"L3":28,"L2":8,"L1":4}' &&
  JSON.stringify(nodes.map(n => n.body).sort()) === JSON.stringify(layerBodiesBefore),
  `nodes=${nodes.length} layers=${JSON.stringify(cnt(nodes))}`);
await stop(); mock.close();
console.log('\n' + JSON.stringify({ total: rows.length, failures, rows }, null, 2));
process.exit(failures ? 1 : 0);
