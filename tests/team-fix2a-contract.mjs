// fix2-A 团队投屏/协作查错回归：选择器订阅防流式牵连、
// applyPull 无变化不写状态、心跳/邀请轮询不空转重渲染、
// 镜像发布延迟、投屏/聊天贴底滚动、分配导入并发去重、
// 接管按钮仅队长、队员备注本机口径。
// 运行：node tests/team-fix2a-contract.mjs
import { readFileSync } from 'node:fs';
const team = readFileSync(
  new URL('../app/src/components/TeamPanel.tsx', import.meta.url), 'utf8');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : (fail++, console.log('FAIL', n)); };

ok('选择器订阅不用整 store', team.includes('useAppStore(useShallow(')
  && !team.includes('const s = useAppStore();'));
ok('sessions 仅团队页订阅', team.includes(
  "sessions: st.panel === 'team' ? st.sessions : EMPTY_SESSIONS"));
ok('绑定对账走 sessionIdsKey', team.includes('s.sessionIdsKey.split')
  && team.includes("join('\\0')"));
ok('后台导入读 getState 真值', team.includes(
  'useAppStore.getState().sessions.find((x) => x.id === bound)'));
ok('applyPull 无新事件不 setEvents', team.includes(
  'if (merged.added > 0 || reset || r.truncated)'));
ok('applyPull 名单/seq 不变不 setTeam', team.includes(
  'JSON.stringify(team.members) !== JSON.stringify(r.members)'));
ok('心跳时钟门控', team.includes("panel === 'team'\n        || pendingTakeoverRef.current"));
ok('邀请轮询签名门控', team.includes(
  'JSON.stringify(prev) === JSON.stringify(list) ? prev : list'));
ok('镜像发布 5 秒检查 10 秒门控', team.includes(
  'Date.now() - autoSnapAtRef.current < 10_000')
  && team.includes('const iv = setInterval(tick, 5_000);'));
ok('MirrorMsgText memo', team.includes('const MirrorMsgText = memo('));
ok('投屏贴底滚动', team.includes('<StickScroll className="team-god-msgs"'));
ok('聊天贴底滚动+复合 key', team.includes(
  '<StickScroll className="team-chat"')
  && team.includes('key={`${m.from}:${m.id}`}'));
ok('本人投屏窗 memo 快照', team.includes('const myGodSnap = useMemo')
  && team.includes('id === myId ? myGodSnap'));
ok('接管按钮仅队长/本人', team.includes(
  "(id === myId || team.role === 'captain') && ("));
ok('ensure 并发合并', team.includes('ensureInFlightRef')
  && team.includes('const ensureTaskSessionImpl'));
ok('import 并发合并', team.includes('importInFlightRef')
  && team.includes('const importMirrorOnce'));
ok('队员备注本机存储+显示优先', team.includes(
  "const REMARKS_KEY = 'memchain-team-remarks'")
  && team.includes('remarks[id] || origName(id)'));
ok('无原生 alert', !/\balert\(/.test(team));
console.log(`team-fix2a ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
