// 发布热更新：打包 frontend+sidecar 代码 -> update/package-<version>.json
// 写 update/manifest.json（version/packageUrl/sha256/notes），然后 git push 即可。
// 用法：node scripts/publish-update.mjs 0.3.1 "更新说明"
//       MEMCHAIN_GITHUB_REPO=用户名/memchain node scripts/publish-update.mjs 0.3.1 "说明"
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const version = process.argv[2];
const notes = process.argv[3] || '';
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('用法：node scripts/publish-update.mjs <版本号 如 0.3.1> [更新说明]');
  process.exit(1);
}
const FILES = ['frontend/index.html', 'sidecar/server.mjs'];
const files = {};
for (const rel of FILES) {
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
};
await writeFile(join(root, 'update', 'manifest.json'),
  JSON.stringify(manifest, null, 2) + '\n');
console.log(`已生成 update/${pkgName}（${pkgBuf.length} 字节）与 update/manifest.json，版本 ${version}`);
if (repo) console.log(`更新源：https://raw.githubusercontent.com/${repo}/main/update/manifest.json`);
console.log('\n下一步推送到 GitHub（在工程根目录执行）：');
console.log('  git add -A');
console.log(`  git commit -m "memchain ${version} ${notes}"`);
console.log('  git push');
console.log('推送后：调试通道软件 10 秒内自动更新，正式通道 30 分钟内自动更新。');
