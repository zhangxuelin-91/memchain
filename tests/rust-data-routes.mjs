// 数据路由迁 Rust core 回归：会话/消息/节点/记错本/提供商/插件/状态镜像/
// SLC 回收经 sidecar 薄转发到 memchain-core 长驻服务，契约与原路由一致；
// 旧 core（未知 op）明确 503 core_outdated，不假装成功。
// 前置：先 cargo build --release -p memchain-core（或 MEMCHAIN_CORE_BIN 指向新 core）。
import { rmSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};

async function startSidecar(port, label, extraEnv = {}) {
  const dir = `/tmp/mc-data-routes/${label}`;
  rmSync(dir, { recursive: true, force: true });
  const srv = spawn('node', ['sidecar/server.mjs'], {
    cwd: ROOT,
    env: { ...process.env, MEMCHAIN_PORT: String(port), MEMCHAIN_DATA_DIR: dir,
      MEMCHAIN_WORKSPACE: dir + '-ws', MEMCHAIN_DISABLE_UPDATE: '1', ...extraEnv },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  const api = async (p, o) => {
    const r = await fetch(base + p, o);
    let j; try { j = await r.json(); } catch { j = {}; }
    return { status: r.status, ...j };
  };
  const send = (method) => (p, d) => api(p, { method,
    headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: d === undefined ? undefined : JSON.stringify(d) });
  for (let i = 0; i < 50; i++) {
    try { const h = await api('/api/health'); if (h.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  return { srv, dir, api, post: send('POST'), patch: send('PATCH'),
    put: send('PUT'), del: send('DELETE') };
}

const { srv, dir, api, post, patch, put, del } = await startSidecar(17896, 'main');
try {
  const h = await api('/api/health');
  check('health core 就绪', h.ok && h.core === true, JSON.stringify({ core: h.core }));

  // 会话 CRUD
  let r = await post('/api/sessions', { id: 's1', title: '青岚计划', pinned: true });
  check('建会话回构造对象 pinned=1', r.ok && r.session.id === 's1' && r.session.pinned === 1
    && r.session.archived === 0 && r.session.parent === null, JSON.stringify(r.session));
  r = await post('/api/sessions', {});
  check('建会话缺省 id/title', r.ok && r.session.id.startsWith('s-') && r.session.title === '新对话');
  r = await patch('/api/sessions/s1', { pinned: false, goal: '下周联调', workPath: '/tmp/w' });
  check('PATCH 会话', r.ok === true);
  r = await api('/api/sessions');
  const s1 = r.sessions.find(x => x.id === 's1');
  check('会话列表字段契约', s1 && s1.pinned === 0 && s1.goal === '下周联调'
    && s1.work_path === '/tmp/w' && typeof s1.created === 'number', JSON.stringify(s1));

  // 消息
  r = await post('/api/sessions/s1/messages', { text: '' });
  check('空消息 400', r.status === 400 && r.hint === '消息不能为空', JSON.stringify(r));
  await post('/api/sessions/s1/messages', { role: 'user', text: '决定青岚计划的预算是三千五百元，目标是下周完成联调，计划已经确认' });
  await post('/api/sessions/s1/messages', { role: 'assistant', text: '好的，预算三千五百元已记录，负责人是陈晓峰' });
  r = await api('/api/sessions/s1/messages');
  check('消息列表四字段按序', r.messages.length === 2 && r.messages[0].role === 'user'
    && !('id' in r.messages[0]) && r.messages[1].text.includes('陈晓峰'));

  // 节点：extract（JS）建节点 → Rust list/patch/delete
  r = await post('/api/memory/extract', { sessionId: 's1' });
  check('extract 建节点', r.ok && r.created >= 1, `created=${r.created}`);
  r = await api('/api/memory/nodes?sessionId=s1');
  const node = r.nodes.find(n => n.body.includes('三千五百'));
  check('节点列表全字段', !!node && 'sem_keys' in node && 'layer' in node && 'score' in node);
  r = await patch('/api/memory/nodes/' + node.id, {
    body: node.body.replace('三千五百', '四千'), tags: '预算,#定版', score: 88.6 });
  check('节点 PATCH 合并+记错', r.ok && r.node.body.includes('四千')
    && JSON.parse(r.node.tags).includes('定版') && r.node.score === 89
    && r.mistake && r.mistake.wrong.includes('三千五百'), JSON.stringify(r.mistake));
  r = await patch('/api/memory/nodes/nope', { title: 'x' });
  check('节点不存在 404', r.status === 404 && /节点不存在/.test(r.hint));
  // 编辑后检索立即同步（bumpNodes 缓存失效）
  r = await api('/api/memory/search?q=' + encodeURIComponent('青岚计划的预算') + '&sessionId=s1');
  check('编辑后检索命中新内容', r.results?.[0]?.body.includes('四千'),
    r.results?.[0]?.body || 'no results');

  // 记错本
  r = await api('/api/memory/mistakes?sessionId=s1');
  check('记错本列表带 sessionTitle', r.total >= 1
    && r.mistakes[0].sessionTitle === '青岚计划', JSON.stringify(r.mistakes[0]));
  r = await post('/api/memory/mistakes', { nodeId: node.id, wrong: '负责人是李四', correct: '负责人是陈晓峰' });
  check('记错 create', r.ok && r.mistake.id.startsWith('mk-'));
  const mkId = r.mistake.id;
  r = await post('/api/memory/mistakes', { nodeId: node.id, wrong: '负责人是李四', correct: '负责人是陈晓峰' });
  check('记错去重 duplicate', r.ok && r.duplicate === true);
  r = await del('/api/memory/mistakes/' + mkId);
  check('记错 delete', r.ok && r.deleted === 1);
  r = await del('/api/memory/nodes/' + node.id);
  check('节点 delete', r.ok && r.deleted === 1);

  // 提供商：密钥只进凭据文件，core 只见尾号
  r = await post('/api/providers', { id: 'deepseek', name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1', models: ['deepseek-chat'], apiKey: 'sk-test-wxyz' });
  check('提供商保存 keyStored', r.ok && r.keyStored === true, JSON.stringify(r));
  r = await api('/api/providers');
  const prov = r.providers.find(p => p.id === 'deepseek');
  check('提供商列表尾号契约', prov && prov.key_tail === '…wxyz' && prov.custom === 0
    && !('updated' in prov), JSON.stringify(prov));
  const creds = JSON.parse(readFileSync(dir + '/credentials.json', 'utf8'));
  check('真实密钥在凭据文件', creds.deepseek === 'sk-test-wxyz');
  r = await post('/api/providers', { models: [] });
  check('提供商缺 id 400', r.status === 400 && /缺提供商 ID/.test(r.hint));
  r = await del('/api/providers/deepseek');
  const creds2 = JSON.parse(readFileSync(dir + '/credentials.json', 'utf8'));
  check('提供商删除连带清凭据', r.ok && !('deepseek' in creds2));

  // 插件
  r = await post('/api/plugins', { name: 'plain', manifest: { name: 'plain', version: '1.0' } });
  check('无 bundle 插件拒绝', r.status === 400 && /dsh\.bundle/.test(r.hint));
  r = await post('/api/plugins', { manifest: { name: 'dshp', version: '2.0', dsh: { bundle: 'index.js' } } });
  check('DSH 插件入库', r.ok && r.name === 'dshp', JSON.stringify(r));
  r = await api('/api/plugins');
  check('插件列表契约', r.plugins.length === 1 && r.plugins[0].enabled === 1
    && !('manifest' in r.plugins[0]));
  r = await del('/api/plugins/dshp');
  check('插件 delete', r.ok === true);

  // 状态镜像
  r = await api('/api/state');
  check('state 初始 null', r.ok && r.state === null);
  r = await put('/api/state', { state: { sessions: [
    { id: 'st1', title: '镜像会话', created: 5000, updated: 6000,
      messages: [{ role: 'user', text: '镜像第一句' }],
      nodes: [{ id: 'sn1', title: '镜像节点', body: '镜像节点正文内容足够长', tags: ['甲'], score: 70, layer: 'L2', created: 5500 }] },
  ], shareGroups: [] } });
  check('state PUT 拆表', r.ok && r.sessions === 1, JSON.stringify(r));
  r = await api('/api/state');
  check('state GET 读回镜像', r.state?.sessions?.[0]?.id === 'st1');
  r = await api('/api/sessions/st1/messages');
  check('镜像消息落表', r.messages.length === 1 && r.messages[0].created === 5000);
  r = await put('/api/state', {});
  check('state 缺失 400', r.status === 400 && /缺 state/.test(r.hint));

  // SLC 回收
  r = await post('/api/memory/slc/rebalance', { budgetTokens: 1 });
  check('rebalance 极小预算如实报', r.ok && r.satisfied === false && r.total >= 1
    && r.tokensAfter <= r.tokensBefore, JSON.stringify({ total: r.total, moved: r.moved }));
  r = await post('/api/memory/slc/rebalance', {});
  check('rebalance 默认预算达标', r.ok && r.satisfied === true && r.budgetTokens === 1000000);

  // 删会话级联
  r = await del('/api/sessions/s1');
  check('删会话', r.ok === true);
  r = await api('/api/sessions/s1/messages');
  check('删会话级联消息', r.messages.length === 0);
} finally {
  srv.kill();
}

// 旧 core：未知 op → 503 core_outdated（热更新只换 sidecar 的错配场景）
const fakeCore = '/tmp/mc-data-routes/fake-old-core';
writeFileSync(fakeCore, '#!/bin/sh\nwhile IFS= read -r line; do echo \'{"ok":false,"error":"未知 op：sessions.list"}\'; done\n');
chmodSync(fakeCore, 0o755);
const old = await startSidecar(17898, 'old-core', { MEMCHAIN_CORE_BIN: fakeCore });
try {
  const r = await old.api('/api/sessions');
  check('旧 core 明确 503', r.status === 503 && r.reason === 'core_outdated'
    && /安装包/.test(r.hint), JSON.stringify(r));
} finally {
  old.srv.kill();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
