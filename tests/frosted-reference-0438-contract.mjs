import {readFileSync} from 'node:fs';let n=0,f=0;const ck=(c,m)=>{n++;if(!c){f++;console.log('FAIL',m)}};
const g=readFileSync('app/src/styles/glass.css','utf8'),c=readFileSync('app/src/styles/chat.css','utf8');
ck(g.includes('color-mix(in srgb,var(--panel) 40%,transparent)')&&g.includes('color-mix(in srgb,var(--panel) 28%,transparent)'),'light floating tint thin enough for backdrop color');
ck(g.includes('color-mix(in srgb,#38312a 48%,transparent)')&&g.includes('color-mix(in srgb,#26211c 36%,transparent)'),'dark floating matches reference translucency');
ck(g.includes('blur(30px) saturate(1.8) brightness(1.03)'),'light floating gaussian saturation');
ck(g.includes('blur(30px) saturate(1.75) brightness(1.03)'),'dark floating gaussian saturation');
ck(c.includes('.turn-item.active{background:color-mix(in srgb,var(--ink) 9%,transparent)'),'turn active row translucent');
ck(!c.includes('.turn-item.active{background:var(--chip)}'),'turn active row not solid chip');
console.log(`${n-f}/${n}`);process.exit(f?1:0)
