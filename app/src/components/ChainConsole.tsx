// 链式记忆控制台：标题栏图例横排（9 类节点颜色，单文件 v45）+ 树形节点
// （父子缩进连接线）+ 记忆页语义修改框（v46 挪入记忆页底部）。
// 图谱仿石堆 Cairn：默认 Dagre 分层布局（另有横向/纵向规整树），
// 卡片节点、祖先链高亮、可折叠、Shift 多选、按创建时间回放、快照/恢复。
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  KIND_COLOR, kindClass, type MemoryNode, type ModelOption, type NodeKind,
} from '../lib/types';
import { IconChain, IconClose, IconDoc, IconScope } from './icons';
import WriteupPanel from './WriteupPanel';
import type { Message } from '../lib/types';
import type { BoardSnapshot } from '../lib/api';
import { errText, useEscape } from '../lib/ui';
import McSelect from './McSelect';
import NarrationPanel from './NarrationPanel';
import type { TraceEventLike } from '../lib/narration';
import { laneRateSnapshot, laneRateSubscribe } from '../lib/laneRate';
import { successLinks } from '../lib/successPath';
import { useTokRate } from '../lib/tokRate';

/** 控制台 token 实时汇总（0.6.3）：多智能体/超级智能体各路
 * 聚合 tok/s + 总 token 直接挂控制台顶栏，不必切回对话看
 * 流程面板/SLC 条（控制台打开时两者都被盖住）。独立组件
 * 自订阅 laneRate 总线 + 250ms 窗口刷新，只重渲染这一小
 * 块，不拖整张图谱重绘；无多路帧时退回全局 tok/s（单聊）。
 * 聚合恒等于各路之和（laneRate 口径），估算明示 ≈。 */
function ConsoleTokenSummary() {
  const [, setTick] = useState(0);
  const tokRate = useTokRate();
  useEffect(() => laneRateSubscribe(() => setTick((x) => x + 1)), []);
  useEffect(() => {
    const t = window.setInterval(() => setTick((x) => x + 1), 250);
    return () => window.clearInterval(t);
  }, []);
  const snap = laneRateSnapshot();
  const fmt = (v: number) => (v >= 100 ? String(Math.round(v)) : v.toFixed(1));
  const style = {
    fontSize: 12.5, color: 'var(--muted)', whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
  } as const;
  if (snap.lanes.length) {
    const active = snap.lanes.filter((l) => !l.done).length;
    return (
      <span className="console-token-sum" style={style}
        title={`5s 窗口 ${fmt(snap.aggRate5s)} tok/s · 已用 ${snap.elapsedSecs.toFixed(0)}s${snap.estimated ? ' · 含估算' : ' · usage真值'}`}>
        聚合 {snap.estimated ? '≈' : ''}{fmt(snap.aggRate1s)} tok/s
        {' · 共 '}{snap.totalTokens} token
        {' · '}{active}/{snap.lanes.length} 路
      </span>
    );
  }
  if (tokRate > 0) {
    return (
      <span className="console-token-sum" style={style}
        title="所有对话/多智能体各路聚合生成速率（估算）">
        ≈ {tokRate} tok/s
      </span>
    );
  }
  return null;
}

/** 图例横排：与节点 9 色一一对应 */
export function KindLegend() {
  return (
    <div id="graphLegend">
      <span className="lg-title">节点颜色</span>
      {(Object.entries(KIND_COLOR) as [NodeKind, { c: string; label: string }][]).map(
        ([k, v]) => (
          <span key={k} className="lg-item">
            <i style={{
              border: `2.6px ${k === 'rag' || k === 'intent' ? 'dashed' : 'solid'} ${v.c}`,
              background: `color-mix(in srgb, ${v.c} 38%, var(--panel))`,
            }} />
            {v.label}
          </span>
        ),
      )}
      <span className="lg-item" style={{ color: 'var(--muted)' }}>红点 ! = 曾记错已纠正</span>
      <span className="lg-item" style={{ color: 'var(--muted)' }}>
        SLC：L1 原文 · L2 摘要 · L3 向量索引
      </span>
    </div>
  );
}

interface TreeRow { node: MemoryNode; depth: number; index: number }

/** 父子关系拍平为树序（子跟父后、深度缩进），孤儿节点按根处理 */
function flattenTree(nodes: MemoryNode[]): TreeRow[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kids = new Map<string, MemoryNode[]>();
  for (const n of nodes) {
    const parent = n.parent && byId.has(n.parent) && n.parent !== n.id ? n.parent : '__root';
    kids.set(parent, [...(kids.get(parent) ?? []), n]);
  }
  const rows: TreeRow[] = [];
  const seen = new Set<string>();
  const walk = (list: MemoryNode[], depth: number) => {
    for (const node of list) {
      if (seen.has(node.id)) continue;
      seen.add(node.id);
      rows.push({ node, depth, index: rows.length });
      walk(kids.get(node.id) ?? [], depth + 1);
    }
  };
  walk(kids.get('__root') ?? [], 0);
  walk(nodes, 0); // 环/遗漏兜底
  return rows;
}

/** TAG 编号唯一口径：传入（已筛选）节点集的树序、1 基。
 * 记忆树/纵横表/Detail/Log/Hints/记错本共用，筛选后仍是原编号不重排。 */
export function tagIndexMap(nodes: MemoryNode[]): Map<string, number> {
  return new Map(flattenTree(nodes).map((r) => [r.node.id, r.index + 1]));
}
export const tagLabel = (map: Map<string, number>, id: string) =>
  `TAG#${map.get(id) ?? '?'}`;

export interface MemoryTreeProps {
  nodes: MemoryNode[];
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  successIds?: ReadonlySet<string>;
}

/** 子节点表 + 后代数（折叠徽标/图谱布局共用）。
 * 孤儿按根处理；父链成环时切断环上一点成根，保证是森林，
 * 否则子树跨度与实际占位不一致、节点会重叠。 */
function buildTree(nodes: MemoryNode[]) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const parentOf = new Map<string, string | null>(nodes.map((n) => [
    n.id,
    n.parent && byId.has(n.parent) && n.parent !== n.id ? n.parent : null,
  ]));
  const done = new Set<string>();
  for (const n of nodes) {
    if (done.has(n.id)) continue;
    const path: string[] = [];
    let cur: string | null = n.id;
    while (cur && !done.has(cur)) {
      const at = path.indexOf(cur);
      if (at >= 0) { parentOf.set(cur, null); break; }
      path.push(cur);
      cur = parentOf.get(cur) ?? null;
    }
    for (const id of path) done.add(id);
  }
  const kids = new Map<string, MemoryNode[]>();
  const roots: MemoryNode[] = [];
  for (const n of nodes) {
    const p = parentOf.get(n.id);
    if (p) kids.set(p, [...(kids.get(p) ?? []), n]);
    else roots.push(n);
  }
  const descCount = new Map<string, number>();
  const count = (n: MemoryNode): number => {
    const hit = descCount.get(n.id);
    if (hit !== undefined) return hit;
    let c = 0;
    for (const k of kids.get(n.id) ?? []) c += 1 + count(k);
    descCount.set(n.id, c);
    return c;
  };
  for (const n of nodes) count(n);
  return { byId, kids, roots, descCount, parentOf };
}

/** 选中节点的祖先链（含自身），图谱与列表共用高亮口径 */
function ancestorSet(nodes: MemoryNode[], id?: string | null): Set<string> {
  const out = new Set<string>();
  if (!id) return out;
  const { parentOf } = buildTree(nodes);
  let cur: string | null = id;
  while (cur && !out.has(cur)) {
    out.add(cur);
    cur = parentOf.get(cur) ?? null;
  }
  return out;
}

/** 树形记忆节点卡：关键点 + 语义键 + TAG 标签 + SLC 层级（不是对话原文）。
 * 可折叠子树，祖先链高亮，选中项的祖先自动展开。 */
export function MemoryTree({ nodes, selectedId, onSelect, successIds }: MemoryTreeProps) {
  const rows = useMemo(() => flattenTree(nodes), [nodes]);
  const { kids, descCount } = useMemo(() => buildTree(nodes), [nodes]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const path = useMemo(() => ancestorSet(nodes, selectedId), [nodes, selectedId]);
  const wrapRef = useRef<HTMLDivElement>(null);
  const successKeyRef = useRef('');
  // 选中项在折叠子树里时自动展开祖先，否则列表里找不到它；
  // 成功链节点同理（U3）：红线节点被折叠藏住等于断链
  useEffect(() => {
    const expand = new Set<string>();
    for (const id of path) if (id !== selectedId) expand.add(id);
    // 成功集变化时才展开祖先，不与用户手动折叠反复打架
    const successKey = successIds?.size
      ? [...successIds].sort().join('|') : '';
    if (successKey && successKey !== successKeyRef.current) {
      successKeyRef.current = successKey;
      const byId2 = new Map(nodes.map((n) => [n.id, n]));
      for (const id of successIds!) {
        let cur = byId2.get(id)?.parent ?? null;
        const seen = new Set<string>();
        while (cur && !seen.has(cur)) {
          seen.add(cur);
          expand.add(cur);
          cur = byId2.get(cur)?.parent ?? null;
        }
      }
    }
    if (!expand.size) return;
    setCollapsed((prev) => {
      if (![...expand].some((id) => prev.has(id))) return prev;
      const next = new Set(prev);
      for (const id of expand) next.delete(id);
      return next;
    });
  }, [selectedId, path, successIds, nodes]);
  if (rows.length === 0) {
    return (
      <div className="chain" id="chain">
        <div className="empty">
          <div className="ring-lg" />暂无记忆点<br />
          对话后由 TAG+RAG+SLC 自动提炼<br />
          <span style={{ fontSize: 12 }}>关键点打 TAG · 语义走 RAG · 分层进 SLC</span>
        </div>
      </div>
    );
  }
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const hidden = (n: MemoryNode) => {
    let cur = n.parent ? byId.get(n.parent) : undefined;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      if (collapsed.has(cur.id)) return true;
      seen.add(cur.id);
      cur = cur.parent ? byId.get(cur.parent) : undefined;
    }
    return false;
  };
  const toggle = (id: string) => setCollapsed((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return (
    <div className="chain" id="chain" ref={wrapRef}>
      {rows.filter(({ node }) => !hidden(node)).map(({ node: n, depth, index }) => {
        const kind = kindClass(n);
        const hasKids = (kids.get(n.id)?.length ?? 0) > 0;
        const isCollapsed = collapsed.has(n.id);
        return (
          <div
            key={n.id} role="button" tabIndex={0} data-node-id={n.id}
            aria-label={`记忆节点 ${n.title}`}
            className={`node${depth > 0 ? ' tree-kid' : ''}${n.id === selectedId ? ' sel' : ''}${path.has(n.id) && n.id !== selectedId ? ' on-path' : ''}${successIds?.has(n.id) ? ' success' : ''}`}
            onClick={() => onSelect?.(n.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelect?.(n.id);
              }
            }}
          >
            <span
              className="pt"
              style={{ borderColor: KIND_COLOR[kind].c, background: `color-mix(in srgb, ${KIND_COLOR[kind].c} 38%, var(--panel))` }}
            />
            <div className="card">
              <b>
                <em>TAG#{index + 1}</em>
                <span className="node-title">{n.title}</span>
                {n.mistake && <span className="mem-badge" title="曾记错已纠正">!</span>}
                {hasKids && (
                  <button
                    type="button" className="tree-toggle"
                    aria-expanded={!isCollapsed}
                    title={isCollapsed
                      ? `展开子树（${descCount.get(n.id) ?? 0} 个节点）` : '折叠子树'}
                    onClick={(e) => { e.stopPropagation(); toggle(n.id); }}
                  >{isCollapsed ? `▸ +${descCount.get(n.id) ?? 0}` : '▾'}</button>
                )}
              </b>
              {n.tags.length > 0 && (
                <div className="tagrow">
                  {n.tags.map((t) => <span key={t} className="tagchip">#{t}</span>)}
                </div>
              )}
              <p>{n.keys.length ? `语义键：${n.keys.join(' · ')}` : n.body}</p>
              <div className="meta">
                <span className="layer">SLC {n.layer || 'L1'}</span>
                <span className="src">{n.source || n.kind}</span>
                <span>重要度 {n.score ?? 50}</span>
              </div>
              <div className="impbar"><i style={{ width: `${Math.max(0, Math.min(100, n.score ?? 50))}%` }} /></div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export interface SemanticEditBoxProps {
  models: ModelOption[];
  disabled?: boolean;
  /** 当前选中节点标题（让用户知道改的是哪条；null=未选中） */
  selectedTitle?: string | null;
  /** 返回 false/Promise<false> = 修改失败，指令保留在框里可改了重发 */
  onSubmit?: (instruction: string, modelId: string | null) =>
    boolean | void | Promise<boolean>;
}

/** 语义修改框：选模型或本地规则（v46 在记忆页底部）。
 * 右栏与全屏控制台各一份，用 class 不用 id，免重复 ID。 */
export function SemanticEditBox({
  models, disabled = false, selectedTitle, onSubmit,
}: SemanticEditBoxProps) {
  const [text, setText] = useState('');
  const [modelId, setModelId] = useState<string>('__local__');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    const v = text.trim();
    if (!v || busy) return;
    setBusy(true);
    setError(null);
    try {
      if ((await onSubmit?.(v, modelId === '__local__' ? null : modelId || null)) !== false) setText('');
      else setError('语义修改没成功，指令保留在框里，改一下再试。');
    } catch (e) {
      setError(`语义修改没成功：${errText(e)}，指令已保留。`);
    } finally { setBusy(false); }
  };
  return (
    <div className="graph-composer">
      <div className="gc-label">
        语义修改这条记忆（选模型或本地规则）
        {selectedTitle
          ? <> · 当前选中「{selectedTitle}」</>
          : <> · 未选中节点，先点一个节点更准</>}
      </div>
      <McSelect
        title="选择模型做语义修改" value={modelId} disabled={disabled || busy}
        onChange={setModelId}
        options={[
          { value: '__local__', label: '本地规则（不用模型）' },
          ...(modelId && modelId !== '__local__' && !models.some((m) => m.id === modelId)
            ? [{ value: modelId, label: `${modelId}（已不可用，换一个）` }] : []),
          ...models.map((m) => ({
            value: m.id,
            label: `${m.provider ? `${m.provider} · ` : ''}${m.name}`,
          })),
        ]}
      />
      <input
        placeholder="选中节点后输入指令，如：把预算改成 3000 元 / 补充：已验证通过"
        value={text} disabled={disabled || busy}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit();
        }}
      />
      <button
        disabled={disabled || busy || !text.trim()}
        onClick={() => void submit()}
      >{busy ? '修改中…' : '语义修改'}</button>
      {error && (
        <div className="form-err" role="alert" style={{ width: '100%' }}>{error}</div>
      )}
    </div>
  );
}

/** 纵横表：节点表格视图（单文件 openTable，右键菜单/控制台共用） */
export function NodeTableModal({ nodes, title, loading = false, onClose }: {
  nodes: MemoryNode[]; title?: string; loading?: boolean; onClose: () => void;
}){
  useEscape(onClose, { capture: true });
  const tagOf = tagIndexMap(nodes);
  return (
    <div className="mask show" id="tableMask" onClick={onClose}>
      <div className="modal panel-modal" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center' }}>
          <h2 style={{ flex: 1 }}>纵横表{title ? ` · ${title}` : ''}</h2>
          <button className="set-close" aria-label="关闭" onClick={onClose}>{IconClose}</button>
        </div>
        <div id="tableBody" style={{ overflowX: 'auto' }}>
          {nodes.length ? (
            <table className="grid">
              <thead><tr>
                <th>节点</th><th>标题</th><th>类型</th><th>层级</th><th>内容</th>
              </tr></thead>
              <tbody>
                {nodes.map((n) => (
                  <tr key={n.id}>
                    <td>{tagLabel(tagOf, n.id)}</td><td>{n.title}</td><td>{n.kind}</td>
                    <td>SLC {n.layer || 'L1'}</td>
                    <td>{(() => {
                      const v = n.keys.length ? n.keys.join(' · ') : n.body;
                      return v.length > 80 ? `${v.slice(0, 80)}…` : v;
                    })()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="empty"><div className="ring-lg" />
              {loading ? '正在读取该对话的记忆节点…'
                : '暂无记忆节点，先对话产生记忆点'}</div>
          )}
        </div>
      </div>
    </div>
  );
}


// ---------------- 图谱画布（规整树：子树跨度布局 + 卡片节点） ----------------
// 布局口径：叶子各占一个等距槽位，父节点居中于其子节点跨度，
// 同层严格对齐、兄弟等距、子树互不重叠；多根纵向（横向布局时）
// 依次排开。节点为统一尺寸卡片（黑白 + 分类色点），连线为圆角
// 贝塞尔。平移/缩放只改 world 层 transform；节点多时只渲染
// 视口内（+边距）的卡片与连线。

const KIND_OPTIONS = [
  'TAG 关键点', 'RAG 语义点', 'Intent 方向', 'Hint 提示',
  '目标', 'TAG 突破点', '记错（已纠正）', '手动节点',
];

interface XY { x: number; y: number }

const CARD_W = 208;
const CARD_H = 58;
/** Cairn 小药丸节点（Dagre 网状模式，截图样式） */
const PILL_W = 136;
const PILL_H = 30;
const PILL_PITCH = {
  lr: { main: PILL_W + 48, cross: PILL_H + 12 },
  tb: { main: PILL_H + 34, cross: PILL_W + 8 },
} as const;
/** 主轴层距（卡片 + 连线区）/ 交叉轴槽距（卡片 + 等距间隔） */
const PITCH = {
  lr: { main: CARD_W + 68, cross: CARD_H + 20 },
  tb: { main: CARD_H + 74, cross: CARD_W + 22 },
} as const;

interface Placed { id: string; x: number; y: number; cx: number; cy: number; depth: number }

interface TreeLayout {
  placed: Map<string, Placed>;
  visible: MemoryNode[];
  kids: Map<string, MemoryNode[]>;
  treeParent: Map<string, string>;
  descCount: Map<string, number>;
  bounds: { w: number; h: number };
  maxDepth: number;
}

function layoutTree(
  nodes: MemoryNode[], dir: 'lr' | 'tb', collapsed: ReadonlySet<string>,
): TreeLayout {
  const { kids, roots, descCount } = buildTree(nodes);
  const pitch = PITCH[dir];
  const visibleKids = (n: MemoryNode) =>
    (collapsed.has(n.id) ? [] : kids.get(n.id) ?? []);
  // 子树跨度（槽位数）：叶子 1，父 = 子跨度之和
  const spanMemo = new Map<string, number>();
  const span = (n: MemoryNode, seen: Set<string>): number => {
    const hit = spanMemo.get(n.id);
    if (hit !== undefined) return hit;
    if (seen.has(n.id)) return 1;
    seen.add(n.id);
    const ks = visibleKids(n);
    const s = ks.length
      ? ks.reduce((sum, k) => sum + span(k, seen), 0) : 1;
    seen.delete(n.id);
    spanMemo.set(n.id, s);
    return s;
  };
  const placed = new Map<string, Placed>();
  const treeParent = new Map<string, string>();
  const visible: MemoryNode[] = [];
  let maxDepth = 0;
  const assign = (
    n: MemoryNode, start: number, depth: number,
    parentId: string | null, seen: Set<string>,
  ): number => {
    // 返回本节点交叉轴中心（槽位坐标），父节点据此居中
    if (seen.has(n.id)) return start + 0.5;
    seen.add(n.id);
    maxDepth = Math.max(maxDepth, depth);
    const ks = visibleKids(n);
    let center: number;
    if (!ks.length) {
      center = start + 0.5;
    } else {
      let cursor = start;
      let first = 0;
      let last = 0;
      ks.forEach((k, i) => {
        const c = assign(k, cursor, depth + 1, n.id, seen);
        if (i === 0) first = c;
        last = c;
        cursor += span(k, new Set());
      });
      center = (first + last) / 2;
    }
    const main = depth * pitch.main;
    const cross = center * pitch.cross;
    const cx = dir === 'lr' ? main + CARD_W / 2 : cross;
    const cy = dir === 'lr' ? cross : main + CARD_H / 2;
    placed.set(n.id, {
      id: n.id, cx, cy, depth,
      x: cx - CARD_W / 2, y: cy - CARD_H / 2,
    });
    if (parentId) treeParent.set(n.id, parentId);
    visible.push(n);
    return center;
  };
  const seen = new Set<string>();
  let cursor = 0;
  const placeRoot = (n: MemoryNode) => {
    if (seen.has(n.id)) return;
    assign(n, cursor, 0, null, seen);
    cursor += span(n, new Set()) + 0.7; // 根与根之间多留一截
  };
  roots.forEach(placeRoot);
  // 兜底只补真正不可达的节点；折叠藏住的子树不能当根重新冒出来
  const reachable = new Set<string>();
  const mark = (n: MemoryNode) => {
    if (reachable.has(n.id)) return;
    reachable.add(n.id);
    for (const k of kids.get(n.id) ?? []) mark(k);
  };
  roots.forEach(mark);
  nodes.forEach((n) => { if (!reachable.has(n.id)) placeRoot(n); });
  // 归一化到左上角 (0,0)，bounds 即整棵树尺寸
  let minX = Infinity; let minY = Infinity;
  let maxX = -Infinity; let maxY = -Infinity;
  for (const q of placed.values()) {
    minX = Math.min(minX, q.x); minY = Math.min(minY, q.y);
    maxX = Math.max(maxX, q.x + CARD_W); maxY = Math.max(maxY, q.y + CARD_H);
  }
  if (!placed.size) { minX = 0; minY = 0; maxX = 0; maxY = 0; }
  for (const q of placed.values()) {
    q.x -= minX; q.y -= minY; q.cx -= minX; q.cy -= minY;
  }
  return {
    placed, visible, kids, treeParent, descCount,
    bounds: { w: maxX - minX, h: maxY - minY }, maxDepth,
  };
}

/** Dagre 式分层布局（仿石堆 Cairn）：按父链最长路径分层（rank），
 * 层内用父/子节点位置重心（barycenter）上下多轮排序减少连线交叉；
 * 同层紧凑等距、整层居中对齐。折叠口径与规整树一致（折叠节点可见、
 * 子树隐藏），卡片/连线/Fit/视口裁剪全部复用。 */
function layoutDagre(
  nodes: MemoryNode[], dir: 'lr' | 'tb', collapsed: ReadonlySet<string>,
): TreeLayout {
  let { byId, kids, roots, descCount, parentOf } = buildTree(nodes);
  const pitch = PILL_PITCH[dir];
  // 0.3.83 分层树状真生效：记忆提炼的父链是逐个串联的单链，
  // 直接 Dagre 只能排成一条竖线（Avery 多次反馈没效果）。
  // 单链时按共享 TAG/语义键/类型重建展示分支（每节点最多 2 子、
  // 深度惩罚），原始父链数据不动，只改控制台展示树。
  const maxKids = Math.max(0, ...[...kids.values()].map((k) => k.length));
  if (nodes.length >= 4 && maxKids <= 1) {
    const sorted = [...nodes].sort((a, b) => a.created - b.created);
    const vp = new Map<string, string | null>([[sorted[0].id, null]]);
    const vk = new Map<string, MemoryNode[]>();
    const depthOf = new Map<string, number>([[sorted[0].id, 0]]);
    for (let i = 1; i < sorted.length; i++) {
      const n = sorted[i];
      let best = sorted[0]; let bestScore = -Infinity;
      for (let j = 0; j < i; j++) {
        const c = sorted[j];
        const cc = vk.get(c.id)?.length ?? 0;
        if (cc >= 2) continue;
        const shared = n.tags.filter((t) => c.tags.includes(t)).length * 3
          + n.keys.filter((t) => c.keys.includes(t)).length * 2;
        const score = shared + (n.kind === c.kind ? 0.6 : 0)
          + (n.layer !== c.layer ? 0.4 : 0)
          - (depthOf.get(c.id) ?? 0) * 1.15 - cc * 1.5 + j / Math.max(1, i) * 0.35;
        if (score > bestScore) { bestScore = score; best = c; }
      }
      vp.set(n.id, best.id);
      vk.set(best.id, [...(vk.get(best.id) ?? []), n]);
      depthOf.set(n.id, (depthOf.get(best.id) ?? 0) + 1);
    }
    parentOf = vp; kids = vk; roots = [sorted[0]];
    descCount = new Map();
    const countV = (n: MemoryNode): number => {
      let c = 0;
      for (const k of vk.get(n.id) ?? []) c += 1 + countV(k);
      descCount.set(n.id, c); return c;
    };
    countV(sorted[0]);
  }
  // 可见集 + DFS 初始序（重心排序前的稳定起点）
  const visibleSet = new Set<string>();
  const dfsOrder: MemoryNode[] = [];
  const walk = (n: MemoryNode) => {
    if (visibleSet.has(n.id)) return;
    visibleSet.add(n.id);
    dfsOrder.push(n);
    if (!collapsed.has(n.id)) for (const k of kids.get(n.id) ?? []) walk(k);
  };
  roots.forEach(walk);
  // 兜底只补真正不可达的节点；折叠藏住的子树不能当根重新冒出来
  const reachable = new Set<string>();
  const mark = (n: MemoryNode) => {
    if (reachable.has(n.id)) return;
    reachable.add(n.id);
    for (const k of kids.get(n.id) ?? []) mark(k);
  };
  roots.forEach(mark);
  nodes.forEach((n) => { if (!reachable.has(n.id)) walk(n); });
  // rank = 父链最长路径（单父即深度，仍按最长路径口径算）
  const rankMemo = new Map<string, number>();
  const rankOf = (n: MemoryNode, seen: Set<string>): number => {
    const hit = rankMemo.get(n.id);
    if (hit !== undefined) return hit;
    const parentId = parentOf.get(n.id);
    const parent = parentId && visibleSet.has(parentId)
      ? byId.get(parentId) : undefined;
    const rank = parent && !seen.has(parent.id)
      ? rankOf(parent, new Set([...seen, n.id])) + 1 : 0;
    rankMemo.set(n.id, rank);
    return rank;
  };
  const layers = new Map<number, MemoryNode[]>();
  let maxRank = 0;
  for (const n of dfsOrder) {
    const rank = rankOf(n, new Set());
    maxRank = Math.max(maxRank, rank);
    layers.set(rank, [...(layers.get(rank) ?? []), n]);
  }
  const visibleKids = (n: MemoryNode) => (collapsed.has(n.id)
    ? [] : (kids.get(n.id) ?? []).filter((k) => visibleSet.has(k.id)));
  // barycenter 多轮排序：下行看父位置、上行看子位置均值，
  // 无邻居的节点保持原位；整轮无变化即停（上限 8 轮防抖动）
  const pos = new Map<string, number>();
  const syncPos = () => {
    // 位置归一化到 0..1，层宽不同时父/子重心才可比
    for (const layer of layers.values()) {
      layer.forEach((n, i) => pos.set(
        n.id, layer.length <= 1 ? 0.5 : i / (layer.length - 1)));
    }
  };
  syncPos();
  const signature = () => [...layers.values()]
    .map((layer) => layer.map((n) => n.id).join(',')).join('|');
  for (let iter = 0; iter < 8; iter++) {
    const before = signature();
    for (let rank = 1; rank <= maxRank; rank++) {
      const layer = layers.get(rank) ?? [];
      const bary = (n: MemoryNode) => {
        const parentId = parentOf.get(n.id);
        return parentId && pos.has(parentId)
          ? pos.get(parentId)! : pos.get(n.id) ?? 0;
      };
      layer.sort((a, b) => bary(a) - bary(b)
        || (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));
      syncPos();
    }
    for (let rank = maxRank - 1; rank >= 0; rank--) {
      const layer = layers.get(rank) ?? [];
      const bary = (n: MemoryNode) => {
        const ks = visibleKids(n);
        return ks.length
          ? ks.reduce((sum, k) => sum + (pos.get(k.id) ?? 0), 0) / ks.length
          : pos.get(n.id) ?? 0;
      };
      layer.sort((a, b) => bary(a) - bary(b)
        || (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));
      syncPos();
    }
    if (signature() === before) break;
  }
  // barycenter 排序必须落到 kids 顺序，assign 才读得到（此前算了不用）
  for (const arr of kids.values()) {
    arr.sort((a, b) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));
  }
  roots.sort((a, b) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));
  // 坐标：子树跨度分层树（父居中于子跨度），不再同层等距居中
  // 把树形抹平；rank 决定主轴层，叶子槽位决定交叉轴。
  const spanMemo = new Map<string, number>();
  const spanOf = (n: MemoryNode): number => {
    const hit = spanMemo.get(n.id);
    if (hit !== undefined) return hit;
    const ks = visibleKids(n);
    const v = ks.length ? ks.reduce((sum, k) => sum + spanOf(k), 0) : 1;
    spanMemo.set(n.id, v); return v;
  };
  const placed = new Map<string, Placed>();
  const treeParent = new Map<string, string>();
  const visible: MemoryNode[] = [];
  const assign = (n: MemoryNode, startSlot: number, depth: number): number => {
    const ks = visibleKids(n);
    let center: number;
    if (!ks.length) center = startSlot + 0.5;
    else {
      let cursor = startSlot; let first = 0; let last = 0;
      ks.forEach((k, i) => {
        const c = assign(k, cursor, depth + 1);
        if (i === 0) first = c;
        last = c; cursor += spanOf(k);
      });
      center = (first + last) / 2;
    }
    const cross = center * pitch.cross;
    const main = depth * pitch.main;
    const cx = dir === 'lr' ? main + PILL_W / 2 : cross;
    const cy = dir === 'lr' ? cross : main + PILL_H / 2;
    placed.set(n.id, { id: n.id, cx, cy, depth, x: cx - PILL_W / 2, y: cy - PILL_H / 2 });
    const parentId = parentOf.get(n.id);
    if (parentId && visibleSet.has(parentId)) treeParent.set(n.id, parentId);
    visible.push(n);
    return center;
  };
  let slotCursor = 0;
  for (const r of roots) {
    if (!visibleSet.has(r.id) || placed.has(r.id)) continue;
    assign(r, slotCursor, 0);
    slotCursor += spanOf(r) + 0.7;
  }
  for (const n of dfsOrder) {
    if (!placed.has(n.id)) { assign(n, slotCursor, 0); slotCursor += spanOf(n) + 0.7; }
  }
  let minX = Infinity; let minY = Infinity;
  let maxX = -Infinity; let maxY = -Infinity;
  for (const q of placed.values()) {
    minX = Math.min(minX, q.x); minY = Math.min(minY, q.y);
    maxX = Math.max(maxX, q.x + PILL_W); maxY = Math.max(maxY, q.y + PILL_H);
  }
  if (!placed.size) { minX = 0; minY = 0; maxX = 0; maxY = 0; }
  for (const q of placed.values()) {
    q.x -= minX; q.y -= minY; q.cx -= minX; q.cy -= minY;
  }
  return {
    placed, visible, kids, treeParent, descCount,
    bounds: { w: maxX - minX, h: maxY - minY }, maxDepth: maxRank,
  };
}

/** 兼容旧口径：节点中心坐标（无折叠） */
export function layoutNodes(
  nodes: MemoryNode[], dir: 'lr' | 'tb',
): Map<string, XY> {
  const { placed } = layoutTree(nodes, dir, new Set());
  return new Map([...placed.values()].map((q) => [q.id, { x: q.cx, y: q.cy }]));
}

interface EdgeSpec { id: string; d: string; onPath: boolean; dim: boolean; color: string; width: number; cross?: boolean; success?: boolean }

/** 连线层 + 层级参考线：与卡片同坐标系，memo 后平移缩放不重绘 */
const EdgeLayer = memo(function EdgeLayer({ edges, bounds, dir, maxDepth, guides: showGuides = true }: {
  edges: EdgeSpec[]; bounds: { w: number; h: number; minX?: number; minY?: number };
  dir: 'lr' | 'tb'; maxDepth: number; guides?: boolean;
}) {
  const pitch = PITCH[dir];
  const guides = Array.from({ length: maxDepth + 1 }, (_, depth) => {
    const main = depth * pitch.main + (dir === 'lr' ? CARD_W / 2 : CARD_H / 2);
    return { depth, main };
  });
  return (
    <svg
      className="tree-edges" width={bounds.w} height={bounds.h}
      style={{ left: bounds.minX ?? 0, top: bounds.minY ?? 0 }}
      viewBox={`${bounds.minX ?? 0} ${bounds.minY ?? 0} ${bounds.w} ${bounds.h}`} aria-hidden="true"
    >
      {showGuides && guides.map(({ depth, main }) => (
        <g key={depth} className="tree-guide">
          {dir === 'lr' ? (
            <>
              <line x1={main} y1={-26} x2={main} y2={bounds.h + 10} />
              <text x={main} y={-34}>第{depth + 1}层</text>
            </>
          ) : (
            <>
              <line x1={-26} y1={main} x2={bounds.w + 10} y2={main} />
              <text x={-34} y={main} className="guide-side">第{depth + 1}层</text>
            </>
          )}
        </g>
      ))}
      {edges.map((e) => (
        <path
          key={e.id}
          className={`gedge${e.onPath ? ' on-path' : ''}${e.dim ? ' dim' : ''}${e.cross ? ' cross' : ''}${e.success ? ' success' : ''}`}
          d={e.d} stroke={e.onPath || e.success ? undefined : e.color}
          strokeWidth={e.onPath || e.success ? undefined : e.width}
        />
      ))}
    </svg>
  );
});

const KIND_SHORT: Record<NodeKind, string> = {
  origin: '起点', goal: '目标', tag: 'TAG', break: '突破点', rag: 'RAG',
  intent: 'Intent', hint: 'Hint', mistake: '记错', manual: '手动',
};

/** 统一尺寸节点卡：黑白底 + 分类色点 + TAG/类型/SLC 一行 */
const NodeCard = memo(function NodeCard(props: {
  node: MemoryNode; tag: number; x: number; y: number; dir: 'lr' | 'tb';
  state: 'sel' | 'path' | 'dim' | 'plain';
  success?: boolean;
  /** Shift 多选中的非主选节点（虚线边框与主选区分） */
  isMulti?: boolean;
  hasKids: boolean; isCollapsed: boolean; hiddenCount: number;
  /** Cairn 小药丸（Dagre 网状）：单行小字，无 meta 行 */
  compact?: boolean;
  onToggle: (id: string) => void;
  onSelect: (id: string) => void;
}) {
  const { node: n, dir } = props;
  const kind = kindClass(n);
  const color = KIND_COLOR[kind].c;
  return (
    <div
      className={`tnode c-${kind} ${props.state}${props.isMulti ? ' multi' : ''}${props.compact ? ' pill' : ''}${props.success ? ' success' : ''}`}
      data-node-id={n.id} role="button" tabIndex={0}
      aria-label={`记忆节点 ${n.title}`}
      title={n.title}
      style={{
        width: props.compact ? PILL_W : CARD_W,
        height: props.compact ? PILL_H : CARD_H,
        transform: `translate(${props.x}px, ${props.y}px)`,
        ['--kind' as string]: color,
      }}
      onDoubleClick={() => { if (props.hasKids) props.onToggle(n.id); }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          props.onSelect(n.id);
        } else if (props.hasKids && (
          (dir === 'lr' && e.key === 'ArrowLeft')
          || (dir === 'tb' && e.key === 'ArrowUp'))) {
          e.preventDefault();
          if (!props.isCollapsed) props.onToggle(n.id);
        } else if (props.hasKids && (
          (dir === 'lr' && e.key === 'ArrowRight')
          || (dir === 'tb' && e.key === 'ArrowDown'))) {
          e.preventDefault();
          if (props.isCollapsed) props.onToggle(n.id);
        }
      }}
    >
      <span
        className={`tnode-dot${kind === 'rag' || kind === 'intent' ? ' dashed' : ''}`}
        style={{
          borderColor: color,
          background: `color-mix(in srgb, ${color} 40%, var(--panel))`,
        }}
      />
      <span className="tnode-main">
        <span className="tnode-title">
          {kind === 'break' && <span className="tnode-star">★</span>}
          {n.title}
          {n.mistake && <span className="tnode-mk" title="曾记错已纠正">!</span>}
        </span>
        {!props.compact && (
          <span className="tnode-meta">
            TAG#{props.tag} · {KIND_SHORT[kind]} · SLC {n.layer || 'L1'}
          </span>
        )}
      </span>
      {props.hasKids && (
        <button
          type="button"
          className={`tnode-toggle ${dir}${props.isCollapsed ? ' collapsed' : ''}`}
          aria-expanded={!props.isCollapsed}
          title={props.isCollapsed
            ? `展开子树（${props.hiddenCount} 个节点）` : '折叠子树'}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); props.onToggle(n.id); }}
          onDoubleClick={(e) => e.stopPropagation()}
        >{props.isCollapsed ? `+${props.hiddenCount}` : '−'}</button>
      )}
    </div>
  );
});

type LayoutMode = 'dagre-tb' | 'dagre-lr' | 'tree-lr' | 'tree-tb';

export function GraphCanvas({
  nodes, selectedId, onSelect, onClearSelection, multiSelectedIds,
  replayVisibleIds, active = true, sessionId, successIds, successEdges,
}: {
  successIds?: ReadonlySet<string>;
  /** 支撑→GOAL 虚拟红边（U3：GOAL parent 只挂首个支撑） */
  successEdges?: { from: string; to: string }[];
  nodes: MemoryNode[];
  /** 节点拖拽位置按会话持久化 */
  sessionId?: string | null;
  selectedId?: string | null;
  /** shift=true 为 Shift+点击多选（键盘 Enter 恒为单选） */
  onSelect?: (id: string, opts?: { shift: boolean }) => void;
  /** 单击空白：清选中/多选，全部节点恢复发光 */
  onClearSelection?: () => void;
  multiSelectedIds?: ReadonlySet<string>;
  /** 回放模式：只渲染已显现节点（布局仍按全集算，位置不跳）；null=正常 */
  replayVisibleIds?: ReadonlySet<string> | null;
  /** 控制台是否打开：关着时不劫持 Ctrl +/−/0 */
  active?: boolean;
}) {
  // 仿石堆 Cairn 默认 Dagre↓ 分层布局
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('dagre-tb'); // Cairn 截图：默认 Dagre↓ 小节点网状
  const dir: 'lr' | 'tb' = layoutMode.endsWith('tb') ? 'tb' : 'lr';
  const isDagre = layoutMode.startsWith('dagre');
  const nodeW = isDagre ? PILL_W : CARD_W;
  const nodeH = isDagre ? PILL_H : CARD_H;
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  // 成功链节点被折叠藏住时展开其祖先，红线不断链（U3）；
  // 成功集变化时才展开，不与用户手动折叠反复打架
  const successKeyRef = useRef('');
  useEffect(() => {
    if (!successIds?.size) return;
    const successKey = [...successIds].sort().join('|');
    if (successKey === successKeyRef.current) return;
    successKeyRef.current = successKey;
    const byId2 = new Map(nodes.map((n) => [n.id, n]));
    const expand = new Set<string>();
    for (const id of successIds) {
      let cur = byId2.get(id)?.parent ?? null;
      const seen = new Set<string>();
      while (cur && !seen.has(cur)) {
        seen.add(cur);
        expand.add(cur);
        cur = byId2.get(cur)?.parent ?? null;
      }
    }
    setCollapsed((prev) => {
      if (![...expand].some((id) => prev.has(id))) return prev;
      const next = new Set(prev);
      for (const id of expand) next.delete(id);
      return next;
    });
  }, [successIds, nodes]);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const wrapRef = useRef<HTMLDivElement>(null);
  const layout = useMemo(
    () => (layoutMode.startsWith('dagre')
      ? layoutDagre(nodes, dir, collapsed)
      : layoutTree(nodes, dir, collapsed)),
    [nodes, layoutMode, dir, collapsed]);
  // 节点可拖拽移动：偏移按会话存本机，拖父节点整棵子树跟随
  const posKey = `memchain.node-pos.${sessionId || 'default'}.${layoutMode}`;
  const loadOffsets = (): Record<string, XY> => {
    try {
      const raw = JSON.parse(localStorage.getItem(posKey) || '{}') as Record<string, unknown>;
      const out: Record<string, XY> = {};
      for (const [id, v] of Object.entries(raw)) {
        const o = v as { x?: unknown; y?: unknown };
        if (Number.isFinite(o?.x) && Number.isFinite(o?.y)) out[id] = { x: o.x as number, y: o.y as number };
      }
      return out;
    } catch { return {}; }
  };
  const [offsets, setOffsets] = useState<Record<string, XY>>(loadOffsets);
  useEffect(() => { setOffsets(loadOffsets()); }, [posKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const saveOffsets = (next: Record<string, XY>) => {
    setOffsets(next);
    try { localStorage.setItem(posKey, JSON.stringify(next)); } catch { /* 忽略 */ }
  };
  // 有效坐标 = 树布局 + 自身与祖先偏移（子树跟随），归一化防负坐标裁剪
  const eff = useMemo(() => {
    const placed = new Map<string, Placed>();
    const acc = new Map<string, XY>();
    const ordered = [...layout.visible].sort((a, b) =>
      (layout.placed.get(a.id)?.depth ?? 0) - (layout.placed.get(b.id)?.depth ?? 0));
    for (const n of ordered) {
      const q = layout.placed.get(n.id)!;
      const parentId = layout.treeParent.get(n.id);
      const pa = parentId ? acc.get(parentId) ?? { x: 0, y: 0 } : { x: 0, y: 0 };
      const own = offsets[n.id] ?? { x: 0, y: 0 };
      const a = { x: pa.x + own.x, y: pa.y + own.y };
      acc.set(n.id, a);
      placed.set(n.id, { ...q, x: q.x + a.x, y: q.y + a.y, cx: q.cx + a.x, cy: q.cy + a.y });
    }
    // 不归一化：拖向左/上时节点跟手（世界坐标可为负，画布可平移）
    let minX = 0; let minY = 0;
    let maxX = layout.bounds.w; let maxY = layout.bounds.h;
    for (const q of placed.values()) {
      minX = Math.min(minX, q.x); minY = Math.min(minY, q.y);
      maxX = Math.max(maxX, q.x + nodeW); maxY = Math.max(maxY, q.y + nodeH);
    }
    return { placed, bounds: { w: maxX - minX, h: maxY - minY, minX, minY } };
  }, [layout, offsets, nodeW, nodeH]);
  const tagOf = useMemo(() => tagIndexMap(nodes), [nodes]);
  // 高亮口径与展示树一致（虚拟分支时原始父链会整图变灰/断边）
  const path = useMemo(() => {
    const out = new Set<string>();
    let cur: string | null | undefined = selectedId;
    while (cur && !out.has(cur)) { out.add(cur); cur = layout.treeParent.get(cur); }
    return out;
  }, [layout, selectedId]);

  // ---- 视图动画（Fit/按钮缩放/定位选中项共用，手动操作即取消） ----
  const animRef = useRef(0);
  const cancelAnim = () => cancelAnimationFrame(animRef.current);
  const animateTo = (target: { x: number; y: number; k: number }) => {
    cancelAnim();
    const from = viewRef.current;
    if (Math.abs(from.x - target.x) < 0.5 && Math.abs(from.y - target.y) < 0.5
      && Math.abs(from.k - target.k) < 0.001) { setView(target); return; }
    const t0 = performance.now();
    const step = (t: number) => {
      const p = Math.max(0, Math.min(1, (t - t0) / 280));
      const e = 1 - (1 - p) ** 3;
      setView({
        x: from.x + (target.x - from.x) * e,
        y: from.y + (target.y - from.y) * e,
        k: from.k + (target.k - from.k) * e,
      });
      if (p < 1) animRef.current = requestAnimationFrame(step);
    };
    animRef.current = requestAnimationFrame(step);
  };
  useEffect(() => cancelAnim, []);

  const fitTarget = () => {
    const el = wrapRef.current;
    const w = size.w || el?.clientWidth || 0;
    const h = size.h || el?.clientHeight || 0;
    const { bounds } = eff;
    if (!w || !h || !bounds.w) return { x: 0, y: 0, k: 1 };
    const padX = 64; const padTop = 76; const padBottom = 44;
    // 可读下限 0.5：节点再多也不缩成看不清，超出部分平移查看
    const k = Math.max(0.5, Math.min(1.05,
      (w - padX * 2) / bounds.w, (h - padTop - padBottom) / bounds.h));
    const minX = (bounds as { minX?: number }).minX ?? 0;
    const minY = (bounds as { minY?: number }).minY ?? 0;
    return {
      k,
      x: (w - bounds.w * k) / 2 - minX * k,
      y: padTop + Math.max(0, (h - padTop - padBottom - bounds.h * k) / 2) - minY * k,
    };
  };
  const fitRef = useRef(fitTarget);
  fitRef.current = fitTarget;

  // 自动 Fit：首次/方向/节点数/折叠/窗口变化时适配；
  // 手动平移缩放后转手动，点 Fit 恢复自动。
  const [autoFit, setAutoFit] = useState(true);
  const autoFitRef = useRef(true);
  const markManual = () => {
    if (!autoFitRef.current) return;
    autoFitRef.current = false;
    setAutoFit(false);
  };
  const restoreAutoFit = () => {
    autoFitRef.current = true;
    setAutoFit(true);
    animateTo(fitRef.current());
  };
  const firstFitRef = useRef(true);
  useEffect(() => {
    if (!autoFitRef.current || !size.w) return;
    if (firstFitRef.current) {
      firstFitRef.current = false;
      setView(fitRef.current()); // 首帧直接就位，不从左上角飞入
    } else animateTo(fitRef.current());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutMode, nodes.length, collapsed, size]);
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
    });
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const toggle = useCallback((id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const select = useCallback(
    (id: string) => onSelectRef.current?.(id, { shift: false }), []);

  // 选中项被折叠藏住时展开祖先；从侧栏选中且不在视口内时平移定位
  const prevSelectedRef = useRef(selectedId ?? null);
  useEffect(() => {
    const prev = prevSelectedRef.current;
    prevSelectedRef.current = selectedId ?? null;
    if (!selectedId || prev === selectedId) return;
    const hiddenBy = [...path].filter(
      (id) => id !== selectedId && collapsed.has(id));
    if (hiddenBy.length) {
      setCollapsed((cur) => {
        const next = new Set(cur);
        for (const id of hiddenBy) next.delete(id);
        return next;
      });
      return; // 展开后布局变化，自动 Fit 或手动 Fit 再定位
    }
    const q = eff.placed.get(selectedId);
    if (!q || !size.w || autoFitRef.current) return;
    const v = viewRef.current;
    const sx = q.cx * v.k + v.x;
    const sy = q.cy * v.k + v.y;
    if (sx < 40 || sy < 70 || sx > size.w - 40 || sy > size.h - 40) {
      animateTo({
        k: Math.max(v.k, 0.55),
        x: size.w / 2 - q.cx * Math.max(v.k, 0.55),
        y: size.h / 2 - q.cy * Math.max(v.k, 0.55),
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  // ---- 平移 / 缩放 / 点选 / 双指 ----
  const pointersRef = useRef(new Map<number, XY>());
  const dragRef = useRef<{
    sx: number; sy: number; vx: number; vy: number;
    nodeId: string | null; moved: boolean;
    pinch?: { dist: number; cx: number; cy: number; view: typeof view };
  } | null>(null);
  const zoomAt = (cx: number, cy: number, factor: number) => {
    const v = viewRef.current;
    const k = Math.min(2.2, Math.max(0.12, v.k * factor));
    setView({ k, x: cx - (cx - v.x) * (k / v.k), y: cy - (cy - v.y) * (k / v.k) });
  };
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    // 捕获阶段挂 window：Ctrl+滚轮在控制台任何位置（画布/工具条/
    // 侧栏）都只缩放图谱，绝不上下滚动、也不触发 WebView 页面缩放；
    // 冒泡阶段挂画布会被子元素滚动/浏览器手势先吃掉（Avery 实机）。
    // 普通滚轮只在画布上平移，侧栏照常滚动看详情。
    const onWheel = (e: WheelEvent) => {
      const t = e.target as HTMLElement;
      if (!t.closest?.('#graphWrap')) return;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
      if (e.ctrlKey || e.metaKey) {
        if (t.closest('input,textarea,select,[contenteditable="true"]')) return;
        e.preventDefault();
        e.stopPropagation();
        cancelAnim();
        markManual();
        const rect = el.getBoundingClientRect();
        // 以指针为中心缩放（石堆口径）；指针在侧栏时锚点钳回画布内
        const cx = Math.min(Math.max(e.clientX - rect.left, 0), rect.width);
        const cy = Math.min(Math.max(e.clientY - rect.top, 0), rect.height);
        zoomAt(cx, cy, Math.exp(-e.deltaY * unit * 0.0035));
      } else if (t.closest('#graphCanvas') && !t.closest('#graphTools')) {
        e.preventDefault();
        cancelAnim();
        markManual();
        setView((v) => ({ ...v, x: v.x - e.deltaX * unit, y: v.y - e.deltaY * unit }));
      }
    };
    window.addEventListener('wheel', onWheel, { passive: false, capture: true });
    return () => window.removeEventListener('wheel', onWheel, { capture: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if ((e.target as HTMLElement).closest('#graphTools')) return;
    cancelAnim();
    (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const card = (e.target as HTMLElement).closest<HTMLElement>('[data-node-id]');
    if (pointersRef.current.size === 2) {
      const [a, b] = [...pointersRef.current.values()];
      const rect = wrapRef.current!.getBoundingClientRect();
      dragRef.current = {
        sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y,
        nodeId: null, moved: true,
        pinch: {
          dist: Math.hypot(a.x - b.x, a.y - b.y),
          cx: (a.x + b.x) / 2 - rect.left, cy: (a.y + b.y) / 2 - rect.top,
          view: viewRef.current,
        },
      };
    } else {
      dragRef.current = {
        sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y,
        nodeId: card?.dataset.nodeId ?? null, moved: false,
      };
    }
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const d = dragRef.current;
    if (!d || !pointersRef.current.has(e.pointerId)) return;
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (d.pinch && pointersRef.current.size >= 2) {
      const [a, b] = [...pointersRef.current.values()];
      const rect = wrapRef.current!.getBoundingClientRect();
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const cx = (a.x + b.x) / 2 - rect.left;
      const cy = (a.y + b.y) / 2 - rect.top;
      const v0 = d.pinch.view;
      const k = Math.min(2.2, Math.max(0.12, v0.k * (dist / d.pinch.dist)));
      markManual();
      setView({
        k,
        x: cx - (d.pinch.cx - v0.x) * (k / v0.k),
        y: cy - (d.pinch.cy - v0.y) * (k / v0.k),
      });
      return;
    }
    const dx = e.clientX - d.sx;
    const dy = e.clientY - d.sy;
    if (!d.moved && Math.hypot(dx, dy) < 4) return;
    d.moved = true;
    markManual();
    if (d.nodeId) {
      // 拖节点：按缩放换算到世界坐标，子树跟随（祖先偏移累加）
      const k = viewRef.current.k;
      const nodeId = d.nodeId;
      const lx = (d as { lx?: number }).lx ?? d.sx;
      const ly = (d as { ly?: number }).ly ?? d.sy;
      (d as { lx?: number }).lx = e.clientX;
      (d as { ly?: number }).ly = e.clientY;
      setOffsets((prev) => {
        const cur = prev[nodeId] ?? { x: 0, y: 0 };
        return { ...prev, [nodeId]: {
          x: cur.x + (e.clientX - lx) / k, y: cur.y + (e.clientY - ly) / k } };
      });
      return;
    }
    setView((v) => ({ ...v, x: d.vx + dx, y: d.vy + dy }));
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = dragRef.current;
    pointersRef.current.delete(e.pointerId);
    if (!d) return;
    if (pointersRef.current.size === 0) {
      if (d.moved && d.nodeId) {
        setOffsets((prev) => {
          try { localStorage.setItem(posKey, JSON.stringify(prev)); } catch { /* 忽略 */ }
          return prev;
        });
      }
      if (!d.moved && d.nodeId) onSelect?.(d.nodeId, { shift: e.shiftKey });
      else if (!d.moved && !d.nodeId) onClearSelection?.();
      dragRef.current = null;
    } else if (d.pinch) {
      // 双指松一指：以剩余手指为新起点继续平移，不跳
      const [rest] = [...pointersRef.current.values()];
      dragRef.current = {
        sx: rest.x, sy: rest.y, vx: viewRef.current.x, vy: viewRef.current.y,
        nodeId: null, moved: true,
      };
    }
  };

  // Ctrl/Cmd + + / − 缩放、Ctrl/Cmd + 0 适配全图（控制台打开时）
  const activeRef = useRef(active);
  activeRef.current = active;
  const zoomByRef = useRef<(f: number) => void>(() => {});
  const fitRef2 = useRef(restoreAutoFit);
  fitRef2.current = restoreAutoFit;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!activeRef.current) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const el = e.target as HTMLElement | null;
      if (el?.closest('input,textarea,select,[contenteditable="true"]')) return;
      if (e.key === '+' || e.key === '=') {
        e.preventDefault(); e.stopPropagation(); zoomByRef.current(1.25);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault(); e.stopPropagation(); zoomByRef.current(0.8);
      } else if (e.key === '0') {
        e.preventDefault(); e.stopPropagation(); fitRef2.current();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  const zoomBy = (f: number) => {
    markManual();
    const v = viewRef.current;
    const cx = (size.w || 600) / 2;
    const cy = (size.h || 400) / 2;
    const k = Math.min(2.2, Math.max(0.12, v.k * f));
    animateTo({ k, x: cx - (cx - v.x) * (k / v.k), y: cy - (cy - v.y) * (k / v.k) });
  };
  zoomByRef.current = zoomBy;

  // ---- 可见集裁剪（节点多时只渲染视口内 + 边距） ----
  const cull = layout.visible.length > 140 && size.w > 0;
  const viewRect = cull ? {
    x0: (-view.x) / view.k - 340, y0: (-view.y) / view.k - 340,
    x1: (size.w - view.x) / view.k + 340, y1: (size.h - view.y) / view.k + 340,
  } : null;
  const inView = (q: Placed) => !viewRect
    || (q.x + nodeW >= viewRect.x0 && q.x <= viewRect.x1
      && q.y + nodeH >= viewRect.y0 && q.y <= viewRect.y1);
  const rendered = layout.visible.filter((n) =>
    (!replayVisibleIds || replayVisibleIds.has(n.id))
    && inView(eff.placed.get(n.id)!));
  const renderedIds = useMemo(
    () => new Set(rendered.map((n) => n.id)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [layout, eff, replayVisibleIds, viewRect?.x0, viewRect?.y0, viewRect?.x1, viewRect?.y1]);
  const edges = useMemo<EdgeSpec[]>(() => {
    const out: EdgeSpec[] = [];
    for (const n of layout.visible) {
      const parentId = layout.treeParent.get(n.id);
      if (!parentId) continue;
      if (replayVisibleIds
        && (!replayVisibleIds.has(n.id) || !replayVisibleIds.has(parentId))) continue;
      if (cull && !renderedIds.has(n.id) && !renderedIds.has(parentId)) continue;
      const a = eff.placed.get(parentId)!;
      const b = eff.placed.get(n.id)!;
      const onPath = (path.has(n.id) && path.has(parentId))
        || (!!multiSelectedIds?.has(n.id) && !!multiSelectedIds?.has(parentId));
      let d: string;
      if (isDagre) {
        // 分层树状：父底边到子顶边贝塞尔（横向为右边到左边）
        if (dir === 'tb') {
          const y0 = a.y + PILL_H; const y1 = b.y;
          const my = Math.max(22, (y1 - y0) / 2);
          d = `M${a.cx},${y0} C${a.cx},${y0 + my} ${b.cx},${y1 - my} ${b.cx},${y1}`;
        } else {
          const x0 = a.x + PILL_W; const x1 = b.x;
          const mx = Math.max(26, (x1 - x0) / 2);
          d = `M${x0},${a.cy} C${x0 + mx},${a.cy} ${x1 - mx},${b.cy} ${x1},${b.cy}`;
        }
      } else if (dir === 'lr') {
        // 树状链接：父边出线 → 中线竖脊 → 分支入子（直角折线）
        const x0 = a.x + CARD_W; const y0 = a.cy;
        const x1 = b.x; const y1 = b.cy;
        const mx = x0 + Math.max(18, (x1 - x0) / 2);
        d = `M${x0},${y0} H${mx} V${y1} H${x1}`;
      } else {
        const x0 = a.cx; const y0 = a.y + CARD_H;
        const x1 = b.cx; const y1 = b.y;
        const my = y0 + Math.max(18, (y1 - y0) / 2);
        d = `M${x0},${y0} V${my} H${x1} V${y1}`;
      }
      out.push({
        id: n.id, d, onPath,
        success: !!successIds?.has(n.id) && !!successIds?.has(parentId),
        color: KIND_COLOR[kindClass(n)].c,
        width: isDagre ? 1.35 : 1.2 + Math.min(100, n.score ?? 50) / 55,
        dim: (!!selectedId || !!multiSelectedIds?.size) && !onPath
          && !(successIds?.has(n.id) && successIds?.has(parentId)),
      });
    }
    // 支撑→GOAL 虚拟红边（U3）：GOAL 树 parent 只挂第一个
    // 支撑，其余支撑靠虚拟边连到 GOAL，成功红线整条连通
    if (successEdges?.length) {
      const visibleIds = new Set(layout.visible.map((n) => n.id));
      for (const e of successEdges) {
        if (!visibleIds.has(e.from) || !visibleIds.has(e.to)) continue;
        if (replayVisibleIds
          && (!replayVisibleIds.has(e.from) || !replayVisibleIds.has(e.to)))
          continue;
        if (cull && !renderedIds.has(e.from) && !renderedIds.has(e.to))
          continue;
        const a = eff.placed.get(e.from)!;
        const b = eff.placed.get(e.to)!;
        let d: string;
        if (isDagre) {
          if (dir === 'tb') {
            const y0 = a.y + PILL_H; const y1 = b.y;
            const my = Math.max(22, (y1 - y0) / 2);
            d = `M${a.cx},${y0} C${a.cx},${y0 + my} ${b.cx},${y1 - my} ${b.cx},${y1}`;
          } else {
            const x0 = a.x + PILL_W; const x1 = b.x;
            const mx = Math.max(26, (x1 - x0) / 2);
            d = `M${x0},${a.cy} C${x0 + mx},${a.cy} ${x1 - mx},${b.cy} ${x1},${b.cy}`;
          }
        } else if (dir === 'lr') {
          const x0 = a.x + CARD_W; const y0 = a.cy;
          const x1 = b.x; const y1 = b.cy;
          const mx = x0 + Math.max(18, (x1 - x0) / 2);
          d = `M${x0},${y0} H${mx} V${y1} H${x1}`;
        } else {
          const x0 = a.cx; const y0 = a.y + CARD_H;
          const x1 = b.cx; const y1 = b.y;
          const my = y0 + Math.max(18, (y1 - y0) / 2);
          d = `M${x0},${y0} V${my} H${x1} V${y1}`;
        }
        out.push({
          id: `success-${e.from}-${e.to}`, d, onPath: false,
          success: true, color: '#e5484d', width: 2, dim: false,
        });
      }
    }
    // Cairn 网状交叉边：共享 TAG/语义键的节点间语义关联细线
    // （每节点最多 3 条、总量封顶，防糊成一团）
    if (isDagre) {
      const byKey = new Map<string, string[]>();
      for (const n of layout.visible) {
        for (const k of [...new Set([...n.tags, ...n.keys])]) {
          const key = k.trim().toLowerCase();
          if (key.length < 2) continue;
          byKey.set(key, [...(byKey.get(key) ?? []), n.id]);
        }
      }
      const seenPair = new Set<string>();
      const perNode = new Map<string, number>();
      let crossCount = 0;
      for (const ids of byKey.values()) {
        if (ids.length < 2 || ids.length > 12) continue;
        for (let i = 0; i < ids.length && crossCount < 400; i++) {
          for (let j = i + 1; j < ids.length && crossCount < 400; j++) {
            const [u, v] = [ids[i], ids[j]];
            if (u === v) continue;
            const pair = u < v ? `${u}|${v}` : `${v}|${u}`;
            if (seenPair.has(pair)) continue;
            if (layout.treeParent.get(u) === v
              || layout.treeParent.get(v) === u) continue;
            if ((perNode.get(u) ?? 0) >= 3 || (perNode.get(v) ?? 0) >= 3) continue;
            if (replayVisibleIds
              && (!replayVisibleIds.has(u) || !replayVisibleIds.has(v))) continue;
            seenPair.add(pair);
            perNode.set(u, (perNode.get(u) ?? 0) + 1);
            perNode.set(v, (perNode.get(v) ?? 0) + 1);
            const a = eff.placed.get(u)!;
            const b = eff.placed.get(v)!;
            out.push({
              id: `cross-${pair}`, cross: true,
              d: `M${a.cx},${a.cy} Q${(a.cx + b.cx) / 2},${Math.min(a.cy, b.cy) - 26} ${b.cx},${b.cy}`,
              onPath: path.has(u) && path.has(v),
              color: 'var(--muted)', width: 0.7,
              dim: !!selectedId && !(path.has(u) && path.has(v)),
            });
            crossCount++;
          }
        }
      }
    }
    return out;
  }, [layout, eff, dir, isDagre, path, selectedId, multiSelectedIds, replayVisibleIds, cull, renderedIds, successIds, successEdges]);

  if (!nodes.length) {
    return (
      <div id="graphCanvas" ref={wrapRef}>
        <div className="empty" style={{ marginTop: 80 }}>
          <div className="ring-lg" />暂无记忆节点<br />
          对话后自动沉淀为 TAG 链，图谱在这里展开
        </div>
      </div>
    );
  }
  const deepIds = layout.visible
    .filter((n) => (layout.placed.get(n.id)?.depth ?? 0) >= 1
      && (layout.kids.get(n.id)?.length ?? 0) > 0 && !collapsed.has(n.id))
    .map((n) => n.id);
  return (
    <div
      id="graphCanvas" ref={wrapRef}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove}
      onPointerUp={onPointerUp} onPointerCancel={onPointerUp}
    >
      <div id="graphTools">
        <McSelect
          value={layoutMode} aria-label="布局方式" title="布局方式（Dagre 为分层布局）"
          onChange={(v) => setLayoutMode(v as LayoutMode)}
          options={[
            { value: 'dagre-tb', label: 'Dagre ↓' },
            { value: 'dagre-lr', label: 'Dagre →' },
            { value: 'tree-lr', label: '横向树' },
            { value: 'tree-tb', label: '纵向树' },
          ]}
        />
        <button
          className={`chip-btn${autoFit ? ' on' : ''}`} aria-pressed={autoFit}
          title={autoFit
            ? '自动适配已开启：节点/折叠/窗口变化时自动 Fit，手动平移缩放后暂停'
            : '适配视图：整棵树缩放进画布并恢复自动适配'}
          onClick={restoreAutoFit}
        >Fit</button>
        <button
          className="chip-btn" disabled={!collapsed.size}
          title="展开全部折叠的子树"
          onClick={() => setCollapsed(new Set())}
        >展开全部</button>
        <button
          className="chip-btn" disabled={!deepIds.length}
          title="只看前两层，深层子树折叠（点节点旁 +N 逐个展开）"
          onClick={() => setCollapsed((prev) => new Set([...prev, ...deepIds]))}
        >只看两层</button>
        <button className="chip-btn" aria-label="放大图谱" title="放大"
          onClick={() => zoomBy(1.25)}>＋</button>
        <button className="chip-btn" aria-label="缩小图谱" title="缩小"
          onClick={() => zoomBy(0.8)}>－</button>
        <span className="graph-zoom">{Math.round(view.k * 100)}%</span>
        {!!Object.keys(offsets).length && (
          <button className="chip-btn" title="清除拖拽位置，恢复树状布局"
            onClick={() => saveOffsets({})}>复位节点</button>
        )}
        <span className="graph-hint">
          拖节点移动子树 · 滚轮平移 · Ctrl+滚轮缩放 · 点节点看祖先链 · Shift+点击多选 · 单击空白恢复全部 · 双击折叠/展开
        </span>
      </div>
      <div
        className="tree-world"
        style={{
          width: eff.bounds.w, height: eff.bounds.h,
          transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})`,
        }}
      >
        <EdgeLayer
          edges={edges} bounds={eff.bounds}
          dir={dir} maxDepth={layout.maxDepth} guides={!isDagre}
        />
        {rendered.map((n) => {
          const q = eff.placed.get(n.id)!;
          return (
            <NodeCard
              key={n.id} node={n} tag={tagOf.get(n.id) ?? 0}
              x={q.x} y={q.y} dir={dir}
              state={n.id === selectedId || multiSelectedIds?.has(n.id) ? 'sel'
                : path.has(n.id) ? 'path'
                  : selectedId || multiSelectedIds?.size ? 'dim' : 'plain'}
              success={!!successIds?.has(n.id)}
              isMulti={!!multiSelectedIds?.has(n.id) && n.id !== selectedId}
              hasKids={(layout.kids.get(n.id)?.length ?? 0) > 0}
              isCollapsed={collapsed.has(n.id)}
              hiddenCount={layout.descCount.get(n.id) ?? 0}
              onToggle={toggle} onSelect={select} compact={isDagre}
            />
          );
        })}
      </div>
    </div>
  );
}


export interface ChainConsoleProps {
  /** 当前会话 id：切换时清跨会话残留（删除确认/Hint/语义草稿等） */
  sessionId?: string | null;
  /** 关闭时常驻挂载但隐藏：节点编辑草稿/Hint/语义指令不因返回对话丢失 */
  open?: boolean;
  nodes: MemoryNode[];
  models: ModelOption[];
  selectedId?: string | null;
  sessionTitle?: string;
  goal?: string;
  onBack?: () => void;
  onNotice?: (text: string) => void;
  onSelectNode?: (id: string | null) => void;
  onSemanticEdit?: SemanticEditBoxProps['onSubmit'];
  onExportSnapshot?: () => void;
  /** 过程播报事件（与对话进度流同一 trace 源，同步渲染） */
  narrationEvents?: TraceEventLike[];
  narrationStartedAt?: number;
  narrationLive?: boolean;
  /** U1 本轮绑定：轮次键/标签（本轮实时·上一轮）/等待首帧 */
  narrationRoundKey?: string;
  narrationRoundLabel?: string;
  narrationWaiting?: boolean;
  /** WP 生成：最新黑板快照 + 本对话消息轨迹 + 导出落盘 */
  board?: BoardSnapshot | null;
  messages?: Message[];
  onExportWriteup?: (filename: string, markdown: string) =>
    Promise<string | null>;
  /** 一键导出诊断日志（单文件 JSON，脱敏） */
  onExportDiag?: () => void;
  onCreateNode?: (args: {
    title: string; body?: string; kind?: string; parent?: string | null;
  }) => Promise<boolean>;
  onUpdateNode?: (id: string, patch: {
    title?: string; body?: string; kind?: string;
  }) => Promise<boolean>;
  onDeleteNode?: (id: string) => Promise<boolean>;
}

/** 快照（localStorage，按会话隔离）：只存恢复能写回的字段
 * （标题/内容/类型/父节点），恢复走 onUpdateNode/onCreateNode。 */
interface ChainSnapshot {
  savedAt: number;
  nodes: {
    id: string; title: string; body: string; kind: string;
    parent: string | null;
  }[];
}
const snapshotKey = (sessionId: string) =>
  `memchain.chain-snapshot.${sessionId}`;
function readChainSnapshot(sessionId: string): ChainSnapshot | null {
  try {
    const raw = localStorage.getItem(snapshotKey(sessionId));
    if (!raw) return null;
    const data = JSON.parse(raw) as Partial<ChainSnapshot>;
    if (!Array.isArray(data.nodes)) return null;
    const nodes = data.nodes.filter((n) => n
      && typeof n.id === 'string' && typeof n.title === 'string'
      && typeof n.body === 'string' && typeof n.kind === 'string')
      .map((n) => ({
        id: n.id, title: n.title, body: n.body, kind: n.kind,
        parent: typeof n.parent === 'string' ? n.parent : null,
      }));
    return {
      savedAt: typeof data.savedAt === 'number' ? data.savedAt : 0,
      nodes,
    };
  } catch { return null; }
}

export default function ChainConsole(p: ChainConsoleProps) {
  const [tableOpen, setTableOpen] = useState(false);
  const [wpOpen, setWpOpen] = useState(false);
  const [sideTab, setSideTab] = useState<
    'detail' | 'narration' | 'hints' | 'mistakes' | 'log'>('detail');
  const [hintText, setHintText] = useState('');
  const hintInputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  // Shift 多选（图谱点选；普通点击/键盘单选清空）
  const [multiIds, setMultiIds] = useState<string[]>([]);
  // 回放：null=未回放；step=已显现节点数（按 created 顺序）
  const [replayStep, setReplayStep] = useState<number | null>(null);
  const [replayPlaying, setReplayPlaying] = useState(false);
  // 快照/恢复：恢复需两步确认
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [snapshotInfo, setSnapshotInfo] = useState<
    { savedAt: number; count: number } | null>(null);
  // 切会话清残留（渲染期调整，首帧就不串）：删除确认/Hint/编辑错误
  // 是上一会话的，带过去可能误删本会话节点或把 Hint 注入错会话。
  // 语义草稿靠下方 SemanticEditBox 的 key 按会话重挂隔离；
  // 节点编辑草稿按「会话:节点」键隔离，切回原会话还在。
  const [prevSessionId, setPrevSessionId] = useState(p.sessionId ?? null);
  if (prevSessionId !== (p.sessionId ?? null)) {
    setPrevSessionId(p.sessionId ?? null);
    setConfirmDelete(false);
    setHintText('');
    setEditError(null);
    setTableOpen(false);
    setMultiIds([]);
    setReplayStep(null); // 切会话退出回放
    setReplayPlaying(false);
    setConfirmRestore(false);
  }
  // Esc 返回对话（纵横表打开时其 capture 先关表）；
  // 正在输入 Hint/语义指令/节点编辑时 Esc 只失焦，不退出控制台丢草稿
  useEscape(() => {
    const el = document.activeElement as HTMLElement | null;
    if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA'
      || el.tagName === 'SELECT' || el.isContentEditable)) {
      el.blur();
      return;
    }
    p.onBack?.();
  }, { enabled: p.open !== false && !tableOpen && !wpOpen, capture: true });
  // 节点编辑草稿按节点存：改到一半点别的节点再回来，
  // 未保存改动还在，不无声丢弃（保存成功后清该节点草稿）
  type NodeDraft = { id: string; title: string; body: string; kind: string };
  // 节点编辑草稿落 localStorage（第9轮）：崩溃/重启后未保存
  // 改动还在，不只活在组件 state 里。封顶最近 50 条防膨胀。
  const [editDrafts, setEditDrafts] = useState<Record<string, NodeDraft>>(() => {
    try {
      const raw = JSON.parse(
        localStorage.getItem('memchain-node-drafts-v1') || '{}') as
        Record<string, NodeDraft>;
      const out: Record<string, NodeDraft> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v.id === 'string' && typeof v.title === 'string'
          && typeof v.body === 'string' && typeof v.kind === 'string')
          out[k] = v;
      }
      return out;
    } catch { return {}; }
  });
  useEffect(() => {
    try {
      const entries = Object.entries(editDrafts).slice(-50);
      localStorage.setItem('memchain-node-drafts-v1',
        JSON.stringify(Object.fromEntries(entries)));
    } catch { /* 存不了只影响重启恢复 */ }
  }, [editDrafts]);
  const draftKey = (id: string) => `${p.sessionId ?? ''}:${id}`;
  const setEdit = (d: NodeDraft) =>
    setEditDrafts((prev) => ({ ...prev, [draftKey(d.id)]: d }));
  const sel = p.nodes.find((n) => n.id === p.selectedId) ?? null;
  const hints = p.nodes.filter((n) => n.kind.includes('Hint'));
  const success = useMemo(
    () => successLinks(p.nodes, p.board), [p.nodes, p.board]);
  const successIds = success.ids;
  const mistakes = p.nodes.filter((n) => n.mistake || n.kind.includes('记错'));
  const tagOf = tagIndexMap(p.nodes);
  /** 点任意节点（图谱/树/Hints/记错本/Log）都同步切到详情页签看该节点 */
  useEffect(() => {
    if (p.open !== false) return;
    const el = document.activeElement as HTMLElement | null;
    if (el?.closest('#graphWrap')) el.blur();
    setReplayStep(null); // 关闭控制台退出回放，定时器随之清理
    setReplayPlaying(false);
  }, [p.open]);
  const validMultiIds = multiIds.filter(
    (id) => p.nodes.some((n) => n.id === id));
  const multiSet = useMemo(() => new Set(validMultiIds),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [JSON.stringify(validMultiIds)]);
  const selectNode = (id: string) => {
    setMultiIds([]); // 普通点击单选，清多选
    p.onSelectNode?.(id);
    setSideTab('detail');
    setConfirmDelete(false);
    setEditError(null);
  };
  /** 单击画布空白：清选中与多选，全部节点恢复发光 */
  const clearSelection = () => {
    setMultiIds([]);
    setConfirmDelete(false);
    setEditError(null);
    p.onSelectNode?.(null);
  };
  /** 图谱点选：Shift+点击多选（再点已选节点取消它），普通点击单选 */
  const selectFromGraph = (id: string, opts?: { shift: boolean }) => {
    if (!opts?.shift) { selectNode(id); return; }
    setSideTab('detail');
    setConfirmDelete(false);
    setEditError(null);
    if (validMultiIds.includes(id)) {
      const next = validMultiIds.filter((x) => x !== id);
      setMultiIds(next);
      if (p.selectedId === id && next.length) {
        p.onSelectNode?.(next[next.length - 1]);
      }
      return;
    }
    const base = validMultiIds.length ? validMultiIds
      : p.selectedId && p.selectedId !== id
        && p.nodes.some((n) => n.id === p.selectedId) ? [p.selectedId] : [];
    setMultiIds([...base, id]);
    p.onSelectNode?.(id);
  };
  // 事实/意图计数（仿石堆 Cairn 顶栏）：事实=起点/TAG/RAG/突破/记错/手动，
  // 意图=Intent/目标/Hint；两类合起来即总数
  const factCount = p.nodes.filter((n) => {
    const k = kindClass(n);
    return k === 'origin' || k === 'tag' || k === 'rag'
      || k === 'break' || k === 'mistake' || k === 'manual';
  }).length;
  const intentCount = p.nodes.length - factCount;
  const last = p.nodes[p.nodes.length - 1];
  const editState = sel
    ? (editDrafts[draftKey(sel.id)]
      ?? { id: sel.id, title: sel.title, body: sel.body, kind: sel.kind })
    : null;
  const editDirty = !!(sel && editState
    && (editState.title !== sel.title || editState.body !== sel.body
      || editState.kind !== sel.kind));

  const saveEdit = async () => {
    if (!sel || !editState || busy) return;
    if (!editState.title.trim()) {
      setEditError('节点标题不能为空，填一个标题再保存（不会用旧标题冒充已保存）。');
      return;
    }
    setEditError(null);
    const id = sel.id;
    const key = draftKey(id);
    await runBusy(async () => {
      const ok = await (p.onUpdateNode?.(id, {
        title: editState.title.trim(),
        body: editState.body, kind: editState.kind,
      }) ?? Promise.resolve(true));
      if (ok !== false) {
        setEditDrafts((prev) => {
          const next = { ...prev };
          delete next[key];
          return next;
        });
      }
    });
  };
  const runBusy = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); } finally { setBusy(false); }
  };
  const sessionIdRef = useRef(p.sessionId ?? null);
  sessionIdRef.current = p.sessionId ?? null;
  const injectHint = async () => {
    const raw = hintText;
    const v = raw.trim();
    if (!v || busy) return;
    const sid = p.sessionId ?? null;
    await runBusy(async () => {
      if (await p.onCreateNode?.({
        title: v.slice(0, 18), body: v, kind: 'Hint 提示',
        parent: p.selectedId ?? null,
      }) && sessionIdRef.current === sid) {
        setHintText((cur) => (cur === raw ? '' : cur));
      }
    });
  };

  // ---- 回放：按 created 顺序逐步显现，最新显现节点高亮选中 ----
  const orderedNodes = useMemo(
    () => [...p.nodes].sort((a, b) => (a.created || 0) - (b.created || 0)),
    [p.nodes]);
  const replayTotal = orderedNodes.length;
  const replayShown = replayStep === null
    ? null : Math.max(0, Math.min(replayStep, replayTotal));
  const replayVisibleIds = useMemo(
    () => (replayShown === null ? null
      : new Set(orderedNodes.slice(0, replayShown).map((n) => n.id))),
    [orderedNodes, replayShown]);
  const onSelectNodeRef = useRef(p.onSelectNode);
  onSelectNodeRef.current = p.onSelectNode;
  const lastReplaySelRef = useRef<string | null>(null);
  useEffect(() => {
    if (replayShown === null || replayShown === 0) return;
    const latest = orderedNodes[replayShown - 1];
    if (!latest) return;
    const key = `${p.sessionId ?? ''}:${replayShown}:${latest.id}`;
    if (lastReplaySelRef.current === key) return;
    lastReplaySelRef.current = key;
    setMultiIds((prev) => (prev.length ? [] : prev));
    onSelectNodeRef.current?.(latest.id);
  }, [replayShown, orderedNodes, p.sessionId]);
  useEffect(() => {
    if (!replayPlaying || replayShown === null) return;
    if (replayShown >= replayTotal) { setReplayPlaying(false); return; }
    // 节点多时加速，免得上百个节点回放几分钟
    const intervalMs = replayTotal > 60 ? 180 : replayTotal > 25 ? 320 : 650;
    const timer = setInterval(
      () => setReplayStep((prev) => (prev === null ? prev : prev + 1)),
      intervalMs);
    return () => clearInterval(timer);
  }, [replayPlaying, replayShown, replayTotal]);
  const enterReplay = () => {
    if (!replayTotal) return;
    lastReplaySelRef.current = null;
    setMultiIds([]);
    setSideTab('detail');
    setReplayStep(1);
    setReplayPlaying(replayTotal > 1);
  };
  const exitReplay = () => {
    lastReplaySelRef.current = null;
    setReplayPlaying(false);
    setReplayStep(null);
  };
  const toggleReplayPlay = () => {
    if (replayShown === null) return;
    if (replayShown >= replayTotal) {
      lastReplaySelRef.current = null;
      setReplayStep(1);
      setReplayPlaying(replayTotal > 1);
    } else setReplayPlaying((v) => !v);
  };

  // ---- 快照 / 恢复（localStorage，按会话隔离） ----
  useEffect(() => {
    if (!p.sessionId) { setSnapshotInfo(null); return; }
    const snap = readChainSnapshot(p.sessionId);
    setSnapshotInfo(snap
      ? { savedAt: snap.savedAt, count: snap.nodes.length } : null);
  }, [p.sessionId, p.open]);
  const saveSnapshot = () => {
    if (!p.sessionId) {
      p.onNotice?.('还没有打开会话，先打开一个对话再存快照。');
      return;
    }
    const snap: ChainSnapshot = {
      savedAt: Date.now(),
      nodes: p.nodes.map((n) => ({
        id: n.id, title: n.title, body: n.body, kind: n.kind,
        parent: n.parent ?? null,
      })),
    };
    try {
      localStorage.setItem(snapshotKey(p.sessionId), JSON.stringify(snap));
    } catch (e) {
      p.onNotice?.(`快照没存上：${errText(e)}`);
      return;
    }
    setSnapshotInfo({ savedAt: snap.savedAt, count: snap.nodes.length });
    setConfirmRestore(false);
    p.onNotice?.(`已存快照：${snap.nodes.length} 个节点（${
      new Date(snap.savedAt).toLocaleString('zh-CN', { hour12: false })
    }），点「恢复」可回到这一刻。`);
  };
  const restoreSnapshot = async () => {
    if (!p.sessionId || busy) return;
    const snap = readChainSnapshot(p.sessionId);
    if (!snap) {
      setSnapshotInfo(null);
      setConfirmRestore(false);
      p.onNotice?.('还没有快照，先点「快照」存一份再恢复。');
      return;
    }
    const sid = p.sessionId;
    const currentById = new Map(p.nodes.map((n) => [n.id, n]));
    let updated = 0; let recreated = 0; let unchanged = 0; let failed = 0;
    await runBusy(async () => {
      for (const sn of snap.nodes) {
        if (sessionIdRef.current !== sid) return; // 切会话中止，不串写
        const cur = currentById.get(sn.id);
        if (cur) {
          if (cur.title === sn.title && cur.body === sn.body
            && cur.kind === sn.kind) { unchanged += 1; continue; }
          const ok = p.onUpdateNode
            ? await p.onUpdateNode(sn.id, {
              title: sn.title, body: sn.body, kind: sn.kind,
            }) : false;
          if (ok) updated += 1; else failed += 1;
        } else {
          // parent 指向现存节点才带；父节点也被删时挂到链首，
          // 重建出的新 id 拿不到，不能拿旧 id 当父节点
          const parent = sn.parent && currentById.has(sn.parent)
            ? sn.parent : null;
          const ok = p.onCreateNode
            ? await p.onCreateNode({
              title: sn.title, body: sn.body, kind: sn.kind, parent,
            }) : false;
          if (ok) recreated += 1; else failed += 1;
        }
      }
    });
    if (sessionIdRef.current !== sid) return;
    setConfirmRestore(false);
    p.onNotice?.(`已恢复快照：更新 ${updated} 条、重建 ${recreated} 条`
      + `${unchanged ? `、${unchanged} 条未变` : ''}`
      + `${failed ? `、${failed} 条失败` : ''}`
      + '；快照外的多余节点未删除。');
  };

  return (
    <>
    <div id="graphWrap" className={p.open === false ? undefined : 'show'} aria-hidden={p.open === false}>
      <div id="graphBar">
        <button className="chip-btn" onClick={p.onBack}>← 返回对话</button>
        <span className="gt ic-inline">{IconChain} {p.sessionTitle ? `${p.sessionTitle} · ` : ''}链式记忆控制台</span>
        <span style={{ fontSize: 12.5, color: 'var(--muted)', whiteSpace: 'nowrap' }}>
          {factCount} 个事实 · {intentCount} 个意图 · 共 {p.nodes.length} 节点
        </span>
        {p.open !== false && <ConsoleTokenSummary />}
        <span style={{ flex: 1 }} />
        <button
          className={`chip-btn${replayStep !== null ? ' on' : ''}`}
          disabled={!p.nodes.length}
          aria-pressed={replayStep !== null}
          title={p.nodes.length
            ? '按节点产生顺序逐步回放链的生长过程'
            : '暂无节点，不能回放'}
          onClick={() => (replayStep !== null ? exitReplay() : enterReplay())}
        >回放</button>
        <button
          className="chip-btn" disabled={busy || !p.nodes.length}
          title={p.nodes.length
            ? '把当前会话节点存为快照（本机保存，按会话隔离）'
            : '暂无节点，不能存快照'}
          onClick={saveSnapshot}
        >快照</button>
        {confirmRestore ? (
          <>
            <span className="restore-confirm">用快照恢复？</span>
            <button
              className="chip-btn" disabled={busy}
              title="已有节点按快照内容更新，缺失节点重建，快照外节点不删除"
              onClick={() => void restoreSnapshot()}
            >{busy ? '恢复中…' : '确认恢复'}</button>
            <button
              className="chip-btn" disabled={busy}
              onClick={() => setConfirmRestore(false)}
            >取消</button>
          </>
        ) : (
          <button
            className="chip-btn" disabled={busy}
            title={snapshotInfo
              ? '恢复到快照时刻（已有节点更新、缺失重建、不删多余节点）'
              : '还没有快照，先点「快照」存一份'}
            onClick={() => {
              if (!snapshotInfo) {
                p.onNotice?.('还没有快照，先点「快照」存一份再恢复。');
                return;
              }
              setConfirmRestore(true);
            }}
          >恢复</button>
        )}
        {snapshotInfo && (
          <span className="snapshot-meta">
            快照 {new Date(snapshotInfo.savedAt).toLocaleString('zh-CN', {
              month: 'numeric', day: 'numeric',
              hour: '2-digit', minute: '2-digit', hour12: false,
            })} · {snapshotInfo.count} 节点
          </span>
        )}
        <button
          className="chip-btn" disabled={busy} title="添加一个探索方向（Intent）节点"
          onClick={() => void runBusy(() => p.onCreateNode?.({
            title: '新探索方向', kind: 'Intent 方向',
            parent: sel?.id ?? last?.id ?? null,
          }) ?? Promise.resolve())}
        >＋ Intent</button>
        <button
          className="chip-btn"
          onClick={() => {
            setSideTab('hints');
            requestAnimationFrame(() => hintInputRef.current?.focus());
          }}
        >Hint</button>
        <button
          className="chip-btn" disabled={busy}
          title="添加目标节点（已有目标时选中它）"
          onClick={() => {
            const goalNode = p.nodes.find((n) => n.kind.includes('目标'));
            if (goalNode) {
              selectNode(goalNode.id);
              p.onNotice?.(`已有目标节点「${goalNode.title}」，已为你选中，可在右侧编辑`);
              return;
            }
            void runBusy(() => p.onCreateNode?.({
              title: p.goal || '完成目标', body: '会话目标达成点',
              kind: '目标', parent: last?.id ?? null,
            }) ?? Promise.resolve());
          }}
        >Complete</button>
        <button className="chip-btn" onClick={() => setTableOpen(true)}>纵横表</button>
        <button
          className={`chip-btn${wpOpen ? ' on' : ''}`}
          aria-pressed={wpOpen}
          title="基于黑板事实/意图/轨迹自动生成 WP（writeup），随生成实时更新，可编辑导出"
          onClick={() => setWpOpen((v) => !v)}
        >{IconDoc} WP</button>
        <button type="button" className="chip-btn"
          title="一键导出诊断日志：轨迹/黑板/工具耗时/路数token/剪枝判无解/协同/错误，单文件已脱敏，测试完发回优化"
          onClick={() => p.onExportDiag?.()}>诊断日志</button>
        <button
          className="chip-btn" title="导出本会话记忆节点快照（JSON 文件）"
          onClick={p.onExportSnapshot}
        >导出</button>
        <KindLegend />
        {replayShown !== null && (
          <div className="replay-bar">
            <button
              className="chip-btn" aria-pressed={replayPlaying}
              title={replayShown >= replayTotal && !replayPlaying
                ? '从头再回放一遍' : replayPlaying ? '暂停回放' : '继续回放'}
              onClick={toggleReplayPlay}
            >{replayPlaying ? '暂停'
              : replayShown >= replayTotal ? '重播' : '播放'}</button>
            <input
              type="range" min={1} max={replayTotal} step={1}
              value={replayShown} aria-label="回放进度"
              onChange={(e) => {
                setReplayPlaying(false);
                setReplayStep(Number(e.target.value));
              }}
            />
            <span className="replay-count">{replayShown} / {replayTotal}</span>
            <span className="replay-hint">
              {replayShown > 0
                ? `最新：${orderedNodes[replayShown - 1]?.title ?? ''}`
                : '拖动滑杆或点播放，逐步显现节点'}
            </span>
            <button className="chip-btn" onClick={exitReplay}>退出回放</button>
          </div>
        )}
      </div>
      {wpOpen ? (
        <div id="graphBody" className="wp-graph-body">
          <WriteupPanel
            sessionId={p.sessionId} title={p.sessionTitle}
            board={p.board} nodes={p.nodes} messages={p.messages}
            onExport={p.onExportWriteup} onNotice={p.onNotice}
            onClose={() => setWpOpen(false)}
          />
        </div>
      ) : (
      <div id="graphBody">
        <GraphCanvas
          nodes={p.nodes} selectedId={p.selectedId} sessionId={p.sessionId}
          onSelect={selectFromGraph} onClearSelection={clearSelection}
          multiSelectedIds={multiSet}
          replayVisibleIds={replayVisibleIds}
          successIds={successIds}
          successEdges={success.edges}
          active={p.open !== false}
        />
        <div id="graphSide">
          <div id="sideTabs">
            {([['detail', '详情'], ['narration', '过程播报'],
              ['hints', `提示 ${hints.length}`],
              ['mistakes', `记错本 ${mistakes.length}`],
              ['log', '日志']] as const).map(([id, label]) => (
              <button
                key={id} className={sideTab === id ? 'on' : ''}
                onClick={() => setSideTab(id)}
              >{label}</button>
            ))}
          </div>
          {sideTab === 'detail' && (
            <div className="side-page on side-page-detail">
              <div className="side-scroll">
              {validMultiIds.length > 1 ? (
                <div>
                  <div className="multi-head">
                    已选 {validMultiIds.length} 个节点
                    <span>Shift+点击继续加选 · 点任意一条单选查看</span>
                  </div>
                  {validMultiIds.map((id) => {
                    const n = p.nodes.find((x) => x.id === id);
                    if (!n) return null;
                    return (
                      <button
                        key={id} type="button"
                        className="hint-item multi-item"
                        title={`单选查看「${n.title}」`}
                        onClick={() => selectNode(id)}
                      >
                        <span className="id-badge">{tagLabel(tagOf, id)}</span>
                        <span className="mtitle">{n.title}</span>
                        <span className="mkind">{n.kind}</span>
                      </button>
                    );
                  })}
                </div>
              ) : sel && editState ? (
                <div className="detail-card">
                  <div className="detail-head">
                    <span className="id-badge">{tagLabel(tagOf, sel.id)}</span>
                    <b>{sel.kind.toUpperCase()}</b>
                    {sel.mistake && <span className="mem-badge" title="曾记错已纠正">!</span>}
                    <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--muted)' }}>
                      SLC {sel.layer || 'L1'}
                    </span>
                  </div>
                  <div className="detail-body">
                    <div className="node-edit" style={{ display: 'block' }}>
                      <label>标题</label>
                      <input
                        value={editState.title}
                        onChange={(e) => {
                          setEdit({ ...editState, title: e.target.value });
                          setEditError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                            e.preventDefault();
                            void saveEdit();
                          }
                        }}
                      />
                      <label>内容</label>
                      <textarea
                        rows={4} value={editState.body}
                        onChange={(e) => setEdit({ ...editState, body: e.target.value })}
                      />
                      <label>类型</label>
                      <McSelect
                        className="model-sel" value={editState.kind}
                        onChange={(v) => setEdit({ ...editState, kind: v })}
                        options={[
                          ...(!KIND_OPTIONS.includes(editState.kind)
                            ? [{ value: editState.kind, label: editState.kind }] : []),
                          ...KIND_OPTIONS.map((k) => ({ value: k, label: k })),
                        ]}
                      />
                    </div>
                    <div className="kv"><span>来源</span><b>{sel.source || sel.kind}</b></div>
                    <div className="kv">
                      <span>语义键</span><b>{sel.keys.join(' · ') || '—'}</b>
                    </div>
                    <div className="kv">
                      <span>标签</span>
                      <b>{sel.tags.map((t) => `#${t}`).join(' ') || '—'}</b>
                    </div>
                    <div className="kv"><span>重要度</span><b>{sel.score ?? 50}</b></div>
                    <div className="kv">
                      <span>父节点</span>
                      <b>{p.nodes.find((n) => n.id === sel.parent)?.title.slice(0, 20)
                        ?? '—（链首）'}</b>
                    </div>
                    {editError && (
                      <div className="form-err" role="alert">{editError}</div>
                    )}
                    <div style={{ display: 'flex', gap: 9, marginTop: 16, flexWrap: 'wrap' }}>
                      <button
                        className="btn primary" style={{ padding: 11 }}
                        disabled={busy || !editDirty}
                        title={editDirty ? undefined : '没有改动，不用保存'}
                        onClick={() => void saveEdit()}
                      >{busy ? '处理中…' : editDirty ? '保存改动（未保存）' : '已保存'}</button>
                      {editDirty && (
                        <button
                          className="btn ghost" style={{ padding: 11 }}
                          disabled={busy}
                          title="丢弃未保存的编辑，恢复节点原内容"
                          onClick={() => {
                            setEditDrafts((prev) => {
                              const next = { ...prev };
                              delete next[draftKey(sel.id)];
                              return next;
                            });
                            setEditError(null);
                          }}
                        >放弃改动</button>
                      )}
                      <button
                        className="btn ghost" style={{ padding: 11 }}
                        disabled={busy}
                        onClick={() => void runBusy(() => p.onCreateNode?.({
                          title: '新方向', kind: 'Intent 方向', parent: sel.id,
                        }) ?? Promise.resolve())}
                      >加子节点</button>
                      {confirmDelete ? (
                        <>
                          <button
                            className="btn ghost" style={{ padding: 11 }}
                            disabled={busy}
                            onClick={() => setConfirmDelete(false)}
                          >取消删除</button>
                          <button
                            className="mc-danger" style={{ padding: 11 }}
                            disabled={busy}
                            onClick={() => void runBusy(async () => {
                              if (await p.onDeleteNode?.(sel.id)) {
                                setConfirmDelete(false);
                              }
                            })}
                          >确认删除（不能恢复）</button>
                        </>
                      ) : (
                        <button
                          className="btn ghost" style={{ padding: 11, color: '#c62f3b' }}
                          disabled={busy}
                          onClick={() => setConfirmDelete(true)}
                        >删除</button>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="detail-empty">
                  <b>点击节点看详情</b>
                  <span>Shift+点击多选 · 单击画布空白恢复全部发光</span>
                </div>
              )}
              <div className="sec-title">TAG 因果链</div>
              <MemoryTree
                nodes={p.nodes} selectedId={p.selectedId} onSelect={selectNode}
                successIds={successIds}
              />
              </div>
              <SemanticEditBox
                key={p.sessionId ?? 'none'}
                models={p.models} onSubmit={p.onSemanticEdit}
                selectedTitle={validMultiIds.length > 1 && sel
                  ? `${sel.title}（多选 ${validMultiIds.length} 个中的主选）`
                  : sel?.title ?? null}
              />
            </div>
          )}
          {sideTab === 'narration' && (
            <div className="side-page on">
              {(p.narrationEvents?.length ?? 0) > 0 || p.narrationWaiting ? (
                <NarrationPanel key={p.narrationRoundKey ?? 'narration'}
                  events={p.narrationEvents ?? []}
                  live={p.narrationLive}
                  waiting={p.narrationWaiting}
                  roundLabel={p.narrationRoundLabel}
                  startedAt={p.narrationStartedAt} />
              ) : (
                <div className="empty">暂无过程播报<br />
                  <span style={{ fontSize: 12 }}>
                    发起一轮后，这里与对话进度流同步播报
                    各路真实状态、已产出的事实和卡点
                  </span></div>
              )}
            </div>
          )}
          {sideTab === 'hints' && (
            <div className="side-page on">
              {hints.length === 0 && (
                <div className="empty">暂无 Hint<br />在下方注入人工判断</div>
              )}
              {hints.map((h) => (
                <div
                  className="hint-item" key={h.id} role="button" tabIndex={0}
                  onClick={() => selectNode(h.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault(); selectNode(h.id);
                    }
                  }}
                >
                  <b className="ic-inline">{IconScope} {tagLabel(tagOf, h.id)} · {h.title}</b>
                  <p style={{ color: 'var(--muted)', marginTop: 5 }}>{h.body}</p>
                </div>
              ))}
              <div id="hintBar">
                <input
                  ref={hintInputRef}
                  placeholder="注入 Hint（人工判断）…" value={hintText}
                  onChange={(e) => setHintText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) void injectHint();
                  }}
                />
                <button
                  disabled={busy || !hintText.trim()}
                  title={busy ? '正在注入，等一下'
                    : !hintText.trim() ? '先在左边填 Hint 内容' : undefined}
                  onClick={() => void injectHint()}
                >{busy ? '注入中…' : '注入'}</button>
              </div>
            </div>
          )}
          {sideTab === 'mistakes' && (
            <div className="side-page on">
              {mistakes.length === 0 && (
                <div className="empty">暂无记错节点<br />
                  <span style={{ fontSize: 12 }}>曾记错已纠正的节点会收在这里</span></div>
              )}
              {mistakes.map((n) => (
                <div
                  className="hint-item" key={n.id} role="button" tabIndex={0}
                  onClick={() => selectNode(n.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault(); selectNode(n.id);
                    }
                  }}
                >
                  <b>{tagLabel(tagOf, n.id)} · {n.title}
                    <span className="mem-badge" title="曾记错已纠正">!</span></b>
                  <p style={{ color: 'var(--muted)', marginTop: 5 }}>
                    {n.keys.length ? n.keys.join(' · ') : n.body}</p>
                </div>
              ))}
            </div>
          )}
          {sideTab === 'log' && (
            <div className="side-page on">
              {p.nodes.length === 0 && <div className="empty">暂无节点日志</div>}
              {p.nodes.map((n) => (
                <div
                  className="log-item" key={n.id} role="button" tabIndex={0}
                  onClick={() => selectNode(n.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault(); selectNode(n.id);
                    }
                  }}
                >
                  <span className={`log-dot${n.kind.includes('RAG') ? ' rag' : ''}`} />
                  <div style={{ minWidth: 0 }}>
                    <b style={{ fontSize: 12 }}>
                      {tagLabel(tagOf, n.id)} · {n.kind}
                    </b>
                    <div style={{ fontSize: 13, marginTop: 2 }}>{n.title}</div>
                    <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 3 }}>
                      SLC {n.layer || 'L1'} · {n.source || n.kind} · 重要度 {n.score ?? 50}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      )}
    </div>
    {tableOpen && p.open !== false && (
      <NodeTableModal nodes={p.nodes} onClose={() => setTableOpen(false)} />
    )}
    </>
  );
}
