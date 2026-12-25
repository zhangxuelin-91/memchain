import {readFileSync} from 'node:fs';
const read=(p)=>readFileSync(p,'utf8');
let pass=0,fail=0;const check=(n,c)=>{c?pass++:fail++;console.log((c?'PASS ':'FAIL ')+n)};
const glass=read('app/src/styles/glass.css'),comp=read('app/src/styles/composer.css'),
  gaps=read('app/src/styles/gaps.css'),tsx=read('app/src/components/Composer.tsx'),
  con=read('app/src/components/ChainConsole.tsx');
// 输入框无内边框：textarea 豁免磨砂 chip 边框/底色/光圈
check('输入textarea无边框无底',glass.includes('.composer textarea{border:0!important;background:transparent!important'));
check('输入textarea聚焦无光圈',glass.includes('.composer textarea:focus,.composer textarea:focus-visible'));
check('豁免在磨砂配方之后',glass.indexOf('.composer textarea{border:0')>glass.indexOf('input,select,textarea,.goalbar'));
// 输入高度 +20%：min 24->29，max 120->144（CSS 与自适应 JS 同步）
check('输入最小高29',gaps.includes('.composer textarea{field-sizing:content;min-height:29px}'));
check('输入最大高144',comp.includes('max-height:144px')&&tsx.includes('Math.min(el.scrollHeight, 144)'));
// 控制台 Ctrl+滚轮缩放不滚动：window 捕获、控制台全域、阻止默认与冒泡
check('滚轮捕获挂window',con.includes("window.addEventListener('wheel', onWheel, { passive: false, capture: true })"));
check('Ctrl滚轮控制台全域缩放',con.includes("t.closest?.('#graphWrap')")&&con.includes('e.ctrlKey || e.metaKey'));
check('Ctrl滚轮阻止滚动与页面缩放',con.includes('e.preventDefault();\n        e.stopPropagation();'));
check('文本框内Ctrl滚轮不劫持',con.includes("t.closest('input,textarea,select"));
check('普通滚轮仅画布平移',con.includes("t.closest('#graphCanvas') && !t.closest('#graphTools')"));
const vers=['package.json','app/package.json','src-tauri/tauri.conf.json'].map(p=>JSON.parse(read(p)).version);
check('版本号五处统一',vers.every(v=>v===vers[0])&&read('src-tauri/Cargo.toml').includes('version = "'+vers[0]+'"')&&read('sidecar/server.mjs').includes("const VERSION = '"+vers[0]+"'"));
console.log(`${pass}/${pass+fail}`);process.exit(fail?1:0);
