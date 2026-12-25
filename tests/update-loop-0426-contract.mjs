// 0.4.26 更新死循环契约：四处版本与 manifest 一致
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
const manifest = JSON.parse(read('update/manifest.json'));
const v = manifest.version;
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : (fail++, console.log('FAIL', name)); };
ok('manifest installer 可沿用旧版但须自洽（热更新口径）',
  /^\d+\.\d+\.\d+$/.test(manifest.installer?.version || '')
  && manifest.installer.url?.includes('v' + manifest.installer.version)
  && /^[0-9a-f]{64}$/.test(manifest.installer.sha256 || ''));
ok('src-tauri Cargo', read('src-tauri/Cargo.toml').includes(`version = "${v}"`));
ok('tauri.conf', read('src-tauri/tauri.conf.json').includes(`"version": "${v}"`));
ok('app package', read('app/package.json').includes(`"version": "${v}"`));
ok('sidecar VERSION', read('sidecar/server.mjs').includes(`const VERSION = '${v}';`));
ok('publish 校验四处', read('crates/memchain-update/src/bin/publish-update.rs').includes('漏升会导致更新死循环'));
console.log(`update-loop-0426 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
