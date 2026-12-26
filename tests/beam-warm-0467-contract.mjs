// 0.4.67 契约：白天手电筒光束暖阳金对比色
// Avery 2026-12-26 09:05 截图 image-4473a6e3：昼色冰蓝光锥照在
// 选中蓝面上同色糊成一片，要有对比、有光影感的颜色。
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0; let fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; } else { fail += 1; console.error('FAIL', name); }
};
const glass = read('app/src/styles/glass.css');
const consoleCss = read('app/src/styles/console.css');
// 昼色横排光锥：暖白芯 + 琥珀边 + 纵向羽化
ok('昼光锥暖白芯', glass.includes('rgba(255,240,205,.52) 50%'));
ok('昼光锥琥珀边', glass.includes('rgba(255,170,60,.16) 22%'));
ok('昼光锥口部暖金', glass.includes('rgba(255,186,84,.50) 0%'));
ok('昼光锥向下羽化', glass.includes('rgba(255,226,170,.10) 70%'));
// 昼色亮条金芯 + 琥珀辉光
ok('昼亮条金芯', glass.includes('background:linear-gradient(90deg,#ffd98a,#ff9f2e,#ffd98a)'));
ok('昼亮条琥珀辉光', glass.includes('box-shadow:0 0 10px 3px rgba(255,159,46,.50)'));
// 昼色聚光团暖金
ok('昼聚光团暖金', glass.includes('rgba(255,214,140,.60),transparent 72%'));
// 左侧 deco 横光昼色同步暖金
ok('左光束昼暖金锥', glass.includes('linear-gradient(270deg,rgba(255,186,84,.50) 0%'));
ok('左光束昼金亮条', glass.includes('background:linear-gradient(180deg,#ffd98a,#ff9f2e,#ffd98a)'));
// 昼光束不再冰蓝同色
ok('昼光束无冰蓝锥', !glass.includes('rgba(94,162,255,.42)'));
ok('昼亮条无冰蓝芯', !glass.includes('linear-gradient(90deg,#7db4ff,#2f7bff,#7db4ff)'));
// 夜色白光保留
ok('夜光锥白光保留', glass.includes('html[data-theme="dark"] .nav-beam{'));
ok('夜亮条白辉光保留', glass.includes('box-shadow:0 0 9px 3px rgba(255,255,255,.65)'));
// 吸附柔光昼色仍冰蓝（指针柔光非光源，与暖光源冷暖协调）
ok('吸附昼冰蓝保留', glass.includes('rgba(160,205,255,.55),rgba(160,205,255,.20) 46%'));
// 版本五处统一 0.4.67
for (const p of ['package.json', 'app/package.json', 'src-tauri/Cargo.toml',
  'src-tauri/tauri.conf.json', 'sidecar/server.mjs']) {
  ok(`版本 ${p}`, read(p).includes('0.4.67'));
}

// 控制台右侧 deco 与主页右栏同风格（0.4.67 追加）
ok('控制台页签玻璃药丸槽', consoleCss.includes('#graphSide #sideTabs{display:flex;gap:4px;flex:none;'));
ok('控制台页签高斯面', consoleCss.includes('margin:12px 14px 6px;padding:4px;border-radius:16px;'));
ok('控制台未选中页签透明', consoleCss.includes('#graphSide #sideTabs button:not(.on){'));
ok('控制台页签无下划线', !consoleCss.includes('#sideTabs button.on{color:var(--ink);border-bottom-color'));
ok('详情卡无边框', consoleCss.includes('.detail-card{border:none;border-radius:18px;'));
ok('记错卡无边框', consoleCss.includes('.mk-item{border:none;border-radius:16px;'));
ok('语义框钉底保留', glass.includes('.side-page-detail .graph-composer{position:static;flex:none;z-index:8}'));
console.log(`beam-warm-0467: ${pass}/${pass + fail}`);
if (fail) process.exit(1);
