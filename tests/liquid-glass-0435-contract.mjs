// 0.4.35 液态玻璃契约：噪点层全删、镜面光、黑夜降灰、语义框。
import { readFileSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  cond ? pass++ : fail++;
};
const css = read('app/src/styles/glass.css');
ok('无feTurbulence噪点层', !css.includes('feTurbulence'));
ok('无overlay噪点混合', !css.includes('overlay,normal'));
ok('顶部镜面光radial', (css.match(/radial-gradient\(120% 100% at 50% -30%/g) || []).length >= 8);
ok('无165deg斜光带', !css.includes('165deg'));
ok('黑夜降灰42/30', css.includes('var(--panel) 42%,transparent),\n      color-mix(in srgb,var(--panel) 30%,transparent)'));
ok('语义框内层半透玻璃', css.includes('.graph-composer input,.graph-composer select')
  && css.includes('color-mix(in srgb,#fff 7%,transparent)'));
ok('backdrop高斯保留', css.includes('blur(40px) saturate(1.7)'));
console.log(`${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
