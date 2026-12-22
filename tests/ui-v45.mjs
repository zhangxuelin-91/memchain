// v45: 气泡左右/颜色、SLC 按模型窗口、选中收紧、图例标题栏横排、树形布局
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const ROOT=process.env.HOME+'/workspace/agent-memory-app/memchain';
const html=readFileSync(ROOT+'/frontend/index.html');
const srv=http.createServer((req,res)=>{
  if(req.url==='/'||req.url.startsWith('/index')){
    res.writeHead(200,{'content-type':'text/html; charset=utf-8'});return res.end(html)}
  res.writeHead(404,{'content-type':'application/json'});res.end('{"ok":false}')});
await new Promise(r=>srv.listen(17895,'127.0.0.1',r));
let pass=0,fail=0;
const check=(n,ok,d='')=>{console.log(`${ok?'PASS':'FAIL'}  ${n}${d?'  :: '+d:''}`);ok?pass++:fail++};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

const seed={
  sessions:[{id:'s1',title:'树形测试对话',parent:null,pinned:false,archived:false,
    created:1,updated:2,goal:'',workPath:'',mcp:[],skills:[],
    messages:[
      {role:'user',text:'用户的问题在这里，应该靠右显示。'.repeat(6),meta:'刚刚'},
      {role:'assistant',text:'Agent 的回复在这里，应该靠左显示。'.repeat(6),meta:'deepseek-chat'},
      {role:'user',text:'第二问',meta:'刚刚'}],
    nodes:[
      {id:'n0',title:'起点',body:'对话起点',kind:'起点',parent:null,x:999,y:999,pinnedPos:true,tags:[],keys:[],layer:'L3',score:50},
      {id:'n1',title:'根记忆',body:'根节点内容',kind:'TAG 关键点',parent:'n0',x:999,y:999,pinnedPos:true,tags:['a'],keys:['k'],layer:'L2',score:80},
      {id:'n2',title:'分支甲',body:'甲内容',kind:'TAG 关键点',parent:'n1',x:999,y:999,pinnedPos:true,tags:[],keys:[],layer:'L1',score:70},
      {id:'n3',title:'分支乙',body:'乙内容',kind:'RAG 语义点',parent:'n1',x:999,y:999,pinnedPos:true,tags:[],keys:[],layer:'L1',score:60},
      {id:'n4',title:'甲的子节点',body:'子内容',kind:'★ 突破点',parent:'n2',x:999,y:999,pinnedPos:true,tags:['突破'],keys:[],layer:'L1',score:90},
      {id:'n5',title:'目标',body:'完成',kind:'目标',parent:'n4',x:999,y:999,pinnedPos:true,tags:[],keys:[],layer:'L1',score:99}]}],
  active:'s1',theme:'light',model:'deepseek / deepseek-chat',effort:3,
  providers:{
    deepseek:{custom:false,baseUrl:'',models:['deepseek-chat'],keyRef:'…1234'},
    anthropic:{custom:false,baseUrl:'',models:['claude-x'],keyRef:'…5678',
      modelCtx:{'claude-x':555000}}}};

const chrome=spawn(process.env.HOME+'/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
  ['--headless','--disable-gpu','--no-sandbox','--remote-debugging-port=19227',
   '--user-data-dir=/tmp/mc-v45-profile','about:blank'],{stdio:'ignore'});
let wsUrl=null;
for(let i=0;i<60&&!wsUrl;i++){try{
  const l=await(await fetch('http://127.0.0.1:19227/json/list')).json();
  wsUrl=l[0]?.webSocketDebuggerUrl}catch{}await sleep(200)}
const ws=new WebSocket(wsUrl);
await new Promise(r=>ws.addEventListener('open',r,{once:true}));
let seq=0;const pending=new Map(),errors=[];
ws.addEventListener('message',ev=>{const m=JSON.parse(ev.data);
  if(m.id&&pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}
  if(m.method==='Runtime.exceptionThrown')
    errors.push(m.params.exceptionDetails.exception?.description||'')});
const cdp=(method,params={})=>new Promise(res=>{
  const id=++seq;pending.set(id,res);ws.send(JSON.stringify({id,method,params}))});
const evalJs=async e=>{
  const r=await cdp('Runtime.evaluate',{expression:e,awaitPromise:true,returnByValue:true});
  if(r.result?.exceptionDetails)
    throw new Error(e.slice(0,80)+' :: '+(r.result.exceptionDetails.exception?.description||''));
  return r.result?.result?.value};
await cdp('Runtime.enable');await cdp('Page.enable');
await cdp('Page.addScriptToEvaluateOnNewDocument',
  {source:`localStorage.setItem('memchain-v1',${JSON.stringify(JSON.stringify(seed))})`});

for(const [name,w,h,mob] of [['桌面',1280,800,false],['移动',390,844,true]]){
  await cdp('Emulation.setDeviceMetricsOverride',
    {width:w,height:h,deviceScaleFactor:1,mobile:mob});
  await cdp('Page.navigate',{url:'http://127.0.0.1:17895/'});
  await sleep(2400);
  const info=JSON.parse(await evalJs(`JSON.stringify((function(){
    const u=document.querySelector('#thread .msg.user .body');
    const a=document.querySelector('#thread .msg:not(.user) .body');
    const ur=u.getBoundingClientRect(),ar=a.getBoundingClientRect();
    const thread=document.querySelector('#thread').getBoundingClientRect();
    return {
      userRight:Math.abs(ur.right-thread.right)<24,
      agentLeft:Math.abs(ar.left-thread.left)<24,
      userBg:getComputedStyle(u).backgroundColor,
      agentBg:getComputedStyle(a).backgroundColor,
      userColor:getComputedStyle(u).color,
      ctx:document.querySelector('#ctxNum').textContent,
      l1w:document.querySelector('.ctxbar .track .l1').style.width,
      selMsg:getComputedStyle(u.querySelector('p')).userSelect,
      selHeader:getComputedStyle(document.querySelector('header')).userSelect,
      selCtx:getComputedStyle(document.querySelector('.ctxbar')).userSelect,
      selChain:document.querySelector('#chain .node p')?
        getComputedStyle(document.querySelector('#chain .node p')).userSelect:'none-el',
      selInput:getComputedStyle(document.querySelector('#input')).userSelect,
      chainDepths:[...document.querySelectorAll('#chain .node')].map(e=>e.dataset.depth),
      chainMargins:[...document.querySelectorAll('#chain .node')].map(e=>e.style.marginLeft)
    }})())`));
  check(name+' 用户气泡靠右',info.userRight,JSON.stringify(info));
  check(name+' Agent 气泡靠左',info.agentLeft);
  check(name+' 气泡深浅色区分',info.userBg!==info.agentBg,
    info.userBg+' vs '+info.agentBg);
  check(name+' SLC 按 deepseek 窗口 128k',/deepseek-chat/.test(info.ctx)&&/128k/.test(info.ctx),info.ctx);
  check(name+' SLC 三段宽度已更新',info.l1w&&info.l1w!=='0%',info.l1w);
  check(name+' 仅对话正文可选中',
    info.selMsg==='text'&&info.selHeader==='none'&&info.selCtx==='none'&&
    info.selChain==='none'&&info.selInput==='text',JSON.stringify(info));
  check(name+' 右栏记忆树形缩进',
    JSON.stringify(info.chainDepths)===JSON.stringify(['0','1','2','3','4','2'])&&
    info.chainMargins[3]==='60px'&&info.chainMargins[5]==='40px',JSON.stringify(info.chainDepths)+' '+info.chainMargins);
}

// SLC 随模型切换：配置窗口优先于厂商默认；无模型如实显示
await cdp('Emulation.setDeviceMetricsOverride',
  {width:1280,height:800,deviceScaleFactor:1,mobile:false});
await cdp('Page.navigate',{url:'http://127.0.0.1:17895/'});await sleep(2400);
await evalJs(`DB.model='anthropic / claude-x';save();mcUpdateCtxBar();'ok'`);
let ctx=await evalJs(`document.querySelector('#ctxNum').textContent`);
check('SLC 用模型配置窗口 555k',/claude-x/.test(ctx)&&/555k/.test(ctx),ctx);
await evalJs(`DB.model='';save();mcUpdateCtxBar();'ok'`);
ctx=await evalJs(`document.querySelector('#ctxNum').textContent`);
check('无模型显示未接入不假装',/未接入模型/.test(ctx),ctx);
await evalJs(`DB.model='deepseek / deepseek-chat';save();mcUpdateCtxBar();'ok'`);

// 链式控制台：图例标题栏横排 + 整洁树布局
await evalJs(`openGraph();'ok'`);await sleep(700);
const g=JSON.parse(await evalJs(`JSON.stringify((function(){
  const legend=document.querySelector('#graphLegend');
  const bar=document.querySelector('#graphBar');
  const items=[...legend.querySelectorAll('.lg-item')];
  const tops=items.map(e=>Math.round(e.getBoundingClientRect().top));
  const nodes={};cur().nodes.forEach(n=>nodes[n.id]={x:n.x,y:n.y});
  const gnodes=[...document.querySelectorAll('#graphG .gnode')].length;
  return {
    legendInBar:bar.contains(legend),
    legendItems:items.length,
    legendHorizontal:new Set(tops).size<=2,
    legendTop:legend.getBoundingClientRect().top,
    canvasTop:document.querySelector('#graphCanvas').getBoundingClientRect().top,
    gnodes,nodes,
    parentCentered:Math.abs(nodes.n1.y-(nodes.n2.y+nodes.n3.y)/2)<1,
    depthX:nodes.n0.x<nodes.n1.x&&nodes.n1.x<nodes.n2.x&&
      nodes.n2.x<nodes.n4.x&&nodes.n4.x<nodes.n5.x,
    branchSpread:nodes.n2.y!==nodes.n3.y,
    selLegend:getComputedStyle(legend).userSelect,
    selNodeText:document.querySelector('#graphG .gnode text')?
      getComputedStyle(document.querySelector('#graphG .gnode text')).userSelect:'none-el'
  }})())`));
check('图例在标题栏内',g.legendInBar&&g.legendTop<g.canvasTop,JSON.stringify(g));
check('图例 9 类+说明横排',g.legendItems>=11&&g.legendHorizontal,
  'items='+g.legendItems);
check('树形布局层级 x 递增 origin→goal',g.depthX,JSON.stringify(g.nodes));
check('父节点居中于子节点',g.parentCentered);
check('分支纵向展开',g.branchSpread&&g.gnodes===6);
check('控制台文字不可选',g.selLegend==='none'&&g.selNodeText==='none');
await evalJs(`closeGraph();'ok'`);

// 移动端图例仍横排可滑
await cdp('Emulation.setDeviceMetricsOverride',
  {width:390,height:844,deviceScaleFactor:1,mobile:true});
await evalJs(`openGraph();'ok'`);await sleep(600);
const mg=JSON.parse(await evalJs(`JSON.stringify((function(){
  const legend=document.querySelector('#graphLegend');
  return {display:getComputedStyle(legend).display,
    inBar:document.querySelector('#graphBar').contains(legend),
    items:legend.querySelectorAll('.lg-item').length}})())`));
check('移动端图例标题栏横排显示',mg.display==='flex'&&mg.inBar&&mg.items>=11,
  JSON.stringify(mg));

check('零脚本错误',errors.length===0,errors.join('|').slice(0,300));
console.log(`\n${pass} passed, ${fail} failed`);
chrome.kill();srv.close();
process.exit(fail?1:0);
