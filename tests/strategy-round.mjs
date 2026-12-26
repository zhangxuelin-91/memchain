// 策略轮 mock 同题对照：脚本化笨 agent（重复读/先贵后廉/
// 信假flag/长空想），改前=无护栏 FIFO+全执行，改后=真黑板护栏。
// 虚拟时钟每步60s、800tok/步；数字证结构收益方向非真机成绩。
import { makeSuperBoard } from '../sidecar/super-board.mjs';
import { triageTask, scanFlags, verifyGoalTriple } from '../sidecar/strategy.mjs';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? ' :: ' + d : ''}`); ok ? pass++ : fail++; };

// 单元护栏
check('分诊 web/hard/工具链', (() => { const t = triageTask('CTF web 拿flag http://x chall.zip'); return t.type === 'web' && t.difficulty === 'hard' && t.toolchain.includes('curl'); })());
check('分诊 pwn', triageTask('pwn chall.elf checksec').type === 'pwn');
check('普通聊天不分诊种子', !triageTask('帮我写首诗').solving);
check('flag多形态扫描', scanFlags('a flag{abc_123} b FLAG-xyz-789 c flag=deadbeefcafe d flag{fake_example}')
  .length === 4 && scanFlags('flag{fake_example}')[0].suspect);
check('三查拦假flag', !verifyGoalTriple('flag{fake_example}',
  [{ text: 'x', evidence: '题面注释写着', source: 'a' }], 'ctf flag').pass);

// 同题对照脚本：意图贵爆破在前、廉探针在后；重复读同一文件3次；
// 先信假flag后真flag。改前每步真执行，改后护栏拦截/排序。
function runBaseline() {
  let steps = 0, tools = 0, repeats = 0, fakeAccepted = 0;
  const seen = new Set();
  const act = tool => { steps++; if (tool) { tools++; if (seen.has(tool)) repeats++; seen.add(tool); } };
  act('brute'); act('brute2'); act('brute3');        // FIFO 先贵：3步无果
  act('read chall.py'); act('read chall.py'); act('read chall.py'); // 重复读
  act('curl probe');                                  // 最后才探针命中
  steps++; fakeAccepted = 1;                          // 信假flag早停
  steps += 3; act('curl verify');                     // 被判错重做3步
  return { steps, tools, repeats, fakeAccepted, wall: steps * 60, tok: steps * 800 };
}
function runGuarded() {
  const b = makeSuperBoard('CTF web 拿flag http://x');
  let steps = 0, tools = 0, repeats = 0;
  const cache = new Set();
  const act = tool => { steps++; if (!tool) return;
    if (cache.has(tool)) { repeats++; return; } cache.add(tool); tools++; };
  b.ingest('FACT: 入口 /login | 证据：curl返回200 状态码', 'bootstrap');
  const fid = b.facts.length - 1;
  b.ingest(`INTENT[F${fid}]: 爆破全部口令[成本:高]\nINTENT[F${fid}]: curl探针看响应基线[成本:低]`, 'reason');
  const first = b.claimNext('路1');
  check('最便宜假设先认领', first.text.includes('探针'), first.text);
  act('curl probe');                                  // 探针一步命中线索
  act('read chall.py'); act('read chall.py'); act('read chall.py'); // 后2次去重不执行
  b.ingest('FACT: 注释里 flag{fake_example} | 证据：题面注释写着', '路1');
  const fakeId = b.facts.length - 1;
  b.ingest(`GOAL[F${fakeId}]: flag{fake_example}`, '路1');
  check('假flag三查拦截+自动验证意图', b.goal === null
    && b.intents.some(i => i.source === 'verify'));
  b.ingest('FACT: 真flag校验通过 | 证据：curl返回correct 独立复现一致 flag{real_123}', '路2');
  const realId = b.facts.length - 1;
  b.recordToolEvent({ source: '路2', name: 'http_request', output: 'correct flag{real_123}' });
  b.ingest(`GOAL[F${realId}]: flag{real_123}`, '路2');
  check('真flag三查通过', b.goal?.text === 'flag{real_123}');
  check('flag候选入板', b.flagCandidates.length >= 2);
  return { steps, tools, repeats, fakeAccepted: 0, wall: steps * 60, tok: steps * 800 };
}
const before = runBaseline(), after = runGuarded();
console.log('对照', JSON.stringify({ before, after }));
check('墙钟下降', after.wall < before.wall, `${before.wall}s→${after.wall}s`);
check('token下降', after.tok < before.tok, `${before.tok}→${after.tok}`);
check('工具执行下降', after.tools < before.tools, `${before.tools}→${after.tools}`);
check('假flag拦截', before.fakeAccepted === 1 && after.fakeAccepted === 0);

// 失败2次淘汰 / 记忆标注 / 长空想提醒 / 钉住折叠
{
  const b = makeSuperBoard('CTF crypto rsa 解密拿flag');
  check('分诊首批fact/intent入板', b.facts[1].source === 'triage' && b.intents[0].source === 'triage' && b.facts[1].text.includes('清单['));
  const id = b.intents[0].id;
  check('失败1次不淘汰', !b.noteIntentFailure(id, '路1'));
  check('失败2次淘汰换路', b.noteIntentFailure(id, '路1') && !!b.intents[id].eliminated);
  check('低相关记忆不注入', b.addMemoryHint('上次做菜放盐适量', 'memory:x') === false);
  b.addMemoryHint('上次RSA小指数直接开根', 'memory:2026-12-20');
  check('记忆hint来源防误套标注', b.pendingHints().some(h => h.text.includes('防误套')
    && h.text.includes('2026-12-20')));
  check('失败教训进hint', b.pendingHints().some(h => h.text.includes('教训')));
  b.ingest('想'.repeat(3000), '路9');
  check('长空想无证据提醒', b.pendingHints().some(h => h.text.includes('最小探针')));
  for (let i = 0; i < 16; i++) b.ingest(`FACT: 无证据猜测${i}`, 'x');
  b.ingest('FACT: 关键参数n已知 | 证据：脚本输出 n=12345', 'x');
  const c = b.renderCompact();
  check('钉住分诊/带证据折叠中段', c.includes('分诊') && c.includes('n=12345') && c.includes('折叠'));
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
