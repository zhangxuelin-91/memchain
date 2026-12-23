// 设置弹窗：左竖排六项（通用/模型/账号/权限/连接器/关于），固定长宽，
// 对应单文件 #setMask（L1024）+ SET_SECTIONS（L2336）。各页内容由上层注入。
import { SETTINGS_SECTIONS, type SettingsSection } from '../lib/types';
import { IconClose } from './icons';
import { useEscape } from '../lib/ui';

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
  // Esc 关闭（内层删除确认等 capture 先行，不连带关设置）；
  // 正在输入框里打字时 Esc 不关设置——关掉会卸载整页，
  // 未保存的提供商表单/密钥就没了，先点关闭按钮或点遮罩才关
  useEscape(() => {
    const el = document.activeElement as HTMLElement | null;
    if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'
      || el.tagName === 'SELECT' || el.isContentEditable)) {
      el.blur();
      return;
    }
    p.onClose?.();
  }, { enabled: p.open });
  if (!p.open) return null;
  return (
    <div className="mask show" id="setMask" onClick={p.onClose}>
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
                onClick={p.onClose}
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
  );
}
