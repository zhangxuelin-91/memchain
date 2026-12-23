// 左栏：新建对话 + 团队协作/插件/多智能体协同入口 + 对话列表 + 用户栏。
// 对应单文件 <aside id="left">：侧栏可折叠为 56px 轨道（ui-sidebar），
// 父子对话像文件夹折叠（v54，状态存 localStorage memchain-collapsed）。
import { useMemo, useState } from 'react';
import type { Session } from '../lib/types';
import { IconBot, IconGear, IconPlugin, IconTeam } from './icons';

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
  onNew?: () => void;
  onSelect?: (id: string) => void;
  onOpenPanel?: (panel: 'team' | 'plugins' | 'multi') => void;
  onOpenSettings?: () => void;
  onContextMenu?: (id: string, e: React.MouseEvent) => void;
  /** Alt 单击会话行：选中并打开链式控制台（单文件同口径） */
  onAltSelect?: (id: string) => void;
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
  teamActive = false, onNew, onSelect, onOpenPanel, onOpenSettings, onContextMenu, onAltSelect,
}: SidebarProps) {
  const [query, setQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [rail, setRail] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsed);

  const toggleFold = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next])); }
      catch { /* 存不了只影响下次打开的折叠状态 */ }
      return next;
    });
  };

  // 树序：父在前、子孙跟随缩进；折叠隐藏子孙（搜索时不折叠，匹配优先）
  const rows = useMemo<Row[]>(() => {
    const q = query.trim();
    const pool = sessions.filter((s) => s.archived === showArchived);
    if (q) {
      return pool.filter((s) => s.title.includes(q))
        .map((s) => ({ s, depth: s.parent ? 1 : 0, kids: 0 }));
    }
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
  }, [sessions, showArchived, query, collapsed]);

  const total = sessions.filter((s) => s.archived === showArchived).length;

  return (
    <aside id="left" className={rail ? 'rail' : ''}>
      <div className="scroll">
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <button className="new-btn" id="newBtn" style={{ flex: 1 }} onClick={onNew}>
            ＋ <span>新建对话</span>
          </button>
          <button
            id="collapseBtn" title={rail ? '展开侧栏' : '折叠侧栏'}
            aria-label={rail ? '展开侧栏' : '折叠侧栏'}
            onClick={() => setRail((v) => !v)}
          >{rail ? '⇥' : '⇤'}</button>
        </div>
        <div style={{ marginTop: 14 }}>
          <div className="navrow" data-panel="team" onClick={() => onOpenPanel?.('team')}>
            <span className="ic">{IconTeam}</span>团队协作
            {teamActive && <span className="team-dot on" />}
          </div>
          <div className="navrow" data-panel="plugins" onClick={() => onOpenPanel?.('plugins')}>
            <span className="ic">{IconPlugin}</span>插件
          </div>
          <div className="navrow" data-panel="multi" onClick={() => onOpenPanel?.('multi')}>
            <span className="ic">{IconBot}</span>多智能体协同
          </div>
        </div>
        <div className="sec-title">对话 <span>{total || ''}</span></div>
        <div className="ws-tools">
          <input
            placeholder="搜索会话…" value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            title="已归档" className={showArchived ? 'on' : ''}
            onClick={() => setShowArchived((v) => !v)}
          >归档</button>
        </div>
        <div id="sessList">
          {rows.length === 0 && (
            <div className="empty"><div className="ring-lg" />
              {offline ? <>本地服务未连接<br />对话暂时读不到</>
                : loading ? <>正在读取对话…</>
                : query.trim() ? <>没有匹配的对话</>
                : showArchived ? <>暂无已归档对话</>
                : <>暂无对话<br />新建一条开始</>}
            </div>
          )}
          {rows.map(({ s, depth, kids }) => {
            const folded = collapsed.has(s.id) && !query.trim();
            return (
              <div
                key={s.id}
                className={`sessrow${depth > 0 ? ' child' : ''}${s.id === activeId ? ' active' : ''}`}
                style={depth > 1 ? { marginLeft: 18 + (depth - 1) * 14 } : undefined}
                onClick={(e) => {
                  if (e.altKey && onAltSelect) onAltSelect(s.id);
                  else onSelect?.(s.id);
                }}
                onContextMenu={(e) => onContextMenu?.(s.id, e)}
              >
                {kids > 0 && (
                  <button
                    className="fold-btn" aria-label={folded ? '展开子对话' : '折叠子对话'}
                    title={folded ? '展开子对话' : '折叠子对话'}
                    onClick={(e) => { e.stopPropagation(); toggleFold(s.id); }}
                  >{folded ? '▶' : '▼'}</button>
                )}
                <b style={kids > 0 ? { paddingLeft: 18 } : undefined}>
                  {s.parent && depth === 0 ? `子对话 · ${s.title || '未命名对话'}`
                    : s.title || '未命名对话'}
                  {folded && <span className="fold-count">{kids} 个子对话</span>}
                </b>
                {/* 列表接口不带内容：加载过的显示真计数，没加载的显示更新时间，不编数字 */}
                <small style={kids > 0 ? { paddingLeft: 18 } : undefined}>{s.loaded
                  ? `${s.messages.length} 条消息 · ${s.nodes.length} 个记忆点`
                  : fmtDay(s.updated)}</small>
                {s.pinned && <span className="pin" title="已置顶">☆</span>}
              </div>
            );
          })}
        </div>
      </div>
      <div className="userbar" onClick={onOpenSettings}>
        <div className="avatar">{userName.slice(0, 1) || '访'}</div>
        <div className="who"><b>{userName}</b><span>{userSub}</span></div>
        <button className="ub-btn" title="设置" aria-label="设置">{IconGear}</button>
      </div>
    </aside>
  );
}
