// 0.6.7 热更新保会话：reload 后回到原对话，不退第一条
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
const store = read('app/src/store/useAppStore.ts');
const app = read('app/src/App.tsx');
const hot = read('app/src/lib/hotUpdate.ts');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : (fail++, console.log('FAIL', n)); };
ok('activeId持久化键', store.includes("active: 'memchain-active-session'"));
ok('启动恢复activeId', store.includes('activeId: lsGet(LS.active)'));
ok('变更订阅落盘', store.includes('useAppStore.subscribe')
  && store.includes('lsSet(LS.active, s.activeId)'));
ok('reloadOnline校验还在列表', store.includes('merged.find((s) => s.id === curActive)'));
ok('reload前快照函数', hot.includes('snapshotActiveSession')
  && hot.includes("localStorage.setItem('memchain-active-session', id)"));
ok('三条reload路径都快照',
  (app.match(/snapshotActiveSession\(useAppStore\.getState\(\)\.activeId\)/g) || []).length >= 3);
console.log(`hot-update-keep-session-067 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
