// 0.4.75 紧急：0.4.74 房内 display:flex 覆盖 hidden，整页塌陷
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : fail++; console.log(`${c ? 'ok ' : 'FAIL '}${n}`); };
const panels = read('app/src/styles/panels.css');
const app = read('app/src/App.tsx');
const manifest = JSON.parse(read('update/manifest.json'));
ok('团队页常驻靠 hidden 隐藏', app.includes(
  '<div className="team-page-wrap" hidden={s.panel !== \'team\'}>'));
ok('hidden 必须赢过房内 flex', panels.includes(
  '.team-page-wrap[hidden]{display:none!important}'));
ok('hidden 守卫在房内 flex 之后', panels.indexOf('.team-page-wrap[hidden]')
  > panels.indexOf('.team-page-wrap:has(>.team-inroom)'));
ok('房内 flex 保留', panels.includes(
  '.team-page-wrap:has(>.team-inroom){overflow:hidden;'));
ok('deco 固定保留', panels.includes(
  '.team-deco{flex:none;align-self:stretch;display:flex;'));
ok('中间窗独立滚动保留', panels.includes(
  '.team-refactor-main{flex:1;min-width:0;min-height:0;overflow-y:auto;'));
ok('manifest 0.4.75', manifest.version === '0.4.75');
ok('installer 沿用 0.4.63', manifest.installer?.version === '0.4.63'
  && !!manifest.installer?.sha256
  && manifest.installer.url.includes('gh-proxy.com'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
