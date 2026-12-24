// 左栏（0.3.66 仿 Muse 双层栏，Avery 截图）：最左常驻 64px 图标栏，
// 顶部对话气泡图标单击开关旁边的对话列表面板（全高、推开中间对话，
// 不再悬停浮层遮盖）；面板顶部是「新建对话」按钮（不放搜索框），
// 下面就是全部对话。团队/插件/多智能体/设置/头像都在图标栏。
// 父子对话像文件夹折叠（状态存 localStorage）。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Session } from '../lib/types';
import { useEscape } from '../lib/ui';
import {
  IconBot, IconChatBubble, IconChevronD, IconChevronR, IconGear, IconPlugin,
  IconShare, IconStar, IconTeam, IconUser,
} from './icons';

export interface SidebarProps {
  sessions: Session[];
  activeId: string | null;
  /** 首次加载中 / 本地服务未连接：空状态文案如实区分，不冒充「暂无对话」 */
  loading?: boolean;
  offline?: boolean;
  teamActive?: boolean;
  /** 当前界面（团队/插件/多智能体）：图标栏选中态 + 对话面板自动收起 */
  activePanel?: 'team' | 'plugins' | 'multi' | null;
  settingsOpen?: boolean;
  /** 点对话气泡回到对话界面 */
  onShowChat?: () => void;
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
  teamActive = false, activePanel = null, settingsOpen = false, onShowChat,
  greySessionIds = [], onNew, onSelect, onOpenPanel, onOpenSettings, onContextMenu, onAltSelect,
  selectedIds = [], onSelectionChange, onShareSelected, shareBadgeOf,
  drawerOpen = false, generatingId = null, accountEmail = null, onAvatarAction,
}: SidebarProps) {
  // 对话列表面板：每次打开软件左侧默认折叠（只有图标栏），
  // 只有单击图标栏顶部对话气泡才展开成对话列表，再点收起；
  // 鼠标移动/悬停绝不展开，展开态不跨启动保留。
  const [panelOpen, setPanelOpen] = useState(false);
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

  // 网格左列宽 = 图标栏 64 + 面板宽（面板关时只有图标栏）；
  // 面板宽存 memchain-lw（拖宽把手改它），html 标记供拖宽把手
  // 在面板关闭时隐藏。面板全高推开中间对话，不浮层遮盖。
  const applyPanel = (next: boolean, animate = true) => {
    // 切换过渡：只在点 deco 开关面板的 320ms 内给网格列宽加 transition，
    // 拖拽调宽不走这里、不被动画拖尾；首次挂载 animate=false 不闪
    if (animate) {
      const root = document.documentElement;
      root.classList.add('rail-anim');
      window.setTimeout(() => root.classList.remove('rail-anim'), 340);
    }
    setPanelOpen(next);
    try {
      localStorage.removeItem('memchain-panel-v2');
      localStorage.setItem('memchain-rail', next ? '0' : '1');
    } catch { /* 存不了只影响下次打开 */ }
    const pw = Math.max(200, Math.min(440,
      parseInt(localStorage.getItem('memchain-lw') ?? '') || 272));
    document.documentElement.style.setProperty(
      '--lw', next ? `${64 + pw}px` : '64px');
    document.documentElement.dataset.rail = next ? '' : '1';
  };
  const togglePanel = () => applyPanel(!panelOpen);
  // 头像：未登录点击直接去登录，已登录点击开菜单退出（Avery 0.3.85）
  const onAvatarClick = () => {
    if (!accountEmail) { setAvaMenu(false); onAvatarAction?.('login'); }
    else setAvaMenu((v) => !v);
  };
  const avatarFace = accountEmail
    ? accountEmail.slice(0, 1).toUpperCase() : IconUser;
  // 界面换了（插件/团队/多智能体/设置），对话列表面板消失，不占着
  useEffect(() => {
    if ((activePanel || settingsOpen) && panelOpen) applyPanel(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activePanel, settingsOpen]);
  // 首次挂载把持久化面板态同步到网格列宽（刷新后不先宽后窄闪一下）
  useEffect(() => { applyPanel(panelOpen, false); }, []); // eslint-disable-line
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
    { key: 'team', label: '团队协作', icon: IconTeam, act: () => onOpenPanel?.('team') },
    { key: 'plugins', label: '插件', icon: IconPlugin, act: () => onOpenPanel?.('plugins') },
    { key: 'multi', label: '多智能体协同', icon: IconBot, act: () => onOpenPanel?.('multi') },
  ] as const;
  const chatActive = !activePanel && !settingsOpen;
  const showPanel = panelOpen || drawerOpen;
  // deco 折叠按钮（Avery）：明确的展开/收起对话列表，不用猜气泡；
  // 在团队/插件/设置界面时先回对话界面再展开
  const onToggleFold = () => {
    if (!showPanel && (activePanel || settingsOpen)) {
      onShowChat?.();
      applyPanel(true);
    } else togglePanel();
  };
  return (
    <aside
      id="left"
      className={`${showPanel ? 'panel-open' : 'panel-closed'}${drawerOpen ? ' open' : ''}`}
    >
      <div className="rail-bar" aria-label="侧栏图标栏">
        <button
          className={`rail-btn rail-chat${chatActive ? ' active' : ''}`}
          title={showPanel ? '收起对话列表' : '对话列表'}
          aria-label="对话列表" aria-expanded={showPanel}
          aria-pressed={chatActive}
          onClick={() => {
            if (activePanel || settingsOpen) {
              onShowChat?.();
              applyPanel(true);
            } else togglePanel();
          }}
        >{IconChatBubble}<span className="rail-label">对话</span></button>
        {railNav.map((n) => (
          <button
            key={n.key}
            className={`rail-btn${activePanel === n.key ? ' active' : ''}`}
            title={n.label} aria-label={n.label}
            aria-pressed={activePanel === n.key}
            onClick={() => { applyPanel(false); n.act(); }}
          >{n.icon}<span className="rail-label">{n.key==='team'?'团队':n.key==='plugins'?'插件':'协同'}</span>
            {n.key === 'team' && teamActive && <span className="rail-dot" />}
          </button>
        ))}
        <button
          className={`rail-btn rail-fold${showPanel ? ' open' : ''}`}
          title={showPanel ? '折叠对话列表' : '展开对话列表'}
          aria-label={showPanel ? '折叠对话列表' : '展开对话列表'}
          aria-expanded={showPanel}
          onClick={onToggleFold}
        >{IconChevronR}<span className="rail-label">折叠</span></button>
        <div className="rail-spacer" />
        <span className="rail-divider" aria-hidden="true" />
        <button
          className={`rail-btn${settingsOpen ? ' active' : ''}`}
          title="设置" aria-label="设置" aria-pressed={settingsOpen}
          onClick={() => { applyPanel(false); onOpenSettings?.(); }}
        >{IconGear}<span className="rail-label">设置</span></button>
        <button
          className="rail-btn rail-ava"
          title={accountEmail ? `${accountEmail}（点击退出登录）` : '点击登录'}
          aria-label={accountEmail ? '账号菜单' : '登录'}
          onClick={onAvatarClick}
        ><span className="rail-ava-face">{avatarFace}</span><span className="rail-label">账号</span></button>
      </div>
      {showPanel && (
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
        {/* 面板顶部：新建对话（Avery：搜索去掉改新建对话，对话放这边） */}
        <button className="new-btn" id="newBtn" title="新建对话" aria-label="新建对话" onClick={onNew}>
          ＋ <span>新建对话</span>
        </button>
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
          aria-label={accountEmail ? '账号菜单' : '登录'}
          onClick={onAvatarClick}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
              e.preventDefault();
              if (!accountEmail) { onAvatarClick(); return; }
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
          <div className="avatar" title={accountEmail ? `${accountEmail}（点击退出登录）` : '点击登录'}>{avatarFace}</div>
        </div>
        <button
          className="ub-btn" title="设置" aria-label="设置"
          onClick={(e) => { e.stopPropagation(); setAvaMenu(false); onOpenSettings?.(); }}
        >{IconGear}</button>
      </div>
      </div>
      )}
      {avaMenu && (
        <>
          <div
            style={{ position: 'fixed', inset: 0, zIndex: 249 }}
            onClick={() => setAvaMenu(false)}
            onContextMenu={(e) => { e.preventDefault(); setAvaMenu(false); }}
          />
          <div className="ava-menu" role="menu" ref={avaMenuRef}
            style={{ left: 76, bottom: 76 }}>
            <div className="head"><b>{accountEmail}</b></div>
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
    </aside>
  );
}
