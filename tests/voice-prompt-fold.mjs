// v53-55: 语音上下文热词转写 + 输入框内提示词优化 + 父子折叠 + 图标黑白
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass=0,fail=0;
const check=(n,ok,d='')=>{console.log(`${ok?'PASS':'FAIL'}  ${n}${d?'  :: '+d:''}`);ok?pass++:fail++};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

// mock 厂商：转写接口回带同音错字，验热词 prompt 真传过去 + 纠错
let lastSttBody='';
const vendor=http.createServer((req,res)=>{
  const j=(c,o)=>{res.writeHead(c,{'content-type':'application/json'});res.end(JSON.stringify(o))};
  let b='';req.on('data',c=>b+=c);req.on('end',()=>{
    if(req.url==='/v1/audio/transcriptions'){lastSttBody=b;
      if(req.headers.authorization!=='Bearer good-key-123456')return j(401,{error:'bad key'});
      return j(200,{text:'帮我看一下记忆链的链式控制台'});}
    if(req.url==='/v1/chat/completions')return j(200,{choices:[{message:{content:'【目标】做计划\n【背景】结合上下文\n【具体要求】1.分步 2.标优先级 3.给完成标准\n【约束】无\n【输出格式】分条\n【验收标准】可检查'}}]});
    return j(404,{error:'not found'});
  });
});
await new Promise(r=>vendor.listen(0,'127.0.0.1',r));
const vendorBase=`http://127.0.0.1:${vendor.address().port}/v1`;
const dataDir=mkdtempSync('/tmp/mc-v53-data-');
const side=spawn('node',[ROOT+'/sidecar/server.mjs'],{env:{...process.env,MEMCHAIN_PORT:'17936',
  MEMCHAIN_DATA_DIR:dataDir,MEMCHAIN_WORKSPACE:dataDir,MEMCHAIN_UPDATE_CHANNEL:'formal'},stdio:'ignore'});
const base='http://127.0.0.1:17936';
for(let i=0;i<50;i++){try{const r=await fetch(base+'/api/health');if(r.ok)break}catch{}await sleep(200)}
const H={'content-type':'application/json','x-memchain-client':'1'};
const post=async(p,d)=>{const r=await fetch(base+p,{method:'POST',headers:H,body:JSON.stringify(d)});
  return{status:r.status,...(await r.json().catch(()=>({})))}};

// API: 热词含固定词+上下文专名
let r=await post('/api/voice/hotwords',{context:'我们在聊《忆链》与 DeepSeek 模型'});
check('热词含忆链/MemChain/上下文词',r.ok&&r.hotwords.includes('忆链')&&r.hotwords.includes('MemChain')&&r.hotwords.includes('DeepSeek'),JSON.stringify(r.hotwords));
// API: 纠错
r=await post('/api/voice/correct',{text:'记忆链的记错版'});
check('词表纠错同音词',r.ok&&r.text==='忆链的记错本'&&r.fixes.length===2,JSON.stringify(r));
// API: 转写带热词 prompt
await post('/api/providers',{id:'mock-stt',baseUrl:vendorBase,models:['mock-chat','whisper-1'],apiKey:'good-key-123456',custom:true});
r=await post('/api/voice/transcribe',{audioBase64:Buffer.from('fake-audio').toString('base64'),
  mime:'audio/webm',slot:'mock-stt / mock-chat',context:'聊忆链链式记忆控制台'});
check('转写成功且纠错',r.ok&&r.text==='帮我看一下忆链的链式记忆控制台'&&r.engine==='provider-stt',JSON.stringify(r).slice(0,220));
check('转写请求带热词prompt+模型+语言',/忆链/.test(lastSttBody)&&/whisper-1/.test(lastSttBody)&&/name="language"/.test(lastSttBody));
check('转写回热词表',Array.isArray(r.hotwords)&&r.hotwords.includes('链式记忆控制台'));
// API: 无转写模型提供商人话拒绝
await post('/api/providers',{id:'chat-only',baseUrl:vendorBase,models:['mock-chat'],apiKey:'good-key-123456',custom:true});
r=await post('/api/voice/transcribe',{audioBase64:Buffer.from('x').toString('base64'),slot:'chat-only / mock-chat'});
check('无转写模型人话提示',!r.ok&&r.reason==='stt_unsupported'&&/whisper/.test(r.hint),r.hint);
// API: 短句优化明显扩写（无模型本地）
r=await post('/api/prompt/optimize',{text:'帮我做个计划'});
check('短句本地优化扩写',r.ok&&r.optimized.length>120&&r.optimized.includes('【具体要求】')&&r.optimized.includes('【验收标准】'),
  `len=${r.optimized?.length}`);
console.log('  短句优化示例: 帮我做个计划 ->\n'+r.optimized.split('\n').map(x=>'    '+x).join('\n'));
// API: 有模型优化
r=await post('/api/prompt/optimize',{text:'帮我做个计划',slot:'mock-stt / mock-chat'});
check('模型优化结构齐全',r.ok&&r.engine==='model'&&r.optimized.includes('【验收标准】'));

// UI 无头
const chrome=spawn(process.env.HOME+'/.cache/ms-playwright/chromium_headless_shell-1259/chrome-headless-shell-linux64/chrome-headless-shell',
 ['--headless','--disable-gpu','--no-sandbox','--remote-debugging-port=19255','--user-data-dir='+mkdtempSync('/tmp/mc-v53-profile-'),'about:blank'],{stdio:'ignore'});
let wsUrl=null;
for(let i=0;i<60&&!wsUrl;i++){try{const l=await(await fetch('http://127.0.0.1:19255/json/list')).json();wsUrl=l[0]?.webSocketDebuggerUrl}catch{}await sleep(200)}
const ws=new WebSocket(wsUrl);await new Promise(res=>ws.addEventListener('open',res,{once:true}));
let seq=0;const pending=new Map(),errors=[];
ws.addEventListener('message',ev=>{const m=JSON.parse(ev.data);
 if(m.id&&pending.has(m.id)){pending.get(m.id)(m);pending.delete(m.id)}
 if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||'')});
const cdp=(method,params={})=>new Promise(res=>{const id=++seq;pending.set(id,res);ws.send(JSON.stringify({id,method,params}))});
const evalJs=async e=>{const r2=await cdp('Runtime.evaluate',{expression:e,awaitPromise:true,returnByValue:true});
 if(r2.result?.exceptionDetails)throw new Error(e.slice(0,80)+' :: '+(r2.result.exceptionDetails.exception?.description||''));
 return r2.result?.result?.value};
await cdp('Runtime.enable');await cdp('Page.enable');
await cdp('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});
const MOCK=`
window.__srMode='ok';
class MockSR{start(){window.__sr=this;
  if(window.__srMode==='error')setTimeout(()=>this.onerror&&this.onerror({error:'network'}),60)}
 stop(){setTimeout(()=>this.onend&&this.onend(),20)}
 emit(t,f){this.onresult&&this.onresult({results:[{isFinal:f,0:{transcript:t}}]})}}
window.SpeechRecognition=MockSR;window.webkitSpeechRecognition=MockSR;
Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{
 getUserMedia:async()=>({getTracks:()=>[({stop(){}})]})}});
window.AudioContext=class{createAnalyser(){return{fftSize:2048,getByteTimeDomainData(d){
 for(let i=0;i<d.length;i++)d[i]=128+Math.round(50*Math.sin(i/18))}}}
 createMediaStreamSource(){return{connect(){}}}close(){return Promise.resolve()}};
window.MediaRecorder=class{constructor(){this.state='inactive';this.mimeType='audio/webm'}
 start(){this.state='recording'}stop(){this.state='inactive';
  this.ondataavailable&&this.ondataavailable({data:new Blob(['fake-audio'],{type:'audio/webm'})});
  setTimeout(()=>this.onstop&&this.onstop(),20)}};`;
await cdp('Page.addScriptToEvaluateOnNewDocument',{source:MOCK});
await cdp('Page.navigate',{url:base+'/'});await sleep(2400);

// 提示词优化在输入框内：输入完单击优化→输入框变优化版，未发送，可还原（手动触发口径）
let ui=JSON.parse(await evalJs(`(async()=>{
 const q=s=>document.querySelector(s),input=q('#input');
 const optBefore=DB.promptOpt;
 input.value='帮我做个计划';input.dispatchEvent(new Event('input',{bubbles:true}));
 q('#optBtn').click();
 await new Promise(r=>setTimeout(r,4500));
 const afterOpt=input.value,note=q('#optNoteText')?.textContent||'';
 const msgsBefore=document.querySelectorAll('.msg').length;
 q('#optUndo').click();
 const afterUndo=input.value;
 return JSON.stringify({afterOpt,note,afterUndo,msgsBefore,optBefore,optAfter:DB.promptOpt});
})()`));
check('优化在输入框内替换',ui.afterOpt.includes('【目标】')&&ui.afterOpt.length>100,JSON.stringify(ui).slice(0,200));
check('优化后未发送可编辑',ui.note.includes('输入框内优化'));
check('还原原文',ui.afterUndo==='帮我做个计划');

// 折叠：造父子孙，点 ▶ 隐藏，计数，持久化字段
ui=JSON.parse(await evalJs(`(async()=>{
 const now=Date.now();
 DB.sessions=[
  {id:'p1',title:'父对话',parent:null,messages:[],nodes:[],created:now,updated:now},
  {id:'c1',title:'子对话',parent:'p1',messages:[],nodes:[],created:now,updated:now},
  {id:'g1',title:'孙对话',parent:'c1',messages:[],nodes:[],created:now,updated:now},
  {id:'o1',title:'其它',parent:null,messages:[],nodes:[],created:now,updated:now}];
 DB.active='p1';DB.collapsed=[];save();renderAll();
 await new Promise(r=>setTimeout(r,500));
 const row=id=>document.querySelector('#sessList .sessrow[data-id="'+id+'"]');
 const btn=row('p1')?.querySelector('.fold-btn');
 const before={btn:btn?.textContent,title:btn?.title,count:row('p1')?.querySelector('.kid-count')?.textContent,
   childDisp:row('c1')?getComputedStyle(row('c1')).display:'missing'};
 btn&&btn.click();
 await new Promise(r=>setTimeout(r,300));
 const folded={btn:row('p1')?.querySelector('.fold-btn')?.textContent,
   childDisp:row('c1')?getComputedStyle(row('c1')).display:'missing',
   grandDisp:row('g1')?getComputedStyle(row('g1')).display:'missing',
   otherDisp:row('o1')?getComputedStyle(row('o1')).display:'missing',
   collapsed:[...DB.collapsed]};
 row('p1')?.querySelector('.fold-btn')?.click();
 await new Promise(r=>setTimeout(r,300));
 const unfolded=row('c1')?getComputedStyle(row('c1')).display:'missing';
 // 新建子对话自动展开
 row('p1')?.querySelector('.fold-btn')?.click();
 await new Promise(r=>setTimeout(r,200));
 DB.sessions.push({id:'c2',title:'新子',parent:'p1',messages:[],nodes:[],created:Date.now(),updated:Date.now()});
 save();renderAll();await new Promise(r=>setTimeout(r,500));
 const autoExpand={collapsed:[...DB.collapsed],
   c2Disp:row('c2')?getComputedStyle(row('c2')).display:'missing'};
 return JSON.stringify({before,folded,unfolded,autoExpand});
})()`));
check('父行左侧▼按钮+悬停提示+子数',ui.before.btn==='▼'&&/折叠子对话/.test(ui.before.title)&&/2 个子对话/.test(ui.before.count||''),JSON.stringify(ui.before));
check('折叠隐藏子孙显示▶',ui.folded.btn==='▶'&&ui.folded.childDisp==='none'&&ui.folded.grandDisp==='none'&&ui.folded.otherDisp!=='none'&&ui.folded.collapsed.includes('p1'),JSON.stringify(ui.folded));
check('展开恢复',ui.unfolded!=='none');
check('新建子对话自动展开',!ui.autoExpand.collapsed.includes('p1')&&ui.autoExpand.c2Disp!=='none',JSON.stringify(ui.autoExpand));

// 图标黑白：发送钮/优化开关/语音录音态计算色灰阶
ui=JSON.parse(await evalJs(`(async()=>{
 const q=s=>document.querySelector(s);
 const rgb=e=>getComputedStyle(e).backgroundColor;
 const gray=c=>{const m=c.match(/\\d+/g).map(Number);return Math.max(...m)-Math.min(...m)<=8};
 DB.model='mock-stt / mock-chat';DB.promptOpt=false;save();q('#input').value='';
 const send=rgb(q('#sendBtn')),sw=rgb(q('#optBtn .sw'));
 q('#voiceBtn').click();await new Promise(r=>setTimeout(r,600));
 const rec=rgb(q('#voiceBtn')),dot=rgb(q('#voiceWave .vw-dot'));
 const waveDisp=getComputedStyle(q('#voiceWave')).display;
 q('#voiceBtn').click();await new Promise(r=>setTimeout(r,1800));
 return JSON.stringify({send,sw,rec,dot,waveDisp,
   sendGray:gray(send),swGray:gray(sw),recGray:gray(rec),dotGray:gray(dot),
   inputVal:q('#input').value});
})()`));
check('发送钮黑白',ui.sendGray,ui.send);
check('优化开关黑白',ui.swGray,ui.sw);
check('录音态黑白（停止钮+波形点）',ui.recGray&&ui.dotGray&&ui.waveDisp==='flex',JSON.stringify(ui));
check('语音停止走转写填字',/忆链/.test(ui.inputVal||''),ui.inputVal);

// 截图核对
const shot=await cdp('Page.captureScreenshot',{format:'png'});
const {writeFileSync}=await import('node:fs');
writeFileSync('/tmp/mc-v53-icons.png',Buffer.from(shot.result.data,'base64'));
check('无头截图已存',true,'/tmp/mc-v53-icons.png');
check('零脚本错误',errors.length===0,errors.join(' | ').slice(0,300));
console.log(`\n${pass} PASS / ${fail} FAIL`);
side.kill();chrome.kill();vendor.close();
process.exit(fail?1:0);
