import {readFileSync} from 'fs';
const g=readFileSync('app/src/styles/glass.css','utf8');
const p=readFileSync('app/src/styles/panels.css','utf8');
let pass=0,fail=0;const ok=(n,c)=>c?pass++:(fail++,console.log('FAIL',n));
const god=p.slice(p.indexOf('.team-god-bar{'),p.indexOf('/* 协作抽屉'));
ok('god window container transparent no dividers',
  god.includes('.team-god-win{border:0')&&god.includes('background:transparent}')
  &&!god.includes('border-bottom:')&&!god.includes('border-right:')
  &&!god.includes('border-top:'));
ok('god leaves floating rounded blocks',
  god.includes('.team-god-winhead{display:flex')&&god.includes('border-radius:18px')
  &&god.includes('.team-god-clone{display:grid;grid-template-columns:168px')
  &&god.includes('gap:10px'));
ok('no solid white take/layout selected',
  !god.includes('background:var(--ink);color:var(--panel)')
  &&!god.includes('.team-god-sesslist button.on{background:var(--chip)}'));
ok('bubble corners match main chat',
  god.includes('border-bottom-left-radius:6px')
  &&god.includes('.team-god-msg.user{align-self:flex-end;border-bottom-left-radius:18px;border-bottom-right-radius:6px}'));
const seg=g.slice(g.indexOf('0.4.48 全覆盖高斯半透'));
ok('leaves in content glass list light+dark',
  seg.includes('.team-god-winhead,.team-god-sesslist,.team-god-chat,.team-god-winfoot,')
  &&seg.includes('html[data-theme="dark"] .team-god-winhead,html[data-theme="dark"] .team-god-sesslist,html[data-theme="dark"] .team-god-chat,html[data-theme="dark"] .team-god-winfoot,'));
ok('container/clone/msgs transparent no backdrop',
  seg.includes('.team-god-win,\n.team-god-clone,.team-god-msgs){'));
ok('inner buttons/bubbles/composer thin tint',
  seg.includes('.team-god-winbtns button,.team-god-layouts button,\n.team-god-sesslist button,.team-god-msg,.team-god-composer,')
  &&seg.includes('html[data-theme="dark"] .team-god-msg,'));
ok('selected/take blue tint not solid white',
  seg.includes('.team-god-winbtns button.take{\n  background-color:rgba(10,132,255,.16)!important;')
  &&seg.includes('background-color:rgba(10,132,255,.24)!important;'));
ok('user bubble blue retained',g.includes('.msg.user .body,.team-god-msg.user,.mirror-msg.user p{'));
ok('soft glow magnetic restored 0.4.54',
  seg.includes('translate(var(--mag-x),var(--mag-y))'));
console.log(`${pass} passed, ${fail} failed`);process.exit(fail?1:0);
