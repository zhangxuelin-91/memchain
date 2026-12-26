// 团队审计 0.4.17 回归：push 落盘回滚/恢复阻塞直拒、
// 转让旧队长 subtask 重放、结构事件洪泛剪枝（rooms 与
// merge 同口径）、改派/接管/右键发布后复检、队员 must
// 当前房、发现/收件箱防洪泛、好友清洗/applyPull 守卫/
// leave 等待、队长换 IP 令牌轮换。Rust 行为由 cargo
// test 覆盖，这里验 TS 真跑 + 源码口径。
// 运行：node tests/team-0417-contract.mjs
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { rmSync } from 'node:fs';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const r = (p) => fs.readFileSync(`${ROOT}/${p}`, 'utf8');
let n = 0;
const ok = (c, m) => { assert(c, m); n++; };

const outDir = '/tmp/mc-team-0417/compiled';
rmSync('/tmp/mc-team-0417', { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/teamCollab.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const tc = createRequire(`${ROOT}/app/package.json`)(`${outDir}/teamCollab.js`);
const ev = (seq, type, memberId, payload) =>
  ({ seq, type, memberId, payload, at: seq * 10 });

// 1 结构洪泛剪枝：join/leave/announce/dissolve/reopen/
// subtask 有界，任务保留，最终归约关键字段与全量一致
{
  const log = [
    ev(1, 'join', 'm1', null),
    ev(2, 'profile', 'm1', { name: '小明', model: 'k2', multiModels: [] }),
    ev(3, 'task', 'captain',
      { taskId: 't1', title: '活', assignee: 'm1', childSessionId: 'c1' }),
  ];
  let seq = 4;
  for (let i = 0; i < 100; i++) {
    log.push(ev(seq++, 'leave', 'm1', {}));
    log.push(ev(seq++, 'join', 'm1', null));
  }
  for (let i = 0; i < 50; i++) {
    log.push(ev(seq++, 'announce', 'captain', { text: `公告${i}` }));
    log.push(ev(seq++, 'dissolve', 'captain', null));
    log.push(ev(seq++, 'reopen', 'captain', null));
  }
  for (let i = 0; i < 200; i++) {
    log.push(ev(seq++, 'subtask', 'm1',
      { subId: `s${i}`, parentTaskId: 't1', title: `子${i}` }));
  }
  const merged = tc.mergeTeamEvents([], log);
  const count = (t) => merged.events.filter((e) => e.type === t).length;
  ok(count('join') === 2 && count('leave') === 1,
    'join/leave 每人最新各一+最早 join（leave 去重键保留）');
  ok(count('announce') === 1 && count('dissolve') === 1
    && count('reopen') === 1, 'announce 最新、dissolve/reopen 最新对');
  ok(count('subtask') === tc.MAX_SUBTASKS_PER_PARENT,
    'subtask 每父上限');
  ok(merged.events.some((e) => e.type === 'task'), '任务不被挤掉');
  const full = tc.reduceTeamEvents(log);
  const pruned = tc.reduceTeamEvents(merged.events);
  ok(pruned.members.join() === full.members.join()
    && pruned.announcement === full.announcement
    && pruned.dissolved === full.dissolved
    && pruned.profiles.m1?.name === '小明',
  '剪枝后名单/公告/解散态/昵称与全量一致');
  // 最终退出：leave 墓碑保留，成员离线、任务可认领口径在
  const log2 = [...log, ev(seq, 'leave', 'm1', {})];
  const merged2 = tc.mergeTeamEvents([], log2);
  const st2 = tc.reduceTeamEvents(merged2.events);
  ok(st2.members.length === 0 && st2.profiles.m1.at === 0,
    '最终 leave 墓碑：退出且心跳置零');
  // 解散冻结公告/昵称不被解散期改动换掉
  const log3 = [
    ev(1, 'join', 'm1', null),
    ev(2, 'profile', 'm1', { name: '原名', model: 'a', multiModels: [] }),
    ev(3, 'announce', 'captain', { text: '冻结公告' }),
    ev(4, 'dissolve', 'captain', null),
    ev(5, 'profile', 'm1', { name: '改名', model: 'b', multiModels: [] }),
    ev(6, 'announce', 'captain', { text: '解散期公告' }),
  ];
  const st3 = tc.reduceTeamEvents(tc.mergeTeamEvents([], log3).events);
  ok(st3.dissolved && st3.announcement === '冻结公告'
    && st3.profiles.m1.name === '原名', '解散冻结公告/昵称不破');
}

// 2 转让重放：旧队长在队员任务下的 subtask 不丢
{
  const old = [
    ev(1, 'join', 'm-new', null),
    ev(2, 'profile', 'm-new', { name: '新队长', model: '', multiModels: [] }),
    ev(3, 'profile', 'captain', { name: '旧队长', model: '', multiModels: [] }),
    ev(4, 'task', 'captain',
      { taskId: 't1', title: '主活', assignee: 'm-new', childSessionId: 'c1' }),
    ev(5, 'subtask', 'captain',
      { subId: 's1', parentTaskId: 't1', title: '旧队长子活', assignee: 'captain' }),
    ev(6, 'subtask', 'm-new',
      { subId: 's2', parentTaskId: 't1', title: '队员子活', assignee: 'm-new' }),
  ];
  const replay = tc.buildTransferReplay(old, {
    oldCaptainMemberId: 'm-old', newCaptainMemberId: 'm-new',
  });
  const sub = replay.find((e) => e.type === 'subtask'
    && e.payload.subId === 's1');
  ok(sub && sub.memberId === 'captain',
    '旧队长 subtask 以新 captain 身份重放');
  // 重放进新房归约：子任务都在（旧版 s1 被父 assignee 校验丢）
  const newLog = replay.map((e, i) => ({
    seq: i + 1, type: e.type, memberId: e.memberId,
    payload: e.payload, at: (i + 1) * 10,
  }));
  const st = tc.reduceTeamEvents(newLog);
  ok(st.tasks.some((t) => t.id === 's1')
    && st.tasks.some((t) => t.id === 's2'), '接任后子任务不丢');
}

// 3 好友清洗：地址规范化 + id 冲突重生成 + 坏地址清理
{
  const friends = tc.sanitizeFriends([
    { id: 'f1', name: '甲', address: '192.168.1.8', memberId: '' },
    { id: 'f1', name: '乙', address: 'HTTP://192.168.1.9:17890/path', memberId: 'peer2' },
    { id: '', name: '丙', address: 'not an address!!', memberId: '' },
    { id: 'f4', name: '丁', address: '192.168.1.8:17890', memberId: '' },
  ]);
  ok(friends[0].address === 'http://192.168.1.8:17890',
    '裸 IP 地址规范化补 scheme/端口');
  ok(friends.length === 3, '规范化后同地址无 memberId 去重');
  ok(new Set(friends.map((f) => f.id)).size === friends.length
    && friends.every((f) => f.id), 'id 冲突/缺失重生成且唯一');
  ok(friends.find((f) => f.name === '丙')?.address === '',
    '坏地址清理、好友保留');
}

// 4 源码口径：core 回滚/阻塞/轮换、发现/收件箱上限
const main = r('memchain-core/src/main.rs');
const routes = r('memchain-core/src/routes.rs');
const rooms = r('crates/memchain-team/src/rooms.rs');
const discover = r('crates/memchain-team/src/discover.rs');
const invite = r('crates/memchain-team/src/invite.rs');
const remote = r('crates/memchain-team/src/remote.rs');
const panel = r('app/src/components/TeamPanel.tsx');
const sidebar = r('app/src/components/Sidebar.tsx');

ok(main.includes('room_checkpoint(&code)')
  && main.includes('restore_room_checkpoint(&code, prev_room)'),
'push 落盘失败整房快照回滚');
ok(main.includes('恢复阻塞直接拒 push')
  && main.includes('team_restore_blocked()'), 'restore_blocked 直接拒 push');
ok(main.includes('verify_token_rotation_proof')
  && main.includes('rotationNonce')
  && main.includes('team_take_rotation_nonce'),
'join 旧哈希 proof+nonce 轮换');
ok(routes.includes('team-member-token-index:')
  && routes.includes('old_hash.as_deref()')
  && routes.includes('team_token_save_indexed'),
'成员机按 code+memberId 索引找旧令牌');
ok(remote.includes('token_rotation_proof')
  && remote.includes('不送旧明文'), '远程 join 带 proof 重试不送旧明文');
ok(rooms.includes('MAX_SUBTASKS_PER_PARENT')
  && rooms.includes('leave 去重键'), 'rooms 结构剪枝同口径');
ok(discover.includes('MAX_PEERS_PER_ADDRESS')
  && discover.includes('PEER_EVICT_PROTECT_MS'),
'发现表按源 IP 限新 id+最近条目保护');
ok(invite.includes('MAX_INVITES_PER_IP'), '收件箱每 IP 上限');

// 5 源码口径：面板复检/must/守卫/leave/换标识
ok(panel.includes('freshTaskForPush')
  && panel.includes('任务刚已完成，不能改派')
  && panel.includes("pushEvent('takeover-request'"),
'改派/接管发布后复检');
ok(panel.includes('队员 must 只取当前房')
  && panel.includes('清失效绑定'), '队员快照 must 当前房+清失效绑定');
ok(panel.includes('roomKeyAtCall')
  && panel.includes('已切换房间，旧房镜像未发布'),
'publish 捕获 roomKey 推送前复检');
ok(panel.includes('房间身份守卫')
  && panel.includes('expectedRoomKey'), 'applyPull 房间身份守卫');
ok(panel.includes('await leave 落地再退本机')
  && panel.includes('等队长机确认超时')
  && panel.includes('确认退出」重试'), 'leave await 超时失败保留重试');
ok(panel.includes('resetMemberId')
  && panel.includes('换一个成员标识再加入'), '换成员标识入口');
ok(sidebar.includes('freshTeamSide')
  && sidebar.includes('任务刚已完成，不能改派')
  && sidebar.includes("type: 'takeover-request'"),
'右键分配/接管发布后复检');

console.log(`team-0417 contract: ${n} checks passed`);
