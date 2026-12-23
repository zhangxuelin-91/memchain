// 界面小工具：剪贴板兜底 + Esc 关闭弹层。
// 剪贴板 API 在非安全上下文/旧 WebView 里可能不存在，
// navigator.clipboard?.writeText(...) 会静默什么都不做——
// 这里统一走「API → 隐藏 textarea 兜底」，成败如实返回。
import { useEffect, useRef } from 'react';

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* 落到兜底 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/**
 * Esc 关闭弹层。capture=true 时在捕获阶段拦截并 stopPropagation，
 * 内层小弹窗（删除确认等）先关，不连带关掉外层设置/面板。
 * enabled=false 时不监听（如删除进行中不许关）。
 */
export function useEscape(
  onEscape: () => void,
  opts?: { enabled?: boolean; capture?: boolean },
): void {
  const enabled = opts?.enabled ?? true;
  const capture = opts?.capture ?? false;
  const handlerRef = useRef(onEscape);
  handlerRef.current = onEscape;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (capture) {
        e.preventDefault();
        e.stopPropagation();
      }
      handlerRef.current();
    };
    document.addEventListener('keydown', onKey, capture);
    return () => document.removeEventListener('keydown', onKey, capture);
  }, [enabled, capture]);
}
