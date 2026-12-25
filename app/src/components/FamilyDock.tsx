// 当前对话家族小列表（0.4.60，Avery 定）：左上方悬浮小框，只含
// 当前对话的父子孙（祖先链+整棵子树），不含其他对话；点选某个后
// 框内自动只保留所选对话的父子孙。可收可开，悬浮不占中间空间。
import { useMemo, useState } from 'react';
import type { Session } from '../lib/types';

export function familyOf(sessions: Session[], activeId: string | null) {
  if (!activeId) return [];
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const active = byId.get(activeId);
  if (!active) return [];
  // 祖先链：沿 parent 上溯到根（防环）
  let root = active;
  const seen = new Set([active.id]);
  while (root.parent && byId.has(root.parent) && !seen.has(root.parent)) {
    root = byId.get(root.parent) as Session;
    seen.add(root.id);
  }
  // 整棵子树 DFS（同级按更新时间倒序，与左栏口径一致）
  const kids = new Map<string, Session[]>();
  for (const s of sessions) {
    if (!s.parent) continue;
    const arr = kids.get(s.parent) ?? [];
    arr.push(s);
    kids.set(s.parent, arr);
  }
  const out: { s: Session; depth: number }[] = [];
  const walk = (node: Session, depth: number, guard: Set<string>) => {
    if (guard.has(node.id)) return;
    guard.add(node.id);
    out.push({ s: node, depth });
    const cs = [...(kids.get(node.id) ?? [])]
      .sort((a, b) => b.updated - a.updated);
    for (const c of cs) walk(c, depth + 1, guard);
  };
  walk(root, 0, new Set());
  return out;
}

export default function FamilyDock({ sessions, activeId, onSelect }: {
  sessions: Session[];
  activeId: string | null;
  onSelect: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const family = useMemo(
    () => familyOf(sessions.filter((s) => !s.archived), activeId),
    [sessions, activeId]);
  if (family.length < 2) return null;
  return (
    <div className={`family-dock${open ? ' open' : ''}`}>
      <button type="button" className="family-pill"
        aria-expanded={open}
        title="当前对话的父子孙小列表（不含其他对话）"
        onClick={() => setOpen((v) => !v)}>
        本对话家族 · {family.length} {open ? '▾' : '▸'}
      </button>
      {open && (
        <div className="family-panel" role="listbox" aria-label="当前对话家族">
          {family.map(({ s, depth }) => (
            <button key={s.id} type="button" role="option"
              aria-selected={s.id === activeId}
              className={`family-row${s.id === activeId ? ' active' : ''}`}
              style={{ paddingLeft: 10 + depth * 16 }}
              title={s.title}
              onClick={() => onSelect(s.id)}>
              <span className="family-depth" aria-hidden="true">
                {depth === 0 ? '根' : `子${depth}`}
              </span>
              <span className="family-title">{s.title}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
