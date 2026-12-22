// 链式控制台可靠性：节点总结覆盖率/突破识别/重复率 + 语义修改(mock模型/本地规则)
// 隔离 sidecar 17896 + mock OpenAI 兼容服务 17901
import { rmSync } from 'node:fs'; import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
const BASE='http://127.0.0.1:17896', dir='/tmp/mc-console-rel';
rmSync(dir,{recursive:true,force:true});
const mock=createServer((req,res)=>{
  let b='';req.on('data',d=>b+=d);req.on('end',()=>{
    const d=JSON.parse(b||'{}');const user=d.messages?.at(-1)?.content||'';
    const body=(user.match(/当前节点内容：(.+)/)||[])[1]||'';
    const ins=(user.match(/修改指令：(.+)/)||[])[1]||'';
    let out=body;const rep=ins.match(/把(.+?)改成(.+?)(?:。|$)/);
    if(rep)out=body.split(rep[1].trim()).join(rep[2].trim());
    const add=ins.match(/(?:补充|加上)[:：]?\s*(.+)/);
    if(add)out=out.replace(/。?$/,'。')+add[1].trim()+'。';
    res.writeHead(200,{'content-type':'application/json','x-memchain-client':'1'});
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(
      {title:out.slice(0,24),body:out,tags:['语义修改'],breakthrough:/突破/.test(ins)})}}]}));
  });
});
await new Promise(r=>mock.listen(17901,r));
const srv=spawn('node',['sidecar/server.mjs'],{cwd:process.env.HOME+'/workspace/agent-memory-app/memchain',
  env:{...process.env,MEMCHAIN_PORT:'17896',MEMCHAIN_DATA_DIR:dir},stdio:'ignore'});
const api=async(p,o)=>{const r=await fetch(BASE+p,o);let j;try{j=await r.json()}catch{j={}}return{status:r.status,...j}};
const post=(p,d)=>api(p,{method:'POST',headers:{'content-type':'application/json','x-memchain-client':'1'},body:JSON.stringify(d)});
for(let i=0;i<60;i++){try{const h=await api('/api/health');if(h.ok)break}catch{}await new Promise(r=>setTimeout(r,100))}
let pass=0,fail=0;const check=(n,ok,d='')=>{console.log(`${ok?'PASS':'FAIL'}  ${n}${d?'  :: '+d:''}`);ok?pass++:fail++};

// 数据集：关键事实(多句,关键信息在后句) / 突破 / 重复 / 闲聊
const facts=[];
for(let i=0;i<20;i++)facts.push({text:`先聊聊背景情况说明一下。决定项目${i}的预算是${1000+i*100}元，负责人是成员${i}号。后续按计划推进即可。`,
  keys:[`项目${i}`,`${1000+i*100}元`,`成员${i}号`],break:false});
for(let i=0;i<10;i++)facts.push({text:`排查了很久没有头绪。终于找到根因，模块${i}的瓶颈是缓存未失效，修复后验证通过。`,
  keys:[`模块${i}`,'缓存未失效'],break:true});
const dup={text:'决定例会时间改为每周三下午三点，地点在二号楼会议室，全员必须参加。',keys:['每周三','二号楼'],break:false};
await post('/api/sessions',{id:'rel',title:'可靠性'});
const msgs=[...facts.map(f=>({role:'user',text:f.text})),
  {role:'user',text:dup.text},{role:'assistant',text:dup.text},{role:'user',text:dup.text},
  {role:'user',text:'好的'},{role:'assistant',text:'收到'},{role:'user',text:'嗯'}];
for(const m of msgs)await post('/api/sessions/rel/messages',m);
const ex=await post('/api/memory/extract',{sessionId:'rel'});
const nodes=(await api('/api/memory/nodes?sessionId=rel')).nodes||[];
const allBody=nodes.map(n=>n.body).join('\n');
const allFacts=[...facts,dup];
const keyTotal=allFacts.reduce((a,f)=>a+f.keys.length,0);
const keyHit=allFacts.reduce((a,f)=>a+f.keys.filter(k=>allBody.includes(k)).length,0);
const coverage=keyHit/keyTotal;
const breakNodes=nodes.filter(n=>String(n.kind).includes('突破'));
const breakRecall=breakNodes.length/10;
const dupCount=nodes.filter(n=>n.body.includes('每周三')).length;
const dupRate=dupCount>1?(dupCount-1)/nodes.length:0;
console.log(`METRIC coverage=${(coverage*100).toFixed(1)}% (${keyHit}/${keyTotal}) breakthroughRecall=${(breakRecall*100).toFixed(0)}% (${breakNodes.length}/10) dupNodes=${dupCount} dupRate=${(dupRate*100).toFixed(1)}% nodes=${nodes.length}/${msgs.length}msgs`);
check('关键信息覆盖率>=95%',coverage>=0.95);
check('突破识别率>=90%',breakRecall>=0.9);
check('重复节点只建1个',dupCount===1,`dup=${dupCount}`);
check('闲聊不建节点',nodes.length<=31,`nodes=${nodes.length}`);
check('因果链串联(parent链)',nodes.slice(1).every((n,i)=>n.parent===nodes[i].id));
check('突破节点带突破标签',breakNodes.every(n=>JSON.parse(n.tags).includes('突破')));

// 语义修改：本地规则
const target=nodes.find(n=>n.body.includes('1000元'));
let r=await post('/api/memory/semantic-edit',{nodeId:target.id,instruction:'把1000元改成3000元'});
check('本地规则语义修改',r.ok&&r.engine==='local-rules'&&r.node.body.includes('3000元'),r.note||r.hint);
let s=await api('/api/memory/search?q='+encodeURIComponent('项目0预算3000元')+'&sessionId=rel');
check('修改后检索命中新内容',s.results?.some(x=>x.body.includes('3000元')));
// 语义修改：mock 大模型
await post('/api/providers',{id:'mock',baseUrl:'http://127.0.0.1:17901/v1',models:['mock-1'],apiKey:'test-key',custom:true});
r=await post('/api/memory/semantic-edit',{nodeId:target.id,slot:'mock / mock-1',
  instruction:'把3000元改成4500元，补充：已验证通过'});
check('大模型语义修改(mock)',r.ok&&r.engine==='model'&&r.node.body.includes('4500元')&&r.node.body.includes('已验证通过'),r.note||r.hint);
s=await api('/api/memory/search?q='+encodeURIComponent('4500元验证通过')+'&sessionId=rel');
check('模型修改后检索同步',s.results?.some(x=>x.body.includes('4500元')));
r=await post('/api/memory/semantic-edit',{nodeId:target.id,instruction:'随便说点什么'});
check('听不懂如实报错不假装',!r.ok&&/本地规则/.test(r.hint||''),r.hint);
console.log(`\n${pass} pass / ${fail} fail`);
srv.kill();mock.close();process.exit(fail?1:0);
