// 0.4.74 团队左 deco 固定 + 中间窗独立滚动（Avery 10:48）
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : fail++; console.log(`${c ? 'ok ' : 'FAIL '}${n}`); };
const panels = read('app/src/styles/panels.css');
const glass = read('app/src/styles/glass.css');
const cons = read('app/src/styles/console.css');
const manifest = JSON.parse(read('update/manifest.json'));
ok('房内整页不整页滚动', panels.includes(
  '.team-page-wrap:has(>.team-inroom){overflow:hidden'));
ok('房内 flex 列撑满', panels.includes(
  '.team-inroom{display:flex;flex-direction:column;flex:1;min-height:0}'));
ok('页头公告邀请固定不滚', panels.includes(
  '.team-inroom>.team-invites{flex:none}'));
ok('layout 撑满剩余高', panels.includes(
  '.team-refactor-layout{display:flex;gap:16px;align-items:stretch;')
  && panels.includes('flex:1;min-height:0} /* 0.4.74'));
ok('中间主列独立滚动', panels.includes(
  '.team-refactor-main{flex:1;min-width:0;min-height:0;overflow-y:auto;'));
ok('中间滚动不串到外层', panels.includes('overscroll-behavior:contain'));
ok('deco 固定撑满非 sticky', panels.includes(
  '.team-deco{flex:none;align-self:stretch;display:flex;')
  && !panels.includes('.team-deco{position:sticky'));
ok('deco 矮窗栏内自滚藏条', panels.includes(
  'overflow-y:auto;scrollbar-width:none;overscroll-behavior:contain;'));
ok('deco 按钮不被压扁', panels.includes('.team-deco button{flex:none;'));
ok('窄屏 deco 横排固定顶部', panels.includes(
  '.team-deco{flex:none;flex-direction:row;width:100%;')
  && panels.includes('overflow-x:auto;overflow-y:hidden}'));
ok('大厅仍整页滚', panels.includes(
  '.team-page-wrap{flex:1;min-width:0;min-height:0;overflow-y:auto;'));
ok('插件页头 sticky 口径一致', glass.includes(
  '.plug-head,.team-page-head{position:sticky;top:0'));
ok('控制台固定全屏口径一致', cons.includes(
  '#graphWrap{display:none;flex:1;position:fixed;overflow:hidden'));
ok('manifest 0.4.74', manifest.version === '0.4.74');
ok('installer 沿用 0.4.63', manifest.installer?.version === '0.4.63'
  && !!manifest.installer?.sha256
  && manifest.installer.url.includes('gh-proxy.com'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
