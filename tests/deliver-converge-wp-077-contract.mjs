// 0.7.7 A路契约：交付收敛（默认只交付最终产物一个、中间
// 文件进工作区不出卡、显式 final/明说多交付才多出卡）+ WP
// 像样（题面/关键点/逐步执行验证链/flag验证，解出未解都
// 成文、卡步定位、不编造）。直引 .ts 纯函数真跑。
import { readFileSync } from 'node:fs';
import { processDeliveries, wantsMultipleDeliveries, isIntermediateName }
  from '../app/src/lib/deliverFile.ts';
import {
  deliverablesOf, mergeDeliverables, isIntermediateDeliverable,
  convergeDeliverables,
} from '../app/src/lib/deliverables.ts';
import { generateWriteup, renderWriteupMarkdown, wpStatusLine }
  from '../app/src/lib/writeup.ts';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};
const written = new Map();
const writer = {
  writeText: async (path, content) => {
    written.set(path, content);
    return { bytes: Buffer.byteLength(content) };
  },
  writeBase64: async (path, b64) => {
    const buf = Buffer.from(b64, 'base64');
    written.set(path, buf);
    return { bytes: buf.length };
  },
};
const blk = (name, desc, body, extra = '') =>
  `\`\`\`\`deliver filename="${name}" desc="${desc}"${extra}\n${body}\n\`\`\`\``;

// 1 多块默认只交付最终一个：WP 胜出，脚本/日志/中间报告进中间目录
written.clear();
let r = await processDeliveries([
  '解完了。',
  blk('solve.py', '求解脚本', 'print(1)'),
  blk('run.log', '运行日志', 'log line'),
  blk('分析报告.md', '中间分析', '# 分析'),
  blk('WP-xor.md', 'WP 最终交付', '# WP'),
].join('\n\n'), '/ws', writer);
check('多块只交付一个最终产物', r.files.length === 1
  && r.files[0].name === 'WP-xor.md', JSON.stringify(r.files));
check('中间文件真进工作区中间目录', r.intermediates.length === 3
  && written.has('/ws/.memchain-intermediate/solve.py')
  && written.has('/ws/.memchain-intermediate/run.log'));
check('中间文件不出卡不刷屏（一行计数）',
  (r.text.match(/\[\[交付文件\|/g) ?? []).length === 1
  && r.text.includes('中间文件 3 个已存工作区')
  && !r.text.includes('print(1)'));
check('flag 文件优先于脚本', await (async () => {
  const x = await processDeliveries(
    [blk('exp.py', '脚本', 'x'), blk('flag.txt', 'flag', 'flag{a}')].join('\n'),
    '/ws', writer);
  return x.files[0]?.name === 'flag.txt' && x.intermediates.length === 1;
})());

// 2 显式 final / 明说多交付 / 单块脚本：照单全收
r = await processDeliveries([
  blk('作品1.pptx', '第1套', '## 一', ' final="1"'),
  blk('作品2.pptx', '第2套', '## 二', ' final="1"'),
  blk('草稿.md', '草稿', 'draft'),
].join('\n'), '/ws', writer);
check('final 标记多交付、未标进中间', r.files.length === 2
  && r.intermediates.length === 1);
r = await processDeliveries(
  [blk('a.docx', '甲', '# 甲'), blk('b.docx', '乙', '# 乙')].join('\n'),
  '/ws', writer, { allowMultiple: true });
check('allowMultiple 全交付', r.files.length === 2);
r = await processDeliveries(blk('solve.py', '你要的脚本', 'print(2)'),
  '/ws', writer);
check('单块脚本照常交付（明说要的不拦）', r.files.length === 1
  && r.files[0].path === '/ws/solve.py');
check('明说多交付识别', wantsMultipleDeliveries('做10套PPT文件分别交付')
  && wantsMultipleDeliveries('给我一套文件')
  && !wantsMultipleDeliveries('把全部中间文件打包给我')
  && !wantsMultipleDeliveries('解出 flag 给我 WP'));
check('中间判定不误杀最终', isIntermediateName('solve.py')
  && isIntermediateName('debug.log')
  && !isIntermediateName('WP-题.md')
  && !isIntermediateName('flag.txt')
  && !isIntermediateName('申报书.docx'));

// 3 产物卡：正文提及中间文件不出卡，标记豁免，多版本只留最新
const marker = (name, path) => `[[交付文件|${encodeURIComponent(name)}|`
  + `${encodeURIComponent('最终交付')}|${encodeURIComponent(path)}]]`;
const sessions = [{
  id: 's1', parent: null, title: '题', created: 1, updated: 9,
  messages: [
    { role: 'assistant', created: 2, text:
      '中间产物 solve.py、run.log、分析报告.md 都在工作区；'
      + '最终 WP-xor.md 已交付 ' + marker('WP-xor.md', '/ws/WP-xor.md') },
    { role: 'assistant', created: 3, text:
      '旧版 报告-v1.docx，新版 报告-终版.docx ' + marker('报告-终版.docx', '/ws/报告-终版.docx') },
    { role: 'assistant', created: 4, text:
      '你要的脚本 ' + marker('solve.py', '/ws/solve.py') },
  ],
}];
const cards = deliverablesOf(sessions, 's1');
const names = cards.map((c) => c.name);
check('卡片只显最终（中间提及过滤）', names.includes('WP-xor.md')
  && !names.includes('run.log') && !names.includes('分析报告.md'),
  names.join(','));
check('标记豁免：明说要的脚本出卡', names.includes('solve.py'));
check('多版本收敛只留终版', names.includes('报告-终版.docx')
  && !names.includes('报告-v1.docx'));
const merged = mergeDeliverables(cards, [
  { path: '/ws/exp.py', name: 'exp.py', desc: '本对话期间产生', mtime: 10 },
  { path: '/ws/定稿.pdf', name: '定稿.pdf', desc: '本对话期间产生', mtime: 11 },
  { path: '/ws/.memchain-intermediate/solve.py', name: 'solve.py',
    desc: '本对话期间产生', mtime: 12 },
]);
check('扫描并入只认最终产物', merged.some((d) => d.name === '定稿.pdf')
  && !merged.some((d) => d.name === 'exp.py')
  && merged.filter((d) => d.name === 'solve.py').length === 1);
check('编号套件不被版本收敛误杀', convergeDeliverables([
  { path: '/ws/作品1.pptx', name: '作品1.pptx', desc: '', mtime: 1 },
  { path: '/ws/作品2.pptx', name: '作品2.pptx', desc: '', mtime: 2 },
]).length === 2);
check('中间路径判定', isIntermediateDeliverable('/ws/.memchain-intermediate/a.md')
  && !isIntermediateDeliverable('/ws/WP-a.md'));

// 4 WP 未解：结论/关键点/验证链/卡步/缺口，不编造
const boardUnsolved = {
  seq: 5,
  facts: [
    { id: 0, text: 'Crypto 题附件 chall.py 逐字节异或求 flag', source: '题面', evidence: null },
    { id: 1, text: '变换是逐字节异或单字节密钥', source: 'explore1', evidence: 'grep 命中 def transform' },
    { id: 2, text: '猜测密钥 0x5a', source: 'explore2', evidence: null },
    { id: 3, text: '0x5a 提交 wrong', source: 'explore2', evidence: '提交返回 wrong', refuted: true },
  ],
  intents: [
    { id: 0, text: '定位变换函数', refs: [1], source: 'reason', eliminated: null, claimedBy: null, done: true, doneBy: 'explore1' },
    { id: 1, text: '爆破密钥还原明文并验证', refs: [1], source: 'reason', eliminated: null, claimedBy: 'explore1', done: false, doneBy: null },
    { id: 2, text: '无依据的方向', refs: [], source: 'reason', eliminated: null, claimedBy: null, done: false, doneBy: null },
  ],
  hints: [], rejected: [], goal: null,
};
const trace = [{ kind: 'tool', text: '$ python3 chall.py --check\ntransform 已定位，输出 0x5a 候选' }];
let wp = generateWriteup({ title: 'xor', board: boardUnsolved, trace });
const sec = (id) => wp.find((s) => s.id === id)?.body ?? '';
check('WP未解结论先行+卡步', sec('triage').includes('未解出')
  && sec('triage').includes('卡步 I1') && sec('triage').includes('chall.py'));
check('WP关键点带证据', sec('keypoints').includes('关键点（F1）')
  && sec('keypoints').includes('grep'));
check('验证链逐步对证', sec('chain').includes('步骤 1 · I0')
  && sec('chain').includes('[已对证]')
  && sec('chain').includes('步骤 2 · I1')
  && sec('chain').includes('[卡步]'));
check('推导缺口明示不跳步', sec('chain').includes('[推导缺口]')
  && sec('chain').includes('I2 无引用事实'));
check('卡步定位对不上证据', sec('chain').includes('卡步定位：卡在 I1')
  && sec('chain').includes('对不上的证据'));
check('工具步骤带实测输出', sec('steps').includes('python3 chall.py')
  && sec('steps').includes('实测输出：transform 已定位'));
check('未解不编造flag/提交', sec('verify').includes('尚未拿到 flag')
  && sec('verify').includes('提交结果：未记录')
  && sec('flag').includes('尚未拿到'));
check('卡点段给下一步执行', sec('open').includes('卡点：I1')
  && sec('open').includes('不要跳步'));
check('状态行可读', wpStatusLine(wp).includes('未解出'));

// 5 WP 已解：flag形态/验证/复现/提交，默认不带全文
const FLAG = 'flag{xor_is_not_crypto_2026}';
const boardSolved = {
  ...boardUnsolved, seq: 9,
  facts: [...boardUnsolved.facts,
    { id: 4, text: `爆破得明文 ${FLAG} 往返验证通过`, source: 'explore1',
      evidence: '$ python3 solve.py 输出明文，往返验证一致，提交正确' }],
  intents: boardUnsolved.intents.map((i) => i.id === 1
    ? { ...i, done: true, doneBy: 'explore1', claimedBy: null } : i),
  goal: { who: 'explore1', text: `已解出 ${FLAG}`, refs: [1, 4] },
};
wp = generateWriteup({ title: 'xor', board: boardSolved, trace });
const md = renderWriteupMarkdown('xor', wp);
check('WP已解结论+形态', sec('triage').includes('已解出')
  && sec('verify').includes('flag{xo…26}'));
check('WP已解验证链终步对证', sec('chain').includes('终步 · 目标达成')
  && sec('chain').includes('无卡步'));
check('WP复现命令+提交结果有据', sec('verify').includes('python3 solve.py')
  && sec('verify').includes('提交通过'));
check('WP默认不带flag全文', !md.includes(FLAG));
check('WP导出头带状态', md.includes('> 结论：已解出'));

// 6 接线：提示词与底部条收敛
const routes = readFileSync(new URL('../memchain-core/src/routes.rs', import.meta.url), 'utf8');
check('core交付规范收敛+验证链', routes.includes('交付收敛：默认只交付最终产物一个')
  && routes.includes('逐步执行验证链'));
const strip = readFileSync(new URL('../app/src/components/Deliverables.tsx', import.meta.url), 'utf8');
check('底部条只显最新最终一个', strip.includes('files.slice(0, 1)'));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
