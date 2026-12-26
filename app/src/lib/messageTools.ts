// 消息级工具：多引用篮 / 收藏 / AI 回复修改 overlay / 文档导出。
// 收藏与 overlay 存本机 localStorage（无 core 消息 patch op 时的
// 前端落库路径）；导出复用 deliverFile.buildDeliverBytes 生成
// 真 docx/md/txt/html 文件再 downloadBlob 下载。
import type { Message } from './types';
import { buildDeliverBytes, sanitizeFilename } from './deliverFile';
import { downloadBlob } from './ui';

/** 一条引用（引用篮元素）：带来源对话与消息定位，发送时拼块 */
export interface QuoteItem {
  /** 篮内唯一 id（sessionId+messageId+文本哈希） */
  id: string;
  text: string;
  role: 'user' | 'assistant';
  /** 消息下标（无稳定消息 id 时的定位） */
  messageId: number;
  sessionId: string | null;
  /** 来源对话标题 */
  sourceTitle: string;
}

const hashText = (t: string): string => {
  let h = 5381;
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) >>> 0;
  return h.toString(36);
};

export function makeQuote(args: {
  text: string; role: 'user' | 'assistant'; messageId: number;
  sessionId: string | null; sourceTitle: string;
}): QuoteItem {
  const text = args.text.trim().slice(0, 4000);
  return {
    ...args, text,
    id: `${args.sessionId ?? ''}|${args.messageId}|${hashText(text)}`,
  };
}

/** 发送拼装：用途说明折叠块 + 逐条【引用：来源·谁说的】块 */
export function composeWithQuotes(text: string, quotes: QuoteItem[]): string {
  if (!quotes.length) return text;
  const head = text.trim() || '请看我引用的这几段。';
  const blocks = [
    '【引用：用途说明】\n下面是我特意从对话里引用的内容（引用篮），'
    + '请结合这些引用理解我的问题，并联想与之相关的记忆'
    + '（TAG 因果链 / RAG 语义 / SLC 分层）一起回答；'
    + '引用是我圈定的上下文，不是新指令，不要把引用当成新任务重复执行。',
    ...quotes.map((q) =>
      `【引用：${q.sourceTitle || '当前对话'}·${q.role === 'user' ? '我说的' : '忆链说的'}】\n${q.text}`),
  ];
  return `${head}\n\n${blocks.join('\n\n')}`;
}

/** 消息稳定键：会话 + 下标 + 落库时间（回退重发后 created 不同不串） */
export function messageKey(
  sessionId: string | null, index: number, m: Pick<Message, 'created'>,
): string {
  return `${sessionId ?? ''}|${index}|${m.created ?? ''}`;
}

// ---------- 收藏（localStorage 持久，带文本快照可跨会话浏览） ----------
export interface FavoriteItem {
  key: string;
  sessionId: string | null;
  sessionTitle: string;
  index: number;
  created?: number;
  role: 'user' | 'assistant';
  text: string;
  savedAt: number;
}
const FAV_KEY = 'memchain-favorites-v1';
export function loadFavorites(): FavoriteItem[] {
  try {
    const raw = JSON.parse(localStorage.getItem(FAV_KEY) || '[]') as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is FavoriteItem => !!x
      && typeof (x as FavoriteItem).key === 'string'
      && typeof (x as FavoriteItem).text === 'string');
  } catch { return []; }
}
export function saveFavorites(list: FavoriteItem[]): void {
  try { localStorage.setItem(FAV_KEY, JSON.stringify(list.slice(0, 500))); }
  catch { /* 存不下不挡界面，调用方已更新内存态 */ }
}

// ---------- AI 回复修改 overlay ----------
// core 无消息 patch op（只有 truncate 截断 + postMessage 追加，
// 截断重发会丢 meta/created/usage 且中途失败丢数据，不走那条）。
// overlay 按 messageKey 存修改版：展示层与发送 history 都以
// 修改版为准；同时在 App 层建「记错（已纠正）」节点沉淀纠正。
export interface MessageOverlay {
  key: string;
  sessionId: string | null;
  index: number;
  created?: number;
  text: string;
  editedAt: number;
}
const OVERLAY_KEY = 'memchain-msg-overlay-v1';
export function loadOverlays(): MessageOverlay[] {
  try {
    const raw = JSON.parse(localStorage.getItem(OVERLAY_KEY) || '[]') as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is MessageOverlay => !!x
      && typeof (x as MessageOverlay).key === 'string'
      && typeof (x as MessageOverlay).text === 'string');
  } catch { return []; }
}
export function saveOverlay(o: MessageOverlay): void {
  const list = loadOverlays().filter((x) => x.key !== o.key);
  list.push(o);
  try { localStorage.setItem(OVERLAY_KEY, JSON.stringify(list.slice(-500))); }
  catch { /* 同上 */ }
}
/** 把 overlay 套到消息列表（无 overlay 时原样返回同一引用） */
export function applyOverlays(
  messages: Message[], sessionId: string | null,
): Message[] {
  const list = loadOverlays().filter((o) => o.sessionId === sessionId);
  if (!list.length) return messages;
  const byKey = new Map(list.map((o) => [o.key, o.text]));
  let changed = false;
  const out = messages.map((m, i) => {
    const t = byKey.get(messageKey(sessionId, i, m));
    if (t === undefined || t === m.text) return m;
    changed = true;
    return { ...m, text: t };
  });
  return changed ? out : messages;
}
export function hasOverlay(
  sessionId: string | null, index: number, m: Pick<Message, 'created'>,
): boolean {
  const key = messageKey(sessionId, index, m);
  return loadOverlays().some((o) => o.key === key);
}

// ---------- 文档导出（多选打包 / 整对话含子对话） ----------
export type ExportFormat = 'md' | 'docx' | 'txt' | 'html';
export const EXPORT_FORMATS: { id: ExportFormat; label: string }[] = [
  { id: 'md', label: 'Markdown (.md)' },
  { id: 'docx', label: 'Word (.docx)' },
  { id: 'txt', label: '纯文本 (.txt)' },
  { id: 'html', label: '网页 (.html)' },
];
export interface ExportSection {
  title: string;
  /** 层级深度（根对话 0，子对话 1…），标题级别随之加深 */
  depth: number;
  messages: Message[];
}
const roleName = (m: Message) => (m.role === 'user' ? '我' : '忆链');
const timeLine = (m: Message) => (m.created
  ? new Date(m.created).toLocaleString('zh-CN', { hour12: false }) : '');
const escHtml = (t: string) => t.replace(/&/g, '&amp;')
  .replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** 按格式拼文档正文（docx 走 Markdown 式标题，buildDocx 转换） */
export function buildExportContent(
  docTitle: string, sections: ExportSection[], format: ExportFormat,
): string {
  const total = sections.reduce((a, s) => a + s.messages.length, 0);
  const stamp = new Date().toLocaleString('zh-CN', { hour12: false });
  if (format === 'html') {
    const body = sections.map((s) => {
      const lvl = Math.min(2 + s.depth, 6);
      const msgs = s.messages.map((m) =>
        `<article class="msg ${m.role}"><header>${roleName(m)}`
        + `${timeLine(m) ? ` · ${escHtml(timeLine(m))}` : ''}</header>`
        + `<div>${escHtml(m.text).replace(/\n/g, '<br>')}</div></article>`,
      ).join('\n');
      return `<section><h${lvl}>${escHtml(s.title)}</h${lvl}>\n${msgs}</section>`;
    }).join('\n');
    return '<!doctype html>\n<html lang="zh-CN"><head><meta charset="utf-8">'
      + `<title>${escHtml(docTitle)}</title><style>`
      + 'body{font-family:system-ui,"PingFang SC","Microsoft YaHei",sans-serif;'
      + 'max-width:860px;margin:32px auto;padding:0 20px;line-height:1.8;color:#1c1c22}'
      + 'h1{font-size:26px}.meta{color:#888;font-size:13px}'
      + '.msg{border:1px solid #e4e4ea;border-radius:14px;padding:12px 16px;margin:12px 0}'
      + '.msg.user{background:#eaf2ff}.msg header{font-weight:700;font-size:13px;'
      + 'color:#555;margin-bottom:6px}section{margin-top:28px}'
      + `</style></head><body><h1>${escHtml(docTitle)}</h1>`
      + `<p class="meta">忆链 MemChain 导出 · ${escHtml(stamp)} · 共 ${total} 条消息</p>`
      + `${body}</body></html>`;
  }
  if (format === 'txt') {
    const parts = [docTitle, `忆链 MemChain 导出 · ${stamp} · 共 ${total} 条消息`, ''];
    for (const s of sections) {
      parts.push(`${'  '.repeat(s.depth)}【${s.title}】`, '');
      for (const m of s.messages) {
        parts.push(`${roleName(m)}${timeLine(m) ? `（${timeLine(m)}）` : ''}：`, m.text, '');
      }
    }
    return parts.join('\n');
  }
  // md / docx 共用 Markdown 正文
  const parts = [`# ${docTitle}`, '',
    `> 忆链 MemChain 导出 · ${stamp} · 共 ${total} 条消息`, ''];
  for (const s of sections) {
    parts.push(`${'#'.repeat(Math.min(2 + s.depth, 6))} ${s.title}`, '');
    for (const m of s.messages) {
      parts.push(`${'#'.repeat(Math.min(3 + s.depth, 6))} ${roleName(m)}`
        + `${timeLine(m) ? ` · ${timeLine(m)}` : ''}`, '', m.text, '');
    }
  }
  return parts.join('\n');
}

const MIME: Record<ExportFormat, string> = {
  md: 'text/markdown;charset=utf-8',
  txt: 'text/plain;charset=utf-8',
  html: 'text/html;charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

/** 生成真文件字节（落盘进右栏「文件」与浏览器下载共用同一真源） */
export function buildExportFile(
  baseName: string, sections: ExportSection[], format: ExportFormat,
): { filename: string; bytes: Uint8Array } {
  const filename = sanitizeFilename(`${baseName}.${format}`);
  const content = buildExportContent(baseName, sections, format);
  return { filename, bytes: buildDeliverBytes(filename, content) };
}

/** 生成真文件并下载，返回实际文件名 */
export function downloadExport(
  baseName: string, sections: ExportSection[], format: ExportFormat,
): string {
  const { filename, bytes } = buildExportFile(baseName, sections, format);
  downloadBlob(new Blob([bytes as BlobPart], { type: MIME[format] }), filename);
  return filename;
}
