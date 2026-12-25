// 0.4.23 光束向右射契约（Avery 截图 image-8d73ca5f「还是没有效果」）
import { readFileSync } from 'node:fs';
const css = readFileSync(new URL('../app/src/styles/glass.css', import.meta.url), 'utf8');
const chat = readFileSync(new URL('../app/src/components/ChatView.tsx', import.meta.url), 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : (fail++, console.log('FAIL', name)); };
const tail = css.slice(css.lastIndexOf('0.4.23 SLC'));
ok('光束向右锥形', tail.includes('conic-gradient(from 0deg at 60px 50%'));
ok('conic透明停点全', tail.includes('transparent 0deg 70deg') && tail.includes('transparent 110deg 360deg'));
ok('盒放大阴影不竖切', tail.includes('width:280px;height:96px') && tail.includes('translate(-60px,-50%)'));
ok('头点常显不按占用', !chat.includes('> 0 && (\n            <i className="ctx-head"'));
ok('头点内收16', chat.includes('max(16px,min(calc(100% - 16px)'));
ok('版本为 semver', /"version": "\d+\.\d+\.\d+"/.test(readFileSync(new URL('../app/package.json', import.meta.url), 'utf8')));
console.log(`beam-0423 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
