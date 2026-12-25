// 0.4.6：搜索框去大黑边/液态磨砂高斯模糊/deco本体动态模糊（Avery）
import { readFileSync } from 'node:fs';
const read=(p)=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
let pass=0,fail=0;const ok=(n,c)=>{c?pass++:fail++;console.log((c?'PASS ':'FAIL ')+n)};
const css=read('app/src/styles/glass.css');
const tail=css.slice(css.indexOf('0.4.2 搜索框'));
ok('搜索内框无边框无底无光圈',tail.includes('.top-search .ts-input{border:0!important;background:transparent!important'));
ok('搜索内框聚焦无黑圈',tail.includes('.top-search .ts-input:focus'));
ok('搜索条本身液态磨砂高斯',tail.includes('.top-search .ts-bar{border:1px solid var(--glass-line)!important')&&tail.includes('backdrop-filter:blur(36px) saturate(2)'));
ok('搜索下拉高斯强模糊',tail.includes('.top-search .ts-drop{')&&tail.includes('blur(40px)'));
ok('范围chip/id框无黑边',tail.includes('.top-search .ts-id{border:1px solid var(--glass-line)!important')&&tail.includes('.top-search .ts-chip{border:1px solid var(--glass-line)!important}'));
ok('deco本体动态模糊',tail.includes('@keyframes deco-sheen')&&tail.includes('.rail-bar:hover,.left-panel:hover')&&tail.includes('blur(44px)'));
ok('deco无旁垫层',tail.includes('animation:deco-sheen')&&!tail.includes('.rail-bar::before'));
ok('版本为 semver',/^\d+\.\d+\.\d+$/.test(JSON.parse(read('app/package.json')).version));
console.log(`${pass}/${pass+fail}`);process.exit(fail?1:0);
