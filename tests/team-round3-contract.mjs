// 忆链第3轮团队深挖契约（2026-12-27）：静态口径防回退。
// 真进程行为见 tests/team-round3-e2e.mjs。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const r = (p) => readFileSync(join(ROOT, p), 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  cond ? pass++ : fail++;
};
const panel = r('app/src/components/TeamPanel.tsx');
const collabTs = r('app/src/lib/teamCollab.ts');
const collabRs = r('crates/memchain-team/src/collab.rs');
const discoverRs = r('crates/memchain-team/src/discover.rs');
const libRs = r('crates/memchain-team/src/lib.rs');
const mainRs = r('memchain-core/src/main.rs');
const routesRs = r('memchain-core/src/routes.rs');

// 附近发现：立即广播/组播/发送失败 hint/地址不回退回环
ok('发现立即广播 announce_now', discoverRs.includes('pub fn announce_now')
  && routesRs.includes('service.announce_now()'));
ok('发现组播并行通路', discoverRs.includes('DISCOVERY_MULTICAST')
  && discoverRs.includes('join_multicast_v4'));
ok('信标发送失败进 hint', discoverRs.includes('信标发不出去')
  && discoverRs.includes('send_failures'));
ok('peer 地址不回退回环', discoverRs.includes('peer_address_not_downgraded_to_loopback'));
ok('发现轮询 3 秒', panel.includes('void loadDiscover();\n    }, 3_000)'));
ok('防火墙排查文案', panel.includes('允许访问') && panel.includes('专用网络'));

// 投屏延迟：4 秒门控 + store 订阅触发
ok('自动快照 4 秒门控', panel.includes('const wait = 4_000'));
ok('对话变化订阅触发快照', panel.includes('useAppStore.subscribe'));

// 聊天附件双端同口径
ok('聊天附件上限双端同值', collabTs.includes('CHAT_ATTACHMENT_MAX_BYTES = 180_000')
  && collabRs.includes('CHAT_ATTACHMENT_MAX_BYTES: usize = 180_000'));
ok('纯附件聊天放行双端', collabRs.includes('authorize_push_ex')
  && routesRs.includes('authorize_push_ex') && mainRs.includes('authorize_push_ex'));
ok('聊天附件 UI', panel.includes('pickChatAttachment')
  && panel.includes('待发附件'));

// 分配附件随快照
ok('快照附件提取/落盘', collabTs.includes('extractSnapshotFilePaths')
  && panel.includes('sess.files = files')
  && panel.includes('isSafeTeamFilePath(f.path)'));

// 队长掉线暂停提示（不自动建房劈房）
ok('队长掉线暂停提示', panel.includes('协同已暂停')
  && panel.includes('syncFailStreak >= 3'));

// 用量实时：心跳 5 秒 + busy + 版本
ok('心跳 5 秒', collabTs.includes('HEARTBEAT_MS = 5_000'));
ok('用量 busy 双端', collabTs.includes('busy: u.busy === true')
  && collabRs.includes('pub busy: bool'));
ok('profile 版本上报', panel.includes('version: myVersion()')
  && collabTs.includes('version: str(p.version)'));

// 房间码防猜：慢哈希 + 限流清零
ok('roomHash PBKDF2 慢哈希', libRs.includes('ROOM_CODE_HASH_ITERATIONS: u32 = 50_000')
  && panel.includes("salt: new TextEncoder().encode('memchain-room-find-v2')")
  && panel.includes('iterations: 50_000'));
ok('慢哈希按码缓存', routesRs.includes('慢哈希按码缓存'));
ok('成功 join 清错码计数', mainRs.includes('note_team_code_success'));

// 跨版本提示
ok('captainVersion 下发', mainRs.includes('"captainVersion"')
  && panel.includes('版本不一致：队长机'));
ok('队员版本显示', panel.includes('版本不一致'));

// 满员/重连既有口径不回退
ok('满员上限 4 队员', collabRs.includes('MAX_TEAM_MEMBERS: usize = 4'));
ok('重连去重键', mainRs.includes('explicit:{member}:'));

console.log(`\nround3 contract: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
