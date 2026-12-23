// v47: 发信通道预填（只填邮箱+授权码）/ 保存重启持久化 / 注册页未配置引导
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
const PKG_VER = JSON.parse(readFileSync(process.env.HOME + '/workspace/agent-memory-app/memchain/package.json','utf8')).version;
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`); ok ? pass++ : fail++ };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dataDir = mkdtempSync('/tmp/mc-v47-data-');
const H = { 'content-type': 'application/json', 'x-memchain-client': '1' };
const base = 'http://127.0.0.1:17922';
function startSide() {
  return spawn('node', [ROOT + '/sidecar/server.mjs'], { env: { ...process.env,
    MEMCHAIN_PORT: '17922', MEMCHAIN_DATA_DIR: dataDir, MEMCHAIN_WORKSPACE: dataDir,
    MEMCHAIN_UPDATE_CHANNEL: 'formal' }, stdio: 'ignore' });
}
async function waitHealth() {
  for (let i = 0; i < 50; i++) { try { const r = await fetch(base + '/api/health');
    if (r.ok) return await r.json() } catch {} await sleep(200) }
  return null;
}
let side = startSide();
const health = await waitHealth();
check('sidecar health 当前版', health?.version === PKG_VER, JSON.stringify(health?.version));
check('未配置 mail=false', health?.mail === false);
let d = await (await fetch(base + '/api/mail/config')).json();
check('GET 预填 smtp.qq.com:465 SSL', d.host === 'smtp.qq.com' && d.port === 465 && d.ssl === true && !d.configured, JSON.stringify(d));
d = await (await fetch(base + '/api/auth/send-code', { method: 'POST', headers: H,
  body: JSON.stringify({ email: 'a@example.com' }) })).json();
check('未配置发码平实引导', d.reason === 'mail_not_configured' && /只.*填|只需/.test(d.hint), d.hint);
// 只送邮箱+授权码（假凭据，仅本机临时目录）
d = await (await fetch(base + '/api/mail/config', { method: 'POST', headers: H,
  body: JSON.stringify({ user: 'sender@example.com', pass: 'fake-test-code' }) })).json();
check('只填两项保存成功+预填回显', d.ok && d.host === 'smtp.qq.com' && d.port === 465 && d.ssl === true, JSON.stringify(d));
d = await (await fetch(base + '/api/mail/config')).json();
check('GET 已配置且不回显授权码', d.configured && d.user === 'sender@example.com' && !JSON.stringify(d).includes('fake-test-code'), JSON.stringify(d));
// 重启持久化
side.kill(); await sleep(600); side = startSide();
const h2 = await waitHealth();
d = await (await fetch(base + '/api/mail/config')).json();
check('重启后配置仍在', h2?.mail === true && d.configured && d.user === 'sender@example.com', JSON.stringify(d));
// 清掉配置测 UI 引导：换新数据目录重启
side.kill(); await sleep(600);
const data2 = mkdtempSync('/tmp/mc-v47-data2-');
side = spawn('node', [ROOT + '/sidecar/server.mjs'], { env: { ...process.env,
  MEMCHAIN_PORT: '17922', MEMCHAIN_DATA_DIR: data2, MEMCHAIN_WORKSPACE: data2,
  MEMCHAIN_UPDATE_CHANNEL: 'formal' }, stdio: 'ignore' });
await waitHealth();

const chrome = spawn(process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
  ['--headless', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=19241',
   '--user-data-dir=/tmp/mc-v47-profile', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 60 && !wsUrl; i++) { try {
  const l = await (await fetch('http://127.0.0.1:19241/json/list')).json();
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
  if (mob) { // 桌面轮已保存配置，移动轮换新数据目录恢复未配置
    side.kill(); await sleep(600);
    const d3 = mkdtempSync('/tmp/mc-v47-data3-');
    side = spawn('node', [ROOT + '/sidecar/server.mjs'], { env: { ...process.env,
      MEMCHAIN_PORT: '17922', MEMCHAIN_DATA_DIR: d3, MEMCHAIN_WORKSPACE: d3,
      MEMCHAIN_UPDATE_CHANNEL: 'formal' }, stdio: 'ignore' });
    await waitHealth();
  }
  await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: mob });
  await cdp('Page.navigate', { url: base + '/' });
  await sleep(2600);
  // 注册页未配置引导
  const reg = JSON.parse(await evalJs(`(async()=>{
    mcAuth('register');
    await new Promise(r=>setTimeout(r,900));
    return JSON.stringify({guide:!!document.querySelector('#authGoMail'),
      note:document.querySelector('#authCodeNote')?.textContent||''});
  })()`));
  check(name + ' 注册页未配置出「去配置」引导', reg.guide && /预填/.test(reg.note), reg.note);
  // 点去配置 -> 设置账号页发信卡，只有两框
  const card = JSON.parse(await evalJs(`(async()=>{
    document.querySelector('#authGoMail').click();
    await new Promise(r=>setTimeout(r,700));
    const c=document.querySelector('#mailCard');
    return JSON.stringify({authGone:!document.querySelector('#authEmail'),
      setOpen:document.querySelector('#setMask').classList.contains('show'),
      card:!!c, inputs:c?[...c.querySelectorAll('input')].map(i=>i.id):[],
      hint:c?c.querySelector('#mailHint').textContent:''});
  })()`));
  check(name + ' 去配置直达设置账号发信卡', card.authGone && card.setOpen && card.card, JSON.stringify(card));
  check(name + ' 发信卡只有邮箱+授权码两框', JSON.stringify(card.inputs) === '["mailUser","mailPass"]', JSON.stringify(card.inputs));
  check(name + ' 一句话说明预填', /smtp\.qq\.com:465 SSL/.test(card.hint) && /重启不用再填/.test(card.hint), card.hint);
  // UI 保存（假凭据）
  const saved = JSON.parse(await evalJs(`(async()=>{
    const c=document.querySelector('#mailCard');
    c.querySelector('#mailUser').value='ui@example.com';
    c.querySelector('#mailPass').value='fake-ui-code';
    c.querySelector('#mailSave').click();
    await new Promise(r=>setTimeout(r,900));
    return JSON.stringify({state:c.querySelector('#mailState').textContent,
      passCleared:c.querySelector('#mailPass').value==='' });
  })()`));
  check(name + ' UI 两框保存成功', /已配置/.test(saved.state) && saved.passCleared, JSON.stringify(saved));
}
check('零脚本错误', errors.length === 0, errors.join(' | ').slice(0, 300));
console.log(`\n${pass}/${pass + fail} PASS`);
chrome.kill(); side.kill();
process.exit(fail ? 1 : 0);
