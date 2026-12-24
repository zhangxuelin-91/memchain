// 0.3.69 契约：左上角正式图标 + 字标锁定，与下方图标栏对齐。
import { existsSync, readFileSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (n, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}`); ok ? pass++ : fail++; };
const app = read('app/src/App.tsx');
const css = read('app/src/styles/layout.css');

check('正式图标资产存在', existsSync(`${ROOT}/app/src/assets/memchain-icon.png`));
check('顶栏导入并显示图标', app.includes("from './assets/memchain-icon.png'")
  && app.includes('className="logo-mark"'));
check('图标与字标同排', app.indexOf('logo-mark') < app.indexOf('logo-copy')
  && css.includes('.logo{display:flex;align-items:center;gap:10px'));
check('图标中心对齐64px图标栏', css.includes('padding:0 18px 0 15px')
  && css.includes('.logo-mark{width:34px;height:34px'));
check('去掉怪异无点i', app.includes('Mem<span className="gray">Chain</span>')
  && !app.includes('className="idot"'));
check('小屏图标收紧且副标隐藏', css.includes('.logo-mark{width:30px;height:30px')
  && css.includes('.logo .sub{display:none}'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
