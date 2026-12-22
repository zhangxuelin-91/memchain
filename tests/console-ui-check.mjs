// Headless console check via CDP (chromium binary, no playwright dependency)
import { rmSync } from 'node:fs'; import { spawn } from 'node:child_process';
const BASE = 'http://127.0.0.1:17895';
const dir = '/tmp/mc-opt/data-ui-console'; rmSync(dir, { recursive: true, force: true });
rmSync('/tmp/mc-opt/chrome-profile', { recursive: true, force: true });
const srv = spawn('node', ['sidecar/server.mjs'], {
  cwd: process.env.HOME + '/workspace/agent-memory-app/memchain',
  env: { ...process.env, MEMCHAIN_PORT: '17895', MEMCHAIN_DATA_DIR: dir }, stdio: 'ignore' });
const api = async (p, o) => { const r = await fetch(BASE + p, o); return r.json(); };
const post = (p, d) => api(p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' }, body: JSON.stringify(d) });
for (let i = 0; i < 50; i++) { try { const h = await api('/api/health'); if (h.ok) break; } catch {} await new Promise(r => setTimeout(r, 100)); }
// seed: session + messages + extract nodes; frontend state has empty nodes (graph must sync from backend)
await post('/api/sessions', { id: 'ui1', title: '控制台核查会话' });
await api('/api/state', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
  body: JSON.stringify({ state: { sessions: [{ id: 'ui1', title: '控制台核查会话', parent: null,
    created: Date.now(), updated: Date.now(), messages: [
      { role: 'user', text: '决定青岚计划的预算是三千五百元，目标是下周完成联调，计划已经确认' },
      { role: 'user', text: '另外负责人定为陈晓峰，会议地点在三号楼报告厅，记得同步全员' }],
    nodes: [] }], active: 'ui1', shareGroups: [] } }) });
for (const t of ['决定青岚计划的预算是三千五百元，目标是下周完成联调，计划已经确认',
                 '另外负责人定为陈晓峰，会议地点在三号楼报告厅，记得同步全员'])
  await post('/api/sessions/ui1/messages', { role: 'user', text: t });
const ex = await post('/api/memory/extract', { sessionId: 'ui1' });
console.log('seed extract created=', ex.created);

const chrome = spawn(process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
  ['--headless', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=19223',
   '--user-data-dir=/tmp/mc-opt/chrome-profile', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 50 && !wsUrl; i++) {
  try { const list = await (await fetch('http://127.0.0.1:19223/json/list')).json();
    wsUrl = list[0]?.webSocketDebuggerUrl; } catch {}
  await new Promise(r => setTimeout(r, 200));
}
if (!wsUrl) { console.error('no CDP'); process.exit(2); }
const ws = new WebSocket(wsUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let seq = 0; const pending = new Map(); const errors = [];
ws.addEventListener('message', ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown')
    errors.push('exception: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error')
    errors.push('console.error: ' + m.params.args.map(a => a.value || a.description || '').join(' '));
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error')
    errors.push('log: ' + m.params.entry.text);
});
const cdp = (method, params = {}) => new Promise(res => {
  const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params }));
});
const evalJs = async expr => {
  const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error('eval fail: ' + expr + ' :: ' +
    (r.result.exceptionDetails.exception?.description || ''));
  return r.result?.result?.value;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
await cdp('Runtime.enable'); await cdp('Log.enable'); await cdp('Page.enable');
await cdp('Page.navigate', { url: BASE + '/' });
await sleep(2500);
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`); ok ? pass++ : fail++; };
check('前端加载零脚本错误', errors.length === 0, errors.join(' | ').slice(0, 400));
console.log('page state:', await evalJs(`JSON.stringify({sessions:DB.sessions.length,active:DB.active,sidecar:window.__mcSidecar,title:document.title})`));
await evalJs(`DB.active='ui1'; renderAll(); openGraph(); 'opened'`);
await sleep(1200);
const graphInfo = JSON.parse(await evalJs(`JSON.stringify({
  sessNodes: cur().nodes.map(n=>({id:n.id,title:n.title,kind:n.kind,parent:n.parent})),
  svgNodes: document.querySelectorAll('#graphSvg .gnode').length,
  svgEdges: document.querySelectorAll('#graphSvg .gedge').length,
  graphShown: document.querySelector('#graphWrap').classList.contains('show'),
  stats: document.querySelector('#graphStats').textContent})`));
console.log('graph:', JSON.stringify(graphInfo));
const backendNodes = (await api('/api/memory/nodes?sessionId=ui1')).nodes;
check('控制台入口打开图谱', graphInfo.graphShown);
check('图谱节点含 extract 节点(后端同步)', backendNodes.every(bn => graphInfo.sessNodes.some(n => n.id === bn.id)),
  `backend=${backendNodes.length} sess=${graphInfo.sessNodes.length}`);
check('SVG 节点数与会话节点一致', graphInfo.svgNodes === graphInfo.sessNodes.length,
  `svg=${graphInfo.svgNodes} sess=${graphInfo.sessNodes.length}`);
const parentLinks = graphInfo.sessNodes.filter(n => n.parent && graphInfo.sessNodes.some(x => x.id === n.parent)).length;
check('SVG 连线数与 parent 链一致', graphInfo.svgEdges === parentLinks, `edges=${graphInfo.svgEdges} links=${parentLinks}`);
// select budget node, edit via console form, save, verify search sync before state debounce (600ms)
const targetId = backendNodes[0].id;
await evalJs(`selectGraphNode(${JSON.stringify(targetId)}, true); 'sel'`);
await sleep(300);
const formVals = JSON.parse(await evalJs(`JSON.stringify({t:document.querySelector('#gsTitle').value,b:document.querySelector('#gsBody').value,tags:document.querySelector('#gsTags').value})`));
console.log('edit form:', JSON.stringify(formVals));
check('编辑表单回填节点 title/body/tags', formVals.b.includes('三千五百') && formVals.t.length > 0);
await evalJs(`document.querySelector('#gsTitle').value='紫藤工程预算定版';
  document.querySelector('#gsBody').value='决定紫藤工程的预算是九千九百元，目标是月底完成验收，计划已经确认';
  document.querySelector('#gsTags').value='紫藤工程, 预算定版';
  document.querySelector('#gsSave').click(); 'saved'`);
await sleep(350); // < 600ms state debounce: only PATCH can have synced by now
let r = (await api('/api/memory/search?q=' + encodeURIComponent('紫藤工程的经费额度') + '&sessionId=ui1&limit=5')).results;
check('界面编辑保存后检索立即同步(PATCH)', r[0]?.id === targetId && r[0].body.includes('九千九百'),
  `top=${r[0]?.id} ${r[0]?.body}`);
const bn2 = (await api('/api/memory/nodes?sessionId=ui1')).nodes.find(n => n.id === targetId);
check('界面编辑 tags 同步到后端', JSON.parse(bn2.tags).includes('预算定版'), bn2.tags);
// delete via console
await evalJs(`selectGraphNode(${JSON.stringify(targetId)}, true); document.querySelector('#gsDel').click(); 'deleted'`);
await sleep(500);
r = (await api('/api/memory/search?q=' + encodeURIComponent('紫藤工程的经费额度') + '&sessionId=ui1&limit=5')).results;
check('界面删除后检索不再返回', !r.some(x => x.id === targetId), `ids=${r.map(x => x.id)}`);
const afterDel = JSON.parse(await evalJs(`JSON.stringify({sessNodes:cur().nodes.length,svgNodes:document.querySelectorAll('#graphSvg .gnode').length})`));
check('界面删除后图谱节点减少', afterDel.svgNodes === afterDel.sessNodes, JSON.stringify(afterDel));
// 无模型会话(无 extract 节点):打开控制台应由前端提炼生成记忆点
await evalJs(`DB.sessions.push({id:'ui2',title:'无模型会话',parent:null,created:Date.now(),updated:Date.now(),
  messages:[{role:'user',text:'决定海棠工程的预算是七千七百元，目标是月底验收，计划确认'}],nodes:[]});
  DB.active='ui2'; save(); openGraph(); 'ui2'`);
await sleep(1000);
const ui2 = JSON.parse(await evalJs(`JSON.stringify(cur().nodes.map(n=>({id:n.id,title:n.title,body:n.body,kind:n.kind})))`));
console.log('ui2 nodes:', JSON.stringify(ui2));
check('无模型会话打开控制台生成记忆点', ui2.some(n => n.body.includes('七千七百')), JSON.stringify(ui2.map(n => n.id)));
check('前端记忆点 id 确定性(mp-会话-序号)', ui2.some(n => n.id === 'mp-ui2-0'));
await sleep(900); // state debounce push
r = (await api('/api/memory/search?q=' + encodeURIComponent('海棠工程的经费额度') + '&sessionId=ui2&limit=5')).results;
check('前端记忆点同步后可检索到值', r.some(x => x.body.includes('七千七百')), `ids=${r.map(x => x.id)}`);
check('全程零脚本错误', errors.length === 0, errors.join(' | ').slice(0, 400));
console.log(`\nSUMMARY console-ui pass=${pass}/${pass + fail}`);
ws.close(); chrome.kill(); srv.kill();
process.exit(fail ? 1 : 0);
