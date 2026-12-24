// 交付文件卡（仿截图）：图标 + 文件名 + 说明 + 右侧打开方式下拉。
// 文件只收当前对话（含子对话）交付的产物：助手消息提到的路径 +
// 工作区里本对话期间新产生的文件。对话底部展示，右栏「文件」同源。
import { useEffect, useRef, useState } from 'react';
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
          path: f.name, name: f.name,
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
  name.split('.').pop()?.toLowerCase() ?? '';

interface Viewer { name: string; kind: 'image' | 'text' | 'frame' | 'doc' | 'video' | 'audio'; src: string; blob?: Blob }
const DOC_EXTS = ['pdf','docx','xlsx','xls','pptx','csv','tsv','md','markdown'];
const VIDEO_EXTS = ['mp4','webm','mov','m4v'];
const AUDIO_EXTS = ['mp3','wav','m4a','ogg','flac'];
// 多类型预览框架：omni-doc-viewer（GitHub 开源，MIT，客户端渲染
// PDF/Word/Excel/PPT/CSV/MD，懒加载引擎）；视频/音频用原生播放器。
async function loadDocViewer() {
  const m = await import('omni-doc-viewer/react');
  return m.DocViewer;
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

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [menu]);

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
      const ext = extOf(file.name);
      if (way === 'view') {
        if (DOC_EXTS.includes(ext)) {
          const url = await api.readFileDataUrl(file.path);
          const blob = await (await fetch(url)).blob();
          setViewer({ name: file.name, kind: 'doc', src: url,
            blob: new File([blob], file.name) });
        } else if (VIDEO_EXTS.includes(ext)) {
          setViewer({ name: file.name, kind: 'video', src: await api.readFileDataUrl(file.path) });
        } else if (AUDIO_EXTS.includes(ext)) {
          setViewer({ name: file.name, kind: 'audio', src: await api.readFileDataUrl(file.path) });
        } else if (IMG_EXTS.includes(ext)) {
          setViewer({ name: file.name, kind: 'image',
            src: await api.readFileDataUrl(file.path) });
        } else if (ext === 'pdf' || ext === 'html' || ext === 'htm') {
          const url = await api.readFileDataUrl(file.path);
          setViewer({ name: file.name, kind: 'frame', src: url });
        } else if (TEXT_EXTS.includes(ext)) {
          const d = await api.readFile(file.path);
          setViewer({ name: file.name, kind: 'text',
            src: d.content.slice(0, 200_000) });
        } else {
          s.showNotice(
            `「${file.name}」是二进制文件，软件内看不了原文；用「下载到本机」后以对应程序打开`);
        }
      } else {
        // 下载：二进制走 base64 回读转 Blob，文本直接读
        let blob: Blob;
        if (TEXT_EXTS.includes(ext)) {
          const d = await api.readFile(file.path);
          blob = new Blob([d.content], { type: 'text/plain;charset=utf-8' });
        } else {
          const url = await api.readFileDataUrl(file.path);
          blob = await (await fetch(url)).blob();
        }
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
      {viewer && (
        <div className="deliver-viewer" role="dialog" aria-label={viewer.name}>
          <div className="deliver-viewer-bar">
            <b title={viewer.name}>{viewer.name}</b>
            <button type="button" aria-label="关闭查看"
              onClick={() => setViewer(null)}>{IconClose}</button>
          </div>
          {viewer.kind === 'image' && (
            <img className="preview-img" src={viewer.src} alt={viewer.name} />
          )}
          {viewer.kind === 'frame' && (
            <iframe title={viewer.name} src={viewer.src}
              sandbox="allow-scripts allow-forms" />
          )}
          {viewer.kind === 'text' && (
            <pre className="file-preview">{viewer.src}</pre>
          )}
          {viewer.kind === 'video' && <video className="preview-media" src={viewer.src} controls />}
          {viewer.kind === 'audio' && <audio className="preview-media" src={viewer.src} controls />}
          {viewer.kind === 'doc' && (DocViewer && viewer.blob
            ? <div className="preview-doc"><DocViewer source={viewer.blob} pagination /></div>
            : <p className="mp-intro">文档预览引擎加载中…</p>)}
        </div>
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
