// 中栏对话流：SLC 上下文条 + 消息气泡（用户右 / Agent 左，单文件 v45 L5432）。
// 无消息时脱敏空状态 hero（无演示内容）。流式回复逐字上屏并跟随滚动；
// 用户上翻看历史时不强拉到底部。
import { useEffect, useRef, useState } from 'react';
import { slotModelName, type Message } from '../lib/types';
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
function MessageBody({ text }: { text: string }) {
  const { head, folds } = splitMessageBlocks(text);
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
    </div>
  );
}

export interface ChatViewProps {
  messages: Message[];
  /** SLC 三级占比 0..1 与文案，如 ctxLabel="0 / 1M"（真数据由 /api/memory/slc 换算） */
  ctx?: { l1: number; l2: number; l3: number; label: string };
  typing?: boolean;
  onMessageAction?: (index: number, action: 'copy' | 'retry' | 'edit' | 'export') => void;
}

export default function ChatView({ messages, ctx, typing = false, onMessageAction }: ChatViewProps) {
  const pct = (v: number) => `${Math.max(0, Math.min(1, v)) * 100}%`;
  const [showCount, setShowCount] = useState(120);
  const streamRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  // 滚动中短暂显示滚动条（.is-scrolling，base.css）：停滚 0.9s 后摘掉，
  // 触屏/键盘滚动没有 hover 也能看见自己滚到哪了
  const scrollHideRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(scrollHideRef.current), []);
  const lastText = messages[messages.length - 1]?.text ?? '';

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
          <i className="l1" style={{ width: pct(ctx?.l1 ?? 0) }} />
          <i className="l2" style={{ width: pct(ctx?.l2 ?? 0) }} />
          <i className="l3" style={{ width: pct(ctx?.l3 ?? 0) }} />
        </div>
        <div className="legend">
          <span><i style={{ background: 'var(--ink)' }} />一级 · 近期原文</span>
          <span><i style={{ background: '#8b8c94' }} />二级 · 摘要</span>
          <span><i style={{ background: '#c9c9d1' }} />三级 · 全量索引</span>
          {ctx?.label.startsWith('0 /') && <span>暂无记忆占用</span>}
        </div>
      </div>
      <div
        id="stream" ref={streamRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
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
            <div key={i} className={`msg${m.role === 'user' ? ' user' : ''}`}>
              <div className="who">
                <span className="ava">{m.role === 'user' ? '我' : '忆'}</span>
                <b>{m.role === 'user' ? '我' : '忆链'}</b>
                {/* meta 存的是 slot 全名，显示只取模型名 */}
                {m.meta && <span>{m.meta.includes(' / ') ? slotModelName(m.meta) : m.meta}</span>}
              </div>
              {m.text
                ? <MessageBody text={m.text} />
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
              <div className="who"><span className="ava">忆</span><b>忆链</b></div>
              <div className="typing"><i /><i /><i /></div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}
