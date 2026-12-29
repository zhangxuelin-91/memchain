// 文件真交付契约：deliver 块落盘、docx/xlsx/pptx/pdf 真生成
// （LibreOffice 真打开转文本验）、拒绝话术救援、标记卡、失败明示。
import { readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};
const src = (rel) => readFileSync(`${ROOT}/${rel}`, 'utf8');
const tmp = '/tmp/memchain-deliver-0419';
rmSync(tmp, { recursive: true, force: true });
mkdirSync(`${tmp}/out`, { recursive: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/deliverFile.ts', '--outDir', `${tmp}/compiled`,
  '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck',
  '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const require2 = createRequire(`${ROOT}/app/package.json`);
const D = require2(`${tmp}/compiled/deliverFile.js`);

const written = new Map();
const writer = {
  writeText: async (path, content) => {
    written.set(path, Buffer.from(content, 'utf8'));
    return { bytes: Buffer.byteLength(content) };
  },
  writeBase64: async (path, b64) => {
    const buf = Buffer.from(b64, 'base64');
    written.set(path, buf);
    return { bytes: buf.length };
  },
};

// 1) txt 精确口径：5 汉字无换行（截图场景）
let r = await D.processDeliveries(
  '文件已交付。\n\n````deliver filename="5字.txt" desc="5个汉字"\n文档已交付\n````',
  '/ws', writer);
check('txt 落盘', written.get('/ws/5字.txt')?.toString() === '文档已交付'
  && written.get('/ws/5字.txt').length === 15);
check('消息换标记卡', r.text.includes('[[交付文件|')
  && !r.text.includes('deliver filename'));
const marks = D.extractDeliverMarkers(r.text);
check('标记解析出卡', marks.files.length === 1
  && marks.files[0].name === '5字.txt' && marks.files[0].path === '/ws/5字.txt'
  && !marks.clean.includes('交付文件|'));

// 2) docx/xlsx/pptx/pdf 真生成 + LibreOffice 打开
r = await D.processDeliveries([
  '````deliver filename="申报书.docx" desc="定稿" final="1"',
  '# 济职社区申报书', '## 背景', '正文**重点**内容。', '- 要点一', '- 要点二',
  '| 项目 | 金额 |', '|---|---|', '| 预算 | 2000 |', '````',
  '````deliver filename="统计.xlsx" desc="选题统计" final="1"',
  '姓名,专题,人数', '张三,手抄报,2', '李四,小论文,1', '````',
  '````deliver filename="汇报.pptx" desc="答辩" final="1"',
  '## 第一页标题', '- 要点甲', '- 要点乙', '## 第二页', '- 结论', '````',
  '````deliver filename="说明.pdf" desc="说明" final="1"',
  '忆链文件交付说明', '第二行中文内容。', '````',
].join('\n'), '/ws', writer);
check('四格式显式final全落盘（默认收敛的例外）', r.files.length === 4, JSON.stringify(r.files));
for (const name of ['申报书.docx', '统计.xlsx', '汇报.pptx', '说明.pdf']) {
  const buf = written.get(`/ws/${name}`);
  writeFileSync(`${tmp}/out/${name}`, buf);
  check(`${name} 非空且魔数对`, buf.length > 500
    && (name.endsWith('.pdf')
      ? buf.subarray(0, 4).toString() === '%PDF'
      : buf[0] === 0x50 && buf[1] === 0x4b), `${buf.length}B`);
}
try {
  // LO 导 txt 会把中文变 ?（导出编码问题），改转 pdf 再抽文本
  execFileSync('soffice', ['--headless', '--convert-to', 'pdf',
    '--outdir', `${tmp}/out`, `${tmp}/out/申报书.docx`],
    { stdio: 'pipe', timeout: 120000 });
  const t = execFileSync('pdftotext', [`${tmp}/out/申报书.pdf`, '-'],
    { encoding: 'utf8' });
  check('LibreOffice 打开 docx 内容对',
    t.includes('济职社区申报书') && t.includes('要点一') && t.includes('2000'), t.slice(0, 80));
} catch (e) { check('LibreOffice 打开 docx 内容对', false, String(e).slice(0, 200)); }
try {
  execFileSync('soffice', ['--headless', '--convert-to', 'csv',
    '--outdir', `${tmp}/out`, `${tmp}/out/统计.xlsx`],
    { stdio: 'pipe', timeout: 120000 });
  const t = readFileSync(`${tmp}/out/统计.csv`, 'utf8');
  check('LibreOffice 打开 xlsx 内容对', t.includes('张三') && t.includes('手抄报'), t.slice(0, 80));
} catch (e) { check('LibreOffice 打开 xlsx 内容对', false, String(e).slice(0, 200)); }
try {
  execFileSync('soffice', ['--headless', '--convert-to', 'pdf',
    '--outdir', `${tmp}/out`, `${tmp}/out/汇报.pptx`],
    { stdio: 'pipe', timeout: 120000 });
  check('LibreOffice 打开 pptx 转 pdf', existsSync(`${tmp}/out/汇报.pdf`));
} catch (e) { check('LibreOffice 打开 pptx 转 pdf', false, String(e).slice(0, 200)); }

// 3) 拒绝话术救援（截图原文模式）
written.clear();
r = await D.processDeliveries(
  '先说明能力边界：我不能直接发 .txt 或 .docx 附件，只能给你可复制的正文和生成命令，由你保存为文件。\n'
  + '正文（5个汉字）\n```text\n文档已交付\n```\n一键生成 5字.txt\n'
  + "```bash\nprintf '%s' '文档已交付' > '5字.txt'\n```",
  '/ws', writer);
check('拒绝话术救援落盘', written.get('/ws/5字.txt')?.toString() === '文档已交付'
  && r.files.length === 1);
// 普通代码讲解不误伤
r = await D.processDeliveries('这样写：\n```python\nprint(1)\n```', '/ws', writer);
check('普通代码不救援', r.files.length === 0 && r.text.includes('print(1)'));

// 4) 安全与失败
check('路径穿越剥 basename',
  D.sanitizeFilename('../../etc/evil.txt') === 'evil.txt'
  && D.sanitizeFilename('a/b\\报告.docx') === '报告.docx');
r = await D.processDeliveries(
  '````deliver filename="x.txt"\n内容\n````', '/ws',
  { writeText: async () => { throw new Error('仅可查看'); },
    writeBase64: async () => ({ bytes: 0 }) });
check('落盘失败明示+保留内容', r.files.length === 0
  && r.text.includes('没能落盘') && r.text.includes('内容')
  && !r.text.includes('[[交付文件|'));
r = await D.processDeliveries(
  '````deliver filename="图.png"\n假装图片\n````', '/ws', writer);
check('二进制假文件拒绝', r.files.length === 0 && r.text.includes('生成不了真文件'));

// 5) 流式原始块不裸露
const pend = D.extractDeliverMarkers('说明\n````deliver filename="a.txt"\n半截内容');
check('未落盘 deliver 块摘除+pending', pend.pending
  && !pend.clean.includes('半截内容') && pend.clean.includes('说明'));

// 6) 接线：系统提示、发送链、内联卡
const routes = src('memchain-core/src/routes.rs');
check('core 注入交付规范（单聊+多智能体）',
  routes.includes('DELIVER_SPEC') && routes.includes('严禁用「我不能直接发附件')
  && (routes.match(/DELIVER_SPEC/g) ?? []).length >= 2
  && routes.includes('交付收敛：默认只交付最终产物一个'));
const store = src('app/src/store/useAppStore.ts');
check('发送链落盘后落库', store.includes('processDeliveries(reply, dir'));
const chat = src('app/src/components/ChatView.tsx');
check('消息内真文档卡', chat.includes('extractDeliverMarkers')
  && chat.includes('<DeliverableCard'));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
