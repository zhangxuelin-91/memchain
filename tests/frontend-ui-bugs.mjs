// 前端 UI 组回归：小屏抽屉/模型菜单定位/发送保留/折叠同步/作用域只缩不扩/
// TAG 编号一致/绿点黑白。构建产物输出 /tmp（不动 frontend-dist 发布包），
// mock API + 无头 Chromium CDP 真点。
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { extname, join } from 'node:path';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const DIST = process.env.MC_DIST || '/tmp/mc-frontend-ui-dist';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`);
  ok ? pass++ : fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!process.env.MC_SKIP_BUILD) {
  execFileSync('npx', ['vite', 'build', '--outDir', DIST, '--emptyOutDir'],
    { cwd: ROOT + '/app', stdio: 'inherit' });
}

// 静态口径：绿状态点清掉，节点功能色保留
const css = ['layout', 'settings', 'console'].map(
  (f) => readFileSync(`${ROOT}/app/src/styles/${f}.css`, 'utf8')).join('\n');
check('窗口绿点/绿状态点已黑白化',
  !css.includes('#28c840') && !css.includes('#22c55e') && css.includes('.mc-dot.max'));
check('节点 Hint 功能绿保留', css.includes('.gnode.c-hint{color:#2ea44f}'));

// ---- mock API ----
let failNextPost = false;
let childSeq = 0;
const sessions = [
  { id: 'p1', title: '父对话', parent: null, created: 1, updated: 3 },
  { id: 'c1', title: '子对话甲', parent: 'p1', created: 2, updated: 2 },
  { id: 'o1', title: '其它对话', parent: null, created: 3, updated: 1 },
];
// 数组序故意与树序不同：树序 n1=TAG#1 n2=TAG#2 n3=TAG#3
const nodes = [
  { id: 'n2', title: '子节点', body: 'b2', kind: 'TAG 关键点', parent: 'n1', layer: 'L1', score: 60 },
  { id: 'n1', title: '根节点', body: 'b1', kind: 'TAG 关键点', parent: null, layer: 'L1', score: 70 },
  { id: 'n3', title: '记错节点', body: '纠正后', kind: '记错（已纠正）', parent: null, layer: 'L2', score: 50 },
];
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const j = (code, o) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(o));
  };
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const p = url.pathname;
    if (p === '/__fail') { failNextPost = true; return j(200, { ok: true }); }
    if (p.startsWith('/api/')) {
      if (p === '/api/health') return j(200, { ok: true, version: 'test', core: true, workspace: '/tmp' });
      if (p === '/api/sessions' && req.method === 'GET') return j(200, { sessions });
      if (p === '/api/sessions' && req.method === 'POST') {
        const d = JSON.parse(body || '{}');
        const s = { id: 'new' + (++childSeq), title: d.title || '新对话', parent: d.parent || null, created: 9, updated: 9 };
        sessions.unshift(s);
        return j(200, { session: s });
      }
      if (/^\/api\/sessions\/[^/]+\/messages$/.test(p)) {
        if (req.method === 'GET') return j(200, { messages: [] });
        if (failNextPost) { failNextPost = false; return j(500, { ok: false, hint: '落库失败（测试注入）' }); }
        return j(200, { ok: true });
      }
      if (/^\/api\/sessions\//.test(p)) return j(200, { ok: true });
      if (p === '/api/providers') return j(200, { providers: [{ id: 'prov', name: '测试商', models: ['model-a-very-long-name', 'model-b'], key_tail: '1234' }] });
      if (p === '/api/perm') return j(200, { mode: 'workspace' });
      if (p === '/api/memory/nodes') return j(200, { nodes });
      if (p === '/api/memory/mistakes') return j(200, { mistakes: [{ node_id: 'n3' }] });
      if (p === '/api/memory/extract') return j(200, { ok: true, created: 0 });
      if (p === '/api/memory/slc') return j(200, { layers: [], budgetTokens: 1000000 });
      if (p === '/api/share/groups') return j(200, { groups: [] });
      if (p === '/api/mcp/servers') return j(200, { servers: [{ name: 'alpha', command: 'a', args: [] }, { name: 'beta', command: 'b', args: [] }] });
      if (p === '/api/skills/detect') return j(200, { skills: [] });
      if (p === '/api/update/status') return j(200, { ok: true });
      return j(200, { ok: true });
    }
    const fp = join(DIST, p === '/' ? 'index.html' : p);
    if (existsSync(fp)) {
      res.writeHead(200, { 'content-type': MIME[extname(fp)] || 'application/octet-stream' });
      return res.end(readFileSync(fp));
    }
    res.writeHead(404); res.end('nf');
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

// ---- CDP ----
const profile = '/tmp/mc-frontend-ui-profile';
rmSync(profile, { recursive: true, force: true });
const chromeBin = process.env.HOME
  + '/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell';
const chrome = spawn(chromeBin, ['--headless', '--disable-gpu', '--no-sandbox',
  '--remote-debugging-port=19241', `--user-data-dir=${profile}`, 'about:blank'],
  { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 60 && !wsUrl; i++) {
  try {
    const list = await (await fetch('http://127.0.0.1:19241/json/list')).json();
    wsUrl = list[0]?.webSocketDebuggerUrl;
  } catch { /* retry */ }
  await sleep(200);
}
if (!wsUrl) { console.error('no CDP'); process.exit(2); }
const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let seq = 0;
const pending = new Map();
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const cdp = (method, params = {}) => new Promise((r) => {
  const id = ++seq;
  pending.set(id, r);
  ws.send(JSON.stringify({ id, method, params }));
});
const ev = async (expr) => {
  const m = await cdp('Runtime.evaluate', {
    expression: expr, returnByValue: true, awaitPromise: true,
  });
  if (m.result?.exceptionDetails) {
    throw new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 400));
  }
  return m.result?.result?.value;
};
const waitFor = async (expr, ms = 6000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await ev(`!!(${expr})`)) return true;
    await sleep(150);
  }
  return false;
};
const setViewport = (w, h) => cdp('Emulation.setDeviceMetricsOverride',
  { width: w, height: h, deviceScaleFactor: 1, mobile: w < 720 });

try {
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await setViewport(1280, 800);
  await cdp('Page.navigate', { url: base + '/' });
  check('桌面加载会话列表', await waitFor(
    `document.querySelectorAll('.sessrow').length>=3`));
  // 预置作用域后刷新（父 alpha，子 alpha）
  await ev(`localStorage.setItem('memchain-scopes', JSON.stringify({
    p1:{mcp:['alpha'],skills:[]}, c1:{mcp:['alpha'],skills:[]}})); location.reload()`);
  await waitFor(`document.querySelectorAll('.sessrow').length>=3`);
  await sleep(400);

  // 折叠同步：折叠父 -> 子隐藏；右键新建子对话 -> 自动展开可见
  await ev(`document.querySelector('.sessrow .fold-btn').click()`);
  await sleep(200);
  check('折叠父对话隐藏子对话', await ev(
    `![...document.querySelectorAll('.sessrow b')].some(b=>b.textContent.includes('子对话甲'))`));
  await ev(`(() => { const r=[...document.querySelectorAll('.sessrow')]
    .find(x=>x.textContent.includes('父对话'));
    r.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:120,clientY:200})); })()`);
  await waitFor(`document.querySelector('.ctxmenu.show')`);
  await ev(`[...document.querySelectorAll('.ctxmenu button')]
    .find(b=>b.textContent.includes('新建子对话')).click()`);
  check('新建子对话自动展开父链（折叠同步）', await waitFor(
    `[...document.querySelectorAll('.sessrow b')].some(b=>b.textContent.includes('子对话甲'))`));
  // 回到父对话（节点/作用域都在它身上）
  await ev(`[...document.querySelectorAll('.sessrow')]
    .find(x=>x.textContent.includes('父对话')).click()`);
  await sleep(500);

  // 模型菜单定位 + 外部关闭 + resize 重定位
  await ev(`document.querySelector('#modelBtn').click()`);
  await sleep(250);
  const pop1 = await ev(`(() => { const r=document.querySelector('.model-pop')
    .getBoundingClientRect(); return {l:r.left,t:r.top,r:r.right,b:r.bottom,
    w:innerWidth,h:innerHeight}; })()`);
  check('模型菜单在视口内', pop1.l >= 0 && pop1.t >= 0
    && pop1.r <= pop1.w && pop1.b <= pop1.h, JSON.stringify(pop1));
  await setViewport(390, 844);
  await sleep(350);
  const pop2 = await ev(`(() => { const el=document.querySelector('.model-pop');
    if(!el) return null; const r=el.getBoundingClientRect();
    return {l:r.left,r:r.right,b:r.bottom,w:innerWidth,h:innerHeight}; })()`);
  check('resize 后模型菜单重定位/关闭不溢出',
    !pop2 || (pop2.l >= 0 && pop2.r <= pop2.w && pop2.b <= pop2.h),
    JSON.stringify(pop2));
  await ev(`document.querySelector('header').dispatchEvent(
    new PointerEvent('pointerdown',{bubbles:true}))`);
  await sleep(200);
  check('点外部关闭模型菜单', await ev(`!document.querySelector('.model-pop')`));
  await setViewport(1280, 800);
  await sleep(300);
  await ev(`document.querySelector('#permMenuBtn').click()`);
  await sleep(250);
  const perm = await ev(`(() => { const r=document.querySelector('.perm-menu')
    .getBoundingClientRect(); return {l:r.left,r:r.right,b:r.bottom,w:innerWidth,h:innerHeight}; })()`);
  check('权限菜单在视口内', perm.l >= 0 && perm.r <= perm.w && perm.b <= perm.h,
    JSON.stringify(perm));
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
  await sleep(150);
  check('Esc 关闭权限菜单', await ev(`!document.querySelector('.perm-menu')`));

  // 发送保留：附件 + 落库失败不丢，成功才清
  writeFileSync('/tmp/mc-attach-test.txt', '附件内容');
  const doc = await cdp('DOM.getDocument');
  const fileNode = await cdp('DOM.querySelector', {
    nodeId: doc.result.root.nodeId, selector: 'input[type=file]',
  });
  await cdp('DOM.setFileInputFiles', {
    nodeId: fileNode.result.nodeId, files: ['/tmp/mc-attach-test.txt'],
  });
  await waitFor(`document.querySelector('.attach-chip')`);
  await ev(`(() => { const ta=document.querySelector('#input');
    const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;
    set.call(ta,'保留测试消息'); ta.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await fetch(base + '/__fail');
  await ev(`document.querySelector('#sendBtn').click()`);
  await sleep(900);
  const kept = await ev(`({text:document.querySelector('#input').value,
    chip:!!document.querySelector('.attach-chip')})`);
  check('落库失败保留输入与附件', kept.text === '保留测试消息' && kept.chip,
    JSON.stringify(kept));
  await ev(`document.querySelector('#sendBtn').click()`);
  await sleep(1200);
  const cleared = await ev(`({text:document.querySelector('#input').value,
    chip:!!document.querySelector('.attach-chip')})`);
  check('发送成功才清输入与附件', cleared.text === '' && !cleared.chip,
    JSON.stringify(cleared));

  // 作用域：右栏开关真生效 + 父缩小级联子
  check('右栏作用域开关存在', await ev(
    `!!document.querySelector('#right .scope .switch')`));
  await ev(`document.querySelector('#right .scope .switch').click()`);
  await sleep(300);
  const scopes1 = await ev(`JSON.parse(localStorage.getItem('memchain-scopes'))`);
  check('右栏关作用域持久化且级联子对话',
    scopes1.p1.mcp.length === 0 && scopes1.c1.mcp.length === 0,
    JSON.stringify(scopes1));
  // 子对话作用域面板：父上限为空，beta 禁用、手动加也被拦
  await ev(`(() => { const r=[...document.querySelectorAll('.sessrow')]
    .find(x=>x.textContent.includes('子对话甲'));
    r.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:120,clientY:240})); })()`);
  await waitFor(`document.querySelector('.ctxmenu.show')`);
  await ev(`[...document.querySelectorAll('.ctxmenu button')]
    .find(b=>b.textContent.includes('MCP 作用域')).click()`);
  await waitFor(`document.querySelector('.scope-search')`);
  await sleep(600);
  const betaDisabled = await ev(`(() => { const row=[...document.querySelectorAll('.v39-row')]
    .find(x=>x.textContent.includes('beta'));
    return row ? row.querySelector('.switch').disabled : null; })()`);
  check('子对话超出父上限的开关禁用', betaDisabled === true, String(betaDisabled));
  await ev(`[...document.querySelectorAll('.mc-btns button')]
    .find(b=>b.textContent.includes('完成')).click()`);
  await sleep(200);

  // 控制台 TAG 编号一致 + 点节点同步页签 + 记错本页签
  await ev(`[...document.querySelectorAll('.sessrow')]
    .find(x=>x.textContent.includes('父对话')).click()`);
  await sleep(500);
  await ev(`document.querySelector('[aria-label="链式记忆控制台"]').click()`);
  await waitFor(`document.querySelector('#graphWrap.show')`);
  await sleep(400);
  await ev(`[...document.querySelectorAll('#sideTabs button')]
    .find(b=>b.textContent.startsWith('Log')).click()`);
  await sleep(200);
  const logText = await ev(`document.querySelector('#graphSide').textContent`);
  check('Log 编号 1 基且与树序一致（无 TAG#0）',
    logText.includes('TAG#1') && logText.includes('TAG#3') && !logText.includes('TAG#0'));
  await ev(`[...document.querySelectorAll('.log-item')]
    .find(x=>x.textContent.includes('记错节点')).click()`);
  await sleep(250);
  const detail1 = await ev(`({badge:document.querySelector('.id-badge')?.textContent,
    tab:[...document.querySelectorAll('#sideTabs button.on')][0]?.textContent})`);
  check('点 Log 节点同步 Detail 且编号 TAG#3',
    detail1.badge === 'TAG#3' && detail1.tab === 'Detail', JSON.stringify(detail1));
  await ev(`[...document.querySelectorAll('#sideTabs button')]
    .find(b=>b.textContent.startsWith('记错本')).click()`);
  await sleep(200);
  const mkText = await ev(`document.querySelector('#graphSide').textContent`);
  check('记错本页签显示原编号 TAG#3（筛选不重排）', mkText.includes('TAG#3 · 记错节点'));
  await ev(`[...document.querySelectorAll('#graphSide .hint-item')]
    .find(x=>x.textContent.includes('记错节点')).click()`);
  await sleep(200);
  check('点记错本节点同步 Detail', await ev(
    `document.querySelector('.id-badge')?.textContent==='TAG#3'`));
  await ev(`[...document.querySelectorAll('#graphBar .chip-btn')]
    .find(b=>b.textContent.includes('纵横表')).click()`);
  await sleep(250);
  const tableText = await ev(`document.querySelector('#tableBody')?.textContent || ''`);
  check('纵横表编号与树序一致', tableText.includes('TAG#1')
    && tableText.includes('TAG#3') && !tableText.includes('TAG#0'));
  await ev(`document.querySelector('#tableMask').click()`);
  await sleep(150);
  await ev(`[...document.querySelectorAll('#graphBar .chip-btn')]
    .find(b=>b.textContent.includes('返回对话')).click()`);
  await sleep(200);

  // 最大化点黑白（浏览器里圆点隐藏，查计算色）
  const maxBg = await ev(`getComputedStyle(document.querySelector('.mc-dot.max')).backgroundColor`);
  check('最大化点为黑（非绿）', maxBg === 'rgb(16, 16, 19)', maxBg);

  // ---- 小屏抽屉 ----
  await setViewport(390, 844);
  await sleep(400);
  check('小屏左栏默认收起、菜单钮可见', await ev(
    `getComputedStyle(document.querySelector('#left')).display==='none'
     && getComputedStyle(document.querySelector('#menuBtn')).display!=='none'`));
  await ev(`document.querySelector('#menuBtn').click()`);
  await sleep(300);
  const drawerL = await ev(`(() => { const r=document.querySelector('#left')
    .getBoundingClientRect(); return {l:r.left,r:r.right,
    mask:!!document.querySelector('.drawer-mask')}; })()`);
  check('左抽屉打开+遮罩', drawerL.l >= 0 && drawerL.r <= 390 && drawerL.mask,
    JSON.stringify(drawerL));
  await ev(`document.querySelector('.drawer-mask').click()`);
  await sleep(250);
  check('点遮罩关左抽屉', await ev(
    `getComputedStyle(document.querySelector('#left')).display==='none'`));
  await ev(`document.querySelector('#menuBtn').click()`);
  await sleep(250);
  await ev(`[...document.querySelectorAll('.sessrow')]
    .find(x=>x.textContent.includes('其它对话')).click()`);
  await sleep(300);
  check('抽屉里选会话自动关闭', await ev(
    `getComputedStyle(document.querySelector('#left')).display==='none'`));
  await ev(`document.querySelector('#memBtn').click()`);
  await sleep(300);
  const drawerR = await ev(`(() => { const el=document.querySelector('#right');
    const r=el.getBoundingClientRect();
    return {disp:getComputedStyle(el).display,l:r.left,r:r.right}; })()`);
  check('右抽屉打开且在视口内', drawerR.disp !== 'none'
    && drawerR.l >= 0 && drawerR.r <= 390, JSON.stringify(drawerR));
  await ev(`document.querySelector('.drawer-mask').click()`);
  await sleep(250);
  check('点遮罩关右抽屉', await ev(
    `getComputedStyle(document.querySelector('#right')).display==='none'`));
  // 设置小屏
  await ev(`document.querySelector('#menuBtn').click()`);
  await sleep(250);
  await ev(`document.querySelector('#left .ub-btn').click()`);
  await waitFor(`document.querySelector('#setMask .modal')`);
  await sleep(300);
  const setRect = await ev(`(() => { const r=document.querySelector('#setMask .modal')
    .getBoundingClientRect(); return {l:r.left,r:r.right,t:r.top,b:r.bottom}; })()`);
  check('设置弹窗小屏在视口内', setRect.l >= 0 && setRect.r <= 390
    && setRect.t >= 0 && setRect.b <= 844, JSON.stringify(setRect));
  await ev(`document.querySelector('#setMask .set-close').click()`);
  await sleep(200);
  // 控制台小屏返回
  await ev(`document.querySelector('[aria-label="链式记忆控制台"]').click()`);
  await waitFor(`document.querySelector('#graphWrap.show')`);
  await sleep(300);
  const backVisible = await ev(`(() => { const b=[...document.querySelectorAll('#graphBar .chip-btn')]
    .find(x=>x.textContent.includes('返回对话'));
    const r=b.getBoundingClientRect(); return r.width>0 && r.left>=0 && r.right<=390; })()`);
  check('控制台小屏返回钮可见', backVisible === true);
  await ev(`[...document.querySelectorAll('#graphBar .chip-btn')]
    .find(b=>b.textContent.includes('返回对话')).click()`);
  await sleep(200);
  check('控制台小屏可返回关闭', await ev(`!document.querySelector('#graphWrap.show')`));
} finally {
  chrome.kill();
  server.close();
}
console.log(`\n前端UI组: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
