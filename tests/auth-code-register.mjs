// 验证码注册全链：mock SMTP（明文本地）发码 → 错码拒绝 → 对码注册 → 登录
// 未配发信时注册/发码必须拒绝并引导配置，不降级绕过。
import { spawn } from 'node:child_process';
import { rmSync, mkdirSync } from 'node:fs';
import net from 'node:net';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');
const PORT = 17893, BASE = `http://127.0.0.1:${PORT}`;
const DATA = '/tmp/mc-auth-code', WS = '/tmp/mc-auth-code-ws';
rmSync(DATA, { recursive: true, force: true }); rmSync(WS, { recursive: true, force: true });
mkdirSync(WS, { recursive: true });
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`); ok ? pass++ : fail++; };
const H = { 'content-type': 'application/json', 'x-memchain-client': '1' };
const api = async (p, o) => { const r = await fetch(BASE + p, o); let j; try { j = await r.json(); } catch { j = {}; } return { status: r.status, ...j }; };
const post = (p, d) => api(p, { method: 'POST', headers: H, body: JSON.stringify(d) });

// mock SMTP：AUTH LOGIN 明文，捕获 DATA 正文里的验证码
const mails = [];
const smtp = net.createServer(sock => {
  sock.write('220 mock ESMTP\r\n');
  let buf = '', inData = false, data = '', authStep = 0;
  sock.on('data', chunk => {
    buf += chunk.toString();
    while (true) {
      if (inData) {
        const end = buf.indexOf('\r\n.\r\n');
        if (end < 0) break;
        data += buf.slice(0, end); buf = buf.slice(end + 5); inData = false;
        mails.push(data); data = '';
        sock.write('250 OK queued\r\n');
        continue;
      }
      const i = buf.indexOf('\r\n');
      if (i < 0) break;
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      const cmd = line.split(' ')[0].toUpperCase();
      if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250 mock\r\n');
      else if (cmd === 'AUTH') { authStep = 1; sock.write('334 VXNlcm5hbWU6\r\n'); }
      else if (cmd === 'MAIL' || cmd === 'RCPT') sock.write('250 OK\r\n');
      else if (cmd === 'DATA') { inData = true; sock.write('354 End with . on its own line\r\n'); }
      else if (cmd === 'QUIT') { sock.write('221 Bye\r\n'); sock.end(); }
      else if (authStep === 1) { authStep = 2; sock.write('334 UGFzc3dvcmQ6\r\n'); }
      else sock.write('235 Authentication successful\r\n');
    }
  });
  sock.on('error', () => {});
});
await new Promise(r => smtp.listen(0, '127.0.0.1', r));
const smtpPort = smtp.address().port;

let srv = null;
async function start(extraEnv = {}) {
  const env = { ...process.env, MEMCHAIN_PORT: String(PORT), MEMCHAIN_DATA_DIR: DATA, MEMCHAIN_WORKSPACE: WS };
  delete env.MEMCHAIN_SMTP_HOST; delete env.MEMCHAIN_SMTP_USER; delete env.MEMCHAIN_SMTP_PASS;
  srv = spawn('node', [join(ROOT, 'sidecar/server.mjs')], { env: { ...env, ...extraEnv }, stdio: 'ignore' });
  for (let i = 0; i < 80; i++) {
    try { const h = await api('/api/health'); if (h.ok) return h; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('sidecar 未启动');
}
async function stop() { if (srv) { srv.kill(); await new Promise(r => setTimeout(r, 350)); srv = null; } }

try {
  // 1) 未配发信：注册与发码都拒绝，引导去设置 → 账号
  let h = await start();
  check('未配发信 health.mail=false', h.mail === false);
  let r = await post('/api/auth/register', { email: 'a@test.cn', password: 'secret1', code: '123456' });
  check('未配发信注册拒绝 503', r.status === 503 && r.reason === 'mail_not_configured', JSON.stringify(r).slice(0, 160));
  check('拒绝提示引导设置→账号填邮箱+授权码', /设置 → 账号/.test(r.hint || '') && /授权码/.test(r.hint || ''), r.hint);
  r = await post('/api/auth/send-code', { email: 'a@test.cn' });
  check('未配发信发码拒绝 503', r.status === 503 && r.reason === 'mail_not_configured');
  await stop();

  // 2) 配 mock SMTP（假授权码，只走环境变量，不落盘不进仓）
  h = await start({
    MEMCHAIN_SMTP_HOST: '127.0.0.1', MEMCHAIN_SMTP_PORT: String(smtpPort),
    MEMCHAIN_SMTP_SSL: '0', MEMCHAIN_SMTP_USER: 'sender@test.cn', MEMCHAIN_SMTP_PASS: 'mock-auth-code',
  });
  check('配发信 health.mail=true', h.mail === true);

  r = await post('/api/mail/test', { to: 'a@test.cn' });
  check('测试邮件可发', r.ok === true, JSON.stringify(r).slice(0, 120));

  r = await post('/api/auth/register', { email: 'a@test.cn', password: 'secret1' });
  check('不填验证码注册拒绝', r.status === 400 && r.reason === 'code_required', JSON.stringify(r).slice(0, 120));

  const before = mails.length;
  r = await post('/api/auth/send-code', { email: 'a@test.cn' });
  check('发码成功 5 分钟/60 秒冷却标注', r.ok === true && r.expiresIn === 300 && r.cooldown === 60, JSON.stringify(r));
  check('mock SMTP 真收到验证码邮件', mails.length === before + 1);
  const m = (mails[mails.length - 1] || '').match(/验证码是 (\d{6})/);
  check('邮件正文含 6 位验证码', !!m);
  const code = m[1];

  r = await post('/api/auth/send-code', { email: 'a@test.cn' });
  check('60 秒内重发冷却 429', r.status === 429 && r.reason === 'code_cooldown');

  const wrong = code === '000000' ? '111111' : '000000';
  r = await post('/api/auth/register', { email: 'a@test.cn', password: 'secret1', code: wrong });
  check('错码注册拒绝', r.status === 400 && r.reason === 'code_wrong', JSON.stringify(r).slice(0, 120));

  r = await post('/api/auth/register', { email: 'a@test.cn', password: 'secret1', code });
  check('对码注册成功 codeVerified', r.ok === true && r.codeVerified === true && !!r.token, JSON.stringify(r).slice(0, 120));

  r = await post('/api/auth/register', { email: 'a@test.cn', password: 'secret1', code });
  check('重复注册 409', r.status === 409);

  r = await post('/api/auth/login', { email: 'a@test.cn', password: 'wrong-pass' });
  check('错密码登录 401', r.status === 401);
  r = await post('/api/auth/login', { email: 'a@test.cn', password: 'secret1' });
  check('登录成功', r.ok === true && !!r.token);
} finally {
  await stop();
  smtp.close();
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
