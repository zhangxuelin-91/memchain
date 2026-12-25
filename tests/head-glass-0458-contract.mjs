// 0.4.58 Avery 截图 image-4dc8a3c6：团队页头背景模糊没了、
// 标题与滚到下面的座位卡叠字。根因 0.4.57 把粘顶页头/顶栏/
// deco 栏并入容器透明名单。口径：五者恢复弱玻璃背景面一层
// 高斯，内层按钮/行/房间码薄 tint 无 backdrop，分区容器仍透明。
import { readFileSync } from 'node:fs';
const glass = readFileSync(new URL('../app/src/styles/glass.css', import.meta.url), 'utf8');
let pass = 0, fail = 0;
const t = (name, ok) => { ok ? pass++ : fail++; console.log((ok ? '✓' : '✗') + ' ' + name); };
// 分区容器仍透明，页头/栏不在透明名单
t('分区容器透明', /:is\(#right,\.plug-page-wrap,\.team-page-wrap,\.plug-sec,\.team-sec,/.test(glass));
t('页头/栏移出透明名单',
  !/:is\(#right,[^)]*header,\.rail-bar,\.left-panel,\.plug-head,\.team-page-head,/.test(glass));
// 弱玻璃背景面仍在（浅/暗两套，含五者）
t('弱玻璃面浅色含五者',
  /header,#right,\.rail-bar,\.left-panel,\.plug-head,\.team-page-head\{\n  background-image:none!important;\n  background-color:rgba\(248,250,252,\.46\)!important;\n  -webkit-backdrop-filter:blur\(20px\) saturate\(1\.95\)/.test(glass));
t('弱玻璃面暗色含五者',
  /html\[data-theme="dark"\] header,html\[data-theme="dark"\] #right,\nhtml\[data-theme="dark"\] \.rail-bar,html\[data-theme="dark"\] \.left-panel,\nhtml\[data-theme="dark"\] \.plug-head,html\[data-theme="dark"\] \.team-page-head\{\n  background-image:none!important;\n  background-color:rgba\(48,48,48,\.42\)!important;\n  -webkit-backdrop-filter:blur\(20px\) saturate\(1\.95\)/.test(glass));
// 粘顶定位保留（页头靠背景面糊下层，不靠取消粘顶躲重叠）
t('页头粘顶保留', glass.includes('.plug-head,.team-page-head{position:sticky;top:0;z-index:6;'));
// 内层薄 tint 无 backdrop（浅/暗）
for (const sel of ['header .icon-btn', '.rail-bar .rail-btn', '.left-panel .sessrow',
  '.left-panel .navrow', '.plug-head .plug-refresh', '.team-page-head .team-room-code']) {
  t('内层薄tint浅 ' + sel, glass.includes(sel + '{') || glass.includes(sel + ','));
  t('内层薄tint暗 ' + sel, glass.includes('html[data-theme="dark"] ' + sel));
}
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
