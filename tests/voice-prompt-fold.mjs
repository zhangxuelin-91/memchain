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

// UI 段为单文件时代测试，React 切默认后删除（React UI 由 react-gaps-contract 覆盖，路由段见 memchain-core/tests/sidecar_http.rs）
console.log(`\n${pass} PASS / ${fail} FAIL`);
side.kill();vendor.close();
process.exit(fail?1:0);
