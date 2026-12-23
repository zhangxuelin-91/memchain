// 石堆式链式控制台 UI（React 默认界面）：顶栏记忆按钮打开控制台 /
// Detail·Hints·Log 页签 / 单击图谱节点 Detail 随变 / Detail 编辑保存同步后端 /
// 底部语义修改（本地规则如实标注）/ 突破★。桌面 1280x800 + 移动 390x844，
// CDP 无头 Chromium，隔离 sidecar 17897。
// 注：旧单文件全局 DB/renderAll/openGraph 已随 React 切默认删除，本测试
// 只驱动真实用户控件，不注入全局状态。
import { rmSync } from 'node:fs'; import { spawn } from 'node:child_process';
const BASE='http://127.0.0.1:17897', dir='/tmp/mc-cairn-ui';
rmSync(dir,{recursive:true,force:true}); rmSync('/tmp/mc-cairn-profile',{recursive:true,force:true});
const srv=spawn('node',['sidecar/server.mjs'],{cwd:process.env.HOME+'/workspace/agent-memory-app/memchain',
  env:{...process.env,MEMCHAIN_PORT:'17897',MEMCHAIN_DATA_DIR:dir},stdio:'ignore'});
const api=async(p,o)=>{const r=await fetch(BASE+p,o);return r.json()};
const post=(p,d)=>api(p,{method:'POST',headers:{'content-type':'application/json','x-memchain-client':'1'},body:JSON.stringify(d)});
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let chrome=null, ws=null, pass=0, fail=0;
const check=(n,ok,d='')=>{console.log(`${ok?'PASS':'FAIL'}  ${n}${d?'  :: '+d:''}`);ok?pass++:fail++};
try{
for(let i=0;i<60;i++){try{const h=await api('/api/health');if(h.ok)break}catch{}await sleep(100)}
const msgs=[
 {role:'user',text:'决定青岚计划的预算是3500元，目标是下周完成联调，计划已经确认。'},
 {role:'assistant',text:'排查很久没有头绪。终于找到根因，瓶颈是缓存未失效，修复后验证通过。'},
 {role:'user',text:'另外负责人定为陈晓峰，会议地点在三号楼报告厅，记得同步全员。'}];
await post('/api/sessions',{id:'c1',title:'石堆控制台'});
for(const m of msgs)await post('/api/sessions/c1/messages',m);
await post('/api/memory/extract',{sessionId:'c1'});
// 模型经提供商 API 入库（React 从 /api/providers 拉，不再读状态镜像）
await post('/api/providers',{id:'mock',name:'Mock',baseUrl:'http://127.0.0.1:9/v1',
  models:['mock-1'],apiKey:'test-key',custom:true});
const backend=(await api('/api/memory/nodes?sessionId=c1')).nodes;
check('后端 extract 建 3 节点',backend.length===3,`nodes=${backend.length}`);
chrome=spawn(process.env.HOME+'/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
  ['--headless','--disable-gpu','--no-sandbox','--remote-debugging-port=19224',
   '--user-data-dir=/tmp/mc-cairn-profile','about:blank'],{stdio:'ignore'});
let wsUrl=null;
for(let i=0;i<60&&!wsUrl;i++){try{const l=await(await fetch('http://127.0.0.1:19224/json/list')).json();
  wsUrl=l[0]?.webSocketDebuggerUrl}catch{}await sleep(200)}
ws=new WebSocket(wsUrl);await new Promise(r=>ws.addEventListener('open',r,{once:true}));
let seq=0;const pending=new Map(),errors=[];
ws.addEventListener('message',ev=>{const m=JSON.parse(ev.data);
  if(m.id&&pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}
  if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||'');
  if(m.method==='Runtime.consoleAPICalled'&&m.params.type==='error')errors.push('console.error')});
const cdp=(method,params={})=>new Promise(res=>{const id=++seq;pending.set(id,res);
  ws.send(JSON.stringify({id,method,params}))});
const evalJs=async e=>{const r=await cdp('Runtime.evaluate',{expression:e,awaitPromise:true,returnByValue:true});
  if(r.result?.exceptionDetails)throw new Error(e+' :: '+(r.result.exceptionDetails.exception?.description||''));
  return r.result?.result?.value};
const waitFor=async(expr,label)=>{for(let i=0;i<50;i++){
  try{if(await evalJs(`!!(${expr})`))return true}catch{}await sleep(200)}
  check('等待出现：'+label,false);return false};
// React 受控控件赋值：原生 setter + input/change 事件
const setVal=`(el,v)=>{const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype
  :el.tagName==='SELECT'?HTMLSelectElement.prototype:HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto,'value').set.call(el,v);
  el.dispatchEvent(new Event('input',{bubbles:true}));
  el.dispatchEvent(new Event('change',{bubbles:true}))}`;
await cdp('Runtime.enable');await cdp('Page.enable');
await cdp('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});
await cdp('Page.navigate',{url:BASE+'/'});
await waitFor(`document.body&&document.body.textContent.includes('石堆控制台')`,'会话列表加载');
check('桌面零脚本错误',errors.length===0,errors.join('|').slice(0,300));
// 顶栏「记忆」按钮打开全屏链式控制台（Alt 单击会话同路）
await evalJs(`document.querySelector('button[aria-label="记忆"]').click();'open'`);
await waitFor(`document.querySelector('#graphWrap')&&document.querySelectorAll('#graphSvg .gnode').length>=3`,'控制台图谱');
await sleep(400);
let info=JSON.parse(await evalJs(`JSON.stringify({
  tabs:[...document.querySelectorAll('#sideTabs button')].map(b=>b.textContent.trim()),
  breakNodes:document.querySelectorAll('#graphSvg .gnode.c-break').length,
  stars:document.querySelectorAll('#graphSvg .star').length,
  gnodes:document.querySelectorAll('#graphSvg .gnode').length,
  composer:!!document.querySelector('#graphWrap :is(#graphComposer,.graph-composer)'),
  modelOpts:[...document.querySelectorAll('#graphWrap :is(#graphComposer,.graph-composer) select option')].map(o=>o.value),
  actions:[...document.querySelectorAll('#graphBar button')].map(b=>b.textContent.trim())})`));
console.log(info);
check('控制台页签 Detail/Hints/Log',
  JSON.stringify(info.tabs)===JSON.stringify(['Detail','Hints','Log']),info.tabs.join('/'));
check('石堆操作 Intent/Hint/Complete',
  info.actions.join(' ').includes('Intent')&&info.actions.includes('Hint')&&info.actions.includes('Complete'),
  info.actions.join('/'));
check('突破节点★突出',info.breakNodes>=1&&info.stars>=1,`break=${info.breakNodes} stars=${info.stars}`);
check('底部模型选择+语义修改框',info.composer&&info.modelOpts.includes('mock / mock-1'),
  info.modelOpts.join(','));
// 单击图谱节点 -> Detail 随变（节点序与后端一致）
const id0=backend[0].id;
const clickNode=async i=>{await evalJs(`document.querySelectorAll('#graphSvg .gnode')[${i}]
  .dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,clientX:10,clientY:10}));'n${i}'`);
  await sleep(400)};
await clickNode(0);
let mem=JSON.parse(await evalJs(`JSON.stringify({
  body:document.querySelector('.detail-card textarea')?.value||'',
  head:document.querySelector('.detail-head')?.textContent||''})`));
check('单击节点 Detail 显示该节点',mem.body.includes('3500'),mem.body);
await clickNode(1);
mem=JSON.parse(await evalJs(`JSON.stringify({
  body:document.querySelector('.detail-card textarea')?.value||'',
  head:document.querySelector('.detail-head')?.textContent||''})`));
check('单击另一节点 Detail 随变+突破标注',
  mem.body.includes('缓存未失效')&&mem.head.includes('突破'),mem.head+' '+mem.body);
// Detail 编辑保存 -> 同步后端
await clickNode(0);
await evalJs(`(${setVal})(document.querySelector('.detail-card textarea'),
  '决定青岚计划的预算是4200元，目标是下周完成联调。');
  [...document.querySelectorAll('.detail-card button')]
    .find(b=>b.textContent.trim()==='保存').click();'save'`);
await sleep(800);
let bn=(await api('/api/memory/nodes?sessionId=c1')).nodes.find(n=>n.id===id0);
check('Detail 改记忆同步后端',bn.body.includes('4200'),bn.body);
// 底部语义修改（本地规则档：模型选「本地规则」空值）
await evalJs(`const box=document.querySelector('#graphWrap :is(#graphComposer,.graph-composer)');
  (${setVal})(box.querySelector('select'),'');
  (${setVal})(box.querySelector('input'),'把4200元改成5000元');'fill'`);
await sleep(200);
await evalJs(`[...document.querySelectorAll('#graphWrap :is(#graphComposer,.graph-composer) button')]
  .find(b=>b.textContent.includes('语义修改')).click();'gc'`);
await sleep(1000);
bn=(await api('/api/memory/nodes?sessionId=c1')).nodes.find(n=>n.id===id0);
let note=await evalJs(`document.querySelector('.toast')?.textContent||''`);
check('底部语义修改+如实标注本地规则',bn.body.includes('5000')&&/本地规则/.test(note),
  note+' | '+bn.body);
let sr=(await api('/api/memory/search?q='+encodeURIComponent('青岚计划预算5000')+'&sessionId=c1')).results;
check('语义修改后检索命中新内容',sr.some(x=>x.body.includes('5000')));
// 移动端
await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:true});
await sleep(600);
let mob=JSON.parse(await evalJs(`JSON.stringify({composer:!!document.querySelector('#graphWrap :is(#graphComposer,.graph-composer)'),
  cw:document.querySelector('#graphWrap :is(#graphComposer,.graph-composer)')?.getBoundingClientRect().width||0,
  vw:innerWidth,memTab:!!document.querySelector('[data-tab="memory"]'),
  graph:!!document.querySelector('#graphWrap')})`));
check('移动端控制台+底部框可用不溢出',mob.graph&&mob.composer&&mob.memTab&&mob.cw>0&&mob.cw<=mob.vw,
  JSON.stringify(mob));
check('全程零脚本错误',errors.length===0,errors.join('|').slice(0,300));
}catch(e){console.error('ERROR',e);fail++}
finally{try{ws?.close()}catch{} chrome?.kill(); srv.kill()}
console.log(`\nSUMMARY console-cairn-ui pass=${pass}/${pass+fail}`);
process.exit(fail?1:0);
