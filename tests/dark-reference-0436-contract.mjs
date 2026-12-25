import {readFileSync} from 'node:fs';let n=0,f=0;const ck=(c,m)=>{n++;if(!c){f++;console.log('FAIL',m)}};
const t=readFileSync('app/src/styles/tokens.css','utf8'),g=readFileSync('app/src/styles/glass.css','utf8'),p=readFileSync('app/src/styles/panels.css','utf8');
ck(t.includes('--bg:#1a1a1a')&&t.includes('--panel:#3a3a3a')&&t.includes('--chip:#232323'),'reference charcoal tokens');
ck(!t.includes('--panel:#141417'),'no blue-black panel');
ck(g.includes('radial-gradient(120% 90% at 50% -18%,#303030'),'charcoal vignette');
ck(g.includes('color-mix(in srgb,var(--panel) 86%,transparent)'),'structural panel 86');
ck(g.includes('blur(28px) saturate(1.45)')&&g.includes('#2e2e2e 64%'),'true frosted floating');
ck(g.includes('.team-ctx-menu')&&g.includes('.graph-composer'),'menus semantic frosted');
ck(p.includes('.team-page-wrap{flex:1;min-width:0;overflow-y:auto;padding:18px}'),'team layout padding');
ck(p.includes('gap:14px')&&p.includes('min-width:76px')&&p.includes('margin-left:114px'),'team deco slots rhythm');
console.log(`${n-f}/${n}`);process.exit(f?1:0)
