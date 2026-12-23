// 链式记忆控制台：标题栏图例横排（9 类节点颜色，单文件 v45）+ 树形节点
// （父子缩进连接线）+ 记忆页语义修改框（v46 挪入记忆页底部）。
import { useMemo, useState } from 'react';
import {
  KIND_COLOR, kindClass, type MemoryNode, type ModelOption, type NodeKind,
} from '../lib/types';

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
            key={n.id}
            className={`node${depth > 0 ? ' tree-kid' : ''}${n.id === selectedId ? ' sel' : ''}`}
            style={{ marginLeft: depth * 18 }}
            onClick={() => onSelect?.(n.id)}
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
                <span>重要度 {n.score || 50}</span>
              </div>
              <div className="impbar"><i style={{ width: `${n.score || 50}%` }} /></div>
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
  /** 返回 false/Promise<false> = 修改失败，指令保留在框里可改了重发 */
  onSubmit?: (instruction: string, modelId: string | null) =>
    boolean | void | Promise<boolean>;
}

/** 语义修改框：选模型或本地规则（单文件 #graphComposer，v46 在记忆页底部） */
export function SemanticEditBox({ models, disabled = false, onSubmit }: SemanticEditBoxProps) {
  const [text, setText] = useState('');
  const [modelId, setModelId] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    const v = text.trim();
    if (!v || busy) return;
    setBusy(true);
    try {
      if ((await onSubmit?.(v, modelId || null)) !== false) setText('');
    } finally { setBusy(false); }
  };
  return (
    <div id="graphComposer">
      <div id="gcLabel">语义修改这条记忆（选模型或本地规则）</div>
      <select
        title="选择模型做语义修改" value={modelId}
        onChange={(e) => setModelId(e.target.value)}
      >
        <option value="">本地规则</option>
        {models.map((m) => (
          <option key={m.id} value={m.id}>
            {m.provider ? `${m.provider} · ` : ''}{m.name}
          </option>
        ))}
      </select>
      <input
        placeholder="选中节点后输入指令，如：把预算改成 3000 元 / 补充：已验证通过"
        value={text} onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit();
        }}
      />
      <button
        disabled={disabled || busy || !text.trim()}
        onClick={() => void submit()}
      >{busy ? '修改中…' : '语义修改'}</button>
    </div>
  );
}

/** 纵横表：节点表格视图（单文件 openTable，右键菜单/控制台共用） */
export function NodeTableModal({ nodes, title, onClose }: {
  nodes: MemoryNode[]; title?: string; onClose: () => void;
}) {
  return (
    <div className="mask show" id="tableMask" onClick={onClose}>
      <div className="modal panel-modal" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center' }}>
          <h2 style={{ flex: 1 }}>纵横表{title ? ` · ${title}` : ''}</h2>
          <button className="set-close" aria-label="关闭" onClick={onClose}>✕</button>
        </div>
        <div id="tableBody" style={{ overflowX: 'auto' }}>
          {nodes.length ? (
            <table className="grid">
              <thead><tr>
                <th>节点</th><th>标题</th><th>类型</th><th>层级</th><th>内容</th>
              </tr></thead>
              <tbody>
                {nodes.map((n, i) => (
                  <tr key={n.id}>
                    <td>TAG#{i + 1}</td><td>{n.title}</td><td>{n.kind}</td>
                    <td>SLC {n.layer || 'L1'}</td>
                    <td>{(n.keys.length ? n.keys.join(' · ') : n.body).slice(0, 80)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="empty"><div className="ring-lg" />
              暂无记忆节点，先对话产生记忆点</div>
          )}
        </div>
      </div>
    </div>
  );
}

export interface ChainConsoleProps {
  nodes: MemoryNode[];
  models: ModelOption[];
  selectedId?: string | null;
  onBack?: () => void;
  onSelectNode?: (id: string) => void;
  onSemanticEdit?: SemanticEditBoxProps['onSubmit'];
  onExportSnapshot?: () => void;
}

export default function ChainConsole(p: ChainConsoleProps) {
  const [tableOpen, setTableOpen] = useState(false);
  const sel = p.nodes.find((n) => n.id === p.selectedId) ?? null;
  return (
    <>
    <div id="graphWrap" className="show">
      <div id="graphBar">
        <button className="chip-btn" onClick={p.onBack}>← 返回对话</button>
        <span className="gt">⛓ 链式记忆控制台</span>
        <span style={{ fontSize: 12, color: 'var(--muted)' }}>{p.nodes.length} 个节点</span>
        <span style={{ flex: 1 }} />
        <button className="chip-btn" onClick={() => setTableOpen(true)}>纵横表</button>
        <button className="chip-btn" onClick={p.onExportSnapshot}>Snapshot 导出</button>
        <KindLegend />
      </div>
      <div id="graphBody">
        <MemoryTree nodes={p.nodes} selectedId={p.selectedId} onSelect={p.onSelectNode} />
        {sel && (
          <div className="node-detail" id="detailCard">
            <b>{sel.title}{sel.mistake && <span className="mem-badge" title="曾记错已纠正">!</span>}</b>
            <p>{sel.body || '（无正文）'}</p>
            <div className="meta">
              <span className="layer">SLC {sel.layer || 'L1'}</span>
              <span className="src">{sel.source || sel.kind}</span>
              <span>重要度 {sel.score || 50}</span>
              {sel.keys.length > 0 && <span>语义键：{sel.keys.join(' · ')}</span>}
              {sel.tags.length > 0 && <span>{sel.tags.map((x) => `#${x}`).join(' ')}</span>}
            </div>
          </div>
        )}
        <SemanticEditBox models={p.models} onSubmit={p.onSemanticEdit} />
      </div>
    </div>
    {tableOpen && (
      <NodeTableModal nodes={p.nodes} onClose={() => setTableOpen(false)} />
    )}
    </>
  );
}
