// v48: 禁网页右键菜单/拖图/F5（自有菜单保留）+ 自动更新多源兜底/失败去重平实提示
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`); ok ? pass++ : fail++ };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// --- 隔离安装副本（0.3.14），mock 更新源：第一路死、第二路活，包 0.3.15 ---
const inst = mkdtempSync('/tmp/mc-v48-inst-');
mkdirSync(inst + '/frontend', { recursive: true }); mkdirSync(inst + '/sidecar', { recursive: true });
copyFileSync(ROOT + '/frontend/index.html', inst + '/frontend/index.html');
copyFileSync(ROOT + '/sidecar/server.mjs', inst + '/sidecar/server.mjs');
const files = {};
for (const rel of ['frontend/index.html', 'sidecar/server.mjs']) {
  let buf = readFileSync(inst + '/' + rel);
  if (rel.endsWith('server.mjs')) buf = Buffer.from(buf.toString().replace("VERSION = '0.3.14'", "VERSION = '0.3.15'"));
  files[rel] = { content: buf.toString('base64'), encoding: 'base64',
    sha256: createHash('sha256').update(buf).digest('hex') };
}
const pkgBuf = Buffer.from(JSON.stringify({ version: '0.3.15', files }));
const manifest = { version: '0.3.15', packageUrl: 'package-0.3.15.json',
  sha256: createHash('sha256').update(pkgBuf).digest('hex'), notes: 'v48 测试包' };
const mock = createServer((req, res) => {
  if (req.url.startsWith('/manifest.json')) return res.end(JSON.stringify(manifest));
  if (req.url.startsWith('/package-0.3.15.json')) return res.end(pkgBuf);
  res.writeHead(404); res.end();
});
await new Promise(r => mock.listen(18098, r));
const dataDir = mkdtempSync('/tmp/mc-v48-data-');
const base = 'http://127.0.0.1:17923';
const env = { ...process.env, MEMCHAIN_PORT: '17923', MEMCHAIN_DATA_DIR: dataDir,
  MEMCHAIN_WORKSPACE: dataDir,
  MEMCHAIN_UPDATE_SOURCES: 'http://127.0.0.1:9/manifest.json,http://127.0.0.1:18098/manifest.json' };
let side = spawn('node', [inst + '/sidecar/server.mjs'], { env, stdio: 'ignore' });
async function waitVersion(v, tries = 40) {
  for (let i = 0; i < tries; i++) { try {
    const d = await (await fetch(base + '/api/health')).json();
    if (d.version === v) return d;
  } catch {} await sleep(500) } return null;
}
const h0 = await waitVersion('0.3.14', 20);
check('隔离副本 0.3.14 启动', !!h0, JSON.stringify(h0?.version));
const h1 = await waitVersion('0.3.15');
check('第一路更新源死、第二路镜像自动更新到 0.3.15', !!h1, JSON.stringify(h1?.version));
let st = await (await fetch(base + '/api/update/status')).json();
check('更新事件已记录', st.event?.type === 'updated' && st.event?.version === '0.3.15', JSON.stringify(st.event));

// --- 全源失败：平实中文提示 + 事件去重 ---
side.kill(); await sleep(600);
const data2 = mkdtempSync('/tmp/mc-v48-data2-');
side = spawn('node', [inst + '/sidecar/server.mjs'], { env: { ...env,
  MEMCHAIN_DATA_DIR: data2, MEMCHAIN_WORKSPACE: data2,
  MEMCHAIN_UPDATE_SOURCES: 'http://127.0.0.1:9/manifest.json' }, stdio: 'ignore' });
await waitVersion('0.3.15', 20);
const c1 = await (await fetch(base + '/api/update/check')).json();
check('全源失败提示平实中文+重试指引', /连不上更新源|超时/.test(c1.hint || '') && /重试/.test(c1.hint || ''), c1.hint);
st = await (await fetch(base + '/api/update/status')).json();
const at1 = st.event?.at;
check('失败事件+lastError 记录', st.event?.type === 'error' && !!st.lastError?.hint, JSON.stringify(st.lastError));
await sleep(1100);
await (await fetch(base + '/api/update/check')).json();
st = await (await fetch(base + '/api/update/status')).json();
check('同一失败事件去重（不反复弹）', st.event?.at === at1, `${at1} -> ${st.event?.at}`);

// --- UI：右键/拖图/F5 ---
const chrome = spawn(process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
  ['--headless', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=19242',
   '--user-data-dir=/tmp/mc-v48-profile', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 60 && !wsUrl; i++) { try {
  const l = await (await fetch('http://127.0.0.1:19242/json/list')).json();
  wsUrl = l[0]?.webSocketDebuggerUrl } catch {} await sleep(200) }
const ws = new WebSocket(wsUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let seq = 0; const pending = new Map(), errors = [];
ws.addEventListener('message', ev => { const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  if (m.method === 'Runtime.exceptionThrown')
    errors.push(m.params.exceptionDetails.exception?.description || '') });
const cdp = (method, params = {}) => new Promise(res => {
  const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })) });
const evalJs = async e => {
  const r = await cdp('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails)
    throw new Error(e.slice(0, 80) + ' :: ' + (r.result.exceptionDetails.exception?.description || ''));
  return r.result?.result?.value };
await cdp('Runtime.enable'); await cdp('Page.enable');
for (const [name, w, h, mob] of [['桌面', 1280, 800, false], ['移动', 390, 844, true]]) {
  await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: mob });
  await cdp('Page.navigate', { url: base + '/' });
  await sleep(2400);
  const r = JSON.parse(await evalJs(`(async()=>{
    const fire=(el,type,init={})=>{const e=new MouseEvent(type,{bubbles:true,cancelable:true,...init});
      el.dispatchEvent(e);return e.defaultPrevented};
    const key=(k,ctrl)=>{const e=new KeyboardEvent('keydown',{key:k,ctrlKey:!!ctrl,bubbles:true,cancelable:true});
      document.dispatchEvent(e);return e.defaultPrevented};
    const img=document.querySelector('img');
    const input=document.querySelector('textarea,input');
    // 建一个对话测自有右键菜单
    const nb=[...document.querySelectorAll('button')].find(b=>/新对话|新建/.test(b.textContent));
    if(nb)nb.click();
    await new Promise(r=>setTimeout(r,600));
    const row=document.querySelector('#sessList .sessrow');
    let ownMenu=false,rowPrevented=false;
    if(row){rowPrevented=fire(row,'contextmenu',{clientX:60,clientY:120});
      await new Promise(r=>setTimeout(r,300));
      const m=document.querySelector('#ctxMenu');
      ownMenu=!!m&&m.children.length>0&&(m.style.display!=='none');}
    return JSON.stringify({
      bodyCtx:fire(document.body,'contextmenu'),
      headerCtx:fire(document.querySelector('header')||document.body,'contextmenu'),
      inputCtx:input?fire(input,'contextmenu'):null,
      imgDrag:img?fire(img,'dragstart'):null,
      f5:key('F5'), ctrlR:key('r',true), ctrlP:key('p',true),
      hasRow:!!row,rowPrevented,ownMenu});
  })()`));
  check(name + ' 空白/顶栏右键无网页菜单', r.bodyCtx && r.headerCtx, JSON.stringify(r));
  check(name + ' 输入框右键保留（粘贴）', r.inputCtx === false, JSON.stringify(r.inputCtx));
  check(name + ' 图片不可拖拽', r.imgDrag === true, JSON.stringify(r.imgDrag));
  check(name + ' F5/Ctrl+R/Ctrl+P 已禁', r.f5 && r.ctrlR && r.ctrlP, JSON.stringify(r));
  check(name + ' 对话自有右键菜单保留', r.hasRow && r.rowPrevented && r.ownMenu, JSON.stringify(r));
}
check('零脚本错误', errors.length === 0, errors.join(' | ').slice(0, 300));
console.log(`\n${pass}/${pass + fail} PASS`);
chrome.kill(); side.kill(); mock.close();
process.exit(fail ? 1 : 0);
