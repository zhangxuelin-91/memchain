// 0.4.29 Avery「没有更新呀没效果」：status 轮询兜底 reload + publish 合并 installer sha
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
const app = read('app/src/App.tsx');
const publish = read('crates/memchain-update/src/bin/publish-update.rs');
const manifest = JSON.parse(read('update/manifest.json'));
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : (fail++, console.log('FAIL', n)); };
ok('status轮询比current', app.includes('ev.current !== uiVer'));
ok('不在生成中才reload', app.includes('!useAppStore.getState().generatingId'));
ok('publish同版合并sha', publish.includes('同版 installer 合并 sha'));
ok('manifest installer有sha', /^[0-9a-f]{64}$/.test(manifest.installer?.sha256 ?? ''));
ok('版本0.4.29', read('app/package.json').includes('"version": "0.4.29"')
  && read('sidecar/server.mjs').includes("VERSION = '0.4.29'"));
console.log(`update-reload-0429 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
