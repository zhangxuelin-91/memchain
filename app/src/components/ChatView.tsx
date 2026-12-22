// 中栏对话流：SLC 上下文条 + 消息气泡（用户右 / Agent 左，单文件 v45 L5432）。
// 无消息时脱敏空状态 hero（无演示内容）。流式回复逐字上屏并跟随滚动；
// 用户上翻看历史时不强拉到底部。
import { useEffect, useRef } from 'react';
import { slotModelName, type Message } from '../lib/types';

export interface ChatViewProps {
  messages: Message[];
  /** SLC 三级占比 0..1 与文案，如 ctxLabel="0 / 1M"（真数据由 /api/memory/slc 换算） */
  ctx?: { l1: number; l2: number; l3: number; label: string };
  typing?: boolean;
  onMessageAction?: (index: number, action: 'copy' | 'retry') => void;
}

export default function ChatView({ messages, ctx, typing = false, onMessageAction }: ChatViewProps) {
  const pct = (v: number) => `${Math.max(0, Math.min(1, v)) * 100}%`;
  const streamRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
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
          {messages.length === 0 && <span>暂无记忆</span>}
        </div>
      </div>
      <div
        id="stream" ref={streamRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        }}
      >
        <div className="thread" id="thread">
          {messages.length === 0 && !typing && (
            <div className="hero">
              <h1>Mem<span className="gray">Cha<span className="idot">ı</span>n</span></h1>
              <p>忆链 · 换模型，不换记忆</p>
            </div>
          )}
          {messages.map((m, i) => (
            <div key={i} className={`msg${m.role === 'user' ? ' user' : ''}`}>
              <div className="who">
                <span className="ava">{m.role === 'user' ? '我' : '忆'}</span>
                <b>{m.role === 'user' ? '我' : '忆链'}</b>
                {/* meta 存的是 slot 全名，显示只取模型名 */}
                {m.meta && <span>{m.meta.includes(' / ') ? slotModelName(m.meta) : m.meta}</span>}
              </div>
              {m.text
                ? <div className="body"><p>{m.text}</p></div>
                : <div className="typing"><i /><i /><i /></div>}
              {onMessageAction && m.text && (
                <div className="msg-actions">
                  <button onClick={() => onMessageAction(i, 'copy')}>复制</button>
                  {m.role === 'assistant' && (
                    <button onClick={() => onMessageAction(i, 'retry')}>重试</button>
                  )}
                </div>
              )}
            </div>
          ))}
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
