// 忆链 MemChain sidecar：本地服务薄层
// 业务逻辑全部在 Rust core 长驻服务（memchain-core）：账号/发信、
// 会话/消息/记忆/SLC、模型对话与多智能体、语音、插件/技能/MCP、
// 团队同步、文件/执行/权限、热更新全链。sidecar 只做：
// - HTTP 路由转发（/api/* → core op，响应体由 core 组装原样回）
// - 静态前端托管（frontend-dist）
// - core 子进程监管（主通道 + 更新通道双长驻进程）与更新定时器
// - 更新落地后重启自身（壳监管模式下退出待看门狗拉起）
// 密钥纪律：API key/SMTP 授权码只在 data/credentials.json（0600）
// 与环境变量里，core 按需读取，sidecar 不接触、不回显。
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';

// 剥离 Windows 扩展路径前缀 \\?\（Node realpath 对该形式入口报 EISDIR，壳已剥离，这里再防一层）
const dunce = p => typeof p === 'string'
  ? p.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
  : p;
const here = dunce(dirname(fileURLToPath(import.meta.url)));
const appRoot = join(here, '..'); // 应用根：sidecar/ 与 frontend-dist/ 的父目录
const frontendDistRoot = join(appRoot, 'frontend-dist');
const dataDir = dunce(process.env.MEMCHAIN_DATA_DIR) || join(here, '..', 'data');
const dbPath = join(dataDir, 'memchain.db');
const credPath = join(dataDir, 'credentials.json');
const port = +(process.env.MEMCHAIN_PORT || 17890);
const VERSION = '0.3.32';
const workspaceRoot = resolve(dunce(process.env.MEMCHAIN_WORKSPACE) || join(here, '..', 'workspace'));
try { await mkdir(workspaceRoot, { recursive: true }); await mkdir(dataDir, { recursive: true }); }
catch (e) { console.error('数据/工作目录无法创建（权限或磁盘问题）：', e.message); process.exit(2); }
process.on('uncaughtException', e => { console.error('本地服务未捕获异常，退出待壳重启：', e); process.exit(3); });
process.on('unhandledRejection', e => { console.error('本地服务未处理拒绝（继续运行）：', e); });

function json(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}
async function bodyJson(req) {
  let b = ''; for await (const c of req) { b += c; if (b.length > 3e7) throw new Error('body too large'); }
  return b ? JSON.parse(b) : {};
}

// ---------- Rust 核心（memchain-core）长驻通道 ----------
// 双通道：main 跑全部业务 op；update 专跑更新落地/回滚/自动轮/
// 启动恢复（下载与冒烟耗时不堵业务请求，更新并发门在同一进程内）。
function coreBin() {
  const exe = process.platform === 'win32' ? 'memchain-core.exe' : 'memchain-core';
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
const channels = {
  main: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
  update: { proc: null, buf: '', waiters: [], chain: Promise.resolve() },
};
function ensureCore(ch) {
  if (ch.proc && !ch.proc.killed) return ch.proc;
  const bin = coreBin(); if (!bin) return null;
  const c = spawn(bin, [], { env: process.env });
  ch.proc = c; ch.buf = '';
  c.stdout.setEncoding('utf8');
  c.stdout.on('data', d => {
    ch.buf += d;
    let i;
    while ((i = ch.buf.indexOf('\n')) >= 0) {
      const line = ch.buf.slice(0, i); ch.buf = ch.buf.slice(i + 1);
      const w = ch.waiters[0]; if (!w) continue;
      let parsed; try { parsed = JSON.parse(line); }
      catch { ch.waiters.shift(); clearTimeout(w.timer); w.reject(new Error('Rust 核心返回异常：' + line.slice(0, 200))); continue; }
      if (w.onEvent && parsed.event && parsed.event !== 'done' && parsed.event !== 'error') { w.onEvent(parsed); continue; }
      ch.waiters.shift(); clearTimeout(w.timer); w.resolve(parsed);
    }
  });
  const die = e => {
    if (ch.proc === c) ch.proc = null;
    const ws = ch.waiters; ch.waiters = [];
    for (const w of ws) { clearTimeout(w.timer); w.reject(e || new Error('Rust 核心进程已退出')); }
  };
  c.on('error', die);
  c.on('close', () => die(new Error('Rust 核心进程已退出')));
  c.stderr.on('data', () => {});
  return c;
}
function callCore(reqObj, timeoutMs, onEvent, channel = 'main') {
  const ch = channels[channel];
  const run = () => new Promise((resolve2, reject) => {
    const c = ensureCore(ch); if (!c) return reject(new Error('no core'));
    const timer = setTimeout(() => {
      ch.waiters = ch.waiters.filter(w => w.timer !== timer);
      try { c.kill(); } catch {}
      if (ch.proc === c) ch.proc = null;
      reject(new Error('Rust 核心响应超时'));
    }, timeoutMs ?? 40000);
    ch.waiters.push({ resolve: resolve2, reject, timer, onEvent });
    c.stdin.write(JSON.stringify(reqObj) + '\n', e => {
      if (e) { clearTimeout(timer); ch.waiters = ch.waiters.filter(w => w.timer !== timer); reject(e); }
    });
  });
  const p = ch.chain.then(run, run);
  ch.chain = p.catch(() => {});
  return p;
}
// core op 统一入口：附运行上下文；失败按 status/hint/reason 回，
// core 缺失/太旧明确 503 人话提示重装，绝不降级假装成功。
async function coreData(op, payload = {}, opts = {}) {
  if (!coreBin()) {
    // 记忆/提示词/更新落地这批原走 callCoreOp：缺 core 与太旧同报
    // core_outdated（点名不支持什么），其余路由报 core_missing
    if (opts.outdatedWhat) return { status: 503, body: { ok: false, reason: 'core_outdated',
      hint: 'Rust 核心组件版本太旧或未就绪，不支持' + opts.outdatedWhat
        + '：请安装最新版忆链安装包后重试（热更新换不了核心组件，本版需重装一次）' } };
    return { status: 503, body: { ok: false, reason: 'core_missing',
      hint: 'Rust 核心组件未就绪，本地服务暂时用不了：请安装最新版忆链安装包后重试' } };
  }
  let r;
  try {
    r = await callCore({ op, dbPath, credPath, dataDir, appRoot,
      workspace: workspaceRoot, codeVersion: VERSION, nodePath: process.execPath,
      ...payload }, opts.timeout, opts.onEvent, opts.channel);
  } catch (e) {
    return { status: 502, body: { ok: false, reason: 'core_error',
      hint: 'Rust 核心响应异常：' + e.message } };
  }
  if (!r.ok) {
    if (/未知 op/.test(r.error || '')) return { status: 503, body: { ok: false, reason: 'core_outdated',
      hint: 'Rust 核心版本太旧，不支持这批功能：请安装最新版忆链安装包（热更新换不了核心组件）' } };
    return { status: r.status || 500,
      body: { ok: false, hint: r.hint || r.error || '操作失败', ...(r.reason ? { reason: r.reason } : {}) } };
  }
  return { status: 200, body: r };
}
// 路由转发：core 路由 op 回 {httpStatus, body} 包装，剥壳原样回
// HTTP；数据 op 直接回响应体。返回最终响应体供调用方看 needRestart 等。
async function coreRoute(res, op, payload = {}, opts = {}) {
  const { status, body } = await coreData(op, payload, opts);
  if (status === 200 && body && typeof body.httpStatus === 'number' && body.body) {
    json(res, body.httpStatus, body.body);
    return body.body;
  }
  json(res, status, body);
  return body;
}

function restartSelf() {
  // 壳监管模式：直接退出，由壳看门狗拉起新版（避免自重启进程与壳监管冲突/双进程占端口）
  if (process.env.MEMCHAIN_SUPERVISED === '1') { setTimeout(() => process.exit(75), 300); return; }
  const target = dunce(fileURLToPath(import.meta.url));
  const wrapper = "setTimeout(()=>{require('child_process').spawn(process.execPath,"
    + "[process.argv[1]],{detached:true,stdio:'ignore',env:process.env}).unref()},900)";
  const child = spawn(process.execPath, ['-e', wrapper, target],
    { detached: true, stdio: 'ignore', env: process.env, cwd: process.cwd() });
  child.unref();
  setTimeout(() => process.exit(0), 300);
}

// ---------- 热更新自动轮（逻辑在 core update.tick，这里只定时） ----------
let tickBusy = false, tickQueued = false, manualUpdateBusy = false;
async function runUpdateTick() {
  if (tickBusy || manualUpdateBusy) { tickQueued = true; return null; }
  tickBusy = true;
  try {
    const { status, body } = await coreData('update.tick', {}, { timeout: 300000, channel: 'update' });
    const out = status === 200 && body.body ? body.body : null;
    if (!out) { console.log('memchain auto-update failed:', body.hint || status); return null; }
    for (const line of out.logs || []) console.log(line);
    if (out.needRestart) restartSelf();
    return out.nextDelayMs;
  } finally {
    tickBusy = false;
    if (tickQueued && !manualUpdateBusy) { tickQueued = false; setImmediate(() => runUpdateTick()); }
  }
}
// 手动更新/回滚：并发手动撞车明确 409（一成一忙，不排队等重启
// 把请求掐断）；自动轮在跑时等它结束再落地（原口径自动轮抓取
// 阶段不挡手动、落地阶段靠 core 并发门，这里等整轮更稳）。
async function manualUpdateRoute(res, op, payload, opts) {
  if (manualUpdateBusy)
    return json(res, 409, { ok: false, hint: '已有更新正在进行，请稍候再试' });
  manualUpdateBusy = true;
  for (let waited = 0; tickBusy && waited < 120000; waited += 100)
    await new Promise(r => setTimeout(r, 100));
  if (tickBusy) {
    manualUpdateBusy = false;
    return json(res, 409, { ok: false, hint: '已有更新正在进行，请稍候再试' });
  }
  try {
    return await coreRoute(res, op, payload, opts);
  } finally {
    manualUpdateBusy = false;
    if (tickQueued) { tickQueued = false; setImmediate(() => runUpdateTick()); }
  }
}
function startUpdateLoop(initialDelayMs, disabled) {
  if (disabled) return;
  const tick = async () => {
    const next = await runUpdateTick().catch(() => null);
    setTimeout(tick, next > 0 ? next : 10000);
  };
  setTimeout(tick, initialDelayMs);
}

// ---------- HTTP ----------
// maxHeaderSize 放宽：记忆检索 GET 带中文查询时 URL 编码膨胀，默认 16KB
// 在约 2000 汉字查询时直接 431（实测），本地服务放宽到 64KB
const server = createServer({ maxHeaderSize: 65536 }, async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const path = url.pathname;
  const method = req.method;
  try {
    // 防跨站请求：写操作必须带同源界面加的自定义头；跨站 Origin 直接拒
    if (path.startsWith('/api/') && method !== 'GET') {
      const origin = req.headers.origin;
      if (origin) { try { if (new URL(origin).host !== req.headers.host)
        return json(res, 403, { ok: false, hint: '跨站请求已拒绝' }); } catch {
        return json(res, 403, { ok: false, hint: '跨站请求已拒绝' }); } }
      if (req.headers['x-memchain-client'] !== '1')
        return json(res, 403, { ok: false, hint: '请求缺少忆链客户端标记，已拒绝（请从忆链界面操作）' });
    }
    if (path === '/api/health') {
      const { status, body } = await coreData('app.health',
        { instance: process.env.MEMCHAIN_INSTANCE || '' }, { timeout: 10000 });
      if (status === 200 && body.body)
        return json(res, 200, { ...body.body, pid: process.pid, core: true });
      // core 缺失/太旧时健康检查仍如实回报（界面据此提示重装）
      return json(res, 200, { ok: true, app: 'memchain', version: VERSION, codeVersion: VERSION,
        dbRecovered: null, pid: process.pid, instance: process.env.MEMCHAIN_INSTANCE || '',
        workspace: workspaceRoot, updateSource: true, channel: 'debug', mail: false,
        core: !!coreBin() });
    }

    // --- 发信通道 / 账号 ---
    if (path === '/api/mail/config' && method === 'GET')
      return await coreRoute(res, 'mail.config.get');
    if (path === '/api/mail/config' && method === 'POST')
      return await coreRoute(res, 'mail.config.post', { body: await bodyJson(req) });
    if (path === '/api/mail/test' && method === 'POST')
      return await coreRoute(res, 'mail.test', { body: await bodyJson(req) }, { timeout: 60000 });
    if (path === '/api/auth/send-code' && method === 'POST')
      return await coreRoute(res, 'auth.sendCode', { body: await bodyJson(req) }, { timeout: 60000 });
    if (path === '/api/auth/verify-code' && method === 'POST')
      return await coreRoute(res, 'auth.code.verify', { body: await bodyJson(req) });
    if (path === '/api/auth/register' && method === 'POST')
      return await coreRoute(res, 'auth.register', { body: await bodyJson(req) });
    if (path === '/api/auth/login' && method === 'POST')
      return await coreRoute(res, 'auth.login', { body: await bodyJson(req) });

    // --- 会话 / 消息 ---
    if (path === '/api/sessions' && method === 'GET')
      return await coreRoute(res, 'sessions.list');
    if (path === '/api/sessions' && method === 'POST')
      return await coreRoute(res, 'sessions.create', { body: await bodyJson(req) });
    const sessMatch = path.match(/^\/api\/sessions\/([^/]+)$/);
    if (sessMatch && method === 'PATCH')
      return await coreRoute(res, 'sessions.patch', { id: sessMatch[1], body: await bodyJson(req) });
    if (sessMatch && method === 'DELETE')
      return await coreRoute(res, 'sessions.delete', { id: sessMatch[1] });
    const msgMatch = path.match(/^\/api\/sessions\/([^/]+)\/messages$/);
    if (msgMatch && method === 'GET')
      return await coreRoute(res, 'messages.list', { sessionId: msgMatch[1] });
    if (msgMatch && method === 'POST')
      return await coreRoute(res, 'messages.post', { sessionId: msgMatch[1], body: await bodyJson(req) });
    if (msgMatch && method === 'DELETE')
      return await coreRoute(res, 'messages.truncate',
        { sessionId: decodeURIComponent(msgMatch[1]), keep: url.searchParams.get('keep') });

    // --- 记忆节点 / 提炼 / 语义修改 / 记错本 / 检索 / SLC ---
    if (path === '/api/memory/nodes' && method === 'GET')
      return await coreRoute(res, 'nodes.list', { sessionId: url.searchParams.get('sessionId') });
    if (path === '/api/memory/nodes' && method === 'POST')
      return await coreRoute(res, 'nodes.create', { body: await bodyJson(req) });
    const nodeMatch = path.match(/^\/api\/memory\/nodes\/([^/]+)$/);
    if (nodeMatch && method === 'PATCH')
      return await coreRoute(res, 'nodes.patch',
        { id: decodeURIComponent(nodeMatch[1]), body: await bodyJson(req) });
    if (nodeMatch && method === 'DELETE')
      return await coreRoute(res, 'nodes.delete', { id: decodeURIComponent(nodeMatch[1]) });
    if (path === '/api/memory/extract' && method === 'POST')
      return await coreRoute(res, 'memory.extractSession',
        { body: await bodyJson(req) }, { outdatedWhat: '记忆提炼' });
    if (path === '/api/memory/semantic-edit' && method === 'POST')
      return await coreRoute(res, 'memory.semanticEdit',
        { body: await bodyJson(req) }, { timeout: 180000, outdatedWhat: '记忆总结' });
    if (path === '/api/memory/mistakes' && method === 'GET')
      return await coreRoute(res, 'mistakes.list',
        { q: url.searchParams.get('q') || '', sessionId: url.searchParams.get('sessionId') });
    if (path === '/api/memory/mistakes' && method === 'POST')
      return await coreRoute(res, 'mistakes.create', { body: await bodyJson(req) });
    const mistakeMatch = path.match(/^\/api\/memory\/mistakes\/([^/]+)$/);
    if (mistakeMatch && method === 'DELETE')
      return await coreRoute(res, 'mistakes.delete', { id: decodeURIComponent(mistakeMatch[1]) });
    if (path === '/api/memory/search' && method === 'GET')
      return await coreRoute(res, 'memory.searchSession', {
        q: url.searchParams.get('q') || '',
        limit: url.searchParams.get('limit') ?? undefined,
        sessionId: url.searchParams.get('sessionId') || undefined,
        mode: url.searchParams.get('mode') || undefined }, { outdatedWhat: '记忆检索' });
    if (path === '/api/memory/slc' && method === 'GET')
      return await coreRoute(res, 'memory.slc');
    if (path === '/api/memory/slc/rebalance' && method === 'POST')
      return await coreRoute(res, 'memory.rebalance',
        { body: await bodyJson(req).catch(() => ({})) });

    // --- 语音 / 提示词优化 ---
    if (path === '/api/voice/hotwords' && method === 'POST')
      return await coreRoute(res, 'voice.hotwords', { body: await bodyJson(req) });
    if (path === '/api/voice/correct' && method === 'POST')
      return await coreRoute(res, 'voice.correct', { body: await bodyJson(req) });
    if (path === '/api/voice/transcribe' && method === 'POST')
      return await coreRoute(res, 'voice.transcribeRoute',
        { body: await bodyJson(req) }, { timeout: 180000 });
    if (path === '/api/prompt/optimize' && method === 'POST')
      return await coreRoute(res, 'prompt.optimizeRoute',
        { body: await bodyJson(req) }, { timeout: 300000, outdatedWhat: '提示词优化' });

    // --- 提供商 / 模型探测 ---
    if (path === '/api/providers' && method === 'GET')
      return await coreRoute(res, 'providers.list');
    if (path === '/api/providers' && method === 'POST')
      return await coreRoute(res, 'providers.upsert', { body: await bodyJson(req) });
    const provMatch = path.match(/^\/api\/providers\/([^/]+)$/);
    if (provMatch && method === 'DELETE')
      return await coreRoute(res, 'providers.delete', { id: provMatch[1] });
    if (path === '/api/models/fetch' && method === 'POST')
      return await coreRoute(res, 'models.fetch', { body: await bodyJson(req) }, { timeout: 60000 });
    if (path === '/api/providers/test' && method === 'POST')
      return await coreRoute(res, 'providers.test', { body: await bodyJson(req) }, { timeout: 60000 });

    // --- 模型对话（流式 SSE 转发） ---
    if (path === '/api/chat' && method === 'POST') {
      const b = await bodyJson(req);
      if (!coreBin()) return json(res, 503, { ok: false, reason: 'core_outdated',
        hint: 'Rust 核心组件版本太旧或未就绪，不支持记忆检索：请安装最新版忆链安装包后重试（热更新换不了核心组件，本版需重装一次）' });
      let headersSent = false;
      const ensureSse = () => {
        if (headersSent) return;
        headersSent = true;
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store', connection: 'keep-alive' });
      };
      const sse = obj => { ensureSse(); res.write('data: ' + JSON.stringify(obj) + '\n\n'); };
      try {
        const r = await callCore({ op: 'chat.send', dbPath, credPath, dataDir, appRoot,
          workspace: workspaceRoot, codeVersion: VERSION, nodePath: process.execPath, body: b },
          190000, ev => { if (ev.event === 'delta' && ev.content)
            sse({ choices: [{ delta: { content: ev.content } }] }); });
        const out = r && r.body ? r.body : r;
        if (!r.ok || (out && out.ok === false)) {
          const hint = (out && out.hint) || r.hint || r.error || '模型调用失败';
          if (!headersSent && out && out.phase === 'pre')
            return json(res, r.httpStatus || r.status || 400, { ok: false, hint });
          if (!headersSent && /未知 op/.test(r.error || ''))
            return json(res, 503, { ok: false, reason: 'core_outdated',
              hint: 'Rust 核心版本太旧，不支持模型对话：请安装最新版忆链安装包（热更新换不了核心组件）' });
          sse({ error: { message: hint } });
        }
      } catch (e) {
        if (!headersSent)
          return json(res, 502, { ok: false, reason: 'core_error', hint: 'Rust 核心响应异常：' + e.message });
        sse({ error: { message: e.message } });
      }
      ensureSse();
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    if (path === '/api/multi' && method === 'POST')
      return await coreRoute(res, 'multi.send', { body: await bodyJson(req) }, { timeout: 300000 });

    // --- 插件 / 前端状态镜像 / 共享 / 任务 ---
    if (path === '/api/plugins' && method === 'GET')
      return await coreRoute(res, 'plugins.list');
    if (path === '/api/plugins' && method === 'POST')
      return await coreRoute(res, 'plugins.create', { body: await bodyJson(req) });
    if (path === '/api/plugins/load' && method === 'POST') {
      const b = await bodyJson(req);
      if (!b.code) return json(res, 400, { ok: false, hint: '缺插件代码 code' });
      return await coreRoute(res, 'plugin.load', { code: b.code, config: b.config || {} });
    }
    const plugMatch = path.match(/^\/api\/plugins\/([^/]+)$/);
    if (plugMatch && method === 'DELETE')
      return await coreRoute(res, 'plugins.delete', { name: decodeURIComponent(plugMatch[1]) });
    if (plugMatch && method === 'PATCH')
      return await coreRoute(res, 'plugins.patch',
        { name: decodeURIComponent(plugMatch[1]), body: await bodyJson(req) });
    if (path === '/api/state' && method === 'GET')
      return await coreRoute(res, 'state.get');
    if (path === '/api/state' && method === 'PUT')
      return await coreRoute(res, 'state.put', { body: await bodyJson(req) });
    if (path === '/api/share/organize' && method === 'POST')
      return await coreRoute(res, 'share.organize', { body: await bodyJson(req) });
    const shareDel = path.match(/^\/api\/share\/([^/]+)$/);
    if (shareDel && method === 'DELETE')
      return await coreRoute(res, 'share.delete', { id: decodeURIComponent(shareDel[1]) });
    if (path === '/api/share/groups' && method === 'GET')
      return await coreRoute(res, 'share.groups');
    if (path === '/api/tasks' && method === 'GET')
      return await coreRoute(res, 'tasks.get');
    if (path === '/api/tasks' && method === 'PUT')
      return await coreRoute(res, 'tasks.put', { body: await bodyJson(req) });

    // --- Skill / MCP ---
    if (path === '/api/skills/detect' && method === 'GET') {
      const extra = (url.searchParams.get('dirs') || '').split(',').map(x => x.trim()).filter(Boolean);
      return await coreRoute(res, 'skills.detect', { home: homedir(), dirs: extra });
    }
    if (path === '/api/skills/import' && method === 'POST') {
      const b = await bodyJson(req);
      if (!b.path) return json(res, 400, { ok: false, hint: '先选择或填写 Skill 路径' });
      return await coreRoute(res, 'skills.import', { path: b.path });
    }
    if (path === '/api/mcp/servers' && method === 'GET')
      return await coreRoute(res, 'mcp.servers.get');
    if (path === '/api/mcp/servers' && method === 'PUT')
      return await coreRoute(res, 'mcp.servers.put', { body: await bodyJson(req) });
    if (path === '/api/mcp/test' && method === 'POST') {
      const b = await bodyJson(req);
      return await coreRoute(res, 'mcp.test', { ...b, clientVersion: VERSION });
    }

    // --- 热更新 ---
    if (path === '/api/update/check' && method === 'GET')
      return await coreRoute(res, 'update.check', {}, { timeout: 90000 });
    if (path === '/api/update/apply' && method === 'POST') {
      const out = await manualUpdateRoute(res, 'update.applyRoute',
        { body: await bodyJson(req) },
        { timeout: 300000, channel: 'update', outdatedWhat: '热更新落地' });
      if (out && out.needRestart) restartSelf();
      return;
    }
    if (path === '/api/update/rollback' && method === 'POST') {
      const out = await manualUpdateRoute(res, 'update.rollbackRoute',
        { body: await bodyJson(req).catch(() => ({})) },
        { timeout: 180000, channel: 'update', outdatedWhat: '更新回滚' });
      if (out && out.needRestart) restartSelf();
      return;
    }
    if (path === '/api/update/channel' && method === 'GET')
      return await coreRoute(res, 'update.channel.get');
    if (path === '/api/update/channel' && method === 'PUT') {
      const out = await coreRoute(res, 'update.channel.put', { body: await bodyJson(req) });
      if (out && out.ok) runUpdateTick(); // 切换后立刻补跑一轮
      return;
    }
    if (path === '/api/update/status' && method === 'GET')
      return await coreRoute(res, 'update.status');

    // --- 权限档 / 本地文件 / 执行命令 ---
    if (path === '/api/perm' && method === 'GET')
      return await coreRoute(res, 'perm.get');
    if (path === '/api/perm' && method === 'PUT')
      return await coreRoute(res, 'perm.put', { body: await bodyJson(req) });
    if (path === '/api/files/list' && method === 'GET')
      return await coreRoute(res, 'files.list', { path: url.searchParams.get('path') || undefined });
    if (path === '/api/files/read' && method === 'GET')
      return await coreRoute(res, 'files.read', { path: url.searchParams.get('path') || undefined });
    if (path === '/api/files/write' && method === 'POST')
      return await coreRoute(res, 'files.write', { body: await bodyJson(req) });
    if (path === '/api/exec' && method === 'POST')
      return await coreRoute(res, 'exec.run', { body: await bodyJson(req) }, { timeout: 180000 });

    // --- 团队局域网同步 ---
    if (path === '/api/team/create' && method === 'POST')
      return await coreRoute(res, 'team.create', { body: await bodyJson(req).catch(() => ({})) });
    if (path === '/api/team/join' && method === 'POST')
      return await coreRoute(res, 'team.join', { body: await bodyJson(req) });
    if (path === '/api/team/push' && method === 'POST')
      return await coreRoute(res, 'team.push', { body: await bodyJson(req) });
    if (path === '/api/team/pull' && method === 'GET')
      return await coreRoute(res, 'team.pull',
        { code: url.searchParams.get('code') || '', since: +(url.searchParams.get('since') || 0) });
    if (path === '/api/team/sync-from' && method === 'POST')
      return await coreRoute(res, 'team.syncFrom', { body: await bodyJson(req) }, { timeout: 30000 });
    if (path === '/api/team/mirror' && method === 'POST')
      return await coreRoute(res, 'team.mirror', { body: await bodyJson(req) }, { timeout: 30000 });

    // --- 静态前端：React 构建产物 frontend-dist 为默认界面 ---
    if (path === '/react' || path === '/react/' || path.startsWith('/react/')) {
      const target = path.startsWith('/react/assets/') ? path.slice('/react'.length) : '/';
      res.writeHead(302, { location: target, 'cache-control': 'no-store' });
      return res.end();
    }
    if (path === '/' || path === '/index.html') return await serveDist(res, 'index.html');
    if (method === 'GET' && !path.startsWith('/api/'))
      return await serveDist(res, path.replace(/^\/+/, ''));
    return json(res, 404, { ok: false, hint: '接口不存在：' + path });
  } catch (e) {
    return json(res, e.status || 500, { ok: false, hint: e.message, ...(e.reason ? { reason: e.reason } : {}) });
  }
});

// --- 静态文件服务（防穿越、正确 MIME、dist 缺失人话 503 不白屏） ---
const DIST_MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.ico': 'image/x-icon', '.webp': 'image/webp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json' };
function distMissing(res) {
  res.writeHead(503, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  return res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<title>忆链 MemChain</title></head><body style="font-family:system-ui,sans-serif;'
    + 'padding:48px;line-height:1.8;color:#111"><h1>界面文件还没就绪</h1>'
    + '<p>React 界面构建产物（frontend-dist）缺失，本地服务本身是好的，数据没有丢。</p>'
    + '<p>请安装最新版忆链安装包，或等热更新把界面文件补齐后刷新这一页。</p>'
    + '<p><a href="/">刷新重试</a></p></body></html>');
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

// ---------- 启动：journal 恢复（core）+ 更新定时器 + 监听 ----------
let journalRolledBackSidecar = false;
let updateDisabled = process.env.MEMCHAIN_DISABLE_UPDATE === '1';
let pollBaseMs = 10000;
if (coreBin()) {
  const { status, body } = await coreData('app.startup', {}, { timeout: 120000, channel: 'update' });
  const out = status === 200 && body.body ? body.body : null;
  if (out) {
    for (const line of out.logs || []) console.error(line);
    journalRolledBackSidecar = !!out.rolledBackSidecar;
    updateDisabled = !!out.updateDisabled;
    if (out.pollBaseMs > 0) pollBaseMs = out.pollBaseMs;
  } else {
    console.error('启动恢复未完成（core 太旧或异常，journal 保留，下次启动重试）：', body.hint || status);
  }
}
startUpdateLoop(Math.min(3000, pollBaseMs), updateDisabled);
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
  coreData('app.confirmPending', {}, { timeout: 30000 }).then(({ body }) => {
    const out = body && body.body ? body.body : null;
    for (const line of (out && out.logs) || []) console.log(line);
  }).catch(() => {});
});
