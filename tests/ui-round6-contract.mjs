// 第6轮界面细节契约（2026-12-27）：Esc 分层/白闪/滚动锚定/
// 光束锚点/层级/选字/报错人话/图标。静态契约（读源码断言），
// 非真机实测——Windows 实机观感仍以 Avery 屏幕为准。
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0; let fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; } else { fail += 1; console.error('FAIL', name); }
};
const app = read('app/src/App.tsx');
const ui = read('app/src/lib/ui.ts');
const chat = read('app/src/components/ChatView.tsx');
const team = read('app/src/components/TeamPanel.tsx');
const glass = read('app/src/styles/glass.css');
const panels = read('app/src/styles/panels.css');
const gaps = read('app/src/styles/gaps.css');
const index = read('app/index.html');
const loading = read('frontend/loading.html');
const main = read('app/src/main.tsx');

// 白闪：预绘制主题（默认黑）+ 启动页暗色 + 崩溃页昼夜
ok('index 预绘制读 memchain-theme', index.includes("localStorage.getItem('memchain-theme')")
  && index.includes("style.background=t==='dark'?'#2e2e2e'"));
ok('loading 暗色启动页', loading.includes('html[data-theme="dark"] body{background:#2e2e2e'));
ok('崩溃页用主题变量非写死白底', main.includes("background: 'var(--bg, #2e2e2e)'")
  && !main.includes("color: '#111'"));
ok('崩溃报错可选复制', main.includes("userSelect: 'text'"));

// Esc 分层：capture 真拦截 + 团队一条链 + 各小菜单 capture
ok('useEscape capture stopImmediate', ui.includes('e.stopImmediatePropagation()'));
ok('团队 Esc 一条链最上层优先', team.includes('一次 Esc 只关最上层')
  && (team.match(/useEscape\(/g) || []).length <= 3);
ok('插件添加菜单 Esc capture', read('app/src/components/PluginsPanel.tsx')
  .includes("document.addEventListener('keydown', onKey, true)"));
ok('分配菜单 Esc capture', read('app/src/components/Sidebar.tsx')
  .includes('enabled: !!assignMenu, capture: true'));
ok('预览 Esc capture', read('app/src/components/Deliverables.tsx')
  .includes('只关预览，不连带'));
ok('McSelect Esc 只关下拉', read('app/src/components/McSelect.tsx')
  .includes('e.stopImmediatePropagation()'));
ok('设置层对下拉让行', read('app/src/components/SettingsModal.tsx')
  .includes("querySelector('.mc-select-menu')"));
ok('抽屉 Esc 不重复挂监听', app.includes('Esc 关抽屉由下方 useEscape 链统一管'));

// 滚动：显示更早锚定 + 切会话重置
ok('显示更早锚定 scrollHeight 差', chat.includes('prependAnchorRef')
  && chat.includes('el.scrollTop += el.scrollHeight - prependAnchorRef.current'));
ok('切会话重置窗口贴底', chat.includes('切会话重置渲染窗口并贴底')
  && chat.includes('setShowCount(120)'));

// 光束：容器锚点齐 + 新容器进 RO + 昼夜双色仍在
ok('光束容器含 team-add-tabs/team-deco',
  glass.includes('#sideTabs,.team-drawer-tabs,.team-add-tabs,.team-deco{position:relative;overflow:visible}'));
ok('新导航容器进 ResizeObserver', app.includes('ro?.observe(box)'));
ok('光束昼暖夜白', glass.includes('html:not([data-theme="dark"]) .nav-beam')
  && glass.includes('html[data-theme="dark"] .nav-beam'));
ok('小屏 deco relative 锚光束', panels.includes('.team-deco{position:relative!important;'));

// 层级：McSelect 350（压设置300/低于确认400）、deco 34（低于抽屉遮罩35）
ok('McSelect 菜单 z350', glass.includes('.mc-select-menu{z-index:350}'));
ok('team-deco z34', panels.includes('z-index:34!important;width:64px'));
ok('toast 选字不误关', app.includes('正在选字复制报错时点击不误关'));

// 选字复制：内容区可选
for (const sel of ['.deliver-viewer .pv-archive', '.installer-notes',
  '.team-info-table', '.node-detail']) {
  ok(`可选区 ${sel}`, gaps.includes(sel));
}

// 死按钮/图标：团队 deco 无字形图标、黑白线性 SVG + aria
ok('团队 deco 无 ⚙◈◎↻☆ 字形', !/[⚙◈◎↻☆]/.test(team));
ok('团队 deco 用 IconGear 等', team.includes('{IconGear}') && team.includes('{IconTable}'));

// 报错人话：裸 e.message 清零（main 的 getDerivedStateFromError 除外）
for (const f of ['app/src/App.tsx', 'app/src/components/ChainConsole.tsx',
  'app/src/components/ChatView.tsx', 'app/src/components/Composer.tsx',
  'app/src/components/TopSearch.tsx', 'app/src/components/VoiceSettings.tsx',
  'app/src/components/InstallerUpdateDialog.tsx']) {
  ok(`${f} 报错走 errText`, !read(f).includes('e instanceof Error ? e.message : String(e)'));
}
// 无原生 alert/confirm/prompt
const allTsx = ['app/src/App.tsx', 'app/src/components/TeamPanel.tsx',
  'app/src/components/ChatView.tsx', 'app/src/components/Composer.tsx']
  .map(read).join('\n');
ok('无原生 alert/confirm/prompt', !/\b(alert|confirm|prompt)\s*\(/.test(
  allTsx.replace(/showAlert|confirm[A-Z]\w*/g, '')));

console.log(`ui-round6-contract: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
