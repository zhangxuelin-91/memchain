// 0.3.66 契约：Muse 双层栏——常驻图标栏顶部气泡单击开关对话面板，
// 面板全高推开不遮盖，面板顶部新建对话（无搜索框），对话在面板里。
import { readFileSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (n, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}`); ok ? pass++ : fail++; };
const sb = read('app/src/components/Sidebar.tsx');
const css = read('app/src/styles/sidebar.css');
const icons = read('app/src/components/icons.tsx');
const app = read('app/src/App.tsx');

check('气泡图标三点', icons.includes('IconChatBubble') && icons.includes('M21 11.5a8.5'));
check('图标栏常驻渲染', sb.includes('className="rail-bar"') && !sb.includes('{rail && ('));
check('气泡单击开关面板', sb.includes('rail-chat') && sb.includes('onClick={togglePanel}')
  && sb.includes('aria-expanded={showPanel}'));
check('无悬停浮层遮盖', !sb.includes('railHover') && !css.includes('rail-hover')
  && !css.includes('position:absolute;left:0;top:0;bottom:0'));
check('面板推开列宽64+面板', sb.includes("`${64 + pw}px` : '64px'"));
check('面板顶部新建对话', sb.indexOf('id="newBtn"') > sb.indexOf('left-panel')
  && sb.includes('＋ <span>新建对话</span>'));
check('面板无搜索框', !sb.includes('placeholder="搜索') && !sb.includes('type="search"'));
check('对话列表在面板里', sb.indexOf('id="sessList"') > sb.indexOf('id="newBtn"'));
check('团队插件多智能体在图标栏', sb.includes("key: 'team'") && sb.includes("key: 'plugins'")
  && sb.includes("key: 'multi'") && !sb.includes('className="navrow"'));
check('左侧默认折叠单击对话才展开', sb.includes('useState(false)')
  && !sb.includes("memchain-panel-v2') === '1'")
  && !sb.includes('onMouseEnter') && !sb.includes('onMouseOver'));
check('头像不连带打开面板', !sb.includes('applyPanel(true); setAvaMenu')
  && sb.includes('onClick={() => setAvaMenu((v) => !v)}'));
check('图标栏64全高', css.includes('.rail-bar{flex:none;width:64px')
  && css.includes('#left{flex-direction:row}'));
check('小屏抽屉只显面板', css.includes('#left.open .rail-bar{display:none}'));
check('拖宽存面板宽', app.includes('v - 64') && app.includes('Math.max(264'));
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
