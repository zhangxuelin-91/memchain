// 链式记忆控制台：标题栏图例横排（9 类节点颜色，单文件 v45）+ 树形节点
// （父子缩进连接线）+ 记忆页语义修改框（v46 挪入记忆页底部）。
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  KIND_COLOR, kindClass, type MemoryNode, type ModelOption, type NodeKind,
} from '../lib/types';
import { IconChain, IconClose, IconScope } from './icons';
import { useEscape } from '../lib/ui';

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
              background: `color-mix(in srgb, ${v.c} 22%, var(--panel))`,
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
}

/** 树形记忆节点卡：关键点 + 语义键 + TAG 标签 + SLC 层级（不是对话原文） */
export function MemoryTree({ nodes, selectedId, onSelect }: MemoryTreeProps) {
  const rows = useMemo(() => flattenTree(nodes), [nodes]);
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
  return (
    <div className="chain" id="chain">
      {rows.map(({ node: n, depth, index }) => {
        const kind = kindClass(n);
        return (
          <div
            key={n.id} role="button" tabIndex={0}
            aria-label={`记忆节点 ${n.title}`}
            className={`node${depth > 0 ? ' tree-kid' : ''}${n.id === selectedId ? ' sel' : ''}`}
            style={{ marginLeft: Math.min(depth, 6) * 18 }}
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
              style={{ borderColor: KIND_COLOR[kind].c, background: `color-mix(in srgb, ${KIND_COLOR[kind].c} 22%, var(--panel))` }}
            />
            <div className="card">
              <b>
                <em>TAG#{index + 1}</em>
                <span>{n.title}</span>
                {n.mistake && <span className="mem-badge" title="曾记错已纠正">!</span>}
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
  const [modelId, setModelId] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    const v = text.trim();
    if (!v || busy) return;
    setBusy(true);
    setError(null);
    try {
      if ((await onSubmit?.(v, modelId || null)) !== false) setText('');
      else setError('语义修改没成功，指令保留在框里，改一下再试。');
    } catch (e) {
      setError(`语义修改没成功：${e instanceof Error ? e.message : String(e)}，指令已保留。`);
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
      <select
        title="选择模型做语义修改" value={modelId} disabled={disabled || busy}
        onChange={(e) => setModelId(e.target.value)}
      >
        <option value="">本地规则</option>
        {modelId && !models.some((m) => m.id === modelId) && (
          <option value={modelId}>{modelId}（已不可用，换一个）</option>
        )}
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.provider ? `${m.provider} · ` : ''}{m.name}
          </option>
        ))}
      </select>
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


// ---------------- 图谱画布（石堆式：分层布局 + 平移/缩放/拖节点） ----------------

const KIND_OPTIONS = [
  'TAG 关键点', 'RAG 语义点', 'Intent 方向', 'Hint 提示',
  '目标', 'TAG 突破点', '记错（已纠正）', '手动节点',
];

interface XY { x: number; y: number }

/** 按父链深度分层布局（lr 横向 origin→goal / tb 纵向），与单文件 layoutGraph 同口径 */
export function layoutNodes(
  nodes: MemoryNode[], dir: 'lr' | 'tb',
): Map<string, XY> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depthOf = (n: MemoryNode): number => {
    let d = 0;
    let cur: MemoryNode | undefined = n;
    const seen = new Set<string>();
    while (cur?.parent && byId.has(cur.parent) && !seen.has(cur.id)) {
      seen.add(cur.id);
      d++;
      cur = byId.get(cur.parent);
    }
    return d;
  };
  const layers = new Map<number, MemoryNode[]>();
  for (const n of nodes) {
    const d = depthOf(n);
    layers.set(d, [...(layers.get(d) ?? []), n]);
  }
  const pos = new Map<string, XY>();
  for (const [d, list] of layers) {
    list.forEach((n, i) => {
      pos.set(n.id, dir === 'tb'
        ? { x: 420 + (i - (list.length - 1) / 2) * 230, y: 110 + d * 170 }
        : { x: 140 + d * 240, y: 320 + (i - (list.length - 1) / 2) * 150 });
    });
  }
  return pos;
}

export function GraphCanvas({ nodes, selectedId, onSelect }: {
  nodes: MemoryNode[];
  selectedId?: string | null;
  onSelect?: (id: string) => void;
}) {
  const [dir, setDir] = useState<'lr' | 'tb'>('lr');
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const [overrides, setOverrides] = useState<Record<string, XY>>({});
  const dragRef = useRef<
    | { kind: 'pan'; sx: number; sy: number; vx: number; vy: number }
    | { kind: 'node'; id: string; sx: number; sy: number; ox: number; oy: number }
    | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const base = useMemo(() => layoutNodes(nodes, dir), [nodes, dir]);
  const fitView = () => {
    const el = wrapRef.current;
    const pts = nodes.map((n) => overrides[n.id] ?? base.get(n.id))
      .filter(Boolean) as XY[];
    if (!el || !pts.length) { setView({ x: 0, y: 0, k: 1 }); return; }
    const xs = pts.map((q) => q.x); const ys = pts.map((q) => q.y);
    const minX = Math.min(...xs) - 90; const maxX = Math.max(...xs) + 90;
    const minY = Math.min(...ys) - 90; const maxY = Math.max(...ys) + 90;
    const k = Math.max(0.2, Math.min(1.4,
      el.clientWidth / (maxX - minX), el.clientHeight / (maxY - minY)));
    setView({
      k,
      x: (el.clientWidth - (maxX - minX) * k) / 2 - minX * k,
      y: (el.clientHeight - (maxY - minY) * k) / 2 - minY * k,
    });
  };
  // 自动 Fit 状态机：首次打开/布局方向变化/节点数变化/窗口 resize
  // 时自动适配；用户手动平移或缩放后转手动，不再抢视图；
  // 点 Fit 恢复自动（并立即适配一次）。
  const [autoFit, setAutoFit] = useState(true);
  const autoFitRef = useRef(true);
  const fitRef = useRef(fitView);
  fitRef.current = fitView;
  const markManual = () => {
    if (!autoFitRef.current) return;
    autoFitRef.current = false;
    setAutoFit(false);
  };
  const restoreAutoFit = () => {
    autoFitRef.current = true;
    setAutoFit(true);
    fitView();
  };
  useEffect(() => {
    if (!autoFitRef.current) return;
    const raf = requestAnimationFrame(() => {
      if (autoFitRef.current) fitRef.current();
    });
    return () => cancelAnimationFrame(raf);
  }, [dir, nodes.length]);
  useEffect(() => {
    const refit = () => {
      if (autoFitRef.current) fitRef.current();
    };
    addEventListener('resize', refit);
    const el = wrapRef.current;
    const ro = el && typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(refit) : null;
    if (el && ro) ro.observe(el);
    return () => {
      removeEventListener('resize', refit);
      ro?.disconnect();
    };
  }, []);
  const zoomBy = (f: number) => { markManual(); setView((v) => {
    const el = wrapRef.current;
    const cx = (el?.clientWidth ?? 600) / 2;
    const cy = (el?.clientHeight ?? 400) / 2;
    const k = Math.min(2.4, Math.max(0.2, v.k * f));
    return { k, x: cx - (cx - v.x) * (k / v.k), y: cy - (cy - v.y) * (k / v.k) };
  }); };
  const posOf = (n: MemoryNode): XY => overrides[n.id] ?? base.get(n.id) ?? { x: 140, y: 320 };
  const byId = new Map(nodes.map((n) => [n.id, n]));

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
  return (
    <div id="graphCanvas" ref={wrapRef}>
      <div id="graphTools">
        <select
          value={dir} aria-label="布局方向"
          onChange={(e) => { setDir(e.target.value as 'lr' | 'tb'); setOverrides({}); }}
        >
          <option value="lr">横向布局</option>
          <option value="tb">纵向布局</option>
        </select>
        <button
          className={`chip-btn${autoFit ? ' on' : ''}`} aria-pressed={autoFit}
          title={autoFit
            ? '自动适配已开启：节点数/布局/窗口变化时自动 Fit，手动平移缩放后暂停'
            : '适配视图：把全部节点缩放进画布并恢复自动适配（不改手动挪过的位置）'}
          onClick={restoreAutoFit}
        >Fit</button>
        <button
          className="chip-btn" title="重置布局：恢复自动位置与缩放（之后不再自动 Fit，点 Fit 恢复）"
          onClick={() => {
            markManual();
            setView({ x: 0, y: 0, k: 1 });
            setOverrides({});
          }}
        >重置</button>
        <button className="chip-btn" aria-label="放大图谱" title="放大"
          onClick={() => zoomBy(1.25)}>＋</button>
        <button className="chip-btn" aria-label="缩小图谱" title="缩小"
          onClick={() => zoomBy(0.8)}>－</button>
        <span className="graph-hint">拖空白平移 · 滚轮/按钮缩放 · 拖节点挪位</span>
      </div>
      <svg
        id="graphSvg"
        onPointerDown={(e) => {
          dragRef.current = {
            kind: 'pan', sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y,
          };
          (e.currentTarget as SVGSVGElement).setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const d = dragRef.current;
          if (!d) return;
          if (d.kind === 'pan') {
            if (e.clientX !== d.sx || e.clientY !== d.sy) markManual();
            setView((v) => ({ ...v, x: d.vx + e.clientX - d.sx, y: d.vy + e.clientY - d.sy }));
          } else {
            setOverrides((prev) => ({
              ...prev,
              [d.id]: {
                x: d.ox + (e.clientX - d.sx) / view.k,
                y: d.oy + (e.clientY - d.sy) / view.k,
              },
            }));
          }
        }}
        onPointerUp={() => { dragRef.current = null; }}
        onPointerCancel={() => { dragRef.current = null; }}
        onWheel={(e) => {
          markManual();
          // 以光标为中心缩放，鼠标指着的节点不跑走
          const rect = e.currentTarget.getBoundingClientRect();
          const cx = e.clientX - rect.left;
          const cy = e.clientY - rect.top;
          setView((v) => {
            const k = Math.min(2.4, Math.max(0.2,
              v.k * (e.deltaY < 0 ? 1.1 : 0.9)));
            return {
              k,
              x: cx - (cx - v.x) * (k / v.k),
              y: cy - (cy - v.y) * (k / v.k),
            };
          });
        }}
      >
        <defs>
          <marker id="mcArrow" viewBox="0 0 10 10" refX="9" refY="5"
            markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" fill="var(--line2)" />
          </marker>
        </defs>
        <g transform={`translate(${view.x},${view.y}) scale(${view.k})`}>
          {nodes.map((n) => {
            const parent = n.parent ? byId.get(n.parent) : undefined;
            if (!parent) return null;
            const a = posOf(parent);
            const b = posOf(n);
            return (
              <path
                key={`e-${n.id}`} className="gedge"
                d={dir === 'tb'
                  ? `M${a.x},${a.y} C${a.x},${a.y + 70} ${b.x},${b.y - 70} ${b.x},${b.y}`
                  : `M${a.x},${a.y} C${a.x + 90},${a.y} ${b.x - 90},${b.y} ${b.x},${b.y}`}
              />
            );
          })}
          {nodes.map((n) => {
            const kind = kindClass(n);
            const { x, y } = posOf(n);
            const r = kind === 'origin' || kind === 'goal' ? 34 : 26;
            return (
              <g
                key={n.id}
                className={`gnode c-${kind}${n.id === selectedId ? ' sel' : ''}`}
                transform={`translate(${x},${y})`}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  // 捕获指针：拖出画布再松手也不会让拖拽状态卡住，
                  // 下次移动鼠标节点还跟着跑
                  (e.currentTarget as SVGGElement).setPointerCapture(e.pointerId);
                  onSelect?.(n.id);
                  dragRef.current = {
                    kind: 'node', id: n.id, sx: e.clientX, sy: e.clientY, ox: x, oy: y,
                  };
                }}
              >
                <title>{n.title}</title>
                <circle r={r} />
                {kind === 'break' && <text className="star" y={6}>★</text>}
                <text className="kind" y={-(r + 22)}>
                  {n.kind.split(' ')[0].toUpperCase()}
                </text>
                <text y={r + 20}>
                  {n.title.length > 16 ? `${n.title.slice(0, 16)}…` : n.title}
                </text>
                {n.mistake && (
                  <>
                    <circle className="mk-badge" cx={r - 4} cy={-(r - 4)} r={9} />
                    <text className="mk-bang" x={r - 4} y={-(r - 4) + 4.5}>!</text>
                  </>
                )}
              </g>
            );
          })}
        </g>
      </svg>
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
  onSelectNode?: (id: string) => void;
  onSemanticEdit?: SemanticEditBoxProps['onSubmit'];
  onExportSnapshot?: () => void;
  onCreateNode?: (args: {
    title: string; body?: string; kind?: string; parent?: string | null;
  }) => Promise<boolean>;
  onUpdateNode?: (id: string, patch: {
    title?: string; body?: string; kind?: string;
  }) => Promise<boolean>;
  onDeleteNode?: (id: string) => Promise<boolean>;
}

export default function ChainConsole(p: ChainConsoleProps) {
  const [tableOpen, setTableOpen] = useState(false);
  const [sideTab, setSideTab] = useState<
    'detail' | 'hints' | 'mistakes' | 'log'>('detail');
  const [hintText, setHintText] = useState('');
  const hintInputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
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
  }, { enabled: p.open !== false && !tableOpen, capture: true });
  // 节点编辑草稿按节点存：改到一半点别的节点再回来，
  // 未保存改动还在，不无声丢弃（保存成功后清该节点草稿）
  type NodeDraft = { id: string; title: string; body: string; kind: string };
  const [editDrafts, setEditDrafts] = useState<Record<string, NodeDraft>>({});
  const draftKey = (id: string) => `${p.sessionId ?? ''}:${id}`;
  const setEdit = (d: NodeDraft) =>
    setEditDrafts((prev) => ({ ...prev, [draftKey(d.id)]: d }));
  const sel = p.nodes.find((n) => n.id === p.selectedId) ?? null;
  const hints = p.nodes.filter((n) => n.kind.includes('Hint'));
  const mistakes = p.nodes.filter((n) => n.mistake || n.kind.includes('记错'));
  const tagOf = tagIndexMap(p.nodes);
  /** 点任意节点（图谱/树/Hints/记错本/Log）都同步切到 Detail 页签看该节点 */
  useEffect(() => {
    if (p.open !== false) return;
    const el = document.activeElement as HTMLElement | null;
    if (el?.closest('#graphWrap')) el.blur();
  }, [p.open]);
  const selectNode = (id: string) => {
    p.onSelectNode?.(id);
    setSideTab('detail');
    setConfirmDelete(false);
    setEditError(null);
  };
  const tagCount = p.nodes.filter((n) => n.kind.includes('TAG')).length;
  const ragCount = p.nodes.filter((n) => n.kind.includes('RAG')).length;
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

  return (
    <>
    <div id="graphWrap" className={p.open === false ? undefined : 'show'} aria-hidden={p.open === false}>
      <div id="graphBar">
        <button className="chip-btn" onClick={p.onBack}>← 返回对话</button>
        <span className="gt ic-inline">{IconChain} {p.sessionTitle ? `${p.sessionTitle} · ` : ''}链式记忆控制台</span>
        <span style={{ fontSize: 12, color: 'var(--muted)' }}>
          TAG {tagCount} · RAG {ragCount} · Hint {hints.length} · 共 {p.nodes.length} 节点
        </span>
        <span style={{ flex: 1 }} />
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
          className="chip-btn" title="导出本会话记忆节点快照（JSON 文件）"
          onClick={p.onExportSnapshot}
        >Snapshot 导出</button>
        <KindLegend />
      </div>
      <div id="graphBody">
        <GraphCanvas nodes={p.nodes} selectedId={p.selectedId} onSelect={selectNode} />
        <div id="graphSide">
          <div id="sideTabs">
            {([['detail', 'Detail'], ['hints', `Hints${hints.length ? ` ${hints.length}` : ''}`],
              ['mistakes', `记错本${mistakes.length ? ` ${mistakes.length}` : ''}`],
              ['log', 'Log']] as const).map(([id, label]) => (
              <button
                key={id} className={sideTab === id ? 'on' : ''}
                onClick={() => setSideTab(id)}
              >{label}</button>
            ))}
          </div>
          {sideTab === 'detail' && (
            <div className="side-page on">
              {sel && editState ? (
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
                      <select
                        className="model-sel" value={editState.kind}
                        onChange={(e) => setEdit({ ...editState, kind: e.target.value })}
                      >
                        {!KIND_OPTIONS.includes(editState.kind) && (
                          <option value={editState.kind}>{editState.kind}</option>
                        )}
                        {KIND_OPTIONS.map((k) => <option key={k} value={k}>{k}</option>)}
                      </select>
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
                <div className="empty">
                  <div className="ring-lg" />单击图谱中的节点<br />
                  <span style={{ fontSize: 12 }}>这里显示并可编辑该节点的记忆内容</span>
                </div>
              )}
              <div className="sec-title">TAG 因果链</div>
              <MemoryTree
                nodes={p.nodes} selectedId={p.selectedId} onSelect={selectNode}
              />
              <SemanticEditBox
                key={p.sessionId ?? 'none'}
                models={p.models} onSubmit={p.onSemanticEdit}
                selectedTitle={sel?.title ?? null}
              />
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
    </div>
    {tableOpen && p.open !== false && (
      <NodeTableModal nodes={p.nodes} onClose={() => setTableOpen(false)} />
    )}
    </>
  );
}
