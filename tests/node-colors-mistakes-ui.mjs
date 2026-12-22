// 节点分颜色+图例+记错本页签 UI：桌面 1280x800 + 移动 390x844，CDP 无头 Chromium
import { rmSync } from 'node:fs'; import { spawn } from 'node:child_process';
const BASE='http://127.0.0.1:17898', dir='/tmp/mc-colors-ui';
rmSync(dir,{recursive:true,force:true}); rmSync('/tmp/mc-colors-profile',{recursive:true,force:true});
const srv=spawn('node',['sidecar/server.mjs'],{cwd:process.env.HOME+'/workspace/agent-memory-app/memchain',
  env:{...process.env,MEMCHAIN_PORT:'17898',MEMCHAIN_DATA_DIR:dir},stdio:'ignore'});
const api=async(p,o)=>{const r=await fetch(BASE+p,o);return r.json()};
const post=(p,d)=>api(p,{method:'POST',headers:{'content-type':'application/json','x-memchain-client':'1'},body:JSON.stringify(d)});
for(let i=0;i<60;i++){try{const h=await api('/api/health');if(h.ok)break}catch{}await new Promise(r=>setTimeout(r,100))}
await post('/api/sessions',{id:'c1',title:'分色控制台'});
const msgs=[{role:'user',text:'决定青岚计划的预算是3500元，目标是下周完成联调。'}];
await api('/api/state',{method:'PUT',headers:{'content-type':'application/json','x-memchain-client':'1'},
  body:JSON.stringify({state:{sessions:[{id:'c1',title:'分色控制台',parent:null,created:Date.now(),
    updated:Date.now(),messages:msgs,nodes:[]}],active:'c1',shareGroups:[],providers:{},model:''}})});
for(const m of msgs)await post('/api/sessions/c1/messages',m);
await post('/api/memory/extract',{sessionId:'c1'});
const backend=(await api('/api/memory/nodes?sessionId=c1')).nodes;
// 给后端节点记一笔错（预算曾记 2500）
await post('/api/memory/mistakes',{nodeId:backend[0].id,
  wrong:'决定青岚计划的预算是2500元。',correct:'决定青岚计划的预算是3500元。',source:'手动修改'});

const chrome=spawn(process.env.HOME+'/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
  ['--headless','--disable-gpu','--no-sandbox','--remote-debugging-port=19225',
   '--user-data-dir=/tmp/mc-colors-profile','about:blank'],{stdio:'ignore'});
let wsUrl=null;
for(let i=0;i<60&&!wsUrl;i++){try{const l=await(await fetch('http://127.0.0.1:19225/json/list')).json();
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
// 注入各类型节点看分色
await evalJs(`DB.active='c1';const s=cur();
  const kinds=['起点','目标','TAG 关键点','TAG 突破点','RAG 语义点','Intent 方向','Hint 提示','手动节点'];
  s.nodes=kinds.map((k,i)=>({id:'n'+i,title:k+'节点',body:k+'内容说明文字',kind:k,
    parent:i?'n'+(i-1):null,x:150+i*10,y:200,tags:[],keys:[],layer:'L1',score:60}));
  s.nodes[2].id=${JSON.stringify(backend[0].id)};s.nodes[3].parent=s.nodes[2].id;
  renderAll();openGraph();'ok'`);
await sleep(1500);
let info=JSON.parse(await evalJs(`JSON.stringify({
  classes:[...document.querySelectorAll('#graphG .gnode')].map(el=>
    [...el.classList].filter(c=>c.startsWith('c-')).join(',')),
  strokes:[...document.querySelectorAll('#graphG .gnode circle')].slice(0,8)
    .map(c=>getComputedStyle(c).stroke),
  legend:document.querySelector('#graphLegend').textContent,
  legendVisible:getComputedStyle(document.querySelector('#graphLegend')).display,
  badges:document.querySelectorAll('#graphG .mk-badge').length,
  tabs:[...document.querySelectorAll('#sideTabs button')].map(b=>b.textContent.trim())})`));
console.log(info);
check('8 类节点各有颜色类',new Set(info.classes).size>=8,info.classes.join(' '));
check('节点描边颜色互不相同',new Set(info.strokes).size>=7,info.strokes.join(' '));
check('图例含全部类型',/起点/.test(info.legend)&&/突破/.test(info.legend)&&/记错/.test(info.legend)
  &&/Intent/.test(info.legend)&&info.legendVisible!=='none');
check('记错节点红点徽标',info.badges>=1,`badges=${info.badges}`);
check('右侧页签含记错本',info.tabs.includes('记错本'),info.tabs.join('/'));
// 选中态明显 + 徽标颜色一致
await evalJs(`selectGraphNode('n3',true);document.querySelector('[data-tab="memory"]').click();'ok'`);
await sleep(600);
let sel=JSON.parse(await evalJs(`JSON.stringify({
  selWidth:getComputedStyle(document.querySelector('#graphG .gnode.sel circle')).strokeWidth,
  badgeColor:document.querySelector('#memKind').style.color,
  badgeText:document.querySelector('#memKind').textContent})`));
check('选中态粗描边',parseFloat(sel.selWidth)>=5,sel.selWidth);
check('记忆徽标颜色=突破色',/232|#e8a100/i.test(sel.badgeColor),sel.badgeColor+' '+sel.badgeText);
// 记错本页签：列表/搜索/删除
await evalJs(`document.querySelector('[data-tab="mistakes"]').click();'ok'`);
await sleep(900);
let mk=JSON.parse(await evalJs(`JSON.stringify({
  items:document.querySelectorAll('#mkList .mk-item').length,
  text:document.querySelector('#mkList').textContent})`));
check('记错本列表显示错与正',mk.items>=1&&mk.text.includes('2500')&&mk.text.includes('3500'),mk.text.slice(0,120));
await evalJs(`{const i=document.querySelector('#mkSearch');i.value='不存在的词xyz';
  i.dispatchEvent(new Event('input',{bubbles:true}));}'ok'`);
await sleep(700);
let mk2=await evalJs(`document.querySelectorAll('#mkList .mk-item').length`);
check('记错本搜索无结果如实空',mk2===0);
await evalJs(`{const i=document.querySelector('#mkSearch');i.value='2500';
  i.dispatchEvent(new Event('input',{bubbles:true}));}'ok'`);
await sleep(700);
let mk3=await evalJs(`document.querySelectorAll('#mkList .mk-item').length`);
check('记错本搜索命中',mk3>=1);
await evalJs(`document.querySelector('#mkList .mk-del').click();'ok'`);
await sleep(900);
let mk4=await evalJs(`document.querySelectorAll('#mkList .mk-item').length`);
check('记错本删除生效',mk4===0);
// 移动端
await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:true});
await cdp('Page.navigate',{url:BASE+'/'});await sleep(2200);
await evalJs(`DB.active='c1';renderAll();openGraph();'ok'`);await sleep(1000);
let mob=JSON.parse(await evalJs(`JSON.stringify({
  legend:getComputedStyle(document.querySelector('#graphLegend')).display,
  tabs:[...document.querySelectorAll('#sideTabs button')].map(b=>b.textContent.trim()),
  overflow:document.documentElement.scrollWidth<=400})`));
check('移动端图例可见+记错本页签',mob.legend!=='none'&&mob.tabs.includes('记错本'),JSON.stringify(mob));
check('全程零脚本错误',errors.length===0,errors.join('|').slice(0,300));
console.log(`\n节点分色+记错本UI: ${pass} PASS / ${fail} FAIL`);
ws.close();chrome.kill();srv.kill();
process.exit(fail?1:0);
