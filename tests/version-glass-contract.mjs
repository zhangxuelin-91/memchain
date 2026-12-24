// 0.3.80 契约：版本显示同步 + 磨砂玻璃不透明。
// Avery：更新重启版本仍 0.3.65 功能已变；搜索浮层透出下方按钮。
import { readFileSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (n, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}`); ok ? pass++ : fail++; };

const pkg = JSON.parse(read('package.json')).version;
const appPkg = JSON.parse(read('app/package.json')).version;
const tauri = JSON.parse(read('src-tauri/tauri.conf.json')).version;
const cargo = read('src-tauri/Cargo.toml').match(/^version = "([^"]+)"/m)[1];
const sidecar = read('sidecar/server.mjs').match(/const VERSION = '([^']+)'/)[1];
check('五处版本一致', [appPkg, tauri, cargo, sidecar].every((v) => v === pkg));
check('壳 Cargo 版本不再停旧版', cargo === pkg && cargo !== '0.3.65');

const routes = read('memchain-core/src/routes.rs');
check('core cur_version 代码高于 kv 时回写同步',
  routes.includes('cmp_ver(code_version, &v)') && routes.includes('kv_set(store, "app-version", code_version)'));
check('health 用同步后版本', routes.includes('let version = cur_version(store, &ctx.code_version);'));
const api = read('app/src/lib/api.ts');
check('前端 health 显示取 version/codeVersion 高者',
  api.includes('cmpV(h.codeVersion, h.version) > 0'));

const glass = read('app/src/styles/glass.css');
const pct = (name) => [...glass.matchAll(new RegExp(`--${name}:color-mix\\(in srgb,var\\(--panel\\) (\\d+)%`, 'g'))]
  .map((m) => Number(m[1]));
check('玻璃轻微液态半透(昼夜)', glass.includes('--glass:color-mix(in srgb,var(--panel) 76%')
  && glass.includes('--glass-strong:color-mix(in srgb,var(--panel) 90%'));
const search = read('app/src/styles/search-plugins.css');
const drop = search.match(/\.ts-drop\{[^}]*var\(--panel\) (\d+)%/)[1];
const bar = search.match(/\.ts-bar\{[^}]*var\(--panel\) (\d+)%/)[1];
check('搜索浮层/搜索条不透下方内容', Number(drop) >= 98 && Number(bar) >= 96);
check('磨砂质感保留 blur', glass.includes('backdrop-filter:blur(22px)')
  && search.includes('backdrop-filter:blur(22px)'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
