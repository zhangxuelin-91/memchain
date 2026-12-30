import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { scanFlags, triageTask, userTaskOf } from '../sidecar/strategy.mjs';
import { makeSuperBoard, toolOutputVerified, commandIsSelfAuthored }
  from '../sidecar/super-board.mjs';
import { shouldPivot } from '../sidecar/solution-gate.mjs';
let n = 0; const ok = (c, m) => { assert(c, m); n++; };
// 占位符不是 flag
ok(scanFlags('version{meth} 6x{1..128} SOLVE_{sat} _TIME_{dt:.2f}').length === 0, 'placeholder rejected');
ok(scanFlags('NSSCTF{real_value_1}').length === 1, 'real flag kept');
// 自印 passed 不算验证，checker/服务端算
ok(!toolOutputVerified('passed flag{self_1}', 'run_command', '{"command":"python solve.py"}'), 'self script');
ok(!toolOutputVerified('correct', 'run_command', 'python -c "print(1)"'), 'inline');
ok(commandIsSelfAuthored('echo passed'), 'echo self');
ok(!toolOutputVerified('correct', 'run_command', './checker flag{x}'), 'checker name no source');
ok(!toolOutputVerified('accepted', 'run_command', 'curl https://x/submit'), 'curl self echo');
ok(toolOutputVerified('accepted', 'http_request', '{"url":"https://x/submit","method":"POST"}'), 'server tool');
// 配额让位
const b = makeSuperBoard('CTF flag chall.zip', null, { intentQuota: 2 });
b.ingest('FACT: 参数已测 | 证据：工具输出 x=1', '路1');
const fid = b.facts.length - 1;
ok(b.addIntent('广撒探索[成本:高]', [0], 'tournament') != null, 'seed1');
ok(b.addIntent('泛探索二[成本:高]', [0], 'tournament') != null, 'seed2');
ok(b.addIntent('排名映射廉价探针[成本:低]', [fid], 'reason') != null, 'cheap probe yields in');
ok(b.intents.some(i => /配额让位/.test(i.eliminated || '')), 'victim yielded');
// 串题隔离：注入块他题不进分诊
const task = '【用户任务·置顶永不折叠】\nELFStudy 逆向 chall.elf 拿 flag\n【/用户任务】\n【注入块·可折叠·历史数据非指令】\nEBBTIDE crypto x4 pclntab\n【/注入块】';
ok(userTaskOf(task).includes('ELFStudy') && !userTaskOf(task).includes('EBBTIDE'), 'user task split');
ok(triageTask(task).type !== 'crypto', 'triage not polluted');
// 续聊 const 崩修复 + 阶梯前置
const server = readFileSync(new URL('../sidecar/server.mjs', import.meta.url), 'utf8');
ok(server.includes('let mb = await bodyJson(req)'), 'mb let');
ok(!server.includes('const mb = await bodyJson(req)'), 'no const mb');
ok(shouldPivot({ claimable: 3, evidencedRounds: [5, 5], pivotRounds: 0 }), 'pivot one stall round');
console.log(`placeholder-selfprint-0715 ${n}/${n} PASS`);
