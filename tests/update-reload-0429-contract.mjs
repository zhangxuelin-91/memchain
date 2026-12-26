// 0.4.29 Avery「没有更新呀没效果」：status 轮询兜底 reload + publish 合并 installer sha
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
const app = read('app/src/App.tsx');
const publish = read('crates/memchain-update/src/bin/publish-update.rs');
const manifest = JSON.parse(read('update/manifest.json'));
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : (fail++, console.log('FAIL', n)); };
ok('status轮询走maybeHotReload', app.includes('maybeHotReload(ev.current)'));
ok('生成中/输入中/弹窗推迟reload不打断',
  app.includes('shouldDeferReload({')
  && app.includes('busyCount: useAppStore.getState().busyIds.length'));
ok('reload前不预写ui-version冒充已更新',
  !app.includes("sessionStorage.setItem('memchain-ui-version', ev.current)")
  && app.includes('markPendingReload'));
ok('publish同版合并sha', publish.includes('同版 installer 合并 sha'));
ok('manifest installer有sha', /^[0-9a-f]{64}$/.test(manifest.installer?.sha256 ?? ''));
ok('版本两处一致', read('sidecar/server.mjs').includes(
  "VERSION = '" + JSON.parse(read('app/package.json')).version + "'"));
console.log(`update-reload-0429 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
