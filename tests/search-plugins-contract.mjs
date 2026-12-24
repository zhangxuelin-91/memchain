// 0.3.61 契约：去模型胶囊 / 顶栏智能搜索（左展开磨砂玻璃、
// TAG+RAG、对话 id 限定、实时）/ 控制台 Ctrl 缩放 / 插件全页。
import { readFileSync } from 'node:fs';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  ok ? pass++ : fail++;
};

const app = read('app/src/App.tsx');
const search = read('app/src/components/TopSearch.tsx');
const api = read('app/src/lib/api.ts');
const css = read('app/src/styles/search-plugins.css');
const console_ = read('app/src/components/ChainConsole.tsx');
const plugins = read('app/src/components/PluginsPanel.tsx');
const composer = read('app/src/components/Composer.tsx');

// 去模型胶囊（模型选择仍在输入框）
check('顶栏无模型胶囊', !app.includes('modelPill'));
check('输入框仍可切模型', composer.includes('modelBtn'));

// 智能搜索：左展开 + 磨砂玻璃 + 非弹窗
check('搜索组件接进顶栏', app.includes('<TopSearch'));
check('展开宽度动画（右端锚定向左长）',
  css.includes('.top-search.open{width:min(540px,48vw)}')
  && css.includes('transition:width'));
check('磨砂玻璃背景', css.includes('backdrop-filter:blur(22px)')
  && css.includes('color-mix'));
check('不是弹窗（无 mask/modal 渲染）', !search.includes('className="mask')
  && !search.includes('className="modal'));
check('实时防抖检索', search.includes('setTimeout') && search.includes('180'));
check('过期响应丢弃', search.includes('seqRef'));
check('TAG+RAG 接口', api.includes('/api/memory/search')
  && api.includes('searchMemory'));
check('对话 id 限定作用域', api.includes("p.set('sessionId', sessionId)")
  && search.includes('指定对话 id'));
check('id: 语法', search.includes('id[:：]'));
check('未知 id 不偷改全库', search.includes('不会偷偷改成全库搜索'));
check('当前对话范围', search.includes("'current', '当前对话'"));
check('结果跳对话选节点', app.includes('s.selectNode(nodeId)'));
check('Ctrl+K 打开搜索', search.includes("e.key.toLowerCase() === 'k'"));
check('工具箱已去掉（0.3.64）', !app.includes('hubOpen') && !search.includes('onOpenHub'));
check('键盘上下回车', search.includes('ArrowDown')
  && search.includes("'Enter'"));

// 控制台缩放
check('Ctrl+滚轮缩放', console_.includes('e.ctrlKey || e.metaKey')
  && console_.includes('0.0035'));
check('Ctrl + 放大', console_.includes("e.key === '+'"));
check('Ctrl - 缩小', console_.includes("e.key === '-'"));
check('Ctrl 0 适配', console_.includes("e.key === '0'"));
check('关着不劫持', console_.includes('activeRef'));
check('提示文案更新', console_.includes('Ctrl+滚轮缩放'));

// 插件全页非弹窗
check('插件全页渲染', app.includes('<PluginsPanel page />'));
check('插件全页保活非弹窗', app.includes('plug-keep') && app.includes("hidden={s.panel !== 'plugins'}"));
check('全页占右侧整页', css.includes('.plug-page-wrap{grid-column:2/-1'));
check('页眉刷新+添加插件', plugins.includes('plug-refresh')
  && plugins.includes('＋ 添加插件'));
check('添加四来源菜单', ['npm 包', 'GitHub 仓库', '本地文件夹', '离线包 .tgz']
  .every((x) => plugins.includes(x)));
check('忆链内置功能区（非DSH照搬）', plugins.includes('忆链内置功能')
  && ['链式记忆控制台', '记错本', '领域知识库', '团队房间']
    .every((x) => plugins.includes(x))
  && !plugins.includes('网页搜索与获取'));
check('功能开关区', plugins.includes('功能开关')
  && plugins.includes('role="switch"'));
check('语音开关真生效（麦克风显隐）',
  composer.includes('voiceEnabled') && plugins.includes('voiceInput'));
check('插件索引开关真生效（发现页显隐）',
  plugins.includes('pluginIndex === false'));
check('已安装插件区', plugins.includes('已安装插件'));
check('点对话离开插件页', app.includes('s.setPanel(null); void s.selectSession'));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
