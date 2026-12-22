// Sequential SLC test: explicit query on step i, then ambiguous reverse query for step i+1
// (same value exists in other chains; only causal-neighbor prefetch can disambiguate).
import { rmSync } from 'node:fs'; import { spawn } from 'node:child_process';
const BASE='http://127.0.0.1:17895', label=process.argv[2]||'seq';
const dir=`/tmp/mc-opt/data-${label}-seq`; rmSync(dir,{recursive:true,force:true});
const srv=spawn('node',[process.env.MC_SERVER_FILE||'sidecar/server.mjs'],{
 cwd:process.env.HOME+'/workspace/agent-memory-app/memchain',
 env:{...process.env,MEMCHAIN_PORT:'17895',MEMCHAIN_DATA_DIR:dir},stdio:'ignore'});
const api=async(p,o)=>{const r=await fetch(BASE+p,o);return r.json()};
for(let i=0;i<50;i++){try{const h=await api('/api/health');if(h.ok)break}catch{} await new Promise(r=>setTimeout(r,100))}
const CHAINS=['青岚','雾桥','星野','澜江'];
const VALS=['三千','四千','五千','六千','七千','八千','九千','一万','二万','三万'];
const sessions=CHAINS.map((c,ci)=>({id:'seq-'+ci,title:c,parent:null,created:Date.now()-86400000,updated:Date.now(),messages:[],
 nodes:VALS.map((v,i)=>({id:`seq${ci}-${i}`,title:`${c}第${i}步`,body:`${c}第${i}步的预算是${v}元整，记录在案。`,
  kind:'TAG 关键点',tags:[],keys:[],score:70,layer:'L1',parent:i?`seq${ci}-${i-1}`:null,created:Date.now()-(10-i)*3600000}))}));
await api('/api/state',{method:'PUT',headers:{'content-type':'application/json','x-memchain-client':'1'},body:JSON.stringify({state:{sessions,shareGroups:[]}})});
let explicitOk=0,followOk=0,n=0;const fails=[];
for(let ci=0;ci<4;ci++)for(let i=0;i<9;i++){
  let r=await api(`/api/memory/search?q=${encodeURIComponent(CHAINS[ci]+'第'+i+'步的预算')}&limit=5`);
  if(r.results[0]?.id===`seq${ci}-${i}`)explicitOk++;
  r=await api(`/api/memory/search?q=${encodeURIComponent('预算是'+VALS[i+1]+'开头的是哪一步')}&limit=5`);
  n++; if(r.results[0]?.id===`seq${ci}-${i+1}`)followOk++;
  else fails.push(`${CHAINS[ci]} step${i}->${i+1} top=${r.results[0]?.id} expect=seq${ci}-${i+1}`);
}
const slc=await api('/api/memory/slc');
console.log(label,`explicit=${explicitOk}/${n} followupAcc@1=${followOk}/${n} (${(followOk/n*100).toFixed(1)}%)`,
 'prefetch',JSON.stringify({added:slc.stats.prefetchAdded,hits:slc.stats.prefetchHits,hitRate:slc.prefetchHitRate,expired:slc.stats.prefetchExpired}));
for(const f of fails)console.log(' FAIL',f);
srv.kill();
