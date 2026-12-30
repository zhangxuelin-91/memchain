// 0.7.19 P0：绕过内核/接地子串/版本不一致回归
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { makeSuperBoard, commandClass, toolOutputVerified } from '../sidecar/super-board.mjs';
let n = 0; const ok = (c, m) => { assert(c, m); n++; };
// 改名 checker 自印、链式 echo、curl 自控、自写 pytest 均不接地
ok(commandClass('run_command', 'python checker.py flag{x}') === 'other', 'renamed checker');
ok(commandClass('run_command', 'python solve.py; echo checker') === 'self', 'chained echo');
ok(commandClass('run_command', 'curl https://x/submit -d flag=x') === 'self', 'curl echo');
ok(!toolOutputVerified('correct flag{x}', 'run_command', 'python checker.py'), 'no substring trust');
// 附件 checker 未改接地；本轮写过后不接地
let b = makeSuperBoard('ctf 附件 checker.py 拿 flag');
b.recordToolEvent({ source: '路1', name: 'run_command', args: 'python checker.py flag{real_1}',
  output: 'flag{real_1} correct' });
ok(b.toolEvents[0].groundsFlag && b.toolEvents[0].verified, 'attachment checker grounds');
b = makeSuperBoard('ctf 附件 checker.py 拿 flag');
b.recordToolEvent({ source: '路1', name: 'write_file',
  args: '{"path":"checker.py","content":"print(1)"}', output: 'written' });
b.recordToolEvent({ source: '路1', name: 'run_command', args: 'python checker.py flag{fake_1}',
  output: 'flag{fake_1} correct' });
ok(!b.toolEvents[1].groundsFlag && !b.toolEvents[1].verified, 'written checker no ground');
// JS 门：跨事件 verified 不放行、种子不支撑、近重复事实拦截
b = makeSuperBoard('ctf 拿 flag');
b.recordToolEvent({ source: '路1', name: 'http_request', output: 'other correct' });
b.ingest('FACT: 解出 | 证据：输出 correct flag{guess_1}', '路1');
let id = b.facts.length - 1;
b.ingest(`GOAL[F${id}]: flag{guess_1}`, '路1');
ok(!b.goal, 'cross-event no pass');
const triage = b.facts.find(f => f.source === 'triage');
if (triage) {
  b.recordToolEvent({ source: '路1', name: 'http_request', output: 'flag{guess_1} correct' });
  b.ingest(`GOAL[F${triage.id}]: flag{guess_1}`, '路1');
  ok(!b.goal, 'seed fact no support');
}
b.ingest('FACT: 参数长度为三十二字节且密钥固定 | 证据：工具输出 len=32', '路1');
const before = b.facts.length;
b.ingest('FACT: 参数长度为三十二字节且密钥固定不变 | 证据：工具输出 len=32', '路2');
ok(b.facts.length === before && b.stats.dupFactBlocked >= 1, 'near dup fact blocked');
// 续跑短句走快照、不拼阶段报告整轮重开
const server = readFileSync(new URL('../sidecar/server.mjs', import.meta.url), 'utf8');
ok(server.includes("task: '继续'") && !server.includes('finalText.slice(0, 6000)'), 'resume short task');
// 版本六处一致（单源读根 package.json，防契约腐烂）
const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
for (const [f, needle] of [['package.json', `"version": "${VERSION}"`],
  ['app/package.json', `"version": "${VERSION}"`],
  ['src-tauri/tauri.conf.json', `"version": "${VERSION}"`],
  ['src-tauri/Cargo.toml', `version = "${VERSION}"`],
  ['memchain-core/Cargo.toml', `version = "${VERSION}"`],
  ['sidecar/server.mjs', `const VERSION = '${VERSION}';`]]) {
  ok(readFileSync(new URL(`../${f}`, import.meta.url), 'utf8').includes(needle), `version ${f}`);
}
console.log(`kernel-bypass-0719 ${n}/${n} PASS`);
