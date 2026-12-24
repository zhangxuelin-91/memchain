// 局域网协同事件归约（纯逻辑，与 Rust memchain-team::collab
// 同口径，设计见 docs/team-collab-design.md）：队长机 seq 全序
// 定序，客户端只按 seq 增量合并；同一事件集合任意到达顺序、
// 重复到达，视图一致。聊天本地回显以 clientEventId 对账。
import type { TeamEvent, TeamSnapshot } from './types';

export const CAPTAIN_ID = 'captain';

export interface TeamProfile {
  name: string;
  /** 当前所用模型 slot，空=未选 */
  model: string;
  /** 多智能体各槽位模型（主+两副） */
  multiModels: string[];
  at: number;
}

export interface TeamChatMsg {
  seq: number;
  id: string;
  from: string;
  text: string;
  at: number;
  /** 本地回显待确认（事件回流对账后消失） */
  pending?: boolean;
  /** 发送失败保留，可重试 */
  failed?: boolean;
}

export type TeamTaskStatus = 'todo' | 'doing' | 'done';

export interface TeamTask {
  id: string;
  title: string;
  /** 指派人 memberId，空=未指派 */
  assignee: string;
  status: TeamTaskStatus;
  /** 子任务父任务 id，顶层分派为空 */
  parentTaskId: string;
  /** 队长拆分的主对话标题 */
  parentSessionTitle: string;
  createdBy: string;
  seq: number;
}

export interface TeamCollabState {
  members: string[];
  profiles: Record<string, TeamProfile>;
  chat: TeamChatMsg[];
  tasks: TeamTask[];
  captainSnapshot: TeamSnapshot | null;
  captainSnapshotSeq: number;
  /** 队员镜像：memberId -> 快照（队长只读看队员对话） */
  memberSnapshots: Record<string, TeamSnapshot>;
  pendingTransfer: { toMemberId: string; seq: number } | null;
  transferAccept: {
    fromMemberId: string; captainUrl: string; code: string; seq: number;
  } | null;
  lastSeq: number;
  ready: Record<string, boolean>;
  dissolved: boolean;
  announcement: string;
}
export const MAX_TEAM_SLOTS = 5;

const obj = (v: unknown): Record<string, unknown> =>
  (v && typeof v === 'object' && !Array.isArray(v)
    ? v as Record<string, unknown> : {});
const str = (v: unknown): string =>
  (typeof v === 'string' ? v.trim() : '');

function asSnapshot(v: unknown): TeamSnapshot | null {
  const p = obj(v);
  const snap = obj(p.snapshot ?? v);
  return snap.kind === 'snapshot' && Array.isArray(snap.sessions)
    ? snap as unknown as TeamSnapshot : null;
}

/** 增量合并：按 seq 去重排序，只保留新事件并入既有集合。
 * 返回合并后全集与游标；truncated（事件被裁剪/序号重置）
 * 时调用方应以 incoming 全量替换（见 TeamPanel）。 */
export function mergeTeamEvents(
  existing: TeamEvent[], incoming: TeamEvent[],
): { events: TeamEvent[]; cursor: number; added: number } {
  const bySeq = new Map<number, TeamEvent>();
  for (const e of existing) bySeq.set(e.seq, e);
  let added = 0;
  for (const e of incoming) {
    if (!bySeq.has(e.seq)) { bySeq.set(e.seq, e); added++; }
  }
  const events = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return {
    events,
    cursor: events.length ? events[events.length - 1].seq : 0,
    added,
  };
}

/** 事件集合 -> 协同视图（与 Rust reduce_events 同规则）。 */
export function reduceTeamEvents(events: TeamEvent[]): TeamCollabState {
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const st: TeamCollabState = {
    members: [], profiles: {}, chat: [], tasks: [],
    captainSnapshot: null, captainSnapshotSeq: 0,
    memberSnapshots: {}, pendingTransfer: null,
    transferAccept: null, lastSeq: 0,
    ready: {}, dissolved: false, announcement: '',
  };
  const taskById = new Map<string, TeamTask>();
  const chatIds = new Set<string>();
  let prevSeq = -1;
  for (const ev of sorted) {
    if (ev.seq === prevSeq) continue;
    prevSeq = ev.seq;
    st.lastSeq = Math.max(st.lastSeq, ev.seq);
    const from = str(ev.memberId);
    const p = obj(ev.payload);
    const at = typeof ev.at === 'number' ? ev.at : 0;
    switch (ev.type) {
      case 'join':
        if (from && !st.members.includes(from)) st.members.push(from);
        break;
      case 'profile':
        if (from) {
          st.profiles[from] = {
            name: str(p.name), model: str(p.model),
            multiModels: Array.isArray(p.multiModels)
              ? p.multiModels.map((x) => str(x)) : [],
            at,
          };
        }
        break;
      case 'chat': {
        const text = str(p.text);
        if (!text || !from) break;
        const id = str(p.id) || `seq-${ev.seq}`;
        if (chatIds.has(id)) break;
        chatIds.add(id);
        st.chat.push({ seq: ev.seq, id, from, text, at });
        break;
      }
      case 'task':
      case 'subtask': {
        if (ev.type === 'task' && from !== CAPTAIN_ID) break;
        const title = str(p.title);
        if (!title) break;
        const id = str(ev.type === 'task' ? p.taskId : p.subId)
          || `seq-${ev.seq}`;
        if (taskById.has(id)) break;
        // 子任务指派只能是创建者本人（payload 填别人是冒名
        // 分派，归约改回创建者）；父任务不在视图（被裁剪/
        // 伪造）时升顶层，不做界面看不见的孤儿。与 Rust
        // collab::reduce_events 同口径。
        const parentId = str(p.parentTaskId);
        const task: TeamTask = {
          id, title,
          assignee: ev.type === 'subtask' ? from : str(p.assignee),
          status: 'todo',
          parentTaskId: parentId && taskById.has(parentId) ? parentId : '',
          parentSessionTitle: str(p.parentSessionTitle),
          createdBy: from, seq: ev.seq,
        };
        taskById.set(id, task);
        st.tasks.push(task);
        break;
      }
      case 'task-status': {
        const status = str(p.status) as TeamTaskStatus;
        if (!['todo', 'doing', 'done'].includes(status)) break;
        const t = taskById.get(str(p.taskId));
        // 未指派任务队员改状态即认领，之后只有认领者/队长
        // 能再改（防两人同时开工、状态被反复翻）。同 Rust 口径。
        if (t && (from === CAPTAIN_ID || t.assignee === from)) {
          t.status = status;
        } else if (t && !t.assignee && from) {
          t.assignee = from;
          t.status = status;
        }
        break;
      }
      case 'snapshot': {
        if (from !== CAPTAIN_ID) break;
        const snap = asSnapshot(ev.payload);
        if (snap) {
          st.captainSnapshot = snap;
          st.captainSnapshotSeq = ev.seq;
        }
        break;
      }
      case 'member-snapshot': {
        if (!from || from === CAPTAIN_ID) break;
        const snap = asSnapshot(ev.payload);
        if (snap) st.memberSnapshots[from] = snap;
        break;
      }
      case 'transfer':
        if (from === CAPTAIN_ID && str(p.toMemberId)) {
          st.pendingTransfer = { toMemberId: str(p.toMemberId), seq: ev.seq };
        }
        break;
      case 'transfer-accept': {
        const fromId = str(p.fromMemberId);
        const designated = st.pendingTransfer?.toMemberId === from;
        if (designated && fromId === from && str(p.captainUrl) && str(p.code)) {
          st.transferAccept = {
            fromMemberId: fromId, captainUrl: str(p.captainUrl),
            code: str(p.code), seq: ev.seq,
          };
          st.pendingTransfer = null;
        }
        break;
      }
      case 'ready':
        if (from) st.ready[from] = p.ready !== false;
        break;
      case 'dissolve':
        if (from === CAPTAIN_ID) st.dissolved = true;
        break;
      case 'reopen':
        if (from === CAPTAIN_ID) st.dissolved = false;
        break;
      case 'announce':
        if (from === CAPTAIN_ID) st.announcement = str(p.text);
        break;
      case 'takeover': {
        if (from !== CAPTAIN_ID) break;
        const task = taskById.get(str(p.taskId));
        if (task) {
          task.assignee = CAPTAIN_ID;
          // 已完成任务接管不复活
        }
        break;
      }
      case 'reassign': {
        // 队长改派已有任务（同 Rust 口径）：状态保留、已完成
        // 不改派、目标须为房间成员或队长本人
        if (from !== CAPTAIN_ID) break;
        const task = taskById.get(str(p.taskId));
        const to = str(p.assignee);
        if (task && task.status !== 'done'
          && (to === CAPTAIN_ID || st.members.includes(to))) {
          task.assignee = to;
        }
        break;
      }
      case 'leave': {
        st.members = st.members.filter((m) => m !== from);
        delete st.ready[from];
        break;
      }
      case 'kick': {
        if (from !== CAPTAIN_ID) break;
        const who = str(p.memberId);
        st.members = st.members.filter((m) => m !== who);
        delete st.ready[who];
        break;
      }
      default:
        break;
    }
  }
  return st;
}

/** 本地回显对账：已确认聊天（事件流）+ 未回流的本地待确认，
 * 按 id 去重，待确认排在最后（发送顺序）。 */
export function reconcileChat(
  confirmed: TeamChatMsg[], pending: TeamChatMsg[],
): TeamChatMsg[] {
  const ids = new Set(confirmed.map((m) => m.id));
  return [...confirmed, ...pending.filter((m) => !ids.has(m.id))];
}

/** 防抖合并：窗口内多次调用只执行最后一次（资料发布用；
 * 内容不变不发由调用方比对签名）。返回取消函数。 */
export function debounceLatest<T extends unknown[]>(
  fn: (...args: T) => void, ms: number,
): { call: (...args: T) => void; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    call: (...args: T) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; fn(...args); }, ms);
    },
    cancel: () => { if (timer) clearTimeout(timer); timer = null; },
  };
}

/** 资料签名：昵称/模型/多智能体任一变化才重新发布。 */
export function profileSignature(p: {
  name: string; model: string; multiModels: string[];
}): string {
  return JSON.stringify([p.name, p.model, p.multiModels]);
}

export const TASK_STATUS_LABEL: Record<TeamTaskStatus, string> = {
  todo: '待做', doing: '进行中', done: '已完成',
};

export interface TeamFriend {
  id: string; name: string; address: string; memberId: string;
}
const FRIENDS_KEY = 'memchain-team-friends';
export function loadFriends(): TeamFriend[] {
  try {
    const raw = JSON.parse(localStorage.getItem(FRIENDS_KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((f) => f && f.name) : [];
  } catch { return []; }
}
export function saveFriends(friends: TeamFriend[]) {
  try { localStorage.setItem(FRIENDS_KEY, JSON.stringify(friends.slice(0, 100))); }
  catch { /* 本机存不下时本次会话仍可用 */ }
}
/** 心跳间隔：上提到 App 常驻后 10 秒一次，绿点更快变灰。 */
export const HEARTBEAT_MS = 10_000;
/** 在线判定：资料心跳 35 秒内（容忍两次心跳丢失）。 */
export function isOnline(
  profiles: Record<string, TeamProfile>, id: string, now = Date.now(),
): boolean {
  const at = profiles[id]?.at ?? 0;
  return at > 0 && now - at < 35_000;
}
