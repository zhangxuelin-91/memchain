// 对话树同级拖拽规则（Avery 2026-12-25：「对话可以拖动调层级，
// 只能在同一级别跨调用」）。前端校验与后端 storage move_session
// 同一口径、同一文案：前端先拦给即时提示，后端 patch 再校验一遍
// 落 parentId/order，前端算的预期 parent/order 与后端不一致就
// 拒绝（拖拽期间树被改过），不静默落到别的位置。
//
// 同级 = depth 相等（顶层 0、一级子对话 1、…）：
// - before/after：拖到同级对话上/下沿，成为它的同级（换到它
//   的 parent 下）并排在它前/后——跨父级移动只许同级之间；
// - child：拖到同级对话中间，成为它的子对话（只降一级）；
// - root：拖到根区升为顶层——只收顶层（排到顶层末尾）与一级
//   子对话（升一级到顶层），深层子对话不许跳级直达顶层；
// - up：拖到「升一级」区挂到祖父对话下（只升一级，深层对话
//   逐级上移的唯一通道，防乱层）。
// 防环：落点是自己或自己后代一律拒绝。
import type { Session } from './types';

export type MovePosition = 'before' | 'after' | 'child' | 'root' | 'up';

export type MoveCheck =
  | { ok: true; parentId: string | null; order: number }
  | { ok: false; reason: string };

type TreeSession = Pick<
  Session, 'id' | 'parent' | 'pinned' | 'updated' | 'sortOrder'
>;

const byIdOf = (sessions: TreeSession[]) =>
  new Map(sessions.map((s) => [s.id, s]));

/** 规范化 parent：指向不存在的对话/自己 = 顶层（后端同口径） */
export function normParent(
  sessions: TreeSession[], s: TreeSession,
): string | null {
  const byId = byIdOf(sessions);
  return s.parent && s.parent !== s.id && byId.has(s.parent)
    ? s.parent : null;
}

/** depth：沿 parent 链上数，环/断链截断（后端同口径） */
export function depthOf(sessions: TreeSession[], id: string): number {
  const byId = byIdOf(sessions);
  const start = byId.get(id);
  if (!start) return 0;
  let depth = 0;
  const seen = new Set<string>([start.id]);
  let cur = normParent(sessions, start);
  while (cur) {
    if (seen.has(cur)) break;
    seen.add(cur);
    depth += 1;
    const parent = byId.get(cur);
    if (!parent) break;
    cur = normParent(sessions, parent);
  }
  return depth;
}

/** target 是否在 dragged 子树内（含自己） */
export function inSubtree(
  sessions: TreeSession[], draggedId: string, targetId: string,
): boolean {
  const byId = byIdOf(sessions);
  const seen = new Set<string>();
  let cur: TreeSession | undefined = byId.get(targetId);
  while (cur) {
    if (cur.id === draggedId) return true;
    if (seen.has(cur.id)) return false;
    seen.add(cur.id);
    const p = normParent(sessions, cur);
    cur = p ? byId.get(p) : undefined;
  }
  return false;
}

/** 同级组展示序：置顶优先 → sortOrder → 最近更新 → id（后端同口径） */
export function sortSiblings<T extends TreeSession>(list: T[]): T[] {
  return [...list].sort((a, b) =>
    Number(b.pinned) - Number(a.pinned)
    || (a.sortOrder ?? 0) - (b.sortOrder ?? 0)
    || b.updated - a.updated
    || a.id.localeCompare(b.id));
}

/** 某 parent 下的同级组（展示序） */
export function siblingGroup<T extends TreeSession>(
  sessions: T[], parentId: string | null,
): T[] {
  return sortSiblings(
    sessions.filter((s) => normParent(sessions, s) === parentId));
}

/**
 * 校验一次拖拽并算出预期 parentId/order（order = 落入新同级组
 * 后的下标，后端重编号 0..n 与之对齐）。不合法给中文原因，
 * Sidebar 拖拽指示/失败提示与 store 落库前共用这一份。
 */
export function checkMove(
  sessions: TreeSession[],
  draggedId: string,
  targetId: string | null,
  position: MovePosition,
): MoveCheck {
  const byId = byIdOf(sessions);
  const dragged = byId.get(draggedId);
  if (!dragged) {
    return { ok: false, reason: '要拖动的对话不存在，刷新列表后再试' };
  }
  const dragDepth = depthOf(sessions, draggedId);
  const oldParent = normParent(sessions, dragged);
  let newParent: string | null;
  let anchor: { id: string; after: boolean } | null = null;

  if (position === 'before' || position === 'after'
    || position === 'child') {
    const target = targetId ? byId.get(targetId) : undefined;
    if (!target) {
      return { ok: false, reason: '落点对话不存在，刷新列表后再拖' };
    }
    if (target.id === draggedId) {
      return { ok: false, reason: '不能拖到自己身上' };
    }
    if (inSubtree(sessions, draggedId, target.id)) {
      return {
        ok: false,
        reason: '不能拖到自己的子对话下面，会把层级拖成环',
      };
    }
    if (position === 'child' && oldParent === target.id) {
      return { ok: false, reason: '已经是它的子对话了' };
    }
    const targetDepth = depthOf(sessions, target.id);
    if (targetDepth !== dragDepth) {
      return {
        ok: false,
        reason: `只能在同一级别之间拖动：这个对话在第 ${dragDepth + 1} 层，`
          + `落点在第 ${targetDepth + 1} 层；上/下沿排序、中间成子对话`
          + '都只对同级对话开放',
      };
    }
    if (position === 'child') {
      newParent = target.id;
    } else {
      newParent = normParent(sessions, target);
      anchor = { id: target.id, after: position === 'after' };
    }
  } else if (position === 'root') {
    if (dragDepth >= 2) {
      return {
        ok: false,
        reason: '深层子对话不能直接升到顶层，会乱层；先拖到「升一级」逐级上移',
      };
    }
    newParent = null;
  } else { // up
    if (dragDepth === 0) {
      return { ok: false, reason: '已经是顶层对话了，不能再升' };
    }
    const parent = oldParent ? byId.get(oldParent) : undefined;
    newParent = parent ? normParent(sessions, parent) : null;
    anchor = oldParent ? { id: oldParent, after: true } : null;
  }

  const group = siblingGroup(sessions, newParent)
    .filter((s) => s.id !== draggedId);
  let order = group.length;
  if (anchor) {
    const pos = group.findIndex((s) => s.id === anchor.id);
    if (pos >= 0) order = pos + (anchor.after ? 1 : 0);
  }
  return { ok: true, parentId: newParent, order };
}
