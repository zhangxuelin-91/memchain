// 第7-8轮+创新流水线（纯函数可单测，通用机制不针对特定题）：
// 记忆门控v2 / 附件预检计划 / 投机预取 / 假设锦标赛 /
// 事实图 / 验证合议 / 记忆预热查询规划。
// 原则：只做确定性结构判定，模型仍负责推理；便宜只读动作
// 可投机，贵/有副作用动作只排队不预跑；判定带理由可复盘。
import { intentCost, evidenceLevel, verifyGoalTriple } from './strategy.mjs';

// ---------- 记忆门控 v2 ----------
// 旧门控：任一二元组/词重叠即注入，「使用方法」这类套话
// 重叠就误召带偏。新门控：套话二元组不计分，强标识
// （带数字标识/长拉丁词/引号短语逐字）单独可过，普通
// 主题词须多点命中才过。宁可少注入，不误注入。
const STOP_BIGRAM = new Set([
  '使用', '用方', '方法', '问题', '怎么', '如何', '什么', '可以', '需要',
  '进行', '通过', '然后', '这个', '那个', '一下', '请问', '帮我', '帮忙',
  '处理', '解决', '分析', '查看', '检查', '操作', '步骤', '教程', '介绍',
  '说明', '区别', '注意', '事项', '情况', '时候', '已经', '没有', '不是',
  '就是', '还有', '或者', '以及', '关于', '对于', '如果', '因为', '所以',
  '但是', '应该', '可能', '一般', '通常', '相关', '内容', '信息', '数据',
  '文件', '系统', '功能', '设置', '配置', '错误', '失败', '成功', '正常',
  '复杂', '杂度', '原理', '概念', '定义', '特征', '作用', '类型', '种类',
  '方式', '技巧', '经验', '总结', '记录', '清单', '列表', '原因', '结果',
]);
const STOP_LATIN = new Set([
  'the', 'and', 'for', 'with', 'how', 'what', 'use', 'using', 'error',
  'file', 'data', 'code', 'test', 'help', 'please', 'this', 'that',
  'can', 'not', 'are', 'was', 'will', 'from', 'into', 'over', 'under',
  'about', 'there', 'their', 'then', 'than', 'them', 'they', 'have',
  'has', 'had', 'but', 'all', 'any', 'one', 'two', 'get', 'set', 'run',
]);

export function gateTokens(text) {
  const t = String(text || '').toLowerCase();
  const latin = t.match(/[a-z][a-z0-9_.-]{1,}/g) || [];
  const cjk = t.match(/[一-鿿]{2,}/g) || [];
  const bigrams = [];
  for (const run of cjk)
    for (let i = 0; i + 1 < run.length; i++) bigrams.push(run.slice(i, i + 2));
  return { latin: [...new Set(latin)], bigrams: [...new Set(bigrams)] };
}

export function scoreMemoryHint(hint, task) {
  const h = String(hint || ''), q = String(task || '');
  if (!h.trim() || !q.trim())
    return { pass: false, score: 0, strong: [], topical: [], reason: '空 hint/任务' };
  const ht = gateTokens(h), qt = gateTokens(q);
  const qLatin = new Set(qt.latin), qBig = new Set(qt.bigrams);
  const strong = [], topical = [];
  for (const w of ht.latin) {
    if (!qLatin.has(w) || STOP_LATIN.has(w)) continue;
    // 带数字/下划线/点号或≥3字母拉丁词（rsa/aes/ssh 等
    // 缩写也是强标识）是强标识，套话词已在 STOP 表排除
    if (/\d|_|\./.test(w) || w.length >= 3) strong.push(w);
    else topical.push(w);
  }
  for (const b of ht.bigrams) {
    if (qBig.has(b) && !STOP_BIGRAM.has(b)) topical.push(b);
  }
  // 引号/书名号短语逐字命中 = 强信号
  for (const m of h.matchAll(/[「『“"]([^」』”"]{2,40})[」』”"]/g))
    if (q.includes(m[1])) strong.push(m[1]);
  const score = strong.length * 3 + topical.length;
  // 值型记忆（带数字的金额/日期/版本/阈值）主题命中 1 点
  // 即过：这类记忆正是为回答「现在是多少」召回的；无值
  // 的流程/纪要类只有 1 点重叠仍拒（防误召）。
  const valueBearing = (/\d/.test(h)
    || /周[一二三四五六日天]|[一二三四五六七八九十]+点|百分之|押一付/.test(h))
    && topical.length >= 1;
  // 阈值实测（主集24+留出12）：≥2 点时召回 18/18、误召
  // 1/18；≥3 点召回 16/18、误召 0。误召有来源标注+
  // 防误套提示兜底，漏召则整条经验丢失，取 ≥2。
  const pass = strong.length >= 1 && score >= 3
    || topical.length >= 2 || valueBearing;
  return {
    pass, score, strong, topical: topical.slice(0, 12),
    reason: pass
      ? (strong.length ? `强标识命中 ${strong.join('/')}` : `主题多点命中 ${topical.slice(0, 6).join('/')}`)
      : (score === 0 ? '零主题重叠（套话不计分）'
        : `重叠太弱（score=${score}，需强标识/≥2主题点/值型命中）`),
  };
}
export function memoryGateV2(hint, task) {
  return scoreMemoryHint(hint, task).pass;
}

// 记忆预热查询规划：从任务抽强标识+主题短语拼检索式，
// 不把整段题面塞进检索（长题面稀释 BM25 且慢）。
export function planMemoryWarmup(task, { maxQueries = 3 } = {}) {
  const t = String(task || '');
  const { latin, bigrams } = gateTokens(t);
  const strong = latin.filter(w => !STOP_LATIN.has(w)
    && (/\d|_|\./.test(w) || w.length >= 3));
  const topical = bigrams.filter(b => !STOP_BIGRAM.has(b));
  const queries = [];
  if (strong.length) queries.push(strong.slice(0, 6).join(' '));
  if (topical.length) queries.push(topical.slice(0, 8).join(' '));
  const fileNames = t.match(/[\w.-]+\.[a-z0-9]{2,7}\b/gi) || [];
  if (fileNames.length) queries.push(fileNames.slice(0, 4).join(' '));
  return [...new Set(queries)].slice(0, maxQueries);
}

// ---------- 附件预检计划（第8轮） ----------
// 按扩展名+魔数（有头字节时魔数优先）定型，给出第一步
// 工具与后续链、风险与不支持项明示。模型照计划走，不再
// 每轮现猜「先解压还是先 recon、docx 能不能 read_file」。
const MAGIC = [
  ['zip', [0x50, 0x4b, 0x03, 0x04]], ['zip-empty', [0x50, 0x4b, 0x05, 0x06]],
  ['gzip', [0x1f, 0x8b]], ['7z', [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]],
  ['rar', [0x52, 0x61, 0x72, 0x21]], ['xz', [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]],
  ['bzip2', [0x42, 0x5a, 0x68]], ['zstd', [0x28, 0xb5, 0x2f, 0xfd]],
  ['png', [0x89, 0x50, 0x4e, 0x47]], ['jpeg', [0xff, 0xd8, 0xff]],
  ['gif', [0x47, 0x49, 0x46, 0x38]], ['bmp', [0x42, 0x4d]],
  ['pdf', [0x25, 0x50, 0x44, 0x46]], ['elf', [0x7f, 0x45, 0x4c, 0x46]],
  ['pe', [0x4d, 0x5a]], ['sqlite', [0x53, 0x51, 0x4c, 0x69, 0x74, 0x65]],
  ['pcap', [0xd4, 0xc3, 0xb2, 0xa1]], ['pcapng', [0x0a, 0x0d, 0x0d, 0x0a]],
  ['class', [0xca, 0xfe, 0xba, 0xbe]], ['wasm', [0x00, 0x61, 0x73, 0x6d]],
  ['ole', [0xd0, 0xcf, 0x11, 0xe0]], // 旧版 doc/xls/ppt
];
export function sniffMagic(head) {
  if (!head || !head.length) return null;
  const b = head instanceof Uint8Array ? head : Uint8Array.from(head);
  for (const [name, sig] of MAGIC)
    if (sig.every((v, i) => b[i] === v)) return name;
  if (b.length >= 12 && String.fromCharCode(...b.slice(0, 4)) === 'RIFF'
    && String.fromCharCode(...b.slice(8, 12)) === 'WEBP') return 'webp';
  if (b.length >= 8 && String.fromCharCode(...b.slice(4, 8)) === 'ftyp') return 'mp4';
  if (b.length >= 262 && String.fromCharCode(...b.slice(257, 262)) === 'ustar') return 'tar';
  return null;
}

const EXT_KIND = {
  zip: 'archive', tar: 'archive', gz: 'archive', tgz: 'archive',
  '7z': 'archive-ext', rar: 'archive-ext', xz: 'archive-ext',
  bz2: 'archive-ext', zst: 'archive-ext',
  docx: 'doc', xlsx: 'doc', pptx: 'doc', pdf: 'doc',
  doc: 'doc-legacy', xls: 'doc-legacy', ppt: 'doc-legacy',
  odt: 'doc-legacy', ods: 'doc-legacy', odp: 'doc-legacy', epub: 'doc-legacy',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image',
  webp: 'image', bmp: 'image',
  svg: 'image-text', heic: 'image-unsupported', heif: 'image-unsupported',
  avif: 'image-unsupported', tiff: 'image-unsupported', tif: 'image-unsupported',
  elf: 'binary', exe: 'binary', dll: 'binary', so: 'binary', bin: 'binary',
  apk: 'binary', jar: 'archive', class: 'binary', dex: 'binary', wasm: 'binary',
  pcap: 'capture', pcapng: 'capture', cap: 'capture',
  sqlite: 'db', db: 'db', sqlite3: 'db',
  mp3: 'audio', wav: 'audio', flac: 'audio', ogg: 'audio', m4a: 'audio',
  mp4: 'video', mov: 'video', mkv: 'video', avi: 'video', webm: 'video',
  txt: 'text', md: 'text', json: 'text', csv: 'text', log: 'text',
  xml: 'text', yaml: 'text', yml: 'text', toml: 'text', ini: 'text',
  html: 'text', py: 'text', js: 'text', ts: 'text', rs: 'text',
  c: 'text', cpp: 'text', java: 'text', go: 'text', sh: 'text', sql: 'text',
};
const MAGIC_KIND = {
  zip: 'archive', 'zip-empty': 'archive', gzip: 'archive', tar: 'archive',
  '7z': 'archive-ext', rar: 'archive-ext', xz: 'archive-ext',
  bzip2: 'archive-ext', zstd: 'archive-ext',
  png: 'image', jpeg: 'image', gif: 'image', webp: 'image', bmp: 'image',
  pdf: 'doc', elf: 'binary', pe: 'binary', class: 'binary', wasm: 'binary',
  sqlite: 'db', pcap: 'capture', pcapng: 'capture', ole: 'doc-legacy',
  mp4: 'video',
};

export function planAttachment(name, size = 0, head = null) {
  const fileName = String(name || '');
  const lower = fileName.toLowerCase();
  const ext = lower.includes('.') ? lower.split('.').pop() : '';
  const magic = sniffMagic(head);
  const extKind = EXT_KIND[ext] || (ext ? 'unknown' : 'unknown');
  // docx/xlsx/pptx/jar 本体是 zip：魔数 zip 不算改名
  const zipFamily = ['docx', 'xlsx', 'pptx', 'jar', 'apk', 'epub', 'odt', 'ods', 'odp'].includes(ext);
  const magicKind = magic ? (MAGIC_KIND[magic] || 'unknown') : null;
  const mismatch = !!(magicKind && extKind !== 'unknown'
    && magicKind !== extKind && !(magic === 'zip' && zipFamily)
    && !(magicKind === 'archive' && extKind === 'archive-ext'));
  const kind = mismatch ? magicKind : (extKind !== 'unknown' ? extKind : (magicKind || 'unknown'));
  const risks = [];
  if (mismatch) risks.push(`扩展名 .${ext} 与魔数 ${magic} 不符，按魔数处理`);
  if (size > 20_000_000) risks.push('超过附件落盘上限 20MB');
  if (size === 0) risks.push('空文件或文件夹（文件夹先压缩）');
  let steps, firstTool;
  switch (kind) {
    case 'archive':
      firstTool = 'extract_archive';
      steps = ['extract_archive 解压', 'list_dir 看解出清单', '对解出文件逐个预检（嵌套压缩包递归）'];
      break;
    case 'archive-ext':
      firstTool = 'extract_archive';
      steps = ['extract_archive（7z/rar 走本机 7z/unrar/bsdtar 兜底；xz/bz2/zstd 需本机工具）',
        '失败明示装 7-Zip 或转 zip，不假装解开', '解出后 list_dir 逐个预检'];
      risks.push('无内置解码器，依赖本机工具');
      break;
    case 'doc':
      firstTool = 'read_file';
      steps = ['正文已自动抽取进上下文先读抽取块', '需后段 read_file 抽全文', '抽不出（扫描件/加密）明示，不编造'];
      break;
    case 'doc-legacy':
      firstTool = 'recon_file';
      steps = ['recon_file 定型', '旧版 Office/ODF 内置抽取不支持：env_check 查 LibreOffice/pandoc 转换', '转 docx/pdf 后 read_file'];
      risks.push('内置 doctext 只认 docx/xlsx/pptx/pdf');
      break;
    case 'image':
      firstTool = 'read_image';
      steps = ['read_image 转结构化证据', '无视觉模型时明示配置指引，不假装看图'];
      if (size > 8_000_000) risks.push('read_image 上限 8MB，先压缩/裁剪');
      break;
    case 'image-text':
      firstTool = 'read_file';
      steps = ['svg 按文本 read_file 读源码', '需要渲染效果转 png 后 read_image'];
      break;
    case 'image-unsupported':
      firstTool = 'recon_file';
      steps = ['recon_file 定型', 'heic/avif/tiff 视觉引擎不认：先转 png/jpg 再 read_image'];
      risks.push('直发视觉模型会被上游拒');
      break;
    case 'binary':
      firstTool = 'recon_file';
      steps = ['recon_file 内置画像（魔数/熵/字符串/保护位/内嵌偏移）',
        'env_check 查专用工具', '按画像选 strings/readelf/gdb/ghidra 等深挖'];
      break;
    case 'capture':
      firstTool = 'recon_file';
      steps = ['recon_file 看 pcap 头', 'env_check 查 tshark', 'tshark 统计协议/会话再深挖'];
      break;
    case 'db':
      firstTool = 'recon_file';
      steps = ['recon_file 定型', 'sqlite3 只读查表结构（.tables/.schema）', '查询带 LIMIT 防爆上下文'];
      break;
    case 'audio':
      firstTool = 'recon_file';
      steps = ['recon_file 定型', 'env_check 查 ffmpeg/whisper 转写', '无转写工具明示，不假装听过'];
      break;
    case 'video':
      firstTool = 'recon_file';
      steps = ['recon_file 定型', 'ffmpeg 抽帧转图片 read_image / 抽音轨转写', '无 ffmpeg 明示'];
      break;
    case 'text':
      firstTool = 'read_file';
      steps = ['read_file 读正文（编码自动识别）', '超长截断标注，需后段分段读'];
      break;
    default:
      firstTool = 'recon_file';
      steps = ['recon_file 魔数定型再决定工具', '定型后按对应类型链走'];
      risks.push('类型未知，不按扩展名猜');
  }
  return { name: fileName, ext, magic, kind, mismatch, firstTool, steps, risks };
}

export function attachmentPlanText(plans) {
  if (!plans.length) return '';
  return '附件预检计划（照此走第一步，勿现猜）：\n' + plans.map(p =>
    `- ${p.name}：${p.kind}${p.mismatch ? `（改名/魔数 ${p.magic}）` : ''}，先 ${p.firstTool}；${p.steps.join(' → ')}`
    + (p.risks.length ? `；注意：${p.risks.join('；')}` : '')).join('\n');
}

// 从任务文本抽附件标记（【附件：名（大小 · 路径）】/图片标记）
export function attachmentsFromTask(task) {
  const out = [];
  const seen = new Set();
  for (const m of String(task || '').matchAll(/【(?:图片)?附件：([^（】\n]+)（[^）\n]*?(?:·\s*([^）\n]+))?）(?:·\s*([^】\n]+))?】/g)) {
    const name = m[1].trim();
    const path = (m[2] || m[3] || '').trim();
    const key = path || name;
    if (!seen.has(key)) { seen.add(key); out.push({ name, path }); }
  }
  return out;
}

// ---------- 投机预取 ----------
// 只预取便宜只读且高概率用得上的：记忆检索式、附件第一步、
// 路径列目录。贵动作（env_check 全量探测/爆破/反编译）只
// 标注排队，绝不投机预跑烧资源。
export function speculativePrefetch(task, attachments = []) {
  const t = String(task || '');
  const atts = attachments.length ? attachments : attachmentsFromTask(t);
  const actions = [];
  for (const q of planMemoryWarmup(t))
    actions.push({ tool: 'memory_search', arg: q, confidence: 0.8, cost: 1,
      readOnly: true, why: '记忆预热：与首路并行检索，门控后注入' });
  for (const a of atts) {
    const plan = planAttachment(a.name || a.path || a, a.size || 0);
    actions.push({ tool: plan.firstTool, arg: a.path || a.name,
      confidence: plan.kind === 'unknown' ? 0.6 : 0.9,
      cost: plan.firstTool === 'extract_archive' ? 2 : 1,
      readOnly: plan.firstTool !== 'extract_archive',
      why: `附件 ${plan.name} 预检第一步（${plan.kind}）` });
  }
  if (/[a-zA-Z]:\\|\/[\w.-]+\//.test(t) && !atts.length)
    actions.push({ tool: 'list_dir', arg: '', confidence: 0.5, cost: 1,
      readOnly: true, why: '任务带路径，先列目录拿事实' });
  if (/elf|exe|pcap|固件|二进制|逆向|pwn/i.test(t))
    actions.push({ tool: 'env_check', arg: '', confidence: 0.7, cost: 3,
      readOnly: true, queued: true, why: '重工具探测较贵：排队等分诊确认，不投机预跑' });
  return actions.sort((a, b) =>
    (b.confidence / b.cost) - (a.confidence / a.cost));
}

// ---------- 假设锦标赛 ----------
// 旧排序：成本→证据→id。锦标赛：贪心逐轮选，分数 =
// 证据权重 + 支撑事实数 - 成本惩罚 - 与已选假设相似度
// 惩罚（多样性：近重复方向不连着占路）。每轮胜者入选后
// 其余按新惩罚重排，等于多轮淘汰赛。
export function hypothesisScore(it, facts) {
  const ev = evidenceLevel(facts, it.refs);
  const support = (it.refs || []).filter(r => r !== 0).length;
  return ev * 3 + Math.min(support, 3) - (intentCost(it.text) - 1) * 2;
}
export function rankHypotheses(intents, facts, similarityFn = null) {
  const pool = intents.filter(i => !i.eliminated && !i.done);
  const picked = [];
  const sim = similarityFn || (() => 0);
  while (pool.length) {
    let best = null, bestScore = -Infinity;
    for (const it of pool) {
      let s = hypothesisScore(it, facts);
      for (const p of picked) s -= sim(it.text, p.text) * 4;
      s -= it.id * 0.001; // 同分先来先验，稳定
      if (s > bestScore) { bestScore = s; best = it; }
    }
    picked.push(best);
    pool.splice(pool.indexOf(best), 1);
  }
  return picked;
}

// ---------- 事实图 ----------
// 把 fact-intent 黑板看成图：枢纽事实（被多意图引用）、
// 孤儿事实（无引用无证据）、无支撑意图、目标支撑链。
// 给 reason/汇总一眼看结构，不用逐行扫全板。
export function factGraph(facts, intents, refuted = new Set(), corrected = new Map()) {
  const refCount = new Map();
  for (const it of intents) {
    if (it.eliminated || it.done) continue;
    for (const r of it.refs || []) refCount.set(r, (refCount.get(r) || 0) + 1);
  }
  const hubs = [...refCount.entries()]
    .filter(([id, n]) => id !== 0 && n >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([id, n]) => ({ id, refs: n }));
  const orphans = facts
    .filter(f => f.id !== 0 && !refCount.has(f.id) && !f.evidence
      && !refuted.has(f.id) && !corrected.has(f.id))
    .map(f => f.id);
  const unsupported = intents
    .filter(i => !i.eliminated && !i.done
      && !(i.refs || []).some(r => r !== 0 && !refuted.has(r) && !corrected.has(r)))
    .map(i => i.id);
  const evidenced = facts.filter(f => f.id !== 0 && f.evidence
    && !refuted.has(f.id)).length;
  return {
    factCount: facts.length - 1, intentCount: intents.filter(i => !i.eliminated && !i.done).length,
    hubs, orphans, unsupported, evidenced,
    summary: `事实图：${facts.length - 1} 事实（带证据 ${evidenced}）/ `
      + `${intents.filter(i => !i.eliminated && !i.done).length} 存活意图`
      + (hubs.length ? `；枢纽 ${hubs.map(h => `F${h.id}×${h.refs}`).join(' ')}` : '')
      + (orphans.length ? `；孤儿无证据 F${orphans.join(',F')}` : '')
      + (unsupported.length ? `；无支撑意图 I${unsupported.join(',I')}` : ''),
  };
}

// ---------- 验证合议 ----------
// 三查之外加独立票：形态/来源/复现/证据强度/多源一致，
// 加权合议。任一硬否决（诱饵形态/零证据）直接不过；
// 其余看加权分，临界区要求补一条独立复现意图而非硬拒。
export function verificationCouncil(goalText, supportFacts, task) {
  const triple = verifyGoalTriple(goalText, supportFacts, task);
  const sources = new Set(supportFacts.map(f => f.source));
  const evidenced = supportFacts.filter(f => f.evidence);
  const votes = [
    { name: '形态', pass: triple.form, weight: 2 },
    { name: '来源', pass: triple.source, weight: 2 },
    { name: '复现', pass: triple.reproduce, weight: 2 },
    { name: '证据强度', pass: evidenced.length >= 1
        && evidenced.some(f => /工具|grep|curl|http|返回|校验|correct|复现|输出|命中|状态码|脚本|运行|实测|strings|file\b|0x/i.test(f.evidence)),
      weight: 2 },
    { name: '多源一致', pass: sources.size >= 2, weight: 1 },
  ];
  const total = votes.reduce((n, v) => n + v.weight, 0);
  const got = votes.filter(v => v.pass).reduce((n, v) => n + v.weight, 0);
  const hardVeto = !triple.form || evidenced.length === 0;
  const verdict = hardVeto ? 'reject'
    : got >= total - 1 ? 'accept'
    : got >= total - 3 ? 'recheck' : 'reject';
  return {
    verdict, score: got, total, votes,
    missing: votes.filter(v => !v.pass).map(v => v.name),
    reason: hardVeto ? '硬否决：形态诱饵或零证据'
      : verdict === 'accept' ? `合议通过 ${got}/${total}`
      : verdict === 'recheck' ? `临界 ${got}/${total}，补独立复现再判`
      : `合议未过 ${got}/${total}`,
  };
}
