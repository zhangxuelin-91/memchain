// 0.4.24 光束 Portal 不切契约（Avery「不是这个还是被切了」）
import { readFileSync } from 'node:fs';
const css = readFileSync(new URL('../app/src/styles/glass.css', import.meta.url), 'utf8');
const chat = readFileSync(new URL('../app/src/components/ChatView.tsx', import.meta.url), 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : (fail++, console.log('FAIL', name)); };
const tail = css.slice(css.lastIndexOf('0.4.24 SLC'));
ok('Portal到body', chat.includes('createPortal(') && chat.includes('document.body'));
ok('光束fixed固定层', tail.includes('.ctx-beam{position:fixed;z-index:60'));
ok('锥心正左270', tail.includes('rgba(37,110,255,.88) 270deg'));
ok('盒280防竖切', tail.includes('width:280px;height:280px'));
ok('rAF跟随轨道', chat.includes('getBoundingClientRect()') && chat.includes('requestAnimationFrame(place)'));
ok('旧ctx-head不再渲染', !chat.includes('className="ctx-head"'));
ok('版本为 semver', /"version": "\d+\.\d+\.\d+"/.test(readFileSync(new URL('../app/package.json', import.meta.url), 'utf8')));
console.log(`beam-0424 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
