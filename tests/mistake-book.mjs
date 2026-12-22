// 记错本检索：纠正写入/旧错误拦截/纠正优先/搜索删除 + 数据集拦截率与纠正命中率
// 隔离 sidecar 17897
import { rmSync } from 'node:fs'; import { spawn } from 'node:child_process';
const BASE='http://127.0.0.1:17897', dir='/tmp/mc-mistake-book';
rmSync(dir,{recursive:true,force:true});
const srv=spawn('node',['sidecar/server.mjs'],{cwd:process.env.HOME+'/workspace/agent-memory-app/memchain',
  env:{...process.env,MEMCHAIN_PORT:'17897',MEMCHAIN_DATA_DIR:dir},stdio:'ignore'});
const api=async(p,o)=>{const r=await fetch(BASE+p,o);let j;try{j=await r.json()}catch{j={}}return{status:r.status,...j}};
const post=(p,d)=>api(p,{method:'POST',headers:{'content-type':'application/json','x-memchain-client':'1'},body:JSON.stringify(d)});
const patch=(p,d)=>api(p,{method:'PATCH',headers:{'content-type':'application/json','x-memchain-client':'1'},body:JSON.stringify(d)});
for(let i=0;i<60;i++){try{const h=await api('/api/health');if(h.ok)break}catch{}await new Promise(r=>setTimeout(r,100))}
let pass=0,fail=0;const check=(n,ok,d='')=>{console.log(`${ok?'PASS':'FAIL'}  ${n}${d?'  :: '+d:''}`);ok?pass++:fail++};

// 数据集：20 条事实先记错值，再逐条纠正（手动修改 10 + 语义修改 5 + 否定记入 5）
await post('/api/sessions',{id:'mb',title:'记错本测试'});
const facts=[];
for(let i=0;i<20;i++)facts.push({name:`青岚项目${i}组`,wrong:2000+i*10,right:3000+i*10});
for(const f of facts)
  await post('/api/sessions/mb/messages',{role:'user',
    text:`决定${f.name}的预算是${f.wrong}元，负责人按原计划推进，截止日期不变。`});
await post('/api/memory/extract',{sessionId:'mb'});
let nodes=(await api('/api/memory/nodes?sessionId=mb')).nodes||[];
check('初始节点生成',nodes.length>=20,`nodes=${nodes.length}`);
const nodeOf=f=>nodes.find(n=>n.body.includes(f.name));
for(let i=0;i<20;i++){
  const f=facts[i],n=nodeOf(f);
  if(!n){check('找到节点'+f.name,false);continue}
  if(i<10){ // 手动修改纠正
    const r=await patch('/api/memory/nodes/'+n.id,{body:n.body.replace(String(f.wrong),String(f.right))});
    if(i===0)check('手动修改自动记入记错本',!!r.mistake,JSON.stringify(r.mistake||{}).slice(0,120));
  }else if(i<15){ // 语义修改（本地规则）纠正
    const r=await post('/api/memory/semantic-edit',{nodeId:n.id,sessionId:'mb',
      instruction:`把${f.wrong}元改成${f.right}元`});
    if(i===10)check('语义修改推翻旧内容记入记错本',!!r.mistake&&r.ok,JSON.stringify(r).slice(0,160));
  }else{ // 用户否定 + 给纠正
    const r=await post('/api/memory/mistakes',{nodeId:n.id,wrong:n.body,
      correct:n.body.replace(String(f.wrong),String(f.right)),source:'用户否定'});
    if(i===15)check('否定记入记错本并同步节点',!!r.mistake);
  }
}
// 纯补充不记错
const before=(await api('/api/memory/mistakes')).total;
const n0=nodeOf(facts[0]);
await post('/api/memory/semantic-edit',{nodeId:n0.id,sessionId:'mb',instruction:'补充：已同步给全组'});
const after=(await api('/api/memory/mistakes')).total;
check('纯补充不误记错',after===before,`before=${before} after=${after}`);
check('记错本共 20 条',after===20,`total=${after}`);

// 另放含旧错误值的干扰节点（别处抄错的记录），检索应拦截降权
await post('/api/sessions',{id:'mb2',title:'抄错记录'});
for(const f of facts.slice(0,5))
  await post('/api/sessions/mb2/messages',{role:'assistant',
    text:`备忘：${f.name}的预算是${f.wrong}元（旧抄录），后续再核对。`});
await post('/api/memory/extract',{sessionId:'mb2'});

// 用旧错误说法查询：纠正版应居首、旧值不出现在 Top1、带 correction 标注
let corrTop=0,blocked=0,annotated=0;
for(const f of facts){
  const r=await api('/api/memory/search?sessionId=mb&q='+encodeURIComponent(
    `${f.name}预算是${f.wrong}元吗`)+'&limit=5');
  const top=(r.results||[])[0];
  if(top&&top.body.includes(String(f.right))&&!top.body.includes(String(f.wrong)))corrTop++;
  if(top&&top.correction)annotated++;
}
check('纠正命中率 Top1=纠正版',corrTop===20,`corrTop=${corrTop}/20`);
check('纠正标注 correction',annotated>=15,`annotated=${annotated}/20`);
// 全局查（含抄错会话）：旧错误节点不得居首
for(const f of facts.slice(0,5)){
  const r=await api('/api/memory/search?q='+encodeURIComponent(
    `${f.name}预算${f.wrong}元`)+'&limit=5');
  const top=(r.results||[])[0];
  if(top&&!top.body.includes(String(f.wrong)))blocked++;
  const stale=(r.results||[]).find(x=>x.body.includes(String(f.wrong)));
  if(stale&&!stale.mistakeBlocked)console.log('  未标注拦截:',f.name,stale.rank);
}
check('记错拦截率 旧错误不居首',blocked===5,`blocked=${blocked}/5`);
// 正常查纠正值仍命中
const okQ=await api('/api/memory/search?sessionId=mb&q='+encodeURIComponent(
  `${facts[3].name}预算多少`)+'&limit=3');
check('正常查询仍命中纠正版',(okQ.results||[])[0]?.body.includes(String(facts[3].right)));

// 记错本搜索/删除
const found=await api('/api/memory/mistakes?q='+encodeURIComponent(String(facts[7].wrong)));
check('搜索记错本查到错误与纠正',found.total>=1&&
  found.mistakes[0].wrong.includes(String(facts[7].wrong))&&
  found.mistakes[0].correct.includes(String(facts[7].right)),`total=${found.total}`);
const delId=found.mistakes[0].id;
const del=await api('/api/memory/mistakes/'+delId,{method:'DELETE',headers:{'x-memchain-client':'1'}});
const afterDel=await api('/api/memory/mistakes');
check('删除记错条目',del.deleted===1&&afterDel.total===19,`total=${afterDel.total}`);

console.log(`\n记错本: ${pass} PASS / ${fail} FAIL · 纠正命中 ${corrTop}/20 · 拦截 ${blocked}/5`);
srv.kill();
process.exit(fail?1:0);
