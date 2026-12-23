// 模型配置：测试连接 + 第三方/自定义自动拉取（mock 厂商全链）
// sidecar 真发请求验密钥/地址；成功报模型数+延迟，失败人话原因；
// UI 填密钥防抖自动拉取勾选填入，第三方目录区也有测试/拉取按钮。
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`); ok ? pass++ : fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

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
const side = spawn('node', [ROOT + '/sidecar/server.mjs'], {
  env: { ...process.env, MEMCHAIN_PORT: '17935', MEMCHAIN_DATA_DIR: dataDir, MEMCHAIN_WORKSPACE: dataDir, MEMCHAIN_UPDATE_CHANNEL: 'formal' },
  stdio: 'ignore',
});
const base = 'http://127.0.0.1:17935';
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

// --- UI 全链（无头 Chromium） ---
const chrome = spawn(process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
  ['--headless', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=19254', '--user-data-dir=/tmp/mc-prov-profile', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 60 && !wsUrl; i++) { try { const l = await (await fetch('http://127.0.0.1:19254/json/list')).json(); wsUrl = l[0]?.webSocketDebuggerUrl; } catch {} await sleep(200); }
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
await sleep(2200);
await evalJs(`setSection='models';setPageRender();'ok'`);
await sleep(600);
// 第三方目录区：测试连接+拉取按钮都在
let ui = JSON.parse(await evalJs(`JSON.stringify({
  test:!!document.querySelector('#mpTest'),fetch:!!document.querySelector('#mpFetchModels'),
  pick:!!document.querySelector('#mpPick'),status:(document.querySelector('#mpConnStatus')||{}).textContent||''})`));
check('第三方区有测试连接+拉取按钮', ui.test && ui.fetch && ui.pick, JSON.stringify(ui));
check('状态行提示填密钥自动拉取', /自动拉取/.test(ui.status), ui.status);
// 自定义区：填 ID/地址/密钥 → 防抖自动拉取勾选填入
await evalJs(`document.querySelector('#segCustom').click();'ok'`);
await sleep(500);
await evalJs(`(function(){
  const set=(s,v)=>{const e=document.querySelector(s);e.value=v;
    e.dispatchEvent(new Event('input',{bubbles:true}))};
  set('#mpId','my-relay');set('#mpUrl',${JSON.stringify(vendorBase)});
  set('#mpKey','good-key-123456');return 'ok'})()`);
await sleep(2200); // 900ms 防抖 + 请求
ui = JSON.parse(await evalJs(`JSON.stringify({
  checked:[...document.querySelectorAll('[data-fetched]:checked')].map(c=>c.dataset.fetched),
  models:document.querySelector('#mpModels').value,
  status:document.querySelector('#mpConnStatus').textContent})`));
check('填密钥自动拉取并勾选填入', ui.checked.length === 3 && /mock-chat/.test(ui.models) && /自动拉取 3/.test(ui.status), JSON.stringify(ui));
// 取消勾选同步模型字段
await evalJs(`document.querySelector('[data-fetched="mock-vision"]').click();'ok'`);
await sleep(200);
ui = JSON.parse(await evalJs(`JSON.stringify({models:document.querySelector('#mpModels').value})`));
check('取消勾选同步模型字段', !/mock-vision/.test(ui.models) && /mock-chat/.test(ui.models), ui.models);
// 测试连接按钮
await evalJs(`document.querySelector('#mpTest').click();'ok'`);
await sleep(1200);
ui = JSON.parse(await evalJs(`JSON.stringify({status:document.querySelector('#mpConnStatus').textContent})`));
check('点测试连接报成功+模型数+延迟', /连接成功/.test(ui.status) && /3 个模型/.test(ui.status) && /延迟 \d+ms/.test(ui.status), ui.status);
// 错密钥：自动拉取失败状态行人话提示
await evalJs(`(function(){const e=document.querySelector('#mpKey');e.value='wrong-key-999999';
  e.dispatchEvent(new Event('input',{bubbles:true}));return 'ok'})()`);
await sleep(2200);
ui = JSON.parse(await evalJs(`JSON.stringify({status:document.querySelector('#mpConnStatus').textContent})`));
check('错密钥状态行人话提示', /密钥不对/.test(ui.status), ui.status);
check('零脚本错误', errors.length === 0, errors.join(' | ').slice(0, 200));

console.log(`\n${pass} pass, ${fail} fail`);
side.kill(); chrome.kill(); vendor.close();
process.exit(fail ? 1 : 0);
