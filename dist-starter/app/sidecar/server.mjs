// 忆链 MemChain sidecar：本地服务层
// - SQLite 落盘（node:sqlite 内置，无第三方依赖）：会话/消息/记忆节点/账号/提供商/插件
// - 模型代理：OpenAI 兼容 chat completions（流式 SSE 转发）+ 拉取模型列表（解决 CORS）
// - 记忆引擎：TAG+RAG(BM25 关键词)+SLC 分层，本地提炼落库
// - 多智能体：主+副1+副2 商讨/共同推理/分方向并行编排
// - 邮箱验证码：原生 SMTP 客户端（环境变量 MEMCHAIN_SMTP_*），无依赖
// 密钥纪律：API key 不进数据库明文，只存尾号引用；真实密钥存 data/credentials.json（0600）
// 或环境变量 MEMCHAIN_KEY_<PROVIDER_ID 大写>。SMTP 授权码只走环境变量。
import { createServer} from 'node:http';
import { readFile, writeFile, mkdir, chmod, readdir, stat, rename, copyFile, rm} from 'node:fs/promises';
import { existsSync} from 'node:fs';
import { fileURLToPath} from 'node:url';
import { dirname, join, resolve, relative, isAbsolute} from 'node:path';
import { createHash, randomInt, randomBytes, scryptSync, timingSafeEqual} from 'node:crypto';
import { DatabaseSync} from 'node:sqlite';
import tls from 'node:tls';
import { homedir} from 'node:os';
import { spawn} from 'node:child_process';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', 'frontend');
const dataDir = process.env.MEMCHAIN_DATA_DIR || join(here, '..', 'data');
const port = +(process.env.MEMCHAIN_PORT || 17890);
const VERSION = '0.3.1';
const workspaceRoot = resolve(process.env.MEMCHAIN_WORKSPACE || join(here, '..', 'workspace'));
const DEFAULT_GITHUB_REPO = 'zhangxuelin-91/memchain';
const updateUrl = process.env.MEMCHAIN_UPDATE_URL
  || 'https://raw.githubusercontent.com/'+(process.env.MEMCHAIN_GITHUB_REPO || DEFAULT_GITHUB_REPO)+'/main/update/manifest.json';
await mkdir(workspaceRoot, { recursive: true});
await mkdir(dataDir, { recursive: true});

// ---------- SQLite ----------
const db = new DatabaseSync(join(dataDir, 'memchain.db'));
db.exec(`
CREATE TABLE IF NOT EXISTS accounts(email TEXT PRIMARY KEY, pass_hash TEXT, salt TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, title TEXT, parent TEXT, pinned INTEGER DEFAULT 0,
archived INTEGER DEFAULT 0, goal TEXT DEFAULT '', work_path TEXT DEFAULT '', created INTEGER, updated INTEGER);
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT,
text TEXT, meta TEXT DEFAULT '', created INTEGER);
CREATE TABLE IF NOT EXISTS nodes(id TEXT PRIMARY KEY, session_id TEXT, title TEXT, body TEXT, kind TEXT,
tags TEXT DEFAULT '[]', sem_keys TEXT DEFAULT '[]', score INTEGER DEFAULT 0, layer TEXT DEFAULT 'L1',
parent TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS providers(id TEXT PRIMARY KEY, name TEXT, base_url TEXT, models TEXT DEFAULT '[]',
key_tail TEXT DEFAULT '', custom INTEGER DEFAULT 0, updated INTEGER);
CREATE TABLE IF NOT EXISTS plugins(name TEXT PRIMARY KEY, version TEXT DEFAULT '', manifest TEXT DEFAULT '{}',
enabled INTEGER DEFAULT 1, installed_at INTEGER);
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
CREATE INDEX IF NOT EXISTS idx_msg_sess ON messages(session_id, id);
CREATE INDEX IF NOT EXISTS idx_node_sess ON nodes(session_id, created);
`);
const kvGet = k => db.prepare('SELECT v FROM kv WHERE k=?').get(k)?.v;
const kvSet = (k, v) => db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v);

// ---------- 凭据文件（真实密钥，不进 DB） ----------
const credPath = join(dataDir, 'credentials.json');
async function loadCreds() {
try { return JSON.parse(await readFile(credPath, 'utf8'));} catch { return {};}
}
async function saveCred(id, key) {
const c = await loadCreds(); c[id] = key;
await writeFile(credPath, JSON.stringify(c), { mode: 0o600});
try { await chmod(credPath, 0o600);} catch {}
}
async function providerKey(id) {
const env = process.env['MEMCHAIN_KEY_' + id.toUpperCase().replace(/[^A-Z0-9]/g, '_')];
if (env) return env;
return (await loadCreds())[id] || '';
}

// 内置目录提供商默认 API 地址（OpenAI 兼容）
const CATALOG_BASE = {
deepseek: 'https://api.deepseek.com/v1', openai: 'https://api.openai.com/v1',
moonshot: 'https://api.moonshot.cn/v1', kimi: 'https://api.moonshot.cn/v1',
zhipu: 'https://open.bigmodel.cn/api/paas/v4', glm: 'https://open.bigmodel.cn/api/paas/v4',
qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
anthropic: 'https://api.anthropic.com/v1', ollama: 'http://127.0.0.1:11434/v1',
siliconflow: 'https://api.siliconflow.cn/v1', openrouter: 'https://openrouter.ai/api/v1',
groq: 'https://api.groq.com/openai/v1', xai: 'https://api.x.ai/v1',
google: 'https://generativelanguage.googleapis.com/v1beta/openai',
gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
};
function baseUrlOf(p) {
let u = (p.base_url || p.baseUrl || '').trim().replace(/\/+$/, '');
if (!u) u = CATALOG_BASE[(p.id || '').toLowerCase()] || '';
return u;
}

// ---------- 工具 ----------
const sha = t => createHash('sha256').update(t).digest('hex');
const uid = () => 's-' + Date.now().toString(36) + randomBytes(3).toString('hex');
function json(res, code, obj) {
res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
res.end(JSON.stringify(obj));
}
async function bodyJson(req) {
let b = ''; for await (const c of req) { b += c; if (b.length > 3e7) throw new Error('body too large');}
return b? JSON.parse(b): {};
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------- 邮箱验证码（原生 SMTP，无 nodemailer 依赖） ----------
const codes = new Map();
function smtpSend({ host, port: p, user, pass, from, to, subject, text}) {
return new Promise((resolve, reject) => {
const sock = tls.connect(p || 465, host, { servername: host}, () => {});
let buf = '', step = 0;
const cmds = [
`EHLO memchain.local`,
'AUTH LOGIN',
Buffer.from(user).toString('base64'),
Buffer.from(pass).toString('base64'),
`MAIL FROM:<${from || user}>`,
`RCPT TO:<${to}>`,
'DATA',
`From: 忆链 MemChain <${from || user}>\r\nTo: <${to}>\r\nSubject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n.`,
'QUIT',
];
const timer = setTimeout(() => { sock.destroy(); reject(new Error('smtp timeout'));}, 20000);
sock.on('data', d => {
buf += d.toString();
if (!/\r\n$/.test(buf)) return;
const lines = buf.trim().split('\r\n'); buf = '';
const last = lines[lines.length - 1];
const code = parseInt(last.slice(0, 3), 10);
if (code >= 400) { clearTimeout(timer); sock.destroy(); return reject(new Error('smtp ' + last));}
if (step < cmds.length) sock.write(cmds[step++] + '\r\n');
else { clearTimeout(timer); sock.end(); resolve({ ok: true});}
});
sock.on('error', e => { clearTimeout(timer); reject(e);});
});
}
let mailCfgCache = null; // {host,port,user,pass,from} | null，启动时与保存配置时刷新
async function loadMailCfg() {
const e = process.env;
if (e.MEMCHAIN_SMTP_HOST && e.MEMCHAIN_SMTP_USER && e.MEMCHAIN_SMTP_PASS)
  mailCfgCache = { host: e.MEMCHAIN_SMTP_HOST, port: +(e.MEMCHAIN_SMTP_PORT || 465),
    user: e.MEMCHAIN_SMTP_USER, pass: e.MEMCHAIN_SMTP_PASS, from: e.MEMCHAIN_MAIL_FROM || e.MEMCHAIN_SMTP_USER };
else {
  try { const m = JSON.parse((await loadCreds())['__mail'] || 'null');
    mailCfgCache = (m && m.host && m.user && m.pass) ? m : null;
  } catch { mailCfgCache = null; }
}
return mailCfgCache;
}
const mailConfigured = () => !!mailCfgCache;
async function sendMailRaw(to, subject, text) {
const cfg = mailCfgCache || await loadMailCfg();
if (!cfg)
return { ok: false, reason: 'mail_not_configured',
  hint: '发信通道未配置：到设置 → 账号 → 发信通道，填发信邮箱和 SMTP 授权码保存（QQ 邮箱在设置 → 账号与安全 → POP3/SMTP 里开启并生成授权码）' };
await smtpSend({ ...cfg, to, subject, text });
return { ok: true };
}
async function sendMail(to, code) {
return sendMailRaw(to, '忆链 MemChain 注册验证码',
  `你的验证码是 ${code}，5 分钟内有效。如非本人操作请忽略。`);
}
function verifyCode(email, code) {
const rec = codes.get((email || '').toLowerCase());
if (!rec) return false;
rec.tries++;
const ok = rec.exp > Date.now() && rec.tries <= 5 && rec.hash === sha(String(code || ''));
if (ok) codes.delete(email.toLowerCase());
return ok;
}

// ---------- 账号 ----------
function hashPass(pass, salt) { return scryptSync(pass, salt, 32).toString('hex');}
const tokens = new Map(); // tokenHash -> email（进程内；重启需重新登录，本地应用可接受）

// ---------- 记忆引擎：TAG+RAG(BM25)+SLC ----------
const STOP = new Set('的了是在和与或就都也把被让给对从到为以于而之其这那我你他她它们个们吗呢吧啊呀哦嗯'.split(''));
function tokenize(t) {
const out = [];
for (const m of String(t).toLowerCase().matchAll(/[a-z0-9_]+|[\u4e00-\u9fff]/g)) {
if (!STOP.has(m[0])) out.push(m[0]);
}
// 中文二元组，提高召回
const zh = String(t).replace(/[^\u4e00-\u9fff]/g, '');
for (let i = 0; i + 1 < zh.length; i++) out.push(zh.slice(i, i + 2));
return out;
}
function extractNodes(sessionId) {
const msgs = db.prepare('SELECT role,text,created FROM messages WHERE session_id=? ORDER BY id').all(sessionId);
const existing = new Set(db.prepare('SELECT body FROM nodes WHERE session_id=?').all(sessionId).map(r => r.body));
const made = [];
let parent = db.prepare('SELECT id FROM nodes WHERE session_id=? ORDER BY created DESC LIMIT 1').get(sessionId)?.id || null;
msgs.forEach((m, idx) => {
const text = (m.text || '').trim();
if (text.length < 8 || existing.has(text)) return;
// 关键句打分：长度、数字/专名、决策词
let score = 20 + Math.min(25, text.length / 5);
if (/\d/.test(text)) score += 10;
if (/决定|目标|重要|记住|方案|结论|问题|修复|完成|TODO|计划/.test(text)) score += 30;
if (m.role === 'user') score += 10;
score = Math.round(Math.min(100, score));
const toks = tokenize(text);
const freq = {};
toks.forEach(t => { if (t.length > 1) freq[t] = (freq[t] || 0) + 1;});
const keys = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 5).map(x => x[0]);
const tags = [...new Set(keys.slice(0, 3))];
const fromEnd = msgs.length - idx;
const layer = fromEnd <= 4? 'L1': fromEnd <= 12? 'L2': 'L3'; // SLC 分层
const node = {
id: uid(), session_id: sessionId, title: text.slice(0, 24), body: text,
kind: score >= 55? 'TAG 关键点': 'RAG 语义点',
tags: JSON.stringify(tags), sem_keys: JSON.stringify(keys),
score, layer, parent, created: m.created || Date.now(),
};
db.prepare(`INSERT INTO nodes(id,session_id,title,body,kind,tags,sem_keys,score,layer,parent,created)
VALUES(@id,@session_id,@title,@body,@kind,@tags,@sem_keys,@score,@layer,@parent,@created)`).run(node);
parent = node.id; made.push(node);
});
return made;
}
// 本地哈希向量 embedding（字符 n-gram → 256 维，余弦相似）；无外部模型也可语义召回，
// 配置 embedding 提供商后走真向量（见下方 embedRemote），未配置/失败降级本地。
function embedLocal(text, dim = 256) {
  const v = new Float64Array(dim);
  const t = String(text).toLowerCase().replace(/\s+/g, '');
  const grams = [];
  for (let n = 2; n <= 3; n++) for (let i = 0; i + n <= t.length; i++) grams.push(t.slice(i, i + n));
  for (const g of grams) {
    let h = 2166136261;
    for (let i = 0; i < g.length; i++) { h ^= g.charCodeAt(i); h = Math.imul(h, 16777619); }
    v[(h >>> 0) % dim] += ((h >>> 8) & 1) ? 1 : -1;
  }
  let norm = 0; for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  return Array.from(v, x => x / norm);
}
function cosine(a, b) { let s = 0; for (let i = 0; i < Math.min(a.length, b.length); i++) s += a[i] * b[i]; return s; }

// ---------- 查询理解：同义词扩展 + 问句套话剥离 + 值约束抽取 ----------
// 通用同义说法词表：查询出现任一成员时扩展同组其余成员（权重低于原词），
// 让「经费额度」能命中写「预算」的记忆、「主理人」能命中「负责人」。
const SYN_GROUPS = [
  ['预算', '经费', '经费额度', '费用', '额度', '开销'],
  ['截止日期', '完成期限', '期限', '截止时间', '到期日', '截止'],
  ['负责人', '主理人', '牵头人', '负责'],
  ['会议地点', '开会场所', '会议场所', '开会地点'],
  ['地点', '地址', '位置', '场所'],
  ['目标人数', '招募规模', '人数', '规模', '名额'],
  ['核心技术', '关键技术', '技术路线', '关键技术路线', '核心方案'],
  ['风险等级', '风险评级', '风险级别'],
  ['验收标准', '交付门槛', '验收门槛', '交付标准', '验收'],
  ['合作单位', '协作机构', '合作机构', '协作单位', '合作方'],
  ['里程碑', '阶段节点', '关键节点', '时间节点'],
  ['价格', '价钱', '售价', '多少钱'],
  ['时间', '日期', '时候'],
  ['名字', '名称', '叫法'],
  ['电话', '手机号', '联系方式', '号码'],
  ['邮箱', '邮件地址', '电子邮箱'],
  ['密码', '口令'],
  ['账号', '账户'],
  ['文件', '文档'],
  ['图片', '照片'],
  ['视频', '录像'],
  ['歌曲', '音乐'],
  ['课程', '科目'],
  ['考试', '测验'],
  ['目标', '目的'],
  ['原因', '理由'],
  ['方法', '办法', '方式'],
  ['结果', '成果', '成效'],
  ['优点', '优势'],
  ['缺点', '劣势'],
  ['开始', '启动'],
  ['结束', '完成'],
  ['重要', '关键', '核心'],
  ['喜欢', '偏好', '爱好'],
  ['生日', '出生日期'],
  ['决定', '定下来', '确定'],
];
// 问句套话：不携带检索内容，剥离后避免「之前/那个/叫什么」等词给无关节点加分
const QUERY_BOILERPLATE = [
  '之前定的', '定下来了吗', '定下来', '还记得', '记得吗', '叫什么', '是什么',
  '有哪些', '请问', '帮我查一下', '帮我查', '查一下', '找一下', '搜一下',
  '之前', '那个', '这个', '定的', '开头', '打头', '结尾', '什么时候',
  '为什么', '怎么', '哪里', '多少', '谁', '吗', '呢',
];
// 指示词+泛称名词（那个项目/这个东西）是回指不是内容，整体剥离
const DEMONSTRATIVE_GENERIC = /(那个|这个|哪一个|哪种)(项目|东西|事情|事|人|地方|文件|方案|计划|活动|课程|会议)/g;

function parseQuery(q) {
  const raw = String(q || '');
  // 值约束：「是X开头/以X开头」「是X结尾」「包含X」——用户明说的约束，强信号
  const cons = {};
  const pre = raw.match(/(?:以|是|为|叫|名为|叫做|：|:|「|“)([^\s，。；、！？?]{1,16}?)开头/)
    || raw.match(/([^\s，。；、！？?]{2,16}?)打头/);
  if (pre) cons.prefix = pre[1].replace(/^(之前定的|定的|那个|这个)/, '');
  const suf = raw.match(/(?:以|是|为|叫|名为|叫做|：|:|「|“)([^\s，。；、！？?]{1,16}?)结尾/);
  if (suf) cons.suffix = suf[1];
  const con = raw.match(/包含「?([^，。；、！？?」]{1,12})」?/);
  if (con) cons.contains = con[1];
  // 套话剥离（长词优先）
  let clean = raw.replace(DEMONSTRATIVE_GENERIC, ' ');
  for (const w of QUERY_BOILERPLATE) clean = clean.split(w).join(' ');
  clean = clean.replace(/\s+/g, ' ').trim();
  // 加权词项：原词 1.0，同义词扩展 0.55
  const weighted = new Map();
  const addToks = (text, w) => {
    for (const t of tokenize(text)) if ((weighted.get(t) || 0) < w) weighted.set(t, w);
  };
  addToks(clean, 1);
  const phrases = new Set(); // 查询涉及的属性/概念说法（含同义成员），供结构加权
  for (const group of SYN_GROUPS) {
    if (!group.some(m => clean.includes(m) || raw.includes(m))) continue;
    for (const m of group) { phrases.add(m); if (!clean.includes(m)) addToks(m, 0.55); }
  }
  // 内容块：按虚词/标点切分，供精确子串加权
  const chunks = [...new Set(clean.split(/[的了是为和与或在有把被让给对从到，。；、！？?\s]+/)
    .filter(c => c.length >= 2))];
  return { raw, clean, weighted, phrases, chunks, cons };
}

// ---------- 真 embedding 接口（OpenAI 兼容 /embeddings） ----------
// 配置：环境变量 MEMCHAIN_EMBEDDING_PROVIDER + MEMCHAIN_EMBEDDING_MODEL
// （或 kv 的 embedding-provider / embedding-model）；提供商须先在设置→模型里添加，
// 密钥走既有凭据文件/环境变量。未配置、未加提供商、无密钥、接口报错时一律
// 降级本地哈希向量并在结果 vecSrc/embedHint 里如实标注，绝不假装已通。
const embedStatus = { mode: 'local', provider: '', model: '', lastError: '', updatedAt: 0, pending: false };
let embedCooldownUntil = 0;
const remoteDocVec = new Map();   // provider/model/nodeId -> {sig, vec}
const remoteQueryVec = new Map(); // provider/model/query -> vec
function embeddingConfig() {
  const provider = process.env.MEMCHAIN_EMBEDDING_PROVIDER || kvGet('embedding-provider') || '';
  const model = process.env.MEMCHAIN_EMBEDDING_MODEL || kvGet('embedding-model') || '';
  return provider && model ? { provider, model } : null;
}
async function embedRemote(texts) {
  const cfg = embeddingConfig();
  if (!cfg) throw new Error('未配置 embedding 提供商（MEMCHAIN_EMBEDDING_PROVIDER/MODEL），使用本地哈希向量');
  const p = db.prepare('SELECT * FROM providers WHERE id=?').get(cfg.provider);
  if (!p) throw new Error(`embedding 提供商 ${cfg.provider} 未配置：先到设置 → 模型添加，已降级本地哈希向量`);
  const base = baseUrlOf(p);
  if (!base) throw new Error(`embedding 提供商 ${cfg.provider} 没有 API 地址，已降级本地哈希向量`);
  const key = await providerKey(cfg.provider);
  if (!key && !/127\.0\.0\.1|localhost/.test(base))
    throw new Error(`embedding 提供商 ${cfg.provider} 没有可用密钥：在设置 → 模型重新保存一次密钥，已降级本地哈希向量`);
  let r;
  try {
    r = await fetch(base + '/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: 'Bearer ' + key } : {}) },
      body: JSON.stringify({ model: cfg.model, input: texts }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new Error(`embedding 接口连接失败：${e.message}，已降级本地哈希向量`);
  }
  const text = await r.text();
  if (!r.ok) throw new Error(`embedding 接口 ${r.status}：${text.slice(0, 200)}，已降级本地哈希向量`);
  let d; try { d = JSON.parse(text); } catch { throw new Error('embedding 接口返回不是 JSON，已降级本地哈希向量'); }
  const rows = (d.data || []).slice().sort((a, b) => (a.index || 0) - (b.index || 0));
  if (rows.length !== texts.length || rows.some(x => !Array.isArray(x.embedding)))
    throw new Error('embedding 接口返回向量数量不对，已降级本地哈希向量');
  return rows.map(x => {
    let norm = 0; for (const v of x.embedding) norm += v * v;
    norm = Math.sqrt(norm) || 1;
    return x.embedding.map(v => v / norm);
  });
}
// 填充查询+节点真向量缓存；失败记录平实原因并冷却 60s，避免每查都打坏接口
async function fillRemoteEmbeddings(q, nodes) {
  const cfg = embeddingConfig();
  if (!cfg || embedStatus.pending || Date.now() < embedCooldownUntil) return false;
  embedStatus.pending = true;
  embedStatus.provider = cfg.provider; embedStatus.model = cfg.model;
  try {
    const tag = cfg.provider + '/' + cfg.model + '/';
    const jobs = []; // {key, text, sig}
    if (!remoteQueryVec.has(tag + q)) jobs.push({ key: tag + q, text: q, query: true });
    for (const n of nodes) {
      const sig = sha(n.title + '\n' + n.body);
      const hit = remoteDocVec.get(tag + n.id);
      if (!hit || hit.sig !== sig) jobs.push({ key: tag + n.id, text: (n.title + ' ' + n.body).slice(0, 2000), sig });
    }
    for (let i = 0; i < jobs.length; i += 64) {
      const batch = jobs.slice(i, i + 64);
      const vecs = await embedRemote(batch.map(j => j.text));
      batch.forEach((j, k) => {
        if (j.query) { remoteQueryVec.set(j.key, vecs[k]); if (remoteQueryVec.size > 500) remoteQueryVec.clear(); }
        else remoteDocVec.set(j.key, { sig: j.sig, vec: vecs[k] });
      });
    }
    if (remoteDocVec.size > 8000) remoteDocVec.clear();
    embedStatus.mode = 'remote'; embedStatus.lastError = ''; embedStatus.updatedAt = Date.now();
    return true;
  } catch (e) {
    embedStatus.mode = 'local'; embedStatus.lastError = e.message;
    embedCooldownUntil = Date.now() + 60000;
    return false;
  } finally { embedStatus.pending = false; }
}

// SLC 预取缓存：命中节点沿因果链预取相邻节点，下一次查询直接命中
const slcPrefetch = new Map(); // nodeId -> node
const slcStats = { queries: 0, prefetchHitQueries: 0, layerHits: { L1: 0, L2: 0, L3: 0 } };
// 文档索引缓存：分词/字段权重/属性-值对/本地向量按内容签名缓存，避免每查全量重算
const docCache = new Map(); // nodeId -> {sig, tf, len, tfLegacy, lenLegacy, pairs, vecLocal}
function docEntry(n) {
  const sig = sha(n.title + '\n' + n.body + '\n' + n.tags + '\n' + n.sem_keys);
  let e = docCache.get(n.id);
  if (e && e.sig === sig) return e;
  // 旧版字段拼法（bm25 基线模式保持原样对照）
  const legacyToks = tokenize(n.title + ' ' + n.body + ' ' + n.tags + ' ' + n.sem_keys);
  const tfLegacy = {}; legacyToks.forEach(t => tfLegacy[t] = (tfLegacy[t] || 0) + 1);
  // 混合模式字段权重：正文 1.0，人工标签/语义键 2.0，标题非正文前缀时 1.5（前缀不重复计）
  const tf = {}; let len = 0;
  const addField = (text, w) => {
    for (const t of tokenize(text)) { tf[t] = (tf[t] || 0) + w; len += w; }
  };
  addField(n.body, 1);
  let tagText = '';
  try { tagText = [...JSON.parse(n.tags || '[]'), ...JSON.parse(n.sem_keys || '[]')].join(' '); } catch {}
  if (tagText) addField(tagText, 2);
  if (n.title && !n.body.startsWith(n.title)) addField(n.title, 1.5);
  // 属性-值结构：「X的预算是三千五百元」「负责人：陈晓峰」→ {attr, value}
  const pairs = [];
  for (const m of String(n.body).matchAll(/([\u4e00-\u9fffA-Za-z0-9]{2,14}?)是([^\s，。；、！？]{1,24})/g))
    pairs.push({ attr: m[1].split('的').pop(), value: m[2] });
  for (const m of String(n.body).matchAll(/([\u4e00-\u9fff]{2,10})[：:]([^\s，。；、！？]{1,24})/g))
    pairs.push({ attr: m[1].split('的').pop(), value: m[2] });
  e = { sig, tf, len: len || 1, tfLegacy, lenLegacy: legacyToks.length || 1, pairs,
        vecLocal: embedLocal(n.title + n.body) };
  docCache.set(n.id, e);
  if (docCache.size > 8000) docCache.clear();
  return e;
}

function searchMemory(q, limit = 8, sessionIds = null, mode = 'hybrid') {
const all = db.prepare('SELECT * FROM nodes ORDER BY created DESC LIMIT 4000').all();
const nodes = sessionIds ? all.filter(n => sessionIds.has(n.session_id)) : all;
if (!nodes.length || !q) return [];
const N = nodes.length;
const entries = nodes.map(n => ({ n, e: docEntry(n) }));
const k1 = 1.5, b = 0.75;
const idfOf = (df, t) => Math.log(1 + (N - (df[t] || 0) + 0.5) / ((df[t] || 0) + 0.5));
slcStats.queries++;
let scored;
if (mode === 'bm25') {
  // 纯 BM25 基线：保持旧版分词与打分（含 TAG/预取乘子），作对照不掺新逻辑
  const qToks = tokenize(q);
  const df = {};
  for (const { e } of entries) Object.keys(e.tfLegacy).forEach(t => df[t] = (df[t] || 0) + 1);
  const avgLen = entries.reduce((a, x) => a + x.e.lenLegacy, 0) / N;
  scored = entries.map(({ n, e }) => {
    let s = 0;
    for (const t of qToks) {
      const f = e.tfLegacy[t]; if (!f) continue;
      s += idfOf(df, t) * (f * (k1 + 1)) / (f + k1 * (1 - b + b * e.lenLegacy / avgLen));
    }
    let rank = s;
    if (String(n.kind).startsWith('TAG')) rank *= 1.3;
    if (slcPrefetch.has(n.id) && rank > 0) rank *= 1.15;
    return { ...n, rank: +rank.toFixed(3), bm25: +s.toFixed(3), vec: 0, vecSrc: 'bm25' };
  });
} else {
  const pq = parseQuery(q);
  const df = {};
  for (const { e } of entries) Object.keys(e.tf).forEach(t => df[t] = (df[t] || 0) + 1);
  const avgLen = entries.reduce((a, x) => a + x.e.len, 0) / N;
  // 精确子串的稀有度：内容块在多少节点里逐字出现
  const chunkIdf = pq.chunks.map(c => {
    let c_df = 0;
    for (const { n } of entries) if (n.body.includes(c) || n.title.includes(c)) c_df++;
    return c_df ? Math.log(1 + N / (1 + c_df)) : 0;
  });
  // 真向量：配置了提供商就后台填充缓存，本次先用已缓存的真向量，没有则本地哈希
  const cfg = embeddingConfig();
  if (cfg) fillRemoteEmbeddings(q, nodes); // 不阻塞本次查询；searchMemoryAsync 可等它
  const tag = cfg ? cfg.provider + '/' + cfg.model + '/' : '';
  const qVecRemote = cfg ? remoteQueryVec.get(tag + q) : null;
  const qVecLocal = embedLocal(pq.clean || q);
  const { prefix, suffix, contains } = pq.cons;
  scored = entries.map(({ n, e }) => {
    let s = 0;
    for (const [t, w] of pq.weighted) {
      const f = e.tf[t]; if (!f) continue;
      s += w * idfOf(df, t) * (f * (k1 + 1)) / (f + k1 * (1 - b + b * e.len / avgLen));
    }
    // 精确子串加权：查询内容块逐字出现在节点里，越稀有越值钱
    let exact = 0;
    pq.chunks.forEach((c, i) => {
      if (chunkIdf[i] && (n.body.includes(c) || n.title.includes(c)))
        exact += chunkIdf[i] * Math.min(c.length, 6) * 0.3;
    });
    exact = Math.min(exact, 6);
    // 值约束加权/惩罚：「X开头」须落在值的位置（是X/为X/属性值以X起），不含 X 的节点降权
    let consBoost = 0, penalty = 1;
    if (prefix) {
      const atValue = e.pairs.some(p => p.value.startsWith(prefix))
        || n.body.includes('是' + prefix) || n.body.includes('为' + prefix)
        || n.body.includes('：' + prefix) || n.body.startsWith(prefix);
      if (atValue) consBoost += 4 + Math.min(prefix.length, 6);
      else if (n.body.includes(prefix) || n.title.includes(prefix)) consBoost += 2;
      else penalty *= 0.3;
    }
    if (suffix) {
      if (e.pairs.some(p => p.value.endsWith(suffix)) || n.body.includes(suffix)) consBoost += 4;
      else penalty *= 0.3;
    }
    if (contains) {
      if (n.body.includes(contains) || n.title.includes(contains)) consBoost += 3;
      else penalty *= 0.4;
    }
    // 实体-属性结构加权：查询问的属性（或其同义说法）与节点属性-值对对上，
    // 且值满足约束时联合加权——反查问法（给值找实体）靠这一条区分同属性干扰
    let joint = 0;
    for (const p of e.pairs) {
      const attrHit = [...pq.phrases].some(ph => p.attr === ph || p.attr.includes(ph) || ph.includes(p.attr));
      if (!attrHit) continue;
      if (prefix && p.value.startsWith(prefix)) joint = Math.max(joint, 8);
      else if (!prefix && !suffix) joint = Math.max(joint, 4);
      else if (suffix && p.value.endsWith(suffix)) joint = Math.max(joint, 8);
    }
    // 向量融合：真向量权重高，本地哈希向量只作弱语义补充（昨晚实测权重过高拖后腿）
    let vec = 0, vecSrc = 'local';
    const docRemote = cfg && qVecRemote ? remoteDocVec.get(tag + n.id) : null;
    if (qVecRemote && docRemote && docRemote.sig === sha(n.title + '\n' + n.body)) {
      vec = Math.max(0, cosine(qVecRemote, docRemote.vec)); vecSrc = 'remote';
    } else {
      vec = Math.max(0, cosine(qVecLocal, e.vecLocal));
    }
    let rank = (s + exact + consBoost + joint) * penalty + vec * (vecSrc === 'remote' ? 4 : 1.6);
    if (String(n.kind).startsWith('TAG')) rank *= 1.1; // TAG 因果链优先（温和，不压过相关性）
    if (slcPrefetch.has(n.id) && rank > 0) rank *= 1.05;
    return { ...n, rank: +rank.toFixed(3), bm25: +s.toFixed(3), vec: +vec.toFixed(3), vecSrc,
             ...(embedStatus.lastError ? { embedHint: embedStatus.lastError } : {}) };
  });
}
scored = scored.filter(x => x.rank > 0).sort((a, b2) => b2.rank - a.rank).slice(0, limit);
for (const h of scored) if (slcStats.layerHits[h.layer] != null) slcStats.layerHits[h.layer]++;
if (scored.some(h => slcPrefetch.has(h.id))) slcStats.prefetchHitQueries++;
// 沿因果指针预取：命中节点的父节点与子节点进预取缓存（只沿因果，不按时间）
const byId = new Map(nodes.map(n => [n.id, n]));
for (const h of scored) {
  if (h.parent && byId.has(h.parent)) slcPrefetch.set(h.parent, byId.get(h.parent));
  for (const n of nodes) if (n.parent === h.id) slcPrefetch.set(n.id, n);
}
if (slcPrefetch.size > 2000) slcPrefetch.clear();
return scored;
}
// 异步版：先等真向量填充（配置了 embedding 提供商时），再检索；
// 未配置/填充失败时与同步版一致走本地。HTTP 层接上 await 后首查即用真向量。
async function searchMemoryAsync(q, limit = 8, sessionIds = null, mode = 'hybrid') {
  if (mode !== 'bm25' && embeddingConfig()) {
    const all = db.prepare('SELECT * FROM nodes ORDER BY created DESC LIMIT 4000').all();
    const nodes = sessionIds ? all.filter(n => sessionIds.has(n.session_id)) : all;
    await fillRemoteEmbeddings(q, nodes);
  }
  return searchMemory(q, limit, sessionIds, mode);
}

// ---------- 模型调用 ----------
async function resolveProvider(providerId) {
const p = db.prepare('SELECT * FROM providers WHERE id=?').get(providerId);
if (!p) throw Object.assign(new Error(`提供商 ${providerId} 未配置：先到设置 → 模型添加`), { status: 400});
const base = baseUrlOf(p);
if (!base) throw Object.assign(new Error(`提供商 ${providerId} 没有 API 地址：自定义提供商需填写 API 地址`), { status: 400});
const key = await providerKey(providerId);
if (!key &&!/127\.0\.0\.1|localhost/.test(base))
throw Object.assign(new Error(`提供商 ${providerId} 没有可用密钥：在设置 → 模型重新保存一次密钥（密钥存本地凭据文件，不进数据库）`), { status: 400});
return { p, base, key};
}
async function chatComplete(providerId, model, messages, opts = {}) {
const { base, key} = await resolveProvider(providerId);
const r = await fetch(base + '/chat/completions', {
method: 'POST',
headers: { 'content-type': 'application/json',...(key? { authorization: 'Bearer ' + key}: {})},
body: JSON.stringify({ model, messages, stream: false,...(opts.temperature!= null? { temperature: opts.temperature}: {})}),
signal: AbortSignal.timeout(opts.timeout || 120000),
});
const text = await r.text();
if (!r.ok) throw Object.assign(new Error(`模型接口 ${r.status}：${text.slice(0, 300)}`), { status: 502});
const d = JSON.parse(text);
return { text: d.choices?.[0]?.message?.content || '', usage: d.usage || null, raw: d};
}
function parseSlot(s) { // "provider / model"
const i = String(s || '').indexOf(' / ');
return i < 0? null: { providerId: s.slice(0, i), model: s.slice(i + 3)};
}


// ---------- 记忆协同：父子孙 + 多对话共享组 ----------
function frontendState() { try { return JSON.parse(kvGet('frontend-state') || 'null');} catch { return null;} }
function sessionTitle(id) {
const st = frontendState();
return st?.sessions?.find(x => x.id === id)?.title ||
db.prepare('SELECT title FROM sessions WHERE id=?').get(id)?.title || id;
}
// 某对话可见记忆范围：自己 + 祖先链（父/祖父）+ 共享组成员
function memoryScopeOf(sessionId) {
if (!sessionId) return null;
const st = frontendState();
const sessions = st?.sessions || db.prepare('SELECT id,parent FROM sessions').all();
const byId = new Map(sessions.map(x => [x.id, x]));
if (!byId.has(sessionId)) return null;
const scope = new Set();
let cur = byId.get(sessionId), guard = 0;
while (cur && guard++ < 50) { scope.add(cur.id); cur = cur.parent? byId.get(cur.parent): null;}
for (const g of st?.shareGroups || [])
if ((g.members || []).includes(sessionId)) g.members.forEach(id => scope.add(id));
return scope;
}
// ---------- Skill 检测 / MCP ----------
async function scanSkillDir(dir, source) {
const out = [];
let entries; try { entries = await readdir(dir, { withFileTypes: true});} catch { return out;}
for (const e of entries) {
if (!e.isDirectory()) continue;
const skillFile = join(dir, e.name, 'SKILL.md');
let text; try { text = await readFile(skillFile, 'utf8');} catch { continue;}
const name = (text.match(/^name:\s*(.+)$/m)?.[1] || e.name).trim();
const desc = (text.match(/^description:\s*(.+)$/m)?.[1] ||
text.split('\n').find(l => l.trim() && !l.startsWith('#') && !l.startsWith('---')) || '').trim().slice(0, 140);
out.push({ name, desc, path: join(dir, e.name), source});
}
return out;
}
async function detectSkills(extraDirs = []) {
const dirs = [
[join(homedir(), '.Muse', 'skills'), '本机 ~/.muse/skills'],
[join(homedir(), 'workspace', 'custom-skills'), 'workspace/custom-skills'],
['/opt/muse/skills', '系统技能库'],
...extraDirs.map(d => [d, '指定目录']),
];
const seen = new Set(), skills = [], scanned = [];
for (const [dir, source] of dirs) {
const found = await scanSkillDir(dir, source);
scanned.push({ dir, source, found: found.length});
for (const sk of found) if (!seen.has(sk.path)) { seen.add(sk.path); skills.push(sk);}
}
return { skills, scanned};
}
function mcpTest({ command, args = [], env = {}}) {
return new Promise(resolve => {
if (!command) return resolve({ ok: false, hint: '先填启动命令'});
let child;
try { child = spawn(command, args, { env: {...process.env, ...env}, stdio: ['pipe', 'pipe', 'pipe']});}
catch (e) { return resolve({ ok: false, hint: '启动失败：' + e.message});}
let buf = '', err = '', done = false;
const finish = r => { if (!done) { done = true; try { child.kill();} catch {} resolve(r);}};
const timer = setTimeout(() => finish({ ok: false, hint: '8 秒无响应：检查命令和参数是否正确'}), 8000);
child.on('error', e => { clearTimeout(timer); finish({ ok: false, hint: '启动失败：' + e.message});});
child.stderr.on('data', d => { err += d;});
child.stdout.on('data', d => {
buf += d;
for (const line of buf.split('\n')) {
try {
const j = JSON.parse(line);
if (j.id === 1 && j.result) {
clearTimeout(timer);
const info = j.result.serverInfo || {};
finish({ ok: true, hint: `连接成功：${info.name || 'MCP 服务器'} ${info.version || ''}`.trim()});
}
} catch {}
}
});
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
protocolVersion: '2024-11-05', capabilities: {},
clientInfo: { name: 'memchain', version: VERSION}}}) + '\n');
});
}


// ---------- 热更新 + 本地文件/命令（权限档控制） ----------
const UPDATE_FILES = { 'frontend/index.html': join(root,'index.html'), 'sidecar/server.mjs': join(here,'server.mjs') };
function updateSourceUrl(){
  return updateUrl || kvGet('update-url') || '';
}
async function fetchUpdateManifest(){
  const src=updateSourceUrl();
  if(!src) return null;
  const r=await fetch(src,{signal:AbortSignal.timeout(15000),
    headers:{'cache-control':'no-cache'}});
  if(!r.ok) throw new Error('更新源返回 '+r.status);
  const m=await r.json();
  m._src=src;
  return m;
}
// manifest: {version, packageUrl, sha256, notes}（packageUrl 相对 manifest 解析，
// 指向代码包 JSON：{version, files:{path:{content,encoding,sha256}}}）
async function downloadUpdatePackage(m){
  if(m.files){ // 兼容旧格式
    const pkg={version:m.version,files:{}};
    for(const [rel,f] of Object.entries(m.files)){
      const r=await fetch(new URL(f.url,m._src),{signal:AbortSignal.timeout(30000)});
      if(!r.ok) throw new Error('下载 '+rel+' 失败 '+r.status);
      pkg.files[rel]={content:Buffer.from(await r.arrayBuffer()).toString('base64'),
        encoding:'base64',sha256:f.sha256};
    }
    return pkg;
  }
  if(!m.packageUrl) throw new Error('manifest 缺 packageUrl');
  const r=await fetch(new URL(m.packageUrl,m._src),{signal:AbortSignal.timeout(60000)});
  if(!r.ok) throw new Error('下载更新包失败 '+r.status);
  const buf=Buffer.from(await r.arrayBuffer());
  const digest=createHash('sha256').update(buf).digest('hex');
  if(m.sha256 && digest!==m.sha256)
    throw new Error('更新包校验失败（sha256 不一致），已拒绝更新');
  const pkg=JSON.parse(buf.toString('utf8'));
  pkg.version=pkg.version||m.version;
  return pkg;
}
const updateChannel=()=>kvGet('update-channel')||'stable';
let updateBusy=false;
async function autoUpdateTick(){
  if(updateBusy||!updateSourceUrl()) return;
  updateBusy=true;
  try{
    const m=await fetchUpdateManifest();
    if(!m||!m.version) return;
    kvSet('update-latest',JSON.stringify({version:m.version,notes:m.notes||'',at:Date.now()}));
    const cur=kvGet('app-version')||VERSION;
    if(cmpVer(m.version,cur)<=0) return;
    const pkg=await downloadUpdatePackage(m);
    const r=await applyUpdate(pkg);
    kvSet('update-event',JSON.stringify({type:'updated',version:r.version,
      notes:m.notes||'',at:Date.now()}));
    console.log('memchain auto-updated to',r.version);
    if(r.needRestart) restartSelf();
  }catch(e){
    kvSet('update-event',JSON.stringify({type:'error',hint:e.message,at:Date.now()}));
    console.log('memchain auto-update failed:',e.message);
  }finally{ updateBusy=false; }
}
function startUpdateLoop(){
  const tick=async()=>{ await autoUpdateTick();
    setTimeout(tick, updateChannel()==='debug'?10e3:30*60e3); };
  setTimeout(tick, 3000);
}
function cmpVer(a,b){const x=String(a).split('.').map(Number),y=String(b).split('.').map(Number);
  for(let i=0;i<3;i++){if((x[i]||0)!==(y[i]||0))return (x[i]||0)-(y[i]||0)}return 0}
async function applyUpdate(pkg){
  // pkg: {version, files:{path:{content(base64或utf8),encoding,sha256}}}
  const entries=Object.entries(pkg.files||{});
  if(!entries.length) throw Object.assign(new Error('更新包为空'),{status:400});
  const staged=[];
  for(const [rel,f] of entries){
    const dest=UPDATE_FILES[rel];
    if(!dest) throw Object.assign(new Error('更新包含不允许的文件：'+rel),{status:400});
    const buf=Buffer.from(f.content||'', f.encoding==='base64'?'base64':'utf8');
    const digest=createHash('sha256').update(buf).digest('hex');
    if(f.sha256 && digest!==f.sha256)
      throw Object.assign(new Error(rel+' 校验失败（sha256 不一致），已拒绝更新'),{status:400});
    staged.push({rel,dest,buf,digest});
  }
  // sidecar 语法预检，坏包不落地
  for(const st of staged) if(st.rel==='sidecar/server.mjs'){
    const tmp=join(dataDir,'.update-check.mjs'); await writeFile(tmp,st.buf);
    const chk=await new Promise(r=>{const c=spawn(process.execPath,['--check',tmp]);
      let e='';c.stderr.on('data',d=>e+=d);c.on('close',code=>r({code,e}))});
    await rm(tmp,{force:true});
    if(chk.code!==0) throw Object.assign(new Error('新版服务代码语法错误，已拒绝：'+chk.e.slice(0,200)),{status:400});
  }
  const backupDir=join(dataDir,'backup-'+Date.now());
  await mkdir(backupDir,{recursive:true});
  try{
    for(const st of staged){
      await mkdir(join(backupDir,dirname(st.rel)),{recursive:true});
      await copyFile(st.dest,join(backupDir,st.rel)).catch(()=>{});
      const tmp=st.dest+'.tmp-'+Date.now();
      await writeFile(tmp,st.buf); await rename(tmp,st.dest); // 原子替换
    }
  }catch(e){ // 回滚
    for(const st of staged) await copyFile(join(backupDir,st.rel),st.dest).catch(()=>{});
    throw Object.assign(new Error('更新失败已回滚旧版：'+e.message),{status:500});
  }
  kvSet('app-version', pkg.version||VERSION);
  kvSet('last-backup', backupDir);
  return {version:pkg.version||VERSION, files:staged.map(x=>x.rel), backupDir,
    needRestart: staged.some(x=>x.rel==='sidecar/server.mjs')};
}
function restartSelf(){
  // 延迟拉起新进程，等旧进程释放端口（Windows/Linux 通用）
  const target=fileURLToPath(import.meta.url);
  const wrapper="setTimeout(()=>{require('child_process').spawn(process.execPath,"
    +"[process.argv[1]],{detached:true,stdio:'ignore',env:process.env}).unref()},900)";
  const child=spawn(process.execPath,['-e',wrapper,target],
    {detached:true, stdio:'ignore', env:process.env, cwd:process.cwd()});
  child.unref();
  setTimeout(()=>process.exit(0),300);
}
const permMode=()=>kvGet('perm-mode')||'workspace';
// ---------- Rust 核心（memchain-core）接入 ----------
// 文件/执行/沙箱优先由 Rust 核心把关（符号链接逃逸拦截）；二进制不存在时 JS 降级，health.core 如实标注。
function coreBin() {
const exe = process.platform === 'win32' ? 'memchain-core.exe' : 'memchain-core';
const cands = [process.env.MEMCHAIN_CORE_BIN,
  join(here, '..', 'memchain-core', 'target', 'release', exe),
  join(here, '..', 'core', exe), join(here, exe)].filter(Boolean);
return cands.find(c => existsSync(c)) || null;
}
function callCore(reqObj) {
return new Promise((resolve2, reject) => {
const bin = coreBin(); if (!bin) return reject(new Error('no core'));
const c = spawn(bin, [], { env: process.env });
let out = '', err = '';
const timer = setTimeout(() => { c.kill(); reject(new Error('Rust 核心响应超时')); },
  Math.min(130000, (reqObj.timeoutMs || 30000) + 10000));
c.stdout.on('data', d => out += d);
c.stderr.on('data', d => err += d);
c.on('error', e => { clearTimeout(timer); reject(e); });
c.on('close', () => { clearTimeout(timer);
  try { resolve2(JSON.parse(out.trim().split('\n').pop())); }
  catch { reject(new Error('Rust 核心返回异常：' + (err || out).slice(0, 200))); } });
c.stdin.end(JSON.stringify(reqObj) + '\n');
});
}
// 返回 null 表示无核心（走 JS 降级）；核心拒绝时抛 403 平实错误
async function coreOp(reqObj) {
if (!coreBin()) return null;
const r = await callCore({ perm: permMode(), workspace: workspaceRoot, ...reqObj });
if (!r.ok) throw Object.assign(new Error(r.error || 'Rust 核心拒绝了这个操作'), { status: 403 });
return r;
}

function insideWorkspace(p){const r=relative(workspaceRoot,resolve(p));
  return r===''||(!r.startsWith('..')&&!isAbsolute(r))}
function guardPath(p,write){
  const abs=resolve(p||workspaceRoot), mode=permMode();
  if(write&&mode==='view') throw Object.assign(new Error('当前是「仅可查看」权限，不能写文件；到对话框权限菜单切换'),{status:403});
  if(mode==='workspace'&&!insideWorkspace(abs))
    throw Object.assign(new Error('当前是「工作区内修改」权限，只能访问工作区：'+workspaceRoot),{status:403});
  return abs;
}

// ---------- HTTP ----------
const teamRooms = new Map(); // 团队房间（模块级，跨请求保留）
const server = createServer(async (req, res) => {
const url = new URL(req.url, 'http://localhost');
const path = url.pathname;
try {
if (path === '/api/health')
return json(res, 200, { ok: true, app: 'memchain', version: VERSION, workspace: workspaceRoot, updateSource: !!updateSourceUrl(), channel: updateChannel(), mail: mailConfigured(), core: !!coreBin()});


// --- 发信通道配置（SMTP；授权码存本地凭据文件 0600，不回显、不进 DB） ---
if (path === '/api/mail/config' && req.method === 'GET') {
  const cfg = mailCfgCache || await loadMailCfg();
  return json(res, 200, { ok: true, configured: !!cfg,
    host: cfg?.host || 'smtp.qq.com', port: cfg?.port || 465,
    user: cfg?.user || '', from: cfg?.from || '',
    hint: cfg ? '发信通道已配置，注册验证码会真发到邮箱'
      : '未配置：填发信邮箱与 SMTP 授权码后保存。QQ 邮箱在 设置 → 账号与安全 → POP3/SMTP 开启并生成授权码' });
}
if (path === '/api/mail/config' && req.method === 'POST') {
  const b = await bodyJson(req);
  if (!b.host || !EMAIL_RE.test(b.user || '') || !b.pass)
    return json(res, 400, { ok: false, hint: '请填 SMTP 服务器、发信邮箱和授权码（授权码不是邮箱登录密码）' });
  const cfg = { host: String(b.host).trim(), port: +(b.port || 465),
    user: String(b.user).trim(), pass: String(b.pass), from: String(b.from || b.user).trim() };
  await saveCred('__mail', JSON.stringify(cfg));
  mailCfgCache = cfg;
  return json(res, 200, { ok: true, configured: true, user: cfg.user,
    hint: '已保存。点「发送测试邮件」确认能发出去' });
}
if (path === '/api/mail/test' && req.method === 'POST') {
  const b = await bodyJson(req);
  const to = b.to || mailCfgCache?.user;
  if (!EMAIL_RE.test(to || '')) return json(res, 400, { ok: false, hint: '先填收件邮箱，或先保存发信配置' });
  try {
    const r = await sendMailRaw(to, '忆链 MemChain 发信测试',
      '这是一封测试邮件：收到说明发信通道已通，注册验证码可以真发。');
    return json(res, r.ok ? 200 : 503, r.ok ? { ok: true, hint: '测试邮件已发到 ' + to + '，去邮箱看看（包括垃圾箱）' } : r);
  } catch (e) { return json(res, 502, { ok: false, reason: 'smtp_error',
    hint: '发信失败：' + e.message + '。检查授权码是否正确、SMTP 是否已开启' }); }
}
// --- 验证码 ---
if (path === '/api/auth/send-code' && req.method === 'POST') {
const { email} = await bodyJson(req);
if (!EMAIL_RE.test(email || '')) return json(res, 400, { ok: false, reason: 'bad_email', hint: '邮箱格式不对'});
const code = String(randomInt(100000, 1000000));
codes.set(email.toLowerCase(), { hash: sha(code), exp: Date.now() + 5 * 60e3, tries: 0});
try {
const r = await sendMail(email, code);
return json(res, r.ok? 200: 503, r);
} catch (e) { return json(res, 502, { ok: false, reason: 'smtp_error', hint: '发信失败：' + e.message});}
}
if (path === '/api/auth/verify-code' && req.method === 'POST') {
const { email, code} = await bodyJson(req);
const ok = verifyCode(email, code);
return json(res, ok? 200: 400, { ok,...(ok? {}: { hint: '验证码不对或已过期，重新获取'})});
}
// --- 注册/登录 ---
if (path === '/api/auth/register' && req.method === 'POST') {
const { email, password, code} = await bodyJson(req);
const em = (email || '').toLowerCase();
if (!EMAIL_RE.test(em)) return json(res, 400, { ok: false, hint: '邮箱格式不对'});
if (!password || password.length < 6) return json(res, 400, { ok: false, hint: '密码至少 6 位'});
if (db.prepare('SELECT email FROM accounts WHERE email=?').get(em))
return json(res, 409, { ok: false, hint: '这个邮箱已注册，去登录'});
// 配置了发信通道才强制验证码；未配置时明确告知降级，不假装校验
const mailOn = mailConfigured();
if (mailOn &&!verifyCode(em, code))
return json(res, 400, { ok: false, hint: '验证码不对或已过期，重新获取'});
const salt = randomBytes(8).toString('hex');
db.prepare('INSERT INTO accounts(email,pass_hash,salt,created) VALUES(?,?,?,?)')
.run(em, hashPass(password, salt), salt, Date.now());
const token = randomBytes(24).toString('hex');
tokens.set(sha(token), em);
return json(res, 200, { ok: true, email: em, token, codeVerified: mailOn});
}
if (path === '/api/auth/login' && req.method === 'POST') {
const { email, password} = await bodyJson(req);
const em = (email || '').toLowerCase();
const acc = db.prepare('SELECT * FROM accounts WHERE email=?').get(em);
if (!acc) return json(res, 404, { ok: false, hint: '这个邮箱还没注册，先注册'});
const h = hashPass(password || '', acc.salt);
if (!timingSafeEqual(Buffer.from(h), Buffer.from(acc.pass_hash)))
return json(res, 401, { ok: false, hint: '密码不对，再检查一下'});
const token = randomBytes(24).toString('hex');
tokens.set(sha(token), em);
return json(res, 200, { ok: true, email: em, token});
}

// --- 会话 CRUD ---
if (path === '/api/sessions' && req.method === 'GET') {
const rows = db.prepare('SELECT * FROM sessions ORDER BY pinned DESC, updated DESC').all();
return json(res, 200, { ok: true, sessions: rows});
}
if (path === '/api/sessions' && req.method === 'POST') {
const b = await bodyJson(req);
const s = { id: b.id || uid(), title: b.title || '新对话', parent: b.parent || null,
pinned: b.pinned? 1: 0, archived: 0, goal: b.goal || '', work_path: b.workPath || '',
created: Date.now(), updated: Date.now()};
db.prepare(`INSERT INTO sessions(id,title,parent,pinned,archived,goal,work_path,created,updated)
VALUES(@id,@title,@parent,@pinned,@archived,@goal,@work_path,@created,@updated)
ON CONFLICT(id) DO UPDATE SET title=excluded.title,updated=excluded.updated`).run(s);
return json(res, 200, { ok: true, session: s});
}
const sessMatch = path.match(/^\/api\/sessions\/([^/]+)$/);
if (sessMatch && req.method === 'PATCH') {
const b = await bodyJson(req);
const fields = { title: 'title', pinned: 'pinned', archived: 'archived', goal: 'goal', workPath: 'work_path'};
for (const [k, col] of Object.entries(fields))
if (k in b) db.prepare(`UPDATE sessions SET ${col}=?, updated=? WHERE id=?`)
.run(typeof b[k] === 'boolean'? (b[k]? 1: 0): b[k], Date.now(), sessMatch[1]);
return json(res, 200, { ok: true});
}
if (sessMatch && req.method === 'DELETE') {
db.prepare('DELETE FROM messages WHERE session_id=?').run(sessMatch[1]);
db.prepare('DELETE FROM nodes WHERE session_id=?').run(sessMatch[1]);
db.prepare('DELETE FROM sessions WHERE id=?').run(sessMatch[1]);
return json(res, 200, { ok: true});
}
const msgMatch = path.match(/^\/api\/sessions\/([^/]+)\/messages$/);
if (msgMatch && req.method === 'GET')
return json(res, 200, { ok: true, messages: db.prepare(
'SELECT role,text,meta,created FROM messages WHERE session_id=? ORDER BY id').all(msgMatch[1])});
if (msgMatch && req.method === 'POST') {
const b = await bodyJson(req);
if (!b.text) return json(res, 400, { ok: false, hint: '消息不能为空'});
db.prepare('INSERT INTO messages(session_id,role,text,meta,created) VALUES(?,?,?,?,?)')
.run(msgMatch[1], b.role || 'user', b.text, b.meta || '', Date.now());
db.prepare('UPDATE sessions SET updated=? WHERE id=?').run(Date.now(), msgMatch[1]);
return json(res, 200, { ok: true});
}

// --- 记忆节点 ---
if (path === '/api/memory/nodes' && req.method === 'GET') {
const sid = url.searchParams.get('sessionId');
const rows = sid
? db.prepare('SELECT * FROM nodes WHERE session_id=? ORDER BY created').all(sid)
: db.prepare('SELECT * FROM nodes ORDER BY created DESC LIMIT 500').all();
return json(res, 200, { ok: true, nodes: rows});
}
if (path === '/api/memory/extract' && req.method === 'POST') {
const { sessionId} = await bodyJson(req);
if (!sessionId) return json(res, 400, { ok: false, hint: '缺 sessionId'});
const made = extractNodes(sessionId);
return json(res, 200, { ok: true, created: made.length, nodes: made});
}
if (path === '/api/memory/search' && req.method === 'GET') {
const sid = url.searchParams.get('sessionId');
return json(res, 200, { ok: true, results: await searchMemoryAsync(url.searchParams.get('q') || '',
+(url.searchParams.get('limit') || 8), sid ? memoryScopeOf(sid) : null,
url.searchParams.get('mode') || 'hybrid')});
}
// SLC 状态与降级回收：L1 近期原文 / L2 摘要 / L3 索引；预算超限时先清 RAG、再压 L1 远端、最后压 L2
if (path === '/api/memory/slc' && req.method === 'GET') {
const rows = db.prepare('SELECT layer, COUNT(*) c, SUM(LENGTH(body)) bytes FROM nodes GROUP BY layer').all();
return json(res, 200, { ok: true, layers: rows, prefetchSize: slcPrefetch.size, stats: slcStats,
budgetTokens: 1000000 });
}
if (path === '/api/memory/slc/rebalance' && req.method === 'POST') {
const b = await bodyJson(req).catch(() => ({}));
const budget = b.budgetNodes || 400; // L1+L2 保留节点预算，超出降级
const all = db.prepare('SELECT * FROM nodes ORDER BY created DESC').all();
let moved = { toL2: 0, toL3: 0, ragCleared: 0 };
all.forEach((n, i) => {
  let layer = i < Math.min(60, budget * 0.2) ? 'L1' : i < budget ? 'L2' : 'L3';
  // 降级顺序：RAG 语义点先降，TAG 关键点保留层级更久
  if (!String(n.kind).startsWith('TAG') && layer === 'L1' && i >= 20) { layer = 'L2'; moved.ragCleared++; }
  if (layer !== n.layer) {
    db.prepare('UPDATE nodes SET layer=? WHERE id=?').run(layer, n.id);
    if (layer === 'L2') moved.toL2++; if (layer === 'L3') moved.toL3++;
  }
});
return json(res, 200, { ok: true, total: all.length, moved });
}

// --- 提供商配置（密钥只进凭据文件，DB 只存尾号） ---
if (path === '/api/providers' && req.method === 'GET')
return json(res, 200, { ok: true, providers: db.prepare('SELECT id,name,base_url,models,key_tail,custom FROM providers').all()});
if (path === '/api/providers' && req.method === 'POST') {
const b = await bodyJson(req);
if (!b.id) return json(res, 400, { ok: false, hint: '缺提供商 ID'});
const old = db.prepare('SELECT * FROM providers WHERE id=?').get(b.id);
db.prepare(`INSERT INTO providers(id,name,base_url,models,key_tail,custom,updated) VALUES(?,?,?,?,?,?,?)
ON CONFLICT(id) DO UPDATE SET name=excluded.name,base_url=excluded.base_url,models=excluded.models,
key_tail=excluded.key_tail,custom=excluded.custom,updated=excluded.updated`).run(
b.id, b.name || b.id, b.baseUrl || old?.base_url || '',
JSON.stringify(b.models || []),
b.apiKey? '…' + b.apiKey.slice(-4): (old?.key_tail || ''),
b.custom? 1: 0, Date.now());
if (b.apiKey) await saveCred(b.id, b.apiKey);
return json(res, 200, { ok: true, keyStored:!!b.apiKey});
}
const provMatch = path.match(/^\/api\/providers\/([^/]+)$/);
if (provMatch && req.method === 'DELETE') {
db.prepare('DELETE FROM providers WHERE id=?').run(provMatch[1]);
const c = await loadCreds(); delete c[provMatch[1]];
await writeFile(credPath, JSON.stringify(c), { mode: 0o600});
return json(res, 200, { ok: true});
}
// 拉取模型列表（代理解决 CORS）
if (path === '/api/models/fetch' && req.method === 'POST') {
const b = await bodyJson(req);
let base = (b.baseUrl || '').trim().replace(/\/+$/, ''), key = b.apiKey || '';
if (b.providerId) {
const p = db.prepare('SELECT * FROM providers WHERE id=?').get(b.providerId);
if (p) { base = base || baseUrlOf(p); key = key || await providerKey(b.providerId);}
if (!base) base = CATALOG_BASE[b.providerId.toLowerCase()] || '';
}
if (!base) return json(res, 400, { ok: false, hint: '没有 API 地址，填上再拉取'});
const r = await fetch(base + '/models', {
headers: key? { authorization: 'Bearer ' + key}: {},
signal: AbortSignal.timeout(20000),
});
const text = await r.text();
if (!r.ok) return json(res, 502, { ok: false, hint: `拉取失败 ${r.status}：${text.slice(0, 200)}`});
const d = JSON.parse(text);
const models = (d.data || d.models || []).map(m => m.id || m.name).filter(Boolean);
return json(res, 200, { ok: true, models});
}

// --- 模型对话（流式 SSE 转发） ---
if (path === '/api/chat' && req.method === 'POST') {
const b = await bodyJson(req);
const slot = b.providerId? { providerId: b.providerId, model: b.model}: parseSlot(b.slot);
if (!slot?.providerId ||!slot?.model)
return json(res, 400, { ok: false, hint: '还没选模型：到设置 → 模型添加提供商，再在对话框选模型'});
if (!Array.isArray(b.messages) ||!b.messages.length)
return json(res, 400, { ok: false, hint: '消息不能为空'});
// 注入相关记忆（SLC 裁剪：只取最相关几条，不全量塞窗口）
let messages = b.messages;
if (b.useMemory!== false) {
const lastUser = [...b.messages].reverse().find(m => m.role === 'user');
const hits = lastUser? await searchMemoryAsync(lastUser.content, 5, memoryScopeOf(b.sessionId)): [];
if (hits.length) messages = [
{ role: 'system', content: '以下是与当前问题相关的长期记忆（TAG 链优先）：\n' +
hits.map(h => `- [${h.layer}·来源:${sessionTitle(h.session_id)}] ${h.body}`).join('\n')},
...b.messages];
}
const { base, key} = await resolveProvider(slot.providerId);
const upstream = await fetch(base + '/chat/completions', {
method: 'POST',
headers: { 'content-type': 'application/json',...(key? { authorization: 'Bearer ' + key}: {})},
body: JSON.stringify({ model: slot.model, messages, stream: true}),
signal: AbortSignal.timeout(180000),
});
if (!upstream.ok) {
const t = await upstream.text();
return json(res, 502, { ok: false, hint: `模型接口 ${upstream.status}：${t.slice(0, 300)}`});
}
res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
'cache-control': 'no-store', connection: 'keep-alive'});
const reader = upstream.body.getReader();
req.on('close', () => reader.cancel().catch(() => {}));
for (;;) {
const { done, value} = await reader.read();
if (done) break;
res.write(Buffer.from(value));
}
return res.end();
}

// --- 多智能体编排 ---
if (path === '/api/multi' && req.method === 'POST') {
const b = await bodyJson(req);
const slots = (b.slots || []).map(parseSlot);
if (!slots[0]) return json(res, 400, { ok: false, hint: '主智能体还没选模型：左侧「多智能体协同」里先选'});
if (!b.task) return json(res, 400, { ok: false, hint: '任务不能为空'});
const rounds = Math.min(5, Math.max(1, b.rounds || 2));
const mode = b.mode || 'auto';
const steps = [];
const call = async (slot, sys, user) => {
const r = await chatComplete(slot.providerId, slot.model,
[{ role: 'system', content: sys}, { role: 'user', content: user}]);
return r.text;
};
const subs = slots.slice(1).filter(Boolean);
if (!subs.length || mode === 'single') {
const text = await call(slots[0], '你是主智能体，直接完成任务。', b.task);
return json(res, 200, { ok: true, mode: 'single', steps, final: text});
}
if (mode === 'split') {
// 分方向并行：主拆解 → 副并行 → 主汇总
const plan = await call(slots[0], '你是主智能体，把任务拆成互不重叠的子方向，每行一个，只输出子任务列表。', b.task);
steps.push({ agent: '主智能体', phase: '拆解', text: plan});
const parts = plan.split('\n').map(x => x.replace(/^[-*\d.、\s]+/, '').trim()).filter(Boolean);
const jobs = subs.map((s, i) => call(s, '你是副智能体，只完成分给你的子方向，给出具体结果。',
`总任务：${b.task}\n你的子方向：${parts[i] || parts[0] || b.task}`)
.then(t => ({ agent: '副智能体 ' + (i + 1), phase: '分方向推理', text: t})));
const done = await Promise.all(jobs);
steps.push(...done);
const final = await call(slots[0], '你是主智能体，汇总各子方向结果，给出最终交付，说明取舍理由。',
`任务：${b.task}\n\n` + done.map(d => `\n${d.text}`).join('\n\n'));
return json(res, 200, { ok: true, mode, steps, final});
}
// 商讨 / 共同推理（auto 默认商讨）：副轮流提方案与挑刺，主裁决
let transcript = '';
for (let r = 1; r <= rounds; r++) {
for (let i = 0; i < subs.length; i++) {
const role = i === 0? '提出方案，尽量具体可执行': '挑刺反驳，指出漏洞并给修正';
const t = await call(subs[i],
`你是副智能体 ${i + 1}，与同伴商讨。你的职责：${role}。结论要有依据，不要空话。`,
`任务：${b.task}\n\n已有商讨：\n${transcript || '（无）'}\n\n第 ${r} 轮，请发言。`);
steps.push({ agent: '副智能体 ' + (i + 1), phase: `商讨第 ${r} 轮`, text: t});
transcript += `\n${t}\n`;
}
}
const final = await call(slots[0],
'你是主智能体，综合商讨给出最终结论，说明采纳与否决的理由。',
`任务：${b.task}\n\n商讨记录：${transcript}`);
return json(res, 200, { ok: true, mode: 'discuss', steps, final});
}

// --- 插件持久化 ---
if (path === '/api/plugins' && req.method === 'GET')
return json(res, 200, { ok: true, plugins: db.prepare('SELECT name,version,enabled,installed_at FROM plugins').all()});
if (path === '/api/plugins' && req.method === 'POST') {
const b = await bodyJson(req);
const manifest = b.manifest || {};
const name = b.name || manifest.name;
if (!name) return json(res, 400, { ok: false, hint: '插件缺 name'});
if (!manifest.dsh?.bundle &&!b.allowPlain)
return json(res, 400, { ok: false, hint: 'package.json 里没有 dsh.bundle，不是 DSH 插件包'});
db.prepare(`INSERT INTO plugins(name,version,manifest,enabled,installed_at) VALUES(?,?,?,?,?)
ON CONFLICT(name) DO UPDATE SET version=excluded.version,manifest=excluded.manifest`)
.run(name, manifest.version || b.version || '', JSON.stringify(manifest), 1, Date.now());
return json(res, 200, { ok: true, name});
}
const plugMatch = path.match(/^\/api\/plugins\/([^/]+)$/);
if (plugMatch && req.method === 'DELETE') {
db.prepare('DELETE FROM plugins WHERE name=?').run(decodeURIComponent(plugMatch[1]));
return json(res, 200, { ok: true});
}

// --- 前端状态镜像（localStorage ↔ SQLite 双向同步的落点） ---
if (path === '/api/state' && req.method === 'GET') {
const raw = kvGet('frontend-state');
return json(res, 200, { ok: true, state: raw? JSON.parse(raw): null});
}
if (path === '/api/state' && req.method === 'PUT') {
const b = await bodyJson(req);
if (!b.state || typeof b.state!== 'object') return json(res, 400, { ok: false, hint: '缺 state'});
kvSet('frontend-state', JSON.stringify(b.state));
// 同步拆表：会话/消息/节点落结构化表，供记忆引擎与检索用
const st = b.state;
const tx = db.prepare('BEGIN'); tx.run();
try {
for (const s of st.sessions || []) {
db.prepare(`INSERT INTO sessions(id,title,parent,pinned,archived,goal,work_path,created,updated)
VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,
pinned=excluded.pinned,archived=excluded.archived,goal=excluded.goal,updated=excluded.updated`)
.run(s.id, s.title || '新对话', s.parent || null, s.pinned? 1: 0, s.archived? 1: 0,
s.goal || '', s.workPath || '', s.created || Date.now(), s.updated || Date.now());
db.prepare('DELETE FROM messages WHERE session_id=?').run(s.id);
(s.messages || []).forEach((m, i) =>
db.prepare('INSERT INTO messages(session_id,role,text,meta,created) VALUES(?,?,?,?,?)')
.run(s.id, m.role, m.text || '', m.meta || '', (s.created || Date.now()) + i));
for (const n of s.nodes || [])
db.prepare(`INSERT INTO nodes(id,session_id,title,body,kind,tags,sem_keys,score,layer,parent,created)
VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,body=excluded.body`)
.run(n.id, s.id, n.title || '', n.body || '', n.kind || 'RAG 语义点',
JSON.stringify(n.tags || []), JSON.stringify(n.keys || n.semKeys || []),
n.score || 0, n.layer || 'L1', n.parent || null, n.created || Date.now());
}
db.prepare('COMMIT').run();
} catch (e) { db.prepare('ROLLBACK').run(); throw e;}
return json(res, 200, { ok: true, sessions: (st.sessions || []).length});
}


// --- 记忆协同：多对话共享规整 ---
if (path === '/api/share/organize' && req.method === 'POST') {
const b = await bodyJson(req);
const ids = [...new Set(b.sessionIds || [])].filter(id =>
db.prepare('SELECT id FROM sessions WHERE id=?').get(id));
if (ids.length < 2) return json(res, 400, { ok: false, hint: '至少选 2 个对话才能开启记忆共享（Ctrl/Shift 多选后按 Ctrl+G）'});
let extracted = 0;
for (const id of ids) extracted += extractNodes(id).length;
// 规整：跨对话按正文去重统计，共享域节点标注来源
const seen = new Map(); let dup = 0;
for (const id of ids)
for (const n of db.prepare('SELECT * FROM nodes WHERE session_id=?').all(id)) {
const key = n.body.replace(/\s+/g, ' ').trim();
if (seen.has(key)) dup++; else seen.set(key, {...n, sourceTitle: sessionTitle(id)});
}
const group = { id: b.groupId || ('share-' + Date.now().toString(36)),
name: b.name || '共享记忆域', members: ids, created: Date.now()};
const groups = JSON.parse(kvGet('share-groups') || '[]')
.filter(g => !g.members.some(id => ids.includes(id)));
groups.push(group); kvSet('share-groups', JSON.stringify(groups));
return json(res, 200, { ok: true, group, extracted, deduped: dup,
sharedNodes: [...seen.values()].map(n => ({ id: n.id, title: n.title, kind: n.kind,
layer: n.layer, sessionId: n.session_id, sourceTitle: n.sourceTitle}))});
}
const shareDel = path.match(/^\/api\/share\/([^/]+)$/);
if (shareDel && req.method === 'DELETE') {
const groups = JSON.parse(kvGet('share-groups') || '[]')
.filter(g => g.id !== decodeURIComponent(shareDel[1]));
kvSet('share-groups', JSON.stringify(groups));
return json(res, 200, { ok: true});
}
if (path === '/api/share/groups' && req.method === 'GET')
return json(res, 200, { ok: true, groups: JSON.parse(kvGet('share-groups') || '[]')});

// --- Skill：自动检测 / 指定路径导入 ---
if (path === '/api/skills/detect' && req.method === 'GET') {
const extra = (url.searchParams.get('dirs') || '').split(',').map(x => x.trim()).filter(Boolean);
const { skills, scanned} = await detectSkills(extra);
return json(res, 200, { ok: true, skills, scanned});
}
if (path === '/api/skills/import' && req.method === 'POST') {
const b = await bodyJson(req);
if (!b.path) return json(res, 400, { ok: false, hint: '先选择或填写 Skill 路径'});
const st = await stat(b.path).catch(() => null);
if (!st) return json(res, 400, { ok: false, hint: '路径不存在：' + b.path});
// 传单个 skill 目录或装有多个 skill 的父目录都认
let skills = await scanSkillDir(b.path, '手动导入');
if (!skills.length) {
const parent = dirname(b.path);
skills = (await scanSkillDir(parent, '手动导入')).filter(sk => sk.path === b.path);
}
if (!skills.length) return json(res, 400, { ok: false,
hint: '这个路径下没找到 SKILL.md：请选择 Skill 文件夹或包含多个 Skill 的目录'});
return json(res, 200, { ok: true, skills});
}

// --- MCP：可视化配置持久化 + 测试连接 ---
if (path === '/api/mcp/servers' && req.method === 'GET') {
const servers = JSON.parse(kvGet('mcp-servers') || '[]').map(sv => ({
...sv, env: Object.fromEntries(Object.entries(sv.env || {})
.map(([k, v]) => [k, v? '••••' + String(v).slice(-2): '']))}));
return json(res, 200, { ok: true, servers});
}
if (path === '/api/mcp/servers' && req.method === 'PUT') {
const b = await bodyJson(req);
if (!Array.isArray(b.servers)) return json(res, 400, { ok: false, hint: '缺 servers 数组'});
kvSet('mcp-servers', JSON.stringify(b.servers));
return json(res, 200, { ok: true, count: b.servers.length});
}
if (path === '/api/mcp/test' && req.method === 'POST') {
const b = await bodyJson(req);
const r = await mcpTest(b);
return json(res, r.ok? 200: 400, r);
}


// --- 热更新 ---
if (path === '/api/update/check' && req.method === 'GET') {
  let manifest=null, err=null;
  try{ manifest=await fetchUpdateManifest(); }catch(e){ err=e.message; }
  return json(res,200,{ok:true,current:kvGet('app-version')||VERSION,
    latest:manifest?.version||null,
    hasUpdate:!!manifest&&cmpVer(manifest.version,kvGet('app-version')||VERSION)>0,
    channel:updateChannel(), notes:manifest?.notes||'',
    source:updateSourceUrl()||'未配置更新源（设置 MEMCHAIN_GITHUB_REPO=用户名/memchain）',
    ...(err?{hint:'检查更新失败：'+err}:{})});
}
if (path === '/api/update/apply' && req.method === 'POST') {
  const b=await bodyJson(req);
  let pkg=b;
  if(b.fromUrl){
    const m=await fetchUpdateManifest();
    if(!m) return json(res,400,{ok:false,hint:'未配置更新源（MEMCHAIN_UPDATE_URL 或 MEMCHAIN_GITHUB_REPO）'});
    pkg=await downloadUpdatePackage(m);
  }
  const r=await applyUpdate(pkg);
  json(res,200,{ok:true,...r,hint:r.needRestart?'已更新，服务自动重启，刷新页面即新版，数据保留':'已更新，刷新页面即新版'});
  if(r.needRestart) restartSelf();
  return;
}
if (path === '/api/update/rollback' && req.method === 'POST') {
  const dir=kvGet('last-backup');
  if(!dir) return json(res,400,{ok:false,hint:'没有可回滚的备份'});
  for(const [rel,dest] of Object.entries(UPDATE_FILES))
    await copyFile(join(dir,rel),dest).catch(()=>{});
  json(res,200,{ok:true,hint:'已回滚，服务自动重启'});
  restartSelf(); return;
}
if (path === '/api/update/channel' && req.method === 'GET')
  return json(res,200,{ok:true,channel:updateChannel(),source:updateSourceUrl()});
if (path === '/api/update/channel' && req.method === 'PUT') {
  const b=await bodyJson(req);
  if(b.channel&&!['debug','stable'].includes(b.channel))
    return json(res,400,{ok:false,hint:'通道只能是 debug（调试，10 秒轮询）或 stable（正式，30 分钟轮询）'});
  if(b.channel) kvSet('update-channel',b.channel);
  if(b.repo) kvSet('update-url',
    'https://raw.githubusercontent.com/'+b.repo.replace(/^\/+|\/+$/g,'')+'/main/update/manifest.json');
  if(b.url!==undefined) kvSet('update-url',b.url);
  autoUpdateTick();
  return json(res,200,{ok:true,channel:updateChannel(),source:updateSourceUrl(),
    hint:'已切换到'+(updateChannel()==='debug'?'调试通道（10 秒轮询，自动更新）':'正式通道（30 分钟轮询，自动更新）')});
}
if (path === '/api/update/status' && req.method === 'GET')
  return json(res,200,{ok:true,current:kvGet('app-version')||VERSION,
    channel:updateChannel(),source:updateSourceUrl(),
    latest:JSON.parse(kvGet('update-latest')||'null'),
    event:JSON.parse(kvGet('update-event')||'null')});
// --- 权限档 ---
if (path === '/api/perm' && req.method === 'GET')
  return json(res,200,{ok:true,mode:permMode(),workspace:workspaceRoot});
if (path === '/api/perm' && req.method === 'PUT') {
  const b=await bodyJson(req);
  if(!['view','workspace','full'].includes(b.mode))
    return json(res,400,{ok:false,hint:'权限档只能是 view/workspace/full'});
  kvSet('perm-mode',b.mode);
  return json(res,200,{ok:true,mode:b.mode});
}
// --- 本地文件（读/列/写，权限档控制） ---
if (path === '/api/files/list' && req.method === 'GET') {
  const coreR = await coreOp({ op:'list', path: url.searchParams.get('path')||workspaceRoot });
  if (coreR) return json(res,200,{ok:true,path:url.searchParams.get('path')||workspaceRoot,
    workspace:workspaceRoot,mode:permMode(),engine:'rust-core',
    files:coreR.entries.map(e=>({name:e.name,dir:e.isDir,size:e.size,mtime:0}))});
  const dir=guardPath(url.searchParams.get('path')||workspaceRoot,false);
  const entries=await readdir(dir,{withFileTypes:true});
  const files=[];
  for(const e of entries.slice(0,500)){
    const st=await stat(join(dir,e.name)).catch(()=>null);
    files.push({name:e.name,dir:e.isDirectory(),size:st?.size||0,mtime:st?.mtimeMs||0});
  }
  return json(res,200,{ok:true,path:dir,workspace:workspaceRoot,mode:permMode(),files});
}
if (path === '/api/files/read' && req.method === 'GET') {
  const coreR = await coreOp({ op:'read', path: url.searchParams.get('path') });
  if (coreR) return json(res,200,{ok:true,path:url.searchParams.get('path'),engine:'rust-core',
    size:Buffer.byteLength(coreR.content),content:coreR.content});
  const p=guardPath(url.searchParams.get('path'),false);
  const st=await stat(p).catch(()=>null);
  if(!st||st.isDirectory()) return json(res,400,{ok:false,hint:'文件不存在或不是文件'});
  if(st.size>2e6) return json(res,400,{ok:false,hint:'文件超过 2MB，不直接读入'});
  return json(res,200,{ok:true,path:p,size:st.size,content:await readFile(p,'utf8')});
}
if (path === '/api/files/write' && req.method === 'POST') {
  const b=await bodyJson(req);
  const coreR = await coreOp({ op:'write', path: b.path, content: b.content ?? '' });
  if (coreR) return json(res,200,{ok:true,path:b.path,bytes:coreR.bytes,engine:'rust-core'});
  const p=guardPath(b.path,true);
  await mkdir(dirname(p),{recursive:true});
  await writeFile(p,b.content??'','utf8');
  return json(res,200,{ok:true,path:p,bytes:Buffer.byteLength(b.content??'')});
}
// --- 执行命令（权限档控制） ---
if (path === '/api/exec' && req.method === 'POST') {
  const b=await bodyJson(req);
  if(!b.command) return json(res,400,{ok:false,hint:'缺 command'});
  const coreR = await coreOp({ op:'exec', command: b.command,
    cwd: b.cwd || workspaceRoot, timeoutMs: Math.min(120000, b.timeout || 30000) });
  if (coreR) return json(res,200,{ok:coreR.code===0,code:coreR.code,out:coreR.stdout,
    err:coreR.stderr,timedOut:coreR.timedOut,cwd:b.cwd||workspaceRoot,mode:permMode(),engine:'rust-core'});
  if(permMode()==='view')
    return json(res,403,{ok:false,hint:'当前是「仅可查看」权限，不能执行命令'});
  const cwd=guardPath(b.cwd||workspaceRoot,true);
  const r=await new Promise(resolve2=>{
    const c=spawn(b.command,{shell:true,cwd,env:process.env});
    let out='',err='';
    const timer=setTimeout(()=>{c.kill();resolve2({code:-1,out,err:err+'\n[超时已终止]'})},
      Math.min(120000,b.timeout||30000));
    c.stdout.on('data',d=>{out+=d;if(out.length>2e5)c.kill()});
    c.stderr.on('data',d=>{err+=d;if(err.length>2e5)c.kill()});
    c.on('error',e=>{clearTimeout(timer);resolve2({code:-1,out,err:String(e.message)})});
    c.on('close',code=>{clearTimeout(timer);resolve2({code,out:out.slice(0,2e5),err:err.slice(0,2e5)})});
  });
  return json(res,200,{ok:r.code===0,...r,cwd,mode:permMode()});
}


// --- 团队局域网真同步：队长机建房，成员凭邀请码加入，状态/消息经 HTTP 同步 ---
// 队长权威：成员拉取队长状态镜像；成员消息回推队长落库。局域网内直连队长 IP:端口。
function teamRoom(code) {
  if (!teamRooms.has(code)) teamRooms.set(code, { created: Date.now(), members: new Set(), seq: 0, events: [] });
  return teamRooms.get(code);
}
if (path === '/api/team/create' && req.method === 'POST') {
  const code = String(randomInt(100000, 1000000));
  teamRoom(code);
  kvSet('team-room', JSON.stringify({ code, role: 'captain', created: Date.now() }));
  return json(res, 200, { ok: true, code, hint: '成员在同一 WiFi 下填队长电脑 IP 与此邀请码加入' });
}
if (path === '/api/team/join' && req.method === 'POST') {
  const b = await bodyJson(req);
  const room = teamRooms.get(String(b.code || ''));
  if (!room) return json(res, 404, { ok: false, hint: '邀请码不对或队长未建房' });
  const memberId = b.memberId || uid();
  room.members.add(memberId);
  room.events.push({ seq: ++room.seq, type: 'join', memberId, at: Date.now() });
  return json(res, 200, { ok: true, memberId, members: [...room.members], seq: room.seq });
}
if (path === '/api/team/push' && req.method === 'POST') {
  const b = await bodyJson(req);
  const room = teamRooms.get(String(b.code || ''));
  if (!room) return json(res, 404, { ok: false, hint: '房间不存在' });
  const ev = { seq: ++room.seq, type: b.type || 'message', memberId: b.memberId, payload: b.payload, at: Date.now() };
  room.events.push(ev);
  if (room.events.length > 1000) room.events.splice(0, room.events.length - 1000);
  return json(res, 200, { ok: true, seq: ev.seq });
}
if (path === '/api/team/pull' && req.method === 'GET') {
  const room = teamRooms.get(String(url.searchParams.get('code') || ''));
  if (!room) return json(res, 404, { ok: false, hint: '房间不存在' });
  const since = +(url.searchParams.get('since') || 0);
  return json(res, 200, { ok: true, seq: room.seq, members: [...room.members],
    events: room.events.filter(e => e.seq > since),
    state: JSON.parse(kvGet('frontend-state') || 'null') });
}
// 成员侧：连队长机同步（captainUrl 如 http://192.168.1.5:17890）
if (path === '/api/team/sync-from' && req.method === 'POST') {
  const b = await bodyJson(req);
  const r = await fetch(b.captainUrl.replace(/\/$/, '') + '/api/team/pull?code=' + b.code + '&since=' + (b.since || 0),
    { signal: AbortSignal.timeout(10000) });
  const d = await r.json();
  if (!d.ok) return json(res, 502, { ok: false, hint: d.hint || '队长机同步失败' });
  if (d.state) kvSet('frontend-state', JSON.stringify(d.state));
  return json(res, 200, { ok: true, seq: d.seq, events: d.events, members: d.members });
}
// --- 插件真加载：执行 bundle 的 apply(ctx) 注册工具（vm 沙箱，无文件/网络直达） ---
if (path === '/api/plugins/load' && req.method === 'POST') {
  const b = await bodyJson(req);
  if (!b.code) return json(res, 400, { ok: false, hint: '缺插件代码 code' });
  const tools = [];
  const ctx = { tools: { register: t => tools.push({ name: t.name, desc: t.desc || '' }) },
    log: () => {}, config: b.config || {} };
  try {
    const vm = await import('node:vm');
    const sandbox = { module: { exports: {} }, exports: {}, console: { log: () => {} } };
    vm.createContext(sandbox);
    vm.runInContext(String(b.code), sandbox, { timeout: 3000 });
    const apply = sandbox.module.exports.apply || sandbox.module.exports;
    if (typeof apply !== 'function') return json(res, 400, { ok: false, hint: '插件未导出 apply(ctx)' });
    await apply(ctx, b.config || {});
    return json(res, 200, { ok: true, tools, hint: '插件已加载，工具注册成功' });
  } catch (e) { return json(res, 400, { ok: false, hint: '插件加载失败：' + e.message }); }
}

// --- 静态前端 ---
if (path === '/' || path === '/index.html') {
const html = await readFile(join(root, 'index.html'));
res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'});
return res.end(html);
}
return json(res, 404, { ok: false, hint: '接口不存在：' + path});
} catch (e) {
return json(res, e.status || 500, { ok: false, hint: e.message});
}
});
startUpdateLoop();
await loadMailCfg().catch(() => {});
server.listen(port, '127.0.0.1', () =>
console.log(`memchain sidecar http://127.0.0.1:${port} data=${dataDir}`));
