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
      lanes.set(i, { rounds: 0, facts: 0, barren: 0, weakEvidence: 0, pruned: false, reason: '', grace: 0 });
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
      // 刚切替补宽限 1 轮：本轮不剪（新模型还没机会产出），
      // 宽限轮仍记 barren，下轮起恢复正常剪枝判定
      if (s.grace > 0) { s.grace--; return s; }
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
    // 切替补/换回主模型：旧模型的 barren/弱证据账不继承给
    // 新模型（审计：刚切替补带 barren 被摘），清零+1 轮宽限
    noteFailover(i) {
      const s = get(i);
      s.barren = 0; s.weakEvidence = 0; s.grace = 1;
      if (s.pruned) { s.pruned = false; s.reason = '切替补放回，宽限 1 轮'; }
      return s;
    },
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
  return `汇总裁决下面 ${steps.length} 路并行结果，冲突以黑板证据为准，给最终结论。任务在黑板 F0，不再重复。结论证据门控：禁止无证据判无解——没找到只能报「未突破」并列已试方向/证据/下一步换思路（出题人角度找巧路、假设锦标赛小步验证、换入口、复核前提）；只有黑板已穷尽方向清单且有工具证据时才可下否定结论并附清单。思路要明确：结论先行，依据引事实编号。\n\n${boardCompact}\n${body}`;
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

// ---- 注入总预算仲裁（修复C）----
// 此前记忆 3200+前沿 800+知识库 3600+规格各管上限、没人管
// 总和；超级多路知识库每本机路每轮重复注入、队友路零注入。
// 口径与 Rust routes.rs arbitrate_injection 同值同义（契约
// 测试锁常量）：总上限 7000 字，优先级 规格(1)>记忆(2)>
// 前沿(3)>知识库(4)，超限从低优先级先截，截断明示不静默。
export const INJECTION_TOTAL_CAP = 7000;
export const INJECTION_PRIORITY = { spec: 1, memory: 2, frontier: 3, knowledge: 4 };
export function arbitrateInjection(blocks, totalCap = INJECTION_TOTAL_CAP) {
  const cap = Math.max(0, Math.trunc(totalCap) || 0);
  const items = (blocks || []).filter(b => b && String(b.text || '').trim())
    .map((b, idx) => ({ name: String(b.name || '注入'), priority: b.priority ?? 9,
      text: String(b.text), idx }));
  let total = items.reduce((n, b) => n + b.text.length, 0);
  const cuts = [];
  // 低优先级先截：同优先级后加入的先截
  const order = [...items].sort((a, b) => b.priority - a.priority || b.idx - a.idx);
  for (const b of order) {
    if (total <= cap) break;
    const over = total - cap;
    if (b.text.length <= over) {
      cuts.push(`${b.name}整块省略（${b.text.length}字）`);
      total -= b.text.length; b.text = '';
    } else {
      const suffix = `\n…（注入总预算 ${cap} 字，${b.name}已截断 ${over} 字，低优先级先截）`;
      const keep = Math.max(0, b.text.length - over - suffix.length);
      b.text = b.text.slice(0, keep) + suffix;
      cuts.push(`${b.name}截断 ${over} 字`);
      total = cap;
    }
  }
  const kept = items.filter(b => b.text)
    .sort((a, b) => a.priority - b.priority || a.idx - b.idx);
  return { blocks: kept.map(b => ({ name: b.name, priority: b.priority, text: b.text })),
    totalChars: kept.reduce((n, b) => n + b.text.length, 0),
    cap, cuts,
    note: cuts.length
      ? `注入总预算仲裁：总上限 ${cap} 字，${cuts.join('；')}（优先级 规格>记忆>前沿>知识库）`
      : '' };
}
// 知识库摘要块：top 2-3 条只带标题+方法要点+步骤首句，
// 超级多路只注入一次进任务（本机路与队友路同等可见），
// 后续轮次只带黑板增量事实，不再每路每轮重复注入全文。
export function knowledgeSummaryBlock(hits, capChars = 1200) {
  return knowledgeSummaryBlockReport(hits, capChars).text;
}
// P0 记账对账版：按条目边界装入预算，实际送达/省略标题
// 分开报（旧版整块截断后事件仍宣称 topN 全注入，模型
// 可能只看到半条甚至 0 条）。省略明示标题，不静默丢。
export function knowledgeSummaryBlockReport(hits, capChars = 1200) {
  const top = (hits || []).slice(0, 3);
  if (!top.length) return { text: '', deliveredTitles: [], omittedTitles: [] };
  const head = '【领域知识库摘要·全路同等注入一次】下面条目方法论各路（含队友路）都看得到，后续轮次只带黑板增量事实、不重复注入本块；按条目方法推导并自检，不要逐字复述：';
  const deliveredTitles = [], omittedTitles = [];
  let out = head;
  for (const h of top) {
    const body = String(h.body || '').replace(/\s+/g, ' ').slice(0, 220);
    const steps = String(h.steps || '').replace(/\s+/g, ' ').slice(0, 160);
    const line = `\n- ${String(h.title || '条目')}：${body}${steps ? ` 步骤：${steps}` : ''}`;
    if (out.length + line.length > capChars) {
      omittedTitles.push(String(h.title || '条目'));
      continue;
    }
    out += line;
    deliveredTitles.push(String(h.title || '条目'));
  }
  if (!deliveredTitles.length)
    return { text: '', deliveredTitles, omittedTitles };
  if (omittedTitles.length) {
    const note = `\n…（知识库摘要预算 ${capChars} 字省略 ${omittedTitles.length} 条：${omittedTitles.join('、')}）`;
    if (out.length + note.length <= capChars) out += note;
  }
  return { text: out, deliveredTitles, omittedTitles };
}

// ---- 降级提议防误触发（修复C）----
// 多信号全满足才提议：零突破（连续>=3 轮无新带证据事实且
// 突破度低）+ 重复（重复意图/事实拦截多或重复率过半）+
// 跑偏（有事实被证伪/意图被淘汰）。窗口内有新事实绝不提议
// （1h 才突破的长任务不误杀）。提议只弹窗四选项，用户点
// 才执行；无 UI/超时默认继续原流程，不自动降级/停下。
export const DOWNGRADE_OPTIONS = [
  { id: 'continue-all-in', label: '继续全力赌一把' },
  { id: 'reduce-lanes', label: '降路省钱' },
  { id: 'pivot', label: '换思路' },
  { id: 'stop', label: '停下' },
];
export function assessDowngrade({ roundsSinceNewFact = 0, newFactsInWindow = 0,
  dupBlocked = 0, repeatRatio = 0, refuted = 0, eliminated = 0,
  breakthroughPct = 0 } = {}) {
  const pct = Math.max(0, Math.min(100, Math.round(breakthroughPct) || 0));
  const signals = {
    zeroBreakthrough: roundsSinceNewFact >= 3 && pct < 40,
    repeated: dupBlocked >= 2 || repeatRatio >= 0.5,
    offTrack: refuted >= 1 || eliminated >= 1,
    hasNewFact: newFactsInWindow > 0,
  };
  const propose = !signals.hasNewFact && signals.zeroBreakthrough
    && signals.repeated && signals.offTrack;
  const reasons = [];
  if (signals.zeroBreakthrough)
    reasons.push(`连续 ${roundsSinceNewFact} 轮无新带证据事实，突破度约 ${pct}%`);
  if (signals.repeated)
    reasons.push(`重复方向被拦截 ${dupBlocked} 次${repeatRatio >= 0.5 ? `、重复率约 ${Math.round(repeatRatio * 100)}%` : ''}`);
  if (signals.offTrack)
    reasons.push(`跑偏信号：事实被证伪 ${refuted} 条、意图被淘汰 ${eliminated} 条`);
  if (signals.hasNewFact)
    reasons.push(`窗口内有 ${newFactsInWindow} 条新事实，不提议降级`);
  return { propose, signals, reasons, breakthroughPct: pct,
    options: DOWNGRADE_OPTIONS, defaultChoice: 'continue' };
}
