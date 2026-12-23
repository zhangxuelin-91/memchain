// 忆链 MemChain sidecar：本地服务层
// - SQLite 落盘（node:sqlite 内置，无第三方依赖）：会话/消息/记忆节点/账号/提供商/插件
// - 模型代理：OpenAI 兼容 chat completions（流式 SSE 转发）+ 拉取模型列表（解决 CORS）
// - 记忆引擎：TAG+RAG+SLC 在 Rust core（memory.*），sidecar 只查库/落库/记账
// - 多智能体：主+副1+副2 商讨/共同推理/分方向并行编排
// - 邮箱验证码：原生 SMTP 客户端（环境变量 MEMCHAIN_SMTP_*），无依赖
// 密钥纪律：API key 不进数据库明文，只存尾号引用；真实密钥存 data/credentials.json（0600）
// 或环境变量 MEMCHAIN_KEY_<PROVIDER_ID 大写>。SMTP 授权码只走环境变量。
import { createServer} from 'node:http';
import { readFile, writeFile, mkdir, chmod, readdir, stat} from 'node:fs/promises';
import { existsSync, renameSync} from 'node:fs';
import { fileURLToPath} from 'node:url';
import { dirname, join, resolve, relative, isAbsolute} from 'node:path';
import { createHash, randomBytes, scryptSync, timingSafeEqual} from 'node:crypto';
import { DatabaseSync} from 'node:sqlite';
import { homedir} from 'node:os';
import { spawn} from 'node:child_process';

// 剥离 Windows 扩展路径前缀 \\?\（Node realpath 对该形式入口报 EISDIR，壳已剥离，这里再防一层）
const dunce = p => typeof p === 'string'
  ? p.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
  : p;
const here = dunce(dirname(fileURLToPath(import.meta.url)));
const appRoot = join(here, '..'); // 应用根：sidecar/ 与 frontend-dist/ 的父目录（更新/静态托管共用）
const frontendDistRoot = join(appRoot, 'frontend-dist');
const dataDir = dunce(process.env.MEMCHAIN_DATA_DIR) || join(here, '..', 'data');
const dbPath = join(dataDir, 'memchain.db'); // Rust core 数据路由同库读写用
const port = +(process.env.MEMCHAIN_PORT || 17890);
const VERSION = '0.3.31';
const workspaceRoot = resolve(dunce(process.env.MEMCHAIN_WORKSPACE) || join(here, '..', 'workspace'));
const DEFAULT_GITHUB_REPO = 'zhangxuelin-91/memchain';
const updateUrlEnv = process.env.MEMCHAIN_UPDATE_URL || '';
const updateUrlDefault = 'https://raw.githubusercontent.com/'+(process.env.MEMCHAIN_GITHUB_REPO || DEFAULT_GITHUB_REPO)+'/main/update/manifest.json';
try { await mkdir(workspaceRoot, { recursive: true}); await mkdir(dataDir, { recursive: true}); }
catch (e) { console.error('数据/工作目录无法创建（权限或磁盘问题）：', e.message); process.exit(2); }
process.on('uncaughtException', e => { console.error('本地服务未捕获异常，退出待壳重启：', e); process.exit(3); });
process.on('unhandledRejection', e => { console.error('本地服务未处理拒绝（继续运行）：', e); });

// ---------- SQLite ----------
// 数据库损坏自恢复：打不开/完整性失败时把坏库改名保留、建新库，不让软件永久起不来
let dbRecovered = null;
function openDb() {
  const p = dbPath;
  try {
    const d = new DatabaseSync(p);
    const ok = d.prepare('PRAGMA integrity_check').get();
    if (ok && Object.values(ok)[0] !== 'ok') throw new Error('integrity_check: ' + JSON.stringify(ok));
    d.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    return d;
  } catch (e) {
    console.error('数据库打开失败，改名保留坏库并重建：', e.message);
    dbRecovered = { at: Date.now(), hint: '数据库损坏已重建，坏库已改名保留在数据目录（memchain.db.corrupt-*），旧对话可能不在了' };
    const ts = Date.now();
    for (const suf of ['', '-wal', '-shm']) { try { renameSync(p + suf, p + '.corrupt-' + ts + suf); } catch {} }
    const d = new DatabaseSync(p);
    d.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    return d;
  }
}
const db = openDb();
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
CREATE TABLE IF NOT EXISTS mistakes(id TEXT PRIMARY KEY, node_id TEXT, session_id TEXT,
wrong TEXT, correct TEXT DEFAULT '', source TEXT DEFAULT '', created INTEGER);
CREATE INDEX IF NOT EXISTS idx_mistake_node ON mistakes(node_id, created);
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
let mailCfgCache = null; // {host,port,user,pass,from} | null，启动时与保存配置时刷新
async function loadMailCfg() {
const e = process.env;
if (e.MEMCHAIN_SMTP_HOST && e.MEMCHAIN_SMTP_USER && e.MEMCHAIN_SMTP_PASS)
  mailCfgCache = { host: e.MEMCHAIN_SMTP_HOST, port: +(e.MEMCHAIN_SMTP_PORT || 465),
    ssl: e.MEMCHAIN_SMTP_SSL !== '0',
    user: e.MEMCHAIN_SMTP_USER, pass: e.MEMCHAIN_SMTP_PASS, from: e.MEMCHAIN_MAIL_FROM || e.MEMCHAIN_SMTP_USER };
else {
  try { const m = JSON.parse((await loadCreds())['__mail'] || 'null');
    mailCfgCache = (m && m.user && m.pass)
      ? { host: m.host || 'smtp.qq.com', port: +(m.port || 465), ssl: m.ssl !== false,
          user: m.user, pass: m.pass, from: m.from || m.user } : null;
  } catch { mailCfgCache = null; }
}
return mailCfgCache;
}
const mailConfigured = () => !!mailCfgCache;
async function sendMailRaw(to, subject, text) {
const cfg = mailCfgCache || await loadMailCfg();
if (!cfg)
return { ok: false, reason: 'mail_not_configured',
  hint: '发信通道未配置：服务器已预填，只需到设置 → 账号填发信邮箱和授权码保存一次' };
const r = await callCore({ op: 'mail.send', host: cfg.host, port: cfg.port, ssl: cfg.ssl !== false,
  user: cfg.user, pass: cfg.pass, from: cfg.from, to, subject, text }, 30000);
if (!r.ok) throw new Error(r.hint || r.error || '发信失败');
return { ok: true };
}
async function sendMail(to, code) {
return sendMailRaw(to, '忆链 MemChain 注册验证码',
  `你的验证码是 ${code}，5 分钟内有效。如非本人操作请忽略。`);
}
function verifyCode(email, code) { return verifyCodeDetailed(email, code).ok; }
function verifyCodeDetailed(email, code) {
const key = (email || '').toLowerCase();
const rec = codes.get(key);
if (!code || !String(code).trim())
  return { ok: false, reason: 'code_required', hint: '注册必须填邮箱验证码：先点「获取验证码」，把邮箱里的 6 位验证码填上' };
if (!rec)
  return { ok: false, reason: 'code_missing', hint: '还没获取验证码，或验证码已用过：点「获取验证码」重新发一封' };
if (rec.exp <= Date.now()) { codes.delete(key);
  return { ok: false, reason: 'code_expired', hint: '验证码已过期（5 分钟有效），点「获取验证码」重新发一封' }; }
rec.tries++;
if (rec.tries > 5) { codes.delete(key);
  return { ok: false, reason: 'code_too_many', hint: '验证码输错太多次，这封已作废，点「获取验证码」重新发一封' }; }
if (rec.hash !== sha(String(code).trim()))
  return { ok: false, reason: 'code_wrong', hint: '验证码不对，再对一下邮箱里最新那封（旧验证码会作废）' };
codes.delete(key);
return { ok: true };
}

// ---------- 账号 ----------
function hashPass(pass, salt) { return scryptSync(pass, salt, 32).toString('hex');}
const tokens = new Map(); // tokenHash -> email（进程内；重启需重新登录，本地应用可接受）

// ---------- 记忆引擎：Rust core 唯一实现（TAG+RAG+SLC） ----------
// 提炼/总结/检索/提示词优化的 JS 副本已删除，全部调 memchain-core 的
// memory.extract / memory.summarize / memory.search / prompt.optimize；
// sidecar 只查 DB、落库、SLC 记账与记错本落库。core 缺失/太旧（未知 op）
// 一律 503 core_outdated 人话提示重装，绝不降级 JS 副本假装成功。
function coreOutdated(what) {
  return Object.assign(new Error(
    'Rust 核心组件版本太旧或未就绪，不支持' + what +
    '：请安装最新版忆链安装包后重试（热更新换不了核心组件，本版需重装一次）'),
    { status: 503, reason: 'core_outdated' });
}
const isUnknownOp = r => /未知 op|unknown op|unsupported op/i.test((r && (r.error || r.hint)) || '');
// 调 core 新 op：无二进制/进程失败/未知 op → 503 core_outdated；
// core 业务拒绝（校验/降级等）原样抛其 status/hint，不吞不改口径。
async function callCoreOp(reqObj, timeoutMs, what) {
  if (!coreBin()) throw coreOutdated(what);
  let r;
  try { r = await callCore(reqObj, timeoutMs); }
  catch (e) { throw coreOutdated(what + '（' + e.message + '）'); }
  if (!r || !r.ok) {
    if (isUnknownOp(r)) throw coreOutdated(what);
    throw Object.assign(new Error((r && (r.hint || r.error)) || (what + '失败')),
      { status: (r && r.status) || 400, ...((r && r.reason) ? { reason: r.reason } : {}) });
  }
  return r;
}
function normText(t){return String(t).toLowerCase().replace(/[\s，。！？；：、,.!?;:'"“”‘’「」『』()（）]/g,'')}
function splitSentences(text){
  return String(text).split(/(?<=[。！？!?；;])\s*|\n+/).map(x=>x.trim()).filter(x=>x.length>=4);
}
// 提炼：sidecar 查消息/已有正文/链尾父节点，core 做去重与总结，
// sidecar 生成 id、按 parentIndex 串 parent、落库并做 SLC 分层重排。
async function extractNodes(sessionId) {
  const messages = db.prepare('SELECT role,text,created FROM messages WHERE session_id=? ORDER BY id').all(sessionId);
  const existingBodies = db.prepare('SELECT body FROM nodes WHERE session_id=?').all(sessionId).map(r => r.body);
  const parentId = db.prepare('SELECT id FROM nodes WHERE session_id=? ORDER BY created DESC, rowid DESC LIMIT 1')
    .get(sessionId)?.id || null;
  const r = await callCoreOp({ op: 'memory.extract', sessionId, messages, existingBodies, parentId },
    30000, '记忆提炼');
  const made = [], madeIds = [];
  (Array.isArray(r.nodes) ? r.nodes : []).forEach((n, i) => {
    const parent = Number.isInteger(n.parentIndex) && n.parentIndex >= 0 && madeIds[n.parentIndex]
      ? madeIds[n.parentIndex] : (i === 0 ? parentId : madeIds[i - 1]);
    const node = {
      id: uid(), session_id: sessionId,
      title: String(n.title || ''), body: String(n.body || ''),
      kind: String(n.kind || 'RAG 语义点'),
      tags: JSON.stringify(Array.isArray(n.tags) ? n.tags.map(String) : []),
      sem_keys: JSON.stringify(Array.isArray(n.sem_keys) ? n.sem_keys.map(String)
        : Array.isArray(n.keys) ? n.keys.map(String) : []),
      score: Number.isFinite(+n.score) ? Math.round(+n.score) : 0,
      layer: /^L[123]$/.test(n.layer || '') ? n.layer : 'L1',
      parent: parent || null,
      created: Number.isFinite(+n.created) && +n.created ? +n.created : Date.now(),
    };
    db.prepare(`INSERT INTO nodes(id,session_id,title,body,kind,tags,sem_keys,score,layer,parent,created)
VALUES(@id,@session_id,@title,@body,@kind,@tags,@sem_keys,@score,@layer,@parent,@created)`).run(node);
    made.push(node); madeIds.push(node.id);
  });
  const ranked = db.prepare(
    'SELECT id, layer FROM nodes WHERE session_id=? ORDER BY created DESC, rowid DESC').all(sessionId);
  const layerOf = new Map();
  let layerChanged = false;
  ranked.forEach((n, rank) => {
    const layer = rank < 4 ? 'L1' : rank < 12 ? 'L2' : 'L3';
    layerOf.set(n.id, layer);
    if (layer !== n.layer) { db.prepare('UPDATE nodes SET layer=? WHERE id=?').run(layer, n.id); layerChanged = true; }
  });
  for (const n of made) n.layer = layerOf.get(n.id) || n.layer;
  if (made.length || layerChanged) bumpNodes();
  return made;
}
// 语义修改标题：core memory.summarize {text,role} → {title,...}
async function summarizeViaCore(text, role) {
  return callCoreOp({ op: 'memory.summarize', text: String(text || ''), role: role || 'user' },
    15000, '记忆总结');
}
// 远程 embedding 配置只读判定（env/kv）：core 暂不支持远程向量，
// 配置了也走 Rust 本地向量并在结果 embedHint 如实标注待迁，不走 JS 检索。
function embeddingConfig() {
  const provider = process.env.MEMCHAIN_EMBEDDING_PROVIDER || kvGet('embedding-provider') || '';
  const model = process.env.MEMCHAIN_EMBEDDING_MODEL || kvGet('embedding-model') || '';
  return provider && model ? { provider, model } : null;
}
// SLC 预取/加成记账（sidecar 保留最小必要）：命中沿因果链预取相邻节点，
// 预取条目被后续查询实际返回才记命中并消费；加成与统计分离、分档衰减。
const slcPrefetch = new Map(); // nodeId -> { born: 预取时的查询序号 }
const slcBoost = new Map(); // nodeId -> { born: 查询序号, w: 初始乘子 }
const slcStats = { queries: 0, prefetchAdded: 0, prefetchHits: 0, prefetchHitQueries: 0,
  prefetchExpired: 0, layerHits: { L1: 0, L2: 0, L3: 0 } };
const PREFETCH_TTL_QUERIES = 50;
const PREFETCH_MAX = 2000;
const boostOf = (id, queries = slcStats.queries) => {
  const e = slcBoost.get(id);
  if (!e) return 1;
  const age = Math.max(0, queries - e.born);
  return 1 + ((e.w || 1.05) - 1) * Math.pow(0.82, age);
};
// 语料瘦身版：只查作用域内 nodes + byId/childrenOf（供 core 检索传参
// 与 SLC 邻居记账），不再建 JS 索引（df/tf/向量都在 Rust core）。
let nodesVersion = 0;
const corpusCache = new Map(); // scopeKey -> corpus
function bumpNodes() { nodesVersion++; corpusCache.clear(); }
function corpusOf(sessionIds) {
  const key = sessionIds ? [...sessionIds].sort().join(',') : '*';
  let c = corpusCache.get(key);
  if (c && c.version === nodesVersion) return c;
  const all = db.prepare('SELECT * FROM nodes ORDER BY created DESC LIMIT 4000').all();
  const nodes = sessionIds ? all.filter(n => sessionIds.has(n.session_id)) : all;
  const byId = new Map(nodes.map(n => [n.id, n]));
  const childrenOf = new Map();
  for (const n of nodes) if (n.parent && byId.has(n.parent)) {
    if (!childrenOf.has(n.parent)) childrenOf.set(n.parent, []);
    childrenOf.get(n.parent).push(n.id);
  }
  for (const kids of childrenOf.values())
    kids.sort((x, y) => (byId.get(x).created || 0) - (byId.get(y).created || 0));
  c = { version: nodesVersion, nodes, byId, childrenOf };
  if (corpusCache.size > 64) corpusCache.clear();
  corpusCache.set(key, c);
  return c;
}
// ---------- 记错本落库（检索时拦截/纠正由 core memory.search 应用） ----------
let mistakesCache = null;
function listMistakes() {
  if (!mistakesCache)
    mistakesCache = db.prepare('SELECT * FROM mistakes ORDER BY created DESC LIMIT 2000').all();
  return mistakesCache;
}
function recordMistake({ nodeId = null, sessionId = null, wrong, correct = '', source = '' }) {
  wrong = String(wrong || '').trim(); correct = String(correct || '').trim();
  if (!wrong || normText(wrong) === normText(correct)) return null;
  const dup = db.prepare('SELECT id FROM mistakes WHERE node_id IS ? AND wrong=? AND correct=?')
    .get(nodeId, wrong, correct);
  if (dup) return null;
  const row = { id: 'mk-' + Date.now().toString(36) + randomBytes(3).toString('hex'),
    node_id: nodeId, session_id: sessionId, wrong, correct, source, created: Date.now() };
  db.prepare('INSERT INTO mistakes(id,node_id,session_id,wrong,correct,source,created) VALUES(?,?,?,?,?,?,?)')
    .run(row.id, row.node_id, row.session_id, row.wrong, row.correct, row.source, row.created);
  mistakesCache = null;
  return row;
}
// 修改前后句级 diff：被删/被改的旧句=错误，新增句=纠正；纯补充不记错
function recordEditMistake(node, newBody, source) {
  const oldBody = String(node.body || ''), next = String(newBody || '');
  if (normText(oldBody) === normText(next)) return null;
  const oldS = splitSentences(oldBody), newS = splitSentences(next);
  const newNorm = new Set(newS.map(normText)), oldNorm = new Set(oldS.map(normText));
  const wrongS = oldS.filter(x => !newNorm.has(normText(x)));
  const correctS = newS.filter(x => !oldNorm.has(normText(x)));
  if (!wrongS.length) return null; // 纯补充/追加不是记错
  return recordMistake({ nodeId: node.id, sessionId: node.session_id,
    wrong: wrongS.join(''), correct: correctS.join(''), source });
}
// SLC 记账尾段：层命中/预取真实命中/因果预取与加成计划。
function recordSearchOutcome(scored, corpus) {
  for (const h of scored) if (slcStats.layerHits[h.layer] != null) slcStats.layerHits[h.layer]++;
  const prefetchHitIds = scored.filter(h => slcPrefetch.has(h.id)).map(h => h.id);
  if (prefetchHitIds.length) {
    slcStats.prefetchHits += prefetchHitIds.length;
    slcStats.prefetchHitQueries++;
    for (const id of prefetchHitIds) slcPrefetch.delete(id);
  }
  const byId = corpus.byId;
  const childrenOf = corpus.childrenOf;
  const resultIds = new Set(scored.map(h => h.id));
  const neighborsOf = id => {
    const n = byId.get(id);
    return [...(n?.parent && byId.has(n.parent) ? [n.parent] : []), ...(childrenOf.get(id) || [])];
  };
  const boostPlan = new Map();
  const planBoost = (id, w) => { if ((boostPlan.get(id) || 0) < w) boostPlan.set(id, w); };
  scored.slice(0, 3).forEach((h, rankIdx) => {
    const w = [1.12, 1.05, 1.03][rankIdx];
    for (const id of neighborsOf(h.id)) planBoost(id, w);
    if (rankIdx === 0) for (const id of neighborsOf(h.id))
      for (const id2 of neighborsOf(id)) if (id2 !== h.id) planBoost(id2, 1.05);
  });
  for (const [id, w] of boostPlan) {
    slcBoost.delete(id); slcBoost.set(id, { born: slcStats.queries, w });
    if (!resultIds.has(id) && !slcPrefetch.has(id)) {
      slcPrefetch.set(id, { born: slcStats.queries });
      slcStats.prefetchAdded++;
    }
  }
  while (slcPrefetch.size > PREFETCH_MAX) {
    slcPrefetch.delete(slcPrefetch.keys().next().value);
    slcStats.prefetchExpired++;
  }
  while (slcBoost.size > PREFETCH_MAX) slcBoost.delete(slcBoost.keys().next().value);
}
// 记忆检索唯一路径：core memory.search（传作用域内 nodes + 记错本 +
// query + SLC 加成/预取状态）。失败抛 503 人话错误，不降级 JS 副本。
// 配置远程 embedding 时仍走 Rust 本地向量，结果标注 embedHint 待迁。
async function searchMemoryViaRust(q, limit, sessionIds, mode) {
  const corpus = corpusOf(sessionIds);
  const qStr = String(q || '').slice(0, 8000);
  const limitNum = Number.isFinite(+limit) ? Math.max(0, Math.min(200, Math.floor(+limit))) : 8;
  const counted = !!(corpus.nodes.length && qStr && limitNum);
  const boosts = {};
  if (counted) for (const id of slcBoost.keys()) boosts[id] = boostOf(id, slcStats.queries + 1);
  const r = await callCoreOp({ op: 'memory.search', query: qStr, limit: limitNum, mode,
    nodes: corpus.nodes, mistakes: listMistakes(),
    sessionIds: sessionIds ? [...sessionIds] : null,
    boosts,
    prefetchIds: [...slcPrefetch].filter(([, e]) =>
      slcStats.queries + 1 - e.born <= PREFETCH_TTL_QUERIES).map(([id]) => id) },
    15000, '记忆检索');
  if (!Array.isArray(r.results))
    throw Object.assign(new Error('Rust 核心记忆检索返回异常（无 results），请安装最新版忆链安装包后重试'),
      { status: 503, reason: 'core_outdated' });
  if (counted) {
    slcStats.queries++;
    for (const [id, e] of slcPrefetch)
      if (slcStats.queries - e.born > PREFETCH_TTL_QUERIES) { slcPrefetch.delete(id); slcStats.prefetchExpired++; }
    recordSearchOutcome(r.results, corpus);
  }
  const embedCfg = mode !== 'bm25' ? embeddingConfig() : null;
  if (!embedCfg) return { results: r.results };
  const embedHint = '已配置远程 embedding（' + embedCfg.provider + '/' + embedCfg.model +
    '），远程向量待迁入 Rust 核心，本次走 Rust 本地向量（vecSrc=local）';
  return { embedHint, results: r.results.map(x => ({ ...x, vecSrc: 'local', embedHint })) };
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
const r = await callCore({ op: 'chat.complete', providerId, model, baseUrl: base, apiKey: key,
  messages, temperature: opts.temperature }, opts.timeout || 130000);
if (!r.ok) throw Object.assign(new Error(r.hint || r.error || '模型调用失败'), { status: r.status || 502 });
return { text: r.text || '', usage: r.usage || null, raw: r};
}
function parseSlot(s) { // "provider / model"
const i = String(s || '').indexOf(' / ');
return i < 0? null: { providerId: s.slice(0, i), model: s.slice(i + 3)};
}

// ---------- 提示词优化：core prompt.optimize（意图/槽位/结构化模板） ----------
// JS 副本已删除；无模型时走 Rust 本地规则，有模型时路由再走 Self-Refine。
async function localOptimizePrompt(text) {
  const r = await callCoreOp({ op: 'prompt.optimize', text: String(text || '') }, 15000, '提示词优化');
  if (!r.optimized)
    throw Object.assign(new Error('Rust 核心提示词优化返回异常，请安装最新版忆链安装包后重试'),
      { status: 503, reason: 'core_outdated' });
  return { optimized: r.optimized, intent: r.intent || '完成任务',
    goal: r.goal || r.slots?.goal || String(text || '').trim(),
    constraints: r.constraints || r.slots?.constraints || [],
    format: r.format || r.slots?.format || '' };
}

// ---------- 语音上下文偏置（contextual biasing / 热词） ----------
// 依据：Whisper/OpenAI 转写 prompt 作前文上下文偏置专有名词拼写
// （developers.openai.com Whisper prompting guide，prompt 上限 224 token）；
// Deepgram keyterm / AssemblyAI keyterms_prompt 同理。浏览器 Web Speech
// 识别走厂商服务器（MDN），无热词入口且会 network 连不上，故录音存音频
// 后优先走厂商转写接口带热词 prompt，无接口回退浏览器结果+词表纠错。
const VOICE_FIXED_TERMS = ['忆链','MemChain','链式记忆控制台','TAG','RAG','SLC','记错本','提示词优化','多智能体协同','DeepSeek','DSH','凌盾研习社','济南职业学院'];
const VOICE_VARIANTS = {
  '忆链': ['记忆链','一链','意链','亿链','易链','忆练'],
  'MemChain': ['mem chain','memory chain','梦chain','memchain'],
  '链式记忆控制台': ['链式控制台','链式记忆控制太'],
  '记错本': ['记错版','记错表'],
  '提示词优化': ['提示词优话','提示词油画'],
  '多智能体协同': ['多智能体鞋同','多智能体协通'],
  '凌盾研习社': ['凌盾研习射','灵盾研习社'],
};
function voiceHotwords({ sessionId, context, extra } = {}) {
  const terms = [...VOICE_FIXED_TERMS];
  const push = t => { t = String(t || '').trim(); if (t.length >= 2 && t.length <= 24 && !terms.includes(t)) terms.push(t); };
  (Array.isArray(extra) ? extra : []).forEach(push);
  const texts = [String(context || '')];
  if (sessionId) {
    const sess = db.prepare('SELECT title FROM sessions WHERE id=?').get(sessionId);
    if (sess?.title) texts.push(sess.title);
    db.prepare('SELECT text FROM messages WHERE session_id=? ORDER BY id DESC LIMIT 12').all(sessionId)
      .forEach(m => texts.push(m.text));
    const scope = memoryScopeOf(sessionId);
    const nodes = db.prepare('SELECT session_id,title,tags,sem_keys FROM nodes ORDER BY created DESC LIMIT 300').all()
      .filter(n => !scope || scope.has(n.session_id)).slice(0, 40);
    for (const n of nodes) {
      try { JSON.parse(n.tags || '[]').forEach(push); } catch {}
      try { JSON.parse(n.sem_keys || '[]').forEach(push); } catch {}
    }
  }
  for (const t of texts) {
    for (const m of String(t).matchAll(/[《「“"]([^》」”"]{2,16})[》」”"]/g)) push(m[1]);
    for (const m of String(t).matchAll(/[A-Za-z][A-Za-z0-9_-]{2,20}/g)) push(m[0]);
  }
  return terms.slice(0, 40);
}
function correctVoiceText(text, hotwords = []) {
  let out = String(text || ''); const fixes = [];
  for (const [term, vars] of Object.entries(VOICE_VARIANTS)) {
    for (const v of vars) if (out.includes(v)) { out = out.split(v).join(term); fixes.push(v + '→' + term); }
  }
  return { text: out, fixes };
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
// 会话表与前端镜像合并（镜像可能还没同步到新会话，不能因此把范围放空/放全）
const byId = new Map(db.prepare('SELECT id,parent FROM sessions').all().map(x => [x.id, x]));
for (const x of st?.sessions || []) byId.set(x.id, x);
// 指定了 sessionId 却查无此会话：范围为空，绝不能退回 null=全局检索
// （实测未知/未同步会话能搜到所有会话的记忆，隔离被击穿）
if (!byId.has(sessionId)) return new Set();
const scope = new Set();
let cur = byId.get(sessionId), guard = 0;
while (cur && guard++ < 50) { scope.add(cur.id); cur = cur.parent? byId.get(cur.parent): null;}
// 共享组两处来源都要认：前端镜像 shareGroups + /api/share/organize 落的 kv share-groups
let kvGroups = [];
try { kvGroups = JSON.parse(kvGet('share-groups') || '[]'); } catch {}
for (const g of [...(st?.shareGroups || []), ...kvGroups])
if ((g.members || []).includes(sessionId)) g.members.forEach(id => scope.add(id));
return scope;
}
// ---------- 热更新 + 本地文件/命令（权限档控制） ----------
// 热更新文件集：sidecar/server.mjs + frontend-dist/**（React 构建产物），
// 数据目录（SQLite/凭据/备份）永不触碰。落地/备份/journal/回滚/冒烟已迁
// Rust core 的 update.apply/rollback/recover，sidecar 只做多镜像择新、
// 包下载校验与 kv 落点；旧包 frontend/index.html 仍在白名单兼容落地。
const UPDATE_LEGACY_FILES = new Set(['frontend/index.html', 'sidecar/server.mjs']);
function isUpdateRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\\') || rel.startsWith('/')) return false;
  if (UPDATE_LEGACY_FILES.has(rel)) return true;
  if (!rel.startsWith('frontend-dist/')) return false;
  const parts = rel.split('/');
  return parts.length >= 2 && parts.every(p => p && p !== '.' && p !== '..' &&
    /^[A-Za-z0-9._-]+$/.test(p));
}
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const SHA_RE = /^[0-9a-f]{64}$/i;
const updateDisabled = () => process.env.MEMCHAIN_DISABLE_UPDATE === '1';
function cmpVer(a,b){const x=String(a).split('.').map(n=>parseInt(n,10)||0),y=String(b).split('.').map(n=>parseInt(n,10)||0);
  for(let i=0;i<3;i++){if((x[i]||0)!==(y[i]||0))return (x[i]||0)-(y[i]||0)}return 0}
const curVersion = () => kvGet('app-version') || VERSION;
function updateSourceUrl(){
  // 优先级：环境变量直填 > 设置里保存的仓库/地址 > 默认 GitHub 仓库
  return updateUrlEnv || kvGet('update-url') || updateUrlDefault;
}
// 更新源多路兜底：raw.githubusercontent.com 在部分网络（移动热点/校园网）
// 常连不上或超时，是自动更新失败主因；同一仓库再走 jsDelivr 等 CDN 镜像。
// 包文件 sha256 校验兜底，镜像给旧/坏文件会被拒并换下一路。
function updateSources(){
  // 自定义多源（逗号分隔 manifest 地址）：测试/自建镜像用
  if(process.env.MEMCHAIN_UPDATE_SOURCES)
    return process.env.MEMCHAIN_UPDATE_SOURCES.split(',').map(x=>x.trim()).filter(Boolean);
  const primary=updateSourceUrl();
  if(!primary) return [];
  const list=[primary];
  const m=primary.match(/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/);
  if(m){
    const [,owner,repo,branch,path]=m;
    list.push('https://cdn.jsdelivr.net/gh/'+owner+'/'+repo+'@'+branch+'/'+path);
    list.push('https://gcore.jsdelivr.net/gh/'+owner+'/'+repo+'@'+branch+'/'+path);
    list.push('https://fastly.jsdelivr.net/gh/'+owner+'/'+repo+'@'+branch+'/'+path);
    list.push('https://cdn.statically.io/gh/'+owner+'/'+repo+'/'+branch+'/'+path);
  }
  return [...new Set(list)];
}
function plainUpdateError(e){
  const code=e?.cause?.code||e?.code||'';
  const msg=String(e?.message||e||'');
  if(/timeout|aborted/i.test(msg)||code==='UND_ERR_CONNECT_TIMEOUT')
    return '连更新源超时（网络慢或更新源被拦），已自动换镜像重试；还不行检查网络后到设置→关于点「检查」重试';
  if(/fetch failed/i.test(msg)||['ENOTFOUND','ECONNRESET','ECONNREFUSED','EAI_AGAIN','UND_ERR_SOCKET'].includes(code))
    return '连不上更新源（'+(code||'网络错误')+'，raw.githubusercontent.com 在当前网络可能被拦），已自动换镜像重试；还不行换个网络或到设置→关于点「检查」重试';
  if(/校验失败|版本确认失败|语法错误|冒烟|不一致/.test(msg)) return msg+'；多半是镜像缓存还没同步，稍后自动重试';
  if(/返回 404|失败 404/.test(msg)) return '更新源上还没有这个版本文件（404，刚推送时镜像同步有延迟），稍后自动重试';
  if(/EPERM|EACCES|EBUSY/.test(msg+code))
    return '更新文件被占用或没写入权限（杀毒软件可能在拦截），已保持旧版；关掉杀毒拦截或重启软件后到设置→关于点「检查」重试。原始错误：'+msg;
  return msg;
}
// 限额下载：镜像/劫持页面给超大响应不能把内存打爆；带 cache-bust 绕 CDN 旧缓存
async function fetchCapped(url, {timeout=15000, maxBytes=1<<20}={}){
  const bust=url+(url.includes('?')?'&':'?')+'t='+Date.now();
  const r=await fetch(bust,{signal:AbortSignal.timeout(timeout),
    headers:{'cache-control':'no-cache'}});
  if(!r.ok) throw new Error('更新源返回 '+r.status);
  const chunks=[]; let total=0;
  for await (const c of r.body){
    total+=c.length;
    if(total>maxBytes) throw new Error('更新响应过大（超过 '+Math.round(maxBytes/1048576)+'MB），已拒绝');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
function validateManifest(m){
  if(!m||typeof m!=='object'||!SEMVER_RE.test(m.version||''))
    throw new Error('更新源返回内容不对（manifest 版本号不合法）');
  if(m.files){ // 兼容旧格式：逐文件地址+sha，缺一不可
    const entries=Object.entries(m.files);
    if(!entries.length) throw new Error('更新源返回内容不对（manifest 文件清单为空）');
    for(const [rel,f] of entries){
      if(!isUpdateRel(rel)) throw new Error('更新源返回内容不对（manifest 含不允许的文件：'+rel+'）');
      if(!f||typeof f.url!=='string'||!SHA_RE.test(f.sha256||''))
        throw new Error('更新源返回内容不对（manifest 缺文件地址或 sha256：'+rel+'）');
    }
  }else{
    if(typeof m.packageUrl!=='string'||!m.packageUrl)
      throw new Error('更新源返回内容不对（manifest 缺 packageUrl）');
    if(!SHA_RE.test(m.sha256||''))
      throw new Error('更新源返回内容不对（manifest 缺 sha256）');
  }
  return m;
}
// 候选 manifest 列表：多路镜像可能同版本不同包（同步进度不一、某路包坏死），
// 只认先到的一路会卡死在坏包上——候选逐个试下载/应用，任一成功即可。
async function fetchUpdateCandidates(){
  const sources=updateSources();
  if(!sources.length) return [];
  // 择新阈值：高于当前版且高于回滚钉住版才算真有更新。镜像 CDN 有同步延迟，
  // 先到的可能是旧 manifest——旧的不能挡住后面镜像的新版，继续找更新的；
  // raw 是源站（带 cache-bust），它说没更新就可信，不再逐个敲镜像。
  const ignore=kvGet('update-ignore-version');
  const threshold=ignore&&cmpVer(ignore,curVersion())>0?ignore:curVersion();
  const candidates=[],seen=new Set();
  let best=null,lastErr=null;
  for(const src of sources){
    try{
      const buf=await fetchCapped(src,{timeout:10000,maxBytes:256*1024});
      const m=validateManifest(JSON.parse(buf.toString('utf8')));
      m._src=src; m._sources=sources;
      if(cmpVer(m.version,threshold)>0){
        const key=m.version+'|'+(m.sha256||JSON.stringify(m.files||{}));
        if(!seen.has(key)){ seen.add(key); candidates.push(m); }
      }else{
        if(!best||cmpVer(m.version,best.version)>0) best=m;
        // 不再因 raw 说没更新就停：raw CDN 实测会缓存旧 manifest（带 cache-bust 仍旧），
        // 必须把镜像都问完择新，否则新版推上去软件看不见（Avery 2026-12-23 折叠未到）。
      }
    }catch(e){ lastErr=e; }
  }
  if(candidates.length)
    return candidates.sort((a,b)=>cmpVer(b.version,a.version));
  if(best) return [best];
  throw new Error(plainUpdateError(lastErr));
}
async function fetchUpdateManifest(){
  const list=await fetchUpdateCandidates();
  return list[0]||null;
}
// manifest: {version, packageUrl, sha256, notes}（packageUrl 相对 manifest 解析，
// 指向代码包 JSON：{version, files:{path:{content,encoding,sha256}}}）
async function downloadUpdatePackage(m){
  const bases=[m._src,...(m._sources||updateSources()).filter(x=>x!==m._src)];
  let lastErr=null;
  for(const base of bases){
    try{
      let pkg;
      if(m.files){ // 兼容旧格式，逐文件下载并先验 sha，坏了换下一路镜像
        pkg={version:m.version,files:{}};
        for(const [rel,f] of Object.entries(m.files)){
          const buf=await fetchCapped(new URL(f.url,base).href,{timeout:60000,maxBytes:12<<20});
          if(createHash('sha256').update(buf).digest('hex')!==f.sha256.toLowerCase())
            throw new Error(rel+' 校验失败（sha256 不一致），已拒绝更新');
          pkg.files[rel]={content:buf.toString('base64'),encoding:'base64',sha256:f.sha256};
        }
      }else{
        const buf=await fetchCapped(new URL(m.packageUrl,base).href,{timeout:60000,maxBytes:24<<20});
        const digest=createHash('sha256').update(buf).digest('hex');
        if(digest!==m.sha256.toLowerCase())
          throw new Error('更新包校验失败（sha256 不一致），已拒绝更新');
        pkg=JSON.parse(buf.toString('utf8'));
      }
      // 包内版本必须与 manifest 一致，否则装完版本号对不上、每轮重复下载同一包
      if(!pkg||pkg.version!==m.version)
        throw new Error('更新包版本确认失败（manifest '+m.version+'，包内 '+(pkg?.version||'无')+'），已拒绝更新');
      if(!pkg.files||!Object.keys(pkg.files).length)
        throw new Error('更新包为空，已拒绝更新');
      return pkg;
    }catch(e){ lastErr=e; }
  }
  throw new Error(plainUpdateError(lastErr));
}
const updateChannel=()=>kvGet('update-channel')||'debug'; // 默认调试通道：实时同步
let updateBusy=false, updateQueued=false, updateFailCount=0, applyBusy=false;
function recordUpdateError(hint){
  // 同一失败只记一次事件（界面只弹一次），状态里仍保留最近失败信息
  kvSet('update-last-error',JSON.stringify({hint,at:Date.now(),fails:updateFailCount}));
  let prev=null; try{ prev=JSON.parse(kvGet('update-event')||'null'); }catch{}
  if(prev&&prev.type==='error'&&prev.hint===hint&&Date.now()-prev.at<10*60e3) return;
  kvSet('update-event',JSON.stringify({type:'error',hint,at:Date.now()}));
}
// 坏版本 memo：同一版本+同一包 sha 失败后退避期内不再重复下载（不刷屏不打爆镜像）；
// 发布方原地修包（sha 变）或发新版则立即重试，不被 memo 挡住。
function failedMemos(){
  try{ const v=JSON.parse(kvGet('update-failed')||'null');
    return Array.isArray(v)?v:(v?[v]:[]); }catch{ return []; }
}
function noteUpdateFailure(m,e){
  if(!m?.version) return;
  const list=failedMemos().filter(x=>Date.now()-x.at<24*60*60e3);
  const idx=list.findIndex(x=>x.version===m.version&&(x.sha256||'')===(m.sha256||''));
  const fails=idx>=0?(list[idx].fails||1)+1:1;
  const base=+(process.env.MEMCHAIN_UPDATE_RETRY_BASE_MS||0)||(updateChannel()==='debug'?15e3:60e3);
  const delay=Math.min(base*Math.pow(2,Math.min(fails-1,6)),10*60e3);
  const entry={version:m.version,sha256:m.sha256||'',fails,
    nextRetryAt:Date.now()+delay,hint:plainUpdateError(e),at:Date.now()};
  if(idx>=0) list[idx]=entry; else list.push(entry);
  kvSet('update-failed',JSON.stringify(list.slice(-8)));
}
async function autoUpdateTick(){
  if(updateDisabled()) return;
  if(updateBusy){ updateQueued=true; return; } // 忙时排队，当前轮结束立刻补跑（如刚切换通道）
  if(!updateSourceUrl()) return;
  updateBusy=true;
  try{
    const candidates=await fetchUpdateCandidates();
    kvSet('update-last-check',String(Date.now()));
    const m=candidates[0];
    if(!m||!m.version) return;
    kvSet('update-latest',JSON.stringify({version:m.version,notes:m.notes||'',at:Date.now()}));
    if(cmpVer(m.version,curVersion())<=0){ updateFailCount=0; return; }
    const ignore=kvGet('update-ignore-version');
    if(ignore && cmpVer(m.version,ignore)<=0){ updateFailCount=0; return; } // 回滚后钉住该版，不自动装回
    // 候选逐个试：一路镜像包坏死/未同步不挡其他路的好包
    let r=null,lastErr=null,tried=false;
    for(const cand of candidates){
      if(cmpVer(cand.version,curVersion())<=0) continue;
      const memo=failedMemos().find(x=>x.version===cand.version&&(x.sha256||'')===(cand.sha256||''));
      if(memo&&Date.now()<(memo.nextRetryAt||0))
        continue; // 坏版本退避中，去重不重复下载
      tried=true;
      try{
        const pkg=await downloadUpdatePackage(cand);
        r=await applyUpdate(pkg);
        break;
      }catch(e){ noteUpdateFailure(cand,e); lastErr=e; }
    }
    if(!r){ if(tried&&lastErr) throw lastErr; return; }
    updateFailCount=0; kvSet('update-last-error',''); kvSet('update-failed','');
    kvSet('update-event',JSON.stringify({type:'updated',version:r.version,
      notes:m.notes||'',confirmed:r.confirmed,at:Date.now()}));
    console.log('memchain auto-updated to',r.version);
    if(r.needRestart) restartSelf();
  }catch(e){
    updateFailCount++;
    recordUpdateError(plainUpdateError(e));
    console.log('memchain auto-update failed:',e.message);
  }finally{
    updateBusy=false;
    if(updateQueued){ updateQueued=false; setImmediate(()=>autoUpdateTick()); }
  }
}
function startUpdateLoop(){
  if(updateDisabled()) return;
  const pollBase=()=>+(process.env.MEMCHAIN_UPDATE_POLL_MS||0)||(updateChannel()==='debug'?10e3:30*60e3);
  const tick=async()=>{ await autoUpdateTick();
    // 连续失败退避：调试 10 秒→20→40…最长 5 分钟；正式 30 分钟起、最长 2 小时。
    // ±10% 抖动避免多机同刻敲更新源。
    const base=pollBase();
    const cap=updateChannel()==='debug'?Math.max(base,5*60e3):2*60*60e3;
    const delay=Math.min(base*Math.pow(2,Math.min(updateFailCount,5)),cap);
    setTimeout(tick, Math.round(delay*(0.9+Math.random()*0.2))); };
  setTimeout(tick, Math.min(3000,pollBase()));
}
// 更新落地/回滚：core update.apply / update.rollback（校验、冒烟、备份、
// journal、原子替换、读回验真都在 Rust）；kv 落点仍 sidecar 写，口径不变。
// core 不可用/旧 core 无此 op → 503 core_outdated 提示重装，不假装成功。
async function applyUpdate(pkg, opts = {}) {
  if (applyBusy) throw Object.assign(new Error('已有更新正在进行，请稍候再试'), { status: 409 });
  applyBusy = true;
  try {
    const cur = curVersion();
    const r = await callCoreOp({ op: 'update.apply', pkg, currentVersion: cur,
      allowDowngrade: !!opts.allowDowngrade, dataDir, appRoot,
      nodePath: process.execPath }, 180000, '热更新落地');
    const prevVersion = r.prevVersion ?? cur;
    kvSet('prev-app-version', prevVersion);
    kvSet('app-version', r.version);
    kvSet('last-backup', r.backupDir || '');
    if (r.needRestart) kvSet('update-pending', JSON.stringify(
      { version: r.version, prevVersion, backupDir: r.backupDir || '', at: r.at || Date.now() }));
    else kvSet('update-pending', '');
    return { version: r.version, prevVersion, files: r.files || [],
      backupDir: r.backupDir || '', needRestart: !!r.needRestart,
      confirmed: !!r.confirmed, at: r.at || Date.now() };
  } finally { applyBusy = false; }
}
async function rollbackUpdate() {
  if (applyBusy) throw Object.assign(new Error('已有更新正在进行，请稍候再试'), { status: 409 });
  const dir = kvGet('last-backup');
  if (!dir) throw Object.assign(new Error('没有可回滚的备份'), { status: 400 });
  applyBusy = true;
  try {
    const r = await callCoreOp({ op: 'update.rollback', lastBackupDir: dir,
      currentVersion: curVersion(), prevVersion: kvGet('prev-app-version') || '',
      codeVersion: VERSION, appRoot }, 120000, '更新回滚');
    kvSet('update-ignore-version', r.ignoreVersion ?? '');
    kvSet('app-version', r.version);
    kvSet('prev-app-version', '');
    kvSet('last-backup', '');
    kvSet('update-pending', '');
    kvSet('update-failed', '');
    return { version: r.version, fromVersion: r.fromVersion,
      needRestart: !!r.needRestart, ignoreVersion: r.ignoreVersion ?? '' };
  } finally { applyBusy = false; }
}
function restartSelf(){
  // 壳监管模式：直接退出，由壳看门狗拉起新版（避免自重启进程与壳监管冲突/双进程占端口）
  if (process.env.MEMCHAIN_SUPERVISED === '1') { setTimeout(()=>process.exit(75), 300); return; }
  const target=dunce(fileURLToPath(import.meta.url));
  const wrapper="setTimeout(()=>{require('child_process').spawn(process.execPath,"
    +"[process.argv[1]],{detached:true,stdio:'ignore',env:process.env}).unref()},900)";
  const child=spawn(process.execPath,['-e',wrapper,target],
    {detached:true, stdio:'ignore', env:process.env, cwd:process.cwd()});
  child.unref();
  setTimeout(()=>process.exit(0),300);
}
const permMode=()=>kvGet('perm-mode')||'workspace';
// ---------- Rust 核心（memchain-core）接入 ----------
// 文件/执行/沙箱/记忆/更新由 Rust 核心把关；health.core 如实标注核心是否就绪。
function coreBin() {
const exe = process.platform === 'win32' ? 'memchain-core.exe' : 'memchain-core';
// workspace 化后开发构建产物在根 target/release，排在旧 memchain-core/target
// 之前，避免陈旧二进制遮蔽新核心；打包形态仍认 core/ 与 sidecar 同目录。
// 显式指定 MEMCHAIN_CORE_BIN 即权威：指错就如实无核心，不悄悄换别的二进制
if (process.env.MEMCHAIN_CORE_BIN) {
  const pinned = dunce(process.env.MEMCHAIN_CORE_BIN);
  return existsSync(pinned) ? pinned : null;
}
const cands = [
  join(here, '..', 'target', 'release', exe),
  join(here, '..', 'memchain-core', 'target', 'release', exe),
  join(here, '..', 'core', exe), join(here, exe)].filter(Boolean);
return cands.find(c => existsSync(c)) || null;
}
// 长驻 core：单子进程逐行 JSON 请求/响应，串行队列避免响应错位；
// 崩溃/超时自动杀掉，下次调用重拉。消除每次 spawn+语料重建的进程开销。
let coreProc = null, coreBuf = '', coreWaiters = [], coreChain = Promise.resolve();
function ensureCore() {
  if (coreProc && !coreProc.killed) return coreProc;
  const bin = coreBin(); if (!bin) return null;
  const c = spawn(bin, [], { env: process.env });
  coreProc = c; coreBuf = '';
  c.stdout.setEncoding('utf8');
  c.stdout.on('data', d => {
    coreBuf += d;
    let i;
    while ((i = coreBuf.indexOf('\n')) >= 0) {
      const line = coreBuf.slice(0, i); coreBuf = coreBuf.slice(i + 1);
      const w = coreWaiters[0]; if (!w) continue;
      let parsed; try { parsed = JSON.parse(line); }
      catch { coreWaiters.shift(); clearTimeout(w.timer); w.reject(new Error('Rust 核心返回异常：' + line.slice(0, 200))); continue; }
      if (w.onEvent && parsed.event && parsed.event !== 'done' && parsed.event !== 'error') { w.onEvent(parsed); continue; }
      coreWaiters.shift(); clearTimeout(w.timer); w.resolve(parsed);
    }
  });
  const die = e => {
    if (coreProc === c) coreProc = null;
    const ws = coreWaiters; coreWaiters = [];
    for (const w of ws) { clearTimeout(w.timer); w.reject(e || new Error('Rust 核心进程已退出')); }
  };
  c.on('error', die);
  c.on('close', () => die(new Error('Rust 核心进程已退出')));
  c.stderr.on('data', () => {});
  return c;
}
function callCore(reqObj, timeoutMs, onEvent) {
  const run = () => new Promise((resolve2, reject) => {
    const c = ensureCore(); if (!c) return reject(new Error('no core'));
    const timer = setTimeout(() => {
      coreWaiters = coreWaiters.filter(w => w.timer !== timer);
      try { c.kill(); } catch {}
      if (coreProc === c) coreProc = null;
      reject(new Error('Rust 核心响应超时'));
    }, timeoutMs ?? Math.min(130000, (reqObj.timeoutMs || 30000) + 10000));
    coreWaiters.push({ resolve: resolve2, reject, timer, onEvent });
    c.stdin.write(JSON.stringify(reqObj) + '\n', e => {
      if (e) { clearTimeout(timer); coreWaiters = coreWaiters.filter(w => w.timer !== timer); reject(e); }
    });
  });
  const p = coreChain.then(run, run);
  coreChain = p.catch(() => {});
  return p;
}
// 返回 null 表示无核心（走 JS 降级）；核心拒绝时抛 403 平实错误
async function coreOp(reqObj) {
if (!coreBin()) return null;
const r = await callCore({ perm: permMode(), workspace: workspaceRoot, ...reqObj });
if (!r.ok) throw Object.assign(new Error(r.error || 'Rust 核心拒绝了这个操作'), { status: 403 });
return r;
}

// 纯逻辑 op 走 Rust crate（账号/更新/团队/插件），无核心或旧核心不支持时返回 null 走 JS 口径
async function coreLogic(reqObj){ try{ if(!coreBin()) return null; const r=await callCore(reqObj,3000); return r&&r.ok?r:null; }catch{ return null; } }
// 数据路由薄转发：会话/消息/节点/记错本 CRUD 已迁 Rust core 长驻服务
// （memchain-storage 与本进程同库读写），响应原样透传、字段契约在 Rust
// 侧对齐原路由；失败按 Rust 带的 status/hint 回。core 缺失/太旧明确
// 503 不假装成功：热更新只换 sidecar、不换 core，这批路由必须与新
// core 同包（安装包）发布，不能单独热更新。
async function coreData(op, payload) {
if (!coreBin()) return { status: 503, body: { ok: false, reason: 'core_missing',
  hint: 'Rust 核心组件未就绪，会话与记忆数据暂时读不了：请安装最新版忆链安装包后重试' } };
let r;
try { r = await callCore({ op, dbPath, ...payload }); }
catch (e) { return { status: 502, body: { ok: false, reason: 'core_error',
  hint: 'Rust 核心响应异常：' + e.message } }; }
if (!r.ok) {
  if (/未知 op/.test(r.error || '')) return { status: 503, body: { ok: false, reason: 'core_outdated',
    hint: 'Rust 核心版本太旧，不支持这批数据路由：请安装最新版忆链安装包（热更新换不了核心组件）' } };
  return { status: r.status || 500, body: { ok: false, hint: r.hint || r.error || '操作失败', ...(r.reason?{reason:r.reason}:{}) } };
}
return { status: 200, body: r };
}
async function coreRoute(res, op, payload, after) {
const { status, body } = await coreData(op, payload);
if (status === 200 && after) after();
return json(res, status, body);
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
// maxHeaderSize 放宽：记忆检索 GET 带中文查询时 URL 编码膨胀，默认 16KB
// 在约 2000 汉字查询时直接 431（实测），本地服务放宽到 64KB
const server = createServer({ maxHeaderSize: 65536 }, async (req, res) => {
const url = new URL(req.url, 'http://localhost');
const path = url.pathname;
try {
// 防跨站请求：写操作必须带同源界面加的自定义头；跨站 Origin 直接拒
if (path.startsWith('/api/') && req.method !== 'GET') {
  const origin = req.headers.origin;
  if (origin) { try { if (new URL(origin).host !== req.headers.host)
    return json(res, 403, { ok: false, hint: '跨站请求已拒绝' }); } catch {
    return json(res, 403, { ok: false, hint: '跨站请求已拒绝' }); } }
  if (req.headers['x-memchain-client'] !== '1')
    return json(res, 403, { ok: false, hint: '请求缺少忆链客户端标记，已拒绝（请从忆链界面操作）' });
}
if (path === '/api/health')
return json(res, 200, { ok: true, app: 'memchain', version: kvGet('app-version')||VERSION, codeVersion: VERSION, dbRecovered, pid: process.pid, instance: process.env.MEMCHAIN_INSTANCE || '', workspace: workspaceRoot, updateSource: !!updateSourceUrl(), channel: updateChannel(), mail: mailConfigured(), core: !!coreBin()});


// --- 发信通道配置（SMTP；授权码存本地凭据文件 0600，不回显、不进 DB） ---
if (path === '/api/mail/config' && req.method === 'GET') {
  const cfg = mailCfgCache || await loadMailCfg();
  return json(res, 200, { ok: true, configured: !!cfg,
    host: cfg?.host || 'smtp.qq.com', port: cfg?.port || 465, ssl: cfg ? cfg.ssl !== false : true,
    user: cfg?.user || '', from: cfg?.from || '',
    hint: cfg ? '发信通道已配置，注册验证码会真发到邮箱'
      : '未配置：服务器已预填（smtp.qq.com:465 SSL），只填发信邮箱和授权码保存一次即可' });
}
if (path === '/api/mail/config' && req.method === 'POST') {
  const b = await bodyJson(req);
  // 服务器预填：前端只送发信邮箱+授权码；host/port 仅高级覆盖时才传
  const prev = mailCfgCache || await loadMailCfg();
  const pass = String(b.pass || (prev && prev.user === String(b.user || '').trim() ? prev.pass : ''));
  if (!EMAIL_RE.test(b.user || '') || !pass)
    return json(res, 400, { ok: false, hint: '只填发信邮箱和授权码保存即可（授权码不是邮箱登录密码）' });
  const cfg = { host: String(b.host || 'smtp.qq.com').trim(), port: +(b.port || 465), ssl: b.ssl === false ? false : true,
    user: String(b.user).trim(), pass, from: String(b.from || b.user).trim() };
  await saveCred('__mail', JSON.stringify(cfg));
  mailCfgCache = cfg;
  return json(res, 200, { ok: true, configured: true, user: cfg.user,
    host: cfg.host, port: cfg.port, ssl: cfg.ssl !== false,
    hint: '已保存，重启软件也不用再填。点「发送测试邮件」确认能发出去' });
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
    hint: /535|auth/i.test(e.message)
      ? '发信失败：授权码不对或已失效，去 QQ 邮箱重新生成授权码再填'
      : '发信失败：' + e.message + '。检查授权码是否正确、SMTP 是否已开启' }); }
}
// --- 验证码/注册/登录（Rust core 薄转发；SMTP 发信仍 sidecar，code 不回 HTTP） ---
if (path === '/api/auth/send-code' && req.method === 'POST') {
const b = await bodyJson(req);
const mailOn = !!(mailCfgCache || await loadMailCfg());
const { status, body } = await coreData('auth.code.issue', { body: { email: b.email, mailConfigured: mailOn } });
if (status !== 200) return json(res, status, body);
const em = body.email, code = body.code;
try {
const r = await sendMail(em, code);
if (!r.ok) { await coreData('auth.code.revoke', { body: { email: em } }); return json(res, 503, r); }
return json(res, 200, { ok: true, expiresIn: 300, cooldown: 60,
  hint: '验证码已发到邮箱，5 分钟内有效' });
} catch (e) { await coreData('auth.code.revoke', { body: { email: em } });
return json(res, 502, { ok: false, reason: 'smtp_error',
  hint: /535|auth/i.test(e.message)
    ? '验证码没发出去：授权码不对或已失效，到设置 → 账号重新填授权码（去 QQ 邮箱重新生成）'
    : '验证码没发出去：' + e.message + '。检查授权码和 SMTP 是否开启，可先发测试邮件确认' }); }
}
if (path === '/api/auth/verify-code' && req.method === 'POST')
return await coreRoute(res, 'auth.code.verify', { body: await bodyJson(req) });
if (path === '/api/auth/register' && req.method === 'POST') {
const b = await bodyJson(req);
const mailOn = !!(mailCfgCache || await loadMailCfg());
return await coreRoute(res, 'auth.register', { body: { ...b, mailConfigured: mailOn } });
}
if (path === '/api/auth/login' && req.method === 'POST')
return await coreRoute(res, 'auth.login', { body: await bodyJson(req) });

// --- 会话/消息 CRUD（Rust core 薄转发，after 失效本地缓存） ---
if (path === '/api/sessions' && req.method === 'GET')
return await coreRoute(res, 'sessions.list', {});
if (path === '/api/sessions' && req.method === 'POST')
return await coreRoute(res, 'sessions.create', { body: await bodyJson(req) });
const sessMatch = path.match(/^\/api\/sessions\/([^/]+)$/);
if (sessMatch && req.method === 'PATCH')
return await coreRoute(res, 'sessions.patch', { id: sessMatch[1], body: await bodyJson(req) });
if (sessMatch && req.method === 'DELETE')
return await coreRoute(res, 'sessions.delete', { id: sessMatch[1] }, () => bumpNodes());
const msgMatch = path.match(/^\/api\/sessions\/([^/]+)\/messages$/);
if (msgMatch && req.method === 'GET')
return await coreRoute(res, 'messages.list', { sessionId: msgMatch[1] });
if (msgMatch && req.method === 'POST')
return await coreRoute(res, 'messages.post', { sessionId: msgMatch[1], body: await bodyJson(req) });

// --- 记忆节点（Rust core 薄转发） ---
if (path === '/api/memory/nodes' && req.method === 'GET')
return await coreRoute(res, 'nodes.list', { sessionId: url.searchParams.get('sessionId') });
const nodeMatch = path.match(/^\/api\/memory\/nodes\/([^/]+)$/);
if (nodeMatch && req.method === 'PATCH')
return await coreRoute(res, 'nodes.patch',
  { id: decodeURIComponent(nodeMatch[1]), body: await bodyJson(req) },
  () => { bumpNodes(); mistakesCache = null; }); // 编辑/记错立即失效检索缓存
if (nodeMatch && req.method === 'DELETE')
return await coreRoute(res, 'nodes.delete', { id: decodeURIComponent(nodeMatch[1]) },
  () => bumpNodes());
if (path === '/api/memory/extract' && req.method === 'POST') {
const { sessionId} = await bodyJson(req);
if (!sessionId) return json(res, 400, { ok: false, hint: '缺 sessionId'});
const made = await extractNodes(sessionId);
return json(res, 200, { ok: true, created: made.length, nodes: made});
}
// 语义修改记忆：有模型走大模型按指令改写；无模型本地规则降级并如实标注 engine


// --- 语音：热词 / 转写（带上下文偏置）/ 词表纠错 ---
if (path === '/api/voice/hotwords' && req.method === 'POST') {
const b = await bodyJson(req);
return json(res, 200, { ok: true, hotwords: voiceHotwords(b) });
}
if (path === '/api/voice/correct' && req.method === 'POST') {
const b = await bodyJson(req);
const hotwords = voiceHotwords(b);
const r = correctVoiceText(b.text, hotwords);
return json(res, 200, { ok: true, text: r.text, fixes: r.fixes, hotwords });
}
if (path === '/api/voice/transcribe' && req.method === 'POST') {
const b = await bodyJson(req);
if (!b.audioBase64) return json(res, 400, { ok: false, hint: '没有录音数据，再录一次' });
const slot = b.providerId ? { providerId: b.providerId } : parseSlot(b.slot);
if (!slot?.providerId) return json(res, 400, { ok: false, reason: 'no_provider',
  hint: '还没选模型提供商：先在设置 → 模型添加带转写（whisper）的提供商，语音才能走转写接口' });
const hotwords = voiceHotwords(b);
try {
  const { p, base, key} = await resolveProvider(slot.providerId);
  let models = []; try { models = JSON.parse(p.models || '[]'); } catch {}
  const r = await callCore({ op: 'voice.transcribe', providerId: slot.providerId, baseUrl: base,
    apiKey: key, models, audioBase64: b.audioBase64, mime: b.mime, context: b.context || '',
    hotwords }, 120000);
  if (!r.ok) return json(res, r.status || 502, { ok: false, reason: r.reason || 'stt_failed',
    hint: r.hint || r.error || '转写失败', hotwords });
  return json(res, 200, { ok: true, text: r.text, rawText: r.rawText, fixes: r.fixes || [],
    engine: 'provider-stt', model: r.model, hotwords: r.hotwords || hotwords, prompt: r.prompt });
} catch (e) {
  return json(res, e.status || 502, { ok: false, reason: e.reason || 'stt_failed', hint: e.message, hotwords });
}
}

if (path === '/api/prompt/optimize' && req.method === 'POST') {
const b = await bodyJson(req);
const text = String(b.text || '').trim();
if (!text) return json(res, 400, { ok: false, hint: '先在输入框写一句需求，再点优化' });
if (text.length > 4000) return json(res, 400, { ok: false, hint: '内容太长，先缩短到 4000 字以内再优化' });
const local = await localOptimizePrompt(text);
let engine = 'local-rules', note = 'Rust 本地规则结构化（无模型），优化结果可编辑后再发送';
let optimized = local.optimized;
const slot = b.providerId && b.model ? { providerId: b.providerId, model: b.model } : parseSlot(b.slot);
if (slot?.providerId && slot?.model) {
  try {
    const sys = '你是提示词优化器。把用户一句简单需求提炼成明确可执行的需求，只输出优化后的提示词本身，不要解释。' +
      '固定结构：【目标】一句话说清要什么；【背景】已知信息与上下文，没有就写结合对话上下文、不要编造；【具体要求】把简短需求展开成 3-5 条可执行要求；【验收标准】怎样算做好；' +
      '【约束】用户提到的限制、数量、语言、禁止项，没提到的不要编造，可写无额外约束；' +
      '【输出格式】期望的呈现方式。保留用户原意和所有数字/名称，不添加用户没说的事实。';
    const draft = await chatComplete(slot.providerId, slot.model, [
      { role: 'system', content: sys },
      { role: 'user', content: `意图初判：${local.intent}\n已抽取约束：${local.constraints.join('；') || '无'}\n用户原话：${text}` },
    ], { temperature: 0.3 });
    let out = String(draft.text || '').trim();
    if (!out) throw new Error('模型返回为空');
    // Self-Refine 一轮：按清单自检修订（目标明确/约束不丢/不编造/格式齐全）
    try {
      const refined = await chatComplete(slot.providerId, slot.model, [
        { role: 'system', content: sys + ' 现在按清单自检并修订下面这版：目标是否一句话明确、用户约束和数字是否全保留、是否编造了用户没说的信息、输出格式是否写清。只输出修订后的提示词。' },
        { role: 'user', content: `用户原话：${text}\n待修订版：\n${out}` },
      ], { temperature: 0.2 });
      const r2 = String(refined.text || '').trim();
      if (r2) out = r2;
    } catch { /* 自检失败保留草稿 */ }
    optimized = out.length >= Math.max(80, text.length * 2) ? out : out + '\n' + local.optimized;
    engine = 'model';
    note = `大模型 ${slot.model} 优化（意图识别+槽位填充+Self-Refine 自检一轮），可编辑后再发送`;
  } catch (e) {
    note = `模型优化失败（${e.message}），已降级本地规则结构化（不是大模型优化的）`;
  }
}
return json(res, 200, { ok: true, engine, note, intent: local.intent,
  slots: { goal: local.goal, constraints: local.constraints, format: local.format }, optimized });
}

if (path === '/api/memory/semantic-edit' && req.method === 'POST') {
const b = await bodyJson(req);
const instruction = String(b.instruction || '').trim();
if (!instruction) return json(res, 400, { ok: false, hint: '先输入修改指令，如「把预算改成 3000 元」' });
let node = b.nodeId ? db.prepare('SELECT * FROM nodes WHERE id=?').get(b.nodeId) : null;
if (!node && b.sessionId) node = db.prepare(
  'SELECT * FROM nodes WHERE session_id=? ORDER BY created DESC, rowid DESC LIMIT 1').get(b.sessionId);
if (!node) return json(res, 404, { ok: false, hint: '先在控制台单击选中一个节点再修改' });
let next = { title: node.title, body: node.body, kind: node.kind, score: node.score };
let tags; try { tags = JSON.parse(node.tags || '[]'); } catch { tags = []; }
let engine = 'local-rules', note = '未选模型，本地规则修改（不是大模型改的）';
const slot = b.providerId && b.model ? { providerId: b.providerId, model: b.model } : parseSlot(b.slot);
if (slot?.providerId && slot?.model) {
  try {
    const r = await chatComplete(slot.providerId, slot.model, [
      { role: 'system', content: '你是记忆编辑器。按用户指令语义修改一条记忆节点，只输出 JSON：{"title":"...","body":"...","tags":["..."],"breakthrough":false}。保留未被指令触及的关键信息（数字、名称、结论），不要编造。' },
      { role: 'user', content: `当前节点标题：${node.title}\n当前节点内容：${node.body}\n当前标签：${tags.join(',')}\n修改指令：${instruction}` }]);
    const m = String(r.text || '').match(/\{[\s\S]*\}/);
    const d = m ? JSON.parse(m[0]) : null;
    if (!d || typeof d.body !== 'string' || !d.body.trim()) throw new Error('模型返回格式不对');
    next.title = String(d.title || node.title).slice(0, 60);
    next.body = d.body.trim();
    if (Array.isArray(d.tags) && d.tags.length) tags = d.tags.map(String).slice(0, 6);
    if (d.breakthrough) { next.kind = 'TAG 突破点'; if (!tags.includes('突破')) tags.unshift('突破'); }
    engine = 'model'; note = `大模型 ${slot.model} 按语义修改`;
  } catch (e) {
    note = `模型修改失败（${e.message}），已降级本地规则（不是大模型改的）`;
  }
}
if (engine === 'local-rules') {
  let body = next.body, changed = false;
  const rep = instruction.match(/把(.+?)改成(.+?)(?:。|$)/) || instruction.match(/将(.+?)改为(.+?)(?:。|$)/);
  if (rep && body.includes(rep[1].trim())) { body = body.split(rep[1].trim()).join(rep[2].trim()); changed = true; }
  const setVal = instruction.match(/(.+?)(?:改成|改为|设为|更新为)\s*([0-9]+(?:\.[0-9]+)?\s*(?:元|%|个|条|次|天|秒|分钟|M|K)?)/);
  if (!changed && setVal) {
    const re = new RegExp('(' + setVal[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&').slice(-8) + '[^0-9]{0,6})[0-9]+(?:\\.[0-9]+)?\\s*(?:元|%|个|条|次|天|秒|分钟|M|K)?');
    if (re.test(body)) { body = body.replace(re, '$1' + setVal[2].trim()); changed = true; }
  }
  const add = instruction.match(/(?:补充|加上|追加|记住)[:：]?\s*(.+)/);
  if (add) { body = body.replace(/。?$/, '。') + add[1].trim().replace(/。?$/, '。'); changed = true; }
  const del = instruction.match(/(?:删除|去掉|移除)(.+?)(?:。|$)/);
  if (del && body.includes(del[1].trim())) { body = body.split(del[1].trim()).join(''); changed = true; }
  if (/突破/.test(instruction)) { next.kind = 'TAG 突破点'; if (!tags.includes('突破')) tags.unshift('突破'); changed = true; }
  if (!changed) return json(res, 422, { ok: false, engine, hint: '本地规则没听懂这条指令。试试「把X改成Y」「补充：…」，或在下方选一个模型做语义修改' });
  next.body = body;
  next.title = (await summarizeViaCore(body, 'user')).title || next.title;
}
const mistake = recordEditMistake(node, next.body,
  engine === 'model' ? '语义修改（大模型）' : '语义修改（本地规则）');
db.prepare('UPDATE nodes SET title=?,body=?,kind=?,tags=?,score=? WHERE id=?')
  .run(next.title, next.body, next.kind, JSON.stringify(tags),
    Math.max(node.score || 0, next.kind.includes('突破') ? 85 : 0), node.id);
bumpNodes(); // 修改后检索立即同步新内容
return json(res, 200, { ok: true, engine, note, mistake,
  node: db.prepare('SELECT * FROM nodes WHERE id=?').get(node.id) });
}

// --- 记错本：查看/搜索/否定记入/删除（Rust core 薄转发） ---
if (path === '/api/memory/mistakes' && req.method === 'GET')
return await coreRoute(res, 'mistakes.list',
  { q: url.searchParams.get('q') || '', sessionId: url.searchParams.get('sessionId') });
if (path === '/api/memory/mistakes' && req.method === 'POST')
return await coreRoute(res, 'mistakes.create', { body: await bodyJson(req) },
  () => { bumpNodes(); mistakesCache = null; });
const mistakeMatch = path.match(/^\/api\/memory\/mistakes\/([^/]+)$/);
if (mistakeMatch && req.method === 'DELETE')
return await coreRoute(res, 'mistakes.delete', { id: decodeURIComponent(mistakeMatch[1]) },
  () => { mistakesCache = null; });
if (path === '/api/memory/search' && req.method === 'GET') {
const sid = url.searchParams.get('sessionId');
const q = url.searchParams.get('q') || '';
const limit = url.searchParams.get('limit') ?? 8;
const scope = sid ? memoryScopeOf(sid) : null;
const mode = url.searchParams.get('mode') || 'hybrid';
// 唯一路径 Rust 记忆引擎；失败 503 人话错误（见 callCoreOp），不降级 JS。
const rust = await searchMemoryViaRust(q, limit, scope, mode);
return json(res, 200, { ok: true, engine: 'rust', results: rust.results,
  ...(rust.embedHint ? { embedHint: rust.embedHint } : {}) });
}
// SLC 状态与降级回收：L1 近期原文 / L2 摘要 / L3 索引；预算超限时先清 RAG、再压 L1 远端、最后压 L2
if (path === '/api/memory/slc' && req.method === 'GET') {
const rows = db.prepare('SELECT layer, COUNT(*) c, SUM(LENGTH(body)) bytes FROM nodes GROUP BY layer').all();
return json(res, 200, { ok: true, layers: rows, prefetchSize: slcPrefetch.size, stats: slcStats,
prefetchHitRate: slcStats.prefetchAdded ? +(slcStats.prefetchHits / slcStats.prefetchAdded).toFixed(4) : null,
budgetTokens: 1000000 });
}
if (path === '/api/memory/slc/rebalance' && req.method === 'POST')
return await coreRoute(res, 'memory.rebalance',
  { body: await bodyJson(req).catch(() => ({})) }, () => bumpNodes());

// --- 提供商配置（DB 部分 Rust core；密钥只进凭据文件，core 只见尾号） ---
if (path === '/api/providers' && req.method === 'GET')
return await coreRoute(res, 'providers.list', {});
if (path === '/api/providers' && req.method === 'POST') {
const { apiKey, ...rest } = await bodyJson(req);
const r = await coreData('providers.upsert', { body: { ...rest,
  ...(apiKey ? { keyTail: '…' + String(apiKey).slice(-4) } : {}) } });
if (r.status !== 200) return json(res, r.status, r.body);
if (apiKey) await saveCred(rest.id, apiKey);
return json(res, 200, { ok: true, keyStored: !!apiKey });
}
const provMatch = path.match(/^\/api\/providers\/([^/]+)$/);
if (provMatch && req.method === 'DELETE') {
const r = await coreData('providers.delete', { id: provMatch[1] });
if (r.status !== 200) return json(res, r.status, r.body);
const c = await loadCreds(); delete c[provMatch[1]];
await writeFile(credPath, JSON.stringify(c), { mode: 0o600 });
return json(res, 200, { ok: true });
}
// 拉取模型列表 / 测试连接（代理解决 CORS；真发请求验证密钥与地址）
// 表单填了地址/密钥按表单试；没填则用已存配置（编辑已有提供商时密钥
// 在凭据文件里，界面拿不到也不需要）；第三方目录提供商地址走内置目录。
async function probeModels(b) {
let base = (b.baseUrl || '').trim().replace(/\/+$/, ''), key = (b.apiKey || '').trim();
if (b.providerId) {
const p = db.prepare('SELECT * FROM providers WHERE id=?').get(b.providerId);
if (p) { base = base || baseUrlOf(p); key = key || await providerKey(b.providerId);}
if (!base) base = CATALOG_BASE[String(b.providerId).toLowerCase()] || '';
}
if (!base) return { ok: false, status: 400, reason: 'no_base_url',
hint: '没有 API 地址：第三方提供商选好厂商自动带内置地址，自定义的先填 API 地址' };
if (!/^https?:\/\//i.test(base)) return { ok: false, status: 400, reason: 'bad_base_url',
hint: 'API 地址不对，要以 http:// 或 https:// 开头，如 https://api.deepseek.com/v1' };
const t0 = Date.now();
let r;
try {
r = await fetch(base + '/models', {
headers: key ? { authorization: 'Bearer ' + key } : {},
signal: AbortSignal.timeout(20000),
});
} catch (e) {
const timeout = /timeout|abort/i.test(e.name + ' ' + e.message);
return { ok: false, status: 502, reason: timeout ? 'timeout' : 'network', baseUrl: base,
latencyMs: Date.now() - t0,
hint: timeout
? `连接超时（20 秒没回应）：地址 ${base} 可能不对，或网络到不了这个厂商，换个网络再试`
: `连不上 ${base}：检查 API 地址有没有写错、网络/代理是否能到这个厂商（${e.cause?.code || e.message}）` };
}
const latencyMs = Date.now() - t0;
const text = await r.text();
if (!r.ok) {
const why = r.status === 401 || r.status === 403
? '密钥不对或没权限：检查 API 密钥有没有复制完整、是不是这个厂商的密钥'
: r.status === 404
? '地址不对：这个地址下没有 /models 接口，检查 API 地址（通常以 /v1 结尾）'
: r.status === 429
? '被厂商限流了（请求太频繁或额度用完），等一会儿再试，或检查账号额度'
: r.status >= 500
? '厂商服务器出错，稍后再试'
: '厂商拒绝了请求';
return { ok: false, status: 502, reason: 'upstream_' + r.status, baseUrl: base, latencyMs,
hint: `连接失败（${r.status}）：${why}` };
}
let d;
try { d = JSON.parse(text); } catch {
return { ok: false, status: 502, reason: 'bad_response', baseUrl: base, latencyMs,
hint: '对方返回的不是模型列表：API 地址可能填成了网页地址，要填 OpenAI 兼容接口地址（通常以 /v1 结尾）' };
}
const models = [...new Set((d.data || d.models || [])
.map(m => (typeof m === 'string' ? m : m.id || m.name)).filter(Boolean))];
if (!models.length) return { ok: false, status: 502, reason: 'no_models', baseUrl: base, latencyMs,
hint: '连通了但对方没返回任何模型：检查这个密钥的账号下有没有开通模型，或 API 地址是不是 OpenAI 兼容接口' };
return { ok: true, models, modelCount: models.length, baseUrl: base, latencyMs };
}
if (path === '/api/models/fetch' && req.method === 'POST') {
const r = await probeModels(await bodyJson(req));
return json(res, r.ok ? 200 : r.status, r);
}
// 测试连接：同拉取，但可带 model 校验该模型是否存在；成功报模型数+延迟
if (path === '/api/providers/test' && req.method === 'POST') {
const b = await bodyJson(req);
const r = await probeModels(b);
if (!r.ok) return json(res, r.status, r);
const want = (b.model || '').trim();
if (want && !r.models.includes(want))
return json(res, 200, { ...r, ok: false, reason: 'model_not_found',
hint: `连接和密钥都正常（拉到 ${r.modelCount} 个模型），但没有模型「${want}」：从拉取列表里勾选，或核对模型 ID` });
return json(res, 200, { ...r,
hint: `连接成功：拉到 ${r.modelCount} 个模型，延迟 ${r.latencyMs}ms` });
}

// --- 模型对话（流式 SSE 转发） ---
if (path === '/api/chat' && req.method === 'POST') {
const b = await bodyJson(req);
const slot = b.providerId? { providerId: b.providerId, model: b.model}: parseSlot(b.slot);
if (!slot?.providerId ||!slot?.model)
return json(res, 400, { ok: false, hint: '还没选模型：到设置 → 模型添加提供商，再在对话框选模型'});
if (!Array.isArray(b.messages) ||!b.messages.length)
return json(res, 400, { ok: false, hint: '消息不能为空'});
// 注入相关记忆（SLC 裁剪：只取最相关 5 条，按层截断——L1 原文≤800 字、
// L2 摘要≤240 字、L3 索引≤80 字，注入总量≤4000 字，与历史规模/单条长度无关，
// 远在 1M 工作预算内；不全量塞窗口）
let messages = b.messages;
if (b.useMemory!== false) {
const lastUser = [...b.messages].reverse().find(m => m.role === 'user');
let hits = [];
if (lastUser) {
  const scope = memoryScopeOf(b.sessionId);
  hits = (await searchMemoryViaRust(lastUser.content, 5, scope, 'hybrid')).results;
}
if (hits.length) {
const capOf = layer => layer === 'L1' ? 800 : layer === 'L2' ? 240 : 80;
let used = 0; const lines = [];
for (const h of hits) {
  const body = String(h.body || '');
  const text = body.length > capOf(h.layer) ? body.slice(0, capOf(h.layer)) + '…' : body;
  const tTag = h.temporal === 'latest' ? '·最新版' : h.temporal === 'superseded' ? '·旧版已被更新取代' : '';
  const corr = h.correction
    ? `（记错本：曾记错「${h.correction.wrong}」，已纠正为下行内容，不要再用旧说法）` : '';
  const line = `- [${h.layer}·来源:${sessionTitle(h.session_id)}${tTag}] ${text}${corr}`;
  if (used + line.length > 4000) break;
  lines.push(line); used += line.length;
}
messages = [
{ role: 'system', content: '以下是与当前问题相关的长期记忆（TAG 链优先）：\n' + lines.join('\n')},
...b.messages];
}
}
const { base, key} = await resolveProvider(slot.providerId);
res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
'cache-control': 'no-store', connection: 'keep-alive'});
const sse = obj => res.write('data: ' + JSON.stringify(obj) + '\n\n');
try {
  const r = await callCore({ op: 'chat.complete', stream: true, providerId: slot.providerId,
    model: slot.model, baseUrl: base, apiKey: key, messages }, 190000,
    ev => { if (ev.event === 'delta' && ev.content)
      sse({ choices: [{ delta: { content: ev.content } }] }); });
  if (!r.ok) sse({ error: { message: r.hint || r.error || '模型调用失败' } });
} catch (e) { sse({ error: { message: e.message } }); }
res.write('data: [DONE]\n\n');
return res.end();
}

// --- 多智能体编排 ---
if (path === '/api/multi' && req.method === 'POST') {
const b = await bodyJson(req);
const slots = (b.slots || []).map(parseSlot);
if (!slots[0]) return json(res, 400, { ok: false, hint: '主智能体还没选模型：左侧「多智能体协同」里先选'});
if (!b.task) return json(res, 400, { ok: false, hint: '任务不能为空'});
const providers = [];
for (const sl of slots.filter(Boolean)) {
  if (providers.some(x => x.id === sl.providerId)) continue;
  const { base, key} = await resolveProvider(sl.providerId);
  providers.push({ id: sl.providerId, baseUrl: base, apiKey: key });
}
const r = await callCore({ op: 'multi.run', slots: b.slots, providers,
  mode: b.mode || 'auto', rounds: Math.min(5, Math.max(1, b.rounds || 2)), task: b.task }, 300000);
if (!r.ok) return json(res, r.status || 502, { ok: false, hint: r.hint || r.error || '多智能体运行失败' });
return json(res, 200, { ok: true, mode: r.mode, steps: r.steps || [], final: r.final || '' });
}

// --- 插件持久化 + 前端状态镜像（Rust core 薄转发） ---
if (path === '/api/plugins' && req.method === 'GET')
return await coreRoute(res, 'plugins.list', {});
if (path === '/api/plugins' && req.method === 'POST')
return await coreRoute(res, 'plugins.create', { body: await bodyJson(req) });
const plugMatch = path.match(/^\/api\/plugins\/([^/]+)$/);
if (plugMatch && req.method === 'DELETE')
return await coreRoute(res, 'plugins.delete', { name: decodeURIComponent(plugMatch[1]) });
if (path === '/api/state' && req.method === 'GET')
return await coreRoute(res, 'state.get', {});
if (path === '/api/state' && req.method === 'PUT')
return await coreRoute(res, 'state.put', { body: await bodyJson(req) }, () => bumpNodes());


// --- 记忆协同：多对话共享规整（Rust core 薄转发） ---
if (path === '/api/share/organize' && req.method === 'POST')
return await coreRoute(res, 'share.organize', { body: await bodyJson(req) }, () => bumpNodes());
const shareDel = path.match(/^\/api\/share\/([^/]+)$/);
if (shareDel && req.method === 'DELETE')
return await coreRoute(res, 'share.delete', { id: decodeURIComponent(shareDel[1]) });
if (path === '/api/share/groups' && req.method === 'GET')
return await coreRoute(res, 'share.groups', {});

// --- Skill：自动检测 / 指定路径导入 ---
if (path === '/api/skills/detect' && req.method === 'GET') {
const extra = (url.searchParams.get('dirs') || '').split(',').map(x => x.trim()).filter(Boolean);
return await coreRoute(res, 'skills.detect', { home: homedir(), dirs: extra });
}
if (path === '/api/skills/import' && req.method === 'POST') {
const b = await bodyJson(req);
if (!b.path) return json(res, 400, { ok: false, hint: '先选择或填写 Skill 路径'});
const st = await stat(b.path).catch(() => null);
if (!st) return json(res, 400, { ok: false, hint: '路径不存在：' + b.path});
return await coreRoute(res, 'skills.import', { path: b.path });
}

// --- MCP：可视化配置持久化 + 测试连接 ---
if (path === '/api/mcp/servers' && req.method === 'GET')
return await coreRoute(res, 'mcp.servers.get', {});
if (path === '/api/mcp/servers' && req.method === 'PUT')
return await coreRoute(res, 'mcp.servers.put', { body: await bodyJson(req) });
if (path === '/api/mcp/test' && req.method === 'POST') {
const b = await bodyJson(req);
return await coreRoute(res, 'mcp.test', { ...b, clientVersion: VERSION });
}


// --- 热更新 ---
if (path === '/api/update/check' && req.method === 'GET') {
  let manifest=null, err=null;
  try{ manifest=await fetchUpdateManifest(); kvSet('update-last-check',String(Date.now()));
    if(manifest?.version)kvSet('update-latest',JSON.stringify({version:manifest.version,notes:manifest.notes||'',at:Date.now()}));
  }catch(e){ err=plainUpdateError(e); kvSet('update-last-check',String(Date.now()));
    recordUpdateError(err); }
  return json(res,200,{ok:true,current:curVersion(),codeVersion:VERSION,
    latest:manifest?.version||null,lastCheckAt:Number(kvGet('update-last-check')||0)||null,
    hasUpdate:!!manifest&&cmpVer(manifest.version,curVersion())>0&&!(kvGet('update-ignore-version')&&cmpVer(manifest.version,kvGet('update-ignore-version'))<=0),
    channel:updateChannel(), notes:manifest?.notes||'',
    source:updateSourceUrl()||'未配置更新源（设置 MEMCHAIN_GITHUB_REPO=用户名/memchain）',
    sources:updateSources(),
    ...(err?{hint:'检查更新失败：'+err}:{})});
}
if (path === '/api/update/apply' && req.method === 'POST') {
  const b=await bodyJson(req);
  let pkg=b;
  if(b.fromUrl){
    const candidates=await fetchUpdateCandidates();
    const m=candidates[0];
    if(!m) return json(res,400,{ok:false,hint:'未配置更新源（MEMCHAIN_UPDATE_URL 或 MEMCHAIN_GITHUB_REPO）'});
    if(cmpVer(m.version,curVersion())<0)
      return json(res,400,{ok:false,hint:'更新源版本 '+m.version+' 低于当前 '+curVersion()+'，不降级'});
    // 候选逐个试下载，一路镜像包坏死不挡其他路
    let lastErr=null; pkg=null;
    for(const cand of candidates){
      try{ pkg=await downloadUpdatePackage(cand); break; }
      catch(e){ lastErr=e; }
    }
    if(!pkg) throw lastErr||new Error('下载更新包失败');
  }
  // 手动更新是用户明确意图：成功后才解除回滚钉版与坏版本 memo，
  // 失败时钉版保留，自动轮不会把刚回滚掉的坏版装回来。
  const r=await applyUpdate(pkg,{allowDowngrade:!!b.allowDowngrade});
  kvSet('update-ignore-version',''); kvSet('update-failed',''); kvSet('update-last-error','');
  kvSet('update-event',JSON.stringify({type:'updated',version:r.version,confirmed:r.confirmed,at:Date.now()}));
  json(res,200,{ok:true,...r,hint:r.needRestart?'已更新，服务自动重启，刷新页面即新版，数据保留':'已更新，刷新页面即新版，数据保留'});
  if(r.needRestart) restartSelf();
  return;
}
if (path === '/api/update/rollback' && req.method === 'POST') {
  const r=await rollbackUpdate();
  json(res,200,{ok:true,...r,hint:'已回滚到 '+r.version+' 并钉住 '+r.fromVersion+'（不会自动装回，想再装回点检查更新手动更新）'+(r.needRestart?'，服务自动重启':'，刷新页面即旧版')});
  if(r.needRestart) restartSelf();
  return;
}
if (path === '/api/update/channel' && req.method === 'GET')
  return json(res,200,{ok:true,channel:updateChannel(),source:updateSourceUrl(),sources:updateSources()});
if (path === '/api/update/channel' && req.method === 'PUT') {
  const b=await bodyJson(req);
  if(b.channel&&!['debug','stable'].includes(b.channel))
    return json(res,400,{ok:false,hint:'通道只能是 debug（调试，10 秒轮询）或 stable（正式，30 分钟轮询）'});
  if(b.channel) kvSet('update-channel',b.channel);
  if(b.repo) kvSet('update-url',
    'https://raw.githubusercontent.com/'+b.repo.replace(/^\/+|\/+$/g,'')+'/main/update/manifest.json');
  if(b.url!==undefined) kvSet('update-url',b.url);
  updateFailCount=0; kvSet('update-failed',''); // 用户主动切换：清退避与坏版本 memo，立刻补跑一轮
  autoUpdateTick();
  return json(res,200,{ok:true,channel:updateChannel(),source:updateSourceUrl(),sources:updateSources(),
    hint:'已切换到'+(updateChannel()==='debug'?'调试通道（10 秒轮询，自动更新）':'正式通道（30 分钟轮询，自动更新）')});
}
if (path === '/api/update/status' && req.method === 'GET'){
  const parseKv=k=>{ try{ return JSON.parse(kvGet(k)||'null'); }catch{ return null; } };
  return json(res,200,{ok:true,current:curVersion(),codeVersion:VERSION,
    channel:updateChannel(),source:updateSourceUrl(),sources:updateSources(),
    latest:parseKv('update-latest'),
    lastCheckAt:Number(kvGet('update-last-check')||0)||null,
    lastError:parseKv('update-last-error'),
    event:parseKv('update-event'),
    pending:parseKv('update-pending'),
    failed:failedMemos().slice(-1)[0]||null,
    ignoreVersion:kvGet('update-ignore-version')||null,
    prevVersion:kvGet('prev-app-version')||null,
    hasBackup:!!kvGet('last-backup')});
}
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
if (path === '/api/team/create' && req.method === 'POST')
return await coreRoute(res, 'team.create', { body: await bodyJson(req).catch(()=>({})) });
if (path === '/api/team/join' && req.method === 'POST')
return await coreRoute(res, 'team.join', { body: await bodyJson(req) });
if (path === '/api/team/push' && req.method === 'POST')
return await coreRoute(res, 'team.push', { body: await bodyJson(req) });
if (path === '/api/team/pull' && req.method === 'GET')
return await coreRoute(res, 'team.pull', { code: url.searchParams.get('code')||'', since: +(url.searchParams.get('since')||0) });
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
  return await coreRoute(res, 'plugin.load', { code: b.code, config: b.config || {} });
}


// --- React 前端补缺口新增路由（回退/建节点/任务/插件启停/团队镜像代理）---
// 与既有路由同库同契约；消息/节点表与 Rust core 同库读写（WAL），
// 写后 bumpNodes() 失效语料缓存，检索立即同步。
const truncateMatch = path.match(/^\/api\/sessions\/([^/]+)\/messages$/);
if (truncateMatch && req.method === 'DELETE') {
  const keep = Number(url.searchParams.get('keep'));
  if (!Number.isInteger(keep) || keep < 0)
    return json(res, 400, { ok: false, hint: 'keep 须为不小于 0 的整数' });
  const sid = decodeURIComponent(truncateMatch[1]);
  const rows = db.prepare('SELECT id FROM messages WHERE session_id=? ORDER BY id').all(sid);
  const doomed = rows.slice(keep).map(r => r.id);
  const del = db.prepare('DELETE FROM messages WHERE id=?');
  for (const id of doomed) del.run(id);
  db.prepare('UPDATE sessions SET updated=? WHERE id=?').run(Date.now(), sid);
  return json(res, 200, { ok: true, removed: doomed.length, remaining: rows.length - doomed.length });
}
if (path === '/api/memory/nodes' && req.method === 'POST') {
  const b = await bodyJson(req);
  if (!b.sessionId || !db.prepare('SELECT id FROM sessions WHERE id=?').get(b.sessionId))
    return json(res, 400, { ok: false, hint: '会话不存在，先选中一个对话再添加节点' });
  const title = String(b.title || '').trim();
  if (!title) return json(res, 400, { ok: false, hint: '节点标题不能为空' });
  const toArr = v => Array.isArray(v) ? v.map(String)
    : typeof v === 'string' ? v.split(/[,，]/).map(x => x.trim().replace(/^#/, '')).filter(Boolean) : [];
  const node = { id: 'n-' + Date.now().toString(36) + randomBytes(3).toString('hex'),
    session_id: b.sessionId, title: title.slice(0, 120), body: String(b.body || ''),
    kind: String(b.kind || '手动节点'), tags: JSON.stringify(toArr(b.tags)),
    sem_keys: JSON.stringify(toArr(b.keys ?? b.semKeys ?? b.sem_keys)),
    score: Number.isFinite(+b.score) ? Math.max(0, Math.min(100, Math.round(+b.score))) : 60,
    layer: ['L1', 'L2', 'L3'].includes(b.layer) ? b.layer : 'L1',
    parent: b.parent || null, created: Date.now() };
  db.prepare(`INSERT INTO nodes(id,session_id,title,body,kind,tags,sem_keys,score,layer,parent,created)
    VALUES(@id,@session_id,@title,@body,@kind,@tags,@sem_keys,@score,@layer,@parent,@created)`).run(node);
  bumpNodes();
  return json(res, 200, { ok: true, node });
}
if (path === '/api/tasks' && req.method === 'GET')
return await coreRoute(res, 'tasks.get', {});
if (path === '/api/tasks' && req.method === 'PUT')
return await coreRoute(res, 'tasks.put', { body: await bodyJson(req) });
const plugToggleMatch = path.match(/^\/api\/plugins\/([^/]+)$/);
if (plugToggleMatch && req.method === 'PATCH') {
  const b = await bodyJson(req);
  const name = decodeURIComponent(plugToggleMatch[1]);
  const r = db.prepare('UPDATE plugins SET enabled=? WHERE name=?')
    .run(b.enabled ? 1 : 0, name);
  if (!r.changes) return json(res, 404, { ok: false, hint: '插件不存在：' + name });
  return json(res, 200, { ok: true, name, enabled: !!b.enabled });
}
// 成员侧镜像代理：先在队长机登记加入（成员名单才有我），再拉事件含快照
// payload；不写 frontend-state，不冒充本机数据（与 sync-from 区分）。
if (path === '/api/team/mirror' && req.method === 'POST') {
  const b = await bodyJson(req);
  const base = String(b.captainUrl || '').replace(/\/$/, '');
  if (!/^https?:\/\/.+/.test(base) || !b.code)
    return json(res, 400, { ok: false, hint: '缺队长机地址或邀请码' });
  const joinR = await fetch(base + '/api/team/join', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify({ code: String(b.code), memberId: b.memberId || undefined }),
    signal: AbortSignal.timeout(10000) }).catch(e => { throw Object.assign(
      new Error('连不上队长机：' + e.message), { status: 502 }); });
  const joinD = await joinR.json().catch(() => ({}));
  if (!joinD.ok) return json(res, 502, { ok: false, hint: joinD.hint || '加入团队失败，邀请码不对或队长未建房' });
  const pullR = await fetch(base + '/api/team/pull?code=' + encodeURIComponent(b.code)
    + '&since=' + (+b.since || 0), { signal: AbortSignal.timeout(10000) });
  const d = await pullR.json().catch(() => ({}));
  if (!d.ok) return json(res, 502, { ok: false, hint: d.hint || '队长机同步失败' });
  return json(res, 200, { ok: true, seq: d.seq, events: d.events,
    members: d.members, memberId: joinD.memberId });
}

// --- 静态前端：React 构建产物 frontend-dist 为默认界面 ---
// / 与 /index.html 发 frontend-dist/index.html，/assets/* 发 dist 资产，
// 其余 GET 非 /api/ 路径按 dist 内文件精确发（防穿越、正确 MIME）；
// /react/ 旧入口重定向兼容。dist 缺失回人话 503 页，不白屏。
const DIST_MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json' };
function distMissing(res) {
  res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  return res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<title>忆链 MemChain</title></head><body style="font-family:system-ui,sans-serif;' +
    'padding:48px;line-height:1.8;color:#111"><h1>界面文件还没就绪</h1>' +
    '<p>React 界面构建产物（frontend-dist）缺失，本地服务本身是好的，数据没有丢。</p>' +
    '<p>请安装最新版忆链安装包，或等热更新把界面文件补齐后刷新这一页。</p>' +
    '<p><a href="/">刷新重试</a></p></body></html>');
}
async function serveDist(res, rel) {
  let decoded;
  try { decoded = decodeURIComponent(rel); } catch { return json(res, 400, { ok: false, hint: '路径不允许' }); }
  if (!decoded || decoded.includes('\\') || decoded.includes('\0') ||
      decoded.split('/').some(p => p === '..' || p === '.'))
    return json(res, 403, { ok: false, hint: '路径不允许' });
  const fp = resolve(frontendDistRoot, decoded);
  const inside = relative(frontendDistRoot, fp);
  if (!inside || inside.startsWith('..') || isAbsolute(inside))
    return json(res, 403, { ok: false, hint: '路径不允许' });
  let buf;
  try { buf = await readFile(fp); }
  catch {
    if (decoded === 'index.html') return distMissing(res);
    return json(res, 404, { ok: false, hint: '界面文件不存在：' + decoded + '（可能热更新还没补齐，刷新或稍后再试）' });
  }
  const dot = decoded.lastIndexOf('.');
  const ct = DIST_MIME[dot >= 0 ? decoded.slice(dot).toLowerCase() : ''] || 'application/octet-stream';
  const cache = decoded === 'index.html' || decoded.endsWith('.html')
    ? 'no-store' : 'public, max-age=31536000, immutable';
  res.writeHead(200, { 'content-type': ct, 'cache-control': cache });
  return res.end(buf);
}
if (path === '/react' || path === '/react/' || path.startsWith('/react/')) {
  const target = path.startsWith('/react/assets/') ? path.slice('/react'.length) : '/';
  res.writeHead(302, { location: target, 'cache-control': 'no-store' });
  return res.end();
}
if (path === '/' || path === '/index.html') return await serveDist(res, 'index.html');
if (req.method === 'GET' && !path.startsWith('/api/'))
  return await serveDist(res, path.replace(/^\/+/, ''));
return json(res, 404, { ok: false, hint: '接口不存在：' + path});
} catch (e) {
return json(res, e.status || 500, { ok: false, hint: e.message, ...(e.reason ? { reason: e.reason } : {}) });
}
});
// 更新事务恢复：上次更新中途崩溃（journal 还在）→ core update.recover
// 按备份清单回滚并验真；kv 落点仍 sidecar 写。core 太旧/恢复失败保留
// journal 与人话事件，下次启动重试，绝不假装恢复。
let journalRolledBackSidecar = false;
try {
  if (existsSync(join(dataDir, 'update-journal.json'))) {
    const r = await callCoreOp({ op: 'update.recover', dataDir,
      codeVersion: VERSION, appRoot }, 120000, '更新中断恢复');
    if (!r.recovered) throw new Error('恢复记录还在但核心未完成回滚');
    const prev = r.prevVersion || VERSION;
    kvSet('app-version', prev);
    if (r.ignoreVersion) kvSet('update-ignore-version', r.ignoreVersion);
    kvSet('prev-app-version', ''); kvSet('last-backup', ''); kvSet('update-pending', '');
    kvSet('update-event', JSON.stringify({ type: 'error',
      hint: '上次更新中途中断，已自动回滚到 ' + prev + '（中断版本已钉住，不会自动重装）', at: Date.now() }));
    journalRolledBackSidecar = !!r.rolledBackSidecar;
    console.error('检测到未完成更新，已按 journal 回滚到', prev);
  }
} catch (e) {
  console.error('更新 journal 恢复失败（journal 保留，下次启动重试）：', e.message);
  try { kvSet('update-event', JSON.stringify({ type: 'error',
    hint: '上次更新中断且自动回滚未完成：' + e.message + '，重启软件将重试回滚', at: Date.now() })); } catch {}
}
startUpdateLoop();
await loadMailCfg().catch(() => {});
server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.error(`端口 ${port} 已被占用：可能有旧的忆链进程残留，请关掉旧窗口/结束旧进程后重试。`);
  else console.error('本地服务监听失败：', e.message);
  process.exit(4);
});
server.listen(port, '127.0.0.1', () => {
console.log(`memchain sidecar http://127.0.0.1:${port} data=${dataDir}`);
// journal 回滚了 sidecar 文件但本进程跑的还是替换后的代码：重启一次让旧版代码真正生效
if (journalRolledBackSidecar) { console.error('journal 回滚含服务代码，重启以生效旧版'); restartSelf(); return; }
// 重启后版本确认：pending 的版本与代码内 VERSION 对上才算更新真生效
try {
  const pending = JSON.parse(kvGet('update-pending') || 'null');
  if (pending?.version) {
    kvSet('update-pending', '');
    if (pending.version === VERSION) {
      kvSet('update-event', JSON.stringify({ type: 'updated', version: VERSION, confirmed: true, at: Date.now() }));
      console.log('memchain update confirmed at', VERSION);
    } else {
      kvSet('update-event', JSON.stringify({ type: 'error',
        hint: '更新到 ' + pending.version + ' 未生效（当前代码版本 ' + VERSION + '），已保持当前版本', at: Date.now() }));
      console.error('更新未生效：pending', pending.version, 'code', VERSION);
    }
  }
} catch (e) { console.error('更新版本确认失败：', e.message); }
});
