// McSelect — 自绘下拉（0.3.81 Avery：原生 select 下拉列表不符合设计）。
// 黑白磨砂玻璃菜单：选中黑底白字+对勾、悬停浅底、圆角浮层；
// fixed 定位不被弹窗/右栏 overflow 裁掉，靠底自动向上展开；
// 键盘 ↑↓/Enter/Esc，点外部/滚动/缩放关闭。API 与原生 select 对齐：
// value + onChange(value) + options[{value,label,disabled}]。
import {
  useCallback, useEffect, useRef, useState, type CSSProperties,
} from 'react';
import { createPortal } from 'react-dom';

export interface McOption {
  value: string;
  label: string;
  disabled?: boolean;
}

interface Props {
  value: string;
  options: McOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
  style?: CSSProperties;
  title?: string;
  'aria-label'?: string;
  placeholder?: string;
}

export default function McSelect(p: Props) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<CSSProperties>({});
  const [active, setActive] = useState(0);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // 同 value 只留第一项：防重复项同时黑底打勾（如本地规则与已不可用同值）
  const opts = p.options.filter(
    (o, i) => p.options.findIndex((x) => x.value === o.value) === i,
  );
  const cur = opts.find((o) => o.value === p.value);

  const place = useCallback(() => {
    const el = btnRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const w = Math.min(320, Math.max(r.width, 190), window.innerWidth - 16);
    const left = Math.min(Math.max(8, r.left), window.innerWidth - w - 8);
    const below = window.innerHeight - r.bottom;
    const up = below < 250 && r.top > below;
    setPos(up
      ? { left, width: w, bottom: window.innerHeight - r.top + 6, maxHeight: Math.max(120, Math.min(320, r.top - 16)) }
      : { left, width: w, top: r.bottom + 6, maxHeight: Math.max(120, Math.min(320, below - 16)) });
  }, []);

  const toggle = () => {
    if (p.disabled) return;
    if (!open) {
      place();
      const i = opts.findIndex((o) => o.value === p.value);
      setActive(i >= 0 ? i : 0);
    }
    setOpen(!open);
  };

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: PointerEvent) => {
      if (btnRef.current?.contains(e.target as Node)) return;
      if (menuRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onScroll = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // 只关下拉：不让设置弹窗的 capture Esc 同帧把整层关掉
        e.preventDefault(); e.stopImmediatePropagation();
        setOpen(false); btnRef.current?.focus();
      }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((a) => {
          const d = e.key === 'ArrowDown' ? 1 : -1;
          let n = a;
          for (let k = 0; k < opts.length; k++) {
            n = (n + d + opts.length) % opts.length;
            if (!opts[n].disabled) break;
          }
          return n;
        });
      } else if (e.key === 'Enter' && opts[active] && !opts[active].disabled) {
        e.preventDefault();
        p.onChange(opts[active].value);
        setOpen(false);
        btnRef.current?.focus();
      }
    };
    document.addEventListener('pointerdown', onDoc, true);
    document.addEventListener('scroll', onScroll, true);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('resize', place);
    return () => {
      document.removeEventListener('pointerdown', onDoc, true);
      document.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('resize', place);
    };
  }, [open, active, p, place]);

  useEffect(() => {
    menuRef.current?.querySelector('.mc-opt.active')
      ?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  return (
    <>
      <button
        ref={btnRef} type="button"
        className={`mc-select${p.className ? ` ${p.className}` : ''}${open ? ' open' : ''}`}
        style={p.style} title={p.title} disabled={p.disabled}
        aria-label={p['aria-label']} aria-haspopup="listbox" aria-expanded={open}
        onClick={toggle}
        onKeyDown={(e) => {
          if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && !open) {
            e.preventDefault(); toggle();
          }
        }}
      >
        <span className="mc-select-label">{cur?.label ?? p.placeholder ?? p.value}</span>
        <svg className="mc-select-chev" width="12" height="12" viewBox="0 0 24 24"
          fill="none" stroke="currentColor" strokeWidth="2.4"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      {open && createPortal(
        <div ref={menuRef} className="mc-select-menu" role="listbox"
          aria-label={p['aria-label']} style={pos}>
          {opts.map((o, i) => (
            <button
              key={`${o.value}-${i}`} type="button" role="option"
              aria-selected={o.value === p.value} disabled={o.disabled}
              className={`mc-opt${o.value === p.value ? ' sel' : ''}${i === active ? ' active' : ''}`}
              onMouseEnter={() => setActive(i)}
              onClick={() => { p.onChange(o.value); setOpen(false); btnRef.current?.focus(); }}
            >
              <span className="mc-opt-label">{o.label}</span>
              {o.value === p.value && (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none"
                  stroke="currentColor" strokeWidth="2.6" strokeLinecap="round"
                  strokeLinejoin="round" aria-hidden="true">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
              )}
            </button>
          ))}
          {opts.length === 0 && <div className="mc-opt-empty">没有可选项</div>}
        </div>,
        document.body,
      )}
    </>
  );
}
