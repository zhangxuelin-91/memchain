// 0.7.7 B 路契约：关键过程外显+小过程 DSH 折叠+最终产物置顶
// 外层只关键点行+产物卡；工具/思考/播报明细默认折叠点开看。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { splitKeyProcess, capKeypoints, deriveStepRows, OUTER_KEY_STEPS }
  from '../app/src/lib/keyProcess.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
let n = 0; const ok = (c, m) => { assert.ok(c, m); n++; };

// 1 纯逻辑：关键步骤外层只留最近几行，更早计数进折叠
const ev = (kind, text, at, key) => ({ kind, text, at, key });
const events = [
  ev('narration', '播报快照', 0),
  ev('reasoning', '想一想', 1),
  ev('tool-start', '读文件', 2),
  ...Array.from({ length: 6 }, (_, i) =>
    ev('tool-done', `关键步骤${i}`, 3 + i, true)),
  ev('tool-error', '出错', 20, true),
];
const split = splitKeyProcess(events);
ok(split.outerKeySteps.length === OUTER_KEY_STEPS
  && split.outerKeySteps.at(-1).text === '出错',
  '外层关键步骤=最近3行且含最新出错步');
ok(split.hiddenKeySteps === 4, '更早关键步骤计数进折叠');
ok(split.toolCount === 1, '工具次数只数 tool-start');
ok(split.detailEvents.every((e) => e.kind !== 'narration')
  && split.detailEvents.length === events.length - 1
  && split.hiddenDetail === 0,
  '折叠事件流含小过程、播报快照不重复进事件流');
const flood = splitKeyProcess(Array.from({ length: 615 }, (_, i) =>
  ev('tool-start', `工具${i}`, i)));
ok(flood.detailCount === 615 && flood.detailEvents.length === 300
  && flood.hiddenDetail === 315
  && flood.detailEvents.at(-1).text === '工具614',
  '615条工具事件折叠渲染封顶300、计数不丢');
ok(splitKeyProcess([]).detailCount === 0
  && splitKeyProcess([]).outerKeySteps.length === 0,
  '空 trace 不出折叠计数/关键行');

// 2 关键点行截断
const kp = capKeypoints([1, 2, 3, 4, 5, 6, 7]);
ok(kp.shown.length === 5 && kp.hidden === 2, '关键点外层封顶5行余数计数');
ok(capKeypoints([1]).hidden === 0, '关键点少时不截断');

// 3 ChatView：单一 DSH 折叠 + 产物置顶 + 无重复关键点头条
const chat = read('app/src/components/ChatView.tsx');
ok(chat.includes('detailOpen={open}'), '播报明细受 TracePanel 单一折叠控制');
ok(chat.includes('小过程 ${detailCount} 条'), '折叠标题带小过程条数');
ok(!chat.includes('kpHead'), '标题行不再重复关键点头条');
ok(chat.indexOf('final-product') < chat.indexOf('<Markdown text={headText}'),
  '最终产物卡在正文之前置顶');
ok(chat.includes('trace-key-steps') && chat.includes('deriveStepRows'),
  '关键步骤仍外层常显（0.7.3 口径保留）');
ok(chat.includes('逐步执行验证') && chat.includes('实测：'),
  '逐步验证行显实测结果');
ok(read('app/src/components/NarrationPanel.tsx')
  .includes('narr-stuck-outer'), '卡点外显不藏折叠');
ok(chat.includes('{open && detailEvents.length > 0'),
  '小过程事件流默认折叠、点开才渲染');

// 4 NarrationPanel：受控时无第二折叠按钮，明细进折叠，
//    控制台非受控保留自带开关（布局/入口不变）
const narr = read('app/src/components/NarrationPanel.tsx');
ok(narr.includes('detailOpen === undefined'),
  '受控时不渲染第二个展开按钮');
ok(narr.indexOf('confidenceText(snap)') > narr.indexOf('narr-think'),
  '置信/token 等播报明细在折叠内');
ok(narr.includes('capKeypoints'), '关键点行外层截断');
const console_ = read('app/src/components/ChainConsole.tsx');
ok(!console_.includes('detailOpen'), '链式控制台用法不变（自带折叠）');

console.log(`\n${n}/${n} key-process-077`);

// 5 逐步验证：执行中→对证通过/卡在这步，同名合并一行
const stepEv = [
  ev('tool-start', '▶ 写报告文件（交付） [写文件]', 0, true),
  ev('tool-done', '✓ 写报告文件 · 结果：已写入 12KB', 5, true),
  ev('tool-start', '▶ 部署预览', 6, true),
  ev('tool-error', '✗ 部署预览 · 结果：端口 18090 未监听', 9, true),
  ev('tool-start', '▶ 跑校验脚本', 10, true),
  ev('tool-done', '✓ 跑校验脚本', 12, true),
  ev('tool-start', '▶ 读附件', 13),
];
let rows = deriveStepRows(stepEv, true).rows;
ok(rows.length === 4, '同名步骤合并+当前普通执行步露一行');
ok(rows[0].phase === 'passed' && rows[0].result === '已写入 12KB'
  && rows[0].label === '对证通过', '带实测结果=对证通过');
ok(rows[1].phase === 'stuck' && rows[1].label === '卡在这步'
  && rows[1].result.includes('18090'), '出错步显卡在哪+实测');
ok(rows[2].phase === 'done' && rows[2].label === '已完成',
  '无结果回传不冒充对证通过');
ok(rows[3].phase === 'executing' && rows[3].step === '读附件',
  'live 当前执行步外显');
rows = deriveStepRows(stepEv.slice(0, 5), false).rows;
ok(rows.at(-1).label === '未收尾', '已结束不冒充还在执行');
const many = Array.from({ length: 9 }, (_, i) =>
  ev('thinking', `关键点${i}`, i, true));
ok(deriveStepRows(many, true).rows.length === 6
  && deriveStepRows(many, true).hidden === 3,
  '逐步行封顶6更早计数进折叠');
console.log(`+7 逐步验证断言（累计 ${n}）`);
