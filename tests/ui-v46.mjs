// v46: 语义框在记忆页底部 / 语音按钮降级 / 提示词优化 mock+本地
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
const ROOT=process.env.HOME+'/workspace/agent-memory-app/memchain';
let pass=0,fail=0;
const check=(n,ok,d='')=>{console.log(`${ok?'PASS':'FAIL'}  ${n}${d?'  :: '+d:''}`);ok?pass++:fail++};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// mock 模型：两次调用（草稿+Self-Refine）返回结构化
let modelCalls=0;
const mock=http.createServer((req,res)=>{
  let b='';req.on('data',c=>b+=c);req.on('end',()=>{
    modelCalls++;
    const content=modelCalls===1
      ?'【目标】写请假条\n【背景】结合对话上下文\n【约束】300字以内；不要套话\n【输出格式】可直接提交的正文'
      :'【目标】写一封可直接提交的请假条\n【背景】请假原因结合对话上下文，没有的信息不要编造\n【约束】300字以内；不要套话\n【输出格式】正文一段，含落款';
    res.writeHead(200,{'content-type':'application/json','x-memchain-client':'1'});
    res.end(JSON.stringify({choices:[{message:{content}}],usage:{total_tokens:10}}))})});
await new Promise(r=>mock.listen(17911,'127.0.0.1',r));
const dataDir=mkdtempSync('/tmp/mc-v46-data-');
const side=spawn('node',[ROOT+'/sidecar/server.mjs'],{env:{...process.env,
  MEMCHAIN_PORT:'17912',MEMCHAIN_DATA_DIR:dataDir,MEMCHAIN_WORKSPACE:dataDir,
  MEMCHAIN_UPDATE_CHANNEL:'formal'},stdio:'ignore'});
const base='http://127.0.0.1:17912';
for(let i=0;i<50;i++){try{const r=await fetch(base+'/api/health');
  if(r.ok)break}catch{}await sleep(200)}
const health=await(await fetch(base+'/api/health')).json();
check('sidecar health 0.3.11',health.version==='0.3.11',JSON.stringify(health.version));
// 本地规则优化
let d=await(await fetch(base+'/api/prompt/optimize',{method:'POST',
  headers:{'content-type':'application/json','x-memchain-client':'1'},
  body:JSON.stringify({text:'帮我写个请假条，不要太长，300字以内，不要套话'})})).json();
check('本地优化结构四槽',d.ok&&d.engine==='local-rules'&&
  /【目标】/.test(d.optimized)&&/【背景】/.test(d.optimized)&&
  /【约束】/.test(d.optimized)&&/300字/.test(d.optimized)&&/不要套话/.test(d.optimized),d.optimized);
check('本地优化如实标注',/本地规则/.test(d.note),d.note);
// 注册 mock 提供商后模型优化
await fetch(base+'/api/providers',{method:'POST',headers:{'content-type':'application/json','x-memchain-client':'1'},
  body:JSON.stringify({id:'mock',name:'mock',baseUrl:'http://127.0.0.1:17911/v1',
    models:['mock-1'],apiKey:'test-key',custom:true})});
d=await(await fetch(base+'/api/prompt/optimize',{method:'POST',
  headers:{'content-type':'application/json','x-memchain-client':'1'},
  body:JSON.stringify({text:'帮我写个请假条，300字以内',slot:'mock / mock-1'})})).json();
check('模型优化 engine=model',d.ok&&d.engine==='model'&&/可直接提交/.test(d.optimized),d.note);
check('Self-Refine 两次调用',modelCalls===2,'calls='+modelCalls);
d=await(await fetch(base+'/api/prompt/optimize',{method:'POST',
  headers:{'content-type':'application/json','x-memchain-client':'1'},body:JSON.stringify({text:'  '})})).json();
check('空输入平实提示',!d.ok&&/先/.test(d.hint),d.hint);

// 无头 UI
const seed={sessions:[{id:'s1',title:'测试对话',parent:null,pinned:false,archived:false,
  created:1,updated:2,goal:'',workPath:'',mcp:[],skills:[],
  messages:[{role:'user',text:'预算定为2000元',meta:'刚刚'}],
  nodes:[{id:'n1',title:'预算',body:'预算2000元',kind:'TAG 关键点',parent:null,
    tags:[],keys:[],layer:'L1',score:80}]}],
  active:'s1',theme:'light',model:'',providers:{}};
const chrome=spawn(process.env.HOME+'/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
  ['--headless','--disable-gpu','--no-sandbox','--remote-debugging-port=19231',
   '--user-data-dir=/tmp/mc-v46-profile','about:blank'],{stdio:'ignore'});
let wsUrl=null;
for(let i=0;i<60&&!wsUrl;i++){try{
  const l=await(await fetch('http://127.0.0.1:19231/json/list')).json();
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
  await cdp('Emulation.setDeviceMetricsOverride',{width:w,height:h,deviceScaleFactor:1,mobile:mob});
  await cdp('Page.navigate',{url:base+'/'});
  await sleep(2600);
  const info=JSON.parse(await evalJs(`JSON.stringify((function(){
    const bar=document.querySelector('#graphComposer');
    const page=document.querySelector('#page-memory');
    const voice=document.querySelector('#voiceBtn'),opt=document.querySelector('#optBtn'),
      send=document.querySelector('#sendBtn');
    const order=[...send.parentElement.children].map(x=>x.id);
    return {barInMemory:!!(bar&&page&&page.contains(bar)),
      barIsLast:bar===page.lastElementChild,
      barPos:getComputedStyle(bar).position,
      hasModel:!!document.querySelector('#gcModel'),
      hasGcInput:!!document.querySelector('#gcInput'),
      voice:!!voice,opt:!!opt,
      orderOk:order.indexOf('optBtn')<order.indexOf('voiceBtn')&&
        order.indexOf('voiceBtn')===order.indexOf('sendBtn')-1,
      sr:!!(window.SpeechRecognition||window.webkitSpeechRecognition)};
  })())`));
  check(name+' 语义框在记忆页底部',info.barInMemory&&info.barIsLast&&info.hasModel&&info.hasGcInput,
    JSON.stringify(info));
  check(name+' 语音+优化按钮在发送旁',info.voice&&info.opt&&info.orderOk,JSON.stringify(info));
  // 语音降级：无 SR 时点击出平实提示；有 SR 时不真录音只查存在
  if(!info.sr){
    const toastTxt=await evalJs(`(async()=>{document.querySelector('#voiceBtn').click();
      await new Promise(r=>setTimeout(r,300));
      return document.querySelector('#toast')?.textContent||''})()`);
    check(name+' 语音不支持平实提示',/不支持语音识别/.test(toastTxt),toastTxt);
  }else check(name+' 语音识别 API 存在',true);
  // 优化流程（sidecar 本地规则，无模型）：填入→点优化→结构化+标注+未发送+可还原
  const optRes=JSON.parse(await evalJs(`(async()=>{
    const inp=document.querySelector('#input');
    inp.value='帮我做个复习计划，不要太累，每天2小时';
    document.querySelector('#optBtn').click();
    await new Promise(r=>setTimeout(r,1200));
    const after=inp.value,note=document.querySelector('#optNoteText').textContent;
    const msgs=document.querySelectorAll('#thread .msg').length;
    document.querySelector('#optUndo').click();
    await new Promise(r=>setTimeout(r,200));
    return JSON.stringify({after,note,msgs,restored:inp.value});
  })()`));
  check(name+' 优化结构化填入不发送',/【目标】/.test(optRes.after)&&/【约束】/.test(optRes.after)&&
    /每天2小时|2小时/.test(optRes.after)&&optRes.msgs===1,optRes.after);
  check(name+' 优化标注+还原',/本地规则/.test(optRes.note)&&
    optRes.restored==='帮我做个复习计划，不要太累，每天2小时',optRes.note);
  // 控制台打开：记忆页签可见语义框
  const gcVis=await evalJs(`(async()=>{
    if(typeof openGraph==='function')openGraph();
    await new Promise(r=>setTimeout(r,500));
    const btn=[...document.querySelectorAll('#sideTabs button')]
      .find(b=>b.dataset.tab==='memory');if(btn)btn.click();
    await new Promise(r=>setTimeout(r,400));
    const bar=document.querySelector('#graphComposer');
    const r=bar.getBoundingClientRect();
    return r.width>0&&r.height>0&&getComputedStyle(bar).display!=='none';
  })()`);
  check(name+' 控制台记忆页语义框可见',gcVis===true);

  // 语义修改功能在新位置仍可用（本地规则）
  const sem=await evalJs(`(async()=>{
    const g=document.querySelector('#graphG .gnode');
    if(g)g.dispatchEvent(new MouseEvent('click',{bubbles:true}));
    await new Promise(r=>setTimeout(r,400));
    document.querySelector('#gcInput').value='把2000元改成3000元';
    document.querySelector('#gcSend').click();
    await new Promise(r=>setTimeout(r,1200));
    return document.querySelector('#memBody')?.textContent||'';
  })()`);
  check(name+' 记忆页语义修改可用',/3000/.test(sem),sem);
}
// 语音不支持降级：删 SR 后重载点击
await cdp('Page.addScriptToEvaluateOnNewDocument',{source:`delete window.SpeechRecognition;delete window.webkitSpeechRecognition;Object.defineProperty(window,'SpeechRecognition',{value:undefined});Object.defineProperty(window,'webkitSpeechRecognition',{value:undefined})`});
await cdp('Page.navigate',{url:base+'/'});await sleep(2600);
const deg=await evalJs(`(async()=>{document.querySelector('#voiceBtn').click();await new Promise(r=>setTimeout(r,300));return document.querySelector('#toast')?.textContent||''})()`);
check('语音不支持平实提示',/不支持语音识别/.test(deg),deg);
check('零脚本错误',errors.length===0,errors.join(' | ').slice(0,300));
console.log(`\n${pass}/${pass+fail} PASS`);
chrome.kill();side.kill();mock.close();
process.exit(fail?1:0);
