// 0.4.73 分类坐中间整页 + 微信式聊天 + 朋友资料/我的
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : fail++; console.log(`${c ? 'ok ' : 'FAIL '}${n}`); };
const team = read('app/src/components/TeamPanel.tsx');
const panels = read('app/src/styles/panels.css');
const manifest = JSON.parse(read('update/manifest.json'));
ok('分类中间整页容器', team.includes('team-cat-page'));
ok('协作右抽屉已除', !team.includes('aria-label="协作抽屉"')
  && !team.includes('协作抽屉页签'));
ok('分类页在 deco 主列内', team.indexOf('team-cat-page')
  > team.indexOf('team-refactor-main'));
ok('分类选中隐藏房间主页', team.includes("!teamDrawer && teamView === 'home'"));
ok('添加队员小抽屉保留', team.includes('team-add-drawer'));
ok('微信左列表右聊天', team.includes('team-wx-list')
  && team.includes('team-wx-pane') && panels.includes('.team-wx{display:flex'));
ok('左列表群聊+好友行', team.includes('队伍群聊')
  && team.includes('team-wx-row') && team.includes('team-friend-badge'));
ok('左列表最后消息未读时间', team.includes('lastDm')
  && team.includes('team-wx-row time') === false
  && panels.includes('.team-wx-row time'));
ok('右聊天气泡输入发送', team.includes('team-wx-msgs')
  && team.includes('team-wx-send'));
ok('私信房内走中间聊天页', team.includes("setChatPeer(peerId)")
  && team.includes("setTeamDrawer('chat')"));
ok('朋友资料卡备注在线邀请', team.includes('team-profile-card')
  && team.includes('设置备注') && team.includes('邀请进房'));
ok('我的集成好友区可编辑', team.includes('team-my-card')
  && team.includes('我的昵称（队友可见）'));
ok('我的集成聊天左列顶部', team.includes('team-wx-me')
  && team.includes('我的资料'));
ok('申请在好友中间页处理', team.includes('好友申请')
  && team.includes('decideFriendRequest(r.id, true)'));
ok('好友按钮房内进中间页', team.includes("if (s.team) setTeamDrawer('friends')"));
ok('房间页含资料镜像', team.includes("teamDrawer === 'room' || teamDrawer === 'profile'")
  && team.includes("teamDrawer === 'room' || teamDrawer === 'mirror'"));
ok('wx 无边框选中蓝面', panels.includes('.team-wx-row.on')
  && panels.includes('border:none'));
ok('窄屏双栏改纵排', panels.includes('@media(max-width:860px)'));
ok('manifest 0.4.73', manifest.version === '0.4.73');
ok('installer 沿用 0.4.63', manifest.installer?.version === '0.4.63'
  && !!manifest.installer?.sha256
  && manifest.installer.url.includes('gh-proxy.com'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
