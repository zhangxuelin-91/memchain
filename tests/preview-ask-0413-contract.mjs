// 0.4.13 预览/ask/deco 修复契约：真跑 deliverables 提取/merge
// 与 ChatView ask 编解码，并核对自动刷新/meta/typing/deco 接线。
import { readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};
const src = (rel) => readFileSync(`${ROOT}/${rel}`, 'utf8');
const deliverTsx = src('app/src/components/Deliverables.tsx');
const chatTsx = src('app/src/components/ChatView.tsx');
const appTsx = src('app/src/App.tsx');
const glass = src('app/src/styles/glass.css');

// --- 真跑 deliverables.ts ---
// 编译产物放 tests 下临时目录（/tmp 可能被占满），跑完自清理
const tmpBase = `${ROOT}/tests/.tmp-preview-ask-0413`;
const outDir = `${tmpBase}/compiled`;
rmSync(tmpBase, { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/deliverables.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const require2 = createRequire(`${ROOT}/app/package.json`);
const deliv = require2(`${outDir}/deliverables.js`);
const ex = deliv.extractPaths;

// 1) 预览真 70vw 去 1100 封顶
check('viewer width:70vw 无 1100 封顶',
  /\.deliver-viewer\{[^}]*width:70vw;height:70vh/.test(glass)
  && !glass.includes('min(70vw,1100px)'));

// 3) EXT 与路由统一：新扩展名提取 + 分类表路由
for (const f of ['a.ods', 'a.rtf', 'a.tif', 'a.tiff', 'a.xlsm',
  'a.mkv', 'a.avif', 'a.epub', 'a.exe', 'a.msi', 'a.rar', 'a.7z',
  'a.gz', 'a.tar.gz', 'a.doc', 'a.ppt']) {
  check(`提取 ${f}`, ex(`交付 ${f}`).includes(f), ex(`交付 ${f}`).join(','));
}
for (const ext of ['ods', 'rtf', 'tif', 'xlsm', 'epub']) {
  check(`路由 doc: ${ext}`, deliv.DOC_EXTS.includes(ext));
}
check('epub 不再走 archive', !deliv.ARCHIVE_EXTS.includes('epub'));
check('路由 video: mkv', deliv.VIDEO_EXTS.includes('mkv'));
check('路由 image: avif', deliv.IMG_EXTS.includes('avif'));
for (const ext of ['exe', 'msi', 'rar', '7z', 'gz', 'tar.gz']) {
  check(`路由 meta: ${ext}`, deliv.META_EXTS.includes(ext));
}
check('meta 卡渲染+下载/复制不死路',
  deliverTsx.includes("kind: 'meta'")
  && deliverTsx.includes("viewer.kind === 'meta'")
  && deliverTsx.includes('META_LABEL')
  && !deliverTsx.includes('是二进制文件，软件内看不了原文；用'));
check('meta 不整读且在超限判断前',
  deliverTsx.indexOf('META_EXTS.includes(ext)')
  < deliverTsx.indexOf('knownSize > PREVIEW_MAX_BYTES'));
check('Deliverables 路由表来自 lib 真源',
  deliverTsx.includes("from '../lib/deliverables'")
  && deliverTsx.includes('DOC_EXTS') && deliverTsx.includes('META_EXTS')
  && !/const DOC_EXTS =/.test(deliverTsx));
check('mkv/avif MIME 修正', deliverTsx.includes("mkv: 'video/x-matroska'")
  && deliverTsx.includes("avif: 'image/avif'"));

// 3) 无扩展名白名单
let p = ex('更新了 README 和 Makefile 与 LICENSE-MIT，另见 README.md');
check('白名单 README/Makefile/LICENSE-MIT',
  p.includes('README') && p.includes('Makefile')
  && p.includes('LICENSE-MIT') && p.includes('README.md'), p.join(','));
check('小写 license/readme 不误报',
  ex('license 是普通词，readme 也是').length === 0);
check('hasDeliverableExt 白名单',
  deliv.hasDeliverableExt('README') && deliv.hasDeliverableExt('Makefile')
  && !deliv.hasDeliverableExt('notes') && !deliv.hasDeliverableExt('a.tmp'));
check('无扩展名走文本路由（extOf 返回空）',
  deliverTsx.includes("return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';"));

// 4) PATH_RE ()+#[] 全角括号 / file:// 盘符 / 空格路径
p = ex('交付 报告(1).pdf 和 报告+终版.pdf、报告#2.pdf、报告[终版].pdf、报告（终版）.pdf、【报告】.pdf');
check('()+#[]全角括号文件名整段提取',
  ['报告(1).pdf', '报告+终版.pdf', '报告#2.pdf', '报告[终版].pdf',
    '报告（终版）.pdf', '【报告】.pdf'].every((f) => p.includes(f)),
  p.join(','));
p = ex('见 file:///C:/Users/a/报告.pdf 与 file://host/share/a.pdf');
check('file:// 盘符与 UNC 归一',
  p.includes('C:/Users/a/报告.pdf') && p.includes('//host/share/a.pdf'),
  p.join(','));
p = ex('见 file:///C:/My Docs/报告(1).pdf 请查收');
check('file:// 空格路径', p.length === 1 && p[0] === 'C:/My Docs/报告(1).pdf', p.join(','));
p = ex('路径 C:\\My Docs\\报告.pdf 好了');
check('盘符空格路径', p.includes('C:\\My Docs\\报告.pdf'), p.join(','));
p = ex('做好了 out/我的 报告 终版.pdf 请查收');
check('目录锚定空格路径', p.includes('out/我的 报告 终版.pdf'), p.join(','));
p = ex('做好了 报告 8A.pdf');
check('裸空格文件名剥散文首块', p.length === 1 && p[0] === '报告 8A.pdf', p.join(','));
p = ex('the report.pdf is done');
check('英文散文不吞词', p.length === 1 && p[0] === 'report.pdf', p.join(','));
p = ex('交付 a.ods b.rtf c.tif');
check('空格分隔文件串不连吞',
  p.length === 3 && p.includes('a.ods') && p.includes('b.rtf'), p.join(','));
check('canonical file:// 盘符同键',
  deliv.canonicalPathKey('file:///C:/ws/a.pdf')
  === deliv.canonicalPathKey('c:\\ws\\a.pdf'));

// 5) merge 相对路径多候选保全
let merged = deliv.mergeDeliverables(
  [{ path: 'out/a.pdf', name: 'a.pdf', desc: 'm', mtime: 2 }],
  [{ path: '/ws/out/a.pdf', name: 'a.pdf', desc: 's', mtime: 3 },
   { path: '/other/out/a.pdf', name: 'a.pdf', desc: 's', mtime: 4 }]);
check('相对路径多候选全保留、含糊卡撤下',
  merged.length === 2
  && merged.every((d) => d.path.startsWith('/')),
  JSON.stringify(merged.map((d) => d.path)));
merged = deliv.mergeDeliverables(
  [{ path: 'out/a.pdf', name: 'a.pdf', desc: 'm', mtime: 2 }],
  [{ path: '/ws/out/a.pdf', name: 'a.pdf', desc: 's', mtime: 3 }]);
check('相对路径单候选并入并升级真实路径',
  merged.length === 1 && merged[0].path === '/ws/out/a.pdf'
  && merged[0].desc === 'm');
merged = deliv.mergeDeliverables(
  [{ path: 'out/a.pdf', name: 'a.pdf', desc: '', mtime: 2 },
   { path: 'x/out/a.pdf', name: 'a.pdf', desc: '', mtime: 2 }],
  [{ path: '/ws/x/out/a.pdf', name: 'a.pdf', desc: '', mtime: 3 }]);
check('后缀命中取最长不顺带吞另一相对卡',
  merged.length === 2 && merged.some((d) => d.path === 'out/a.pdf'),
  JSON.stringify(merged.map((d) => d.path)));

// 2) 全类型签名变化自动刷新
check('无 stale 只提示逻辑',
  !deliverTsx.includes('setStale') && !deliverTsx.includes('文件已更新，点刷新'));
check('音视频保进度 capture/restore',
  deliverTsx.includes('captureMedia()')
  && deliverTsx.includes('onLoadedMetadata')
  && deliverTsx.includes('mediaRestoreRef'));
check('frame 换 src 强制重载', deliverTsx.includes('<iframe key={viewer.stamp}'));
check('doc 重读强制重挂载',
  deliverTsx.includes('className="preview-doc" key={viewer.stamp}'));
check('内容没变不重绘 sameSrc', deliverTsx.includes('const sameSrc'));

// 6) childMsgs 版本失效重拉
check('childMsgs 带 updated 版本',
  deliverTsx.includes('childMsgs[x.id]?.updated')
  && deliverTsx.includes('msgs: r.value.messages, updated: r.value.updated'));
check('store 已加载消息不被缓存盖',
  deliverTsx.includes('!x.loaded\n    && x.messages.length === 0 && childMsgs[x.id]'));

// 7) fileMeta 用 workPath
check('fileMeta 父目录按 workPath 解析',
  deliverTsx.includes('parentDirOf(file.path, workPath)')
  && deliverTsx.includes('resolvePath(file.path, workPath)'));

// 8) App 传 typing / 流式未闭合 ask 隐藏 / ask key 消息身份
check('App 传 typing+busy+sessionId',
  appTsx.includes('typing={s.busy && !!session && s.generatingId === session.id}')
  && appTsx.includes('busy={s.busy}')
  && appTsx.includes('sessionId={session?.id ?? null}'));
check('ask key 用内容哈希+出现序号不用created',
  chatTsx.includes('key={identity}')
  && chatTsx.includes(':ask:${hash}:${n}'));
check('10) askKey 拼 sessionId（经 identity）',
  chatTsx.includes('askKeyOf(asks, identity)'));

// --- 真跑 ask 编解码（抽 ChatView 段编译） ---
const seg = chatTsx.slice(
  chatTsx.indexOf('function parseAsk'),
  chatTsx.indexOf('function MessageBody'))
  + chatTsx.slice(chatTsx.indexOf('const ASK_DATA_RE'),
    chatTsx.indexOf('/** 目录条目文案'));
const askDir = `${tmpBase}/ask`;
mkdirSync(askDir, { recursive: true });
writeFileSync(`${askDir}/ask.ts`,
  'interface AskQ { q: string; options: string[] }\n'
  + 'interface Message { role: string; text: string }\n'
  + seg
  + '\nexport { encodeAskAnswer, decodeAskAnswer, stripAskData,'
  + ' stripUnclosedAsk, resolveAskCards };\n');
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  `${askDir}/ask.ts`, '--outDir', `${askDir}/out`,
  '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck',
], { stdio: 'pipe' });
const ask = require2(`${askDir}/out/ask.js`);

// 9) 结构化编码：选项含、/题面换行/同题面/补充换行，展示不变
const asks = [
  { q: '选哪个\n（可多选）', options: ['甲、乙', '丙'] },
  { q: '选哪个\n（可多选）', options: ['甲、乙', '丙'] },
];
const encoded = ask.encodeAskAnswer(asks,
  { 0: ['甲、乙'], 1: ['丙'] },
  { 0: '补充第一行\n补充第二行', 1: '' });
check('展示行不变（数据行摘掉后与旧格式一致）',
  ask.stripAskData(encoded) === asks.map((a, i) => {
    const parts = i === 0 ? ['甲、乙', '补充第一行\n补充第二行'] : ['丙'];
    return `${a.q} —— 我选：${parts.join('、')}`;
  }).join('\n'), ask.stripAskData(encoded));
const askMsg = (qs) => ({ role: 'assistant',
  text: '```ask\n' + JSON.stringify({ questions: qs }) + '\n```' });
let hist = ask.resolveAskCards(
  [askMsg(asks), { role: 'user', text: encoded }], 's1').get(0)?.historyAnswer;
check('结构化回填：、选项/换行题面/同题面各归各份/补充换行',
  hist && hist.picked[0].join() === '甲、乙'
  && hist.picked[1].join() === '丙'
  && hist.custom[0] === '补充第一行\n补充第二行',
  JSON.stringify(hist));
hist = ask.resolveAskCards(
  [askMsg([{ q: '同题', options: ['A', 'B'] },
    { q: '同题', options: ['A', 'B'] }]),
   { role: 'user', text: '同题 —— 我选：A\n同题 —— 我选：B' }],
  's1').get(0)?.historyAnswer;
check('旧格式同题面顺序消费',
  hist && hist.picked[0].join() === 'A' && hist.picked[1].join() === 'B',
  JSON.stringify(hist));
check('别的卡的结构化答案不误认',
  !ask.resolveAskCards(
    [askMsg([{ q: '别的题', options: ['A', 'B'] }]),
     { role: 'user', text: encoded }], 's1').get(0)?.historyAnswer);
check('流式未闭合 ask 隐藏',
  ask.stripUnclosedAsk('前文\n```ask\n{"questions":[{"q":"选')
    === '前文'
  && ask.stripUnclosedAsk('前文\n```ask\n{}\n```\n后文')
    .includes('```ask'));

// 11) deco 入场+sheen 合并、删 new-btn::before 垫层
check('left-panel 入场与 sheen 同列 animation',
  /\.left-panel\{animation:left-panel-in [^}]*deco-sheen/.test(glass));
check('入场 play-state running 不被 sheen 暂停冻住',
  glass.includes('.left-panel{animation-play-state:running,paused}'));
check('new-btn::before 垫层已删',
  !glass.includes('.left-panel .new-btn::before'));

rmSync(tmpBase, { recursive: true, force: true });
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
