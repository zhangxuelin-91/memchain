// 结论证据门控（2026-12-28 Avery：明明有解却说没有解、
// 思路不明确）。通用机制，不针对任何特定题：
// - 禁止无证据判无解：否定结论（无解/不存在解/无法解出/
//   不可能完成等）只有在「已穷尽方向清单 + 工具证据」
//   齐备时才允许原样交付，并附穷尽清单；否则一律改写为
//   「未突破」+ 缺什么证据 + 下一步换思路方向，继续推进，
//   不许把没找到说成不存在。
// - 站出题人/设计者角度找关键点巧路：每个给定、异常、
//   命名、数值、边界为什么这样设计，先找巧路不穷举。
// - 假设锦标赛小步验证：互斥假设按成本/可证伪性排序，
//   先做能区分成败的最小探针，输者淘汰、赢者深挖。
// - 零突破换思路扩路：无新带证据事实时生成换思路意图
//   （出题人角度/假设锦标赛/换入口数据源工具/复核前提），
//   不许原地重复同一方向，也不许直接收尾判死。
// 与 Rust crates/memchain-agent/src/solution_gate.rs 同口径。

// 否定结论措辞（判无解类）。只认肯定式断言；带否定之
// 否定（不是无解/不能断定无解/未突破不等于无解）不算。
const NO_SOLUTION_PATTERNS = [
  /无解/,
  /没有(?:任何)?(?:解|解法|方法|办法|flag|答案)/i,
  /不存在(?:任何)?(?:解|解法|方法|办法|flag|答案|可行)/,
  /(?:此题|这道题|该题|题目|任务|问题)(?:本身)?(?:是)?(?:不可解|无法(?:解|完成|破解)|不可能)/,
  /(?:无法|不能|不可能)(?:解出|破解|求解|拿到|获得|完成|达成)/,
  /不可解/,
  /\bno solution\b/i,
  /\bunsolvable\b/i,
  /\bimpossible to (?:solve|complete|obtain)\b/i,
  /\bthere is no (?:solution|flag|answer)\b/i,
  // 0.7.2 扩充口语化放弃/停滞措辞（与 Rust 同口径）
  /解不出来|做不出来|搞不定|没法解|没办法解|无法继续|没法继续/,
  /只能放弃|建议放弃|放弃吧|到此为止|只能这样了/,
  /求不出来|拿不到\s*flag|得不到\s*flag|无法得出|无从下手|束手无策/i,
  /\b(?:cannot|can't) solve\b|\bgive up\b/i,
];
const NEGATED_CLAIM = /不是无解|并非无解|不等于无解|不能(?:断定|判定|说|认为)(?:是)?无解|没(?:有)?证据(?:说|判|断定)?无解|不(?:能|许|要|可)(?:判|说|断定)(?:为)?无解|未突破不等于|not (?:unsolvable|impossible)|isn'?t unsolvable/i;

export function detectNoSolutionClaim(text) {
  const t = String(text || '');
  if (!t.trim()) return null;
  // 逐句判：某句是「不是无解」不掩盖另一句真判无解
  for (const seg of t.split(/[。；;！!\n]/)) {
    const s = seg.trim();
    if (!s || NEGATED_CLAIM.test(s)) continue;
    // 示例/引用/假设句不算结论断言
    if (/示例|例子|例如|假设|如果|假如|placeholder|example/i.test(s)
      && !/结论|因此|所以|最终/.test(s)) continue;
    // 方向级排除（此路/该假设走不通）是正常淘汰，不是整体判死
    if (/(?:此路|该方向|这个方向|该假设|此假设|这条路|该入口|放弃该|放弃这条|放弃此)/.test(s)
      && !/(?:此题|这道题|整体|全部|所有方向|题目本身)/.test(s)) continue;
    for (const re of NO_SOLUTION_PATTERNS) {
      const m = s.match(re);
      if (m) return { phrase: m[0], sentence: s.slice(0, 160) };
    }
  }
  return null;
}

/** 穷尽证据评估：board 为黑板快照 {facts,intents,toolEvents}
 * （facts 含 F0；intents 含 done/eliminated；toolEvents 为
 * 真工具事件）。四项全齐才允许否定结论：
 * 1 方向清单 >=3 条且全部有结局（done/eliminated），无存活；
 * 2 带证据事实 >=3 条（未证伪）；
 * 3 真工具事件 >=3 次成功（非出错）；
 * 4 至少一条方向被证伪/淘汰带理由（真排除过，不是没试）。 */
export function assessNoSolutionEvidence(board = {}) {
  const facts = Array.isArray(board.facts) ? board.facts : [];
  const intents = Array.isArray(board.intents) ? board.intents : [];
  const toolEvents = Array.isArray(board.toolEvents)
    ? board.toolEvents : [];
  const evidenced = facts.filter((f) => f && f.id !== 0
    && f.evidence && !f.refuted);
  const settled = intents.filter((i) => i && (i.done || i.eliminated));
  const alive = intents.filter((i) => i && !i.done && !i.eliminated);
  const eliminatedWithReason = intents.filter(
    (i) => i && i.eliminated && String(i.eliminated).length >= 4);
  const toolOk = toolEvents.filter((e) => e && !e.isError);
  const checklist = [
    { key: 'directions', ok: intents.length >= 3 && alive.length === 0
        && settled.length === intents.length,
      detail: `方向清单 ${settled.length}/${intents.length} 已有结局`
        + (alive.length ? `，仍有 ${alive.length} 条存活方向未试完` : '') },
    { key: 'evidencedFacts', ok: evidenced.length >= 3,
      detail: `带证据事实 ${evidenced.length} 条（须>=3）` },
    { key: 'toolEvidence', ok: toolOk.length >= 3,
      detail: `真工具成功事件 ${toolOk.length} 次（须>=3）` },
    { key: 'excluded', ok: eliminatedWithReason.length >= 1,
      detail: `带理由淘汰/证伪方向 ${eliminatedWithReason.length} 条（须>=1）` },
  ];
  const missing = checklist.filter((c) => !c.ok)
    .map((c) => c.detail);
  return { allowed: missing.length === 0, checklist, missing,
    counts: { intents: intents.length, settled: settled.length,
      alive: alive.length, evidencedFacts: evidenced.length,
      toolOk: toolOk.length,
      eliminatedWithReason: eliminatedWithReason.length } };
}

/** 零突破换思路扩路意图（通用模板，引用已有事实）：
 * 出题人角度找巧路 / 假设锦标赛小步验证 / 换入口数据源
 * 工具 / 复核前提与误读。四条互斥、成本低到高。 */
export function pivotIntents(board = {}) {
  const facts = Array.isArray(board.facts) ? board.facts : [];
  const evidenced = facts.filter((f) => f && f.id !== 0 && f.evidence);
  const ref = evidenced.length
    ? evidenced[evidenced.length - 1].id : 0;
  return [
    { text: '换思路·出题人角度：逐个问每个给定/异常/命名/数值/边界'
      + '为什么这样设计，找设计者留的巧路关键点，先验最便宜的巧路'
      + '不穷举[成本:低]', refs: [ref] },
    { text: '换思路·假设锦标赛：列至少 3 个互斥假设，按成本与'
      + '可证伪性排序，各做能区分成败的最小探针，输者淘汰赢者深挖'
      + '[成本:低]', refs: [ref] },
    { text: '换思路·换入口：换此前未试的入口/数据源/表示形式/工具'
      + '再测同一目标，不重复已淘汰方向的同一做法[成本:中]',
      refs: [ref] },
    { text: '换思路·复核前提：重读题面约束查误读，复核已淘汰方向'
      + '的前提是否被新事实推翻，矛盾之处优先验证[成本:低]',
      refs: [ref] },
  ];
}

/** 结论门控：文本含判无解断言且证据不齐 → 改写为未突破
 * （断言措辞替换 + 门控说明 + 缺项 + 下一步方向），原文
 * 其余进展保留；证据齐 → 附穷尽清单放行；无断言原样。 */
export function guardConclusion(text, board = {}) {
  const t = String(text || '');
  const claim = detectNoSolutionClaim(t);
  if (!claim) return { text: t, intercepted: false, claim: null,
    assessment: null };
  const assessment = assessNoSolutionEvidence(board);
  if (assessment.allowed) {
    const list = assessment.checklist
      .map((c) => `- ${c.detail}`).join('\n');
    return { intercepted: false, claim, assessment,
      text: `${t}\n\n【否定结论证据清单（已穷尽）】\n${list}` };
  }
  let rewritten = t;
  for (const re of NO_SOLUTION_PATTERNS) {
    rewritten = rewritten.replace(
      new RegExp(re.source, re.flags.includes('g')
        ? re.flags : `${re.flags}g`), '未突破');
  }
  const next = pivotIntents(board)
    .map((p, i) => `${i + 1}. ${p.text.replace(/\[成本:[^\]]+\]/, '')}`)
    .join('\n');
  return { intercepted: true, claim, assessment,
    text: '【结论门控】证据不足，不下否定结论：当前只能报'
      + '「未突破」，继续换思路推进。\n'
      + `缺的证据：${assessment.missing.join('；')}。\n`
      + `下一步换思路方向：\n${next}\n\n${rewritten}` };
}

/** 零突破判定：无目标且（无存活意图，或最近一轮无新带
 * 证据事实）时应换思路扩路，而不是收尾。rounds 为每轮
 * 带证据事实累计数数组。 */
export function shouldPivot({ goal = false, claimable = 0,
  evidencedRounds = [], pivotRounds = 0, maxPivotRounds = 5 } = {}) { // 阶梯五步轮完才停补
  if (goal || pivotRounds >= maxPivotRounds) return false;
  if (claimable === 0) return true;
  const n = evidencedRounds.length;
  return n >= 2 && evidencedRounds[n - 1] <= evidencedRounds[n - 2];
}

// ── 文献落地（2026-12-28 提速文献）：侦察画像先行、
// Planner 薄执行厚、Observer 纠偏、工具输出摘要先行。
// 全部确定性纯函数，通用机制不针对特定题。

const CATEGORY_SIGNALS = [
  ['crypto', /rsa|aes|des|ecc|椭圆|加密|解密|密文|密钥|哈希|hash|md5|sha|z3|格|lattice|同余|模逆|异或|xor|base64|编码链/i,
    'sage/z3/pycryptodome，先查参数弱点与已知攻击'],
  ['pwn', /pwn|溢出|overflow|rop|shellcode|libc|栈|堆|格式化字符串|checksec|canary|pie|nx/i,
    'checksec/pwntools/gdb，先看保护位与可控输入'],
  ['reverse', /逆向|反编译|ida|ghidra|脱壳|混淆|apk|so文件|elf|pe文件|汇编|调试/i,
    'ghidra/radare2/strings，先定位校验逻辑与关键常量'],
  ['web', /web|sql注入|xss|ssrf|http|cookie|session|上传|越权|jwt|php|注入点/i,
    'curl/浏览器，先摸入口、参数与回显'],
  ['forensics', /取证|流量|pcap|内存镜像|磁盘镜像|日志分析|隐写|stego|图片|音频|压缩包/i,
    'binwalk/exiftool/strings/wireshark，先看元数据与隐藏层'],
  ['misc', /misc|签到|二维码|qr|编码|摩斯|brainfuck|游戏|脚本/i,
    '先识别编码/格式链，CyberChef 类工具逐层剥'],
];

/** 侦察画像：开题先定型（类别/约束/附件/预期步数/路由），
 * 模型第一轮拿到事实不靠猜。attachments 为 [{name,size}]。 */
export function reconProfile(task, attachments = []) {
  const t = String(task || '');
  const hits = CATEGORY_SIGNALS.filter(([, re]) => re.test(t));
  const category = hits.length ? hits[0][0] : 'general';
  const toolchain = hits.length ? hits[0][2]
    : '先读题面与附件画像，再选现成工具，不手搓';
  const flagFmt = (t.match(/[A-Za-z][\w-]{1,30}\{[^}]{0,40}\}/) || [])[0]
    || (/flag/i.test(t) ? 'flag{...}' : '');
  const remote = /(?:nc\s|远程|服务器|端口|host|:\d{2,5}\b|https?:\/\/)/i.test(t);
  const att = (attachments || []).map(a => String(a?.name || a || ''))
    .filter(Boolean).slice(0, 12);
  const signals = hits.map(h => h[0]);
  const difficulty = att.length >= 3 || t.length > 3000 ? 'hard'
    : (hits.length >= 2 || remote || att.length >= 1) ? 'medium' : 'easy';
  const route = difficulty === 'easy' ? '单路直解，命中不开多路'
    : difficulty === 'medium' ? '三路异构并行（路线不同非复制）'
      : '三路起步，零突破勾队友扩路';
  const steps = ['侦察定型', '定位关键点', '原语/探针验证',
    '完整利用/求解', '原程序或远程验证结论'];
  return { category, signals, toolchain, flagFmt, remote,
    attachments: att, difficulty, route, steps,
    text: `侦察画像：类别=${category}${signals.length > 1
      ? `（信号 ${signals.join('/')}）` : ''}，难度=${difficulty}，`
      + `路由=${route}，工具链=${toolchain}`
      + `${flagFmt ? `，目标格式=${flagFmt}` : ''}`
      + `${remote ? '，有远程入口' : ''}`
      + `${att.length ? `，附件=${att.join('、')}` : '，无附件'}`
      + `；子目标：${steps.join('→')}` };
}

/** 假设锦标赛开局三路：关键点巧路/常规正路/换入口，
 * 按成本排序、互斥、可证伪（写明证伪条件）。 */
export function tournamentIntents(profile = {}, factRef = 0) {
  const cat = profile.category || 'general';
  return [
    { text: `假设锦标赛A[成本:低]：站出题人角度找关键点巧路`
      + `（${cat} 题每个给定/异常/命名/数值为什么这样设计，`
      + `先找一击命中的巧路；证伪条件：关键点探针无异常回显）`,
      refs: [factRef] },
    { text: `假设锦标赛B[成本:中]：常规正路按子目标推进`
      + `（侦察定型→定位→探针验证→求解；证伪条件：`
      + `探针结果与正路预期矛盾）`, refs: [factRef] },
    { text: `假设锦标赛C[成本:低]：换入口/数据源/工具复核`
      + `（查隐藏文件/元数据/备用接口/现成库；证伪条件：`
      + `入口清单穷尽无新信息）`, refs: [factRef] },
  ];
}

/** Observer 纠偏：只在停滞/重复/证伪过高/空转时写 Hint，
 * 不抢执行决策。stats={roundsNoNewFact,toolRounds,totalRounds} */
export function observerHints(board = {}, stats = {}) {
  const hints = [];
  const facts = board.facts || [];
  const intents = board.intents || [];
  const alive = intents.filter(i => !i.done && !i.eliminated);
  const elim = intents.filter(i => i.eliminated);
  if ((stats.roundsNoNewFact ?? 0) >= 2)
    hints.push(`Observer纠偏：已 ${stats.roundsNoNewFact} 轮无新`
      + '带证据事实，强制换假设/换工具，不许同路死等，'
      + '更不许无证据判无解');
  if (intents.length >= 4 && elim.length / intents.length > 0.6
    && alive.length === 0)
    hints.push('Observer纠偏：方向证伪率过高且无存活意图，'
      + '复核前提是否误读题面/数据，补新假设再推进');
  const norm = s => String(s || '').replace(/[\s，。；：、]/g, '')
    .slice(0, 40);
  const seen = new Set(); let dup = 0;
  for (const i of alive) {
    const k = norm(i.text);
    if (seen.has(k)) dup++; else seen.add(k);
  }
  if (dup > 0)
    hints.push(`Observer纠偏：${dup} 条存活意图近重复，`
      + '合并后把算力让给互斥新方向');
  if ((stats.totalRounds ?? 0) >= 2 && (stats.toolRounds ?? 0) === 0
    && facts.filter(f => f.evidence && f.id > 0).length === 0)
    hints.push('Observer纠偏：多轮无工具证据空转，先真调工具'
      + '拿第一条带证据事实，不许自编观察');
  return hints;
}

/** 工具输出摘要先行（确定性）：去噪（重复行/进度条）→
 * 关键行（flag/错误/地址/偏移/数值结论）优先 → 首尾 →
 * 硬预算封顶，丢弃行数明示 + 全文哈希指针。LLM 自由摘要
 * 只做补充，不作唯一压缩。 */
export function summarizeToolOutput(text, budgetChars = 2000) {
  const raw = String(text || '');
  if (raw.length <= budgetChars)
    return { text: raw, dropped: 0, totalLines: raw.split('\n').length,
      hash: fnvHash(raw) };
  const lines = raw.split('\n');
  const seen = new Map(); const denoised = [];
  for (const l of lines) {
    if (/^\s*(?:\d{1,3}%|\[=*>?\s*\]|[\s.#=-]{8,})\s*$/.test(l)) continue;
    const k = l.trim();
    const n = (seen.get(k) || 0) + 1;
    seen.set(k, n);
    if (k && n > 2) continue;
    denoised.push(l);
  }
  const keyRe = /flag\{|error|fail|exception|traceback|0x[0-9a-f]{4,}|offset|address|key|secret|password|success|found|result|结论|命中|失败|错误/i;
  const key = denoised.filter(l => keyRe.test(l)).slice(0, 40);
  const head = denoised.slice(0, 12);
  const tail = denoised.slice(-12);
  const picked = [];
  for (const l of [...head, ...key, ...tail])
    if (!picked.includes(l)) picked.push(l);
  let out = picked.join('\n');
  const dropped = Math.max(0, lines.length - picked.length);
  const note = `\n[工具输出已确定性摘要：原文 ${lines.length} 行/`
    + `${raw.length} 字，保留关键行 ${picked.length} 行，`
    + `丢弃 ${dropped} 行，全文哈希 ${fnvHash(raw)}，`
    + '需要原文按哈希/文件指针增量看]';
  if (out.length + note.length > budgetChars)
    out = out.slice(0, Math.max(0, budgetChars - note.length));
  return { text: out + note, dropped, totalLines: lines.length,
    hash: fnvHash(raw) };
}
function fnvHash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}
