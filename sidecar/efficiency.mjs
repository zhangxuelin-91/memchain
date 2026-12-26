// 解题效率路由（第5轮）：并发只在能提高速度/进展时开。
// 难度判定信号：题面长度、附件类型/数量、硬关键词、多问
// 结构；简单题单路 bootstrap 直解（命中 GOAL 不开多路，
// 未命中才升级三路）、中等三路、难题才全路超级。弱路
// 连续无新 fact 摘除释放意图。纯函数可单测，mock 对照
// 见 tests/efficiency-round5.mjs。
import { estimateTokensJs } from './super-board.mjs';

const HARD_KW = [
  'flag', 'ctf', '逆向', 'exploit', 'pwn', '漏洞', '固件', 'pcap',
  '破解', '反编译', '堆溢出', 'shellcode', 'rop', '注入攻击',
  '提权', '绕过', '解密', '密文', '抓包', '渗透', '木马',
  '脱壳', '调试器', '汇编', '二进制', '溢出',
];
const HARD_EXT = new Set(['pcap', 'pcapng', 'elf', 'exe', 'bin', 'apk',
  'so', 'dll', 'img', 'iso', 'dmp', 'cap', 'zip', 'rar', '7z', 'tar', 'gz']);
const MED_EXT = new Set(['py', 'c', 'cpp', 'h', 'js', 'ts', 'java', 'go',
  'rs', 'php', 'png', 'jpg', 'jpeg', 'gif', 'pdf', 'docx', 'xlsx', 'pptx',
  'mp3', 'wav', 'mp4', 'db', 'sqlite', 'json', 'log']);
const EXPLAIN_KW = ['什么是', '解释一下', '介绍一下', '区别是什么', '怎么读', '翻译'];

export function classifyDifficulty(task, attachments = []) {
  const t = String(task || '');
  const lower = t.toLowerCase();
  const signals = [];
  let score = 0;
  // 附件：二进制/抓包/压缩包是硬信号，代码/图片/文档中等
  const exts = (attachments || []).map(a => {
    const name = String(a?.name || a?.path || a || '').toLowerCase();
    return name.includes('.') ? name.split('.').pop() : '';
  }).filter(Boolean);
  // 题面里提到的附件文件名也算（前端把附件名拼进 task 时）
  for (const m of lower.matchAll(/\.([a-z0-9]{2,7})\b/g))
    if (HARD_EXT.has(m[1]) || MED_EXT.has(m[1])) exts.push(m[1]);
  const hardExt = [...new Set(exts.filter(e => HARD_EXT.has(e)))];
  const medExt = [...new Set(exts.filter(e => MED_EXT.has(e)))];
  if (hardExt.length) { score += 3; signals.push(`硬附件 .${hardExt.join('/.')}`); }
  if (medExt.length) { score += 1; signals.push(`附件 .${medExt.join('/.')}`); }
  if (exts.length && /修复|分析|找\s*bug|调试|实现|编写|处理|提取|解压/.test(t)) {
    score += 1; signals.push('附件+动手任务');
  }
  if (exts.length >= 3) { score += 1; signals.push(`附件 ${exts.length} 个`); }
  const kw = HARD_KW.filter(k => lower.includes(k));
  if (kw.length) {
    score += Math.min(3, kw.length);
    signals.push(`硬关键词 ${kw.slice(0, 4).join('/')}`);
  }
  if (t.length > 4000) { score += 2; signals.push(`题面长 ${t.length} 字`); }
  else if (t.length > 1200) { score += 1; signals.push(`题面 ${t.length} 字`); }
  const parts = (t.match(/(^|\n)\s*(\d+[.、)]|[-*])\s/g) || []).length;
  if (parts >= 4) { score += 1; signals.push(`多问结构 ${parts} 项`); }
  if ((t.match(/```/g) || []).length >= 2) { score += 1; signals.push('含代码块'); }
  // 纯概念解释短问：即使带硬关键词也不开多路
  const explain = EXPLAIN_KW.some(k => t.includes(k));
  if (explain && t.length < 160 && !hardExt.length) {
    return { level: 'simple', score: 0,
      signals: [...signals, '短概念解释问'],
      recommendedLanes: 1,
      expectedGain: '单路直解即可，多路只会重复烧 token 不提速' };
  }
  const level = score >= 4 ? 'hard' : score >= 2 ? 'medium' : 'simple';
  return { level, score, signals,
    recommendedLanes: level === 'hard' ? 12 : level === 'medium' ? 3 : 1,
    expectedGain: level === 'hard'
      ? '难题多假设并行：墙钟约降为单路串行试错的 1/路数（mock 对照见效率报告），早停省未跑量'
      : level === 'medium'
        ? '三路分工并行：墙钟约 1/3，token 约 3 倍换速度；简单题不开'
        : '单路直解即可，多路只会重复烧 token 不提速' };
}

// 路数规划：达不到提高的配置默认不开。force=true 时尊重
// 用户显式全开（UI 明示预计收益后自选）。
export function planLanes(requested, difficulty, { force = false } = {}) {
  const req = Math.max(1, Math.min(12, Math.trunc(requested) || 1));
  if (force || req === 1)
    return { lanes: req, routed: false,
      reason: force ? '用户显式全开，不做难度路由' : '本就单路' };
  const lanes = Math.min(req, difficulty.recommendedLanes);
  return { lanes, routed: lanes < req,
    reason: lanes < req
      ? `${difficulty.level} 题（${difficulty.signals.join('、') || '无硬信号'}）：${req} 路→${lanes} 路，${difficulty.expectedGain}`
      : `${difficulty.level} 题：${lanes} 路并行有收益` };
}

// bootstrap 后升级判定：简单题首路命中 GOAL 不开多路；
// 未命中（有 intent 待探索或无关键事实卡住）才升级三路，
// 只补跑其余路，不重跑首路。
export function escalateAfterBootstrap({ goal, keyFacts, intents,
  currentLanes, requested }) {
  if (goal) return { lanes: currentLanes, escalate: false,
    reason: 'bootstrap 已命中 GOAL，不开多路' };
  if (currentLanes >= Math.min(3, requested))
    return { lanes: currentLanes, escalate: false, reason: '已是三路以上' };
  const lanes = Math.min(3, requested);
  return { lanes, escalate: lanes > currentLanes,
    reason: intents > 0
      ? `bootstrap 未直解但产出 ${intents} 个 intent，升级 ${lanes} 路并行探索`
      : keyFacts > 0
        ? 'bootstrap 有关键事实未达成，升级三路分方向'
        : 'bootstrap 无关键事实卡住，升级三路换假设' };
}

// 弱路摘除：连续 barrenRounds 轮无新 fact，或单轮耗时超
// barrenTimeoutMs 且无新 fact，摘除该路（释放意图给强路）。
// 全摘除时保留产出最多的一路防死锁。
export function makeLaneTracker({ barrenRounds = 2,
  barrenTimeoutMs = 240000 } = {}) {
  const lanes = new Map();
  const get = i => {
    if (!lanes.has(i))
      lanes.set(i, { rounds: 0, facts: 0, barren: 0, weakEvidence: 0, pruned: false, reason: '' });
    return lanes.get(i);
  };
  return {
    record(i, newFacts, elapsedMs = 0, evidencedFacts = null) {
      const s = get(i);
      if (s.pruned) return s;
      s.rounds++; s.facts += Math.max(0, newFacts);
      s.barren = newFacts > 0 ? 0 : s.barren + 1;
      // 投机分支剪枝：有 fact 但连续无证据 = 证据弱分支早剪
      if (evidencedFacts !== null)
        s.weakEvidence = evidencedFacts > 0 ? 0 : s.weakEvidence + 1;
      if (s.weakEvidence >= barrenRounds && newFacts > 0) {
        s.pruned = true;
        s.reason = `连续 ${s.weakEvidence} 轮事实无证据，证据弱分支剪枝`;
      } else if (s.barren >= barrenRounds) {
        s.pruned = true;
        s.reason = `连续 ${s.barren} 轮无新 fact`;
      } else if (newFacts === 0 && elapsedMs > barrenTimeoutMs) {
        s.pruned = true;
        s.reason = `单轮 ${Math.round(elapsedMs / 1000)}s 无新 fact 超时`;
      }
      return s;
    },
    isPruned(i) { return !!lanes.get(i)?.pruned; },
    prunedList() {
      return [...lanes.entries()].filter(([, s]) => s.pruned)
        .map(([i, s]) => ({ lane: i, reason: s.reason, facts: s.facts }));
    },
    // 全部候选路都被摘除时放回产出最多的一路
    ensureAlive(candidates) {
      const alive = candidates.filter(i => !this.isPruned(i));
      if (alive.length || !candidates.length) return alive;
      const best = [...candidates].sort(
        (a, b) => (lanes.get(b)?.facts || 0) - (lanes.get(a)?.facts || 0))[0];
      const s = get(best);
      s.pruned = false; s.barren = 0;
      s.reason = '全路无进展，放回产出最多一路防死锁';
      return [best];
    },
    stats() {
      return [...lanes.entries()].map(([i, s]) => ({ lane: i, ...s }));
    },
  };
}

// 汇总瘦身：各路全文与黑板事实重复，汇总只喂紧凑黑板 +
// 每路 FACT/GOAL 行与结论尾巴，不再全图+全文双份。
export function clipStepForSummary(text, maxChars = 900) {
  const t = String(text || '');
  if (t.length <= maxChars) return t;
  const boardLines = t.split('\n').filter(l =>
    /^\s*(FACT:|GOAL|INTENT|REFUTE|ELIMINATE)/i.test(l));
  const tail = t.slice(-Math.floor(maxChars / 2));
  const kept = [...boardLines, '…（中段省略，事实见黑板）…', tail]
    .join('\n');
  return kept.length <= maxChars + 200 ? kept
    : kept.slice(0, maxChars) + '\n…（截断）';
}
export function summaryPrompt(boardCompact, steps) {
  const body = steps.map(s =>
    `【${s.agent}】\n${clipStepForSummary(s.text)}`).join('\n\n');
  return `汇总裁决下面 ${steps.length} 路并行结果，冲突以黑板证据为准，给最终结论。任务在黑板 F0，不再重复。\n\n${boardCompact}\n${body}`;
}

// 早停省量估算：被早停路按已完成路平均 token 估未跑量
// （mock 对照用真值校准；真模型为估算，明示 estimated）。
export function earlyStopSaved({ abortedSpent, completedAvg }) {
  if (!abortedSpent.length || !(completedAvg > 0))
    return { savedTokens: 0, abortedLanes: abortedSpent.length };
  const saved = abortedSpent.reduce(
    (a, spent) => a + Math.max(0, completedAvg - spent), 0);
  return { savedTokens: Math.round(saved),
    abortedLanes: abortedSpent.length, estimated: true };
}
export { estimateTokensJs };

// ---- 突破手段（00:05 追加）：异构专长派活 + 验证路 ----
// 专长词表：intent 文本命中哪类词，就派给该专长路；路的
// 专长由模型名关键词推断，无信号时按路号轮转保证异构
// （多方向真分工，不全挤同一假设）。
export const SPECIALTIES = [
  { key: 'reverse', label: '逆向/二进制', kw: ['逆向', '反汇编', 'ida', 'ghidra', 'elf', '二进制', '脱壳', '汇编', '调试', '函数', '偏移'] },
  { key: 'crypto', label: '密码/数学', kw: ['加密', '解密', '密文', '异或', 'xor', 'rsa', 'aes', '哈希', 'hash', '密钥', '变换', '模'] },
  { key: 'web', label: 'Web/注入', kw: ['web', 'http', '注入', 'sql', 'xss', '接口', '请求', 'cookie', 'session', '上传', '绕过'] },
  { key: 'forensics', label: '取证/流量', kw: ['pcap', '流量', '抓包', '取证', '日志', '内存', '镜像', '文件头', '隐写', '图片'] },
  { key: 'code', label: '代码/脚本', kw: ['代码', '脚本', 'python', '源码', '函数实现', '算法', '复现', '编写', '程序'] },
  { key: 'pwn', label: 'Pwn/利用', kw: ['pwn', '溢出', 'rop', 'shellcode', '堆', '栈', '提权', 'exploit', '漏洞利用'] },
];
export function specialtyScore(text, specialtyKey) {
  const sp = SPECIALTIES.find(x => x.key === specialtyKey);
  if (!sp) return 0;
  const t = String(text || '').toLowerCase();
  return sp.kw.reduce((a, k) => a + (t.includes(k) ? 1 : 0), 0);
}
export function laneSpecialty(slotLabel, laneIdx) {
  const t = String(slotLabel || '').toLowerCase();
  const byName = [
    ['code', ['code', 'coder', 'deepseek-coder', 'qwen-coder']],
    ['reverse', ['reverse', 'ida']],
    ['crypto', ['crypto', 'math']],
    ['web', ['web']],
  ].find(([, kws]) => kws.some(k => t.includes(k)));
  if (byName) return SPECIALTIES.find(x => x.key === byName[0]);
  return SPECIALTIES[laneIdx % SPECIALTIES.length];
}
// 验证路提示：专核其他路 fact 证据，假/无证据事实 REFUTE
// 拦截，矛盾 intent 随之自动淘汰，不让假事实带偏全队。
export function verifyPrompt(boardCompact) {
  return `你是验证路（Verifier）：只核对黑板上其他路的事实，不探索新方向。逐条检查 F1 起每条事实的证据是否真支撑结论；证据缺失、与工具数值矛盾、疑似诱饵的，逐行写 REFUTE F编号: 理由；证据扎实的逐行写 FACT: 已核实 F编号 结论成立 | 证据：复核关键行。不要写 GOAL。\n\n${boardCompact}`;
}
// 商讨记录瘦身口径（与 Rust discuss_shown 同）：超 8000 字
// 只带头 2000 + 尾 6000，中段省略明示，防每轮全量重发
// O(轮数^2) 烧 token。
export function discussShown(transcript, cap = 8000) {
  const t = String(transcript || '');
  if (t.length <= cap) return t;
  return t.slice(0, 2000)
    + `\n…（商讨中段 ${t.length - 8000} 字省略，结论在尾部）…\n`
    + t.slice(-6000);
}
