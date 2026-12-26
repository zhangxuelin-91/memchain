// 界面小工具：路径文本清洗 + 剪贴板兜底 + Esc 关闭弹层 + 未保存草稿守卫注册表。

export { scrubVerbatimText } from './paths';
import { scrubVerbatimText } from './paths';
/** 统一错误文案：Error 取 message、其余 String 化，再剥 verbatim 路径前缀。
 * 各组件原各写一份同名 errText（九处），收敛到此单一真源。 */
export const errText = (e: unknown): string => {
  const raw = scrubVerbatimText(
    e instanceof Error ? e.message : String(e)).trim();
  if (!raw) return '出了点问题，稍后再试';
  if (/[\u4e00-\u9fff]/.test(raw)) return raw;
  // 非 ApiError 的英文天书（fetch/浏览器层）先给中文下一步，
  // 原文保留括号内供排查；ApiError 已在 api.ts humanize 过
  const low = raw.toLowerCase();
  const wrap = (zh: string) => `${zh}（原文：${raw.slice(0, 120)}）`;
  if (/failed to fetch|network|load failed/.test(low)) {
    return wrap('连不上本地服务，正在自动重连，稍后再试');
  }
  if (/abort|timeout|timed out/.test(low)) return wrap('请求超时，稍后再试');
  if (/permission|denied|not allowed/.test(low)) {
    return wrap('没有权限做这一步，检查权限档位或系统授权');
  }
  return wrap('出了点问题，稍后再试');
};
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

/** 下载 Blob 文件：revoke 延迟，立即 revoke 在部分 WebView 会取消下载 */
export function downloadBlob(blob: Blob, filename: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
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
        // stopPropagation 拦不住同一 document 上后注册的监听：
        // 多个 capture 弹层同开时一次 Esc 会全关。capture 的
        // 语义就是「我是最上层」，须 stopImmediatePropagation。
        e.stopImmediatePropagation();
      }
      handlerRef.current();
    };
    document.addEventListener('keydown', onKey, capture);
    return () => document.removeEventListener('keydown', onKey, capture);
  }, [enabled, capture]);
}

/**
 * 未保存草稿守卫注册表：设置里的表单（提供商/账号发信与注册）
 * 把「有没有未保存输入」登记在这里，SettingsModal 关闭前统一查，
 * 有草稿先弹自绘确认（继续编辑/放弃关闭），不直接卸载丢输入。
 * App 层 Esc 关设置时也查同一注册表，绕不过确认。
 */
export interface DirtyGuard {
  id: string;
  /** 给用户看的草稿名，如「模型提供商表单」 */
  label: string;
  isDirty: () => boolean;
  /** 用户选「放弃关闭」时清掉草稿（不清也行，弹窗卸载即丢） */
  discard?: () => void;
}

const dirtyGuards = new Map<string, DirtyGuard>();

export function registerDirtyGuard(guard: DirtyGuard): () => void {
  dirtyGuards.set(guard.id, guard);
  return () => {
    if (dirtyGuards.get(guard.id) === guard) dirtyGuards.delete(guard.id);
  };
}

/** 当前真有未保存输入的守卫（isDirty 抛错按无草稿算，不挡关闭） */
export function activeDirtyGuards(): DirtyGuard[] {
  return [...dirtyGuards.values()].filter((g) => {
    try { return g.isDirty(); } catch { return false; }
  });
}

export function hasDirtyDrafts(): boolean {
  return activeDirtyGuards().length > 0;
}

/** 放弃关闭：逐个清草稿，单个失败不挡其余与关闭本身 */
export function discardDirtyDrafts(): void {
  for (const g of activeDirtyGuards()) {
    try { g.discard?.(); } catch { /* 清不掉也照常关闭 */ }
  }
}

/**
 * 组件侧登记：isDirty/discard 每次渲染刷新到 ref，注册表里
 * 存的是读 ref 的稳定闭包，查的时候永远是最新表单状态。
 */
export function useDirtyGuard(
  id: string, label: string, isDirty: () => boolean, discard?: () => void,
): void {
  const ref = useRef({ isDirty, discard });
  ref.current = { isDirty, discard };
  useEffect(() => registerDirtyGuard({
    id, label,
    isDirty: () => ref.current.isDirty(),
    discard: () => ref.current.discard?.(),
  }), [id, label]);
}
