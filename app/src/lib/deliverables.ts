// 本对话交付产物：只收当前对话（含子对话）里助手交付/提到的文件，
// 不是整个工作区浏览。来源：助手消息里的路径、Markdown 链接、
// 代码块路径；工作区里本对话期间新产生的文件由组件另行并入。
import type { Session } from './types';

export interface Deliverable {
  /** 打开/读取用的路径（相对工作区或绝对） */
  path: string;
  name: string;
  /** 说明行：来自哪个对话 / 本对话期间产生 */
  desc: string;
  size?: number;
  mtime?: number;
}

const EXT =
  'apk|exe|msi|zip|rar|7z|pdf|docx?|xlsx?|pptx?|md|txt|html?|png|jpe?g|gif|webp|svg|mp3|mp4|mov|wav|json|csv|py|js|ts|tsx|rs|css';
const PATH_RE = new RegExp(
  String.raw`(?:[A-Za-z]:[\\/]|~[\\/]|\.{0,2}[\\/]|[\w\u4e00-\u9fff.-]+[\\/])[\w\u4e00-\u9fff.\-\\/]*\.(?:${EXT})\b`
  + String.raw`|[\w\u4e00-\u9fff-]+\.(?:${EXT})\b`,
  'gi',
);

export function fileNameOf(path: string): string {
  const clean = path.replace(/[）)】」』，。；：、\s]+$/, '');
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

function cleanPath(raw: string): string {
  return raw.trim()
    .replace(/^[`"'「『（(【\[]+/, '')
    .replace(/[`"'」』）)】\].,，。；：、]+$/, '')
    .replace(/^sandbox:\/\//, '')
    .replace(/^file:\/\//, '');
}

/** 从一段助手文本里提取文件路径（去重、过滤网址与版本号误报） */
export function extractPaths(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const seenNames = new Set<string>();
  const push = (raw: string) => {
    const p = cleanPath(raw).replace(/^[和与及、]+/, '');
    // 全路径去重；裸文件名与已见同名文件视为同一交付（不重复出卡），
    // 同名不同目录的全路径都保留
    if (!p || seen.has(p.toLowerCase())) return;
    if (!/[\\/]/.test(p) && seenNames.has(fileNameOf(p).toLowerCase())) return;
    if (/^https?:\/\//i.test(p) || p.includes('://')) return;
    if (!new RegExp(String.raw`\.(?:${EXT})$`, 'i').test(p)) return;
    // 纯文件名要有像文件名的样子，挡掉 1.2.3.json 之类版本号误报
    const name = fileNameOf(p);
    if (/^[\d.]+$/.test(name.replace(/\.[^.]+$/, ''))) return;
    seen.add(p.toLowerCase());
    seenNames.add(name.toLowerCase());
    out.push(p);
  };
  // Markdown 链接目标优先
  for (const m of text.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) push(m[1]);
  for (const m of text.matchAll(PATH_RE)) push(m[0]);
  return out;
}

/** 当前对话 + 全部子孙对话的交付文件（助手消息来源） */
export function deliverablesOf(
  sessions: Session[], rootId: string | null,
): Deliverable[] {
  if (!rootId) return [];
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const subtree: Session[] = [];
  const queue = [rootId];
  const seen = new Set<string>();
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const s = byId.get(id);
    if (!s) continue;
    subtree.push(s);
    for (const x of sessions) if (x.parent === id) queue.push(x.id);
  }
  const out: Deliverable[] = [];
  const have = new Set<string>();
  const haveNames = new Set<string>();
  for (const s of subtree) {
    for (const m of s.messages) {
      if (m.role !== 'assistant') continue;
      for (const p of extractPaths(m.text)) {
        const key = p.toLowerCase();
        if (have.has(key)) continue;
        if (!/[\\/]/.test(p) && haveNames.has(fileNameOf(p).toLowerCase())) continue;
        have.add(key);
        haveNames.add(fileNameOf(p).toLowerCase());
        out.push({
          path: p,
          name: fileNameOf(p),
          desc: s.id === rootId
            ? '本对话交付的文件'
            : `子对话「${s.title}」交付的文件`,
          mtime: m.created,
        });
      }
    }
  }
  return out;
}

/** 并入工作区扫描结果（本对话期间产生），按全路径去重（同名不同目录都保留），新的在前。
 * 扫描项只有裸文件名（listFiles 一层、path=name）时，与消息里已交付的
 * 同名全路径视为同一文件，不再重复出卡（审计 0.4.8 后小修；
 * 代价：工作区根目录真有同名另一文件会被消息卡遮住，右栏文件页仍可见）。 */
export function mergeDeliverables(
  base: Deliverable[], extra: Deliverable[],
): Deliverable[] {
  const have = new Set(base.map((d) => d.path.toLowerCase()));
  const haveNames = new Set(base.map((d) => fileNameOf(d.path).toLowerCase()));
  const merged = [...base];
  for (const d of extra) {
    if (have.has(d.path.toLowerCase())) continue;
    if (!/[\\/]/.test(d.path) && haveNames.has(fileNameOf(d.path).toLowerCase())) continue;
    have.add(d.path.toLowerCase());
    merged.push(d);
  }
  return merged.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
}
