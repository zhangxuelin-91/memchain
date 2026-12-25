import {readFileSync} from 'fs';
const g=readFileSync('app/src/styles/glass.css','utf8');
let pass=0,fail=0;const ok=(n,c)=>c?pass++:(fail++,console.log('FAIL',n));
ok('inner panel transparent',g.includes('.multi-panel{background:transparent!important'));
ok('inner panel no backdrop',g.includes('backdrop-filter:none!important}\n.multi-modal'));
ok('multi-panel not in glass lists',(g.match(/\.multi-panel/g)||[]).length===1);
ok('agent card glass light',g.includes('.task-item,.multi-node,.multi-agent,.msg .body'));
ok('agent card glass dark',g.includes('dark"] .multi-agent'));
console.log(`${pass} passed, ${fail} failed`);process.exit(fail?1:0);
