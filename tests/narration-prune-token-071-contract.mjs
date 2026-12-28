// 0.7.1 子任务A契约：播报去模板/剪枝 once/汇总不误报/主路
// 纠偏/token 对齐/控制台实时/成功链红线 + P0 D1-D5。
// 复现 0.7.0：墙钟1050s 商讨2091s 最长1045s 剪枝26重复25
// 汇总模板8+5 token汇总0 vs lane69077 主路0token。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createNarrator } from '../sidecar/narration.mjs';
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let clock = 2_000_000;
const tick = (ms) => { clock += ms; };
const n = createNarrator({ now: () => clock, stuckMs: 45000,
  lanes: ['主智能体', '副智能体 1', '副智能体 2'] });
const push = (ev) => n.push(ev);
push({ event: 'progress', kind: 'multi-start', text: '多智能体已启动' });
let pruneFrames = 0;
for (let i = 0; i < 26; i++) {
  tick(10000);
  const f = push({ event: 'progress', kind: 'thinking', agent: '主智能体',
    phase: '长尾剪枝',
    text: `副智能体 2 独跑超过宽限 180s 未回，已剪枝该路，用已有商讨汇总裁决（第${i}次）` });
  if (f) { pruneFrames++; assert.notEqual(f.narration.stage, '汇总'); }
}
assert.equal(pruneFrames, 1, `剪枝只报一次，实际 ${pruneFrames}`);
for (const t of ['主智能体等事实中：收敛后汇总裁决',
  '规划 token 约 100/3000 · 进行中，汇总不受限', '副智能体 1 汇总裁决中']) {
  tick(60000);
  const f = push({ event: 'progress', kind: 'thinking', agent: '主智能体', text: t });
  assert.ok(!f || !/开始汇总/.test(f.text), `不误报汇总: ${t}`);
}
tick(1000);
let f = push({ event: 'progress', kind: 'lane-start', phase: '汇总中（裁决）',
  agent: '主智能体', text: '主智能体 · 汇总中（裁决） 开始（model）' });
assert.ok(f && /开始汇总裁决/.test(f.text));
assert.equal(push({ event: 'progress', kind: 'lane-start', phase: '汇总中（裁决）',
  agent: '主智能体', text: '主智能体 · 汇总中（裁决） 开始（model）' }), null);
assert.equal(push({ event: 'progress', kind: 'thinking',
  agent: '主智能体', text: '开始汇总各路结果' }), null);

const n2 = createNarrator({ now: () => clock, lanes: ['路1 主', '路2 副'] });
const frames2 = [];
const push2 = (ev) => { const x = n2.push(ev); if (x) frames2.push(x); return x; };
push2({ event: 'progress', kind: 'multi-start', text: '启动' });
f = push2({ event: 'progress', kind: 'tool-start', agent: '路2 副',
  text: '路2 副 · 调用工具 run_command · python3 solve.py --check 0x3c' });
assert.match(f.text, /0x3c|solve\.py/);
f = push2({ event: 'progress', kind: 'tool-done', agent: '路2 副',
  text: '路2 副 · 工具完成 run_command · 输出 correct，逆序后校验通过' });
assert.match(f.text, /实测拿到：.*correct/);
f = push2({ event: 'progress', kind: 'board', agent: '路1 主',
  board: { facts: [{ id: 1, text: '变换是异或 0x3c 后逆序',
    evidence: '脚本输出 correct', source: '路2' }],
    intents: [{ id: 1, text: '验证逆序假设能否还原明文', refs: [1] }],
    eliminated: [], rejected: [], goal: null } });
assert.match(f.text, /异或 0x3c/);
assert.match(f.text, /因为|区分/);
assert.equal(push2({ event: 'progress', kind: 'lane-rate', agent: '路2 副',
  tokens: 1000, aggTokens: 1000, phase: '商讨第 1 轮' }), null);
f = push2({ event: 'progress', kind: 'lane-rate', agent: '路2 副',
  tokens: 69077, aggTokens: 69077, phase: '商讨第 3 轮' });
assert.ok(f && f.narration.totalTokens === 69077);
assert.match(f.text, /69077 token/);

const rs = read('crates/memchain-agent/src/execute.rs');
assert.match(rs, /!lane_pruned\[i\]\.swap\(true/, 'D4 商讨剪枝 once');
assert.match(rs, /!lane_pruned\[slow\]\.swap\(true/, '执行剪枝 once');
assert.match(rs, /商讨纠偏/, '主路商讨周期纠偏真调用');
assert.doesNotMatch(rs, /主不参与解题推理/);
assert.match(rs, /discuss_board\.ingest_line/, '商讨发言上黑板');
assert.match(rs, /emit_board\(&agent, discuss_board\)/);
assert.match(rs, /discuss_done\.store\(true/);
// D1 解题强制执行
assert.match(rs, /solving_signal/, 'D1 解题信号检测');
assert.match(rs, /let solving = !signals\.is_empty\(\);\s+let pure_discuss_kw/, 'D1 解题信号判定');
assert.match(rs, /let mode = if solving \{\s+"execute"/, 'D1 覆盖持久化 discuss 强制 execute');
assert.match(rs, /mode来源：请求mode=/, 'D1 判定来源明示');
// D2 中途共享 / D3 早停
assert.match(rs, /ingest_tool_conclusion/, 'D2 工具关键点中途入板广播');
assert.match(rs, /verified_solution\(\)/, 'D3 已验证解判定');
assert.match(rs, /已验证解广播/, 'D3 广播早停');
assert.match(rs, /solved_broadcast\.swap\(true/, 'D3 只广播一次');
const bb = read('crates/memchain-agent/src/blackboard.rs');
assert.match(bb, /pub fn verified_solution/, 'D3 凭据=goal/真工具验证flag');

const diag = read('app/src/lib/diagLog.ts');
assert.match(diag, /laneTotal/);
assert.match(diag, /usage 缺失，以各路累计对齐/);
assert.match(read('app/src/store/useAppStore.ts'),
  /laneTotal > 0 \? \{ usage:/);
assert.match(read('sidecar/server.mjs'), /aggTokens: totalTokens\(\)/);

const sp = read('app/src/lib/successPath.ts');
assert.match(sp, /if \(!board\?\.goal && !goalNode\)\s+return \{ ids: out/);
assert.match(sp, /successLinks/, 'U3 虚拟红边补断链');
assert.match(sp, /goal\?\.refs/);
assert.match(sp, /记错/);
const consoleTsx = read('app/src/components/ChainConsole.tsx');
assert.match(consoleTsx, /successLinks\(p\.nodes, p\.board\)/);
assert.match(consoleTsx, /success: !!successIds\?\.has\(n\.id\)/);
assert.match(consoleTsx, /success=\{!!successIds\?\.has\(n\.id\)\}/);
const css = read('app/src/styles/console.css');
assert.match(css, /\.gedge\.success\{stroke:#e5484d/);
assert.match(css, /\.tnode\.success\{border-color:#e5484d[^}]*box-shadow:[^}]*rgba\(229,72,77/);
assert.match(read('app/src/lib/narration.ts'), /只显关键点/);
assert.match(read('app/src/components/NarrationPanel.tsx'), /useState\(false\)/);
console.log('071 contract ok: D1-D5/剪枝1次/汇总1次/token对齐/成功链红线');
