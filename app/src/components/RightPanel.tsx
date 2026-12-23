// 右栏：只留 记忆/文件/预览/轨迹/任务 五页签（单文件 v34）。
// 记忆页 = 链式记忆控制台摘要（统计 + 树形节点 + 本会话作用域 + 底部语义修改框 v46）。
import { useState } from 'react';
import { RIGHT_TABS, type MemoryNode, type ModelOption, type RightTab } from '../lib/types';
import { MemoryTree, SemanticEditBox } from './ChainConsole';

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
  /** 文件/预览/轨迹/任务页内容由上层注入，未注入走空状态 */
  paneContent?: Partial<Record<Exclude<RightTab, 'memory'>, React.ReactNode>>;
}

const EMPTY: Record<Exclude<RightTab, 'memory'>, [string, string]> = {
  files: ['暂无文件', '对话中产生的文件会出现在这里'],
  preview: ['暂无预览', '选择文件或输入网址直接看'],
  trajectory: ['暂无执行轨迹', '工具调用与子对话会出现在这里'],
  tasks: ['暂无任务', '分派的子对话任务会出现在这里'],
};

function PreviewPane() {
  const [url, setUrl] = useState('');
  const [src, setSrc] = useState('');
  const go = () => {
    const v = url.trim();
    if (!v) return;
    setSrc(/^https?:\/\//.test(v) ? v : `https://${v}`);
  };
  return (
    <div className="preview-pane">
      <div className="preview-bar">
        <input
          placeholder="输入网址直接看，如 example.com" value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') go(); }}
        />
        <button className="btn-line" onClick={go}>打开</button>
      </div>
      {src
        ? <iframe title="预览" src={src} sandbox="allow-scripts allow-same-origin allow-forms" />
        : (
          <div className="empty"><div className="ring-lg" />
            暂无预览<br />输入网址直接看（部分站点禁止内嵌，会显示空白）</div>
        )}
    </div>
  );
}

export default function RightPanel(p: RightPanelProps) {
  const count = (layer: string) => p.nodes.filter((n) => n.layer === layer).length;
  return (
    <aside id="right">
      <div className="tabs" id="rightTabs">
        {RIGHT_TABS.map((t) => (
          <button
            key={t.id} data-tab={t.id} className={p.tab === t.id ? 'sel' : ''}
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
                      className={`switch${s.on ? ' on' : ''}`} aria-label="开关"
                      onClick={() => p.onScopeToggle?.(s.name, !s.on)}
                    />
                  </div>
                ))}
              </div>
            </>
          )}
          <SemanticEditBox models={p.models} onSubmit={p.onSemanticEdit} />
        </div>
      ) : (
        <div>
          {p.tab === 'preview' && !p.paneContent?.preview
            ? <PreviewPane />
            : p.paneContent?.[p.tab] ?? (
            <div className="empty">
              <div className="ring-lg" />{EMPTY[p.tab][0]}<br />{EMPTY[p.tab][1]}
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
