// 右栏：只留 记忆/文件/预览/轨迹/任务 五页签（单文件 v34）。
// 记忆页 = 链式记忆控制台摘要（统计 + 树形节点 + 本会话作用域 + 底部语义修改框 v46）；
// 文件/预览/轨迹/任务 = RightPanes 真数据页签。
import { RIGHT_TABS, type MemoryNode, type ModelOption, type RightTab } from '../lib/types';
import { MemoryTree, SemanticEditBox } from './ChainConsole';
import { FilesPane, PreviewPane, TasksPane, TrajectoryPane } from './RightPanes';

export interface ScopeItem { name: string; desc: string; on: boolean }
export interface RightPanelProps {
  tab: RightTab;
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
      {p.tab === 'memory' ? (
        <div id="tabMemory">
          <h3>链式记忆控制台 <span className="live"><i />实时</span></h3>
          <div className="stats" style={{ marginTop: 16 }}>
            <div className="stat"><b>{p.nodes.length}</b><span>记忆节点</span></div>
            <div className="stat">
              <b>{p.nodes.length ? `L1 ${count('L1')} · L2 ${count('L2')} · L3 ${count('L3')}` : '—'}</b>
              <span>SLC 分层</span>
            </div>
            <div className="stat"><b>{p.slcLabel ?? '—'}</b><span>SLC 占用 / 1M 预算</span></div>
          </div>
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
          <SemanticEditBox
            models={p.models} onSubmit={p.onSemanticEdit}
            selectedTitle={p.nodes.find((n) => n.id === p.selectedNodeId)?.title ?? null}
          />
        </div>
      ) : (
        <div>
          {p.tab === 'files' && <FilesPane onMentionFile={p.onMentionFile} />}
          {p.tab === 'preview' && <PreviewPane />}
          {p.tab === 'trajectory' && <TrajectoryPane />}
          {p.tab === 'tasks' && <TasksPane />}
        </div>
      )}
    </aside>
  );
}
