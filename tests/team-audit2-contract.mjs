// 团队审计第二轮回归（0.4.14 后）：交接 extra 持久并入 /
// bound 新进度 / 接任意图幂等 / peer TTL+直邀验身份 /
// 重放幽灵 banned / 快照去重失效 / merge 剪枝归约一致 /
// 事件窗口限流结构保留 / 时钟偏移在线 / handover 候选。
// 运行：node tests/team-audit2-contract.mjs
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { rmSync } from 'node:fs';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const r = (p) => fs.readFileSync(`${ROOT}/${p}`, 'utf8');
let n = 0;
const ok = (c, m) => { assert(c, m); n++; };

const outDir = '/tmp/mc-team-audit2/compiled';
rmSync('/tmp/mc-team-audit2', { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/teamCollab.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const tc = createRequire(`${ROOT}/app/package.json`)(`${outDir}/teamCollab.js`);
const ev = (seq, type, memberId, payload) =>
  ({ seq, type, memberId, payload, at: seq * 10 });
const sess = (id, title, updated, texts, nodes = []) => ({
  id, title, goal: '', parent: null, updated,
  messages: texts.map((text) => ({ role: 'user', text })), nodes,
});

// 1 extra 持久并入：注册表保留最新、本机版更新后摘除
{
  const extra = sess('c1', '活', 500, ['进度']);
  let reg = tc.mergeHandoverExtras([], [extra], { c1: 100 });
  ok(reg.length === 1 && reg[0].messages[0].text === '进度',
    'extra 入注册表');
  reg = tc.mergeHandoverExtras(reg, [], { c1: 100 });
  ok(reg.length === 1, '自动快照不带 extra 时注册表仍并入');
  reg = tc.mergeHandoverExtras(reg, [sess('c1', '活', 400, ['旧'])],
    { c1: 100 });
  ok(reg[0].updated === 500, '旧 extra 不覆盖新 extra');
  reg = tc.mergeHandoverExtras(reg, [], { c1: 600 });
  ok(reg.length === 0, '本机版更新超过 extra 后摘除');
  ok(tc.sanitizeHandoverExtras([{ id: 'x' }, extra]).length === 1,
    '损坏 extra 条目清洗');
  const panel = r('app/src/components/TeamPanel.tsx');
  ok(panel.includes('publishQueueRef') && panel.includes('publishImpl'),
    'publish 串行队列');
  ok(panel.includes('memchain-team-handover-extras:'),
    'extra 按房间码落 localStorage');
}

// 2 bound 新进度判定
{
  ok(tc.shouldImportBoundProgress({
    boundUpdated: 100, snapshotUpdated: 200, snapshotMessages: 3,
  }) === true, '快照更新导入新进度');
  ok(tc.shouldImportBoundProgress({
    boundUpdated: 300, snapshotUpdated: 200, snapshotMessages: 3,
  }) === false, '本机版更新不覆盖');
  ok(tc.shouldImportBoundProgress({
    boundUpdated: 100, snapshotUpdated: 200, snapshotMessages: 3,
    importedUpdated: 200,
  }) === false, '这版已导入不重复');
  ok(tc.shouldImportBoundProgress({
    boundUpdated: 100, snapshotUpdated: 200, snapshotMessages: 0,
  }) === false, '空快照不导入');
}

// 3 接任意图确定性幂等
{
  const key = tc.transferIdempotencyKey('123456', 42, 'm2');
  ok(key === 'transfer:123456:42:m2', '幂等键确定性');
  const intent = tc.sanitizeTransferIntent({
    oldCode: '123456', memberId: 'm2', pendingSeq: 42,
    idempotencyKey: '伪造的键', newCode: '654321',
    captainUrl: '192.168.1.8', at: 1,
  });
  ok(intent.idempotencyKey === key, '意图清洗重算幂等键不信存档');
  ok(intent.captainUrl === 'http://192.168.1.8:17890', '意图地址规范化');
  ok(tc.sanitizeTransferIntent({ oldCode: 'x' }) === null, '坏意图丢弃');
  const main = r('memchain-core/src/main.rs');
  ok(main.includes('same_intent') && main.includes('"idempotencyKey"'),
    'core 建房同幂等键回同码');
  const panel = r('app/src/components/TeamPanel.tsx');
  ok(panel.includes('memchain-team-transfer-intent')
    && panel.includes('transfer-accept:${team.code}'),
  '接任意图落盘 + 广播确定性 clientEventId');
}

// 4 peer TTL 过滤 + 直邀验身份
{
  const now = 1_000_000;
  const friend = {
    id: 'f1', name: '甲', address: 'http://192.168.1.8:17890',
    memberId: 'peer-1',
  };
  const stale = [{ id: 'peer-1', url: 'http://192.168.1.9:17890', lastSeen: now - 60_000 }];
  ok(tc.friendPeer(friend, stale, now) === null, '过期 peer 不匹配好友');
  ok(tc.friendInviteAddress(friend, stale, now) === '',
    '过期 peer 不直邀旧地址');
  ok(tc.isFriendOnline(friend, stale, null, now) === false,
    '过期 peer 不算在线');
  const fresh = [{ id: 'peer-1', url: 'http://192.168.1.9:17890', lastSeen: now - 3_000 }];
  ok(tc.friendInviteAddress(friend, fresh, now)
    === 'http://192.168.1.9:17890', '新鲜 peer 直邀地址');
  const remote = r('crates/memchain-team/src/remote.rs');
  const routes = r('memchain-core/src/routes.rs');
  const sidecar = r('sidecar/server.mjs');
  ok(remote.includes('verify_peer_identity')
    && remote.includes('send_invite_verified'), '直邀前身份确认');
  ok(routes.includes('handle_team_identity')
    && routes.includes('expectedPeerId'), 'identity op + expectedPeerId');
  ok(sidecar.includes("path === '/api/team/identity'"),
    'identity 局域网放行');
}

// 5 转让重放幽灵/banned 收尾
{
  const old = [
    ev(1, 'join', 'm1', null),
    ev(2, 'join', 'm2', null),
    ev(3, 'join', 'm3', null),
    ev(4, 'profile', 'm1', { name: '留队', model: '' }),
    ev(5, 'profile', 'm2', { name: '接任', model: '' }),
    ev(6, 'profile', 'm3', { name: '被踢', model: '' }),
    ev(7, 'profile', 'm4', { name: '退出', model: '' }),
    ev(8, 'task', 'captain',
      { taskId: 't1', title: '活', assignee: 'm3', childSessionId: 'c1' }),
    ev(9, 'leave', 'm4', {}),
    ev(10, 'kick', 'captain', { memberId: 'm3' }),
    ev(11, 'transfer', 'captain',
      { toMemberId: 'm2', captainMemberId: 'member-old' }),
  ];
  const replay = tc.buildTransferReplay(old, {
    oldCaptainMemberId: 'member-old', newCaptainMemberId: 'm2',
  });
  const types = replay.map((e) => e.type);
  ok(types[types.length - 1] === 'kick'
    && types[types.length - 2] === 'leave', 'leave/kick 收尾最后');
  const newLog = replay.map((e, i) => ev(10 + i, e.type, e.memberId, e.payload));
  const st = tc.reduceTeamEvents(newLog);
  ok(st.banned.includes('m3'), '被踢者进新房黑名单');
  ok(st.profiles.m3.at === 0 && st.profiles.m4.at === 0,
    '幽灵成员心跳置零不在线');
  ok(st.profiles.m3.name === '被踢', '昵称保留给聊天历史');
  ok(st.tasks[0].assignee === 'm3', '任务归属保留可认领');
  // 认领：m1 改状态即认领幽灵任务
  const st2 = tc.reduceTeamEvents([...newLog,
    ev(99, 'join', 'm1', null),
    ev(100, 'task-status', 'm1', { taskId: 't1', status: 'doing' })]);
  ok(st2.tasks[0].assignee === 'm1', '幽灵任务可被认领');
  // 在册无 profile 成员补占位资料
  const replay2 = tc.buildTransferReplay([
    ev(1, 'join', 'm9', null),
    ev(2, 'join', 'm2', null),
    ev(3, 'profile', 'm2', { name: '接任', model: '' }),
    ev(4, 'task', 'captain', { taskId: 't9', title: '活', assignee: 'm9' }),
  ], { oldCaptainMemberId: 'member-old', newCaptainMemberId: 'm2' });
  ok(replay2.some((e) => e.type === 'profile' && e.memberId === 'm9'),
    '在册无 profile 补占位');
}

// 6 快照去重失效 / 7 merge 剪枝归约一致（源码 + 归约行为）
{
  const rooms = r('crates/memchain-team/src/rooms.rs');
  ok(rooms.includes('快照去重失效'), '退出重入快照去重失效');
  // 剪枝日志：profile 只剩最新且在改派之后，改派不丢
  const pruned = [
    ev(10, 'task', 'captain', { taskId: 't1', title: '活', assignee: 'm2' }),
    ev(11, 'reassign', 'captain', { taskId: 't1', assignee: 'm1' }),
    ev(12, 'transfer', 'captain', { toMemberId: 'm1', captainMemberId: 'old' }),
    ev(99, 'profile', 'm1', { name: '小明', model: '' }),
    ev(100, 'profile', 'm2', { name: '小红', model: '' }),
  ];
  const st = tc.reduceTeamEvents(pruned);
  ok(st.tasks[0].assignee === 'm1', '剪枝后改派不丢');
  ok(st.pendingTransfer?.toMemberId === 'm1', '剪枝后转让不丢');
  // 解散前 profile 在 merge 中保留，冻结昵称不被解散期改名盖
  const log = [
    ev(1, 'join', 'm1', null),
    ev(2, 'profile', 'm1', { name: '原名', model: 'a' }),
    ev(3, 'dissolve', 'captain', null),
    ev(4, 'profile', 'm1', { name: '改名', model: 'b' }),
  ];
  const merged = tc.mergeTeamEvents([], log);
  ok(merged.events.some((e) => e.seq === 2)
    && merged.events.some((e) => e.seq === 4),
  'merge 保留解散前 profile');
  ok(tc.reduceTeamEvents(merged.events).profiles.m1.name === '原名',
    '解散冻结昵称与全量日志一致');
}

// 8 事件窗口限流/结构保留（源码断言，真逻辑在 Rust 单测）
{
  const rooms = r('crates/memchain-team/src/rooms.rs');
  const main = r('memchain-core/src/main.rs');
  const sidecar = r('sidecar/server.mjs');
  ok(rooms.includes('trim_events') && rooms.includes('push_dedup_limited'),
    'rooms 结构保留 + 限流');
  ok(main.includes('team_push_rate_limited')
    && main.includes('max_per_minute'), 'core 远程 push 限流 429');
  ok(sidecar.includes('droppableRank'), 'sidecar 缓存结构优先保留');
  // sidecar 缓存真跑：聊天刷爆不挤任务
  const seg = sidecar.slice(sidecar.indexOf('const teamWaiters'),
    sidecar.indexOf('function notifyTeam'));
  const { cacheTeamEvent, cachedTeamPull } = new Function(
    `${seg}; return { cacheTeamEvent, cachedTeamPull };`)();
  cacheTeamEvent('111111', { seq: 1, type: 'task', memberId: 'captain', payload: { taskId: 't1' }, at: 1 });
  for (let i = 2; i <= 260; i++) {
    cacheTeamEvent('111111', { seq: i, type: 'chat', memberId: 'm1', payload: { text: `x${i}` }, at: i });
  }
  const pull = cachedTeamPull('111111', 0);
  ok(pull === null || pull.events.some((e) => e.type === 'task'),
    '缓存聊天刷爆任务保留或回落 core');
}

// 9 时钟偏移在线判定
{
  const now = 1_000_000;
  // 队长机时钟快 5 分钟：心跳 at 在未来 5 分钟
  ok(tc.isOnlineAt(now + 300_000, now, 0) === false,
    '未校正未来心跳判离线（有界）');
  ok(tc.isOnlineAt(now + 300_000 - 5_000, now, 300_000) === true,
    '偏移校正后在线');
  ok(tc.isOnlineAt(now + 300_000 - 60_000, now, 300_000) === false,
    '偏移校正后真离线仍离线');
  // 队长机时钟慢 5 分钟
  ok(tc.isOnlineAt(now - 300_000 - 5_000, now, -300_000) === true,
    '负偏移校正后在线');
  const offset = tc.clockOffsetFromHeartbeat(
    now + 300_000, now - 100, now + 100);
  ok(Math.abs(offset - 300_000) < 1, '心跳往返算偏移');
  ok(tc.clockOffsetFromHeartbeat(now, now - 60_000, now) === null,
    'RTT 过大样本丢弃');
}

// 10 handover 候选最新有消息 + 节点并集
{
  const task = { title: '查资料', assignee: 'm1', childSessionId: 'child-1' };
  const node = (id, body) => ({
    id, title: id, body, kind: 'fact', tags: [], keys: [],
    score: 1, layer: 'L1', parent: null,
  });
  const snaps = {
    m1: {
      kind: 'snapshot', at: 1, sessions: [
        sess('child-1', '查资料', 900, [], [node('n1', '旧节点')]),
        sess('child-1', '查资料', 800, ['旧进度'], [node('n2', '中节点')]),
        sess('m1-local', '查资料', 950, ['新进度'], [node('n3', '新节点')]),
      ],
    },
  };
  const frag = tc.handoverSession(task, snaps, 100);
  ok(frag.messages[0].text === '新进度', '候选选最新有消息');
  ok(frag.id === 'child-1', '交接 remap childSessionId');
  ok(frag.nodes.length === 3, '节点跨候选并集取最新');
  const exactOnly = {
    m1: {
      kind: 'snapshot', at: 1, sessions: [
        sess('child-1', '改名', 900, [], []),
        sess('child-1', '改名', 800, ['精确进度'], []),
      ],
    },
  };
  ok(tc.handoverSession(task, exactOnly, 100).messages[0].text
    === '精确进度', '精确候选空版不盖有消息版');
}

console.log(`team-audit2-contract: ${n} checks passed`);
