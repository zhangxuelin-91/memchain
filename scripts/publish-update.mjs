// 发布热更新：打包 frontend-dist 全部文件 + sidecar/server.mjs
// -> update/package-<version>.json，写 update/manifest.json，然后 git push。
// 用法：node scripts/publish-update.mjs 0.3.1 "更新说明"
//       MEMCHAIN_GITHUB_REPO=用户名/memchain node scripts/publish-update.mjs 0.3.1 "说明"
// 大改需重装（壳/core 大改）：加 installer 字段，旧壳软件内弹窗
// 点「立即更新」下载安装包，不再静默热更新：
//       node scripts/publish-update.mjs 0.4.0 "大改说明" \
//         --installer-version 0.4.0 \
//         --installer-url https://github.com/<用户名>/memchain/releases/download/v0.4.0/MemChain-0.4.0-setup.exe \
//         --installer-notes "弹窗里显示的更新说明" \
//         --installer-sha256 <安装包 sha256，可选，给了就校验>
// 之后的小更新默认沿用旧 installer（旧壳用户还没重装时弹窗
// 不能消失）：本地上一份 manifest 与远端 manifest（回填过
// installer 时本地可能没有）都查，取版本高者、同版取远端；
// 确认不再需要时加 --no-installer 清掉。远端查不到且本地也
// 没有 installer 时默认中止（怕把远端回填的 installer 覆盖
// 没了），确属离线发布加 --offline。MEMCHAIN_MANIFEST_URL
// 可指定远端 manifest 地址（测试/镜像）。
// 前置：先构建 React 界面（cd app && npm run build，产物 frontend-dist/）。
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const version = process.argv[2];
const notes = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : '';
const die = (msg) => { console.error(msg); process.exit(1); };
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  die('用法：node scripts/publish-update.mjs <版本号 如 0.3.1> [更新说明] [--installer-version X --installer-url https://... [--installer-notes 说明] [--installer-sha256 hex] | --no-installer] [--offline]');
}
// 参数解析：重复 flag / 缺值 / 未知 flag 都当场报错，不静默取首个
const VALUE_FLAGS = ['--installer-version', '--installer-url', '--installer-notes', '--installer-sha256'];
const BOOL_FLAGS = ['--no-installer', '--offline'];
const flagValues = {};
for (let i = 3; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (i === 3 && notes) continue;
  if (BOOL_FLAGS.includes(arg)) {
    if (flagValues[arg]) die(`参数 ${arg} 重复`);
    flagValues[arg] = true;
  } else if (VALUE_FLAGS.includes(arg)) {
    if (flagValues[arg] !== undefined) die(`参数 ${arg} 重复`);
    const v = process.argv[i + 1];
    if (v === undefined || v.startsWith('--')) die(`参数 ${arg} 缺值`);
    flagValues[arg] = v;
    i++;
  } else {
    die(`未知参数：${arg}`);
  }
}
const flag = (name) => flagValues[name];
const cmpVer = (a, b) => {
  const pa = a.split('.').map(Number); const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
};
// installer 校验口径与 Rust manifest 解析一致（version semver、
// url https 或安全相对路径、sha256 给了必须 64 hex）；沿用旧
// installer 也走同一校验并只保留已知字段，写坏的旧字段在这里
// 拦下，不原样传播到用户端让整份 manifest 被拒。
function validateInstaller(raw, from) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    die(`${from} installer 不是对象，拒绝发布：先修好或加 --no-installer 明确清掉`);
  }
  const iv = raw.version; const url = raw.url; const sha = raw.sha256;
  if (typeof iv !== 'string' || !/^\d+\.\d+\.\d+$/.test(iv)) {
    die(`${from} installer.version 不合法（${JSON.stringify(iv)}），拒绝发布`);
  }
  if (typeof url !== 'string' || !url || /[\s\\]/.test(url) || url.startsWith('//')
      || (url.includes('://') && !/^https:\/\//i.test(url))
      || (!url.includes('://') && url.split(/[/?#]/)[0].includes(':'))) {
    die(`${from} installer.url 不合法（须 https 或相对路径）：${JSON.stringify(url)}`);
  }
  if (sha !== undefined && sha !== null && sha !== ''
      && (typeof sha !== 'string' || !/^[0-9a-f]{64}$/i.test(sha))) {
    die(`${from} installer.sha256 不合法（须 64 位 hex），拒绝发布`);
  }
  if (raw.notes !== undefined && typeof raw.notes !== 'string') {
    die(`${from} installer.notes 必须是字符串，拒绝发布`);
  }
  const out = { version: iv, url };
  if (raw.notes) out.notes = raw.notes;
  if (sha) out.sha256 = sha.toLowerCase();
  return out;
}
// 本地上一份 manifest（可能缺 installer：远端回填过而本地没同步）
let prevLocal = null;
try {
  prevLocal = JSON.parse(await readFile(join(root, 'update', 'manifest.json'), 'utf8'));
} catch { /* 无旧 manifest */ }
// 远端 manifest：默认仓库与 core 更新源一致；查不到不立刻失败，
// 由下面按「本地有没有 installer 兜底」决定是否中止。
const repo = process.env.MEMCHAIN_GITHUB_REPO || 'zhangxuelin-91/memchain';
const remoteUrl = process.env.MEMCHAIN_MANIFEST_URL
  || `https://raw.githubusercontent.com/${repo}/main/update/manifest.json`;
let prevRemote = null; let remoteError = '';
if (!flag('--offline')) {
  try {
    const sepChar = remoteUrl.includes('?') ? '&' : '?';
    const r = await fetch(`${remoteUrl}${sepChar}t=${Date.now()}`,
      { signal: AbortSignal.timeout(8000), headers: { 'cache-control': 'no-cache' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    prevRemote = await r.json();
  } catch (e) {
    remoteError = e.message || String(e);
  }
}
// 版本必须比本地/远端都新：同版重发用户端不会更新、降版会
// 让择新逻辑混乱，都在这里拦下（重发同版修包请升一位）。
for (const [prev, from] of [[prevLocal, '本地'], [prevRemote, '远端']]) {
  if (prev && typeof prev.version === 'string' && /^\d+\.\d+\.\d+$/.test(prev.version)
      && cmpVer(version, prev.version) <= 0) {
    die(`新版本 ${version} 不高于${from} manifest 的 ${prev.version}：升一位版本号再发布`);
  }
}
let installer = null;
const hasInstallerFlags = VALUE_FLAGS.some(f => flag(f) !== undefined);
if (flag('--no-installer') && hasInstallerFlags) {
  die('--no-installer 与 --installer-* 不能同时给');
}
if (flag('--no-installer')) {
  installer = null;
  console.log('已明确清掉 installer（--no-installer）：本次为纯热更新');
} else if (hasInstallerFlags) {
  installer = validateInstaller({
    version: flag('--installer-version') || '',
    url: flag('--installer-url') || '',
    notes: flag('--installer-notes'),
    sha256: flag('--installer-sha256') || '',
  }, '参数');
  if (!/^https:\/\/\S+$/.test(installer.url)) {
    die('--installer-url 必须是 https 地址（安装包直链）');
  }
  if (cmpVer(installer.version, version) < 0) {
    die(`--installer-version ${installer.version} 低于热更新版本 ${version}：大改安装包版本应 >= 本次版本，否则旧壳判定不到重装`);
  }
} else {
  // 沿用旧 installer：本地与远端都查，取版本高者、同版取远端
  // （远端回填的 url/sha 更新）；小更新不覆盖它。
  const candidates = [];
  if (prevLocal?.installer) candidates.push([validateInstaller(prevLocal.installer, '本地旧 manifest'), '本地']);
  if (prevRemote?.installer) candidates.push([validateInstaller(prevRemote.installer, '远端 manifest'), '远端']);
  if (candidates.length) {
    candidates.sort((a, b) => cmpVer(a[0].version, b[0].version)
      || (a[1] === '远端' ? 1 : -1));
    const [picked, from] = candidates[candidates.length - 1];
    installer = picked;
    console.log(`沿用${from}大改 installer ${installer.version}（旧壳仍弹窗重装；不再需要加 --no-installer）`);
    if (remoteError) console.log(`提醒：远端 manifest 没查到（${remoteError}），已按本地 installer 沿用`);
  } else if (remoteError && !flag('--offline')) {
    die(`远端 manifest 查不到（${remoteError}）且本地没有 installer：怕把远端回填的 installer 覆盖没了，已中止。联网重试，或确认无大改后加 --no-installer / --offline`);
  }
}
const distRoot = join(root, 'frontend-dist');
if (!existsSync(join(distRoot, 'index.html'))) {
  console.error('frontend-dist/index.html 缺失：先构建 React 界面（cd app && npm run build）再发布热更新');
  process.exit(1);
}
async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...await walk(full));
    else if (e.isFile()) out.push(full);
  }
  return out;
}
const distFiles = (await walk(distRoot)).sort();
if (!distFiles.some(f => relative(distRoot, f).split(sep).join('/').startsWith('assets/'))) {
  console.error('frontend-dist/assets 为空，构建产物不完整：重新 cd app && npm run build');
  process.exit(1);
}
const rels = [
  ...distFiles.map(f => 'frontend-dist/' + relative(distRoot, f).split(sep).join('/')),
  'sidecar/server.mjs',
];
const files = {};
for (const rel of rels) {
  const buf = await readFile(join(root, rel));
  files[rel] = {
    content: buf.toString('base64'),
    encoding: 'base64',
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}
const pkg = { version, files };
const pkgName = `package-${version}.json`;
await mkdir(join(root, 'update'), { recursive: true });
const pkgBuf = Buffer.from(JSON.stringify(pkg));
await writeFile(join(root, 'update', pkgName), pkgBuf);
const manifest = {
  version,
  // 相对路径：sidecar 按 manifest 地址解析，GitHub raw 下即同目录文件
  packageUrl: pkgName,
  sha256: createHash('sha256').update(pkgBuf).digest('hex'),
  notes,
  // 大改需重装才有此字段；无字段=小更新静默热更新（旧清单兼容）
  ...(installer ? { installer } : {}),
};
await writeFile(join(root, 'update', 'manifest.json'),
  JSON.stringify(manifest, null, 2) + '\n');
console.log(`已生成 update/${pkgName}（${pkgBuf.length} 字节，${rels.length} 个文件：frontend-dist ${distFiles.length} + sidecar）与 update/manifest.json，版本 ${version}`);
console.log(`更新源：${remoteUrl}`);
console.log('\n下一步推送到 GitHub（在工程根目录执行）：');
console.log('  git add -A');
console.log(`  git commit -m "memchain ${version} ${notes}"`);
console.log('  git push');
console.log('推送后：调试通道软件 10 秒内自动更新，正式通道 30 分钟内自动更新。');
if (installer) {
  console.log(`大改重装：壳低于 ${installer.version} 的软件会弹窗，点「立即更新」下载 ${installer.url} 并启动安装，不再静默热更新。`);
}
