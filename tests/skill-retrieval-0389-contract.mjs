// 0.3.97 契约：Skill 全盘检索真能找到（Avery：目录检测不到好好检索）
// + 推理等级右侧完整显示不被模型名覆盖
import { readFileSync } from 'node:fs';
let pass = 0, fail = 0;
const check = (name, ok) => { ok ? pass++ : fail++; console.log(`${ok ? '✓' : '✗'} ${name}`); };
const read = (p) => readFileSync(p, 'utf8');
const disc = read('crates/memchain-skills/src/discover.rs');
const lib = read('crates/memchain-skills/src/lib.rs');
check('优先队列 best-first 不被大目录树饿死', disc.includes('BinaryHeap') && disc.includes('HINT_DIRS'));
check('Windows 扫各盘符根', disc.includes("cfg(windows)") && disc.includes("全盘检索（{letter}: 盘）"));
check('AppData 定向放行 agent 目录', disc.includes('APPDATA_AGENT_DIRS'));
check('skill.md 大小写不敏感', disc.includes('eq_ignore_ascii_case("skill.md")'));
check('跟随 junction/符号链接防环', disc.includes('canonicalize') && lib.includes('entry.path().is_dir()'));
check('已知目录深扫分组/插件', disc.includes('scan_skill_dir_deep') && lib.includes('scan_skill_dir_deep(&dir, &source, 4)'));
check('扫描预算目录+时间封顶', disc.includes('MAX_DIRS_TOTAL') && disc.includes('SCAN_TIME_BUDGET'));
check('界面超时放宽130s', read('app/src/lib/api.ts').includes("'/api/skills/detect', { timeoutMs: 130_000 }"));
check('sidecar long通道120s不堵聊天', read('sidecar/server.mjs').includes("{ timeout: 120000, channel: 'long' }"));
check('core home 环境兜底', read('memchain-core/src/main.rs').includes('USERPROFILE'));
check('界面显示扫描证明', read('app/src/components/PluginsPanel.tsx').includes("x.source.includes('全盘检索')"));
const composer = read('app/src/components/Composer.tsx');
const css = read('app/src/styles/composer.css');
check('推理等级独立右侧段', composer.includes('model-btn-effort') && composer.includes('model-btn-name'));
check('等级不缩模型名省略', css.includes('.model-btn-effort{flex:none') && css.includes('.model-btn-name{min-width:0;overflow:hidden;text-overflow:ellipsis'));
const vers = ['package.json','app/package.json','src-tauri/tauri.conf.json']
  .map((f) => JSON.parse(read(f)).version);
check('版本号五处统一', vers.every(v=>v===vers[0]) &&
  read('src-tauri/Cargo.toml').includes('version = "'+vers[0]+'"') &&
  read('sidecar/server.mjs').includes("const VERSION = '"+vers[0]+"'"));
check('模型下拉分组+推理滑杆0459', composer.includes('mp-sec') && composer.includes('effort-slider') && css.includes('.effort-fill'));
check('模型下拉选中对勾右侧', composer.includes('mp-check') && css.includes('.mp-opt.sel'));
console.log(`\n${pass}/${pass + fail} 通过`);
process.exit(fail ? 1 : 0);
