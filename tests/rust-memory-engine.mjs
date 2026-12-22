// Rust 记忆引擎接线回归：/api/memory/search 优先 memchain-core
// memory.search（engine:'rust'），强制 JS 时降级标注（engine:'js'），
// CLI prompt.optimize / memory.search 直调。隔离 sidecar 17898/17899。
// 前置：cargo build --release -p memchain-core（根 target/release）。
import { rmSync, existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join } from 'node:path';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const CORE = join(ROOT, 'target', 'release',
  process.platform === 'win32' ? 'memchain-core.exe' : 'memchain-core');
if (!existsSync(CORE)) {
  console.error('缺 Rust 核心二进制，先跑 cargo build --release -p memchain-core：' + CORE);
  process.exit(2);
}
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
      MEMCHAIN_CORE_BIN: CORE,
      // 隔离测试不连更新源（防自动更新改文件）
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
const post = (api, p, d) => api(p, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
  body: JSON.stringify(d),
});
const node = (id, body, extra = {}) => ({
  id, title: body.slice(0, 24), body, kind: 'RAG 语义点', tags: [], keys: [],
  layer: 'L1', parent: null, created: Date.now(), ...extra,
});
const sess = (id, nodes) => ({
  id, title: id, parent: null, created: Date.now() - 86400000,
  updated: Date.now(), messages: [], nodes,
});

// ---------- Rust 引擎 ----------
{
  const { srv, api } = await startServer(17898, '/tmp/mc-rust-engine');
  try {
    const health = await api('/api/health');
    check('health.core 为 true', health.core === true);
    const now = Date.now();
    const ptrToks = ['甲子', '乙丑', '丙寅', '丁卯', '戊辰', '己巳'];
    await api('/api/state', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
      body: JSON.stringify({
        state: {
          sessions: [
            sess('main', [
              node('fact', '青岚计划的预算是三千五百元。团队在周会上确认了这项安排并记录在案，青岚计划后续工作围绕预算展开。',
                { kind: 'TAG 关键点', created: now - 3000 }),
              node('dist', '雾桥方案备选0的预算是八千二百元。团队在周会上确认了这项安排并记录在案，雾桥方案备选0后续工作围绕预算展开。',
                { created: now - 2000 }),
              node('old', '星野方案的预算是1000元。星野方案预算在周会上反复确认，预算安排已经记录，后续围绕预算展开。',
                { kind: 'TAG 关键点', layer: 'L3', created: now - 30 * 86400000 }),
              node('new', '星野方案的预算改为2000元，以此为准。', { created: now - 86400000 }),
              node('corr', '决定青岚项目0组的预算是3000元，负责人按原计划推进，截止日期不变。',
                { created: now - 1000 }),
              node('stale', '备忘：青岚项目0组的预算是2000元（旧抄录），后续再核对。',
                { created: now - 500 }),
            ]),
            sess('chain', ptrToks.map((t, i) => node('ptr-' + i,
              `节点代号${t}记录状态数值${(i + 1) * 7}，校验码${t}尾。`,
              { kind: 'TAG 关键点', parent: i ? 'ptr-' + (i - 1) : null, created: now - (6 - i) * 3600000 }))),
          ],
          shareGroups: [],
        },
      }),
    });
    const search = async (q, extra = '') =>
      api('/api/memory/search?q=' + encodeURIComponent(q) + '&limit=8' + extra);

    let r = await search('之前定的经费额度是三千开头的那个项目叫什么');
    check('反查走 Rust 引擎', r.engine === 'rust', `engine=${r.engine} note=${r.engineNote || ''}`);
    check('反查 Top1 为正式事实', r.results?.[0]?.id === 'fact',
      `top=${r.results?.[0]?.id} rank=${r.results?.[0]?.rank}`);

    r = await search('星野方案的预算现在是多少');
    check('时序最新版 Top1', r.results?.[0]?.id === 'new' && r.results[0].temporal === 'latest',
      `top=${r.results?.[0]?.id} temporal=${r.results?.[0]?.temporal}`);

    r = await search('己巳的根本原因源头链条', '&sessionId=chain');
    const ids = (r.results || []).map(x => x.id);
    check('因果链祖先全召回且有序',
      JSON.stringify(ids.slice(0, 6)) ===
        JSON.stringify(['ptr-5', 'ptr-4', 'ptr-3', 'ptr-2', 'ptr-1', 'ptr-0']),
      `ids=${ids}`);

    const mk = await post(api, '/api/memory/mistakes', {
      nodeId: 'corr',
      wrong: '决定青岚项目0组的预算是2000元，负责人按原计划推进，截止日期不变。',
      correct: '决定青岚项目0组的预算是3000元，负责人按原计划推进，截止日期不变。',
      source: '用户否定',
    });
    check('记错本写入', !!mk.mistake, JSON.stringify(mk).slice(0, 120));
    r = await search('青岚项目0组预算是2000元吗');
    check('记错纠正优先 + correction 标注',
      r.results?.[0]?.id === 'corr' && !!r.results[0].correction,
      `top=${r.results?.[0]?.id} correction=${JSON.stringify(r.results?.[0]?.correction || null)}`);
    const stale = (r.results || []).find(x => x.id === 'stale');
    check('旧错误节点被拦截标注或不居首',
      !stale || !!stale.mistakeBlocked, `stale=${JSON.stringify(stale || null).slice(0, 160)}`);

    r = await search('青岚计划的预算', '&mode=bm25');
    check('bm25 模式走 Rust 且 vecSrc=bm25',
      r.engine === 'rust' && r.results?.[0]?.vecSrc === 'bm25',
      `engine=${r.engine} vecSrc=${r.results?.[0]?.vecSrc}`);

    const slc = await api('/api/memory/slc');
    check('SLC 统计随 Rust 检索记账', slc.ok && slc.stats.queries >= 5,
      `queries=${slc.stats?.queries}`);
  } finally {
    srv.kill();
  }
}

// ---------- JS 降级标注 ----------
{
  const { srv, api } = await startServer(17899, '/tmp/mc-rust-engine-js',
    { MEMCHAIN_MEMORY_ENGINE: 'js' });
  try {
    await api('/api/state', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
      body: JSON.stringify({
        state: {
          sessions: [sess('main', [
            node('only', '青岚计划的预算是三千五百元，团队周会上确认。', { kind: 'TAG 关键点' }),
          ])],
          shareGroups: [],
        },
      }),
    });
    const r = await api('/api/memory/search?q=' + encodeURIComponent('青岚计划的经费额度'));
    check('强制 JS 时 engine=js 且结果正常',
      r.engine === 'js' && r.results?.[0]?.id === 'only' && !!r.engineNote,
      `engine=${r.engine} note=${r.engineNote || ''} top=${r.results?.[0]?.id}`);
  } finally {
    srv.kill();
  }
}

// ---------- CLI 直调 ----------
{
  const run = obj => {
    const p = spawnSync(CORE, [], { input: JSON.stringify(obj) + '\n', encoding: 'utf8' });
    return JSON.parse(p.stdout.trim().split('\n').pop());
  };
  const opt = run({ op: 'prompt.optimize', text: '帮我写一个排序函数，不要用递归' });
  check('CLI prompt.optimize', opt.ok && opt.intent === '写代码' &&
    opt.optimized.includes('【目标】'), JSON.stringify(opt).slice(0, 160));
  const sr = run({
    op: 'memory.search', query: '青岚计划的经费额度', limit: 5,
    nodes: [{
      id: 'n1', session_id: 's1', title: '青岚计划的预算是三千五百元',
      body: '青岚计划的预算是三千五百元，团队周会上确认。', kind: 'TAG 关键点',
      tags: '[]', sem_keys: '[]', score: 80, layer: 'L1', parent: null, created: 1000,
    }],
    mistakes: [],
  });
  check('CLI memory.search', sr.ok && sr.engine === 'rust' && sr.results[0].id === 'n1',
    JSON.stringify(sr).slice(0, 200));
}

console.log(`\nRust 记忆引擎接线: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
