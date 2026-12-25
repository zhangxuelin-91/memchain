import {readFileSync} from 'node:fs';let n=0,f=0;const ck=(c,m)=>{n++;if(!c){f++;console.log('FAIL',m)}};
const t=readFileSync('app/src/styles/tokens.css','utf8'),g=readFileSync('app/src/styles/glass.css','utf8'),p=readFileSync('app/src/styles/panels.css','utf8');
ck(t.includes('--bg:#191919')&&t.includes('--panel:#3a3a3a')&&t.includes('--ink:#f2f2f2'),'haowallpaper charcoal steps');
ck(g.includes('linear-gradient(180deg,#2e2e2e,#191919 36%,#141414)'),'top ambient light pool');
ck(g.includes('color-mix(in srgb,var(--panel) 80%,transparent)'),'dark glass has base tint not white-only');
ck(g.includes('0 16px 36px rgba(0,0,0,.38)'),'dark glass real shadow');
ck(!g.includes('.team-info-summary,.team-info-tablewrap'),'summary/table not one slab');
ck(p.includes('border-spacing:0 10px')&&p.includes('td:first-child'),'rows separated raised cards');
ck(p.includes('.team-info-summary div{')&&p.includes('0 14px 30px'),'stat cards raised');
ck(!t.includes('#050607'),'jnvc near-black retired');
console.log(`${n-f}/${n}`);process.exit(f?1:0)
