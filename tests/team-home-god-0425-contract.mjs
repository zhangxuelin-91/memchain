// 0.4.25 团队页：删添加队员按钮加号开列表+刷新 / 主页只组队 /
// 协作信息表格可视 / 上帝视角投屏四窗克隆对话可接管放大组合
import { readFileSync } from 'node:fs';
const team = readFileSync(new URL('../app/src/components/TeamPanel.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('../app/src/styles/panels.css', import.meta.url), 'utf8');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : (fail++, console.log('FAIL', n)); };
ok('无添加队员按钮', !team.includes('team-add-member'));
ok('加号开抽屉', team.includes('aria-label="添加队员"') && team.includes('setAddDrawerOpen(true)'));
ok('抽屉刷新按钮', team.includes("discoverState === 'loading' ? '刷新中…' : '刷新'"));
// 锚点带 && (<> 避开左侧 deco 导航三元表达式的同名字符串
const home = team.slice(team.indexOf("{teamView === 'home' && (<>"), team.indexOf('{teamDrawer && ('));
ok('主页游戏房间席位', home.includes('游戏房间 · 席位') && home.includes('team-home-code') && home.includes('team-room-actions'));
ok('主页无杂项区块', !/分工看板|工作区镜像|拆分主对话分派|team-chat/.test(home) && home.includes('team-home-code') && home.includes('team-ready-btn'));
const info = team.slice(team.indexOf("{teamView === 'info' && (<>"), team.indexOf("{teamView === 'god' && (() =>"));
ok('协作信息表格', info.includes('team-info-table') && info.includes('<th>任务进度</th>'));
ok('协作可视条', info.includes('team-viz-bar') && info.includes('team-info-summary'));
ok('协作信息只留表格', !/分工看板|队伍聊天|团队任务|拆分主对话|我的资料|工作区镜像/.test(info));
ok('杂项进协作抽屉', team.includes('team-drawer wide') && team.includes("setTeamDrawer('chat')"));
const god = team.slice(team.indexOf("{teamView === 'god' && (() =>"), team.indexOf("{teamView === 'home' && (<>"));
ok('四窗2x2一行两个', god.includes("ordered.slice(0, 4)") && css.includes('.team-god-grid.lay-2x2{grid-template-columns:repeat(2'));
ok('克隆对话窗口', god.includes('team-god-sesslist') && god.includes('team-god-msg') && god.includes('team-god-composer'));
ok('接管控制', god.includes('接管控制') && god.includes('takeoverMember(id)'));
ok('放大还原', god.includes("godFocus === id ? '还原' : '放大'"));
ok('随意组合', god.includes('moveWin(id, -1)') && god.includes("'四窗 2×2'") && god.includes('team-god-zoom'));
ok('版本格式', /"version": "\d+\.\d+\.\d+"/.test(readFileSync(new URL('../app/package.json', import.meta.url), 'utf8')));
console.log(`team-home-god-0425 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
