// 发送拼装：附件读取、@引用匹配、落库文本拼装与展示折叠拆分。
// 纯函数（readAttachment 除外），契约测试可直接验拼装口径。
import { MENTION_PREFIX, type Attachment, type MentionItem } from './types';

export const ATTACH_TEXT_MAX = 200_000;   // 单个文本附件读入上限（字符）
export const ATTACH_IMAGE_MAX = 4_000_000; // 图片 data URL 上限（字节，约）
export const ATTACH_COUNT_MAX = 6;

const TEXT_EXT = new Set([
  'txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'log', 'xml', 'yaml', 'yml',
  'toml', 'ini', 'cfg', 'html', 'htm', 'css', 'js', 'mjs', 'cjs', 'ts', 'tsx',
  'jsx', 'py', 'rs', 'go', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'sh', 'bash',
  'zsh', 'ps1', 'bat', 'sql', 'vue', 'svelte', 'php', 'rb', 'swift', 'kt',
  'dart', 'lua', 'pl', 'r', 'env', 'gitignore', 'dockerfile',
]);

export function attachmentKind(file: File): 'text' | 'image' | null {
  if (file.type.startsWith('image/')) return 'image';
  if (file.type.startsWith('text/') || file.type === 'application/json'
    || file.type === 'application/xml') return 'text';
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  if (TEXT_EXT.has(ext) || !file.name.includes('.')) return 'text';
  return null;
}

let attSeq = 0;
/** 读一个附件文件；不支持/超限抛中文原因（界面原样提示，不假装已附加） */
export async function readAttachment(file: File): Promise<Attachment> {
  const kind = attachmentKind(file);
  if (!kind) {
    throw new Error(`「${file.name}」暂不支持：附件只支持文本类文件与图片`);
  }
  const id = `att-${Date.now().toString(36)}-${attSeq++}`;
  if (kind === 'image') {
    if (file.size > ATTACH_IMAGE_MAX) {
      throw new Error(`图片「${file.name}」超过 4MB，先压缩再附加`);
    }
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result));
      r.onerror = () => reject(new Error(`图片「${file.name}」没读出来`));
      r.readAsDataURL(file);
    });
    return { id, name: file.name, size: file.size, kind, dataUrl };
  }
  const raw = await file.text();
  const truncated = raw.length > ATTACH_TEXT_MAX;
  return {
    id, name: file.name, size: file.size, kind, truncated,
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
      parts.push(`【图片附件：${a.name}（${fmtSize(a.size)}）】`);
    } else {
      // 正文含 ``` 时加长围栏，避免提前闭合
      const fence = (a.content ?? '').includes('```') ? '````' : '```';
      parts.push(
        `【附件：${a.name}（${fmtSize(a.size)}${a.truncated ? '，已截断到 200K 字符' : ''}）】\n`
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
  const chunks = text.split(/\n\n(?=【(?:附件|引用)：)/);
  const folds: MessageFold[] = [];
  for (const chunk of chunks.slice(1)) {
    const nl = chunk.indexOf('\n');
    folds.push(nl < 0
      ? { title: chunk, body: '' }
      : { title: chunk.slice(0, nl), body: chunk.slice(nl + 1) });
  }
  return { head: chunks[0] ?? '', folds };
}
