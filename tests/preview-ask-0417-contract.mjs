// 0.4.17 预览/提问/磨砂审计修复契约：真跑 deliverables 提取、
// ChatView ask 解析/身份认领、Deliverables ZIP64 解析，
// 并核对 key/轮询/onError/meta 退避/MIME/glass 接线。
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
const rightTsx = src('app/src/components/RightPanes.tsx');
const apiTs = src('app/src/lib/api.ts');
const glass = src('app/src/styles/glass.css');

const tmpBase = `${ROOT}/tests/.tmp-preview-ask-0417`;
rmSync(tmpBase, { recursive: true, force: true });
mkdirSync(tmpBase, { recursive: true });
const require2 = createRequire(`${ROOT}/app/package.json`);
const compile = (name, code, exports) => {
  const dir = `${tmpBase}/${name}`;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}/${name}.ts`, code + `\nexport { ${exports} };\n`);
  execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
    `${dir}/${name}.ts`, '--outDir', `${dir}/out`,
    '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck',
  ], { stdio: 'pipe' });
  return require2(`${dir}/out/${name}.js`);
};

// --- 真跑 deliverables.ts ---
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/deliverables.ts', 'src/lib/types.ts',
  '--outDir', `${tmpBase}/compiled`, '--module', 'commonjs',
  '--target', 'es2022', '--esModuleInterop', '--skipLibCheck',
  '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const deliv = require2(`${tmpBase}/compiled/deliverables.js`);
const ex = deliv.extractPaths;

// 6) extractPaths Unicode 字符集不截断
for (const f of ['한국어보고서.pdf', 'café-rapport.pdf', 'icon@2x.png',
  'R&D报告.pdf', '报告—终版.pdf', '报告·终版.pdf', '写真ファイル.png']) {
  check(`提取不截断 ${f}`, ex(`交付 ${f}`).includes(f), ex(`交付 ${f}`).join(','));
}
check('.env 与 config.env 口径一致都出卡',
  ex('配置 .env 和 config.env').join() === '.env,config.env',
  ex('配置 .env 和 config.env').join(','));
check('out/.env 整段提取', ex('见 out/.env').includes('out/.env'));

// 3) 不可显扩展名降 META，仍可提取出卡
for (const ext of ['odt', 'odp', 'heic', 'heif', 'ppm', 'pgm',
  'avi', 'wmv', 'flv', 'wma', 'mid', 'midi']) {
  check(`路由 meta: ${ext}`, deliv.META_EXTS.includes(ext)
    && !deliv.DOC_EXTS.includes(ext) && !deliv.IMG_EXTS.includes(ext)
    && !deliv.VIDEO_EXTS.includes(ext) && !deliv.AUDIO_EXTS.includes(ext)
    && ex(`交付 a.${ext}`).includes(`a.${ext}`));
}
check('img/video/audio onError 回退元信息卡',
  (deliverTsx.match(/onError=\{mediaErrorFallback\}/g) || []).length === 3
  && deliverTsx.includes('mediaErrorFallback')
  && deliverTsx.includes('解码失败'));
for (const [ext, mime] of [['heic', 'image/heic'], ['jfif', 'image/jpeg'],
  ['xlsb', 'sheet.binary'], ['xltx', 'spreadsheetml.template'],
  ['fods', 'spreadsheet-flat-xml'], ['odt', 'opendocument.text'],
  ['odp', 'opendocument.presentation'], ['ogv', 'video/ogg'],
  ['avi', 'video/x-msvideo'], ['wmv', 'video/x-ms-wmv'],
  ['flv', 'video/x-flv'], ['3gp', 'video/3gpp'], ['mpg', 'video/mpeg'],
  ['aac', 'audio/aac'], ['opus', 'audio/opus'], ['wma', 'audio/x-ms-wma'],
  ['midi', 'audio/midi']]) {
  check(`MIME ${ext}`, apiTs.includes(`${ext}:`) || apiTs.includes(`'${ext}':`));
  check(`MIME 值 ${ext}`, apiTs.includes(mime));
}

// --- 真跑 ChatView ask 解析/身份/认领 ---
const parseSeg = chatTsx.slice(chatTsx.indexOf('function parseAsk('),
  chatTsx.indexOf('function MessageBody('));
const askSeg = chatTsx.slice(chatTsx.indexOf('const ASK_DATA_RE'),
  chatTsx.indexOf('/** 目录条目文案'));
const ask = compile('ask',
  'interface AskQ { q: string; options: string[] }\n'
  + 'interface Message { role: string; text: string; created?: number }\n'
  + parseSeg + askSeg,
  'parseAsk, encodeAskAnswer, decodeAskAnswer, stripUnclosedAsk, resolveAskCards');
const block = (qs, fence = '```ask') =>
  `${fence}\n${JSON.stringify({ questions: qs })}\n\`\`\``;
const Q = [{ q: '选哪个', options: ['甲', '乙'] }];

// 5) ask 解析容忍
let r = ask.parseAsk(`前文\n${block(Q, '```ask json')}\n后文`);
check('```ask json 可解析', r.asks.length === 1 && r.clean.includes('后文'));
r = ask.parseAsk(block([{ q: '选', options: ['用 ``` 包住', '普通'] }]));
check('选项含 ``` 不提前截断', r.asks.length === 1
  && r.asks[0].options[0] === '用 ``` 包住', JSON.stringify(r));
r = ask.parseAsk('前文\n```ask\n{"questions":[{"q":"选","options":["甲"');
check('未闭合块不裸露 JSON 且明示不完整',
  !r.clean.includes('questions') && r.notes.some((n) => n.includes('不完整')),
  JSON.stringify(r));
check('流式未闭合 ```ask json 隐藏',
  ask.stripUnclosedAsk('前文\n```ask json\n{"questions":[') === '前文');

// 1) 身份稳定：created/下标变化不漂移，已答重启不 变过期
const cardMsg = (created) => ({ role: 'assistant', text: block(Q), created });
let cards = ask.resolveAskCards([cardMsg(111)], 'sess1');
const identity = cards.get(0).identity;
check('identity 不含 created/下标', !identity.includes('111')
  && identity.startsWith('sess1:ask:'), identity);
const answer = ask.encodeAskAnswer(Q, { 0: ['甲'] }, {}, identity);
cards = ask.resolveAskCards([
  { role: 'user', text: '无关前置' },
  { role: 'assistant', text: '无关回复' },
  cardMsg(999999),
  { role: 'user', text: answer },
], 'sess1');
check('重启/插入无关消息后已答仍回填',
  cards.get(2)?.identity === identity
  && cards.get(2)?.historyAnswer?.picked[0]?.join() === '甲',
  JSON.stringify([...cards.values()]));

// 同内容两卡各归各份 + 旧身份认领最近未认领
const legacy = ask.encodeAskAnswer(Q, { 0: ['乙'] }, {}, 'sess1:3:12345');
cards = ask.resolveAskCards(
  [cardMsg(1), cardMsg(2), { role: 'user', text: legacy }], 'sess1');
check('旧身份按题面选项全等认领最近未认领卡',
  !cards.get(0).historyAnswer
  && cards.get(1).historyAnswer?.picked[0]?.join() === '乙',
  JSON.stringify([...cards.values()]));
const legacy2 = ask.encodeAskAnswer(Q, { 0: ['甲'] }, {}, 'sess1:0:111');
cards = ask.resolveAskCards([cardMsg(1), cardMsg(2),
  { role: 'user', text: legacy }, { role: 'user', text: legacy2 }], 'sess1');
check('第二条旧答案认领剩下的一张不串答',
  cards.get(0).historyAnswer?.picked[0]?.join() === '甲'
  && cards.get(1).historyAnswer?.picked[0]?.join() === '乙');
check('编码带 options 供全等校验',
  ask.decodeAskAnswer(answer).answers[0].options.join() === '甲,乙');

// 4) historyAnswer/askKey 同步接线
check('historyAnswer 后到回填 + askKey 变无存档清零',
  chatTsx.includes('histSig') && chatTsx.includes('syncedRef')
  && chatTsx.includes('setAnswered(true)')
  && chatTsx.includes('setPicked(sanitize(v?.picked))')
  && chatTsx.includes('setAnswered(!!v?.answered)'));

// 2) 预览卡 key / 轮询依赖 / file 变化关 viewer
check('右栏 key=sessionId+workPath+canonical',
  rightTsx.includes('canonicalPathKey(f.path)')
  && rightTsx.includes('${session.id}') && rightTsx.includes('${workPath}'));
check('轮询依赖补 workPath/readPath',
  deliverTsx.includes('[!!viewer, live, file.path, workPath, readPath]'));
check('file/workPath 变化关 viewer',
  deliverTsx.includes('fileKeyRef') && deliverTsx.includes('closeViewer()'));

// 7) meta 退避不整读 / 下载 stat / 复制解析路径 / 大包 range
check('silent meta 失败抛错退避不整读',
  deliverTsx.includes('if (silent && !meta)')
  && deliverTsx.includes('文件状态读不到'));
check('下载前 stat 不信缓存 size',
  deliverTsx.includes('const size = (await fileMeta())?.size ?? file.size'));
check('复制解析后路径', deliverTsx.includes('writeText(readPath)'));
check('大包未知大小走 range 以响应 total 为准',
  deliverTsx.includes('knownSize == null || knownSize > PREVIEW_MAX_BYTES')
  && deliverTsx.includes('fetchRange(path, 0, 1)')
  && deliverTsx.includes('total = tail.total'));
check('条目不全明示', deliverTsx.includes('目录条目不完整')
  && deliverTsx.includes('viewer.note'));

// --- 真跑 ZIP64 解析 ---
const zipSeg = deliverTsx.slice(deliverTsx.indexOf('/** ZIP64 extra field'),
  deliverTsx.indexOf('async function zipIcon('));
const centralSeg = deliverTsx.slice(deliverTsx.indexOf('function parseCentral('),
  deliverTsx.indexOf('/** 大包/未知大小'));
const zip = compile('zip',
  'interface ZipEntry { name: string; size: number; packed: number }\n'
  + zipSeg + centralSeg, 'parseZip, parseCentral');
const buildZip = ({ zip64Dir = false } = {}) => {
  const name = Buffer.from('big.bin');
  const extra = Buffer.alloc(4 + 24);
  extra.writeUInt16LE(0x0001, 0); extra.writeUInt16LE(24, 2);
  extra.writeBigUInt64LE(5000000000n, 4);
  extra.writeBigUInt64LE(4000000000n, 12);
  extra.writeBigUInt64LE(0n, 20);
  const cd = Buffer.alloc(46 + name.length + extra.length);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(0x800, 8);
  cd.writeUInt32LE(0xffffffff, 20);
  cd.writeUInt32LE(0xffffffff, 24);
  cd.writeUInt16LE(name.length, 28);
  cd.writeUInt16LE(extra.length, 30);
  cd.writeUInt32LE(0xffffffff, 42);
  name.copy(cd, 46); extra.copy(cd, 46 + name.length);
  const parts = [cd];
  if (zip64Dir) {
    const rec = Buffer.alloc(56);
    rec.writeUInt32LE(0x06064b50, 0);
    rec.writeBigUInt64LE(1n, 32);
    rec.writeBigUInt64LE(BigInt(cd.length), 40);
    rec.writeBigUInt64LE(0n, 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(cd.length), 8);
    parts.push(rec, loc);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(zip64Dir ? 0xffff : 1, 10);
  eocd.writeUInt32LE(zip64Dir ? 0xffffffff : cd.length, 12);
  eocd.writeUInt32LE(zip64Dir ? 0xffffffff : 0, 16);
  parts.push(eocd);
  return Buffer.concat(parts);
};
const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
let parsed = zip.parseZip(ab(buildZip()));
check('ZIP64 extra 真值 size/packed',
  parsed.entries[0].size === 5000000000
  && parsed.entries[0].packed === 4000000000 && parsed.total === 1,
  JSON.stringify(parsed.entries));
const z64buf = buildZip({ zip64Dir: true });
parsed = zip.parseZip(ab(z64buf));
check('EOCD64 locator/record 定位目录',
  parsed.entries.length === 1 && parsed.total === 1);
check('parseCentral ZIP64 extra',
  zip.parseCentral(ab(buildZip().subarray(0, 46 + 7 + 28)), 1)[0].size
    === 5000000000);

// 8) deco 环境结构 / reduced-transparency / 小窗预览
check('deco 背后环境明暗结构（body 环境层非旁垫层）',
  glass.includes('repeating-linear-gradient(115deg')
  && glass.includes('radial-gradient(420px 300px at 4% 12%'));
check('deco 本体 blur 保留', /backdrop-filter:blur\(44px\)/.test(glass));
check('reduced-transparency 磨砂带近实底',
  glass.includes('color-mix(in srgb,var(--panel) 94%,transparent)'));
check('小窗预览最小尺寸',
  glass.includes('.deliver-viewer{min-width:min(560px,94vw);min-height:min(440px,92vh)}')
  && glass.includes('@media (max-width:640px)'));

rmSync(tmpBase, { recursive: true, force: true });
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
