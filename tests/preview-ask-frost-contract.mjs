// 预览/ask/磨砂审计修复契约：模态隔离与焦点、滚动陈旧恢复、
// 重复下载、ask 过期误锁与流式后选中态补读、磨砂带不盖新建按钮。
import fs from 'node:fs';
const read = (p) => fs.readFileSync(p, 'utf8');
let n = 0; let f = 0;
const ok = (c, m) => { n++; if (!c) { f++; console.log('FAIL', m); } };
const dv = read('app/src/components/Deliverables.tsx');
const cv = read('app/src/components/ChatView.tsx');
const css = read('app/src/styles/glass.css');

// 预览模态：遮罩点关、aria-modal、开窗聚焦、Tab 圈定、关窗还焦点
ok(dv.includes('className="deliver-scrim"') && dv.includes('onMouseDown={closeViewer}'), 'scrim click close');
ok(css.includes('.deliver-scrim{position:fixed;inset:0;z-index:199'), 'scrim css under viewer z200');
ok(dv.includes('aria-modal="true"') && dv.includes('tabIndex={-1}'), 'dialog aria-modal focusable');
ok(dv.includes('viewerBoxRef.current?.focus()') && dv.includes('[viewerOpen]'), 'focus dialog on open edge only');
ok(dv.includes("e.key !== 'Tab'") && dv.includes('last.focus()') && dv.includes('first.focus()'), 'tab trap cycle');
ok(dv.includes("'.deliver-open-main')?.focus()"), 'restore focus to opener on close');
ok(css.includes('.pv-scroll{overscroll-behavior:contain}'), 'preview scroll not chained to chat');

// 关闭重置缩放/全屏/暂停/筛选，不跨次残留
ok(dv.includes('setZoom(1);') && dv.includes('setFull(false);')
  && dv.includes('setLive(true);') && dv.includes('setArchiveQ(\'\');'), 'close resets zoom/full/live/filter');

// 滚动恢复只在真替换时记，内容没变不留陈旧位置；用户滚过不拽回
ok(dv.includes('const commitViewer = (next: Viewer)'), 'commitViewer captures scroll');
ok(dv.includes('scrollRestoreRef.current = null;\n      const commitViewer'), 'stale scroll capture cleared each load');
ok(!/if \(viewerRef\.current && scrollRef\.current\) \{\s*\n\s*scrollRestoreRef\.current = scrollRef\.current\.scrollTop;\s*\n\s*\}\n\s*const commitSig/.test(dv), 'no unconditional scroll capture before sameSrc');
ok(dv.includes('scrollUserAtRef.current >= startedAt'), 'user scroll wins over delayed restore');
ok(dv.includes('onWheelCapture') && dv.includes('onTouchMoveCapture'), 'user scroll marked');

// 重复下载/加载同步守卫 + 预览下载钮禁用态
ok(dv.includes('busyRef.current = true') && dv.includes('if (busyRef.current) return;'), 'busy ref sync guard');
ok(dv.includes("disabled={busy} onClick={() => void open('download')}"), 'viewer download disabled while busy');

// 打开方式菜单键盘：Esc 还焦点、方向键走项
ok(dv.includes("e.key === 'Escape'") && dv.includes('arrowBtnRef.current?.focus()'), 'menu esc restore focus');
ok(dv.includes("e.key === 'ArrowDown'") && dv.includes("e.key === 'Home'"), 'menu arrow/home/end');

// 压缩包/APK 包内筛选（不再只能看最大 400 个干瞪眼）
ok(dv.includes('aria-label="筛选包内文件"') && dv.includes('e.name.toLowerCase().includes(q)'), 'archive entry filter');
ok(dv.includes('没有匹配'), 'archive filter empty state');

// ask：只有被后续用户消息越过才过期，助手续写不锁卡
ok(cv.includes(".some((x) => x.role === 'user')"), 'ask expired only after later user msg');
ok(!cv.includes('&& i !== messages.length - 1}'), 'ask not expired by any later message');
// ask 流式挂载后补读落库选中态，且不被空态落库盖掉
ok(cv.includes('loadedAskKeyRef') && cv.includes('const v = loadAskSaved(askKey);'), 'ask saved reload when card appears');
ok(cv.includes('skipSaveOnceRef'), 'ask reload commit does not overwrite saved with empty');
// ask 无障碍标签
ok(cv.includes('role="group" aria-label={a.q}') && cv.includes('aria-label={`补充：${a.q}`}'), 'ask group/input labels');

// 磨砂袋口带在粘顶新建按钮之下，只糊对话行
ok(/\.left-panel \.scroll::before\{[^}]*z-index:4/.test(css), 'frost band below new-btn');
ok(css.includes('.left-panel .new-btn{position:sticky;top:8px;z-index:5;'), 'new-btn z5 above band');

console.log(`${n - f}/${n}`);
process.exit(f ? 1 : 0);
