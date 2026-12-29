// WP 自动生成契约：mock 黑板（真 makeSuperBoard）事实逐条
// 增长 → WP 段落同步更新；签名门控；缺证据降猜测、证伪进
// 弯路；flag 只写形态；人工段不被覆盖；md/docx 走交付协议
// 真落盘并核对内容。
import { mkdtempSync, readFileSync, writeFileSync, existsSync }
  from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeSuperBoard } from '../sidecar/super-board.mjs';
import {
  generateWriteup, mergeWriteup, renderWriteupMarkdown,
  writeupFilename, wpSignature,
} from '../app/src/lib/writeup.ts';
import { processDeliveries } from '../app/src/lib/deliverFile.ts';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};
const sec = (sections, id) => sections.find((s) => s.id === id)?.body ?? '';
const FLAG = 'flag{xor_is_not_crypto_2026}';

// board 事件实时收集（与前端 onBoard 同口径）
const snaps = [];
const b = makeSuperBoard(
  'Crypto 题：附件 chall.py 给了逐字节异或变换，求 flag',
  (snap) => snaps.push(snap));
b.emitNow();
const trace = [
  { kind: 'tool', text: '$ python3 chall.py --check\n变换函数 transform 已定位' },
];
const wpAt = (i) => generateWriteup({
  title: 'xor 入门', board: snaps[i], trace,
});

// 1 初始：只有 F0，分诊有信号、关键事实为空、未验证不编造
let wp = wpAt(snaps.length - 1);
check('初始分诊 Crypto 带信号', sec(wp, 'triage').includes('Crypto'));
check('初始关键事实诚实为空', sec(wp, 'facts').includes('暂无带证据'));
check('初始未验证不写已解出', sec(wp, 'verify').includes('尚未验证'));
check('初始 flag 未拿到', sec(wp, 'flag').includes('尚未拿到'));

// 2 事实逐条增长，WP 同步更新
b.ingest('FACT: 变换是逐字节异或，密钥单字节 | 证据：grep 命中 def transform，key ^ 0x5a', 'explore1');
wp = wpAt(snaps.length - 1);
check('变换事实入板后关键事实同步出现带证据',
  sec(wp, 'facts').includes('F2') && sec(wp, 'facts').includes('grep'));
b.ingest('INTENT[F2]: 爆破单字节密钥还原明文', 'reason');
b.ingest('FACT: 猜测密钥是 0x5a', 'explore2'); // 缺证据
wp = wpAt(snaps.length - 1);
check('思路链意图→事实路径', sec(wp, 'chain').includes('I1')
  && sec(wp, 'chain').includes('F2'));
check('缺证据事实不进关键事实', !sec(wp, 'facts').includes('猜测密钥'));
check('缺证据事实降猜测/待验证', sec(wp, 'open').includes('猜测/待验证')
  && sec(wp, 'open').includes('猜测密钥'));
check('工具步骤命令级轨迹', sec(wp, 'steps').includes('python3 chall.py'));

// 3 签名门控：同快照签名不变，新事实签名变
const sig1 = wpSignature({ title: 'xor 入门', board: snaps.at(-1), trace });
const sig2 = wpSignature({ title: 'xor 入门', board: snaps.at(-1), trace });
check('同输入签名不变（不重生成不闪烁）', sig1 === sig2);
b.ingest('FACT: 密钥 0x5a 是诱饵，远端校验不通过 | 证据：提交返回 wrong', 'explore2');
b.ingest('REFUTE F3: 0x5a 已被远端证伪', 'explore2');
const sig3 = wpSignature({ title: 'xor 入门', board: snaps.at(-1), trace });
check('新事实签名变化触发更新', sig3 !== sig1);
wp = wpAt(snaps.length - 1);
check('被证伪事实进弯路与排除', sec(wp, 'detours').includes('F3')
  && sec(wp, 'detours').includes('已证伪'));
check('被证伪事实离开猜测段', !sec(wp, 'open').includes('猜测密钥'));

// 4 拿到 flag：默认只写形态，全文不出现在任何段
b.ingest(`FACT: 真密钥爆破得明文 ${FLAG}，本地复现验证一致 | 证据：$ python3 solve.py 输出明文，往返验证通过`, 'explore1');
b.complete(1, 'explore1');
b.recordToolEvent({ source: 'explore1', name: 'run_command', output: `solve.py 输出 ${FLAG} 往返验证通过` });
b.ingest(`GOAL[F2,F6]: 已解出 ${FLAG}`, 'explore1');
wp = wpAt(snaps.length - 1);
const md = renderWriteupMarkdown('xor 入门', wp);
check('flag 段只写形态', sec(wp, 'flag').includes('flag{xo…26}')
  && sec(wp, 'flag').includes('字符'));
check('WP 全文不含 flag 全文（事实段也脱敏）', !md.includes(FLAG));
check('验证段有复现证据与目标达成', sec(wp, 'verify').includes('目标已由')
  && sec(wp, 'verify').includes('复现'));
check('证据里命令进工具步骤', sec(wp, 'steps').includes('python3 solve.py'));

// 5 人工段不被自动覆盖 + 标注；新事实后自动段仍更新
const manual = { facts: '人工总结：单字节异或，爆破即可。' };
let merged = mergeWriteup(wp, manual);
check('人工段覆盖并标注', sec(merged, 'facts').includes('人工总结')
  && merged.find((s) => s.id === 'facts').manual === true);
b.ingest('FACT: 附件还有第二层 base64 | 证据：strings 输出可见 base64 串', 'explore1');
wp = wpAt(snaps.length - 1);
merged = mergeWriteup(wp, manual);
check('事实再增长人工段保留', sec(merged, 'facts').includes('人工总结'));
check('事实再增长自动段同步（分诊进度更新）',
  sec(merged, 'triage').includes('有证据 4'));
check('导出 md 人工段有标注',
  renderWriteupMarkdown('xor 入门', merged).includes('关键事实（带证据）（人工修改）'));

// 6 导出真落盘：md 内容核对 + docx 真 OOXML
const dir = mkdtempSync(join(tmpdir(), 'memchain-wp-'));
const writer = {
  writeText: async (path, content) => {
    writeFileSync(path, content); return { bytes: Buffer.byteLength(content) };
  },
  writeBase64: async (path, b64) => {
    const buf = Buffer.from(b64, 'base64');
    writeFileSync(path, buf); return { bytes: buf.length };
  },
};
const exportVia = async (ext, includeFull) => {
  const regen = generateWriteup({
    title: 'xor 入门', board: snaps.at(-1), trace,
    includeFlagFull: includeFull,
  });
  const text = renderWriteupMarkdown('xor 入门',
    mergeWriteup(regen, manual, includeFull));
  const name = writeupFilename('xor 入门', ext);
  const reply = 'WP 已生成并导出：\n\n````deliver filename="'
    + name + '" desc="WP 自动生成"\n' + text + '\n````';
  return processDeliveries(reply, dir, writer);
};
const rMd = await exportVia('md', false);
check('md 走交付协议落盘出文档卡', rMd.files.length === 1
  && existsSync(rMd.files[0].path)
  && rMd.text.includes('[[交付文件|'));
const mdOnDisk = readFileSync(rMd.files[0].path, 'utf8');
check('md 落盘内容核对（分诊/人工段/形态）',
  mdOnDisk.includes('# xor 入门 · WP')
  && mdOnDisk.includes('人工总结')
  && mdOnDisk.includes('flag{xo…26}')
  && !mdOnDisk.includes(FLAG));
const rDocx = await exportVia('docx', false);
const docxBuf = readFileSync(rDocx.files[0].path);
check('docx 真落盘为 OOXML zip', rDocx.files.length === 1
  && docxBuf.subarray(0, 2).toString() === 'PK'
  && docxBuf.includes('word/document.xml'));
check('docx 不含 flag 全文', !docxBuf.includes(FLAG));
const rFull = await exportVia('md', true);
check('确认导出后才带 flag 全文',
  readFileSync(rFull.files[0].path, 'utf8').includes(FLAG));

// 7 节点兜底（刷新后无黑板快照）
const wpNodes = generateWriteup({
  title: '旧会话', board: null,
  nodes: [
    { id: 'n1', title: '入口', kind: 'TAG 关键点',
      body: '入口是 sql 注入点\n证据：单引号报错' },
    { id: 'n2', title: '方向', kind: 'Intent 方向', body: '联合查询爆库' },
    { id: 'n3', title: '记错', kind: '记错（已纠正）', body: '以为是 xss' },
  ],
  trace: [],
});
check('节点兜底分诊 Web', sec(wpNodes, 'triage').includes('Web'));
check('节点兜底关键事实带证据', sec(wpNodes, 'facts').includes('sql 注入'));
check('节点兜底记错进弯路', sec(wpNodes, 'detours').includes('以为是 xss'));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
