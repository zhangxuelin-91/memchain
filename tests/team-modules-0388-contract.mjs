// 0.3.88 契约：团队协作模块化分区（Avery：太宽难看、不要垂直堆功能）
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0, fail = 0;
const check = (name, ok) => { ok ? pass++ : fail++; console.log(`${ok ? '✓' : '✗'} ${name}`); };
const team = read('app/src/components/TeamPanel.tsx');
const css = read('app/src/styles/glass.css');
const sidebar = read('app/src/components/Sidebar.tsx');
check('席位模块横跨顶部', team.includes('team-mod team-mod-seats')
  && team.indexOf('team-mod-seats') < team.indexOf('team-grid'));
check('双栏模块网格', team.includes('team-grid team-grid-lobby')
  && css.includes('grid-template-columns:minmax(300px,5fr) minmax(340px,7fr)')
  && css.includes('.team-grid-lobby{grid-template-columns:minmax(340px,7fr) minmax(300px,5fr)}'));
check('左栏房间好友资料', team.includes('>房间</h2>')
  && team.includes('好友（{friends.length}）') && team.includes('>我的资料</h2>'));
check('右栏分派任务聊天流程镜像',
  ['拆分主对话分派', '团队任务（', '队伍聊天', '协作流程', '工作区镜像']
    .every((t) => team.includes(t))
  && team.indexOf('队伍聊天') < team.indexOf('协作流程'));
check('模块卡片限宽居中不全宽堆', css.includes('.team-mod{')
  && css.includes('max-width:1240px'));
check('大厅开房好友分栏', team.includes('team-grid-lobby')
  && team.includes('开房 / 进房'));
check('窄屏退回单列', css.includes('@media(max-width:1080px)')
  && css.includes('.team-grid,.team-grid-lobby{grid-template-columns:minmax(0,1fr)}'));
check('功能入口不丢', ['准备', '解散房间', '拆分分派', '转让队长',
  '邀请进房', '发布镜像', '退出团队', '立即同步', '创建房间并生成房间码',
  '加入房间'].every((t) => team.includes(t)));
check('游戏房间席位舞台', team.includes('team-seat-no') && team.includes('P{i + 1}')
  && team.includes('team-badge host') && team.includes('team-slot-plus'));
check('准备徽章与准备条', team.includes('team-badge') && team.includes('已准备')
  && team.includes('team-ready-bar') && team.includes('team-ready-count')
  && css.includes('.team-ready-btn'));
check('左侧deco折叠按钮', sidebar.includes('rail-fold')
  && sidebar.includes('折叠对话列表') && sidebar.includes('展开对话列表')
  && sidebar.includes('onToggleFold') && css.includes('.rail-fold.open svg'));
check('全界面过渡动画', css.includes('@keyframes mc-page-in')
  && css.includes('@keyframes mc-mod-in') && css.includes('button:active')
  && css.includes('prefers-reduced-motion:reduce'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
