// 设置弹窗：左竖排六项（通用/模型/账号/权限/连接器/关于），固定长宽，
// 对应单文件 #setMask（L1024）+ SET_SECTIONS（L2336）。各页内容由上层注入。
import { useEffect, useRef, useState } from 'react';
import { SETTINGS_SECTIONS, type SettingsSection } from '../lib/types';
import { IconClose } from './icons';
import { activeDirtyGuards, discardDirtyDrafts } from '../lib/ui';

const ICONS: Record<SettingsSection, React.ReactNode> = {
  general: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <circle cx="12" cy="12" r="3.2" />
      <path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" />
    </svg>
  ),
  models: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <ellipse cx="12" cy="5.5" rx="7.5" ry="2.8" />
      <path d="M4.5 5.5v13c0 1.6 3.4 2.8 7.5 2.8s7.5-1.2 7.5-2.8v-13" />
      <path d="M4.5 12c0 1.6 3.4 2.8 7.5 2.8s7.5-1.2 7.5-2.8" />
    </svg>
  ),
  account: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <circle cx="12" cy="8" r="3.6" /><path d="M5 20c1.2-3.4 3.8-5 7-5s5.8 1.6 7 5" />
    </svg>
  ),
  permissions: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6z" /><path d="M9 12l2 2 4-4" />
    </svg>
  ),
  plugins: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <path d="M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0V8zM12 17v4" />
    </svg>
  ),
  about: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
      <circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" />
    </svg>
  ),
};

export interface SettingsModalProps {
  open: boolean;
  section: SettingsSection;
  onSectionChange?: (section: SettingsSection) => void;
  onClose?: () => void;
  onOpenConfig?: () => void;
  /** 各设置页内容，未注入的页显示空状态 */
  children?: Partial<Record<SettingsSection, React.ReactNode>>;
}

export default function SettingsModal(p: SettingsModalProps) {
  // 未保存草稿确认：遮罩/X/Esc 关闭前先查守卫注册表，
  // 有草稿弹自绘确认（继续编辑/放弃关闭），不直接卸载丢输入。
  const [confirmDiscard, setConfirmDiscard] = useState<string[] | null>(null);
  const confirmRef = useRef<string[] | null>(null);
  confirmRef.current = confirmDiscard;
  const onCloseRef = useRef(p.onClose);
  onCloseRef.current = p.onClose;
  const requestClose = () => {
    if (confirmRef.current) return; // 确认已在弹，不重复弹
    const dirty = activeDirtyGuards();
    if (dirty.length) setConfirmDiscard(dirty.map((g) => g.label));
    else onCloseRef.current?.();
  };
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;
  // App 层 Esc 发现有草稿时发这个事件转到这里弹确认，
  // 保证任何关闭路径都绕不过确认
  useEffect(() => {
    if (!p.open) return;
    const onRequest = () => requestCloseRef.current();
    window.addEventListener('memchain:request-settings-close', onRequest);
    return () => window.removeEventListener(
      'memchain:request-settings-close', onRequest);
  }, [p.open]);
  // Esc（捕获阶段，抢在 App 层 Esc 前处理并拦下）：
  // 确认框开着 → 只关确认框（继续编辑）；内层小弹窗
  // （删除/清除确认等 .mc-dlg）开着 → 让它自己的 capture 先关，
  // 这里不抢；正在输入框打字 → 只失焦不关设置（同旧口径，
  // 关掉会卸载整页丢草稿）；其余 → 走 requestClose 查草稿。
  useEffect(() => {
    if (!p.open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Tab') {
        // 焦点陷阱：Tab 只在设置弹窗内循环，不落到后面输入框误发
        const root = document.getElementById('setMask');
        if (!root) return;
        const els = [...root.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
          .filter((el) => el.offsetParent !== null);
        if (!els.length) return;
        const idx = els.indexOf(document.activeElement as HTMLElement);
        const next = e.shiftKey
          ? els[idx <= 0 ? els.length - 1 : idx - 1]
          : els[idx === els.length - 1 || idx < 0 ? 0 : idx + 1];
        e.preventDefault();
        next.focus();
        return;
      }
      if (e.key !== 'Escape') return;
      if (confirmRef.current) {
        e.preventDefault();
        e.stopPropagation();
        setConfirmDiscard(null);
        return;
      }
      if (document.querySelector('#setMask .mc-dlg')) return;
      // McSelect 下拉开着时 Esc 先关下拉（其监听注册序不保证
      // 在后），设置层本帧让行不关
      if (document.querySelector('.mc-select-menu')) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'
        || el.tagName === 'SELECT' || el.isContentEditable)) {
        e.stopPropagation();
        el.blur();
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      requestCloseRef.current();
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [p.open]);
  // 弹窗关掉后清掉残留确认状态，下次打开不带旧确认
  useEffect(() => { if (!p.open) setConfirmDiscard(null); }, [p.open]);
  // 焦点管理：打开时焦点进当前页签（键盘 Tab 不再落到
  // 弹窗后面的主界面），关闭时还给打开前的元素
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const sectionRef = useRef(p.section);
  sectionRef.current = p.section;
  useEffect(() => {
    if (!p.open) return;
    returnFocusRef.current = document.activeElement as HTMLElement | null;
    const t = requestAnimationFrame(() => {
      document.querySelector<HTMLElement>(
        `#setNav button[data-sec="${sectionRef.current}"]`)?.focus();
    });
    return () => {
      cancelAnimationFrame(t);
      const el = returnFocusRef.current;
      returnFocusRef.current = null;
      try { if (el?.isConnected) el.focus(); } catch { /* 已消失就算了 */ }
    };
  }, [p.open]);
  if (!p.open) return null;
  return (
    <>
    <div className="mask show" id="setMask" onPointerDown={(e) => { if (e.target === e.currentTarget) requestClose(); }}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="set-shell">
          <nav className="set-nav">
            <h2>设置</h2>
            <div id="setNav">
              {SETTINGS_SECTIONS.map((s) => (
                <button
                  key={s.id} data-sec={s.id}
                  className={s.id === p.section ? 'on' : ''}
                  onClick={() => p.onSectionChange?.(s.id)}
                >
                  <span>{ICONS[s.id]}</span><span className="lbl">{s.label}</span>
                </button>
              ))}
            </div>
          </nav>
          <main className="set-main">
            <div className="set-topbar">
              <span className="sp" />
              <button className="cfg-btn" onClick={p.onOpenConfig}>下载配置文件</button>
              <button
                className="set-close" aria-label="关闭设置" title="关闭（Esc）"
                onClick={requestClose}
              >{IconClose}</button>
            </div>
            <div id="setMain">
              {SETTINGS_SECTIONS.map((sec) => (
                <div
                  key={sec.id} className="set-page"
                  hidden={sec.id !== p.section}
                >
                  {p.children?.[sec.id] ?? (
                    <>
                      <h3>{sec.label}</h3>
                      <div className="empty"><div className="ring-lg" />暂无内容</div>
                    </>
                  )}
                </div>
              ))}
            </div>
          </main>
        </div>
      </div>
    </div>
    {confirmDiscard && (
      <div className="mc-dlg" onClick={() => setConfirmDiscard(null)}>
        <div
          className="mc-card" role="alertdialog" aria-modal="true"
          aria-label="未保存的输入"
          onClick={(e) => e.stopPropagation()}
        >
          <h3>有未保存的输入（{confirmDiscard.join('、')}），
            现在关闭设置会丢掉这些草稿。</h3>
          <div className="mc-btns">
            <button
              className="mc-cancel" autoFocus
              onClick={() => setConfirmDiscard(null)}
            >继续编辑</button>
            <button
              className="mc-danger"
              onClick={() => {
                setConfirmDiscard(null);
                discardDirtyDrafts();
                p.onClose?.();
              }}
            >放弃关闭</button>
          </div>
        </div>
      </div>
    )}
    </>
  );
}
