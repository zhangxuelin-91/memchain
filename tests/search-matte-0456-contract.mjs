// 0.4.56 搜索预览哑光黑真高斯+吸附光蓝色（Avery image-77420d35）
import { readFileSync } from 'node:fs';
const read=(p)=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
let pass=0,fail=0;const ok=(n,c)=>{c?pass++:fail++;console.log((c?'PASS ':'FAIL ')+n)};
const tsx=read('app/src/components/TopSearch.tsx');
const css=read('app/src/styles/glass.css');
ok('面板Portal到body脱离header backdrop root',tsx.includes('createPortal(')&&tsx.includes('ts-drop-portal')&&tsx.includes('document.body'));
ok('外点收起含Portal面板',tsx.includes('dropRef.current?.contains'));
ok('哑光黑半透低饱和真高斯',css.includes('html[data-theme="dark"] .ts-drop-portal')&&css.includes('rgba(22,22,22,.62)')&&css.includes('blur(36px) saturate(1.05)'));
ok('选中哑光灰面非蓝填充',css.includes('.ts-drop-portal .ts-chip.on')&&css.includes('rgba(255,255,255,.14)'));
ok('吸附光蓝色保留',css.includes('.ts-drop-portal .ts-hit.cur')&&css.includes('rgba(47,123,255,.24)')&&css.includes('.ts-chip:hover'));
ok('内层无嵌套backdrop',css.includes('.ts-drop-portal .ts-hit')&&css.includes('backdrop-filter:none!important'));
ok('版本为 semver',/^\d+\.\d+\.\d+$/.test(JSON.parse(read('app/package.json')).version));
console.log(`${pass}/${pass+fail}`);process.exit(fail?1:0);
