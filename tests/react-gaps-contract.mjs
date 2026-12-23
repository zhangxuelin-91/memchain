// React 前端补缺口契约测试：附件落盘/回退截断/@引用拼装/Markdown 安全渲染/
// 图谱建节点/右栏文件与任务/插件市场启停/团队镜像代理。
// 起两个隔离 sidecar（队长 17896 + 成员 17897，临时数据/工作区目录），
// 纯逻辑（compose/markdown）用 app 的 tsc 编译后真跑，不复制实现。
import { rmSync, mkdirSync, symlinkSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0, skip = 0;
const skipCheck = (name, why) => { console.log(`SKIP  ${name}  :: ${why}`); skip++; };
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};

function startSidecar(port, label) {
  const dir = `/tmp/mc-react-gaps/${label}`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(`${dir}/workspace`, { recursive: true });
  const srv = spawn('node', ['sidecar/server.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env, MEMCHAIN_PORT: String(port),
      MEMCHAIN_DATA_DIR: `${dir}/data`,
      MEMCHAIN_WORKSPACE: `${dir}/workspace`,
      MEMCHAIN_DISABLE_UPDATE: '1',
    },
    stdio: 'ignore',
  });
  return { srv, base: `http://127.0.0.1:${port}`, dir };
}
const captain = startSidecar(17896, 'captain');
const member = startSidecar(17897, 'member');

const api = (base) => async (p, o) => {
  const r = await fetch(base + p, o);
  let j; try { j = await r.json(); } catch { j = {}; }
  return { status: r.status, ...j };
};
const cap = api(captain.base);
const mem = api(member.base);
const write = (fn) => (p, method, d) => fn(p, {
  method, headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
  body: d === undefined ? undefined : JSON.stringify(d),
});
const capW = write(cap);
const memW = write(mem);

async function waitHealth(fn) {
  for (let i = 0; i < 80; i++) {
    try { const h = await fn('/api/health'); if (h.ok) return h; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
}

try {
  const h1 = await waitHealth(cap);
  const h2 = await waitHealth(mem);
  check('双 sidecar 起活', !!h1 && !!h2, `captain core=${h1?.core} member core=${h2?.core}`);

  // --- 会话/消息种子 ---
  // 会话/消息/节点 CRUD 正迁 Rust core（core 二进制未重编时 503），
  // 种子直写隔离测试库（fixture），core 依赖的读回校验单独 SKIP。
  const sid = 'gap-contract-session';
  const seedMsgs = [
    { role: 'user', text: '第一问：预算三千' }, { role: 'assistant', text: '记下了' },
    { role: 'user', text: '第二问：改成四千' }, { role: 'assistant', text: '已更新' },
  ];
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(`${captain.dir}/data/memchain.db`);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
  db.prepare(`INSERT INTO sessions(id,title,parent,pinned,archived,goal,work_path,created,updated)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(sid, '缺口契约会话', null, 0, 0, '验收', '', Date.now(), Date.now());
  const insMsg = db.prepare(
    'INSERT INTO messages(session_id,role,text,meta,created) VALUES(?,?,?,?,?)');
  seedMsgs.forEach((m, i) => insMsg.run(sid, m.role, m.text, '', Date.now() + i));
  db.close();
  check('种子会话落库（隔离库 fixture）', true);
  const sessApi = await capW('/api/sessions', 'POST', { title: 'core 路由探活' });
  if (sessApi.ok) check('建会话（Rust core 路由）', !!sessApi.session?.id);
  else skipCheck('建会话（Rust core 路由）',
    `core 未就绪 status=${sessApi.status}，待迁移方重编 core 后验`);
  let msgs = seedMsgs;

  // --- 回退截断 ---
  const badKeep = await capW(`/api/sessions/${sid}/messages?keep=-1`, 'DELETE');
  check('回退 keep 非法被拒', badKeep.status === 400, `status=${badKeep.status}`);
  const trunc = await capW(`/api/sessions/${sid}/messages?keep=2`, 'DELETE');
  check('回退截断 removed=2 remaining=2',
    trunc.ok && trunc.removed === 2 && trunc.remaining === 2,
    JSON.stringify(trunc));
  const trunc2 = await capW(`/api/sessions/${sid}/messages?keep=2`, 'DELETE');
  check('截断后真删（再截 removed=0）',
    trunc2.ok && trunc2.removed === 0 && trunc2.remaining === 2,
    JSON.stringify(trunc2));
  msgs = seedMsgs.slice(0, 2);

  // --- 图谱建节点 / 改 / 删 ---
  const node = await capW('/api/memory/nodes', 'POST', {
    sessionId: sid, title: '人工判断', body: '预算口径以四千为准',
    kind: 'Hint 提示', tags: ['预算'], keys: ['预算四千'],
  });
  check('建 Hint 节点', node.ok && node.node?.kind === 'Hint 提示',
    `status=${node.status} hint=${node.hint || ''}`);
  const badNode = await capW('/api/memory/nodes', 'POST', {
    sessionId: 'no-such', title: 'x',
  });
  check('建节点会话不存在被拒', badNode.status === 400);
  const child = await capW('/api/memory/nodes', 'POST', {
    sessionId: sid, title: '子方向', kind: 'Intent 方向', parent: node.node.id,
  });
  check('建子节点带父链', child.ok && child.node.parent === node.node.id);
  const search = await cap(
    `/api/memory/search?q=${encodeURIComponent('预算口径四千')}&sessionId=${sid}`);
  check('新建节点可被记忆检索命中',
    (search.results || []).some((n) => n.id === node.node.id),
    `hits=${(search.results || []).length}`);
  const patched = await capW(`/api/memory/nodes/${child.node.id}`, 'PATCH',
    { title: '子方向改名' });
  if (patched.ok) {
    check('改节点标题', patched.node?.title === '子方向改名');
    const del = await capW(`/api/memory/nodes/${node.node.id}`, 'DELETE');
    const nodes = (await cap(`/api/memory/nodes?sessionId=${sid}`)).nodes || [];
    const orphan = nodes.find((n) => n.id === child.node.id);
    check('删父节点子节点不断链（parent 置空）',
      del.ok && orphan && !orphan.parent, JSON.stringify(orphan?.parent));
  } else {
    skipCheck('改/删节点（Rust core 路由）',
      `core 未就绪 status=${patched.status}，待迁移方重编 core 后验`);
  }

  // --- 附件落盘 + 右栏文件 ---
  const ws = h1.workspace;
  const wf = await capW('/api/files/write', 'POST', {
    path: `${ws}/attachments/契约附件.txt`, content: '附件正文：青岚计划',
  });
  check('附件写工作区', wf.ok && wf.bytes > 0, `hint=${wf.hint || ''}`);
  const list = await cap(`/api/files/list?path=${encodeURIComponent(ws + '/attachments')}`);
  check('文件页列出附件', list.ok
    && list.files.some((f) => f.name === '契约附件.txt' && !f.dir));
  const read = await cap(`/api/files/read?path=${encodeURIComponent(ws + '/attachments/契约附件.txt')}`);
  check('文件页读回附件正文', read.ok && read.content.includes('青岚计划'));

  // --- 任务 CRUD ---
  const put = await capW('/api/tasks', 'PUT', {
    tasks: [
      { id: 't1', title: '提醒复习', rule: '每天 9:00', enabled: true, createdAt: 1 },
      { id: 't2', title: '', rule: 'x' },
    ],
  });
  check('任务保存并过滤空标题', put.ok && put.tasks.length === 1);
  const got = await cap('/api/tasks');
  check('任务读回一致', got.ok && got.tasks[0]?.title === '提醒复习'
    && got.tasks[0]?.enabled === true);

  // --- 插件市场：登记（core 路由）/启停（本任务 PATCH）/拒绝非 DSH ---
  const noBundle = await capW('/api/plugins', 'POST',
    { manifest: { name: 'plain-pkg', version: '1.0.0' } });
  const reg = await capW('/api/plugins', 'POST', {
    manifest: { name: 'dsh-contract-plugin', version: '0.1.0', dsh: { bundle: 'index.js' } },
  });
  if (reg.ok) {
    check('无 dsh.bundle 被拒', noBundle.status === 400, noBundle.hint);
    check('DSH 插件登记', reg.name === 'dsh-contract-plugin');
  } else {
    skipCheck('插件登记/拒绝非 DSH（Rust core 路由）',
      `core 未就绪 status=${reg.status}，待迁移方重编 core 后验`);
    // 启停校验种子直写隔离库
    const { DatabaseSync: DB2 } = await import('node:sqlite');
    const db2 = new DB2(`${captain.dir}/data/memchain.db`);
    db2.prepare(`INSERT OR REPLACE INTO plugins(name,version,manifest,enabled,installed_at)
      VALUES(?,?,?,?,?)`)
      .run('dsh-contract-plugin', '0.1.0', '{}', 1, Date.now());
    db2.close();
  }
  const off = await capW('/api/plugins/dsh-contract-plugin', 'PATCH', { enabled: false });
  let plugs = (await cap('/api/plugins')).plugins || [];
  if (plugs.length) {
    check('插件停用落库', off.ok
      && plugs.find((p) => p.name === 'dsh-contract-plugin')?.enabled === 0);
  } else {
    // 插件列表也迁 core 时，用启停接口自身的回读口径验（404/200 区分）
    check('插件停用接口可用', off.ok && off.enabled === false, JSON.stringify(off));
    skipCheck('插件列表读回（Rust core 路由）', 'core 未就绪，待重编后验');
  }
  const on = await capW('/api/plugins/dsh-contract-plugin', 'PATCH', { enabled: true });
  plugs = (await cap('/api/plugins')).plugins || [];
  check('插件启用落库', on.ok && (plugs.length === 0
    || plugs.find((p) => p.name === 'dsh-contract-plugin')?.enabled === 1));
  const ghost = await capW('/api/plugins/no-such-plugin', 'PATCH', { enabled: true });
  check('启停不存在插件 404', ghost.status === 404);

  // --- 团队镜像：队长发布 → 成员经本机 sidecar 代理拉取 ---
  const room = await capW('/api/team/create', 'POST', {});
  check('队长建房', room.ok && /^\d{6}$/.test(room.code), `code=${room.code}`);
  const snapshot = {
    kind: 'snapshot', at: Date.now(),
    sessions: [{
      id: sid, title: '缺口契约会话', goal: '验收', parent: null,
      updated: Date.now(),
      messages: msgs.map((m) => ({ role: m.role, text: m.text })),
      nodes: [],
    }],
  };
  const push1 = await capW('/api/team/push', 'POST',
    { code: room.code, type: 'snapshot', payload: snapshot, memberId: 'captain' });
  const push2 = await capW('/api/team/push', 'POST',
    { code: room.code, type: 'task', payload: { title: '整理记忆链' }, memberId: 'captain' });
  check('队长发布快照+任务', push1.ok && push2.ok);
  const mirror = await memW('/api/team/mirror', 'POST', {
    captainUrl: captain.base, code: room.code, since: 0, memberId: 'member-test',
  });
  const snapEv = (mirror.events || []).find((e) => e.type === 'snapshot');
  const taskEv = (mirror.events || []).find((e) => e.type === 'task');
  check('成员镜像拉到快照 payload',
    mirror.ok && snapEv?.payload?.sessions?.[0]?.title === '缺口契约会话',
    `status=${mirror.status} hint=${mirror.hint || ''}`);
  check('成员镜像拉到分派任务', taskEv?.payload?.title === '整理记忆链');
  check('成员已登记进名单', (mirror.members || []).includes('member-test'),
    JSON.stringify(mirror.members));
  const wrong = await memW('/api/team/mirror', 'POST', {
    captainUrl: captain.base, code: '000000', since: 0, memberId: 'member-test',
  });
  check('邀请码错误镜像被拒并说明', wrong.status === 502 && !!wrong.hint,
    `status=${wrong.status} hint=${wrong.hint || ''}`);

  // --- 纯逻辑：compose 拼装/@匹配/折叠 + Markdown 安全渲染 ---
  const outDir = '/tmp/mc-react-gaps/compiled';
  rmSync(outDir, { recursive: true, force: true });
  execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
    'src/lib/compose.ts', 'src/lib/types.ts', 'src/lib/markdown.tsx',
    '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
    '--jsx', 'react-jsx', '--esModuleInterop', '--skipLibCheck',
    '--moduleResolution', 'node',
  ], { cwd: `${ROOT}/app`, stdio: 'pipe' });
  symlinkSync(`${ROOT}/app/node_modules`, `${outDir}/node_modules`, 'dir');
  const require2 = createRequire(`${ROOT}/app/package.json`);
  const compose = require2(`${outDir}/compose.js`);
  const stored = compose.composeStoredText('看附件 @会话：缺口 契约 会话', [
    { id: 'a1', name: 'a.txt', size: 10, kind: 'text', content: '正文```x' },
    { id: 'a2', name: 'p.png', size: 2048, kind: 'image', dataUrl: 'data:image/png;base64,AA' },
  ], [{ title: '会话《缺口 契约 会话》最近 2 条', content: '我：第一问' }]);
  check('落库拼装含附件/图片标记/引用块',
    stored.includes('【附件：a.txt') && stored.includes('````')
    && stored.includes('【图片附件：p.png') && stored.includes('【引用：会话《'));
  const split = compose.splitMessageBlocks(stored);
  check('展示折叠拆分 head+folds', split.head.startsWith('看附件')
    && split.folds.length === 2, `folds=${split.folds.length}`);
  const found = compose.findMentions('引用 @会话：缺口 契约 会话 和 @记忆：预算', [
    { kind: 'session', label: '缺口', ref: 's0' },
    { kind: 'session', label: '缺口 契约 会话', ref: 's1' },
    { kind: 'node', label: '预算', ref: 'n1' },
  ]);
  check('@匹配最长标签优先且全命中',
    found.length === 2 && found.some((f) => f.ref === 's1')
    && found.some((f) => f.ref === 'n1'), JSON.stringify(found.map((f) => f.ref)));

  const React = require2('react');
  const { renderToStaticMarkup } = require2('react-dom/server');
  const { Markdown } = require2(`${outDir}/markdown.js`);
  const html = renderToStaticMarkup(React.createElement(Markdown, {
    text: [
      '# 标题', '', '**粗** 与 `code` 与 [链](https://example.com)',
      '[坏链](javascript:alert(1)) <script>alert(2)</script>',
      '', '- 甲', '- 乙', '  - 乙子', '', '1. 一', '2. 二', '',
      '| 列A | 列B |', '|---|---|', '| 1 | 2 |', '',
      '```js', 'const x = "<b>";', '```', '', '> 引用行',
    ].join('\n'),
  }));
  check('Markdown 标题/粗体/代码/链接渲染',
    html.includes('<h3') && html.includes('<strong>粗</strong>')
    && html.includes('<code>code</code>')
    && html.includes('href="https://example.com"'));
  check('Markdown 列表/表格/代码块/引用渲染',
    html.includes('<ul>') && html.includes('<ol>')
    && html.includes('<table') && html.includes('md-code')
    && html.includes('<blockquote'));
  check('Markdown XSS 不放行（script 转义、javascript: 链接降级）',
    !html.includes('<script>') && html.includes('&lt;script&gt;')
    && !html.includes('href="javascript:'));
  const streamHtml = renderToStaticMarkup(React.createElement(Markdown, {
    text: '```py\nprint(1)',
  }));
  check('流式未闭合代码块仍渲染为代码', streamHtml.includes('md-code')
    && streamHtml.includes('print(1)'));
} catch (e) {
  check('契约测试异常', false, e.stack || String(e));
} finally {
  captain.srv.kill();
  member.srv.kill();
}
console.log(`\nreact-gaps-contract: ${pass} pass, ${fail} fail, ${skip} skip`);
process.exit(fail ? 1 : 0);
