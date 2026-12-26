// 局域网协同前端纯逻辑：编译 app/src/lib/teamCollab.ts 真跑——
// reducer 与 Rust collab 同口径（分派/子任务/状态权限/转让）、
// 增量合并去重、本地回显对账、防抖合并、资料签名。
// 运行：node tests/team-collab.mjs
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`);
  ok ? pass++ : fail++;
};
const outDir = '/tmp/mc-team-collab/compiled';
rmSync('/tmp/mc-team-collab', { recursive: true, force: true });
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
  ev(2, 'join', 'm2', null),
  ev(3, 'profile', 'captain', { name: '队长', model: 'ds / deepseek-chat', multiModels: ['ds / deepseek-chat', '', ''] }),
  ev(4, 'profile', 'm1', { name: '小明', model: 'kimi / k2', multiModels: ['kimi / k2', 'ds / deepseek-chat', ''] }),
  ev(5, 'task', 'captain', { taskId: 't1', title: '查资料', assignee: 'm1', parentSessionTitle: '主对话' }),
  ev(6, 'subtask', 'm1', { subId: 's1', parentTaskId: 't1', title: '先查三篇' }),
  ev(7, 'chat', 'm1', { id: 'c1', text: '我开始了' }),
  ev(8, 'task-status', 'm2', { taskId: 't1', status: 'done' }), // 非指派人，忽略
  ev(9, 'task-status', 'm1', { taskId: 't1', status: 'doing' }),
  ev(10, 'member-snapshot', 'm1', { snapshot: { kind: 'snapshot', at: 1, sessions: [{ id: 'a' }] } }),
  ev(11, 'transfer', 'captain', { toMemberId: 'm2' }),
  ev(12, 'transfer-accept', 'm1', { fromMemberId: 'm1', captainUrl: 'http://10.0.0.9:17890', code: '111111' }), // 冒名，忽略
  ev(13, 'transfer-accept', 'm2', { fromMemberId: 'm2', captainUrl: 'http://192.168.1.8:17890', code: '654321' }),
];
const st = tc.reduceTeamEvents(log);
check('成员与资料模型', st.members.join() === 'm1,m2'
  && st.profiles.m1.model === 'kimi / k2'
  && st.profiles.captain.name === '队长');
const t1 = st.tasks.find((t) => t.id === 't1');
const s1 = st.tasks.find((t) => t.id === 's1');
check('分派/子任务/状态权限', t1.assignee === 'm1' && t1.status === 'doing'
  && s1.parentTaskId === 't1' && s1.assignee === 'm1',
  JSON.stringify(st.tasks));
check('聊天与队员镜像', st.chat.length === 1
  && st.memberSnapshots.m1.sessions.length === 1);
check('转让只认指名接任者', st.transferAccept?.code === '654321'
  && st.pendingTransfer === null);

// 未指派认领 / 子任务冒名指派 / 孤儿子任务（与 Rust 同口径）
{
  const st2 = tc.reduceTeamEvents([
    ev(1, 'join', 'm1', null),
    ev(2, 'join', 'm2', null),
    ev(3, 'task', 'captain', { taskId: 't1', title: '认领任务', assignee: '' }),
    ev(4, 'task-status', 'm1', { taskId: 't1', status: 'doing' }),
    ev(5, 'task-status', 'm2', { taskId: 't1', status: 'done' }),
    ev(6, 'subtask', 'm1', { subId: 's1', parentTaskId: 't1', title: '子活', assignee: 'm2' }),
    ev(7, 'subtask', 'm2', { subId: 's2', parentTaskId: 'ghost', title: '孤儿子任务' }),
  ]);
  const t = st2.tasks.find((x) => x.id === 't1');
  const s1x = st2.tasks.find((x) => x.id === 's1');
  const s2x = st2.tasks.find((x) => x.id === 's2');
  check('未指派改状态即认领、他人不能再翻',
    t.assignee === 'm1' && t.status === 'doing', JSON.stringify(t));
  check('子任务冒名指派改回创建者', s1x.assignee === 'm1', JSON.stringify(s1x));
  // 与 Rust 同口径：无归属子任务丢弃（父任务不在视图时不做
  // 界面看不见的孤儿，也不让队员凭空建顶层分工）
  check('孤儿子任务丢弃', s2x === undefined, JSON.stringify(st2.tasks));
}

// 会话绑定由事件流重建 + 同一子对话重复分派丢弃（同 Rust）
{
  const st3 = tc.reduceTeamEvents([
    ev(1, 'join', 'm1', null),
    ev(2, 'join', 'm2', null),
    ev(3, 'task', 'captain', { taskId: 't1', title: '活', assignee: 'm1', parentSessionId: 'p1', childSessionId: 'c1' }),
    ev(4, 'task', 'captain', { taskId: 't2', title: '活', assignee: 'm2', childSessionId: 'c1' }),
  ]);
  check('会话绑定重建/重复分派丢弃', st3.tasks.length === 1
    && st3.tasks[0].parentSessionId === 'p1'
    && st3.tasks[0].childSessionId === 'c1'
    && st3.tasks[0].assignee === 'm1', JSON.stringify(st3.tasks));
  const friends = tc.sanitizeFriends([
    { id: 'f1', name: '甲', address: 'http://192.168.1.8:17890', memberId: 'peer1' },
    { id: 'f2', name: '甲改名', address: 'http://192.168.1.9:17890', memberId: 'peer1' },
    { id: 'f3', name: '', address: '', memberId: '' },
    { id: 'f4', name: '乙', address: 'http://192.168.1.8:17890', memberId: 'peer2' },
    'junk', null,
  ]);
  check('好友名单清洗去重', friends.length === 2
    && friends[0].name === '甲' && friends[1].name === '乙',
    JSON.stringify(friends));
}

// 乱序 + 重复到达收敛一致
const shuffled = [...log].reverse().concat(log);
check('乱序重复收敛一致',
  JSON.stringify(tc.reduceTeamEvents(shuffled)) === JSON.stringify(st));

// 增量合并：游标推进、重复事件不重复入列
const m1 = tc.mergeTeamEvents([], log.slice(0, 5));
const m2 = tc.mergeTeamEvents(m1.events, log.slice(3));
check('增量合并去重与游标', m1.cursor === 5 && m2.cursor === 13
  && m2.events.length === 13 && m2.added === 8,
  `added=${m2.added} len=${m2.events.length}`);

// 本地回显对账：已回流移除、未回流保留在后
const confirmed = st.chat;
const pending = [
  { seq: 0, id: 'c1', from: 'm1', text: '我开始了', at: 1, pending: true },
  { seq: 0, id: 'c2', from: 'm1', text: '第二句', at: 2, pending: true },
];
const rec = tc.reconcileChat(confirmed, pending);
check('本地回显对账', rec.length === 2 && rec[1].id === 'c2' && rec[1].pending);

// 防抖合并：窗口内多次只跑最后一次
{
  const calls = [];
  const d = tc.debounceLatest((v) => calls.push(v), 30);
  d.call(1); d.call(2); d.call(3);
  await new Promise((r) => setTimeout(r, 70));
  check('防抖合并只跑最后一次', calls.join() === '3', calls.join());
  const d2 = tc.debounceLatest((v) => calls.push(v), 30);
  d2.call(9); d2.cancel();
  await new Promise((r) => setTimeout(r, 70));
  check('防抖取消不跑', calls.join() === '3', calls.join());
}

// 资料签名：模型变化才变
const sigA = tc.profileSignature({ name: '小明', model: 'kimi / k2', multiModels: ['a'] });
const sigB = tc.profileSignature({ name: '小明', model: 'kimi / k2', multiModels: ['a'] });
const sigC = tc.profileSignature({ name: '小明', model: 'ds / x', multiModels: ['a'] });
check('资料签名', sigA === sigB && sigA !== sigC);

// kick/unban 名单 + 解散心跳只更新 at（同 Rust）
{
  const st4 = tc.reduceTeamEvents([
    ev(1, 'join', 'm1', null),
    ev(2, 'profile', 'm1', { name: '小明', model: 'p / m' }),
    ev(3, 'task', 'captain', { taskId: 't1', title: '活', assignee: 'm1' }),
    ev(4, 'kick', 'captain', { memberId: 'm1' }),
    ev(5, 'unban', 'm1', { memberId: 'm1' }), // 伪造，忽略
  ]);
  check('kick 入黑名单/伪造 unban 忽略',
    st4.banned.join() === 'm1' && !st4.members.includes('m1'),
    JSON.stringify(st4.banned));
  const st5 = tc.reduceTeamEvents([
    ev(1, 'join', 'm1', null),
    ev(2, 'profile', 'm1', { name: '小明', model: 'p / m' }),
    ev(3, 'kick', 'captain', { memberId: 'm1' }),
    ev(4, 'unban', 'captain', { memberId: 'm1' }),
  ]);
  check('队长 unban 摘名单不拉回',
    st5.banned.length === 0 && !st5.members.includes('m1'));
  const st6 = tc.reduceTeamEvents([
    ev(1, 'join', 'm1', null),
    ev(2, 'profile', 'm1', { name: '小明', model: 'p / m' }),
    ev(3, 'task', 'captain', { taskId: 't1', title: '活', assignee: 'm1' }),
    ev(4, 'dissolve', 'captain', null),
    ev(5, 'profile', 'm1', { name: '改名', model: 'p / m2' }),
    ev(6, 'chat', 'm1', { id: 'c1', text: '还在吗' }),
    ev(7, 'task-status', 'm1', { taskId: 't1', status: 'done' }),
  ]);
  check('解散心跳更新 at、其余冻结',
    st6.profiles.m1.at === 50 && st6.profiles.m1.model === 'p / m'
    && st6.chat.length === 0 && st6.tasks[0].status === 'todo',
    JSON.stringify(st6.profiles.m1));
}

// 转让接任重放：任务/聊天/公告/资料带进新房，归属 remap
{
  const old = [
    ev(1, 'join', 'm1', null),
    ev(2, 'join', 'm2', null),
    ev(3, 'profile', 'captain', { name: '旧队长', model: 'p / a' }),
    ev(4, 'profile', 'm2', { name: '接任者', model: 'p / b' }),
    ev(5, 'profile', 'm1', { name: '小明', model: 'p / c' }),
    ev(6, 'announce', 'captain', { text: '今晚联调' }),
    ev(7, 'task', 'captain', { taskId: 't1', title: '队长的活', assignee: 'captain', childSessionId: 'c1' }),
    ev(8, 'task', 'captain', { taskId: 't2', title: '接任者的活', assignee: 'm2', childSessionId: 'c2' }),
    ev(9, 'task-status', 'captain', { taskId: 't2', status: 'doing' }),
    ev(10, 'chat', 'captain', { id: 'x1', text: '队长发言' }),
    ev(11, 'chat', 'm2', { id: 'x2', text: '接任者发言' }),
    ev(12, 'ready', 'm1', { ready: true }),
    ev(13, 'snapshot', 'captain', { kind: 'snapshot', sessions: [] }),
    ev(14, 'transfer', 'captain', { toMemberId: 'm2', captainMemberId: 'member-old' }),
  ];
  const replay = tc.buildTransferReplay(old, {
    oldCaptainMemberId: 'member-old', newCaptainMemberId: 'm2',
  });
  check('重放不带 ready/snapshot/transfer',
    !replay.some((e) => ['ready', 'snapshot', 'transfer'].includes(e.type)),
    replay.map((e) => e.type).join());
  // 新房事件流：成员重新 join + 重放，归约应恢复状态
  const newLog = [
    ev(1, 'join', 'm1', null),
    ev(2, 'join', 'member-old', null),
    ...replay.map((e, i) => ev(10 + i, e.type, e.memberId, e.payload)),
  ];
  const st7 = tc.reduceTeamEvents(newLog);
  const rt1 = st7.tasks.find((x) => x.id === 't1');
  const rt2 = st7.tasks.find((x) => x.id === 't2');
  check('重放后任务归属 remap',
    rt1.assignee === 'member-old' && rt2.assignee === 'captain'
    && rt2.status === 'doing' && rt1.childSessionId === 'c1',
    JSON.stringify(st7.tasks));
  check('重放后聊天/公告/资料恢复',
    st7.announcement === '今晚联调' && st7.chat.length === 2
    && st7.chat[0].from === 'member-old' && st7.chat[1].from === 'captain'
    && st7.profiles['member-old'].name === '旧队长'
    && st7.profiles.captain.name === '接任者',
    JSON.stringify({ chat: st7.chat, ann: st7.announcement }));
  const pend = tc.reduceTeamEvents(old.slice(0, 14)).pendingTransfer;
  check('transfer 带旧队长 memberId',
    pend?.captainMemberId === 'member-old', JSON.stringify(pend));
}

// 接管同意下沉归约层（与 Rust collab 同口径）：在线未同意
// 拒、已同意过、离线过、队长自派旁路拒；拒绝记录原因。
{
  const evAt = (seq, type, memberId, payload, at) =>
    ({ seq, type, memberId, payload, at });
  const base = [
    evAt(1, 'join', 'm1', null, 90_000),
    evAt(2, 'join', 'm2', null, 90_000),
    evAt(3, 'profile', 'm1', { name: '小明', model: 'p / m' }, 100_000),
    evAt(4, 'profile', 'm2', { name: '小红', model: 'p / m' }, 100_000),
    evAt(5, 'task', 'captain', { taskId: 't1', title: '活', assignee: 'm1' }, 100_000),
  ];
  const assignee = (st) => st.tasks.find((x) => x.id === 't1').assignee;
  let st = tc.reduceTeamEvents([...base,
    evAt(6, 'takeover', 'captain', { taskId: 't1' }, 110_000)]);
  check('在线未同意接管拒', assignee(st) === 'm1'
    && st.takeoverRejections.length === 1
    && st.takeoverRejections[0].reason.includes('未同意'),
    JSON.stringify(st.takeoverRejections));
  st = tc.reduceTeamEvents([...base,
    evAt(6, 'reassign', 'captain', { taskId: 't1', assignee: 'captain' }, 110_000)]);
  check('队长自派旁路拒', assignee(st) === 'm1'
    && st.takeoverRejections[0]?.kind === 'reassign');
  st = tc.reduceTeamEvents([...base,
    evAt(6, 'reassign', 'captain', { taskId: 't1', assignee: 'm2' }, 110_000)]);
  check('在线未同意改派第三人拒', assignee(st) === 'm1');
  st = tc.reduceTeamEvents([...base,
    evAt(6, 'takeover-request', 'captain',
      { requestId: 'r1', toMemberId: 'm1', taskIds: ['t1'], expiresAt: 700_000 }, 102_000),
    evAt(7, 'takeover-response', 'm1', { requestId: 'r1', accept: true }, 103_000),
    evAt(8, 'takeover', 'captain', { taskId: 't1' }, 110_000)]);
  check('已同意接管过', assignee(st) === 'captain'
    && st.takeoverRejections.length === 0);
  st = tc.reduceTeamEvents([...base,
    evAt(6, 'takeover', 'captain', { taskId: 't1' }, 200_000)]);
  check('离线接管过', assignee(st) === 'captain');
  // 剪枝不翻案：在线未同意的接管事件后心跳更新，merge
  // 保留接管前心跳，归约仍拒绝（不因剪枝事后生效）
  const log = [...base,
    evAt(6, 'takeover', 'captain', { taskId: 't1' }, 110_000),
    evAt(7, 'profile', 'm1', { name: '小明', model: 'p / m' }, 500_000)];
  const merged = tc.mergeTeamEvents([], log);
  st = tc.reduceTeamEvents(merged.events);
  check('剪枝后历史拒绝不翻案', assignee(st) === 'm1'
    && merged.events.some((e) => e.seq === 3),
    merged.events.map((e) => e.seq).join());
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
