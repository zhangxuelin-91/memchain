// 0.4.70 好友系统契约：抽屉左 deco 三页签 / 好友按钮申请
// 列表 / 私信 / 右击加好友 / sidecar 传输层
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
const team = read('app/src/components/TeamPanel.tsx');
const api = read('app/src/lib/api.ts');
const side = read('sidecar/server.mjs');
const css = read('app/src/styles/panels.css');
const app = read('app/src/App.tsx');
let pass = 0, fail = 0;
const t = (n, ok) => { ok ? pass++ : fail++; console.log((ok ? 'ok ' : 'FAIL ') + n); };
t('抽屉左侧 deco 三页签好友/历史/附近',
  team.includes('team-add-tabs')
  && team.includes("setAddTab('friends')")
  && team.includes("setAddTab('history')")
  && team.includes("setAddTab('nearby')"));
t('三页签分开不堆叠', !team.includes('team-drawer-group')
  && team.includes("addTab === 'friends'")
  && team.includes("addTab === 'history'")
  && team.includes("addTab === 'nearby'"));
t('左 deco 光束右往左', app.includes('.team-add-tabs')
  && app.includes("box.classList.contains('team-add-tabs')"));
t('页签无边框选中蓝面', css.includes('.team-add-tabs button{border:none')
  && css.includes('.team-add-tabs button.on'));
t('右上好友按钮带红点数', team.includes('team-friend-btn')
  && team.includes('team-friend-badge')
  && team.includes('friendBadge'));
t('好友面板三页签好友/申请/私信',
  team.includes('team-friend-panel')
  && team.includes("setFriendTab('requests')")
  && team.includes("setFriendTab('dm')"));
t('申请列表同意拒绝', team.includes('decideFriendRequest(r.id, true)')
  && team.includes('decideFriendRequest(r.id, false)'));
t('私信窗口发送与历史', team.includes('team-dm-list')
  && team.includes('sendDm') && team.includes('teamFriendDmSend'));
t('未读顶部彩色弹窗', team.includes("pushTeamToast('friend'")
  && css.includes('.team-alert.kind-friend'));
t('新申请顶部弹窗查看申请', team.includes('查看申请')
  && team.includes('想加你为好友'));
t('房间右击加好友/私信', team.includes('addMemberFriend(ctxTarget)')
  && team.includes("'私信' : '加好友'"));
t('附近加好友走真申请', team.includes('sendFriendRequest(')
  && api.includes('/api/team/friend-request-send'));
t('好友可直接邀请进房', team.includes('inviteFriend(f)')
  && team.includes('邀请进房'));
t('sidecar 好友传输层落盘', side.includes('[friends:start]')
  && side.includes('team-friends.json')
  && side.includes('renameSync'));
t('LAN 收件放行申请/同意/私信',
  side.includes("path === '/api/team/friend-request'")
  && side.includes("path === '/api/team/friend-accepted'")
  && side.includes("path === '/api/team/friend-dm'"));
t('私信只收已同意好友', side.includes('还不是好友，先加好友对方同意后才能私信'));
t('冒名同意回执拦截', side.includes('没有向这位发过好友申请'));
t('目标地址只许局域网', side.includes('friendLanUrl'));
t('发送失败明示不假成功', team.includes('私信没发出去')
  && team.includes('好友申请没发出去'));
t('五处版本号 0.4.70',
  read('package.json').includes('"version": "0.4.70"')
  && read('app/package.json').includes('"version": "0.4.70"')
  && read('src-tauri/Cargo.toml').includes('version = "0.4.70"')
  && read('src-tauri/tauri.conf.json').includes('"version": "0.4.70"')
  && side.includes("const VERSION = '0.4.70'"));
console.log(`${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
