// 右栏 文件/轨迹 页签（真数据，预览/任务已去掉）：
// 文件 = 本对话（含子对话）交付产物卡，右侧下拉选打开方式；
// 轨迹 = 只记关键节点（突破/TAG/高分沉淀）+子对话，
// 普通消息与低优先级节点过滤不列。
import { useActiveSession, useAppStore } from '../store/useAppStore';
import { IconChain } from './icons';
import { DeliverableCard, useDeliverables } from './Deliverables';
import { scrubVerbatimText } from '../lib/paths';

const errText = (e: unknown) =>
  scrubVerbatimText(e instanceof Error ? e.message : String(e));
const fmtTime = (t?: number) => (t
  ? new Date(t).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  })
  : '');

// ---------------- 文件（本对话交付产物） ----------------

export function FilesPane({ onMentionFile }: {
  onMentionFile?: (relPath: string) => void;
}) {
  const session = useActiveSession();
  const files = useDeliverables();
  if (!session) {
    return (
      <div className="empty"><div className="ring-lg" />
        暂无交付文件<br />选中一个对话后，这里只列这个对话（含子对话）交付的文件
      </div>
    );
  }
  if (!files.length) {
    return (
      <div className="empty"><div className="ring-lg" />
        本对话还没有交付文件<br />
        对话里产生/交付的文件会出现在这里和对话底部，点右侧下拉选打开方式
      </div>
    );
  }
  return (
    <div>
      <p className="mp-intro">
        只列本对话（含子对话）交付的文件，共 {files.length} 个；
        点文件卡右侧下拉选打开方式。
      </p>
      {files.map((f) => (
        <DeliverableCard key={f.path} file={f} onMention={onMentionFile} />
      ))}
    </div>
  );
}

// ---------------- 轨迹 ----------------

interface TrajEvent {
  at: number; kind: 'node' | 'child';
  title: string; sub: string; nodeId?: string; sessionId?: string;
  /** 节点优先级徽标：P0 突破/高分，P1 TAG/重要；子对话无徽标 */
  priority?: 'P0' | 'P1';
}

// 轨迹只记关键节点，不记每场对话原文：突破、TAG 因果链、
// 高分沉淀（score>=55）才上轨迹，普通消息与低优先级节点过滤掉
const isKeyNode = (n: { kind: string; score: number }) =>
  n.kind.includes('突破') || n.kind.startsWith('TAG') || n.score >= 55;
const nodePriority = (n: { kind: string; score: number }): 'P0' | 'P1' =>
  (n.kind.includes('突破') || n.score >= 80) ? 'P0' : 'P1';

export function TrajectoryPane() {
  const s = useAppStore();
  const session = useActiveSession();
  if (!session) {
    return (
      <div className="empty"><div className="ring-lg" />
        暂无关键轨迹<br />选中一个对话后，这里只列关键节点（突破 / TAG / 高分沉淀）
        与子对话，不记每条对话原文，普通消息会被过滤
      </div>
    );
  }
  const keyNodes = session.nodes.filter(isKeyNode);
  const filteredMessages = session.messages.length;
  const filteredNodes = session.nodes.length - keyNodes.length;
  const events: TrajEvent[] = [
    ...keyNodes.map((n) => ({
      at: n.created, kind: 'node' as const,
      title: `关键节点 · ${n.kind}`, sub: n.title, nodeId: n.id,
      priority: nodePriority(n),
    })),
    ...s.sessions.filter((x) => x.parent === session.id).map((x) => ({
      at: x.created, kind: 'child' as const,
      title: '子对话', sub: x.title, sessionId: x.id,
    })),
  ].sort((a, b) => b.at - a.at);
  const totalEvents = events.length;
  const shownEvents = events.slice(0, 100);
  const filteredNote =
    `已过滤 ${filteredMessages} 条普通消息、${filteredNodes} 个低优先级节点`;

  if (!events.length) {
    return (
      <div className="empty"><div className="ring-lg" />
        暂无关键轨迹<br />这里只记关键节点（突破 / TAG / 高分沉淀）与子对话，
        不记对话原文；{filteredNote}。
        出现突破、TAG 沉淀或开子对话后会出现在这里
      </div>
    );
  }
  const ICON = { node: IconChain, child: '›' } as const;
  return (
    <div>
      <p className="mp-intro">
        只记关键节点（突破 / TAG / 高分沉淀）与子对话，不记每条对话原文；
        {filteredNote}。最新在上，共 {totalEvents} 条
        {totalEvents > 100 ? '，只显示最近 100 条' : ''}。
      </p>
      {shownEvents.map((ev, i) => (
        <button
          key={`${ev.at}-${i}`} className="traj-row"
          onClick={() => {
            if (ev.nodeId) { s.selectNode(ev.nodeId); s.setConsoleOpen(true); }
            else if (ev.sessionId) void s.selectSession(ev.sessionId);
          }}
        >
          <span className={`traj-ic ${ev.kind}`}>{ICON[ev.kind]}</span>
          <span className="traj-main">
            <b>{ev.title}</b>
            <small>{ev.sub}</small>
          </span>
          {ev.priority && (
            <span
              title={ev.priority === 'P0' ? 'P0 突破/关键' : 'P1 重要'}
              style={{
                flex: 'none', fontSize: 11, fontWeight: 800, lineHeight: 1,
                padding: '3px 7px', borderRadius: 99,
                border: '1px solid var(--ink)',
                background: ev.priority === 'P0' ? 'var(--ink)' : 'transparent',
                color: ev.priority === 'P0' ? 'var(--bg)' : 'var(--ink)',
              }}
            >{ev.priority}</span>
          )}
          <time>{fmtTime(ev.at)}</time>
        </button>
      ))}
    </div>
  );
}
