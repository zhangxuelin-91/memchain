// sidecar 专属冒烟：health.core 回报 + core 缺失时检索/提炼
// 503 core_outdated 不降级 JS。记忆引擎业务断言已迁 Rust
// （memchain-core/tests/memory_engine_wiring.rs）。
import { rmSync } from 'node:fs';
import { spawn } from 'node:child_process';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`);
  ok ? pass++ : fail++;
};

async function startServer(port, dir, extraEnv = {}) {
  rmSync(dir, { recursive: true, force: true });
  const srv = spawn('node', ['sidecar/server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      MEMCHAIN_PORT: String(port),
      MEMCHAIN_DATA_DIR: dir,
      MEMCHAIN_WORKSPACE: dir + '-ws',
      MEMCHAIN_UPDATE_URL: 'http://127.0.0.1:9/manifest.json',
      ...extraEnv,
    },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  const api = async (p, o) => {
    const r = await fetch(base + p, o);
    let j; try { j = await r.json(); } catch { j = {}; }
    return { status: r.status, ...j };
  };
  for (let i = 0; i < 60; i++) {
    try { const h = await api('/api/health'); if (h.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  return { srv, api };
}

{
  const { srv, api } = await startServer(17898, '/tmp/mc-rust-engine');
  try {
    const health = await api('/api/health');
    check('health.core 为 true', health.core === true);
  } finally { srv.kill(); }
}

{
  const { srv, api } = await startServer(17899, '/tmp/mc-rust-engine-nocore',
    { MEMCHAIN_CORE_BIN: '/nonexistent/memchain-core' });
  try {
    const r = await api('/api/memory/search?q=' + encodeURIComponent('青岚计划的经费额度'));
    check('core 缺失检索 503 core_outdated（不降级 JS）',
      r.status === 503 && r.reason === 'core_outdated' && /安装最新版/.test(r.hint || ''),
      `status=${r.status} reason=${r.reason} hint=${r.hint || ''}`);
    const ex = await api('/api/memory/extract', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
      body: JSON.stringify({ sessionId: 'main' }),
    });
    check('core 缺失提炼 503 core_outdated',
      ex.status === 503 && ex.reason === 'core_outdated',
      `status=${ex.status} reason=${ex.reason}`);
  } finally { srv.kill(); }
}

console.log(`\nRust 记忆引擎 sidecar 冒烟: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
