// 0.4.19 契约：模糊矩形残留=外投影光晕，全删；光束纯白羽化；背景去斜纹
import {readFileSync} from 'node:fs';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
let pass=0,fail=0;
const check=(n,c)=>{if(c){pass++;console.log('ok',n)}else{fail++;console.log('FAIL',n)}};
const glass=read('app/src/styles/glass.css');
const sec=glass.slice(glass.lastIndexOf('0.4.19 模糊矩形残留深挖'),glass.indexOf('0.4.20 布局样式冲突收敛'));
check('0.4.19段在文件尾部',sec.length>800);
check('glass-shadow令牌近无影',sec.includes('--glass-shadow:0 1px 3px'));
check('全部浮动组件只留内高光无外影',sec.includes('header,.ctxbar,.composer .box')&&sec.includes('.rail-bar,.left-panel')&&!sec.includes('0 12px 34px')&&!sec.includes('0 18px 50px'));
check('暗色同口径无黑光晕',sec.includes('html[data-theme="dark"] header')&&!sec.includes('0 14px 38px'));
check('光束纯白羽化无墨楔',sec.includes('rgba(255,255,255,.98)')&&sec.includes('mask-image:radial-gradient')&&!sec.includes('var(--ink) 26%'));
check('背景去斜纹',!sec.includes('repeating-linear-gradient'));
console.log(`\n${pass}/${pass+fail} passed`);
process.exit(fail?1:0);
