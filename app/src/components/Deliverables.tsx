// 交付文件卡（仿截图）：图标 + 文件名 + 说明 + 右侧打开方式下拉。
// 文件只收当前对话（含子对话）交付的产物：助手消息提到的路径 +
// 工作区里本对话期间新产生的文件。对话底部展示，右栏「文件」同源。
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as api from '../lib/api';
import { fmtSize } from '../lib/compose';
import {
  deliverablesOf, mergeDeliverables, type Deliverable,
} from '../lib/deliverables';
import { scrubVerbatimText } from '../lib/paths';
import { useActiveSession, useAppStore } from '../store/useAppStore';
import { IconChevronD, IconClose, IconFile } from './icons';

const errText = (e: unknown) =>
  scrubVerbatimText(e instanceof Error ? e.message : String(e));

/** 当前对话交付产物：消息提取 + 工作区本对话期间新文件并入 */
export function useDeliverables(): Deliverable[] {
  const s = useAppStore();
  const session = useActiveSession();
  const [extra, setExtra] = useState<Deliverable[]>([]);
  const rootId = session?.id ?? null;
  const created = session?.created ?? 0;
  const workPath = session?.workPath || s.health?.workspace || '';
  const msgCount = session?.messages.length ?? 0;
  useEffect(() => {
    setExtra([]);
    if (!rootId || s.conn !== 'online') return;
    let alive = true;
    api.listFiles(workPath || undefined).then((d) => {
      if (!alive) return;
      // 只算本对话开始后产生/更新的文件，旧文件不冒充本对话交付
      const fresh = d.files
        .filter((f) => !f.dir && f.mtime >= created - 60_000)
        .map((f) => ({
          // path 必须带目录：只写裸文件名会去工作区根目录读同名
          // 另一文件（或读不到），workPath 非根时全错（0.4.12）
          path: workPath
            ? `${workPath.replace(/[/\\]+$/, '')}/${f.name}` : f.name,
          name: f.name,
          desc: '本对话期间产生的文件', size: f.size, mtime: f.mtime,
        }));
      setExtra(fresh);
    }).catch(() => { /* 读不到就只显示消息里提到的，不报错打扰 */ });
    return () => { alive = false; };
    // msgCount 变化（新回复交付文件）时重扫
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rootId, created, workPath, s.conn, msgCount]);
  return mergeDeliverables(deliverablesOf(s.sessions, rootId), extra);
}

type OpenWay = 'view' | 'download' | 'copy' | 'mention';
const WAYS: { id: OpenWay; label: string }[] = [
  { id: 'view', label: '在软件内查看' },
  { id: 'download', label: '下载到本机' },
  { id: 'copy', label: '复制文件路径' },
  { id: 'mention', label: '引用到对话' },
];

const TEXT_EXTS = ['txt', 'md', 'markdown', 'json', 'csv', 'log', 'xml',
  'yaml', 'yml', 'toml', 'ini', 'css', 'js', 'mjs', 'ts', 'tsx', 'jsx',
  'py', 'rs', 'go', 'java', 'c', 'h', 'cpp', 'sh', 'sql', 'vue', 'php', 'rb'];
const IMG_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico'];
const extOf = (name: string) =>
  /\.tar\.gz$/i.test(name) ? 'tar.gz'
    : name.split('.').pop()?.toLowerCase() ?? '';

interface ZipEntry { name: string; size: number; packed: number }
interface Viewer { name: string; kind: 'image' | 'text' | 'frame' | 'doc' | 'video' | 'audio' | 'archive'; src: string; blob?: Blob; entries?: ZipEntry[]; icon?: string; stamp: number; truncated?: boolean }
// ZIP/APK/JAR 中央目录解析（APK 本质 zip）：不解压全包，目录秒开；
// 找启动图标（res/mipmap*/ic_launcher*.png 优先）单独抽出显示。
function parseZip(buf: ArrayBuffer): { entries: ZipEntry[]; iconAt?: { off: number; packed: number; method: number } } {
  const v = new DataView(buf); const u8 = new Uint8Array(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 66000); i--) {
    if (v.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP/APK 包（找不到中央目录）');
  const count = v.getUint16(eocd + 10, true);
  let off = v.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const entries: ZipEntry[] = []; let iconAt;
  for (let n = 0; n < count && off + 46 <= buf.byteLength; n++) {
    if (v.getUint32(off, true) !== 0x02014b50) break;
    const method = v.getUint16(off + 10, true);
    const packed = v.getUint32(off + 20, true);
    const size = v.getUint32(off + 24, true);
    const nl = v.getUint16(off + 28, true);
    const xl = v.getUint16(off + 30, true);
    const cl = v.getUint16(off + 32, true);
    const local = v.getUint32(off + 42, true);
    const name = dec.decode(u8.subarray(off + 46, off + 46 + nl));
    entries.push({ name, size, packed });
    if (/ic_launcher[^/]*\.(png|webp)$/i.test(name) && !iconAt) iconAt = { off: local, packed, method };
    off += 46 + nl + xl + cl;
  }
  return { entries, iconAt };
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
const ARCHIVE_EXTS = ['apk','zip','jar','war','ear','ipa','aab','xapk','epub','cbz'];
const DOC_EXTS = ['pdf','docx','xlsx','xls','pptx','csv','tsv','md','markdown'];
const VIDEO_EXTS = ['mp4','webm','mov','m4v'];
const AUDIO_EXTS = ['mp3','wav','m4a','ogg','flac'];
// 多类型预览框架：omni-doc-viewer（GitHub 开源，MIT，客户端渲染
// PDF/Word/Excel/PPT/CSV/MD，懒加载引擎）；视频/音频用原生播放器。
async function loadDocViewer() {
  const m = await import('omni-doc-viewer/react');
  return m.DocViewer;
}

// 文本预览按字节解码：UTF-8 严格解码失败回退 GBK（中文 Windows
// 记事本存的 .txt/.log 多是 GBK，服务端按 UTF-8 读会满屏 �）。
// 字节回读失败（超限等）再退回服务端文本读，不让预览直接挂。
async function readTextDecoded(path: string, size?: number): Promise<string> {
  if (size === 0) return '';
  try {
    const url = await api.readFileDataUrl(path);
    const buf = await (await fetch(url)).arrayBuffer();
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(buf)
        .replace(/^\uFEFF/, '');
    } catch {
      return new TextDecoder('gbk').decode(buf).replace(/^\uFEFF/, '');
    }
  } catch {
    const d = await api.readFile(path);
    return d.content;
  }
}

export function DeliverableCard({ file, onMention }: {
  file: Deliverable;
  onMention?: (relPath: string) => void;
}) {
  const s = useAppStore();
  const [menu, setMenu] = useState(false);
  const [busy, setBusy] = useState(false);
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [DocViewer, setDocViewer] = useState<React.ComponentType<{ source: Blob; pagination?: boolean }> | null>(null);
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
  const [stale, setStale] = useState(false);
  viewerRef.current = viewer;
  // 加载竞态 token（0.4.12）：每次新加载/关闭递增，旧加载的
  // await 回来后 token 不符就丢弃——否则关掉预览后旧结果又把
  // 窗口弹回来，或慢的旧刷新盖掉新的内容。
  const loadTokenRef = useRef(0);
  const loadingRef = useRef<'manual' | 'silent' | null>(null);
  const closeViewer = () => {
    loadTokenRef.current += 1;
    loadingRef.current = null;
    if (viewerRef.current?.icon) URL.revokeObjectURL(viewerRef.current.icon);
    setStale(false);
    setViewer(null);
  };

  // 预览 Esc 关闭（与其它弹窗一致；审计 0.4.8 后小修）
  useEffect(() => {
    if (!viewer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeViewer();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [viewer]);

  useEffect(() => () => {
    loadTokenRef.current += 1;
    if (viewerRef.current?.icon) {
      URL.revokeObjectURL(viewerRef.current.icon);
    }
  }, []);
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [menu]);


  // 全面预览：办公文档/图片/音视频/网页/文本/APK·压缩包目录。
  // live 时每 2 秒重读，AI 改文件后预览实时刷新（内容没变不重绘）。
  const fileSig = async (): Promise<string> => {
    try {
      const cut = Math.max(file.path.lastIndexOf('/'), file.path.lastIndexOf('\\'));
      const dir = cut > 0 ? file.path.slice(0, cut) : undefined;
      const d = await api.listFiles(dir);
      const f = d.files.find((x) => x.name === file.name);
      return f ? `${f.mtime}:${f.size}` : '';
    } catch { return ''; }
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
      if (silent) {
        // 未变不重读：先查 mtime/size 签名；音视频/文档/网页/压缩包
        // 自动重绘会重置播放/页码，只提示已更新、手动刷新
        const sig = await fileSig();
        if (!alive()) return;
        if (sig && sig === sigRef.current) return;
        const kind = viewerRef.current?.kind;
        if (kind && !['text', 'image'].includes(kind)) { setStale(true); return; }
        pendingSig = sig;
      } else {
        pendingSig = await fileSig();
        if (!alive()) return;
      }
      const commitSig = () => {
        if (pendingSig) sigRef.current = pendingSig;
        setStale(false);
      };
      if (ARCHIVE_EXTS.includes(ext)) {
        const url = await api.readFileDataUrl(file.path);
        const buf = await (await fetch(url)).arrayBuffer();
        const { entries, iconAt } = parseZip(buf);
        const icon = await zipIcon(buf, iconAt);
        if (!alive()) { if (icon) URL.revokeObjectURL(icon); return; }
        // 刷新替换预览时回收旧图标 objectURL，旧版每次
        // 刷新泄漏一个 Blob URL，长时间实时观看累积。
        if (viewerRef.current?.icon) {
          URL.revokeObjectURL(viewerRef.current.icon);
        }
        setViewer({ name: file.name, kind: 'archive', src: '', entries,
          icon, stamp });
      } else if (DOC_EXTS.includes(ext)) {
        const url = await api.readFileDataUrl(file.path);
        const blob = await (await fetch(url)).blob();
        if (!alive()) return;
        setViewer({ name: file.name, kind: 'doc', src: url,
          blob: new File([blob], file.name), stamp });
      } else if (VIDEO_EXTS.includes(ext)) {
        const src = await api.readFileDataUrl(file.path);
        if (!alive()) return;
        setViewer({ name: file.name, kind: 'video', stamp, src });
      } else if (AUDIO_EXTS.includes(ext)) {
        const src = await api.readFileDataUrl(file.path);
        if (!alive()) return;
        setViewer({ name: file.name, kind: 'audio', stamp, src });
      } else if (IMG_EXTS.includes(ext)) {
        const src = await api.readFileDataUrl(file.path);
        if (!alive()) return;
        setViewer({ name: file.name, kind: 'image', stamp, src });
      } else if (ext === 'html' || ext === 'htm') {
        const src = await api.readFileDataUrl(file.path);
        if (!alive()) return;
        setViewer({ name: file.name, kind: 'frame', stamp, src });
      } else if (TEXT_EXTS.includes(ext) || !ext) {
        const content = await readTextDecoded(file.path, file.size);
        if (!alive()) return;
        const src = content.slice(0, 400_000);
        if (!silent || viewerRef.current?.src !== src) {
          setViewer({ name: file.name, kind: 'text', src, stamp,
            truncated: content.length > src.length });
        }
      } else if (!silent) {
        s.showNotice(`「${file.name}」是二进制文件，软件内看不了原文；用「下载到本机」后以对应程序打开`);
      }
      if (!alive()) return;
      commitSig();
      setLiveAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    } finally {
      if (alive()) loadingRef.current = null;
    }
  };
  // 手动刷新走带错误提示的入口，不裸 void 吞掉失败（0.4.12）
  const refreshViewer = () => {
    loadViewer().catch((e) => {
      s.showNotice(`「${file.name}」刷新失败：${errText(e)}`);
    });
  };
  useEffect(() => {
    if (!viewer || !live) return;
    const t = window.setInterval(() => {
      loadViewer(true).catch(() => { /* AI 写一半读不到，下轮再试 */ });
    }, 2000);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!viewer, live, file.path]);

  const open = async (way: OpenWay) => {
    setMenu(false);
    if (way === 'copy') {
      try {
        await navigator.clipboard.writeText(file.path);
        s.showNotice(`已复制路径：${file.path}`);
      } catch { s.showNotice(`复制失败，路径是：${file.path}`); }
      return;
    }
    if (way === 'mention') { onMention?.(file.path); return; }
    if (busy) return;
    setBusy(true);
    try {
      if (way === 'view') { await loadViewer(); }
      else {
        // 下载一律走二进制原样保存：文本旧版经服务端 UTF-8 读
        // 再写回，GBK 原文件会被转码/丢字（0.4.12）
        const url = await api.readFileDataUrl(file.path);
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
    } finally { setBusy(false); }
  };

  return (
    <div className="deliver-card" ref={wrapRef}>
      <span className="deliver-ic">{IconFile}</span>
      <span className="deliver-main">
        <b title={file.path}>{file.name}</b>
        <small>
          {file.desc}
          {file.size ? ` · ${fmtSize(file.size)}` : ''}
        </small>
      </span>
      <span className="deliver-open">
        <button
          type="button" className="deliver-open-main" disabled={busy}
          title="在软件内查看" aria-label={`打开 ${file.name}`}
          onClick={() => void open('view')}
        >{busy ? '…' : IconFile}</button>
        <button
          type="button" className="deliver-open-arrow" disabled={busy}
          title="选择打开方式" aria-label="选择打开方式"
          aria-haspopup="menu" aria-expanded={menu}
          onClick={() => setMenu((v) => !v)}
        >{IconChevronD}</button>
        {menu && (
          <span className="deliver-menu" role="menu">
            {WAYS.map((w) => (
              <button key={w.id} type="button" role="menuitem"
                onClick={() => void open(w.id)}>{w.label}</button>
            ))}
          </span>
        )}
      </span>
      {/* Portal 到 body（仿 McSelect）：viewer 是 fixed 70vw/70vh，
          但祖先带 backdrop-filter/transform 时 fixed 的包含块变成
          祖先，预览被困在卡片/栏里裁剪（0.4.12 P0） */}
      {viewer && createPortal(
        <div className={`deliver-viewer${full ? ' full' : ''}`} role="dialog" aria-label={viewer.name}>
          <div className="deliver-viewer-bar">
            <b title={viewer.name}>{viewer.name}</b>
            <span className="pv-live">{stale ? '文件已更新，点刷新查看' : live ? `实时观看 AI 修改 · ${liveAt}` : '已暂停实时刷新'}</span>
            <span className="pv-ctl">
              <button type="button" title="缩小" disabled={!['image', 'text', 'doc'].includes(viewer.kind)} onClick={() => setZoom((z) => Math.max(.4, +(z - .15).toFixed(2)))}>－</button>
              <button type="button" title="重置缩放" disabled={!['image', 'text', 'doc'].includes(viewer.kind)} onClick={() => setZoom(1)}>{Math.round(zoom * 100)}%</button>
              <button type="button" title="放大" disabled={!['image', 'text', 'doc'].includes(viewer.kind)} onClick={() => setZoom((z) => Math.min(3, +(z + .15).toFixed(2)))}>＋</button>
              <button type="button" className={live ? 'on' : ''} title="AI 改文件后预览自动刷新"
                onClick={() => setLive((v) => !v)}>实时</button>
              <button type="button" title="立即刷新" onClick={refreshViewer}>刷新</button>
              <button type="button" title="下载到本机" onClick={() => void open('download')}>下载</button>
              <button type="button" title={full ? '回到 70% 窗口' : '放大到全屏'}
                onClick={() => setFull((v) => !v)}>{full ? '70%' : '全屏'}</button>
            </span>
            <button type="button" aria-label="关闭查看"
              onClick={closeViewer}>{IconClose}</button>
          </div>
          <div className="pv-scroll">
          {viewer.kind === 'image' && (
            // 尺寸缩放而非 transform：放大后占位真变大，
            // pv-scroll 能滚到图片每一处（transform 放大
            // 不扩滚动区，边缘永远滚不到，0.4.12）
            <img className="preview-img" src={viewer.src} alt={viewer.name}
              style={zoom === 1 ? undefined : {
                width: `${zoom * 100}%`,
                maxWidth: zoom > 1 ? 'none' : '100%',
              }} />
          )}
          {viewer.kind === 'frame' && (
            <iframe title={viewer.name} src={viewer.src}
              sandbox="allow-scripts allow-forms"
              style={{ height: '100%', minHeight: 420 }} />
          )}
          {viewer.kind === 'text' && (<>
            <pre className="file-preview" style={{ fontSize: `${13 * zoom}px` }}>{viewer.src}</pre>
            {viewer.truncated && <p className="pv-live">内容较长，预览只显示前 40 万字；完整内容用「下载到本机」打开</p>}
          </>)}
          {viewer.kind === 'video' && <video className="preview-media" src={viewer.src} controls />}
          {viewer.kind === 'audio' && <audio className="preview-media" src={viewer.src} controls />}
          {viewer.kind === 'doc' && (DocViewer && viewer.blob
            ? <div className="preview-doc" style={{ zoom }}><DocViewer source={viewer.blob} pagination /></div>
            : <p className="mp-intro">文档预览引擎加载中…</p>)}
          {viewer.kind === 'archive' && viewer.entries && (
            <div className="pv-archive">
              <div className="pv-apk-head">
                {viewer.icon && <img src={viewer.icon} alt="应用图标" />}
                <div><b>{viewer.name}</b>
                  <div className="pv-live">{extOf(viewer.name) === 'apk'
                    ? 'Android 安装包（APK）结构预览：图标、清单、代码与资源目录'
                    : '压缩包目录预览'}</div></div>
              </div>
              <div className="pv-meta">
                <div><small>文件总数</small>{viewer.entries.length}</div>
                <div><small>解压后大小</small>{fmtSize(viewer.entries.reduce((a, e) => a + e.size, 0))}</div>
                <div><small>AndroidManifest</small>{viewer.entries.some((e) => e.name === 'AndroidManifest.xml') ? '有' : '无'}</div>
                <div><small>classes.dex</small>{viewer.entries.filter((e) => /^classes\d*\.dex$/.test(e.name)).length || '无'}</div>
                <div><small>原生库 .so</small>{viewer.entries.filter((e) => e.name.endsWith('.so')).length}</div>
                <div><small>资源文件</small>{viewer.entries.filter((e) => e.name.startsWith('res/')).length}</div>
              </div>
              <table><thead><tr><th>路径</th><th>大小</th><th>压缩后</th></tr></thead>
              <tbody>{[...viewer.entries].sort((a, b) => b.size - a.size).slice(0, 400).map((e, ei) => (
                <tr key={`${ei}-${e.name}`}><td>{e.name}</td><td>{fmtSize(e.size)}</td><td>{fmtSize(e.packed)}</td></tr>
              ))}</tbody></table>
              {viewer.entries.length > 400 && <p className="pv-live">仅显示最大的 400 个文件</p>}
            </div>
          )}
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}

/** 对话底部交付区：有交付文件才出现，没有不占地方 */
export function DeliverableStrip({ onMention }: {
  onMention?: (relPath: string) => void;
}) {
  const files = useDeliverables();
  if (!files.length) return null;
  return (
    <div className="deliver-strip" aria-label="本对话交付文件">
      <div className="deliver-strip-title">交付文件（{files.length}）</div>
      {files.slice(0, 6).map((f) => (
        <DeliverableCard key={f.path} file={f} onMention={onMention} />
      ))}
      {files.length > 6 && (
        <p className="mp-intro">还有 {files.length - 6} 个，在右栏「文件」里看全部</p>
      )}
    </div>
  );
}
