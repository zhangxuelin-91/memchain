// 模拟 Avery 实机：旧 sidecar 残留占 17890 -> 探 health 拿 pid -> 自动结束 -> 新 sidecar 正常启动
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// 期望版本读根 package.json，升版不用再改测试（曾写死 0.3.17 假失败）
const EXPECTED_VERSION = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'),
).version;
const PORT = 17890;
const data = mkdtempSync(join(tmpdir(), 'mc-stale-'));
const start = (instance) => spawn(process.execPath, ['sidecar/server.mjs'], {
  env: { ...process.env, MEMCHAIN_PORT: String(PORT), MEMCHAIN_DATA_DIR: join(data, instance), MEMCHAIN_WORKSPACE: data, MEMCHAIN_INSTANCE: instance, MEMCHAIN_SUPERVISED: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const health = async () => { try { const r = await fetch(`http://127.0.0.1:${PORT}/api/health`); return await r.json(); } catch { return null; } };
const waitHealth = async (inst) => { for (let i = 0; i < 40; i++) { const h = await health(); if (h && h.instance === inst) return h; await new Promise(r => setTimeout(r, 250)); } return null; };
let pass = 0, fail = 0; const ok = (c, m) => { console.log((c ? 'PASS' : 'FAIL') + ' ' + m); c ? pass++ : fail++; };

// 1. 旧残留占端口
const oldProc = start('mc-old-stale');
const h1 = await waitHealth('mc-old-stale');
ok(!!h1 && h1.app === 'memchain' && h1.pid === oldProc.pid, `旧残留占端口 health pid=${h1?.pid}`);

// 2. 新 sidecar 直接起会 exit 4（复现故障）
const blocked = start('mc-new-shell');
const blockedCode = await new Promise(r => blocked.on('exit', r));
ok(blockedCode === 4, `新 sidecar 被残留挡住 exit=${blockedCode}`);

// 3. 壳自清理逻辑：health app=memchain 且 instance 不是本次 -> kill pid
const h2 = await health();
if (h2 && h2.app === 'memchain' && h2.instance !== 'mc-new-shell' && h2.pid !== process.pid) {
  process.kill(h2.pid, 'SIGTERM');
}
await new Promise(r => oldProc.on('exit', r));
ok((await health()) === null, '残留已清理端口释放');

// 4. 清理后新 sidecar 正常启动
const newProc = start('mc-new-shell');
const h3 = await waitHealth('mc-new-shell');
ok(!!h3 && h3.version === EXPECTED_VERSION, `新版启动就绪 version=${h3?.version} 期望=${EXPECTED_VERSION} pid=${h3?.pid}`);
newProc.kill('SIGTERM');
console.log(`\nstale-cleanup ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
