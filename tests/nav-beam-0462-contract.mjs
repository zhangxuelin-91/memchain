// 0.4.62 导航手电筒光束契约（Avery 参考图 33854_0_swbe）：
// 选中项顶部亮条+梯形光锥、切换滑动、昼夜、不裁剪、不挡点击
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0; let fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; } else { fail += 1; console.error('FAIL', name); }
};
const app = read('app/src/App.tsx');
const glass = read('app/src/styles/glass.css');
const consoleCss = read('app/src/styles/console.css');

// JS 定位层：容器名单全覆盖
for (const nav of ['.rail-bar', '#rightTabs', '.team-tabs', '.plug-tabs',
  '.plug-nav', '#setNav', '#sideTabs', '.team-drawer-tabs']) {
  ok(`导航容器 ${nav}`, app.includes(nav) && glass.includes(nav));
}
ok('光束层创建与 aria-hidden', app.includes("'nav-beam beam-left'")
  && app.includes("setAttribute('aria-hidden', 'true')"));
// 批次2 C路对位修正：横排顶边在项顶上方12px、竖排右伸12px，亮条落在项外
ok('选中项量测定位', app.includes('sel.offsetLeft')
  && app.includes('sel.offsetTop - (left ? 0 : 12)')
  && app.includes('sel.offsetWidth + (left ? 12 : 0)')
  && app.includes("box.id === 'setNav'"));
ok('无选中淡出', app.includes("beam.style.opacity = '0'"));
ok('MutationObserver 跟随 class', app.includes('MutationObserver')
  && app.includes("attributeFilter: ['class', 'hidden']"));
ok('resize 重定位', app.includes("addEventListener('resize', queue)"));
ok('卸载清理光束层', app.includes("querySelectorAll('.nav-beam')"));

// CSS 光锥本体
ok('光束层绝对定位不挡点击', /\.nav-beam\{position:absolute[^}]*pointer-events:none/.test(glass));
ok('梯形 clip-path 光锥', glass.includes('clip-path:polygon(33% 6px,67% 6px,94% 100%,6% 100%)'));
ok('顶部亮条辉光', glass.includes('.nav-beam::before')
  && glass.includes('0 0 8px 2px rgba(255,255,255,.55)'));
ok('口部聚光', glass.includes('.nav-beam::after'));
ok('滑动弹簧曲线', glass.includes('transition:transform .45s cubic-bezier(.22,1.4,.36,1)'));
ok('暗色光锥加强', glass.includes('html[data-theme="dark"] .nav-beam'));
ok('浅色光锥防洗字', glass.includes('html:not([data-theme="dark"]) .nav-beam'));
ok('未选中灰色', glass.includes('.rail-bar .rail-btn:not(.active)')
  && glass.includes('#rightTabs button:not(.sel)'));
ok('容器 overflow visible 不裁光束',
  glass.includes('#sideTabs,.team-drawer-tabs,.team-add-tabs,.team-deco{position:relative;overflow:visible}'));
ok('rightTabs 原 overflow hidden 已改', !glass.includes('#rightTabs{position:relative;overflow:hidden'));
ok('plug-nav 顶部留光束位', glass.includes('gap:10px;margin:8px 0 18px'));
ok('sideTabs 玻璃药丸槽留光束位', consoleCss.includes('margin:12px 14px 6px;padding:4px;border-radius:16px;'));
ok('reduced-motion 关滑动', glass.includes('@media (prefers-reduced-motion:reduce){\n  .nav-beam{transition:opacity .01s linear}}'));
ok('选中蓝 tint 本体保留', glass.includes('.tabs button.sel,#rightTabs button.sel,.team-tabs button.on'));

// 版本四处+根一致（耐久口径：以 app/package.json 当前版本为准）
const ver = JSON.parse(read('app/package.json')).version;
for (const [name, p] of [['根 package', 'package.json'],
  ['app package', 'app/package.json'], ['Cargo', 'src-tauri/Cargo.toml'],
  ['tauri.conf', 'src-tauri/tauri.conf.json'],
  ['sidecar', 'sidecar/server.mjs']]) {
  ok(`版本 ${ver} ${name}`, read(p).includes(ver));
}
console.log(`nav-beam-0462: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
