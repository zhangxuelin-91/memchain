// 0.4.45 气泡水珠统一液态玻璃（Avery 截图 image-9f1a5b73：
// 光效难看、液态要统一气泡水珠、假）。全部组件同一水珠
// 光学：穹顶椭圆高光+底部聚光+四边 rim+低 alpha 透环境极光；
// 内容层不再实底灰板，团队行纵向穹顶跨列连续。
import { readFileSync } from 'node:fs';
const glass = readFileSync(new URL('../app/src/styles/glass.css', import.meta.url), 'utf8');
const panels = readFileSync(new URL('../app/src/styles/panels.css', import.meta.url), 'utf8');
let pass=0,fail=0; const ok=(n,c)=>{c?pass++:(fail++,console.log('FAIL',n))};
ok('穹顶高光暗色', glass.includes('ellipse 72% 58% at 50% -20%,rgba(255,255,255,.30)'));
ok('穹顶高光浅色', glass.includes('ellipse 72% 58% at 50% -20%,rgba(255,255,255,.52)'));
ok('底部聚光', glass.includes('ellipse 58% 42% at 50% 120%,rgba(140,190,255,.20)'));
ok('四边rim', glass.includes('inset 1px 0 0 rgba(255,255,255,.16)') && glass.includes('inset 0 -1px 0 rgba(170,210,255,.34)'));
ok('内容层不再实底', !glass.includes('background-color:color-mix(in srgb,#2c2c2e 72%,transparent)'));
ok('内容层水珠backdrop', glass.includes('.team-info-summary div') && glass.includes('blur(14px) saturate(1.7)'));
ok('团队行纵向穹顶', glass.includes('.team-info-table td{') && glass.includes('rgba(140,190,255,.13)'));
ok('deco选中水珠', glass.includes('.team-deco button.on{'));
ok('环境极光暗色', glass.includes('rgba(70,130,210,.34)') && glass.includes('rgba(45,170,160,.24)'));
ok('无红色光影', !glass.includes('232,127,109'));
ok('汇总卡圆角22', panels.includes('.team-info-summary div{border:1px solid var(--line);border-radius:22px'));
ok('空位无竖缝阴影', !panels.includes('inset 0 2px 8px'));
console.log(`droplet-glass-0445: ${pass} passed, ${fail} failed`);
process.exit(fail?1:0);
