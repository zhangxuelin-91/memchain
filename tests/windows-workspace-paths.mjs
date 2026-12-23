// Windows 工作区路径：假「旧 core」集成测（纯字符串单测已迁 Rust，见 A 段）（canonicalize workspace 为 \\?\ 形式、普通
// 绝对路径 starts_with 必拒，模拟热更新换不了 core 的已装版本）。
// 断言：workspace 内绝对路径转相对、默认 path/cwd 传 '.'、响应
// workspace/path/cwd/hint 不露 \\?\、文件 content 原样不 scrub、
// 工作区建不出来时回退数据目录下 workspace 并如实回报。
import { spawn } from 'node:child_process';
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`);
  ok ? pass++ : fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.once('error', rej);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

// ---------- A. 纯字符串单测已迁 Rust ----------
// relativize/strip/scrub 等价断言在 memchain-core sandbox 的
// relativize_to_workspace_windows_unc_posix 与
// scrub_verbatim_text_strips_embedded_prefixes（cargo test）。
// 本文件只留不等价部分：B 假旧 core 经 sidecar 垫片的集成行为
// （转发形态/回显/scrub 范围/工作区回退，Rust 单测替代不了）、
// C 前端模型设置静态口径（浏览器界面契约）。

// ---------- B. 假旧 core 集成 ----------
const tmp = mkdtempSync('/tmp/mc-winpath-');
const dataDir = join(tmp, 'data');
const wsDir = join(tmp, 'AppData', 'workspace');
const logPath = join(tmp, 'core-requests.jsonl');
const fakeCore = join(tmp, 'fake-old-core.mjs');
writeFileSync(fakeCore, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const req = JSON.parse(line);
    appendFileSync(process.env.FAKE_LOG, JSON.stringify(req) + '\\n');
    const canon = '\\\\\\\\?\\\\' + req.workspace; // 旧 core canonicalize 的 verbatim 形式
    const body = req.body || {};
    const p = body.path ?? req.path;
    const cwd = body.cwd ?? req.cwd;
    const outside = (v) => typeof v === 'string' && v.startsWith('/')
      && !v.startsWith(canon);
    let out;
    if (req.op === 'app.startup')
      out = { ok: true, body: { logs: [], updateDisabled: true, pollBaseMs: 60000 } };
    else if (req.op === 'app.confirmPending') out = { ok: true, body: { logs: [] } };
    else if (req.op === 'app.health')
      out = { ok: true, body: { ok: true, workspace: canon, version: 'old' } };
    else if (req.op === 'perm.get')
      out = { ok: true, httpStatus: 200, body: { mode: 'workspace', workspace: canon } };
    else if (req.op.startsWith('files.') || req.op === 'exec.run') {
      const v = req.op === 'exec.run' ? cwd : p;
      if (outside(v))
        out = { ok: true, httpStatus: 403, body: { ok: false,
          hint: '当前是「工作区内修改」权限，只能访问工作区：' + canon + '（拒绝：' + v + '）' } };
      else if (req.op === 'files.list')
        out = { ok: true, httpStatus: 200, body: { path: v, workspace: canon, mode: 'workspace', files: [] } };
      else if (req.op === 'files.read')
        out = { ok: true, httpStatus: 200, body: { path: v, size: 3, content: '\\\\\\\\?\\\\C:\\\\keep-me' } };
      else if (req.op === 'files.write')
        out = { ok: true, httpStatus: 200, body: { path: v, bytes: 2 } };
      else
        out = { ok: true, httpStatus: 200, body: { ok: true, code: 0, out: '', err: '', cwd: v, mode: 'workspace' } };
    } else out = { ok: true, httpStatus: 200, body: { ok: true } };
    process.stdout.write(JSON.stringify(out) + '\\n');
  }
});
`);
chmodSync(fakeCore, 0o755);

async function startSidecar(env) {
  const port = await freePort();
  const proc = spawn('node', [ROOT + '/sidecar/server.mjs'], {
    env: {
      ...process.env, MEMCHAIN_PORT: String(port), MEMCHAIN_CORE_BIN: fakeCore,
      MEMCHAIN_DISABLE_UPDATE: '1', FAKE_LOG: logPath, ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  proc.stderr.on('data', (d) => { err += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(base + '/api/health'); if (r.ok) break; } catch {}
    await sleep(150);
  }
  return { proc, base, err: () => err };
}
const H = { 'content-type': 'application/json', 'x-memchain-client': '1' };
const reqs = () => readFileSync(logPath, 'utf8').trim().split('\n')
  .filter(Boolean).map((l) => JSON.parse(l));
const lastReq = (op) => [...reqs()].reverse().find((r) => r.op === op);

const side = await startSidecar({
  MEMCHAIN_DATA_DIR: dataDir, MEMCHAIN_WORKSPACE: wsDir,
});
try {
  const health = await (await fetch(side.base + '/api/health')).json();
  check('health workspace 普通形式且为真值',
    health.workspace === wsDir && !JSON.stringify(health).includes('\\\\?\\'),
    JSON.stringify(health).slice(0, 160));
  const perm = await (await fetch(side.base + '/api/perm')).json();
  check('perm workspace 不露 verbatim', perm.workspace === wsDir, JSON.stringify(perm));

  // 默认 list（前端 listFiles() 无 path）：旧 core 默认回退绝对 workspace 必拒，
  // sidecar 必须显式传 '.'
  let r = await (await fetch(side.base + '/api/files/list')).json();
  check('默认 list 成功且回显 workspace 根',
    r.path === wsDir && r.workspace === wsDir, JSON.stringify(r));
  check('默认 list 转发给旧 core 的是 .', lastReq('files.list').path === '.');

  // 前端 FilesPane/附件落盘的绝对路径形式
  r = await (await fetch(
    side.base + '/api/files/list?path=' + encodeURIComponent(wsDir + '/sub'))).json();
  check('绝对子目录 list 成功回显原路径', r.path === wsDir + '/sub', JSON.stringify(r));
  check('绝对子目录转发转相对', lastReq('files.list').path === 'sub');

  const w = await (await fetch(side.base + '/api/files/write', {
    method: 'POST', headers: H,
    body: JSON.stringify({ path: `${wsDir}/attachments/x.txt`, content: 'hi' }),
  })).json();
  check('附件绝对路径 write 成功回显原路径',
    w.path === `${wsDir}/attachments/x.txt`, JSON.stringify(w));
  check('write 转发转相对', lastReq('files.write').body.path === 'attachments/x.txt');

  const rd = await (await fetch(
    side.base + '/api/files/read?path=' + encodeURIComponent('a.txt'))).json();
  check('相对 read 原样转发', lastReq('files.read').path === 'a.txt');
  check('文件 content 不被 scrub', rd.content === String.raw`\\?\C:\keep-me`, rd.content);

  let ex = await (await fetch(side.base + '/api/exec', {
    method: 'POST', headers: H, body: JSON.stringify({ command: 'pwd' }),
  })).json();
  check('exec 缺省 cwd 成功回显 workspace', ex.cwd === wsDir, JSON.stringify(ex));
  check('exec 缺省 cwd 转发 .', lastReq('exec.run').body.cwd === '.');
  ex = await (await fetch(side.base + '/api/exec', {
    method: 'POST', headers: H,
    body: JSON.stringify({ command: 'pwd', cwd: wsDir + '/sub' }),
  })).json();
  check('exec 绝对 cwd 在内成功回显原路径', ex.cwd === wsDir + '/sub');
  check('exec cwd 转发转相对', lastReq('exec.run').body.cwd === 'sub');

  // workspace 外仍由 core 拒绝（sidecar 不越权），hint 不露 verbatim
  const outRes = await fetch(side.base + '/api/files/list?path='
    + encodeURIComponent('/etc'));
  const out = await outRes.json();
  check('workspace 外仍被拒', outRes.status === 403 && out.ok === false,
    JSON.stringify(out));
  check('拒绝 hint 不露 verbatim 前缀',
    !String(out.hint).includes('\\\\?\\') && String(out.hint).includes(wsDir),
    out.hint);
} finally {
  side.proc.kill();
}

// 工作区被同名文件占住：回退 data/workspace 并如实回报，不整机起不来
const blocked = join(tmp, 'blocked-workspace');
writeFileSync(blocked, 'x');
const data2 = join(tmp, 'data2');
const side2 = await startSidecar({
  MEMCHAIN_DATA_DIR: data2, MEMCHAIN_WORKSPACE: blocked,
});
try {
  const health = await (await fetch(side2.base + '/api/health')).json();
  check('工作区不可用回退数据目录 workspace',
    health.workspace === join(data2, 'workspace')
    && existsSync(join(data2, 'workspace')),
    JSON.stringify(health).slice(0, 160) + ' err=' + side2.err().slice(0, 120));
} finally {
  side2.proc.kill();
}

// ---------- C. 模型设置静态口径（紧凑布局 + 死控件修复） ----------
const psx = readFileSync(ROOT + '/app/src/components/ProviderSettings.tsx', 'utf8');
const css = readFileSync(ROOT + '/app/src/styles/settings.css', 'utf8');
check('模型页紧凑结构（mp-page/添加条/表单卡）',
  psx.includes('className="mp-page"') && psx.includes('mp-addbar')
  && psx.includes('mp-form') && css.includes('.mp-page .mp-addbar'));
check('添加入口文案保留第三方|自定义',
  psx.includes('＋ 第三方模型提供商') && psx.includes('＋ 自定义模型 API'));
check('取消按钮不被 busy 锁死', /onClick=\{closeForm\}/.test(psx)
  && !/<button className="btn-line" disabled=\{busy !== null\} onClick=\{closeForm\}/.test(psx));
check('重复添加有拦截与改编辑入口',
  psx.includes('已经添加过了') && psx.includes('改为编辑已有的'));
check('小屏不溢出规则在位',
  css.includes('@media (max-width:560px)') && css.includes('.mp-page .mp-checks'));
check('测试连接/自动拉取/勾选保留',
  psx.includes('测试连接') && psx.includes('自动拉取模型')
  && psx.includes('model-check') && psx.includes('全不选'));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
