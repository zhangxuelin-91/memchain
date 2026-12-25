// 0.3.74 契约：链式控制台全屏不透明，不透出对话/输入框/图标栏。
import { readFileSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); ok ? pass++ : fail++; };
const glass = read('app/src/styles/glass.css');
const cons = read('app/src/styles/console.css');
check('控制台底实底不透明', glass.includes('var(--bg)!important;opacity:1') && glass.includes('#graphWrap{background:'));
check('玻璃层不再把控制台改透明', !/#graphWrap[^{]*\{[^}]*background:transparent/.test(glass));
check('顶栏/右侧栏实底', glass.includes('#graphBar{background:var(--panel)!important')
  && glass.includes('#graphSide,.console-side{background:var(--panel)!important'));
check('画布实底', glass.includes('#graphCanvas{background-color:var(--bg)}'));
check('节点卡不透底', glass.includes('color-mix(in srgb,var(--kind,#888) 16%,var(--panel)),var(--panel))'));
check('控制台全屏固定层', cons.includes('#graphWrap{display:none;flex:1;position:fixed')
  && cons.includes('inset:0;z-index:55'));
const cc = read('app/src/components/ChainConsole.tsx');
check('默认 Dagre↓ Cairn 网状', cc.includes("useState<LayoutMode>('dagre-tb')"));
check('小药丸节点', cc.includes('PILL_W = 136') && cc.includes('compact={isDagre}'));
check('语义交叉边成网', cc.includes('cross-') && cc.includes('共享 TAG/语义键'));
check('直角树状连线', cc.includes('H${mx} V${y1} H${x1}') && cc.includes('V${my} H${x1} V${y1}'));
check('节点可拖拽子树跟随', cc.includes('拖节点：按缩放换算到世界坐标，子树跟随')
  && cc.includes('memchain.node-pos.'));
check('复位节点按钮', cc.includes('复位节点'));
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
