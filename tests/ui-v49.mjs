// v49: 优化开关（开=发送前自动优化/关=原样，持久化）+ 回退/模型/语音SVG/蓝色发送一行
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
const PKG_VER = JSON.parse(readFileSync(process.env.HOME + '/workspace/agent-memory-app/memchain/package.json','utf8')).version;
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`); ok ? pass++ : fail++ };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dataDir = mkdtempSync('/tmp/mc-v49-data-');
const side = spawn('node', [ROOT + '/sidecar/server.mjs'], { env: { ...process.env,
  MEMCHAIN_PORT: '17932', MEMCHAIN_DATA_DIR: dataDir, MEMCHAIN_WORKSPACE: dataDir,
  MEMCHAIN_UPDATE_CHANNEL: 'formal' }, stdio: 'ignore' });
const base = 'http://127.0.0.1:17932';
for (let i = 0; i < 50; i++) { try { const r = await fetch(base + '/api/health');
  if (r.ok) break } catch {} await sleep(200) }
const health = await (await fetch(base + '/api/health')).json();
check('sidecar health 当前版', health.version === PKG_VER, JSON.stringify(health.version));

const seed = { sessions: [{ id: 's1', title: '测试对话', parent: null, pinned: false, archived: false,
  created: 1, updated: 2, goal: '', workPath: '', mcp: [], skills: [],
  messages: [{ role: 'user', text: '预算定为2000元', meta: '刚刚' },
             { role: 'assistant', text: '好的', meta: 'x' }],
  nodes: [] }],
  active: 's1', theme: 'light', model: 'DeepSeek / Deepseek-V4.1-Flash', effort: 3,
  providers: { DeepSeek: { models: ['Deepseek-V4.1-Flash'] } } };
const chrome = spawn(process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
  ['--headless', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=19251',
   '--user-data-dir=/tmp/mc-v49-profile', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 60 && !wsUrl; i++) { try {
  const l = await (await fetch('http://127.0.0.1:19251/json/list')).json();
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
await cdp('Page.navigate', { url: base + '/' }); await sleep(1500);
await evalJs(`localStorage.setItem('memchain-v1',${JSON.stringify(JSON.stringify(seed))})`);

for (const [name, w, h, mob] of [['桌面', 1280, 800, false], ['移动', 390, 844, true]]) {
  await cdp('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: mob });
  await cdp('Page.navigate', { url: base + '/' });
  await sleep(2600);
  const info = JSON.parse(await evalJs(`JSON.stringify((function(){
    const R=id=>{const e=document.querySelector(id);if(!e)return null;
      const r=e.getBoundingClientRect();return{x:r.x,y:r.y,w:r.width,h:r.height,right:r.right}};
    const send=document.querySelector('#sendBtn'),voice=document.querySelector('#voiceBtn'),
      opt=document.querySelector('#optBtn'),model=document.querySelector('#modelBtn'),
      rb=document.querySelector('#rollbackBtn');
    return {rb:R('#rollbackBtn'),model:R('#modelBtn'),voice:R('#voiceBtn'),send:R('#sendBtn'),
      modelText:model?model.textContent:'',rbText:rb?rb.textContent.trim():'',
      voiceSvg:!!voice.querySelector('svg'),voiceText:voice.textContent.trim(),
      sendSvg:!!send.querySelector('svg'),
      sendBg:getComputedStyle(send).backgroundColor,
      sendRadius:getComputedStyle(send).borderRadius,
      optSwitch:!!opt.querySelector('.sw'),optOn:opt.classList.contains('on'),
      optPressed:opt.getAttribute('aria-pressed'),kids:[...document.querySelector('.composer .bar').children].map(e=>{const r=e.getBoundingClientRect();return e.id+':'+getComputedStyle(e).order+':'+Math.round(r.x)+','+Math.round(r.y)+','+Math.round(r.width)+'x'+Math.round(r.height)+':'+getComputedStyle(e).display})};
  })())`));
  check(name + ' 回退/模型/语音/发送一行排布',
    info.rb && info.model && info.voice && info.send &&
    info.rb.x < info.model.x && info.model.x < info.voice.x && info.voice.x < info.send.x &&
    Math.abs(info.voice.y - info.send.y) < 6 && Math.abs(info.model.y - info.send.y) < 10,
    JSON.stringify(info));
  check(name + ' 语音紧挨发送左侧', info.send.x - info.voice.right < 16,
    'gap=' + (info.send.x - info.voice.right));
  check(name + ' 麦克风线条SVG无emoji文字', info.voiceSvg && info.voiceText === '', info.voiceText);
  check(name + ' 发送蓝色圆钮白箭头SVG',
    info.sendSvg && info.sendBg === 'rgb(91, 156, 245)' && parseFloat(info.sendRadius) >= 20,
    info.sendBg + ' ' + info.sendRadius);
  check(name + ' 模型名+High显示', /Deepseek-V4\.1-Flash/.test(info.modelText) && /High/.test(info.modelText),
    info.modelText);
  check(name + ' 优化开关默认关', info.optSwitch && !info.optOn && info.optPressed === 'false');

  // 关：原样发送
  const raw = await evalJs(`(async()=>{
    const inp=document.querySelector('#input');
    inp.value='帮我写个请假条，不要套话';
    document.querySelector('#sendBtn').click();
    await new Promise(r=>setTimeout(r,800));
    const db=JSON.parse(localStorage.getItem('memchain-v1'));
    const msgs=db.sessions[0].messages;
    return msgs[msgs.length-2].text;
  })()`);
  check(name + ' 开关关原样发送', raw === '帮我写个请假条，不要套话', raw);

  // 回退：原文放回输入框
  const rbRes = JSON.parse(await evalJs(`(async()=>{
    document.querySelector('#rollbackBtn').click();
    await new Promise(r=>setTimeout(r,400));
    const db=JSON.parse(localStorage.getItem('memchain-v1'));
    return JSON.stringify({val:document.querySelector('#input').value,
      n:db.sessions[0].messages.length});
  })()`));
  check(name + ' 回退放回原文', rbRes.val === '帮我写个请假条，不要套话', JSON.stringify(rbRes));

  // 开：发送前自动优化（回车触发）
  const optRes = JSON.parse(await evalJs(`(async()=>{
    document.querySelector('#optBtn').click();
    await new Promise(r=>setTimeout(r,200));
    const on=document.querySelector('#optBtn').classList.contains('on');
    const persisted=JSON.parse(localStorage.getItem('memchain-v1')).promptOpt;
    const inp=document.querySelector('#input');
    inp.focus();
    inp.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
    await new Promise(r=>setTimeout(r,2500));
    const db=JSON.parse(localStorage.getItem('memchain-v1'));
    const msgs=db.sessions[0].messages;
    return JSON.stringify({on,persisted,last:msgs[msgs.length-2].text,
      note:document.querySelector('#optNoteText').textContent});
  })()`));
  check(name + ' 开关开状态+持久化', optRes.on && optRes.persisted === true, JSON.stringify(optRes));
  check(name + ' 开时回车自动优化后发送',
    /【目标】/.test(optRes.last) && /【约束】/.test(optRes.last) && /不要套话/.test(optRes.last),
    optRes.last);
  check(name + ' 自动优化标注', /已自动优化发送/.test(optRes.note), optRes.note);

  // 重载：开关状态保持开；再关掉
  await cdp('Page.navigate', { url: base + '/' }); await sleep(2600);
  const reloaded = await evalJs(`document.querySelector('#optBtn').classList.contains('on')`);
  check(name + ' 重载开关保持开', reloaded === true);
  await evalJs(`document.querySelector('#optBtn').click()`);
  await sleep(300);
  const off = await evalJs(`!document.querySelector('#optBtn').classList.contains('on') &&
    JSON.parse(localStorage.getItem('memchain-v1')).promptOpt===false`);
  check(name + ' 再点关闭并持久化', off === true);
  // 复位种子供下一轮
  await evalJs(`localStorage.setItem('memchain-v1',${JSON.stringify(JSON.stringify(seed))})`);
}
check('零脚本错误', errors.length === 0, errors.join(' | ').slice(0, 300));
console.log(`\n${pass}/${pass + fail} PASS`);
chrome.kill(); side.kill();
process.exit(fail ? 1 : 0);
