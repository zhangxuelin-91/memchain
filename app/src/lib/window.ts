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

/** 任意空白处拖动窗口：顶栏已有即时拖动（App header），这里补
 *  全局空白区——左栏/右栏/聊天区/面板的空白 padding 按住移动
 *  >5px 即 start_dragging。按钮/输入/链接/菜单/会话行/消息
 *  气泡/输入框/缩放边/滚动条/带文字的内容（选字）一律不拖；
 *  先等移动阈值再启动原生拖拽，单纯点击空白（关菜单/取消
 *  选择）不受影响。返回卸载函数。 */
const NO_DRAG_SELECTOR = [
  'button', 'input', 'textarea', 'select', 'a', 'label',
  '[contenteditable="true"]', '[data-no-window-drag]',
  '[role="button"]', '[role="menu"]', '[role="menuitem"]',
  '[role="switch"]', '[role="slider"]', '[role="tab"]',
  '[role="option"]', '[role="checkbox"]', '[role="radio"]',
  '#mcTraffic', '.mc-rsz', '.resize-h', '.sessrow', '.msg',
  '.composer .box', '.top-search', 'canvas', 'svg', 'img',
  'video', 'audio', 'pre', 'code', 'table',
].join(',');

export function isBlankDragTarget(el: HTMLElement): boolean {
  if (el.closest(NO_DRAG_SELECTOR)) return false;
  // 带直接文字的元素是内容（选字/阅读），不是空白
  for (const node of el.childNodes) {
    if (node.nodeType === 3 && (node.textContent ?? '').trim()) return false;
  }
  const cursor = getComputedStyle(el).cursor;
  if (['pointer', 'grab', 'grabbing', 'col-resize', 'row-resize',
    'text', 'move', 'ew-resize', 'ns-resize'].includes(cursor)) return false;
  return true;
}

export function installBlankWindowDrag(
  onNotice?: (text: string) => void,
): () => void {
  if (!isTauri()) return () => {};
  let pending: { x: number; y: number } | null = null;
  const cleanup = () => {
    pending = null;
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('mouseup', cleanup, true);
  };
  const onMove = (e: MouseEvent) => {
    if (!pending) return;
    if (!(e.buttons & 1)) { cleanup(); return; }
    if (Math.hypot(e.clientX - pending.x, e.clientY - pending.y) < 5) return;
    // 已开始选字就不抢拖窗
    if (window.getSelection()?.toString()) { cleanup(); return; }
    cleanup();
    const inv = invoke();
    inv?.('plugin:window|start_dragging', { label: 'main' })
      .catch((err: unknown) => {
        console.error('[memchain] 空白处拖动窗口失败：', err);
        onNotice?.('拖动窗口失败：窗口控制没响应，可先用系统窗口按钮操作；若一直如此，重启忆链后再试。');
      });
  };
  const onDown = (e: MouseEvent) => {
    // 顶栏已处理（preventDefault）不重复启动；右键/修饰键不拖
    if (e.defaultPrevented || e.button !== 0
      || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const el = e.target as HTMLElement;
    if (!el || el === document.documentElement) return;
    // 滚动条上按下不拖窗
    if (e.offsetX > el.clientWidth || e.offsetY > el.clientHeight) return;
    if (!isBlankDragTarget(el)) return;
    pending = { x: e.clientX, y: e.clientY };
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('mouseup', cleanup, true);
  };
  document.addEventListener('mousedown', onDown);
  return () => {
    cleanup();
    document.removeEventListener('mousedown', onDown);
  };
}
