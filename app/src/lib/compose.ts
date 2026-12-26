// 发送拼装：附件读取、@引用匹配、落库文本拼装与展示折叠拆分。
// 纯函数（readAttachment 除外），契约测试可直接验拼装口径。
import { MENTION_PREFIX, type Attachment, type MentionItem } from './types';

export const ATTACH_TEXT_MAX = 200_000;   // 单个文本附件读入上限（字符）
export const ATTACH_IMAGE_MAX = 4_000_000; // 图片 data URL 上限（字节，约）
export const ATTACH_COUNT_MAX = 6;
export const ATTACH_FILE_MAX = 20_000_000; // 任意文件附件上限（与 core 落盘上限一致）

const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'log', 'xml', 'yaml', 'yml',
  'toml', 'ini', 'cfg', 'html', 'htm', 'css', 'js', 'mjs', 'cjs', 'ts', 'tsx',
  'jsx', 'py', 'rs', 'go', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'sh', 'bash',
  'zsh', 'ps1', 'bat', 'sql', 'vue', 'svelte', 'php', 'rb', 'swift', 'kt',
  'dart', 'lua', 'pl', 'r', 'env', 'gitignore', 'dockerfile',
]);

// 只有视觉模型普遍认的图片格式才直发多模态；svg/heic/heif/
// avif/tiff 直发会被上游拒（还报英文错），改按任意文件落
// 工作区，模型用 read_image/run_command 处理并如实说明。
const VISION_IMAGE_MIME = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif',
]);
const VISION_IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);

export function attachmentKind(file: File): 'text' | 'image' | 'file' {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (VISION_IMAGE_MIME.has(file.type)
    || (!file.type && VISION_IMAGE_EXT.has(ext))) return 'image';
  if (file.type.startsWith('image/')) return 'file';
  if (file.type.startsWith('text/') || file.type === 'application/json'
    || file.type === 'application/xml') return 'text';
  if (TEXT_EXT.has(ext) || !file.name.includes('.')) return 'text';
  // zip/docx/pdf/exe 等任意文件：落工作区给路径，模型用工具处理
  return 'file';
}

const readAsDataUrl = (file: File): Promise<string> =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error(`附件「${file.name}」没读出来`));
    r.readAsDataURL(file);
  });

let attSeq = 0;
/** 读一个附件文件；不支持/超限抛中文原因（界面原样提示，不假装已附加） */
export async function readAttachment(file: File): Promise<Attachment> {
  if (file.size === 0) {
    // 拖入文件夹时浏览器给的也是 0 字节 File，不明示会变成
    // 一个空附件假装附加成功、模型什么也读不到
    throw new Error(`「${file.name}」是空文件（或拖入的是文件夹）：文件夹请先压缩成 zip 再附加`);
  }
  const kind = attachmentKind(file);
  const id = `att-${Date.now().toString(36)}-${attSeq++}`;
  if (kind === 'image' && file.size > ATTACH_IMAGE_MAX) {
    // 大图不拒绝：按任意文件落工作区给路径（不走多模态直发）
    if (file.size > ATTACH_FILE_MAX) {
      throw new Error(
        `文件「${file.name}」${fmtSize(file.size)} 超过附件上限 20MB，先压缩或拆分再附加`);
    }
    const dataUrl = await readAsDataUrl(file);
    return {
      id, name: file.name, size: file.size, mtime: file.lastModified,
      kind: 'file', dataUrl,
    };
  }
  if (kind === 'image') {
    const dataUrl = await readAsDataUrl(file);
    return { id, name: file.name, size: file.size, mtime: file.lastModified, kind, dataUrl };
  }
  if (kind === 'file') {
    if (file.size > ATTACH_FILE_MAX) {
      throw new Error(
        `文件「${file.name}」${fmtSize(file.size)} 超过附件上限 20MB，先压缩或拆分再附加`);
    }
    const dataUrl = await readAsDataUrl(file);
    return { id, name: file.name, size: file.size, mtime: file.lastModified, kind, dataUrl };
  }
  // 只读上限附近字节：几百 MB 文本文件不全量进内存再截断。
  // 按字节多读 4 倍给多字节字符留量，字符口径仍卡 ATTACH_TEXT_MAX
  // 编码识别：Windows 记事本 UTF-16、中文 GBK 文本按 UTF-8
  // 硬读会满屏替换符/NUL 还静默发给模型，先按 BOM/替换符
  // 密度选解码，选不准也比乱码强。
  const bytes = new Uint8Array(
    await file.slice(0, ATTACH_TEXT_MAX * 4).arrayBuffer());
  let raw: string;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    raw = new TextDecoder('utf-16le').decode(bytes.subarray(2));
  } else if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    raw = new TextDecoder('utf-16be').decode(bytes.subarray(2));
  } else {
    raw = new TextDecoder('utf-8').decode(bytes);
    const bad = (raw.match(/\uFFFD/g) ?? []).length;
    if (bad >= 3) {
      try {
        const gb = new TextDecoder('gb18030').decode(bytes);
        if ((gb.match(/\uFFFD/g) ?? []).length < bad / 2) raw = gb;
      } catch { /* 无 gb18030 解码器就保留 UTF-8 结果 */ }
    }
  }
  if (raw.includes('\0')) {
    // 扩展名像文本但实为二进制：按任意文件落工作区，不拒绝
    if (file.size > ATTACH_FILE_MAX) {
      throw new Error(
        `文件「${file.name}」${fmtSize(file.size)} 超过附件上限 20MB，先压缩或拆分再附加`);
    }
    const dataUrl = await readAsDataUrl(file);
    return {
      id, name: file.name, size: file.size, mtime: file.lastModified,
      kind: 'file', dataUrl,
    };
  }
  const truncated = raw.length > ATTACH_TEXT_MAX
    || file.size > ATTACH_TEXT_MAX * 4;
  return {
    id, name: file.name, size: file.size, mtime: file.lastModified, kind, truncated,
    content: truncated ? raw.slice(0, ATTACH_TEXT_MAX) : raw,
  };
}

export const fmtSize = (n: number): string =>
  n < 1024 ? `${n} B`
    : n < 1024 * 1024 ? `${(n / 1024).toFixed(1).replace(/\.0$/, '')} KB`
    : `${(n / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`;

/**
 * 在文本里匹配 @引用（按已知候选最长标签优先，标题带空格也能匹配）。
 * 同一引用只展开一次；匹配不到的 @ 原样保留发送。
 */
export function findMentions(text: string, items: MentionItem[]): MentionItem[] {
  const sorted = [...items].sort((a, b) => b.label.length - a.label.length);
  const found: MentionItem[] = [];
  const seen = new Set<string>();
  // 跨度占用：长标签先占位，短标签（如「缺口」是「缺口 契约 会话」前缀）
  // 在同一位置不得重复命中
  const claimed: [number, number][] = [];
  for (const item of sorted) {
    const needle = MENTION_PREFIX[item.kind] + item.label;
    if (seen.has(needle)) continue;
    let from = 0;
    for (;;) {
      const idx = text.indexOf(needle, from);
      if (idx < 0) break;
      const end = idx + needle.length;
      if (!claimed.some(([a, b]) => idx < b && end > a)) {
        claimed.push([idx, end]);
        seen.add(needle);
        found.push(item);
        break;
      }
      from = idx + 1;
    }
  }
  return found;
}

export interface MentionBlock { title: string; content: string }

/**
 * 拼落库/发模型的用户消息全文：正文 + 附件块 + 引用块。
 * 块以【附件：/【引用：开头，展示层据此折叠（splitMessageBlocks），
 * 模型与记忆提炼看到的是全文，不丢上下文。
 */
export function composeStoredText(
  text: string, attachments: Attachment[], mentions: MentionBlock[],
): string {
  const parts = [text.trim()];
  for (const a of attachments) {
    if (a.kind === 'image') {
      // 存进工作区时标记带相对路径，刷新后展示层按路径回读重显；
      // 没存下（权限/失败）只留名字标记，界面如实只显示文字
      parts.push(a.savedPath
        ? `【图片附件：${a.name}（${fmtSize(a.size)}）· ${a.savedPath}】`
        : `【图片附件：${a.name}（${fmtSize(a.size)}）】`);
    } else if (a.kind === 'file') {
      // 任意文件附件：正文不进消息（二进制），落工作区路径给
      // 模型，压缩包用 extract_archive 解、普通文件 read_file/
      // run_command 处理；没存下如实明说，不假装模型能读
      parts.push(a.savedPath
        ? `【附件：${a.name}（${fmtSize(a.size)} · ${a.savedPath}）】\n`
          + `文件已落工作区，路径 ${a.savedPath}。需要内容时先用工具处理：`
          + '压缩包（zip/tar/tgz/7z/rar）用 extract_archive 解压后读解出文件，'
          + 'docx/xlsx/pptx/pdf 正文已由宿主自动抽取进上下文（【文档正文抽取】块），'
          + '需要后段用 read_file 读附件路径抽全文，'
          + '文本/代码用 read_file，二进制用 run_command 剖析，不要声称读不了附件。'
        : `【附件：${a.name}（${fmtSize(a.size)}）】\n`
          + '（这个文件没能存进工作区，模型本轮读不到它的内容；'
          + '请如实说明，并请用户检查权限档/工作区后重新发送。）');
    } else {
      // 围栏比正文里最长反引号串再长一截，避免提前闭合
      const longest = Math.max(0, ...[...(a.content ?? '')
        .matchAll(/`+/g)].map((m) => m[0].length));
      const fence = '`'.repeat(Math.max(3, longest + 1));
      parts.push(
        `【附件：${a.name}（${fmtSize(a.size)}${a.truncated ? '，已截断到 200K 字符' : ''}${a.savedPath ? ` · ${a.savedPath}` : ''}）】\n`
        + `${fence}\n${a.content ?? ''}\n${fence}`,
      );
    }
  }
  for (const m of mentions) {
    parts.push(`【引用：${m.title}】\n${m.content}`);
  }
  return parts.filter(Boolean).join('\n\n');
}

export interface MessageFold { title: string; body: string }

/** 展示拆分：正文与【附件/引用】折叠块分开，折叠块默认收起 */
export function splitMessageBlocks(
  text: string,
): { head: string; folds: MessageFold[] } {
  // 只认生成块形态（附件块带（大小）】），用户正文里手写的
  // 【附件：xxx】不误折叠
  const chunks = text.split(
    /\n\n(?=【附件：[^\n]*（[^\n]*）】|【引用：[^\n]*】)/);
  const folds: MessageFold[] = [];
  for (const chunk of chunks.slice(1)) {
    const nl = chunk.indexOf('\n');
    folds.push(nl < 0
      ? { title: chunk, body: '' }
      : { title: chunk.slice(0, nl), body: chunk.slice(nl + 1) });
  }
  return { head: chunks[0] ?? '', folds };
}

export interface ImageAttachmentRef { name: string; path: string }

/**
 * 从消息文本提取带路径的图片附件标记（展示层回读重显），
 * 并把标记从正文摘掉；无路径的旧标记原样保留文字。
 */
export function extractImageAttachments(
  text: string,
): { text: string; images: ImageAttachmentRef[] } {
  const images: ImageAttachmentRef[] = [];
  const stripped = text.replace(
    /【图片附件：([^\n】]*?)（[\d.]+ ?(?:B|KB|MB)）· ([^\n】]+)】/g,
    (_m, name: string, path: string) => {
      images.push({ name, path: path.trim() });
      return '';
    },
  );
  return { text: stripped.replace(/\n{3,}/g, '\n\n').trim(), images };
}
