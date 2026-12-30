// Cairn 黑板全循环契约（超级队友路 super-board，与 Rust
// Blackboard 同语义）：bootstrap→reason 带引用 intent→
// explore 认领产 fact→矛盾淘汰→hint 吸收→目标引用达成；
// 无引用 intent 拒、无支撑 GOAL 拒；方法论骨架克制注入。
import { readFileSync } from 'node:fs';
import {
  BOARD_PROTOCOL, METHODOLOGY, bootstrapPrompt, explorePrompt,
  makeSuperBoard, reasonPrompt,
} from '../sidecar/super-board.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};

const b = makeSuperBoard('解题拿 flag');
// 1 bootstrap 首路直解写关键事实入板
b.ingest('FACT: 入口在 chall.py 变换函数 | 证据：grep 命中 def transform 第3行', 'bootstrap');
check('bootstrap 关键 fact 入板带证据',
  b.facts.length === 3 && b.facts[1].source === 'triage' && b.facts[2].evidence.includes('grep'));
// 2 reason 读全图提带引用 intent；无引用拒绝
const rp = reasonPrompt('解题拿 flag', b.render(), []);
check('reason 提示读全图+方法论骨架',
  rp.includes('F1') && rp.includes('分诊') && rp.includes('防投毒'));
b.ingest('INTENT[F2]: 还原变换求逆\nINTENT: 无引用乱试', 'reason');
check('无引用 intent 被拒', b.intents.length === 2 && !!b.intents[0].eliminated
  && b.rejected.some(r => r.includes('无 fact 引用')));
check('带引用 intent 入板', b.intents[1].refs.join() === '2');
// 3 explore 认领 intent 产新 fact 带证据回板
const it = b.claimNext('explore1');
check('explore 认领 intent', it?.id === 1);
check('双认领被拒', b.claimNext('explore2') === null);
b.ingest('FACT: 变换是逐字节异或 0x5a | 证据：本地往返验证一致', 'explore1');
b.complete(1, 'explore1');
check('explore 新 fact 回板', b.facts.length === 4);
// 4 矛盾意图淘汰：支撑 fact 证伪 → 自动淘汰不再认领
b.ingest('INTENT[F3]: 按异或 0x5a 直接解 flag', 'reason');
b.ingest('REFUTE F3: 远端校验不通过，0x5a 是诱饵', 'explore2');
check('矛盾 intent 自动淘汰', !!b.intents[2].eliminated);
check('淘汰后不可认领', b.claimNext('explore3') === null);
// 5 Hint 人注入下一轮吸收
b.addHint('看看常量表第二组', 'human');
check('hint 待吸收', b.pendingHints().length === 1);
const absorbed = b.takePendingHints('reason');
check('hint 下一轮吸收', absorbed.length === 1
  && b.pendingHints().length === 0
  && b.render().includes('已由 reason 吸收'));
// 6/7 fact 只追加纠错走新 fact；无支撑完成被拒、带支撑达成
b.ingest('GOAL: flag{guess}', 'explore1');
check('无支撑 GOAL 被拒', b.goal === null);
b.ingest('GOAL[F0]: flag{guess}', 'explore1');
check('只引 origin 不算支撑', b.goal === null);
b.ingest('FACT: 真变换是异或 0x3c | 证据：远端校验 correct，独立复现一致', 'explore2');
const support = b.facts.length - 1;
b.recordToolEvent({ source: 'explore2', name: 'run_command', output: 'checker correct flag{real}' });
b.ingest(`GOAL[F${support}]: flag{real}`, 'explore2');
check('引用支撑 fact 达成', b.goal?.text === 'flag{real}'
  && b.goalRefs.join() === String(support));
// 轨迹复盘
const trace = b.renderTrace();
check('全轨迹可复盘', trace.includes('claim')
  && trace.includes('goal-rejected') && trace.includes('hint-absorbed')
  && trace.includes('eliminate'));
// 方法论克制：骨架短、五要点齐、三路提示词都注入
check('方法论骨架 <200 字', METHODOLOGY.length < 200, `${METHODOLOGY.length} 字`);
for (const kw of ['分诊', '可证伪', '工具证据优先', '防投毒', '无证据乱试'])
  check(`方法论含 ${kw}`, METHODOLOGY.includes(kw));
for (const [name, p] of [['bootstrap', bootstrapPrompt('t')],
  ['reason', reasonPrompt('t', '板')], ['explore', explorePrompt({ id: 0, text: '做' }, '板')]])
  check(`${name} 提示注入方法论+协议`,
    p.includes(METHODOLOGY) && p.includes(BOARD_PROTOCOL));
// sidecar 接线：首路 bootstrap、reason 重规划、hint 注入
const side = readFileSync(new URL('../sidecar/server.mjs', import.meta.url), 'utf8');
check('超级路首路 bootstrap', side.includes('bootstrapPrompt(task, hint0)'));
check('超级路 reason 重规划', side.includes("'reason重规划'")
  && side.includes('reasonPrompt(task, board.renderCacheShards()'));
check('超级路 hint 注入', side.includes('board.addHint') && side.includes('takePendingHints'));
check('超级路轨迹落步', side.includes('board.renderTrace()'));

// 紧凑渲染省 token：淘汰/被拒折叠、存活与事实全在、explore 不重复塞 task
{
  const b2 = makeSuperBoard('总任务题面XYZ');
  b2.ingest('FACT: 入口 a.py | 证据：grep\nINTENT[F1]: 活方向\nINTENT[F1]: 死方向\nINTENT: 无引用被拒', 'bootstrap');
  b2.ingest('ELIMINATE I1: 与实测矛盾的长理由', 'reason');
  const c = b2.renderCompact();
  check('紧凑渲染折叠淘汰/被拒', c.includes('活方向') && c.includes('已淘汰意图（勿复活）：I1')
    && !c.includes('死方向') && !c.includes('长理由') && !c.includes('被拒')
    && c.length < b2.render().length, `${c.length} vs ${b2.render().length}`);
  const ep = explorePrompt({ id: 0, text: '活方向' }, c, []);
  check('explore 提示 task 只出现一次（F0）',
    ep.split('总任务题面XYZ').length - 1 === 1);
  // REFUTE F0 不证伪题面
  b2.ingest('REFUTE F0: 乱证伪', 'x');
  check('REFUTE F0 被护栏挡住', !b2.renderCompact().includes('F0 [origin] 总任务题面XYZ（已证伪）'));
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
