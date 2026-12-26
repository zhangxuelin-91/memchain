// WP（writeup）自动生成：只从黑板事实/意图/轨迹拼装，不调用
// 模型、不补写无支撑结论。口径：
// - 有证据的事实才进「关键事实」；缺证据的一律降到
//   「猜测/待验证」，不当结论写。
// - 被证伪/被纠错的事实、被淘汰意图、被拒条目进「弯路与排除」。
// - flag 默认只写形态（前缀+首尾字符+长度），全文仅当调用方
//   明确 includeFlagFull（用户确认导出）时才出现；正文其它段
//   同样脱敏，防事实原文里夹带全文漏出。
// - 人工修改段（manual）覆盖自动段且不被后续自动生成冲掉，
//   渲染时标注「人工修改」。
// 纯函数无浏览器依赖，可在 node 下用 mock 黑板实测。

export interface WpFact {
  id: number; text: string; source: string;
  evidence: string | null; refuted?: boolean;
  correctedBy?: number | null;
}
export interface WpIntent {
  id: number; text: string; refs: number[]; source: string;
  eliminated: string | null; claimedBy: string | null;
  done: boolean; doneBy: string | null;
}
export interface WpBoard {
  seq: number; facts: WpFact[]; intents: WpIntent[];
  hints: { id: number; text: string; source: string;
    absorbedBy: string | null }[];
  rejected: string[];
  goal: { who: string; text: string; refs: number[] } | null;
}
/** 无黑板快照（刷新后/单路）时从记忆节点兜底的最小形状 */
export interface WpNode {
  id: string; title: string; body: string; kind: string;
  parent?: string | null; mistake?: boolean;
}
export interface WpTraceEvent { kind: string; text: string; at?: number }
export interface WpInput {
  title: string;
  board?: WpBoard | null;
  nodes?: WpNode[];
  trace?: WpTraceEvent[];
  goal?: string;
  /** 仅用户确认导出时 true；预览永远 false */
  includeFlagFull?: boolean;
}
export interface WpSection {
  id: string; title: string; body: string; manual?: boolean;
}

// ---- flag 形态脱敏 ----
const FLAG_RE = /\b([A-Za-z][A-Za-z0-9_]{0,30})\{([^\s{}]{1,200})\}/g;
export function flagShape(prefix: string, inner: string): string {
  const head = inner.slice(0, 2);
  const tail = inner.length > 4 ? inner.slice(-2) : '';
  return `${prefix}{${head}…${tail}}（内文 ${inner.length} 字符）`;
}
export function scrubFlags(text: string, includeFull = false): string {
  if (includeFull) return text;
  return text.replace(FLAG_RE, (_m, p: string, inner: string) =>
    flagShape(p, inner));
}
export function findFlags(text: string): { prefix: string; inner: string }[] {
  const out: { prefix: string; inner: string }[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(FLAG_RE)) {
    const key = `${m[1]}{${m[2]}}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ prefix: m[1], inner: m[2] });
  }
  return out;
}

// ---- 节点兜底转黑板形状 ----
export function boardFromNodes(nodes: WpNode[]): WpBoard {
  const facts: WpFact[] = [];
  const intents: WpIntent[] = [];
  const hints: WpBoard['hints'] = [];
  const rejected: string[] = [];
  let goal: WpBoard['goal'] = null;
  let fi = 1; let ii = 0; let hi = 0; // F0 留给黑板题面，节点兜底从 F1 起
  for (const n of nodes) {
    if (n.id.startsWith('board:')) continue; // 临时节点与快照同源，不重复计
    const body = (n.body || '').trim();
    const ev = body.match(/(?:^|\n)证据：([^\n]+)/)?.[1]?.trim() || null;
    const text = body.split('\n')[0]?.trim() || n.title;
    if (n.kind.includes('Hint')) {
      hints.push({ id: hi++, text, source: '记忆节点', absorbedBy: null });
    } else if (n.kind.includes('Intent')) {
      intents.push({
        id: ii++, text, refs: [], source: '记忆节点',
        eliminated: null, claimedBy: null, done: false, doneBy: null,
      });
    } else if (n.kind.includes('目标')) {
      goal = { who: '记忆节点', text, refs: [] };
    } else if (n.mistake || n.kind.includes('记错')) {
      facts.push({
        id: fi++, text, source: '记忆节点', evidence: ev, refuted: true,
      });
    } else {
      facts.push({
        id: fi++, text, source: '记忆节点', evidence: ev,
      });
    }
  }
  return { seq: 0, facts, intents, hints, rejected, goal };
}

// ---- 题型分诊（只认文本信号，无信号不硬分） ----
const TRIAGE: [string, RegExp][] = [
  ['Crypto', /rsa|aes|des|ecc|椭圆|密码|加密|解密|模数|私钥|公钥|cipher|hash|md5|sha|异或|xor|格攻击|lattice/i],
  ['Web', /sql\s*注入|sqli|xss|ssrf|ssti|upload|上传|cookie|session|jwt|php|http|url|绕过|waf|反序列化/i],
  ['Pwn', /pwn|溢出|overflow|rop|shellcode|堆|栈|libc|gdb|checksec|canary|格式化字符串/i],
  ['Reverse', /逆向|reverse|ida|ghidra|反编译|脱壳|upx|二进制|elf|pe文件|汇编/i],
  ['Forensics', /取证|流量|pcap|wireshark|tshark|内存镜像|volatility|日志分析|磁盘镜像/i],
  ['Misc', /隐写|steg|二维码|qr|压缩包|zip|binwalk|foremost|exif|音频|图片|misc/i],
  ['AI/ML', /模型|神经网络|对抗样本|提示注入|prompt|llm|机器学习/i],
];
export function triageOf(text: string): { type: string; signals: string[] } {
  const hits: { type: string; signals: string[] }[] = [];
  for (const [type, re] of TRIAGE) {
    const signals = [...new Set(
      [...text.matchAll(new RegExp(re.source, 'gi'))]
        .map((m) => m[0].toLowerCase()))].slice(0, 6);
    if (signals.length) hits.push({ type, signals });
  }
  hits.sort((a, b) => b.signals.length - a.signals.length);
  if (!hits.length) return { type: '待分诊', signals: [] };
  const top = hits[0];
  const second = hits[1];
  const type = second && second.signals.length >= top.signals.length
    ? `${top.type} / ${second.type}` : top.type;
  return { type, signals: top.signals };
}

// ---- 工具步骤（命令级轨迹） ----
const CMD_RE = /(?:^|[\s`$#])(nmap|sqlmap|python3?|curl|wget|gdb|checksec|strings|file|binwalk|foremost|tshark|hashcat|john|openssl|nc|ncat|bash|sh|pip3?|git|unzip|7z|exiftool|steghide|zsteg|xxd|hexdump|objdump|readelf|ltrace|strace|sage|ncrack|hydra|dirsearch|gobuster|ffuf|radare2|r2|volatility|vol\.py)\b[^\n]*/i;
export function extractSteps(
  trace: WpTraceEvent[], facts: WpFact[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string) => {
    const cmd = raw.replace(/`/g, '').trim().slice(0, 300);
    if (cmd.length < 3) return;
    const key = cmd.replace(/\s+/g, ' ');
    if (seen.has(key)) return;
    seen.add(key);
    if (out.length < 40) out.push(cmd);
  };
  for (const ev of trace) {
    for (const line of String(ev.text || '').split('\n')) {
      const t = line.trim();
      if (/^\$\s+\S/.test(t)) { push(t.slice(2)); continue; }
      const m = t.match(CMD_RE);
      if (m && (ev.kind === 'tool' || /^\$|命令|执行|运行/.test(t)
        || m.index === 0)) push(t.slice(m.index ?? 0));
    }
  }
  for (const f of facts) {
    if (!f.evidence) continue;
    for (const line of f.evidence.split('\n')) {
      const t = line.trim();
      if (/^\$\s+\S/.test(t)) push(t.slice(2));
    }
  }
  return out;
}

const clip = (t: string, n = 220) =>
  (t.length > n ? `${t.slice(0, n)}…` : t);

/** 输入签名：不变不重生成（面板签名门控防闪烁/丢编辑态） */
export function wpSignature(input: WpInput): string {
  const b = input.board;
  const core = b
    ? JSON.stringify([b.seq, b.facts, b.intents, b.hints,
      b.rejected, b.goal])
    : JSON.stringify((input.nodes ?? []).map(
      (n) => [n.id, n.title, n.body, n.kind]));
  const trace = (input.trace ?? []).map((e) => `${e.kind}:${e.text}`).join('|');
  let h = 0;
  const s = `${input.title}|${core}|${trace}`;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return `${s.length}:${h}`;
}

export function generateWriteup(input: WpInput): WpSection[] {
  const full = !!input.includeFlagFull;
  const scrub = (t: string) => scrubFlags(t, full);
  const board = input.board
    ?? boardFromNodes(input.nodes ?? []);
  const trace = input.trace ?? [];
  const origin = board.facts.find((f) => f.id === 0);
  const facts = board.facts.filter((f) => f.id !== 0);
  const live = facts.filter((f) => !f.refuted && f.correctedBy == null);
  const backed = live.filter((f) => f.evidence?.trim());
  const unbacked = live.filter((f) => !f.evidence?.trim());
  const dead = facts.filter((f) => f.refuted || f.correctedBy != null);
  const factById = new Map(board.facts.map((f) => [f.id, f]));
  const sections: WpSection[] = [];

  // 1 题型分诊
  const triageText = [input.title, origin?.text ?? '',
    ...backed.map((f) => f.text)].join('\n');
  const tri = triageOf(triageText);
  sections.push({
    id: 'triage', title: '题型分诊',
    body: scrub([
      origin ? `题面/起点（F0）：${clip(origin.text, 400)}` : '',
      tri.signals.length
        ? `题型：**${tri.type}**（信号：${tri.signals.join('、')}）`
        : '题型：**待分诊**（黑板尚无足够信号，不硬分）',
      `进度：事实 ${live.length} 条（有证据 ${backed.length}）`
        + ` · 意图 ${board.intents.length} 条`
        + `（已完成 ${board.intents.filter((i) => i.done).length}）`
        + (board.goal ? ' · 目标已达成' : ' · 目标未达成'),
    ].filter(Boolean).join('\n\n')),
  });

  // 2 关键事实（只收有证据的）
  sections.push({
    id: 'facts', title: '关键事实（带证据）',
    body: backed.length
      ? backed.map((f) => scrub(
        `- **F${f.id}** ${f.text}（来源：${f.source}）\n`
        + `  - 证据：${clip(f.evidence as string, 400)}`)).join('\n')
      : '暂无带证据的事实：黑板事实补上证据后会自动进这一段，'
        + '缺证据的只列在「猜测/待验证」，不当结论。',
  });

  // 3 思路链（意图 → 事实路径）
  const chainLines = board.intents.map((it) => {
    const state = it.eliminated ? `已淘汰：${it.eliminated}`
      : it.done ? `已完成${it.doneBy ? `（${it.doneBy}）` : ''}`
        : it.claimedBy ? `认领中（${it.claimedBy}）` : '待认领';
    const refs = it.refs.length
      ? it.refs.map((r) => {
        const f = factById.get(r);
        return f ? `F${r}「${clip(f.text, 60)}」` : `F${r}`;
      }).join(' + ')
      : '无引用事实';
    return `- **I${it.id}** ${it.text}（${state}）\n  - 路径：${refs} → I${it.id}`;
  });
  if (board.goal) {
    chainLines.push(scrub(`- **目标达成** ${board.goal.text}`
      + `（${board.goal.who}，支撑 `
      + `${board.goal.refs.map((r) => `F${r}`).join(',') || '无'}）`));
  }
  sections.push({
    id: 'chain', title: '思路链（意图 → 事实）',
    body: chainLines.length ? scrub(chainLines.join('\n'))
      : '暂无意图：黑板出现探索方向后，这里按「引用事实 → 意图」连成路径。',
  });

  // 4 工具步骤
  const steps = extractSteps(trace, facts);
  sections.push({
    id: 'steps', title: '工具步骤（命令级轨迹）',
    body: steps.length
      ? steps.map((c, i) => `${i + 1}. \`${scrub(c)}\``).join('\n')
      : '轨迹里暂无命令级记录：工具调用/命令出现在轨迹或事实证据'
        + '（`$ 命令`）后会自动汇到这里。',
  });

  // 5 验证结果
  const verifyFacts = backed.filter((f) =>
    /验证|复现|提交|正确|通过|verify|reproduc|flag/i.test(
      `${f.text} ${f.evidence ?? ''}`));
  const verifyLines: string[] = [];
  if (board.goal) {
    verifyLines.push(scrub(`- 目标已由 ${board.goal.who} 达成：`
      + `${board.goal.text}（支撑 `
      + `${board.goal.refs.map((r) => `F${r}`).join(',') || '无'}）`));
  }
  for (const f of verifyFacts) {
    verifyLines.push(scrub(`- **F${f.id}** ${f.text}`
      + `\n  - 证据：${clip(f.evidence as string, 300)}`));
  }
  const doneIntents = board.intents.filter((i) => i.done);
  if (doneIntents.length) {
    verifyLines.push(`- 已完成意图：${
      doneIntents.map((i) => `I${i.id}`).join('、')}`);
  }
  sections.push({
    id: 'verify', title: '验证结果',
    body: verifyLines.length ? verifyLines.join('\n')
      : '尚未验证：黑板无目标达成/验证证据，不写「已解出」。'
        + '验证事实（带证据）出现后自动进这一段。',
  });

  // 6 弯路与排除
  const detourLines: string[] = [];
  for (const f of dead) {
    detourLines.push(scrub(`- **F${f.id}** ${f.text}（`
      + (f.refuted ? '已证伪' : `已被 F${f.correctedBy} 纠错`) + '）'));
  }
  for (const it of board.intents.filter((i) => i.eliminated)) {
    detourLines.push(scrub(
      `- **I${it.id}** ${it.text}（已淘汰：${it.eliminated}）`));
  }
  for (const r of board.rejected.slice(-20)) {
    detourLines.push(scrub(`- 被拒：${clip(r, 200)}`));
  }
  sections.push({
    id: 'detours', title: '弯路与排除',
    body: detourLines.length ? detourLines.join('\n')
      : '暂无被证伪事实/被淘汰意图。',
  });

  // 7 flag 形态
  const flagSrc = [board.goal?.text ?? '',
    ...facts.map((f) => `${f.text} ${f.evidence ?? ''}`),
    ...trace.map((e) => e.text)].join('\n');
  const flags = findFlags(flagSrc);
  sections.push({
    id: 'flag', title: 'Flag 形态',
    body: flags.length
      ? flags.map((f) => (full
        ? `- \`${f.prefix}{${f.inner}}\``
        : `- 形态：\`${flagShape(f.prefix, f.inner)}\``
          + '（全文默认不写进 WP，导出时确认后才带全文）')).join('\n')
      : board.goal
        ? '目标已达成但黑板未记录 flag 文本，形态未知，不编造。'
        : '尚未拿到 flag：拿到后这里只写形态（前后缀+长度）。',
  });

  // 8 猜测/待验证
  const openLines: string[] = [];
  for (const f of unbacked) {
    openLines.push(scrub(`- 猜测/待验证 **F${f.id}** ${f.text}`
      + `（来源：${f.source}，缺证据）`));
  }
  for (const it of board.intents.filter(
    (i) => !i.done && !i.eliminated)) {
    openLines.push(scrub(`- 待推进 **I${it.id}** ${it.text}`
      + `（${it.claimedBy ? `认领中：${it.claimedBy}` : '待认领'}）`));
  }
  for (const h of board.hints.filter((x) => !x.absorbedBy)) {
    openLines.push(scrub(`- 待吸收 Hint：${clip(h.text, 200)}`
      + `（来源：${h.source}）`));
  }
  sections.push({
    id: 'open', title: '猜测 / 待验证',
    body: openLines.length ? openLines.join('\n')
      : '无待验证项：事实都有证据，意图都已完成或淘汰。',
  });

  return sections;
}

/** 人工段覆盖自动段；自动段新增/更新不冲人工段。 */
export function mergeWriteup(
  auto: WpSection[], manual: Record<string, string>,
  includeFlagFull = false,
): WpSection[] {
  const out = auto.map((s) => (manual[s.id] != null
    ? {
      ...s, manual: true,
      body: scrubFlags(manual[s.id], includeFlagFull),
    }
    : s));
  for (const [id, body] of Object.entries(manual)) {
    if (!auto.some((s) => s.id === id)) {
      out.push({
        id, title: id, manual: true,
        body: scrubFlags(body, includeFlagFull),
      });
    }
  }
  return out;
}

export function renderWriteupMarkdown(
  title: string, sections: WpSection[],
): string {
  const head = `# ${title || '未命名'} · WP\n\n`
    + '> 由忆链黑板事实/意图/轨迹自动生成；无证据结论不写，'
    + '猜测已标注，flag 默认只写形态。\n';
  const body = sections.map((s) =>
    `## ${s.title}${s.manual ? '（人工修改）' : ''}\n\n${s.body}`).join('\n\n');
  return `${head}\n${body}\n`;
}

export function writeupFilename(title: string, ext: 'md' | 'docx'): string {
  const slug = (title || '未命名')
    .replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 60) || '未命名';
  return `WP-${slug}.${ext}`;
}
