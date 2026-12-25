// 0.4.34 PS 图层面板式拖拽契约：无大投放区、插入线+浮起行、
// 右拖成子/左拖升一级/Esc 取消/自动滚动/点击不误触。
import { readFileSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  cond ? pass++ : fail++;
};
const sb = read('app/src/components/Sidebar.tsx');
const css = read('app/src/styles/sidebar.css');
ok('无底部投放区文案/类', !sb.includes('sess-drop-zone')
  && !sb.includes('拖到这里') && !css.includes('.sess-drop'));
ok('指针拖拽非HTML5 draggable', sb.includes('onPointerDown')
  && !sb.includes('draggable\n') && sb.includes('data-sess-id'));
ok('插入线带缩进层级', sb.includes('sess-insert-line')
  && sb.includes('indentOf(drag.lineDepth)'));
ok('浮起行 Portal 跟随', sb.includes('sess-drag-ghost')
  && sb.includes('createPortal') && sb.includes('drag.x + 14'));
ok('右拖成子左拖升一级', sb.includes("dx > 30 ? 'child'")
  && sb.includes("dx < -30 ? 'promote'")
  && sb.includes("'成为子对话'") && sb.includes("'升为顶层'"));
ok('Esc取消+贴边自动滚动', sb.includes("ev.key === 'Escape'")
  && sb.includes('sc.scrollTop -= 10'));
ok('拖后不误触点击', sb.includes('suppressClickRef'));
ok('同级规则仍走checkMove', sb.includes('checkMove(all, dragId'));
ok('插入线样式两端圆点', css.includes('.sess-insert-line::before')
  && css.includes('.sess-insert-line.invalid'));
console.log(`${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
