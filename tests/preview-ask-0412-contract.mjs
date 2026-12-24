// 0.4.12 预览/提问/磨砂修复契约：真跑 deliverables 提取与
// ChatView parseAsk 逻辑，并核对 Portal/token/MIME/sheen 接线。
import { readFileSync, rmSync } from 'node:fs';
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
const apiTs = src('app/src/lib/api.ts');
const glass = src('app/src/styles/glass.css');

// --- 真跑 deliverables.ts ---
const outDir = '/tmp/mc-preview-ask-0412/compiled';
rmSync(outDir, { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/deliverables.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const require2 = createRequire(`${ROOT}/app/package.json`);
const deliv = require2(`${outDir}/deliverables.js`);
const ex = deliv.extractPaths;

// 3. 扩展名真源：能预览的都能提取出卡
for (const f of ['a.webm', 'a.m4a', 'a.jar', 'a.epub', 'a.log',
  'a.yaml', 'a.yml', 'a.sh', 'a.tar.gz', 'a.mov', 'a.wav',
  'a.ogg', 'a.flac', 'a.bmp', 'a.ico', 'a.markdown', 'a.toml']) {
  check(`提取 ${f}`, ex(`交付 ${f}`).includes(f), ex(`交付 ${f}`).join(','));
}
// 4. 空格路径 / URL 编码不产假卡
let p = ex('做好了 [报告](%E6%8A%A5%E5%91%8A%208A.pdf)');
check('编码链接解码出真卡', p.includes('报告 8A.pdf'), p.join(','));
check('编码链接不产 8A.pdf 假卡', !p.includes('8A.pdf') && p.length === 1, p.join(','));
p = ex('做好了 [报告](<报告 8A.pdf>)');
check('尖括号空格路径', p.length === 1 && p[0] === '报告 8A.pdf', p.join(','));
p = ex('做好了 [报告]("报告 8A.pdf")');
check('引号空格路径(md)', p.length === 1 && p[0] === '报告 8A.pdf', p.join(','));
p = ex('文件在 "报告 8A.pdf" 里');
check('引号空格路径(裸)', p.length === 1 && p[0] === '报告 8A.pdf', p.join(','));
p = ex('[a](报告%208A.pdf) 和 报告 8A.pdf');
check('编码与未编码去重', p.filter((x) => x.endsWith('8A.pdf')).length === 1, p.join(','));
p = ex('网址 https://example.com/a.pdf 不算，本地 b.pdf 算');
check('网址不算交付', !p.some((x) => x.includes('example')) && p.includes('b.pdf'), p.join(','));
p = ex('交付 out/校园通.apk，版本 0.3.58.json 不是文件');
check('旧行为不回归', p.includes('out/校园通.apk') && !p.some((x) => x.includes('0.3.58')), p.join(','));

// 2. merge：workPath 全路径与消息相对路径同文件去重，同名异目录保留
const base = [{ path: 'out/a.pdf', name: 'a.pdf', desc: '', mtime: 2 }];
let merged = deliv.mergeDeliverables(base,
  [{ path: '/ws/out/a.pdf', name: 'a.pdf', desc: '', mtime: 3 }]);
check('扫描全路径与相对路径去重', merged.length === 1, JSON.stringify(merged.map((d) => d.path)));
merged = deliv.mergeDeliverables(base,
  [{ path: '/ws/other/a.pdf', name: 'a.pdf', desc: '', mtime: 3 }]);
check('同名不同目录都保留', merged.length === 2);
merged = deliv.mergeDeliverables(
  [{ path: 'a.pdf', name: 'a.pdf', desc: '', mtime: 2 }],
  [{ path: '/ws/a.pdf', name: 'a.pdf', desc: '', mtime: 3 }]);
check('裸文件名与扫描同名去重', merged.length === 1);
check('扫描 path 带 workPath 目录',
  /workPath\.replace\(\/\[\/\\\\\]\+\$\/, ''\)\}\/\$\{f\.name\}/.test(deliverTsx));

// 1. Portal + 70% 居中
check('viewer createPortal 到 body',
  deliverTsx.includes('createPortal(') && deliverTsx.includes('document.body'));
check('glass viewer fixed 70vw/70vh',
  /\.deliver-viewer\{position:fixed;z-index:200;[^}]*width:min\(70vw,1100px\);height:70vh/.test(glass));

// 3. MIME 表补齐
for (const [ext, mime] of [['webm', 'video/webm'], ['mov', 'video/quicktime'],
  ['m4v', 'video/x-m4v'], ['wav', 'audio/wav'], ['m4a', 'audio/mp4'],
  ['ogg', 'audio/ogg'], ['flac', 'audio/flac'], ['png', 'image/png'],
  ['jar', 'application/java-archive'], ['epub', 'application/epub+zip']]) {
  check(`MIME ${ext}`, apiTs.includes(`${ext}: '${mime}'`));
}

// 5. 加载竞态 token + 刷新错误入口
check('load token 递增与 alive 校验',
  deliverTsx.includes('++loadTokenRef.current')
  && (deliverTsx.match(/if \(!alive\(\)\)/g) ?? []).length >= 5);
check('关闭使旧加载失效',
  /const closeViewer = \(\) => \{\s*loadTokenRef\.current \+= 1;/.test(deliverTsx));
check('刷新走带错误提示入口',
  deliverTsx.includes('onClick={refreshViewer}')
  && deliverTsx.includes('刷新失败')
  && !deliverTsx.includes('void loadViewer()'));
check('静默轮询不插队手动加载',
  deliverTsx.includes("if (silent && loadingRef.current) return;"));

// 7. sheen 三层只动镜面层 + 图片尺寸缩放
check('deco-sheen 三层位置只动中间层',
  glass.includes('@keyframes deco-sheen{from{background-position:0 0,0% 0%,0 0}')
  && glass.includes('to{background-position:0 0,100% 60%,0 0}}'));
check('图片缩放改尺寸可滚动',
  deliverTsx.includes("width: `${zoom * 100}%`")
  && !deliverTsx.includes('transform: `scale(${zoom})`'));

// 8. GBK 回退 + 下载二进制
check('文本预览 UTF-8 严格失败回退 GBK',
  deliverTsx.includes("new TextDecoder('utf-8', { fatal: true })")
  && deliverTsx.includes("new TextDecoder('gbk')"));
check('GBK 字节真能解码',
  new TextDecoder('gbk').decode(new Uint8Array([0xD6, 0xD0, 0xCE, 0xC4])) === '中文');
check('下载走二进制不转码',
  !deliverTsx.includes('new Blob([d.content]'));

// 6. ask：抽出 parseAsk 真跑
const askSrc = chatTsx.slice(
  chatTsx.indexOf('function parseAsk'),
  chatTsx.indexOf('function MessageBody'))
  .replace('function parseAsk(text: string): { clean: string; asks: AskQ[]; notes: string[] }',
    'function parseAsk(text)')
  .replace(/: AskQ\[\]/g, '')
  .replace(/: string\[\]/g, '')
  .replace('as { questions?: unknown }', '')
  .replace(/\(x as AskQ\)/g, 'x')
  .replace('(o): o is string =>', '(o) =>');
const parseAsk = new Function(`${askSrc}; return parseAsk;`)();
const block = (qs) => '```ask\n' + JSON.stringify({ questions: qs }) + '\n```';
let r = parseAsk(`先问\n${block([{ q: '选哪个', options: ['A', 'B'] }])}\n再问\n${block([{ q: '第二题', options: ['C', 'D'] }])}`);
check('第二个 ask 块也解析不裸露 JSON',
  r.asks.length === 2 && !r.clean.includes('questions'), JSON.stringify(r));
r = parseAsk('前文\n```ask\n{坏json\n```\n后文');
check('坏 JSON 保留原文+提示',
  r.asks.length === 0 && r.clean.includes('{坏json') && r.notes.length >= 1,
  JSON.stringify(r));
r = parseAsk(block([1, 2, 3, 4].map((n) => ({ q: `题${n}`, options: ['A', 'B'] }))));
check('超 3 题截断有提示', r.asks.length === 3 && r.notes.some((n) => n.includes('4 道题')));
r = parseAsk(block([{ q: '多选', options: ['1', '2', '3', '4', '5', '6', '7'] }]));
check('超 6 选项截断有提示',
  r.asks[0].options.length === 6 && r.notes.some((n) => n.includes('7 个选项')));
r = parseAsk(block([{ q: '好题', options: ['A', 'B'] }, { q: '', options: [] }]));
check('坏题不吞好题且有提示', r.asks.length === 1 && r.notes.length >= 1);
check('仅 assistant 解析 ask',
  chatTsx.includes("askEnabled={m.role === 'assistant'}")
  && chatTsx.includes('askEnabled\n    ? parseAsk(text)'));
check('旧卡过期不可提交',
  chatTsx.includes('expired={i !== messages.length - 1}')
  && chatTsx.includes('const locked = answered || expired;')
  && chatTsx.includes('已过期'));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
