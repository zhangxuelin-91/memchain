// 0.3.68 契约：中间对话窗口不固定，弹性占满可用空间（Avery 2026-12-24）。
import { readFileSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (n, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}`); ok ? pass++ : fail++; };
const chat = read('app/src/styles/chat.css');
const composer = read('app/src/styles/composer.css');
const gaps = read('app/src/styles/gaps.css');
const plug = read('app/src/styles/search-plugins.css');
const all = chat + composer + gaps + plug;

check('对话列全宽无780上限', chat.includes('.thread{width:100%;max-width:none') && !all.includes('780px'));
check('输入框全宽', composer.includes('.composer .box{width:100%;max-width:none'));
check('目标/斜杠/审批全宽', composer.includes('.goalbar{width:100%;max-width:none')
  && composer.includes('.slash{width:100%;max-width:none')
  && composer.includes('#approvalBar{') && composer.includes('width:100%;max-width:none'));
check('气泡按比例不卡640', chat.includes('max-width:86%') && chat.includes('max-width:94%')
  && !chat.includes('min(78%,640px)'));
check('交付条全宽对齐边距', gaps.includes('.deliver-strip{width:100%;max-width:none')
  && gaps.includes('clamp(14px,2.2vw,28px)'));
check('边距随窗口弹性', chat.includes('padding:20px clamp(14px,2.2vw,28px) 10px')
  && composer.includes('.composer{padding:6px clamp(14px,2.2vw,28px) 10px;margin-top:auto}'));
check('插件页全宽', plug.includes('.plug-page-inner{width:100%;max-width:none'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
