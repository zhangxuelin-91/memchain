// 忆链 MemChain sidecar：本地服务层
// - SQLite 落盘（node:sqlite 内置，无第三方依赖）：会话/消息/记忆节点/账号/提供商/插件
// - 模型代理：OpenAI 兼容 chat completions（流式 SSE 转发）+ 拉取模型列表（解决 CORS）
// - 记忆引擎：TAG+RAG(BM25 关键词)+SLC 分层，本地提炼落库
// - 多智能体：主+副1+副2 商讨/共同推理/分方向并行编排
// - 邮箱验证码：原生 SMTP 客户端（环境变量 MEMCHAIN_SMTP_*），无依赖
// 密钥纪律：API key 不进数据库明文，只存尾号引用；真实密钥存 data/credentials.json（0600）
// 或环境变量 MEMCHAIN_KEY_<PROVIDER_ID 大写>。SMTP 授权码只走环境变量。
import { createServer} from 'node:http';
import { readFile, writeFile, mkdir, chmod, readdir, stat, rename, copyFile, rm, open} from 'node:fs/promises';
import { existsSync, renameSync} from 'node:fs';
import { fileURLToPath} from 'node:url';
import { dirname, join, resolve, relative, isAbsolute} from 'node:path';
import { createHash, randomInt, randomBytes, scryptSync, timingSafeEqual} from 'node:crypto';
import { DatabaseSync} from 'node:sqlite';
import tls from 'node:tls';
import net from 'node:net';
import { homedir} from 'node:os';
import { spawn} from 'node:child_process';

// 剥离 Windows 扩展路径前缀 \\?\（Node realpath 对该形式入口报 EISDIR，壳已剥离，这里再防一层）
const dunce = p => typeof p === 'string'
  ? p.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
  : p;
const here = dunce(dirname(fileURLToPath(import.meta.url)));
const root = join(here, '..', 'frontend');
const dataDir = dunce(process.env.MEMCHAIN_DATA_DIR) || join(here, '..', 'data');
const port = +(process.env.MEMCHAIN_PORT || 17890);
const VERSION = '0.3.27';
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
  const p = join(dataDir, 'memchain.db');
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
function smtpSend({ host, port: p, user, pass, from, to, subject, text, ssl}) {
return new Promise((resolve, reject) => {
const sock = ssl === false ? net.connect(p || 25, host, () => {})
  : tls.connect(p || 465, host, { servername: host}, () => {});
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
await smtpSend({ ...cfg, to, subject, text });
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
const BREAK_SIGNALS=/突破|首次|终于|根因|关键结论|验证通过|已解决|解决了|打通|跑通|定版|拍板|决定改为|推翻|纠正|发现原来|原来是|瓶颈|上限突破/;
const CHATTER=/^(好的|好|嗯|哦|知道了|收到|谢谢|哈哈|是的|对|行|可以|没问题)[。！!~～\s]*$/;
function splitSentences(text){
  return String(text).split(/(?<=[。！？!?；;])\s*|\n+/).map(x=>x.trim()).filter(x=>x.length>=4);
}
function sentenceScore(p,role){
  let sc=0;
  if(/决定|确定|目标|重要|关键|必须|不要|方案|结论|问题|修复|完成|失败|成功|记住|规则|阈值|上限|选择|放弃|改为|新增|删除|因为|所以|导致/.test(p))sc+=4;
  if(BREAK_SIGNALS.test(p))sc+=7;
  if(/\d/.test(p))sc+=2;
  if(/[A-Za-z][A-Za-z0-9_+-]{2,}/.test(p))sc+=1;
  if(p.length>=10&&p.length<=60)sc+=2;
  if(role==='user')sc+=1;
  return sc;
}
// 总结：保留得分最高的至多 3 句（按原文顺序），关键信息不丢、突破句必留
function summarizeNode(text,role){
  const parts=splitSentences(text);
  if(!parts.length)return {title:String(text).slice(0,24),body:String(text),breakthrough:BREAK_SIGNALS.test(text),score:20};
  const ranked=parts.map((p,i)=>({p,i,sc:sentenceScore(p,role)}))
    .sort((a,b)=>b.sc-a.sc||a.i-b.i);
  const keep=ranked.slice(0,3).filter(x=>x.sc>0);
  const chosen=(keep.length?keep:ranked.slice(0,1)).sort((a,b)=>a.i-b.i);
  const best=ranked[0];
  const breakthrough=BREAK_SIGNALS.test(text);
  let score=20+Math.min(25,text.length/5)+best.sc*3+(breakthrough?18:0)+(role==='user'?5:0);
  return {title:best.p.slice(0,30),body:chosen.map(x=>x.p).join(''),
    breakthrough,score:Math.round(Math.min(100,score))};
}
function normText(t){return String(t).toLowerCase().replace(/[\s，。！？；：、,.!?;:'"“”‘’「」『』()（）]/g,'')}
function nearDup(a,b){
  // 数字/金额不同 = 不同事实，绝不去重（模板相近的预算节点不能误杀）
  const nums=t=>[...String(t).matchAll(/\d+(?:\.\d+)?/g)].map(m=>m[0]).sort().join(',');
  if(nums(a)!==nums(b))return false;
  const A=new Set(tokenize(a).filter(t=>t.length>1)),B=new Set(tokenize(b).filter(t=>t.length>1));
  if(!A.size||!B.size)return normText(a)===normText(b);
  let inter=0;for(const t of A)if(B.has(t))inter++;
  return inter/Math.min(A.size,B.size)>=0.9;
}
function extractNodes(sessionId) {
const msgs = db.prepare('SELECT role,text,created FROM messages WHERE session_id=? ORDER BY id').all(sessionId);
const existingRows = db.prepare('SELECT body FROM nodes WHERE session_id=?').all(sessionId);
const existing = new Set(existingRows.map(r => normText(r.body)));
const existingBodies = existingRows.map(r => r.body);
const made = [];
let parent = db.prepare('SELECT id FROM nodes WHERE session_id=? ORDER BY created DESC, rowid DESC LIMIT 1').get(sessionId)?.id || null;
msgs.forEach((m) => {
const text = (m.text || '').trim();
if (text.length < 8 || CHATTER.test(text) || existing.has(normText(text))) return;
const sum = summarizeNode(text, m.role);
// 近重复去重：与已有节点总结高度重合则不新建（重复率优化），但突破节点不去重
if (!sum.breakthrough && existingBodies.some(b => nearDup(b, sum.body))) return;
const score = sum.score;
const toks = tokenize(text);
const freq = {};
toks.forEach(t => { if (t.length > 1) freq[t] = (freq[t] || 0) + 1;});
const known = [...new Set(SYN_GROUPS.flat().filter(w => w.length >= 2 && text.includes(w)))]
  .sort((a, b) => b.length - a.length || text.indexOf(a) - text.indexOf(b));
const grams = Object.entries(freq)
  .filter(([t]) => ![...t].some(c => STOP.has(c)) && !known.some(w => w.includes(t)))
  .sort((a, b) => b[1] - a[1] || text.indexOf(a[0]) - text.indexOf(b[0]))
  .map(x => x[0]);
const keys = [...known, ...grams].slice(0, 5);
const decision = ['决定', '目标', '重要', '记住', '方案', '结论', '问题', '修复', '完成', '计划']
  .filter(w => text.includes(w));
const tags = [...new Set([...(sum.breakthrough?['突破']:[]), ...decision, ...keys])].slice(0, 4);
const node = {
id: uid(), session_id: sessionId, title: sum.title, body: sum.body,
kind: sum.breakthrough ? 'TAG 突破点' : score >= 55? 'TAG 关键点': 'RAG 语义点',
tags: JSON.stringify(tags), sem_keys: JSON.stringify(keys),
score, layer: 'L1', parent, created: m.created || Date.now(),
};
db.prepare(`INSERT INTO nodes(id,session_id,title,body,kind,tags,sem_keys,score,layer,parent,created)
VALUES(@id,@session_id,@title,@body,@kind,@tags,@sem_keys,@score,@layer,@parent,@created)`).run(node);
parent = node.id; made.push(node);
existing.add(normText(text)); existingBodies.push(sum.body);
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
  ['预算', '经费', '经费额度', '费用', '额度', '开销', '要花多少钱', '花多少钱', '多少钱', '要花多少'],
  ['截止日期', '完成期限', '期限', '截止时间', '到期日', '截止', '最晚什么时候交', '最晚', '交期', '什么时候交'],
  ['负责人', '主理人', '牵头人', '负责', '谁牵头', '牵头', '谁负责'],
  ['地点', '会议地点', '开会场所', '会议场所', '开会地点', '地址', '位置', '场所', '在哪儿办', '在哪儿', '在哪', '哪里办'],
  ['目标人数', '招募规模', '人数', '规模', '名额', '招多少人', '多少人', '招人'],
  ['核心技术', '关键技术', '技术路线', '关键技术路线', '核心方案', '靠什么技术', '什么技术'],
  ['风险等级', '风险评级', '风险级别'],
  ['验收标准', '交付门槛', '验收门槛', '交付标准', '验收'],
  ['合作单位', '协作机构', '合作机构', '协作单位', '合作方', '跟谁一起做', '一起做', '跟谁合作'],
  ['里程碑', '阶段节点', '关键节点', '时间节点', '阶段目标'],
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
// 属性归一：同义组首成员为 canonical，结构加权按归一后相等判定，
// 避免子串误判（如属性「预算」被短语「经费额度」包含关系误命中/漏命中）。
const SYN_CANON = new Map();
for (const g of SYN_GROUPS) for (const m of g) if (!SYN_CANON.has(m)) SYN_CANON.set(m, g[0]);
const canonAttr = a => SYN_CANON.get(a) || a;
// 非正式记录标记：主体带备选/草案/副本/临时/旧版等标记的是备选或草稿记录，
// 查询未明说时不应压过正式主体的同属性同值记录（反查问法同值并列时靠此区分）。
const DRAFT_MARKER = /备选|草案|草稿|副本|临时|旧版|废弃|作废|示例|样例/;
// 子主体后缀分两档：分部/二组等下级单位查询未明说时明显让位于主体本身；
// 二期/三期是正式的后续期次，只轻微让位（不能与备选/草案同档，否则二期
// 正式记录会被备选记录反超，难版实测 100%→93%）。
const SUBUNIT_SUFFIX = /(分部|分会|支部|二组|三组)$/;
const PHASE_SUFFIX = /(二期|三期|四期)$/;
// 问句套话：不携带检索内容，剥离后避免「之前/那个/叫什么」等词给无关节点加分
const QUERY_BOILERPLATE = [
  '之前定的', '定下来了吗', '定下来', '定的是', '还记得', '记得吗', '叫什么', '是什么',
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
  // 因果意图词是「问法」不是「内容」：问源头时「源头/根本原因」逐字命中链首节点、
  // 问后果时「最终结果」命中链尾节点，会把锚点带偏到链的另一端（词面链实测锚点
  // Top1 错位）。检出因果意图后把意图词从内容里剥离，只留实体/事件词定位锚点；
  // 意图本身由 searchMemory 对原文判定方向。普通查询（无因果意图）不受影响。
  const causalIntent = /根本原因|源头|起因|上游|下游|后果|链条|全链|链路|因果链|最终导致|导致了什么/.test(raw);
  if (causalIntent) {
    for (const w of ['根本原因', '因果链条', '因果链', '源头', '起因', '上游', '下游',
      '后果', '链条', '全链', '链路', '因果', '最终导致', '导致', '最终', '原因',
      '结果', '影响', '哪一环', '哪一', '在哪', '是什么'])
      clean = clean.split(w).join(' ');
  }
  clean = clean.replace(/\s+/g, ' ').trim();
  // 加权词项：原词 1.0，同义词扩展 0.55
  const weighted = new Map();
  const addToks = (text, w) => {
    for (const t of tokenize(text)) if ((weighted.get(t) || 0) < w) weighted.set(t, w);
  };
  addToks(clean, 1);
  const phrases = new Set(); // 查询涉及的属性/概念说法（含同义成员），供结构加权
  for (const group of SYN_GROUPS) {
    if (!group.some(m => clean.includes(m) || (!causalIntent && raw.includes(m)))) continue;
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

// SLC 预取缓存：命中节点沿因果链预取相邻节点，下一次查询直接命中。
// 真实计数口径：只预取「本次未返回」的因果相邻节点（已返回的不算预测）；
// 预取条目被后续查询实际返回才记一次 prefetchHits 并立即消费删除，
// 重复同一查询不会重复计数；超过 TTL 次查询未命中记过期，分母为 prefetchAdded。
const slcPrefetch = new Map(); // nodeId -> { born: 预取时的查询序号 }（统计口径，命中即消费）
// 排名加成与预取统计分离：因果相邻节点的加成不能随统计消费一起消失，
// 否则同主题连续查询失去加成，难版 Acc@1 实测 94%→88%（bm25 70%→61%）。
// slcBoost 只管加成（含已返回的相邻节点、不消费、容量逐出最旧），不进统计
// 分母。加成分档且随查询衰减：只由 Top3 命中产生（Top1 邻居最强、含二跳
// 弱加成），旧版「Top5 邻居永久 1.05」用久了人人有加成等于没有——连续追问
// 实测（显式问一步→模糊问下一步，同值多链）旧版命中 27.8%。
const slcBoost = new Map(); // nodeId -> { born: 查询序号, w: 初始乘子 }
const boostOf = (id, queries = slcStats.queries) => {
  const e = slcBoost.get(id);
  if (!e) return 1;
  const age = Math.max(0, queries - e.born);
  return 1 + ((e.w || 1.05) - 1) * Math.pow(0.82, age);
};
const slcStats = { queries: 0, prefetchAdded: 0, prefetchHits: 0, prefetchHitQueries: 0,
  prefetchExpired: 0, layerHits: { L1: 0, L2: 0, L3: 0 } };
const PREFETCH_TTL_QUERIES = 50;
const PREFETCH_MAX = 2000;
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
  // 属性-值结构：「X的预算是三千五百元」「X的预算改为二千元」「负责人：陈晓峰」
  // → {attr, value, subject}；subject 是「的<属性>」前的主体（时序冲突分组用，
  // 同主体同属性不同值 = 同一事实的新旧版本）。改为/改成是更新表述，必须认，
  // 否则新版节点没有属性-值对，检索时旧版靠词面重复永远压过新版（实测 0/20）。
  const pairs = [];
  const cleanSubject = seg => {
    seg = String(seg || '').split(/确认了|决定把|记录了/).pop()
      .replace(/^(更新决定|决定|更新|最新|记录|确认|关于|把)+/, '').replace(/这边$/, '');
    return seg.length > 12 ? seg.slice(-12) : seg;
  };
  const subjectOf = attr => {
    const body = String(n.body);
    const i = body.indexOf('的' + attr);
    if (i >= 0) return cleanSubject(body.slice(0, i).split(/[，。；、！？：:\s]/).pop() || '');
    // 无「X的<属性>」句式时的主体句式：「关于X，…」「记录：X，…」「X这边，…」
    const m = body.match(/关于([^\s，。；、]{2,12})[，,]/)
      || body.match(/^记录[：:]([^\s，。；、]{2,12})[，,]/)
      || body.match(/^([^\s，。；、]{2,12})这边[，,]/);
    return m ? cleanSubject(m[1]) : '';
  };
  const cleanAttr = a => a.split('的').pop().replace(/(方面|最终|明确|定)$/, '');
  // 赋值表述归一（只用于结构抽取，不改正文）：核定为/敲定/定的是/明确下来就是…
  // 与「是」等价，否则这类句式没有属性-值对，结构加权与时序分组都失效。
  const normBody = String(n.body).replace(
    /明确下来[，,]?就是|核定为|敲定为|确定为|明确为|定为|定的是|最终敲定|敲定|核定/g, '是');
  for (const m of normBody.matchAll(/([\u4e00-\u9fffA-Za-z0-9]{2,14}?)(?:改为|改成|更新为|调整为|是)([^\s，。；、！？]{1,24})/g)) {
    const attr = cleanAttr(m[1]);
    pairs.push({ attr, value: m[2], subject: subjectOf(attr) });
  }
  for (const m of String(n.body).matchAll(/([\u4e00-\u9fff]{2,10})[：:]([^\s，。；、！？]{1,24})/g)) {
    const attr = cleanAttr(m[1]);
    pairs.push({ attr, value: m[2], subject: subjectOf(attr) });
  }
  e = { sig, tf, len: len || 1, tfLegacy, lenLegacy: legacyToks.length || 1, pairs,
        vecLocal: embedLocal(n.title + n.body) };
  docCache.set(n.id, e);
  while (docCache.size > 8000) docCache.delete(docCache.keys().next().value); // 逐出最旧，不整表清空
  return e;
}

// 语料索引缓存：节点表/df/平均长/时序分组/子节点表按作用域缓存，
// 节点任何变更（state 同步、extract、删除、SLC 降级）都 bump 版本整表失效，
// 保证控制台编辑后下一次检索立即同步；无变更时查询不再全量重建索引。
let nodesVersion = 0;
const corpusCache = new Map(); // scopeKey -> corpus
function bumpNodes() { nodesVersion++; corpusCache.clear(); }
function corpusOf(sessionIds) {
  const key = sessionIds ? [...sessionIds].sort().join(',') : '*';
  let c = corpusCache.get(key);
  if (c && c.version === nodesVersion) return c;
  const all = db.prepare('SELECT * FROM nodes ORDER BY created DESC LIMIT 4000').all();
  const nodes = sessionIds ? all.filter(n => sessionIds.has(n.session_id)) : all;
  const entries = nodes.map(n => ({ n, e: docEntry(n) }));
  const df = {}, dfLegacy = {};
  let lenSum = 0, lenLegacySum = 0;
  for (const { e } of entries) {
    Object.keys(e.tf).forEach(t => df[t] = (df[t] || 0) + 1);
    Object.keys(e.tfLegacy).forEach(t => dfLegacy[t] = (dfLegacy[t] || 0) + 1);
    lenSum += e.len; lenLegacySum += e.lenLegacy;
  }
  const cohorts = new Map();
  for (const { n, e } of entries) for (const p of e.pairs) {
    if (!p.subject || p.subject.length < 2) continue;
    const k = p.subject + '|' + p.attr;
    if (!cohorts.has(k)) cohorts.set(k, []);
    cohorts.get(k).push({ id: n.id, value: p.value, created: n.created || 0 });
  }
  for (const [k, list] of cohorts) {
    const values = new Set(list.map(x => x.value));
    const times = list.map(x => x.created);
    if (values.size < 2 || Math.max(...times) === Math.min(...times)) cohorts.delete(k);
  }
  const byId = new Map(nodes.map(n => [n.id, n]));
  const childrenOf = new Map();
  for (const n of nodes) if (n.parent && byId.has(n.parent)) {
    if (!childrenOf.has(n.parent)) childrenOf.set(n.parent, []);
    childrenOf.get(n.parent).push(n.id);
  }
  for (const kids of childrenOf.values())
    kids.sort((x, y) => (byId.get(x).created || 0) - (byId.get(y).created || 0));
  c = { version: nodesVersion, nodes, entries, df, dfLegacy,
    avgLen: entries.length ? lenSum / entries.length : 1,
    avgLenLegacy: entries.length ? lenLegacySum / entries.length : 1,
    cohorts, byId, childrenOf, chunkDf: new Map() };
  if (corpusCache.size > 64) corpusCache.clear();
  corpusCache.set(key, c);
  return c;
}

// ---------- 记错本：纠正过的错误不再重犯 ----------
// 写入：节点被手动修改/语义修改推翻旧内容、或用户明确否定时，
// 旧错误句与纠正句成对入本（错在哪/正确是什么/来源对话/时间）。
// 检索：查询命中错误说法时，含错误内容的节点降权拦截，纠正后节点
// 优先返回并带 correction 标注，注入对话时提示「曾记错已纠正」。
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
// 错误说法独有信号：错误句里有、纠正句里没有的值（数字/英文词/中文二元组）
function mistakeSignals(m) {
  const vals = t => new Set([...String(t).matchAll(/\d+(?:\.\d+)?|[a-zA-Z][a-zA-Z0-9_+-]{1,}/g)]
    .map(x => x[0].toLowerCase()));
  const wv = vals(m.wrong), cv = vals(m.correct);
  const strong = [...wv].filter(v => !cv.has(v));
  const wt = new Set(tokenize(m.wrong).filter(t => t.length > 1));
  const ct = new Set(tokenize(m.correct).filter(t => t.length > 1));
  const weak = [...wt].filter(t => !ct.has(t));
  return { strong, weak };
}
// 检索时应用记错本：scored 已排序未截断；返回调整后的列表
function applyMistakes(q, scored, corpus, sessionIds, limit) {
  const all = listMistakes().filter(m =>
    !sessionIds || !m.session_id || sessionIds.has(m.session_id));
  if (!all.length) return scored;
  const qNorm = normText(q);
  const byId = new Map(scored.map(x => [x.id, x]));
  const inject = [];
  for (const m of all) {
    const { strong, weak } = mistakeSignals(m);
    // 查询是否在问错误说法：独有值逐字出现，或错误句二元组高覆盖
    const strongHit = strong.some(v => qNorm.includes(v));
    const weakHit = weak.length >= 3 &&
      weak.filter(t => q.includes(t)).length / weak.length >= 0.6;
    const queryHitsWrong = strongHit || weakHit;
    // 含错误内容的节点：正文逐字含错误独有值且不是纠正节点本身 → 拦截降权
    for (const x of scored) {
      if (x.id === m.node_id) continue;
      const bodyNorm = normText(x.body);
      // 错误句与纠正句常只差一个值：独有值在正文 + 错误句词面高重合即含错误
      const wrongToks = tokenize(m.wrong).filter(t => t.length > 1);
      const overlap = wrongToks.length
        ? wrongToks.filter(t => x.body.includes(t)).length / wrongToks.length : 0;
      const containsWrong = strong.length
        ? strong.some(v => v.length >= 3 && bodyNorm.includes(v)) && overlap >= 0.15
        : normText(m.wrong).length >= 6 && bodyNorm.includes(normText(m.wrong).slice(0, 24));
      if (containsWrong && (queryHitsWrong || strong.length)) {
        x.rank = +(x.rank * 0.12).toFixed(3);
        x.mistakeBlocked = { wrong: m.wrong, correct: m.correct };
      }
    }
    if (!queryHitsWrong) continue;
    // 纠正后节点优先：已在结果中则加权标注；不在则从语料注入
    const corr = m.node_id ? byId.get(m.node_id) : null;
    if (corr) {
      corr.rank = +(corr.rank * 1.8 + 2).toFixed(3);
      corr.correction = { wrong: m.wrong, correct: m.correct, source: m.source };
    } else if (m.node_id && corpus.byId.has(m.node_id)) {
      const n = corpus.byId.get(m.node_id);
      inject.push({ ...n, rank: (scored[0]?.rank || 1) + 2, bm25: 0, vec: 0,
        vecSrc: 'mistake-book',
        correction: { wrong: m.wrong, correct: m.correct, source: m.source } });
    }
  }
  if (inject.length) scored = [...inject, ...scored];
  return scored.sort((a, b) => b.rank - a.rank);
}

function searchMemory(q, limit = 8, sessionIds = null, mode = 'hybrid') {
q = String(q || '').slice(0, 8000); // 超长查询截断打分，避免无界分词
limit = Number.isFinite(+limit) ? Math.max(0, Math.min(200, Math.floor(+limit))) : 8;
const corpus = corpusOf(sessionIds);
const nodes = corpus.nodes;
if (!nodes.length || !q || !limit) return [];
const N = nodes.length;
const entries = corpus.entries;
const k1 = 1.5, b = 0.75;
const idfOf = (df, t) => Math.log(1 + (N - (df[t] || 0) + 0.5) / ((df[t] || 0) + 0.5));
slcStats.queries++;
for (const [id, e] of slcPrefetch)
  if (slcStats.queries - e.born > PREFETCH_TTL_QUERIES) { slcPrefetch.delete(id); slcStats.prefetchExpired++; }
let scored;
if (mode === 'bm25') {
  // 纯 BM25 基线：保持旧版分词与打分（含 TAG/预取乘子），作对照不掺新逻辑
  const qToks = tokenize(q);
  const df = corpus.dfLegacy;
  const avgLen = corpus.avgLenLegacy;
  scored = entries.map(({ n, e }) => {
    let s = 0;
    for (const t of qToks) {
      const f = e.tfLegacy[t]; if (!f) continue;
      s += idfOf(df, t) * (f * (k1 + 1)) / (f + k1 * (1 - b + b * e.lenLegacy / avgLen));
    }
    let rank = s;
    if (String(n.kind).startsWith('TAG')) rank *= 1.3;
    if ((slcPrefetch.has(n.id) || slcBoost.has(n.id)) && rank > 0) rank *= 1.15;
    return { ...n, rank: +rank.toFixed(3), bm25: +s.toFixed(3), vec: 0, vecSrc: 'bm25' };
  });
} else {
  const pq = parseQuery(q);
  if (!pq.clean) return []; // 纯标点/纯套话查询无内容词，不靠向量噪声乱召回
  // 时序冲突分组：同主体+同属性+不同值 = 同一事实的新旧版本。
  // 查当前事实默认最新版胜出（旧版词面重复/TAG 加成不能压过更新），
  // 明说原来/最初/旧版时反过来。只对查询同时提到主体与属性的组生效，
  // 不影响无冲突的普通检索（难版基准无此分组，分数不变）。
  const historical = /原来|最初|旧版|旧的|历史|曾经|以前|原先/.test(q);
  const cohorts = corpus.cohorts; // subject|attr -> [{id, value, created}]（缓存，见 corpusOf）
  const df = corpus.df;
  const avgLen = corpus.avgLen;
  // 精确子串的稀有度：内容块在多少节点里逐字出现（按语料版本缓存 chunk df）
  const chunkIdf = pq.chunks.map(c => {
    let c_df = corpus.chunkDf.get(c);
    if (c_df == null) {
      c_df = 0;
      for (const { n } of entries) if (n.body.includes(c) || n.title.includes(c)) c_df++;
      if (corpus.chunkDf.size > 4096) corpus.chunkDf.clear();
      corpus.chunkDf.set(c, c_df);
    }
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
      if (!chunkIdf[i]) return;
      // 边界感知：内容块作为独立词出现（前后是标点/虚词/串首尾）算全分；
      // 嵌在更长的名字里（如查「青岚计划」命中「青岚计划备选1」）只算半分，
      // 那是另一个主体，不是查询所问的实体。
      let best = 0;
      for (const text of [n.body, n.title]) {
        let at = text.indexOf(c);
        while (at >= 0 && best < 1) {
          const before = at ? text[at - 1] : '';
          const after = text[at + c.length] || '';
          const boundary = ch => !ch || /[，。；、！？：:\s的了是为和与或在有把被让给对从到·\-—()（）「」“”]/.test(ch);
          best = Math.max(best, (boundary(before) && boundary(after)) ? 1 : 0.45);
          at = text.indexOf(c, at + 1);
        }
        if (best >= 1) break;
      }
      exact += chunkIdf[i] * Math.min(c.length, 6) * 0.3 * best;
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
    let joint = 0, draftSubject = false, phaseSubject = false, subjectExact = false, subjectMismatch = false;
    const queryCanon = new Set([...pq.phrases].map(canonAttr));
    for (const p of e.pairs) {
      if (p.subject && DRAFT_MARKER.test(p.subject) && !DRAFT_MARKER.test(q)) draftSubject = true;
      if (p.subject && SUBUNIT_SUFFIX.test(p.subject) && !SUBUNIT_SUFFIX.test(q)) draftSubject = true;
      if (p.subject && PHASE_SUFFIX.test(p.subject) && !PHASE_SUFFIX.test(q)) phaseSubject = true;
      if (p.subject && p.subject.length >= 2) {
        if (pq.clean.includes(p.subject)) subjectExact = true;
        else {
          // 查询提到的只是主体前缀（如查「临渊阁」而主体是「临渊阁二组」）：
          // 那是另一个（子）主体，不是查询所问的实体。
          for (let k = p.subject.length - 1; k >= 2; k--)
            if (pq.clean.includes(p.subject.slice(0, k))) { subjectMismatch = true; break; }
        }
      }
      const attrHit = queryCanon.has(canonAttr(p.attr)) ||
        (!SYN_CANON.has(p.attr) && [...pq.phrases].some(ph => p.attr.includes(ph) || ph.includes(p.attr)));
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
    let rank = (s + exact + consBoost + joint + (subjectExact ? 5 : 0)) * penalty
      + vec * (vecSrc === 'remote' ? 4 : 1.6);
    if (subjectMismatch && !subjectExact) rank *= 0.9;
    if (String(n.kind).startsWith('TAG')) rank *= 1.05; // TAG 因果链优先（温和，不压过相关性）
    if (draftSubject) rank *= 0.92; // 备选/草案/下级单位主体：查询未明说时让位于正式记录
    else if (phaseSubject) rank *= 0.98; // 二期等正式期次：只轻微让位
    if (rank > 0) rank *= boostOf(n.id); // SLC 预取加成（分档+衰减，见 slcBoost）
    // 相关性门槛：本地哈希向量只是弱补充，无词面/结构证据时不许单独召回
    // （实测无关查询、纯标点曾靠向量噪声返回结果，注入对话就是假记忆）。
    // 真向量（remote）语义召回不受此限。
    if (vecSrc !== 'remote' && exact === 0 && joint === 0 && consBoost === 0 && s < 1) rank = 0;
    // 时序取代：本节点属于查询所问的冲突组时，胜出版放大、落败版压低并标注
    let temporal = null;
    for (const p of e.pairs) {
      if (!p.subject || p.subject.length < 2 || !pq.clean.includes(p.subject)) continue;
      const attrHit = pq.phrases.has(p.attr) || pq.clean.includes(p.attr) ||
        [...pq.phrases].some(ph => p.attr.includes(ph) || ph.includes(p.attr));
      if (!attrHit) continue;
      const list = cohorts.get(p.subject + '|' + p.attr);
      if (!list) continue;
      const winner = list.reduce((a, x) =>
        (historical ? x.created < a.created : x.created > a.created) ? x : a);
      temporal = winner.id === n.id ? (historical ? 'oldest' : 'latest') : 'superseded';
      break;
    }
    if (temporal === 'latest' || temporal === 'oldest') rank *= 1.9;
    else if (temporal === 'superseded') rank *= 0.32;
    return { ...n, rank: +rank.toFixed(3), bm25: +s.toFixed(3), vec: +vec.toFixed(3), vecSrc,
             ...(temporal ? { temporal } : {}),
             ...(embedStatus.lastError ? { embedHint: embedStatus.lastError } : {}) };
  });
}
scored = scored.filter(x => x.rank > 0).sort((a, b2) => b2.rank - a.rank);
if (mode !== 'bm25') {
  // 同正文重复节点只保留最高分一份，不挤占 TopK 注入名额（实测 5 份同文占满 Top5）
  const seenBody = new Set();
  scored = scored.filter(x => {
    const key = String(x.body || '').replace(/\s+/g, ' ').trim();
    if (seenBody.has(key)) return false;
    seenBody.add(key); return true;
  });
  // 长链因果扩张：沿 parent 因果指针把锚点的祖先/后代整链带回（只在当前
  // 作用域内走，成环有 visited 守卫）。方向由意图词判定：问源头/原因→锚点
  // 在前、祖先由近到远；问后果/最终→锚点在前、后代由近到远（BFS 分层）；
  // 问全链/链条（无方向）→按因果时序 A→B→C 全序返回。锚点只取 Top1
  // （意图词已在 parseQuery 剥离，锚点不再被链另一端带偏）；多锚点扩张会
  // 把同一条链打乱顺序，Top1 无链时才依次试下一名。普通查询不触发。
  const ancIntent = /根本原因|源头|起因|上游|为什么|原因/.test(q);
  const descIntent = /最终|后果|导致|下游|结果|影响/.test(q);
  const chainIntent = /因果|链条|全链|链路/.test(q);
  if ((ancIntent || descIntent || chainIntent) && scored.length) {
    const wantAnc = ancIntent || (chainIntent && !descIntent);
    const wantDesc = descIntent || (chainIntent && !ancIntent);
    const fullOrder = wantAnc && wantDesc; // 全链：时序全序
    const nodeById = corpus.byId;
    const kidsOf = corpus.childrenOf;
    const directById = new Map(scored.map(x => [x.id, x]));
    let ordered = null, anchorUsed = null;
    for (const anchor of scored.slice(0, 5)) {
      const ancestors = []; // 近→远
      if (wantAnc) {
        let cur = anchor; const guard = new Set([anchor.id]);
        while (cur?.parent && nodeById.has(cur.parent) && !guard.has(cur.parent)
               && ancestors.length < 64) {
          guard.add(cur.parent); ancestors.push(cur.parent);
          cur = nodeById.get(cur.parent);
        }
      }
      const descendants = []; // BFS 近→远，同层按创建时间
      if (wantDesc) {
        const queue = [[anchor.id, 0]], guard = new Set([anchor.id]);
        while (queue.length && descendants.length < 256) {
          const [id, hop] = queue.shift();
          if (hop >= 64) continue;
          for (const kid of kidsOf.get(id) || []) {
            if (guard.has(kid)) continue;
            guard.add(kid); descendants.push(kid); queue.push([kid, hop + 1]);
          }
        }
      }
      if (!ancestors.length && !descendants.length) continue; // 无链，试下一名
      const hopOf = new Map([[anchor.id, 0]]);
      ancestors.forEach((id, i) => hopOf.set(id, -(i + 1)));
      descendants.forEach((id, i) => { if (!hopOf.has(id)) hopOf.set(id, i + 1); });
      const mk = id => {
        const direct = directById.get(id), hop = hopOf.get(id) || 0;
        const base = direct || { ...nodeById.get(id), bm25: 0, vec: 0, vecSrc: 'causal-chain' };
        // rank 按离锚点跳数衰减，与返回顺序一致（直接命中节点原 rank 可能
        // 跳变，消费者若按 rank 重排会打乱链序）；bm25/vec 保留原值供核查。
        return { ...base, chainHop: hop,
          rank: +(anchor.rank * Math.pow(0.98, Math.abs(hop))).toFixed(3) };
      };
      const seq = fullOrder
        ? [...ancestors].reverse().concat(anchor.id, descendants)
        : wantAnc ? [anchor.id, ...ancestors] : [anchor.id, ...descendants];
      ordered = [...new Set(seq)].map(mk);
      anchorUsed = anchor;
      break;
    }
    if (ordered && ordered.length > 1) {
      // 链长超过 limit 时保锚点与端点（问源头不能把源头截掉），其余按离锚点
      // 近的优先填，选中后仍按意图顺序输出；非链直接命中只补剩余名额。
      let chainPart = ordered;
      if (ordered.length > limit) {
        const keep = new Set([anchorUsed.id, ordered[0].id, ordered[ordered.length - 1].id]);
        const byNear = [...ordered].sort((x, y) =>
          Math.abs(x.chainHop || 0) - Math.abs(y.chainHop || 0));
        for (const x of byNear) { if (keep.size >= limit) break; keep.add(x.id); }
        chainPart = ordered.filter(x => keep.has(x.id));
      }
      const chainIds = new Set(chainPart.map(x => x.id));
      scored = [...chainPart, ...scored.filter(x => !chainIds.has(x.id))];
    }
  }
}
if (mode !== 'bm25') scored = applyMistakes(q, scored, corpus, sessionIds, limit);
scored = scored.slice(0, limit);
recordSearchOutcome(scored, corpus);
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

// SLC 记账尾段（层命中/预取真实命中/因果预取与加成计划）：JS 检索与
// Rust 引擎检索共用同一口径，统计不因引擎切换而漂移。
function recordSearchOutcome(scored, corpus) {
for (const h of scored) if (slcStats.layerHits[h.layer] != null) slcStats.layerHits[h.layer]++;
// 预取真实命中：此前预取的节点本次被实际返回，记一次并消费（防重复查询刷计数）
const prefetchHitIds = scored.filter(h => slcPrefetch.has(h.id)).map(h => h.id);
if (prefetchHitIds.length) {
  slcStats.prefetchHits += prefetchHitIds.length;
  slcStats.prefetchHitQueries++;
  for (const id of prefetchHitIds) slcPrefetch.delete(id);
}
// 沿因果指针预取：Top3 命中的父/子节点进预取缓存（只沿因果，不按时间），
// Top1 另带二跳邻居弱加成；本次已返回的节点不计入预取统计——它们已被
// 检索到，之后再命中不算预测成功。加成强度按命中名次分档并随查询衰减。
const byId = corpus.byId;
const childrenOf = corpus.childrenOf;
const resultIds = new Set(scored.map(h => h.id));
const neighborsOf = id => {
  const n = byId.get(id);
  return [...(n?.parent && byId.has(n.parent) ? [n.parent] : []), ...(childrenOf.get(id) || [])];
};
const boostPlan = new Map(); // id -> w（取最强）
const planBoost = (id, w) => { if ((boostPlan.get(id) || 0) < w) boostPlan.set(id, w); };
scored.slice(0, 3).forEach((h, rankIdx) => {
  const w = [1.12, 1.05, 1.03][rankIdx];
  for (const id of neighborsOf(h.id)) planBoost(id, w);
  if (rankIdx === 0) for (const id of neighborsOf(h.id))
    for (const id2 of neighborsOf(id)) if (id2 !== h.id) planBoost(id2, 1.05);
});
for (const [id, w] of boostPlan) {
  slcBoost.delete(id); slcBoost.set(id, { born: slcStats.queries, w });
  if (!resultIds.has(id) && !slcPrefetch.has(id)) { // 统计：只记未返回的预测
    slcPrefetch.set(id, { born: slcStats.queries });
    slcStats.prefetchAdded++;
  }
}
while (slcPrefetch.size > PREFETCH_MAX) { // 超限逐出最旧，不整表清空
  slcPrefetch.delete(slcPrefetch.keys().next().value);
  slcStats.prefetchExpired++;
}
while (slcBoost.size > PREFETCH_MAX) slcBoost.delete(slcBoost.keys().next().value);
}

// Rust 记忆引擎接线：/api/memory/search 优先调 memchain-core 的
// memory.search（传作用域内 nodes + 记错本 + query + SLC 加成/预取状态），
// 失败/无核心/配置了远程 embedding 时降级 JS 并由路由标注 engine。
// MEMCHAIN_MEMORY_ENGINE=js 可强制走 JS（排障/回滚开关）。
// 返回 { results } 表示 Rust 成功；返回 { fallback: 原因 } 表示走 JS。
async function searchMemoryViaRust(q, limit, sessionIds, mode) {
  if (process.env.MEMCHAIN_MEMORY_ENGINE === 'js')
    return { fallback: '已设置 MEMCHAIN_MEMORY_ENGINE=js，强制 JS 引擎' };
  if (!coreBin()) return { fallback: '未找到 Rust 核心二进制，走 JS 引擎' };
  if (mode !== 'bm25' && embeddingConfig())
    return { fallback: '已配置远程 embedding，真向量路径走 JS 引擎' };
  const corpus = corpusOf(sessionIds);
  const qStr = String(q || '').slice(0, 8000);
  const limitNum = Number.isFinite(+limit) ? Math.max(0, Math.min(200, Math.floor(+limit))) : 8;
  // 与 JS searchMemory 相同的记账时机：空查询/空库/limit=0 不计数；
  // 其余 queries+1 后打分（加成按 +1 后的序号算，失败降级时不重复计数）
  const counted = !!(corpus.nodes.length && qStr && limitNum);
  const boosts = {};
  if (counted) for (const id of slcBoost.keys()) boosts[id] = boostOf(id, slcStats.queries + 1);
  let r;
  try {
    r = await callCore({ op: 'memory.search', query: qStr, limit: limitNum, mode,
      nodes: corpus.nodes, mistakes: listMistakes(),
      sessionIds: sessionIds ? [...sessionIds] : null,
      boosts, // 预取集按 JS 头部过期口径过滤（queries+1 时已超 TTL 的不算）
      prefetchIds: [...slcPrefetch].filter(([, e]) =>
        slcStats.queries + 1 - e.born <= PREFETCH_TTL_QUERIES).map(([id]) => id) }, 15000);
  } catch (e) {
    return { fallback: 'Rust 核心调用失败（' + e.message + '），已降级 JS 引擎' };
  }
  if (!r || !r.ok || !Array.isArray(r.results))
    return { fallback: 'Rust 核心返回异常（' + ((r && r.error) || '无 results') + '），已降级 JS 引擎' };
  if (counted) {
    slcStats.queries++;
    for (const [id, e] of slcPrefetch)
      if (slcStats.queries - e.born > PREFETCH_TTL_QUERIES) { slcPrefetch.delete(id); slcStats.prefetchExpired++; }
    recordSearchOutcome(r.results, corpus);
  }
  return { results: r.results };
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

// ---------- 提示词优化：意图识别 + 槽位填充 + 结构化模板 ----------
// 依据：任务型对话的意图/槽位框架（intent & slot filling）先把一句话拆成
// 目标/背景/约束/输出四槽；结构化提示模板让模型少猜；有模型时再走一轮
// Self-Refine（Madaan et al., NeurIPS 2023）：生成草稿→按清单自检→修订，
// 只修一轮控成本。无模型时本地规则填槽，如实标注，不编造用户没说的信息。
const PROMPT_INTENTS = [
  ['改代码修错', /报错|bug|修复|改一下.*代码|调试|不运行|崩溃|异常/i, '先定位根因，再给可直接替换的修改，并说明验证方法'],
  ['写代码', /写.*(代码|函数|脚本|程序|页面|接口)|实现|开发/i, '给出完整可运行代码，并说明用法与关键逻辑'],
  ['翻译', /翻译|译成|translate/i, '只输出译文，术语准确，语气与原文一致'],
  ['总结提炼', /总结|概括|提炼|摘要|归纳/, '先一句话结论，再分条列要点，不加原文没有的信息'],
  ['写文档文案', /写.*(文章|文案|报告|方案|总结|通知|邮件|PPT|ppt|文档|简历)/, '结构完整、条理分明，可直接使用'],
  ['做计划', /计划|安排|规划|步骤|怎么做|方案/, '按步骤列出，每步写清做什么、产出什么'],
  ['解释答疑', /为什么|是什么|怎么理解|解释|区别|原理/, '先给结论，再用例子解释，避免空话'],
  ['创作', /故事|诗|歌词|小说|创意|起名|名字/, '给出成品，并附一句创作思路'],
];
function analyzePrompt(text) {
  const t = String(text || '').trim();
  let intent = '完成任务', defaultOut = '直接给出结果，条理分明；不确定的地方明确标注';
  for (const [name, re, out] of PROMPT_INTENTS) if (re.test(t)) { intent = name; defaultOut = out; break; }
  const constraints = [];
  for (const m of t.matchAll(/(?:不要|别|不能|禁止|避免)([^，。；;]{1,30})/g)) constraints.push('不要' + m[1].trim());
  for (const m of t.matchAll(/(?:必须|一定要|务必|只能)([^，。；;]{1,30})/g)) constraints.push('必须' + m[1].trim());
  const nums = [...t.matchAll(/\d+(?:\.\d+)?\s*(?:字|条|个|页|分钟|小时|秒|天|%|元|M|K|行|段|点)/g)].map(m => m[0].replace(/\s+/g, ''));
  if (nums.length) constraints.push('数量/规格：' + [...new Set(nums)].join('、'));
  if (/中文|汉语/.test(t)) constraints.push('用中文回答');
  if (/英文|英语/.test(t) && intent !== '翻译') constraints.push('用英文回答');
  let format = '';
  if (/表格/.test(t)) format = '用表格呈现';
  else if (/列表|分条|条目/.test(t)) format = '分条列出';
  else if (/代码/.test(t) && intent.includes('代码')) format = '代码块给出完整代码';
  else if (/json/i.test(t)) format = '输出 JSON';
  else if (/markdown|md格式/i.test(t)) format = '用 Markdown 排版';
  // 目标槽：去掉口语填充词，保留原意
  const goal = t.replace(/^(帮我|麻烦|请你?|能不能|可以帮我|我想|我要|给我)\s*/, '')
    .replace(/[。！!？?~～]+$/, '').trim() || t;
  return { intent, goal, constraints: [...new Set(constraints)], format, defaultOut };
}
function localOptimizePrompt(text) {
  const a = analyzePrompt(text);
  const detail = {
    '改代码修错': ['先复现并定位根因，不要只改表面症状', '给出可直接替换的完整修改，标注改了哪里、为什么', '说明验证方法：改完跑什么、看到什么算修好'],
    '写代码': ['给出完整可运行代码，不要只给片段或伪代码', '说明用法、输入输出和关键逻辑', '考虑边界情况与报错处理'],
    '翻译': ['只输出译文，不要解释', '专有名词、数字、格式与原文保持一致'],
    '总结提炼': ['先一句话结论，再分条列要点', '只用原文信息，不添加原文没有的结论', '保留关键数字、名称和时间'],
    '写文档文案': ['结构完整：开头点题、中间分段、结尾收束', '语言正式自然，可直接使用，不要空话套话'],
    '做计划': ['按先后步骤列出，每步写清做什么、产出什么', '标出优先级和容易卡住的点及应对', '最后给一个可检查的完成标准'],
    '解释答疑': ['先给结论，再解释原理', '用一个具体例子说明，避免空话', '指出常见误解或易混点'],
    '创作': ['直接给出成品，不要只给思路', '附一句创作思路，方便继续改'],
    '完成任务': ['先理解需求再动手，不确定的地方明确标注、不要编造', '给出可直接使用的结果，不要只给建议框架', '如有多种做法，先给推荐方案并说明理由'],
  }[a.intent] || [];
  const lines = [
    `【目标】${a.goal}`,
    `【背景】原始需求：「${String(text).trim()}」。如与本对话上下文有关，请结合上文已确认的信息；没有的信息不要编造，缺关键信息时先说明假设再继续。`,
    `【具体要求】\n${detail.map((d,i)=>`${i+1}. ${d}`).join('\n')}`,
    `【约束】${a.constraints.length ? a.constraints.join('；') : '无额外约束；保留原意和所有数字/名称，不添加没说过的事实'}`,
    `【输出格式】${a.format ? a.format + '；' : ''}${a.defaultOut}`,
    `【验收标准】结果能直接解决「${a.goal}」，且逐条满足上面的具体要求与约束。`,
  ];
  return { optimized: lines.join('\n'), ...a };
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
function pickSttModel(provider, base) {
  let models = [];
  try { models = JSON.parse(provider?.models || '[]'); } catch {}
  const ids = models.map(m => typeof m === 'string' ? m : (m?.id || m?.name || '')).filter(Boolean);
  const hit = ids.find(id => /whisper|transcribe|asr|paraformer|sensevoice|funasr/i.test(id));
  if (hit) return hit;
  const host = String(base || '');
  if (/api\.openai\.com/.test(host)) return 'whisper-1';
  if (/api\.groq\.com/.test(host)) return 'whisper-large-v3-turbo';
  if (/siliconflow/.test(host)) return 'FunAudioLLM/SenseVoiceSmall';
  return null;
}
async function transcribeWithProvider({ providerId, audio, mime, hotwords }) {
  const { p, base, key } = await resolveProvider(providerId);
  const model = pickSttModel(p, base);
  if (!model) throw Object.assign(new Error(
    `提供商 ${providerId} 没有语音转写模型：在设置 → 模型给它添加 whisper 类模型，或换 OpenAI/Groq/硅基流动等带转写的提供商`),
    { status: 422, reason: 'stt_unsupported' });
  const prompt = ('以下是中文对话，可能出现这些词：' + hotwords.join('、') + '。').slice(0, 380);
  const ext = /mp4|m4a/.test(mime || '') ? 'm4a' : /ogg/.test(mime || '') ? 'ogg' : /wav/.test(mime || '') ? 'wav' : 'webm';
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = new FormData();
      fd.append('file', new Blob([audio], { type: mime || 'audio/webm' }), 'voice.' + ext);
      fd.append('model', model);
      fd.append('language', 'zh');
      fd.append('prompt', prompt);
      fd.append('temperature', '0');
      const r = await fetch(base + '/audio/transcriptions', {
        method: 'POST',
        headers: key ? { authorization: 'Bearer ' + key } : {},
        body: fd, signal: AbortSignal.timeout(60000),
      });
      const text = await r.text();
      if (!r.ok) {
        const hint = r.status === 401 || r.status === 403 ? '转写接口密钥不对，检查设置 → 模型里的密钥'
          : r.status === 404 ? `提供商 ${providerId} 没有转写接口（/audio/transcriptions），换带转写的提供商或用浏览器识别`
          : `转写接口 ${r.status}：${text.slice(0, 200)}`;
        throw Object.assign(new Error(hint), { status: 502, reason: 'stt_upstream_' + r.status, retryable: r.status >= 500 });
      }
      let d; try { d = JSON.parse(text); } catch { d = { text }; }
      const out = String(d.text || '').trim();
      if (!out) throw Object.assign(new Error('转写没识别到文字，靠近麦克风再录一次'), { status: 422, reason: 'stt_empty' });
      return { text: out, model, prompt };
    } catch (e) {
      lastErr = e;
      const retryable = e.retryable || e.name === 'TimeoutError' || /fetch failed|network/i.test(e.message || '');
      if (!retryable || attempt === 1) break;
      await new Promise(r => setTimeout(r, 800));
    }
  }
  if (/fetch failed|network/i.test(lastErr?.message || ''))
    throw Object.assign(new Error('语音转写服务器连不上（已自动重试一次），录音还在，点「重新转写」或检查网络'),
      { status: 502, reason: 'stt_network' });
  throw lastErr;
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
// 热更新只替换 frontend/index.html + sidecar/server.mjs 两个代码文件，数据目录
// （SQLite/凭据/备份）永不触碰，所以界面/功能/sidecar 更新都不需重装、不丢数据。
// 链路纪律：多镜像择新 → 包 sha256 → 逐文件 sha256 → 语法+冒烟启动+版本确认 →
// 全量备份落盘 → journal 原子落盘 → 逐文件 tmp+fsync+rename 原子替换 → 读回校验 →
// 重启后以代码内 VERSION 确认生效；任一步失败保持/回滚旧版，坏版本退避去重不刷屏。
const UPDATE_FILES = { 'frontend/index.html': join(root,'index.html'), 'sidecar/server.mjs': join(here,'server.mjs') };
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
      if(!UPDATE_FILES[rel]) throw new Error('更新源返回内容不对（manifest 含不允许的文件：'+rel+'）');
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
        if(/raw\.githubusercontent\.com\//.test(src)&&!candidates.length) break;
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
// 原子落盘：同目录 tmp 写满+fsync 再 rename，崩溃/断电不留半截文件
async function renameWithRetry(tmp,dest){
  let lastErr=null;
  for(let i=0;i<5;i++){ // Windows 文件占用/杀软扫描时 rename 会 EPERM/EBUSY
    try{ await rename(tmp,dest); return; }
    catch(e){ lastErr=e; await new Promise(r=>setTimeout(r,400*(i+1))); }
  }
  try{ await copyFile(tmp,dest); await rm(tmp,{force:true}); return; } // 兜底直接覆盖写
  catch(e){ throw lastErr||e; }
}
async function writeFileAtomic(dest,buf){
  const tmp=dest+'.tmp-'+randomBytes(4).toString('hex');
  const fh=await open(tmp,'w');
  try{ await fh.writeFile(buf); await fh.sync(); }finally{ await fh.close(); }
  try{ await renameWithRetry(tmp,dest); }
  catch(e){ await rm(tmp,{force:true}).catch(()=>{}); throw e; }
}
const fileSha=async p=>createHash('sha256').update(await readFile(p)).digest('hex');
// 按备份清单恢复并逐文件验 sha；任一失败抛错（调用方保留 journal 待下次启动重试）
async function restoreFromBackup(backupDir,metaFiles){
  for(const f of metaFiles){
    const dest=UPDATE_FILES[f.rel];
    if(!dest) throw new Error('备份清单含不允许的文件：'+f.rel);
    if(f.existed===false){ await rm(dest,{force:true}); continue; }
    const src=join(backupDir,f.rel);
    const buf=await readFile(src); // 备份缺失直接抛错，不假装回滚成功
    if(f.sha256&&createHash('sha256').update(buf).digest('hex')!==f.sha256)
      throw new Error('备份文件校验失败：'+f.rel);
    await mkdir(dirname(dest),{recursive:true});
    await writeFileAtomic(dest,buf);
    if(f.sha256&&await fileSha(dest)!==f.sha256)
      throw new Error('回滚后校验失败：'+f.rel);
  }
}
// sidecar 冒烟：新代码先在隔离数据目录真启动一次，health 起来且代码版本与包一致才允许落地。
// 只查语法挡不住顶层抛错/版本忘改——那种包装上就起不来、还得重装，正是热更新要避免的。
async function smokeTestSidecar(buf,pkgVersion){
  const tag=randomBytes(4).toString('hex');
  const tmp=join(dataDir,'.update-check-'+tag+'.mjs');
  const smokeDir=join(dataDir,'.update-smoke-'+tag);
  await writeFile(tmp,buf);
  try{
    const chk=await new Promise(r=>{const c=spawn(process.execPath,['--check',tmp]);
      let e='';c.stderr.on('data',d=>e+=d);c.on('close',code=>r({code,e}))});
    if(chk.code!==0)
      throw Object.assign(new Error('新版服务代码语法错误，已拒绝：'+chk.e.slice(0,200)),{status:400});
    await mkdir(join(smokeDir,'ws'),{recursive:true});
    let lastErr='';
    for(let attempt=0;attempt<2;attempt++){
      const smokePort=20000+randomInt(20000);
      const child=spawn(process.execPath,[tmp],{stdio:['ignore','pipe','pipe'],env:{...process.env,
        MEMCHAIN_PORT:String(smokePort),MEMCHAIN_DATA_DIR:smokeDir,
        MEMCHAIN_WORKSPACE:join(smokeDir,'ws'),MEMCHAIN_DISABLE_UPDATE:'1',
        MEMCHAIN_SUPERVISED:'',MEMCHAIN_INSTANCE:'update-smoke'}});
      let errOut=''; child.stderr.on('data',d=>errOut=(errOut+d).slice(-2000));
      child.stdout.on('data',()=>{});
      const exited=new Promise(r=>child.on('close',code=>r(code)));
      try{
        const deadline=Date.now()+10000;
        while(Date.now()<deadline){
          const code=await Promise.race([exited,new Promise(r=>setTimeout(()=>r(null),200))]);
          if(code!==null) throw new Error('新版服务冒烟启动失败（退出码 '+code+'），已拒绝更新：'+errOut.trim().slice(-300));
          try{
            const r=await fetch('http://127.0.0.1:'+smokePort+'/api/health',
              {signal:AbortSignal.timeout(1000)});
            if(r.ok){
              const h=await r.json();
              if(h.codeVersion!==pkgVersion)
                throw Object.assign(new Error('新版服务版本确认失败（包版本 '+pkgVersion+
                  '，代码内版本 '+(h.codeVersion||'无')+'，发布时忘改 VERSION？），已拒绝更新'),{status:400});
              return; // 冒烟通过
            }
          }catch(e){ if(e.status) throw e; /* 还没起来，继续等 */ }
        }
        throw new Error('新版服务冒烟启动超时（10 秒 health 未响应），已拒绝更新');
      }catch(e){
        lastErr=e.message;
        if(e.status) throw e;
        if(!/EADDRINUSE|端口 .* 已被占用/.test(lastErr)) throw Object.assign(e,{status:400});
        // 端口撞车换一个重试
      }finally{ try{ child.kill(); }catch{} }
    }
    throw Object.assign(new Error(lastErr),{status:400});
  }finally{
    await rm(tmp,{force:true}).catch(()=>{});
    await rm(smokeDir,{recursive:true,force:true}).catch(()=>{});
  }
}
async function applyUpdate(pkg,opts={}){
  // 并发去重：自动轮与手动点更新撞车时只跑一个，另一个明确报忙，不交错写文件
  if(applyBusy) throw Object.assign(new Error('已有更新正在进行，请稍候再试'),{status:409});
  applyBusy=true;
  try{ return await applyUpdateInner(pkg,opts); }
  finally{ applyBusy=false; }
}
async function applyUpdateInner(pkg,opts){
  // pkg: {version, files:{path:{content(base64或utf8),encoding,sha256}}}
  if(!pkg||!SEMVER_RE.test(pkg.version||''))
    throw Object.assign(new Error('更新包版本号不合法，已拒绝更新'),{status:400});
  const cur=curVersion();
  if(cmpVer(pkg.version,cur)<0&&!opts.allowDowngrade)
    throw Object.assign(new Error('更新包版本 '+pkg.version+' 低于当前 '+cur+'，不降级（回滚请用回滚功能）'),{status:400});
  const entries=Object.entries(pkg.files||{});
  if(!entries.length) throw Object.assign(new Error('更新包为空'),{status:400});
  const staged=[];
  for(const [rel,f] of entries){
    const dest=UPDATE_FILES[rel];
    if(!dest) throw Object.assign(new Error('更新包含不允许的文件：'+rel),{status:400});
    if(!f||typeof f.content!=='string')
      throw Object.assign(new Error(rel+' 内容缺失，已拒绝更新'),{status:400});
    const enc=f.encoding||'utf8';
    if(enc!=='base64'&&enc!=='utf8')
      throw Object.assign(new Error(rel+' 编码不合法（'+enc+'），已拒绝更新'),{status:400});
    if(enc==='base64'&&!/^[A-Za-z0-9+/]+={0,2}$/.test(f.content.replace(/\s/g,'')))
      throw Object.assign(new Error(rel+' 内容不是合法 base64，已拒绝更新'),{status:400});
    const buf=Buffer.from(f.content,enc);
    if(!buf.length||buf.length>(12<<20))
      throw Object.assign(new Error(rel+' 大小不合法（'+buf.length+' 字节），已拒绝更新'),{status:400});
    const digest=createHash('sha256').update(buf).digest('hex');
    if(!SHA_RE.test(f.sha256||'')||digest!==f.sha256.toLowerCase())
      throw Object.assign(new Error(rel+' 校验失败（缺 sha256 或不一致），已拒绝更新'),{status:400});
    if(rel==='frontend/index.html'){
      const html=buf.toString('utf8');
      if(!/<html[\s>]/i.test(html)||!/<\/html>/i.test(html))
        throw Object.assign(new Error('新版界面文件不完整（缺 html 结构），已拒绝更新'),{status:400});
    }
    staged.push({rel,dest,buf,digest});
  }
  // sidecar 语法+冒烟+版本确认，坏包不落地
  for(const st of staged) if(st.rel==='sidecar/server.mjs')
    await smokeTestSidecar(st.buf,pkg.version);
  // 先全量备份并验真，再写 journal，最后才替换——顺序反了崩溃时会拿半截备份覆盖好文件
  const backupDir=join(dataDir,'backup-'+Date.now()+'-'+randomBytes(3).toString('hex'));
  await mkdir(backupDir,{recursive:true});
  const metaFiles=[];
  for(const st of staged){
    const existed=existsSync(st.dest);
    let origSha=null;
    if(existed){
      origSha=await fileSha(st.dest);
      await mkdir(join(backupDir,dirname(st.rel)),{recursive:true});
      await copyFile(st.dest,join(backupDir,st.rel));
      if(await fileSha(join(backupDir,st.rel))!==origSha)
        throw Object.assign(new Error('备份 '+st.rel+' 校验失败，已取消更新（旧版未动）'),{status:500});
    }
    metaFiles.push({rel:st.rel,existed,sha256:origSha});
  }
  const meta={version:pkg.version,prevVersion:cur,at:Date.now(),files:metaFiles};
  await writeFileAtomic(join(backupDir,'backup-meta.json'),Buffer.from(JSON.stringify(meta)));
  // 更新事务 journal：崩溃在替换中途时下次启动按 journal 回滚，避免新旧混合
  const journalPath=join(dataDir,'update-journal.json');
  await writeFileAtomic(journalPath,Buffer.from(JSON.stringify(
    {version:pkg.version,prevVersion:cur,backupDir,files:staged.map(x=>x.rel),meta:metaFiles,at:Date.now()})));
  try{
    for(const st of staged){
      await mkdir(dirname(st.dest),{recursive:true});
      await writeFileAtomic(st.dest,st.buf);
      if(await fileSha(st.dest)!==st.digest)
        throw new Error(st.rel+' 替换后校验失败');
    }
  }catch(e){ // 回滚并验真；回滚也失败则保留 journal，下次启动继续回滚
    try{
      await restoreFromBackup(backupDir,metaFiles);
      await rm(journalPath,{force:true});
    }catch(re){
      throw Object.assign(new Error('更新失败且回滚未完成（已保留恢复记录，重启软件将自动回滚）：'+re.message),{status:500});
    }
    throw Object.assign(new Error('更新失败已回滚旧版：'+e.message),{status:500});
  }
  const needRestart=staged.some(x=>x.rel==='sidecar/server.mjs');
  kvSet('prev-app-version',cur);
  kvSet('app-version',pkg.version);
  kvSet('last-backup',backupDir);
  // 重启后版本确认：新进程起来且代码 VERSION 对上才算真生效（见启动处确认逻辑）；
  // 纯界面更新读回校验已确认，不需重启。
  if(needRestart) kvSet('update-pending',JSON.stringify(
    {version:pkg.version,prevVersion:cur,backupDir,at:Date.now()}));
  else kvSet('update-pending','');
  await rm(journalPath,{force:true}).catch(()=>{});
  pruneOldBackups(backupDir).catch(()=>{});
  return {version:pkg.version,files:staged.map(x=>x.rel),backupDir,
    needRestart,confirmed:!needRestart};
}
// 备份轮转：只留最近 3 份（回滚只需最新一份），多轮更新不无限占盘；
// journal 引用的备份永不删（中断恢复还要用）。
async function pruneOldBackups(keepDir){
  const keep=new Set([keepDir]);
  try{
    const j=JSON.parse(await readFile(join(dataDir,'update-journal.json'),'utf8'));
    if(j.backupDir) keep.add(j.backupDir);
  }catch{}
  const names=(await readdir(dataDir)).filter(n=>n.startsWith('backup-'));
  const dirs=[];
  for(const n of names){
    const full=join(dataDir,n);
    const st=await stat(full).catch(()=>null);
    if(st?.isDirectory()) dirs.push({full,mtime:st.mtimeMs});
  }
  dirs.sort((a,b)=>b.mtime-a.mtime);
  let kept=0;
  for(const d of dirs){
    if(keep.has(d.full)){ kept++; continue; }
    if(++kept>3) await rm(d.full,{recursive:true,force:true}).catch(()=>{});
  }
}
// 手动回滚：按备份清单恢复+验真后才改版本号；一次性（回滚后备份作废），
// 防止二次回滚把钉住版本改低、自动更新又把坏版装回来。想再装回走手动检查更新。
async function rollbackUpdate(){
  if(applyBusy) throw Object.assign(new Error('已有更新正在进行，请稍候再试'),{status:409});
  const dir=kvGet('last-backup');
  if(!dir) throw Object.assign(new Error('没有可回滚的备份'),{status:400});
  let meta=null;
  try{ meta=JSON.parse(await readFile(join(dir,'backup-meta.json'),'utf8')); }catch{}
  let metaFiles,prevVersion;
  if(meta?.files?.length){ metaFiles=meta.files; prevVersion=meta.prevVersion; }
  else{ // 旧版备份无清单：以备份目录里实际存在的文件为准，sha 现算现验
    metaFiles=[];
    for(const rel of Object.keys(UPDATE_FILES)){
      const p=join(dir,rel);
      if(existsSync(p)) metaFiles.push({rel,existed:true,sha256:await fileSha(p)});
    }
    prevVersion=kvGet('prev-app-version');
    if(!metaFiles.length)
      throw Object.assign(new Error('备份已损坏或不存在，无法回滚（当前版本未动）'),{status:400});
  }
  applyBusy=true;
  try{
    const fromVersion=curVersion();
    await restoreFromBackup(dir,metaFiles);
    const target=prevVersion||VERSION;
    // 钉住被回滚掉的版本，不自动装回；之后发布更高版仍会自动更新
    kvSet('update-ignore-version',cmpVer(fromVersion,target)>0?fromVersion:'');
    kvSet('app-version',target);
    kvSet('prev-app-version','');
    kvSet('last-backup','');
    kvSet('update-pending','');
    kvSet('update-failed','');
    return {version:target,fromVersion,
      needRestart:metaFiles.some(f=>f.rel==='sidecar/server.mjs')};
  }finally{ applyBusy=false; }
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
// 文件/执行/沙箱与记忆检索优先由 Rust 核心把关；二进制不存在时 JS 降级，health.core 如实标注。
function coreBin() {
const exe = process.platform === 'win32' ? 'memchain-core.exe' : 'memchain-core';
// workspace 化后开发构建产物在根 target/release，排在旧 memchain-core/target
// 之前，避免陈旧二进制遮蔽新核心；打包形态仍认 core/ 与 sidecar 同目录。
const cands = [dunce(process.env.MEMCHAIN_CORE_BIN),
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
      const w = coreWaiters.shift(); if (!w) continue;
      clearTimeout(w.timer);
      try { w.resolve(JSON.parse(line)); }
      catch { w.reject(new Error('Rust 核心返回异常：' + line.slice(0, 200))); }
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
function callCore(reqObj, timeoutMs) {
  const run = () => new Promise((resolve2, reject) => {
    const c = ensureCore(); if (!c) return reject(new Error('no core'));
    const timer = setTimeout(() => {
      coreWaiters = coreWaiters.filter(w => w.timer !== timer);
      try { c.kill(); } catch {}
      if (coreProc === c) coreProc = null;
      reject(new Error('Rust 核心响应超时'));
    }, timeoutMs ?? Math.min(130000, (reqObj.timeoutMs || 30000) + 10000));
    coreWaiters.push({ resolve: resolve2, reject, timer });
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
// --- 验证码 ---
if (path === '/api/auth/send-code' && req.method === 'POST') {
const { email} = await bodyJson(req);
if (!EMAIL_RE.test(email || '')) return json(res, 400, { ok: false, reason: 'bad_email', hint: '邮箱格式不对，再检查一下'});
const em = email.toLowerCase();
if (!(mailCfgCache || await loadMailCfg()))
return json(res, 503, { ok: false, reason: 'mail_not_configured',
  hint: '发信通道还没配，验证码发不出去：到设置 → 账号 → 发信通道，服务器已预填（smtp.qq.com:465），填一次发信邮箱和授权码保存，再点「发送测试邮件」确认' });
const prev = codes.get(em);
if (prev && prev.sentAt && Date.now() - prev.sentAt < 60e3)
return json(res, 429, { ok: false, reason: 'code_cooldown',
  hint: '验证码刚发过，60 秒后再重新获取，先去邮箱看看（包括垃圾箱）' });
const code = String(randomInt(100000, 1000000));
codes.set(em, { hash: sha(code), exp: Date.now() + 5 * 60e3, tries: 0, sentAt: Date.now()});
try {
const r = await sendMail(em, code);
if (!r.ok) { codes.delete(em); return json(res, 503, r); }
return json(res, 200, { ok: true, expiresIn: 300, cooldown: 60,
  hint: '验证码已发到邮箱，5 分钟内有效' });
} catch (e) { codes.delete(em);
return json(res, 502, { ok: false, reason: 'smtp_error',
  hint: /535|auth/i.test(e.message)
    ? '验证码没发出去：授权码不对或已失效，到设置 → 账号重新填授权码（去 QQ 邮箱重新生成）'
    : '验证码没发出去：' + e.message + '。检查授权码和 SMTP 是否开启，可先发测试邮件确认' }); }
}
if (path === '/api/auth/verify-code' && req.method === 'POST') {
const { email, code} = await bodyJson(req);
const v = verifyCodeDetailed(email, code);
return json(res, v.ok? 200: 400, v);
}
// --- 注册/登录 ---
if (path === '/api/auth/register' && req.method === 'POST') {
const { email, password, code} = await bodyJson(req);
const em = (email || '').toLowerCase();
if (!EMAIL_RE.test(em)) return json(res, 400, { ok: false, hint: '邮箱格式不对'});
if (!password || password.length < 6) return json(res, 400, { ok: false, hint: '密码至少 6 位'});
if (db.prepare('SELECT email FROM accounts WHERE email=?').get(em))
return json(res, 409, { ok: false, hint: '这个邮箱已注册，去登录'});
// 注册必须邮箱验证码校验，不降级绕过；未配发信先引导配置
if (!(mailCfgCache || await loadMailCfg()))
return json(res, 503, { ok: false, reason: 'mail_not_configured',
  hint: '注册需要邮箱验证码，但发信通道还没配：到设置 → 账号 → 发信通道，服务器已预填（smtp.qq.com:465），填一次发信邮箱和授权码保存，发测试邮件确认后回来注册' });
const v = verifyCodeDetailed(em, code);
if (!v.ok) return json(res, 400, v);
const salt = randomBytes(8).toString('hex');
db.prepare('INSERT INTO accounts(email,pass_hash,salt,created) VALUES(?,?,?,?)')
.run(em, hashPass(password, salt), salt, Date.now());
const token = randomBytes(24).toString('hex');
tokens.set(sha(token), em);
return json(res, 200, { ok: true, email: em, token, codeVerified: true});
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
ON CONFLICT(id) DO UPDATE SET title=excluded.title,
parent=COALESCE(excluded.parent,parent),updated=excluded.updated`).run(s);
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
db.prepare('DELETE FROM nodes WHERE session_id=?').run(sessMatch[1]); bumpNodes();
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
const nodeMatch = path.match(/^\/api\/memory\/nodes\/([^/]+)$/);
if (nodeMatch && (req.method === 'PATCH' || req.method === 'DELETE')) {
const id = decodeURIComponent(nodeMatch[1]);
if (req.method === 'DELETE') {
const gone = db.prepare('DELETE FROM nodes WHERE id=?').run(id);
db.prepare('UPDATE nodes SET parent=NULL WHERE parent=?').run(id); // 子节点不断链
bumpNodes();
return json(res, 200, { ok: true, deleted: Number(gone.changes || 0)});
}
const curNode = db.prepare('SELECT * FROM nodes WHERE id=?').get(id);
if (!curNode) return json(res, 404, { ok: false, hint: '节点不存在：' + id});
const b = await bodyJson(req);
const toArr = v => Array.isArray(v) ? v.map(String)
  : typeof v === 'string' ? v.split(/[,，]/).map(x => x.trim().replace(/^#/, '')).filter(Boolean) : null;
const next = { ...curNode };
if (typeof b.title === 'string') next.title = b.title;
if (typeof b.body === 'string') next.body = b.body;
if (typeof b.kind === 'string' && b.kind) next.kind = b.kind;
if (['L1', 'L2', 'L3'].includes(b.layer)) next.layer = b.layer;
if (Number.isFinite(+b.score) && b.score != null) next.score = Math.round(+b.score);
if ('parent' in b) next.parent = b.parent || null;
const tags = toArr(b.tags); if (tags) next.tags = JSON.stringify(tags);
const keys = toArr(b.keys ?? b.semKeys ?? b.sem_keys); if (keys) next.sem_keys = JSON.stringify(keys);
const mistake = recordEditMistake(curNode, next.body, '手动修改');
db.prepare(`UPDATE nodes SET title=?,body=?,kind=?,tags=?,sem_keys=?,score=?,layer=?,parent=? WHERE id=?`)
  .run(next.title, next.body, next.kind, next.tags, next.sem_keys, next.score, next.layer, next.parent, id);
bumpNodes(); // 编辑立即失效语料缓存，下一次检索同步新内容
return json(res, 200, { ok: true, mistake,
  node: db.prepare('SELECT * FROM nodes WHERE id=?').get(id)});
}
if (path === '/api/memory/extract' && req.method === 'POST') {
const { sessionId} = await bodyJson(req);
if (!sessionId) return json(res, 400, { ok: false, hint: '缺 sessionId'});
const made = extractNodes(sessionId);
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
  const r = await transcribeWithProvider({ providerId: slot.providerId,
    audio: Buffer.from(b.audioBase64, 'base64'), mime: b.mime, hotwords });
  const c = correctVoiceText(r.text, hotwords);
  return json(res, 200, { ok: true, text: c.text, rawText: r.text, fixes: c.fixes,
    engine: 'provider-stt', model: r.model, hotwords, prompt: r.prompt });
} catch (e) {
  return json(res, e.status || 502, { ok: false, reason: e.reason || 'stt_failed', hint: e.message, hotwords });
}
}

if (path === '/api/prompt/optimize' && req.method === 'POST') {
const b = await bodyJson(req);
const text = String(b.text || '').trim();
if (!text) return json(res, 400, { ok: false, hint: '先在输入框写一句需求，再点优化' });
if (text.length > 4000) return json(res, 400, { ok: false, hint: '内容太长，先缩短到 4000 字以内再优化' });
const local = localOptimizePrompt(text);
let engine = 'local-rules', note = '本地规则结构化（无模型），优化结果可编辑后再发送';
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
  next.title = summarizeNode(body, 'user').title;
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

// --- 记错本：查看/搜索/否定记入/删除 ---
if (path === '/api/memory/mistakes' && req.method === 'GET') {
const q = (url.searchParams.get('q') || '').trim();
const sid = url.searchParams.get('sessionId');
let rows = listMistakes();
if (sid) rows = rows.filter(m => !m.session_id || m.session_id === sid);
if (q) {
  const toks = tokenize(q).filter(t => t.length > 1);
  rows = rows.filter(m => m.wrong.includes(q) || m.correct.includes(q)
    || toks.some(t => m.wrong.includes(t) || m.correct.includes(t)));
}
const titles = {};
for (const m of rows) if (m.session_id && !(m.session_id in titles))
  titles[m.session_id] = sessionTitle(m.session_id);
return json(res, 200, { ok: true, total: rows.length,
  mistakes: rows.map(m => ({ ...m, sessionTitle: titles[m.session_id] || '' })) });
}
if (path === '/api/memory/mistakes' && req.method === 'POST') {
const b = await bodyJson(req);
const node = b.nodeId ? db.prepare('SELECT * FROM nodes WHERE id=?').get(b.nodeId) : null;
const wrong = String(b.wrong || node?.body || '').trim();
const correct = String(b.correct || '').trim();
if (!wrong) return json(res, 400, { ok: false, hint: '记错本要写清错在哪：给 wrong，或选中节点否定它' });
const row = recordMistake({ nodeId: node?.id || b.nodeId || null,
  sessionId: b.sessionId || node?.session_id || null,
  wrong, correct, source: b.source || '用户否定' });
if (!row) return json(res, 200, { ok: true, duplicate: true, hint: '这条记错已在本子里' });
// 否定且给了纠正内容：同步改节点，检索立即用纠正版
if (node && correct && normText(node.body) !== normText(correct)) {
  db.prepare('UPDATE nodes SET body=? WHERE id=?').run(correct, node.id);
  bumpNodes();
}
return json(res, 200, { ok: true, mistake: row });
}
const mistakeMatch = path.match(/^\/api\/memory\/mistakes\/([^/]+)$/);
if (mistakeMatch && req.method === 'DELETE') {
const gone = db.prepare('DELETE FROM mistakes WHERE id=?')
  .run(decodeURIComponent(mistakeMatch[1]));
mistakesCache = null;
return json(res, 200, { ok: true, deleted: Number(gone.changes || 0) });
}
if (path === '/api/memory/search' && req.method === 'GET') {
const sid = url.searchParams.get('sessionId');
const q = url.searchParams.get('q') || '';
const limit = url.searchParams.get('limit') ?? 8;
const scope = sid ? memoryScopeOf(sid) : null;
const mode = url.searchParams.get('mode') || 'hybrid';
// 优先 Rust 记忆引擎（memchain-memory），失败降级 JS；engine 如实标注，
// results 契约不变（节点字段 + rank/bm25/vec/vecSrc 及可选标注）。
const rust = await searchMemoryViaRust(q, limit, scope, mode);
if (rust.results) return json(res, 200, { ok: true, engine: 'rust', results: rust.results });
return json(res, 200, { ok: true, engine: 'js', engineNote: rust.fallback,
  results: await searchMemoryAsync(q, limit, scope, mode)});
}
// SLC 状态与降级回收：L1 近期原文 / L2 摘要 / L3 索引；预算超限时先清 RAG、再压 L1 远端、最后压 L2
if (path === '/api/memory/slc' && req.method === 'GET') {
const rows = db.prepare('SELECT layer, COUNT(*) c, SUM(LENGTH(body)) bytes FROM nodes GROUP BY layer').all();
return json(res, 200, { ok: true, layers: rows, prefetchSize: slcPrefetch.size, stats: slcStats,
prefetchHitRate: slcStats.prefetchAdded ? +(slcStats.prefetchHits / slcStats.prefetchAdded).toFixed(4) : null,
budgetTokens: 1000000 });
}
if (path === '/api/memory/slc/rebalance' && req.method === 'POST') {
// 降级回收与 Rust memchain-core/src/slc.rs 同口径，严格三相位、达标即停：
// 1) 先清 RAG 片段（降 L3 索引） 2) 再 L1 远端压 L2 3) 最后原 L2 压 L3；
// L3 的 TAG 索引永不回收。占用按当前形态估算（字数≈token 上限，
// L1 原文全量 / L2 摘要 1/4 / L3 索引 1/16），预算默认 1M 工作预算；
// 旧 budgetNodes 按每节点 50 token 折算兼容。
const b = await bodyJson(req).catch(() => ({}));
const budgetTokens = Math.max(0, Math.floor(
  b.budgetTokens != null ? b.budgetTokens : b.budgetNodes ? b.budgetNodes * 50 : 1000000));
const all = db.prepare('SELECT * FROM nodes ORDER BY created ASC, rowid ASC').all(); // 旧→新
const formTokens = (n, layer) => Math.ceil(Math.max(1, String(n.body || '').length) *
  (layer === 'L1' ? 1 : layer === 'L2' ? 0.25 : 0.0625));
const tokensBefore = all.reduce((a, n) => a + formTokens(n, n.layer), 0);
let tokensAfter = tokensBefore;
const actions = [];
const apply = (n, to, phase) => {
  const savedTokens = formTokens(n, n.layer) - formTokens(n, to);
  db.prepare('UPDATE nodes SET layer=? WHERE id=?').run(to, n.id);
  actions.push({ id: n.id, kind: n.kind, from: n.layer, to, phase, savedTokens });
  tokensAfter -= savedTokens;
};
const isTag = n => String(n.kind).startsWith('TAG');
const oldestFirst = (x, y) => (x.created - y.created) || ((x.score || 0) - (y.score || 0));
// 相位 1：清 RAG 片段（深层、旧、低分优先）
for (const n of all.filter(n => !isTag(n) && n.layer !== 'L3')
    .sort((x, y) => (x.layer === y.layer ? 0 : y.layer > x.layer ? 1 : -1) || oldestFirst(x, y))) {
  if (tokensAfter <= budgetTokens) break;
  apply(n, 'L3', 1);
}
// 相位 2：L1 远端（最旧的 L1）压 L2
for (const n of all.filter(n => isTag(n) && n.layer === 'L1').sort(oldestFirst)) {
  if (tokensAfter <= budgetTokens) break;
  apply(n, 'L2', 2);
}
// 相位 3：原 L2 压 L3（本轮刚压下的不二次压缩：n.layer 为快照值）
for (const n of all.filter(n => isTag(n) && n.layer === 'L2').sort(oldestFirst)) {
  if (tokensAfter <= budgetTokens) break;
  apply(n, 'L3', 3);
}
if (actions.length) bumpNodes();
const moved = { toL2: actions.filter(a => a.to === 'L2').length,
  toL3: actions.filter(a => a.to === 'L3').length,
  ragCleared: actions.filter(a => a.phase === 1).length };
return json(res, 200, { ok: true, total: all.length, moved, budgetTokens,
  tokensBefore, tokensAfter, satisfied: tokensAfter <= budgetTokens,
  actions: actions.slice(0, 1000) });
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
  const rust = await searchMemoryViaRust(lastUser.content, 5, scope, 'hybrid');
  hits = rust.results || await searchMemoryAsync(lastUser.content, 5, scope);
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
if (manifest.dsh?.bundle){ const pv=await coreLogic({op:'plugin.validate',name,bundle:String(manifest.dsh.bundle)});
  if(!pv){ /* 旧核心无此 op 时再直查一次区分拒绝与不支持 */ try{ const r=coreBin()?await callCore({op:'plugin.validate',name,bundle:String(manifest.dsh.bundle)},3000):null;
    if(r&&!r.ok&&!/未知|unknown/i.test(r.error||'')) return json(res,400,{ok:false,hint:r.error}); }catch{} } }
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
parent=excluded.parent,pinned=excluded.pinned,archived=excluded.archived,
goal=excluded.goal,updated=excluded.updated`)
.run(s.id, s.title || '新对话', s.parent || null, s.pinned? 1: 0, s.archived? 1: 0,
s.goal || '', s.workPath || '', s.created || Date.now(), s.updated || Date.now());
db.prepare('DELETE FROM messages WHERE session_id=?').run(s.id);
(s.messages || []).forEach((m, i) =>
db.prepare('INSERT INTO messages(session_id,role,text,meta,created) VALUES(?,?,?,?,?)')
.run(s.id, m.role, m.text || '', m.meta || '', (s.created || Date.now()) + i));
for (const n of s.nodes || [])
db.prepare(`INSERT INTO nodes(id,session_id,title,body,kind,tags,sem_keys,score,layer,parent,created)
VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id,
title=excluded.title,body=excluded.body,kind=excluded.kind,tags=excluded.tags,
sem_keys=excluded.sem_keys,score=excluded.score,layer=excluded.layer,
parent=excluded.parent,created=excluded.created`)
.run(n.id, s.id, n.title || '', n.body || '', n.kind || 'RAG 语义点',
JSON.stringify(Array.isArray(n.tags) ? n.tags : typeof n.tags === 'string'
  ? n.tags.split(/[,，]/).map(x => x.trim()).filter(Boolean) : []),
JSON.stringify(Array.isArray(n.keys || n.semKeys || n.sem_keys)
  ? (n.keys || n.semKeys || n.sem_keys)
  : typeof (n.keys || n.sem_keys) === 'string'
    ? (n.keys || n.sem_keys).split(/[,，]/).map(x => x.trim()).filter(Boolean) : []),
n.score || 0, n.layer || 'L1', n.parent || null, n.created || Date.now());
}
db.prepare('COMMIT').run(); bumpNodes();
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
function teamRoom(code) {
  if (!teamRooms.has(code)) teamRooms.set(code, { created: Date.now(), members: new Set(), seq: 0, events: [] });
  return teamRooms.get(code);
}
if (path === '/api/team/create' && req.method === 'POST') {
  const rustCode = await coreLogic({op:'team.code',seed:Date.now()^randomInt(0,1e9)});
  const code = rustCode?.code || String(randomInt(100000, 1000000));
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
  try {
    const vm = await import('node:vm');
    // 沙箱纪律：ctx/module/console 全部在 vm 上下文内创建，宿主对象一个不传进去，
    // 且禁用字符串代码生成——否则插件可经 ctx.tools.register.constructor 拿到宿主
    // Function 逃逸到 process/fs（实测可逃）。config 以 JSON 文本传入、上下文内解析。
    const sandbox = Object.create(null);
    const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    vm.runInContext(
      'globalThis.module={exports:{}};globalThis.exports=globalThis.module.exports;' +
      'globalThis.console={log:()=>{},warn:()=>{},error:()=>{}};' +
      'globalThis.__tools=[];' +
      'globalThis.__config=JSON.parse(' + JSON.stringify(JSON.stringify(b.config || {})) + ');' +
      'globalThis.__ctx={tools:{register:t=>__tools.push({name:String(t.name),desc:String(t.desc||"")})},' +
      'log:()=>{},config:__config};',
      context, { timeout: 3000 });
    vm.runInContext(String(b.code), context, { timeout: 3000 });
    // apply 也在上下文内同步启动（vm timeout 能拦同步死循环），异步部分再限时等待
    vm.runInContext(
      'globalThis.__hasApply=typeof (module.exports.apply||module.exports)==="function";' +
      'globalThis.__p=__hasApply?(async()=>{const a=module.exports.apply||module.exports;' +
      'await a(__ctx,__config);})():null;',
      context, { timeout: 3000 });
    if (!sandbox.__hasApply) return json(res, 400, { ok: false, hint: '插件未导出 apply(ctx)' });
    await Promise.race([sandbox.__p,
      new Promise((_, rej) => setTimeout(() => rej(new Error('插件 apply 超过 3 秒未完成')), 3000))]);
    const tools = JSON.parse(JSON.stringify(sandbox.__tools || []));
    return json(res, 200, { ok: true, tools, hint: '插件已加载，工具注册成功' });
  } catch (e) { return json(res, 400, { ok: false, hint: '插件加载失败：' + e.message }); }
}

// --- 静态前端 ---
// React TS 新前端（逐步替代单文件）：/react/ 提供 frontend-dist 构建产物
if (path === '/react' || path.startsWith('/react/')) {
  const rel = path === '/react' ? 'index.html' : path.slice('/react/'.length) || 'index.html';
  const distRoot = join(here, '..', 'frontend-dist');
  const fp = join(distRoot, rel);
  if (!fp.startsWith(distRoot)) return json(res, 403, { ok:false, hint:'路径不允许' });
  try { const buf = await readFile(fp);
    const ct = fp.endsWith('.html')?'text/html; charset=utf-8':fp.endsWith('.js')?'text/javascript':fp.endsWith('.css')?'text/css':'application/octet-stream';
    res.writeHead(200, {'content-type':ct,'cache-control':'no-store'}); return res.end(buf);
  } catch { return json(res, 404, { ok:false, hint:'React 前端未构建（frontend-dist 缺失），单文件界面仍在 /' }); }
}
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
// 更新事务恢复：上次更新中途崩溃（journal 还在）→ 按备份清单回滚并验真，避免新旧混合。
// 回滚成功才删 journal、改版本号，并钉住中断的版本防自动轮立刻重装同一坏包；
// 回滚失败保留 journal，下次启动继续回滚，绝不假装恢复。
let journalRolledBackSidecar = false;
try {
  const jp = join(dataDir, 'update-journal.json');
  if (existsSync(jp)) {
    const j = JSON.parse(await readFile(jp, 'utf8'));
    let metaFiles = Array.isArray(j.meta) && j.meta.length ? j.meta : null;
    if (!metaFiles) { // 旧格式 journal 无清单：以备份目录实际文件为准
      metaFiles = [];
      for (const rel of j.files || []) {
        const p = join(j.backupDir || '', rel);
        if (UPDATE_FILES[rel] && existsSync(p))
          metaFiles.push({ rel, existed: true, sha256: await fileSha(p) });
      }
    }
    if (!metaFiles.length) throw new Error('journal 备份清单为空或备份文件缺失');
    await restoreFromBackup(j.backupDir, metaFiles);
    const prev = j.prevVersion || VERSION;
    kvSet('app-version', prev);
    if (j.version && cmpVer(j.version, prev) > 0) kvSet('update-ignore-version', j.version);
    kvSet('prev-app-version', ''); kvSet('last-backup', ''); kvSet('update-pending', '');
    kvSet('update-event', JSON.stringify({ type: 'error',
      hint: '上次更新中途中断，已自动回滚到 ' + prev + '（中断版本已钉住，不会自动重装）', at: Date.now() }));
    await rm(jp, { force: true });
    journalRolledBackSidecar = metaFiles.some(f => f.rel === 'sidecar/server.mjs');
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
