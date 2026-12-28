// 左栏（0.3.66 仿 Muse 双层栏，Avery 截图）：最左常驻 64px 图标栏，
// 顶部对话气泡图标单击开关旁边的对话列表面板（全高、推开中间对话，
// 不再悬停浮层遮盖）；面板顶部是「新建对话」按钮（不放搜索框），
// 下面就是全部对话。团队/插件/多智能体/设置/头像都在图标栏。
// 父子对话像文件夹折叠（状态存 localStorage）。
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import * as api from '../lib/api';
import {
  TEAM_ASSIGN_EVENT, TEAM_SIDEBAR_EVENT, TEAM_SIDEBAR_KEY,
  type Session, type TeamPresenceMember, type TeamSidebarState,
} from '../lib/types';
import { useEscape } from '../lib/ui';
import { isOnlineAt } from '../lib/teamCollab';
import {
  checkMove, depthOf, normParent, siblingGroup, sortSiblings,
  type MovePosition,
} from '../lib/sessionTree';
import { useAppStore } from '../store/useAppStore';
import { RUN_MARK_LABEL, type SessionRunMark } from '../lib/runState';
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
  /** 团队在场快照（不传则读 TeamPanel 发布的 localStorage/事件广播） */
  teamSidebar?: TeamSidebarState | null;
  /** 右键「分配给队员」回调（不传则 Sidebar 直接走 team task 事件流） */
  onAssignToMember?: (sessionId: string, memberId: string) =>
    Promise<void> | void;
  onNew?: () => void;
  onSelect?: (id: string) => void;
  /** 拖拽调层级落库（不传则走 store.moveSession，同级规则校验） */
  onMoveSession?: (
    id: string, targetId: string | null, position: MovePosition,
  ) => Promise<boolean> | boolean;
  onOpenPanel?: (panel: 'team' | 'plugins' | 'multi') => void;
  onOpenSettings?: () => void;
  onContextMenu?: (id: string, e: React.MouseEvent) => void;
  /** Alt 单击会话行：选中并打开链式控制台（单文件同口径） */
  onAltSelect?: (id: string) => void;
  /** 多选（Ctrl 不连续 / Shift 连续，单文件 v39）；选择态由上层持有供 Ctrl+G/批量菜单用 */
  selectedIds?: string[];
  onSelectionChange?: (ids: string[]) => void;
  /** 会话共享状态徽标（整棵树共享/普通共享组），无则 undefined */
  shareBadgeOf?: (id: string) =>
    { label: string; title: string } | undefined;
  /** 头像只管登录/退出，不打开设置 */
  /** 小屏抽屉打开态（≤720px 由 App 顶栏按钮/遮罩控制） */
  drawerOpen?: boolean;
  generatingId?: string | null;
  /** 全部运行中对话 id（每行动态运行标识，0.7.1） */
  generatingIds?: string[];
  /** 每对话上一轮结果：已完成/已停止/等你回答 */
  runMarks?: Record<string, SessionRunMark>;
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

const loadTeamSidebar = (): TeamSidebarState | null => {
  try {
    const v = JSON.parse(
      localStorage.getItem(TEAM_SIDEBAR_KEY) || 'null') as TeamSidebarState | null;
    return v && Array.isArray(v.members) && v.taskSessions ? v : null;
  } catch { return null; }
};
/** 在线判定唯一真源 teamCollab.isOnlineAt（含时钟超前钳制） */
const presenceOnline = isOnlineAt;

interface Row { s: Session; depth: number; kids: number }

export default function Sidebar({
  sessions, activeId, loading = false, offline = false,
  teamActive = false, activePanel = null, settingsOpen = false, onShowChat,
  greySessionIds = [], teamSidebar, onAssignToMember,
  onNew, onSelect, onMoveSession, onOpenPanel, onOpenSettings,
  onContextMenu, onAltSelect,
  selectedIds = [], onSelectionChange, shareBadgeOf,
  drawerOpen = false, generatingId = null, generatingIds, runMarks = {},
  accountEmail = null, onAvatarAction,
}: SidebarProps) {
  // 对话列表面板：每次打开软件左侧默认折叠（只有图标栏），
  // 只有单击图标栏顶部对话气泡才展开成对话列表，再点收起；
  // 鼠标移动/悬停绝不展开，展开态不跨启动保留。
  const [panelOpen, setPanelOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsed);
  const [avaMenu, setAvaMenu] = useState(false);
  const [anchorId, setAnchorId] = useState<string | null>(null);
  // 团队在场：TeamPanel 归约事件流后发布快照，左栏只读渲染
  // 头像/在线点；快照心跳过期（队友离线/软件关了）自然变灰。
  const [teamSideLocal, setTeamSideLocal] = useState<TeamSidebarState | null>(
    loadTeamSidebar);
  // 只订阅 code|role：team 对象每次 pull 都换新引用，
  // 全订阅会让左栏随心跳事件反复重渲染
  const storeTeamKey = useAppStore((st) => st.team
    ? `${st.team.code}|${st.team.role}` : '');
  const storeTeamCode = storeTeamKey.split('|')[0] || '';
  const teamSideRaw = teamSidebar !== undefined ? teamSidebar : teamSideLocal;
  // 在场快照只认当前房间 code：旧房快照（localStorage 残留/
  // 换房后 TeamPanel 还没发布新快照）不得把旧房头像、解散
  // 变灰、分配名单串到新房；没进房时一律不显示在场。
  const teamSide = teamSideRaw && storeTeamCode
    && teamSideRaw.code === storeTeamCode ? teamSideRaw : null;
  const [nowTick, setNowTick] = useState(Date.now());
  const [assignMenu, setAssignMenu] = useState<
    { sessionId: string; x: number; y: number } | null>(null);
  const [assignBusyId, setAssignBusyId] = useState<string | null>(null);
  const assignBusyRef = useRef(false);
  // 对话拖拽调层级：PS 图层面板式（Avery 2026-12-25「类似于
  // ps 那样」，不要底部大投放区）。指针拖动浮起一行跟随光标，
  // 行间插入线（带缩进=落入层级）指示落点；向右拖到同级行上
  // 成它的子对话，向左拖升一级；同级规则见 lib/sessionTree，
  // 放下时 store 再校验并 toast 原因，不假改本地顺序。Esc 取消。
  interface SessDrag {
    id: string; title: string; active: boolean;
    startX: number; startY: number; x: number; y: number; w: number;
    mode: 'line' | 'child' | 'promote';
    hoverId: string | null; lineY: number; lineDepth: number;
    targetId: string | null; position: MovePosition;
    ok: boolean; noop: boolean; label: string; reason: string;
  }
  const [drag, setDrag] = useState<SessDrag | null>(null);
  const dragRef = useRef<SessDrag | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const suppressClickRef = useRef(false);
  const rowsRef = useRef<Row[]>([]);
  const sessionsRef = useRef<Session[]>(sessions);
  sessionsRef.current = sessions;
  const doMove = (id: string, targetId: string | null,
    position: MovePosition) => {
    if (onMoveSession) void onMoveSession(id, targetId, position);
    else void useAppStore.getState().moveSession(id, targetId, position);
  };
  const indentOf = (depth: number) =>
    depth <= 0 ? 2 : 18 + (depth - 1) * 14;
  // 插入点+模式 → 落点（target/position）与插入线层级/文案
  const resolveDrop = (
    dragId: string, insert: number, hoverId: string | null,
    mode: SessDrag['mode'],
  ): Pick<SessDrag, 'targetId' | 'position' | 'ok' | 'noop'
    | 'label' | 'reason' | 'lineDepth'> => {
    const all = sessionsRef.current;
    const list = rowsRef.current;
    const dragDepth = depthOf(all, dragId);
    const bad = (reason: string, lineDepth = dragDepth) => ({
      targetId: null, position: 'before' as MovePosition,
      ok: false, noop: false, label: '', reason, lineDepth,
    });
    if (mode === 'promote') {
      const chk = checkMove(all, dragId, null, 'up');
      if (!chk.ok) return bad(chk.reason);
      return {
        targetId: null, position: 'up', ok: true, noop: false,
        label: dragDepth === 1 ? '升为顶层' : '升一级',
        reason: '', lineDepth: Math.max(0, dragDepth - 1),
      };
    }
    if (mode === 'child') {
      const hover = list.find((r) => r.s.id === hoverId);
      if (!hover || hover.s.id === dragId) {
        return bad('右拖到同级对话上，成为它的子对话', dragDepth + 1);
      }
      const chk = checkMove(all, dragId, hover.s.id, 'child');
      if (!chk.ok) return bad(chk.reason, dragDepth + 1);
      return {
        targetId: hover.s.id, position: 'child', ok: true,
        noop: false, label: '成为子对话', reason: '',
        lineDepth: dragDepth + 1,
      };
    }
    const prev = insert > 0 ? list[insert - 1] : undefined;
    const next = insert < list.length ? list[insert] : undefined;
    if (prev?.s.id === dragId || next?.s.id === dragId) {
      return {
        targetId: null, position: 'before', ok: true, noop: true,
        label: '', reason: '', lineDepth: dragDepth,
      };
    }
    const cand = next && next.depth === dragDepth
      ? { id: next.s.id, position: 'before' as MovePosition }
      : prev && prev.depth === dragDepth
        ? { id: prev.s.id, position: 'after' as MovePosition }
        : null;
    if (!cand) {
      return bad('只能在同一级别之间拖动；右拖成子对话，左拖升一级',
        next?.depth ?? prev?.depth ?? dragDepth);
    }
    const chk = checkMove(all, dragId, cand.id, cand.position);
    if (!chk.ok) return bad(chk.reason);
    return {
      targetId: cand.id, position: cand.position, ok: true,
      noop: false, label: '', reason: '', lineDepth: dragDepth,
    };
  };
  const startDrag = (e: React.PointerEvent, s: Session) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey
      || e.altKey) return;
    if ((e.target as HTMLElement).closest('button')) return;
    const rowEl = e.currentTarget as HTMLElement;
    const init: SessDrag = {
      id: s.id, title: s.title || '未命名对话', active: false,
      startX: e.clientX, startY: e.clientY,
      x: e.clientX, y: e.clientY, w: rowEl.offsetWidth,
      mode: 'line', hoverId: s.id, lineY: 0,
      lineDepth: depthOf(sessionsRef.current, s.id),
      targetId: null, position: 'before', ok: true, noop: true,
      label: '', reason: '',
    };
    dragRef.current = init;
    let cancelled = false;
    const onMove = (ev: PointerEvent) => {
      const cur = dragRef.current;
      if (!cur || cancelled) return;
      const dx = ev.clientX - cur.startX;
      const dy = ev.clientY - cur.startY;
      if (!cur.active && Math.hypot(dx, dy) < 5) return;
      // 贴近滚动区上下沿自动滚动（PS 图层面板同款）
      const sc = scrollRef.current;
      if (sc) {
        const r = sc.getBoundingClientRect();
        if (ev.clientY < r.top + 36) sc.scrollTop -= 10;
        else if (ev.clientY > r.bottom - 36) sc.scrollTop += 10;
      }
      const list = listRef.current;
      const rowEls = list
        ? [...list.querySelectorAll<HTMLElement>('[data-sess-id]')]
        : [];
      let insert = rowEls.length;
      let hoverId: string | null = null;
      let lineY = 0;
      rowEls.forEach((el, i) => {
        const r = el.getBoundingClientRect();
        if (ev.clientY >= r.top && ev.clientY <= r.bottom) {
          hoverId = el.dataset.sessId ?? null;
        }
        if (insert === rowEls.length
          && ev.clientY < r.top + r.height / 2) {
          insert = i;
          lineY = el.offsetTop - 2;
        }
      });
      if (insert === rowEls.length && rowEls.length) {
        const last = rowEls[rowEls.length - 1];
        lineY = last.offsetTop + last.offsetHeight + 1;
      }
      const mode: SessDrag['mode'] = dx > 30 ? 'child'
        : dx < -30 ? 'promote' : 'line';
      const next: SessDrag = {
        ...cur, active: true, x: ev.clientX, y: ev.clientY,
        mode, hoverId, lineY,
        ...resolveDrop(cur.id, insert, hoverId, mode),
      };
      dragRef.current = next;
      setDrag(next);
    };
    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('keydown', onKey, true);
      const cur = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (!cur?.active) return;
      suppressClickRef.current = true;
      window.setTimeout(() => { suppressClickRef.current = false; }, 0);
      if (!commit) return;
      if (!cur.ok) {
        if (cur.reason) {
          useAppStore.getState().showNotice(cur.reason);
        }
        return;
      }
      if (!cur.noop) doMove(cur.id, cur.targetId, cur.position);
    };
    const onUp = () => finish(!cancelled);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') { cancelled = true; finish(false); }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('keydown', onKey, true);
  };
  useEffect(() => {
    const onSide = (e: Event) => {
      const d = (e as CustomEvent<TeamSidebarState | null>).detail;
      // null = 已退出房间，清左栏团队头像/分配菜单数据源
      if (d === null) { setTeamSideLocal(null); setAssignMenu(null); }
      else if (d && Array.isArray(d.members)) setTeamSideLocal(d);
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === TEAM_SIDEBAR_KEY) setTeamSideLocal(loadTeamSidebar());
    };
    window.addEventListener(TEAM_SIDEBAR_EVENT, onSide);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(TEAM_SIDEBAR_EVENT, onSide);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  const hasTeamPresence = !!teamSide
    && (teamSide.members.length > 0
      || Object.keys(teamSide.taskSessions).length > 0);
  useEffect(() => {
    if (!hasTeamPresence) return;
    const iv = setInterval(() => setNowTick(Date.now()), 5_000);
    return () => clearInterval(iv);
  }, [hasTeamPresence]);
  // 分配子菜单：点菜单外/Esc/窗口变化即关（App 右键菜单同关）
  useEscape(() => setAssignMenu(null), { enabled: !!assignMenu, capture: true });
  useEffect(() => {
    if (!assignMenu) return;
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest('.team-assign-menu')) {
        setAssignMenu(null);
      }
    };
    const onResize = () => setAssignMenu(null);
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [assignMenu]);
  const avaTriggerRef = useRef<HTMLButtonElement>(null);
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
    const walk = (rawList: Session[], depth: number) => {
      // 同级组内按拖拽排序号展示（置顶→sortOrder→最近更新）
      for (const s of sortSiblings(rawList)) {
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

  rowsRef.current = rows;
  const total = sessions.length;
  // 滚动中短暂显示滚动条（.is-scrolling，base.css），停滚 0.9s 后摘掉
  const scrollHideRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(scrollHideRef.current), []);

  // ---- 团队任务对话在场 + 右键分配（队长） ----
  const memberOnline = (m: TeamPresenceMember) =>
    m.id === teamSide?.myId || presenceOnline(m.lastSeen, nowTick);
  /** 可分配的队员：快照优先；快照还没发布（重启后没开团队页）
   * 时退到 store 房间成员 id，名字/在线等 TeamPanel 发布后补齐。 */
  const assignableMembers = (): TeamPresenceMember[] => {
    // 当前房名单为准（0.4.12）：store members 是拉取的
    // 权威名单，快照只补同房间成员的名字/在线；旧版并集
    // 会让被踢/已退出/旧房间成员留在可分配列表里。
    const team = useAppStore.getState().team;
    if (!team) return [];
    const snap = teamSide && teamSide.code === team.code
      ? teamSide.members : [];
    const byId = new Map(snap.map((m) => [m.id, m]));
    return (team.members ?? [])
      .filter((id) => id !== 'captain' && id !== teamSide?.myId)
      .map((id) => byId.get(id) ?? { id, name: id, lastSeen: 0 });
  };
  /** 发布快照后复检用的最新在场快照（0.4.17）：TeamPanel
   * 每轮归约都写 localStorage，闭包 teamSide 是点击时
   * 旧值；发布耗时期间任务完成/队员上线/退出要以最新
   * 为准。prop 传入时以 prop 为准（测试/上层托管）。 */
  const freshTeamSide = (): TeamSidebarState | null => {
    const team = useAppStore.getState().team;
    if (!team) return null;
    const raw = teamSidebar !== undefined ? teamSidebar : loadTeamSidebar();
    return raw && raw.code === team.code ? raw : null;
  };
  // 队长身份只认 store 当前房间：旧房快照 role=captain
  // 不能让已是队员的本机还弹分配菜单（点了才失败）
  const isCaptain = () =>
    useAppStore.getState().team?.role === 'captain';
  const openAssignMenu = (sessionId: string, e: React.MouseEvent) => {
    if (!isCaptain()) { setAssignMenu(null); return; }
    if (selectedIds.length >= 2 && selectedIds.includes(sessionId)) {
      setAssignMenu(null); return; // 多选走批量菜单，不叠分配子菜单
    }
    const members = assignableMembers();
    // 与 App 右键菜单同口径钳位，子菜单贴在其右侧（放不下贴左侧）
    const menuX = Math.max(8, Math.min(e.clientX, innerWidth - 284));
    const width = 216;
    const x = menuX + 276 + width <= innerWidth - 8
      ? menuX + 276 : Math.max(8, menuX - width - 4);
    const estH = 64 + Math.max(1, members.length) * 44;
    const y = Math.max(8, Math.min(e.clientY, Math.max(8, innerHeight - Math.min(estH, innerHeight - 16) - 8)));
    setAssignMenu({ sessionId, x, y });
  };
  const closeAppCtxMenu = () => {
    // App 右键菜单的遮罩是 .ctxmenu 的前一兄弟节点，点它即关；
    // 找不到时退到 Esc（App 的 useEscape 同样关菜单）。
    const overlay = document.querySelector('.ctxmenu.show')
      ?.previousElementSibling as HTMLElement | null;
    if (overlay) overlay.click();
    else document.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  };
  /** 分配/接管前请常驻 TeamPanel 强制发布含该对话的
   * 快照（发布逻辑单份在 TeamPanel）：成功才放行分配
   * 事件，队员 ensureTaskSession 按 childSessionId 从
   * 快照导入内容；失败/超时中止，不只交接标题。 */
  const requestTeamPublish = (
    sessionIds: string[],
    cascade?: { taskId: string; to: string },
  ) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('团队页发布镜像超时，打开团队页后重试分配')),
        20_000);
      window.dispatchEvent(new CustomEvent(TEAM_ASSIGN_EVENT, {
        detail: {
          publishSessionIds: sessionIds.filter(Boolean),
          // 改派/接管连带未完成子任务（0.4.19）：发布
          // 阶段 TeamPanel 先备子任务交接快照+清单
          cascadeTaskId: cascade?.taskId,
          cascadeTo: cascade?.to,
          onPublishDone: (err?: string) => {
            clearTimeout(timer);
            if (err) reject(new Error(`镜像没发出去：${err}`));
            else resolve();
          },
        },
      }));
    });
  /** 父事件 push 后触发 TeamPanel 推连带子任务事件 */
  const requestTeamCascade = (
    taskId: string, to: string, mode: 'reassign' | 'takeover',
  ) => new Promise<{ n: number; warnings: string[] }>(
    (resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('子任务连带同步超时，打开团队页确认')),
        20_000);
      window.dispatchEvent(new CustomEvent(TEAM_ASSIGN_EVENT, {
        detail: {
          cascadePush: { taskId, to, mode },
          onCascadeDone: (err?: string, n?: number,
            warnings?: string[]) => {
            clearTimeout(timer);
            if (err) reject(new Error(err));
            else resolve({ n: n ?? 0, warnings: warnings ?? [] });
          },
        },
      }));
    });
  /** 分配走现有 team assign 事件流（同 TeamPanel.assignTaskImpl 的
   * task 事件 payload）：已有对话直接作 childSessionId 指派，
   * 不另建孤儿对话；绑定落 localStorage 并广播 TeamPanel 同步。 */
  const assignToMember = async (member: TeamPresenceMember) => {
    if (!assignMenu || assignBusyRef.current) return;
    const session = sessions.find((x) => x.id === assignMenu.sessionId);
    const store = useAppStore.getState();
    if (!session) { setAssignMenu(null); return; }
    if (teamSide?.dissolved) {
      store.showNotice('房间已解散，重新开房后再分配');
      return;
    }
    assignBusyRef.current = true;
    setAssignBusyId(member.id);
    let cascadeNote = '';
    try {
      if (onAssignToMember) {
        await onAssignToMember(session.id, member.id);
      } else {
        const team = store.team;
        if (!team || team.role !== 'captain') {
          throw new Error('只有队长能分配，确认已创建房间');
        }
        if (!assignableMembers().some((m) => m.id === member.id)) {
          throw new Error('指派的队员已不在房间，重新选人');
        }
        const parent = session.parent
          ? sessions.find((x) => x.id === session.parent) : undefined;
        // 已分配过的对话再次右键选人 = 改派同一任务，不新建
        // 第二条任务（状态保留，旧队员不再能改状态）
        // 跨房间绑定校验（0.4.12）：快照 taskId 只认
        // 当前房间，旧房任务不改派、按新建任务分派
        const existingTaskId = teamSide?.code === team.code
          ? teamSide?.taskSessions[session.id]?.taskId : undefined;
        if (existingTaskId && teamSide?.taskSessions[session.id]?.status === 'done') {
          store.showNotice('任务已完成，不能改派'); return;
        }
        // taskId 与对话确定性绑定（同 TeamPanel）：响应丢失
        // 重点/面板与右键各分一次都落同一任务，core 幂等去重
        const taskId = existingTaskId || `task-${session.id}`;
        await requestTeamPublish([session.id, parent?.id ?? ''],
          { taskId, to: member.id });
        // 发布后复检（0.4.17）：期间任务完成/目标退出/
        // 房间解散/换房时中止，不发归约忽略的改派还
        // 乐观更新头像假报成功
        {
          const teamNow = useAppStore.getState().team;
          if (!teamNow || teamNow.role !== 'captain'
            || teamNow.code !== team.code) {
            throw new Error('已切换房间，分配中止');
          }
          const fresh = freshTeamSide();
          if (fresh?.dissolved) throw new Error('房间已解散，分配中止');
          if (existingTaskId
            && fresh?.taskSessions[session.id]?.status === 'done') {
            throw new Error('任务刚已完成，不能改派');
          }
          if (!assignableMembers().some((m) => m.id === member.id)) {
            throw new Error('指派的队员已不在房间，分配中止，重新选人');
          }
        }
        const pushed = await api.teamPushDetailed(existingTaskId ? {
          code: team.code, type: 'reassign', memberId: 'captain',
          payload: { taskId, assignee: member.id, at: Date.now() },
        } : {
          code: team.code, type: 'task', memberId: 'captain',
          clientEventId: taskId,
          payload: {
            taskId, title: session.title || '未命名对话',
            assignee: member.id,
            parentSessionId: parent?.id ?? session.id,
            parentSessionTitle: parent?.title ?? session.title ?? '',
            childSessionId: session.id, at: Date.now(),
          },
        });
        if (pushed.deduped && !existingTaskId) {
          // 撞幂等键假成功（0.4.19）：房间里已有同任务，
          // 复检当前 assignee，不同就改发 reassign，
          // 查不到就不乐观更新头像假报已分配
          const cur = freshTeamSide()?.taskSessions[session.id];
          if (!cur || cur.taskId !== taskId) {
            throw new Error(
              '分配撞了幂等键且查不到原任务，没分配成功，刷新后再试');
          }
          if (cur.status === 'done') {
            throw new Error('这个对话的任务已完成，不能再分配');
          }
          if (cur.assigneeId !== member.id) {
            await api.teamPush({
              code: team.code, type: 'reassign', memberId: 'captain',
              payload: { taskId, assignee: member.id, at: Date.now() },
            });
          }
        }
        // 父事件已落地，连带失败只警告不报分配失败
        try {
          const cascade = await requestTeamCascade(
            taskId, member.id, 'reassign');
          if (cascade.n) {
            cascadeNote = `，连带 ${cascade.n} 个未完成子任务一起改派`;
          }
        } catch {
          cascadeNote = '；子任务连带没同步，打开团队页在任务列表确认';
        }
        try {
          const raw = JSON.parse(
            localStorage.getItem('memchain-team-task-sessions') || '{}');
          localStorage.setItem('memchain-team-task-sessions',
            JSON.stringify({ ...raw, [taskId]: session.id }));
        } catch { /* 广播仍让 TeamPanel 本次会话内绑定 */ }
        window.dispatchEvent(new CustomEvent(TEAM_ASSIGN_EVENT, {
          detail: { taskId, sessionId: session.id, assignee: member.id },
        }));
        // 乐观更新左栏头像，TeamPanel 下一轮快照会以事件流为准覆盖
        setTeamSideLocal((prev) => {
          if (!prev || prev.code !== team.code) return prev;
          const next: TeamSidebarState = {
            ...prev,
            taskSessions: {
              ...prev.taskSessions,
              [session.id]: {
                taskId, assigneeId: member.id,
                assigneeName: member.name,
                assigneeLastSeen: member.lastSeen,
              },
            },
            updatedAt: Date.now(),
          };
          try {
            localStorage.setItem(TEAM_SIDEBAR_KEY, JSON.stringify(next));
          } catch { /* 存不下只影响跨刷新头像 */ }
          return next;
        });
      }
      store.showNotice((teamSide?.taskSessions[session.id]
        ? `已改派给 ${member.name}，状态保留`
        : `已分配给 ${member.name}，对方实时可见`) + cascadeNote);
      setAssignMenu(null);
      closeAppCtxMenu();
    } catch (err) {
      store.showNotice(
        `分配失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      assignBusyRef.current = false;
      setAssignBusyId(null);
    }
  };

  /** 队长接管队员的会话：离线直接接管；在线发接管请求，
   * 对方弹窗同意后团队页自动执行真接管（同团队页任务卡）。 */
  const takeoverSession = async () => {
    if (!assignMenu || assignBusyRef.current) return;
    const presence = teamSide?.code === useAppStore.getState().team?.code
      ? teamSide?.taskSessions[assignMenu.sessionId] : undefined;
    const store = useAppStore.getState();
    if (!presence?.taskId || presence.status === 'done') return;
    const assigneeOnline = !!presence.assigneeId
      && presence.assigneeId !== 'captain'
      && presenceOnline(presence.assigneeLastSeen, Date.now());
    if (teamSide?.dissolved) {
      store.showNotice('房间已解散，重新开房后再接管');
      return;
    }
    assignBusyRef.current = true;
    setAssignBusyId('takeover');
    try {
      const team = store.team;
      if (!team || team.role !== 'captain') {
        throw new Error('只有队长能接管，确认已创建房间');
      }
      if (assigneeOnline) {
        await api.teamPush({
          code: team.code, type: 'takeover-request',
          memberId: 'captain',
          payload: {
            requestId: `tk-${Date.now().toString(36)}-`
              + Math.random().toString(36).slice(2, 8),
            toMemberId: presence.assigneeId,
            taskIds: [presence.taskId],
            taskTitles: [sessions.find(
              (x) => x.id === assignMenu.sessionId)?.title ?? '任务'],
            expiresAt: Date.now() + 10 * 60_000,
          },
        });
        store.showNotice(
          `接管请求已发给 ${presence.assigneeName}，`
          + '他弹窗同意后自动接管，拒绝则不接管');
        setAssignMenu(null);
        closeAppCtxMenu();
        return;
      }
      await requestTeamPublish([assignMenu.sessionId],
        { taskId: presence.taskId, to: 'captain' });
      // 发布后复检（0.4.17）：期间任务完成/指派变化/
      // 任务完成/指派变化/解散换房时中止，不假报接管
      {
        const teamNow = useAppStore.getState().team;
        if (!teamNow || teamNow.role !== 'captain'
          || teamNow.code !== team.code) {
          throw new Error('已切换房间，接管中止');
        }
        const fresh = freshTeamSide();
        if (fresh?.dissolved) throw new Error('房间已解散，接管中止');
        const cur = fresh?.taskSessions[assignMenu.sessionId];
        if (cur?.status === 'done') {
          throw new Error('任务刚已完成，不用接管');
        }
        if (cur && cur.assigneeId !== presence.assigneeId) {
          throw new Error('任务指派刚已变化，接管中止，刷新后再看');
        }
        // 离线直接接管路径（在线已走请求-同意握手）
      }
      await api.teamPush({
        code: team.code, type: 'takeover', memberId: 'captain',
        payload: {
          taskId: presence.taskId,
          fromMemberId: presence.assigneeId,
          title: sessions.find(
            (x) => x.id === assignMenu.sessionId)?.title ?? '',
          online: assigneeOnline, at: Date.now(),
        },
      });
      const cascade = await requestTeamCascade(
        presence.taskId, 'captain', 'takeover')
        .catch(() => ({ n: 0, warnings: [] as string[] }));
      setTeamSideLocal((prev) => {
        if (!prev || prev.code !== team.code) return prev;
        const next: TeamSidebarState = {
          ...prev,
          taskSessions: {
            ...prev.taskSessions,
            [assignMenu.sessionId]: {
              ...presence, assigneeId: 'captain',
              assigneeName: '队长', assigneeLastSeen: Date.now(),
            },
          },
          updatedAt: Date.now(),
        };
        try {
          localStorage.setItem(TEAM_SIDEBAR_KEY, JSON.stringify(next));
        } catch { /* 存不下只影响跨刷新头像 */ }
        return next;
      });
      store.showNotice(
        `已接管 ${presence.assigneeName} 的任务，指派改回队长，对方会收到通知`
        + (cascade.n
          ? `，连带 ${cascade.n} 个未完成子任务一起接管` : ''));
      setAssignMenu(null);
      closeAppCtxMenu();
    } catch (err) {
      store.showNotice(
        `接管失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      assignBusyRef.current = false;
      setAssignBusyId(null);
    }
  };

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
        <div className="rail-spacer" />
        <span className="rail-divider" aria-hidden="true" />
        {/* 折叠按钮固定在设置正上方（Avery），不随导航漂移 */}
        <button
          className={`rail-btn rail-fold${showPanel ? ' open' : ''}`}
          title={showPanel ? '折叠对话列表' : '展开对话列表'}
          aria-label={showPanel ? '折叠对话列表' : '展开对话列表'}
          aria-expanded={showPanel}
          onClick={onToggleFold}
        >{IconChevronR}<span className="rail-label">折叠</span></button>
        <button
          className={`rail-btn${settingsOpen ? ' active' : ''}`}
          title="设置" aria-label="设置" aria-pressed={settingsOpen}
          onClick={() => { applyPanel(false); onOpenSettings?.(); }}
        >{IconGear}<span className="rail-label">设置</span></button>
        <button
          ref={avaTriggerRef}
          className="rail-btn rail-ava"
          title={accountEmail ? `${accountEmail}（点击退出登录）` : '点击登录'}
          aria-label={accountEmail ? '账号菜单' : '登录'}
          onClick={onAvatarClick}
        ><span className="rail-ava-face">{avatarFace}</span><span className="rail-label">账号</span></button>
      </div>
      {showPanel && (
      <div className="left-panel">
      {/* 新建对话固定在面板顶部、不进滚动区（0.4.60 Avery：光效
          超出部分被滚动容器裁掉且偏下）：与下方列表同宽对齐，
          四周留光效呼吸位，吸附白光完整露出 */}
      <div className="new-btn-wrap">
        <button className="new-btn" id="newBtn" title="新建对话" aria-label="新建对话" onClick={onNew}>
          ＋ <span>新建对话</span>
        </button>
      </div>
      <div
        className="scroll"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          el.classList.add('is-scrolling');
          window.clearTimeout(scrollHideRef.current);
          scrollHideRef.current = window.setTimeout(
            () => el.classList.remove('is-scrolling'), 900);
        }}
      >
        <div className="sec-title">对话 <span>{total || ''}</span></div>
        {/* Avery 2026-12-23：多选浮条去掉，共享走 Ctrl+G/右键 */}
        <div id="sessList" className="sess-list" ref={listRef}>
          {rows.length === 0 && (
            <div className="empty"><div className="ring-lg" />
              {offline ? <>本地服务未连接<br />对话暂时读不到</>
                : loading ? <>正在读取对话…</>
                : <>暂无对话<br />新建一条开始</>}
            </div>
          )}
          {rows.map(({ s, depth, kids }) => {
            const folded = collapsed.has(s.id);
            // 团队任务对话：指派队友头像 + 在线绿点/离线灰点；
            // 解散（greySessionIds/快照 dissolved）或指派人离线整行变灰
            const presence = teamSide?.taskSessions[s.id];
            const dissolvedRow = greySessionIds.includes(s.id)
              || (!!presence && !!teamSide?.dissolved);
            const assigneeOnline = !!presence && !!presence.assigneeId
              && (presence.assigneeId === teamSide?.myId
                || presenceOnline(presence.assigneeLastSeen, nowTick));
            const teamGrey = presence?.status !== 'done' && (dissolvedRow
              || (!!presence && !!presence.assigneeId && !assigneeOnline));
            const presenceLabel = presence
              ? (presence.assigneeId
                ? `${presence.assigneeName} · ${dissolvedRow ? '房间已解散'
                  : assigneeOnline ? '在线' : '离线'}`
                : '团队任务 · 未指派')
              : dissolvedRow ? '团队任务 · 房间已解散' : '';
            return (
              <div
                key={s.id}
                className={`sessrow${depth > 0 ? ' child' : ''}${s.id === activeId ? ' active' : ''}${selected.has(s.id) ? ' multi-sel' : ''}${presence || dissolvedRow ? ' team-task' : ''}${teamGrey ? ' team-grey' : ''}${drag?.active && drag.id === s.id ? ' dragging' : ''}${drag?.active && drag.mode === 'child' && drag.hoverId === s.id ? (drag.ok ? ' drop-child' : ' drop-invalid') : ''}`}
                style={depth > 1 ? { marginLeft: 18 + (depth - 1) * 14 } : undefined}
                data-sess-id={s.id}
                onPointerDown={(e) => startDrag(e, s)}
                onClick={(e) => {
                  if (suppressClickRef.current) return;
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
                  else {
                    onSelect?.(s.id);
                    // 选完对话列表自动收回（0.4.60 Avery），
                    // 中间对话区恢复全宽；多选/Alt 不收
                    applyPanel(false);
                  }
                }}
                onContextMenu={(e) => {
                  onContextMenu?.(s.id, e);
                  openAssignMenu(s.id, e);
                }}
                role="button" tabIndex={0}
                title={`${s.title || '未命名对话'}${presenceLabel ? `（${presenceLabel}）` : ''}（拖动排序，右拖成子对话，左拖升一级；Alt+方向键也可移动）`}
                aria-label={`对话 ${s.title || '未命名对话'}${presenceLabel ? `，${presenceLabel}` : ''}`}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  // Alt+方向键调层级（拖拽的键盘等价操作，同级规则）：
                  // ↑/↓ 同级前后移，→ 成上一个同级的子对话，← 升一级
                  if (e.altKey && e.key.startsWith('Arrow')) {
                    e.preventDefault();
                    const sibs = siblingGroup(
                      sessions, normParent(sessions, s));
                    const idx = sibs.findIndex((x) => x.id === s.id);
                    const prev = idx > 0 ? sibs[idx - 1] : undefined;
                    const next = idx >= 0 && idx < sibs.length - 1
                      ? sibs[idx + 1] : undefined;
                    if (e.key === 'ArrowUp' && prev) {
                      doMove(s.id, prev.id, 'before');
                    } else if (e.key === 'ArrowDown' && next) {
                      doMove(s.id, next.id, 'after');
                    } else if (e.key === 'ArrowRight' && prev) {
                      doMove(s.id, prev.id, 'child');
                    } else if (e.key === 'ArrowLeft') {
                      doMove(s.id, null, 'up');
                    } else {
                      useAppStore.getState().showNotice(
                        '这个方向没有同级对话可移动');
                    }
                    return;
                  }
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
                <b style={{
                  paddingLeft: kids > 0 ? 18 : undefined,
                  paddingRight: presence || dissolvedRow ? 34 : undefined,
                }}>
                  {s.parent && depth === 0 ? `子对话 · ${s.title || '未命名对话'}`
                    : s.title || '未命名对话'}
                  {(generatingIds ? generatingIds.includes(s.id)
                    : generatingId === s.id) ? (
                    <span className="run-badge running" title="正在生成回复">
                      <i aria-hidden="true" />生成中
                    </span>
                  ) : runMarks[s.id] ? (
                    <span className={`run-badge ${runMarks[s.id]}`}
                      title={runMarks[s.id] === 'asking'
                        ? '忆链问了问题，点开回答'
                        : `上一轮${RUN_MARK_LABEL[runMarks[s.id]]}，点开查看`}>
                      {runMarks[s.id] === 'done' ? '✓ '
                        : runMarks[s.id] === 'stopped' ? '■ ' : '? '}
                      {RUN_MARK_LABEL[runMarks[s.id]]}
                    </span>
                  ) : null}
                  {folded && <span className="fold-count">{kids} 个子对话</span>}
                  {presence && teamSide?.role === 'member'
                    && presence.assigneeId === teamSide.myId && (
                    <span className="team-assign-badge"
                      title="队长分配给你的对话">队长分配</span>
                  )}
                  {shareBadgeOf?.(s.id) && (
                    <span className="share-badge" title={shareBadgeOf(s.id)?.title}>
                      {IconShare} {shareBadgeOf(s.id)?.label}
                    </span>
                  )}
                </b>
                {/* 列表接口不带内容：加载过的显示真计数，没加载的显示更新时间，不编数字 */}
                <small style={{
                  paddingLeft: kids > 0 ? 18 : undefined,
                  paddingRight: presence || dissolvedRow ? 34 : undefined,
                }}>{s.loaded
                  ? `${s.messages.length} 条消息 · ${s.nodes.length} 个记忆点`
                  : fmtDay(s.updated)}
                  {presenceLabel && (
                    <span className="team-ava-name"> · {presenceLabel}</span>
                  )}
                </small>
                {(presence || dissolvedRow) && (
                  <span
                    className={`team-ava${teamGrey ? ' grey' : ''}`}
                    title={presenceLabel} aria-hidden="true"
                  >
                    <span className="team-ava-face">
                      {presence?.assigneeId
                        ? presence.assigneeName.slice(0, 1).toUpperCase()
                        : presence ? '?' : '团'}
                    </span>
                    <i className={`team-ava-dot${assigneeOnline && !dissolvedRow ? ' on' : ''}`} />
                  </span>
                )}
                {s.pinned && <span className="pin" title="已置顶">{IconStar}</span>}
              </div>
            );
          })}
          {drag?.active && drag.mode !== 'child' && (
            <div
              className={`sess-insert-line${drag.ok ? '' : ' invalid'}`}
              style={{ top: drag.lineY, left: indentOf(drag.lineDepth) }}
            >
              {drag.label && <span>{drag.label}</span>}
            </div>
          )}
        </div>
        {drag?.active && createPortal(
          <div
            className={`sess-drag-ghost${drag.ok ? '' : ' invalid'}`}
            style={{
              left: Math.max(8, Math.min(drag.x + 14,
                Math.max(8, innerWidth - Math.min(drag.w, 240) - 8))),
              top: Math.max(8, Math.min(drag.y - 16,
                Math.max(8, innerHeight - 64))),
              width: Math.min(drag.w, 240),
            }}
          >
            <b>{drag.title}</b>
            {drag.label && <small>{drag.label}</small>}
          </div>, document.body)}
      </div>
      </div>
      )}
      {assignMenu && (
        <div
          className="team-assign-menu" role="menu" aria-label="分配给队员"
          style={{ left: assignMenu.x, top: assignMenu.y }}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="team-assign-head">
            <b>分配给队员</b>
            <span>{sessions.find((x) => x.id === assignMenu.sessionId)?.title
              || '未命名对话'}</span>
          </div>
          {(() => {
            const cur = teamSide?.taskSessions[assignMenu.sessionId];
            const curOffline = !!cur?.assigneeId
              && cur.assigneeId !== 'captain'
              && cur.assigneeId !== teamSide?.myId
              && !presenceOnline(cur.assigneeLastSeen, nowTick)
              && cur.status !== 'done';
            const curTakeable = !!cur?.assigneeId
              && cur.assigneeId !== 'captain'
              && cur.assigneeId !== teamSide?.myId
              && cur.status !== 'done';
            return cur?.assigneeId ? (
              <>
                <p className="team-assign-empty">
                  当前指派 {cur.assigneeName}
                  {curOffline ? '（离线，会话已变灰）'
                    : curTakeable ? '（在线）' : ''}
                </p>
                {curTakeable && !teamSide?.dissolved && (
                  <button role="menuitem" disabled={!!assignBusyId}
                    title="在线发请求等对方弹窗同意，离线直接接管"
                    onClick={() => void takeoverSession()}>
                    <span className="team-assign-name">
                      {curOffline ? '接管任务（离线直接接管）' : '请求接管任务'}</span>
                    <span className="team-assign-state">
                      {assignBusyId === 'takeover' ? '接管中…' : '队长接手'}
                    </span>
                  </button>
                )}
              </>
            ) : null;
          })()}
          {teamSide?.dissolved ? (
            <p className="team-assign-empty">
              房间已解散，重新开房后再分配</p>
          ) : assignableMembers().length === 0 ? (
            <p className="team-assign-empty">
              暂无队员进房，先在团队页邀请好友</p>
          ) : assignableMembers().map((m) => {
            const online = memberOnline(m);
            const current = teamSide?.taskSessions[assignMenu.sessionId]
              ?.assigneeId === m.id;
            return (
              <button
                key={m.id} role="menuitem"
                disabled={!!assignBusyId || current}
                title={current ? '已分配给这位队员'
                  : `把这个对话分配给 ${m.name}`}
                onClick={() => void assignToMember(m)}
              >
                <span className="team-ava in-menu" aria-hidden="true">
                  <span className="team-ava-face">
                    {m.name.slice(0, 1).toUpperCase()}
                  </span>
                  <i className={`team-ava-dot${online ? ' on' : ''}`} />
                </span>
                <span className="team-assign-name">{m.name}</span>
                <span className="team-assign-state">
                  {assignBusyId === m.id ? '分配中…'
                    : current ? '当前指派' : online ? '在线' : '离线'}
                </span>
              </button>
            );
          })}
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
            style={{ left: 'max(12px, min(76px, calc(100vw - 264px)))', bottom: 76 }}>
            <div className="head"><b>{accountEmail}</b></div>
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
