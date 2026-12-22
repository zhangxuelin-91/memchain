// v44: 文字选中/头像菜单互斥/红黄绿按钮/自动更新状态与全链（隔离副本+mock 更新源）
import { rmSync, mkdirSync, cpSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process'; import http from 'node:http';
import { createHash } from 'node:crypto'; import { join } from 'node:path';
const ROOT=process.env.HOME+'/workspace/agent-memory-app/memchain';
const APP='/tmp/mc-v44-app',DATA='/tmp/mc-v44-data',BASE='http://127.0.0.1:17897';
rmSync(APP,{recursive:true,force:true});rmSync(DATA,{recursive:true,force:true});
rmSync('/tmp/mc-v44-profile',{recursive:true,force:true});
mkdirSync(APP,{recursive:true});
cpSync(join(ROOT,'frontend'),join(APP,'frontend'),{recursive:true});
cpSync(join(ROOT,'sidecar'),join(APP,'sidecar'),{recursive:true});
// mock 更新源：0.3.10 包（frontend 加标记，sidecar 原样）
const fe=readFileSync(join(APP,'frontend/index.html'));
const fe2=Buffer.from(fe.toString().replace('</body>','<!--v44-auto-updated--></body>'));
const sc=readFileSync(join(APP,'sidecar/server.mjs'));
const sha=b=>createHash('sha256').update(b).digest('hex');
const pkg=Buffer.from(JSON.stringify({version:'0.3.10',files:{
 'frontend/index.html':{content:fe2.toString('base64'),encoding:'base64',sha256:sha(fe2)},
 'sidecar/server.mjs':{content:sc.toString('base64'),encoding:'base64',sha256:sha(sc)}}}));
const manifest=JSON.stringify({version:'0.3.10',packageUrl:'package.json',sha256:sha(pkg),notes:'v44 test'});
const upd=http.createServer((req,res)=>{
  if(req.url.endsWith('manifest.json')){res.writeHead(200,{'content-type':'application/json'});return res.end(manifest)}
  if(req.url.endsWith('package.json')){res.writeHead(200,{'content-type':'application/json'});return res.end(pkg)}
  res.writeHead(404);res.end('{}')});
await new Promise(r=>upd.listen(17896,'127.0.0.1',r));
const srv=spawn('node',[join(APP,'sidecar/server.mjs')],{env:{...process.env,
  MEMCHAIN_PORT:'17897',MEMCHAIN_DATA_DIR:DATA,MEMCHAIN_WORKSPACE:'/tmp/mc-v44-ws',
  MEMCHAIN_UPDATE_URL:'http://127.0.0.1:17896/manifest.json'},stdio:'ignore'});
const api=async p=>{const r=await fetch(BASE+p);return r.json()};
let pass=0,fail=0;const check=(n,ok,d='')=>{console.log(`${ok?'PASS':'FAIL'}  ${n}${d?'  :: '+d:''}`);ok?pass++:fail++};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let st=null;
for(let i=0;i<80;i++){try{const h=await api('/api/health');if(h.ok){st=h;break}}catch{}await sleep(150)}
check('sidecar 启动 0.3.9',st&&st.version==='0.3.9',JSON.stringify(st));
check('默认调试通道',st&&st.channel==='debug',st&&st.channel);
// 等自动更新 tick（3s）应用 0.3.10 并重启
let status=null;
for(let i=0;i<60;i++){await sleep(500);
  try{status=await api('/api/update/status');
    if(status.current==='0.3.10')break}catch{}}
check('自动更新全链应用到 0.3.10',status&&status.current==='0.3.10',JSON.stringify(status));
check('状态含上次检查时间',!!(status&&status.lastCheckAt),String(status&&status.lastCheckAt));
check('状态含更新源与通道',!!(status&&status.source&&status.channel==='debug'));
const html=await (await fetch(BASE+'/')).text();
check('更新后界面为新版标记',html.includes('v44-auto-updated'));
// CDP UI 检查
const chrome=spawn(process.env.HOME+'/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
 ['--headless','--disable-gpu','--no-sandbox','--remote-debugging-port=19226',
  '--user-data-dir=/tmp/mc-v44-profile','about:blank'],{stdio:'ignore'});
let wsUrl=null;
for(let i=0;i<60&&!wsUrl;i++){try{const l=await(await fetch('http://127.0.0.1:19226/json/list')).json();
  wsUrl=l[0]?.webSocketDebuggerUrl}catch{}await sleep(200)}
const ws=new WebSocket(wsUrl);await new Promise(r=>ws.addEventListener('open',r,{once:true}));
let seq=0;const pending=new Map(),errors=[];
ws.addEventListener('message',ev=>{const m=JSON.parse(ev.data);
  if(m.id&&pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}
  if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||'')});
const cdp=(method,params={})=>new Promise(res=>{const id=++seq;pending.set(id,res);
  ws.send(JSON.stringify({id,method,params}))});
const evalJs=async e=>{const r=await cdp('Runtime.evaluate',{expression:e,awaitPromise:true,returnByValue:true});
  if(r.result?.exceptionDetails)throw new Error(e+' :: '+(r.result.exceptionDetails.exception?.description||''));
  return r.result?.result?.value};
await cdp('Runtime.enable');await cdp('Page.enable');
for(const [name,w,h,mob] of [['桌面',1280,800,false],['移动',390,844,true]]){
  await cdp('Emulation.setDeviceMetricsOverride',{width:w,height:h,deviceScaleFactor:1,mobile:mob});
  await cdp('Page.navigate',{url:BASE+'/'});await sleep(2200);
  const info=JSON.parse(await evalJs(`JSON.stringify({
    bodySel:getComputedStyle(document.body).userSelect,
    headerSel:getComputedStyle(document.querySelector('header')).userSelect,
    dots:[...document.querySelectorAll('#mcTraffic .mc-dot')].map(b=>b.className),
    trafficInDom:!!document.querySelector('#mcTraffic')})`));
  check(name+' 界面文字不可选',info.bodySel==='none'&&info.headerSel==='none',JSON.stringify(info));
  check(name+' 红黄绿三圆点存在',info.dots.length===3&&info.dots[0].includes('red')
    &&info.dots[1].includes('yellow')&&info.dots[2].includes('green'),info.dots.join(' '));
  // 注入对话与记忆测可选中
  const sel=JSON.parse(await evalJs(`(function(){
    const t=document.querySelector('#thread');
    t.innerHTML='<div class="msg"><div class="body"><p>可选中对话文字</p><pre><code>code123</code></pre></div></div>';
    const n=document.createElement('div');n.className='node';
    n.innerHTML='<div class="card"><b><span>记忆标题</span></b><p>记忆正文可选中</p></div>';
    document.body.appendChild(n);
    return JSON.stringify({
      msg:getComputedStyle(t.querySelector('p')).userSelect,
      code:getComputedStyle(t.querySelector('code')).userSelect,
      mem:getComputedStyle(n.querySelector('p')).userSelect,
      input:getComputedStyle(document.querySelector('input,textarea')).userSelect})})()`));
  check(name+' 对话/代码/记忆/输入可选中',
    sel.msg==='text'&&sel.code==='text'&&sel.mem==='text',JSON.stringify(sel));
}
// 头像菜单互斥：点设置后小菜单消失、设置弹窗开；Esc/点外关菜单
await cdp('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});
await cdp('Page.navigate',{url:BASE+'/'});await sleep(2200);
await evalJs(`document.querySelector('.userbar').click();'ok'`);await sleep(400);
let m1=await evalJs(`document.querySelectorAll('.ava-menu').length`);
check('头像小菜单打开',m1===1);
await evalJs(`document.querySelector('#amSettings').click();'ok'`);await sleep(600);
let m2=JSON.parse(await evalJs(`JSON.stringify({
  menus:document.querySelectorAll('.ava-menu').length,
  settings:document.querySelector('#setMask').classList.contains('show')})`));
check('点设置小菜单消失且设置弹窗开',m2.menus===0&&m2.settings,JSON.stringify(m2));
// 关于页更新状态行
await evalJs(`setSection='about';setPageRender();'ok'`);await sleep(1200);
let us=await evalJs(`(document.querySelector('#updateStatus')||{}).textContent||''`);
check('关于页更新状态平实反馈',/当前版本/.test(us)&&/上次检查/.test(us)&&/调试通道/.test(us),us);
await evalJs(`document.querySelector('#setClose').click();
  document.querySelector('.userbar').click();'ok'`);await sleep(400);
await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));'ok'`);
await sleep(300);
check('Esc 关闭小菜单',await evalJs(`document.querySelectorAll('.ava-menu').length`)===0);
await evalJs(`document.querySelector('.userbar').click();'ok'`);await sleep(400);
await evalJs(`document.querySelector('#amFeedback').click();'ok'`);await sleep(600);
let m3=JSON.parse(await evalJs(`JSON.stringify({
  menus:document.querySelectorAll('.ava-menu').length,
  dlg:document.querySelectorAll('.mc-dlg').length})`));
check('点意见反馈小菜单消失且反馈弹窗开',m3.menus===0&&m3.dlg===1,JSON.stringify(m3));
check('零脚本错误',errors.length===0,errors.join('|').slice(0,300));
console.log(`\n${pass} passed, ${fail} failed`);
chrome.kill();srv.kill();upd.close();
process.exit(fail?1:0);
