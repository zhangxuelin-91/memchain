// 插件真下载 + 双面 client + Cordis profile 端到端实测：
// 本地 mock npm registry / GitHub codeload（127.0.0.1），走
// memchain-core op plugins.importNpm/importGithub/client/
// profile.get/put/loadProfile 全链，不碰外网。
// 前置：cargo build -p memchain-core。
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { createInterface } from 'node:readline';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const CORE = process.env.MEMCHAIN_CORE_BIN || ROOT + '/target/debug/memchain-core';
const TMP = '/tmp/mc-plugin-download';
rmSync(TMP, { recursive: true, force: true });
mkdirSync(TMP, { recursive: true });
const DB = TMP + '/memchain.db';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};

function makeTgz(entries) {
  const chunks = [];
  for (const [name, body] of entries) {
    const data = Buffer.from(body ?? '');
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write('0000644\0', 100);
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    header.write('0', 156);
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

const MANIFEST = JSON.stringify({
  name: '@scope/dsh-plugin-dual', version: '2.0.0', description: '双面演示',
  dsh: {
    bundle: 'dist/index.js', client: 'dist/client.js', category: 'Tools',
    permissions: ['tools.register', 'log'],
  },
});
const PATCH = `- id: dual\n  name: '@scope/dsh-plugin-dual'\n  config:\n    prefix: base-\n`;
const BUNDLE = `module.exports = {
  inject: ['tools', 'settings'],
  apply(ctx) {
    const ns = ctx.settings.namespace('dual');
    const n = (ns.get('count', 0) || 0) + 1;
    ns.set('count', n);
    ctx.tools.register({ name: ctx.config.prefix + 'echo', desc: 'count=' + n });
    ctx.effect(() => ctx.log('dual disposed'));
  },
};`;
const CLIENT = `module.exports = { apply(ctx) {
  ctx.ui.register({ slot: 'plugins.panel', title: '双面演示',
    html: '<p>dual client ui</p>' });
} };`;

// npm tarball（package/ 前缀）与 GitHub archive（repo-ref/ 前缀+子目录）
const npmTgz = makeTgz([
  ['package/package.json', MANIFEST],
  ['package/cordis.patch.yml', PATCH],
  ['package/dist/index.js', BUNDLE],
  ['package/dist/client.js', CLIENT],
]);
const ghTgz = makeTgz([
  ['repo-main/README.md', 'hi'],
  ['repo-main/packages/dual/package.json', MANIFEST],
  ['repo-main/packages/dual/cordis.patch.yml', PATCH],
  ['repo-main/packages/dual/dist/index.js', BUNDLE],
  ['repo-main/packages/dual/dist/client.js', CLIENT],
]);
const integrity = 'sha512-' + createHash('sha512').update(npmTgz).digest('base64');

const server = createServer((req, res) => {
  const url = decodeURIComponent(req.url);
  if (url === '/@scope/dsh-plugin-dual') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      name: '@scope/dsh-plugin-dual',
      'dist-tags': { latest: '2.0.0' },
      versions: {
        '2.0.0': {
          name: '@scope/dsh-plugin-dual', version: '2.0.0',
          dist: {
            tarball: `http://127.0.0.1:${server.address().port}/tarball.tgz`,
            integrity,
          },
        },
      },
    }));
  } else if (url === '/tarball.tgz') {
    res.end(npmTgz);
  } else if (url === '/owner/repo/tar.gz/main') {
    res.end(ghTgz);
  } else {
    res.statusCode = 404;
    res.end('not found');
  }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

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

try {
  let r = await call({ op: 'health' });
  check('health 含新 op', r.ok && ['plugins.importNpm', 'plugins.importGithub',
    'plugins.client', 'plugins.profile.get', 'plugins.profile.put',
    'plugins.loadProfile'].every((op) => r.ops.includes(op)));

  // npm 真下载：metadata -> tarball -> integrity 校验 -> 解包落盘登记
  r = await call({
    op: 'plugins.importNpm',
    body: { spec: '@scope/dsh-plugin-dual', registryBase: base },
  });
  check('npm 真下载安装', r.ok && r.downloaded === true
    && r.version === '2.0.0' && r.source === 'npm:@scope/dsh-plugin-dual@2.0.0'
    && r.integrityVerified === true && r.hasClient === true
    && r.clientRel === 'dist/client.js', JSON.stringify(r).slice(0, 300));
  check('npm 解包落盘', !!r.installDir && existsSync(r.installDir + '/dist/client.js'),
    r.installDir);
  check('npm 导入沙箱注册工具', r.tools?.[0]?.name === 'base-echo',
    JSON.stringify(r.tools));

  // 双面 client 代码取回
  r = await call({ op: 'plugins.client', name: '@scope/dsh-plugin-dual' });
  check('client 半取回', r.ok && r.hasClient === true
    && r.code.includes('dual client ui'), JSON.stringify(r).slice(0, 200));

  // GitHub 真下载：archive + 子目录
  r = await call({
    op: 'plugins.importGithub',
    body: { spec: 'github:owner/repo#main:packages/dual', archiveBase: base },
  });
  check('GitHub archive 真下载安装', r.ok && r.downloaded === true
    && r.source === 'github:owner/repo#main:packages/dual'
    && existsSync(r.installDir + '/package.json'), JSON.stringify(r).slice(0, 300));

  // profile：patch config 覆盖 bundle config + settings 跨加载持久
  r = await call({
    op: 'plugins.profile.put',
    body: {
      profile: {
        name: 'default', bundles: ['@scope/dsh-plugin-dual'],
        patch: [{ name: '@scope/dsh-plugin-dual', config: { prefix: 'prof-' } }],
      },
    },
  });
  check('profile 保存', r.ok && r.profile.bundles.length === 1, JSON.stringify(r));
  r = await call({ op: 'plugins.loadProfile' });
  check('profile 加载 config 分层覆盖', r.ok
    && r.loaded?.[0]?.tools?.[0]?.name === 'prof-echo'
    && r.effectsRun === 1, JSON.stringify(r).slice(0, 400));
  r = await call({ op: 'plugins.loadProfile' });
  check('settings 跨加载持久递增', r.ok
    && r.loaded?.[0]?.tools?.[0]?.desc === 'count=2',
    JSON.stringify(r.loaded?.[0]?.tools));

  // 坏 spec / 不存在包人话报错
  r = await call({
    op: 'plugins.importNpm', body: { spec: 'no-such-pkg', registryBase: base },
  });
  check('npm 不存在包报错', !r.ok && /找不到|404/.test(r.hint || ''), r.hint);
} finally {
  core.kill();
  server.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
