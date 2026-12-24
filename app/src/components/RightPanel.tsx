// 右栏：只留 记忆/文件/预览/轨迹/任务 五页签（单文件 v34）。
// 记忆页 = 链式记忆控制台摘要（统计 + 树形节点 + 本会话作用域 + 底部语义修改框 v46）；
// 文件/预览/轨迹/任务 = RightPanes 真数据页签。
import { useState } from 'react';
import { RIGHT_TABS, type MemoryNode, type ModelOption, type RightTab } from '../lib/types';
import { MemoryTree, SemanticEditBox } from './ChainConsole';
import { FilesPane, PreviewPane, TasksPane, TrajectoryPane } from './RightPanes';

export interface ScopeItem { name: string; desc: string; on: boolean }
export interface RightPanelProps {
  tab: RightTab;
  activeId?: string | null;
  nodes: MemoryNode[];
  models: ModelOption[];
  selectedNodeId?: string | null;
  scope?: ScopeItem[];
  /** SLC 全局占用文案（/api/memory/slc），未接时显示 — */
  slcLabel?: string;
  onTabChange?: (tab: RightTab) => void;
  onSelectNode?: (id: string) => void;
  onSemanticEdit?: (instruction: string, modelId: string | null) =>
    boolean | void | Promise<boolean>;
  onScopeToggle?: (name: string, on: boolean) => void;
  /** 文件页「引用到对话」：把 @文件：相对路径 插入输入框 */
  onMentionFile?: (relPath: string) => void;
}

export default function RightPanel(p: RightPanelProps) {
  const count = (layer: string) => p.nodes.filter((n) => n.layer === layer).length;
  // 记忆优先级口径：P0 突破/关键，P1 TAG/重要，P2 语义，P3 低优先
  const priorityOf = (n: MemoryNode) =>
    (n.kind.includes('突破') || n.score >= 80) ? 'P0'
      : (n.kind.startsWith('TAG') || n.score >= 55) ? 'P1'
        : n.score >= 40 ? 'P2' : 'P3';
  const priorityCount = (level: string) =>
    p.nodes.filter((n) => priorityOf(n) === level).length;
  // 页签常驻挂载（打开过才挂）：切页签不丢任务草稿/预览网址/
  // 文件位置/语义修改指令；没打开过的页签不预加载不轮询
  const [visited, setVisited] = useState<Set<RightTab>>(() => new Set([p.tab]));
  // 渲染期登记新页签，切换当帧就挂载，不闪一帧空白
  if (!visited.has(p.tab)) setVisited(new Set(visited).add(p.tab));
  return (
    <aside id="right">
      <div className="tabs" id="rightTabs">
        {RIGHT_TABS.map((t) => (
          <button
            key={t.id} data-tab={t.id} aria-pressed={p.tab === t.id}
            className={p.tab === t.id ? 'sel' : ''}
            onClick={() => p.onTabChange?.(t.id)}
          >{t.label}</button>
        ))}
      </div>
      {visited.has('memory') && (
        <div id="tabMemory" className="right-page" hidden={p.tab !== 'memory'}>
          <h3>链式记忆控制台 <span className="live"><i />实时</span></h3>
          <div className="stats" style={{ marginTop: 16 }}>
            <div className="stat"><b>{p.nodes.length}</b><span>记忆节点</span></div>
            <div className="stat">
              <b>{p.nodes.length ? `L1 ${count('L1')} · L2 ${count('L2')} · L3 ${count('L3')}` : '—'}</b>
              <span>SLC 分层</span>
            </div>
            <div className="stat"><b>{p.slcLabel ?? '—'}</b><span>SLC 占用 / 1M 预算</span></div>
          </div>
          <p style={{
            color: 'var(--ink)', fontSize: 12.5, fontWeight: 600,
            margin: '12px 0 4px',
          }}>
            优先级分布：P0 突破/关键 {priorityCount('P0')} · P1 重要 {priorityCount('P1')}
            {' '}· P2 语义 {priorityCount('P2')} · P3 低优先 {priorityCount('P3')}
          </p>
          <p className="mp-intro" style={{ marginBottom: 4 }}>
            记忆只提炼关键点、过滤废话，不记对话原文；
            上下文压力大时低优先级先降级丢弃，P0/P1 优先保留。
          </p>
          <div className="sec-title">TAG 因果链</div>
          <MemoryTree nodes={p.nodes} selectedId={p.selectedNodeId} onSelect={p.onSelectNode} />
          {p.scope && p.scope.length > 0 && (
            <>
              <div className="sec-title">本会话作用域</div>
              <div className="scope">
                {p.scope.map((s) => (
                  <div className="row" key={s.name}>
                    <div><b>{s.name}</b><small>{s.desc}</small></div>
                    <button
                      role="switch" aria-checked={s.on}
                      className={`switch${s.on ? ' on' : ''}`}
                      aria-label={`${s.name} 作用域开关（关闭后本会话不再启用）`}
                      onClick={() => p.onScopeToggle?.(s.name, !s.on)}
                    />
                  </div>
                ))}
              </div>
            </>
          )}
          <SemanticEditBox key={p.activeId ?? 'none'}
            models={p.models} onSubmit={p.onSemanticEdit}
            selectedTitle={p.nodes.find((n) => n.id === p.selectedNodeId)?.title ?? null}
          />
        </div>
      )}
      {visited.has('files') && (
        <div className="right-page" hidden={p.tab !== 'files'}>
          <FilesPane onMentionFile={p.onMentionFile} />
        </div>
      )}
      {visited.has('preview') && (
        <div className="right-page" hidden={p.tab !== 'preview'}><PreviewPane /></div>
      )}
      {visited.has('trajectory') && (
        <div className="right-page" hidden={p.tab !== 'trajectory'}><TrajectoryPane /></div>
      )}
      {visited.has('tasks') && (
        <div className="right-page" hidden={p.tab !== 'tasks'}><TasksPane /></div>
      )}
    </aside>
  );
}
