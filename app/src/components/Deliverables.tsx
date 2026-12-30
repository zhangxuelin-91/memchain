// 交付文件卡（仿截图）：图标 + 文件名 + 说明 + 右侧打开方式下拉。
// 文件只收当前对话（含子对话）交付的产物：助手消息提到的路径 +
// 工作区里本对话期间新产生的文件。对话底部展示，右栏「文件」同源。
import { useEffect, useMemo, useRef, useState } from 'react';
import { errText } from '../lib/ui';
import { normalizeCopyPath } from '../lib/paths';
import { createPortal } from 'react-dom';
import * as api from '../lib/api';
import { fmtSize } from '../lib/compose';
import {
  ARCHIVE_EXTS, AUDIO_EXTS, canonicalPathKey, deliverablesOf,
  DOC_EXTS, FRAME_EXTS, hasDeliverableExt, IMG_EXTS,
  isIntermediateDeliverable, isNoExtDeliverable, META_EXTS,
  mergeDeliverables, subtreeIds, TEXT_EXTS, VIDEO_EXTS,
  type Deliverable,
} from '../lib/deliverables';
import type { Message } from '../lib/types';
import { useActiveSession, useAppStore } from '../store/useAppStore';
import { IconChevronD, IconClose, IconFile } from './icons';


const joinPath = (dir: string, name: string) =>
  dir ? `${dir.replace(/[/\\]+$/, '')}/${name}` : name;

/** 路径的父目录（存在校验按目录批量列）；裸名归工作区 */
function parentDir(path: string, fallback: string): string {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  if (cut < 0) return fallback;
  if (cut === 0) return '/';
  if (cut === 2 && path[1] === ':') return path.slice(0, 3);
  return path.slice(0, cut);
}

const isAbsolutePath = (path: string) =>
  /^([A-Za-z]:[\\/]|\\\\|\/|~[\\/])/.test(path);

/** 相对交付路径按本对话 workPath 解析（0.4.13）：消息里的
 * out/a.pdf、裸名 a.pdf 指的是工作路径下的文件，旧版 fileMeta
 * 与读取都按全局工作区根解析，workPath 非根时签名查错文件、
 * 预览读错/读不到。绝对/盘符/~/UNC 路径原样。 */
function resolvePath(path: string, workPath: string): string {
  if (!workPath || isAbsolutePath(path)) return path;
  return joinPath(workPath, path.replace(/^\.\//, ''));
}
const parentDirOf = (path: string, workPath: string) =>
  parentDir(resolvePath(path, workPath), workPath);

// 扫描跳过的过程目录：依赖/构建/版本库/附件不是交付产物
const SCAN_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'target', 'dist', 'build', '.next',
  '__pycache__', 'attachments', '.cache', 'vendor',
  // 0.7.7 中间文件目录：只进工作区，永不出产物卡
  '.memchain-intermediate',
]);
const SCAN_MAX_DEPTH = 3;
const SCAN_MAX_DIRS = 48;

/** 限深递归扫工作区（旧版只扫顶层，子目录交付全漏）：
 * 深度≤3、目录≤48、扩展名过滤、隐藏/过程目录跳过。
 * 归属不只看 mtime：须在本对话存续窗内，且同一时刻没有
 * 另一个同工作区对话也存续（否则分不清是谁产的，不冒认，
 * 消息里明确提到的文件不受此限）。 */
async function scanWorkspace(
  workPath: string, created: number, until: number,
  ambiguous: (mtime: number) => boolean,
): Promise<Deliverable[]> {
  const out: Deliverable[] = [];
  const visited = new Set<string>();
  const queue: { path?: string; depth: number; rel: string }[] =
    [{ path: workPath || undefined, depth: 0, rel: '' }];
  let dirs = 0;
  while (queue.length && dirs < SCAN_MAX_DIRS) {
    const batch = queue.splice(0, 6);
    dirs += batch.length;
    const results = await Promise.all(batch.map(async (q) => {
      try { return { q, d: await api.listFiles(q.path) }; }
      catch { return null; }
    }));
    for (const r of results) {
      if (!r) continue;
      const base = r.d.path || r.q.path || workPath;
      const key = canonicalPathKey(base);
      if (visited.has(key)) continue;
      visited.add(key);
      for (const f of r.d.files) {
        if (f.dir) {
          if (r.q.depth < SCAN_MAX_DEPTH && !f.name.startsWith('.')
            && !SCAN_SKIP_DIRS.has(f.name.toLowerCase())) {
            queue.push({
              path: joinPath(base, f.name), depth: r.q.depth + 1,
              rel: r.q.rel ? `${r.q.rel}/${f.name}` : f.name,
            });
          }
        } else if ((!f.name.startsWith('.') || isNoExtDeliverable(f.name))
          && hasDeliverableExt(f.name)
          // 扫描只认最终产物：脚本/日志/中间报告不出卡
          && !isIntermediateDeliverable(f.name)
          && f.mtime >= created && f.mtime <= until
          && !ambiguous(f.mtime)) {
          out.push({
            // path 必须带目录：只写裸文件名会去工作区根目录读
            // 同名另一文件（或读不到），workPath 非根时全错
            path: joinPath(base, f.name), name: f.name,
            desc: r.q.rel
              ? `本对话期间产生的文件（${r.q.rel}/）`
              : '本对话期间产生的文件',
            size: f.size, mtime: f.mtime,
          });
        }
      }
    }
  }
  return out.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0)).slice(0, 20);
}

/** 三处 hook 实例（底部条/右栏/插件页）共享同一份在途/
 * 已完成请求（0.4.19 P0 单例化）：同 key 只真扫/真校验/
 * 真拉子消息一次，旧版三份各跑一遍。key 含全部输入
 * （含生成结束 epoch），输入变自然换 key 重跑；缓存只留
 * 最近几条，失败即逐出可重试。 */
const sharedPromises = new Map<string, Promise<unknown>>();
function sharedOnce<T>(key: string, run: () => Promise<T>): Promise<T> {
  const hit = sharedPromises.get(key) as Promise<T> | undefined;
  if (hit) return hit;
  const p = run();
  sharedPromises.set(key, p);
  p.catch(() => {
    if (sharedPromises.get(key) === p) sharedPromises.delete(key);
  });
  while (sharedPromises.size > 24) {
    const oldest = sharedPromises.keys().next().value as string;
    if (oldest === key) break;
    sharedPromises.delete(oldest);
  }
  return p;
}
const EMPTY_DELIVERABLES: Deliverable[] = [];

/** 当前对话交付产物：消息提取（含子对话按需拉消息）+
 * 工作区限深扫描并入；消息路径做存在校验，幻觉/已删路径
 * 不出死卡（目录列不出时保留，不误杀权限外真文件）。
 * enabled=false（插件页/右栏 hidden 保活）时不提取不扫描
 * 不校验（0.4.19），显形再跑，提取走逐消息缓存秒回。 */
export function useDeliverables(enabled = true): Deliverable[] {
  const s = useAppStore();
  const session = useActiveSession();
  const [extra, setExtra] = useState<Deliverable[]>([]);
  // 子对话消息缓存带版本（拉取时该子对话的 updated）：子对话
  // 后续有新回复时 updated 变大，缓存失效重拉，旧版拉过一次
  // 永不更新、子对话新交付文件永远不出卡（0.4.13）。
  const [childMsgs, setChildMsgs] = useState<
    Record<string, { msgs: Message[]; updated: number }>>({});
  const [verified, setVerified] = useState<{
    key: string; keep: Set<string>;
    meta: Map<string, { size: number; mtime: number }>;
  } | null>(null);
  const rootId = session?.id ?? null;
  const created = session?.created ?? 0;
  const workPath = session?.workPath || s.health?.workspace || '';
  const msgCount = session?.messages.length ?? 0;
  const updated = session?.updated ?? 0;
  // 生成结束重扫+重校验（0.4.19）：回复完成时 msgCount
  // 不变（流式尾条原地补齐），旧版扫描/校验 effect 不重跑，
  // 生成期间写出的文件不出卡、提到但当时不存在被撤的卡
  // 不回来。busy/generatingId 下降沿递增 epoch 进依赖与
  // 共享缓存 key，强制重扫重校验。
  const genActive = s.busy || !!s.generatingId;
  const [genEpoch, setGenEpoch] = useState(0);
  const prevGenRef = useRef(genActive);
  useEffect(() => {
    if (prevGenRef.current && !genActive) setGenEpoch((e) => e + 1);
    prevGenRef.current = genActive;
  }, [genActive]);
  const subtree = useMemo(
    () => subtreeIds(s.sessions, rootId), [s.sessions, rootId]);
  const subtreeKey = subtree.join('|');
  // 子对话懒加载未拉过消息时其交付全漏：按需拉（上限 20 个），
  // 只存本地不写 store，拉不到的跳过不报错打扰。
  const needChild = useMemo(() => s.sessions
    .filter((x) => x.id !== rootId && subtree.includes(x.id)
      && !x.loaded && x.messages.length === 0
      && (childMsgs[x.id]?.updated ?? -1) < (x.updated || 0))
    .map((x) => ({ id: x.id, updated: x.updated || 0 })).slice(0, 20),
  [s.sessions, rootId, subtree, childMsgs]);
  const needKey = needChild.map((x) => `${x.id}@${x.updated}`).join('|');
  useEffect(() => {
    if (!enabled || !needKey || s.conn !== 'online') return;
    let alive = true;
    const wanted = needKey.split('|').map((t) => {
      const at = t.lastIndexOf('@');
      return { id: t.slice(0, at), updated: Number(t.slice(at + 1)) || 0 };
    });
    sharedOnce(`child:${needKey}`, () => Promise.allSettled(
      wanted.map(async ({ id, updated }) => ({
        id, updated, messages: await api.listMessages(id),
      })))).then((rs) => {
      if (!alive) return;
      setChildMsgs((prev) => {
        const next = { ...prev };
        for (const r of rs) {
          if (r.status !== 'fulfilled') continue;
          // 版本记请求发出时的 updated：拉取期间子对话又更新
          // 的话下一轮 needChild 仍命中、自动再拉，不吞新消息。
          if ((next[r.value.id]?.updated ?? -1) <= r.value.updated) {
            next[r.value.id] = {
              msgs: r.value.messages, updated: r.value.updated,
            };
          }
        }
        return next;
      });
    });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, needKey, s.conn]);
  // 只在换对话/换工作路径时清扫描结果；msgCount/生成结束
  // 重扫不清，免得卡片先消失再回来闪烁。
  const scanIdentityRef = useRef('');
  useEffect(() => {
    const identity = `${rootId}|${created}|${workPath}`;
    if (scanIdentityRef.current !== identity) {
      scanIdentityRef.current = identity;
      setExtra([]);
    }
    if (!enabled || !rootId || s.conn !== 'online' || !created) return;
    let alive = true;
    const inSubtree = new Set(subtreeKey.split('|'));
    const others = s.sessions.filter((x) => !inSubtree.has(x.id)
      && canonicalPathKey(x.workPath || s.health?.workspace || '')
        === canonicalPathKey(workPath));
    const ambiguous = (mtime: number) => others.some(
      (x) => x.created <= mtime && mtime <= (x.updated || x.created));
    // 存续窗：创建到最后活动 +10 分钟宽限（长任务写文件在
    // 回复落库前）；旧对话重开时今天别处改的文件不串进来。
    const until = Math.max(updated, created) + 600_000;
    const scanKey = `scan:${rootId}|${created}|${workPath}|${msgCount}`
      + `|${genEpoch}|${until}|`
      + others.map((x) => `${x.id}:${x.created}:${x.updated || 0}`).join(',');
    sharedOnce(scanKey, () => scanWorkspace(workPath, created, until, ambiguous))
      .then((fresh) => { if (alive) setExtra(fresh); })
      .catch(() => { /* 读不到就只显示消息里提到的，不报错打扰 */ });
    return () => { alive = false; };
    // msgCount 变化（新回复交付文件）/生成结束（genEpoch）时重扫
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, rootId, created, workPath, s.conn, msgCount, genEpoch]);
  // store 里已加载的消息是真源，缓存只补未加载的子对话，
  // 不许旧缓存盖掉后来加载到的新消息。
  const effective = useMemo(() => s.sessions.map((x) => (!x.loaded
    && x.messages.length === 0 && childMsgs[x.id]
    ? { ...x, messages: childMsgs[x.id].msgs } : x)),
  [s.sessions, childMsgs]);
  // 提取 useMemo + 逐消息 WeakMap 缓存（0.4.19）：旧版
  // baseAll 每渲染全量重跑，store 任意变化三处实例各扫
  // 一遍全历史。hidden 保活实例 enabled=false 不提取。
  const baseAll = useMemo(
    () => (enabled ? deliverablesOf(effective, rootId) : EMPTY_DELIVERABLES),
    [enabled, effective, rootId]);
  const baseKey = useMemo(
    () => baseAll.map((d) => canonicalPathKey(d.path)).join('|'), [baseAll]);
  // 存在校验：按父目录批量列（≤16 个目录），列得清且文件
  // 不在其中才撤卡；列失败（权限外/相对家目录/断线）保留。
  useEffect(() => {
    if (!enabled || !baseKey || s.conn !== 'online') return;
    let alive = true;
    const dirs = [...new Set([
      ...(workPath ? [workPath] : []),
      ...baseAll.map((d) => parentDirOf(d.path, workPath)),
    ])].slice(0, 16);
    sharedOnce(`verify:${baseKey}|${workPath}|${genEpoch}`, () =>
      Promise.all(dirs.map(async (dir) => {
        try { return { dir, d: await api.listFiles(dir || undefined) }; }
        catch { return { dir, d: null }; }
      }))).then((listings) => {
      if (!alive) return;
      const byDir = new Map(listings.map((x) => [x.dir, x.d]));
      const keep = new Set<string>();
      const meta = new Map<string, { size: number; mtime: number }>();
      const workListable = !workPath || !!byDir.get(workPath);
      for (const d of baseAll) {
        const dir = parentDirOf(d.path, workPath);
        const listing = byDir.get(dir);
        const key = canonicalPathKey(d.path);
        if (!listing) {
          // workPath 本身列得清、相对路径的父目录却列不出：
          // 目录在工作路径下真不存在（如空格路径启发式吞了
          // 正文），撤卡；绝对/权限外路径列不出仍保留不误杀。
          // 目录超 16 个上限没轮到查的不算列不出，保留。
          const resolved = resolvePath(d.path, workPath);
          const insideWork = !!workPath && workListable && byDir.has(dir)
            && canonicalPathKey(resolved)
              .startsWith(`${canonicalPathKey(workPath)}/`);
          if (!insideWork) keep.add(key);
          continue;
        }
        const hit = listing.files.find((f) => !f.dir
          && f.name.toLowerCase() === d.name.toLowerCase());
        if (hit) {
          keep.add(key);
          meta.set(key, { size: hit.size, mtime: hit.mtime });
        }
      }
      setVerified({ key: baseKey, keep, meta });
    }).catch(() => { /* 校验失败保留原卡，不误杀 */ });
    return () => { alive = false; };
    // genEpoch：生成结束重校验（当时不存在被撤的卡回来）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, baseKey, workPath, s.conn, genEpoch]);
  const base = useMemo(() => (verified && verified.key === baseKey
    ? baseAll
      .filter((d) => verified.keep.has(canonicalPathKey(d.path)))
      .map((d) => {
        const m = verified.meta.get(canonicalPathKey(d.path));
        return m ? { ...d, size: d.size ?? m.size } : d;
      })
    : baseAll), [verified, baseKey, baseAll]);
  const merged = useMemo(
    () => (enabled ? mergeDeliverables(base, extra) : EMPTY_DELIVERABLES),
    [enabled, base, extra]);
  return merged;
}

type OpenWay = 'view' | 'system' | 'reveal' | 'download' | 'copy' | 'mention';
const WAYS: { id: OpenWay; label: string }[] = [
  { id: 'view', label: '在软件内查看' },
  { id: 'system', label: '打开文件' },
  { id: 'reveal', label: '在资源管理器中显示' },
  { id: 'download', label: '下载到本机' },
  { id: 'copy', label: '复制文件路径' },
  { id: 'mention', label: '引用到对话' },
];

// 扩展名分类表在 lib/deliverables 单一真源（提取/扫描/路由共用）
const extOf = (name: string) => {
  // .env.local 等白名单点文件按文本预览（0.4.19）：旧版
  // 把 local 当扩展名落元信息卡。
  if (isNoExtDeliverable(name)) return '';
  const tar = /\.(tar\.(?:gz|bz2|xz))$/i.exec(name);
  if (tar) return tar[1].toLowerCase();
  const dot = name.lastIndexOf('.');
  // 无扩展名（README/Makefile）返回 '' 走文本预览，旧版把整个
  // 文件名当扩展名，路由落到二进制死路。
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
};

interface ZipEntry { name: string; size: number; packed: number }
interface Viewer { name: string; kind: 'image' | 'text' | 'frame' | 'doc' | 'video' | 'audio' | 'archive' | 'meta'; src: string; blob?: Blob; entries?: ZipEntry[]; icon?: string; stamp: number; truncated?: boolean; size?: number; mtime?: number; path?: string; note?: string }
// ZIP/APK/JAR 中央目录解析（APK 本质 zip）：不解压全包，目录秒开；
// 找启动图标（res/mipmap*/ic_launcher*.png 优先）单独抽出显示。
/** ZIP64 extra field (0x0001)：中央目录里 size/packed/local
 * 偏移为 0xFFFFFFFF 时真值按序存在 extra 里（0.4.17，旧版
 * 直接把 4294967295 当大小显示、图标偏移指飞）。 */
function zip64Values(
  v: DataView, extraOff: number, extraLen: number,
  fields: ('size' | 'packed' | 'local')[],
): Partial<Record<'size' | 'packed' | 'local', number>> {
  const out: Partial<Record<'size' | 'packed' | 'local', number>> = {};
  let off = extraOff;
  const end = Math.min(extraOff + extraLen, v.byteLength);
  while (off + 4 <= end) {
    const id = v.getUint16(off, true);
    const len = v.getUint16(off + 2, true);
    if (id === 0x0001) {
      let cur = off + 4;
      for (const f of fields) {
        if (cur + 8 > end) break;
        out[f] = Number(v.getBigUint64(cur, true));
        cur += 8;
      }
      break;
    }
    off += 4 + len;
  }
  return out;
}
/** EOCD64：EOCD 前 20 字节 locator(0x07064b50) 指向 record
 * (0x06064b50)，真 count/cdSize/cdOff 在 record 里。buf 为
 * 整包或尾部段，base 是 buf 在文件中的起始偏移。 */
function zip64Dir(
  v: DataView, eocd: number, base: number,
): { count: number; cdSize: number; cdOff: number } | null {
  const loc = eocd - 20;
  if (loc < 0 || v.getUint32(loc, true) !== 0x07064b50) return null;
  const recOff = Number(v.getBigUint64(loc + 8, true)) - base;
  if (recOff < 0 || recOff + 56 > v.byteLength
    || v.getUint32(recOff, true) !== 0x06064b50) return null;
  return {
    count: Number(v.getBigUint64(recOff + 32, true)),
    cdSize: Number(v.getBigUint64(recOff + 40, true)),
    cdOff: Number(v.getBigUint64(recOff + 48, true)),
  };
}
function parseZip(buf: ArrayBuffer): { entries: ZipEntry[]; total: number; iconAt?: { off: number; packed: number; method: number; size?: number } } {
  const v = new DataView(buf); const u8 = new Uint8Array(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP/APK 包（找不到中央目录）');
  let count = v.getUint16(eocd + 10, true);
  let off = v.getUint32(eocd + 16, true);
  if (count === 0xffff || off === 0xffffffff
    || v.getUint32(eocd + 12, true) === 0xffffffff) {
    const z64 = zip64Dir(v, eocd, 0);
    if (!z64) throw new Error('ZIP64 包目录定位失败，请在文件管理器里打开');
    count = z64.count;
    off = z64.cdOff;
  }
  const dec = new TextDecoder();
  const entries: ZipEntry[] = []; let iconAt;
  for (let n = 0; n < count && off + 46 <= buf.byteLength; n++) {
    if (v.getUint32(off, true) !== 0x02014b50) break;
    const method = v.getUint16(off + 10, true);
    let packed = v.getUint32(off + 20, true);
    let size = v.getUint32(off + 24, true);
    const nl = v.getUint16(off + 28, true);
    const xl = v.getUint16(off + 30, true);
    const cl = v.getUint16(off + 32, true);
    let local = v.getUint32(off + 42, true);
    const flags = v.getUint16(off + 8, true);
    if (size === 0xffffffff || packed === 0xffffffff || local === 0xffffffff) {
      const fields = [
        ...(size === 0xffffffff ? ['size' as const] : []),
        ...(packed === 0xffffffff ? ['packed' as const] : []),
        ...(local === 0xffffffff ? ['local' as const] : []),
      ];
      const z = zip64Values(v, off + 46 + nl, xl, fields);
      size = z.size ?? size;
      packed = z.packed ?? packed;
      local = z.local ?? local;
    }
    // flag bit11=UTF-8；未置位多为中文 Windows GBK 文件名
    const name = (flags & 0x800 ? dec : new TextDecoder('gbk'))
      .decode(u8.subarray(off + 46, off + 46 + nl));
    entries.push({ name, size, packed });
    if (/ic_launcher[^/]*\.(png|webp)$/i.test(name)
      && (!iconAt || size > (iconAt.size ?? 0))) {
      iconAt = { off: local, packed, method, size };
    }
    off += 46 + nl + xl + cl;
  }
  return { entries, total: count, iconAt };
}
async function zipIcon(buf: ArrayBuffer, at?: { off: number; packed: number; method: number }): Promise<string | undefined> {
  if (!at) return undefined;
  try {
    const v = new DataView(buf);
    const nl = v.getUint16(at.off + 26, true); const xl = v.getUint16(at.off + 28, true);
    const start = at.off + 30 + nl + xl;
    const raw = buf.slice(start, start + at.packed);
    const data = at.method === 0 ? raw
      : await new Response(new Blob([raw]).stream()
        .pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
    return URL.createObjectURL(new Blob([data], { type: 'image/png' }));
  } catch { return undefined; }
}

// 大包（>8MB APK/ZIP）定点读：先拉尾部找 EOCD，再按中央
// 目录偏移/长度只拉目录段，不整包 base64（旧版超 8MB 直接拒，
// 真实 APK 几乎都打不开）。图标在目录段外时单独定点抽。
async function fetchRange(path: string, offset: number, len: number):
Promise<{ buf: ArrayBuffer; total: number }> {
  const d = await api.api<{ contentBase64?: string; size?: number }>(
    `/api/files/read?path=${encodeURIComponent(path)}`
    + `&encoding=base64&offset=${offset}&len=${len}`);
  const buf = await (await fetch(
    `data:application/octet-stream;base64,${d.contentBase64 ?? ''}`,
  )).arrayBuffer();
  return { buf, total: d.size ?? 0 };
}
function parseCentral(buf: ArrayBuffer, count: number): ZipEntry[] {
  const v = new DataView(buf); const u8 = new Uint8Array(buf);
  const dec = new TextDecoder(); const entries: ZipEntry[] = [];
  let off = 0;
  for (let n = 0; n < count && off + 46 <= buf.byteLength; n++) {
    if (v.getUint32(off, true) !== 0x02014b50) break;
    const flags = v.getUint16(off + 8, true);
    let packed = v.getUint32(off + 20, true);
    let size = v.getUint32(off + 24, true);
    const nl = v.getUint16(off + 28, true);
    const xl = v.getUint16(off + 30, true);
    const cl = v.getUint16(off + 32, true);
    if (size === 0xffffffff || packed === 0xffffffff) {
      const fields = [
        ...(size === 0xffffffff ? ['size' as const] : []),
        ...(packed === 0xffffffff ? ['packed' as const] : []),
      ];
      const z = zip64Values(v, off + 46 + nl, xl, fields);
      size = z.size ?? size;
      packed = z.packed ?? packed;
    }
    const name = (flags & 0x800 ? dec : new TextDecoder('gbk'))
      .decode(u8.subarray(off + 46, off + 46 + nl));
    entries.push({ name, size, packed });
    off += 46 + nl + xl + cl;
  }
  return entries;
}
/** 大包/未知大小定点读中央目录。knownSize 未知时先 range
 * 探 1 字节，以响应 total 为准（旧版未知大小整读，超 8MB
 * 被 core 拒）；尾部响应 total 与已知不一致（文件在写）时
 * 按新 total 重拉尾部一次。条目解析不全明示，不假装完整。 */
async function readArchiveLarge(path: string, knownTotal?: number):
Promise<{ entries: ZipEntry[]; total: number; note?: string }> {
  let total = knownTotal ?? 0;
  if (!total) {
    const probe = await fetchRange(path, 0, 1);
    total = probe.total;
    if (!total) throw new Error('读不到压缩包大小，请在文件管理器里打开');
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const tailLen = Math.min(total, 262_144);
    const tail = await fetchRange(path, total - tailLen, tailLen);
    if (tail.total && tail.total !== total && attempt === 0) {
      total = tail.total; // 以响应 total 为准重拉
      continue;
    }
    const v = new DataView(tail.buf);
    let eocd = -1;
    for (let i = tail.buf.byteLength - 22; i >= 0; i--) {
      if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 ZIP/APK 包（找不到中央目录）');
    let count = v.getUint16(eocd + 10, true);
    let cdSize = v.getUint32(eocd + 12, true);
    let cdOff = v.getUint32(eocd + 16, true);
    if (count === 0xffff || cdOff === 0xffffffff || cdSize === 0xffffffff) {
      const z64 = zip64Dir(v, eocd, total - tailLen);
      if (!z64) throw new Error('ZIP64 包目录定位失败，请在文件管理器里打开');
      count = z64.count;
      cdSize = z64.cdSize;
      cdOff = z64.cdOff;
    }
    if (cdSize > 8_000_000) {
      throw new Error('压缩包目录过大，暂不支持预览，请在文件管理器里打开');
    }
    const cd = await fetchRange(path, cdOff, cdSize);
    const entries = parseCentral(cd.buf, count);
    const note = entries.length < count
      ? `目录条目不完整：包内应有 ${count} 个，只解析到 ${entries.length} 个`
        + '（包可能损坏或正在写入），以下列表不完整'
      : undefined;
    return { entries, total: count, note };
  }
  throw new Error('压缩包大小一直在变（可能正在写入），稍后再打开');
}
// 多类型预览框架：omni-doc-viewer（GitHub 开源，MIT，客户端渲染
// PDF/Word/Excel/PPT/CSV/MD，懒加载引擎）；视频/音频用原生播放器。
async function loadDocViewer() {
  const m = await import('omni-doc-viewer/react');
  return m.DocViewer;
}

// readFileDataUrl 的 MIME 表在 api.ts，mkv/avif 等新路由类型
// 落 octet-stream 时 <video>/<img> 可能拒播/拒显；预览侧按
// 扩展名把 data URL 的 MIME 改对，不动 api 层。
const MIME_FIX: Record<string, string> = {
  mkv: 'video/x-matroska', avif: 'image/avif',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  rtf: 'application/rtf', tif: 'image/tiff', tiff: 'image/tiff',
  xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
  epub: 'application/epub+zip',
};
const fixMime = (url: string, ext: string) => (MIME_FIX[ext]
  ? url.replace(/^data:[^;,]*/, `data:${MIME_FIX[ext]}`) : url);

const META_LABEL: Record<string, string> = {
  exe: 'Windows 程序（EXE）', msi: 'Windows 安装包（MSI）',
  rar: 'RAR 压缩包', '7z': '7z 压缩包', gz: 'gzip 压缩包',
  tgz: 'gzip 压缩包', 'tar.gz': 'tar.gz 压缩包',
  doc: '旧版 Word 文档（DOC）', ppt: '旧版 PowerPoint（PPT）',
  odt: 'OpenDocument 文本文档（ODT）', odp: 'OpenDocument 演示（ODP）',
  heic: 'HEIC 图片', heif: 'HEIF 图片',
  ppm: 'PPM 图片', pgm: 'PGM 图片',
  avi: 'AVI 视频', wmv: 'WMV 视频', flv: 'FLV 视频',
  wma: 'WMA 音频', mid: 'MIDI 音乐', midi: 'MIDI 音乐',
};

// 预览上限与 core 对齐：整读 base64 8MB（core 先 metadata
// 预检，超限快速明示不整读）；文本走 head 只读前 512KB，
// 大日志/大文本不再与图片视频一起死在 8MB。
const PREVIEW_MAX_BYTES = 8_000_000;
const TEXT_HEAD_BYTES = 512_000;

// 文本预览按字节解码：UTF-8 严格解码失败回退 GBK（中文
// Windows 记事本存的 .txt/.log 多是 GBK）。head 可能切在
// 多字节字符中间：先削尾重试 UTF-8，仍失败才判 GBK。
function decodeTextBytes(buf: ArrayBuffer): string {
  for (let cut = 0; cut <= 3 && cut < buf.byteLength; cut++) {
    try {
      return new TextDecoder('utf-8', { fatal: true })
        .decode(cut ? buf.slice(0, buf.byteLength - cut) : buf)
        .replace(/^\uFEFF/, '');
    } catch { /* 削尾再试 / 落 GBK */ }
  }
  return new TextDecoder('gbk').decode(buf)
    .replace(/^\uFEFF/, '').replace(/\uFFFD+$/, '');
}

async function readTextPreview(
  path: string, size?: number,
): Promise<{ text: string; truncated: boolean }> {
  if (size === 0) return { text: '', truncated: false };
  try {
    const d = await api.api<{
      contentBase64?: string; size?: number; truncated?: boolean;
    }>(`/api/files/read?path=${encodeURIComponent(path)}`
      + `&encoding=base64&head=${TEXT_HEAD_BYTES}`);
    const buf = await (await fetch(
      `data:application/octet-stream;base64,${d.contentBase64 ?? ''}`,
    )).arrayBuffer();
    return { text: decodeTextBytes(buf), truncated: !!d.truncated };
  } catch {
    // 旧 core 不认 head（整读或超限拒）：退回整读字节解码，
    // 再不行服务端文本读，不让预览直接挂。
    try {
      const url = await api.readFileDataUrl(path);
      const buf = await (await fetch(url)).arrayBuffer();
      return { text: decodeTextBytes(buf), truncated: false };
    } catch {
      const d = await api.readFile(path);
      return { text: d.content, truncated: false };
    }
  }
}

export function DeliverableCard({ file, onMention }: {
  file: Deliverable;
  onMention?: (relPath: string) => void;
}) {
  const s = useAppStore();
  const session = useActiveSession();
  const workPath = session?.workPath || s.health?.workspace || '';
  const readPath = resolvePath(file.path, workPath);
  const [menu, setMenu] = useState(false);
  const [menuPos, setMenuPos] = useState<{ left: number; top?: number; bottom?: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [DocViewer, setDocViewer] = useState<React.ComponentType<{ source: Blob; pagination?: boolean; height?: string }> | null>(null);
  useEffect(() => {
    if (viewer?.kind === 'doc' && !DocViewer) {
      loadDocViewer().then((c) => setDocViewer(() => c as never)).catch(() => {
        s.showNotice('文档预览引擎加载失败，可下载到本机打开');
      });
    }
  }, [viewer, DocViewer]); // eslint-disable-line react-hooks/exhaustive-deps
  const wrapRef = useRef<HTMLDivElement>(null);
  const [zoom, setZoom] = useState(1);
  const [full, setFull] = useState(false);
  const [live, setLive] = useState(true);
  const [liveAt, setLiveAt] = useState('');
  const viewerRef = useRef<Viewer | null>(null);
  const sigRef = useRef('');
  // 音视频自动刷新保进度：换 src 前记下播放位置/播放态/倍速，
  // 新源 loadedmetadata 后恢复（0.4.13 全类型自动刷新）。
  const mediaRef = useRef<HTMLMediaElement | null>(null);
  const mediaRestoreRef = useRef<
    { time: number; playing: boolean; rate: number } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollRestoreRef = useRef<number | null>(null);
  // 实时刷新失败退避明示：旧版每 2 秒静默重试永不提示，
  // 文件被删/写坏时预览停在旧版用户无从知晓。
  const [liveErr, setLiveErr] = useState('');
  const failRef = useRef(0);
  // busy 的同步镜像：state 异步，连点两下（或预览里连点下载）
  // 两次 open 都读到 busy=false 会重复下载/重复加载。
  const busyRef = useRef(false);
  const viewerBoxRef = useRef<HTMLDivElement>(null);
  const arrowBtnRef = useRef<HTMLButtonElement>(null);
  const scrollUserAtRef = useRef(0);
  const [archiveQ, setArchiveQ] = useState('');
  viewerRef.current = viewer;
  // 加载竞态 token（0.4.12）：每次新加载/关闭递增，旧加载的
  // await 回来后 token 不符就丢弃——否则关掉预览后旧结果又把
  // 窗口弹回来，或慢的旧刷新盖掉新的内容。
  const loadTokenRef = useRef(0);
  const loadingRef = useRef<'manual' | 'silent' | null>(null);
  const restoreMedia = (el: HTMLMediaElement) => {
    const r = mediaRestoreRef.current;
    if (!r) return;
    mediaRestoreRef.current = null;
    try {
      el.currentTime = Math.min(r.time, el.duration || r.time);
      el.playbackRate = r.rate;
      if (r.playing) void el.play().catch(() => { /* 自动播放被拦则停在原进度 */ });
    } catch { /* 新源时长异常时不挡预览 */ }
  };
  const closeViewer = () => {
    loadTokenRef.current += 1;
    loadingRef.current = null;
    if (viewerRef.current?.icon) URL.revokeObjectURL(viewerRef.current.icon);
    mediaRestoreRef.current = null;
    scrollRestoreRef.current = null;
    setLiveErr('');
    failRef.current = 0;
    // 缩放/全屏/暂停/包内筛选不跨次残留：旧版关掉再打开同一
    // 文件仍是 300% 全屏暂停态，像预览坏了。
    setZoom(1);
    setFull(false);
    setLive(true);
    setArchiveQ('');
    setViewer(null);
    // 焦点还给打开按钮：旧版关闭后焦点落 body，键盘用户要
    // 从页面头重新 Tab 一遍。
    requestAnimationFrame(() => {
      wrapRef.current?.querySelector<HTMLButtonElement>(
        '.deliver-open-main')?.focus();
    });
  };

  // 预览 Esc 关闭（与其它弹窗一致；审计 0.4.8 后小修）
  useEffect(() => {
    if (!viewer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // 只关预览，不连带 App Esc 关面板/抽屉（第6轮）
      e.preventDefault(); e.stopImmediatePropagation();
      closeViewer();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer]);

  // 卡片被复用到另一文件/另一 workPath（切对话同名文件）时
  // 关掉旧 viewer：旧版 key 只 path 且 viewer 不关，预览里
  // 显示的是上一个对话的文件、轮询还按新路径刷（0.4.17）。
  const fileKey = `${workPath}\u0000${canonicalPathKey(file.path)}`;
  const fileKeyRef = useRef(fileKey);
  useEffect(() => {
    if (fileKeyRef.current === fileKey) return;
    fileKeyRef.current = fileKey;
    sigRef.current = '';
    if (viewerRef.current) closeViewer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileKey]);

  // 打开时焦点进对话框（配合 Tab 圈定与遮罩，键盘不会
  // Tab 到预览后面的对话/输入框去误操作）；只在开/关边沿跑，
  // 实时刷新换 viewer 对象不抢焦点。
  const viewerOpen = !!viewer;
  useEffect(() => {
    if (viewerOpen) viewerBoxRef.current?.focus();
  }, [viewerOpen]);
  useEffect(() => {
    if (!viewer || scrollRestoreRef.current == null) return;
    const top = scrollRestoreRef.current;
    scrollRestoreRef.current = null;
    // doc 引擎异步渲染，高度后到：下一帧与 300ms 后各恢复一次
    const raf = requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = top;
    });
    const startedAt = Date.now();
    const t = window.setTimeout(() => {
      // 300ms 内用户自己滚过就不再拽回去（旧版无条件恢复，
      // 刷新后想往上看会被拽回原位）。
      if (scrollUserAtRef.current >= startedAt) return;
      if (scrollRef.current
        && Math.abs(scrollRef.current.scrollTop - top) > 4) {
        scrollRef.current.scrollTop = top;
      }
    }, 300);
    return () => { cancelAnimationFrame(raf); window.clearTimeout(t); };
  }, [viewer?.stamp]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => {
    loadTokenRef.current += 1;
    if (viewerRef.current?.icon) {
      URL.revokeObjectURL(viewerRef.current.icon);
    }
  }, []);
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!wrapRef.current?.contains(t)
        && !(t as Element).closest?.('.deliver-menu')) setMenu(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [menu]);


  // 全面预览：办公文档/图片/音视频/网页/文本/APK·压缩包目录。
  // live 时每 2 秒重读，AI 改文件后预览实时刷新（内容没变不重绘）。
  const fileMeta = async (): Promise<
    { sig: string; size: number; mtime: number } | null> => {
    try {
      // 父目录按 workPath 解析：裸名/相对路径旧版列全局工作区
      // 根，签名查到同名另一文件或查不到（0.4.13）。
      const dir = parentDirOf(file.path, workPath);
      const d = await api.listFiles(dir || undefined);
      const f = d.files.find((x) => !x.dir
        && x.name.toLowerCase() === file.name.toLowerCase());
      return f
        ? { sig: `${f.mtime}:${f.size}`, size: f.size, mtime: f.mtime }
        : null;
    } catch { return null; }
  };
  const loadViewer = async (silent = false) => {
    // 手动加载进行中时静默轮询不插队（会把手动结果作废）；
    // 手动刷新则递增 token 作废在途的静默加载。
    if (silent && loadingRef.current) return;
    const token = ++loadTokenRef.current;
    loadingRef.current = silent ? 'silent' : 'manual';
    const alive = () => token === loadTokenRef.current;
    try {
      const ext = extOf(file.name); const stamp = Date.now();
      // 签名只在读成功后记：旧版读之前就记，AI 写一半读
      // 失败后签名已更新，之后每轮都判「未变」不再重试，
      // 预览永远停在旧版且不提示。
      let pendingSig = '';
      let knownSize = file.size;
      let knownMtime = file.mtime;
      // 签名变化全类型自动刷新（0.4.13）：旧版 doc/archive/
      // 音视频/frame 只提示「已更新点刷新」，实时观看名不副实。
      // 音视频换源保播放进度、frame 换 src、doc 重读新 blob，
      // 内容没变（仅 mtime 动）不重绘不打断。
      const meta = await fileMeta();
      if (!alive()) return;
      pendingSig = meta?.sig ?? '';
      if (meta) { knownSize = meta.size; knownMtime = meta.mtime; }
      if (silent && !meta) {
        // meta 读不到（文件被删/目录列不出）时不整读文件：
        // 旧版每 2 秒把整份文件重读一遍判变化。抛错走轮询
        // 指数退避并明示，meta 恢复后自动续上。
        throw new Error('文件状态读不到（可能已被移走或目录不可读）');
      }
      if (silent && pendingSig && pendingSig === sigRef.current) return;
      // 滚动位置只在真替换预览时记（commitViewer）：旧版每轮
      // 轮询都记、内容没变（sameSrc 不重绘）时不清除，之后
      // 内容真变时把用户拽回几轮前的旧位置。
      scrollRestoreRef.current = null;
      const commitViewer = (next: Viewer) => {
        if (viewerRef.current && scrollRef.current) {
          scrollRestoreRef.current = scrollRef.current.scrollTop;
        }
        setViewer(next);
      };
      const commitSig = () => {
        if (pendingSig) sigRef.current = pendingSig;
      };
      const sameSrc = (kind: Viewer['kind'], src: string) =>
        silent && viewerRef.current?.kind === kind
        && viewerRef.current.src === src;
      const captureMedia = () => {
        const el = mediaRef.current;
        if (el && viewerRef.current
          && ['video', 'audio'].includes(viewerRef.current.kind)) {
          mediaRestoreRef.current = {
            time: el.currentTime,
            playing: !el.paused && !el.ended,
            rate: el.playbackRate,
          };
        }
      };
      // 元信息卡：exe/msi/rar/7z/gz/tar.gz/doc/ppt 等看不了
      // 原文的类型不整读文件（超 8MB 也一样），出类型/大小/
      // 时间/路径卡，下载与复制路径照常可用，不留死路。
      if (META_EXTS.includes(ext)) {
        if (!sameSrc('meta', `${knownSize ?? ''}:${knownMtime ?? ''}`)) {
          commitViewer({ name: file.name, kind: 'meta', stamp,
            src: `${knownSize ?? ''}:${knownMtime ?? ''}`,
            size: knownSize, mtime: knownMtime, path: readPath });
        }
        commitSig();
        setLiveAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
        return;
      }
      // 空文件不误报「数据为空/打开失败」：明示 0 字节
      if (knownSize === 0) {
        commitViewer({ name: file.name, kind: 'text', stamp,
          src: '（空文件，0 字节，没有内容可预览）' });
        commitSig();
        setLiveAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
        return;
      }
      // 超 8MB 非文本：前端先明示，不发注定被拒的整读请求
      // （core 侧同样 metadata 预检）；文本走 head 不受此限。
      if (knownSize != null && knownSize > PREVIEW_MAX_BYTES
        && !TEXT_EXTS.includes(ext) && !ARCHIVE_EXTS.includes(ext) && ext) {
        throw new Error(
          `文件 ${fmtSize(knownSize)}，超过软件内预览上限 8MB`
          + '（下载同样受 8MB 上限，请直接在文件管理器里打开）');
      }
      if (ARCHIVE_EXTS.includes(ext)) {
        let entries: ZipEntry[]; let icon: string | undefined;
        let archiveNote: string | undefined;
        if (knownSize == null || knownSize > PREVIEW_MAX_BYTES) {
          // 大包与大小未知都走 range 定点读（未知时以响应
          // total 为准），不整读撞 8MB 上限
          const r = await readArchiveLarge(readPath, knownSize);
          entries = r.entries;
          archiveNote = r.note;
        } else {
          const url = await api.readFileDataUrl(readPath);
          const buf = await (await fetch(url)).arrayBuffer();
          const parsed = parseZip(buf);
          entries = parsed.entries;
          if (entries.length < parsed.total) {
            archiveNote = `目录条目不完整：包内应有 ${parsed.total} 个，`
              + `只解析到 ${entries.length} 个（包可能损坏或正在写入），`
              + '以下列表不完整';
          }
          icon = await zipIcon(buf, parsed.iconAt);
        }
        if (!alive()) { if (icon) URL.revokeObjectURL(icon); return; }
        // 目录内容没变不重绘（仅 mtime 动时保住滚动位置）
        const entriesKey = entries.map((e) => `${e.name}:${e.size}:${e.packed}`).join('|')
          + `|${archiveNote ?? ''}`;
        if (sameSrc('archive', entriesKey)) {
          if (icon) URL.revokeObjectURL(icon);
        } else {
          // 刷新替换预览时回收旧图标 objectURL，旧版每次
          // 刷新泄漏一个 Blob URL，长时间实时观看累积。
          if (viewerRef.current?.icon) {
            URL.revokeObjectURL(viewerRef.current.icon);
          }
          commitViewer({ name: file.name, kind: 'archive', src: entriesKey,
            entries, icon, stamp, note: archiveNote,
            size: knownSize, mtime: knownMtime, path: readPath });
        }
      } else if (DOC_EXTS.includes(ext)) {
        // doc 重读：签名变化整读新 blob，渲染处 key=stamp
        // 强制引擎重挂载，不吃旧 blob 缓存
        const url = fixMime(await api.readFileDataUrl(readPath), ext);
        if (!alive()) return;
        if (!sameSrc('doc', url)) {
          const blob = await (await fetch(url)).blob();
          if (!alive()) return;
          commitViewer({ name: file.name, kind: 'doc', src: url,
            blob: new File([blob], file.name), stamp });
        }
      } else if (VIDEO_EXTS.includes(ext)) {
        const src = fixMime(await api.readFileDataUrl(readPath), ext);
        if (!alive()) return;
        if (!sameSrc('video', src)) {
          captureMedia();
          commitViewer({ name: file.name, kind: 'video', stamp, src,
            size: knownSize, mtime: knownMtime, path: readPath });
        }
      } else if (AUDIO_EXTS.includes(ext)) {
        const src = fixMime(await api.readFileDataUrl(readPath), ext);
        if (!alive()) return;
        if (!sameSrc('audio', src)) {
          captureMedia();
          commitViewer({ name: file.name, kind: 'audio', stamp, src,
            size: knownSize, mtime: knownMtime, path: readPath });
        }
      } else if (IMG_EXTS.includes(ext)) {
        const src = fixMime(await api.readFileDataUrl(readPath), ext);
        if (!alive()) return;
        if (!sameSrc('image', src)) {
          commitViewer({ name: file.name, kind: 'image', stamp, src,
            size: knownSize, mtime: knownMtime, path: readPath });
        }
      } else if (FRAME_EXTS.includes(ext)) {
        // frame 换 src：渲染处 key=stamp 强制 iframe 重载新页
        const src = await api.readFileDataUrl(readPath);
        if (!alive()) return;
        if (!sameSrc('frame', src)) {
          commitViewer({ name: file.name, kind: 'frame', stamp, src });
        }
      } else if (TEXT_EXTS.includes(ext) || !ext) {
        const r = await readTextPreview(readPath, knownSize);
        if (!alive()) return;
        const src = r.text.slice(0, 400_000);
        if (!silent || viewerRef.current?.src !== src) {
          commitViewer({ name: file.name, kind: 'text', src, stamp,
            truncated: r.truncated || r.text.length > src.length });
        }
      } else {
        // 未知/二进制扩展名兜底元信息卡，同样不留死路
        if (!sameSrc('meta', `${knownSize ?? ''}:${knownMtime ?? ''}`)) {
          commitViewer({ name: file.name, kind: 'meta', stamp,
            src: `${knownSize ?? ''}:${knownMtime ?? ''}`,
            size: knownSize, mtime: knownMtime, path: readPath });
        }
      }
      if (!alive()) return;
      commitSig();
      setLiveAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    } finally {
      if (alive()) loadingRef.current = null;
    }
  };
  // 手动刷新走带错误提示的入口，不裸 void 吞掉失败；
  // 成功清退避计数，失败同步明示到预览条。
  // 图片/音视频解码失败（编码不支持/文件损坏）回退元信息
  // 卡：旧版只剩破图/黑屏播放器，无任何说明与出路。轮询
  // 签名未变时不重读，文件被修好后签名变化自动重试媒体。
  const mediaErrorFallback = () => {
    const v = viewerRef.current;
    if (!v || !['image', 'video', 'audio'].includes(v.kind)) return;
    setViewer({ name: v.name, kind: 'meta', stamp: Date.now(),
      src: `media-error:${v.src.length}`,
      size: v.size, mtime: v.mtime, path: v.path ?? readPath,
      note: '这个文件在软件内解码失败（编码不受支持或文件已损坏），'
        + '可下载到本机用对应程序打开。' });
  };
  const refreshViewer = () => {
    loadViewer().then(() => {
      failRef.current = 0;
      setLiveErr('');
    }).catch((e) => {
      failRef.current += 1;
      setLiveErr(`刷新失败：${errText(e)}`);
      s.showNotice(`「${file.name}」刷新失败：${errText(e)}`);
    });
  };
  // 实时轮询失败指数退避（2s→4s→…→30s 封顶）并明示下次
  // 重试，旧版固定 2 秒静默重试：文件被删也每 2 秒打一次
  // 请求且界面毫无提示。成功即恢复 2 秒节奏。
  useEffect(() => {
    if (!viewer || !live) return;
    let alive = true;
    let timer: number | undefined;
    const tick = async () => {
      try {
        await loadViewer(true);
        failRef.current = 0;
        if (alive) setLiveErr('');
        if (alive) timer = window.setTimeout(() => void tick(), 2000);
      } catch (e) {
        failRef.current += 1;
        const delay = Math.min(
          30_000, 2000 * 2 ** Math.min(failRef.current, 4));
        if (alive) {
          setLiveErr(`刷新失败：${errText(e)}，`
            + `${Math.round(delay / 1000)} 秒后自动重试`
            + `（第 ${failRef.current} 次）`);
          timer = window.setTimeout(() => void tick(), delay);
        }
      }
    };
    timer = window.setTimeout(() => void tick(), 2000);
    return () => { alive = false; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!viewer, live, file.path, workPath, readPath]);

  const open = async (way: OpenWay) => {
    setMenu(false);
    if (way === 'copy') {
      // 复制按 workPath 解析后的路径：裸名/相对路径贴到文件
      // 管理器里找不到（旧版复制的就是消息里的相对写法）
      try {
        const copyPath = normalizeCopyPath(readPath);
        await navigator.clipboard.writeText(copyPath);
        s.showNotice(`已复制路径：${copyPath}`);
      } catch {
        s.showNotice(`复制失败，路径是：${normalizeCopyPath(readPath)}`);
      }
      return;
    }
    if (way === 'mention') {
      // 无 onMention 的卡（消息内最终产物）走全局事件进输入框，
      // 不再是点了没反应的死控件（0.7.17）
      if (onMention) onMention(file.path);
      else dispatchEvent(new CustomEvent('memchain:mention-file',
        { detail: file.path }));
      return;
    }
    if (way === 'system' || way === 'reveal') {
      try {
        await api.openFileExternal(readPath,
          way === 'reveal' ? 'reveal' : 'open');
      } catch (e) {
        s.showNotice(`「${file.name}」系统打开失败：${errText(e)}`);
      }
      return;
    }
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      if (way === 'view') { await loadViewer(); }
      else {
        // 下载前先 stat 拿当前大小：卡上 size 是扫描/校验时
        // 的旧值，文件后来长大/被删时按旧值判会误放行整读
        // 或误报。stat 不到（权限外目录）才退回卡上值。
        const size = (await fileMeta())?.size ?? file.size;
        if (size === 0) {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(new Blob([]));
          a.download = file.name;
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 4000);
          s.showNotice(`已下载「${file.name}」（空文件）`);
          return;
        }
        if (size != null && size > PREVIEW_MAX_BYTES) {
          throw new Error(
            `文件 ${fmtSize(size)}，超过下载上限 8MB，`
            + '请直接在文件管理器里复制');
        }
        // 下载一律走二进制原样保存：文本旧版经服务端 UTF-8 读
        // 再写回，GBK 原文件会被转码/丢字（0.4.12）
        const url = await api.readFileDataUrl(readPath);
        const blob = await (await fetch(url)).blob();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = file.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
        s.showNotice(`已下载「${file.name}」`);
      }
    } catch (e) {
      s.showNotice(`「${file.name}」打开失败：${errText(e)}`);
    } finally { busyRef.current = false; setBusy(false); }
  };

  return (
    <div className="deliver-card" ref={wrapRef}>
      <span className="deliver-ic">{IconFile}</span>
      <span className="deliver-main">
        <b title={file.path}>{file.name}</b>
        <small>
          {file.desc}
          {file.size != null ? ` · ${fmtSize(file.size)}` : ''}
        </small>
      </span>
      <span className="deliver-open">
        <button
          type="button" className="deliver-open-main" disabled={busy}
          title="在软件内查看" aria-label={`打开 ${file.name}`}
          onClick={() => void open('view')}
        >{busy ? '…' : IconFile}</button>
        <button
          ref={arrowBtnRef}
          type="button" className="deliver-open-arrow" disabled={busy}
          title="选择打开方式" aria-label="选择打开方式"
          aria-haspopup="menu" aria-expanded={menu}
          onClick={() => {
            if (menu) { setMenu(false); return; }
            const r = arrowBtnRef.current?.getBoundingClientRect();
            if (r) {
              const left = Math.max(8, Math.min(r.right - 176, innerWidth - 184));
              setMenuPos(innerHeight - r.bottom < 300
                ? { left, bottom: innerHeight - r.top + 6 }
                : { left, top: r.bottom + 6 });
            }
            setMenu(true);
          }}
        >{IconChevronD}</button>
        {menu && menuPos && createPortal(
          <span className="deliver-menu" role="menu"
            style={{ position: 'fixed', left: menuPos.left,
              top: menuPos.top, bottom: menuPos.bottom, right: 'auto' }}
            onKeyDown={(e) => {
              // 菜单键盘：Esc 关闭并把焦点还给箭头，
              // 上下/Home/End 在菜单项间走（旧版只能鼠标）。
              const items = [...e.currentTarget
                .querySelectorAll<HTMLButtonElement>('button')];
              const at = items.indexOf(
                document.activeElement as HTMLButtonElement);
              if (e.key === 'Escape') {
                e.preventDefault();
                setMenu(false);
                arrowBtnRef.current?.focus();
              } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const d = e.key === 'ArrowDown' ? 1 : -1;
                items[(at + d + items.length) % items.length]?.focus();
              } else if (e.key === 'Home') {
                e.preventDefault(); items[0]?.focus();
              } else if (e.key === 'End') {
                e.preventDefault(); items[items.length - 1]?.focus();
              }
            }}>
            {WAYS.map((w) => (
              <button key={w.id} type="button" role="menuitem"
                onClick={() => void open(w.id)}>{w.label}</button>
            ))}
          </span>, document.body)}
      </span>
      {/* Portal 到 body（仿 McSelect）：viewer 是 fixed 70vw/70vh，
          但祖先带 backdrop-filter/transform 时 fixed 的包含块变成
          祖先，预览被困在卡片/栏里裁剪（0.4.12 P0） */}
      {viewer && createPortal(
        <>
        {/* 遮罩：旧版 70% 窗浮在对话上、无遮罩，后面的输入框/
            按钮照样能点能 Tab，预览像没打开一样误操作；
            点遮罩关闭与 Esc 一致。 */}
        <div className="deliver-scrim" aria-hidden="true"
          onMouseDown={closeViewer} />
        <div className={`deliver-viewer${full ? ' full' : ''}`}
          ref={viewerBoxRef} tabIndex={-1}
          role="dialog" aria-modal="true" aria-label={viewer.name}
          onKeyDown={(e) => {
            if (e.key !== 'Tab') return;
            const els = [...e.currentTarget.querySelectorAll<HTMLElement>(
              'button:not([disabled]),input,iframe,video,audio,'
              + 'a[href],[tabindex]:not([tabindex="-1"])')]
              .filter((el) => el.offsetParent !== null);
            if (!els.length) return;
            const first = els[0];
            const last = els[els.length - 1];
            if (e.shiftKey && (document.activeElement === first
              || document.activeElement === e.currentTarget)) {
              e.preventDefault(); last.focus();
            } else if (!e.shiftKey
              && document.activeElement === last) {
              e.preventDefault(); first.focus();
            }
          }}>
          <div className="deliver-viewer-bar">
            <b title={viewer.name}>{viewer.name}</b>
            <span className="pv-live">{liveErr || (live ? `实时观看 AI 修改 · ${liveAt}` : '已暂停实时刷新')}</span>
            <span className="pv-ctl">
              <button type="button" title="缩小" disabled={!['image', 'text', 'doc'].includes(viewer.kind)} onClick={() => setZoom((z) => Math.max(.4, +(z - .15).toFixed(2)))}>－</button>
              <button type="button" title="重置缩放" disabled={!['image', 'text', 'doc'].includes(viewer.kind)} onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
              <button type="button" title="放大" disabled={!['image', 'text', 'doc'].includes(viewer.kind)} onClick={() => setZoom((z) => Math.min(3, +(z + .15).toFixed(2)))}>＋</button>
              <button type="button" className={live ? 'on' : ''} title="AI 改文件后预览自动刷新"
                onClick={() => setLive((v) => !v)}>实时</button>
              <button type="button" title="立即刷新" onClick={refreshViewer}>刷新</button>
              <button type="button" title="下载到本机" disabled={busy} onClick={() => void open('download')}>{busy ? '下载中…' : '下载'}</button>
              <button type="button" title={full ? '回到 70% 窗口' : '放大到全屏'}
                onClick={() => setFull((v) => !v)}>{full ? '70%' : '全屏'}</button>
            </span>
            <button type="button" aria-label="关闭查看"
              onClick={closeViewer}>{IconClose}</button>
          </div>
          <div className="pv-scroll" ref={scrollRef}
            onWheelCapture={() => {
              scrollUserAtRef.current = Date.now();
            }}
            onTouchMoveCapture={() => {
              scrollUserAtRef.current = Date.now();
            }}>
          {viewer.kind === 'image' && (
            // 尺寸缩放而非 transform：放大后占位真变大，
            // pv-scroll 能滚到图片每一处（transform 放大
            // 不扩滚动区，边缘永远滚不到，0.4.12）
            <img className="preview-img" src={viewer.src} alt={viewer.name}
              onError={mediaErrorFallback}
              style={zoom === 1 ? undefined : {
                width: `${zoom * 100}%`,
                maxWidth: zoom > 1 ? 'none' : '100%',
              }} />
          )}
          {viewer.kind === 'frame' && (
            <iframe key={viewer.stamp} title={viewer.name} src={viewer.src}
              sandbox="allow-scripts allow-forms"
              style={{ height: '100%', minHeight: 420 }} />
          )}
          {viewer.kind === 'text' && (<>
            <pre className="file-preview" style={{ fontSize: `${13 * zoom}px` }}>{viewer.src}</pre>
            {viewer.truncated && <p className="pv-live">内容较长，预览只显示前段（head 512KB / 40 万字）；完整内容用「下载到本机」打开</p>}
          </>)}
          {viewer.kind === 'video' && (
            <video className="preview-media" src={viewer.src} controls
              onError={mediaErrorFallback}
              ref={(el) => { mediaRef.current = el; }}
              onLoadedMetadata={(e) => restoreMedia(e.currentTarget)} />
          )}
          {viewer.kind === 'audio' && (
            <audio className="preview-media" src={viewer.src} controls
              onError={mediaErrorFallback}
              ref={(el) => { mediaRef.current = el; }}
              onLoadedMetadata={(e) => restoreMedia(e.currentTarget)} />
          )}
          {viewer.kind === 'doc' && (DocViewer && viewer.blob
            ? <div className="preview-doc" key={viewer.stamp} style={{ zoom }}><DocViewer source={viewer.blob} pagination height="100%" /></div>
            : <p className="mp-intro">文档预览引擎加载中…</p>)}
          {viewer.kind === 'meta' && (
            <div className="pv-archive">
              <div className="pv-apk-head">
                <div><b>{viewer.name}</b>
                  <div className="pv-live">
                    {viewer.note ?? `${META_LABEL[extOf(viewer.name)]
                      ?? '二进制文件'}，软件内看不了原文，`
                      + '可下载到本机用对应程序打开，或复制路径在文件管理器里找。'}
                  </div></div>
              </div>
              <div className="pv-meta">
                <div><small>类型</small>{META_LABEL[extOf(viewer.name)] ?? (extOf(viewer.name) ? `.${extOf(viewer.name)} 文件` : '无扩展名文件')}</div>
                <div><small>大小</small>{viewer.size != null ? fmtSize(viewer.size) : '未知'}</div>
                <div><small>修改时间</small>{viewer.mtime ? new Date(viewer.mtime).toLocaleString('zh-CN', { hour12: false }) : '未知'}</div>
                <div><small>路径</small><span style={{ wordBreak: 'break-all' }}>{viewer.path ?? file.path}</span></div>
              </div>
              <p className="pv-live">
                <button type="button" className="chip-btn" disabled={busy}
                  onClick={() => void open('download')}>{busy ? '下载中…' : '下载到本机'}</button>
                {' '}
                <button type="button" className="chip-btn"
                  onClick={() => void open('copy')}>复制文件路径</button>
                {viewer.size != null && viewer.size > PREVIEW_MAX_BYTES
                  ? '（超过 8MB 下载上限时请直接在文件管理器里复制）' : ''}
              </p>
            </div>
          )}
          {viewer.kind === 'archive' && viewer.entries && (
            <div className="pv-archive">
              <div className="pv-apk-head">
                {viewer.icon && <img src={viewer.icon} alt="应用图标" />}
                <div><b>{viewer.name}</b>
                  <div className="pv-live">{extOf(viewer.name) === 'apk'
                    ? 'Android 安装包（APK）结构预览：图标、清单、代码与资源目录'
                    : '压缩包目录预览'}</div></div>
              </div>
              {viewer.note && <p className="pv-live">{viewer.note}</p>}
              <div className="pv-meta">
                <div><small>文件总数</small>{viewer.entries.length}</div>
                <div><small>解压后大小</small>{fmtSize(viewer.entries.reduce((a, e) => a + e.size, 0))}</div>
                <div><small>AndroidManifest</small>{viewer.entries.some((e) => e.name === 'AndroidManifest.xml') ? '有' : '无'}</div>
                <div><small>classes.dex</small>{viewer.entries.filter((e) => /^classes\d*\.dex$/.test(e.name)).length || '无'}</div>
                <div><small>原生库 .so</small>{viewer.entries.filter((e) => e.name.endsWith('.so')).length}</div>
                <div><small>资源文件</small>{viewer.entries.filter((e) => e.name.startsWith('res/')).length}</div>
              </div>
              {/* 包内筛选：旧版只列最大 400 个，大 APK 里找
                  某个文件只能干瞪眼；筛选后仍按大小列前 400。 */}
              <p className="pv-live">
                <input value={archiveQ} aria-label="筛选包内文件"
                  placeholder="筛选包内文件（如 AndroidManifest / .so）…"
                  onChange={(e) => setArchiveQ(e.target.value)}
                  style={{ width: 'min(420px,100%)' }} />
              </p>
              {(() => {
                const q = archiveQ.trim().toLowerCase();
                const shown = viewer.entries
                  .filter((e) => !q || e.name.toLowerCase().includes(q))
                  .sort((a, b) => b.size - a.size);
                return (<>
                  <table><thead><tr><th>路径</th><th>大小</th><th>压缩后</th></tr></thead>
                  <tbody>{shown.slice(0, 400).map((e, ei) => (
                    <tr key={`${ei}-${e.name}`}><td>{e.name}</td><td>{fmtSize(e.size)}</td><td>{fmtSize(e.packed)}</td></tr>
                  ))}</tbody></table>
                  {shown.length === 0
                    && <p className="pv-live">没有匹配「{archiveQ}」的文件</p>}
                  {shown.length > 400 && <p className="pv-live">
                    共 {shown.length} 个匹配，仅显示最大的 400 个，缩小筛选范围看其余</p>}
                </>);
              })()}
            </div>
          )}
          </div>
        </div>
        </>,
        document.body,
      )}
    </div>
  );
}

/** 对话底部交付区：有交付文件才出现；可收起/关闭，
 * 关闭只藏底部条（右栏「文件」保留全部），新文件到达自动再出现。 */
export function DeliverableStrip({ onMention }: {
  onMention?: (relPath: string) => void;
}) {
  const s = useAppStore();
  const session = useActiveSession();
  const workPath = session?.workPath || s.health?.workspace || '';
  const files = useDeliverables();
  const sid = session?.id ?? '';
  const signature = files.map((f) => canonicalPathKey(f.path)).join('\u0000');
  const [collapsed, setCollapsed] = useState(false);
  const [dismissed, setDismissed] = useState('');
  const prevCountRef = useRef(files.length);
  useEffect(() => {
    setCollapsed(false);
    prevCountRef.current = files.length;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sid]);
  useEffect(() => {
    // 收起后新交付文件到达自动展开，不让新产物藏在收起条里
    if (files.length > prevCountRef.current) setCollapsed(false);
    prevCountRef.current = files.length;
  }, [files.length]);
  if (!files.length) return null;
  if (dismissed === `${sid}\u0000${signature}`) return null;
  return (
    <div className={`deliver-strip${collapsed ? ' collapsed' : ''}`}
      aria-label="本对话交付文件">
      <div className="deliver-strip-head">
        <button type="button" className="deliver-strip-title"
          aria-expanded={!collapsed}
          title={collapsed ? '展开交付文件' : '收起交付文件'}
          onClick={() => setCollapsed((v) => !v)}>
          <span className="deliver-strip-chev">{IconChevronD}</span>
          最终产物（{files.length}）
        </button>
        <button type="button" className="deliver-strip-close"
          aria-label="关闭交付文件条（右栏文件仍保留）"
          title="关闭（右栏「文件」仍保留全部）"
          onClick={() => setDismissed(`${sid}\u0000${signature}`)}>
          {IconClose}
        </button>
      </div>
      {!collapsed && (<>
        {/* 底部条只显最新最终产物一个；其余最终产物在右栏 */}
        {files.slice(0, 1).map((f) => (
          <DeliverableCard
            key={`${session?.id ?? ''}\u0000${workPath}\u0000${canonicalPathKey(f.path)}`}
            file={f} onMention={onMention} />
        ))}
        {files.length > 1 && (
          <p className="mp-intro">另有 {files.length - 1} 个最终产物，在右栏「文件」里看；中间文件只进工作区不出卡</p>
        )}
      </>)}
    </div>
  );
}
