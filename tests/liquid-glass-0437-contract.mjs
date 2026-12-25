import {readFileSync} from 'node:fs';let n=0,f=0;const ck=(c,m)=>{n++;if(!c){f++;console.log('FAIL',m)}};
const t=readFileSync('app/src/styles/tokens.css','utf8'),g=readFileSync('app/src/styles/glass.css','utf8'),a=readFileSync('app/src/App.tsx','utf8');
ck(t.includes('--panel:#2c2721')&&t.includes('--ink:#f4efe8'),'dark warm graphite+cream');
ck(t.includes('--bg:#e9e9e9')&&t.includes('--ink:#161616'),'light pearl neutral 0459');
ck(!t.includes('--panel:#3a3a3a'),'no flat charcoal panel');
ck(g.includes('rgba(232,127,109,.30)')&&g.includes('rgba(125,180,255,.34)'),'ambient light fields both themes');
ck(g.includes('color-mix(in srgb,var(--panel) 60%,transparent)'),'dark structural translucent not 86');
ck(!g.includes('color-mix(in srgb,var(--panel) 86%,transparent)'),'no near-solid structural');
ck(g.includes('.team-god-clone')&&g.includes('.provider-card')&&g.includes('.msg .body')&&g.includes('.role-card'),'glass coverage broad');
ck(g.includes('url(#mc-lens) blur(14px)')&&a.includes('feDisplacementMap'),'svg refraction floating');
ck(g.includes('#setMask .modal{background-image:linear-gradient'),'settings glass not solid');
ck(g.includes('prefers-reduced-transparency'),'reduced transparency fallback');
console.log(`${n-f}/${n}`);process.exit(f?1:0)
