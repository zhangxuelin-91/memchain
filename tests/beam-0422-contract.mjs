// 0.4.22 光束重做契约（Avery 截图 image-ad080be5）
import { readFileSync } from 'node:fs';
const css = readFileSync(new URL('../app/src/styles/glass.css', import.meta.url), 'utf8');
const chat = readFileSync(new URL('../app/src/components/ChatView.tsx', import.meta.url), 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : (fail++, console.log('FAIL', name)); };
const tail = css.slice(css.lastIndexOf('0.4.22 SLC'));
ok('ctxbar提层级', /\.ctxbar\{position:relative;z-index:30;overflow:visible!important\}/.test(tail));
ok('光束长束190', tail.includes('width:190px;height:56px'));
ok('饱和蓝锥', tail.includes('rgba(59,139,255,.58)'));
ok('头点蓝芯', tail.includes('#6db1ff 46%,#0b4fd6'));
ok('图例深蓝', tail.includes('nth-child(1) i{background:#0b4fd6!important'));
ok('头点内收16', chat.includes('max(16px,min(calc(100% - 16px)'));
console.log(`beam-0422 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
