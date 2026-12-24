// 0.3.63 契约：轨迹卡片去重复标题/图标对齐 + 更新弹窗进度条
// 静默安装自动重启 + 左栏去掉搜索会话框/归档按钮。
import { readFileSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); ok ? pass++ : fail++; };
const panes = read('app/src/components/RightPanes.tsx');
const gaps = read('app/src/styles/gaps.css');
const sidebar = read('app/src/components/Sidebar.tsx');
const app = read('app/src/App.tsx');
const dlg = read('app/src/components/InstallerUpdateDialog.tsx');
const api = read('app/src/lib/api.ts');
const comp = read('app/src/styles/components.css');
const exec = read('crates/memchain-update/src/exec.rs');
const routes = read('memchain-core/src/routes.rs');

check('轨迹标题清洗去关键节点空首行', panes.includes('cleanTrajTitle')
  && panes.includes('关键节点|突破节点'));
check('轨迹主文案不再拼关键节点前缀', !panes.includes('title: `关键节点 · ${n.kind}`')
  && panes.includes('title: cleanTrajTitle(n.title), sub: n.kind'));
check('轨迹图标居中不重叠', gaps.includes('.traj-ic svg{display:block;width:15px')
  && gaps.includes('align-items:center;justify-content:center'));
check('轨迹徽标时间右列', panes.includes('traj-side') && gaps.includes('.traj-side{'));
check('轨迹介绍一行', panes.includes('只记关键点，废话已过滤'));
check('左栏无搜索会话框', !sidebar.includes('placeholder="搜索会话'));
check('左栏无归档按钮', !sidebar.includes('>归档</button>')
  && !sidebar.includes('showArchived'));
check('已归档旧对话仍列出', sidebar.includes('const pool = sessions;'));
check('右键/批量归档入口去掉', !app.includes('归档会话') && !app.includes('批量归档')
  && !app.includes('toggleArchive'));
check('更新弹窗进度条', dlg.includes('update-bar-fill')
  && dlg.includes('role="progressbar"') && comp.includes('.update-bar{'));
check('更新弹窗轮询真进度', dlg.includes('api.updateStatus()')
  && dlg.includes('installerProgress') && api.includes('InstallerProgress'));
check('旧core无进度走不确定条', dlg.includes('indeterminate')
  && comp.includes('@keyframes update-slide'));
check('静默安装自动重启文案', dlg.includes('装完自动重新打开')
  && dlg.includes('不用卸载、不用点向导'));
check('core下载逐块报进度', exec.includes('fetch_capped_progress')
  && exec.includes('content_length'));
check('core静默覆盖安装/S /UPDATE /R', exec.includes('["/S", "/UPDATE", "/R"]')
  && exec.includes('c.args(nsis_update_args())')
  && exec.includes('launch_installer_silent'));
check('自动重启助手等安装进程', exec.includes('relaunch_script_named')
  && exec.includes('Get-Process -Id'));
check('进度跨进程落文件', routes.includes('write_installer_progress')
  && routes.includes('installerProgress'));
check('热更新进度+自动重启', app.includes('正在下载并应用更新')
  && app.includes('window.location.reload()'));
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
