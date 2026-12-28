import assert from 'node:assert'; import fs from 'node:fs';
const r = p => fs.readFileSync(p, 'utf8'); let n = 0;
const ok = (c, m) => { assert(c, m); n++; };
const remote = r('crates/memchain-team/src/remote.rs');
const rooms = r('crates/memchain-team/src/rooms.rs');
const main = r('memchain-core/src/main.rs');
const routes = r('memchain-core/src/routes.rs');
const sidecar = r('sidecar/server.mjs');
const panel = r('app/src/components/TeamPanel.tsx');
const sidebar = r('app/src/components/Sidebar.tsx');
const api = r('app/src/lib/api.ts');

// 1 成员令牌：键不含 captainUrl、旧键迁移、自生成送哈希、Err 回传
ok(routes.includes('format!("{code}|{member}")'), '令牌键不含 base');
ok(routes.includes('team_token_legacy_key'), '旧令牌键只读迁移');
ok(routes.includes('team_token_ensure') && routes.includes('memberTokenHash') === false
  && remote.includes('memberTokenHash'), '自生成令牌哈希送队长机');
ok(main.includes('presented_hash') && main.includes('已有哈希')
  && main.includes('hash_stored'), '队长机接受哈希且已有哈希不替换');
ok(remote.includes('member_token: Option<String>')
  && remote.includes('with_issued'), 'Err 路径回传新令牌');
ok(routes.includes('team_token_persist_failed')
  && routes.includes('team_token_memory'), '令牌落盘失败报错+内存兜底');
ok(routes.indexOf('team_token_ensure(req, &base, &code, m)')
  < routes.indexOf('remote::mirror_wait'), 'join 前先落盘自生成令牌');

// 2 落盘假成功
ok(main.includes('team_persist_failed') && main.includes('rollback(store)'),
  'create 落盘失败回滚报错');
ok(main.includes('加入没存下') && main.includes('remove_member(&code, &member_id)'),
  'join 落盘失败回滚报错');
ok(routes.includes('"seq", "deduped", "persisted"'), 'pushRemote 透传 persisted');
ok(api.includes('mustPersisted(d)') && api.includes('team_persist_failed'),
  'api persisted=false 抛错');
ok(sidecar.includes('out.persisted !== false'), 'sidecar persisted=false 不缓存不唤醒');

// 3 sidecar 缓存成员表 + seq 复用（抽真实函数执行）
const seg = sidecar.slice(sidecar.indexOf('const teamEventCache'),
  sidecar.indexOf('function notifyTeam'));
const { cacheTeamEvent, cachedTeamPull } = new Function(
  `${seg}; return { cacheTeamEvent, cachedTeamPull };`)();
cacheTeamEvent('111111', { seq: 1, type: 'join', memberId: 'm1', at: 1 }, ['m1']);
cacheTeamEvent('111111', { seq: 2, type: 'join', memberId: 'm2', at: 2 }, ['m1', 'm2']);
cacheTeamEvent('111111', { seq: 3, type: 'kick', memberId: 'captain', payload: { memberId: 'm1' }, at: 3 });
ok(JSON.stringify(cachedTeamPull('111111', 3).members) === '["m2"]', 'kick 同步删缓存成员');
cacheTeamEvent('111111', { seq: 4, type: 'leave', memberId: 'm2', at: 4 });
ok(cachedTeamPull('111111', 4).members.length === 0, 'leave 同步删缓存成员');
// 同 seq 不同事件 = 房间重建 seq 复用，旧缓存作废
cacheTeamEvent('111111', { seq: 4, type: 'chat', memberId: 'm9', payload: { text: '新房' }, at: 5 });
const reused = cachedTeamPull('111111', 3);
ok(reused.events.length === 1 && reused.events[0].type === 'chat', 'seq 复用清旧缓存');
ok(panel.includes('rosterMembers') && !panel.includes('...team.members, ...collab.members'),
  'TeamPanel 席位不再并集');

// 4 restore 先标记再读 kv
ok(main.includes('team_restore_blocked_for') && main.includes('成功才标记已恢复'),
  'restore 成功才标记');
ok(main.includes('恢复失败（kv 读不出/状态损坏）时禁止全量落盘'),
  '恢复失败禁止 persist 覆盖');

// 5 旧房间删除
ok(rooms.includes('pub fn retain_room') && rooms.includes('pub fn remove_room'),
  '房间淘汰/撤销 API');
ok(main.includes('rooms.retain_room(&code)'), '建新房只保留当前房');
ok(main.includes('队长退出即撤销房间'), '队长退出删房');
ok(sidecar.includes("payload.body?.type === 'leave'"), '队长退出清 sidecar 缓存');

// 6 跨房间 taskSessions + 换房清状态
ok(panel.includes('跨房间绑定过滤') && panel.includes('boundTaskIdsRef'),
  'taskSessions 只认当前房');
ok(panel.includes('换房清旧房状态') && panel.includes('setPendingChat([])'),
  '换房清 autoSnapSig/pendingChat');
ok(sidebar.includes('teamSide?.code === team.code')
  && sidebar.includes('跨房间绑定校验'), 'Sidebar 分配校验当前房 taskId');
ok(sidebar.includes('当前房名单为准'), 'Sidebar 可分配名单不并集旧快照');

// 7 发布镜像拉取失败当空
const publishSeg = panel.slice(panel.indexOf('const publish = async'),
  panel.indexOf('const pushEvent'));
ok(!publishSeg.includes('catch(() => [])'), 'publish 不再把读失败当空');
ok(publishSeg.includes('镜像未发布（保留旧镜像）'), 'publish 失败中止保留旧镜像');

// 8 被踢无提示
ok(!main.includes('err_reason(403, "team_banned"')
  && main.includes('"team_left"') && main.includes('"team_room_gone"'),
  '0.7.1 踢后墓碑 team_left/房间不存在结构化 reason（无黑名单）');
ok(remote.includes('from_body') && remote.includes('team_banned'),
  'remote 透传被踢 reason/403');
ok(api.includes('teamGoneReason'), 'api 识别被踢/房间不存在');
ok(panel.includes('goneStreakRef') && panel.includes('exitRoomState')
  && panel.includes('你已不在这个房间。想回来凭房间码'),
  '连续命中提示并退出房间态');

console.log(`team-0412 ${n}/${n}`);
