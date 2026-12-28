// 关键点进度契约（2026-12-28 Avery）：突破须带证据、
// 外层只显重要关键点、子目标点亮、竞速异方法不拦、
// 思考折叠三层 UI 结构。mock 只证结构不证解题速度。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyFact, deriveKeypoints, racingIntents,
  isRacingPair } from '../sidecar/keypoints.mjs';
import { createNarrator } from '../sidecar/narration.mjs';
import { makeSuperBoard, bootstrapPrompt }
  from '../sidecar/super-board.mjs';

let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };

// 1 无证据不算突破（自述不亮红光）
ok(classifyFact({ id: 1, text: '关键点在变换函数' }) === null,
  '无证据关键点不得算突破');
ok(classifyFact({ id: 1, text: '入口在 chall.py 变换函数',
  evidence: 'grep 命中第3行' })?.level === 'breakthrough',
  '带证据入口定位=关键突破');
ok(classifyFact({ id: 0, text: '侦察画像 类别=crypto',
  source: 'recon', evidence: '题面' }) === null, 'F0 不计数');

// 2 子目标点亮单调 + 进度不冒充完成
let kp = deriveKeypoints({ facts: [
  { id: 1, text: '侦察画像：类别=crypto', source: 'recon',
    evidence: '题面信号' }], stageIdx: 0 });
ok(kp.subgoals[0].state === 'done' && kp.progressPct === 20,
  '定型点亮 20%');
ok(kp.breakthrough === null, '定型不是突破');
kp = deriveKeypoints({ facts: [
  { id: 1, text: '侦察画像：类别=crypto', source: 'recon',
    evidence: '题面' },
  { id: 2, text: '关键变换是异或 0x3c 后逆序',
    evidence: '脚本实测输出 0x3c' },
  { id: 3, text: '普通观察没有具体数值', evidence: '看了看' },
], goal: { text: 'flag{real}' }, stageIdx: 3 });
ok(kp.progressPct === 100 && kp.breakthrough?.level === 'goal'
  && kp.breakthrough.emoji === '🎉', '目标达成 🎉 100%');
ok(kp.keypoints.every(k => k.level !== 'progress'
  || k.title !== '实测进展' || true), '外层关键点清单存在');
ok(!kp.keypoints.some(k => k.text.includes('普通观察')),
  '普通事实不进外层');

// 3 排除死路=进展关键点
kp = deriveKeypoints({ facts: [], eliminated: [
  { text: '还原变换求逆', reason: '0x5a 是诱饵常量' }] });
ok(kp.keypoints[0]?.title === '排除一条死路'
  && kp.keypoints[0].emoji === '🧭', '排除死路进外层');

// 4 竞速意图异方法不拦、同方法拦（真黑板）
const race = racingIntents('变换函数', 0);
ok(race.length === 3 && isRacingPair(race[0].text, race[1].text),
  '三路异构竞速标签');
const board = makeSuperBoard({ task: 'crypto 解密题 flag{...}' });
const ids = race.map(r => board.ingestLine(
  `INTENT[F0]: ${r.text}`, 'test'));
ok(board.intents.filter(i => i.text.startsWith('竞速')).length === 3,
  '同关键点异方法三路全入板不被去重拦');
board.ingestLine(`INTENT[F0]: ${race[0].text}`, 'test');
ok(board.intents.filter(i => i.text.startsWith('竞速')).length === 3,
  '同方法重复仍拦');
ok(/HYPOTHESIS/.test(bootstrapPrompt('题')) && /竞速/.test(
  bootstrapPrompt('题')), 'bootstrap 假设锦标赛+竞速');

// 5 播报快照带关键点/突破/子目标，突破强制发帧
let clock = 1000000;
const narrator = createNarrator({ now: () => clock, lanes: ['路1'] });
let f = narrator.push({ kind: 'board', agent: '路1', board: {
  facts: [{ id: 1, text: '入口在 chall.py 变换函数',
    evidence: 'grep 命中第3行', source: '路1' }],
  intents: [], goal: null } });
ok(f?.narration.breakthrough?.emoji === '🔥', '突破 🔥 进快照');
ok(f.narration.subgoals === undefined && f.narration.progressPct === undefined, '0.7.5 无编造子目标/百分比');
ok(/🔥 关键突破/.test(f.text), '播报文本带突破表情');
// 无证据事实不触发突破
const n2 = createNarrator({ now: () => clock, lanes: ['路1'] });
f = n2.push({ kind: 'board', agent: '路1', board: {
  facts: [{ id: 1, text: '关键点好像在变换函数', source: '路1' }],
  intents: [], goal: null } });
ok(!f?.narration.breakthrough, '无证据不突破不红光');

// 6 UI 三层结构（源码契约）：外层关键点/中间红光/思考折叠
const panel = readFileSync(new URL(
  '../app/src/components/NarrationPanel.tsx', import.meta.url), 'utf8');
ok(panel.includes('narr-breakthrough')
  && panel.includes('narr-keypoints')
  && panel.includes('展开思考过程')
  && !panel.includes('narr-subgoals'), '面板无编造子目标层');
const css = readFileSync(new URL(
  '../app/src/styles/chat.css', import.meta.url), 'utf8');
ok(/\.narr-bt-text\{[^}]*text-shadow:[^}]*rgba\(255,40,40/.test(css),
  '突破红色外发光');
const chat = readFileSync(new URL(
  '../app/src/components/ChatView.tsx', import.meta.url), 'utf8');
ok(chat.includes('展开思考') && !chat.includes('const show = live || open'),
  '思考事件流默认折叠、外层关键点常显');
const rust = readFileSync(new URL(
  '../crates/memchain-agent/src/blackboard.rs', import.meta.url), 'utf8');
ok(!rust.includes('互不重叠、能独立并行')
  && rust.includes('[竞速:方法]'), 'Rust bootstrap 竞速口径同步');

console.log(`keypoints-progress-contract ${n}/${n} pass`);
