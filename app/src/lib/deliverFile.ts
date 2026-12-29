// 文件真交付（0.4.19）：模型在回复里输出 deliver 代码块，
// 宿主把内容真写进工作区并在消息里渲染文档卡（仿截图：
// 图标+文件名+说明+打开方式），不再是「我不能发附件，
// 你自己跑命令保存」。docx/xlsx/pptx/pdf 由宿主把模型给的
// 文本内容转换成真文件（OOXML/PDF），不是改扩展名冒充。
//
// 协议（系统提示同口径，routes.rs 注入）：
//   ````deliver filename="报告.docx" desc="一句话说明"
//   正文内容（docx/pptx 用 Markdown 式标题/列表，
//   xlsx 用 CSV 或 Markdown 表格，txt 原样落盘不加换行）
//   ````
// 落盘成功后消息里替换成标记行 [[交付文件|名|说明|路径]]
// （各段 encodeURIComponent），ChatView 渲染成 DeliverableCard，
// 底部交付条/右栏文件同源提取。落盘失败保留内容+明示原因，
// 不出假卡。
//
// 交付收敛（0.7.7）：默认一次只交付最终产物一个（flag/WP/
// 文件）。一回复多个 deliver 块时只挑最像最终产物的一块出
// 卡，其余（中间报告/求解脚本/日志/草稿）真写进工作区
// .memchain-intermediate/ 不出卡、不逐个刷屏，只留一行计数。
// 例外：块上标 final="1"（用户明说要一套/多个时模型逐个标）
// 或调用方 allowMultiple（用户原话明确要多个）才多交付；
// 只有一个块时照常交付（用户明说要脚本也不拦）。

export interface DeliverBlock {
  filename: string;
  desc: string;
  /** 显式最终产物标记 final="1"/kind="final"：多交付的唯一
   * 协议出口；未标的块默认参与「只交付一个」收敛。 */
  final?: boolean;
  content: string;
  /** 围栏未闭合（回复被截断）：照常交付但说明里标注 */
  truncated: boolean;
  start: number;
  end: number;
}

export interface DeliveredFile { name: string; desc: string; path: string }

const MAX_CONTENT = 2_000_000;
const TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'html', 'htm',
  'xml', 'yaml', 'yml', 'toml', 'ini', 'log', 'rtf', 'tex', 'sql',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'css', 'scss', 'py', 'rs',
  'go', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'kt', 'swift', 'dart',
  'lua', 'php', 'rb', 'sh', 'bash', 'ps1', 'bat', 'cmd', 'vue', 'svelte',
  'svg', 'diff', 'patch', 'gitignore', 'env.example',
]);
const BINARY_BUILD_EXTS = new Set(['docx', 'xlsx', 'pptx', 'pdf']);

export const extOf = (name: string): string => {
  const m = name.toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1] : '';
};

/** 文件名清洗：只留 basename，路径穿越/非法字符一律剥掉 */
export function sanitizeFilename(raw: string): string {
  let name = (raw || '').trim().replace(/^["'“”]+|["'“”]+$/g, '');
  name = name.split(/[\\/]/).pop() ?? '';
  name = name.replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim();
  if (!name) name = '交付文件.txt';
  if (!extOf(name)) name += '.txt';
  if (name.length > 120) {
    const ext = extOf(name);
    name = `${name.slice(0, 120 - ext.length - 1)}.${ext}`;
  }
  return name;
}

const ATTR_RE = /(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S+))/g;

export function parseDeliverBlocks(text: string): DeliverBlock[] {
  const lines = text.split('\n');
  const out: DeliverBlock[] = [];
  let offset = 0;
  let i = 0;
  const lineStart: number[] = [];
  for (const l of lines) { lineStart.push(offset); offset += l.length + 1; }
  while (i < lines.length) {
    const open = lines[i].match(/^ {0,3}(`{3,})deliver(?:\s+(.*))?$/);
    if (!open) { i++; continue; }
    const fenceLen = open[1].length;
    const attrs: Record<string, string> = {};
    let m: RegExpExecArray | null;
    const attrSrc = open[2] ?? '';
    ATTR_RE.lastIndex = 0;
    while ((m = ATTR_RE.exec(attrSrc)) !== null) {
      attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
    }
    // 无属性时容忍裸文件名：```deliver 报告.docx
    if (!attrs.filename && attrSrc.trim() && !attrSrc.includes('=')) {
      attrs.filename = attrSrc.trim().split(/\s+/)[0];
    }
    const startLine = i;
    const body: string[] = [];
    i++;
    let closed = false;
    while (i < lines.length) {
      const close = lines[i].match(/^ {0,3}(`{3,})\s*$/);
      if (close && close[1].length >= fenceLen) { closed = true; i++; break; }
      body.push(lines[i++]);
    }
    // 首行 JSON 头容忍：{"filename":"x.txt","desc":"..."}
    if (!attrs.filename && body[0]?.trim().startsWith('{')) {
      try {
        const j = JSON.parse(body[0].trim()) as Record<string, unknown>;
        if (typeof j.filename === 'string') {
          attrs.filename = j.filename;
          if (typeof j.desc === 'string') attrs.desc = j.desc;
          body.shift();
        }
      } catch { /* 不是 JSON 头，正文原样 */ }
    }
    out.push({
      filename: sanitizeFilename(attrs.filename || attrs.name || '交付文件.txt'),
      desc: (attrs.desc || attrs.description || '').trim().slice(0, 120),
      final: /^(1|true|yes|final)$/i.test(attrs.final ?? '')
        || /^final$/i.test(attrs.kind ?? attrs.role ?? ''),
      content: body.join('\n'),
      truncated: !closed,
      start: lineStart[startLine] ?? 0,
      end: i < lines.length ? lineStart[i] : text.length,
    });
  }
  return out;
}

/** 模型不听协议、说「不能发附件」只给代码块+文件名时救援：
 *  把正文代码块真落盘（截图 5字.txt 场景）。只在明确拒绝
 *  话术 + 文件名 + 非 shell 代码块三者齐全时触发，不误伤
 *  普通代码讲解。 */
export function rescueRefusalDelivery(text: string): DeliverBlock | null {
  if (!/(不能|无法|没法)(直接)?(发|发送|提供|生成).{0,8}(附件|文件|\.txt|\.docx)|只能给你.{0,10}(命令|正文)|由你保存为文件|自己保存为/.test(text)) {
    return null;
  }
  // 文件名候选评分：「不能发 .txt 或 .docx」里的裸扩展名不是
  // 文件名；优先「生成/保存为 X」语境，其次出现次数多的。
  const cand = new Map<string, number>();
  for (const m of text.matchAll(
    /([\w\u4e00-\u9fff][\w\u4e00-\u9fff\-]*\.(?:txt|md|docx|xlsx|pptx|pdf|csv|html))\b/g)) {
    const name = m[1];
    const before = text.slice(Math.max(0, (m.index ?? 0) - 12), m.index ?? 0);
    const score = (cand.get(name) ?? 0) + 1
      + (/生成|保存为|文件名为?|新建|导出/.test(before) ? 5 : 0);
    cand.set(name, score);
  }
  const best = [...cand.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!best) return null;
  const nameM = [best[0], best[0]];
  const blocks = [...text.matchAll(/```(\w*)\n([\s\S]*?)\n```/g)]
    .filter((b) => !/^(bash|sh|shell|powershell|cmd|console)$/i.test(b[1]));
  if (!blocks.length) return null;
  const content = blocks[0][2];
  if (!content.trim() || content.length > MAX_CONTENT) return null;
  return {
    filename: sanitizeFilename(nameM[1].trim()),
    desc: '模型未按交付协议输出，宿主已把正文真落盘',
    content, truncated: false, start: -1, end: -1,
  };
}

// ---------- 标记行 ----------
export const deliverMarker = (f: DeliveredFile): string =>
  `[[交付文件|${encodeURIComponent(f.name)}|${encodeURIComponent(f.desc)}|${encodeURIComponent(f.path)}]]`;

export function extractDeliverMarkers(text: string): {
  clean: string; files: DeliveredFile[]; pending: boolean;
} {
  const files: DeliveredFile[] = [];
  let clean = text.replace(
    /\[\[交付文件\|([^|\]]*)\|([^|\]]*)\|([^\]]*)\]\]/g,
    (_all, n: string, d: string, p: string) => {
      try {
        const f = {
          name: decodeURIComponent(n), desc: decodeURIComponent(d),
          path: decodeURIComponent(p),
        };
        if (!files.some((x) => x.path === f.path)) files.push(f);
      } catch { /* 坏标记不渲染 */ }
      return '';
    },
  );
  // 流式/未处理时原始 deliver 块不裸露：整块摘掉，标记 pending
  let pending = false;
  const blocks = parseDeliverBlocks(clean);
  if (blocks.length) {
    pending = true;
    for (const b of [...blocks].reverse()) {
      clean = clean.slice(0, b.start) + clean.slice(b.end);
    }
  }
  return { clean: clean.replace(/\n{3,}/g, '\n\n').trim(), files, pending };
}

// ---------- zip（STORE 不压缩，OOXML 合法） ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
const enc = new TextEncoder();
export function zipStore(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const u16 = (v: number) => new Uint8Array([v & 255, (v >> 8) & 255]);
  const u32 = (v: number) => new Uint8Array(
    [v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >> 24) & 255]);
  const cat = (...parts: Uint8Array[]) => {
    const total = parts.reduce((a, p) => a + p.length, 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  };
  for (const f of files) {
    const nameB = enc.encode(f.name);
    const crc = crc32(f.data);
    const local = cat(
      u32(0x04034b50), u16(20), u16(0x800), u16(0), u16(0), u16(0x21),
      u32(crc), u32(f.data.length), u32(f.data.length),
      u16(nameB.length), u16(0), nameB, f.data,
    );
    chunks.push(local);
    central.push(cat(
      u32(0x02014b50), u16(20), u16(20), u16(0x800), u16(0), u16(0),
      u16(0x21), u32(crc), u32(f.data.length), u32(f.data.length),
      u16(nameB.length), u16(0), u16(0), u16(0), u16(0), u32(0),
      u32(offset), nameB,
    ));
    offset += local.length;
  }
  const centralBytes = cat(...central);
  chunks.push(centralBytes, cat(
    u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(centralBytes.length), u32(offset), u16(0),
  ));
  return cat(...chunks);
}

const xmlEsc = (s: string) => s
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

/** **粗体** 分段 run */
function docxRuns(text: string): string {
  return text.split(/(\*\*[^*]+\*\*)/g).filter(Boolean).map((seg) => {
    const bold = seg.startsWith('**') && seg.endsWith('**');
    const t = bold ? seg.slice(2, -2) : seg;
    return `<w:r>${bold ? '<w:rPr><w:b/></w:rPr>' : ''}`
      + `<w:t xml:space="preserve">${xmlEsc(t)}</w:t></w:r>`;
  }).join('');
}

export function buildDocx(content: string): Uint8Array {
  const paras: string[] = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Markdown 表格 → 真表格
    if (line.includes('|') && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1] ?? '')
      && (lines[i + 1] ?? '').includes('-')) {
      const split = (l: string) => l.trim().replace(/^\||\|$/g, '')
        .split('|').map((c) => c.trim());
      const rows = [split(line)];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) {
        rows.push(split(lines[i++]));
      }
      i--;
      paras.push('<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/>'
        + '<w:tblW w:w="0" w:type="auto"/></w:tblPr>'
        + rows.map((r) => '<w:tr>' + r.map((c) =>
          `<w:tc><w:p>${docxRuns(c)}</w:p></w:tc>`).join('') + '</w:tr>').join('')
        + '</w:tbl>');
      continue;
    }
    const h = line.match(/^(#{1,3})\s+(.+)$/);
    if (h) {
      paras.push(`<w:p><w:pPr><w:pStyle w:val="Heading${h[1].length}"/></w:pPr>`
        + `${docxRuns(h[2].trim())}</w:p>`);
      continue;
    }
    const li = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(.+)$/);
    if (li) {
      paras.push('<w:p><w:pPr><w:pStyle w:val="ListParagraph"/>'
        + '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>'
        + `${docxRuns(li[1])}</w:p>`);
      continue;
    }
    paras.push(`<w:p>${line.trim() ? docxRuns(line) : ''}</w:p>`);
  }
  const document = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
    + paras.join('')
    + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
    + '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr>'
    + '</w:body></w:document>';
  const styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:docDefaults><w:rPrDefault><w:rPr>'
    + '<w:rFonts w:ascii="Calibri" w:eastAsia="宋体" w:hAnsi="Calibri"/>'
    + '<w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr></w:rPrDefault>'
    + '<w:pPrDefault><w:pPr><w:spacing w:line="360" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>'
    + [1, 2, 3].map((n) => `<w:style w:type="paragraph" w:styleId="Heading${n}">`
      + `<w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:pPr>`
      + `<w:spacing w:before="${n === 1 ? 480 : 320}" w:after="160"/><w:outlineLvl w:val="${n - 1}"/></w:pPr>`
      + `<w:rPr><w:rFonts w:eastAsia="黑体"/><w:b/><w:sz w:val="${36 - n * 4}"/></w:rPr></w:style>`).join('')
    + '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/>'
    + '<w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="720"/></w:pPr></w:style>'
    + '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/>'
    + '<w:tblPr><w:tblBorders>'
    + ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map((b) =>
      `<w:${b} w:val="single" w:sz="4" w:space="0" w:color="999999"/>`).join('')
    + '</w:tblBorders></w:tblPr></w:style></w:styles>';
  const numbering = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/>'
    + '<w:numFmt w:val="bullet"/><w:lvlText w:val="•"/>'
    + '<w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>'
    + '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>';
  return zipStore([
    { name: '[Content_Types].xml', data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
      + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
      + '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>'
      + '</Types>') },
    { name: '_rels/.rels', data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
      + '</Relationships>') },
    { name: 'word/_rels/document.xml.rels', data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
      + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>'
      + '</Relationships>') },
    { name: 'word/document.xml', data: enc.encode(document) },
    { name: 'word/styles.xml', data: enc.encode(styles) },
    { name: 'word/numbering.xml', data: enc.encode(numbering) },
  ]);
}

function parseTableRows(content: string): string[][] {
  const lines = content.split('\n').filter((l) => l.trim());
  if (lines.some((l) => l.includes('|'))) {
    return lines
      .filter((l) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(l))
      .map((l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
  }
  // CSV（引号感知）
  return lines.map((line) => {
    const cells: string[] = [];
    let cur = ''; let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',' || ch === '\t') { cells.push(cur.trim()); cur = ''; }
      else cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  });
}

const colName = (n: number): string => {
  let s = '';
  for (n++; n > 0; n = Math.floor((n - 1) / 26)) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  }
  return s;
};

export function buildXlsx(content: string): Uint8Array {
  const rows = parseTableRows(content);
  const cols = Math.max(1, ...rows.map((r) => r.length));
  const widths = Array.from({ length: cols }, (_, c) => Math.min(42, Math.max(10,
    ...rows.map((r) => [...(r[c] ?? '')].reduce(
      (a, ch) => a + (ch.charCodeAt(0) > 255 ? 2 : 1), 2)))));
  const sheet = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
    + '<sheetViews><sheetView workbookViewId="0">'
    + '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
    + '</sheetView></sheetViews><cols>'
    + widths.map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`).join('')
    + '</cols><sheetData>'
    + rows.map((r, ri) => `<row r="${ri + 1}">` + r.map((cell, ci) => {
      const ref = `${colName(ci)}${ri + 1}`;
      const num = /^-?\d+(\.\d+)?$/.test(cell);
      return num
        ? `<c r="${ref}"><v>${cell}</v></c>`
        : `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(cell)}</t></is></c>`;
    }).join('') + '</row>').join('')
    + '</sheetData></worksheet>';
  return zipStore([
    { name: '[Content_Types].xml', data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
      + '</Types>') },
    { name: '_rels/.rels', data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
      + '</Relationships>') },
    { name: 'xl/workbook.xml', data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" '
      + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + '<sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>') },
    { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
      + '</Relationships>') },
    { name: 'xl/worksheets/sheet1.xml', data: enc.encode(sheet) },
  ]);
}

function pptxSlides(content: string): { title: string; lines: string[] }[] {
  const slides: { title: string; lines: string[] }[] = [];
  let cur: { title: string; lines: string[] } | null = null;
  for (const raw of content.split('\n')) {
    const h = raw.match(/^#{1,2}\s+(.+)$/) || raw.match(/^---\s*(.+)$/);
    if (h) { cur = { title: h[1].trim(), lines: [] }; slides.push(cur); continue; }
    if (/^---\s*$/.test(raw)) { cur = null; continue; }
    if (!cur) { cur = { title: raw.trim() || '幻灯片', lines: [] }; slides.push(cur); continue; }
    const line = raw.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '• ').trim();
    if (line) cur.lines.push(line);
  }
  return slides.length ? slides : [{ title: '幻灯片', lines: [] }];
}

const P_NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
  + 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
  + 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
function pptxTextBox(id: number, name: string, x: number, y: number,
  cx: number, cy: number, paras: { text: string; size: number; bold?: boolean }[]): string {
  return `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>`
    + `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>`
    + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>'
    + '<p:txBody><a:bodyPr wrap="square"><a:normAutofit/></a:bodyPr><a:lstStyle/>'
    + paras.map((p) => `<a:p><a:pPr><a:spcAft><a:spcPts val="600"/></a:spcAft></a:pPr>`
      + `<a:r><a:rPr lang="zh-CN" sz="${p.size}"${p.bold ? ' b="1"' : ''}>`
      + '<a:solidFill><a:srgbClr val="111111"/></a:solidFill>'
      + '<a:latin typeface="Calibri"/><a:ea typeface="微软雅黑"/></a:rPr>'
      + `<a:t>${xmlEsc(p.text)}</a:t></a:r></a:p>`).join('')
    + '</p:txBody></p:sp>';
}

export function buildPptx(content: string): Uint8Array {
  const slides = pptxSlides(content);
  const theme = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="MemChain">'
    + '<a:themeElements><a:clrScheme name="MemChain">'
    + '<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>'
    + '<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>'
    + '<a:dk2><a:srgbClr val="1F1F1F"/></a:dk2><a:lt2><a:srgbClr val="F2F2F2"/></a:lt2>'
    + '<a:accent1><a:srgbClr val="111111"/></a:accent1><a:accent2><a:srgbClr val="555555"/></a:accent2>'
    + '<a:accent3><a:srgbClr val="888888"/></a:accent3><a:accent4><a:srgbClr val="AAAAAA"/></a:accent4>'
    + '<a:accent5><a:srgbClr val="CCCCCC"/></a:accent5><a:accent6><a:srgbClr val="EEEEEE"/></a:accent6>'
    + '<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>'
    + '<a:fontScheme name="MemChain"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface="微软雅黑"/><a:cs typeface=""/></a:majorFont>'
    + '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="微软雅黑"/><a:cs typeface=""/></a:minorFont></a:fontScheme>'
    + '<a:fmtScheme name="MemChain"><a:fillStyleLst>'
    + '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
    + '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
    + '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>'
    + '<a:lnStyleLst>' + '<a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>'.repeat(3) + '</a:lnStyleLst>'
    + '<a:effectStyleLst>' + '<a:effectStyle><a:effectLst/></a:effectStyle>'.repeat(3) + '</a:effectStyleLst>'
    + '<a:bgFillStyleLst>'
    + '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'.repeat(3)
    + '</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>';
  const master = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + `<p:sldMaster ${P_NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`
    + '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
    + '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>'
    + '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>'
    + '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" '
    + 'accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
    + '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>'
    + '<p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>';
  const layout = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + `<p:sldLayout ${P_NS} type="blank"><p:cSld name="Blank"><p:spTree>`
    + '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
    + '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>'
    + '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>'
    + '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>';
  const rels = (items: [string, string, string][]) =>
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + items.map(([id, type, target]) =>
      `<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${type}" Target="${target}"/>`).join('')
    + '</Relationships>';
  const slideXml = (s: { title: string; lines: string[] }) =>
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + `<p:sld ${P_NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`
    + '<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>'
    + '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/>'
    + '<a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>'
    + pptxTextBox(2, 'Title', 685800, 457200, 10820400, 1143000,
      [{ text: s.title, size: 3200, bold: true }])
    + pptxTextBox(3, 'Body', 685800, 1828800, 10820400, 4572000,
      s.lines.map((text) => ({ text, size: 1800 })))
    + '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>';
  const presentation = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + `<p:presentation ${P_NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>`
    + '<p:sldIdLst>'
    + slides.map((_s, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')
    + '</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/>'
    + '<p:notesSz cx="6858000" cy="9144000"/></p:presentation>';
  return zipStore([
    { name: '[Content_Types].xml', data: enc.encode(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>'
      + '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>'
      + '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>'
      + '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>'
      + slides.map((_s, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`).join('')
      + '</Types>') },
    { name: '_rels/.rels', data: enc.encode(rels([['rId1', 'officeDocument', 'ppt/presentation.xml']])) },
    { name: 'ppt/presentation.xml', data: enc.encode(presentation) },
    { name: 'ppt/_rels/presentation.xml.rels', data: enc.encode(rels([
      ['rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'],
      ...slides.map((_s, i): [string, string, string] =>
        [`rId${i + 2}`, 'slide', `slides/slide${i + 1}.xml`]),
      [`rId${slides.length + 2}`, 'theme', 'theme/theme1.xml'],
    ])) },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: enc.encode(master) },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: enc.encode(rels([
      ['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'],
      ['rId2', 'theme', '../theme/theme1.xml'],
    ])) },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: enc.encode(layout) },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: enc.encode(rels([
      ['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml'],
    ])) },
    { name: 'ppt/theme/theme1.xml', data: enc.encode(theme) },
    ...slides.map((s, i) => ({
      name: `ppt/slides/slide${i + 1}.xml`, data: enc.encode(slideXml(s)),
    })),
    ...slides.map((_s, i) => ({
      name: `ppt/slides/_rels/slide${i + 1}.xml.rels`,
      data: enc.encode(rels([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml']])),
    })),
  ]);
}

/** 简单真 PDF：STSong-Light CJK 字体（阅读器自带），UTF-16BE */
export function buildPdf(content: string): Uint8Array {
  const W = 595; const H = 842; const margin = 56; const size = 11;
  const leading = 17; const maxW = W - margin * 2;
  const charW = (ch: string) => (ch.charCodeAt(0) > 255 ? size : size * 0.55);
  const wrapped: string[] = [];
  for (const raw of content.split('\n')) {
    let line = ''; let w = 0;
    for (const ch of raw) {
      if (w + charW(ch) > maxW && line) { wrapped.push(line); line = ''; w = 0; }
      line += ch; w += charW(ch);
    }
    wrapped.push(line);
  }
  const perPage = Math.floor((H - margin * 2) / leading);
  const pages: string[][] = [];
  for (let i = 0; i < wrapped.length; i += perPage) {
    pages.push(wrapped.slice(i, i + perPage));
  }
  if (!pages.length) pages.push(['']);
  const hex = (s: string) => {
    let out = 'FEFF';
    for (let i = 0; i < s.length; i++) {
      out += s.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
    }
    return `<${out}>`;
  };
  const objects: string[] = [];
  // 1 catalog, 2 pages, 3 font(Type0), 4 descendant, 5.. page/content 交替
  const pageIds = pages.map((_p, i) => 5 + i * 2);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light '
    + '/Encoding /UniGB-UCS2-H /DescendantFonts [4 0 R] >>';
  objects[4] = '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light '
    + '/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> '
    + '/DW 1000 >>';
  pages.forEach((pageLines, i) => {
    const pid = pageIds[i];
    const stream = 'BT /F1 11 Tf 17 TL '
      + `${margin} ${H - margin} Td `
      + pageLines.map((l) => `${hex(l || ' ')} Tj T*`).join(' ')
      + ' ET';
    objects[pid] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] `
      + `/Resources << /Font << /F1 3 0 R >> >> /Contents ${pid + 1} 0 R >>`;
    objects[pid + 1] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  });
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [0];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = pdf.length;
    pdf += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xrefAt = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) {
    pdf += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\n`
    + `startxref\n${xrefAt}\n%%EOF\n`;
  return enc.encode(pdf);
}

export function buildDeliverBytes(filename: string, content: string): Uint8Array {
  const ext = extOf(filename);
  if (ext === 'docx') return buildDocx(content);
  if (ext === 'xlsx') return buildXlsx(content);
  if (ext === 'pptx') return buildPptx(content);
  if (ext === 'pdf') return buildPdf(content);
  if (TEXT_EXTS.has(ext) || ext === '') return enc.encode(content);
  throw new Error(`.${ext} 是二进制格式，宿主生成不了真文件；请改用 docx/xlsx/pptx/pdf/txt 等可生成格式重新交付`);
}

const toBase64 = (bytes: Uint8Array): string => {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
};

export interface DeliverWriter {
  writeText: (path: string, content: string) => Promise<{ bytes: number }>;
  writeBase64: (path: string, b64: string) => Promise<{ bytes: number }>;
}


/** 中间文件判定（与 deliverables.ts 同口径，两处自包含）。 */
const FINAL_NAME_RE = /(^|[-_\s])(wp|writeup|flag)([-_\s.]|$)|终版|定稿|最终|交付版/i;
const INTERMEDIATE_NAME_RE = new RegExp(
  '中间|过程文件|阶段报告|分析报告|侦察报告|探索报告|草稿|调试|日志|轨迹'
  + '|推理记录|临时文件|model[-_ ]?reasoning|reasoning[-_ ]?log'
  + '|(^|[-_\s.])(solve|solver|exploit|exp|poc|brute|crack|probe|scan'
  + '|dump|extract|debug|trace|draft|scratch|wip|checkpoint|tmp|temp'
  + '|output|stdout|stderr)([-_\s.]|$)|(^|[-_])test[-_]|[-_]test\.'
  + '|\.(log|tmp|temp|bak|orig|swp|pyc)$', 'i');
export function isIntermediateName(name: string, desc = ''): boolean {
  if (FINAL_NAME_RE.test(name) && !/\.(log|tmp|bak)$/i.test(name)) {
    return false;
  }
  return INTERMEDIATE_NAME_RE.test(name)
    || /中间文件|过程文件|求解脚本|调试日志/.test(desc);
}

/** 最终产物像样度：flag/WP > 安装包/压缩包 > 文档 > 图文 >
 * 代码；脚本/日志/中间报告大幅扣分；靠后的块略优先（收尾
 * 交付通常在最后）。只用于多块收敛挑一个，不拦单块。 */
export function finalScore(b: DeliverBlock, index: number): number {
  const name = b.filename.toLowerCase();
  const ext = extOf(name);
  let score = index;
  if (b.final) score += 100;
  if (/(^|[-_\s])(wp|writeup|flag)([-_\s.]|$)/.test(name)
    || /writeup|最终|定稿|终版/.test(b.desc)) score += 60;
  if (['zip', 'apk', 'exe', 'msi', 'dmg', 'iso', 'rar', '7z'].includes(ext)) score += 40;
  else if (['docx', 'pdf', 'xlsx', 'pptx'].includes(ext)) score += 35;
  else if (['png', 'jpg', 'jpeg', 'webp', 'mp4', 'mp3', 'wav'].includes(ext)) score += 25;
  else if (['md', 'markdown', 'txt', 'html', 'htm', 'csv'].includes(ext)) score += 20;
  else if (ext) score += 5;
  if (isIntermediateName(b.filename, b.desc)) score -= 80;
  return score;
}

/** 用户原话是否明确要多个/一套文件（默认只交付一个的例外）。
 * 「全部」单独出现不算（「把全部中间文件打包」恰恰要收敛），
 * 须与文件/产物/套/份等交付量词同现。 */
export function wantsMultipleDeliveries(userText: string): boolean {
  const t = userText || '';
  return /(多个|多份|一套|整套|每套|批量|分别)(文件|文档|产物|ppt|报告)?/i.test(t)
    && /(文件|文档|产物|ppt|报告|套|份|个|分别|批量)/i.test(t)
    || /\d+\s*(个|份|套|张|篇)\s*(文件|文档|ppt|报告|产物)/i.test(t)
    || /(全部|所有)(文件|文档|产物)(都)?(交付|发|给)/.test(t);
}

export const INTERMEDIATE_DIR = '.memchain-intermediate';

/** 回复完成后的交付执行：deliver 块真落盘，最终产物换成
 * 标记行出卡；中间块进 .memchain-intermediate/ 不出卡。
 * 无块时试救援拒绝话术。失败保留内容明示，不假成功。 */
export async function processDeliveries(
  reply: string, dir: string, writer: DeliverWriter,
  opts: { allowMultiple?: boolean } = {},
): Promise<{
  text: string; files: DeliveredFile[]; intermediates: DeliveredFile[];
}> {
  // 模型模仿的标记行不是交付（卡只认本轮宿主落盘生成的），先剥
  reply = reply.replace(/\[\[交付文件\|[^\]]*\]\]/g, '');
  const blocks = parseDeliverBlocks(reply);
  const rescued = blocks.length ? null : rescueRefusalDelivery(reply);
  const todo = rescued ? [rescued] : blocks.slice(0, 12);
  if (!todo.length) return { text: reply, files: [], intermediates: [] };
  // 收敛选最终：显式 final 标记 > 用户明说多交付 > 只挑一个
  const marked = todo.filter((b) => b.final);
  let finals: DeliverBlock[];
  if (marked.length) finals = marked;
  else if (opts.allowMultiple || todo.length === 1) {
    finals = todo; // 用户明说要多个/只有一个：照单全收
  } else {
    let best = todo[0];
    todo.forEach((b, i) => {
      if (finalScore(b, i) >= finalScore(best, todo.indexOf(best))) {
        best = b;
      }
    });
    finals = [best];
  }
  const finalSet = new Set(finals);
  const files: DeliveredFile[] = [];
  const intermediates: DeliveredFile[] = [];
  const replacements: { start: number; end: number; text: string }[] = [];
  const appends: string[] = [];
  let midFailed = 0;
  for (const b of todo) {
    const isFinal = finalSet.has(b);
    const desc = (b.desc || '交付文件')
      + (b.truncated ? '（回复截断，内容可能不完整）' : '');
    let replacement: string;
    try {
      if (b.content.length > MAX_CONTENT) {
        throw new Error(`内容 ${(b.content.length / 1e6).toFixed(1)}MB 超过单文件交付上限 2MB，拆小再交付`);
      }
      const bytes = buildDeliverBytes(b.filename, b.content);
      const base = dir.replace(/[/\\]+$/, '');
      const path = isFinal
        ? (base ? `${base}/${b.filename}` : b.filename)
        : (base ? `${base}/${INTERMEDIATE_DIR}/${b.filename}`
          : `${INTERMEDIATE_DIR}/${b.filename}`);
      const ext = extOf(b.filename);
      const saved = BINARY_BUILD_EXTS.has(ext)
        ? await writer.writeBase64(path, toBase64(bytes))
        : await writer.writeText(path, b.content);
      if (!saved.bytes) throw new Error('核心版本太旧或写入返回 0 字节，文件没落盘');
      const f = { name: b.filename, desc, path };
      if (isFinal) {
        files.push(f);
        replacement = deliverMarker(f);
      } else {
        intermediates.push(f);
        replacement = ''; // 中间块整段摘掉，不刷屏
      }
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (isFinal) {
        replacement = `（文件「${b.filename}」没能落盘：${reason}。`
          + '若是权限问题，把对话框权限切到「工作区内修改」后让我重发；内容保留在下面）\n\n'
          + '```text\n' + b.content + '\n```';
      } else {
        midFailed++;
        replacement = '';
      }
    }
    if (b.start >= 0) replacements.push({ start: b.start, end: b.end, text: replacement });
    else if (replacement) appends.push(replacement);
  }
  let text = reply;
  for (const r of replacements.reverse()) {
    text = text.slice(0, r.start) + r.text + '\n' + text.slice(r.end);
  }
  if (intermediates.length) {
    appends.push(`（中间文件 ${intermediates.length} 个已存工作区 `
      + `${INTERMEDIATE_DIR}/，默认不交付；要哪个说一声）`);
  }
  if (midFailed) {
    appends.push(`（另有 ${midFailed} 个中间文件没能落盘，`
      + '内容未刷屏保留，需要时让我重发）');
  }
  if (blocks.length > 12) {
    appends.push(`（一次最多处理 12 个文件块，其余 ${blocks.length - 12} 个未落盘）`);
  }
  if (appends.length) text = `${text.trimEnd()}\n\n${appends.join('\n\n')}`;
  return { text, files, intermediates };
}
