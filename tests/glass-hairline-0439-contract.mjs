import {readFileSync} from 'node:fs';let n=0,f=0;const ck=(c,m)=>{n++;if(!c){f++;console.log('FAIL',m)}};
const g=readFileSync('app/src/styles/glass.css','utf8');
ck(g.includes('border:1px solid rgba(255,255,255,.09)!important'),'dark structural border faint');
ck(g.includes('box-shadow:inset 0 1px 0 rgba(255,255,255,.14)!important'),'dark structural only weak top rim');
ck(!g.includes('inset 0 -1px 0 rgba(0,0,0,.42)'),'no dark bottom hairline');
ck(!g.includes('inset -1px 0 0 rgba(0,0,0,.30)'),'no dark side hairline');
ck(g.includes('border:1px solid rgba(255,255,255,.13)!important'),'dark floating border faint');
ck(!g.includes('inset 0 -1px 0 rgba(0,0,0,.40),0 18px'),'dark floating no bottom inset line');
ck(g.includes('border:1px solid rgba(255,255,255,.38)!important'),'light structural border softened');
ck(!g.includes('inset 1px 0 0 rgba(255,255,255,.35)'),'light no side inset line');
console.log(`${n-f}/${n}`);process.exit(f?1:0)
