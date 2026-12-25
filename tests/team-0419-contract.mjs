// 团队缺陷 0.4.19 回归：leave 墓碑防自动补 join 复活、
// 子任务交接（addSubtask 发布快照/父任务复检/改派接管
// 连带子任务）、交接 extra 内容判新旧（不比跨机时钟）、
// 分配撞幂等键 deduped 复检、好友重装换 peer.id 刷新。
// Rust 行为由 cargo test -p memchain-team / memchain-core
// 覆盖，这里验 TS 真跑 + 源码口径。
// 运行：node tests/team-0419-contract.mjs
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { rmSync } from 'node:fs';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const r = (p) => fs.readFileSync(`${ROOT}/${p}`, 'utf8');
let n = 0;
const ok = (c, m) => { assert(c, m); n++; };

const outDir = '/tmp/mc-team-0419/compiled';
rmSync('/tmp/mc-team-0419', { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/teamCollab.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const tc = createRequire(`${ROOT}/app/package.json`)(`${outDir}/teamCollab.js`);
const sess = (id, title, updated, texts) => ({
  id, title, goal: '', parent: null, updated,
  messages: texts.map((text) => ({ role: 'user', text })), nodes: [],
});

// 1 交接 extra 内容判新旧：队员时钟慢 10 分钟，真进度
// updated 更小也不被队长本机旧版判旧丢弃
{
  const task = { title: '活', assignee: 'm1', childSessionId: 'c1' };
  const snaps = { m1: { kind: 'snapshot', at: 1, sessions: [
    sess('c1', '活', 1000, ['开头', '队员进度']),
  ] } };
  // 队长本机版 updated 大得多（时钟快）但只有开头一条
  const captainLocal = sess('c1', '活', 999999, ['开头']);
  const frag = tc.handoverSession(task, snaps, captainLocal);
  ok(frag && frag.messages.length === 2,
    '时钟偏差下真进度不被 updated 判旧');
  // 队长本机版已包含队员末条 -> 不摘（进度已回流）
  const captainDone = sess('c1', '活', 5, ['开头', '队员进度', '队长续']);
  ok(tc.handoverSession(task, snaps, captainDone) === null,
    '本机已包含 extra 末条不摘');
  // merge：本机包含末条才摘除注册表，只 updated 大不摘
  let reg = tc.mergeHandoverExtras([], [frag], { c1: captainLocal });
  ok(reg.length === 1, '本机未包含末条 extra 保留并入');
  reg = tc.mergeHandoverExtras(reg, [], { c1: captainDone });
  ok(reg.length === 0, '本机包含末条后 extra 摘除');
  // 旧 extra（条数少）不覆盖新 extra，哪怕 updated 大
  const stale = sess('c1', '活', 888888, ['开头']);
  reg = tc.mergeHandoverExtras([frag], [stale], {});
  ok(reg[0].messages.length === 2, '内容少的旧 extra 不覆盖');
  // shouldImportBoundProgress 内容口径
  ok(tc.shouldImportBoundProgress({
    boundUpdated: 999999, snapshotUpdated: 1000, snapshotMessages: 2,
    boundSession: captainLocal, snapshotSession: frag,
  }) === true, '快照进度多于本机绑定版即导入（不看时钟）');
  ok(tc.shouldImportBoundProgress({
    boundUpdated: 5, snapshotUpdated: 999999, snapshotMessages: 2,
    boundSession: captainDone, snapshotSession: frag,
  }) === false, '本机已包含快照进度不重复导入');
  ok(tc.sessionContainsProgress(captainDone, frag)
    && !tc.sessionContainsProgress(captainLocal, frag),
  'sessionContainsProgress 末条+条数判定');
}

// 2 未完成子任务后代：递归、已完成不连带、seq 序
{
  const t = (id, parentTaskId, status, seq, assignee = 'm1') => ({
    id, title: id, assignee, status, parentTaskId,
    parentSessionTitle: '', parentSessionId: '', childSessionId: '',
    createdBy: 'm1', seq,
  });
  const tasks = [
    t('p', '', 'doing', 1), t('s1', 'p', 'doing', 2),
    t('s2', 'p', 'done', 3), t('s3', 's1', 'todo', 4),
    t('other', '', 'todo', 5),
  ];
  const subs = tc.unfinishedDescendants(tasks, 'p');
  ok(subs.map((x) => x.id).join() === 's1,s3',
    '连带未完成子/孙任务，已完成与无关任务不连带');
}

// 3 好友重装换 peer.id：同昵称+同地址后到者刷新绑定
{
  const friends = tc.sanitizeFriends([
    { id: 'f1', name: '甲', address: 'http://192.168.1.8:17890', memberId: 'peer-old' },
    { id: 'f2', name: '甲', address: '192.168.1.8', memberId: 'peer-new' },
  ]);
  ok(friends.length === 1 && friends[0].memberId === 'peer-new'
    && friends[0].id === 'f1', '重装换 peer.id 刷新旧绑定保留后到者');
  // 后到者无 memberId 不冲掉已有绑定
  const kept = tc.sanitizeFriends([
    { id: 'f1', name: '甲', address: 'http://192.168.1.8:17890', memberId: 'peer1' },
    { id: 'f2', name: '甲', address: 'http://192.168.1.8:17890', memberId: '' },
  ]);
  ok(kept.length === 1 && kept[0].memberId === 'peer1',
    '未绑定后到者不冲掉已绑定');
  // 同地址不同昵称不同 memberId 是同机两位好友，保留
  const two = tc.sanitizeFriends([
    { id: 'f1', name: '甲', address: 'http://192.168.1.8:17890', memberId: 'peer1' },
    { id: 'f2', name: '乙', address: 'http://192.168.1.8:17890', memberId: 'peer2' },
  ]);
  ok(two.length === 2, '同机两位好友不合并');
}

// 4 源码口径：墓碑 / 子任务 / deduped / 好友刷新
const rooms = r('crates/memchain-team/src/rooms.rs');
const remote = r('crates/memchain-team/src/remote.rs');
const main = r('memchain-core/src/main.rs');
const routes = r('memchain-core/src/routes.rs');
const api = r('app/src/lib/api.ts');
const panel = r('app/src/components/TeamPanel.tsx');
const sidebar = r('app/src/components/Sidebar.tsx');

ok(rooms.includes('pub departed') && rooms.includes('leave_member')
  && rooms.includes('is_departed') && rooms.includes('clear_departed'),
'rooms 退出墓碑 departed/leave_member/is_departed');
ok(main.includes('"team_left"') && main.includes('explicitJoin')
  && main.includes('leave_member(&code, &member)')
  && main.includes('\\"departed\\":{'),
'core join 墓碑把关+leave 记墓碑+落盘 departed');
ok(remote.includes('mirror_wait_explicit')
  && remote.includes('join_body["explicitJoin"]')
  && remote.includes('补 join 是自动同步行为，永不带 explicitJoin'),
'remote 补 join 不带 explicitJoin、手动才带');
ok(routes.includes('explicit_join') && routes.includes('mirror_wait_explicit'),
'routes mirror 透 explicitJoin');
ok(api.includes('explicitJoin?: boolean')
  && api.includes("'team_left'") && api.includes('teamPushDetailed')
  && api.includes('deduped: d.deduped === true'),
'api explicitJoin/team_left/deduped 回传');
ok(panel.includes('leavingRef.current = true')
  && panel.includes('explicitJoin: true')
  && panel.includes('setSyncEpoch'),
'前端 leave 先停同步+手动 join 带 explicitJoin+失败重启');
ok(panel.includes('checkParent()')
  && panel.includes('父任务刚已改派给别人，子任务没建')
  && panel.includes('立即发布含子对话的快照'),
'addSubtask 父任务复检+成功后发布快照');
ok(panel.includes('prepareCascade') && panel.includes('pushCascade')
  && panel.includes('unfinishedDescendants')
  && panel.includes('连带 ${cascadeN} 个未完成子任务')
  && sidebar.includes('requestTeamCascade'),
'改派/接管连带未完成子任务');
ok(panel.includes('任务对话内容不在队长快照里')
  && panel.includes('这次只交接了标题'),
'publishTaskSnapshot 无内容明确警告');
ok(panel.includes('pushed.deduped')
  && panel.includes('分派撞了幂等键')
  && sidebar.includes('pushed.deduped')
  && sidebar.includes('分配撞了幂等键'),
'分配撞幂等键复检 assignee 改发 reassign/报错');
ok(panel.includes('好友重装换 peer.id')
  && panel.includes('旧绑定 peer'),
'friendOfPeer 同地址旧 peer 不新鲜刷新 memberId');

console.log(`team-0419 contract: ${n} checks passed`);
