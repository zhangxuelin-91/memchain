// v51: 语音录音态波形（mock getUserMedia/SpeechRecognition/AudioContext）
// 点麦克风→其它控件消失+波形+方形停止钮+计时；停止→文字填入保留原有；错误→恢复+人话提示
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`); ok ? pass++ : fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dataDir = mkdtempSync('/tmp/mc-v51-data-');
const side = spawn('node', [ROOT + '/sidecar/server.mjs'], {
  env: { ...process.env, MEMCHAIN_PORT: '17934', MEMCHAIN_DATA_DIR: dataDir, MEMCHAIN_WORKSPACE: dataDir, MEMCHAIN_UPDATE_CHANNEL: 'formal' },
  stdio: 'ignore',
});
const base = 'http://127.0.0.1:17934';
for (let i = 0; i < 50; i++) { try { const r = await fetch(base + '/api/health'); if (r.ok) break; } catch {} await sleep(200); }
const chrome = spawn(process.env.HOME + '/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
  ['--headless', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=19253', '--user-data-dir=/tmp/mc-v51-profile', 'about:blank'], { stdio: 'ignore' });
let wsUrl = null;
for (let i = 0; i < 60 && !wsUrl; i++) { try { const l = await (await fetch('http://127.0.0.1:19253/json/list')).json(); wsUrl = l[0]?.webSocketDebuggerUrl; } catch {} await sleep(200); }
const ws = new WebSocket(wsUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let seq = 0; const pending = new Map(), errors = [];
ws.addEventListener('message', ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || '');
});
const cdp = (method, params = {}) => new Promise(res => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
const evalJs = async e => {
  const r = await cdp('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(e.slice(0, 80) + ' :: ' + (r.result.exceptionDetails.exception?.description || ''));
  return r.result?.result?.value;
};
await cdp('Runtime.enable'); await cdp('Page.enable');
const MOCK = `
window.__srMode='ok';
class MockSR{
  start(){window.__sr=this;
    if(window.__srMode==='error')setTimeout(()=>this.onerror&&this.onerror({error:'network'}),60);}
  stop(){setTimeout(()=>this.onend&&this.onend(),30)}
  emit(text,isFinal){this.onresult&&this.onresult({results:[{isFinal,0:{transcript:text}}]})}
}
window.SpeechRecognition=MockSR;window.webkitSpeechRecognition=MockSR;
Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{
  getUserMedia:async()=>({getTracks:()=>[({stop(){window.__trackStopped=true}})]})}});
window.AudioContext=class{
  createAnalyser(){return{fftSize:2048,getByteTimeDomainData(d){
    for(let i=0;i<d.length;i++)d[i]=128+Math.round(60*Math.sin(i/18));}}}
  createMediaStreamSource(){return{connect(){}}}
  close(){return Promise.resolve()}
};`;
await cdp('Page.addScriptToEvaluateOnNewDocument', { source: MOCK });

async function runCase(label) {
  await cdp('Page.navigate', { url: base + '/' });
  await sleep(2200);
  const r = JSON.parse(await evalJs(`(async()=>{
    const q=s=>document.querySelector(s),disp=s=>{const e=q(s);return e?getComputedStyle(e).display:'missing'};
    const input=q('#input');input.value='原有文字';
    q('#voiceBtn').click();
    await new Promise(r=>setTimeout(r,700));
    const during={
      recording:q('.composer').classList.contains('recording'),
      wave:disp('#voiceWave'),canvasW:q('#voiceWave canvas')?.clientWidth||0,
      canvasPx:q('#voiceWave canvas')?.width||0,
      rollback:disp('#rollbackBtn'),attach:disp('#attachBtn'),perm:disp('#permMenuBtn'),
      opt:disp('#optBtn'),model:disp('#modelBtn'),send:disp('#sendBtn'),
      stopSquare:!!q('#voiceBtn.rec svg rect'),time:q('.vw-time')?.textContent,
      trackStopped:!!window.__trackStopped};
    window.__sr.emit('你好',false);
    await new Promise(r=>setTimeout(r,150));
    during.interimInput=input.value;during.interimText=q('.vw-text')?.textContent;
    window.__sr.emit('你好世界',true);
    await new Promise(r=>setTimeout(r,150));
    q('#voiceBtn').click();
    await new Promise(r=>setTimeout(r,600));
    const after={recording:q('.composer').classList.contains('recording'),
      wave:disp('#voiceWave'),rollback:disp('#rollbackBtn'),send:disp('#sendBtn'),
      input:input.value,trackStopped:!!window.__trackStopped,
      micBack:!q('#voiceBtn.rec')};
    // 错误路径：识别服务连不上 → 恢复界面 + 人话提示
    window.__srMode='error';window.__trackStopped=false;
    q('#voiceBtn').click();
    await new Promise(r=>setTimeout(r,800));
    const err={recording:q('.composer').classList.contains('recording'),
      toast:document.body.innerText.includes('语音识别服务连不上'),
      input:input.value};
    return JSON.stringify({during,after,err});
  })()`));
  const d = r.during;
  check(label + ' 录音态开启+波形显示', d.recording && d.wave === 'flex' && d.canvasW > 50, JSON.stringify(d));
  check(label + ' 波形canvas有绘制尺寸', d.canvasPx > 50, String(d.canvasPx));
  check(label + ' 回退/附件/权限/优化/模型/发送消失',
    [d.rollback, d.attach, d.perm, d.opt, d.model, d.send].every(x => x === 'none'),
    [d.rollback, d.attach, d.perm, d.opt, d.model, d.send].join(','));
  check(label + ' 方形停止钮+计时', d.stopSquare && /0:0\d/.test(d.time || ''), d.time);
  check(label + ' interim实时显示', d.interimText === '你好' && d.interimInput.includes('你好'), d.interimInput);
  check(label + ' 停止填字保留原有+控件恢复',
    !r.after.recording && r.after.wave === 'none' && r.after.rollback !== 'none' &&
    r.after.send !== 'none' && r.after.input === '原有文字 你好世界' && r.after.micBack,
    JSON.stringify(r.after));
  check(label + ' 停止释放麦克风轨道', r.after.trackStopped === true);
  check(label + ' 识别错误恢复+人话提示', !r.err.recording && r.err.toast && r.err.input === '原有文字 你好世界', JSON.stringify(r.err));
}
await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
await runCase('桌面1280');
// 右键菜单：新建对话后右键（先走一遍头像菜单→设置，复现 ctxMenu 被移除）
await cdp('Page.navigate', { url: base + '/' });
await sleep(2200);
const ctxR = JSON.parse(await evalJs(`(async()=>{
  const q=s=>document.querySelector(s);
  const userbar=q('.userbar'); if(userbar)userbar.click();
  await new Promise(r=>setTimeout(r,400));
  const item=q('.ava-menu .dsh-row'); if(item)item.click();
  await new Promise(r=>setTimeout(r,700));
  document.querySelectorAll('.mask.show').forEach(x=>x.classList.remove('show'));
  q('#newBtn').click();
  await new Promise(r=>setTimeout(r,500));
  const row=q('#sessList .sessrow');
  const rect=row.getBoundingClientRect();
  row.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,
    clientX:rect.left+40,clientY:rect.top+10}));
  await new Promise(r=>setTimeout(r,400));
  const menu=q('#ctxMenu');
  const shown=!!menu&&menu.classList.contains('show')&&getComputedStyle(menu).display!=='none';
  const items=menu?[...menu.querySelectorAll('button')].map(b=>b.textContent.trim()):[];
  let pinWorked=false;
  if(shown){const pin=[...menu.querySelectorAll('button')].find(b=>b.textContent.includes('置顶'));
    if(pin){pin.click();await new Promise(r=>setTimeout(r,400));
      pinWorked=document.body.innerText.includes('☆')||!!q('#sessList .pin');}}
  return JSON.stringify({hasRow:!!row,menuInDom:!!menu,shown,items:items.slice(0,4),pinWorked});
})()`));
check('新建对话右键菜单出现', ctxR.hasRow && ctxR.menuInDom && ctxR.shown, JSON.stringify(ctxR));
check('右键菜单项可点(置顶)', ctxR.pinWorked, JSON.stringify(ctxR.items));
await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await runCase('移动390');
check('零脚本错误', errors.length === 0, errors.join(' | ').slice(0, 300));
console.log(`\n${pass}/${pass + fail} PASS`);
chrome.kill(); side.kill(); process.exit(fail ? 1 : 0);
