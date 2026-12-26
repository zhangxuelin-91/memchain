// 0.4.72 弹窗阴影白发光 + 九类 deco 首屏可见 +
// 分配对话层级树契约。运行：
// node tests/alert-glow-assign-tree-0472-contract.mjs
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : fail++; console.log(`${c ? 'ok ' : 'FAIL '}${n}`); };
const team = read('app/src/components/TeamPanel.tsx');
const panels = read('app/src/styles/panels.css');
const glass = read('app/src/styles/glass.css');
const comp = read('app/src/styles/components.css');
const manifest = JSON.parse(read('update/manifest.json'));

// ① 弹窗阴影：昼柔投影、暗白外发光
ok('顶部小通知昼阴影', panels.includes(
  '.team-alert{pointer-events:auto')
  && panels.includes('0 22px 55px rgba(15,23,42,.34)'));
ok('顶部小通知暗白发光', panels.includes(
  'html[data-theme="dark"] .team-alert{box-shadow:0 0 0 1px rgba(255,255,255,.28)')
  && panels.includes('0 0 26px rgba(255,255,255,.42)'));
ok('邀请大弹窗昼阴影', panels.includes(
  '0 34px 95px rgba(30,41,82,.42)'));
ok('邀请大弹窗暗白发光', panels.includes(
  'html[data-theme="dark"] .team-invite-card')
  && panels.includes('0 0 34px rgba(255,255,255,.46)'));
ok('toast 暗白发光', glass.includes(
  'html[data-theme="dark"] body .toast{')
  && glass.includes('0 0 26px rgba(255,255,255,.40)'));
ok('toast 阴影特异性压过玻璃名单', glass.includes(
  'html body .toast{color:var(--ink)!important'));
ok('确认卡 mc-card 暗白发光', comp.includes(
  'html[data-theme="dark"] body .mc-card')
  && comp.includes('0 0 28px rgba(255,255,255,.38)'));

// ② 九类 deco 首屏可见：贴顶常驻，不再居中上移被遮
ok('deco 不再 translateY 居中上移', !panels.includes(
  '.team-deco{position:sticky;top:50%'));
ok('deco 贴顶 sticky 首屏可见', panels.includes(
  '.team-deco{position:sticky;top:84px'));
ok('deco 超高栏内滚动', panels.includes(
  'max-height:calc(100dvh - 108px);overflow-y:auto'));
ok('九类仍在', ['房间', '分派', '任务', '队伍聊天',
  '协作信息', '上帝视角', '好友', '房间设置', '动态']
  .every((x) => team.includes(x)));
ok('窄屏 deco 横排', panels.includes(
  '.team-deco{position:static;transform:none;flex-direction:row'));

// ③ 分配对话层级树
ok('树渲染函数', team.includes('renderAssignTree'));
ok('平铺主对话下拉已去', !team.includes('要拆分的主对话'));
ok('平铺子对话下拉已去', !team.includes('已有子对话"'));
ok('父子孙缩进', team.includes('marginLeft: depth * 20'));
ok('展开折叠钮', team.includes('team-assign-toggle')
  && team.includes('assignCollapsed'));
ok('子对话数徽标', team.includes('个子对话'));
ok('搜索保留祖先路径', team.includes('搜索对话（保留层级路径）')
  && team.includes('ancestor'));
ok('选中高亮', team.includes("x.id === pickId ? ' on'"));
ok('选子对话映射 parent/existing', team.includes(
  'setParentSessionId(x.parent)') && team.includes(
  'setExistingChildId(x.id)'));
ok('分这个/在其下新建双模式', team.includes('分这个对话')
  && team.includes('在其下新建子对话'));
ok('孤儿对话作根', team.includes('x.parent && byId.has(x.parent)'));
ok('树样式无边框选中蓝面', panels.includes('.team-assign-tree{')
  && panels.includes('.team-assign-row.on{'));

// 版本与 installer 沿用
ok('manifest 0.4.72', manifest.version === '0.4.72');
ok('installer 沿用 0.4.63', manifest.installer?.version === '0.4.63'
  && !!manifest.installer?.sha256
  && manifest.installer?.url?.includes('gh-proxy'));

console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
