// 0.7.17 前端打磨契约：光晕跟随鼠标（大模块不写死中间）、
// 交付卡引用全入口接线、自知无模型不劫持、巧路异常清单。
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : fail++; console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`); };
const app = read('app/src/App.tsx');
ok('大模块光晕量化跟随不写死50', app.includes('const step = big ? 25 : 20')
  && !app.includes('const gx = big ? 50'));
ok('rAF节流+reduced-motion关', app.includes('requestAnimationFrame(apply)')
  && app.includes("matchMedia('(prefers-reduced-motion: reduce)')"));
ok('引用事件监听进输入框', app.includes("addEventListener('memchain:mention-file'")
  && app.includes('@文件：${rel}'));
const del = read('app/src/components/Deliverables.tsx');
ok('无onMention卡发引用事件非死控件', del.includes("dispatchEvent(new CustomEvent('memchain:mention-file'"));
const routes = read('memchain-core/src/routes.rs');
const sendSeg = routes.slice(routes.indexOf('pub(crate) fn handle_chat_send'));
ok('自知前置于选模型校验', sendSeg.indexOf('pure_identity_ask(last_user)')
  < sendSeg.indexOf('还没选模型：到设置'));
ok('无模型自知明示未配置', routes.includes('还没配置/选中模型'));
const setter = read('crates/memchain-agent/src/setter.rs');
ok('题面异常清单确定性扫描', setter.includes('pub fn anomaly_checklist')
  && setter.includes('不许无异常支撑乱猜'));
const bb = read('crates/memchain-agent/src/blackboard.rs');
ok('bootstrap注入异常清单', bb.includes('anomaly_brief(&user_owned)'));
ok('穷举让位巧路探针', bb.includes('cheap_waiting') && bb.includes('is_brute_intent'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
