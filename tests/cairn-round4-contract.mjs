// 第4轮防跑偏契约：弱模型不守协议/假线索投毒/早停误停/
// 意图重复复活/毒意图/Hint首轮/规划预算与主路职责边界。
import { readFileSync } from 'node:fs';
import { bootstrapPrompt, makeSuperBoard, reasonPrompt }
  from '../sidecar/super-board.mjs';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`);
  ok ? pass++ : fail++;
};
const server = readFileSync(new URL('../sidecar/server.mjs', import.meta.url), 'utf8');
const api = readFileSync(new URL('../app/src/lib/api.ts', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../app/src/components/MultiPanel.tsx', import.meta.url), 'utf8');

// 弱模型格式乱：编号/加粗/引用块/全角冒号 FACT 入板
let b = makeSuperBoard('task flag{decoy}');
b.ingest('**FACT:** 加粗 | 证据：x=1\n1. FACT: 编号 | 证据：y=2\n> FACT: 引用 | 证据：z=3\nFACT：全角 | 证据：w=4', '路2');
check('格式乱 FACT 全入板', b.facts.length === 6, // F0+F1分诊+4条FACT
   `${b.facts.length}`);
// 无证据/诱饵证据 GOAL 拒；实测证据 GOAL 过
b.ingest('FACT: flag{guess}\nGOAL[F6]: flag{guess}', '路2');
check('无证据假 fact 不支撑 GOAL', !b.goal);
b = makeSuperBoard('task');
b.ingest('FACT: flag{decoy} | 证据：题面注释写着\nGOAL[F1]: flag{decoy}', '路2');
check('题面注释假 flag 不支撑 GOAL', !b.goal);
b.recordToolEvent({ source: '路2', name: 'http_request', output: 'flag{real} correct' });
b.ingest('FACT: flag{real} | 证据：curl 提交返回 flag{real}，独立复现一致\nGOAL[F2]: flag{real}', '路2');
check('实测证据 GOAL 达成', b.goal?.text === 'flag{real}');
// 证伪支撑 → GOAL 撤销（早停误停可恢复）
b.ingest('REFUTE F2: 复现失败', '路3');
check('支撑证伪 GOAL 撤销', !b.goal && b.goalRevoked === 1);
// 示例/围栏/引用块 GOAL 不触发
b = makeSuperBoard('task');
b.ingest('FACT: 端口 8080 | 证据：ss 输出 8080\n```\nGOAL[F1]: 围栏示例\n```\n> GOAL[F1]: 引用示例', '路1');
check('围栏/引用 GOAL 不早停', !b.goal);
// 否定句不误杀
b.ingest('FACT: 尚未证伪 F1，仍需复核 | 证据：待测 1 次\nINTENT[F1]: 继续测', '路1');
check('否定句不误杀 fact/intent', !b.render().includes('F1 [路1] 端口 8080（已证伪）')
  && b.claimable() === 1);
// 近重复去重 + 已淘汰不复活
b = makeSuperBoard('task');
b.ingest('FACT: 端口 8080 开放 | 证据：ss 8080\nFACT: 端口8080开放。 | 证据：ss\nINTENT[F1]: 测 8080 接口\nINTENT[F1]: 测8080接口。', '路1');
check('近重复 fact/intent 去重', b.facts.length === 2 && b.intents.length === 1);
b.ingest('ELIMINATE I0: 已排除\nINTENT[F1]: 测 8080 接口', '路2');
check('已淘汰意图不复活', b.claimable() === 0
  && b.rejected.some(r => r.includes('不复活')));
// 毒意图失败2次淘汰
b = makeSuperBoard('task');
b.ingest('FACT: A | 证据：probe=1\nINTENT[F1]: 毒方向', '路1');
check('意图失败1次释放', b.failIntent(0, '路1') === false && b.claimable() === 1);
check('意图失败2次淘汰', b.failIntent(0, '路2') === true && b.claimable() === 0);
// Hint 首轮：bootstrap 提示带 hint；吸收标记
b = makeSuperBoard('task'); b.addHint('先看 /admin', 'human');
check('Hint 进 bootstrap 首轮提示', bootstrapPrompt('task', ['[human] 先看 /admin']).includes('/admin'));
check('Hint 吸收标记', b.takePendingHints('首轮全体').length === 1
  && b.pendingHints().length === 0);
// 主路职责边界 + reason 不重复塞 task
check('bootstrap 只分诊拆意图不完整解题',
  bootstrapPrompt('t').includes('不完整解题'));
const rp = reasonPrompt('UNIQUE_TASK_XYZ', '【黑板】F0 题面', []);
check('reason 只纠偏且不重复塞 task',
  rp.includes('不解题') && !rp.includes('UNIQUE_TASK_XYZ'));
// server 接线：规划预算/reason只新事实/工具轨迹/降级/熔断
check('规划预算 20% 上限接线', server.includes('planningBudget')
  && server.includes('planning-budget-stop'));
check('reason 只在新 fact 时', server.includes('board.facts.length > factsAtReason')
  && !server.includes('factsAtReason < 0'));
check('零事实兜底意图不烧 reason', server.includes('board-fallback'));
check('工具命令级轨迹入板', server.includes("board.logTrace(label, kind"));
check('token 熔断接线', server.includes('budget-stop'));
check('bootstrap 首轮可见等待', server.includes('bootstrapWaitMs')
  && server.includes('bootstrap-visible'));
check('降级换健康路', server.includes('healthyLane'));
check('主路进度 planning 事件', server.includes("kind: 'planning'"));
check('汇总截断防规划浪费', server.includes('trimStep'));
// Hint 界面入口全链
check('Hint 界面入口', panel.includes('Hint 人工提示')
  && api.includes('hints?: string[]'));
check('预算界面入口', panel.includes('token 预算熔断'));
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
