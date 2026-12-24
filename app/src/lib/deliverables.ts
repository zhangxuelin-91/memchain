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

/** 路径 canonical 去重键：斜杠/大小写/./../重复分隔符/盘符
 * 形式统一，`./out/a.pdf`、`out//a.pdf`、`out/x/../a.pdf`、
 * `C:\\ws\\a.pdf` 与 `c:/ws/a.pdf` 算同一文件。仅作去重键，
 * 不改展示/读取用的原路径。相对路径的 leading .. 保留。 */
export function canonicalPathKey(path: string): string {
  let p = path.trim().replace(/\\/g, '/')
    .replace(/^sandbox:\/\//i, '').replace(/^file:\/\//i, '');
  let prefix = '';
  if (/^[A-Za-z]:/.test(p)) { prefix = `${p[0].toLowerCase()}:`; p = p.slice(2); }
  else if (p.startsWith('//')) { prefix = '//'; p = p.replace(/^\/+/, ''); }
  else if (p.startsWith('/')) { prefix = '/'; p = p.replace(/^\/+/, ''); }
  else if (p.startsWith('~/')) { prefix = '~/'; p = p.slice(2); }
  const segs: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (segs.length && segs[segs.length - 1] !== '..') segs.pop();
      else if (!prefix) segs.push('..');
      continue;
    }
    segs.push(seg);
  }
  return (prefix + segs.join('/')).toLowerCase();
}

/** 工作区扫描的扩展名过滤：只收能交付/预览的类型，
 * .tmp/.lock/无扩展名等过程文件不冒充交付卡。 */
export function hasDeliverableExt(name: string): boolean {
  return new RegExp(String.raw`\.(?:${EXT})$`, 'i').test(name);
}

/** 当前对话 + 全部子孙对话 id（BFS，环安全） */
export function subtreeIds(sessions: Session[], rootId: string | null): string[] {
  if (!rootId) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const queue = [rootId];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    for (const x of sessions) if (x.parent === id) queue.push(x.id);
  }
  return out;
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
    if (!p || seen.has(canonicalPathKey(p))) return;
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
    seen.add(canonicalPathKey(p));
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

/** 当前对话 + 全部子孙对话的交付文件（助手消息来源）。
 * 去重按 canonical 全路径；裸文件名只在已有同名全路径卡时
 * 才视为同一交付（两遍扫，顺序无关），同名不同目录都保留。 */
export function deliverablesOf(
  sessions: Session[], rootId: string | null,
): Deliverable[] {
  if (!rootId) return [];
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const collected: Deliverable[] = [];
  const have = new Set<string>();
  for (const id of subtreeIds(sessions, rootId)) {
    const s = byId.get(id);
    if (!s) continue;
    for (const m of s.messages) {
      if (m.role !== 'assistant') continue;
      for (const p of extractPaths(m.text)) {
        const key = canonicalPathKey(p);
        if (have.has(key)) continue;
        have.add(key);
        collected.push({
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
  const fullNames = new Set(collected
    .filter((d) => /[\\/]/.test(d.path))
    .map((d) => d.name.toLowerCase()));
  return collected.filter((d) => /[\\/]/.test(d.path)
    || !fullNames.has(d.name.toLowerCase()));
}

/** 并入工作区扫描结果（本对话期间产生），新的在前。
 * 去重只认 canonical 全路径相同，或相对路径（带目录）是扫描
 * 全路径的后缀——裸文件名同名不再一刀切误杀：扫描同名只有
 * 一个时并入消息卡（补全真实路径/大小，保留交付说明）；
 * 多个同名在不同目录时全部保留、撤下无目录信息的裸名卡，
 * 用户看到的是真实存在的几份而不是被遮住一份。 */
export function mergeDeliverables(
  base: Deliverable[], extra: Deliverable[],
): Deliverable[] {
  const merged = base.map((d) => ({ ...d }));
  const isBare = (d: Deliverable) => !/[\\/]/.test(d.path);
  const sameFile = (a: Deliverable, b: Deliverable) => {
    const ka = canonicalPathKey(a.path);
    const kb = canonicalPathKey(b.path);
    if (ka === kb) return true;
    // 相对路径（带目录段）与全路径后缀互认；裸名不走后缀，
    // 否则 sub/a.pdf、other/a.pdf 会被一张裸名卡全遮住。
    if (!isBare(a) && kb.endsWith(`/${ka}`)) return true;
    if (!isBare(b) && ka.endsWith(`/${kb}`)) return true;
    return false;
  };
  // 裸名消息卡的同名扫描候选数（决定并入还是撤卡保全）
  const bareBase = merged.filter(isBare);
  const ambiguousBare = new Set<string>();
  for (const b of bareBase) {
    const cands = extra.filter(
      (d) => d.name.toLowerCase() === b.name.toLowerCase());
    if (cands.length > 1) ambiguousBare.add(canonicalPathKey(b.path));
  }
  const kept = merged.filter(
    (d) => !ambiguousBare.has(canonicalPathKey(d.path)));
  for (const d of extra) {
    const hit = kept.find((b) => sameFile(b, d));
    if (hit) {
      // 同一文件：补扫描到的真实大小/时间，说明保留消息侧
      hit.size = hit.size ?? d.size;
      hit.mtime = Math.max(hit.mtime ?? 0, d.mtime ?? 0) || undefined;
      continue;
    }
    if (!isBare(d)) {
      const bare = kept.find((b) => isBare(b)
        && b.name.toLowerCase() === d.name.toLowerCase());
      if (bare) {
        // 唯一同名：裸名卡升级为真实路径卡，不重复出两张
        bare.path = d.path;
        bare.size = bare.size ?? d.size;
        bare.mtime = Math.max(bare.mtime ?? 0, d.mtime ?? 0) || undefined;
        continue;
      }
    } else if (kept.some(
      (b) => b.name.toLowerCase() === d.name.toLowerCase())) {
      continue; // 扫描裸名与已有卡同名，信息更少，丢弃
    }
    kept.push({ ...d });
  }
  return kept.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
}
