// DSH 插件兼容实测：构造官方风格 bundle（package.json 声明
// dsh.bundle + cordis.patch.yml + dist 入口 apply(ctx)），走
// 本地目录导入 / .tgz 真解包导入 → 校验 → 启停 → 作用域收窄与
// 扩权拒绝 → 沙箱注册工具 → 分类/来源落库筛选，全程经
// memchain-core op（plugins.importLocal/importTarball/scope/spec、
// plugins.list/create/patch/delete），不经 sidecar。
// 前置：cargo build -p memchain-core（或 MEMCHAIN_CORE_BIN 指向 core）。
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createInterface } from 'node:readline';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const CORE = process.env.MEMCHAIN_CORE_BIN || ROOT + '/target/debug/memchain-core';
const TMP = '/tmp/mc-plugin-dsh-compat';
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const DB = TMP + '/memchain.db';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};

// ---- core 长驻进程（一行 JSON 请求 / 一行 JSON 响应） ----
const core = spawn(CORE, [], { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = createInterface({ input: core.stdout });
const waiters = [];
lines.on('line', (line) => {
  const w = waiters.shift();
  if (w) w(JSON.parse(line));
});
const call = (req) => new Promise((resolve) => {
  waiters.push(resolve);
  core.stdin.write(JSON.stringify({ dbPath: DB, ...req }) + '\n');
});

// ---- 官方风格 bundle 构造 ----
const MANIFEST = {
  name: '@scope/dsh-plugin-demo', version: '1.2.0',
  description: '演示插件',
  dsh: {
    bundle: 'dist/index.js', category: 'Tools',
    permissions: ['tools.register', 'log'],
  },
};
const PATCH = `- id: demo
  name: '@scope/dsh-plugin-demo'
  config:
    prefix: hi
- id: demo-extra
  disabled: true
`;
const BUNDLE = `module.exports = {
  name: 'demo',
  inject: ['tools'],
  apply(ctx) {
    ctx.tools.register({ name: 'demo-echo', desc: '演示回声' });
    ctx.log('demo loaded');
  },
};`;
const bundleDir = TMP + '/demo-plugin';
mkdirSync(bundleDir + '/dist', { recursive: true });
writeFileSync(bundleDir + '/package.json', JSON.stringify(MANIFEST, null, 2));
writeFileSync(bundleDir + '/cordis.patch.yml', PATCH);
writeFileSync(bundleDir + '/dist/index.js', BUNDLE);

// 手工拼 ustar 再 gzip（可构造穿越/链接等恶意条目）
function makeTgz(entries) {
  const chunks = [];
  for (const [name, typeflag, body] of entries) {
    const data = Buffer.from(body ?? '');
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write('0000644\0', 100);
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write(typeflag, 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    header.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    chunks.push(header, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}
const demoTgz = makeTgz([
  ['package/package.json', '0', JSON.stringify(MANIFEST)],
  ['package/cordis.patch.yml', '0', PATCH],
  ['package/dist/index.js', '0', BUNDLE],
]);
const tgzPath = TMP + '/demo.tgz';
writeFileSync(tgzPath, demoTgz);

try {
  // ---- spec 解析（GitHub #ref） ----
  let r = await call({ op: 'health' });
  check('health 含新 op', r.ok && ['plugins.importLocal', 'plugins.importTarball',
    'plugins.scope', 'plugin.spec'].every((op) => r.ops.includes(op)));
  r = await call({ op: 'plugin.spec', body: { spec: 'github:owner/repo#v1.2.0' } });
  check('github spec #ref 解析', r.ok && r.ref === 'v1.2.0'
    && r.rawUrl === 'https://raw.githubusercontent.com/owner/repo/v1.2.0/package.json'
    && r.source === 'github:owner/repo#v1.2.0', JSON.stringify(r));
  r = await call({ op: 'plugin.spec', body: { spec: 'github:o/r#feat/x:packages/demo' } });
  check('github spec 分支斜杠+子目录', r.ok && r.ref === 'feat/x' && r.subdir === 'packages/demo'
    && r.rawUrl.endsWith('/feat/x/packages/demo/package.json'), r.rawUrl);
  r = await call({ op: 'plugin.spec', body: { spec: 'github:o/r#semver:^1.0.0' } });
  check('github spec semver ref 明确拒', !r.ok && /semver/.test(r.hint), r.hint);
  r = await call({ op: 'plugin.spec', body: { spec: 'github:o/r#../evil' } });
  check('github spec 穿越 ref 拒', !r.ok, r.hint);

  // ---- 本地目录真导入 ----
  r = await call({ op: 'plugins.importLocal', body: { path: bundleDir } });
  check('本地目录导入校验通过', r.ok && r.name === '@scope/dsh-plugin-demo'
    && r.version === '1.2.0' && r.category === 'Tools' && r.source === 'local',
    JSON.stringify({ name: r.name, category: r.category, source: r.source }));
  check('cordis.patch.yml 解析 2 条', r.patchEntries?.length === 2
    && r.patchEntries[0].id === 'demo'
    && r.patchEntries[0].configKeys.includes('prefix')
    && r.patchEntries[1].disabled === true, JSON.stringify(r.patchEntries));
  check('沙箱 apply(ctx) 注册工具', r.tools?.length === 1
    && r.tools[0].name === 'demo-echo', JSON.stringify(r.tools));
  check('install_dir 记原目录', r.installDir === bundleDir, r.installDir);

  // 缺 patch 的目录拒
  const noPatchDir = TMP + '/no-patch';
  mkdirSync(noPatchDir + '/dist', { recursive: true });
  writeFileSync(noPatchDir + '/package.json', JSON.stringify(MANIFEST));
  writeFileSync(noPatchDir + '/dist/index.js', BUNDLE);
  r = await call({ op: 'plugins.importLocal', body: { path: noPatchDir } });
  check('本地目录缺 cordis.patch.yml 拒', !r.ok && /cordis\.patch\.yml/.test(r.hint), r.hint);

  // ---- 分类/来源落库 + 筛选 ----
  r = await call({ op: 'plugins.list' });
  const demo = r.plugins.find((p) => p.name === '@scope/dsh-plugin-demo');
  check('list 带 category/source/scope/install_dir', demo
    && demo.category === 'Tools' && demo.source === 'local'
    && demo.scope === null && demo.install_dir === bundleDir && demo.enabled === 1,
    JSON.stringify(demo));
  r = await call({ op: 'plugins.list', body: { category: 'Tools' } });
  check('按分类筛选命中', r.plugins.length === 1);
  r = await call({ op: 'plugins.list', body: { category: 'Web' } });
  check('按分类筛选不命中为空', r.plugins.length === 0);
  r = await call({ op: 'plugins.list', body: { source: 'local' } });
  check('按来源筛选命中', r.plugins.length === 1);

  // ---- 作用域：收窄 / 扩权拒绝 / scope-only 不误停用 ----
  r = await call({
    op: 'plugins.patch',
    body: { name: '@scope/dsh-plugin-demo', scope: ['c1', 'c2'] },
  });
  check('PATCH 只改作用域不误停用', r.ok && r.body.enabled === true
    && JSON.stringify(r.body.scope) === '["c1","c2"]', JSON.stringify(r.body));
  r = await call({
    op: 'plugins.scope',
    body: {
      name: '@scope/dsh-plugin-demo',
      parentScope: ['c1', 'c2'], scope: ['c1'],
    },
  });
  check('父作用域内收窄放行', r.ok && JSON.stringify(r.scope) === '["c1"]');
  r = await call({
    op: 'plugins.scope',
    body: {
      name: '@scope/dsh-plugin-demo',
      parentScope: ['c1', 'c2'], scope: ['c1', 'c3'],
    },
  });
  check('扩权（c3 越界）拒绝', !r.ok && /只能缩小不能扩大/.test(r.hint)
    && /c3/.test(r.hint), r.hint);
  r = await call({ op: 'plugins.list' });
  check('扩权拒绝后原作用域不动',
    JSON.stringify(r.plugins[0].scope) === '["c1"]',
    JSON.stringify(r.plugins[0].scope));
  r = await call({
    op: 'plugins.scope',
    body: { name: '@scope/dsh-plugin-demo', parentScope: ['c1'], scope: null },
  });
  check('子作用域扩到全部对话拒绝', !r.ok && /只能缩小/.test(r.hint), r.hint);
  r = await call({
    op: 'plugins.scope', body: { name: 'ghost', scope: ['c1'] },
  });
  check('不存在插件设作用域 404', !r.ok && r.status === 404, r.hint);

  // ---- 启停 ----
  r = await call({
    op: 'plugins.patch', body: { name: '@scope/dsh-plugin-demo', enabled: false },
  });
  check('停用', r.ok && r.body.enabled === false);
  r = await call({ op: 'plugins.list' });
  check('停用落库', r.plugins[0].enabled === 0);

  // ---- .tgz 真解包导入（重装：enabled/scope 保留） ----
  r = await call({ op: 'plugins.importTarball', body: { path: tgzPath } });
  check('tgz 解包导入校验通过', r.ok && r.name === '@scope/dsh-plugin-demo'
    && r.source === 'tarball' && r.tools?.[0]?.name === 'demo-echo'
    && r.files?.includes('dist/index.js'), JSON.stringify(r.files));
  check('tgz 解包落盘 plugins/<包名>', existsSync(r.installDir + '/package.json')
    && existsSync(r.installDir + '/cordis.patch.yml'), r.installDir);
  r = await call({ op: 'plugins.list' });
  check('tgz 重装不复活停用、不重置作用域、来源更新',
    r.plugins[0].enabled === 0
    && JSON.stringify(r.plugins[0].scope) === '["c1"]'
    && r.plugins[0].source === 'tarball', JSON.stringify(r.plugins[0]));

  // base64 形态 + 显式 destDir
  const dest2 = TMP + '/unpacked2';
  r = await call({
    op: 'plugins.importTarball',
    body: { dataBase64: demoTgz.toString('base64'), destDir: dest2, source: 'tarball:demo.tgz' },
  });
  check('tgz base64 导入', r.ok && existsSync(dest2 + '/dist/index.js'), r.hint || dest2);

  // ---- 恶意/坏包拒绝 ----
  const evilCases = [
    ['穿越条目', makeTgz([['../evil.js', '0', 'x']]), /不安全/],
    ['绝对路径条目', makeTgz([['/abs/evil.js', '0', 'x']]), /不安全/],
    ['符号链接条目', makeTgz([['package/link.js', '2', '']]), /符号链接/],
    ['重复路径', makeTgz([['package/a.js', '0', '1'], ['package/a.js', '0', '2']]), /重复/],
    ['缺 cordis.patch.yml', makeTgz([
      ['package/package.json', '0', JSON.stringify(MANIFEST)],
      ['package/dist/index.js', '0', BUNDLE],
    ]), /cordis\.patch\.yml/],
    ['缺 dsh.bundle', makeTgz([
      ['package/package.json', '0', JSON.stringify({ name: 'plain' })],
      ['package/cordis.patch.yml', '0', PATCH],
    ]), /dsh\.bundle/],
    ['bundle 无 apply', makeTgz([
      ['package/package.json', '0', JSON.stringify(MANIFEST)],
      ['package/cordis.patch.yml', '0', PATCH],
      ['package/dist/index.js', '0', 'module.exports = {};'],
    ]), /apply/],
  ];
  for (const [label, bytes, pattern] of evilCases) {
    const dest = TMP + '/evil-' + label;
    r = await call({
      op: 'plugins.importTarball',
      body: { dataBase64: bytes.toString('base64'), destDir: dest },
    });
    check(`坏包拒绝：${label}`, !r.ok && pattern.test(r.hint), r.hint);
    check(`坏包不留解包目录：${label}`, !existsSync(dest));
  }
  r = await call({
    op: 'plugins.importTarball',
    body: { dataBase64: Buffer.from('not gzip').toString('base64'), destDir: TMP + '/evil-gz' },
  });
  check('非 gzip 拒绝', !r.ok && /gzip/.test(r.hint), r.hint);

  // ---- plugins.create 分类/来源/权限 ----
  r = await call({
    op: 'plugins.create',
    body: {
      manifest: {
        name: 'gh-plugin', version: '0.1.0',
        dsh: { bundle: 'index.js', category: 'Web' },
      },
      source: 'github:owner/repo#v0.1.0',
    },
  });
  check('create 落 category（manifest）+ source（body）',
    r.ok && r.category === 'Web' && r.source === 'github:owner/repo#v0.1.0',
    JSON.stringify(r));
  r = await call({ op: 'plugins.list', body: { category: 'Web' } });
  check('create 后按分类筛选', r.plugins.length === 1
    && r.plugins[0].name === 'gh-plugin');
  r = await call({
    op: 'plugins.create',
    body: {
      manifest: {
        name: 'evil-perm', version: '1.0.0',
        dsh: { bundle: 'index.js', permissions: ['fs.write'] },
      },
    },
  });
  check('声明危险权限拒绝登记', !r.ok && /未授权/.test(r.hint), r.hint);

  // ---- 启用回 + 卸载 ----
  r = await call({
    op: 'plugins.patch', body: { name: '@scope/dsh-plugin-demo', enabled: true },
  });
  check('重新启用', r.ok && r.body.enabled === true);
  r = await call({ op: 'plugins.delete', name: 'gh-plugin' });
  check('卸载', r.ok);
  r = await call({ op: 'plugins.list' });
  check('卸载后只剩 demo', r.plugins.length === 1
    && r.plugins[0].name === '@scope/dsh-plugin-demo');
} finally {
  core.stdin.end();
  core.kill();
}
console.log(`\nplugin-dsh-compat: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
