// WP 面板：黑板事实/意图/轨迹自动生成 writeup，生成中随
// board 事件/节点增量实时更新（签名门控：签名不变不重生成，
// 不闪烁、不丢编辑态）。逐段可编辑，人工段不被自动生成覆盖
// 并标注；导出 md/docx 走交付协议真落盘（onExport 由 store
// 用 processDeliveries 执行）。flag 预览永远只写形态，全文
// 仅导出时勾选+二次确认才带。
import { useMemo, useRef, useState } from 'react';
import type { MemoryNode, Message } from '../lib/types';
import type { BoardSnapshot } from '../lib/api';
import {
  generateWriteup, mergeWriteup, renderWriteupMarkdown,
  writeupFilename, wpSignature, wpStatusLine, type WpSection,
} from '../lib/writeup';
import { Markdown } from '../lib/markdown';
import { IconDoc } from './icons';

export interface WriteupPanelProps {
  sessionId?: string | null;
  title?: string;
  board?: BoardSnapshot | null;
  nodes: MemoryNode[];
  messages?: Message[];
  /** 真落盘导出：成功回路径，失败回 null（原因已由 store 明示） */
  onExport?: (filename: string, markdown: string) =>
    Promise<string | null>;
  onNotice?: (text: string) => void;
  onClose?: () => void;
}

const manualKey = (sid: string) => `memchain.writeup.${sid}`;
function readManual(sid: string | null | undefined): Record<string, string> {
  if (!sid) return {};
  try {
    const raw = localStorage.getItem(manualKey(sid));
    const data = raw ? JSON.parse(raw) as unknown : null;
    if (!data || typeof data !== 'object') return {};
    return Object.fromEntries(Object.entries(
      data as Record<string, unknown>)
      .filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  } catch { return {}; }
}

export default function WriteupPanel(p: WriteupPanelProps) {
  const trace = useMemo(() => (p.messages ?? [])
    .flatMap((m) => m.trace?.events ?? []), [p.messages]);
  const input = {
    title: p.title ?? '', board: p.board ?? null,
    nodes: p.nodes, trace,
  };
  // 签名门控：黑板/节点/轨迹没实质变化就不重生成段落，
  // 滚动位置与正在编辑的段落都不受影响。
  const sig = wpSignature(input);
  const autoRef = useRef<{ sig: string; sections: WpSection[] } | null>(null);
  if (!autoRef.current || autoRef.current.sig !== sig) {
    autoRef.current = { sig, sections: generateWriteup(input) };
  }
  const auto = autoRef.current.sections;

  const [manual, setManual] = useState<Record<string, string>>(
    () => readManual(p.sessionId));
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [flagFull, setFlagFull] = useState(false);
  const [confirmFull, setConfirmFull] = useState(false);
  const [exporting, setExporting] = useState<'md' | 'docx' | null>(null);
  const [lastExport, setLastExport] = useState<string | null>(null);
  const [prevSid, setPrevSid] = useState(p.sessionId ?? null);
  if (prevSid !== (p.sessionId ?? null)) {
    setPrevSid(p.sessionId ?? null);
    setManual(readManual(p.sessionId));
    setEditing(null);
    setFlagFull(false);
    setConfirmFull(false);
    setLastExport(null);
  }

  const sections = mergeWriteup(auto, manual);
  const saveManual = (next: Record<string, string>) => {
    setManual(next);
    if (p.sessionId) {
      try {
        localStorage.setItem(manualKey(p.sessionId), JSON.stringify(next));
      } catch { /* 存不了只影响刷新恢复，不挡编辑 */ }
    }
  };
  const startEdit = (s: WpSection) => {
    setEditing(s.id);
    setDraft(manual[s.id] ?? s.body);
  };
  const commitEdit = () => {
    if (!editing) return;
    saveManual({ ...manual, [editing]: draft });
    setEditing(null);
    p.onNotice?.('已保存人工修改段，自动生成不会覆盖它');
  };
  const revertSection = (id: string) => {
    const next = { ...manual };
    delete next[id];
    saveManual(next);
    if (editing === id) setEditing(null);
  };

  const doExport = async (ext: 'md' | 'docx') => {
    if (exporting) return;
    // flag 全文：勾选后还要二次确认，防误带全文导出
    if (flagFull && !confirmFull) {
      setConfirmFull(true);
      p.onNotice?.('已勾选带 flag 全文导出，再点一次导出确认');
      return;
    }
    setExporting(ext);
    try {
      const regen = flagFull
        ? generateWriteup({ ...input, includeFlagFull: true }) : auto;
      const md = renderWriteupMarkdown(
        p.title ?? '', mergeWriteup(regen, manual, flagFull));
      const name = writeupFilename(p.title ?? '', ext);
      const path = await p.onExport?.(name, md);
      if (path) {
        setLastExport(path);
        setConfirmFull(false);
      }
    } finally { setExporting(null); }
  };

  const factCount = p.board
    ? p.board.facts.filter((f) => f.id !== 0).length : p.nodes.length;
  return (
    <div className="wp-panel">
      <div className="wp-head">
        <span className="wp-title">{IconDoc} WP 自动生成</span>
        <span className="wp-live">
          {wpStatusLine(auto).replace(/^结论：/, '')} · 逐步执行验证链 · {factCount} 条事实
          {p.board ? ` · seq ${p.board.seq}` : ' · 节点兜底'}
        </span>
        <span style={{ flex: 1 }} />
        <label className="wp-flagfull">
          <input
            type="checkbox" checked={flagFull}
            onChange={(e) => {
              setFlagFull(e.target.checked);
              setConfirmFull(false);
            }}
          />
          导出带 flag 全文（默认只写形态）
        </label>
        <button
          type="button" className="chip-btn" disabled={!!exporting}
          onClick={() => void doExport('md')}
        >{exporting === 'md' ? '导出中…'
          : flagFull && confirmFull ? '确认导出 MD（含全文）' : '导出 MD'}</button>
        <button
          type="button" className="chip-btn" disabled={!!exporting}
          onClick={() => void doExport('docx')}
        >{exporting === 'docx' ? '导出中…'
          : flagFull && confirmFull ? '确认导出 DOCX（含全文）' : '导出 DOCX'}</button>
        {p.onClose && (
          <button type="button" className="chip-btn" onClick={p.onClose}>
            关闭 WP
          </button>
        )}
      </div>
      {lastExport && (
        <p className="wp-exported">已落盘：{lastExport}（对话里也有文档卡）</p>
      )}
      <div className="wp-sections">
        {sections.map((s) => (
          <section key={s.id} className="wp-section">
            <div className="wp-section-head">
              <h4>{s.title}</h4>
              {s.manual && <span className="wp-manual">人工修改</span>}
              <span style={{ flex: 1 }} />
              {editing === s.id ? (
                <>
                  <button type="button" className="chip-btn"
                    onClick={commitEdit}>保存</button>
                  <button type="button" className="chip-btn"
                    onClick={() => setEditing(null)}>取消</button>
                </>
              ) : (
                <>
                  <button type="button" className="chip-btn"
                    onClick={() => startEdit(s)}>编辑</button>
                  {s.manual && (
                    <button type="button" className="chip-btn"
                      onClick={() => revertSection(s.id)}>还原自动</button>
                  )}
                </>
              )}
            </div>
            {editing === s.id ? (
              <textarea
                className="wp-editor" value={draft} rows={8}
                aria-label={`编辑 ${s.title}`}
                onChange={(e) => setDraft(e.target.value)}
              />
            ) : (
              <div className="wp-body"><Markdown text={s.body} /></div>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
