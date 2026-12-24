// 中栏对话流：SLC 上下文条 + 消息气泡（用户右 / Agent 左，单文件 v45 L5432）。
// 无消息时脱敏空状态 hero（无演示内容）。流式回复逐字上屏并跟随滚动；
// 用户上翻看历史时不强拉到底部。
import { useEffect, useMemo, useRef, useState } from 'react';
import { type Message } from '../lib/types';
import { Markdown } from '../lib/markdown';
import {
  extractImageAttachments, splitMessageBlocks,
  type ImageAttachmentRef,
} from '../lib/compose';
import * as api from '../lib/api';
import { scrubVerbatimText } from '../lib/paths';

// 图片附件回读缓存：同一路径只读一次（刷新/切会话不重复拉）
const imageCache = new Map<string, Promise<string>>();

/** 图片附件：按落库标记的相对路径从工作区回读重显（刷新不丢） */
function MessageImage({ image }: { image: ImageAttachmentRef }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    let pending = imageCache.get(image.path);
    if (!pending) {
      pending = api.readFileDataUrl(image.path);
      imageCache.set(image.path, pending);
      pending.catch(() => imageCache.delete(image.path));
    }
    pending.then((url) => { if (alive) setSrc(url); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [image.path, attempt]);
  if (failed) {
    return (
      <div className="msg-img-missing">
        【图片附件：{image.name}】文件没读出来（可能已被移走：{scrubVerbatimText(image.path)}）
        <button
          type="button" className="chip-btn" style={{ marginLeft: 8 }}
          onClick={() => {
            imageCache.delete(image.path);
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
        >重新读取</button>
      </div>
    );
  }
  if (!src) return <div className="msg-img-missing">图片「{image.name}」读取中…</div>;
  return (
    <img
      className="msg-img" src={src} alt={image.name} title={image.name}
    />
  );
}

/** 消息正文：Markdown 渲染，【附件/引用】块折叠收起（点开看全文） */
interface AskQ { q: string; options: string[] }
function parseAsk(text: string): { clean: string; asks: AskQ[] } {
  const m = text.match(/```ask\s*([\s\S]*?)```/);
  if (!m) return { clean: text, asks: [] };
  try {
    const d = JSON.parse(m[1]) as { questions?: unknown };
    const raw = Array.isArray(d.questions) ? d.questions : [];
    const asks: AskQ[] = [];
    for (const x of raw.slice(0, 3)) {
      const q = (x as AskQ)?.q; const opts = (x as AskQ)?.options;
      if (typeof q !== 'string' || !q.trim() || !Array.isArray(opts)) continue;
      const options = [...new Set(opts.filter((o) => typeof o === 'string' && o.trim()))].slice(0, 6);
      if (options.length >= 2) asks.push({ q: q.trim(), options });
    }
    return { clean: text.replace(m[0], '').trim(), asks };
  } catch { return { clean: text.replace(m[0], '').trim(), asks: [] }; }
}
function MessageBody({ text, onAsk, busy }: {
  text: string; onAsk?: (a: string) => Promise<boolean>; busy?: boolean;
}) {
  const { clean, asks } = parseAsk(text);
  // AI 中途询问：多题整卡一次合并提交（逐题发送会在生成中丢答案）；
  // 选项可多选组合+自定义补充；发送被受理才锁定，被拒可重答
  const [picked, setPicked] = useState<Record<number, string[]>>({});
  const [custom, setCustom] = useState<Record<number, string>>({});
  const [answered, setAnswered] = useState(false);
  // 提交中锁：answered 只在发送被受理后置位，await 期间连点/连按
  // Enter 会重复发同一份答案（审计 0.4.8 后小修）
  const [submitting, setSubmitting] = useState(false);
  const partsOf = (i: number) =>
    [...(picked[i] ?? []), (custom[i] ?? '').trim()].filter(Boolean);
  const ready = asks.length > 0 && asks.every((_, i) => partsOf(i).length > 0);
  const answerAll = async () => {
    if (!ready || answered || busy || submitting) return;
    setSubmitting(true);
    try {
      const msg = asks.map((a, i) => `${a.q} —— 我选：${partsOf(i).join('、')}`).join('\n');
      if (await onAsk?.(msg)) setAnswered(true);
    } finally { setSubmitting(false); }
  };
  const { head, folds } = splitMessageBlocks(clean);
  const { text: headText, images } = extractImageAttachments(head);
  return (
    <div className="body">
      {headText && <Markdown text={headText} />}
      {images.map((im) => <MessageImage key={im.path} image={im} />)}
      {folds.map((f, i) => (
        <details className="msg-fold" key={i}>
          <summary>{f.title}</summary>
          <Markdown text={f.body} />
        </details>
      ))}
      {asks.map((a, i) => (
        <div className={`ask-card${answered ? ' answered' : ''}`} key={i}>
          <b>{a.q}</b>
          <div className="ask-opts">
            {a.options.map((o) => (
              <button key={o} type="button" disabled={answered || submitting}
                className={`ask-opt${(picked[i] ?? []).includes(o) ? ' on' : ''}`}
                aria-pressed={(picked[i] ?? []).includes(o)}
                onClick={() => setPicked((v) => {
                  const cur = v[i] ?? [];
                  return { ...v, [i]: cur.includes(o)
                    ? cur.filter((x) => x !== o) : [...cur, o] };
                })}>{o}</button>
            ))}
          </div>
          <div className="ask-custom">
            <input value={custom[i] ?? ''} disabled={answered || submitting}
              placeholder="或自己补充一句…"
              onChange={(e) => setCustom((v) => ({ ...v, [i]: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void answerAll();
              }} />
          </div>
        </div>
      ))}
      {asks.length > 0 && (
        <div className="ask-custom">
          <button type="button" className="ask-opt"
            disabled={answered || busy || submitting || !ready}
            onClick={() => void answerAll()}>
            {answered ? '已回答' : submitting ? '发送中…' : busy ? '生成中，稍等再答' : ready ? '确定' : '每题选一项或补充后确定'}
          </button>
        </div>
      )}
    </div>
  );
}

/** 目录条目文案：去掉附件/引用标记，只留用户原话首行（截断靠 CSS 省略号） */
function turnLabel(text: string): string {
  const clean = text
    .replace(/【(?:附件|引用|图片附件)[^】]*】/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean || '（图片 / 附件）';
}

export interface ChatViewProps {
  messages: Message[];
  /** SLC 三级占比 0..1 与文案，如 ctxLabel="0 / 1M"（真数据由 /api/memory/slc 换算） */
  ctx?: { l1: number; l2: number; l3: number; label: string };
  typing?: boolean;
  onMessageAction?: (index: number, action: 'copy' | 'retry' | 'edit' | 'export') => void;
  onAsk?: (answer: string) => Promise<boolean>;
}

export default function ChatView({ messages, ctx, typing = false, onMessageAction, onAsk }: ChatViewProps) {
  const pct = (v: number) => `${Math.max(0, Math.min(1, v)) * 100}%`;
  const [showCount, setShowCount] = useState(120);
  const streamRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  // 滚动中短暂显示滚动条（.is-scrolling，base.css）：停滚 0.9s 后摘掉，
  // 触屏/键盘滚动没有 hover 也能看见自己滚到哪了
  const scrollHideRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(scrollHideRef.current), []);
  const lastText = messages[messages.length - 1]?.text ?? '';
  // 刻度滚动条（0.3.62，Avery 两张截图）：右侧一列短横线，一道 = 一轮
  // 用户提问，当前轮加长变黑；鼠标移上展开对话目录（提问列表），
  // 点哪条跳到哪条。原生滚动条对 #stream 隐藏（base.css），滚轮/触摸照常。
  const turns = useMemo(
    () => messages
      .map((m, i) => ({ i, label: turnLabel(m.text) }))
      .filter((_, i) => messages[i].role === 'user' && messages[i].text),
    [messages]);
  const [railOpen, setRailOpen] = useState(false);
  const [activeTurn, setActiveTurn] = useState(-1);
  const panelRef = useRef<HTMLDivElement>(null);
  const flashRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(flashRef.current), []);

  /** 按滚动位置算当前轮：视口上部 40% 处之前最后一道用户提问 */
  const syncActiveTurn = () => {
    const el = streamRef.current;
    if (!el || turns.length === 0) return;
    const probe = el.scrollTop + el.clientHeight * 0.4;
    let cur = turns[0].i;
    for (const t of turns) {
      const node = el.querySelector<HTMLElement>(`[data-msg-index="${t.i}"]`);
      if (!node) continue; // 更早的还没渲染（showCount 窗口外）
      if (node.offsetTop <= probe) cur = t.i;
      else break;
    }
    setActiveTurn((prev) => (prev === cur ? prev : cur));
  };
  // 消息增减/切会话后重算当前轮（等一帧让 DOM 落位）
  useEffect(() => {
    const raf = requestAnimationFrame(syncActiveTurn);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length, showCount]);
  // 目录展开时把当前轮滚进面板可视区
  useEffect(() => {
    if (!railOpen) return;
    panelRef.current
      ?.querySelector('.turn-item.active')
      ?.scrollIntoView({ block: 'nearest' });
  }, [railOpen]);

  const jumpToTurn = (index: number) => {
    const el = streamRef.current;
    if (!el) return;
    stickRef.current = false;
    const start = messages.length - Math.min(messages.length, showCount);
    if (index < start) setShowCount(messages.length - index);
    // 扩窗后等渲染再定位；已渲染时下一帧同样成立
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const node = el.querySelector<HTMLElement>(`[data-msg-index="${index}"]`);
      if (!node) return;
      el.scrollTo({ top: Math.max(0, node.offsetTop - 14), behavior: 'smooth' });
      setActiveTurn(index);
      node.classList.remove('flash');
      void node.offsetWidth; // 重启动画
      node.classList.add('flash');
      window.clearTimeout(flashRef.current);
      flashRef.current = window.setTimeout(() => node.classList.remove('flash'), 1600);
    }));
  };

  // 新消息/流式增量：仅当用户贴在底部附近时跟随滚动
  useEffect(() => {
    const el = streamRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, lastText, typing]);

  return (
    <>
      <div className="ctxbar">
        <div className="row">
          <span>上下文 · <b>SLC 三级缓存</b></span>
          <span>{ctx?.label ?? '0 / 1M'}</span>
        </div>
        <div className="track">
          <div className="track-clip">
            <i className="l1" style={{ width: pct(ctx?.l1 ?? 0) }} />
            <i className="l2" style={{ width: pct(ctx?.l2 ?? 0) }} />
            <i className="l3" style={{ width: pct(ctx?.l3 ?? 0) }} />
          </div>
          {/* 进度头光影（参照图）：粉色光晕锥 + 白色亮芯，锚在总占用末端 */}
          {((ctx?.l1 ?? 0) + (ctx?.l2 ?? 0) + (ctx?.l3 ?? 0)) > 0 && (
            <i className="ctx-head" style={{
              left: pct((ctx?.l1 ?? 0) + (ctx?.l2 ?? 0) + (ctx?.l3 ?? 0)),
              ['--p' as string]: Math.max(0, Math.min(1,
                (ctx?.l1 ?? 0) + (ctx?.l2 ?? 0) + (ctx?.l3 ?? 0))) * 100,
            } as React.CSSProperties} />
          )}
        </div>
        <div className="legend">
          <span><i style={{ background: 'color-mix(in srgb,var(--ink) 88%,transparent)' }} />一级 · 近期原文</span>
          <span><i style={{ background: 'color-mix(in srgb,var(--ink) 36%,transparent)' }} />二级 · 摘要</span>
          <span><i style={{ background: 'color-mix(in srgb,var(--ink) 14%,transparent)' }} />三级 · 全量索引</span>
          {ctx?.label.startsWith('0 /') && <span>暂无记忆占用</span>}
        </div>
      </div>
      <div className="stream-wrap">
      <div
        id="stream" ref={streamRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
          syncActiveTurn();
          el.classList.add('is-scrolling');
          window.clearTimeout(scrollHideRef.current);
          scrollHideRef.current = window.setTimeout(
            () => el.classList.remove('is-scrolling'), 900);
        }}
      >
        <div className="thread" id="thread">
          {messages.length === 0 && !typing && (
            <div className="hero">
              <h1>Mem<span className="gray">Cha<span className="idot">ı</span>n</span></h1>
              <p>忆链 · 换模型，不换记忆</p>
            </div>
          )}
          {messages.length > showCount && (
            <div className="more-hint">
              仅显示最近 {showCount} 条，全部 {messages.length} 条已保存在本机与记忆链中
              <button
                type="button" className="chip-btn"
                style={{ marginLeft: 8 }}
                onClick={() => setShowCount((n) => n + 120)}
              >显示更早 120 条</button>
            </div>
          )}
          {messages.slice(-showCount).map((m, j) => {
            const i = messages.length - Math.min(messages.length, showCount) + j;
            return (
            <div key={i} data-msg-index={i} className={`msg${m.role === 'user' ? ' user' : ''}`}>
              {m.text
                ? <MessageBody text={m.text} busy={typing} onAsk={m.role === 'assistant' ? onAsk : undefined} />
                : <div className="typing"><i /><i /><i /></div>}
              {onMessageAction && m.text && (
                <div className="msg-actions">
                  <button onClick={() => onMessageAction(i, 'copy')}>复制</button>
                  {m.role === 'user' && (
                    <button onClick={() => onMessageAction(i, 'edit')}>编辑重发</button>
                  )}
                  {m.role === 'assistant' && (
                    <button onClick={() => onMessageAction(i, 'retry')}>重试</button>
                  )}
                  <button onClick={() => onMessageAction(i, 'export')}>导出对话</button>
                </div>
              )}
            </div>
            );
          })}
          {typing && (
            <div className="msg">
              <div className="typing"><i /><i /><i /></div>
            </div>
          )}
        </div>
      </div>
      {turns.length > 0 && (
        <nav
          className={`turn-rail${railOpen ? ' open' : ''}`}
          aria-label="对话目录"
          onMouseEnter={() => setRailOpen(true)}
          onMouseLeave={() => setRailOpen(false)}
          onFocus={() => setRailOpen(true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setRailOpen(false);
          }}
        >
          <div
            className="turn-ticks"
            style={turns.length > 28
              ? { height: 'min(62vh, 560px)', justifyContent: 'space-between', gap: Math.max(2, Math.min(13, (560 - turns.length * 2) / Math.max(1, turns.length - 1))) }
              : undefined}
          >
            {turns.map((t) => (
              <button
                key={t.i} type="button" tabIndex={-1}
                className={`turn-tick${t.i === activeTurn ? ' active' : ''}`}
                title={t.label} aria-label={`跳到：${t.label}`}
                onClick={() => jumpToTurn(t.i)}
              />
            ))}
          </div>
          <div className="turn-panel" ref={panelRef} role="listbox" aria-label="提问目录">
            {turns.map((t) => (
              <button
                key={t.i} type="button" role="option"
                aria-selected={t.i === activeTurn}
                className={`turn-item${t.i === activeTurn ? ' active' : ''}`}
                title={t.label}
                onClick={() => jumpToTurn(t.i)}
              >
                <span className="turn-item-text">{t.label}</span>
                <i className="turn-item-tick" />
              </button>
            ))}
          </div>
        </nav>
      )}
      </div>
    </>
  );
}
