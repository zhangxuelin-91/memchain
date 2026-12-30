import assert from 'node:assert';
import { commandClass, classGrounds } from '../sidecar/super-board.mjs';
let n=0; const ok=(c,m)=>{assert(c,m);n++;};
// http 毒页/localhost/GET 不接地，公网 POST 接地
ok(!classGrounds(commandClass('http_request','{"url":"https://x/"}')),'GET static');
ok(!classGrounds(commandClass('http_request','{"url":"http://127.0.0.1:8899/","method":"POST"}')),'localhost');
ok(classGrounds(commandClass('http_request','{"url":"https://ctf.example/submit","method":"POST"}')),'public POST');
// pytest 隐式自写不接地
ok(commandClass('run_command','pytest -q',new Set(['test_guess.py']))==='self','pytest implicit');
ok(commandClass('run_command','npm test',new Set(['package.json']))==='self','npm implicit');
ok(classGrounds(commandClass('run_command','pytest -q')),'pytest clean');
// basename 碰撞不接地，全路径受信接地
ok(!classGrounds(commandClass('run_command','python checker.py x',new Set(),new Set(['attachments/checker.py']))),'basename collision');
ok(classGrounds(commandClass('run_command','python attachments/checker.py x',new Set(),new Set(['attachments/checker.py']))),'full path trusted');
console.log(`poison-flag-0720 ${n}/${n} PASS`);
