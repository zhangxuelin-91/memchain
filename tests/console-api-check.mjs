// Console API checks against isolated sidecar on 17895 (fresh data dir per label)
import { rmSync } from 'node:fs'; import { spawn } from 'node:child_process';
const BASE = 'http://127.0.0.1:17895', label = process.argv[2] || 'console';
const dir = `/tmp/mc-opt/data-${label}-console`; rmSync(dir, { recursive: true, force: true });
const srv = spawn('node', [process.env.MC_SERVER_FILE || 'sidecar/server.mjs'], {
  cwd: process.env.HOME + '/workspace/agent-memory-app/memchain',
  env: { ...process.env, MEMCHAIN_PORT: '17895', MEMCHAIN_DATA_DIR: dir }, stdio: 'ignore' });
const api = async (p, o) => { const r = await fetch(BASE + p, o); let j; try { j = await r.json(); } catch { j = {}; } return { status: r.status, ...j }; };
const post = (p, d) => api(p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' }, body: JSON.stringify(d) });
const putState = sessions => api('/api/state', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
  body: JSON.stringify({ state: { sessions, shareGroups: [] } }) });
const search = async (q, sid) => (await api(`/api/memory/search?q=${encodeURIComponent(q)}&limit=8` +
  (sid ? `&sessionId=${sid}` : ''))).results || [];
for (let i = 0; i < 50; i++) { try { const h = await api('/api/health'); if (h.ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`); ok ? pass++ : fail++; };

// 1) extract 节点与对话关键点对应
await post('/api/sessions', { id: 'c1', title: '控制台核查' });
await putState([{ id: 'c1', title: '控制台核查', parent: null, created: Date.now(), updated: Date.now(), messages: [], nodes: [] }]);
const msgs = [
  { role: 'user', text: '决定青岚计划的预算是三千五百元，目标是下周完成联调，计划已经确认' },
  { role: 'assistant', text: '好的，青岚计划预算三千五百元已记录，联调目标后续跟进确认' },
  { role: 'user', text: '另外负责人定为陈晓峰，会议地点在三号楼报告厅，记得同步全员' },
  { role: 'user', text: '短' },
];
for (const m of msgs) await post('/api/sessions/c1/messages', m);
const ex = await post('/api/memory/extract', { sessionId: 'c1' });
const nodes1 = (await api('/api/memory/nodes?sessionId=c1')).nodes || [];
check('extract 建节点数=3(短消息跳过)', ex.created === 3 && nodes1.length === 3, `created=${ex.created} nodes=${nodes1.length}`);
check('extract 节点正文与消息一一对应', msgs.slice(0, 3).every(m => nodes1.some(n => n.body === m.text)));
check('extract 标题为正文前缀', nodes1.every(n => n.body.startsWith(n.title)));
check('extract parent 链顺序连接', nodes1[0].parent === null && nodes1[1].parent === nodes1[0].id && nodes1[2].parent === nodes1[1].id,
  nodes1.map(n => n.id.slice(-4) + '<-' + (n.parent || 'null').slice(-4)).join(' '));
check('extract 标签/语义键非空', nodes1.every(n => JSON.parse(n.tags).length && JSON.parse(n.sem_keys).length),
  nodes1.map(n => n.tags + '/' + n.sem_keys).join(' '));
check('extract kind/layer/score 合法', nodes1.every(n => /TAG|RAG/.test(n.kind) && /^L[123]$/.test(n.layer) && n.score > 0),
  nodes1.map(n => `${n.kind}/${n.layer}/${n.score}`).join(' '));
let r = await search('青岚计划的经费额度', 'c1');
check('extract 后检索命中预算节点', r[0]?.body.includes('三千五百'), `top=${r[0]?.body}`);

// 2) 编辑节点 title/body/tags 经 state PUT 后检索立即同步
const st = (await api('/api/state')).state;
const sess = st.sessions.find(s => s.id === 'c1');
// 前端 sess.nodes 此时为空(extract 节点不在前端状态里)——模拟控制台编辑需先有节点:
// 把后端节点按前端形状写回 state 再编辑(这正是前端应做的同步)
sess.nodes = nodes1.map(n => ({ id: n.id, title: n.title, body: n.body, kind: n.kind,
  tags: JSON.parse(n.tags), keys: JSON.parse(n.sem_keys), score: n.score, layer: n.layer,
  parent: n.parent, created: n.created }));
await putState(st.sessions);
const target = sess.nodes[0];
target.title = '紫藤工程预算定版';
target.body = '决定紫藤工程的预算是九千九百元，目标是月底完成验收，计划已经确认';
target.tags = ['紫藤工程', '预算定版'];
await putState(st.sessions);
const nodes2 = (await api('/api/memory/nodes?sessionId=c1')).nodes || [];
const edited = nodes2.find(n => n.id === target.id);
check('编辑后 nodes API 立即反映 title/body/tags',
  edited.title === target.title && edited.body === target.body && JSON.parse(edited.tags).includes('预算定版'),
  JSON.stringify(edited && { t: edited.title, tags: edited.tags }));
r = await search('紫藤工程的经费额度', 'c1');
check('编辑后检索新内容立即命中 Top1', r[0]?.id === target.id && r[0].body.includes('九千九百'), `top=${r[0]?.id} ${r[0]?.body}`);
r = await search('青岚计划的经费额度', 'c1');
check('编辑后旧实体查询不再以该节点为Top1且旧值消失', r[0]?.id !== target.id && !r.some(x => x.body.includes('三千五百') && x.id === target.id), `ids=${r.map(x => x.id)}`);
r = await search('预算定版', 'c1');
check('编辑后按新标签可检索', r.some(x => x.id === target.id), `ids=${r.map(x => x.id)}`);

// 3) nodes API 直接编辑(PATCH)与删除(DELETE)
const patch = await api('/api/memory/nodes/' + encodeURIComponent(target.id),
  { method: 'PATCH', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify({ title: '海棠工程预算', body: '决定海棠工程的预算是七千七百元，计划确认记录', tags: ['海棠工程'] }) });
check('PATCH /api/memory/nodes/:id 可用', patch.status === 200 && patch.ok, `status=${patch.status}`);
r = await search('海棠工程的经费额度', 'c1');
check('PATCH 后检索立即同步', r[0]?.id === target.id && r[0].body.includes('七千七百'), `top=${r[0]?.id} ${r[0]?.body}`);

// 4) 删除节点后检索不再返回(控制台删除语义:前端移除+state同步)
const st2 = (await api('/api/state')).state;
const sess2 = st2.sessions.find(s => s.id === 'c1');
sess2.nodes = sess2.nodes.filter(n => n.id !== target.id);
sess2.nodes.forEach(n => { if (n.parent === target.id) n.parent = null; });
await putState(st2.sessions);
const del = await api('/api/memory/nodes/' + encodeURIComponent(target.id), {method:'DELETE',headers:{'x-memchain-client':'1'}});
check('DELETE /api/memory/nodes/:id 可用', del.status === 200 && del.ok, `status=${del.status}`);
r = await search('海棠工程的经费额度', 'c1');
check('删除后检索不再返回该节点', !r.some(x => x.id === target.id), `ids=${r.map(x => x.id)}`);
const nodes3 = (await api('/api/memory/nodes?sessionId=c1')).nodes || [];
check('删除后 nodes API 无该节点', !nodes3.some(n => n.id === target.id), `nodes=${nodes3.length}`);

// 5) 图谱数据(parent链)与检索一致:链式查询返回的节点都在 nodes API 中且 parent 对应
const chainNodes = [0, 1, 2, 3].map(i => ({ id: 'g-' + i, title: '链环' + i,
  body: `节点代号链环${i}记录状态数值${i * 7}，校验码环${i}尾。`, kind: 'TAG 关键点',
  tags: [], keys: [], score: 70, layer: 'L1', parent: i ? 'g-' + (i - 1) : null, created: Date.now() - (4 - i) * 3600000 }));
await putState([{ id: 'g1', title: '图谱', parent: null, created: Date.now(), updated: Date.now(), messages: [], nodes: chainNodes }]);
r = await search('链环3的根本原因源头', 'g1');
const gNodes = (await api('/api/memory/nodes?sessionId=g1')).nodes || [];
const gById = new Map(gNodes.map(n => [n.id, n]));
check('图谱节点数与 state 一致', gNodes.length === 4, `nodes=${gNodes.length}`);
check('链式检索全链召回且顺序逆序', JSON.stringify(r.map(x => x.id)) === JSON.stringify(['g-3', 'g-2', 'g-1', 'g-0']),
  r.map(x => x.id).join(','));
check('检索结果 parent 与图谱数据一致', r.every(x => (gById.get(x.id)?.parent || null) === (x.parent || null)));
check('图谱 parent 链完整无断链', gNodes.every(n => !n.parent || gById.has(n.parent)));

// 6) semantic-edit 路由冒烟（业务全链在 Rust 集成测试
// memchain-core/tests/{mistake_book,console_reliability}.rs，
// 这里只守 sidecar 路由表映射不断）
const sem = await post('/api/memory/semantic-edit', { nodeId: 'g-0', instruction: '补充：路由冒烟标记' });
check('POST /api/memory/semantic-edit 路由可用', sem.status === 200 && sem.ok && sem.engine === 'local-rules',
  `status=${sem.status} engine=${sem.engine}`);

console.log(`\nSUMMARY console-api pass=${pass}/${pass + fail}`);
srv.kill();
process.exit(fail ? 1 : 0);
