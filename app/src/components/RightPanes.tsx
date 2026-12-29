// 右栏 文件/轨迹 页签（真数据，预览/任务已去掉）：
// 文件 = 本对话（含子对话）交付产物卡，右侧下拉选打开方式；
// 轨迹 = 只记关键节点（突破/TAG/高分沉淀）+子对话，
// 普通消息与低优先级节点过滤不列。
import { useActiveSession, useAppStore } from '../store/useAppStore';
import { useShallow } from 'zustand/shallow';
import type { Session } from '../lib/types';

const EMPTY_SESSIONS: Session[] = [];
import { IconChain } from './icons';
import { DeliverableCard, useDeliverables } from './Deliverables';
import { canonicalPathKey } from '../lib/deliverables';

const fmtTime = (t?: number) => (t
  ? new Date(t).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  })
  : '');

// ---------------- 文件（本对话交付产物） ----------------

export function FilesPane({ onMentionFile }: {
  onMentionFile?: (relPath: string) => void;
}) {
  // 选择器订阅（0.7.1）：hidden 保活时整 store 订阅让每次
  // 新建对话都重跑本页；只订页签与工作区路径
  const s = useAppStore(useShallow((st) => ({
    rightTab: st.rightTab, workspace: st.health?.workspace ?? '',
  })));
  const session = useActiveSession();
  // 右栏文件页 hidden 保活时不跑提取扫描（0.4.19），
  // 切到文件页签再跑（逐消息缓存命中，秒回）。
  const files = useDeliverables(s.rightTab === 'files');
  const workPath = session?.workPath || s.workspace || '';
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
        只列本对话（含子对话）的最终产物，共 {files.length} 个；中间报告/脚本/日志只进工作区不出卡；
        点文件卡右侧下拉选打开方式。
      </p>
      {files.map((f) => (
        // key 带 sessionId+workPath+canonical：旧版只 path，
        // 切对话同名文件复用同一组件，viewer/轮询串到上一
        // 个对话的文件（0.4.17）
        <DeliverableCard
          key={`${session.id}\u0000${workPath}\u0000${canonicalPathKey(f.path)}`}
          file={f} onMention={onMentionFile} />
      ))}
    </div>
  );
}

// ---------------- 轨迹 ----------------

interface TrajEvent {
  at: number; kind: 'node' | 'child';
  /** 主文案：节点提炼摘要本身（不再拼「关键节点 · TAG」前缀） */
  title: string;
  /** 次行小字：类型 · 子对话标题等，不与主文案重复 */
  sub: string; nodeId?: string; sessionId?: string;
  /** 节点优先级徽标：P0 突破/高分，P1 TAG/重要；子对话无徽标 */
  priority?: 'P0' | 'P1';
}

/** 节点标题清洗：提炼标题常自带「关键节点」首行/编号，与轨迹
 *  前缀叠在一起重复两遍（截图问题）。去掉这类空首行与行首
 *  编号，只留真正的摘要句；清洗后为空回退原文。 */
export const cleanTrajTitle = (raw: string): string => {
  const lines = (raw || '').split(/\n+/).map((x) => x.trim()).filter(Boolean)
    .filter((x) => !/^(关键节点|突破节点|记忆节点|节点)[:：]?$/.test(x));
  const joined = lines.join(' ').replace(/^\d+[.、)]\s*/, '').trim();
  return joined || (raw || '').trim() || '关键节点';
};

// 轨迹只记关键节点，不记每场对话原文：突破、TAG 因果链、
// 高分沉淀（score>=55）才上轨迹，普通消息与低优先级节点过滤掉
const isKeyNode = (n: { kind: string; score: number }) =>
  n.kind.includes('突破') || n.kind.startsWith('TAG') || n.score >= 55;
const nodePriority = (n: { kind: string; score: number }): 'P0' | 'P1' =>
  (n.kind.includes('突破') || n.score >= 80) ? 'P0' : 'P1';

export function TrajectoryPane() {
  // 只在轨迹页签可见时订 sessions：hidden 保活时不重跑
  // 子树扫描（旧版整 store 订阅+O(n²) 父链查找，新建对话
  // 也跟着卡）；切到轨迹页签 rightTab 变化即补订真值
  const s = useAppStore(useShallow((st) => ({
    sessions: st.rightTab === 'trajectory' ? st.sessions : EMPTY_SESSIONS,
    selectSession: st.selectSession, selectNode: st.selectNode,
    setConsoleOpen: st.setConsoleOpen,
  })));
  const session = useActiveSession();
  if (!session) {
    return (
      <div className="empty"><div className="ring-lg" />
        暂无关键轨迹<br />选中一个对话后，这里只列关键节点（突破 / TAG / 高分沉淀）
        与子对话，不记每条对话原文，普通消息会被过滤
      </div>
    );
  }
  const subtree = s.sessions.filter((x) => {
    let cur: typeof x | undefined = x;
    while (cur) { if (cur.id === session.id) return true; cur = s.sessions.find((y) => y.id === cur!.parent); }
    return false;
  });
  const keyNodes = subtree.flatMap((x) => x.nodes.filter(isKeyNode).map((n) => ({ ...n, _from: x })));
  const filteredMessages = session.messages.length;
  const filteredNodes = session.nodes.length - keyNodes.length;
  const events: TrajEvent[] = [
    ...keyNodes.map((n) => ({
      at: n.created, kind: 'node' as const,
      title: cleanTrajTitle(n.title), sub: n._from.id === session.id ? n.kind : `${n.kind} · 子对话「${n._from.title}」`, nodeId: n.id, sessionId: n._from.id,
      priority: nodePriority(n),
    })),
    ...subtree.filter((x) => x.id !== session.id).map((x) => ({
      at: x.created, kind: 'child' as const,
      title: x.title || '未命名子对话', sub: '子对话', sessionId: x.id,
    })),
  ].sort((a, b) => b.at - a.at).filter((ev, i, arr) =>
    arr.findIndex((x) => x.kind === ev.kind && x.title === ev.title) === i);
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
        只记关键点，废话已过滤（{filteredNote}）· 共 {totalEvents} 条
        {totalEvents > 100 ? '，显示最近 100 条' : ''}
      </p>
      {shownEvents.map((ev, i) => (
        <button
          key={`${ev.at}-${i}`} className="traj-row"
          onClick={() => {
            if (ev.nodeId) { if (ev.sessionId && ev.sessionId !== session.id) void s.selectSession(ev.sessionId); s.selectNode(ev.nodeId); s.setConsoleOpen(true); }
            else if (ev.sessionId) void s.selectSession(ev.sessionId);
          }}
        >
          <span className={`traj-ic ${ev.kind}`} aria-hidden="true">{ICON[ev.kind]}</span>
          <span className="traj-main">
            <b title={ev.title}>{ev.title}</b>
            <small>{ev.sub}</small>
          </span>
          <span className="traj-side">
            {ev.priority && (
              <span
                className={`traj-pri ${ev.priority === 'P0' ? 'p0' : ''}`}
                title={ev.priority === 'P0' ? 'P0 突破/关键' : 'P1 重要'}
              >{ev.priority}</span>
            )}
            <time>{fmtTime(ev.at)}</time>
          </span>
        </button>
      ))}
    </div>
  );
}
