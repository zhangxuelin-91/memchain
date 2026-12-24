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

// 扩展名真源：与 Deliverables 预览分类（文本/图片/文档/音视频/
// 压缩包）保持一致——能预览的必须能被提取出卡，反之亦然（0.4.12）。
// tar.gz 是双扩展名，须排在 gz 前面先匹配。
const EXT =
  'tar\\.gz|apk|exe|msi|zip|rar|7z|gz|tgz|jar|war|ear|ipa|aab|xapk|epub|cbz'
  + '|pdf|docx?|xlsx?|pptx?|md|markdown|txt|html?|csv|tsv|json|xml|ya?ml|toml|ini|log'
  + '|png|jpe?g|gif|webp|bmp|svg|ico'
  + '|mp3|wav|m4a|ogg|flac|mp4|webm|mov|m4v'
  + '|py|js|mjs|ts|tsx|jsx|rs|go|java|c|h|cpp|sh|sql|vue|php|rb|css';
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
  let p = raw.trim()
    .replace(/^[`"'「『（(【\[]+/, '')
    .replace(/[`"'」』）)】\].,，。；：、]+$/, '')
    .replace(/^sandbox:\/\//, '')
    .replace(/^file:\/\//, '');
  // URL 编码路径（%E6%8A%A5%E5%91%8A%208A.pdf）先解码再去重，
  // 与未编码的同一文件只出一张卡；坏编码原样保留不抛错。
  if (/%[0-9A-Fa-f]{2}/.test(p)) {
    try { p = decodeURIComponent(p); } catch { /* 保留原文 */ }
  }
  return p;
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
    if (!/[\\/]/.test(p)) {
      const n = fileNameOf(p).toLowerCase();
      // 裸名与已见同名、或是已见空格文件名的尾巴（报告 8A.pdf
      // 裸扫截出的 8A.pdf）都视为同一交付
      if (seenNames.has(n)
        || [...seenNames].some((x) => x.endsWith(` ${n}`))) return;
    }
    if (/^https?:\/\//i.test(p) || p.includes('://')) return;
    if (!new RegExp(String.raw`\.(?:${EXT})$`, 'i').test(p)) return;
    // 纯文件名要有像文件名的样子，挡掉 1.2.3.json 之类版本号误报
    const name = fileNameOf(p);
    if (/^[\d.]+$/.test(name.replace(/\.[^.]+$/, ''))) return;
    seen.add(p.toLowerCase());
    seenNames.add(name.toLowerCase());
    out.push(p);
  };
  // 先提取带明确边界的路径并把原文片段遮掉，再扫裸路径：
  // 否则「[报告](报告%208A.pdf)」解码出真卡后，裸扫还会从
  // %20 后面截出「8A.pdf」假卡；尖括号/引号空格路径同理。
  let rest = text;
  const mask = (re: RegExp, take: (m: RegExpMatchArray) => string) => {
    rest = rest.replace(re, (whole, ...args) => {
      const m = [whole, ...args.slice(0, -2)] as unknown as RegExpMatchArray;
      push(take(m));
      return ' '.repeat(whole.length);
    });
  };
  // Markdown 链接：<空格路径> / "空格路径" / '空格路径' /
  // 裸目标（可带 "标题"）；目标先解码再去重（cleanPath 内）。
  mask(
    /\[[^\]]*\]\(\s*(?:<([^>]*)>|"([^"]*)"|'([^']*)'|([^\s)]+)(?:\s+"[^"]*")?)\s*\)/g,
    (m) => m[1] ?? m[2] ?? m[3] ?? m[4] ?? '',
  );
  // sandbox:// / file:// 显式本地链接
  mask(/(?:sandbox|file):\/\/[^\s)\]]+/gi, (m) => m[0]);
  // 引号/反引号包住的空格路径（裸扫会截成尾巴假卡）
  mask(new RegExp(String.raw`[\`"']([^\`"'\n]*\s[^\`"'\n]*\.(?:${EXT}))[\`"']`, 'gi'),
    (m) => m[1]);
  // URL 编码的裸路径 token：整体解码提取，不让裸扫截片段
  mask(/[^\s`"'<>()[\],，。；：、]*%[0-9A-Fa-f]{2}[^\s`"'<>()[\],，。；：、]*/g, (m) => m[0]);
  // 网址整体遮掉：example.com/a.pdf 不是本机交付文件
  rest = rest.replace(/https?:\/\/[^\s)\]]+/gi,
    (w) => ' '.repeat(w.length));
  for (const m of rest.matchAll(PATH_RE)) push(m[0]);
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
 * 扫描项 path=workPath/name（0.4.12 补回目录，不再丢目录读错文件）；
 * 与消息卡指向同一文件时去重：全路径相同、一方是另一方的路径后缀
 * （消息写相对路径、扫描是 workPath 全路径），或消息只有裸文件名
 * 且同名（代价：工作区根目录真有同名另一文件会被消息卡遮住，
 * 右栏文件页仍可见）。同名不同目录的全路径都保留。 */
export function mergeDeliverables(
  base: Deliverable[], extra: Deliverable[],
): Deliverable[] {
  const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
  const basePaths = base.map((d) => norm(d.path));
  const bareNames = new Set(base
    .filter((d) => !/[\\/]/.test(d.path))
    .map((d) => fileNameOf(d.path).toLowerCase()));
  const merged = [...base];
  for (const d of extra) {
    const p = norm(d.path);
    if (basePaths.some((b) => b === p || p.endsWith(`/${b}`) || b.endsWith(`/${p}`))) continue;
    if (!/[\\/]/.test(d.path)
      && base.some((b) => fileNameOf(b.path).toLowerCase()
        === fileNameOf(d.path).toLowerCase())) continue;
    if (bareNames.has(fileNameOf(d.path).toLowerCase())) continue;
    basePaths.push(p);
    merged.push(d);
  }
  return merged.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
}
