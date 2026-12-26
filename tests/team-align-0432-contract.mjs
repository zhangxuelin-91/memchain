// 0.4.32 团队布局对齐:页头/公告与主列同左同宽,席位填满主列
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
const glass = read('app/src/styles/glass.css');
const panels = read('app/src/styles/panels.css');
const team = read('app/src/components/TeamPanel.tsx');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : (fail++, console.log('FAIL', n)); };
ok('房内根类', team.includes("`team-inroom${"));
ok('页头左移deco列', panels.includes('.team-inroom>.team-page-head,'));
ok('公告高特异性对齐', panels.includes('.team-page-wrap .team-inroom>.team-announce,'));
ok('左移80（0.4.83 deco 固定口径）', panels.includes('margin-left:80px!important'));
ok('席位去1240居中', !glass.includes('.team-page-head,.team-mod-seats,'));
ok('窄屏归零', panels.includes('.team-inroom>.team-invites{margin-left:0}'));
console.log(`team-align-0432 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
