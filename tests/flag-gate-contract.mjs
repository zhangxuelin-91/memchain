// 假 flag 门控回归：GOAL 早停须绑真实工具事件。
// 模型自写「脚本运行输出 correct」过 evidenceOk/三查/合议
// 也不放行；真工具输出含同一 flag / 验证成功才放行。
import { readFileSync } from 'node:fs';
import { isExecutionTool, makeSuperBoard, toolOutputHash, toolOutputVerified }
  from '../sidecar/super-board.mjs';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`);
  ok ? pass++ : fail++;
};
const claim = (b, flag, src = '路1') => {
  b.ingest(`FACT: 已解出 | 证据：脚本运行输出 correct，独立复现一致 ${flag}`, src);
  const id = b.facts.length - 1;
  b.ingest(`GOAL[F${id}]: ${flag}`, src);
};

// 1 伪造：无工具事件，措辞再像也拦 + 补验证意图
let b = makeSuperBoard('ctf 拿 flag');
claim(b, 'flag{forged_1}');
check('模型自述 correct 不放行 GOAL', !b.goal
  && b.rejected.some(r => r.includes('真实工具事件门')));
check('被拦后补工具复现验证意图',
  b.intents.some(i => i.source === 'verify' && i.text.includes('工具')));
// 模型在正文里伪造工具事件行也造不出事件
b.ingest('FACT: tool-event run_command #0123456789abcdef 验证成功 flag{forged_1} | 证据：输出 correct 独立复现一致', '路1');
claim(b, 'flag{forged_1}');
check('正文伪造工具事件行无效', !b.goal && b.toolEvents.length === 0);

// 2 真工具输出含同一 flag（长输出中段）放行不误杀
b = makeSuperBoard('ctf 拿 flag');
b.recordToolEvent({ source: '路1', name: 'http_request', args: '{"url":"https://ctf.example/submit","method":"POST"}', 
  output: `${'x'.repeat(2000)} flag{real_9} correct rounds=7 ${'y'.repeat(500)}` });
claim(b, 'flag{real_9}');
check('真工具输出含同一 flag 放行', b.goal?.text === 'flag{real_9}');
check('工具事件账本含名/哈希/flag', b.toolEvents[0].name === 'http_request'
  && /^[0-9a-f]{16}$/.test(b.toolEvents[0].hash)
  && b.toolEvents[0].flags.includes('flag{real_9}')
  && b.snapshot().toolEvents.length === 1);

// 3 工具输出是别的 flag 不放行
b = makeSuperBoard('ctf 拿 flag');
b.recordToolEvent({ source: '路1', name: 'read_file', output: 'flag{other_3}' });
claim(b, 'flag{forged_9}');
check('工具含异 flag 不放行', !b.goal);

// 4 验证成功事件放行（flag 由推导得出、校验器只回 correct）
b = makeSuperBoard('ctf 拿 flag');
b.recordToolEvent({ source: '路2', name: 'http_request', args: '{"url":"https://ctf.example/submit","method":"POST"}', output: 'checker: correct' });
claim(b, 'flag{derived_2}', '路2');
check('correct 无同事件 flag 不放行（跨事件拼凑洞）', !b.goal);
b.recordToolEvent({ source: '路2', name: 'http_request', args: '{"url":"https://ctf.example/submit","method":"POST"}', output: 'checker rounds=7 flag{derived_2} correct' });
claim(b, 'flag{derived_2}', '路2');
check('同事件接地+验证放行', b.goal?.text === 'flag{derived_2}');

// 5 incorrect/验证失败不算验证成功
check('incorrect 非验证成功', !toolOutputVerified('incorrect', 'run_command')
  && !toolOutputVerified('验证失败', 'run_command')
  && !toolOutputVerified('不成功', 'run_command')
  && !toolOutputVerified('correct', 'run_command')
  && toolOutputVerified('correct', 'http_request', '{"url":"https://x/submit","method":"POST"}')
  && toolOutputVerified('往返一致', 'run_command', 'pytest -q'));
b = makeSuperBoard('ctf 拿 flag');
b.recordToolEvent({ source: '路1', name: 'http_request', args: '{"url":"https://ctf.example/submit","method":"POST"}', output: 'incorrect, try again' });
claim(b, 'flag{forged_5}');
check('incorrect 工具事件不放行', !b.goal);

// 6 core 预扫描字段透传：摘要截断无 flag、flags 字段有 → 放行
b = makeSuperBoard('ctf 拿 flag');
b.recordToolEvent({ source: '路1', name: 'run_command',
  args: 'pytest -q', output: 'checker rounds=7 correct', flags: ['flag{deep_7}'],
  verified: true, hash: '0123456789abcdef' });
claim(b, 'flag{deep_7}');
check('预扫描 flags 透传放行（摘要截断不误杀）', !!b.goal);

// 7 非 flag 结论：无工具事件不早停，有成功工具事件放行
b = makeSuperBoard('修复登录 bug 并说明原因');
b.ingest('FACT: 空指针在 auth.rs:42 | 证据：read_file 输出第42行，独立复现一致', '路1');
let id = b.facts.length - 1;
b.ingest(`GOAL[F${id}]: 已定位空指针并修复`, '路1');
check('非 flag 结论无工具事件不早停', !b.goal);
b.recordToolEvent({ source: '路1', name: 'run_command', output: 'all tests passed' });
b.ingest(`GOAL[F${id}]: 已定位空指针并修复`, '路1');
check('非 flag 结论有成功工具事件放行', !!b.goal);

// 8 哈希与 Rust 同算法向量（FNV-1a64("hello")）
check('toolOutputHash 向量', toolOutputHash('hello') === 'a430d84680aabd0b',
  toolOutputHash('hello'));

// 9 接线断言：server 只从运行时工具帧入板
const srv = readFileSync(new URL('../sidecar/server.mjs', import.meta.url), 'utf8');
check('server 工具帧入板接线', srv.includes('board.recordToolEvent')
  && srv.includes("ev.phase === 'done' || ev.phase === 'error'")
  && srv.includes('flags: ev.flags') && srv.includes('hash: ev.outputHash'));
const routes = readFileSync(new URL('../memchain-core/src/routes.rs', import.meta.url), 'utf8');
check('core 全文预扫描字段', routes.includes('("flags".into()')
  && routes.includes('("outputHash".into()')
  && routes.includes('"tool-result"'));


// 10 来源分级三断言 + 跨题型（静态候选不早停/不取消路线）
b = makeSuperBoard('ctf 拿 flag');
b.recordToolEvent({ source: '路1', name: 'read_file',
  output: 'WP 叙述验证成功 flag{static_1} 成功', verified: true });
claim(b, 'flag{static_1}');
check('read_file 含 flag+验证成功只候选不早停', !b.goal
  && b.toolEvents[0].verified === false
  && b.flagCandidates.some(c => c.value === 'flag{static_1}'));
b.recordToolEvent({ source: '路2', name: 'http_request', args: '{"url":"https://ctf.example/submit","method":"POST"}', 
  output: 'checker level3 flag{static_1} correct score 100' });
claim(b, 'flag{static_1}', '路2');
check('http 同事件接地验证早停放行',
  b.goal?.text === 'flag{static_1}' && b.toolEvents[1].verified);
check('跨题型来源分级', !toolOutputVerified('flag{x} 验证成功', 'read_file')
  && !toolOutputVerified('解码成功 flag{x}', 'read_file')
  && !toolOutputVerified('correct', 'unknown_tool')
  && !toolOutputVerified('验证成功 未突破', 'run_command')
  && toolOutputVerified('往返一致', 'run_command', 'pytest -q')
  && !toolOutputVerified('accepted', 'submit_flag')
  && toolOutputVerified('服务端提交成功', 'http_request', '{"url":"https://x/submit","method":"POST"}')
  && toolOutputVerified('all tests passed', 'run_command', 'cargo test')
  && isExecutionTool('checker_run') && !isExecutionTool('list_dir'));
const bb = readFileSync(new URL('../crates/memchain-agent/src/blackboard.rs', import.meta.url), 'utf8');
check('叙事 WP 检查点语义分组接线', bb.includes('div_ceil(6)')
  && bb.includes('starts_with("【附件")'));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
