// 推理等级五档假档位修复契约：前端选择→store→api→sidecar→
// core→model client 全链不压档、不丢中档；多智能体/超级
// 智能体/中转路同带等级；厂商映射与界面标注同表。
// 线缆真值（每档参数真的不同/钳制/不支持不发）由 Rust
// crates/memchain-model/src/effort.rs 单测证明，本文件锁链路。
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const api = read('../app/src/lib/api.ts');
const store = read('../app/src/store/useAppStore.ts');
const composer = read('../app/src/components/Composer.tsx');
const effortTs = read('../app/src/lib/effort.ts');
const sidecar = read('../sidecar/server.mjs');
const routes = read('../memchain-core/src/routes.rs');
const main = read('../memchain-core/src/main.rs');
const effortRs = read('../crates/memchain-model/src/effort.rs');
const clientRs = read('../crates/memchain-model/src/client.rs');
let pass = 0, fail = 0;
const t = (name, ok) => { ok ? pass++ : fail++; console.log((ok ? '✓' : '✗') + ' ' + name); };

// 前端普通对话：五档原样（含 medium），无压档代码残留
t('chatStream 五档原样发送', api.includes('...(args.effort ? { effort: args.effort } : {})'));
t('chatStream 无极低/极高压档残留',
  !api.includes("args.effort === 'minimal' ? 'low'")
  && !api.includes("args.effort !== 'medium'"));
// 多智能体：store 传、api 发
t('store 多智能体带 effort', store.includes("mode: m.mode ?? 'auto', effort: get().effort"));
t('runMulti 发送 effort', api.includes('...(args.effort ? { effort: args.effort } : {})')
  && api.includes("effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';\n  onEvent"));
// sidecar：中转/超级智能体五档白名单透传
t('sidecar 五档白名单', sidecar.includes(
  "const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh']"));
t('sidecar 无只放行 low/high 残留', !sidecar.includes("['low', 'high'].includes(b.effort)"));
t('sidecar 中转+超级路透传 effort',
  (sidecar.match(/effortOf\(b\) \? \{ effort: effortOf\(b\) \}/g) ?? []).length >= 4);
// core：普通对话与多智能体共用 parse_effort，中档不丢
t('core parse_effort 共用', routes.includes('fn parse_effort(b: &Json)')
  && (routes.match(/parse_effort\(&b\)/g) ?? []).length >= 2);
t('core 中档不再丢弃', !routes.includes('Some("medium") => None'));
t('core 多智能体每路带 effort', routes.includes('reasoning_effort: self.effort')
  && routes.includes('MultiToolCaller::new(configs, sandbox, perm, effort)'));
t('core 旧入口 chat.complete/multi.run 带 effort',
  main.includes('fn parse_effort_op') && main.includes('DirectoryCaller::with_options'));
// model client：普通流式与工具环都经厂商映射
t('client 双路厂商映射',
  (clientRs.match(/apply_reasoning_effort\(/g) ?? []).length >= 2);
// 厂商映射表关键口径（Rust 线缆 + TS 标注同表）
t('DeepSeek none/low/high/high/max', effortRs.includes('ReasoningEffort::XHigh => ("max"')
  && effortTs.includes("['none', 'low', 'high', 'high', 'max']"));
t('Qwen/硅基 thinking_budget 五档', effortRs.includes('[128, 1024, 4096, 16384, 32768]')
  && effortTs.includes('thinking_budget=${BUDGETS[i]}'));
t('Anthropic thinking budget 非 reasoning_effort',
  effortRs.includes('"budget_tokens": budget')
  && effortTs.includes('thinking.budget_tokens=${ANTHROPIC_BUDGETS[i]}'));
t('OpenRouter reasoning 对象', effortRs.includes('body["reasoning"]')
  && effortTs.includes('reasoning.effort=${effort}'));
t('不支持模型不发假参数', effortRs.includes('EffortOutcome::Unsupported')
  && effortTs.includes('滑杆不会发参数（不假装生效）'));
// 界面标注接线
t('滑杆下方实际参数标注', composer.includes('className="effort-note"')
  && composer.includes('effortNote(currentModel?.providerId'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
