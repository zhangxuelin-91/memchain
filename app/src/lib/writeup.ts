// WP（writeup）自动生成：只从黑板事实/意图/轨迹拼装，不调用
// 模型、不补写无支撑结论。像样 WP 口径（0.7.7）：
// - 结论先行：已解出/未解出、题面、关键点、卡点一眼可见；
// - 逐步执行验证链：给定步骤（意图）逐步执行，每步写依据
//   事实、工具实测对证、结果对证；推导不跳步——无引用事实、
//   完成无对证、孤立证据都标成缺口；卡步定位到具体哪一步、
//   哪条证据对不上，不用「还在分析」糊弄；
// - 解出与未解都成文：未解写清已验证到哪步、卡在哪步、下一步
//   执行什么验证，不编造 flag/提交结果/复现命令。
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
    let text = body.split('\n')[0]?.trim() || n.title;
    // flag 在正文后段时别丢（节点兜底也要能写 flag 形态/验证）
    const flagLine = body.split('\n').find((l) =>
      /[A-Za-z][A-Za-z0-9_]{0,30}\{[^\s{}]+\}/.test(l));
    if (flagLine && !text.includes(flagLine.trim())) {
      text = `${text} ${flagLine.trim()}`;
    }
    if (n.kind.includes('Hint')) {
      hints.push({ id: hi++, text, source: '记忆节点', absorbedBy: null });
    } else if (n.kind.includes('Intent')) {
      intents.push({
        id: ii++, text, refs: [], source: '记忆节点',
        eliminated: null, claimedBy: null,
        done: /已完成|已解决|已验证/.test(`${n.kind} ${n.title} ${body}`),
        doneBy: null,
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

/** 命令 + 实测输出配对：轨迹事件里命令行的后续行、事实证据
 * 里 $ 命令后的其余文本，都是该步的工具实测对证；没有就
 * 明说未记录，不拿命令本身冒充验证。 */
export interface WpStepRecord { cmd: string; output: string | null }
export function extractStepRecords(
  trace: WpTraceEvent[], facts: WpFact[],
): WpStepRecord[] {
  const out: WpStepRecord[] = [];
  const seen = new Set<string>();
  const push = (raw: string, output: string | null) => {
    const cmd = raw.replace(/`/g, '').trim().slice(0, 300);
    if (cmd.length < 3) return;
    const key = cmd.replace(/\s+/g, ' ');
    const hit = out.find((x) => x.cmd.replace(/\s+/g, ' ') === key);
    if (hit) { if (!hit.output && output) hit.output = output; return; }
    if (seen.has(key) || out.length >= 40) return;
    seen.add(key);
    out.push({ cmd, output: output?.trim().slice(0, 300) || null });
  };
  for (const ev of trace) {
    const lines = String(ev.text || '').split('\n');
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      const dollar = /^\$\s+\S/.test(t);
      const m = dollar ? null : t.match(CMD_RE);
      const isCmd = dollar || (m && (ev.kind === 'tool'
        || /^\$|命令|执行|运行/.test(t) || m.index === 0));
      if (!isCmd) continue;
      const cmd = dollar ? t.slice(2) : t.slice(m?.index ?? 0);
      const rest: string[] = [];
      for (let j = i + 1; j < lines.length && rest.length < 3; j++) {
        const u = lines[j].trim();
        if (!u) continue;
        if (/^\$\s+\S/.test(u)) break;
        rest.push(u);
      }
      push(cmd, rest.join(' ') || null);
    }
  }
  for (const f of facts) {
    if (!f.evidence) continue;
    const lines = f.evidence.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i].trim();
      if (!/^\$\s+\S/.test(t)) continue;
      const rest = lines.filter((_l, j) => j !== i)
        .map((l) => l.trim()).filter(Boolean).join(' ');
      push(t.slice(2), rest || null);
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

export interface WpStatus {
  solved: boolean;
  /** 已解出 / 已拿到 flag 待验证 / 未解出 */
  label: string;
  detail: string;
  /** 卡步意图 id（未解且有待推进意图时），否则 null */
  stuckIntent: number | null;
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
  // 种子分诊/证伪记录是元信息不是实测证据：不进关键点/关键
  // 事实/猜测段（仍可作验证链依据引用，但不算工具实测对证）
  const isMeta = (f: WpFact) => f.source === 'triage'
    || /^证伪 F\d+/.test(f.text);
  const backed = live.filter((f) => f.evidence?.trim() && !isMeta(f));
  const unbacked = live.filter((f) => !f.evidence?.trim() && !isMeta(f));
  const dead = facts.filter((f) => f.refuted || f.correctedBy != null);
  const factById = new Map(board.facts.map((f) => [f.id, f]));
  const sections: WpSection[] = [];

  // ---- 结论判定（不编造：目标达成，或 flag+验证证据齐全） ----
  const flagSrc = [board.goal?.text ?? '',
    ...facts.map((f) => `${f.text} ${f.evidence ?? ''}`),
    ...trace.map((e) => e.text)].join('\n');
  const flags = findFlags(flagSrc);
  const verifyFacts = backed.filter((f) =>
    /验证|复现|提交|正确|通过|verify|reproduc|flag/i.test(
      `${f.text} ${f.evidence ?? ''}`));
  const flagVerified = verifyFacts.some((f) =>
    /验证.*(通过|一致|正确)|复现.*(一致|通过)|提交.*(正确|通过|accepted)|往返验证/i
      .test(`${f.text} ${f.evidence ?? ''}`));
  const openIntents = board.intents.filter(
    (i) => !i.done && !i.eliminated);
  // 卡步：认领中的优先（正在执行的那步），否则第一个待推进
  const stuck = openIntents.find((i) => i.claimedBy)
    ?? openIntents[0] ?? null;
  const solved = !!board.goal || (flags.length > 0 && flagVerified);
  const status: WpStatus = solved
    ? {
      solved: true, label: '已解出', stuckIntent: null,
      detail: board.goal
        ? `目标已达成（${board.goal.who}）`
          + (flags.length
            ? `，flag 形态 ${flagShape(flags[0].prefix, flags[0].inner)}`
            : '，黑板未记录 flag 文本')
        : `flag 已验证，形态 ${flagShape(flags[0].prefix, flags[0].inner)}`,
    }
    : flags.length
      ? {
        solved: false, label: '已拿到 flag 形态，待验证',
        stuckIntent: stuck?.id ?? null,
        detail: '黑板有 flag 文本但无验证通过证据，不写已解出'
          + (stuck ? `；卡步 I${stuck.id}「${clip(stuck.text, 60)}」` : ''),
      }
      : {
        solved: false, label: '未解出',
        stuckIntent: stuck?.id ?? null,
        detail: stuck
          ? `卡步 I${stuck.id}「${clip(stuck.text, 60)}」`
            + `（${stuck.claimedBy ? `认领中：${stuck.claimedBy}` : '待认领'}）`
          : '无待推进意图，卡在方向缺口（黑板未给出下一步）',
      };

  // 引用计数：关键点排序与缺口审计共用
  const refCount = new Map<number, number>();
  const refBy = new Map<number, string[]>();
  for (const it of board.intents) {
    for (const r of it.refs) {
      refCount.set(r, (refCount.get(r) ?? 0) + 1);
      refBy.set(r, [...(refBy.get(r) ?? []), `I${it.id}`]);
    }
  }
  if (board.goal) {
    for (const r of board.goal.refs) {
      refCount.set(r, (refCount.get(r) ?? 0) + 2);
      refBy.set(r, [...(refBy.get(r) ?? []), '目标']);
    }
  }

  // 1 题面与结论
  const triageText = [input.title, origin?.text ?? '',
    ...backed.map((f) => f.text)].join('\n');
  const tri = triageOf(triageText);
  const attach = [...new Set(
    `${input.title} ${origin?.text ?? ''}`.match(
      /[\w\u4e00-\u9fff][\w\u4e00-\u9fff.-]*\.(?:zip|tar|gz|7z|rar|py|elf|exe|bin|pcap|png|jpg|mp3|wav|pdf|docx?|xlsx?|txt|md|apk|jar|class|so|dll)\b/gi)
      ?? [])].slice(0, 8);
  sections.push({
    id: 'triage', title: '题面与结论',
    body: scrub([
      `结论：**${status.label}** — ${status.detail}`,
      origin ? `题面/起点（F0）：${clip(origin.text, 1200)}`
        : '题面/起点：黑板未记录 F0 题面，不补写。',
      attach.length ? `附件/入口文件：${attach.join('、')}` : '',
      tri.signals.length
        ? `题型：**${tri.type}**（信号：${tri.signals.join('、')}）`
        : '题型：**待分诊**（黑板尚无足够信号，不硬分）',
      `进度：事实 ${live.length} 条（有证据 ${backed.length}）`
        + ` · 意图 ${board.intents.length} 条`
        + `（已完成 ${board.intents.filter((i) => i.done).length}）`
        + (board.goal ? ' · 目标已达成' : ' · 目标未达成'),
    ].filter(Boolean).join('\n\n')),
  });

  // 2 关键点（出题人巧路落点：被意图/目标引用最多且带证据的事实）
  const keyRanked = [...backed].sort((a, b) =>
    (refCount.get(b.id) ?? 0) - (refCount.get(a.id) ?? 0)
    || a.id - b.id).slice(0, 5);
  sections.push({
    id: 'keypoints', title: '关键点',
    body: keyRanked.length
      ? scrub(keyRanked.map((f, i) =>
        `${i + 1}. **关键点（F${f.id}）** ${f.text}\n`
        + `   - 支撑：${(refBy.get(f.id) ?? []).join('、') || '暂无意图引用（孤立证据）'}`
        + ` · 来源：${f.source}\n`
        + `   - 证据：${clip(f.evidence as string, 300)}`).join('\n')
        + '\n\n（按被意图/目标引用次数排序，只收带证据事实；'
        + '缺证据的候选在「卡点 / 待验证」，不当关键点结论。）')
      : unbacked.length
        ? scrub('尚无带证据的关键点。以下只是待验证候选（缺证据，'
          + '不当结论）：\n' + unbacked.slice(0, 3).map((f) =>
            `- 候选 **F${f.id}** ${f.text}（来源：${f.source}，缺证据）`)
            .join('\n'))
        : '尚无关键点：黑板还没有事实，先侦察拿带证据的入口事实。',
  });

  // 3 关键事实（只收有证据的，按引用度排序）
  const factsRanked = [...backed].sort((a, b) =>
    (refCount.get(b.id) ?? 0) - (refCount.get(a.id) ?? 0)
    || a.id - b.id);
  sections.push({
    id: 'facts', title: '关键事实（带证据）',
    body: factsRanked.length
      ? scrub(factsRanked.slice(0, 30).map((f) =>
        `- **F${f.id}** ${f.text}（来源：${f.source}）\n`
        + `  - 证据：${clip(f.evidence as string, 400)}`).join('\n')
        + (factsRanked.length > 30
          ? `\n- 其余 ${factsRanked.length - 30} 条带证据事实见黑板，不在此刷屏。`
          : ''))
      : '暂无带证据的事实：黑板事实补上证据后会自动进这一段，'
        + '缺证据的只列在「卡点 / 待验证」，不当结论。',
  });

  // 4 逐步执行验证链：给定步骤（意图）逐步执行，每步依据→
  // 工具实测对证→结果对证；缺口与卡步定位明示，不跳步。
  const stepRecords = extractStepRecords(trace, facts);
  const chainLines: string[] = [];
  const shownIntents = board.intents.slice(0, 40);
  shownIntents.forEach((it, idx) => {
    const state = it.eliminated ? `已淘汰：${it.eliminated}`
      : it.done ? `已完成${it.doneBy ? `（${it.doneBy}）` : ''}`
        : it.claimedBy ? `执行中（${it.claimedBy}）` : '待执行';
    const refFacts = it.refs.map((r) => factById.get(r))
      .filter((f): f is WpFact => !!f);
    const backedRefs = refFacts.filter(
      (f) => !f.refuted && f.correctedBy == null && f.evidence?.trim()
        && !isMeta(f));
    chainLines.push(`### 步骤 ${idx + 1} · I${it.id} ${it.text}`);
    chainLines.push(it.refs.length
      ? `- 依据（不跳步）：${it.refs.map((r) => {
        const f = factById.get(r);
        return f ? `F${r}「${clip(f.text, 60)}」` : `F${r}（黑板缺失）`;
      }).join(' + ')}`
      : '- 依据（不跳步）：[推导缺口] 无引用事实，这一步的'
        + '出发点未记录，执行前先补依据事实');
    chainLines.push(`- 执行状态：${state}`);
    chainLines.push(backedRefs.length
      ? '- 工具实测对证：' + backedRefs.map((f) =>
        `F${f.id} 证据「${clip(f.evidence as string, 200)}」`).join('；')
      : '- 工具实测对证：[缺对证] 引用事实无证据/无工具输出记录，'
        + '这一步不能算验证通过');
    chainLines.push(it.eliminated
      ? `- 结果对证：[对不上] 已淘汰 — ${it.eliminated}`
      : it.done && backedRefs.length
        ? '- 结果对证：[已对证] 完成标记与带证据事实一致'
        : it.done
          ? '- 结果对证：[缺对证] 标记完成但无实测证据，结论存疑'
          : stuck && it.id === stuck.id
            ? '- 结果对证：[卡步] 当前卡在这一步，尚未执行完/未验证'
            : '- 结果对证：[未验证] 尚未执行完');
  });
  if (board.intents.length > shownIntents.length) {
    chainLines.push(`（其余 ${board.intents.length - shownIntents.length} `
      + '个意图见黑板，不在此刷屏；卡步已在结论里定位。）');
  }
  if (board.goal) {
    chainLines.push(`### 终步 · 目标达成（${board.goal.who}）`);
    chainLines.push(`- 结果：${board.goal.text}`);
    chainLines.push(board.goal.refs.length
      ? `- 依据（不跳步）：${board.goal.refs.map((r) => `F${r}`).join(' + ')}`
      : '- 依据（不跳步）：[推导缺口] 目标无引用事实');
    const goalBacked = board.goal.refs.map((r) => factById.get(r))
      .filter((f): f is WpFact => !!f?.evidence?.trim() && !isMeta(f));
    chainLines.push(goalBacked.length
      ? '- 工具实测对证：' + goalBacked.map((f) =>
        `F${f.id} 证据「${clip(f.evidence as string, 200)}」`).join('；')
      : '- 工具实测对证：[缺对证] 支撑事实无证据记录');
  }
  // 缺口审计 + 卡步定位（哪步对不上，一次说清）
  const noRef = board.intents.filter((i) => !i.refs.length && !i.eliminated);
  const doneNoProof = board.intents.filter((i) => i.done
    && !i.refs.some((r) => factById.get(r)?.evidence?.trim()));
  const orphan = backed.filter((f) => !refCount.has(f.id));
  const mismatch = [
    ...dead.map((f) => `F${f.id}「${clip(f.text, 60)}」`
      + (f.refuted ? '已被证伪' : `已被 F${f.correctedBy} 纠错`)),
    ...backed.filter((f) => /wrong|失败|不通过|报错|error|denied/i
      .test(`${f.text} ${f.evidence ?? ''}`))
      .map((f) => `F${f.id} 实测对不上：${clip(f.evidence as string, 120)}`),
  ];
  chainLines.push('### 缺口审计与卡步定位');
  chainLines.push(`- 推导缺口：${noRef.length
    ? `意图 ${noRef.map((i) => `I${i.id}`).join('、')} 无引用事实`
    : '无（每步都有依据事实）'}`
    + `；完成无对证：${doneNoProof.length
      ? doneNoProof.map((i) => `I${i.id}`).join('、') : '无'}`
    + `；孤立证据：${orphan.length
      ? orphan.map((f) => `F${f.id}`).join('、') : '无'}`);
  chainLines.push(solved
    ? '- 卡步定位：无卡步，终步已对证（见上）。'
    : stuck
      ? `- 卡步定位：卡在 I${stuck.id}「${clip(stuck.text, 80)}」`
        + `（${stuck.claimedBy ? `执行中：${stuck.claimedBy}` : '待执行'}）；`
        + (mismatch.length
          ? `对不上的证据：${mismatch.slice(0, 5).join('；')}`
          : '尚无对不上的实测证据，缺的是这一步的工具输出')
      : '- 卡步定位：无待推进意图，卡在方向缺口——'
        + '黑板未给出下一步，先补意图再执行，不硬编步骤。');
  sections.push({
    id: 'chain', title: '逐步执行验证链',
    body: board.intents.length || board.goal
      ? scrub(chainLines.join('\n'))
      : '暂无意图：黑板出现探索方向后，这里按「步骤→依据→'
        + '工具实测对证→结果对证」逐步成链，缺口与卡步会标出。',
  });

  // 5 工具步骤（命令 + 实测输出，照顺序可复现已记录部分）
  sections.push({
    id: 'steps', title: '工具步骤（命令级轨迹）',
    body: stepRecords.length
      ? scrub(stepRecords.map((r, i) =>
        `${i + 1}. \`${r.cmd}\`\n`
        + `   - 实测输出：${r.output ?? '未记录（只有命令，无对证）'}`)
        .join('\n')
        + '\n\n（照顺序执行以上命令可复现已记录部分；'
        + '验证链里标 [缺对证] 的步骤没有命令记录，不补编命令。）')
      : '轨迹里暂无命令级记录：工具调用/命令出现在轨迹或事实证据'
        + '（`$ 命令`）后会自动汇到这里，并带实测输出对证。',
  });

  // 6 Flag 与验证
  const verifyLines: string[] = [];
  verifyLines.push(flags.length
    ? `- Flag 形态：\`${full
      ? `${flags[0].prefix}{${flags[0].inner}}`
      : flagShape(flags[0].prefix, flags[0].inner)}\``
      + (full ? '' : '（全文默认不写进 WP，导出确认后才带）')
    : '- Flag 形态：尚未拿到 flag，不编造。');
  const flagFacts = facts.filter((f) =>
    findFlags(`${f.text} ${f.evidence ?? ''}`).length);
  if (flagFacts.length) {
    verifyLines.push(`- Flag 来源：${flagFacts.map((f) => `F${f.id}`).join('、')}`
      + (board.goal ? '，目标达成记录' : ''));
  }
  if (board.goal) {
    verifyLines.push(`- 目标已由 ${board.goal.who} 达成：`
      + `${board.goal.text}（支撑 `
      + `${board.goal.refs.map((r) => `F${r}`).join(',') || '无'}）`);
  }
  for (const f of verifyFacts) {
    verifyLines.push(`- 验证证据 **F${f.id}** ${f.text}`
      + `\n  - 证据：${clip(f.evidence as string, 300)}`);
  }
  const repro = stepRecords.filter((r) =>
    /solve|verify|check|复现|验证/i.test(r.cmd));
  verifyLines.push(repro.length
    ? `- 复现命令：${repro.map((r) => `\`${r.cmd}\``).join('；')}`
    : '- 复现命令：未记录（轨迹/证据里无 solve/verify 类命令，不补编）');
  const submitted = backed.find((f) =>
    /提交.*(正确|通过|accepted|success)/i.test(`${f.text} ${f.evidence ?? ''}`));
  const submitFailed = backed.find((f) =>
    /提交.*(wrong|失败|不通过|错误)/i.test(`${f.text} ${f.evidence ?? ''}`));
  verifyLines.push(submitted
    ? `- 提交结果：已记录提交通过（F${submitted.id}）`
    : submitFailed
      ? `- 提交结果：已记录提交未通过（F${submitFailed.id}），见弯路与排除`
      : '- 提交结果：未记录（不编造已提交/已通过）');
  const doneIntents = board.intents.filter((i) => i.done);
  if (doneIntents.length) {
    verifyLines.push(`- 已完成意图：${
      doneIntents.map((i) => `I${i.id}`).join('、')}`);
  }
  verifyLines.push(solved
    ? '- 验证结论：已解出，验证链终步已对证。'
    : `- 验证结论：${status.label}，尚未验证通过`
      + (stuck ? `；卡步 I${stuck.id}，先把这一步的工具实测补齐再谈结论。`
        : '；无待推进意图，先补方向。'));
  sections.push({
    id: 'verify', title: 'Flag 与验证',
    body: scrub(verifyLines.join('\n')),
  });

  // 7 弯路与排除
  const detourLines: string[] = [];
  for (const f of dead) {
    detourLines.push(`- **F${f.id}** ${f.text}（`
      + (f.refuted ? '已证伪' : `已被 F${f.correctedBy} 纠错`) + '）');
  }
  for (const it of board.intents.filter((i) => i.eliminated)) {
    detourLines.push(
      `- **I${it.id}** ${it.text}（已淘汰：${it.eliminated}）`);
  }
  for (const r of board.rejected.slice(-20)) {
    detourLines.push(`- 被拒：${clip(r, 200)}`);
  }
  sections.push({
    id: 'detours', title: '弯路与排除',
    body: detourLines.length ? scrub(detourLines.join('\n'))
      : '暂无被证伪事实/被淘汰意图。',
  });

  // 8 Flag 形态（独立段，导出全文开关只影响这里与脱敏口径）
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

  // 9 卡点 / 待验证 / 下一步执行
  const openLines: string[] = [];
  if (!solved) {
    openLines.push(stuck
      ? `- 卡点：I${stuck.id}「${clip(stuck.text, 80)}」`
        + `（${stuck.claimedBy ? `执行中：${stuck.claimedBy}` : '待执行'}）；`
        + '下一步就执行这一步，工具输出与依据事实逐项对证，'
        + '对不上先定位哪条证据冲突，不要跳步换方向。'
      : '- 卡点：无待推进意图（方向缺口）；下一步先基于带证据'
        + '事实补一个可执行意图，再逐步验证。');
  }
  for (const f of unbacked) {
    openLines.push(`- 猜测/待验证 **F${f.id}** ${f.text}`
      + `（来源：${f.source}，缺证据）`);
  }
  for (const it of openIntents) {
    if (stuck && it.id === stuck.id) continue;
    openLines.push(`- 待推进 **I${it.id}** ${it.text}`
      + `（${it.claimedBy ? `认领中：${it.claimedBy}` : '待认领'}）`);
  }
  for (const h of board.hints.filter((x) => !x.absorbedBy)) {
    openLines.push(`- 待吸收 Hint：${clip(h.text, 200)}`
      + `（来源：${h.source}）`);
  }
  sections.push({
    id: 'open', title: '卡点 / 待验证',
    body: openLines.length ? scrub(openLines.join('\n'))
      : '无待验证项：事实都有证据，意图都已完成或淘汰。',
  });

  return sections;
}

/** 从已生成段落读结论行（面板状态条/导出头共用，不重算黑板） */
export function wpStatusLine(sections: WpSection[]): string {
  const first = sections.find((s) => s.id === 'triage')
    ?.body.split('\n')[0] ?? '';
  return first.replace(/\*\*/g, '').trim();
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
  const status = wpStatusLine(sections);
  const head = `# ${title || '未命名'} · WP\n\n`
    + (status ? `> ${status}\n>\n` : '')
    + '> 由忆链黑板事实/意图/轨迹自动生成：逐步执行验证链、'
    + '每步工具实测对证、缺口与卡步明示；无证据结论不写，'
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
