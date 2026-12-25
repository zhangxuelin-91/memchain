// 0.4.11 团队可靠性 + SLC 预算接线 + sidecar 迁 core policy 契约
// 前端镜像真跑 teamCollab.ts（与 Rust collab 同口径），后端
// 接线查真值落点（storage/core），不只查版本字符串。
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, rmSync } from 'node:fs';
const r = (p) => readFileSync(p, 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : (fail++, console.log('FAIL', name)); };

const curVer = JSON.parse(r('app/package.json')).version;
ok('version 五处统一', r('package.json').includes('"' + curVer + '"')
  && r('src-tauri/Cargo.toml').includes('version = "' + curVer + '"')
  && r('src-tauri/tauri.conf.json').includes('"' + curVer + '"')
  && r('sidecar/server.mjs').includes("const VERSION = '" + curVer + "'"));

// SLC 接线：storage 全库取数落库、core 提炼/rebalance/压力
ok('storage slc 三方法', r('crates/memchain-storage/src/store.rs')
  .includes('apply_slc_budget_layers')
  && r('crates/memchain-storage/src/store.rs').includes('rebalance_slc')
  && r('crates/memchain-storage/src/store.rs').includes('slc_pressure'));
ok('core 提炼全库预算', r('memchain-core/src/main.rs')
  .includes('apply_slc_budget_layers(&memchain_memory::SlcBudgetConfig::default())'));
ok('core rebalance 计划真值', r('memchain-core/src/main.rs')
  .includes('store.rebalance_slc(&config)')
  && r('memchain-core/src/main.rs').includes('reachedTarget'));
ok('slc 状态压力字段', r('memchain-core/src/routes.rs').includes('shouldRebalance')
  && r('app/src/lib/api.ts').includes('shouldRebalance'));

// sidecar 迁 core policy
ok('policy 限速+打码', r('memchain-core/src/policy.rs').includes('TeamCodeRateLimiter')
  && r('memchain-core/src/policy.rs').includes('masked_mcp_env_hint'));
ok('sidecar 只注入 remoteIp', r('sidecar/server.mjs').includes('remoteIp')
  && !r('sidecar/server.mjs').includes('teamCodeRateLimited'));

// 前端镜像行为（编译真跑）
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const outDir = '/tmp/mc-team-0407/compiled';
rmSync('/tmp/mc-team-0407', { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/teamCollab.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const tc = createRequire(`${ROOT}/app/package.json`)(`${outDir}/teamCollab.js`);
const ev = (seq, type, memberId, payload) =>
  ({ seq, type, memberId, payload, at: seq * 10 });

// 幽灵指派可认领、在册离线不被抢、聊天按发送者去重
{
  const st = tc.reduceTeamEvents([
    ev(1, 'join', 'm1', null), ev(2, 'join', 'm2', null),
    ev(3, 'task', 'captain', { taskId: 't1', title: '活', assignee: 'ghost' }),
    ev(4, 'task-status', 'm1', { taskId: 't1', status: 'doing' }),
    ev(5, 'task', 'captain', { taskId: 't2', title: '活2', assignee: 'm2' }),
    ev(6, 'task-status', 'm1', { taskId: 't2', status: 'doing' }),
    ev(7, 'chat', 'm1', { id: 'c1', text: '甲' }),
    ev(8, 'chat', 'm2', { id: 'c1', text: '乙' }),
    ev(9, 'chat', 'm1', { id: 'c1', text: '甲重发' }),
  ]);
  const t = (id) => st.tasks.find((x) => x.id === id);
  ok('幽灵指派认领', t('t1').assignee === 'm1' && t('t1').status === 'doing');
  ok('在册离线不被抢', t('t2').assignee === 'm2' && t('t2').status === 'todo');
  ok('聊天按发送者去重', st.chat.length === 2);
}
// 接管已完成不抹归属、转让守卫、退出立即离线、解散清态
{
  const log = [
    ev(1, 'join', 'm1', null), ev(2, 'join', 'm2', null),
    ev(3, 'profile', 'm1', { name: '小明', model: 'p / m' }),
    ev(4, 'ready', 'm1', { ready: true }),
    ev(5, 'task', 'captain', { taskId: 't1', title: '活', assignee: 'm1' }),
    ev(6, 'task-status', 'm1', { taskId: 't1', status: 'done' }),
    ev(7, 'takeover', 'captain', { taskId: 't1' }),
    ev(8, 'transfer', 'captain', { toMemberId: 'ghost' }),
    ev(9, 'transfer', 'captain', { toMemberId: 'captain' }),
    ev(10, 'transfer', 'captain', { toMemberId: 'm1' }),
    ev(11, 'transfer-accept', 'm1',
      { fromMemberId: 'm1', captainUrl: 'ftp://x', code: '654321' }),
    ev(12, 'transfer-accept', 'm1',
      { fromMemberId: 'm1', captainUrl: 'http://192.168.1.8:17890', code: '123' }),
  ];
  const st = tc.reduceTeamEvents(log);
  ok('已完成不接管', st.tasks[0].assignee === 'm1');
  ok('转让只挂真实成员', st.pendingTransfer?.toMemberId === 'm1');
  ok('畸形接任不迁移', st.transferAccept === null);
  const st2 = tc.reduceTeamEvents([...log, ev(13, 'leave', 'm1', {})]);
  ok('退出立即离线+pending作废', st2.profiles.m1.at === 0
    && st2.profiles.m1.name === '小明' && st2.pendingTransfer === null
    && !('m1' in st2.ready));
  const st3 = tc.reduceTeamEvents([...log, ev(13, 'dissolve', 'captain', null)]);
  ok('解散清 ready+pending', st3.dissolved
    && Object.keys(st3.ready).length === 0 && st3.pendingTransfer === null);
}
// 地址规范化新规则与 Rust lan 同口径
{
  const n = tc.normalizeCaptainUrl;
  ok('normalize 数字主机严格', n('999.168.1.5:17890') === null
    && n('192.168.1:17890') === null && n('192.168.01.5:17890') === null);
  ok('normalize 标签校验', n('..:17890') === null
    && n('.captain-pc:17890') === null && n('-captain-:17890') === null);
  ok('normalize 尾点规范化', n('captain-pc.:17890') === 'http://captain-pc:17890');
  ok('normalize 常规', n('192.168.1.5') === 'http://192.168.1.5:17890'
    && n('https://example.com') === 'https://example.com');
  ok('邀请码校验（自定义码口径）', tc.isValidTeamCode('654321') && tc.isValidTeamCode('012345')
    && tc.isValidTeamCode('TEAM-2026') && !tc.isValidTeamCode('123')
    && !tc.isValidTeamCode('-ABC') && !tc.isValidTeamCode('AB CD'));
}
console.log(`team-slc-0407 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
