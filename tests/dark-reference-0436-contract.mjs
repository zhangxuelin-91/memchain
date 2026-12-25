import {readFileSync} from 'node:fs';let n=0,f=0;const ck=(c,m)=>{n++;if(!c){f++;console.log('FAIL',m)}};
const t=readFileSync('app/src/styles/tokens.css','utf8'),g=readFileSync('app/src/styles/glass.css','utf8'),p=readFileSync('app/src/styles/panels.css','utf8');
ck(t.includes('--bg:#141210')&&t.includes('--panel:#2c2721')&&t.includes('--chip:#221e1a'),'warm graphite tokens');
ck(!t.includes('--panel:#141417'),'no blue-black panel');
ck(g.includes('rgba(232,127,109,.30)'),'warm ambient field');
ck(g.includes('color-mix(in srgb,var(--panel) 60%,transparent)'),'structural translucent 60');
ck(g.includes('blur(28px) saturate(1.6)')&&g.includes('#38312a 56%'),'true frosted floating');
ck(g.includes('.team-ctx-menu')&&g.includes('.graph-composer'),'menus semantic frosted');
ck(p.includes('.team-page-wrap{flex:1;min-width:0;overflow-y:auto;padding:18px}'),'team layout padding');
ck(p.includes('gap:14px')&&p.includes('min-width:76px')&&p.includes('margin-left:114px'),'team deco slots rhythm');
console.log(`${n-f}/${n}`);process.exit(f?1:0)
