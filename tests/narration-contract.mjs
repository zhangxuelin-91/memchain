// 过程播报 mock 实测：逐阶段事件 → 播报文本序列断言
// （阶段推进、事实产出、卡点出现、预计剩余变化、签名门控、
// 主路/副路/队友路状态、模型自述有则用无则模板、历史时间线）。
// 本地模板生成零模型 token：引擎无任何模型调用，纯事件驱动。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createNarrator, normalizeEvent, humanizeTool, humanizeToolError }
  from '../sidecar/narration.mjs';

let clock = 1_000_000;
const now = () => clock;
const tick = (ms) => { clock += ms; };
const n = createNarrator({
  now, stuckMs: 45000,
  lanes: ['路1 本机 · provider / main', '路2 本机 · provider / sub',
    '路3 队友甲 · model-x'],
});
const frames = [];
const push = (ev) => {
  const f = n.push(ev);
  if (f) frames.push(f);
  return f;
};

// 1) 启动：侦察阶段、主路规划中、副路/队友路待命、预计剩余标注估算
let f = push({ event: 'progress', kind: 'multi-start', text: '多智能体已启动' });
assert.ok(f && f.kind === 'narration');
assert.equal(f.narration.stage, '侦察');
assert.match(f.text, /侦察阶段/);
assert.match(f.text, /主路.*规划中/);
assert.match(f.text, /副路.*待命/);
assert.match(f.text, /队友路.*待命/);
assert.match(f.text, /预计剩余约 3-5 轮（估算）/);
assert.match(f.text, /还没有确认的事实/);
const etaRecon = f.narration.eta.hi;

// 2) 签名门控：心跳 thinking 只涨秒数不重发（不刷屏不闪烁）
tick(15000);
assert.equal(push({ event: 'progress', kind: 'thinking',
  agent: '路1 本机 · provider / main', text: '路1 执行中 · 已 15s' }), null,
  '心跳签名不变必须被门控');
tick(15000);
assert.equal(push({ event: 'progress', kind: 'thinking',
  agent: '路2 本机 · provider / sub', text: '路2 执行中 · 已 30s' }), null);

// 3) 各路开跑 + 工具事件人话（不是只列工具名/文件名）
f = push({ event: 'progress', kind: 'lane-start',
  agent: '路1 本机 · provider / main', text: '路1 开始bootstrap' });
assert.match(f.text, /主路.*执行中/);
assert.match(f.text, /直解/);
f = push({ event: 'tool', phase: 'start', agent: '路2 本机 · provider / sub',
  name: 'exec', args: 'unzip -l chall.zip' });
assert.match(f.text, /解开附件/);
assert.ok(!/^【.*】调用工具/.test(f.text), '播报不能只列工具名');
assert.equal(humanizeTool('grep', 'transform'), '正在搜关键线索、缩小范围');

// 4) 事实产出 → 阶段推进到定位、事实进播报、下一步更新
f = push({ event: 'progress', kind: 'board', agent: '路2 本机 · provider / sub',
  text: '新事实', board: {
    facts: [{ id: 1, text: '入口在 chall.py 变换函数', evidence: 'grep 命中第3行', source: '路2' }],
    intents: [{ id: 0, text: '还原变换求逆', source: '路1' }],
    eliminated: [], rejected: [], goal: null } });
assert.equal(f.narration.stage, '定位');
assert.match(f.text, /新事实入板：入口在 chall\.py/);
assert.match(f.text, /已确认 1 条事实/);
assert.match(f.text, /下一步打算推进方向「还原变换求逆」/);
assert.ok(f.narration.eta.hi < etaRecon, '阶段推进预计剩余应收窄');
assert.match(f.text, /预计剩余约 2-4 轮（估算）/);

// 5) 主路首轮完成（整题未完→等事实）→ 认领方向进利用阶段
push({ event: 'progress', kind: 'lane-done',
  agent: '路1 本机 · provider / main', text: '路1 完成（20s）' });
f = push({ event: 'progress', kind: 'claim', agent: '路3 队友甲 · model-x',
  intent: '还原变换求逆', text: '路3 认领方向：还原变换求逆' });
assert.equal(f.narration.stage, '利用');
assert.match(f.text, /队友路.*执行中.*还原变换求逆/);
assert.match(f.text, /主路.*等事实/);
assert.match(f.text, /预计剩余约 1-3 轮（估算）/);

// 6) 卡点出现：工具出错 + 方向被淘汰退回定位 + 预计上界放宽
f = push({ event: 'tool', phase: 'error', agent: '路3 队友甲 · model-x',
  name: 'exec', result: '远端校验不通过' });
assert.match(f.text, /卡点：.*工具出错/);
assert.ok(f.narration.stuck.includes('工具出错'));
const etaStuck = f.narration.eta.hi;
f = push({ event: 'progress', kind: 'board', agent: '路2 本机 · provider / sub',
  text: '黑板更新', board: { facts: [], intents: [], rejected: [], goal: null,
    eliminated: [{ id: 0, text: '还原变换求逆', reason: '0x5a 是诱饵常量，与实测矛盾' }] } });
assert.equal(f.narration.stage, '定位', '利用方向被证伪应退回定位并明说');
assert.match(f.text, /方向被淘汰/);
assert.ok(etaStuck >= 3);

// 7) 长时间无进展卡点（心跳跨阈值才报一次）
tick(60000);
f = push({ event: 'progress', kind: 'thinking',
  agent: '路2 本机 · provider / sub', text: '路2 执行中 · 已 90s' });
assert.ok(f, '长时间无新事实必须报卡点');
assert.match(f.text, /卡点：长时间没有新事实/);
tick(15000);
assert.equal(push({ event: 'progress', kind: 'thinking',
  agent: '路2 本机 · provider / sub', text: '路2 执行中 · 已 105s' }), null,
  '同一卡点不重复刷屏');

// 8) 模型自述摘要有则用（lane-done summary），无则模板兜底
f = push({ event: 'progress', kind: 'lane-done',
  agent: '路2 本机 · provider / sub', summary: '已确认真变换是异或 0x3c 后逆序',
  text: '路2 完成（40s）' });
assert.match(f.text, /本轮自述：已确认真变换/);
f = push({ event: 'progress', kind: 'lane-done',
  agent: '路3 队友甲 · model-x', text: '路3 完成（41s）' });
assert.match(f.text, /本轮跑完，产出已回黑板/, '无自述走模板兜底');

// 9) 目标达成 → 验证阶段；汇总 → 主路汇总；完成 → 预计已完成
f = push({ event: 'progress', kind: 'board', agent: '路1 本机 · provider / main',
  text: '黑板更新', board: { facts: [{ id: 2, text: '远端校验返回 correct',
    evidence: '校验响应 correct', source: '路1' }],
    intents: [], eliminated: [], rejected: [],
    goal: { who: '路1', text: 'flag{real}' } } });
assert.equal(f.narration.stage, '验证');
assert.match(f.text, /目标达成：flag\{real\}/);
assert.equal(push({ event: 'progress', kind: 'thinking',
  agent: '路1 本机 · provider / main', text: '副路独跑超宽限已剪枝，用已有商讨汇总裁决' })?.narration.stage,
  '验证', '剪枝文本不误报汇总开始');
f = push({ event: 'progress', kind: 'lane-start', phase: '汇总中（裁决）',
  agent: '路1 本机 · provider / main', text: '路1 · 汇总中（裁决） 开始' });
assert.equal(f.narration.stage, '汇总');
assert.match(f.text, /主路.*汇总/);
f = push({ event: 'progress', kind: 'multi-done', text: '各路完成，主智能体已汇总' });
assert.equal(f.narration.stage, '完成');
assert.match(f.text, /已完成/);
assert.equal(f.narration.eta.hi, 0);

// 10) 历史播报时间线：只追加、阶段序列单调推进（淘汰退回除外）、可回看
const hist = n.history();
assert.equal(hist.length, frames.length);
assert.deepEqual(hist.map((h) => h.stage),
  ['侦察', '侦察', '侦察', '定位', '定位', '利用', '利用', '定位',
    '定位', '定位', '定位', '验证', '验证', '汇总', '完成']);
for (const h of hist) {
  assert.ok(h.text.length <= 420, '播报文本封顶，trace 持久化不截断');
  assert.ok(h.signature, '每条播报带签名');
  assert.ok(h.eta && h.eta.text, '结构化 ETA 恒有');
  assert.ok(h.next, '结构化下一步恒有');
}

// 11) core 多路兜底：进度文本里的 FACT/INTENT 行也能喂叙述
const ev = normalizeEvent({ event: 'progress', kind: 'thinking', agent: '路1',
  text: 'FACT: 端口是 18080 | 证据：ss 显示\nINTENT[F1]: 打 18080 端口' });
assert.equal(ev.type, 'board');
assert.equal(ev.board.facts[0].text, '端口是 18080');

// 12) 前端同源静态断言：对话与控制台共用 NarrationPanel、
// 签名门控 memo、黑白样式、无原生 alert
const chat = readFileSync(new URL('../app/src/components/ChatView.tsx', import.meta.url), 'utf8');
const console_ = readFileSync(new URL('../app/src/components/ChainConsole.tsx', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../app/src/components/NarrationPanel.tsx', import.meta.url), 'utf8');
const css = readFileSync(new URL('../app/src/styles/chat.css', import.meta.url), 'utf8');
const server = readFileSync(new URL('../sidecar/server.mjs', import.meta.url), 'utf8');
assert.match(chat, /<NarrationPanel events=\{trace\.events\}/);
assert.match(console_, /<NarrationPanel events=\{p\.narrationEvents/);
assert.match(console_, /过程播报/);
assert.match(panel, /narrationSignature\(prev\.events\) === narrationSignature\(next\.events\)/,
  '签名门控 memo 不闪烁');
assert.match(panel, /历史播报/, '历史时间线可回看');
assert.ok(!/\balert\s*\(/.test(panel + chat + console_), '无原生 alert');
const narrCss = css.slice(css.indexOf('.narr-panel'));
// 2026-12-28 Avery 指定：突破红色外发光为黑白 UI 唯一例外
assert.ok(!/#[0-9a-f]{3,8}\b/i.test(narrCss
  .replace(/rgba\([^)]*\)/g, '').replace(/#e02424/g, '')),
  '播报样式黑白：除突破红光外无彩色 hex');
assert.match(narrCss, /\.narr-bt-text\{[^}]*text-shadow/,
  '突破红色外发光存在');
assert.match(server, /createNarrator/, 'sidecar 本地叙述引擎');
assert.match(server, /kind: 'board'/, '黑板增量事件喂叙述引擎');

// 13) 播报去重 + 工具错误人话
{
  const n2 = createNarrator({ now, lanes: ['路1 主路', '路2 副'] });
  const err = (result) => n2.push({ event: 'tool', phase: 'error',
    agent: '路2 副', name: 'exec', result });
  const f1 = err('ENOENT: no such file or directory, open /tmp/a.zip');
  assert.ok(f1 && /文件\/路径不存在/.test(f1.text), `工具错误人话: ${f1?.text}`);
  assert.ok(!/ENOENT: no such file or directory, open/.test(
    f1.text.replace(/（原文：[^）]*）/g, '')), '原文只留短摘要不整段甩');
  tick(1000);
  assert.equal(err('ENOENT: no such file or directory, open /tmp/b.zip'), null,
    '同路同类工具错误重复只报一次');
  tick(1000);
  const f2 = err('Connection refused 127.0.0.1:8080');
  assert.ok(f2 && /连不上目标服务/.test(f2.text), '换类错误照常播报');
  assert.match(humanizeToolError('exec', 'bash: nmap: command not found').text,
    /工具没装/);
  assert.match(humanizeToolError('exec', 'ModuleNotFoundError: No module named z3').text,
    /缺依赖库/);
  // 事实近重复（标点/空格差异）不重复计数播报
  const bf = (text) => n2.push({ event: 'progress', kind: 'board',
    agent: '路2 副', text: '黑板', board: {
      facts: [{ id: 5, text, evidence: 'e', source: '路2' }],
      intents: [], eliminated: [], rejected: [], goal: null } });
  tick(31000);
  assert.ok(bf('端口是 18080，已确认'));
  tick(1000);
  assert.equal(bf('端口是18080 已确认。'), null, '事实近重复去重');
  // 同 headline 30 秒内连发去重
  const n3 = createNarrator({ now, lanes: ['路1 主路'] });
  const start = () => n3.push({ event: 'progress', kind: 'lane-start',
    agent: '路1 主路', text: '开始bootstrap' });
  assert.ok(start());
  tick(1000);
  assert.equal(start(), null, '同 headline 连发去重不刷屏');
}

console.log(`narration-contract ok: ${hist.length} 条播报，阶段序列 ${hist.map((h) => h.stage).join('→')}`);
for (const h of hist) console.log(`  [${h.stage}] ${h.text}`);
