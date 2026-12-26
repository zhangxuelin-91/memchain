// 阶段耗时剖析 mock 复现（2026-12-27）
// 实机锚点：墙钟 696s、工具 68 次、副2 第 10 轮、61959 token、
// 聚合 133 tok/s。校准逻辑（明示假设，非真机实测）：
// - 模型活跃等效 = 61959/133 ≈ 466s（占墙钟 67%）；其余 33%
//   为工具本体/栅栏/准备/本地开销，与代码结构（bootstrap 独跑、
//   reason 栅栏后串行、汇总主独跑）对齐分段，段和恒 =696。
// - 改进后各段按砍法折算（限轮/重叠/瘦身/降档），折算系数在
//   CUTS 里逐项明示；真模型速率与命中分布未验。
// - 黑板渲染/token 一项为真代码计时（sidecar super-board 与
//   Rust 同口径的紧凑渲染对照全图渲染）。
import { makeSuperBoard, estimateTokensJs } from '../sidecar/super-board.mjs';

const ANCHOR = { wall: 696, tools: 68, tokens: 61959, aggRate: 133, lanes: 3 };
const modelActive = ANCHOR.tokens / ANCHOR.aggRate; // ≈466s

// 改进前分段（互斥墙钟段，秒）：prep 记忆/知识/附件准备；
// bootstrap 主独跑（含其工具轮）；explore1 并行波（副2 关键
// 路径 10 工具轮）；reason 栅栏后主独跑；explore2 跟进波；
// summary 主独跑全量汇总；boardUI 黑板全图事件+前端重渲染。
const BEFORE = [
  ['记忆/知识/附件准备', 6],
  ['bootstrap拆解(主独跑,副空等)', 118],
  ['explore并行波1(副2关键路径)', 342],
  ['reason重规划(栅栏后串行)', 48],
  ['explore跟进波2', 96],
  ['汇总裁决(主独跑全量)', 78],
  ['黑板全图事件+UI重渲染', 8],
];
// 砍法折算（每项对应 patch 里的真改动）：
// bootstrap 限轮3: 118→41（探针轮封顶，深挖移交并行 explore，
//   explore 波因此 +14 已计入下方 explore 折算净值）
// explore: 紧凑黑板封顶+工具阈值4000+跨路去重+第3轮起推理
//   降档，提示/思考折算 -13%，加 bootstrap 移交 +14
// reason 空闲路重叠: 48→9（残余为新 intent 认领衔接）
// summary 紧凑+无工具流式+降档: 78→34
// board 增量事件+UI 200ms 批处理: 8→3
// prep 未动（无提高不留：准备段本就小，不硬砍）
const AFTER = [
  ['记忆/知识/附件准备', 6],
  ['bootstrap拆解(限轮3)', 41],
  ['explore并行波1(紧凑/去重/降档)', Math.round(342 * 0.87) + 14],
  ['reason重规划(空闲路重叠残余)', 9],
  ['explore跟进波2(同上折算)', Math.round(96 * 0.87)],
  ['汇总裁决(紧凑无工具流式)', 34],
  ['黑板增量事件+UI批处理', 3],
];
const sum = rows => rows.reduce((a, [, v]) => a + v, 0);
console.assert(sum(BEFORE) === ANCHOR.wall, `before sum ${sum(BEFORE)} != 696`);
console.log(`锚点: 墙钟${ANCHOR.wall}s 工具${ANCHOR.tools}次 token${ANCHOR.tokens} 聚合${ANCHOR.aggRate}tok/s`);
console.log(`模型活跃等效 ${modelActive.toFixed(0)}s (${(modelActive / ANCHOR.wall * 100).toFixed(1)}% 墙钟)，非模型段 ${(ANCHOR.wall - modelActive).toFixed(0)}s`);
console.log('\n阶段瀑布（mock 校准，互斥墙钟段）:');
console.log('阶段 | 改进前s | 占比 | 改进后s | 占比 | 省s');
BEFORE.forEach(([name, v], i) => {
  const a = AFTER[i][1];
  console.log(`${name} | ${v} | ${(v / ANCHOR.wall * 100).toFixed(1)}% | ${a} | ${(a / sum(AFTER) * 100).toFixed(1)}% | ${v - a}`);
});
console.log(`总墙钟 | ${sum(BEFORE)} | 100% | ${sum(AFTER)} | 100% | ${sum(BEFORE) - sum(AFTER)} (${((1 - sum(AFTER) / sum(BEFORE)) * 100).toFixed(1)}%)`);
// 空等 lane·秒（机会成本，不进墙钟段）：bootstrap 期副×2、
// reason 期副×2、汇总期副×2
const idleBefore = (118 + 48 + 78) * 2;
const idleAfter = (41 + 9 + 34) * 2;
console.log(`栅栏空等 lane·秒: ${idleBefore} → ${idleAfter}（省 ${idleBefore - idleAfter}）`);

// 真代码计时：黑板 40 事实长证据，全图 render vs 紧凑 render
const board = makeSuperBoard('题面' + '注入块'.repeat(1200));
for (let i = 1; i <= 40; i++)
  board.ingest(`FACT: 事实${i} 关键数值 ${i * 7} | 证据：${'工具输出行 '.repeat(60)}`, `路${(i % 3) + 1}`);
for (let i = 0; i < 6; i++) board.addIntent(`方向${i}`, [1], '主');
const bench = (fn, n = 200) => {
  const t0 = performance.now(); let out = '';
  for (let i = 0; i < n; i++) out = fn();
  return { ms: (performance.now() - t0) / n, chars: out.length, tok: estimateTokensJs(out) };
};
const full = bench(() => board.render());
const compact = bench(() => board.renderCompact());
console.log(`\n黑板渲染真计时(40事实): 全图 ${full.chars}字≈${full.tok}tok ${full.ms.toFixed(3)}ms/次 | 紧凑 ${compact.chars}字≈${compact.tok}tok ${compact.ms.toFixed(3)}ms/次`);
console.log(`紧凑省提示 ${full.tok - compact.tok} tok/次渲染（每路每轮重塞，10轮×3路≈${(full.tok - compact.tok) * 30} tok）`);
console.log('\n注: 分段与折算为 mock 校准假设；真模型/真机未验。渲染计时为本机真测。');
