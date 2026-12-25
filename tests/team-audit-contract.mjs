// 团队审计修复回归：merge 剪枝 / ready 只算在线 / 好友绑定
// 只认 peer.id / 廉价签名 / 改派交接片段（真跑 teamCollab.ts）
// + sidecar 缓存剪枝/字节上限/旧房淘汰（抽真实函数执行）
// + core/panel/sidebar 源码断言。运行：node tests/team-audit-contract.mjs
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { rmSync } from 'node:fs';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const r = (p) => fs.readFileSync(`${ROOT}/${p}`, 'utf8');
let n = 0;
const ok = (c, m) => { assert(c, m); n++; };

const outDir = '/tmp/mc-team-audit/compiled';
rmSync('/tmp/mc-team-audit', { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/teamCollab.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const tc = createRequire(`${ROOT}/app/package.json`)(`${outDir}/teamCollab.js`);
const ev = (seq, type, memberId, payload) =>
  ({ seq, type, memberId, payload, at: seq * 10 });

// 1 merge 剪被取代 snapshot/member-snapshot/profile 每人最新 + 聊天窗口
{
  const log = [
    ev(1, 'snapshot', 'captain', { kind: 'snapshot', sessions: [{ id: 'old' }] }),
    ev(2, 'profile', 'm1', { name: '甲', model: 'a' }),
    ev(3, 'member-snapshot', 'm1', { snapshot: { kind: 'snapshot', sessions: [] } }),
    ev(4, 'profile', 'm1', { name: '甲', model: 'b' }),
    ev(5, 'member-snapshot', 'm1', { snapshot: { kind: 'snapshot', sessions: [{ id: 'x' }] } }),
    ev(6, 'profile', 'm2', { name: '乙', model: 'c' }),
    ev(7, 'snapshot', 'captain', { kind: 'snapshot', sessions: [{ id: 'new' }] }),
    ev(8, 'task', 'captain', { taskId: 't1', title: '活', assignee: 'm1' }),
  ];
  const m = tc.mergeTeamEvents([], log);
  ok(JSON.stringify(m.events.map((e) => e.seq)) === '[4,5,6,7,8]',
    'merge 只留每人最新快照/profile');
  ok(m.cursor === 8, 'merge 游标不因剪枝回退');
  const chats = Array.from({ length: 350 }, (_, i) =>
    ev(i + 1, 'chat', 'm1', { id: `c${i}`, text: `第${i}句` }));
  const mc = tc.mergeTeamEvents([], chats);
  ok(mc.events.length === tc.MAX_TEAM_CHAT_EVENTS
    && mc.events[0].seq === 51 && mc.cursor === 350, '聊天窗口只留最近 300');
  const inc = tc.mergeTeamEvents(m.events, [
    ev(9, 'profile', 'm1', { name: '甲', model: 'd' }),
  ]);
  ok(!inc.events.some((e) => e.seq === 4)
    && inc.events.some((e) => e.seq === 9), '增量 profile 取代旧的');
}

// 2 ready 只算在线
{
  const now = 100_000;
  const profiles = {
    captain: { name: '队长', model: '', multiModels: [], at: now - 1000 },
    m1: { name: '甲', model: '', multiModels: [], at: now - 1000 },
    m2: { name: '乙', model: '', multiModels: [], at: now - 90_000 },
  };
  const ready = { captain: true, m1: true, m2: true };
  ok(tc.readyOnlineCount(ready, profiles,
    ['captain', 'm1', 'm2'], 'm1', now) === 2, '离线 ready 不计数');
  ok(tc.isReadyOnline(ready, profiles, 'm2', 'm1', now) === false,
    '离线者 ready 不算已准备');
  ok(tc.isReadyOnline(ready, profiles, 'm2', 'm2', now) === true,
    '本人恒在线');
}

// 3 好友已绑定只认 peer.id（DHCP 劫持）
{
  const bound = {
    id: 'f1', name: '甲', address: 'http://192.168.1.8:17890',
    memberId: 'peer-1',
  };
  const strangerAtOldAddr = [{ id: 'peer-9', url: 'http://192.168.1.8:17890' }];
  ok(tc.isFriendOnline(bound, strangerAtOldAddr,
    { online: true, at: Date.now() }) === false,
    '绑定好友旧地址被陌生人占不算在线（ping 也不算）');
  ok(tc.friendInviteAddress(bound, strangerAtOldAddr) === '',
    '绑定好友没发现同 id 不直邀旧地址');
  const moved = [{ id: 'peer-1', url: 'http://192.168.1.20:17890' }];
  ok(tc.isFriendOnline(bound, moved) === true
    && tc.friendInviteAddress(bound, moved) === 'http://192.168.1.20:17890',
    '绑定好友认 peer.id 新地址');
  const unbound = { id: 'f2', name: '乙', address: 'http://192.168.1.8:17890', memberId: '' };
  ok(tc.isFriendOnline(unbound, strangerAtOldAddr) === true
    && tc.friendInviteAddress(unbound, []) === unbound.address,
    '未绑定好友退回地址匹配');
}

// 4 廉价签名：元数据不变不变、updated/条数变才变
{
  const meta = [{
    id: 's1', title: '活', goal: '', parent: null, archived: false,
    updated: 100, loaded: true, messageCount: 3,
    lastMessageLength: 10, nodeCount: 1,
  }];
  const a = tc.snapshotCheapSignature('snapshot', meta, ['s1']);
  ok(a === tc.snapshotCheapSignature('snapshot',
    meta.map((x) => ({ ...x })), ['s1']), '廉价签名稳定');
  ok(a !== tc.snapshotCheapSignature('snapshot',
    [{ ...meta[0], updated: 200 }], ['s1']), 'updated 变签名变');
  ok(a !== tc.snapshotCheapSignature('snapshot',
    [{ ...meta[0], messageCount: 4 }], ['s1']), '消息条数变签名变');
  ok(a !== tc.snapshotCheapSignature('member-snapshot', meta, ['s1']),
    'kind 不同签名不同');
}

// 5 改派交接片段：上一位进度摘一条、id remap、同名多义不猜
{
  const task = { title: '查资料', assignee: 'm1', childSessionId: 'child-1' };
  const snaps = {
    m1: {
      kind: 'snapshot', at: 1, sessions: [
        { id: 'm1-local', title: '查资料', goal: '', parent: null,
          updated: 500, messages: [{ role: 'user', text: '进度' }], nodes: [] },
        { id: 'private', title: '私事', goal: '', parent: null,
          updated: 600, messages: [{ role: 'user', text: '别发' }], nodes: [] },
      ],
    },
  };
  const frag = tc.handoverSession(task, snaps, 100);
  ok(frag && frag.id === 'child-1' && frag.messages[0].text === '进度',
    '交接片段 remap 到 childSessionId');
  ok(tc.handoverSession(task, snaps, 500) === null,
    '队长版一样新不摘');
  ok(tc.handoverSession({ ...task, assignee: 'captain' }, snaps, 0) === null,
    '上一位是队长不摘');
  const ambiguous = {
    m1: { kind: 'snapshot', at: 1, sessions: [
      ...snaps.m1.sessions,
      { id: 'other', title: '查资料', goal: '', parent: null,
        updated: 700, messages: [{ role: 'user', text: '另一份' }], nodes: [] },
    ] },
  };
  ok(tc.handoverSession(task, ambiguous, 0) === null, '同名多义不猜');
  const exact = {
    m1: { kind: 'snapshot', at: 1, sessions: [
      { id: 'child-1', title: '改过名', goal: '', parent: null,
        updated: 800, messages: [{ role: 'user', text: '精确' }], nodes: [] },
    ] },
  };
  ok(tc.handoverSession(task, exact, 0)?.messages[0].text === '精确',
    'id 精确命中优先');
}

// 6 sidecar 缓存：剪旧快照/profile、字节上限、旧房淘汰
{
  const sidecar = r('sidecar/server.mjs');
  const seg = sidecar.slice(sidecar.indexOf('const teamWaiters'),
    sidecar.indexOf('function notifyTeam'));
  const { cacheTeamEvent, cachedTeamPull, teamEventCache } = new Function(
    `${seg}; return { cacheTeamEvent, cachedTeamPull, teamEventCache };`)();
  cacheTeamEvent('111111', { seq: 1, type: 'snapshot', memberId: 'captain',
    payload: { blob: 'x'.repeat(1000) }, at: 1 });
  cacheTeamEvent('111111', { seq: 2, type: 'profile', memberId: 'm1',
    payload: { name: '甲' }, at: 2 });
  cacheTeamEvent('111111', { seq: 3, type: 'chat', memberId: 'm1',
    payload: { text: 'hi' }, at: 3 });
  cacheTeamEvent('111111', { seq: 4, type: 'snapshot', memberId: 'captain',
    payload: { blob: 'y'.repeat(1000) }, at: 4 });
  cacheTeamEvent('111111', { seq: 5, type: 'profile', memberId: 'm1',
    payload: { name: '甲2' }, at: 5 });
  const pull = cachedTeamPull('111111', 0);
  ok(pull && JSON.stringify(pull.events.map((e) => e.seq)) === '[3,4,5]',
    'sidecar 缓存剪旧快照/profile 且增量完整');
  // 字节上限：单房灌大事件只留窗口内、旧 since 回落 core
  for (let i = 6; i < 40; i++) {
    cacheTeamEvent('222222', { seq: i, type: 'chat', memberId: 'm1',
      payload: { text: 'z'.repeat(500_000) }, at: i });
  }
  const big = teamEventCache.get('222222');
  ok(big.bytes <= 8_000_000, `单房缓存字节有上限（${big.bytes}）`);
  ok(cachedTeamPull('222222', 0) === null,
    '字节淘汰后旧 since 回落 core 不冒充完整');
  // 旧房淘汰：超过 8 间只留最近
  for (let i = 0; i < 12; i++) {
    cacheTeamEvent(`90000${i}`, { seq: 1, type: 'join', memberId: 'm1', at: i });
  }
  ok(teamEventCache.size <= 8, `缓存房间数有上限（${teamEventCache.size}）`);
}

// 7 源码断言：core deduped 副作用 / 本地限额 / join 校验 /
//    persist 直拼+防抖；panel 廉价签名/ready/好友/tick；
//    sidebar code 校验
{
  const main = r('memchain-core/src/main.rs');
  const collab = r('crates/memchain-team/src/collab.rs');
  const rooms = r('crates/memchain-team/src/rooms.rs');
  const panel = r('app/src/components/TeamPanel.tsx');
  const sidebar = r('app/src/components/Sidebar.tsx');
  ok(main.includes('!deduped && kind == "leave"')
    && main.includes('!deduped && kind == "kick"')
    && main.includes('!deduped && kind == "unban"'),
  'deduped push 副作用加 !deduped');
  ok(collab.includes('is_valid_member_id')
    && collab.includes('MAX_MEMBER_ID_CHARS')
    && rooms.includes('is_valid_member_id(member_id)')
    && main.includes('is_valid_member_id(&member_id)'),
  'join memberId 限长拒控制字符');
  ok(collab.includes('体积上限本地/远程同口径')
    && main.includes('kind == "chat" || kind == "announce"'),
  '队长本地 chat/announce/profile 体积同远程');
  ok(main.includes('fn team_state_line')
    && main.includes('profile_persist_debounced')
    && main.includes('team_persist_for_push'),
  'persist 不 parse 直拼 + profile 心跳防抖');
  ok(panel.includes('snapshotCheapSignature')
    && panel.includes('autoSnapAtRef.current = Date.now();\n      return { n: sessions.length'),
  '自动快照廉价签名先行 + skipped 更新 autoSnapAt');
  ok(panel.includes('readyOnlineCount') && panel.includes('isReadyOnline'),
    'ready 只算在线');
  ok(panel.includes('friendInviteAddress') && panel.includes('isFriendOnline'),
    '好友在线/邀请只认 peer.id');
  ok(panel.includes('大厅（没进房）') && panel.includes('5_000'),
    '大厅 nowTick 5s');
  ok(panel.includes('handoverSession(task,') && panel.includes('memberSnapshots'),
    '改派发布含上一位任务对话片段');
  ok(sidebar.includes('teamSideRaw.code === storeTeamCode')
    && sidebar.includes('在场快照只认当前房间 code'),
  'Sidebar presence/dissolved/assign 校验房间 code');
}

console.log(`team-audit-contract: ${n} checks passed`);
