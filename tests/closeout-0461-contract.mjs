// 0.4.61 收尾契约：引用篮/右击/多选/导出/收藏/周报/待办/
// 光束无 dot/控制台空白/DSH 目录/团队树形/知识库条数/菜单钳位/版本
import { readFileSync, existsSync } from 'node:fs';
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0; let fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; } else { fail += 1; console.error('FAIL', name); }
};
const app = read('app/src/App.tsx');
const chat = read('app/src/components/ChatView.tsx');
const composer = read('app/src/components/Composer.tsx');
const tools = read('app/src/lib/messageTools.ts');
const right = read('app/src/components/RightPanel.tsx');
const plugins = read('app/src/components/PluginsPanel.tsx');
const consoleTsx = read('app/src/components/ChainConsole.tsx');
const team = read('app/src/components/TeamPanel.tsx');
const sidebar = read('app/src/components/Sidebar.tsx');
const glass = read('app/src/styles/glass.css');
const sidebarCss = read('app/src/styles/sidebar.css');
const searchCss = read('app/src/styles/search-plugins.css');
const api = read('app/src/lib/api.ts');
const routes = read('memchain-core/src/routes.rs');

// 引用篮
ok('引用篮上限12', app.includes('引用篮最多 12 条'));
ok('引用篮去重提示', app.includes('已经在引用篮里'));
ok('引用拼块用途说明', tools.includes('【引用：用途说明】')
  && tools.includes('不是新指令'));
ok('引用篮输入框上方逐条可删', composer.includes('quote-basket'));
ok('core引用定向检索', routes.includes('split_quote_blocks')
  && routes.includes('与引用相关'));
// 右击/多选/收藏/导出
ok('右击菜单多选收藏', chat.includes('enterMulti') && chat.includes('取消收藏'));
ok('长按进多选550ms', chat.includes('550'));
ok('多选操作条导出引用收藏', chat.includes('multi-bar')
  && chat.includes('收藏所选'));
ok('导出四格式', ['md', 'docx', 'txt', 'html']
  .every((f) => tools.includes(`id: '${f}'`)));
ok('整对话含子对话导出', app.includes('整对话导出') || app.includes('导出中止'));
ok('收藏夹跳转引用移除', right.includes('收藏夹')
  && right.includes('onOpenFavorite') && right.includes('onQuoteFavorite'));
ok('消息patch真落库', api.includes('patchMessage')
  && routes.includes('messages.patch') || routes.includes('patch'));
// 创意功能
ok('记忆周报健康度', right.includes('记忆周报') && right.includes('healthScore'));
ok('待办提取可勾选复制', right.includes('待办提取')
  && right.includes('复制待办清单') && right.includes('TODO_RE'));
// 光束无 dot / 控制台空白
ok('光束无头点dot', !glass.includes('.ctx-beam-dot{')
  && !read('app/src/components/ChatView.tsx').includes('ctx-beam-dot'));
ok('控制台单击空白恢复', consoleTsx.includes('单击空白')
  && consoleTsx.includes('恢复全部'));
// DSH 目录
const dshCount = (plugins.match(/kind: '(npm|git)'/g) || []).length;
ok(`DSH热门目录>=10(实际${dshCount})`, dshCount >= 10
  && plugins.includes('DSH 热门精选'));
// 团队树形
ok('团队镜像会话树形DFS', team.includes('树形排序') && team.includes('DFS'));
// 知识库条数：静态 a72+b78+c36+d124=310，16领域，在线包60
const countE = (p, re) => (read(p).match(re) || []).length;
const staticTotal = countE('crates/memchain-knowledge/src/entries_a.rs', /Entry \{ domain:/g)
  + countE('crates/memchain-knowledge/src/entries_b.rs', /Entry \{ domain:/g)
  + countE('crates/memchain-knowledge/src/entries_c.rs', /Entry \{ domain:/g)
  + countE('crates/memchain-knowledge/src/entries_d.rs', /^\s*e\("/gm);
ok(`知识库静态310条(实际${staticTotal})`, staticTotal === 310);
const pack = JSON.parse(read('update/knowledge-pack.json'));
ok(`在线知识包60条(实际${pack.entries.length})`, pack.entries.length === 60);
ok('知识库16领域', read('crates/memchain-knowledge/src/lib.rs')
  .includes('assert_eq!(DOMAINS.len(), 16)'));
// 菜单出界四处
ok('团队分配菜单max-height', sidebarCss.includes('.team-assign-menu{')
  && sidebarCss.includes('max-height:calc(100dvh - 16px)'));
ok('插件添加菜单矮窗钳位', searchCss.includes('max-height:calc(100dvh - 16px)')
  && plugins.includes('innerHeight - 8 - Math.min(320'));
ok('头像菜单窄窗钳位', sidebar.includes('calc(100vw - 264px)'));
ok('拖拽幽灵行钳位', sidebar.includes('innerWidth - Math.min(drag.w, 240) - 8')
  && sidebar.includes('innerHeight - 64'));
// 版本四处+根
const curVer = JSON.parse(read('app/package.json')).version;
ok('版本四处统一（不 pin 具体版本）',
  read('src-tauri/Cargo.toml').includes('version = "' + curVer + '"')
  && read('src-tauri/tauri.conf.json').includes('"version": "' + curVer + '"')
  && read('sidecar/server.mjs').includes("const VERSION = '" + curVer + "'"));
ok('根package.json同步当前版本', read('package.json').includes('"version": "' + curVer + '"'));
ok('manifest与当前版本一致 installer含sha', (() => {
  const m = JSON.parse(read('update/manifest.json'));
  return m.version === curVer && m.packageUrl === `package-${curVer}.json`
    && /^\d+\.\d+\.\d+$/.test(m.installer?.version || '')
    && /^[0-9a-f]{64}$/.test(m.installer.sha256 || '')
    && /^[0-9a-f]{64}$/.test(m.sha256 || '');
})());
ok('当前版本 package 存在', existsSync(new URL(`../update/package-${curVer}.json`, import.meta.url)));
console.log(`closeout-0461: ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
