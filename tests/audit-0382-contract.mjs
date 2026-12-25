// 0.3.82 全量审计修复契约
import { readFileSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (n, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}`); ok ? pass++ : fail++; };
const glass = read('app/src/styles/glass.css');
check('玻璃轻微液态半透', glass.includes('--glass:color-mix(in srgb,var(--panel) 76%'));
check('左/右栏无mask吃内容', glass.includes('.right-page,.right-scroll,#left .scroll,.left-panel .scroll{-webkit-mask-image:none'));
check('选中黑条不被覆盖', glass.includes('.sessrow.active{box-shadow:inset 3px 0 0 var(--ink)'));
check('页签选中黑底', glass.includes('.tabs button.sel{background:var(--ink)'));
check('小屏保留图标栏入口', read('app/src/styles/sidebar.css').includes('#left.open .rail-bar{display:flex}'));
check('右抽屉flex语义钉底', read('app/src/styles/gaps.css').includes('main[data-drawer="right"] #right{display:flex'));
check('领域卡变量已定义', !read('app/src/styles/settings.css').includes('var(--surface'));
check('拖宽把手位置修正', read('app/src/App.tsx').includes('var(--lw, 336px) + 8px'));
check('刻度轨动态gap防溢出', read('app/src/components/ChatView.tsx').includes('gap: Math.max(2'));
check('插件菜单外部关闭+刷新不跳页', read('app/src/components/PluginsPanel.tsx').includes("closest('.plug-add-wrap,.plug-add-menu')")
  && read('app/src/components/PluginsPanel.tsx').includes("if (kind !== 'refresh') setTab('plugins')"));
check('搜索离线停转圈+cursor重置', read('app/src/components/TopSearch.tsx').includes('setHits([]); setBusy(false);'));
check('免费模型不自动勾付费+key不串厂商', read('app/src/lib/freeModels.ts').includes('不自动全勾')
  && read('app/src/lib/freeModels.ts').includes('不拿别家 key'));
check('Ctrl+G树外并入明确拦截不假共享', read('app/src/store/useAppStore.ts').includes('整棵树共享组不能并入树外对话'));
check('记忆注入三层打包', read('memchain-core/src/routes.rs').includes('pack_injection_for_query(&hits, 3200'));
check('多智能体auto可分方向', read('crates/memchain-agent/src/execute.rs').includes('Split 不可达'));
console.log(`\n${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
