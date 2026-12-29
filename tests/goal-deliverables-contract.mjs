// 目标任务分布 + 交付文件契约：tsc 编译 lib 后真跑逻辑，
// 并核对右栏无预览、对话底部交付区与文件卡打开方式下拉已接线。
import { readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};

const outDir = '/tmp/mc-goal-deliver/compiled';
rmSync(outDir, { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/goalPlan.ts', 'src/lib/deliverables.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const require2 = createRequire(`${ROOT}/app/package.json`);
const goal = require2(`${outDir}/goalPlan.js`);
const deliv = require2(`${outDir}/deliverables.js`);
const types = require2(`${outDir}/types.js`);

// 不是每个对话都有最终目标：非常复杂、多阶段才拆分布
check('小游戏是复杂需求', goal.isComplexDemand('我要做一个小游戏，贪吃蛇那种'));
check('开发应用是复杂需求', goal.isComplexDemand('帮我开发一个题库网站'));
check('普通问答不拆分布', !goal.isComplexDemand('今天天气怎么样'));
check('闲聊不拆分布', !goal.isComplexDemand('你好，在吗'));
check('解释问题不拆分布', !goal.isComplexDemand('什么是 SLC 三级缓存'));
check('1+1不拆分布', !goal.isComplexDemand('1+1等于几'));
check('简单文档不拆分布', !goal.isComplexDemand('帮我写个文档，把这段话整理一下'));
check('简单页面不拆分布', !goal.isComplexDemand('帮我做一个简单页面'));
check('简单脚本不拆分布', !goal.isComplexDemand('帮我写个脚本批量改文件名'));
check('提问怎么做网站不拆分布', !goal.isComplexDemand('怎么做一个网站'));
check('详细多约束报告拆分布', goal.isComplexDemand(
  '帮我写一份调研报告，要求包含市场数据、竞品对比和图表引用，同时分章节给出结论与建议，最后验收交付'));
check('明说拆任务拆分布', goal.isComplexDemand('这个项目请拆成任务分布一步步推进'));
check('简单目标不拆任务', goal.decomposeGoal('1+1等于', '1+1等于几').length === 0);
check('旧自动简单目标不显示分布',
  !goal.shouldShowGoalPlan('1+1等于', true, ['1+1等于几']));
check('自动简单目标不被后来复杂话题套分布',
  !goal.shouldShowGoalPlan('1+1等于', true, ['1+1等于几', '帮我开发一个题库网站']));
check('自动复杂目标显示分布',
  goal.shouldShowGoalPlan('帮我开发一个题库网站', true, ['帮我开发一个题库网站']));
check('手动简单目标不拆分布',
  !goal.shouldShowGoalPlan('把这段话整理好', false, ['把这段话整理好']));

// 任务分布：多任务 + 最后一项完成最终目标
const tasks = goal.decomposeGoal('做一个贪吃蛇小游戏', '我要做一个小游戏');
check('拆出多个任务', tasks.length >= 5, String(tasks.length));
check('最后一项完成最终目标',
  tasks[tasks.length - 1].final === true
  && tasks[tasks.length - 1].title.includes('完成最终目标'));
check('前面任务不是最终项', tasks.slice(0, -1).every((t) => !t.final));
check('无目标不拆任务', goal.decomposeGoal('').length === 0);

// 交付文件提取
const paths = deliv.extractPaths(
  '做好了：[校园通.apk](your_files/校园通.apk)，说明在 `docs/说明.md`，'
  + '版本 0.3.58.json 不是文件，网址 https://example.com/a.pdf 不算');
check('提取 apk 路径', paths.includes('your_files/校园通.apk'), paths.join(','));
check('提取 md 路径', paths.includes('docs/说明.md'));
check('版本号不误报', !paths.some((p) => p.includes('0.3.58')));
check('网址不算交付文件', !paths.some((p) => p.startsWith('http')));

const sessions = [
  { id: 'root', title: '主对话', parent: null, messages: [
    { role: 'user', text: '做个应用，文件叫 不要.apk' },
    { role: 'assistant', text: '交付 your_files/校园通.apk 和 报告.pdf', created: 2 },
  ] },
  { id: 'child', title: '子任务', parent: 'root', messages: [
    { role: 'assistant', text: '子交付 子文件.zip，重复 校园通.apk', created: 3 },
  ] },
  { id: 'other', title: '别的', parent: null, messages: [
    { role: 'assistant', text: '无关 无关.exe', created: 4 },
  ] },
];
const files = deliv.deliverablesOf(sessions, 'root');
check('只收本对话+子对话交付',
  files.map((f) => f.name).join(',') === '校园通.apk,报告.pdf,子文件.zip',
  files.map((f) => f.name).join(','));
check('子对话来源标注', files[2].desc.includes('子对话'));

// 右栏无预览、文件卡与底部交付区接线
check('右栏页签无预览无任务',
  !types.RIGHT_TABS.some((t) => t.id === 'preview' || t.id === 'tasks')
  && types.RIGHT_TABS.map((t) => t.label).join('/') === '记忆/文件/轨迹');
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
check('RightPanel 不再挂预览页', !read('app/src/components/RightPanel.tsx').includes('PreviewPane'));
check('RightPanes 已删 PreviewPane', !read('app/src/components/RightPanes.tsx').includes('PreviewPane'));
check('右栏已删任务页', !read('app/src/components/RightPanel.tsx').includes('TasksPane')
  && !read('app/src/components/RightPanes.tsx').includes('TasksPane'));
check('对话底部有交付区', read('app/src/App.tsx').includes('<DeliverableStrip'));
const card = read('app/src/components/Deliverables.tsx');
check('文件卡打开方式下拉四种',
  ['在软件内查看', '下载到本机', '复制文件路径', '引用到对话']
    .every((x) => card.includes(x)) && card.includes('deliver-open-arrow'));
check('目标条可展开勾选',
  read('app/src/components/GoalPlanBar.tsx').includes('aria-expanded')
  && read('app/src/components/GoalPlanBar.tsx').includes('type="checkbox"'));
check('简单对话不自动设目标',
  read('app/src/store/useAppStore.ts').includes('isComplexDemand(seed)'));
check('目标条按复杂门槛显示',
  read('app/src/components/GoalPlanBar.tsx').includes('shouldShowGoalPlan'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
