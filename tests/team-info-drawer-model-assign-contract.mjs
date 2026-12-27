// 协作信息只留表格 + 协作抽屉入口 + 上帝接管在线确认 +
// 队长为队友选模型（model-assign 队长专属/profile 上报可用
// 模型/队员本地有才切换）。运行：node tests/team-info-drawer-model-assign-contract.mjs
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, rmSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : (fail++, console.log('FAIL', n)); };
const team = read('app/src/components/TeamPanel.tsx');
const sidebar = read('app/src/components/Sidebar.tsx');
const rust = read('crates/memchain-team/src/collab.rs');
const rooms = read('crates/memchain-team/src/rooms.rs');
const core = read('memchain-core/src/main.rs');
// 信息页只留详细表格
const info = team.slice(team.indexOf("{teamView === 'info' && (<>"),
  team.indexOf("{teamView === 'god' && (() =>"));
ok('信息页有表格', info.includes('team-info-table')
  && info.includes('team-info-summary'));
ok('信息页无下半模块',
  !/分工看板|队长公告|拆分主对话|团队任务|队伍聊天|协作流程|工作区镜像|我的资料|friendsBlock/.test(info));
// 功能入口保留：主页按钮/抽屉页签/右击/上帝窗
for (const tab of ['assign', 'tasks', 'chat', 'room', 'friends',
  'profile', 'mirror', 'flow']) {
  ok(`抽屉页签 ${tab}`, team.includes(`teamDrawer === '${tab}'`));
}
ok('主页协作入口', team.includes('team-home-code')
  && team.includes("setTeamDrawer('assign')"));
ok('右击指派/备注/skill/转让/选模型/接管',
  ['指派分配对话', '设置备注', 'Skill 作用域', '转让队长给他',
    '分配模型', '接管他的全部任务'].every((x) => team.includes(x)));
ok('上帝窗小入口', team.includes('分配模型')
  && team.includes('指派任务') && team.includes('接管控制'));
// 接管：在线请求-同意握手（对方弹窗同意/拒绝）、离线直接
// 接管、批量跳过连带、通知
ok('接管在线握手', team.includes('队长请求接管你的任务')
  && team.includes("pushEvent('takeover-request'")
  && team.includes("pushEvent('takeover-response'"));
ok('无不抢活挡死', !team.includes('还在线，不抢活')
  && !sidebar.includes('接管中止，不抢活'));
ok('批量接管汇总+聊天通知', team.includes('takeoverMember')
  && team.includes('已通知对方') && team.includes('skipped'));
ok('接管定向通知队员', team.includes('fromMemberId')
  && team.includes('队长已接管你的任务'));
ok('左栏接管在线握手', sidebar.includes('takeover-request')
  && sidebar.includes('请求接管任务'));
// 选模型：后端队长专属 + profile 上报 + 本地应用
ok('core 队长专属', rust.includes('"model-assign"')
  && rust.includes('CAPTAIN_KINDS: [&str; 14]'));
ok('rooms 剪枝 model-assign', rooms.includes('\\"model-assign\\"'));
ok('core 入口测试', core.includes('远程 model-assign 拒'));
ok('profile 上报可用模型', team.includes('availableModels: localAvailableModels()')
  && team.includes('slice(0, 60)'));
ok('队员本地有才切换', team.includes('s.setModel(assign.model)')
  && team.includes('你本机没有') && team.includes('未切换'));
ok('多智能体主槽位同步', team.includes('slots: [assign.model'));
ok('没上报明说', team.includes('还没上报可用模型列表'));
ok('分配面板合并兜底', team.includes('assignableModels(prof)')
  && team.includes('st.modelId ?? \'\', ...st.multi.slots'));
// TS 归约真跑
const outDir = '/tmp/mc-team-model-assign/compiled';
rmSync('/tmp/mc-team-model-assign', { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/teamCollab.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const tc = createRequire(`${ROOT}/app/package.json`)(`${outDir}/teamCollab.js`);
const ev = (seq, type, memberId, payload) =>
  ({ seq, type, memberId, payload, at: seq * 10 });
const log = [
  ev(1, 'join', 'm1', null),
  ev(2, 'profile', 'm1', { name: '小明', model: 'kimi / k2',
    availableModels: ['kimi / k2', 'ds / chat', 'kimi / k2'] }),
  ev(3, 'model-assign', 'm1', { memberId: 'm1', model: 'ds / chat' }),
  ev(4, 'model-assign', 'captain', { memberId: 'm1', model: 'ds / chat' }),
  ev(5, 'model-assign', 'captain', { memberId: 'ghost', model: 'x / y' }),
  ev(6, 'profile', 'm1', { name: '小明', model: 'ds / chat' }),
];
const st = tc.reduceTeamEvents(log);
ok('归约可用模型去重+旧心跳不清',
  st.profiles.m1.availableModels.join() === 'kimi / k2,ds / chat');
ok('归约只认队长指定', st.modelAssigns.m1?.model === 'ds / chat'
  && st.modelAssigns.m1?.seq === 4 && !st.modelAssigns.ghost);
const merged = tc.mergeTeamEvents([], [
  ...log,
  ev(7, 'model-assign', 'captain', { memberId: 'm1', model: 'kimi / k2' }),
  ev(8, 'model-assign', 'm1', { memberId: 'm1', model: 'evil / z' }),
]);
ok('剪枝每人最新指定', merged.events
  .filter((e) => e.type === 'model-assign'
    && e.payload.memberId === 'm1').length === 1
  && tc.reduceTeamEvents(merged.events).modelAssigns.m1.model === 'kimi / k2');
const replay = tc.buildTransferReplay(log, {
  oldCaptainMemberId: 'oldcap', newCaptainMemberId: 'm2',
});
ok('转让重放带指定模型', replay.some((e) =>
  e.type === 'model-assign' && e.memberId === 'captain'
  && e.payload.memberId === 'm1'));
// 0.6.6：上报列表为空/被截断时，当前+多智能体模型仍可分配；
// 借来的中转/超级槽位不列；无资料为空
ok('空上报退回当前与槽位', tc.assignableModels({
  model: 'ds / chat', multiModels: ['ds / chat', 'kimi / k2', ''],
  availableModels: [],
}).join() === 'ds / chat,kimi / k2');
ok('合并去重排借用', tc.assignableModels({
  model: 'team-relay / x', multiModels: ['team-super / y'],
  availableModels: ['a / 1', 'a / 1', 'b / 2'],
}).join() === 'a / 1,b / 2');
ok('无资料为空', tc.assignableModels(undefined).length === 0);
// 踢后重进误封：解除移出成功才摘名单、失败弹提示、队长
// 重新邀请自动解除、被封加入给明确路径
ok('解除移出成功才摘名单', team.includes('成功才摘名单')
  && team.includes("roomAction('unban'"));
ok('roomAction失败弹提示', team.includes('没同步出去：${errText(e)}，再点一次重试'));
ok('重新邀请自动解除', team.includes('重新邀请=明确 readmit')
  && team.includes('origName(id) === f.name'));
ok('被封加入明确路径', team.includes('已移出名单里，暂时进不去'));
console.log(`team-info-drawer-model-assign ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
