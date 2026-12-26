// V16-V20 创新机制（通用、与具体题目无关，纯函数可单测）：
// V16 稳定性：确定性抖动退避（多路同挂不同时撞回）、Retry-After
//   解析、断线续跑计划、部分产出协议行打捞、黑板检查点。
// V18 播报+WP：证据链 WP 段（目标←事实←证据←意图路径）零 token
//   本地生成；播报置信度（证据覆盖率）明示不装懂。
// V19 泛化：过拟合审计（硬编码题面词/特定 flag 形态/单题词表
//   命中即告警）、留出验证门（新机制须在未见过的合成变体上
//   不劣于基线才准进版）。
// 创新点（非 Cairn 复制）：Cairn 只有 fact-intent 图；这里加
// 「证据强度分级 + 续跑检查点 + 打捞 + 过拟合门」四层，
// 思路清晰度靠证据链可审计，不靠堆 prompt。

/* ---------- V16 稳定性 ---------- */
const hashStr = (s) => {
  let h = 2166136261;
  for (const c of String(s)) { h ^= c.codePointAt(0); h = Math.imul(h, 16777619); }
  return (h >>> 0) / 4294967295; // 0..1 确定性
};
/** 抖动退避：基础指数退避 ±25% 确定性抖动（同 slot 同结果、
 *  不同 slot 错开，防多路冷却期满同时试探打爆恢复中的主模型） */
export function jitteredCooldown(slot, fails, base = 60_000, cap = 600_000) {
  const exp = Math.min(cap, base * 2 ** Math.max(0, fails - 1));
  const j = 0.75 + hashStr(`${slot}#${fails}`) * 0.5; // 0.75..1.25
  return Math.round(Math.min(cap, exp * j));
}
/** 解析 Retry-After（秒数或 HTTP 日期）与文本里的等待提示 */
export function parseRetryAfterMs(message = '', now = Date.now()) {
  const m = String(message);
  let hit = m.match(/retry[- ]?after[:：]?\s*(\d+(?:\.\d+)?)\s*(ms|s|秒)?/i)
    || m.match(/(?:等待|wait|retry in)\s*(\d+(?:\.\d+)?)\s*(ms|s|秒)/i);
  if (hit) {
    const n = Number(hit[1]);
    return Math.round(hit[2] === 'ms' ? n : n * 1000);
  }
  hit = m.match(/retry[- ]?after[:：]?\s*([A-Za-z]{3}, [^)\n]+GMT)/i);
  if (hit) {
    const t = Date.parse(hit[1]);
    if (Number.isFinite(t)) return Math.max(0, t - now);
  }
  return 0;
}
/** 断线续跑计划：给定替补链与持久化状态，决定下一步动作。
 *  返回 {action, slot, waitMs, reason}；wait 只在全链冷却时出现，
 *  其余永远有路可走（降级不中断）。 */
export function resumePlan(chain, state = {}, now = Date.now()) {
  const clean = [...new Set((chain || []).filter(Boolean))];
  if (!clean.length)
    return { action: 'none', slot: null, waitMs: 0, reason: '未选模型' };
  const primary = clean[0];
  const active = clean.includes(state.active) ? state.active : primary;
  if (active === primary)
    return { action: 'primary', slot: primary, waitMs: 0, reason: '主模型在用' };
  const until = Number(state.cooldownUntil) || 0;
  if (now >= until)
    return { action: 'probe', slot: primary, waitMs: 0,
      reason: `冷却期满，试探主模型（已攒 ${state.probeOk || 0} 次成功）` };
  return { action: 'substitute', slot: active, waitMs: until - now,
    reason: `替补 ${active} 继续，主模型 ${Math.ceil((until - now) / 1000)}s 后试探` };
}
/** 部分产出打捞：流式中途断线时，已产出的完整协议行
 *  （FACT/INTENT/GOAL/HINT/ELIMINATE/REFUTE）入黑板不丢，
 *  末行不完整（无换行收尾）丢弃防半截事实污染。 */
export function salvagePartial(text) {
  const t = String(text || '');
  if (!t.trim()) return { lines: [], droppedTail: '' };
  const complete = t.endsWith('\n') ? t : t.slice(0, t.lastIndexOf('\n') + 1);
  const tail = t.slice(complete.length);
  const lines = complete.split('\n').map((l) => l.trim()).filter((l) =>
    /^(FACT|INTENT|GOAL|HINT|ELIMINATE|REFUTE|事实|意图|提示|淘汰|证伪)\b/i.test(l));
  return { lines, droppedTail: tail.trim().slice(0, 120) };
}
/** 黑板检查点：紧凑可持久化快照（断线/重启后据此续跑，
 *  只存结构不存全文轨迹，体积有界）。 */
export function boardCheckpoint(snapshot, now = Date.now()) {
  const s = snapshot || {};
  return {
    v: 1, at: now, seq: s.seq || 0,
    facts: (s.facts || []).map((f) => ({
      id: f.id, text: String(f.text || '').slice(0, 500),
      evidence: f.evidence ? String(f.evidence).slice(0, 300) : null,
      refuted: !!f.refuted, correctedBy: f.correctedBy ?? null,
    })),
    intents: (s.intents || []).filter((i) => !i.eliminated && !i.done)
      .map((i) => ({ id: i.id, text: String(i.text || '').slice(0, 300), refs: i.refs || [] })),
    goal: s.goal ? { text: s.goal.text, refs: s.goal.refs || [] } : null,
    hints: (s.hints || []).filter((h) => !h.absorbedBy).map((h) => h.text),
  };
}
export function checkpointValid(cp) {
  return !!cp && cp.v === 1 && Array.isArray(cp.facts)
    && cp.facts.some((f) => f.id === 0)
    && cp.intents.every((i) => (i.refs || []).every((r) =>
      cp.facts.some((f) => f.id === r)));
}

/* ---------- V18 证据链 WP + 播报置信 ---------- */
/** 证据强度：2 工具实测 / 1 有证据未实测 / 0 无证据 */
export function evidenceStrength(fact) {
  const ev = String(fact?.evidence || '');
  if (!ev.trim()) return 0;
  return /curl|http|运行|执行|复现|脚本|命令|工具|实测|输出|grep|strings|读取|校验|correct|响应|返回/i
    .test(ev) ? 2 : 1;
}
/** 证据链 WP 段：目标←支撑事实（强度标注）←意图路径，
 *  无支撑/弱证据明示，不把猜测写成结论。零模型 token。 */
export function evidenceChainWp(snapshot) {
  const s = snapshot || {};
  const facts = (s.facts || []).filter((f) => f.id !== 0);
  const live = facts.filter((f) => !f.refuted && f.correctedBy == null);
  const byId = new Map((s.facts || []).map((f) => [f.id, f]));
  const strong = live.filter((f) => evidenceStrength(f) === 2);
  const lines = ['## 证据链（自动生成，零 token）'];
  if (s.goal) {
    lines.push(`- 目标：${s.goal.text}`);
    for (const r of s.goal.refs || []) {
      const f = byId.get(r);
      if (!f) { lines.push(`  - F${r}（缺失，支撑断裂）`); continue; }
      const st = ['无证据', '有证据', '工具实测'][evidenceStrength(f)];
      lines.push(`  - ← F${r}「${String(f.text).slice(0, 90)}」[${st}]`
        + (f.evidence ? ` 证据：${String(f.evidence).slice(0, 160)}` : ''));
    }
    if (!(s.goal.refs || []).length)
      lines.push('  - ⚠ 目标无支撑事实引用，不应当作已验证结论');
  } else {
    lines.push('- 目标未达成，以下为当前证据面');
  }
  lines.push(`- 证据面：存活事实 ${live.length} 条，其中工具实测 ${strong.length} 条`
    + `（覆盖率 ${live.length ? Math.round(strong.length / live.length * 100) : 0}%）`);
  const open = (s.intents || []).filter((i) => !i.eliminated && !i.done);
  if (open.length)
    lines.push(`- 未闭合方向 ${open.length} 条：`
      + open.slice(0, 5).map((i) => `I${i.id}`).join('、'));
  return lines.join('\n');
}
/** 播报置信度：证据覆盖率驱动，明示「还只是猜测」防装懂 */
export function narrationConfidence(snapshot) {
  const facts = (snapshot?.facts || []).filter((f) => f.id !== 0
    && !f.refuted && f.correctedBy == null);
  if (!facts.length)
    return { level: '无事实', pct: 0, text: '尚无确认事实，播报仅为计划' };
  const strong = facts.filter((f) => evidenceStrength(f) === 2).length;
  const pct = Math.round(strong / facts.length * 100);
  const level = pct >= 60 ? '证据扎实' : pct >= 30 ? '部分实测' : '多为猜测';
  return { level, pct, text: `${level}（工具实测事实 ${strong}/${facts.length}）` };
}

/* ---------- V19 泛化：过拟合审计 + 留出门 ---------- */
// 审计规则本身只认「形态」不认具体题目：出现具体 flag 值、
// 题面专有长串、单题文件名硬编码即告警（通用机制不该含这些）。
const OVERFIT_RULES = [
  ['具体flag值', /\b[A-Za-z][\w-]{1,24}\{[A-Za-z0-9_\-]{8,}\}/],
  ['硬编码题面长串', /["'`][^"'`\n]{60,}["'`]/],
  ['单题文件硬编码', /["'`](?:challenge|problem|task)[-_][\w-]+\.(?:zip|elf|pcap|apk)["'`]/i],
];
export function overfitAudit(codeText, { allowLongStrings = [] } = {}) {
  const t = String(codeText || '');
  const hits = [];
  for (const [name, re] of OVERFIT_RULES) {
    for (const m of t.matchAll(new RegExp(re.source, 'g' + (re.flags.includes('i') ? 'i' : '')))) {
      const v = m[0];
      if (name === '硬编码题面长串'
        && allowLongStrings.some((a) => v.includes(a))) continue;
      // 方法论/协议类长串是通用提示词，不算题面硬编码：
      // 含协议关键词的长串放行，其余告警人工复核
      if (name === '硬编码题面长串'
        && /FACT|INTENT|GOAL|方法论|黑板|证据|意图/.test(v)) continue;
      // 模板插值/正则字面量是代码不是题面硬编码
      if (name === '硬编码题面长串' && /\$\{|\(\?:|\\[wdbs]/.test(v)) continue;
      hits.push({ rule: name, sample: v.slice(0, 80) });
    }
  }
  return { pass: hits.length === 0, hits };
}
/** 留出验证门：新机制在留出变体集上不得劣于基线（容差内），
 *  且训练集提升不能以留出集崩塌换取（过拟合信号）。 */
export function holdoutGate({ trainBase, trainNew, holdBase, holdNew, tol = 0.02 }) {
  const trainGain = trainNew - trainBase;
  const holdGain = holdNew - holdBase;
  const pass = holdGain >= -tol && !(trainGain > 0.1 && holdGain < -tol);
  return {
    pass, trainGain: +trainGain.toFixed(4), holdGain: +holdGain.toFixed(4),
    verdict: pass
      ? (holdGain > tol ? '留出集亦提升，准进版' : '留出集不劣于基线，准进版')
      : '留出集劣于基线，疑似过拟合，拦下不进版',
  };
}
/** 确定性变体生成（留出集构造）：对合成任务做同义替换/数值
 *  扰动/顺序打乱，机制若只认原题面措辞会在变体上露馅。 */
export function makeVariants(task, seed = 1) {
  const t = String(task || '');
  const synonyms = [['检查', '核查'], ['文件', '附件'], ['运行', '执行'],
    ['读取', '读入'], ['查找', '搜索'], ['验证', '校验']];
  let syn = t;
  for (const [a, b] of synonyms) syn = syn.split(a).join(b);
  const nums = t.replace(/\d+/g, (n) => String(Number(n) + seed));
  const shuffled = t.split(/[。；;]/).filter(Boolean).reverse().join('。');
  return [
    { kind: '同义替换', text: syn },
    { kind: '数值扰动', text: nums },
    { kind: '顺序打乱', text: shuffled || t },
  ];
}
