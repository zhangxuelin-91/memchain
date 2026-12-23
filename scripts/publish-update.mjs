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
// 之后的小更新默认沿用上一份 manifest 的 installer（旧壳用户
// 还没重装时弹窗不能消失）；确认不再需要时加 --no-installer 清掉。
// 前置：先构建 React 界面（cd app && npm run build，产物 frontend-dist/）。
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const version = process.argv[2];
const notes = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : '';
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('用法：node scripts/publish-update.mjs <版本号 如 0.3.1> [更新说明] [--installer-version X --installer-url https://... [--installer-notes 说明] [--installer-sha256 hex] | --no-installer]');
  process.exit(1);
}
// 大改 installer 参数（见文件头）；校验口径与 Rust manifest 解析一致，
// 写坏在这里就拦下，不发到用户端才整份 manifest 被拒。
const flag = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const cmpVer = (a, b) => {
  const pa = a.split('.').map(Number); const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
};
let installer = null;
if (process.argv.includes('--no-installer')) {
  installer = null;
} else if (flag('--installer-version') || flag('--installer-url')) {
  const iv = flag('--installer-version') || '';
  const url = flag('--installer-url') || '';
  const sha = flag('--installer-sha256') || '';
  if (!/^\d+\.\d+\.\d+$/.test(iv)) {
    console.error('--installer-version 必须是 x.y.z 版本号'); process.exit(1);
  }
  if (!/^https:\/\/\S+$/.test(url)) {
    console.error('--installer-url 必须是 https 地址（安装包直链）'); process.exit(1);
  }
  if (sha && !/^[0-9a-f]{64}$/i.test(sha)) {
    console.error('--installer-sha256 必须是 64 位 hex'); process.exit(1);
  }
  if (cmpVer(iv, version) < 0) {
    console.error(`--installer-version ${iv} 低于热更新版本 ${version}：大改安装包版本应 >= 本次版本，否则旧壳判定不到重装`);
    process.exit(1);
  }
  installer = { version: iv, url };
  const inotes = flag('--installer-notes');
  if (inotes) installer.notes = inotes;
  if (sha) installer.sha256 = sha.toLowerCase();
} else {
  // 沿用上一份 manifest 的 installer（旧壳没重装完，弹窗不能消失）
  try {
    const prev = JSON.parse(await readFile(join(root, 'update', 'manifest.json'), 'utf8'));
    if (prev.installer && prev.installer.version && prev.installer.url) {
      installer = prev.installer;
      console.log(`沿用上一版大改 installer ${installer.version}（旧壳仍弹窗重装；不再需要加 --no-installer）`);
    }
  } catch { /* 无旧 manifest：纯热更新 */ }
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
const repo = process.env.MEMCHAIN_GITHUB_REPO;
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
if (repo) console.log(`更新源：https://raw.githubusercontent.com/${repo}/main/update/manifest.json`);
console.log('\n下一步推送到 GitHub（在工程根目录执行）：');
console.log('  git add -A');
console.log(`  git commit -m "memchain ${version} ${notes}"`);
console.log('  git push');
console.log('推送后：调试通道软件 10 秒内自动更新，正式通道 30 分钟内自动更新。');
if (installer) {
  console.log(`大改重装：壳低于 ${installer.version} 的软件会弹窗，点「立即更新」下载 ${installer.url} 并启动安装，不再静默热更新。`);
}
