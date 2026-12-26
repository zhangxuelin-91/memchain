// 0.3.64 契约：磨砂液态玻璃 / 去智能体工具箱 / 拖窗与搜索不冲突 /
// Muse 式图标栏+悬停展开 / 语义修改固定右栏底部。
import { existsSync, readFileSync } from 'node:fs';

const ROOT = process.env.MEMCHAIN_ROOT
  || process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  ok ? pass++ : fail++;
};

const app = read('app/src/App.tsx');
const sidebar = read('app/src/components/Sidebar.tsx');
const search = read('app/src/components/TopSearch.tsx');
const right = read('app/src/components/RightPanel.tsx');
const provider = read('app/src/components/ProviderSettings.tsx');
const glass = read('app/src/styles/glass.css');
const sidebarCss = read('app/src/styles/sidebar.css');
const gaps = read('app/src/styles/gaps.css');
const main = read('app/src/main.tsx');

// 磨砂液态玻璃：主要表面+浮层，黑白变量，昼夜两套
check('glass.css 最后叠加', main.indexOf('glass.css') > main.indexOf('search-plugins.css'));
check('玻璃变量昼夜两套', glass.includes('--glass-strong')
  && glass.includes('html[data-theme="dark"]'));
check('顶栏/左右栏玻璃', glass.includes('header{background:var(--glass)')
  && glass.includes('#left,#right{background:var(--glass)'));
check('输入框玻璃', glass.includes('.composer .box'));
check('弹窗菜单玻璃', glass.includes('.mc-card') && glass.includes('.ctxmenu'));
check('液态高光内描边', glass.includes('inset 0 1px 0 var(--glass-hi)'));
check('环境光晕供折射', glass.includes('radial-gradient'));

// 智能体工具箱去掉，备用模型挪到设置→模型（容灾逻辑保留）
check('AgentHub 组件已删', !existsSync(`${ROOT}/app/src/components/AgentHub.tsx`));
check('App 无工具箱入口/快捷键', !app.includes('hubOpen')
  && !app.includes('AgentHub'));
check('搜索下拉无工具箱按钮', !search.includes('onOpenHub')
  && !search.includes('智能体工具箱（'));
check('模型替补链在模型设置', provider.includes('模型替补链（掉线自动切换）')
  && provider.includes('saveChains'));

// 拖窗与搜索不冲突：搜索整块排除在拖窗外
check('拖窗排除搜索区', app.includes(".top-search')) return"));
check('拖窗仍走 start_dragging', app.includes('start_dragging'));

// Muse 式侧边栏：64px 图标栏 + 悬停玻璃浮层展开 + 持久化
check('图标栏渲染', sidebar.includes('rail-bar') && sidebar.includes('railNav'));
check('图标栏 64px 不裁切', sidebarCss.includes('.rail-bar{flex:none;width:64px'));
check('气泡单击开关面板不遮盖', sidebar.includes('togglePanel')
  && !sidebarCss.includes('rail-hover'));
check('面板玻璃底', glass.includes('#left,#right{background:var(--glass)'));
check('面板态持久化', sidebar.includes("memchain-panel"));
check('旧 56px 轨道规则已清', !gaps.includes('#left.rail #newBtn')
  && !gaps.includes('#left.rail .navrow{'));
check('小屏抽屉保留图标栏入口', sidebarCss.includes('#left.open .rail-bar{display:flex}'));

// 语义修改固定右栏底部：滚动区与修改框分离
check('右栏滚动区独立', right.includes('right-scroll')
  && right.includes('right-page-flex'));
check('语义框在滚动区外贴底', right.indexOf('</div>\n          <SemanticEditBox')
  > right.indexOf('right-scroll'));
check('右栏 flex 纵向钉底', glass.includes('#right{display:flex;flex-direction:column')
  && glass.includes('#tabMemory .graph-composer{flex:none'));
check('语义输入不被截断', glass.includes('.graph-composer .mc-select{grid-column:1/-1'));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
