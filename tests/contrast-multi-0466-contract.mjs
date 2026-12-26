// 0.4.66 契约：文字对比度冲突 + 多选悬浮条残留 + 创建文档进文件
// Avery 2026-12-26 09:01 截图 image-7c3c4b2c 下拉白字压浅面；
// 09:02 多选取消全部后悬浮条不消失、创建文档存右侧文件。
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0; let fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; } else { fail += 1; console.error('FAIL', name); }
};
const glass = read('app/src/styles/glass.css');
const tokens = read('app/src/styles/tokens.css');
const base = read('app/src/styles/base.css');
const chatCss = read('app/src/styles/chat.css');
const consoleCss = read('app/src/styles/console.css');
const chatView = read('app/src/components/ChatView.tsx');
const app = read('app/src/App.tsx');
const tools = read('app/src/lib/messageTools.ts');

// 下拉白字根源：提交钮白字规则收窄直属，下拉字色恒 ink
ok('glass 提交钮收窄直属', glass.includes('.graph-composer>button{border-radius:12px;'));
ok('glass 无误伤下拉的 button 白字', !glass.includes('.graph-composer button{border-radius:12px;'));
ok('console 提交钮收窄直属', consoleCss.includes('.graph-composer>button{padding:11px 16px;'));
ok('语义框下拉字色 ink', glass.includes('color:var(--ink)!important;\n  -webkit-backdrop-filter:none!important'));
ok('gc-label 用 ink2', glass.includes('letter-spacing:0;color:var(--ink2);line-height:1.45}'));
// 对比度 token 与占位符/禁用
ok('浅 muted 加深', tokens.includes('--muted:#5f5f5f'));
ok('暗 muted 提亮', tokens.includes('--muted:#ababab'));
ok('输入字色恒 ink', base.includes('input,textarea,select{color:var(--ink)}'));
ok('占位符 muted 不叠透明', base.includes('input::placeholder,textarea::placeholder{color:var(--muted);opacity:1}'));
ok('mc-select 禁用可读', glass.includes('.mc-select:disabled{opacity:.62'));
ok('mc-opt 禁用可读', glass.includes('.mc-opt:disabled{opacity:.58'));
ok('多选勾未选 ink2', chatCss.includes('color:var(--ink2);border:1px solid transparent;'));
ok('多选勾选中白字蓝底', chatCss.includes('.msg-check.on{color:#fff;background:#2f7bff;'));
// 多选悬浮条：选中归零退出多选
ok('选中归零退出多选', chatView.includes('if (multiMode && multiSel.size === 0) setMultiMode(false);'));
ok('反选按钮', chatView.includes('>反选</button>'));
ok('取消全选走归零退出', chatView.includes("multiSel.size === all.length ? [] : all"));
// 创建文档进右侧文件
ok('buildExportFile 真源', tools.includes('export function buildExportFile('));
ok('ChatView 走 onExportDocument', chatView.includes('await onExportDocument(name, sections, format)'));
ok('创建后退出多选', chatView.includes("onNotice?.(`已创建文档 ${file}"));
ok('App 落盘工作区', app.includes('await api.writeFileBase64(path, btoa(b64));'));
ok('App 交付标记落库', app.includes('await api.postMessage(sess.id, \'assistant\', marker);'));
ok('整对话导出同源落盘', app.includes('await exportDocumentToFiles(base, sections, format, root)'));
ok('无工作路径回退明说', app.includes('未存进右侧「文件」'));

console.log(`contrast-multi-0466: ${pass}/${pass + fail}`);
if (fail) process.exit(1);
