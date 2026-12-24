// 左栏（0.3.64 仿 Muse）：展开 = 完整对话列表；折叠 = 64px 图标栏
// （新建/团队/插件/多智能体/设置/头像全是图标+悬停提示，不再半截裁切），
// 图标栏悬停或键盘聚焦时整栏以磨砂玻璃浮层展开（不挤中间对话），
// 点展开按钮钉住为常驻展开。父子对话像文件夹折叠（状态存 localStorage）。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '../lib/types';
import { useEscape } from '../lib/ui';
import {
  IconBot, IconChevronD, IconChevronL, IconChevronR, IconGear, IconPlugin,
  IconShare, IconStar, IconTeam,
} from './icons';

export interface SidebarProps {
  sessions: Session[];
  activeId: string | null;
  /** 首次加载中 / 本地服务未连接：空状态文案如实区分，不冒充「暂无对话」 */
  loading?: boolean;
  offline?: boolean;
  /** 脱敏默认：未登录 / 本地模式 */
  userName?: string;
  userSub?: string;
  teamActive?: boolean;
  /** 房间解散后变灰的团队任务对话 id */
  greySessionIds?: string[];
  onNew?: () => void;
  onSelect?: (id: string) => void;
  onOpenPanel?: (panel: 'team' | 'plugins' | 'multi') => void;
  onOpenSettings?: () => void;
  onContextMenu?: (id: string, e: React.MouseEvent) => void;
  /** Alt 单击会话行：选中并打开链式控制台（单文件同口径） */
  onAltSelect?: (id: string) => void;
  /** 多选（Ctrl 不连续 / Shift 连续，单文件 v39）；选择态由上层持有供 Ctrl+G/批量菜单用 */
  selectedIds?: string[];
  onSelectionChange?: (ids: string[]) => void;
  onShareSelected?: () => void;
  /** 会话共享状态徽标（整棵树共享/普通共享组），无则 undefined */
  shareBadgeOf?: (id: string) =>
    { label: string; title: string } | undefined;
  /** 头像菜单（单文件 v32）：登录/设置/反馈/退出 */
  /** 小屏抽屉打开态（≤720px 由 App 顶栏按钮/遮罩控制） */
  drawerOpen?: boolean;
  generatingId?: string | null;
  accountEmail?: string | null;
  onAvatarAction?: (action: 'login' | 'settings' | 'feedback' | 'logout') => void;
}

const fmtDay = (ts: number) => {
  if (!ts) return '';
  const d = new Date(ts);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
};

const COLLAPSED_KEY = 'memchain-collapsed';
/** store 改折叠（新建子对话展开父链/删除清理）后广播，Sidebar 同步状态 */
export const COLLAPSED_EVENT = 'memchain:collapsed-changed';
/** store 新建对话后广播（左栏已无搜索/归档过滤，保留事件兼容） */
export const NEW_SESSION_EVENT = 'memchain:new-session';
const saveCollapsed = (set: Set<string>) => {
  try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...set])); }
  catch { /* 存不了只影响下次打开的折叠状态 */ }
};
const loadCollapsed = (): Set<string> => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]');
    return new Set(Array.isArray(v) ? v.map(String) : []);
  } catch { return new Set(); }
};

interface Row { s: Session; depth: number; kids: number }

export default function Sidebar({
  sessions, activeId, loading = false, offline = false,
  userName = '未登录', userSub = '本地模式 · 数据在本机',
  teamActive = false, greySessionIds = [], onNew, onSelect, onOpenPanel, onOpenSettings, onContextMenu, onAltSelect,
  selectedIds = [], onSelectionChange, onShareSelected, shareBadgeOf,
  drawerOpen = false, generatingId = null, accountEmail = null, onAvatarAction,
}: SidebarProps) {
  const [rail, setRail] = useState(() => {
    try { return localStorage.getItem('memchain-rail') === '1'; }
    catch { return false; }
  });
  // 图标栏悬停展开（Muse 式浮层）：只在折叠态生效，移开收回
  const [railHover, setRailHover] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsed);
  const [avaMenu, setAvaMenu] = useState(false);
  const [anchorId, setAnchorId] = useState<string | null>(null);
  const avaTriggerRef = useRef<HTMLDivElement>(null);
  const avaMenuRef = useRef<HTMLDivElement>(null);
  // 键盘打开头像菜单时焦点进首项；鼠标打开不抢焦点
  const avaFocusFirstRef = useRef(false);
  useEscape(() => {
    setAvaMenu(false);
    avaTriggerRef.current?.focus();
  }, { enabled: avaMenu, capture: true });
  useEffect(() => {
    if (!avaMenu || !avaFocusFirstRef.current) return;
    avaFocusFirstRef.current = false;
    avaMenuRef.current?.querySelector<HTMLElement>('button')?.focus();
  }, [avaMenu]);
  const keyActivate = (fn: () => void) => (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fn();
    }
  };
  const selected = new Set(selectedIds);

  const applyRail = (next: boolean) => {
    setRail(next);
    setRailHover(false);
    try { localStorage.setItem('memchain-rail', next ? '1' : '0'); }
    catch { /* 存不了只影响下次打开 */ }
    // 网格列宽跟轨道走：图标栏 64px（图标 40 + 两侧留白，不裁切），
    // 展开恢复用户拖过的宽度；html 标记供拖宽把手在图标栏时隐藏
    document.documentElement.style.setProperty(
      '--lw', next ? '64px' : (localStorage.getItem('memchain-lw') ?? '292px'));
    document.documentElement.dataset.rail = next ? '1' : '';
  };
  const toggleRail = () => applyRail(!rail);
  // 首次挂载把持久化的折叠态同步到网格列宽（刷新后不先宽后窄闪一下）
  useEffect(() => {
    if (rail) {
      document.documentElement.style.setProperty('--lw', '64px');
      document.documentElement.dataset.rail = '1';
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const applyCollapsed = (next: Set<string>) => {
    saveCollapsed(next);
    setCollapsed(next);
  };
  const toggleFold = (id: string) => {
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id); else next.add(id);
    applyCollapsed(next);
  };
  // 折叠同步：store/其它标签页改了 localStorage 时跟上（新建子对话展开父链等），
  // 否则新子对话会被旧折叠状态藏住
  useEffect(() => {
    const sync = () => setCollapsed(loadCollapsed());
    const onStorage = (e: StorageEvent) => {
      if (e.key === COLLAPSED_KEY) sync();
    };
    window.addEventListener(COLLAPSED_EVENT, sync);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(COLLAPSED_EVENT, sync);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  // 清理已删会话的折叠记录；当前会话的祖先链只在 active 切换时
  // 自动展开（搜索选中后清搜索不消失）。sessions 变化（收消息等）
  // 不许把用户刚手动折叠的父级又展开。
  const prevActiveRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!sessions.length) return;
    const activeChanged = prevActiveRef.current !== activeId;
    prevActiveRef.current = activeId;
    const ids = new Set(sessions.map((s) => s.id));
    const next = new Set([...collapsed].filter((id) => ids.has(id)));
    if (activeId && activeChanged) {
      const byId = new Map(sessions.map((s) => [s.id, s]));
      let cur = byId.get(activeId)?.parent ?? null;
      const seen = new Set<string>();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        next.delete(cur);
        cur = byId.get(cur)?.parent ?? null;
      }
    }
    if (next.size !== collapsed.size
      || [...next].some((id) => !collapsed.has(id))) applyCollapsed(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, activeId]);

  // 树序：父在前、子孙跟随缩进；折叠隐藏子孙。
  // 左栏不再放搜索会话框/归档按钮（顶栏智能搜索管检索）；
  // 已归档的旧对话也照常列出，不让它无处可找。
  const rows = useMemo<Row[]>(() => {
    const pool = sessions;
    const byId = new Map(pool.map((s) => [s.id, s]));
    const kidsOf = new Map<string, Session[]>();
    const roots: Session[] = [];
    for (const s of pool) {
      if (s.parent && byId.has(s.parent) && s.parent !== s.id) {
        kidsOf.set(s.parent, [...(kidsOf.get(s.parent) ?? []), s]);
      } else roots.push(s);
    }
    const out: Row[] = [];
    const seen = new Set<string>();
    const walk = (list: Session[], depth: number) => {
      for (const s of list) {
        if (seen.has(s.id)) continue;
        seen.add(s.id);
        const kids = kidsOf.get(s.id) ?? [];
        out.push({ s, depth, kids: kids.length });
        if (!collapsed.has(s.id)) walk(kids, depth + 1);
        else kids.forEach((k) => { // 折叠时子孙全隐藏，但要标记已见防兜底重复
          const mark = (x: Session) => {
            seen.add(x.id); (kidsOf.get(x.id) ?? []).forEach(mark);
          };
          mark(k);
        });
      }
    };
    walk(roots, 0);
    walk(pool, 0); // 环/遗漏兜底
    return out;
  }, [sessions, collapsed]);

  const total = sessions.length;
  // 滚动中短暂显示滚动条（.is-scrolling，base.css），停滚 0.9s 后摘掉
  const scrollHideRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(scrollHideRef.current), []);

  const railNav = [
    { key: 'new', label: '新建对话', icon: '＋', act: () => onNew?.() },
    { key: 'team', label: '团队协作', icon: IconTeam, act: () => onOpenPanel?.('team') },
    { key: 'plugins', label: '插件', icon: IconPlugin, act: () => onOpenPanel?.('plugins') },
    { key: 'multi', label: '多智能体协同', icon: IconBot, act: () => onOpenPanel?.('multi') },
  ] as const;
  return (
    <aside
      id="left"
      className={`${rail ? 'rail' : ''}${rail && railHover ? ' rail-hover' : ''}${drawerOpen ? ' open' : ''}`}
      onMouseEnter={() => { if (rail) setRailHover(true); }}
      onMouseLeave={() => setRailHover(false)}
      onFocus={() => { if (rail) setRailHover(true); }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setRailHover(false);
      }}
    >
      {rail && (
        <div className="rail-bar" aria-label="侧栏图标栏">
          {railNav.map((n) => (
            <button
              key={n.key} className="rail-btn" title={n.label}
              aria-label={n.label} onClick={n.act}
            >{n.icon}
              {n.key === 'team' && teamActive && <span className="rail-dot" />}
            </button>
          ))}
          <div className="rail-spacer" />
          <button
            className="rail-btn" title="设置" aria-label="设置"
            onClick={() => onOpenSettings?.()}
          >{IconGear}</button>
          <button
            className="rail-btn rail-ava" title={`${userName}（悬停展开侧栏）`}
            aria-label="展开侧栏" onClick={toggleRail}
          >{userName.slice(0, 1) || '访'}</button>
          <button
            className="rail-btn" title="展开侧栏" aria-label="展开侧栏"
            onClick={toggleRail}
          >{IconChevronR}</button>
        </div>
      )}
      <div className="left-panel">
      <div
        className="scroll"
        onScroll={(e) => {
          const el = e.currentTarget;
          el.classList.add('is-scrolling');
          window.clearTimeout(scrollHideRef.current);
          scrollHideRef.current = window.setTimeout(
            () => el.classList.remove('is-scrolling'), 900);
        }}
      >
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button className="new-btn" id="newBtn" style={{ flex: 1 }} title="新建对话" aria-label="新建对话" onClick={onNew}>
            ＋ <span>新建对话</span>
          </button>
          <button
            id="collapseBtn" title={rail ? '展开侧栏' : '折叠侧栏'}
            aria-label={rail ? '展开侧栏' : '折叠侧栏'}
            onClick={toggleRail}
          >{rail ? IconChevronR : IconChevronL}</button>
        </div>
        <div style={{ marginTop: 14 }}>
          <div
            className="navrow" data-panel="team" role="button" tabIndex={0}
            aria-label="团队协作" title="团队协作"
            onClick={() => onOpenPanel?.('team')}
            onKeyDown={keyActivate(() => onOpenPanel?.('team'))}
          >
            <span className="ic">{IconTeam}</span>团队协作
            {teamActive && <span className="team-dot on" title="已在团队中" />}
          </div>
          <div
            className="navrow" data-panel="plugins" role="button" tabIndex={0}
            aria-label="插件" title="插件"
            onClick={() => onOpenPanel?.('plugins')}
            onKeyDown={keyActivate(() => onOpenPanel?.('plugins'))}
          >
            <span className="ic">{IconPlugin}</span>插件
          </div>
          <div
            className="navrow" data-panel="multi" role="button" tabIndex={0}
            aria-label="多智能体协同" title="多智能体协同"
            onClick={() => onOpenPanel?.('multi')}
            onKeyDown={keyActivate(() => onOpenPanel?.('multi'))}
          >
            <span className="ic">{IconBot}</span>多智能体协同
          </div>
        </div>
        <div className="sec-title">对话 <span>{total || ''}</span></div>
        {/* Avery 2026-12-23：多选浮条去掉，共享走 Ctrl+G/右键 */}
        <div id="sessList">
          {rows.length === 0 && (
            <div className="empty"><div className="ring-lg" />
              {offline ? <>本地服务未连接<br />对话暂时读不到</>
                : loading ? <>正在读取对话…</>
                : <>暂无对话<br />新建一条开始</>}
            </div>
          )}
          {rows.map(({ s, depth, kids }) => {
            const folded = collapsed.has(s.id);
            return (
              <div
                key={s.id}
                className={`sessrow${depth > 0 ? ' child' : ''}${s.id === activeId ? ' active' : ''}${selected.has(s.id) ? ' multi-sel' : ''}${greySessionIds.includes(s.id) ? ' team-grey' : ''}`}
                style={depth > 1 ? { marginLeft: 18 + (depth - 1) * 14 } : undefined}
                onClick={(e) => {
                  if (e.ctrlKey || e.metaKey || e.shiftKey) {
                    e.preventDefault();
                    if (e.shiftKey && anchorId) {
                      const ids = rows.map((r) => r.s.id);
                      const a = ids.indexOf(anchorId); const b = ids.indexOf(s.id);
                      if (a >= 0 && b >= 0) {
                        const range = ids.slice(Math.min(a, b), Math.max(a, b) + 1);
                        onSelectionChange?.(e.ctrlKey || e.metaKey
                          ? [...new Set([...selectedIds, ...range])] : range);
                      }
                    } else {
                      onSelectionChange?.(selected.has(s.id)
                        ? selectedIds.filter((x) => x !== s.id)
                        : [...selectedIds, s.id]);
                      setAnchorId(s.id);
                    }
                    return;
                  }
                  if (selectedIds.length) onSelectionChange?.([]);
                  if (e.altKey && onAltSelect) onAltSelect(s.id);
                  else onSelect?.(s.id);
                }}
                onContextMenu={(e) => onContextMenu?.(s.id, e)}
                role="button" tabIndex={0}
                title={s.title || '未命名对话'}
                aria-label={`对话 ${s.title || '未命名对话'}`}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    if (selectedIds.length) onSelectionChange?.([]);
                    onSelect?.(s.id);
                  }
                }}
              >
                {kids > 0 && (
                  <button
                    className="fold-btn" aria-label={folded ? '展开子对话' : '折叠子对话'}
                    title={folded ? '展开子对话' : '折叠子对话'}
                    onClick={(e) => { e.stopPropagation(); toggleFold(s.id); }}
                  >{folded ? IconChevronR : IconChevronD}</button>
                )}
                <b style={kids > 0 ? { paddingLeft: 18 } : undefined}>
                  {s.parent && depth === 0 ? `子对话 · ${s.title || '未命名对话'}`
                    : s.title || '未命名对话'}
                  {generatingId === s.id && <span className="fold-count" title="正在生成回复">生成中…</span>}
                  {folded && <span className="fold-count">{kids} 个子对话</span>}
                  {shareBadgeOf?.(s.id) && (
                    <span className="share-badge" title={shareBadgeOf(s.id)?.title}>
                      {IconShare} {shareBadgeOf(s.id)?.label}
                    </span>
                  )}
                </b>
                {/* 列表接口不带内容：加载过的显示真计数，没加载的显示更新时间，不编数字 */}
                <small style={kids > 0 ? { paddingLeft: 18 } : undefined}>{s.loaded
                  ? `${s.messages.length} 条消息 · ${s.nodes.length} 个记忆点`
                  : fmtDay(s.updated)}</small>
                {s.pinned && <span className="pin" title="已置顶">{IconStar}</span>}
              </div>
            );
          })}
        </div>
      </div>
      <div className="userbar" style={{ position: 'relative' }}>
        <div
          ref={avaTriggerRef}
          style={{ display: 'flex', alignItems: 'center', gap: 10, flex: 1, minWidth: 0 }}
          role="button" tabIndex={0} aria-haspopup="menu" aria-expanded={avaMenu}
          aria-label="账号菜单"
          onClick={() => setAvaMenu((v) => !v)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
              e.preventDefault();
              if (avaMenu && e.key !== 'ArrowDown') {
                setAvaMenu(false);
              } else if (avaMenu) {
                avaMenuRef.current?.querySelector<HTMLElement>('button')?.focus();
              } else {
                avaFocusFirstRef.current = true;
                setAvaMenu(true);
              }
            }
          }}
        >
          <div className="avatar">{userName.slice(0, 1) || '访'}</div>
          <div className="who"><b>{userName}</b><span>{userSub}</span></div>
        </div>
        <button
          className="ub-btn" title="设置" aria-label="设置"
          onClick={(e) => { e.stopPropagation(); setAvaMenu(false); onOpenSettings?.(); }}
        >{IconGear}</button>
        {avaMenu && (
          <>
            <div
              style={{ position: 'fixed', inset: 0, zIndex: 249 }}
              onClick={() => setAvaMenu(false)}
              onContextMenu={(e) => { e.preventDefault(); setAvaMenu(false); }}
            />
            <div className="ava-menu" role="menu" ref={avaMenuRef}
              style={{ left: 12, bottom: 76 }}>
              <div className="head">
                <b>{accountEmail ?? '未登录'}</b>
                <div>{accountEmail ? '本机账号 · 数据在本机' : '本地模式 · 数据只存在本机'}</div>
              </div>
              {!accountEmail && (
                <button onClick={() => { setAvaMenu(false); onAvatarAction?.('login'); }}>
                  登录忆链
                </button>
              )}
              <button onClick={() => { setAvaMenu(false); onAvatarAction?.('settings'); }}>
                设置
              </button>
              <button onClick={() => { setAvaMenu(false); onAvatarAction?.('feedback'); }}>
                意见反馈
              </button>
              {accountEmail && (
                <button onClick={() => { setAvaMenu(false); onAvatarAction?.('logout'); }}>
                  退出登录
                </button>
              )}
            </div>
          </>
        )}
      </div>
      </div>
    </aside>
  );
}
