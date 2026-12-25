// core 攒批安装包契约：workflow 出 Release/改名/sha、
// 竞速逐路验 sha、publish 五处版本、core 依赖与资源落点
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0; let fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; } else { fail += 1; console.error('FAIL', name); }
};
const wf = read('.github/workflows/build-windows.yml');
const exec = read('crates/memchain-update/src/exec.rs');
const publish = read('crates/memchain-update/src/bin/publish-update.rs');
const tauri = read('src-tauri/tauri.conf.json');
const coreCargo = read('memchain-core/Cargo.toml');
const manifest = JSON.parse(read('update/manifest.json'));

// workflow：版本校验、core 落点、改名、sha、Release
ok('workflow五处版本校验', ['src-tauri/Cargo.toml', 'app/package.json',
  '"package.json"', 'sidecar/server.mjs', 'tauri.conf.json']
  .every((s) => wf.includes(s)) && wf.includes('五处版本'));
ok('workflow tag与版本一致', wf.includes('refs/tags/') && wf.includes('tag $tag'));
ok('workflow core构建与落点核查', wf.includes('cargo build --release --manifest-path memchain-core/Cargo.toml')
  && wf.includes('target/release/memchain-core.exe'));
ok('workflow资产改名', wf.includes('MemChain_$env:MEMCHAIN_VERSION`_x64-setup.exe'));
ok('workflow算sha256', wf.includes('Get-FileHash') && wf.includes('.sha256'));
ok('workflow建Release传资产', wf.includes('gh release create')
  && wf.includes('gh release upload') && wf.includes('--clobber')
  && wf.includes('contents: write'));

// 竞速逐路验 sha：坏镜像不等死、两路都坏才失败
ok('竞速逐路验sha', exec.includes('竞速逐路验 sha')
  && exec.includes('download_installer_race_bad_mirror_falls_through_to_direct'));
ok('无sha不走镜像不静默', exec.includes('无 sha 不走第三方镜像')
  && exec.includes('无 sha256 不静默执行'));
ok('NSIS静默参数', exec.includes('["/S", "/UPDATE", "/R"]'));

// publish 五处版本含根 package.json
ok('publish五处版本', publish.includes('("package.json"')
  && publish.includes('统一五处版本')
  && publish.includes('version_mismatch_in_any_of_five_places_is_rejected'));

// core 依赖与安装包资源落点对齐
ok('core依赖知识记忆存储更新', ['memchain-knowledge', 'memchain-memory',
  'memchain-storage', 'memchain-update']
  .every((s) => coreCargo.includes(s)));
ok('tauri资源含core与sidecar', tauri.includes('../target/release/memchain-core.exe')
  && tauri.includes('core/memchain-core.exe')
  && tauri.includes('../sidecar/server.mjs')
  && tauri.includes('node/node.exe'));

// manifest installer 现状：镜像 url + sha 齐（回填口径）
ok('manifest installer镜像带sha', typeof manifest.installer?.url === 'string'
  && manifest.installer.url.startsWith('https://gh-proxy.com/https://github.com/')
  && /^[0-9a-f]{64}$/.test(manifest.installer.sha256 || '')
  && /MemChain_[\d.]+_x64-setup\.exe$/.test(manifest.installer.url));

console.log(`update-installer-batch contract: ${pass}/${pass + fail}`);
if (fail) process.exit(1);
