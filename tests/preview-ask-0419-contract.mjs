// 0.4.19 交付/预览/ask 缺陷契约：真跑 deliverables 提取
// （WeakMap 缓存/长 token/扩展名截断）与 ChatView ask 解析
// （外层围栏/缩进示例不占 identity），并核对 hook 单例化、
// hidden 不跑、生成结束重扫重校验、底部条 key 接线。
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
const deliverTs = src('app/src/lib/deliverables.ts');
const chatTsx = src('app/src/components/ChatView.tsx');
const pluginsTsx = src('app/src/components/PluginsPanel.tsx');
const rightTsx = src('app/src/components/RightPanes.tsx');

const tmpBase = `${ROOT}/tests/.tmp-preview-ask-0419`;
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

execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/deliverables.ts', 'src/lib/types.ts',
  '--outDir', `${tmpBase}/compiled`, '--module', 'commonjs',
  '--target', 'es2022', '--esModuleInterop', '--skipLibCheck',
  '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const deliv = require2(`${tmpBase}/compiled/deliverables.js`);
const ex = deliv.extractPaths;

// --- 1) P0 性能：逐消息 WeakMap 缓存 + 长 token 不冻 ---
const msg = { role: 'assistant', text: '交付 报告.pdf 和 out/说明.md' };
const first = deliv.extractPathsOfMessage(msg);
check('缓存命中同引用不重扫', deliv.extractPathsOfMessage(msg) === first
  && first.join(',') === '报告.pdf,out/说明.md', first.join(','));
msg.text = '交付 新报告.pdf';
check('同对象 text 变化缓存失效',
  deliv.extractPathsOfMessage(msg).join(',') === '新报告.pdf');
const tail1 = { role: 'assistant', text: '交付 a.pdf' };
const tail2 = { role: 'assistant', text: '交付 a.pdf 和 b.pdf' };
check('流式尾条新对象重提取',
  deliv.extractPathsOfMessage(tail1).join(',') === 'a.pdf'
  && deliv.extractPathsOfMessage(tail2).join(',') === 'a.pdf,b.pdf');
check('deliverablesOf 走逐消息缓存',
  deliverTs.includes('extractPathsOfMessage(m)')
  && deliverTs.includes('new WeakMap'));
check('SPACE_CHUNK 限长 128', deliverTs.includes('{1,128}'));
let t0 = Date.now();
const blobOut = ex(`数据 ${'A'.repeat(200000)}\n交付 报告.pdf`);
const blobMs = Date.now() - t0;
check('200k 长 token 不冻且真文件照提取',
  blobOut.join(',') === '报告.pdf' && blobMs < 2000,
  `${blobMs}ms ${blobOut.join(',')}`);
t0 = Date.now();
const cjkOut = ex('这是正文内容，用来测试长行提取性能。'.repeat(3000)
  + '交付 报告.pdf');
check('超长中文行不冻且真文件照提取',
  cjkOut.includes('报告.pdf') && Date.now() - t0 < 2000,
  `${Date.now() - t0}ms ${cjkOut.join(',')}`);

// hook 单例化/useMemo/hidden 不跑接线
check('baseAll useMemo', /const baseAll = useMemo\(/.test(deliverTsx));
check('useDeliverables enabled 门控',
  deliverTsx.includes('export function useDeliverables(enabled = true)')
  && deliverTsx.includes('enabled ? deliverablesOf(effective, rootId)')
  && deliverTsx.includes('if (!enabled || !needKey')
  && deliverTsx.includes('if (!enabled || !rootId')
  && deliverTsx.includes('if (!enabled || !baseKey'));
check('三处实例共享扫描/校验/子消息请求',
  deliverTsx.includes("sharedOnce(`child:${needKey}`")
  && deliverTsx.includes('sharedOnce(scanKey')
  && deliverTsx.includes('sharedOnce(`verify:${baseKey}|${workPath}|${genEpoch}`'));
check('插件页 hidden 不跑', pluginsTsx.includes('<BuiltinSection active={tab === \'builtin\'} />')
  && pluginsTsx.includes("useDeliverables(active && s.panel === 'plugins')"));
check('右栏文件页 hidden 不跑',
  rightTsx.includes("useDeliverables(s.rightTab === 'files')"));

// --- 2) 生成结束重扫+重校验（msgCount 不变也跑）---
check('busy/generatingId 下降沿递增 epoch',
  deliverTsx.includes('const genActive = s.busy || !!s.generatingId')
  && deliverTsx.includes('if (prevGenRef.current && !genActive) setGenEpoch'));
check('扫描 effect 依赖 genEpoch',
  deliverTsx.includes('[enabled, rootId, created, workPath, s.conn, msgCount, genEpoch]'));
check('校验 effect 依赖 genEpoch',
  deliverTsx.includes('[enabled, baseKey, workPath, s.conn, genEpoch]'));
check('scanKey 含 genEpoch 不吃旧缓存',
  deliverTsx.includes('`|${genEpoch}|${until}|`'));

// --- 4) 扩展名后缀截断 ---
check('a.pdf.bak 不截成 a.pdf', ex('交付 a.pdf.bak').length === 0,
  ex('交付 a.pdf.bak').join(','));
check('out/.env.local 全名', ex('见 out/.env.local').join(',') === 'out/.env.local',
  ex('见 out/.env.local').join(','));
check('裸 .env.local 全名', ex('配置 .env.local').join(',') === '.env.local');
check('.env.local 白名单+可交付判定',
  deliv.isNoExtDeliverable('.env.local')
  && deliv.hasDeliverableExt('.env.local'));
check('report.pdf.exe 取 .exe 不回退',
  ex('交付 report.pdf.exe').join(',') === 'report.pdf.exe');
check('a.tar.gz 整段', ex('交付 a.tar.gz').join(',') === 'a.tar.gz');
check('a.gz.bak 不截断', ex('交付 a.gz.bak').length === 0);
check('句末句号 a.pdf. 仍认', ex('See a.pdf. Next').join(',') === 'a.pdf');
check('markdown 链接 a.pdf.bak 不截断', ex('[x](a.pdf.bak)').length === 0);
check('盘符路径 a.pdf.bak 不截断',
  ex('C:\\docs\\a.pdf.bak').length === 0);
check('.env 与 config.env 不回归',
  ex('配置 .env 和 config.env').join(',') === '.env,config.env');
for (const head of ['已生成', '已完成', '见']) {
  check(`PROSE_HEAD ${head} 不吞进文件名`,
    ex(`${head} 报告.pdf`).join(',') === '报告.pdf',
    ex(`${head} 报告.pdf`).join(','));
}
check('extOf 白名单点文件走文本预览',
  deliverTsx.includes('if (isNoExtDeliverable(name)) return \'\';'));

// 底部条 key 带 session/workPath
check('底部条 key 带 session+workPath+canonical',
  deliverTsx.includes('key={`${session?.id ?? \'\'}\\u0000${workPath}\\u0000${canonicalPathKey(f.path)}`}'));

// --- 3) ask 外层围栏/缩进示例不成卡 ---
const parseSeg = chatTsx.slice(chatTsx.indexOf('function parseAsk('),
  chatTsx.indexOf('function MessageBody('));
const askSeg = chatTsx.slice(chatTsx.indexOf('const ASK_DATA_RE'),
  chatTsx.indexOf('/** 目录条目文案'));
const ask = compile('ask',
  'interface AskQ { q: string; options: string[] }\n'
  + 'interface Message { role: string; text: string; created?: number }\n'
  + parseSeg + askSeg,
  'parseAsk, stripUnclosedAsk, resolveAskCards');
const Q = [{ q: '选哪个', options: ['甲', '乙'] }];
const block = '```ask\n' + JSON.stringify({ questions: Q }) + '\n```';

let r = ask.parseAsk('示例：\n````markdown\n' + block + '\n````\n以上是示例');
check('````markdown 内嵌 ask 示例不成卡',
  r.asks.length === 0 && r.clean.includes('```ask')
  && r.clean.includes('以上是示例'), JSON.stringify(r));
r = ask.parseAsk('~~~\n' + block + '\n~~~');
check('~~~ 围栏内 ask 示例不成卡', r.asks.length === 0, JSON.stringify(r));
r = ask.parseAsk('    ' + block.replace(/\n/g, '\n    '));
check('4 空格缩进 ask 不成卡', r.asks.length === 0, JSON.stringify(r));
r = ask.parseAsk('\t' + block.replace(/\n/g, '\n\t'));
check('Tab 缩进 ask 不成卡', r.asks.length === 0, JSON.stringify(r));
r = ask.parseAsk('````markdown\n' + block + '\n````\n真问题：\n' + block);
check('示例后真 ask 只出一张卡', r.asks.length === 1
  && r.asks[0].q === '选哪个', JSON.stringify(r.asks));
r = ask.parseAsk('```code``` 然后\n' + block);
check('同行代码段不误入围栏吞真 ask', r.asks.length === 1, JSON.stringify(r));
r = ask.parseAsk('  ' + block.replace(/\n/g, '\n  '));
check('2 空格缩进顶层 ask 仍成卡', r.asks.length === 1, JSON.stringify(r));
r = ask.parseAsk('```js\nconst x = 1;\n```\n' + block);
check('普通代码块后真 ask 成卡', r.asks.length === 1, JSON.stringify(r));
// 示例不占 identity 序号：示例消息无卡，真卡序号从 0 起
const cards = ask.resolveAskCards([
  { role: 'assistant', text: '````markdown\n' + block + '\n````' },
  { role: 'assistant', text: block },
], 'sess1');
check('示例不占 identity 序号',
  cards.size === 1 && cards.get(1).identity.endsWith(':0'),
  [...cards.values()].map((c) => c.identity).join(','));
// 流式隐藏同口径
check('流式示例 ask 不隐藏后续正文',
  ask.stripUnclosedAsk('````markdown\n```ask\n{"questions":[')
    .includes('```ask'));
check('流式真 ask 未闭合仍隐藏',
  ask.stripUnclosedAsk('前文\n```ask\n{"questions":[') === '前文');

rmSync(tmpBase, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
