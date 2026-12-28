// 局域网协同事件归约（纯逻辑，与 Rust memchain-team::collab
// 同口径，设计见 docs/team-collab-design.md）：队长机 seq 全序
// 定序，客户端只按 seq 增量合并；同一事件集合任意到达顺序、
// 重复到达，视图一致。聊天本地回显以 clientEventId 对账。
import type {
  TeamEvent, TeamSnapshot, TeamSnapshotSession,
} from './types';

export const CAPTAIN_ID = 'captain';
/** 在线判定窗（毫秒）：资料心跳在此窗内算在线（Rust collab
 * ONLINE_WINDOW_MS 同数值，容忍两次心跳丢失）。 */
export const ONLINE_WINDOW_MS = 35_000;
/** 接管同意过期宽限（毫秒）：请求过期后此窗内回执的同意
 * 仍可执行（Rust TAKEOVER_CONSENT_GRACE_MS 同数值）。 */
export const TAKEOVER_CONSENT_GRACE_MS = 5 * 60_000;
/** 归约层拒绝记录保留上限（条，同 Rust）。 */
export const MAX_TAKEOVER_REJECTIONS = 50;

/** 房间码规范化：去空白转大写（自定义码 4-12 位字母/
 * 数字/连字符；旧 6 位数字码是其子集，兼容存量房间）。
 * roomHash 指纹与全部码比对都以规范化后为准。 */
export function normalizeTeamCode(code: string): string {
  return code.trim().toUpperCase();
}
/** 房间码校验（后端同口径：4-12 位字母数字连字符大写）。 */
export function isValidTeamCode(code: string): boolean {
  const c = normalizeTeamCode(code);
  return /^[A-Z0-9-]{4,12}$/.test(c)
    && !c.startsWith('-') && !c.endsWith('-');
}

/** 队长机地址规范化（Rust lan::normalize_captain_url 同规则
 * 镜像，api.ts normalizeCaptainUrl 同一份规则）：补 scheme/
 * 默认端口、剥路径、主机名标签与纯数字主机 IPv4 严格校验。
 * 转让接任广播在归约层用它校验+规范化，畸形地址不迁移全队。 */
export function normalizeCaptainUrl(input: string): string | null {
  const t = input.trim();
  if (!t || /\s/.test(t)) return null;
  let scheme = 'http';
  let rest = t;
  const schemeAt = t.indexOf('://');
  if (schemeAt >= 0) {
    scheme = t.slice(0, schemeAt).toLowerCase();
    if (scheme !== 'http' && scheme !== 'https') return null;
    rest = t.slice(schemeAt + 3);
  }
  const authority = rest.split(/[/?#]/)[0];
  if (!authority || authority.includes('@')) return null;
  let host: string;
  let portStr: string | undefined;
  if (authority.startsWith('[')) {
    const close = authority.indexOf(']');
    if (close < 0) return null;
    const inside = authority.slice(1, close);
    if (!inside || !/^[0-9a-fA-F:.]+$/.test(inside)) return null;
    const tail = authority.slice(close + 1);
    if (tail === '') portStr = undefined;
    else if (tail.startsWith(':')) portStr = tail.slice(1);
    else return null;
    host = `[${inside.toLowerCase()}]`;
  } else {
    const colon = authority.indexOf(':');
    const rawHost = colon >= 0 ? authority.slice(0, colon) : authority;
    portStr = colon >= 0 ? authority.slice(colon + 1) : undefined;
    if (portStr !== undefined && portStr.includes(':')) return null;
    if (!rawHost || !/^[A-Za-z0-9._-]+$/.test(rawHost)) return null;
    const trimmed = rawHost.replace(/\.+$/, '');
    if (!trimmed || trimmed.split('.').some(
      (label) => !label || label.startsWith('-') || label.endsWith('-'),
    )) return null;
    if (/^[0-9.]+$/.test(trimmed)) {
      const parts = trimmed.split('.');
      const ok = parts.length === 4 && parts.every((part) =>
        part.length >= 1 && part.length <= 3
        && !(part.length > 1 && part.startsWith('0'))
        && Number(part) <= 255);
      if (!ok) return null;
    }
    host = trimmed.toLowerCase();
  }
  let port: number | null = null;
  if (portStr !== undefined && portStr !== '') {
    if (!/^\d+$/.test(portStr)) return null;
    port = Number(portStr);
    if (port < 1 || port > 65535) return null;
  }
  if (port === null && scheme === 'http') port = 17890;
  return port === null ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
}

/** profile 自报局域网地址校验：只认私网/回环 IPv4 与 .local
 * 主机名。超级/中转申请直发队友机靠它，不再靠 UDP 附近
 * 列表按昵称猜（昵称未设时 profile 名是 member-xxx、信标
 * 名是主机名，永远对不上——2026-12-27 比赛实机根因；
 * 交换机/AP 隔离挡 UDP 时同理）。公网地址一律不认，
 * 防 profile 伪造把申请发到外网。 */
export function sanitizeProfileLanUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const url = normalizeCaptainUrl(raw);
  if (!url) return '';
  const host = url.replace(/^https?:\/\//, '').split(':')[0]
    .replace(/^\[|\]$/g, '');
  if (host.endsWith('.local')) return url;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!m) return '';
  const [a, b] = [Number(m[1]), Number(m[2])];
  const priv = a === 10 || a === 127
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127);
  return priv ? url : '';
}

/** 队员用量（profile 心跳自报）：sessions 为本机对话总数，
 * messages/nodes/chars 只统计已加载对话（懒加载未拉的
 * 不冒充全量，界面标注「已加载」）。旧队员缺席=未同步。 */
export interface TeamUsage {
  sessions: number; messages: number; nodes: number; chars: number;
  /** 正在生成（第3轮 profile 自报，队长看谁在跑模型） */
  busy?: boolean;
}
export interface TeamProfile {
  name: string;
  /** 当前所用模型 slot，空=未选 */
  model: string;
  /** 多智能体各槽位模型（主+两副） */
  multiModels: string[];
  /** 本机可用模型 slot 列表（profile 上报，供队长为队友选模型；
   * 旧版队员缺席=还没上报，队长端明说不猜） */
  availableModels: string[];
  /** 本机局域网地址（profile 心跳自报，超级/中转申请直发
   * 用；旧版缺席为空串，退回好友地址/附近发现） */
  lanUrl: string;
  /** UDP 发现身份 id（profile 自报，附近列表按 id 对人
   * 不靠昵称；旧版缺席为空串） */
  peerId: string;
  usage?: TeamUsage;
  /** 对方软件版本（第3轮 profile 自报；旧版缺席为空串，
   * 跨版本提示据此，不猜） */
  version: string;
  at: number;
}
/** 队长为队员指定的模型（model-assign 事件，只认队长发的、
 * 每人最新一条胜；model 空=撤销指定）。队员端本地有该模型
 * 才真切换，没有明说未切换。 */
export interface TeamModelAssign {
  model: string; seq: number;
}
/** 队长给队员定的 Skill/MCP 作用域（skill-scope 事件，
 * 只认队长发的、每人最新一条胜）。 */
export interface TeamSkillScope {
  skills: string[]; mcp: string[]; seq: number;
}

/** 队伍聊天附件（第3轮）：图片/小文件 base64 随事件走，
 * 上限与 Rust collab CHAT_ATTACHMENT_MAX_BYTES 同数值。 */
export interface TeamChatAttachment {
  name: string; kind: 'image' | 'file'; size: number; dataUrl: string;
}
export const CHAT_ATTACHMENT_MAX_BYTES = 180_000;
/** 聊天附件清洗（与 Rust sanitize_chat_attachment 同口径）：
 * 图片限常见 mime 的 base64 data URL，文件限 base64 data
 * URL，本体/声明大小封顶；不合形回 undefined。 */
export function sanitizeChatAttachment(
  v: unknown,
): TeamChatAttachment | undefined {
  const a = obj(v);
  const kind = str(a.kind);
  if (kind !== 'image' && kind !== 'file') return undefined;
  const dataUrl = typeof a.dataUrl === 'string' ? a.dataUrl.trim() : '';
  if (!dataUrl || dataUrl.length > CHAT_ATTACHMENT_MAX_BYTES * 4 / 3 + 128) {
    return undefined;
  }
  const at = dataUrl.indexOf(';base64,');
  if (at < 0) return undefined;
  const meta = dataUrl.slice(0, at);
  const b64 = dataUrl.slice(at + 8);
  if (!b64 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return undefined;
  if (kind === 'image' && !['data:image/png', 'data:image/jpeg',
    'data:image/jpg', 'data:image/gif', 'data:image/webp'].includes(meta)) {
    return undefined;
  }
  if (kind === 'file' && !meta.startsWith('data:')) return undefined;
  const size = typeof a.size === 'number' && Number.isFinite(a.size)
    ? Math.trunc(a.size) : 0;
  if (size < 0 || size > CHAT_ATTACHMENT_MAX_BYTES) return undefined;
  const name = str(a.name).replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, 120) || '附件';
  return { name, kind, size, dataUrl };
}
export interface TeamChatMsg {
  seq: number;
  id: string;
  from: string;
  text: string;
  attachment?: TeamChatAttachment;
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
  /** 队长主对话 id（镜像对账键，队员导入后挂子对话用） */
  parentSessionId: string;
  /** 分派时已存在的子对话 id（绑定由事件流重建，不只靠本机缓存） */
  childSessionId: string;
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
  pendingTransfer: {
    toMemberId: string; seq: number;
    /** 旧队长自报 memberId（接任重放 remap captain 归属） */
    captainMemberId: string;
  } | null;
  /** 已移出未解除的 memberId（队长 unban 入口；权威名单
   * 另由 pull banned 下发，事件裁剪兜底） */
  banned: string[];
  transferAccept: {
    fromMemberId: string; captainUrl: string; code: string; seq: number;
  } | null;
  lastSeq: number;
  ready: Record<string, boolean>;
  dissolved: boolean;
  announcement: string;
  /** 队长改码广播的当前房间码（room-code 事件，空=未改过） */
  roomCode: string;
  /** memberId -> 队长定的 Skill/MCP 作用域 */
  skillScopes: Record<string, TeamSkillScope>;
  /** memberId -> 队长指定的模型 */
  modelAssigns: Record<string, TeamModelAssign>;
  /** 接管握手 requestId -> 请求（队长请求、对方同意/拒绝，
   * 与 Rust collab 同口径；同意后队长端才真发 takeover） */
  takeoverRequests: Record<string, TeamTakeoverRequest>;
  /** 归约层拒绝的接管/改派（最近若干条，同 Rust）：在线
   * 未同意时事件不生效且在此明示原因，不假报成功。 */
  takeoverRejections: TeamTakeoverRejection[];
  /** 超级智能体房间申请 requestId -> 状态（super-request/
   * response/revoke 事件归约；令牌密封回执不进归约视图，
   * 落账走 sidecar room-apply） */
  superRoom: Record<string, TeamSuperRoomRequest>;
}
export interface TeamSuperRoomRequest {
  requestId: string;
  fromMemberId: string;
  toMemberId: string;
  models: string[];
  sessionId: string;
  status: 'pending' | 'accepted' | 'declined' | 'revoked';
  seq: number;
}
export interface TeamTakeoverRejection {
  seq: number;
  kind: 'takeover' | 'reassign';
  taskId: string;
  /** 原指派人（被接管/被改派走任务的人） */
  fromMemberId: string;
  toMemberId: string;
  reason: string;
}
export interface TeamTakeoverRequest {
  requestId: string;
  toMemberId: string;
  taskIds: string[];
  taskTitles: string[];
  status: 'pending' | 'accepted' | 'refused';
  seq: number;
  /** 过期时刻（队长机毫秒戳，0=不设） */
  expiresAt: number;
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

/** 前端保留的聊天窗口（条）：更早的聊天不再进归约/渲染，
 * 任务/转让等结构事件全保留。 */
export const MAX_TEAM_CHAT_EVENTS = 300;
/** 子任务保留上限（rooms MAX_SUBTASKS_* 同数值） */
export const MAX_SUBTASKS_PER_PARENT = 40;
export const MAX_SUBTASKS_PER_MEMBER = 80;

/** 增量合并：按 seq 去重排序，只保留新事件并入既有集合。
 * 返回合并后全集与游标；truncated（事件被裁剪/序号重置）
 * 时调用方应以 incoming 全量替换（见 TeamPanel）。
 * 剪枝（与队长机 rooms prune_superseded_snapshots 同口径
 * 同数值，0.4.17 结构洪泛防护）：snapshot/member-
 * snapshot/profile/ready 每人最新；join/leave 每人最新
 * 各一条+最早 join（departed 墓碑/认人锚点/去重键不破）；announce
 * 队长最新（+解散前冻结份）；dissolve/reopen 队长最新
 * 一对；subtask 每父/每人上限——不剪时自动快照、ready
 * 刷屏与结构事件洪泛在本机 events 里无限堆积、挤掉
 * 任务，每轮长轮询全量归约越来越卡；聊天只留最近
 * MAX_TEAM_CHAT_EVENTS 条。游标按剪枝前最大 seq 算，
 * 剪掉旧事件不回退游标。 */
export function mergeTeamEvents(
  existing: TeamEvent[], incoming: TeamEvent[],
): { events: TeamEvent[]; cursor: number; added: number } {
  const bySeq = new Map<number, TeamEvent>();
  for (const e of existing) bySeq.set(e.seq, e);
  let added = 0;
  for (const e of incoming) {
    if (!bySeq.has(e.seq)) { bySeq.set(e.seq, e); added++; }
  }
  const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const cursor = sorted.length ? sorted[sorted.length - 1].seq : 0;
  const seenLatest = new Set<string>();
  // 解散前每人最新 profile + 最新公告额外保留：解散期
  // 心跳只更新 at、昵称/公告冻结在解散前那份，只留全局
  // 最新会把冻结值换成解散期改的，归约与全量日志分叉。
  // rooms prune_superseded_snapshots 同口径。
  const keepBeforeDissolve = new Set<number>();
  {
    // 只认最新 dissolve 前的冻结份：每轮 dissolve 都留
    // 一份时 announce+dissolve+reopen 循环照样洪泛
    let lastDissolveAt = -1;
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i].type === 'dissolve'
        && str(sorted[i].memberId) === CAPTAIN_ID) lastDissolveAt = i;
    }
    if (lastDissolveAt >= 0) {
      const latestProfileAt = new Map<string, number>();
      let latestAnnounceAt = -1;
      for (let i = 0; i < lastDissolveAt; i++) {
        const e = sorted[i];
        if (e.type === 'profile') latestProfileAt.set(str(e.memberId), i);
        else if (e.type === 'announce' && str(e.memberId) === CAPTAIN_ID) {
          latestAnnounceAt = i;
        }
      }
      for (const idx of latestProfileAt.values()) {
        keepBeforeDissolve.add(idx);
      }
      if (latestAnnounceAt >= 0) keepBeforeDissolve.add(latestAnnounceAt);
    }
  }
  // 接管/改派前每人最新 profile 额外保留（同 rooms）：归约
  // 同意门控按事件时点前的心跳判在线，只留全局最新时历史
  // 拒绝会因心跳被剪翻案（在线未同意的接管事后生效）。
  const keepBeforeTakeover = new Set<number>();
  {
    const latestProfileAt = new Map<string, number>();
    for (let i = 0; i < sorted.length; i++) {
      const e = sorted[i];
      if (e.type === 'profile') latestProfileAt.set(str(e.memberId), i);
      else if ((e.type === 'takeover' || e.type === 'reassign')
        && str(e.memberId) === CAPTAIN_ID) {
        for (const idx of latestProfileAt.values()) {
          keepBeforeTakeover.add(idx);
        }
      }
    }
  }
  // 每人最早 join：isKnownMember 时序认人锚点（同 rooms）
  const firstJoin = new Set<number>();
  {
    const seenJoin = new Set<string>();
    for (let i = 0; i < sorted.length; i++) {
      const e = sorted[i];
      if (e.type === 'join' && !seenJoin.has(str(e.memberId))) {
        seenJoin.add(str(e.memberId));
        firstJoin.add(i);
      }
    }
  }
  let chatKept = 0;
  const subtaskByParent = new Map<string, number>();
  const subtaskByMember = new Map<string, number>();
  const keep = new Array<boolean>(sorted.length).fill(true);
  for (let i = sorted.length - 1; i >= 0; i--) {
    const e = sorted[i];
    const from = str(e.memberId);
    if (e.type === 'snapshot' || e.type === 'member-snapshot'
      || e.type === 'profile' || e.type === 'ready') {
      const key = `${e.type}\0${from}`;
      if (seenLatest.has(key) && !keepBeforeDissolve.has(i)
        && !keepBeforeTakeover.has(i)) keep[i] = false;
      else seenLatest.add(key);
    } else if (e.type === 'join' || e.type === 'leave') {
      // 每人最新 join、最新 leave + 最早 join（同 rooms）：
      // 反复进出不挤任务；leave 分开留保其去重键，重入后
      // 旧 leave 重试不被当新事件再踢人
      const key = `${e.type}\0${from}`;
      if (seenLatest.has(key) && !firstJoin.has(i)) keep[i] = false;
      else seenLatest.add(key);
    } else if (e.type === 'skill-scope' || e.type === 'model-assign') {
      // 只认队长发、每目标最新一条（同 profile 剪枝口径）；
      // 非队长发的归约忽略，直接剪不堆积
      if (from !== CAPTAIN_ID) keep[i] = false;
      else {
        const key = `${e.type}\0${str(obj(e.payload).memberId)}`;
        if (seenLatest.has(key)) keep[i] = false;
        else seenLatest.add(key);
      }
    } else if (e.type === 'room-code') {
      if (from !== CAPTAIN_ID) keep[i] = false;
      else {
        const key = `room-code\0${from}`;
        if (seenLatest.has(key)) keep[i] = false;
        else seenLatest.add(key);
      }
    } else if (e.type === 'announce') {
      if (from !== CAPTAIN_ID) keep[i] = false;
      else {
        const key = `announce\0${from}`;
        if (seenLatest.has(key) && !keepBeforeDissolve.has(i)) keep[i] = false;
        else seenLatest.add(key);
      }
    } else if (e.type === 'dissolve' || e.type === 'reopen') {
      // 只留队长最新一对（同 rooms）；非队长归约忽略直接剪
      if (from !== CAPTAIN_ID) keep[i] = false;
      else {
        const key = `${e.type}\0${from}`;
        if (seenLatest.has(key)) keep[i] = false;
        else seenLatest.add(key);
      }
    } else if (e.type === 'subtask') {
      const parent = str(obj(e.payload).parentTaskId);
      const byParent = subtaskByParent.get(parent) ?? 0;
      const byMember = subtaskByMember.get(from) ?? 0;
      if (byParent >= MAX_SUBTASKS_PER_PARENT
        || byMember >= MAX_SUBTASKS_PER_MEMBER) {
        keep[i] = false;
      } else {
        subtaskByParent.set(parent, byParent + 1);
        subtaskByMember.set(from, byMember + 1);
      }
    } else if (e.type === 'super-request'
      || e.type === 'super-response' || e.type === 'super-revoke') {
      // 超级申请事件每申请每类只留最新（撤销按模型分开留），
      // 防申请/回执在事件集里无限堆积；落账去重在 sidecar
      const pp = obj(e.payload);
      const key = `${e.type}\0${str(pp.requestId)}`
        + (e.type === 'super-revoke'
          ? `\0${str(pp.modelSlot)}` : '');
      if (seenLatest.has(key)) keep[i] = false;
      else seenLatest.add(key);
    } else if (e.type === 'chat') {
      chatKept++;
      if (chatKept > MAX_TEAM_CHAT_EVENTS) keep[i] = false;
    }
  }
  return { events: sorted.filter((_, i) => keep[i]), cursor, added };
}

const asUsage = (v: unknown): TeamUsage | undefined => {
  const u = obj(v);
  const n = (x: unknown) => (typeof x === 'number'
    && Number.isFinite(x) && x >= 0 ? Math.trunc(x) : null);
  const sessions = n(u.sessions); const messages = n(u.messages);
  const nodes = n(u.nodes); const chars = n(u.chars);
  return sessions === null || messages === null
    || nodes === null || chars === null
    ? undefined : { sessions, messages, nodes, chars,
      busy: u.busy === true };
};
const asNameList = (v: unknown, cap = 200): string[] => (Array.isArray(v)
  ? [...new Set(v.map((x) => str(x).slice(0, 160)).filter(Boolean))]
    .slice(0, cap)
  : []);
/** profile 可用模型列表上限（与 Rust collab 同数值）：profile
 * payload 有 16KB 上限，列表封顶防心跳被拒、在线点全灰。 */
export const MAX_AVAILABLE_MODELS = 60;

/** 队长可为队友指定的模型：上报列表 + 他当前模型 + 多智能体
 * 槽位合并去重。只认 availableModels 时，队友提供商模型表
 * 为空/未拉取、或列表被 60 上限截断在当前模型之前，分配
 * 面板就读不到他明明在用的模型（0.6.6 紧急修）；当前/槽位
 * 模型是他本机确有，优先排前。借来的中转/超级槽位不是他
 * 本机模型，不列。 */
export function assignableModels(
  prof: Pick<TeamProfile, 'model' | 'multiModels' | 'availableModels'>
    | undefined,
): string[] {
  if (!prof) return [];
  const borrowed = (m: string) => m.startsWith('team-relay /')
    || m.startsWith('team-super /');
  return [...new Set(
    [prof.model, ...prof.multiModels, ...prof.availableModels]
      .map((m) => str(m).slice(0, 160))
      .filter((m) => m && !borrowed(m)),
  )].slice(0, MAX_AVAILABLE_MODELS);
}

/** 接管/改派同意门控（与 Rust collab takeover_gate 同口径）：
 * 原指派人为空/队长本人/与目标相同直接放行；否则须已同意
 * （accepted 请求覆盖该任务或其祖先——连带子任务随父任务
 * 同意交接，且同意未过期超宽限）或离线（无心跳/置零/超出
 * 在线窗/已退出）。放行返回 null，拒绝返回人话原因。atMs
 * 为队长机时钟时点（归约传事件 at，界面预检传校正后 now）。
 * 界面 push 前先问它，拒绝明示不假报成功；归约层再验一遍，
 * 绕过界面直推事件同样不生效。 */
export function takeoverGateReason(
  st: TeamCollabState, task: TeamTask, to: string, atMs: number,
  departed?: Set<string>,
): string | null {
  const owner = task.assignee;
  if (!owner || owner === CAPTAIN_ID || owner === to) return null;
  const byId = new Map(st.tasks.map((t) => [t.id, t]));
  const consented = Object.values(st.takeoverRequests).some((r) => {
    if (r.status !== 'accepted' || r.toMemberId !== owner) return false;
    if (r.expiresAt > 0 && atMs > r.expiresAt + TAKEOVER_CONSENT_GRACE_MS) {
      return false;
    }
    let cur: TeamTask | undefined = task;
    const seen = new Set<string>();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      if (r.taskIds.includes(cur.id)) return true;
      cur = cur.parentTaskId ? byId.get(cur.parentTaskId) : undefined;
    }
    return false;
  });
  if (consented) return null;
  const heartbeat = st.profiles[owner]?.at ?? 0;
  const age = atMs - heartbeat;
  const online = !(departed?.has(owner)) && heartbeat > 0
    && age < ONLINE_WINDOW_MS && age > -ONLINE_WINDOW_MS;
  // 与 Rust super_lane takeover_allowed 同判定/同文案
  return online
    ? '对方在线且未同意：不可接管，先发接管请求等同意' : null;
}

/** 事件集合 -> 协同视图（与 Rust reduce_events 同规则）。 */
export function reduceTeamEvents(events: TeamEvent[]): TeamCollabState {
  // 同 seq 冲突确定性收敛（同 Rust）：只按 seq 排序时
  // 去重留谁取决于到达顺序，视图分叉。
  const sorted = [...events].sort((a, b) => a.seq - b.seq
    || String(a.type).localeCompare(String(b.type))
    || str(a.memberId).localeCompare(str(b.memberId))
    || (a.at ?? 0) - (b.at ?? 0)
    || JSON.stringify(a.payload ?? null)
      .localeCompare(JSON.stringify(b.payload ?? null)));
  const st: TeamCollabState = {
    members: [], profiles: {}, chat: [], tasks: [],
    captainSnapshot: null, captainSnapshotSeq: 0,
    memberSnapshots: {}, pendingTransfer: null, banned: [],
    transferAccept: null, lastSeq: 0,
    ready: {}, dissolved: false, announcement: '',
    roomCode: '', skillScopes: {}, modelAssigns: {},
    takeoverRequests: {}, takeoverRejections: [],
    superRoom: {},
  };
  const taskById = new Map<string, TeamTask>();
  const chatIds = new Set<string>();
  const boundChildren = new Set<string>();
  // 目标是不是房间里真实存在的人（Rust is_known_member 同
  // 口径）：join 名单在册，或有未被 leave/kick 置零的心跳
  // 资料（join 事件会被窗口裁掉，老成员靠资料认人）。
  // 剪枝后的日志里每人只剩最新 profile：改派/转让发生在
  // 最新心跳之前时，按时序 profile 还没出现、目标会被误判
  // 不存在而丢事件（全量日志却生效，Rust/TS 分叉）。故预扫
  // 「曾经有过 profile」集合，时序上未退出/被踢者即认人；
  // 已退出者由 departed 集挡住，旧指名不能凭未来心跳复活。
  const everProfile = new Set<string>();
  for (const ev of sorted) {
    if (ev.type === 'profile' && str(ev.memberId)) {
      everProfile.add(str(ev.memberId));
    }
  }
  const departed = new Set<string>();
  const isKnownMember = (id: string): boolean =>
    st.members.includes(id) || (st.profiles[id]?.at ?? 0) > 0
    || (everProfile.has(id) && !departed.has(id));
  let prevSeq = -1;
  for (const ev of sorted) {
    if (ev.seq === prevSeq) continue;
    prevSeq = ev.seq;
    st.lastSeq = Math.max(st.lastSeq, ev.seq);
    // 解散即冻结（同 Rust）：除重开/退出/踢人清理外不再
    // 改视图，灰行任务不被改状态。profile 心跳例外且只
    // 更新 at：core 解散后放行心跳（队长看谁在线决定
    // 重开），at 也冻住则在线判定全按解散前算、与 core
    // 口径矛盾。昵称/模型仍冻结。
    if (st.dissolved
      && !['reopen', 'leave', 'kick', 'unban'].includes(ev.type)) {
      if (ev.type === 'profile') {
        const fromId = str(ev.memberId);
        const atMs = typeof ev.at === 'number' ? ev.at : 0;
        if (fromId) {
          departed.delete(fromId);
          if (st.profiles[fromId]) {
            st.profiles[fromId].at = atMs;
            const u = asUsage(obj(ev.payload).usage);
            if (u) st.profiles[fromId].usage = u;
          } else {
            const pp = obj(ev.payload);
            st.profiles[fromId] = {
              name: str(pp.name), model: str(pp.model),
              multiModels: [],
              availableModels: asNameList(
                pp.availableModels, MAX_AVAILABLE_MODELS),
              lanUrl: sanitizeProfileLanUrl(pp.lanUrl),
              peerId: str(pp.peerId).slice(0, 128),
              usage: asUsage(pp.usage),
              version: str(pp.version).slice(0, 32), at: atMs,
            };
          }
        }
      }
      continue;
    }
    const from = str(ev.memberId);
    const p = obj(ev.payload);
    const at = typeof ev.at === 'number' ? ev.at : 0;
    switch (ev.type) {
      case 'join':
        if (from) departed.delete(from);
        if (from && !st.members.includes(from)) st.members.push(from);
        // 被踢后手动凭码重进成功：黑名单同步摘除（同 Rust），
        // 模型列表/申请资格随 profile 心跳恢复，不被旧黑
        // 名单误挡；队长 unban 路径保留（只摘名单不拉回）
        if (from) st.banned = st.banned.filter((m) => m !== from);
        break;
      case 'profile':
        if (from) {
          departed.delete(from);
          st.profiles[from] = {
            name: str(p.name), model: str(p.model),
            multiModels: Array.isArray(p.multiModels)
              ? p.multiModels.map((x) => str(x)) : [],
            // 旧版心跳不带 availableModels：保留上一份列表，
            // 不因字段缺席把队长可选模型清没
            availableModels: Array.isArray(p.availableModels)
              ? asNameList(p.availableModels, MAX_AVAILABLE_MODELS)
              : (st.profiles[from]?.availableModels ?? []),
            lanUrl: sanitizeProfileLanUrl(p.lanUrl)
              || (st.profiles[from]?.lanUrl ?? ''),
            peerId: str(p.peerId).slice(0, 128)
              || (st.profiles[from]?.peerId ?? ''),
            usage: asUsage(p.usage),
            version: str(p.version).slice(0, 32),
            at,
          };
        }
        break;
      case 'chat': {
        const text = str(p.text);
        const attachment = sanitizeChatAttachment(p.attachment);
        if ((!text && !attachment) || !from) break;
        const id = str(p.id) || `seq-${ev.seq}`;
        // 重发对账按 (发送者, clientEventId) 去重（同 Rust）：
        // 只按 id 时两名队员撞 id 后到的一条会被静默吞掉
        const dedupKey = `${from}\0${id}`;
        if (chatIds.has(dedupKey)) break;
        chatIds.add(dedupKey);
        st.chat.push({ seq: ev.seq, id, from, text, attachment, at });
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
        // 同一子对话只绑一条任务（同 Rust）：重复分派会让两名
        // 队员同时控制同一对话、左栏绑定互相覆盖
        const childSessionId = str(p.childSessionId);
        if (childSessionId && boundChildren.has(childSessionId)) break;
        if (ev.type === 'subtask' && from !== CAPTAIN_ID) {
          const parent = taskById.get(str(p.parentTaskId));
          if (!parent || parent.assignee !== from) break;
        }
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
          parentSessionId: str(p.parentSessionId),
          childSessionId,
          createdBy: from, seq: ev.seq,
        };
        if (childSessionId) boundChildren.add(childSessionId);
        taskById.set(id, task);
        st.tasks.push(task);
        break;
      }
      case 'task-status': {
        const status = str(p.status) as TeamTaskStatus;
        if (!['todo', 'doing', 'done'].includes(status)) break;
        const t = taskById.get(str(p.taskId));
        // 未指派任务队员改状态即认领，之后只有认领者/队长
        // 能再改（防两人同时开工、状态被反复翻）；指派人已
        // 不在房间（退出/被踢/名单过期）时同样可认领，不锁
        // 在幽灵名下；指派人只是离线但仍在册时不开放认领，
        // 防抢活（离线接管走队长 takeover/reassign）。
        // 认领者须是房里真实成员。同 Rust 口径。
        const claimable = !!t && (!t.assignee
          || (t.assignee !== CAPTAIN_ID && !isKnownMember(t.assignee)));
        if (t && (from === CAPTAIN_ID || t.assignee === from)) {
          t.status = status;
        } else if (t && claimable && isKnownMember(from)) {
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
      case 'transfer': {
        // 目标必须是房里真实成员（同 Rust）：指名已退出/被踢
        // 的人或队长自己时 pending 永远等不到接任
        const to = str(p.toMemberId);
        if (from === CAPTAIN_ID && to && to !== CAPTAIN_ID
          && isKnownMember(to)) {
          const cid = str(p.captainMemberId);
          st.pendingTransfer = {
            toMemberId: to, seq: ev.seq,
            captainMemberId: cid === CAPTAIN_ID ? '' : cid,
          };
        }
        break;
      }
      case 'transfer-accept': {
        const fromId = str(p.fromMemberId);
        const designated = st.pendingTransfer?.toMemberId === from;
        // 地址/邀请码按加入口径校验并规范化（同 Rust）：全队
        // 会自动切到这个地址，畸形 url 或非 6 位码会把全队
        // 带进连不上的房间且无路可退
        const captainUrl = normalizeCaptainUrl(str(p.captainUrl));
        if (designated && fromId === from && isKnownMember(from)
          && captainUrl && isValidTeamCode(str(p.code))) {
          st.transferAccept = {
            fromMemberId: fromId, captainUrl,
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
        if (from === CAPTAIN_ID) {
          st.dissolved = true;
          // 解散即清准备态与待转让（同 Rust）：不清重开后
          // 误显全员已准备、旧接任广播突然迁移全队
          st.ready = {};
          st.pendingTransfer = null;
          st.transferAccept = null;
        }
        break;
      case 'reopen':
        if (from === CAPTAIN_ID) {
          st.dissolved = false;
          st.transferAccept = null;
          st.pendingTransfer = null;
        }
        break;
      case 'announce':
        if (from === CAPTAIN_ID) st.announcement = str(p.text);
        break;
      case 'takeover-request': {
        // 只有队长能发；目标真实成员、任务非空封顶、同 id
        // 重发不覆盖已定局（与 Rust 同口径）
        if (from !== CAPTAIN_ID) break;
        const requestId = str(p.requestId);
        const to = str(p.toMemberId);
        const taskIds = asNameList(p.taskIds, 50);
        if (!requestId || to === CAPTAIN_ID || !isKnownMember(to)
          || !taskIds.length || st.takeoverRequests[requestId]) break;
        st.takeoverRequests[requestId] = {
          requestId, toMemberId: to, taskIds,
          taskTitles: (Array.isArray(p.taskTitles) ? p.taskTitles : [])
            .map((x) => String(x ?? '').slice(0, 120)).slice(0, 50),
          status: 'pending', seq: ev.seq,
          expiresAt: typeof p.expiresAt === 'number' ? p.expiresAt : 0,
        };
        break;
      }
      case 'takeover-response': {
        // 只有被请求队员本人回执有效，首个回执定局
        const req = st.takeoverRequests[str(p.requestId)];
        if (req && req.status === 'pending' && req.toMemberId === from) {
          req.status = p.accept === true ? 'accepted' : 'refused';
        }
        break;
      }
      case 'takeover': {
        if (from !== CAPTAIN_ID) break;
        const task = taskById.get(str(p.taskId));
        // 已完成任务不接管（同 Rust）：照改 assignee 会抹掉
        // 完成者归属。同意门控下沉归约层（同 Rust）：原指派
        // 人在线未同意不生效并记录拒绝原因，不假成功。
        if (task && task.status !== 'done') {
          const reason = takeoverGateReason(
            st, task, CAPTAIN_ID, ev.at ?? 0, departed);
          if (reason) {
            st.takeoverRejections.push({
              seq: ev.seq, kind: 'takeover', taskId: task.id,
              fromMemberId: task.assignee, toMemberId: CAPTAIN_ID,
              reason,
            });
            if (st.takeoverRejections.length > MAX_TAKEOVER_REJECTIONS) {
              st.takeoverRejections.shift();
            }
          } else {
            task.assignee = CAPTAIN_ID;
          }
        }
        break;
      }
      case 'reassign': {
        // 队长改派已有任务（同 Rust 口径）：状态保留、已完成
        // 不改派、目标须为房间成员或队长本人。同意门控与
        // takeover 同口径：改派给队长本人不是旁路，原指派人
        // 在线未同意时改派给任何人都不生效并记录拒绝原因。
        if (from !== CAPTAIN_ID) break;
        const task = taskById.get(str(p.taskId));
        const to = str(p.assignee);
        if (task && task.status !== 'done'
          && (to === CAPTAIN_ID || isKnownMember(to))) {
          const reason = takeoverGateReason(
            st, task, to, ev.at ?? 0, departed);
          if (reason) {
            st.takeoverRejections.push({
              seq: ev.seq, kind: 'reassign', taskId: task.id,
              fromMemberId: task.assignee, toMemberId: to, reason,
            });
            if (st.takeoverRejections.length > MAX_TAKEOVER_REJECTIONS) {
              st.takeoverRejections.shift();
            }
          } else {
            task.assignee = to;
          }
        }
        break;
      }
      case 'leave': {
        if (from) departed.add(from);
        st.members = st.members.filter((m) => m !== from);
        delete st.ready[from];
        // 资料保留昵称但心跳置零立即离线（同 Rust）：不置零
        // 退出者绿点还亮 35 秒、接管按钮被「在线」挡住；
        // 待转让目标退出作废，防重入凭旧指名接任
        if (st.profiles[from]) st.profiles[from].at = 0;
        if (st.pendingTransfer?.toMemberId === from) {
          st.pendingTransfer = null;
        }
        delete st.memberSnapshots[from];
        break;
      }
      case 'kick': {
        if (from !== CAPTAIN_ID) break;
        const who = str(p.memberId);
        if (who) departed.add(who);
        st.members = st.members.filter((m) => m !== who);
        delete st.ready[who];
        if (st.profiles[who]) st.profiles[who].at = 0;
        if (st.pendingTransfer?.toMemberId === who) {
          st.pendingTransfer = null;
        }
        delete st.memberSnapshots[who];
        delete st.skillScopes[who];
        delete st.modelAssigns[who];
        if (who && !st.banned.includes(who)) st.banned.push(who);
        break;
      }
      case 'unban': {
        // 队长解除移出（同 Rust）：只摘黑名单不自动拉回
        // 房间，对方凭邀请码重新 join
        if (from !== CAPTAIN_ID) break;
        const who = str(p.memberId);
        st.banned = st.banned.filter((m) => m !== who);
        break;
      }
      case 'room-code': {
        // 队长改房间码广播：成员据此自动迁移 s.team.code
        // （pull.code 变化同口径兜底，见 TeamPanel applyPull）
        if (from !== CAPTAIN_ID) break;
        const code = normalizeTeamCode(str(p.code));
        if (isValidTeamCode(code)) st.roomCode = code;
        break;
      }
      case 'skill-scope': {
        // 只认队长发的（后端同样只放行队长），每人最新胜
        if (from !== CAPTAIN_ID) break;
        const who = str(p.memberId);
        if (!who) break;
        st.skillScopes[who] = {
          skills: asNameList(p.skills), mcp: asNameList(p.mcp),
          seq: ev.seq,
        };
        break;
      }
      case 'model-assign': {
        // 队长为队友选模型（后端队长专属）：目标须为房里
        // 真实成员，model 空=撤销指定；每人最新胜。队员端
        // 本地有该模型才切换（见 TeamPanel 应用 effect）。
        if (from !== CAPTAIN_ID) break;
        const who = str(p.memberId);
        if (!who || who === CAPTAIN_ID || !isKnownMember(who)) break;
        st.modelAssigns[who] = {
          model: str(p.model).slice(0, 160), seq: ev.seq,
        };
        break;
      }
      case 'super-request': {
        // 进房申请全部模型：申请者与目标都须是房里真实成员
        // （队长或在册/有资料队员），同 id 重发不覆盖已定局
        const requestId = str(p.requestId);
        const to = str(p.toMemberId);
        const known = (id: string) => id === CAPTAIN_ID
          || isKnownMember(id);
        if (!requestId || !from || from === to
          || !known(from) || !known(to)
          || st.superRoom[requestId]) break;
        st.superRoom[requestId] = {
          requestId, fromMemberId: from, toMemberId: to,
          models: asNameList(p.models, MAX_AVAILABLE_MODELS),
          sessionId: str(p.sessionId),
          status: 'pending', seq: ev.seq,
        };
        break;
      }
      case 'super-response': {
        // 只有被申请者本人回执有效，首个回执定局
        const req = st.superRoom[str(p.requestId)];
        if (req && req.status === 'pending'
          && req.toMemberId === from) {
          req.status = p.accept === true ? 'accepted' : 'declined';
        }
        break;
      }
      case 'super-revoke': {
        // 撤销只认申请双方本人发出；整队友撤销置 revoked，
        // 单模型撤销不改整体状态（其余模型仍授权）
        const req = st.superRoom[str(p.requestId)];
        if (req && (from === req.fromMemberId
          || from === req.toMemberId)
          && !str(p.modelSlot)) {
          req.status = 'revoked';
        }
        break;
      }
      default:
        break;
    }
  }
  return st;
}

/** 队长转让接任重放清单（纯逻辑）：旧房协同状态带进新房，
 * 不然接任即任务/聊天/公告全丢、全队进一间空房。按旧
 * seq 序重放 task/subtask/task-status/chat/announce +
 * 每人最新 profile（名字/模型立刻可见、isKnownMember
 * 认人）；join/unban/snapshot/ready/转让类不重放（成员
 * 重新 join、快照新队长发布、准备态重来）；已退出/被踢
 * 者在历史重放后补 leave/kick 收尾，不成幽灵成员、
 * 被踢者进新房黑名单。
 * 归属 remap：旧房 'captain' 是旧队长 -> 其 memberId，
 * 接任者旧 memberId -> 新房 'captain'（任务指派/聊天
 * 发送者/资料都不串人）。clientEventId 确定性生成，
 * 接任重试同房重放不重复入列。 */
export interface TransferReplayEvent {
  type: string; memberId: string; payload: unknown;
  clientEventId: string;
}
export function buildTransferReplay(
  events: TeamEvent[],
  opts: { oldCaptainMemberId: string; newCaptainMemberId: string },
): TransferReplayEvent[] {
  const remap = (id: string): string => {
    if (id === CAPTAIN_ID) return opts.oldCaptainMemberId || CAPTAIN_ID;
    if (opts.newCaptainMemberId && id === opts.newCaptainMemberId) {
      return CAPTAIN_ID;
    }
    return id;
  };
  const sorted = [...events].sort((a, b) => a.seq - b.seq);
  const latestProfileSeq = new Map<string, number>();
  for (const ev of sorted) {
    if (ev.type === 'profile') {
      latestProfileSeq.set(str(ev.memberId), ev.seq);
    }
  }
  // 幽灵成员/banned 不带进新房：已退出/被踢者的最新 profile
  // 若原样重放，at 变成重放时刻、isKnownMember 认他们还在
  // 房里（可被改派/转让指名、绿点亮），被踢者还能凭新房码
  // 重入。口径：profile 照重放保昵称（聊天历史显示名字），
  // 历史事件重放完后补 leave（退出者）/kick（被踢者，core
  // 副作用同时把他写进新房黑名单）收尾——顺序在最后，旧
  // 改派/状态记录先按当时归属归约，最终状态才置离线/拉黑，
  // 其任务随之可被认领、不锁在幽灵名下。
  const finalState = reduceTeamEvents(sorted);
  const bannedIds = finalState.banned
    .filter((id) => id && id !== CAPTAIN_ID
      && id !== opts.newCaptainMemberId);
  const currentIds = new Set<string>([
    ...finalState.members,
    ...Object.entries(finalState.profiles)
      .filter(([, prof]) => prof.at > 0).map(([id]) => id),
  ]);
  const departedIds = Object.keys(finalState.profiles).filter((id) =>
    id && id !== CAPTAIN_ID && id !== opts.newCaptainMemberId
    && !currentIds.has(id) && !bannedIds.includes(id));
  const out: TransferReplayEvent[] = [];
  for (const ev of sorted) {
    const from = str(ev.memberId);
    const p = obj(ev.payload);
    const base = {
      type: ev.type, memberId: remap(from),
      clientEventId: `replay-${ev.seq}-${ev.type}`,
    };
    switch (ev.type) {
      case 'profile':
        if (latestProfileSeq.get(from) !== ev.seq) break;
        // 旧队长没报 memberId 时他的 profile remap 不了：
        // 以 captain 身份重放会把新队长昵称/模型覆盖成旧
        // 队长的，宁可丢这份资料（聊天归属同理只能保留）。
        if (from === CAPTAIN_ID && !opts.oldCaptainMemberId) break;
        out.push({ ...base, payload: { ...p } });
        break;
      case 'task':
      case 'subtask': {
        const payload: Record<string, unknown> = { ...p };
        if (typeof payload.assignee === 'string' && payload.assignee) {
          payload.assignee = remap(str(payload.assignee));
        }
        out.push({ ...base, payload });
        break;
      }
      case 'reassign': {
        const payload: Record<string, unknown> = { ...p };
        if (typeof payload.assignee === 'string' && payload.assignee) {
          payload.assignee = remap(str(payload.assignee));
        }
        // 新房队长专属事件 memberId 须为 captain 才归约；
        // 旧队长改派记录以新队长身份重放（归属已 remap）
        out.push({ ...base, memberId: CAPTAIN_ID, payload });
        break;
      }
      case 'takeover':
        out.push({ ...base, memberId: CAPTAIN_ID, payload: { ...p } });
        break;
      case 'task-status':
        // 旧队长改的状态以新 captain 身份重放才归约得动
        // （remap 成旧队长 id 时他既不是指派人也不是
        // 新房队长，状态会被丢）；队员改的保留本人
        out.push({
          ...base,
          memberId: from === CAPTAIN_ID ? CAPTAIN_ID : base.memberId,
          payload: { ...p },
        });
        break;
      case 'chat':
      case 'announce':
        out.push({ ...base, payload: { ...p } });
        break;
      case 'skill-scope': {
        // 作用域随队带进新房：目标 remap（接任者变 captain
        // 时作用域落到新队长名下无意义，跳过），发送者
        // 统一新 captain 才归约得动
        const who = remap(str(p.memberId));
        if (!who || who === CAPTAIN_ID) break;
        if (finalState.skillScopes[str(p.memberId)]?.seq !== ev.seq) break;
        out.push({
          ...base, memberId: CAPTAIN_ID,
          payload: { ...p, memberId: who },
        });
        break;
      }
      case 'model-assign': {
        // 队长指定模型随队带进新房（同 skill-scope 口径：
        // 只重放每人最新一条、目标 remap、接任者跳过）
        const who = remap(str(p.memberId));
        if (!who || who === CAPTAIN_ID) break;
        if (finalState.modelAssigns[str(p.memberId)]?.seq !== ev.seq) break;
        out.push({
          ...base, memberId: CAPTAIN_ID,
          payload: { ...p, memberId: who },
        });
        break;
      }
      default:
        break;
    }
  }
  // announce/takeover/reassign/task 归约要求发送者为
  // captain：task 旧发送者本就是 captain，remap 后变成
  // 旧队长 id 会被归约丢弃——这类队长专属事件统一以
  // 新 captain 身份重放（createdBy 随之变新队长，任务
  // 本体/指派不变）。
  for (const e of out) {
    if (['task', 'announce'].includes(e.type)) e.memberId = CAPTAIN_ID;
  }
  // 旧队长在队员任务下建的 subtask（0.4.17）：remap 成
  // 旧队长 memberId 后归约按「队员只能在自己任务下建
  // 子任务」把父任务 assignee（队员）与创建者（旧队长）
  // 对不上而丢弃，接任即丢子任务。以新 captain 身份
  // 重放（同 task 口径），子任务保留、指派随归约落到
  // 新队长（队长可再改派回旧队长）。
  for (const e of out) {
    if (e.type === 'subtask'
      && opts.oldCaptainMemberId
      && e.memberId === opts.oldCaptainMemberId) {
      e.memberId = CAPTAIN_ID;
    }
  }
  // 在册但从没发过 profile 的成员（刚 join 就转让/心跳被
  // 裁）：补一份占位资料，不然重放的改派/认领认不出人、
  // 任务指派在新房失效。昵称先用 id，本人进房心跳即覆盖。
  for (const id of currentIds) {
    if (id === CAPTAIN_ID || id === opts.newCaptainMemberId) continue;
    if (latestProfileSeq.has(id)) continue;
    out.push({
      type: 'profile', memberId: remap(id),
      payload: { name: id, model: '', multiModels: [] },
      clientEventId: `replay-profile-${id}`,
    });
  }
  // profile 先行：reassign/认领归约要 isKnownMember 认人，
  // 最新 profile 的原 seq 可能排在改派之后，先发才不丢；
  // leave/kick 收尾最后（见上幽灵口径），确定性 id 重试
  // 同房重放不重复入列、kick 副作用不重复触发。
  const cleanup: TransferReplayEvent[] = [
    ...departedIds.map((id) => ({
      type: 'leave', memberId: remap(id), payload: {},
      clientEventId: `replay-leave-${id}`,
    })),
    ...bannedIds.map((id) => ({
      type: 'kick', memberId: CAPTAIN_ID, payload: { memberId: id },
      clientEventId: `replay-kick-${id}`,
    })),
  ];
  return [
    ...out.filter((e) => e.type === 'profile'),
    ...out.filter((e) => e.type !== 'profile'),
    ...cleanup,
  ];
}

/** 本地回显对账：已确认聊天（事件流）+ 未回流的本地待确认，
 * 按 id 去重，待确认排在最后（发送顺序）。 */
export function reconcileChat(
  confirmed: TeamChatMsg[], pending: TeamChatMsg[],
): TeamChatMsg[] {
  // 对账键 (发送者, id) 同归约层：只按 id 时队友撞 id
  // 会把我的待确认消息吞掉（以为已回流）。
  const ids = new Set(confirmed.map((m) => `${m.from}\0${m.id}`));
  return [...confirmed,
    ...pending.filter((m) => !ids.has(`${m.from}\0${m.id}`))];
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
  availableModels?: string[]; version?: string;
  lanUrl?: string; peerId?: string;
  usage?: { busy?: boolean };
}): string {
  return JSON.stringify(
    [p.name, p.model, p.multiModels, p.availableModels ?? [],
      p.version ?? '', p.lanUrl ?? '', p.peerId ?? '',
      p.usage?.busy === true]);
}

export const TASK_STATUS_LABEL: Record<TeamTaskStatus, string> = {
  todo: '待做', doing: '进行中', done: '已完成',
};

export interface TeamFriend {
  id: string; name: string; address: string; memberId: string;
}
const FRIENDS_KEY = 'memchain-team-friends';
export const MAX_TEAM_FRIENDS = 100;
/** 好友名单清洗：字段归一、地址规范化、id 冲突重生成、
 * 按 memberId/地址/昵称+地址去重、上限截断。旧版只滤 name，损坏/重复条目会让在线匹配与邀请
 * 点到幽灵好友；save 旧口径 slice(0,100) 还会把刚加的第
 * 101 位静默丢掉，调用方须先判满员再加。 */
export function sanitizeFriends(raw: unknown): TeamFriend[] {
  if (!Array.isArray(raw)) return [];
  const out: TeamFriend[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const f = item as Record<string, unknown>;
    const name = str(f.name).slice(0, 64);
    if (!name) continue;
    // 地址规范化（0.4.17）：手填 IP/带路径/大小写等形态
    // 统一成规范 URL，去重与在线/直邀匹配才对得上；
    // 规范化不了的垃圾地址清掉（好友本体保留，靠发现/
    // 复制邀请），不让坏地址被当直邀目标。
    const rawAddress = str(f.address);
    const address = rawAddress
      ? (normalizeCaptainUrl(rawAddress) ?? '') : '';
    const memberId = str(f.memberId);
    // 同 memberId 重复：保留先到者（旧口径，改名/换地址
    // 走附近列表刷新路径，不靠清洗合并）
    if (memberId && out.some((x) => x.memberId === memberId)) continue;
    // 同昵称+同地址重新添加（好友重装换 peer.id，0.4.19）：
    // 后到者带新 memberId 时刷新旧条目的绑定，不再被
    // 昵称+地址去重吞掉、旧 peer.id 永远绑着邀请不到；
    // 后到者无 memberId 时旧绑定保留（已绑定胜未绑定）。
    const sameNameAddr = address
      ? out.find((x) => x.name === name && x.address === address)
      : undefined;
    if (sameNameAddr) {
      if (memberId && sameNameAddr.memberId !== memberId) {
        sameNameAddr.memberId = memberId;
      }
      continue;
    }
    // 同地址无 memberId 重复（手动添加两次）：去重；
    // 同地址不同昵称+不同 memberId 是同机两位好友，保留
    if (!memberId && address
      && out.some((x) => x.address === address && !x.memberId)) {
      continue;
    }
    // id 冲突重生成（0.4.17）：重复 id 会让删除/探活/
    // 在线态串到另一位好友（React key 与按 id 更新都撞）
    let id = str(f.id);
    if (!id || seenIds.has(id)) {
      let n = out.length;
      id = `friend-${n}-${name}`;
      while (seenIds.has(id)) { n++; id = `friend-${n}-${name}`; }
    }
    seenIds.add(id);
    out.push({ id, name, address, memberId });
    if (out.length >= MAX_TEAM_FRIENDS) break;
  }
  return out;
}
export function loadFriends(): TeamFriend[] {
  try {
    return sanitizeFriends(JSON.parse(localStorage.getItem(FRIENDS_KEY) || '[]'));
  } catch { return []; }
}
export function saveFriends(friends: TeamFriend[]) {
  try {
    localStorage.setItem(FRIENDS_KEY,
      JSON.stringify(sanitizeFriends(friends)));
  } catch { /* 本机存不下时本次会话仍可用 */ }
}
/** 心跳间隔（第3轮 10s→5s）：用量/生成中/在线判定
 * 延迟减半；profile 事件每人只留最新、落盘 30 秒防抖，
 * 队长机限流 profile 30/分留足余量。 */
export const HEARTBEAT_MS = 5_000;
/** 在线判定：资料心跳 35 秒内（容忍两次心跳丢失）。
 * lastSeen 是队长机时钟（事件 at 由队长机打戳），now 是
 * 本机时钟：两机时钟差几分钟时不校正就全员恒离线/恒在线。
 * clockOffsetMs = 队长机时钟 - 本机时钟（心跳往返实测，
 * 见 clockOffsetFromHeartbeat），判定先把 now 换算到队长
 * 机时钟。offset 未测得（0）时未来超过一个在线窗判离线，
 * 延迟有界（旧口径兜底）。 */
export function isOnlineAt(
  lastSeen: number, now = Date.now(), clockOffsetMs = 0,
): boolean {
  const age = (now + clockOffsetMs) - lastSeen;
  return lastSeen > 0 && age < ONLINE_WINDOW_MS && age > -ONLINE_WINDOW_MS;
}
export function isOnline(
  profiles: Record<string, TeamProfile>, id: string, now = Date.now(),
  clockOffsetMs = 0,
): boolean {
  return isOnlineAt(profiles[id]?.at ?? 0, now, clockOffsetMs);
}
/** 队长机时钟偏移实测：本人心跳 push 的发送/确认时刻
 * （本机时钟）与该事件回流时的 at（队长机打戳时刻，落在
 * 发送与确认之间）配对，offset ≈ at - 往返中点，误差
 * ≤ RTT/2。RTT 过大（弱网排队）样本不可信回 null；
 * offset 超过 7 天按数据损坏回 null。 */
export function clockOffsetFromHeartbeat(
  eventAt: number, sentAt: number, ackAt: number,
): number | null {
  if (!(eventAt > 0) || !(sentAt > 0) || ackAt < sentAt) return null;
  if (ackAt - sentAt > 30_000) return null;
  const offset = eventAt - (sentAt + ackAt) / 2;
  return Math.abs(offset) <= 7 * 24 * 3600_000 ? offset : null;
}

/** 准备态只算在线的人：离线者旧 ready 不能凑「全员已准备」
 * （人走了还显示全员准备、队长误判可以开分派）。本人恒在线。 */
export function isReadyOnline(
  ready: Record<string, boolean>,
  profiles: Record<string, TeamProfile>,
  id: string, myId: string, now = Date.now(), clockOffsetMs = 0,
): boolean {
  return !!ready[id]
    && (id === myId || isOnline(profiles, id, now, clockOffsetMs));
}
export function readyOnlineCount(
  ready: Record<string, boolean>,
  profiles: Record<string, TeamProfile>,
  ids: string[], myId: string, now = Date.now(), clockOffsetMs = 0,
): number {
  return ids.filter((id) =>
    isReadyOnline(ready, profiles, id, myId, now, clockOffsetMs)).length;
}

/** 好友在线/邀请地址（防 DHCP 劫持）：已绑定 memberId 的
 * 好友只认发现名单里 peer.id 对上的那台机器——地址对上只
 * 证明那个 IP 上有个忆链，DHCP 把地址分给别人时按地址判
 * 在线/发邀请会把房间码直达陌生人。未绑定（手动按地址加）
 * 才退回地址匹配。peers 为 {id,url} 归一列表。 */
export interface FriendPeerRef { id: string; url: string; lastSeen?: number }
/** peer 新鲜窗：信标 3 秒一条、core 15 秒过期，界面 5 秒
 * 轮询；超过 20 秒没再听到的 peer 视为过期。发现请求失败
 * 时界面保留上次名单，过期 peer 若还参与在线/直邀匹配，
 * 冒充信标或已下线好友的旧地址会被当成他本人直发房间码。 */
export const PEER_FRESH_MS = 20_000;
export function isPeerFresh(
  peer: FriendPeerRef, now = Date.now(),
): boolean {
  // lastSeen 缺失/0 = 旧 core 没带时刻，无从过滤按新鲜处理
  // （兼容）；带时刻的严格按窗过滤，未来时刻（本机时钟
  // 回拨）超过窗同样不可信。
  if (!peer.lastSeen) return true;
  const age = now - peer.lastSeen;
  return age <= PEER_FRESH_MS && age >= -PEER_FRESH_MS;
}
export function friendPeer(
  friend: TeamFriend, peers: FriendPeerRef[], now = Date.now(),
): FriendPeerRef | null {
  const fresh = peers.filter((p) => isPeerFresh(p, now));
  if (friend.memberId) {
    return fresh.find((p) => p.id && p.id === friend.memberId) ?? null;
  }
  return fresh.find((p) => p.url && p.url === friend.address) ?? null;
}
/** 在线多信号校准（修复D，Rust presence 同规则镜像）：
 * 信标/HTTP探活/资料心跳/邀请回执任一新鲜即在线；曾在线
 * 者信号过期 75s 内 suspect 仍按在线呈现防抖，不误判离线。 */
export interface PresenceSignals {
  beaconAt?: number; httpAt?: number; profileAt?: number; ackAt?: number;
}
export function presenceVerdict(
  sig: PresenceSignals, prevOnline = false, now = Date.now(),
): { online: boolean; state: 'online' | 'suspect' | 'offline'; via: string } {
  const rows: [number, number, string][] = [
    [sig.beaconAt ?? 0, 20_000, 'beacon'], [sig.httpAt ?? 0, 60_000, 'http'],
    [sig.profileAt ?? 0, 45_000, 'profile'], [sig.ackAt ?? 0, 60_000, 'ack'],
  ];
  for (const [at, win, via] of rows) {
    if (at > 0 && now - at <= win && now - at >= -win) {
      return { online: true, state: 'online', via };
    }
  }
  const newest = Math.max(0, ...rows.map((r) => r[0]));
  if (prevOnline && newest > 0 && now - newest <= 75_000 && now - newest >= -75_000) {
    return { online: true, state: 'suspect', via: 'grace' };
  }
  return { online: false, state: 'offline', via: 'none' };
}
export function isFriendOnline(
  friend: TeamFriend, peers: FriendPeerRef[],
  ping?: { online: boolean; at: number; identityId?: string } | null,
  now = Date.now(), prevOnline = false,
): boolean {
  const peer = friendPeer(friend, peers, now);
  // HTTP 探活信号：已绑定好友须 identity id 对上才算（防
  // DHCP 换人）；未绑定按地址探活算。检索不到信标时靠它。
  const httpOk = !!ping?.online
    && (!friend.memberId || (!!ping.identityId && ping.identityId === friend.memberId));
  return presenceVerdict({
    beaconAt: peer?.lastSeen || (peer ? now : 0),
    httpAt: httpOk ? ping!.at : 0,
  }, prevOnline, now).online;
}
/** 直邀地址（修复D）：优先当前发现的同 id 机器；检索不到
 * 时退回上次已知地址直连——core 发码前核对 identity id，
 * 地址已被 DHCP 换人会身份不符拒发，不靠信标才敢发。
 * 未绑定用手填地址（手动 IP:端口直连不依赖 UDP 广播）。 */
export function friendInviteAddress(
  friend: TeamFriend, peers: FriendPeerRef[], now = Date.now(),
): string {
  if (friend.memberId) return friendPeer(friend, peers, now)?.url || friend.address || '';
  return friend.address;
}

/** 自动快照廉价签名：只看入选对话的元数据（id/updated/
 * 标题/目标/父级/归档 + 已加载对话的消息/节点条数与末条
 * 长度），不读未加载对话内容、不 stringify 全量快照。
 * 内容变化通常伴随 updated/条数变化；签名不变时 publish
 * 直接跳过，不再每 15 秒把 50 个对话全量组装一遍。 */
export interface SnapshotSessionMeta {
  id: string; title: string; goal: string; parent: string | null;
  archived: boolean; updated: number; loaded?: boolean;
  messageCount: number; lastMessageLength: number; nodeCount: number;
}
export function snapshotCheapSignature(
  kind: string, selected: SnapshotSessionMeta[], mustIds: string[],
): string {
  return JSON.stringify([
    kind,
    [...mustIds].sort(),
    selected.map((x) => [
      x.id, x.updated, x.title, x.goal, x.parent ?? '',
      x.archived ? 1 : 0,
      x.loaded ? x.messageCount : -1,
      x.loaded ? x.lastMessageLength : -1,
      x.loaded ? x.nodeCount : -1,
    ]),
  ]);
}

/** 任务对话附件随快照（第3轮）：消息标记里的
 * attachments/… 路径提取 + 路径安全校验。分配/改派/
 * 接管时发布方把小附件本体 base64 塞进快照 session.files，
 * 接收方导入时落回自己工作区同路径，模型读附件不再
 * 读到不存在的队长机路径。 */
export function extractSnapshotFilePaths(
  messages: { text: string }[],
): string[] {
  const out: string[] = [];
  const re = /(attachments\/[A-Za-z0-9._\-\u4e00-\u9fff]+(?:\.[A-Za-z0-9]+)?)/g;
  for (const m of messages) {
    for (const hit of m.text.matchAll(re)) {
      const path = hit[1].replace(/[）)。，,；;]+$/, '');
      if (isSafeTeamFilePath(path) && !out.includes(path)) out.push(path);
    }
  }
  return out.slice(0, 20);
}
export function isSafeTeamFilePath(path: string): boolean {
  return path.startsWith('attachments/')
    && !path.includes('..')
    && !path.includes('\\')
    && !path.startsWith('/')
    && path.length <= 240
    && !/[\u0000-\u001f]/.test(path);
}
/** 快照附件单文件/总量上限（base64 前原始字节估算） */
export const SNAPSHOT_FILE_MAX_BYTES = 512_000;
export const SNAPSHOT_FILES_TOTAL_MAX_BYTES = 1_500_000;

/** 父任务的未完成子任务后代（改派/接管连带交接用）：
 * 递归收集 parentTaskId 链下 status!=done 的任务，
 * 按 seq 序（父先于子）返回。已完成子任务不连带，
 * 其归属保留完成者。 */
export function unfinishedDescendants(
  tasks: TeamTask[], parentTaskId: string,
): TeamTask[] {
  const out: TeamTask[] = [];
  const seen = new Set<string>([parentTaskId]);
  const walk = (pid: string) => {
    for (const t of tasks) {
      if (t.parentTaskId !== pid || seen.has(t.id)) continue;
      seen.add(t.id);
      if (t.status !== 'done') out.push(t);
      walk(t.id);
    }
  };
  walk(parentTaskId);
  return out.sort((a, b) => a.seq - b.seq);
}

/** 对话进度内容判新旧（0.4.19）：updated 是各机本地时钟，
 * 两机时钟偏差几分钟时跨机比 updated 会把真进度判旧丢掉。
 * 改按内容包含判：条数不少于对方且包含对方末条
 * （role+正文）即已包含对方进度；都不包含时条数多者
 * 进度多，条数相同才退回 updated 只作同机/同内容平局
 * 参考，不再单独决定丢弃。 */
export interface SessionProgressLike {
  updated: number;
  messages: { role: string; text: string }[];
}
const tailKey = (s: SessionProgressLike): string => {
  const m = s.messages[s.messages.length - 1];
  return m ? `${m.role}\0${m.text}` : '';
};
/** a 是否已包含 b 的进度（b 末条在 a 里且 a 条数不少于 b；
 * 快照截断 slice 后条数封顶，末条包含是主判据）。 */
export function sessionContainsProgress(
  a: SessionProgressLike, b: SessionProgressLike,
): boolean {
  if (!b.messages.length) return true;
  if (!a.messages.length) return false;
  const tail = tailKey(b);
  return a.messages.length >= b.messages.length
    && a.messages.some((m) => `${m.role}\0${m.text}` === tail);
}
/** a 的进度是否多于 b（内容口径，不靠跨机时钟）。 */
export function sessionHasMoreProgress(
  a: SessionProgressLike, b: SessionProgressLike,
): boolean {
  if (sessionContainsProgress(a, b)
    && !sessionContainsProgress(b, a)) return true;
  if (sessionContainsProgress(b, a)) return false;
  if (a.messages.length !== b.messages.length) {
    return a.messages.length > b.messages.length;
  }
  return tailKey(a) !== tailKey(b) && a.updated > b.updated;
}

/** 交接候选挑选（改派摘片段与 ensureTaskSession 共用）：
 * id 精确命中的候选里选最新且有消息的一份（旧版 find 取
 * 第一份，可能是空/旧副本，进度被空对话盖掉）；无精确
 * 有消息版时才看标题命中，且标题命中必须唯一（多份同名
 * 不猜，防把私人同名对话发给全队）；精确版与唯一标题版
 * 并存时选更新的那份。节点取最新：各候选节点按 id 并集
 * （同 id 取所选版），所选版消息最新但节点可能落在另一
 * 份副本里，只取所选版会丢记忆节点。 */
export function pickTaskSnapshotSession(
  sessions: TeamSnapshotSession[],
  task: Pick<TeamTask, 'title' | 'childSessionId'>,
): TeamSnapshotSession | null {
  const exact = sessions.filter((x) => task.childSessionId
    && x.id === task.childSessionId);
  const exactWithMsgs = exact.filter((x) => x.messages.length > 0);
  const titleMatches = sessions.filter((x) =>
    x.title === task.title && x.messages.length > 0
    && x.id !== task.childSessionId);
  // 内容判新旧（条数+末条包含），不比跨机 updated 时钟
  const latest = (list: TeamSnapshotSession[]) => list.reduce(
    (best, x) => (!best || sessionHasMoreProgress(x, best) ? x : best),
    null as TeamSnapshotSession | null);
  const exactBest = latest(exactWithMsgs);
  const titleBest = titleMatches.length === 1 ? titleMatches[0] : null;
  const found = exactBest && titleBest
    ? (sessionHasMoreProgress(titleBest, exactBest)
      ? titleBest : exactBest)
    : exactBest ?? titleBest;
  if (!found) return null;
  const nodeByKey = new Map<string, TeamSnapshotSession['nodes'][number]>();
  // 先放其它候选节点、最后放所选版：同 id 以所选版为准
  for (const cand of [...exact, ...(titleBest ? [titleBest] : []), found]) {
    for (const node of cand.nodes) {
      nodeByKey.set(node.id || `${node.title}\0${node.body}`, node);
    }
  }
  return { ...found, nodes: [...nodeByKey.values()].slice(0, 200) };
}

/** 改派交接片段：上一位指派人的任务对话进度（其导入副本
 * 在他自己的 member-snapshot 里，新指派人按隐私口径拿不到
 * 他人快照）。队长改派/接管发布时把这一条对话摘出来、
 * id remap 回任务 childSessionId 并入队长快照，新指派人
 * ensureTaskSession 按 id 直接导入上一位进度。只摘任务
 * 对话一条，不转发上一位的整份工作区。候选口径见
 * pickTaskSnapshotSession；队长本机版已包含其进度
 * （条数+末条，内容口径不比跨机 updated）时不摘。
 * 第三参传本机对话本体走内容判定；传数字是旧签名
 * 兼容（只有 updated 时退回旧比较）。 */
export function handoverSession(
  task: Pick<TeamTask, 'title' | 'assignee' | 'childSessionId'>,
  memberSnapshots: Record<string, TeamSnapshot>,
  captainSession: number | SessionProgressLike | null = 0,
): TeamSnapshotSession | null {
  const prev = task.assignee;
  if (!prev || prev === CAPTAIN_ID || !task.childSessionId) return null;
  const sessions = memberSnapshots[prev]?.sessions ?? [];
  const found = pickTaskSnapshotSession(sessions, task);
  if (!found) return null;
  if (typeof captainSession === 'number') {
    if (found.updated <= captainSession) return null;
  } else if (captainSession
    && sessionContainsProgress(captainSession, found)) {
    return null;
  }
  return { ...found, id: task.childSessionId, title: task.title };
}

/** 交接片段持久并入：改派时摘的 extra 只进当次快照的话，
 * 下一轮自动快照（不带 extra）就把队长镜像覆盖回本机旧
 * 版，新指派人还没导入进度就没了。extra 注册表按对话 id
 * 保留进度最多的一份、每次队长快照发布都并入，直到
 * 队长本机版已包含 extra 末条（进度已回流本机，内容
 * 口径不比跨机 updated）才摘除。localById 传本机对话
 * 本体走内容判定；传数字是旧签名兼容。 */
export const MAX_HANDOVER_EXTRAS = 20;
export function mergeHandoverExtras(
  existing: TeamSnapshotSession[],
  incoming: TeamSnapshotSession[],
  localById: Record<string, number | SessionProgressLike> = {},
): TeamSnapshotSession[] {
  const byId = new Map<string, TeamSnapshotSession>();
  for (const extra of [...existing, ...incoming]) {
    if (!extra?.id || !Array.isArray(extra.messages)
      || extra.messages.length === 0) continue;
    const prev = byId.get(extra.id);
    // 内容判新旧：条数更多或包含对方末条才替换；同条数
    // 末条不同是分叉/旧版重发，保留已有不被旧 extra 盖
    if (!prev || sessionHasMoreProgress(extra, prev)
      || extra.messages.length > prev.messages.length) {
      byId.set(extra.id, extra);
    }
  }
  return [...byId.values()]
    .filter((extra) => {
      const local = localById[extra.id];
      if (local === undefined) return true;
      if (typeof local === 'number') return extra.updated > local;
      return !sessionContainsProgress(local, extra);
    })
    .sort((a, b) => b.messages.length - a.messages.length
      || b.updated - a.updated)
    .slice(0, MAX_HANDOVER_EXTRAS);
}
/** localStorage 恢复的 extra 清洗：形状不对的条目丢弃，
 * 不让损坏数据进快照发布。 */
export function sanitizeHandoverExtras(
  raw: unknown,
): TeamSnapshotSession[] {
  if (!Array.isArray(raw)) return [];
  const valid = raw.filter((x): x is TeamSnapshotSession => {
    if (!x || typeof x !== 'object') return false;
    const s = x as Record<string, unknown>;
    return typeof s.id === 'string' && !!s.id
      && typeof s.title === 'string'
      && typeof s.updated === 'number' && Number.isFinite(s.updated)
      && Array.isArray(s.messages) && s.messages.length > 0
      && s.messages.every((m) => !!m && typeof m === 'object'
        && typeof (m as Record<string, unknown>).text === 'string')
      && Array.isArray(s.nodes);
  });
  return mergeHandoverExtras([], valid);
}

/** 已绑定任务对话要不要导入更新进度：bound 短路直接返回
 * 本机旧副本时，改派交接的新进度永远进不来。快照版比
 * 本机绑定版新、且这版还没导入过（importedUpdated 为已
 * 导入版本时刻）才导入新副本并改绑；本机版更新（自己已
 * 继续做）不覆盖。 */
export function shouldImportBoundProgress(args: {
  boundUpdated: number;
  snapshotUpdated: number;
  snapshotMessages: number;
  importedUpdated?: number;
  /** 内容口径（0.4.19）：本机绑定版与快照版消息本体，
   * 给了就按条数+末条包含判，不比跨机 updated */
  boundSession?: SessionProgressLike | null;
  snapshotSession?: SessionProgressLike | null;
}): boolean {
  if (args.snapshotMessages <= 0) return false;
  if (args.boundSession && args.snapshotSession) {
    if (sessionContainsProgress(args.boundSession, args.snapshotSession)) {
      return false;
    }
    // 快照条数不少于本机且末条不同 = 交接新进度；
    // 本机条数更多（自己已继续做）不覆盖
    return args.snapshotSession.messages.length
      >= args.boundSession.messages.length;
  }
  return args.snapshotUpdated > args.boundUpdated
    && args.snapshotUpdated > (args.importedUpdated ?? 0);
}

/** 转让接任意图（落盘防响应丢失分裂）：接任先把意图写
 * localStorage 再建房，建房带确定性幂等键（旧房码+转让
 * seq+接任者，core 同键回同码），响应丢失/中途失败重试
 * 都落回同一间新房，不再建第二间把全队劈成两半。 */
export interface TransferIntent {
  oldCode: string;
  memberId: string;
  pendingSeq: number;
  idempotencyKey: string;
  newCode: string;
  captainUrl: string;
  at: number;
}
export function transferIdempotencyKey(
  oldCode: string, pendingSeq: number, memberId: string,
): string {
  return `transfer:${oldCode}:${pendingSeq}:${memberId}`;
}
export function sanitizeTransferIntent(
  raw: unknown,
): TransferIntent | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const oldCode = str(o.oldCode);
  const memberId = str(o.memberId);
  const pendingSeq = typeof o.pendingSeq === 'number'
    && Number.isFinite(o.pendingSeq) ? o.pendingSeq : 0;
  if (!isValidTeamCode(oldCode) || !memberId || pendingSeq <= 0) {
    return null;
  }
  return {
    oldCode, memberId, pendingSeq,
    idempotencyKey: transferIdempotencyKey(oldCode, pendingSeq, memberId),
    newCode: isValidTeamCode(str(o.newCode)) ? str(o.newCode) : '',
    captainUrl: normalizeCaptainUrl(str(o.captainUrl)) ?? '',
    at: typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : 0,
  };
}
