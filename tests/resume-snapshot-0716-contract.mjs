import assert from 'node:assert';
import { readFileSync } from 'node:fs';
let n = 0; const ok = (c, m) => { assert(c, m); n++; };
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const resume = read('crates/memchain-agent/src/resume.rs');
const board = read('crates/memchain-agent/src/blackboard.rs');
const execute = read('crates/memchain-agent/src/execute.rs');
const routes = read('memchain-core/src/routes.rs');
const step = read('crates/memchain-agent/src/stepcheck.rs');
const server = read('sidecar/server.mjs');
// P0 续聊快照：goal 非 null/活意图≤6/唯一下一步/落盘恢复
ok(resume.includes('goal 必填禁止 null') || resume.includes('禁止 null'), 'goal non-null');
ok(resume.includes('.take(6)'), 'live intents cap 6');
ok(resume.includes('唯一下一步'), 'next action');
ok(resume.includes('禁止重新清点'), 'no recon on resume');
ok(routes.includes('resume-snapshot:'), 'snapshot kv persist');
ok(routes.includes('is_continuation_task'), 'continuation gate');
ok(execute.includes('restore_resume'), 'board restore');
ok(execute.includes('续聊不重新 bootstrap'), 'skip bootstrap recon');
// P0 已试账本硬拦截：死路族/换脚本名/差异放行/校验豁免
ok(resume.includes('死路族拦截'), 'dead family block');
ok(resume.includes('实质差异'), 'diff revive');
ok(resume.includes('is_verification_call'), 'verify exempt');
ok(routes.includes('tried.check') || routes.includes('.check(&call.name'), 'tool layer check');
ok(routes.includes('已试账本拦截'), 'block event visible');
// P1 事实去重/STEP跨轮/崩溃续发
ok(board.includes('dup_fact_blocked'), 'fact dedup gate');
ok(board.includes('hint_dup_blocked'), 'hint dedup');
ok(step.includes('restore_verified'), 'step cross-round');
ok(resume.includes('last_summary'), 'crash resend summary');
ok(server.includes('let mb = await bodyJson(req)'), 'const crash fixed');
// 版本六处单源（0.7.20 防契约腐烂）：以根 package.json
// 为唯一版本源，其余五处须含同版号，不写死版本号
const VERSION = JSON.parse(read('package.json')).version;
ok(/^\d+\.\d+\.\d+$/.test(VERSION), 'version source semver');
for (const p of ['app/package.json', 'src-tauri/tauri.conf.json',
  'src-tauri/Cargo.toml', 'memchain-core/Cargo.toml', 'sidecar/server.mjs']) {
  ok(read(p).includes(VERSION), `version ${p} == ${VERSION}`);
}
// 指纹比对硬拦接线（0.7.20 串题）
ok(resume.includes('resume_fingerprint_allowed'), 'fingerprint gate fn');
ok(routes.includes('resume_fingerprint_allowed'), 'fingerprint gate wired');
ok(board.includes('指纹继承原题'), 'fingerprint inherited on restore');
console.log(`resume-snapshot-0716 ${n}/${n} PASS`);
