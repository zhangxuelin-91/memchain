// 0.4.1：手电筒光尾不被遮/磨砂直接做在 deco 上（Avery）
import { readFileSync } from 'node:fs';
const read=(p)=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
let pass=0,fail=0;const ok=(n,c)=>{c?pass++:fail++;console.log((c?'PASS ':'FAIL ')+n)};
const css=read('app/src/styles/glass.css');
const tail=css.slice(css.indexOf('0.4.1 手电筒'));
ok('ctxbar不再裁光晕',tail.includes('.ctxbar{overflow:visible}'));
ok('光尾随占用走不伸出左缘',tail.includes('width:min(150px,max(26px,calc(var(--p,0)*1cqw)))')&&tail.includes('container-type:inline-size'));
ok('光尾收细收淡',tail.includes('height:26px')&&tail.includes('ellipse 70% 11px'));
const chat=read('app/src/components/ChatView.tsx');
ok('占用百分比传给光尾',chat.includes("['--p' as string]"));
ok('#left外壳透明无垫层',tail.includes('#left{background:transparent!important')&&tail.includes('backdrop-filter:none!important'));
ok('deco本身磨砂',/\.rail-bar\{background:linear-gradient/.test(tail)&&tail.includes('backdrop-filter:blur(36px) saturate(2)'));
ok('对话面板本身磨砂',/\.left-panel\{background:linear-gradient/.test(tail));
ok('面板伪元素磨砂带删除',tail.includes('.left-panel::before,.left-panel::after{content:none!important'));
ok('版本为 semver',/^\d+\.\d+\.\d+$/.test(JSON.parse(read('app/package.json')).version));
console.log(`${pass}/${pass+fail}`);process.exit(fail?1:0);
