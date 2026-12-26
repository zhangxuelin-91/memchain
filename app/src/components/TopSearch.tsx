// 顶栏智能搜索（0.3.61，Avery 规格）：不再弹窗。点搜索图标后
// 搜索框向左展开（右端锚定，宽度动画），磨砂玻璃质感；输入即
// 实时 TAG+RAG 混合检索（core /api/memory/search），像浏览器
// 地址栏。填对话 id 可只搜某个对话：下拉里有 id 输入框，也支持
// 在搜索框写「id:<对话id> 关键词」。结果点击跳到该对话并选中
// 记忆节点。Ctrl+K 打开/聚焦，Esc 收起，↑↓+Enter 键盘选。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as api from '../lib/api';
import type { Session } from '../lib/types';
import { IconClose, IconSearch } from './icons';
import { errText } from '../lib/ui';

type Scope = 'all' | 'current' | 'id';

export default function TopSearch({ sessions, activeId, online, onOpen }: {
  sessions: Session[];
  activeId: string | null;
  online: boolean;
  onOpen: (sessionId: string, nodeId?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState<Scope>('all');
  const [idText, setIdText] = useState('');
  const [hits, setHits] = useState<api.MemorySearchHit[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const dropRef = useRef<HTMLDivElement>(null);
  const [dropPos, setDropPos] = useState<{ top: number; right: number } | null>(null);
  const seqRef = useRef(0);

  // 「id:xxx 关键词」语法：id 部分即时剥离成作用域
  const parsed = useMemo(() => {
    const m = query.match(/^\s*id[:：]\s*(\S+)\s*(.*)$/s);
    return m ? { inlineId: m[1], q: m[2].trim() } : { inlineId: '', q: query.trim() };
  }, [query]);
  const scopeId = parsed.inlineId
    || (scope === 'current' ? activeId ?? ''
      : scope === 'id' ? idText.trim() : '');
  const scopeSession = scopeId
    ? sessions.find((x) => x.id === scopeId) : undefined;
  const scopeUnknown = !!scopeId && !scopeSession;

  const titleOf = (id: string) =>
    sessions.find((x) => x.id === id)?.title || '（未知对话）';
  // 对话标题/id 本地即时匹配（不等后端，浏览器式联想）
  const sessionHits = useMemo(() => {
    const q = parsed.q.toLowerCase();
    if (!q || scopeId) return []; // 指定范围不泄漏其它对话联想
    return sessions
      .filter((x) => x.title.toLowerCase().includes(q)
        || x.id.toLowerCase() === q)
      .slice(0, 4);
  }, [sessions, parsed.q, scopeId]);

  useEffect(() => {
    if (!open) { seqRef.current++; return; }
    const q = parsed.q;
    if (!q || scopeUnknown) { seqRef.current++; setHits([]); setBusy(false); setError(null); return; }
    if (!online) {
      setError('本地服务未连接，搜索要连上本地服务才能用');
      setHits([]); setBusy(false);
      return;
    }
    setBusy(true);
    const seq = ++seqRef.current;
    const t = setTimeout(() => {
      void api.searchMemory(q, scopeId || null, 12)
        .then((r) => {
          if (seqRef.current !== seq) return; // 过期响应丢弃
          setHits(r); setError(null); setCursor(0);
        })
        .catch((e: unknown) => {
          if (seqRef.current !== seq) return;
          setHits([]);
          setError(`搜索失败：${errText(e)}`);
        })
        .finally(() => { if (seqRef.current === seq) setBusy(false); });
    }, 180);
    return () => { clearTimeout(t); seqRef.current++; };
  }, [open, parsed.q, scopeId, scopeUnknown, online]);

  // Ctrl+K 打开搜索
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey
        && e.key.toLowerCase() === 'k') {
        if (document.querySelector('#graphWrap.show,.modal')) return;
        e.preventDefault();
        setOpen(true);
        requestAnimationFrame(() => inputRef.current?.select());
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  // 点外面收起（有内容也收，内容保留下次打开还在）
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!rootRef.current?.contains(t) && !dropRef.current?.contains(t)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  // 预览面板 Portal 到 body（0.4.56 Avery 截图 image-77420d35：
  // 面板原在 header 内，header 的 backdrop-filter 成 backdrop
  // root，面板 blur 只糊顶栏平灰、下层文字锐利透上来=没高斯；
  // 脱离后真高斯糊下层。右端锚定搜索框，展开动画中右缘稳定。
  useLayoutEffect(() => {
    if (!open) { setDropPos(null); return; }
    const place = () => {
      const r = rootRef.current?.getBoundingClientRect();
      if (r) setDropPos({ top: r.bottom + 8, right: Math.max(8, window.innerWidth - r.right) });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  const close = () => { setOpen(false); inputRef.current?.blur(); };
  const pick = (sessionId: string, nodeId?: string) => {
    onOpen(sessionId, nodeId);
    close();
  };
  const total = sessionHits.length + hits.length;
  const onInputKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.stopPropagation(); close(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (total) {
        setCursor((c) => (c + (e.key === 'ArrowDown' ? 1 : -1) + total) % total);
      }
      return;
    }
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (cursor < sessionHits.length) pick(sessionHits[cursor].id);
      else {
        const h = hits[cursor - sessionHits.length];
        if (h) pick(h.sessionId, h.id);
      }
    }
  };

  return (
    <div ref={rootRef} className={`top-search${open ? ' open' : ''}`}>
      {open ? (
        <>
          <div className="ts-bar">
            <span className="ts-ic">{IconSearch}</span>
            <input
              ref={inputRef} autoFocus value={query}
              className="ts-input" role="combobox" aria-expanded="true"
              aria-label="搜索记忆（TAG+RAG）"
              placeholder="问一句话搜记忆，或 id:对话id 只搜某个对话…"
              onChange={(e) => { setQuery(e.target.value); setCursor(0); }}
              onKeyDown={onInputKey}
            />
            {busy && <span className="ts-spin" aria-label="搜索中" />}
            <button className="ts-x" aria-label="收起搜索"
              onClick={close}>{IconClose}</button>
          </div>
          {dropPos && createPortal(
          <div ref={dropRef} className="ts-drop ts-drop-portal" role="listbox" aria-label="搜索结果"
            style={{ top: dropPos.top, right: dropPos.right }}>
            <div className="ts-scope">
              {([['all', '全部对话'], ['current', '当前对话'], ['id', '指定对话 id']] as [Scope, string][])
                .map(([id, label]) => (
                  <button key={id}
                    className={`ts-chip${scope === id && !parsed.inlineId ? ' on' : ''}`}
                    disabled={id === 'current' && !activeId}
                    title={id === 'current' && !activeId ? '先打开一个对话' : undefined}
                    onClick={() => setScope(id)}
                  >{label}</button>
                ))}
              {scope === 'id' && !parsed.inlineId && (
                <input
                  className="ts-id" value={idText} placeholder="粘贴对话 id"
                  aria-label="对话 id"
                  onChange={(e) => setIdText(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Escape') close(); }}
                />
              )}
              <span className="ts-mode">
                TAG+RAG 混合检索{scopeSession
                  ? ` · 只搜「${scopeSession.title}」` : ''}
              </span>
            </div>
            {scopeUnknown && (
              <div className="ts-empty">
                没找到 id 为「{scopeId}」的对话，检查 id 是否完整；
                不会偷偷改成全库搜索。
              </div>
            )}
            {error && <div className="ts-empty">{error}</div>}
            {!parsed.q && !error && (
              <div className="ts-empty">
                输入即搜：关键词、问句都行。填对话 id 后只在那个
                对话的记忆里搜；也可以直接写 id:对话id 关键词。
              </div>
            )}
            {parsed.q && !busy && !error && !scopeUnknown && total === 0 && (
              <div className="ts-empty">
                没搜到相关记忆。换个说法，或切到「全部对话」再试。
              </div>
            )}
            {sessionHits.map((x, i) => (
              <button key={`s-${x.id}`} role="option"
                aria-selected={cursor === i}
                className={`ts-hit${cursor === i ? ' cur' : ''}`}
                onMouseEnter={() => setCursor(i)}
                onClick={() => pick(x.id)}
              >
                <span className="ts-hit-t">{x.title}</span>
                <span className="ts-hit-b">对话 · id {x.id}</span>
              </button>
            ))}
            {hits.map((h, i) => {
              const idx = sessionHits.length + i;
              return (
                <button key={h.id} role="option"
                  aria-selected={cursor === idx}
                  className={`ts-hit${cursor === idx ? ' cur' : ''}`}
                  onMouseEnter={() => setCursor(idx)}
                  onClick={() => pick(h.sessionId, h.id)}
                >
                  <span className="ts-hit-t">
                    {h.title || '记忆节点'}
                    <span className="ts-tag">{h.kind}</span>
                    <span className="ts-tag">SLC {h.layer}</span>
                    {h.tags.slice(0, 3).map((t) => (
                      <span key={t} className="ts-tag">#{t}</span>
                    ))}
                  </span>
                  <span className="ts-hit-b">{h.body}</span>
                  <span className="ts-hit-m">
                    {titleOf(h.sessionId)} · 相关度 {h.rank.toFixed(2)}
                    {h.correction
                      ? ` · 已纠正：${h.correction.wrong} → ${h.correction.correct}`
                      : ''}
                    {h.mistakeBlocked
                      ? ` · 旧说法已拦截：${h.mistakeBlocked.wrong}` : ''}
                    {h.sharedKeys?.length
                      ? ` · 关联命中：共享 ${h.sharedKeys.join('、')}` : ''}
                    {h.chainHop ? ` · 因果链 ${h.chainHop} 跳` : ''}
                  </span>
                </button>
              );
            })}
            <div className="ts-foot">
              <span>↑↓ 选择 · Enter 打开 · Esc 收起</span>
            </div>
          </div>, document.body)}
        </>
      ) : (
        <button
          className="icon-btn" aria-label="搜索记忆"
          title="搜索记忆（Ctrl+K）：TAG+RAG，可填对话 id 只搜某个对话"
          onClick={() => setOpen(true)}
        >{IconSearch}</button>
      )}
    </div>
  );
}
