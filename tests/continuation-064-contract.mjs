// 0.6.4 长推理自适应续跑无硬停契约
import { readFileSync } from 'node:fs';
const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); ok ? pass++ : fail++; };
const cont = read('crates/memchain-agent/src/continuation.rs');
const exec = read('crates/memchain-agent/src/execute.rs');
const routes = read('memchain-core/src/routes.rs');
const client = read('crates/memchain-model/src/client.rs');
const side = read('sidecar/server.mjs');

check('续跑策略：窗检查点+停滞收尾+新颖度+压缩',
  cont.includes('TOOL_WINDOW_FIRST: usize = 30')
  && cont.includes('WrapUpNoProgress')
  && cont.includes('discuss_extension_secs')
  && cont.includes('compact_transcript'));
check('单聊工具环无 30 轮硬停，检查点续跑上屏',
  !routes.includes('for _round in 0..30')
  && !routes.includes('工具调用轮次已达上限')
  && routes.includes('长推理自适应续跑第')
  && routes.includes('ToolContinuation::new()'));
check('商讨无轮数/记录硬停：软截止延长+停滞+压缩',
  !exec.includes('for r in 1..=MAX_DISCUSS_ROUNDS')
  && exec.includes('discuss_extension_secs')
  && exec.includes('compact_transcript(&tr)')
  && exec.includes('发言连续无新意'));
check('执行认领/重规划额度进展驱动延长',
  exec.includes('仍有新 intent 可认领，延长探索额度')
  && exec.includes('新 fact 持续产出，延长重规划额度'));
check('模型超时按推理档自适应（流式同口径，不再固定180s）',
  client.includes('chat_timeout_for')
  && client.includes('STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(2700)')
  && client.includes('self.send(&spec, chat_timeout_for(opts),')
  && !client.includes('read_timeout'));
check('sidecar 聊天空闲 30 分钟、超级/中转无 180s 硬超时',
  (side.match(/idleMs: 1800000/g) || []).length >= 4
  && !side.includes('AbortSignal.timeout(180000)'));
const narr = read('sidecar/narration.mjs');
check('主智能体周期纠偏（Rust+sidecar）',
  exec.includes('周期纠偏') && exec.includes('correction_interval')
  && side.includes('主智能体周期纠偏') && side.includes('correctionIntervalMs'));
check('聚合速率共同窗口真算（Rust+前端）',
  read('crates/memchain-agent/src/rate.rs').includes('window_delta')
  && read('app/src/lib/laneRate.ts').includes('windowDelta')
  && !read('app/src/lib/laneRate.ts').includes('aggRate1s: lanes.reduce'));
check('播报去重+工具错误人话',
  narr.includes('humanizeToolError') && narr.includes('seenToolErrors')
  && read('app/src/lib/narration.ts').includes('humanizeToolError'));
check('五处版本 0.6.4',
  read('package.json').includes('"version": "0.6.4"')
  && read('app/package.json').includes('"version": "0.6.4"')
  && read('src-tauri/tauri.conf.json').includes('"version": "0.6.4"')
  && read('src-tauri/Cargo.toml').includes('version = "0.6.4"')
  && side.includes("const VERSION = '0.6.4'"));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
