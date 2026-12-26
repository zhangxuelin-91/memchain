// 0.4.71 队长分配模型中转 + 房间左 deco 分类契约。
// 运行：node tests/model-relay-deco-0471-contract.mjs
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : fail++; console.log(`${c ? 'ok ' : 'FAIL '}${n}`); };
const sidecar = read('sidecar/server.mjs');
const team = read('app/src/components/TeamPanel.tsx');
const api = read('app/src/lib/api.ts');
const app = read('app/src/App.tsx');
const css = read('app/src/styles/panels.css');

ok('中转段存在', sidecar.includes('[model-relay:start]'));
ok('LAN 放行中转五口', ['model-relay-offer', 'model-relay-accept',
  'model-relay-decline', 'model-relay-revoke-notice', 'model-relay-chat']
  .every((x) => sidecar.includes(`path === '/api/team/${x}'`)));
ok('令牌哈希存队长侧', sidecar.includes('tokenHash: relayHash(token)'));
ok('中转关队长记忆注入', sidecar.includes('useMemory: false'));
ok('撤销立即失效', sidecar.includes("grant.status = 'revoked'"));
ok('队长离线明示', sidecar.includes('队长离线或不在同一 WiFi'));
ok('限流+并发上限', sidecar.includes("'relay-chat', 30")
  && sidecar.includes('running >= 2'));
ok('chat slot 中转拦截', sidecar.includes("startsWith('team-relay / ')"));
ok('api 中转接口', api.includes('teamModelRelayGrantSend')
  && api.includes('TEAM_RELAY_SLOT_PREFIX'));
ok('顶部青色确认卡接受拒绝', team.includes('队长分配模型确认')
  && team.includes('接受并使用') && team.includes('kind-model'));
ok('接受注入模型列表来源队长分配', team.includes("provider: '队长分配'"));
ok('撤销切回自己模型', team.includes('队长分配的模型已失效'));
ok('分配面板队长自有模型', team.includes('分配你的模型给他用（中转）'));
ok('协作信息用量可见', team.includes('队长分配 {grant.model}'));
ok('左 deco 分类九类', ['房间', '分派', '任务', '队伍聊天',
  '协作信息', '上帝视角', '好友', '房间设置', '动态']
  .every((x) => team.includes(`'${x}'`) || team.includes(x)));
ok('每类一句说明', team.includes('席位 · 准备 · 码')
  && team.includes('看队友对话流程'));
ok('主页堆叠入口行已去', !team.includes('team-home-actions'));
ok('deco 光束右往左', app.includes('.team-deco')
  && app.includes("box.classList.contains('team-deco')"));
ok('deco 无边框', css.includes('.team-deco button.on{color:var(--ink);border:none;'));
console.log(`model-relay-deco-0471 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
