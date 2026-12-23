// 热更新链反复测试：隔离沙盒（拷贝 sidecar+frontend-dist 到 /tmp，绝不碰真实文件）
// + 三路 mock 镜像，覆盖：镜像择新/旧 manifest 不挡新版、包与逐文件 sha 校验、
// 坏包拒绝（sha/语法/冒烟崩溃/版本不一致/不完整界面/未知文件/降级）、原子替换、
// 失败退避去重与原地修包、并发去重、版本确认、多轮更新不丢数据、回滚钉版、
// journal 中断恢复。运行：node tests/update-chain.mjs
import { spawn } from 'node:child_process';
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, copyFileSync } from 'node:fs';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = join(here, '..');
const APP = '/tmp/mc-update-chain-app', DATA = '/tmp/mc-update-chain-data', WS = '/tmp/mc-update-chain-ws';
const PORT = 17893, MOCK_PORT = 17896;
const BASE = `http://127.0.0.1:${PORT}`;
rmSync(APP, { recursive: true, force: true }); rmSync(DATA, { recursive: true, force: true });
rmSync(WS, { recursive: true, force: true });
mkdirSync(join(APP, 'sidecar'), { recursive: true }); mkdirSync(join(APP, 'frontend-dist/assets'), { recursive: true });
mkdirSync(WS, { recursive: true });
copyFileSync(join(ROOT, 'sidecar/server.mjs'), join(APP, 'sidecar/server.mjs'));
const serverSrc = readFileSync(join(APP, 'sidecar/server.mjs'), 'utf8');
const V0 = serverSrc.match(/const VERSION = '([^']+)'/)[1];
const bump = (v, n = 1) => { const [a, b, c] = v.split('.').map(Number); return `${a}.${b}.${c + n}`; };
const html = marker => `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>忆链</title></head><body>${marker}</body></html>`;
writeFileSync(join(APP, 'frontend-dist/index.html'), html('MARKER-V0'));
writeFileSync(join(APP, 'frontend-dist/assets/app.js'), 'console.log(1)');

let pass = 0, fail = 0;
const check = (n, ok, d = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`); ok ? pass++ : fail++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const H = { 'content-type': 'application/json', 'x-memchain-client': '1' };
const api = async (p, o) => { const r = await fetch(BASE + p, o); let j; try { j = await r.json(); } catch { j = {}; } return { status: r.status, ...j }; };
const post = (p, d) => api(p, { method: 'POST', headers: H, body: JSON.stringify(d) });

// ---- mock 三路镜像：每路可独立设 manifest/package/故障，带下载计数 ----
const mirrors = { m1: {}, m2: {}, m3: {} };
const counts = { manifest: { m1: 0, m2: 0, m3: 0 }, package: { m1: 0, m2: 0, m3: 0 } };
const mock = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const [, name, file] = u.pathname.split('/');
  const mir = mirrors[name];
  if (!mir) { res.writeHead(404); return res.end('{}'); }
  if (file === 'manifest.json') {
    counts.manifest[name]++;
    if (mir.manifestStatus) { res.writeHead(mir.manifestStatus); return res.end('err'); }
    if (!mir.manifest) { res.writeHead(404); return res.end('{}'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(mir.manifest));
  }
  if (file.startsWith('package-')) {
    counts.package[name]++;
    if (mir.packageStatus) { res.writeHead(mir.packageStatus); return res.end('err'); }
    if (!mir.packageBuf) { res.writeHead(404); return res.end('{}'); }
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(mir.packageBuf);
  }
  if (file.startsWith('file-') && mir.rawFiles?.[file]) {
    res.writeHead(200); return res.end(mir.rawFiles[file]);
  }
  res.writeHead(404); res.end('{}');
});
await new Promise(r => mock.listen(MOCK_PORT, '127.0.0.1', r));

// 造包：sidecar 默认用当前源码改 VERSION（模拟真发布），可注入坏代码
function makePackage(version, marker, opts = {}) {
  const files = {};
  if (!opts.frontendOnly || opts.withSidecar) {
    let src = serverSrc.replace(/const VERSION = '[^']+'/, `const VERSION = '${opts.codeVersion || version}'`);
    if (opts.crash) src = src.replace(`const VERSION = '${opts.codeVersion || version}';`,
      `const VERSION = '${opts.codeVersion || version}';\nthrow new Error('smoke-boom');`);
    if (opts.syntax) src += '\nconst broken = ;\n';
    const buf = Buffer.from(src);
    files['sidecar/server.mjs'] = { content: buf.toString('base64'), encoding: 'base64', sha256: sha256(buf) };
  }
  if (!opts.sidecarOnly) {
    const buf = Buffer.from(opts.badHtml ? '<html><body>truncated' : html(marker));
    files['frontend-dist/index.html'] = { content: buf.toString('base64'), encoding: 'base64', sha256: sha256(buf) };
  }
  const pkg = { version, files };
  const buf = Buffer.from(JSON.stringify(pkg));
  return { pkg, buf, manifest: { version, packageUrl: `package-${version}.json`, sha256: sha256(buf), notes: 'test ' + version } };
}
function publish(p, names = ['m1', 'm2', 'm3']) {
  for (const n of names) { mirrors[n] = { manifest: p.manifest, packageBuf: p.buf }; }
}

// ---- 沙盒 sidecar：MEMCHAIN_SUPERVISED=1 模拟壳看门狗，exit 75 自动拉起 ----
let srv = null, stopping = false, restarts = 0;
function spawnSrv() {
  srv = spawn('node', [join(APP, 'sidecar/server.mjs')], {
    env: { ...process.env, MEMCHAIN_PORT: String(PORT), MEMCHAIN_DATA_DIR: DATA, MEMCHAIN_WORKSPACE: WS,
      MEMCHAIN_SUPERVISED: '1', MEMCHAIN_CORE_BIN: join(ROOT, 'target/release/memchain-core'), MEMCHAIN_UPDATE_POLL_MS: '250', MEMCHAIN_UPDATE_RETRY_BASE_MS: '1500',
      MEMCHAIN_UPDATE_SOURCES: ['m1', 'm2', 'm3'].map(n => `http://127.0.0.1:${MOCK_PORT}/${n}/manifest.json`).join(',') },
    stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stderr.on('data', d => process.env.MC_DEBUG && process.stderr.write('[srv] ' + d));
  srv.stdout.on('data', () => {});
  srv.on('close', code => {
    if (!stopping && code === 75) { restarts++; setTimeout(spawnSrv, 200); }
  });
}
async function waitFor(desc, fn, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last; } catch {}
    await sleep(200);
  }
  throw new Error('等待超时：' + desc);
}
const health = () => api('/api/health');
const waitVersion = (v, codeV) => waitFor('version ' + v, async () => {
  const h = await health();
  return h.ok && h.version === v && (!codeV || h.codeVersion === codeV) ? h : null;
});
async function dataIntact(tag) {
  const s = await api('/api/sessions');
  const keep = (s.sessions || []).find(x => x.id === 'keep');
  const msgs = keep ? await api('/api/sessions/keep/messages') : {};
  const ok = !!keep && JSON.stringify(msgs).includes('数据保全标记-3500');
  check('数据不丢（' + tag + '）', ok, 'sessions=' + (s.sessions || []).length);
  return ok;
}
const frontendMarker = async () => { const r = await fetch(BASE + '/'); return r.text(); };

// 初始：镜像只有当前版，不更新；先种数据
publish(makePackage(V0, 'MARKER-V0'));
spawnSrv();
const h0 = await waitVersion(V0, V0);
check('沙盒启动版本正确', h0.ok && h0.version === V0, JSON.stringify({ v: h0.version, code: h0.codeVersion }));
await post('/api/sessions', { id: 'keep', title: '保全对话' });
await post('/api/sessions/keep/messages', { role: 'user', text: '数据保全标记-3500，更新多少轮都不能丢。' });
await dataIntact('初始');

// 1) 镜像择新：m1 故障、m2 旧 manifest（当前版）、m3 新版 → 必须装上新版
const V1 = bump(V0, 1);
mirrors.m1 = { manifestStatus: 500 };
publish(makePackage(V0, 'MARKER-V0'), ['m2']);           // m2 镜像缓存旧版
publish(makePackage(V1, 'MARKER-V1'), ['m3']);           // m3 已同步新版
await waitVersion(V1, V1);
check('旧镜像不挡新版（m1 故障+m2 旧+m3 新）', true, 'version=' + V1);
check('界面已热更新', (await frontendMarker()).includes('MARKER-V1'));
const st1 = await api('/api/update/status');
check('重启后版本确认（pending 清除+confirmed 事件）',
  !st1.pending && st1.event?.type === 'updated' && st1.event?.confirmed === true && st1.current === V1,
  JSON.stringify({ pending: st1.pending, event: st1.event }));
await dataIntact('第1轮更新后');

// 2) 已是最新不重复下载包
const pkgCountAfterV1 = { ...counts.package };
await sleep(900);
check('无新版不重复下载包', JSON.stringify(counts.package) === JSON.stringify(pkgCountAfterV1),
  JSON.stringify(counts.package));

// 3) 坏包 sha：manifest 指向好包 sha，三路都给坏内容 → 拒绝+退避去重
const V2 = bump(V0, 2);
const goodV2 = makePackage(V2, 'MARKER-V2');
const badBuf = Buffer.from(goodV2.buf); badBuf[200] ^= 0xff; // 内容被篡改，sha 必不符
for (const n of ['m1', 'm2', 'm3']) mirrors[n] = { manifest: goodV2.manifest, packageBuf: badBuf };
await waitFor('坏包 memo', async () => (await api('/api/update/status')).failed?.version === V2);
const hBad = await health();
check('包 sha 不符拒绝、保持旧版', hBad.version === V1 && (await frontendMarker()).includes('MARKER-V1'));
const pkgCountBad = { ...counts.package };
const evAt = (await api('/api/update/status')).event?.at;
await sleep(900); // 多个轮询周期内不应再下载（退避 1.5s 起）
check('坏版本退避去重（不重复下载）', JSON.stringify(counts.package) === JSON.stringify(pkgCountBad),
  JSON.stringify(counts.package));
check('同一失败事件去重（不重复弹）', (await api('/api/update/status')).event?.at === evAt);
await dataIntact('坏包拒绝后');

// 4) 原地修包（同版本、sha 变）→ memo 不挡，立即装上
publish(goodV2);
await waitVersion(V2, V2);
check('原地修包后自动装上', (await frontendMarker()).includes('MARKER-V2'));
await dataIntact('第2轮更新后');

// 5) 坏包三连拒：冒烟崩溃 / 语法错误 / 代码版本不一致（同版本换 sha 逐个试）
const V3 = bump(V0, 3);
for (const [name, opts] of [['冒烟崩溃', { crash: true }], ['语法错误', { syntax: true }],
    ['代码版本不一致', { codeVersion: V2 }], ['界面文件不完整', { badHtml: true }]]) {
  const p = makePackage(V3, 'MARKER-V3', opts);
  publish(p);
  await waitFor(name + ' memo', async () => {
    const f = (await api('/api/update/status')).failed;
    return f?.version === V3 && f?.sha256 === p.manifest.sha256 ? f : null;
  });
  const h = await health();
  check('坏包拒绝：' + name, h.version === V2 && h.codeVersion === V2 &&
    (await frontendMarker()).includes('MARKER-V2'), 'version=' + h.version);
}
await dataIntact('坏包三连拒后');

// 6) 纯界面更新：不重启、版本前进、codeVersion 如实不变
const restartsBefore = restarts;
publish(makePackage(V3, 'MARKER-V3', { frontendOnly: true }));
await waitVersion(V3, V2);
check('纯界面热更新不需重启', restarts === restartsBefore && (await frontendMarker()).includes('MARKER-V3'),
  'restarts=' + restarts);
await dataIntact('纯界面更新后');

// 7) 多轮连续更新 V4→V5，数据始终在
const V4 = bump(V0, 4), V5 = bump(V0, 5);
publish(makePackage(V4, 'MARKER-V4'));
await waitVersion(V4, V4);
publish(makePackage(V5, 'MARKER-V5'));
await waitVersion(V5, V5);
check('多轮更新到 ' + V5, (await frontendMarker()).includes('MARKER-V5'));
await dataIntact('多轮更新后');

// 8) 回滚：回 V4、钉住 V5 不自动装回、二次回滚拒绝
const rb = await post('/api/update/rollback', {});
check('回滚接口成功', rb.ok && rb.version === V4, JSON.stringify(rb).slice(0, 140));
await waitVersion(V4, V4);
check('回滚后界面与代码都是旧版', (await frontendMarker()).includes('MARKER-V4'));
await sleep(900);
check('回滚钉版：自动轮不装回 ' + V5, (await health()).version === V4);
const rb2 = await post('/api/update/rollback', {});
check('二次回滚拒绝（备份已作废）', rb2.status === 400, JSON.stringify(rb2).slice(0, 120));
check('二次回滚后钉版不被改低', (await api('/api/update/status')).ignoreVersion === V5);
await dataIntact('回滚后');

// 9) 手动更新解除钉版，装回 V5
const manual = await post('/api/update/apply', { fromUrl: true });
check('手动更新装回 ' + V5, manual.ok && manual.version === V5, JSON.stringify(manual).slice(0, 140));
await waitVersion(V5, V5);
await dataIntact('手动装回后');

// 10) journal 中断恢复：伪造更新到 V6 中途崩溃（文件已半替换），重启应回滚并钉住 V6
const V6 = bump(V0, 6);
publish(makePackage(V6, 'MARKER-V6'));
stopping = true; srv.kill(); await sleep(500);
const backupDir = join(DATA, 'backup-journal-test');
mkdirSync(join(backupDir, 'frontend-dist'), { recursive: true });
mkdirSync(join(backupDir, 'sidecar'), { recursive: true });
copyFileSync(join(APP, 'frontend-dist/index.html'), join(backupDir, 'frontend-dist/index.html'));
copyFileSync(join(APP, 'sidecar/server.mjs'), join(backupDir, 'sidecar/server.mjs'));
const metaFiles = ['frontend-dist/index.html', 'sidecar/server.mjs'].map(rel => ({
  rel, existed: true, sha256: sha256(readFileSync(join(backupDir, rel))) }));
writeFileSync(join(APP, 'frontend-dist/index.html'), html('MARKER-HALF-BROKEN'));
writeFileSync(join(DATA, 'update-journal.json'), JSON.stringify(
  { version: V6, prevVersion: V5, backupDir, files: metaFiles.map(f => f.rel), meta: metaFiles, at: Date.now() }));
stopping = false; spawnSrv();
await waitVersion(V5, V5);
check('journal 中断恢复回滚半替换文件', (await frontendMarker()).includes('MARKER-V5') &&
  !existsSync(join(DATA, 'update-journal.json')));
await sleep(900);
check('中断版本已钉住、不自动重装', (await health()).version === V5 &&
  (await api('/api/update/status')).ignoreVersion === V6);
await dataIntact('journal 恢复后');
const manual6 = await post('/api/update/apply', { fromUrl: true });
check('手动更新可装中断版本 ' + V6, manual6.ok && manual6.version === V6);
await waitVersion(V6, V6);
await dataIntact('装上 ' + V6 + ' 后');

// 11) 并发去重：两个手动更新同时打，只有一个成功
const V7 = bump(V0, 7);
const pkg7 = makePackage(V7, 'MARKER-V7').pkg;
const [r1, r2] = await Promise.all([post('/api/update/apply', pkg7), post('/api/update/apply', pkg7)]);
const codes = [r1.status, r2.status].sort();
check('并发更新去重（一成一忙）', codes[0] === 200 && codes[1] === 409, 'codes=' + codes.join(','));
await waitVersion(V7, V7);
await dataIntact('并发更新后');

// 12) 直接包坏形态逐个拒绝
const downgrade = await post('/api/update/apply', makePackage(V6, 'MARKER-V6').pkg);
check('降级包拒绝', downgrade.status === 400 && /不降级/.test(downgrade.hint || ''), downgrade.hint);
const unknown = makePackage(bump(V0, 8), 'MARKER-V8').pkg;
unknown.files['evil.exe'] = { content: 'eA==', encoding: 'base64', sha256: sha256(Buffer.from('x')) };
const unknownR = await post('/api/update/apply', unknown);
check('未知文件拒绝', unknownR.status === 400, unknownR.hint);
const badSha = makePackage(bump(V0, 8), 'MARKER-V8').pkg;
badSha.files['frontend-dist/index.html'].sha256 = '0'.repeat(64);
const badShaR = await post('/api/update/apply', badSha);
check('逐文件 sha 不符拒绝', badShaR.status === 400, badShaR.hint);
const emptyR = await post('/api/update/apply', { version: bump(V0, 8), files: {} });
check('空包拒绝', emptyR.status === 400, emptyR.hint);
check('坏形态拒绝后版本不变', (await health()).version === V7);
await dataIntact('全部结束后');

// 13) 镜像全挂：检查更新如实报错、版本不动；恢复后 hasUpdate=false
for (const n of ['m1', 'm2', 'm3']) mirrors[n] = { manifestStatus: 500 };
const chkDown = await api('/api/update/check');
check('镜像全挂检查如实报错', !!chkDown.hint && chkDown.latest === null, chkDown.hint);
publish(makePackage(V7, 'MARKER-V7'));
const chkOk = await api('/api/update/check');
check('镜像恢复后检查正常且无更新', chkOk.latest === V7 && chkOk.hasUpdate === false,
  JSON.stringify({ latest: chkOk.latest, hasUpdate: chkOk.hasUpdate }));

// 14) 旧格式 manifest（逐文件 url+sha）仍可更新
const V8 = bump(V0, 8);
{
  const feBuf = Buffer.from(html('MARKER-V8'));
  const scBuf = Buffer.from(serverSrc.replace(/const VERSION = '[^']+'/, `const VERSION = '${V8}'`));
  mirrors.m1 = { manifest: { version: V8, notes: 'old-format', files: {
      'frontend-dist/index.html': { url: 'file-frontend.html', sha256: sha256(feBuf) },
      'sidecar/server.mjs': { url: 'file-server.mjs', sha256: sha256(scBuf) } } },
    rawFiles: { 'file-frontend.html': feBuf, 'file-server.mjs': scBuf } };
  mirrors.m2 = { manifest: makePackage(V7, 'MARKER-V7').manifest };
  mirrors.m3 = { manifestStatus: 500 };
}
await waitVersion(V8, V8);
check('旧格式 manifest 更新成功', (await frontendMarker()).includes('MARKER-V8'));
await dataIntact('旧格式更新后');

// 15) m1 manifest 缺 sha（坏镜像跳过）、m2 包内版本不一致（换下一路）、m3 好包
const V9 = bump(V0, 9);
{
  const innerMismatch = makePackage(V8, 'MARKER-V8'); // 包内版本 V8
  mirrors.m1 = { manifest: { version: V9, packageUrl: `package-${V9}.json` } }; // 缺 sha256
  mirrors.m2 = { manifest: { version: V9, packageUrl: `package-${V9}.json`, sha256: sha256(innerMismatch.buf) },
    packageBuf: innerMismatch.buf };
  publish(makePackage(V9, 'MARKER-V9'), ['m3']);
}
await waitVersion(V9, V9);
check('坏 manifest/包内版本不一致自动换镜像', (await frontendMarker()).includes('MARKER-V9'));
await dataIntact('换镜像更新后');

// 16) 备份轮转：多轮更新后备份目录不无限堆积
{
  const { readdirSync } = await import('node:fs');
  const backups = readdirSync(DATA).filter(n => n.startsWith('backup-'));
  check('备份轮转只留最近几份', backups.length <= 4, 'backups=' + backups.length + ' ' + backups.join(','));
}

stopping = true; if (srv) srv.kill();
mock.close();
console.log(`\nupdate-chain: ${pass} PASS / ${fail} FAIL  (restarts=${restarts}, manifestReq=${JSON.stringify(counts.manifest)}, packageReq=${JSON.stringify(counts.package)})`);
process.exit(fail ? 1 : 0);
