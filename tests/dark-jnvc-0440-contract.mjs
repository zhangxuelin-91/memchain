import {readFileSync} from 'node:fs';let n=0,f=0;const ck=(c,m)=>{n++;if(!c){f++;console.log('FAIL',m)}};
const t=readFileSync('app/src/styles/tokens.css','utf8'),g=readFileSync('app/src/styles/glass.css','utf8');
ck(t.includes('--bg:#050607')&&t.includes('--ink:#f5f7fa'),'jnvc near-black silver ink');
ck(g.includes('linear-gradient(135deg,rgba(255,255,255,.10)'),'jnvc glass diagonal');
ck(g.includes('blur(14px) saturate(.92)'),'jnvc glass blur');
ck(!g.includes('rgba(255,244,230'),'no warm cream rim left');
ck(!t.includes('#2c2721'),'no warm graphite panel');
console.log(`${n-f}/${n}`);process.exit(f?1:0)
