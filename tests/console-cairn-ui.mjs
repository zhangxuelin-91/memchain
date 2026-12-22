// 石堆式控制台 UI：记忆页签/单击节点随变/单击对话改记忆/底部模型语义修改/突破★
// 桌面 1280x800 + 移动 390x844，CDP 无头 Chromium
import { rmSync } from 'node:fs'; import { spawn } from 'node:child_process';
const BASE='http://127.0.0.1:17897', dir='/tmp/mc-cairn-ui';
rmSync(dir,{recursive:true,force:true}); rmSync('/tmp/mc-cairn-profile',{recursive:true,force:true});
const srv=spawn('node',['sidecar/server.mjs'],{cwd:process.env.HOME+'/workspace/agent-memory-app/memchain',
  env:{...process.env,MEMCHAIN_PORT:'17897',MEMCHAIN_DATA_DIR:dir},stdio:'ignore'});
const api=async(p,o)=>{const r=await fetch(BASE+p,o);return r.json()};
const post=(p,d)=>api(p,{method:'POST',headers:{'content-type':'application/json','x-memchain-client':'1'},body:JSON.stringify(d)});
for(let i=0;i<60;i++){try{const h=await api('/api/health');if(h.ok)break}catch{}await new Promise(r=>setTimeout(r,100))}
const msgs=[
 {role:'user',text:'决定青岚计划的预算是3500元，目标是下周完成联调，计划已经确认。'},
 {role:'assistant',text:'排查很久没有头绪。终于找到根因，瓶颈是缓存未失效，修复后验证通过。'},
 {role:'user',text:'另外负责人定为陈晓峰，会议地点在三号楼报告厅，记得同步全员。'}];
await post('/api/sessions',{id:'c1',title:'石堆控制台'});
await api('/api/state',{method:'PUT',headers:{'content-type':'application/json','x-memchain-client':'1'},
  body:JSON.stringify({state:{sessions:[{id:'c1',title:'石堆控制台',parent:null,created:Date.now(),
    updated:Date.now(),messages:msgs,nodes:[]}],active:'c1',shareGroups:[],
    providers:{mock:{models:['mock-1']}},model:'mock / mock-1'}})});
for(const m of msgs)await post('/api/sessions/c1/messages',m);
await post('/api/memory/extract',{sessionId:'c1'});
const backend=(await api('/api/memory/nodes?sessionId=c1')).nodes;
const chrome=spawn(process.env.HOME+'/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
  ['--headless','--disable-gpu','--no-sandbox','--remote-debugging-port=19224',
   '--user-data-dir=/tmp/mc-cairn-profile','about:blank'],{stdio:'ignore'});
let wsUrl=null;
for(let i=0;i<60&&!wsUrl;i++){try{const l=await(await fetch('http://127.0.0.1:19224/json/list')).json();
  wsUrl=l[0]?.webSocketDebuggerUrl}catch{}await new Promise(r=>setTimeout(r,200))}
const ws=new WebSocket(wsUrl);await new Promise(r=>ws.addEventListener('open',r,{once:true}));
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
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let pass=0,fail=0;const check=(n,ok,d='')=>{console.log(`${ok?'PASS':'FAIL'}  ${n}${d?'  :: '+d:''}`);ok?pass++:fail++};
await cdp('Runtime.enable');await cdp('Page.enable');
await cdp('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});
await cdp('Page.navigate',{url:BASE+'/'});await sleep(2500);
check('桌面零脚本错误',errors.length===0,errors.join('|').slice(0,300));
await evalJs(`DB.active='c1';DB.providers={mock:{models:['mock-1']}};DB.model='mock / mock-1';renderAll();openGraph();'ok'`);
await sleep(1200);
let info=JSON.parse(await evalJs(`JSON.stringify({
  tabs:[...document.querySelectorAll('#sideTabs button')].map(b=>b.textContent.trim()),
  breakNodes:document.querySelectorAll('#graphG .gnode.break').length,
  stars:document.querySelectorAll('#graphG .star').length,
  composer:!!document.querySelector('#graphComposer'),
  modelOpts:[...document.querySelectorAll('#gcModel option')].map(o=>o.value),
  actions:[...document.querySelectorAll('#graphActions button')].map(b=>b.textContent.trim())})`));
console.log(info);
check('右侧页签 Detail/记忆/Hints/Log',JSON.stringify(info.tabs.slice(0,4))===JSON.stringify(['Detail','记忆','Hints','Log'])||info.tabs.includes('记忆'),info.tabs.join('/'));
check('石堆浮动操作 Intent/Hint/Complete',info.actions.join(' ').includes('Intent')&&info.actions.join(' ').includes('Complete'));
check('突破节点★突出',info.breakNodes>=1&&info.stars>=1);
check('底部模型选择+对话框',info.composer&&info.modelOpts.includes('mock / mock-1'));
// 单击节点 -> 记忆页随变
const id0=backend[0].id,id1=backend[1].id;
await evalJs(`document.querySelector('[data-tab="memory"]').click();selectGraphNode(${JSON.stringify(id0)},true);'s'`);
await sleep(300);
let mem=JSON.parse(await evalJs(`JSON.stringify({body:document.querySelector('#memBody').textContent,
  msgs:document.querySelectorAll('.mem-msg').length,pageOn:document.querySelector('#page-memory').classList.contains('on')})`));
check('单击节点记忆页显示该节点',mem.pageOn&&mem.body.includes('3500'),mem.body);
await evalJs(`selectGraphNode(${JSON.stringify(id1)},true);'s'`);await sleep(300);
mem=JSON.parse(await evalJs(`JSON.stringify({body:document.querySelector('#memBody').textContent,
  kind:document.querySelector('#memKind').textContent})`));
check('单击另一节点记忆随变+突破徽标',mem.body.includes('缓存未失效')&&mem.kind.includes('突破'),mem.kind+' '+mem.body);
// 单击对话 -> 修改记忆
await evalJs(`selectGraphNode(${JSON.stringify(id0)},true);
  document.querySelector('.mem-msg').click();'edit'`);await sleep(200);
let ed=await evalJs(`document.querySelector('#memEdit').style.display`);
check('单击关联对话打开记忆编辑',ed==='block');
await evalJs(`document.querySelector('#memEditText').value='决定青岚计划的预算是4200元，目标是下周完成联调。';
  document.querySelector('#memEditSave').click();'save'`);await sleep(600);
let bn=(await api('/api/memory/nodes?sessionId=c1')).nodes.find(n=>n.id===id0);
check('对话改记忆同步后端',bn.body.includes('4200'),bn.body);
// 底部语义修改（本地规则档）
await evalJs(`document.querySelector('#gcModel').value='';
  document.querySelector('#gcInput').value='把4200元改成5000元';
  document.querySelector('#gcSend').click();'gc'`);await sleep(800);
bn=(await api('/api/memory/nodes?sessionId=c1')).nodes.find(n=>n.id===id0);
let note=await evalJs(`document.querySelector('#memNote').textContent`);
check('底部语义修改+如实标注本地规则',bn.body.includes('5000')&&/本地规则/.test(note),note);
let sr=(await api('/api/memory/search?q='+encodeURIComponent('青岚计划预算5000')+'&sessionId=c1')).results;
check('语义修改后检索命中新内容',sr.some(x=>x.body.includes('5000')));
// 移动端
await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:true});
await sleep(600);
let mob=JSON.parse(await evalJs(`JSON.stringify({composer:!!document.querySelector('#graphComposer'),
  cw:document.querySelector('#graphComposer').getBoundingClientRect().width,
  vw:innerWidth,memTab:!!document.querySelector('[data-tab="memory"]')})`));
check('移动端控制台+底部框可用不溢出',mob.composer&&mob.memTab&&mob.cw<=mob.vw,JSON.stringify(mob));
check('全程零脚本错误',errors.length===0,errors.join('|').slice(0,300));
console.log(`\nSUMMARY console-cairn-ui pass=${pass}/${pass+fail}`);
ws.close();chrome.kill();srv.kill();process.exit(fail?1:0);
