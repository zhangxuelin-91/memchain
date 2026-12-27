// 修复E（2026-12-27 实机 0.6.0 建房失败 core 0xC0000135）契约：
// ① sidecar import 闭包 ⊆ tauri.conf 打包清单（漏打包模块 CI 先红）
// ② Windows 静态 CRT 配置在位（core/壳不依赖用户机 VC++ 运行时）
// ③ core 退出码人话诊断 + 自动重启熔断纯逻辑真跑
// ④ 壳运行时清单与打包清单一致、建房前探活接线
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const read = (p) => readFileSync(root + p, 'utf8');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : (fail++, console.log('FAIL', n)); };

// ① import 闭包：从 sidecar/server.mjs 递归相对 import
const seen = new Set();
const walk = (file) => {
  const abs = resolve(root, file);
  if (seen.has(abs)) return;
  seen.add(abs);
  const src = readFileSync(abs, 'utf8');
  for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g))
    walk(join(dirname(file), m[1]));
};
walk('sidecar/server.mjs');
const closure = [...seen].map((a) => a.slice(resolve(root).length + 1).split(String.fromCharCode(92)).join('/')); 
ok('sidecar闭包含9模块', closure.length === 9);
const conf = JSON.parse(read('src-tauri/tauri.conf.json'));
const resources = conf.bundle.resources;
for (const f of closure) {
  const key = '../' + f;
  ok('打包清单含 ' + f, resources[key] === f && existsSync(root + f));
}
ok('打包清单含 sidecar/package.json',
  resources['../sidecar/package.json'] === 'sidecar/package.json');
ok('打包清单含 core exe',
  resources['../target/release/memchain-core.exe'] === 'core/memchain-core.exe');
ok('打包清单含 node exe',
  resources['node/node.exe'] === 'node/node.exe');
ok('打包清单含 frontend-dist',
  resources['../frontend-dist/'] === 'frontend-dist');

// ② 静态 CRT：仓库根 .cargo/config.toml 对 MSVC 双目标开 crt-static，
// 且 workflow 有 dumpbin 依赖断言兜底（配置在位≠产物真静态）
const cargoCfg = read('.cargo/config.toml');
ok('crt-static x64 msvc',
  /\[target\.x86_64-pc-windows-msvc\][\s\S]*?\+crt-static/.test(cargoCfg));
const workflow = read('.github/workflows/build-windows.yml');
ok('CI dumpbin断言', workflow.includes('dumpbin') && workflow.includes('VCRUNTIME140'));
ok('CI 打包清单断言', workflow.includes('core-crash-fixE-contract'));

// ③ 抽 corecrash 纯函数段真跑
const sidecar = read('sidecar/server.mjs');
const seg = sidecar.split('// [corecrash:start]')[1].split('// [corecrash:end]')[0]
  .replace(/^[^\n]*\n/, ''); // 去掉标记行余下的注释文字
const { coreExitDiagnosis, coreBreakerCooldownMs, coreBrokenHint } =
  new Function(seg + '; return { coreExitDiagnosis, coreBreakerCooldownMs, coreBrokenHint };')();
const dll = coreExitDiagnosis(3221225781);
ok('0xC0000135判缺DLL确定性', dll.kind === 'dll_missing' && dll.deterministic);
ok('缺DLL人话点名运行时+出路',
  dll.hint.includes('VCRUNTIME140.dll') && dll.hint.includes('VC++')
  && dll.hint.includes('重装') && dll.hint.includes('自动重启补不回'));
ok('缺DLL立即熔断60s', coreBreakerCooldownMs(dll, 1) === 60000);
const entry = coreExitDiagnosis(3221225785);
ok('0xC0000139判运行时太旧', entry.kind === 'entrypoint_missing' && entry.deterministic);
const bad = coreExitDiagnosis(3221225595);
ok('0xC000007B判文件损坏', bad.kind === 'bad_image' && bad.deterministic);
const av = coreExitDiagnosis(3221225477);
ok('访问冲突非确定性可重启', av.kind === 'access_violation' && !av.deterministic
  && coreBreakerCooldownMs(av, 1) === 0);
const plain = coreExitDiagnosis(1);
ok('普通退出下次自动重启', plain.kind === 'exited' && plain.hint.includes('自动重启'));
ok('连续快速失败3次熔断30s',
  coreBreakerCooldownMs(plain, 2) === 0 && coreBreakerCooldownMs(plain, 3) === 30000);
ok('熔断人话明示次数', coreBrokenHint(plain, 3).includes('连续失败 3 次'));
ok('确定性熔断人话即诊断', coreBrokenHint(dll, 1) === dll.hint);
// 接线：熔断/主动杀不计/二进制变更解除/建房前探活
ok('熔断接线', sidecar.includes('ch.brokenUntil') && sidecar.includes('core_broken'));
ok('主动杀不计熔断', sidecar.includes('__mcIntentional'));
ok('二进制变更解除熔断', sidecar.includes('coreBinStamp'));
ok('建房前探活teamRoom', sidecar.includes("coreData('app.health', {},")
  && sidecar.includes("channel: 'teamRoom' }"));

// ④ 壳运行时清单与打包清单一致（sidecar 模块逐个在壳里点名）
const shell = read('src-tauri/src/main.rs');
for (const f of closure.filter((x) => x !== 'sidecar/server.mjs'))
  ok('壳清单含 ' + f, shell.includes('"' + f.split('/')[1] + '"'));
ok('壳清单含 core exe', shell.includes('"memchain-core.exe"'));
ok('壳缺文件人话重装', shell.includes('安装包缺') && shell.includes('覆盖安装'));
ok('看门狗单测对齐6轮', shell.includes('watchdog_should_restart(6, false)')
  && !shell.includes('watchdog_should_restart(3, false)'));

console.log(`core-crash-fixE: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
