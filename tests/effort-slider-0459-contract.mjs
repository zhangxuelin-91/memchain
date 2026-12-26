// 0.4.59 Avery 截图 image-8bf87011 + image-e64acd3d：
// ①右栏 SLC 卡中间文字溢出（字体缩小/换短字）；②界面蓝色
// 底纹去除（环境蓝紫晕+浅色冰蓝 token 中性化，选中蓝 tint/
// 蓝气泡/光束保留）；③吸附光换白色；④推理等级改科幻
// 进度条滑杆（轨道+填充+刻度+水珠滑块，拖/点/方向键）。
import { readFileSync } from 'node:fs';
const glass = readFileSync(new URL('../app/src/styles/glass.css', import.meta.url), 'utf8');
const tokens = readFileSync(new URL('../app/src/styles/tokens.css', import.meta.url), 'utf8');
const composerCss = readFileSync(new URL('../app/src/styles/composer.css', import.meta.url), 'utf8');
const composer = readFileSync(new URL('../app/src/components/Composer.tsx', import.meta.url), 'utf8');
const right = readFileSync(new URL('../app/src/components/RightPanel.tsx', import.meta.url), 'utf8');
const app = readFileSync(new URL('../app/src/App.tsx', import.meta.url), 'utf8');
let pass = 0, fail = 0;
const t = (name, ok) => { ok ? pass++ : fail++; console.log((ok ? '✓' : '✗') + ' ' + name); };
// ① SLC 卡不溢出：中列加宽+小字+短标签+钳制
t('stats 中列加宽', glass.includes('grid-template-columns:minmax(0,.8fr) minmax(0,1.45fr) minmax(0,1.1fr)'));
t('layers 字号缩小', glass.includes('.stat.stat-layers b{font-size:11.5px;letter-spacing:0}'));
t('stat b 钳制不溢出', glass.includes('.stat b{max-width:100%;white-space:nowrap;overflow:hidden'));
t('占用标签缩短', right.includes('<span>占用 / 1M 预算</span>') && !right.includes('SLC 占用 / 1M 预算'));
// ② 蓝底纹去除，选中蓝 tint 保留
t('body 环境晕中性', !glass.includes('rgba(168,196,255') && !glass.includes('rgba(86,126,196')
  && glass.includes('linear-gradient(180deg,#eeeeee,#e3e3e3)')
  && glass.includes('linear-gradient(180deg,#2b2b2b,#1c1c1c'));
t('控制台底无蓝晕', !glass.includes('radial-gradient(820px 560px at 14% -14%,rgba(10,132,255'));
t('浅色 token 中性灰', tokens.includes('--bg:#e9e9e9') && !tokens.includes('#e8edf4'));
t('选中蓝 tint 本体保留', glass.includes('background-color:rgba(10,132,255,.16)!important')
  && glass.includes('background-color:rgba(10,132,255,.22)!important'));
// ③ 吸附光白色（浅/暗 hover、开关、搜索）
t('hover 昼色冰蓝光（0.4.64）', glass.includes('rgba(160,205,255,.55),rgba(160,205,255,.20)'));
t('hover 白光暗色', glass.includes('rgba(255,255,255,.50),rgba(255,255,255,.16)')
  && glass.includes('border-color:rgba(255,255,255,.58)!important'));
t('开关 hover 白光', glass.includes('.switch:hover,.dsh-switch:hover{border-color:rgba(255,255,255,.75)!important'));
t('搜索当前项白光', glass.includes('rgba(255,255,255,.42),transparent 72%)!important'));
t('hover 蓝光已清', !glass.includes('rgba(150,198,255') && !glass.includes('rgba(125,190,255'));
// ④ 推理滑杆
t('滑杆 role/aria', composer.includes('className="effort-slider" role="slider"')
  && composer.includes('aria-valuenow={effortIdx}'));
t('滑杆拖动+方向键', composer.includes('setPointerCapture') && composer.includes("ev.key === 'ArrowRight'"));
t('档位标签保留默认', composer.includes("e.id === 'medium' ? ' · 默认' : ''")
  && composer.includes('effort-labels'));
t('填充刻度滑块样式', composerCss.includes('.effort-fill') && composerCss.includes('.effort-tick')
  && composerCss.includes('.effort-thumb'));
t('滑杆昼色冰蓝填充（0.4.64）', composerCss.includes('linear-gradient(90deg,#8fc2ff,#2f7bff)'));
t('滑杆进吸附名单', app.includes('.effort-slider,') && glass.includes('.effort-slider:hover'));
t('SLC长条柔模糊降透', glass.includes('.ctxbar{background-color:rgba(248,248,248,.30)!important')
  && glass.includes('html[data-theme="dark"] .ctxbar{background-color:rgba(34,34,34,.28)!important'));
t('stream mask不抹除下层', glass.includes('rgba(0,0,0,.45) 0,#000 104px'));
t('审批允许不白字压白面', readFileSync(new URL('../app/src/styles/composer.css', import.meta.url), 'utf8')
  .includes('.appr-btns .allow{background:linear-gradient(180deg,rgba(94,162,255,.88),rgba(10,132,255,.82))!important'));
t('页头背景模糊不回退', glass.includes('background-color:rgba(48,48,48,.42)!important'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
