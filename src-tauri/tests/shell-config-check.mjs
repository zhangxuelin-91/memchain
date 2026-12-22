// 忆链 MemChain 壳配置校验（本机无 Windows/GTK 时的静态验证层）
// 运行：node src-tauri/tests/shell-config-check.mjs
// 覆盖：窗口圆点/八向缩放/拖拽的 capability 授权完整性、远程源、
//       tauri.conf 窗口属性、单实例/托盘/看门狗/残留清理的壳代码不变量、
//       NSIS hooks。真机行为（圆点点击、缩放手感、托盘、安装覆盖）
//       仍须 Windows/CI 验证，本脚本不冒充真机结论。
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const shellDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const root = join(shellDir, '..');
const read = (p) => readFileSync(p, 'utf8');
const conf = JSON.parse(read(join(shellDir, 'tauri.conf.json')));
const cap = JSON.parse(read(join(shellDir, 'capabilities/default.json')));
const main = read(join(shellDir, 'src/main.rs'));
const hooks = read(join(shellDir, 'windows/hooks.nsh'));
const indexHtml = read(join(root, 'frontend/index.html'));
const loadingHtml = read(join(root, 'frontend/loading.html'));

let pass = 0, fail = 0;
const check = (name, cond) => {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('FAIL  ' + name); }
};

// ---------- 窗口配置：无边框 + 圆点/缩放所需能力显式开启 ----------
const win = conf.app.windows.find((w) => w.label === 'main');
check('主窗口 label=main 存在', !!win);
check('decorations=false（自绘黄绿红圆点）', win.decorations === false);
for (const k of ['resizable', 'maximizable', 'minimizable', 'closable', 'focus', 'center', 'shadow'])
  check(`窗口 ${k}=true`, win[k] === true);
check('启动页 url=loading.html', win.url === 'loading.html');
check('minWidth/minHeight 已设', win.minWidth >= 800 && win.minHeight >= 500);
check('withGlobalTauri=true（前端 __TAURI__）', conf.app.withGlobalTauri === true);
check('frontendDist 指向 ../frontend', conf.build.frontendDist === '../frontend');

// ---------- 资源完整性：打包清单与源文件对应 ----------
const res = conf.bundle.resources;
for (const key of ['../frontend/index.html', '../frontend/loading.html', '../sidecar/server.mjs', '../sidecar/package.json'])
  check(`资源源文件存在 ${key}`, existsSync(join(shellDir, key)));
check('资源含内置 node.exe', res['node/node.exe'] === 'node/node.exe');
check('资源含 Rust 核心 exe', Object.values(res).includes('core/memchain-core.exe'));
check('NSIS hooks 路径存在', existsSync(join(shellDir, conf.bundle.windows.nsis.installerHooks)));

// ---------- capabilities：远程源 + 授权完整性 ----------
check('capability 只作用于 main 窗口', JSON.stringify(cap.windows) === '["main"]');
check('远程源精确为 http://127.0.0.1:17890/*',
  JSON.stringify(cap.remote?.urls) === '["http://127.0.0.1:17890/*"]');
const perms = new Set(cap.permissions);
for (const p of [
  'core:default',
  'core:window:allow-close',               // 红：关闭
  'core:window:allow-minimize',            // 黄：最小化
  'core:window:allow-toggle-maximize',     // 绿：最大化/还原
  'core:window:allow-start-dragging',      // 顶栏拖拽
  'core:window:allow-start-resize-dragging', // 八向缩放
])
  check(`权限 ${p}`, perms.has(p));
// 顶栏双击前端自有 toggle_maximize 与拖拽脚本 internal_toggle_maximize
// 双放行会互相抵消，壳侧必须 deny 后者（deny 优先于 core:default 的 allow）
check('deny-internal-toggle-maximize（防双击双重 toggle）',
  perms.has('core:window:deny-internal-toggle-maximize'));
check('无过宽权限（allow-all/default 之外无通配）',
  ![...perms].some((p) => /allow-all|:all$|\*/.test(p)));

// 前端实际 invoke 的窗口命令必须全部有对应权限
const cmdToPerm = {
  close: 'core:window:allow-close',
  minimize: 'core:window:allow-minimize',
  toggle_maximize: 'core:window:allow-toggle-maximize',
  start_resize_dragging: 'core:window:allow-start-resize-dragging',
  start_dragging: 'core:window:allow-start-dragging',
};
const usedCmds = new Set();
for (const html of [indexHtml, loadingHtml]) {
  for (const m of html.matchAll(/plugin:window\|([a-z_]+)/g)) usedCmds.add(m[1]);
  for (const m of html.matchAll(/data-win="([a-z_]+)"/g)) usedCmds.add(m[1]);
  if (/data-tauri-drag-region/.test(html)) usedCmds.add('start_dragging');
}
check('前端确有窗口命令调用（扫描非空）', usedCmds.size >= 4);
for (const cmd of usedCmds)
  check(`前端命令 ${cmd} 有权限 ${cmdToPerm[cmd] ?? '(未映射!)'}`, !!cmdToPerm[cmd] && perms.has(cmdToPerm[cmd]));

// 圆点顺序与动作：黄最小化、绿最大化、红关闭（启动页与主界面一致）
for (const [name, html] of [['loading', loadingHtml], ['index', indexHtml]]) {
  const dots = [...html.matchAll(/mc-dot (yellow|green|red)/g)].map((m) => m[1]);
  check(`${name} 圆点顺序黄绿红`, JSON.stringify(dots.slice(0, 3)) === '["yellow","green","red"]');
}
// 八向缩放方向齐全且为 Tauri ResizeDirection 枚举名
for (const d of ['North', 'South', 'West', 'East', 'NorthWest', 'NorthEast', 'SouthWest', 'SouthEast'])
  check(`缩放方向 ${d}`, indexHtml.includes(`'${d}'`));

// ---------- 壳代码不变量 ----------
check('单实例插件最先注册', main.indexOf('tauri_plugin_single_instance::init') > -1 &&
  main.indexOf('tauri_plugin_single_instance::init') < main.indexOf('.manage('));
check('show_main_window 先 unminimize', /fn show_main_window[\s\S]*?unminimize\(\)[\s\S]*?show\(\)[\s\S]*?set_focus\(\)/.test(main));
check('托盘左键/双击恢复窗口', main.includes('TrayIconEvent::Click') && main.includes('TrayIconEvent::DoubleClick'));
check('托盘创建失败只降级不拖垮启动', main.includes('系统托盘创建失败（不影响主窗口）'));
check('关窗与 Destroyed 都杀 sidecar', main.includes('WindowEvent::Destroyed'));
check('kill 进程树（taskkill /T）', main.includes('"/T"'));
check('残留清理只杀自报 memchain 的 pid', main.includes('stale_sidecar_pid') && main.includes('"\\"app\\":\\"memchain\\""'));
check('health 校验实例令牌', main.includes('health_matches') && main.includes('instance_token()'));
check('看门狗失败上限为 3 且子进程退出立即拉起',
  main.includes('WATCHDOG_FAIL_LIMIT: u32 = 3') && main.includes('watchdog_should_restart'));
check('监管/看门狗全程查 shutting_down（关窗后不复活）',
  (main.match(/shutting_down\(\)/g) || []).length >= 8);
check('启动页状态加载完成重发（on_page_load）',
  main.includes('on_page_load') && main.includes('LAST_STATUS'));
check('retry_start 来源校验', main.includes('retry_allowed_url'));
check('窗口适配小屏工作区', main.includes('clamp_window_size') && main.includes('work_area'));
check('端口常量 17890 与 capability 一致', main.includes('const PORT: u16 = 17890'));
check('启动日志轮转', main.includes('rotate_log'));

// ---------- NSIS hooks ----------
check('安装前 hook', hooks.includes('NSIS_HOOK_PREINSTALL'));
check('卸载前 hook', hooks.includes('NSIS_HOOK_PREUNINSTALL'));
check('只杀 $INSTDIR\\ 下进程（尾随分隔符防同前缀误杀）',
  hooks.includes("'$INSTDIR\\' + [char]92") || hooks.includes("'$INSTDIR' + [char]92"));
check('杀后轮询等待退出', hooks.includes('Start-Sleep'));

console.log(`\n壳配置校验：${pass} 通过，${fail} 失败`);
process.exit(fail ? 1 : 0);
