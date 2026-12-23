// Tauri 窗口控制：优先全局 API，回退 __TAURI_INTERNALS__.invoke（0.3.16 圆点根因修复）
// invoke 拒绝不静默：人话提示（onNotice 回调或 memchain:window-error
// 事件）+ console.error 留原始原因，免得圆点点了没反应无从排查。
type Invoke = (cmd: string, args?: unknown) => Promise<unknown>;
const invoke = (): Invoke | null => {
  const w = window as unknown as Record<string, any>;
  return w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke ?? null;
};
export const isTauri = () => !!invoke();

export const WINDOW_ERROR_EVENT = 'memchain:window-error';

const ACT_LABEL = {
  close: '关闭窗口', minimize: '最小化窗口', toggle_maximize: '最大化/还原窗口',
} as const;

function reportWindowError(
  label: string, e: unknown, onNotice?: (text: string) => void,
): void {
  const raw = e instanceof Error ? e.message : String(e);
  const text = `${label}失败：窗口控制没响应（${raw}）。`
    + '可先用系统窗口按钮操作；若一直如此，重启忆链后再试。';
  console.error(`[memchain] ${text}`, e);
  if (onNotice) onNotice(text);
  else if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(WINDOW_ERROR_EVENT, { detail: text }));
  }
}

export const winAct = async (
  act: 'close' | 'minimize' | 'toggle_maximize',
  onNotice?: (text: string) => void,
): Promise<boolean> => {
  const inv = invoke();
  if (!inv) {
    reportWindowError(ACT_LABEL[act],
      new Error('当前是浏览器预览，没有桌面窗口可控制'), onNotice);
    return false;
  }
  try {
    await inv('plugin:window|' + act, { label: 'main' });
    return true;
  } catch (e) {
    reportWindowError(ACT_LABEL[act], e, onNotice);
    return false;
  }
};

export const startResize = (dir: string): void => {
  const inv = invoke();
  if (!inv) return; // 浏览器预览无边缘缩放，不打扰
  inv('plugin:window|start_resize_dragging', { label: 'main', value: dir })
    .catch((e: unknown) => {
      // 拖拽中失败只留日志不弹提示，免得拖一次弹一串
      console.error('[memchain] 窗口边缘缩放失败：', e);
    });
};
