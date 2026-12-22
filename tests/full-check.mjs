// 全面检查：后端功能 + 热更新链修复验证（隔离 sidecar 17891 + mock 模型 17895）
// 覆盖：注册登录/会话/流式/记忆/共享/MCP/Skill/多智能体/插件/团队/权限/模型配置
//       更新源切换/回滚钉版/sha 必填/CSRF 拒绝/journal 恢复
import { spawn } from 'node:child_process';
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');
const BASE = 'http://127.0.0.1:17891';
const DATA = '/tmp/mc-full-check', WS = '/tmp/mc-full-check-ws';
rmSync(DATA, { recursive: true, force: true }); rmSync(WS, { recursive: true, force: true });
mkdirSync(WS, { recursive: true });
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`); ok ? pass++ : fail++; };
const H = { 'content-type': 'application/json', 'x-memchain-client': '1' };
const api = async (p, o) => { const r = await fetch(BASE + p, o); let j; try { j = await r.json(); } catch { j = {}; } return { status: r.status, ...j }; };
const post = (p, d) => api(p, { method: 'POST', headers: H, body: JSON.stringify(d) });
const put = (p, d) => api(p, { method: 'PUT', headers: H, body: JSON.stringify(d) });

// mock OpenAI 兼容服务：chat 流式 + models 列表 + embeddings
const mock = http.createServer((req, res) => {
  let b = ''; req.on('data', c => b += c); req.on('end', () => {
    if (req.url.endsWith('/models')) { res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'mock-1' }, { id: 'mock-2' }] })); }
    if (req.url.endsWith('/chat/completions')) {
      const j = JSON.parse(b || '{}');
      const sys = (j.messages || []).map(m => m.content).join('\n');
      if (j.stream === false) { res.writeHead(200, { 'content-type': 'application/json' });
        const txt0 = '方案：先检索记忆再执行，风险可控。';
        return res.end(JSON.stringify({ choices: [{ message: { content: txt0 } }] })); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const txt = sys.includes('商讨') || sys.includes('方案') ? '方案：先检索记忆再执行，风险可控。'
        : sys.includes('拆解') ? '方向一：检索\n方向二：执行'
        : 'mock 回复：已收到。';
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: txt } }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    res.writeHead(404); res.end('{}');
  });
});
await new Promise(r => mock.listen(17895, '127.0.0.1', r));

let srv = null;
async function start(extraEnv = {}) {
  srv = spawn('node', [join(ROOT, 'sidecar/server.mjs')], {
    env: { ...process.env, MEMCHAIN_PORT: '17891', MEMCHAIN_DATA_DIR: DATA, MEMCHAIN_WORKSPACE: WS, ...extraEnv },
    stdio: 'ignore' });
  for (let i = 0; i < 80; i++) {
    try { const h = await api('/api/health'); if (h.ok) return h; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('sidecar 未启动');
}
async function stop() { if (srv) { srv.kill(); await new Promise(r => setTimeout(r, 350)); srv = null; } }

const h0 = await start();
check('health 版本与 package.json 一致', h0.version === JSON.parse(readFileSync(join(ROOT,'package.json'),'utf8')).version, JSON.stringify({ v: h0.version, core: h0.core }));

// CSRF：无客户端头 / 跨站 Origin 写操作拒绝
const noHdr = await fetch(BASE + '/api/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
check('CSRF 无客户端头拒绝', noHdr.status === 403, 'status=' + noHdr.status);
const xOrigin = await fetch(BASE + '/api/update/apply', { method: 'POST',
  headers: { 'content-type': 'text/plain', origin: 'https://evil.example' }, body: '{}' });
check('CSRF 跨站 Origin 拒绝', xOrigin.status === 403, 'status=' + xOrigin.status);

// 注册登录
const reg = await post('/api/auth/register', { email: 'a@test.cn', password: 'secret1' });
check('注册（未配发信如实降级）', reg.ok && reg.codeVerified === false, JSON.stringify(reg).slice(0, 120));
const dup = await post('/api/auth/register', { email: 'a@test.cn', password: 'secret1' });
check('重复注册 409', dup.status === 409);
const badLogin = await post('/api/auth/login', { email: 'a@test.cn', password: 'wrong-pass' });
check('错密码 401', badLogin.status === 401);
const login = await post('/api/auth/login', { email: 'a@test.cn', password: 'secret1' });
check('登录成功', !!login.ok);
const sendCode = await post('/api/auth/send-code', { email: 'a@test.cn' });
check('验证码未配置 503 平实提示', sendCode.status === 503 && /发信/.test(sendCode.hint || ''), sendCode.hint);

// 会话 + 消息 + 记忆
await post('/api/sessions', { id: 'parent', title: '父对话' });
await post('/api/sessions', { id: 'child', title: '子对话', parent: 'parent' });
await post('/api/sessions', { id: 'grand', title: '孙对话', parent: 'child' });
await post('/api/sessions/parent/messages', { role: 'user', text: '决定青岚项目预算是 3500 元，因为供应商报价上涨，所以必须控制成本，截止日期是周五。' });
await post('/api/sessions/parent/messages', { role: 'assistant', text: '根因找到了：缓存未失效导致数据不一致，验证通过后问题已解决，这是关键突破。' });
const ext = await post('/api/memory/extract', { sessionId: 'parent' });
check('记忆提取生成节点', ext.ok && (ext.nodes || []).length >= 1, 'nodes=' + (ext.nodes || []).length);
const search = await api('/api/memory/search?q=' + encodeURIComponent('青岚项目预算多少') + '&sessionId=grand');
check('孙对话继承祖先记忆检索', (search.results || []).some(r => (r.body || '').includes('3500')),
  JSON.stringify((search.results || []).map(r => r.body)).slice(0, 160));
const share = await post('/api/share/organize', { sessionIds: ['parent', 'child'] });
check('Ctrl+G 共享规整', share.ok, JSON.stringify(share).slice(0, 140));

// 模型配置 + 拉取 + 流式聊天
const prov = await post('/api/providers', { id: 'mockp', name: 'Mock', baseUrl: 'http://127.0.0.1:17895/v1',
  apiKey: 'sk-test-12345678', models: ['mock-1', 'mock-2'] });
check('模型配置保存', prov.ok, JSON.stringify(prov).slice(0, 120));
const provs = await api('/api/providers');
const mp = (provs.providers || []).find(p => p.id === 'mockp');
check('密钥只存尾号不回显明文', !!mp && !JSON.stringify(mp).includes('sk-test-12345678') && /5678/.test(mp.key_tail || ''),
  JSON.stringify(mp).slice(0, 160));
const fetched = await post('/api/models/fetch', { baseUrl: 'http://127.0.0.1:17895/v1', apiKey: 'sk-x' });
check('拉取模型列表', fetched.ok && (fetched.models || []).includes('mock-1'), JSON.stringify(fetched).slice(0, 120));
const chatRes = await fetch(BASE + '/api/chat', { method: 'POST', headers: H,
  body: JSON.stringify({ sessionId: 'parent', providerId: 'mockp', model: 'mock-1',
    messages: [{ role: 'user', content: '青岚项目预算多少？' }] }) });
const chatText = await chatRes.text();
check('流式聊天 SSE', chatRes.status === 200 && chatText.includes('mock 回复'), chatText.slice(0, 120));

// 多智能体
const multi = await post('/api/multi', { task: '商讨青岚项目推进方案', mode: 'discuss', rounds: 1,
  slots: ['mockp / mock-1', 'mockp / mock-2', 'mockp / mock-1'] });
check('多智能体商讨', multi.ok && !!(multi.final || multi.conclusion || (multi.steps || []).length),
  JSON.stringify(multi).slice(0, 160));

// MCP / Skill / 插件 / 团队
const mcpPut = await put('/api/mcp/servers', { servers: [{ name: 'demo', command: 'node', args: ['-e', 'process.exit(0)'], env: { TOKEN: 'abcd1234' } }] });
const mcpGet = await api('/api/mcp/servers');
check('MCP 持久化+env 掩码', mcpPut.ok && !JSON.stringify(mcpGet).includes('abcd1234'));
const skills = await api('/api/skills/detect');
check('Skill 自动检测', skills.ok && Array.isArray(skills.skills), 'count=' + (skills.skills || []).length);
const plugBad = await post('/api/plugins', { manifest: { name: 'x' } });
check('插件无 dsh.bundle 拒绝', !plugBad.ok);
const plug = await post('/api/plugins', { manifest: { name: 'demo-plug', version: '1.0.0', dsh: { bundle: true } } });
check('插件校验通过', plug.ok, JSON.stringify(plug).slice(0, 100));
const plugLoad = await post('/api/plugins/load', { code: 'module.exports={apply(ctx){ctx.tools.register({name:"t1"})}}' });
check('插件沙箱加载注册工具', plugLoad.ok && JSON.stringify(plugLoad).includes('t1'), JSON.stringify(plugLoad).slice(0, 120));
const plugEscape = await post('/api/plugins/load', { code: 'module.exports={apply(ctx){ctx.constructor.constructor("return process")()}}' });
check('插件沙箱逃逸拦截', !plugEscape.ok, JSON.stringify(plugEscape).slice(0, 120));
const team = await post('/api/team/create', { name: '测试队', captain: 'a@test.cn' });
const code = team.code || team.inviteCode || team.room?.code;
check('团队建房邀请码', team.ok && !!code, JSON.stringify(team).slice(0, 140));
if (code) {
  const joinR = await post('/api/team/join', { code, name: '成员乙' });
  const pushR = await post('/api/team/push', { code, memberId: joinR.memberId || 'm2', state: { hello: 1 } });
  const pullR = await api('/api/team/pull?code=' + code + '&since=0');
  check('团队 join/push/pull', joinR.ok && pushR.ok && pullR.ok,
    JSON.stringify({ j: joinR.ok, p: pushR.ok, l: pullR.ok }));
}

// 权限三档
await put('/api/perm', { mode: 'view' });
const viewWrite = await post('/api/files/write', { path: join(WS, 'a.txt'), content: 'x' });
check('仅可查看写拒绝', viewWrite.status === 403);
await put('/api/perm', { mode: 'workspace' });
const wsWrite = await post('/api/files/write', { path: join(WS, 'a.txt'), content: 'hello忆链' });
const wsRead = await api('/api/files/read?path=' + encodeURIComponent(join(WS, 'a.txt')));
check('工作区内写读', wsWrite.ok && (wsRead.content || '').includes('hello忆链'));
const outside = await post('/api/files/write', { path: '/tmp/mc-outside-evil.txt', content: 'x' });
check('工作区外写拒绝', outside.status === 403);
const traversal = await post('/api/files/write', { path: join(WS, '..', 'mc-traversal.txt'), content: 'x' });
check('路径穿越拒绝', traversal.status === 403);
const execR = await post('/api/exec', { command: 'echo memchain-ok' });
check('工作区执行命令', execR.ok && JSON.stringify(execR).includes('memchain-ok'), JSON.stringify(execR).slice(0, 120));
await put('/api/perm', { mode: 'workspace' });

// 更新源切换生效
const ch = await put('/api/update/channel', { channel: 'debug', repo: 'someone/other' });
check('更新源切换生效', (ch.source || '').includes('someone/other'), ch.source);
await put('/api/update/channel', { channel: 'stable', repo: 'zhangxuelin-91/memchain' });

// sha 必填：无 sha 的包拒绝
const noSha = await post('/api/update/apply', { version: '9.9.9', files: {
  'frontend/index.html': { content: Buffer.from('<html>x</html>').toString('base64'), encoding: 'base64' } } });
check('更新包缺 sha256 拒绝', noSha.status === 400, JSON.stringify(noSha).slice(0, 120));

// journal 恢复：伪造未完成更新后重启应回滚
await stop();
const backupDir = join(DATA, 'backup-test'); mkdirSync(join(backupDir, 'frontend'), { recursive: true });
writeFileSync(join(backupDir, 'frontend/index.html'), readFileSync(join(ROOT, 'frontend/index.html')));
writeFileSync(join(DATA, 'update-journal.json'), JSON.stringify(
  { version: '9.9.9', prevVersion: h0.version, backupDir, files: ['frontend/index.html'], at: Date.now() }));
const h1 = await start();
check('journal 恢复后版本不谎报', h1.version === h0.version && !existsSync(join(DATA, 'update-journal.json')),
  'version=' + h1.version);
const sessAfter = await api('/api/sessions');
check('重启后数据保留', (sessAfter.sessions || []).length >= 3, 'sessions=' + (sessAfter.sessions || []).length);

await stop(); mock.close();
console.log(`\nfull-check: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
