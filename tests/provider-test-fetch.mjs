// 模型配置：测试连接 + 第三方/自定义自动拉取（mock 厂商全链）
// sidecar 真发请求验密钥/地址；成功报模型数+延迟，失败人话原因；
// UI（React 默认界面）：设置 → 模型 → 第三方/自定义表单，填密钥防抖
// 自动拉取勾选填入，第三方目录区也有测试/拉取按钮。
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`); ok ? pass++ : fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
// sidecar/CDP 端口动态分配：写死 17935/19254 时残留进程或并行跑测试会串台
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

// mock 厂商：Bearer good-key 才给模型列表，错密钥 401，未知路径 404
const vendor = http.createServer((req, res) => {
  const j = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.url !== '/v1/models') return j(404, { error: 'not found' });
  if (req.headers.authorization !== 'Bearer good-key-123456') return j(401, { error: 'invalid api key' });
  return j(200, { data: [{ id: 'mock-chat' }, { id: 'mock-reasoner' }, { id: 'mock-vision' }] });
});
await new Promise(r => vendor.listen(0, '127.0.0.1', r));
const vendorBase = `http://127.0.0.1:${vendor.address().port}/v1`;

const dataDir = mkdtempSync('/tmp/mc-prov-data-');
const sidePort = await freePort();
const side = spawn('node', [ROOT + '/sidecar/server.mjs'], {
  env: { ...process.env, MEMCHAIN_PORT: String(sidePort), MEMCHAIN_DATA_DIR: dataDir, MEMCHAIN_WORKSPACE: dataDir, MEMCHAIN_UPDATE_CHANNEL: 'formal' },
  stdio: 'ignore',
});
const base = `http://127.0.0.1:${sidePort}`;
for (let i = 0; i < 50; i++) { try { const r = await fetch(base + '/api/health'); if (r.ok) break; } catch {} await sleep(200); }
const H = { 'content-type': 'application/json', 'x-memchain-client': '1' };
const post = async (p, d) => {
  const r = await fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(d) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};

// --- API 全链 ---
let r = await post('/api/providers/test', { providerId: 'my-relay', baseUrl: vendorBase, apiKey: 'good-key-123456' });
check('测试连接成功报模型数+延迟', r.ok && r.modelCount === 3 && typeof r.latencyMs === 'number' && /连接成功/.test(r.hint), JSON.stringify(r).slice(0, 200));
check('测试连接带回模型列表', JSON.stringify(r.models) === JSON.stringify(['mock-chat', 'mock-reasoner', 'mock-vision']));
r = await post('/api/providers/test', { providerId: 'my-relay', baseUrl: vendorBase, apiKey: 'wrong-key-999999' });
check('密钥错人话提示', !r.ok && r.reason === 'upstream_401' && /密钥不对/.test(r.hint), r.hint);
r = await post('/api/providers/test', { providerId: 'my-relay', baseUrl: vendorBase + '/nope', apiKey: 'good-key-123456' });
check('地址错人话提示', !r.ok && /地址不对/.test(r.hint), r.hint);
r = await post('/api/providers/test', { providerId: 'my-relay', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'good-key-123456' });
check('网络不通人话提示', !r.ok && r.reason === 'network' && /连不上/.test(r.hint), r.hint);
r = await post('/api/providers/test', { providerId: 'my-relay', baseUrl: vendorBase, apiKey: 'good-key-123456', model: 'no-such-model' });
check('模型不存在单独提示', !r.ok && r.reason === 'model_not_found' && /没有模型/.test(r.hint) && r.modelCount === 3, r.hint);
r = await post('/api/models/fetch', { providerId: 'my-relay', baseUrl: vendorBase, apiKey: 'good-key-123456' });
check('拉取模型成功', r.ok && r.models.length === 3 && r.modelCount === 3);
r = await post('/api/models/fetch', { providerId: 'my-relay', baseUrl: vendorBase, apiKey: 'bad' });
check('拉取密钥错人话提示', !r.ok && /密钥不对/.test(r.hint), r.hint);
// 第三方目录：只给 providerId+密钥（地址走内置目录解析，不真连外网，只验不报 no_base_url）
r = await post('/api/providers/test', { providerId: 'deepseek', apiKey: 'good-key-123456' });
check('第三方目录地址自动解析', r.reason !== 'no_base_url' && /deepseek/.test(r.baseUrl || ''), JSON.stringify(r).slice(0, 160));
// 已存配置：保存后不带密钥测试，用凭据文件里的密钥
r = await post('/api/providers', { id: 'my-relay', baseUrl: vendorBase, models: ['mock-chat'], apiKey: 'good-key-123456', custom: true });
check('保存提供商', r.ok && r.keyStored);
r = await post('/api/providers/test', { providerId: 'my-relay' });
check('编辑已有提供商免填密钥测试连接', r.ok && r.modelCount === 3, JSON.stringify(r).slice(0, 160));

// --- UI 全链（无头 Chromium，React DOM） ---
// chrome 路径自动发现：~/.cache/ms-playwright 下版本最高的
// chrome-headless-shell（旧写法写死 1259，playwright 升级即失效），
// 没有再退 chromium 全量版；CHROME_BIN 可覆盖。
function findChrome() {
  if (process.env.CHROME_BIN && existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  const root = join(process.env.HOME, '.cache/ms-playwright');
  let dirs = [];
  try { dirs = readdirSync(root); } catch { /* 没装 playwright，下面统一报错 */ }
  const byVerDesc = (a, b) =>
    (parseInt(b.match(/-(\d+)$/)?.[1] || '0', 10) - parseInt(a.match(/-(\d+)$/)?.[1] || '0', 10));
  for (const d of dirs.filter(x => x.startsWith('chromium_headless_shell-')).sort(byVerDesc)) {
    const p = join(root, d, 'chrome-headless-shell-linux64/chrome-headless-shell');
    if (existsSync(p)) return p;
  }
  for (const d of dirs.filter(x => x.startsWith('chromium-')).sort(byVerDesc)) {
    const p = join(root, d, 'chrome-linux64/chrome');
    if (existsSync(p)) return p;
  }
  throw new Error('没找到 chrome-headless-shell：先装 playwright chromium（~/.cache/ms-playwright）或设 CHROME_BIN');
}
const chromeProfile = mkdtempSync('/tmp/mc-prov-profile-');
const cdpPort = await freePort();
const chrome = spawn(findChrome(),
  ['--headless', '--disable-gpu', '--no-sandbox', `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${chromeProfile}`, 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 60 && !wsUrl; i++) { try { const l = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json(); wsUrl = l[0]?.webSocketDebuggerUrl; } catch {} await sleep(200); }
const ws = new WebSocket(wsUrl);
await new Promise(res => ws.addEventListener('open', res, { once: true }));
let seq = 0; const pending = new Map(), errors = [];
ws.addEventListener('message', ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || '');
});
const cdp = (method, params = {}) => new Promise(res => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
const evalJs = async e => {
  const r2 = await cdp('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true });
  if (r2.result?.exceptionDetails) throw new Error(e.slice(0, 80) + ' :: ' + (r2.result.exceptionDetails.exception?.description || ''));
  return r2.result?.result?.value;
};
await cdp('Runtime.enable'); await cdp('Page.enable');
await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await cdp('Page.navigate', { url: base + '/' });
// React DOM 助手（旧单文件全局 setSection/#mpTest/#segCustom 已随切默认失效）
const clickSel = sel => evalJs(
  `(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e)return false;e.click();return true})()`);
const clickBtnText = txt => evalJs(
  `(()=>{const e=[...document.querySelectorAll('#setMain button')]` +
  `.find(b=>b.textContent.trim()===${JSON.stringify(txt)});if(!e)return false;e.click();return true})()`);
// React 受控输入：native value setter + input 事件，直接 e.value= 不触发 onChange
const setByPlaceholder = (ph, v) => evalJs(
  `(()=>{const e=[...document.querySelectorAll('#setMain input')]` +
  `.find(x=>x.placeholder===${JSON.stringify(ph)});if(!e)return false;` +
  `Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(v)});` +
  `e.dispatchEvent(new Event('input',{bubbles:true}));return true})()`);
const waitFor = async (expr, timeout = 9000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) { if (await evalJs(expr)) return true; await sleep(200); }
  return false;
};
// 页内探针：状态行 = 测试/拉取按钮行（.fetch-row）的下一个兄弟节点
// （ProviderSettings 的 conn 文案）；模型字段按 placeholder 找
await waitFor(`document.readyState==='complete'`);
await evalJs(`window.__mc={
  status:()=>document.querySelector('#setMain .fetch-row')?.nextElementSibling?.textContent||'',
  models:()=>[...document.querySelectorAll('#setMain input,#setMain textarea')]
    .find(x=>x.placeholder.startsWith('如 deepseek-chat'))?.value||'',
  hasBtn:t=>[...document.querySelectorAll('#setMain button')].some(b=>b.textContent.trim()===t),
};'ok'`);

// 设置 → 模型
check('React 界面加载出设置按钮', await waitFor(`!!document.querySelector('button[aria-label="设置"]')`));
await clickSel('button[aria-label="设置"]');
check('设置弹窗打开', await waitFor(`!!document.querySelector('#setNav [data-sec="models"]')`));
await clickSel('#setNav [data-sec="models"]');
check('模型页有第三方/自定义添加入口', await waitFor(
  `window.__mc.hasBtn('＋ 第三方模型提供商')&&window.__mc.hasBtn('＋ 自定义模型 API')`));

// 第三方目录区：选厂商 + 测试连接/拉取按钮都在，状态行提示自动拉取
await clickBtnText('＋ 第三方模型提供商');
await waitFor(`!!document.querySelector('#setMain .fetch-row')`);
let ui = JSON.parse(await evalJs(`JSON.stringify({
  test:window.__mc.hasBtn('测试连接'),fetch:window.__mc.hasBtn('拉取模型列表'),
  pick:[...document.querySelectorAll('#setMain select')].find(s=>[...s.options].some(o=>o.value==='deepseek'))?.value||'',status:window.__mc.status()})`));
check('第三方区有测试连接+拉取按钮', ui.test && ui.fetch && ui.pick === 'deepseek', JSON.stringify(ui));
check('状态行提示填密钥自动拉取', /填入 API 密钥后会自动拉取模型/.test(ui.status), ui.status);

// 取消后进自定义区：按 placeholder 填 ID/地址/密钥 → 防抖自动拉取勾选填入
await clickBtnText('取消');
await waitFor(`window.__mc.hasBtn('＋ 自定义模型 API')`);
await clickBtnText('＋ 自定义模型 API');
await waitFor(`!!document.querySelector('#setMain .fetch-row')`);
const filled = [
  await setByPlaceholder('my-relay', 'my-relay'),
  await setByPlaceholder('https://…/v1', vendorBase),
  await setByPlaceholder('输入 API 密钥', 'good-key-123456'),
];
check('自定义表单按 placeholder 填入 ID/地址/密钥', filled.every(Boolean), JSON.stringify(filled));
await waitFor(`/自动拉取 3/.test(window.__mc.status())`); // 900ms 防抖 + 请求
ui = JSON.parse(await evalJs(`JSON.stringify({
  checked:[...document.querySelectorAll('#setMain .model-check')]
    .filter(l=>l.querySelector('input[type="checkbox"]')?.checked).map(l=>l.textContent.trim()),
  models:window.__mc.models(),status:window.__mc.status()})`));
check('填密钥自动拉取并勾选填入',
  ui.checked.length === 3 && /mock-chat/.test(ui.models) && /自动拉取 3/.test(ui.status),
  JSON.stringify(ui));
// 取消勾选同步模型字段
await evalJs(`(()=>{const l=[...document.querySelectorAll('#setMain .model-check')]
  .find(x=>x.textContent.trim()==='mock-vision');
  l?.querySelector('input[type="checkbox"]')?.click();return !!l})()`);
await sleep(200);
ui = JSON.parse(await evalJs(`JSON.stringify({models:window.__mc.models()})`));
check('取消勾选同步模型字段', !/mock-vision/.test(ui.models) && /mock-chat/.test(ui.models), ui.models);
// 测试连接按钮
await clickBtnText('测试连接');
await waitFor(`/连接成功/.test(window.__mc.status())`);
ui = JSON.parse(await evalJs(`JSON.stringify({status:window.__mc.status()})`));
check('点测试连接报成功+模型数+延迟',
  /连接成功/.test(ui.status) && /3 个模型/.test(ui.status) && /延迟 \d+ms/.test(ui.status), ui.status);
// 错密钥：自动拉取失败状态行人话提示
await setByPlaceholder('输入 API 密钥', 'wrong-key-999999');
await waitFor(`/密钥不对/.test(window.__mc.status())`);
ui = JSON.parse(await evalJs(`JSON.stringify({status:window.__mc.status()})`));
check('错密钥状态行人话提示', /密钥不对/.test(ui.status), ui.status);
check('零脚本错误', errors.length === 0, errors.join(' | ').slice(0, 200));

console.log(`\n${pass} pass, ${fail} fail`);
side.kill(); chrome.kill(); vendor.close();
process.exit(fail ? 1 : 0);
