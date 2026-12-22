// v50: 圆点真功能(mock Tauri internals) + 边缘缩放 + 去高频轮询
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass=0,fail=0;const check=(n,ok,d='')=>{console.log(`${ok?'PASS':'FAIL'}  ${n}${d?'  :: '+d:''}`);ok?pass++:fail++};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const html=readFileSync(ROOT+'/frontend/index.html','utf8');
check('无600ms轮询',!html.includes('setInterval(sync,600)'));
check('ctx轮询降至2000ms',html.includes('},2000);\nupdateCtxBar();'));
const conf=JSON.parse(readFileSync(ROOT+'/src-tauri/tauri.conf.json','utf8'));
check('withGlobalTauri开启',conf.app.withGlobalTauri===true);
const cap=JSON.parse(readFileSync(ROOT+'/src-tauri/capabilities/default.json','utf8'));
check('capabilities含resize/maximize',cap.permissions.includes('core:window:allow-start-resize-dragging')&&cap.permissions.includes('core:window:allow-toggle-maximize'));
const dataDir=mkdtempSync('/tmp/mc-v50-data-');
const side=spawn('node',[ROOT+'/sidecar/server.mjs'],{env:{...process.env,MEMCHAIN_PORT:'17933',MEMCHAIN_DATA_DIR:dataDir,MEMCHAIN_WORKSPACE:dataDir,MEMCHAIN_UPDATE_CHANNEL:'formal'},stdio:'ignore'});
const base='http://127.0.0.1:17933';
for(let i=0;i<50;i++){try{const r=await fetch(base+'/api/health');if(r.ok)break}catch{}await sleep(200)}
const health=await(await fetch(base+'/api/health')).json();
check('sidecar health 与 package.json 一致',health.version===JSON.parse(readFileSync(ROOT+'/package.json','utf8')).version,health.version);
const chrome=spawn(process.env.HOME+'/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
 ['--headless','--disable-gpu','--no-sandbox','--remote-debugging-port=19252','--user-data-dir=/tmp/mc-v50-profile','about:blank'],{stdio:'ignore'});
let wsUrl=null;
for(let i=0;i<60&&!wsUrl;i++){try{const l=await(await fetch('http://127.0.0.1:19252/json/list')).json();wsUrl=l[0]?.webSocketDebuggerUrl}catch{}await sleep(200)}
const ws=new WebSocket(wsUrl);await new Promise(r=>ws.addEventListener('open',r,{once:true}));
let seq=0;const pending=new Map(),errors=[];
ws.addEventListener('message',ev=>{const m=JSON.parse(ev.data);
 if(m.id&&pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}
 if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||'')});
const cdp=(method,params={})=>new Promise(res=>{const id=++seq;pending.set(id,res);ws.send(JSON.stringify({id,method,params}))});
const evalJs=async e=>{const r=await cdp('Runtime.evaluate',{expression:e,awaitPromise:true,returnByValue:true});
 if(r.result?.exceptionDetails)throw new Error(e.slice(0,80)+' :: '+(r.result.exceptionDetails.exception?.description||''));
 return r.result?.result?.value};
await cdp('Runtime.enable');await cdp('Page.enable');
// 模拟 Tauri：只有 __TAURI_INTERNALS__（旧版实机情形），无 __TAURI__
await cdp('Page.addScriptToEvaluateOnNewDocument',{source:`window.__calls=[];window.__TAURI_INTERNALS__={invoke:(c,a)=>{window.__calls.push(c+JSON.stringify(a||{}));return Promise.resolve()}};`});
await cdp('Page.navigate',{url:base+'/'});await sleep(2500);
const r=JSON.parse(await evalJs(`(async()=>{
 document.querySelector('#mcWinMin').click();
 document.querySelector('#mcWinMax').click();
 document.querySelector('#mcWinClose').click();
 const e=document.querySelector('.mc-rsz.n');
 e.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
 const se=document.querySelector('.mc-rsz.se');
 se.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
 await new Promise(r=>setTimeout(r,300));
 return JSON.stringify({calls:window.__calls,rsz:document.querySelectorAll('.mc-rsz').length,
  traffic:getComputedStyle(document.querySelector('#mcTraffic')).display});
})()`));
check('黄最小化调用',r.calls.some(c=>c.includes('plugin:window|minimize')),JSON.stringify(r.calls));
check('绿放大调用',r.calls.some(c=>c.includes('plugin:window|toggle_maximize')));
check('红关闭调用',r.calls.some(c=>c.includes('plugin:window|close')));
check('上边缘缩放North',r.calls.some(c=>c.includes('start_resize_dragging')&&c.includes('North')));
check('右下角缩放SouthEast',r.calls.some(c=>c.includes('SouthEast')));
check('8个缩放边缘+圆点显示',r.rsz===8&&r.traffic==='flex',JSON.stringify(r));
check('零脚本错误',errors.length===0,errors.join(' | ').slice(0,300));
console.log(`\n${pass}/${pass+fail} PASS`);
chrome.kill();side.kill();process.exit(fail?1:0);
