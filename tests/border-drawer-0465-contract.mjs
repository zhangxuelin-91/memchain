// 0.4.65 契约：去除多余边框 + 添加队员抽屉避窗口圆点
// Avery 2026-12-26 08:55 两图：推理等级盒边框、抽屉右上刷新/
// 关闭与黄绿红圆点重叠、搜索框粗黑边、抽屉灰蒙。
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0; let fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; } else { fail += 1; console.error('FAIL', name); }
};
const glass = read('app/src/styles/glass.css');
const panels = read('app/src/styles/panels.css');
const composer = read('app/src/styles/composer.css');
const components = read('app/src/styles/components.css');
const consoleCss = read('app/src/styles/console.css');
const settings = read('app/src/styles/settings.css');
const sidebar = read('app/src/styles/sidebar.css');

// 图1 推理等级盒无边框、融入模型浮层
ok('effort-wrap 无边框透明底',
  composer.includes('.effort-wrap{margin:2px 2px 4px;padding:8px 12px 4px;border:none;background:transparent}'));
// 玻璃名单硬边框清零（浮层/内容/嵌套/弱玻璃）
ok('glass 无 .10 硬边框', !glass.includes('border:1px solid rgba(20,25,34,.10)'));
ok('glass 无 .12 硬边框', !glass.includes('border:1px solid rgba(255,255,255,.12)'));
// 输入/搜索 focus 不再粗黑边，改柔光环
ok('team-input focus 柔光环',
  components.includes('.team-input:focus{box-shadow:0 0 0 3px rgba(47,123,255,.26)}'));
ok('无输入 focus 黑边',
  !components.includes(':focus{border-color:var(--ink)}'));
ok('composer focus-within 柔光环',
  composer.includes('.composer .box:focus-within{box-shadow:0 0 0 3px'));
// 图2 抽屉避圆点 + 标题不挤 + 灰蒙减轻
ok('抽屉 Tauri 顶部圆点安全区',
  panels.includes('body.mc-tauri .team-drawer{padding-top:52px}'));
ok('抽屉按钮靠右', panels.includes('.team-drawer-head .chip-btn:first-of-type{margin-left:auto}'));
ok('抽屉副标题整行', panels.includes('.team-drawer-head span{flex:1 1 100%;order:3'));
ok('抽屉无左边框', panels.includes('box-sizing:border-box;border-left:none;'));
ok('遮罩灰蒙减轻', glass.includes('background-color:rgba(10,14,22,.20)!important'));
// 同类右上冲突：控制台操作钮、设置弹窗
ok('控制台操作钮避圆点', consoleCss.includes('body.mc-tauri #graphActions{right:92px}'));
ok('设置弹窗避圆点', settings.includes('body.mc-tauri #setMask{padding-top:48px}'));
// 图3 会话行去边框、选中不靠描边
ok('sessrow 无边框', sidebar.includes('.sessrow{position:relative;border:none;'));
ok('选中蓝描边去除', !glass.includes('border:1px solid rgba(10,132,255,.40)'));
// 图4 菜单行无胶囊盒、行距呼吸
ok('ctxmenu 行无边框放宽', components.includes(
  '.ctxmenu button{display:flex;width:100%;align-items:center;gap:11px;padding:11px 12px;margin:2px 0;border:none;background:transparent;'));
ok('ctxmenu 本体无边框', components.includes('background:var(--panel);border:none;border-radius:16px;box-shadow:var(--shadow);padding:8px;'));
// 五处版本号统一 0.4.65
for (const f of ['app/package.json', 'package.json', 'sidecar/server.mjs',
  'src-tauri/Cargo.toml', 'src-tauri/tauri.conf.json']) {
  ok(`${f} 版本 0.4.65`, read(f).includes('0.4.65'));
}
console.log(`border-drawer-0465: ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
