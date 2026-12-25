// 用户蓝气泡 + 对话同级拖拽调层级（Avery 2026-12-25，未升版）
// 真跑 lib/sessionTree.ts 的 checkMove（与后端 storage
// move_session 同规则，Rust 侧另有单元测试），并断言
// Sidebar/api/store/core/storage 接线与蓝气泡 CSS 尾部追加。
import { readFileSync } from 'node:fs';
import ts from '../app/node_modules/typescript/lib/typescript.js';

const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
let pass = 0, fail = 0;
const ok = (n, c) => { c ? pass++ : fail++; console.log((c ? 'PASS ' : 'FAIL ') + n); };

// ---- sessionTree 真逻辑 ----
const src = read('app/src/lib/sessionTree.ts');
const js = ts.transpileModule(src, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const tree = await import(
  'data:text/javascript;base64,' + Buffer.from(js).toString('base64'));
const S = (id, parent, updated, sortOrder = 0, pinned = false) =>
  ({ id, parent, pinned, updated, sortOrder });
// 顶层 a/b/c；a 下 a1/a2，b 下 b1；a1 下 a1x（深层）
const sessions = [
  S('a', null, 300), S('b', null, 200), S('c', null, 100),
  S('a1', 'a', 300), S('a2', 'a', 200), S('b1', 'b', 100),
  S('a1x', 'a1', 100),
];
ok('depth 顶层/一级/深层',
  tree.depthOf(sessions, 'a') === 0
  && tree.depthOf(sessions, 'a1') === 1
  && tree.depthOf(sessions, 'a1x') === 2);
let r = tree.checkMove(sessions, 'c', 'a', 'before');
ok('同级排序 c→a 前 parentId/order', r.ok && r.parentId === null && r.order === 0);
r = tree.checkMove(sessions, 'a2', 'b1', 'after');
ok('同级跨父 a2→b1 后换到 b 下', r.ok && r.parentId === 'b' && r.order === 1);
r = tree.checkMove(sessions, 'b', 'c', 'child');
ok('同级成子 b→c 中间', r.ok && r.parentId === 'c' && r.order === 0);
r = tree.checkMove(sessions, 'a', 'b1', 'child');
ok('异级拒（顶层拖到一级中间）', !r.ok && r.reason.includes('同一级别'));
r = tree.checkMove(sessions, 'a1', 'b', 'before');
ok('异级拒（一级拖到顶层上沿）', !r.ok && r.reason.includes('同一级别'));
r = tree.checkMove(sessions, 'a', 'a1', 'after');
ok('防后代拒', !r.ok && r.reason.includes('环'));
r = tree.checkMove(sessions, 'a', 'a', 'child');
ok('拖自己拒', !r.ok && r.reason.includes('自己'));
r = tree.checkMove(sessions, 'a1', 'a', 'child');
ok('已是其子对话拒', !r.ok && r.reason.includes('已经是'));
r = tree.checkMove(sessions, 'a1x', null, 'root');
ok('深层直达顶层拒', !r.ok && r.reason.includes('逐级上移'));
r = tree.checkMove(sessions, 'a1', null, 'root');
ok('一级拖根区升顶层排末尾', r.ok && r.parentId === null && r.order === 3);
r = tree.checkMove(sessions, 'a1x', null, 'up');
ok('深层升一级挂祖父后', r.ok && r.parentId === 'a' && r.order === 1);
r = tree.checkMove(sessions, 'a', null, 'up');
ok('顶层再升拒', !r.ok && r.reason.includes('顶层'));
r = tree.checkMove(sessions, 'c', null, 'root');
ok('顶层拖根区排末尾', r.ok && r.parentId === null && r.order === 2);
// 同级组展示序：sortOrder 优先于 updated，置顶最前
const ordered = tree.sortSiblings([
  S('x', null, 999, 2), S('y', null, 1, 0), S('z', null, 1, 9, true),
]).map((s) => s.id).join(',');
ok('同级序 置顶>sortOrder>updated', ordered === 'z,y,x');

// ---- 接线 ----
const sb = read('app/src/components/Sidebar.tsx');
ok('Sidebar PS式指针拖拽+插入线',
  sb.includes('onPointerDown') && sb.includes('sess-insert-line')
  && sb.includes('sess-drag-ghost') && sb.includes("'child'")
  && sb.includes("'promote'"));
ok('Sidebar 无底部大投放区',
  !sb.includes('拖到这里升为顶层') && !sb.includes('sess-drop-zone')
  && sb.includes('右拖成子对话'));
ok('Sidebar Alt+方向键等价移动',
  sb.includes('ArrowUp') && sb.includes('ArrowRight')
  && sb.includes("'up'"));
ok('Sidebar 拖拽指示 class', sb.includes('drop-')
  && sb.includes('drop-invalid') && sb.includes('dragging'));
const api = read('app/src/lib/api.ts');
ok('api moveSession 带 move+parentId/order',
  api.includes('export async function moveSession')
  && api.includes('parentId: expect.parentId')
  && api.includes('order: expect.order')
  && api.includes('sortOrder: num(row.sortOrder'));
const store = read('app/src/store/useAppStore.ts');
ok('store moveSession 本地校验+落库+失败提示',
  store.includes('checkMove(get().sessions')
  && store.includes('api.moveSession')
  && store.includes('拖动没保存'));
const core = read('memchain-core/src/main.rs');
ok('core patch move 校验+直写 parentId 拒',
  core.includes('MovePosition::Child')
  && core.includes('调层级要带 move')
  && core.includes('err_status(400, msg)'));
const storage = read('crates/memchain-storage/src/store.rs');
ok('storage sort_order 迁移+move 事务重编号',
  storage.includes('migrate_sessions_columns')
  && storage.includes('ADD COLUMN sort_order')
  && storage.includes('pub fn move_session')
  && storage.includes('只能在同一级别之间拖动'));
const types = read('app/src/lib/types.ts');
ok('Session.sortOrder 类型', types.includes('sortOrder?: number'));

// ---- 蓝气泡 CSS（glass 尾部追加，不改光束段） ----
const glass = read('app/src/styles/glass.css');
const beamAt = glass.indexOf('光束收小+暖橙');
const blueAt = glass.indexOf('用户气泡改蓝色');
ok('蓝气泡在光束段之后尾部追加', beamAt >= 0 && blueAt > beamAt);
const blue = glass.slice(blueAt);
ok('采样色 #b8dbfe/#7db4ff 渐变+深蓝字',
  blue.includes('#b8dbfe') && blue.includes('#7db4ff')
  && blue.includes('#0d2b52') && blue.includes('.msg.user .body'));
ok('暗色同系加深', blue.includes('html[data-theme="dark"] .msg.user .body')
  && blue.includes('#4a8fe8'));
ok('内元素适配 代码/引用/链接/表格',
  blue.includes('.msg.user .md-code')
  && blue.includes('.msg.user .md .md-quote')
  && blue.includes('.msg.user .md a')
  && blue.includes('.msg.user .md-table th'));
ok('团队/镜像用户气泡同色',
  blue.includes('.team-god-msg.user') && blue.includes('.mirror-msg.user p'));
const sidebarCss = read('app/src/styles/sidebar.css');
ok('拖拽指示样式', sidebarCss.includes('.sess-insert-line')
  && sidebarCss.includes('.sessrow.drop-child')
  && sidebarCss.includes('.sess-drag-ghost')
  && !sidebarCss.includes('.sess-drop-zone'));

console.log(`${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
