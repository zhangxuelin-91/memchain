// 团队审计第三轮回归：ready 剪枝（Rust rooms 与 TS merge
// 同口径）归约等价 / 远程请求不跟随重定向 / kick 带空白
// 注册表 trim。Rust 侧行为由 cargo test 覆盖，这里验 TS
// 镜像与源码口径一致。
// 运行：node tests/team-audit3-contract.mjs
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { rmSync } from 'node:fs';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const r = (p) => fs.readFileSync(`${ROOT}/${p}`, 'utf8');
let n = 0;
const ok = (c, m) => { assert(c, m); n++; };

const outDir = '/tmp/mc-team-audit3/compiled';
rmSync('/tmp/mc-team-audit3', { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/teamCollab.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const tc = createRequire(`${ROOT}/app/package.json`)(`${outDir}/teamCollab.js`);
const ev = (seq, type, memberId, payload) =>
  ({ seq, type, memberId, payload, at: seq * 10 });

// 1 ready 刷屏剪枝：每人只留最新，归约与全量一致
{
  const log = [ev(1, 'join', 'm1', null)];
  for (let i = 0; i < 50; i++) {
    log.push(ev(2 + i, 'ready', 'm1', { ready: i % 2 === 0 }));
  }
  log.push(ev(52, 'chat', 'm1', { id: 'c1', text: 'hi' }));
  const merged = tc.mergeTeamEvents([], log);
  ok(merged.events.filter((e) => e.type === 'ready').length === 1,
    'ready 每人只留最新');
  ok(merged.cursor === 52, '剪枝不回退游标');
  assert.deepStrictEqual(
    tc.reduceTeamEvents(merged.events).ready,
    tc.reduceTeamEvents(log).ready);
  n++;
}

// 2 ready 剪枝跨 dissolve/leave 等价（冻结期 ready 不复活、
// 解散清准备态、退出删准备态）
{
  const cases = [
    // 准备 -> 解散 -> 重开：空
    [ev(1, 'ready', 'm1', { ready: true }),
     ev(2, 'dissolve', 'captain', null),
     ev(3, 'reopen', 'captain', null)],
    // 准备 -> 解散 -> 冻结期改 ready -> 重开：仍空
    [ev(1, 'ready', 'm1', { ready: true }),
     ev(2, 'dissolve', 'captain', null),
     ev(3, 'ready', 'm1', { ready: true }),
     ev(4, 'reopen', 'captain', null)],
    // 准备 -> 退出：删
    [ev(1, 'join', 'm1', null),
     ev(2, 'ready', 'm1', { ready: true }),
     ev(3, 'leave', 'm1', {})],
    // 解散重开后重新准备：生效
    [ev(1, 'ready', 'm1', { ready: true }),
     ev(2, 'dissolve', 'captain', null),
     ev(3, 'reopen', 'captain', null),
     ev(4, 'ready', 'm1', { ready: false })],
  ];
  for (const [i, log] of cases.entries()) {
    const merged = tc.mergeTeamEvents([], log);
    assert.deepStrictEqual(
      tc.reduceTeamEvents(merged.events).ready,
      tc.reduceTeamEvents(log).ready,
      `case ${i} ready 剪枝归约等价`);
    n++;
  }
}

// 3 源码口径：远程客户端不跟随重定向（LAN 校验/token
// 不被 307 带出局域网）；rooms ban/unban/remove trim
{
  const remote = r('crates/memchain-team/src/remote.rs');
  ok(remote.includes('Policy::none()'),
    'reqwest 客户端不跟随重定向');
  const rooms = r('crates/memchain-team/src/rooms.rs');
  ok(rooms.includes('"\\"ready\\""'),
    'rooms 剪枝含 ready（与 TS merge 同口径）');
  const banAt = rooms.indexOf('pub fn ban_member');
  ok(rooms.slice(banAt, banAt + 300).includes('.trim()'),
    'ban_member trim 与归约同口径');
}

console.log(`team-audit3-contract: ${n} ok`);
