// 0.4.57 全界面审计：容器透明/嵌套薄 tint/吸附漏网/选中残留
import { readFileSync } from 'node:fs';
const glass = readFileSync(new URL('../app/src/styles/glass.css', import.meta.url), 'utf8');
const app = readFileSync(new URL('../app/src/App.tsx', import.meta.url), 'utf8');
const comp = readFileSync(new URL('../app/src/styles/components.css', import.meta.url), 'utf8');
let pass = 0, fail = 0;
const t = (name, ok) => { ok ? pass++ : fail++; console.log((ok ? '✓' : '✗') + ' ' + name); };
// 容器透明（分区容器不吃内层 blur；0.4.58 Avery「背景模糊没了」
// 后 header/rail/left/plug-head/team-head 移出透明名单恢复弱玻璃面）
t('分区容器透明且页头/栏不在透明名单',
  /:is\(#right,\.plug-page-wrap,\.team-page-wrap,\.plug-sec,\.team-sec,/.test(glass)
  && !/:is\(#right,[^)]*header,\.rail-bar,\.left-panel,\.plug-head,\.team-page-head,/.test(glass));
// 嵌套薄 tint：玻璃容器内叶子无 backdrop
for (const sel of ['.composer .box .chip-btn', '.deliver-strip .deliver-card',
  '.ask-card .ask-opt', '.msg .body .ask-card', '.team-drawer .team-drawer-row',
  '.modal .field input', '.modal .domain-card', '#graphBar .gt', '.turn-panel .turn-item'])
  t('嵌套薄tint ' + sel, glass.includes(sel));
// 内容漏网补齐
for (const sel of ['.add-card', '.invite-code', '.v39-row', '.team-drawer-tabs button',
  '.tabs button', '#rightTabs button', '.model-btn', '.plug-add'])
  t('内容玻璃 ' + sel, glass.includes(sel));
// 选中残留统一蓝 tint
for (const sel of ['.domain-card.on', '.team-drawer-tabs button.on', '#sideTabs button.on',
  '.mem-msg.on', '.slash button.sel', '.turn-item.active'])
  t('选中统一 ' + sel, glass.includes(sel));
// 吸附漏网 JS+CSS 对齐
for (const sel of ['.domain-card', '.team-drawer-row', '.model-btn',
  '.team-god-sesslist button', '.slash button', '.rail-btn', '.goalplan-head'])
  t('吸附对齐 ' + sel, app.includes(sel) && glass.includes(sel + ':hover'));
// toast 文字可读 + 主按钮蓝玻璃
t('toast color ink', glass.includes('.toast{color:var(--ink)!important'));
t('primary 蓝玻璃', comp.includes('.btn.primary{background:linear-gradient(180deg,rgba(94,162,255'));
t('rail hover 走磁吸变量', glass.includes('.rail-btn:hover{transform:translate(var(--mag-x'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
