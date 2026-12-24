// 0.3.81 契约：去边缘白虚化 + 自绘下拉 + 去分割条。
// Avery 三截图：边缘白色虚化、下拉列表框不符合设计、左右调节分割条去除。
import { readFileSync, readdirSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (n, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}`); ok ? pass++ : fail++; };

const glass = read('app/src/styles/glass.css');
const tail = glass.slice(glass.indexOf('0.3.81'));
check('白光晕收回(无55%白径向)', tail.includes('var(--ink) 5%')
  && !tail.includes('#fff 55%,transparent),transparent 65%'));
check('面板白渐变≤10%+高光28%', tail.includes('#fff 10%')
  && tail.includes('--glass-hi:color-mix(in srgb,#fff 28%'));
check('投影缩小无白雾边', tail.includes('0 4px 18px rgba(16,16,19,.06)'));
check('分割条不可见(hover也不显)', tail.includes('.resize-h:hover,.resize-h.drag{background:transparent!important}')
  && tail.includes('#panelResizer i{display:none}'));

const compDir = `${ROOT}/app/src/components`;
const tsx = readdirSync(compDir).filter((f) => f.endsWith('.tsx'))
  .map((f) => read(`app/src/components/${f}`)).join('\n') + read('app/src/App.tsx');
check('无原生 select 残留', !tsx.includes('<select'));
check('McSelect 全面接入(≥12处)', (tsx.match(/<McSelect/g) || []).length >= 12);
const mc = read('app/src/components/McSelect.tsx');
check('自绘菜单 fixed+portal 不被裁', mc.includes('createPortal')
  && glass.includes('.mc-select-menu{position:fixed'));
check('选中黑底白字+对勾', glass.includes('.mc-opt.sel{background:var(--ink);color:var(--on-accent)')
  && mc.includes('M20 6 9 17l-5-5'));
check('键盘上下/Enter/Esc', mc.includes("e.key === 'ArrowDown'")
  && mc.includes("e.key === 'Enter'") && mc.includes("e.key === 'Escape'"));
check('靠底向上展开', mc.includes('window.innerHeight - r.top + 6'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
