// 智能体工具箱 + 免费模型容灾纯逻辑契约：被测对象是
// app/src/lib/freeModels.ts 与 agentTools.ts 本身，tsc 编译后真跑。
import { rmSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};

// localStorage 垫片（Node 无此全局）
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};

const outDir = '/tmp/mc-agent-hub/compiled';
rmSync(outDir, { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/freeModels.ts', 'src/lib/agentTools.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
symlinkSync(`${ROOT}/app/node_modules`, `${outDir}/node_modules`, 'dir');
const require2 = createRequire(`${ROOT}/app/package.json`);
const free = require2(`${outDir}/freeModels.js`);
const tools = require2(`${outDir}/agentTools.js`);

// 免费目录：GitHub Models 退役禁用、OpenRouter 只勾 :free
const gh = free.FREE_PRESETS.find((p) => p.id === 'github-models');
check('GitHub Models 标退役', gh?.status === 'retired');
check('免费预设至少 5 家官方免费层',
  free.FREE_PRESETS.filter((p) => p.category === 'free').length >= 5);
check(':free 识别', free.isFreeModelId('x/y:free') && free.isFreeModelId('openrouter/free')
  && !free.isFreeModelId('openai/gpt-4o'));
const picked = free.defaultPickedModels(
  { freeOnly: true }, ['a/b:free', 'c/d', 'e/f:free'], []);
check('freeOnly 只勾免费模型', picked.length === 2 && picked.every((m) => m.endsWith(':free')));

// 故障链：健康分排序、冷却垫底、失效槽位剔除、主模型在前
const now = Date.now();
const health = {
  'p / good': { slot: 'p / good', ok: 9, fail: 1, lastOkAt: now, lastFailAt: 0, cooldownUntil: 0, lastError: '' },
  'p / bad': { slot: 'p / bad', ok: 1, fail: 9, lastOkAt: 0, lastFailAt: now, cooldownUntil: now + 60000, lastError: '429' },
};
const order = free.fallbackOrder('p / main', ['p / bad', 'p / good', 'p / gone'],
  ['p / main', 'p / good', 'p / bad'], health, now);
check('故障链顺序 主>健康>冷却，失效剔除',
  order.join('|') === 'p / main|p / good|p / bad', order.join('|'));
check('429/5xx/网络可切换，主动停止不切换',
  free.shouldFailover(429) && free.shouldFailover(502)
  && free.shouldFailover(0, 'network') && !free.shouldFailover(0, 'aborted')
  && !free.shouldFailover(400));
free.recordHealth('p / x', false, '429');
check('失败进熔断冷却', free.loadHealth()['p / x'].cooldownUntil > Date.now());
free.recordHealth('p / x', true);
check('成功清冷却', free.loadHealth()['p / x'].cooldownUntil === 0);

// 全局搜索 / 上下文 / 记忆体检 / 简报
const session = {
  id: 's1', title: '预算方案', parent: null, pinned: false, archived: false,
  created: now, updated: now, goal: '定预算',
  messages: [
    { role: 'user', text: '预算上限是多少', created: now },
    { role: 'assistant', text: '预算上限 2000 元', created: now },
  ],
  nodes: [
    { id: 'n1', title: '预算', body: '上限 2000', kind: 'TAG', tags: ['钱'], keys: ['budget'], score: 90, layer: 'L1', parent: null, created: now },
    { id: 'n2', title: '预算', body: '上限 3000', kind: 'TAG', tags: [], keys: ['budget'], score: 80, layer: 'L2', parent: null, created: now },
  ],
};
const hits = tools.globalSearch([session], '预算');
check('全局搜索命中标题/消息/节点', hits.length >= 4 && hits[0].kind === 'session');
const ctx = tools.contextReport(session);
check('上下文透视有轮次与 token 估算', ctx.historyTurns === 2 && ctx.totalTokens > 0);
const issues = tools.memoryHealth(session.nodes, now);
check('记忆体检报冲突与缺标签',
  issues.some((i) => i.kind === '疑似冲突') && issues.some((i) => i.kind === '缺 TAG 标签'));
check('交接简报含目标与关键记忆',
  tools.handoffBrief(session).includes('定预算') && tools.handoffBrief(session).includes('预算'));
check('token 估算中文保守', tools.estimateTokens('预算上限两千元') >= 3);

// 检查点 / 用量 / 模板 / 发件箱
const ck = tools.saveCheckpoint(session);
check('检查点保存', !!ck && tools.loadCheckpoints().length === 1);
tools.deleteCheckpoint(ck.id);
check('检查点删除', tools.loadCheckpoints().length === 0);
tools.recordUsage({ at: now, slot: 'p / m', sessionId: 's1', promptTokens: 10, replyTokens: 20, ms: 100, ok: true });
check('用量账本汇总', tools.usageSummary(tools.loadUsage(), now).today.tokens === 30);
check('默认模板至少 5 个', tools.loadTemplates().length >= 5);
const ob = tools.queueOutbox('s1', '离线消息');
check('发件箱排队', tools.loadOutbox().length === 1);
tools.removeOutbox(ob.id);
check('发件箱移除', tools.loadOutbox().length === 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
