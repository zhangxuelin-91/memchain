// React 切默认路由回归：/ 与 /index.html 发 frontend-dist，/assets/* 资产、
// /react/ 重定向兼容、穿越拒绝、dist 缺失人话 503 不白屏。
// 隔离沙盒拷贝 sidecar + 造 frontend-dist 夹具（无单文件 frontend/index.html）。
import { spawn } from 'node:child_process';
import { rmSync, mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`); ok ? pass++ : fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function start(port, app, { withDist }) {
  rmSync(app, { recursive: true, force: true });
  mkdirSync(join(app, 'sidecar'), { recursive: true });
  copyFileSync(join(ROOT, 'sidecar/server.mjs'), join(app, 'sidecar/server.mjs'));
  if (withDist) {
    mkdirSync(join(app, 'frontend-dist/assets'), { recursive: true });
    writeFileSync(join(app, 'frontend-dist/index.html'),
      '<!doctype html><html><head><script type="module" src="./assets/app.js"></script>' +
      '<link rel="stylesheet" href="./assets/app.css"></head><body>REACT-DEFAULT</body></html>');
    writeFileSync(join(app, 'frontend-dist/assets/app.js'), 'console.log("react")');
    writeFileSync(join(app, 'frontend-dist/assets/app.css'), 'body{color:#111}');
  }
  const srv = spawn('node', [join(app, 'sidecar/server.mjs')], {
    env: { ...process.env, MEMCHAIN_PORT: String(port),
      MEMCHAIN_DATA_DIR: app + '-data', MEMCHAIN_WORKSPACE: app + '-ws',
      MEMCHAIN_DISABLE_UPDATE: '1', MEMCHAIN_CORE_BIN: '/nonexistent/memchain-core' },
    stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try { const h = await fetch(base + '/api/health'); if (h.ok) break; } catch {}
    await sleep(100);
  }
  return { srv, base };
}

{
  const { srv, base } = await start(17904, '/tmp/mc-react-default', { withDist: true });
  try {
    let r = await fetch(base + '/');
    check('/ 发 React dist index', r.status === 200 &&
      (await r.text()).includes('REACT-DEFAULT') &&
      /text\/html/.test(r.headers.get('content-type') || ''));
    r = await fetch(base + '/index.html');
    check('/index.html 发 React dist index', r.status === 200 && (await r.text()).includes('REACT-DEFAULT'));
    r = await fetch(base + '/assets/app.js');
    check('/assets/*.js MIME', r.status === 200 &&
      /javascript/.test(r.headers.get('content-type') || '') && (await r.text()).includes('react'));
    r = await fetch(base + '/assets/app.css');
    check('/assets/*.css MIME', r.status === 200 && /text\/css/.test(r.headers.get('content-type') || ''));
    r = await fetch(base + '/react/', { redirect: 'manual' });
    check('/react/ 重定向 /', r.status === 302 && r.headers.get('location') === '/',
      `status=${r.status} loc=${r.headers.get('location')}`);
    r = await fetch(base + '/react/assets/app.js', { redirect: 'manual' });
    check('/react/assets/* 重定向 /assets/*', r.status === 302 &&
      r.headers.get('location') === '/assets/app.js', `loc=${r.headers.get('location')}`);
    r = await fetch(base + '/assets/%2e%2e%2fsidecar%2fserver.mjs');
    check('资产路径穿越拒绝', r.status === 403, 'status=' + r.status);
    r = await fetch(base + '/assets/nope.js');
    check('缺失资产 404 人话', r.status === 404 && /不存在/.test(await r.text()));
  } finally { srv.kill(); }
}
{
  const { srv, base } = await start(17905, '/tmp/mc-react-nodist', { withDist: false });
  try {
    const r = await fetch(base + '/');
    const body = await r.text();
    check('dist 缺失 503 人话页不白屏', r.status === 503 &&
      body.includes('界面文件还没就绪') && body.includes('数据没有丢'),
      'status=' + r.status);
  } finally { srv.kill(); }
}
console.log(`\nreact-default-route: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
