// Held-out generalization set: different entities/templates/query phrasings, no draft markers.
// Usage: MC_SERVER_FILE=/tmp/mc-opt/server-baseline.mjs node heldout.mjs <label>
import { writeFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
const BASE='http://127.0.0.1:17895', label=process.argv[2]||'heldout';
const dir=`/tmp/mc-opt/data-${label}-heldout`; rmSync(dir,{recursive:true,force:true});
const srv=spawn('node',[process.env.MC_SERVER_FILE||'sidecar/server.mjs'],{
  cwd:process.env.HOME+'/workspace/agent-memory-app/memchain',
  env:{...process.env,MEMCHAIN_PORT:'17895',MEMCHAIN_DATA_DIR:dir},stdio:'ignore'});
const api=async(p,o)=>{const r=await fetch(BASE+p,o);return r.json()};
for(let i=0;i<50;i++){try{const h=await api('/api/health');if(h.ok)break}catch{} await new Promise(r=>setTimeout(r,100))}
const ENT=['临渊阁','望舒楼','栖凤台','听雨轩','揽月亭','枕流居','归朴园','守拙堂','怀瑾社','抱朴斋',
'清晏堂','安澜阁','静思斋','行知社','致远堂','明德轩','笃行社','弘毅堂','格物斋','致知社',
'春晖堂','秋实园','夏耘社','冬藏斋','晨钟社','暮鼓堂','星垂轩','月涌阁','风荷苑','雪松堂',
'竹风轩','梅香斋','兰亭社','菊圃园','桃源居','杏坛社','槐荫堂','柳浪苑','枫桥社','芦雪斋'];
const ATTRS=[
 {k:'预算',syn:'要花多少钱',vals:['四千二百元','六千八百元','九千一百元','二万三千元','七千五百元']},
 {k:'负责人',syn:'谁牵头',vals:['沈知遥','顾清晏','陆则明','苏晚晴','江叙白']},
 {k:'截止日期',syn:'最晚什么时候交',vals:['本月十八号','下月初三','节后第一周','月底前两天','开学前三天']},
 {k:'会议地点',syn:'在哪儿办',vals:['东楼小礼堂','湖畔茶室','老图书馆三层','创业园路演厅','体育馆副馆']},
 {k:'目标人数',syn:'招多少人',vals:['招募四十人','招募二十五人','招募七十人','招募十五人','招募九十人']},
 {k:'合作单位',syn:'跟谁一起做',vals:['市博物馆','区文化馆','校友基金会','街道办','科技馆']},
 {k:'核心技术',syn:'靠什么技术',vals:['离线优先同步','端侧推理加速','增量索引','多路召回融合','流式压缩']},
 {k:'里程碑',syn:'阶段目标',vals:['完成内测招募','上线公开版','通过中期评审','交付试点报告','发布正式版']}];
const TPL=[
 (e,k,v)=>`关于${e}，${k}方面核定为${v}，会上已经通过。`,
 (e,k,v)=>`${e}的${k}定的是${v}，请各组按此推进。`,
 (e,k,v)=>`记录：${e}，${k}：${v}。后续有变更再同步。`,
 (e,k,v)=>`这次把${e}的${k}明确下来，就是${v}，不再反复。`,
 (e,k,v)=>`${e}这边，${k}最终敲定${v}，细节见会议纪要。`];
const nodes=[],queries=[];
for(let i=0;i<40;i++){
  const e=ENT[i],at=ATTRS[i%8],v=at.vals[Math.floor(i/8)%5];
  nodes.push({id:'h-fact-'+i,body:TPL[i%5](e,at.k,v),kind:i%2?'TAG 关键点':'RAG 语义点',score:65});
  for(let d=0;d<4;d++){
    const de=ENT[(i+11+d*7)%40]+(d%2?'分部':'二组');
    const dv=at.vals[(Math.floor(i/8)+d+1)%5];
    nodes.push({id:`h-dist-${i}-${d}`,body:TPL[(i+d)%5](de,at.k,dv),kind:d%2?'RAG 语义点':'TAG 关键点',score:55});
  }
  queries.push({q:`${e}${at.syn}`,expect:'h-fact-'+i,type:'colloquial'});
  queries.push({q:`${e}的${at.k}定的是什么`,expect:'h-fact-'+i,type:'direct'});
  queries.push({q:`${at.k}是${v.slice(0,3)}开头的是哪个`,expect:'h-fact-'+i,type:'reverse'});
}
const sessions=[];
for(let s=0;s<5;s++){const slice=nodes.slice(s*40,s*40+40);
  sessions.push({id:'h-s'+s,title:'heldout'+s,parent:null,created:Date.now()-86400000,updated:Date.now(),messages:[],
   nodes:slice.map((n,j)=>({id:n.id,title:n.body.slice(0,24),body:n.body,kind:n.kind,tags:[],keys:[],
     score:n.score,layer:j<4?'L1':j<12?'L2':'L3',parent:j?slice[j-1].id:null,created:Date.now()-(40-j)*3600000}))});}
await api('/api/state',{method:'PUT',headers:{'content-type':'application/json','x-memchain-client':'1'},body:JSON.stringify({state:{sessions,shareGroups:[]}})});
const rows=[];
for(const qq of queries){
  const t0=performance.now();
  const r=await api(`/api/memory/search?q=${encodeURIComponent(qq.q)}&limit=5`);
  const ids=(r.results||[]).map(x=>x.id);
  rows.push({...qq,rank:(ids.indexOf(qq.expect)+1)||null,top:ids.slice(0,3),ms:performance.now()-t0});
}
const agg=sub=>({n:sub.length,acc1:+(sub.filter(x=>x.rank===1).length/sub.length).toFixed(3),
 recall5:+(sub.filter(x=>x.rank&&x.rank<=5).length/sub.length).toFixed(3),
 mrr:+(sub.reduce((a,x)=>a+(x.rank?1/x.rank:0),0)/sub.length).toFixed(3),
 avgMs:+(sub.reduce((a,x)=>a+x.ms,0)/sub.length).toFixed(2)});
const out={label,all:agg(rows),byType:{},fails:rows.filter(r=>r.rank!==1)};
for(const t of ['colloquial','direct','reverse'])out.byType[t]=agg(rows.filter(r=>r.type===t));
writeFileSync(`/tmp/mc-opt/heldout-${label}.json`,JSON.stringify(out,null,1));
console.log(label,'heldout120',JSON.stringify(out.all),JSON.stringify(out.byType));
for(const f of out.fails)console.log(' FAIL',f.type,f.q,'expect',f.expect,'rank',f.rank,'top',f.top.join(','));
srv.kill();
