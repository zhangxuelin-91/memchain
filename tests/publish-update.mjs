// publish-update 脚本沙盒测试：拷贝脚本+最小 frontend-dist/sidecar
// 到 /tmp，远端 manifest 用本地 mock（MEMCHAIN_MANIFEST_URL），
// 覆盖 installer 沿用/远端回填同步/校验拦截/版本递增/参数冲突。
// 运行：node tests/publish-update.mjs
import { spawn } from 'node:child_process';
import { rmSync, mkdirSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import http from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = '/tmp/mc-publish-update-app';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`); ok ? pass++ : fail++; };

let remoteManifest = null;
const mock = http.createServer((req, res) => {
  if (!remoteManifest) { res.writeHead(404); return res.end('{}'); }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(remoteManifest));
});
await new Promise(r => mock.listen(0, '127.0.0.1', r));
const remoteUrl = `http://127.0.0.1:${mock.address().port}/manifest.json`;

function sandbox(localManifest) {
  rmSync(APP, { recursive: true, force: true });
  mkdirSync(join(APP, 'scripts'), { recursive: true });
  mkdirSync(join(APP, 'frontend-dist/assets'), { recursive: true });
  mkdirSync(join(APP, 'sidecar'), { recursive: true });
  mkdirSync(join(APP, 'update'), { recursive: true });
  copyFileSync(join(ROOT, 'scripts/publish-update.mjs'), join(APP, 'scripts/publish-update.mjs'));
  writeFileSync(join(APP, 'frontend-dist/index.html'), '<html>x</html>');
  writeFileSync(join(APP, 'frontend-dist/assets/app.js'), 'console.log(1)');
  writeFileSync(join(APP, 'sidecar/server.mjs'), '// sidecar');
  if (localManifest) {
    writeFileSync(join(APP, 'update/manifest.json'), JSON.stringify(localManifest));
  }
}
// 异步 spawn：mock 远端在本进程，spawnSync 会堵住事件循环
function publish(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn('node', [join(APP, 'scripts/publish-update.mjs'), ...args], {
      env: { ...process.env, MEMCHAIN_MANIFEST_URL: remoteUrl, ...env },
    });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    child.on('close', (status) => {
      let manifest = null;
      try { manifest = JSON.parse(readFileSync(join(APP, 'update/manifest.json'), 'utf8')); } catch {}
      resolve({ status, out, manifest });
    });
  });
}
const SHA = 'a'.repeat(64);
const inst = (v, extra = {}) => ({
  version: v, url: `https://example.com/MemChain-${v}-setup.exe`, sha256: SHA, ...extra,
});

// 1. 本地缺 installer、远端 0.3.34 已回填 -> 小更新沿用远端，不覆盖没
sandbox({ version: '0.3.34', packageUrl: 'package-0.3.34.json', sha256: SHA, notes: 'x' });
remoteManifest = { version: '0.3.34', packageUrl: 'package-0.3.34.json', sha256: SHA, installer: inst('0.3.34') };
let r = await publish(['0.3.35', '小更新']);
check('远端回填 installer 被沿用', r.status === 0 && r.manifest.installer?.version === '0.3.34'
  && r.manifest.installer.sha256 === SHA, r.out.slice(0, 300));

// 2. 本地旧 installer vs 远端新 installer -> 取版本高者
sandbox({ version: '0.3.34', sha256: SHA, installer: inst('0.3.33') });
remoteManifest = { version: '0.3.34', sha256: SHA, installer: inst('0.3.34', { notes: '远端说明' }) };
r = await publish(['0.3.35', '小更新']);
check('取版本高的 installer', r.status === 0 && r.manifest.installer.version === '0.3.34'
  && r.manifest.installer.notes === '远端说明', r.out.slice(0, 300));

// 3. 同版 installer 本地/远端 url 不同 -> 取远端（回填更新）
sandbox({ version: '0.3.34', sha256: SHA, installer: inst('0.3.34', { url: 'https://example.com/old.exe' }) });
remoteManifest = { version: '0.3.34', sha256: SHA, installer: inst('0.3.34') };
r = await publish(['0.3.35', '小更新']);
check('同版取远端 installer', r.status === 0
  && r.manifest.installer.url.endsWith('MemChain-0.3.34-setup.exe'), r.out.slice(0, 300));

// 4. 沿用的 installer 写坏（sha 不合法）-> 中止，不传播
sandbox({ version: '0.3.34', sha256: SHA, installer: inst('0.3.34', { sha256: 'zz' }) });
remoteManifest = { version: '0.3.34', sha256: SHA };
r = await publish(['0.3.35', '小更新']);
check('坏 sha 的旧 installer 拦截', r.status !== 0 && /sha256/.test(r.out), r.out.slice(0, 200));

// 5. --no-installer 明确清掉；与 --installer-* 冲突报错
sandbox({ version: '0.3.34', sha256: SHA, installer: inst('0.3.34') });
remoteManifest = { version: '0.3.34', sha256: SHA, installer: inst('0.3.34') };
r = await publish(['0.3.35', '小更新', '--no-installer']);
check('--no-installer 清掉', r.status === 0 && !r.manifest.installer, r.out.slice(0, 200));
sandbox({ version: '0.3.34', sha256: SHA });
r = await publish(['0.3.35', 'x', '--no-installer', '--installer-version', '0.3.35']);
check('--no-installer 与 installer 参数冲突拦截', r.status !== 0, r.out.slice(0, 200));

// 6. 远端查不到 + 本地无 installer -> 中止；--offline 放行
sandbox({ version: '0.3.34', sha256: SHA });
remoteManifest = null;
r = await publish(['0.3.35', '小更新']);
check('远端查不到且无本地 installer 中止', r.status !== 0 && /覆盖/.test(r.out), r.out.slice(0, 200));
r = await publish(['0.3.35', '小更新', '--offline']);
check('--offline 放行纯热更新', r.status === 0 && !r.manifest.installer, r.out.slice(0, 200));

// 7. 版本不递增拦截（本地/远端）
sandbox({ version: '0.3.35', sha256: SHA });
remoteManifest = { version: '0.3.34', sha256: SHA };
r = await publish(['0.3.35', '同版']);
check('同版发布拦截', r.status !== 0 && /不高于/.test(r.out), r.out.slice(0, 200));

// 8. 显式 installer 校验：http url / 版本低于热更新 / 缺值 / 未知参数
sandbox({ version: '0.3.34', sha256: SHA });
remoteManifest = { version: '0.3.34', sha256: SHA };
r = await publish(['0.4.0', '大改', '--installer-version', '0.4.0', '--installer-url', 'http://example.com/setup.exe']);
check('显式 installer http url 拦截', r.status !== 0, r.out.slice(0, 200));
r = await publish(['0.4.0', '大改', '--installer-version', '0.3.9', '--installer-url', 'https://example.com/setup.exe']);
check('installer 版本低于热更新拦截', r.status !== 0, r.out.slice(0, 200));
r = await publish(['0.4.0', '大改', '--installer-version']);
check('参数缺值拦截', r.status !== 0, r.out.slice(0, 200));
r = await publish(['0.4.0', '大改', '--bogus']);
check('未知参数拦截', r.status !== 0, r.out.slice(0, 200));
r = await publish(['0.4.0', '大改', '--installer-version', '0.4.0',
  '--installer-url', 'https://example.com/setup.exe', '--installer-sha256', SHA.toUpperCase()]);
check('显式 installer 正常发布且 sha 小写化', r.status === 0
  && r.manifest.installer.sha256 === SHA, r.out.slice(0, 200));

mock.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
