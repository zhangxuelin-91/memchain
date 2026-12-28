// 0.7.1 组队界面契约：真游戏开房间（大厅/5 席位/准备/
// 房主/邀请好友+局域网检索加入，融入分配子对话/超级申请
// 全模型/镜像接管/队聊/好友）；删踢人再进开关与已移出
// 名单解封流程（踢后凭码可重进，后端黑名单同步改）；
// 默认界面不出现 IP 输入/显示（手动地址只在高级折叠）。
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
const panel = read('app/src/components/TeamPanel.tsx');
const collab = read('app/src/lib/teamCollab.ts');
const css = read('app/src/styles/panels.css');
const rooms = read('crates/memchain-team/src/rooms.rs');
const rcollab = read('crates/memchain-team/src/collab.rs');
const core = read('memchain-core/src/main.rs');
const side = read('sidecar/server.mjs');
let pass = 0, fail = 0;
const t = (n, ok) => { ok ? pass++ : fail++; console.log((ok ? 'ok ' : 'FAIL ') + n); };

// 大厅 / 席位 / 准备 / 房主
t('大厅五席位预览+流程', panel.includes('team-lobby-seats')
  && panel.includes('组队大厅') && panel.includes('team-lobby-steps')
  && panel.includes('MAX_TEAM_SLOTS'));
t('房内游戏房间席位+房主标识', panel.includes('游戏房间 · 席位')
  && panel.includes('房主 · 队长') && panel.includes('team-slots'));
t('准备按钮与全员准备', panel.includes('team-ready-btn')
  && panel.includes('全员已准备') && panel.includes("'ready'"));
t('空位加号邀请（房主）', panel.includes('team-slot-plus')
  && panel.includes('setAddDrawerOpen(true)'));
t('只填房间码局域网检索加入', panel.includes('查找并加入')
  && panel.includes('findAndJoin') && panel.includes('roomHash'));
t('邀请好友抽屉好友/历史/附近', panel.includes('team-add-tabs')
  && panel.includes("setAddTab('nearby')")
  && panel.includes('loadDiscover'));

// 融入快捷操作
t('房间快捷栏六入口', panel.includes('team-room-actions')
  && panel.includes('邀请好友') && panel.includes('分配子对话')
  && panel.includes('超级申请 · 全模型')
  && panel.includes('镜像 / 接管') && panel.includes('队聊'));
t('超级申请房内直达当前对话', panel.includes('openSuperFromRoom')
  && panel.includes('setSuperPanel({ sessionId: cur.id'));
t('超级一键申请全部模型', panel.includes('一键申请全部模型')
  && panel.includes('sendSuperRequest'));
t('分配子对话抽屉', panel.includes("setTeamDrawer(\n                team.role === 'captain' ? 'assign' : 'tasks')")
  || panel.includes("'assign'"));
t('镜像接管上帝视角', panel.includes("setTeamView('god')")
  && panel.includes('takeoverMember'));
t('队聊与好友抽屉', panel.includes("setTeamDrawer('chat')")
  && panel.includes("setTeamDrawer('friends')"));

// 删解封流程 / 黑名单
t('界面无已移出名单/解除移出', !panel.includes('已移出名单')
  && !panel.includes('解除移出') && !panel.includes('bannedIds'));
t('界面不发 unban 事件', !panel.includes("roomAction('unban'")
  && !panel.includes("'unban'"));
t('踢人提示凭码可重进', panel.includes('他凭房间码可重新加入'));
t('TS 归约 kick 不拉黑', !collab.includes('st.banned.push')
  && collab.includes('kick 只移出不拉黑'));
t('Rust 归约 kick 不拉黑', !rcollab.includes('st.banned.push')
  && rcollab.includes('kick 只移出不拉黑'));
t('rooms 踢人不写黑名单', rooms.includes('r.banned.clear()')
  && !rooms.includes('r.banned.push'));
t('rooms is_banned 恒 false 兼容', rooms.includes('pub fn is_banned(&self, _code: &str, _member_id: &str) -> bool {\n        false'));
t('rooms 旧落盘 banned 恢复清空', rooms.includes('旧落盘 banned 清空')
  || rooms.includes('旧版黑名单一律清空'));
t('core join 无 team_banned 拦截', !core.includes('err_reason(403, "team_banned"'));
t('core 显式加入清墓碑放行', core.includes('if explicit_join {')
  && core.includes('rooms.clear_departed(&code, &member_id);'));
t('core 踢后自动同步墓碑 team_left', core.includes('退出/被踢墓碑'));
t('sidecar 缓存 kick 不写黑名单', !side.includes('c.banned = [...c.banned')
  && side.includes('踢人只移出不拉黑'));

// 默认界面无 IP 输入/显示
t('无 LanAddressBlock 地址块', !panel.includes('LanAddressBlock'));
t('无 IP 示例占位', !panel.includes('192.168.'));
t('邀请文本只带房间码', panel.includes('只填房间码点「查找并加入」')
  && !panel.includes('队长机地址：${'));
t('邀请横幅不显示队长机地址', !panel.includes('队长机 {inv.captainUrl}'));
t('房间抽屉不显示队长机地址', !panel.includes('队长机 ${team.captainUrl}'));
t('好友/附近列表不显示地址', !panel.includes('<small>{f.address')
  && !panel.includes('{peer.address}{peer.port'));
t('手动地址只在高级折叠', (panel.match(/team-advanced/g) || []).length >= 2
  && panel.includes('<summary>高级：手动地址加入')
  && panel.includes('<summary>高级：按地址添加'));
t('高级折叠默认关闭（无 open 属性）',
  !/<details className="team-advanced" open/.test(panel));

// 布局守卫
t('hidden 守卫', css.includes('.team-lobby[hidden]')
  && css.includes('display:none!important'));
t('大厅/快捷栏 grid minmax 防塌',
  css.includes('grid-template-columns:repeat(5,minmax(0,1fr))')
  && css.includes('grid-template-columns:repeat(6,minmax(0,1fr))'));
t('窄屏席位/快捷栏折行', css.includes('@media(max-width:900px)')
  && css.includes('.team-room-actions{grid-template-columns:repeat(3,minmax(0,1fr))}'));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
