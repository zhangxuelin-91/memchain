// 成功路径判定（0.7.1）：链式控制台最终成功链路整条红线
// 连通 + 节点发光。成功只认现有黑板/关键点确认数据——
// 黑板 goal（GOAL 经支撑事实校验入板）或黑板目标节点；
// 只有突破/进展、没有 goal 时返回空集，绝不假红。
// 路径 = 目标节点 + 支撑事实（goal.refs / 目标节点 body
// 「支撑：F..」）+ 它们的祖先链（起点→…→目标整条连通）；
// 已证伪/记错节点不进成功链（除目标节点本身）。

import type { BoardSnapshot } from './api';
import type { MemoryNode } from './types';

export function successPathIds(
  nodes: MemoryNode[],
  board?: BoardSnapshot | null,
): Set<string> {
  const out = new Set<string>();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const goalNode = nodes.find((n) =>
    n.id.endsWith(':GOAL')
    || (n.kind.includes('目标') && (n.source ?? '').includes('黑板 goal')));
  if (!board?.goal && !goalNode) return out;

  const refs = new Set<number>(board?.goal?.refs ?? []);
  if (goalNode) {
    for (const m of goalNode.body.matchAll(/支撑：([F\d,，\s]+)/g)) {
      for (const f of m[1].matchAll(/F(\d+)/g)) refs.add(Number(f[1]));
    }
  }
  const support = nodes.filter((n) =>
    n.keys.some((k) => /^F\d+$/.test(k) && refs.has(Number(k.slice(1))))
    || [...refs].some((r) => n.id.endsWith(`:F${r}`)));
  const seeds = [...(goalNode ? [goalNode] : []), ...support];
  for (const seed of seeds) {
    let cur: MemoryNode | undefined = seed;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const refuted = cur.kind.includes('记错') || cur.mistake;
      if (!refuted || cur.id === goalNode?.id) out.add(cur.id);
      cur = cur.parent ? byId.get(cur.parent) : undefined;
    }
  }
  return out;
}
