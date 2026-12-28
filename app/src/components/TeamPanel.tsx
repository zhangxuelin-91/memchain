// 团队协作（局域网组队 + 实时协同 + 工作区镜像）：队长在本机建房
// 生成邀请码并定序全部事件（星型拓扑）；成员填队长机地址+邀请码
// 加入。聊天/任务分派/子任务/状态/资料（所用模型）/队长转让都走
// seq 事件日志：长轮询增量拉取（有新事件立刻唤醒）、本地回显、
// 只传变化。镜像只读展示，导入才落本机。设计见
// docs/team-collab-design.md。
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useShallow } from 'zustand/shallow';
import * as api from '../lib/api';
import {
  TEAM_ASSIGN_EVENT, TEAM_SIDEBAR_EVENT, TEAM_SIDEBAR_KEY,
  type TeamDiscoverPeer, type TeamEvent, type TeamInvite,
  type TeamSidebarState,
  type TeamSnapshot, type TeamSnapshotSession,
} from '../lib/types';
import {
  CAPTAIN_ID, HEARTBEAT_MS, MAX_TEAM_FRIENDS, MAX_TEAM_SLOTS,
  TASK_STATUS_LABEL, clockOffsetFromHeartbeat, debounceLatest,
  friendInviteAddress, handoverSession, isFriendOnline, isPeerFresh,
  isOnline, isReadyOnline, isValidTeamCode, loadFriends, mergeHandoverExtras,
  normalizeTeamCode,
  mergeTeamEvents, pickTaskSnapshotSession,
  profileSignature, readyOnlineCount, sanitizeHandoverExtras,
  sanitizeTransferIntent, shouldImportBoundProgress,
  snapshotCheapSignature, transferIdempotencyKey,
  buildTransferReplay, reconcileChat, reduceTeamEvents,
  sanitizeFriends, saveFriends, sessionHasMoreProgress,
  unfinishedDescendants, extractSnapshotFilePaths, isSafeTeamFilePath,
  sanitizeChatAttachment, CHAT_ATTACHMENT_MAX_BYTES,
  assignableModels, takeoverGateReason,
  SNAPSHOT_FILE_MAX_BYTES, SNAPSHOT_FILES_TOTAL_MAX_BYTES,
  type TeamChatAttachment,
  type TeamChatMsg, type TeamFriend, type TeamTask, type TeamTaskStatus,
  type TeamUsage, type TransferIntent,
} from '../lib/teamCollab';
import { selectedSuperSlots, useAppStore } from '../store/useAppStore';
import {
  IconCheck, IconGear, IconLayout, IconRefresh, IconScope,
  IconStar, IconTable, IconTeam, IconUser,
} from './icons';
import { copyText, useEscape, errText } from '../lib/ui';
import McSelect from './McSelect';

const SNAPSHOT_MAX_BYTES = 8_000_000;

const uid = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const displayName = (
  profiles: Record<string, { name: string }>, id: string,
) => profiles[id]?.name || (id === CAPTAIN_ID ? '队长' : id);

/** 镜像会话树形排序：父在子前 DFS，带深度与是否末子
 * （连接线 ├/└ 用）；父不在快照里的按根处理并标注。 */
export interface SnapTreeRow {
  sess: TeamSnapshotSession; depth: number; last: boolean;
  orphan: boolean;
}
export function orderSnapTree(
  sessions: TeamSnapshotSession[],
): SnapTreeRow[] {
  const ids = new Set(sessions.map((x) => x.id));
  const children = new Map<string, TeamSnapshotSession[]>();
  const roots: TeamSnapshotSession[] = [];
  for (const sess of sessions) {
    if (sess.parent && ids.has(sess.parent) && sess.parent !== sess.id) {
      const arr = children.get(sess.parent) ?? [];
      arr.push(sess);
      children.set(sess.parent, arr);
    } else {
      roots.push(sess);
    }
  }
  const out: SnapTreeRow[] = [];
  const seen = new Set<string>();
  const walk = (sess: TeamSnapshotSession, depth: number, last: boolean) => {
    if (seen.has(sess.id)) return;
    seen.add(sess.id);
    out.push({
      sess, depth, last,
      orphan: !!sess.parent && !ids.has(sess.parent),
    });
    const kids = children.get(sess.id) ?? [];
    kids.forEach((k, i) => walk(k, depth + 1, i === kids.length - 1));
  };
  roots.forEach((r, i) => walk(r, 0, i === roots.length - 1));
  // 环/遗漏兜底：没走到的按根补上，不丢会话
  for (const sess of sessions) {
    if (!seen.has(sess.id)) walk(sess, 0, true);
  }
  return out;
}
export const snapDepthLabel = (depth: number, orphan: boolean): string =>
  orphan ? '父对话不在镜像内'
    : depth === 0 ? '根对话' : depth === 1 ? '子对话'
      : depth === 2 ? '孙对话' : `${depth} 级子对话`;

/** 历史队员（本机记录见过的成员）：进房/资料出现即记，
 * 队长「添加队员」抽屉里可再邀请。memberId 是房间成员
 * id（与发现 peer.id 不同套，在线判定如实标注来源）。 */
interface TeamHistoryEntry { memberId: string; name: string; at: number }
const HISTORY_KEY = 'memchain-team-history';
const REMARKS_KEY = 'memchain-team-remarks';
const loadHistory = (): TeamHistoryEntry[] => {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter((x): x is TeamHistoryEntry => !!x
      && typeof x.memberId === 'string' && !!x.memberId
      && typeof x.name === 'string')
      .map((x) => ({ memberId: x.memberId, name: x.name,
        at: typeof x.at === 'number' ? x.at : 0 }))
      .slice(0, 50);
  } catch { return []; }
};
const loadRemarks = (): Record<string, string> => {
  try {
    const raw = JSON.parse(localStorage.getItem(REMARKS_KEY) || '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw)
      .filter(([, v]) => typeof v === 'string' && v.trim())
      .map(([k, v]) => [k, (v as string).trim().slice(0, 32)]));
  } catch { return {}; }
};
/** 房间码指纹（第3轮慢哈希）：PBKDF2-HMAC-SHA256
 * (normalize 码, salt=memchain-room-find-v2, 5 万轮) 前
 * 8 字节 hex，与后端 room_code_hash 同口径。裸 sha256
 * 指纹对 6 位码等于明文（抓包离线秒破），慢哈希把
 * 离线猜测成本抬高；合法查找只算一次约几十毫秒。
 * crypto.subtle 只在安全上下文可用（127.0.0.1/localhost
 * 可用）；不可用回 null，界面明说改手动填地址。 */
const roomCodeHash = async (code: string): Promise<string | null> => {
  try {
    if (!globalThis.crypto?.subtle) return null;
    const key = await crypto.subtle.importKey(
      'raw', new TextEncoder().encode(normalizeTeamCode(code)),
      'PBKDF2', false, ['deriveBits']);
    const buf = await crypto.subtle.deriveBits({
      name: 'PBKDF2', hash: 'SHA-256',
      salt: new TextEncoder().encode('memchain-room-find-v2'),
      iterations: 50_000,
    }, key, 64);
    return [...new Uint8Array(buf)]
      .map((b) => b.toString(16).padStart(2, '0')).join('');
  } catch { return null; }
};
/** 版本比较（跨版本提示）：major.minor 不同即提示，
 * patch 不同不打扰；任一读不到回 false 不猜。 */
const versionMismatch = (mine: string, theirs: string): boolean => {
  const parse = (v: string) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
    return m ? [Number(m[1]), Number(m[2])] : null;
  };
  const a = parse(mine); const b = parse(theirs);
  return !!a && !!b && (a[0] !== b[0] || a[1] !== b[1]);
};
const usageLine = (u: TeamUsage | undefined): string => (u
  ? `对话 ${u.sessions} · 消息 ${u.messages} · 记忆节点 ${u.nodes}`
    + ` · 已加载字数 ${u.chars}${u.busy ? ' · 生成中' : ''}`
  : '用量未同步（旧版队员或还没发心跳）');

type LanState =
  | { status: 'loading' }
  | { status: 'ok'; info: api.TeamLanInfo }
  | { status: 'error'; message: string };

/** 镜像/上帝视角只读消息：默认截断预览，超长可展开看全，
 * 复制按钮始终复制全文（flag/队友输出不用先展开再拖选）。
 * memo：投屏四窗每轮同步重渲染时，未变消息不重建 DOM
 * （showNotice 是 store 稳定动作，text/limit 不变即跳过）。 */
const MirrorMsgText = memo(function MirrorMsgText({ text, limit, showNotice }: {
  text: string; limit: number; showNotice: (msg: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const over = text.length > limit;
  return (<>
    <p>{over && !expanded
      ? `${text.slice(0, limit)}…（只预览前 ${limit} 字）` : text}</p>
    <span style={{ display: 'inline-flex', gap: 6, marginTop: 4 }}>
      {over && (
        <button className="chip-btn"
          onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起' : `展开全文（${text.length} 字）`}</button>
      )}
      <button className="chip-btn" onClick={() => {
        void copyText(text).then((ok) => showNotice(
          ok ? '已复制这条消息全文' : '复制失败，拖选文字手动复制'));
      }}>复制</button>
    </span>
  </>);
});

/** 贴底滚动容器（投屏消息/队伍聊天）：用户在底部附近时
 * 新消息自动滚到底；用户翻上去看旧消息时不抢滚动位置。
 * sig 变化（条数/末条长度）触发检查，首帧直接到底。 */
function StickScroll({ className, sig, children }: {
  className: string; sig: string; children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [sig]);
  return (
    <div className={className} ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        stickRef.current =
          el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}>
      {children}
    </div>
  );
}

/** 队长机局域网地址块：可复制地址 + 同一 WiFi 提示；查不到
 * 如实给 ipconfig 手查指引，不编地址。code 有值时（已建房）
 * 多一个「复制地址+邀请码」整段发给成员。 */
function LanAddressBlock({ lan, code, onRefresh, showNotice }: {
  lan: LanState;
  code?: string;
  onRefresh: () => void;
  showNotice: (msg: string) => void;
}) {
  const copy = (text: string, okMsg: string) => {
    void copyText(text).then((ok) => showNotice(
      ok ? okMsg : `复制失败，手动记下：${text}`));
  };
  if (lan.status === 'loading') {
    return <p className="mp-intro" role="status">正在检测本机局域网地址…</p>;
  }
  if (lan.status === 'error') {
    return (
      <div>
        <div className="form-err" role="alert">
          局域网地址没检测出来：{lan.message}。也可以按 Win+R 输入 cmd
          回车，运行 ipconfig，看 WLAN/以太网下的 IPv4 地址，
          拼成 http://该地址:17890 发给成员。
        </div>
        <button className="btn-line" onClick={onRefresh}>重新检测</button>
      </div>
    );
  }
  const { addresses, hint } = lan.info;
  if (addresses.length === 0) {
    return (
      <div>
        <div className="form-err" role="alert">
          {hint || '没查到局域网地址：确认已连 WiFi 或网线后重新检测。'}
        </div>
        <button className="btn-line" onClick={onRefresh}>重新检测</button>
      </div>
    );
  }
  const [main, ...alternates] = addresses;
  return (
    <div>
      <h2 className="team-mod-t team-mod-sub">队长机地址（发给成员）</h2>
      <div className="invite-code">
        <span style={{ color: 'var(--muted)', fontSize: 12, fontWeight: 700 }}>
          地址
        </span>
        <b style={{ fontSize: 14, wordBreak: 'break-all' }}>{main.url}</b>
        <button
          className="btn-line"
          onClick={() => copy(main.url, '队长机地址已复制')}
        >复制</button>
        {code && (
          <button
            className="btn-line"
            onClick={() => copy(
              `队长机地址：${main.url}\n邀请码：${code}\n`
                + '（连同一个 WiFi，在忆链团队页「加入房间」填这两项）',
              '地址+邀请码已复制，整段发给成员即可')}
          >复制地址+邀请码</button>
        )}
      </div>
      {main.virtual && (
        <p className="mp-intro">
          注意：只查到虚拟网卡（{main.name}）的地址，成员多半连不上。
          先连上 WiFi 或网线，再点下方重新检测。
        </p>
      )}
      {alternates.map((a) => (
        <p className="mp-intro" key={a.url}>
          备选 {a.url}（{a.name}{a.virtual ? '，虚拟网卡' : ''}）
          {' '}
          <button
            className="chip-btn"
            onClick={() => copy(a.url, '备选地址已复制')}
          >复制</button>
        </p>
      ))}
      <p className="mp-intro">
        成员要和你连同一个 WiFi（同一局域网），在团队页「加入房间」
        填上面地址和邀请码。成员第一次连不上时，你电脑可能弹 Windows
        防火墙提示，选「允许访问」并勾选专用网络；校园网/访客 WiFi
        可能隔离设备互访，连不上就改用手机热点，大家连同一个热点。
      </p>
      <button className="btn-line" onClick={onRefresh}>重新检测地址</button>
    </div>
  );
}

const EMPTY_SESSIONS: never[] = [];

export default function TeamPanel({ page = false }: { page?: boolean }) {
  // 选择器订阅（fix2-A）：团队页常驻挂载，旧版整 store 订阅
  // 让主对话流式每跳 token 都整页（投屏四窗+聊天+任务）
  // 重渲染，自己对话卡、镜像闪。只订阅本页真用字段；
  // sessions 仅团队页可见时订阅（后台路径读 getState 真值，
  // 见 ensureTaskSession/effectiveTaskSessions），流式更新
  // 不再牵动本页。sessionIdsKey 只随对话增删变，绑定对账用。
  const s = useAppStore(useShallow((st) => ({
    conn: st.conn,
    panel: st.panel,
    healthVersion: st.health?.version ?? '',
    busyCount: st.busyIds.length,
    team: st.team,
    sessions: st.panel === 'team' ? st.sessions : EMPTY_SESSIONS,
    sessionIdsKey: st.sessions.map((x) => x.id).join('\0'),
    activeId: st.activeId,
    models: st.models,
    modelId: st.modelId,
    multi: st.multi,
    superSelection: st.superSelection,
    showNotice: st.showNotice,
    setPanel: st.setPanel,
    setTeam: st.setTeam,
    refreshSessions: st.refreshSessions,
    selectSession: st.selectSession,
    setTeamRoomState: st.setTeamRoomState,
    setScope: st.setScope,
    toggleSuperSlot: st.toggleSuperSlot,
    dropSuperSlot: st.dropSuperSlot,
    setMulti: st.setMulti,
    setModel: st.setModel,
    setConsoleOpen: st.setConsoleOpen,
  })));
  const offline = s.conn !== 'online';
  const [tab, setTab] = useState<'create' | 'join'>('create');
  const [captainUrl, setCaptainUrl] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('memchain-team-last-join')
        || '{}').url || '';
    } catch { return ''; }
  });
  const [joinCode, setJoinCode] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('memchain-team-last-join')
        || '{}').code || '';
    } catch { return ''; }
  });
  // 自定义房间码：建房可选填、房内队长可改（4-12 位大写）
  const [desiredCode, setDesiredCode] = useState('');
  const [changeCodeText, setChangeCodeText] = useState('');
  // 左侧 deco 三视图：主页组队 / 协作信息 / 上帝视角
  const [teamView, setTeamView] = useState<'home' | 'info' | 'god'>('home');
  const [godMemberId, setGodMemberId] = useState('');
  // 上帝视角投屏：四窗 2x2 / 横排 / 竖排 / 单窗，顺序可调，
  // 单窗可放大，缩放滑杆调克隆对话字号
  const [godLayout, setGodLayout] = useState<'2x2' | 'row' | 'col' | 'one'>('2x2');
  const [godOrder, setGodOrder] = useState<string[]>([]);
  const [godZoom, setGodZoom] = useState(1);
  const [godFocus, setGodFocus] = useState('');
  const [godSess, setGodSess] = useState<Record<string, string>>({});
  // 协作抽屉：分派/任务/聊天/房间/好友/资料/镜像/动态都收
  // 进抽屉（主页按钮/右击/上帝窗入口），协作信息页只留表格
  const [teamDrawer, setTeamDrawer] = useState<
    'assign' | 'tasks' | 'chat' | 'room' | 'friends'
    | 'profile' | 'mirror' | 'flow' | null>(null);
  // 队长为队友选模型面板（可用列表来自对方 profile 上报）
  const [modelEdit, setModelEdit] = useState<
    { memberId: string; manual: string } | null>(null);
  // 接管握手：在线队员发 takeover-request 等对方弹窗
  // 同意/拒绝（不再队长单方二次确认就接管），离线直接接管
  // 队长添加队员抽屉 + 搜索；0.4.70 左侧 deco 三页签
  // 好友/历史/附近分开切换，不再三段堆叠在一个地方
  const [addDrawerOpen, setAddDrawerOpen] = useState(false);
  const [drawerQuery, setDrawerQuery] = useState('');
  const [addTab, setAddTab] = useState<'friends' | 'history' | 'nearby'>(
    'friends');
  // 好友系统（0.4.70）：右上好友按钮开面板（好友/申请/
  // 私信），状态真源 sidecar team-friends.json，5 秒轮询
  const [friendPanelOpen, setFriendPanelOpen] = useState(false);
  const [friendTab, setFriendTab] = useState<'friends' | 'requests' | 'dm'>(
    'friends');
  const [dmPeerId, setDmPeerId] = useState('');
  const [dmText, setDmText] = useState('');
  const [dmList, setDmList] = useState<api.TeamFriendState['dms']>([]);
  const [friendState, setFriendState] = useState<api.TeamFriendState | null>(
    null);
  const friendStateSigRef = useRef('');
  const seenFriendReqRef = useRef<Set<string> | null>(null);
  const seenUnreadRef = useRef<Record<string, number> | null>(null);
  // 队长分配模型中转（0.4.71）：授权/收到的分配状态真源
  // sidecar，5 秒轮询；待确认顶部青色弹窗，接受后模型进
  // 输入框模型列表（来源队长分配），撤销明示失效切回自己
  const [relayState, setRelayState] = useState<api.TeamRelayState | null>(
    null);
  // 超级智能体（0.4.94）：右击对话入口开面板，申请队员
  // 模型作用到该对话；状态真源 relayState.superOutgoing
  const [superPanel, setSuperPanel] = useState<
    { sessionId: string; sessionTitle: string } | null>(null);
  const [superBusy, setSuperBusy] = useState('');
  // 申请模型勾选：memberId -> 已勾 slot（缺席=默认全部勾选）
  const [superModelPick, setSuperModelPick] = useState<
    Record<string, string[]>>({});
  // 已落账的房间 super 事件 seq（防重复 apply；换房清空）
  const appliedSuperSeqRef = useRef<Set<number>>(new Set());
  const relaySigRef = useRef('');
  const relaySeenRef = useRef<Set<string> | null>(null);
  // 头像右击菜单（定位光标）/ 备注编辑 / Skill 作用域面板
  const [ctxMenu, setCtxMenu] = useState<
    { id: string; x: number; y: number } | null>(null);
  const [remarkEdit, setRemarkEdit] = useState<
    { id: string; value: string } | null>(null);
  const [remarks, setRemarks] = useState<Record<string, string>>(loadRemarks);
  const [history, setHistory] = useState<TeamHistoryEntry[]>(loadHistory);
  const [skillEdit, setSkillEdit] = useState<{
    memberId: string; selected: string[]; mcp: string[];
    all: { name: string; desc: string }[];
    loading: boolean; err: string; query: string;
  } | null>(null);
  const taskTitleRef = useRef<HTMLInputElement>(null);
  // Skill 作用域已应用签名（按对话）与已提示签名：新绑定的
  // 任务对话补应用，同签名只提示一次
  const appliedScopeRef = useRef(new Set<string>());
  const promptedScopeRef = useRef('');
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState('');
  const [confirmLeave, setConfirmLeave] = useState(false);
  // 破坏性操作两步确认（审计：解散房间/删好友原一键生效无反馈）
  const [dissolveArmed, setDissolveArmed] = useState(false);
  const [friendDeleteId, setFriendDeleteId] = useState<string | null>(null);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [lan, setLan] = useState<LanState>({ status: 'loading' });
  const lanBusyRef = useRef(false);
  const loadLan = async () => {
    if (lanBusyRef.current) return;
    lanBusyRef.current = true;
    setLan({ status: 'loading' });
    try {
      setLan({ status: 'ok', info: await api.teamLanAddress() });
    } catch (e) {
      setLan({ status: 'error', message: errText(e) });
    } finally {
      lanBusyRef.current = false;
    }
  };
  // 全员检测本机地址：成员心跳要上报 lanUrl 供队长直发
  // 超级/中转申请，同意超级时也要 memberUrl。旧口径成员
  // 不检测，重启后以成员身份进房 lan 永远 loading，
  // 申请靠 UDP 昵称猜、同意报没拿到本机地址。
  const needLan = true;
  useEffect(() => {
    if (needLan && !offline) void loadLan();
    // 只在挂载/身份变化时检测，手动刷新走按钮
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needLan, offline]);
  useEscape(() => setConfirmLeave(false),
    { enabled: confirmLeave, capture: true });
  const [error, setErrorState] = useState<string | null>(null);
  // 失败反馈双写：页尾 form-err 在抽屉/超级面板打开时被遮罩盖住，
  // 只写那里等于点了没反应；同步弹顶部 toast（showNotice 自带
  // 连续去重，与随后同文案 showNotice 不会重复弹）。
  const setError = (msg: string | null) => {
    setErrorState(msg);
    if (msg) s.showNotice(msg);
  };
  const [events, setEvents] = useState<TeamEvent[]>([]);
  const [taskTitle, setTaskTitle] = useState('');
  const [assignee, setAssignee] = useState('');
  const [parentSessionId, setParentSessionId] = useState('');
  const [subtaskFor, setSubtaskFor] = useState<string | null>(null);
  const [subtaskTitle, setSubtaskTitle] = useState('');
  const [chatText, setChatText] = useState('');
  const [chatAttachment, setChatAttachment] =
    useState<TeamChatAttachment | null>(null);
  const [pendingChat, setPendingChat] = useState<TeamChatMsg[]>([]);
  // 本房间内新建的任务绑定（事件还没回流时也算当前房；
  // 换房清空，旧房绑定不串到新房，0.4.12）
  const boundTaskIdsRef = useRef<Set<string>>(new Set());
  // 已拉到权威成员名单的房间：之后席位只认拉取名单，
  // 不再与事件归约并集（被踢者不留在席位，0.4.12）
  const rosterRoomRef = useRef('');
  // 被踢/房间不存在连续命中计数：两次确认再退出，
  // 防单次瞬时错误把人踢出房间态
  const goneStreakRef = useRef(0);
  const [transferTo, setTransferTo] = useState('');
  const [friends, setFriends] = useState<TeamFriend[]>(loadFriends);
  const [friendName, setFriendName] = useState('');
  const [friendAddr, setFriendAddr] = useState('');
  // 探活结果带时刻：60 秒后过期不再冒充在线（发现名单优先）
  const [friendOnline, setFriendOnline] = useState<
    Record<string, { online: boolean; at: number; identityId?: string }>>({});
  const [discoverSelf, setDiscoverSelf] = useState<api.TeamDiscoverSelf | null>(null);
  // 好友直邀收件箱：轮询 core 列表，新邀请弹一次通知，
  // 团队页横幅接受/忽略（接受才 join，不自动进房）
  const [invites, setInvites] = useState<TeamInvite[]>([]);
  const seenInviteIdsRef = useRef<Set<string>>(new Set());
  // 0.4.69 Avery：邀请大弹窗居中（稍后只本会话隐藏，
  // 忽略才删收件）；小消息顶部彩色弹窗按类型分色，
  // 确认类不自动消失防误触。常驻挂载+Portal 到 body，
  // 不在团队页也能收到/确认/自动跳转。
  const [hiddenInviteIds, setHiddenInviteIds] = useState<Set<string>>(
    () => new Set());
  type TeamToastKind = 'assign' | 'skill' | 'model' | 'done'
    | 'system' | 'warn' | 'friend';
  interface TeamToast {
    id: number; kind: TeamToastKind; title: string; body: string;
    sticky?: boolean;
    actionLabel?: string; onAction?: () => void;
  }
  const [teamToasts, setTeamToasts] = useState<TeamToast[]>([]);
  const teamToastIdRef = useRef(0);
  const pushTeamToast = (
    kind: TeamToastKind, title: string, body: string,
    opts?: { sticky?: boolean; actionLabel?: string;
      onAction?: () => void },
  ) => {
    const id = ++teamToastIdRef.current;
    setTeamToasts((prev) => [...prev.slice(-3),
      { id, kind, title, body, ...opts }]);
    if (!opts?.sticky) {
      setTimeout(() => setTeamToasts(
        (prev) => prev.filter((x) => x.id !== id)), 9000);
    }
  };
  const dismissTeamToast = (id: number) => setTeamToasts(
    (prev) => prev.filter((x) => x.id !== id));
  // 队长 Skill 需我确认才生效（0.4.69）：决定按签名落
  // localStorage，拒绝后同签名不再弹，队长重发新签名再确认
  const [skillConfirm, setSkillConfirm] = useState<{
    sig: string; skills: string[]; mcp: string[];
  } | null>(null);
  const [skillDecisionTick, setSkillDecisionTick] = useState(0);
  const skillDecision = (sig: string): string => {
    try {
      const m = JSON.parse(localStorage.getItem(
        'memchain-team-skill-decisions') || '{}');
      return typeof m[sig] === 'string' ? m[sig] : '';
    } catch { return ''; }
  };
  const saveSkillDecision = (sig: string, v: string) => {
    try {
      const m = JSON.parse(localStorage.getItem(
        'memchain-team-skill-decisions') || '{}');
      m[sig] = v;
      localStorage.setItem(
        'memchain-team-skill-decisions', JSON.stringify(m));
    } catch { /* 本会话 state 仍生效 */ }
  };
  // 局域网搜索（GET /api/team/discover）：附近好友自动列出、轮询刷新；
  // 旧核心无此接口时停轮询优雅提示，手动刷新可重探（更新核心后）。
  const [peers, setPeers] = useState<TeamDiscoverPeer[]>([]);
  const [discoverState, setDiscoverState] = useState<
    'idle' | 'loading' | 'ok' | 'unsupported' | 'error'>('idle');
  const [discoverErr, setDiscoverErr] = useState('');
  const [discoverHint, setDiscoverHint] = useState('');
  const [discoverAt, setDiscoverAt] = useState(0);
  const discoverBusyRef = useRef(false);
  const peersSigRef = useRef('');
  const discoverUnsupportedRef = useRef(false);
  const discoverAtRef = useRef(0);
  const discoverBoxRef = useRef<HTMLDivElement>(null);
  const loadDiscover = async (manual = false) => {
    if (discoverBusyRef.current) return;
    if (discoverUnsupportedRef.current && !manual) return;
    discoverBusyRef.current = true;
    if (manual || !discoverAtRef.current) setDiscoverState('loading');
    try {
      const { peers: list, hint, self } = await api.teamDiscover(
        useAppStore.getState().team?.name
        || localStorage.getItem('memchain-team-nickname') || '');
      // 0.4.68：5 秒轮询每轮无条件 setPeers/setDiscoverAt
      // 触发整页（近五千行组件）重渲染，插件/团队页点击
      // 排队卡死感。名单签名未变不写状态，只更新 ref 时间。
      const sig = JSON.stringify(list);
      const changed = sig !== peersSigRef.current;
      peersSigRef.current = sig;
      if (changed || manual) {
        setDiscoverHint(hint);
        setDiscoverSelf(self);
        setPeers(list);
        setDiscoverAt(Date.now());
      }
      discoverUnsupportedRef.current = false;
      discoverAtRef.current = Date.now();
      setDiscoverErr('');
      setDiscoverState('ok');
    } catch (e) {
      if (api.isTeamDiscoverUnsupported(e)) {
        discoverUnsupportedRef.current = true;
        setDiscoverState('unsupported');
      } else {
        // 瞬时失败保留上次名单，下一轮轮询自动重试
        setDiscoverErr(errText(e));
        setDiscoverState((cur) => (discoverAtRef.current
          ? (cur === 'loading' ? 'ok' : cur) : 'error'));
      }
    } finally {
      discoverBusyRef.current = false;
    }
  };
  const [announceText, setAnnounceText] = useState('');
  const [existingChildId, setExistingChildId] = useState('');
  // 0.4.72 Avery：分配对话层级树选择（父子孙展开勾选，
  // 不平铺下拉）；pick=树上选中行，映射到 parent/existing
  const [assignPickId, setAssignPickId] = useState('');
  const [assignSearch, setAssignSearch] = useState('');
  const [assignCollapsed, setAssignCollapsed] = useState<Set<string>>(
    () => new Set());
  const [nowTick, setNowTick] = useState(Date.now());
  const [openMirrorId, setOpenMirrorId] = useState<string | null>(null);
  const [openMemberSnap, setOpenMemberSnap] = useState<string | null>(null);
  const [syncLive, setSyncLive] = useState(false);
  // 队长掉线暂停提示（第3轮）：连续同步失败次数与上次
  // 成功时刻；≥3 次成员端明说协同已暂停（不自动转让
  // 建房——队长可能只是重启，自动建房会把全队劈成两间
  // 同码房；队长回来自动重连、事件不丢）。
  const [syncFailStreak, setSyncFailStreak] = useState(0);
  const [syncOkAt, setSyncOkAt] = useState(0);
  const [captainVersion, setCaptainVersion] = useState('');
  // 权威黑名单（pull banned 下发；缓存直回缺席时沿用上次）
  const [bannedIds, setBannedIds] = useState<string[]>([]);
  // 本机任务 -> 本机子对话映射（队员在自己任务下建子对话分工）
  const [taskSessions, setTaskSessions] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem('memchain-team-task-sessions') || '{}');
    } catch { return {}; }
  });
  const bindTaskSession = (taskId: string, sessionId: string) => {
    boundTaskIdsRef.current.add(taskId);
    setTaskSessions((prev) => {
      const next = { ...prev, [taskId]: sessionId };
      try {
        localStorage.setItem(
          'memchain-team-task-sessions', JSON.stringify(next));
      } catch { /* 存不下只影响跨刷新找回子对话 */ }
      return next;
    });
  };
  const collab = useMemo(() => reduceTeamEvents(events), [events]);
  // 上帝视角「我的窗口」快照：只在投屏视图组装、按
  // sessions 身份 memo。旧版渲染 IIFE 内每帧全量重映射
  // 全部对话消息/节点且 at=Date.now() 页脚时间每跳闪烁；
  // at 改最新对话 updated，顺序同发布口径（新→旧前 50，父链不易被截断成孤儿）。
  const myGodSnap = useMemo<TeamSnapshot | null>(() => {
    if (teamView !== 'god' || s.panel !== 'team') return null;
    const sessions = s.sessions.filter((x) => !x.archived)
      .sort((a, b) => b.updated - a.updated).slice(0, 50)
      .map((x) => ({
        id: x.id, title: x.title, goal: x.goal,
        parent: x.parent, updated: x.updated,
        messages: x.messages.map((m) => ({
          role: m.role, text: m.text, meta: m.meta })),
        nodes: x.nodes.map((n) => ({
          id: n.id, title: n.title, body: n.body,
          kind: n.kind, tags: n.tags, keys: n.keys,
          score: n.score, layer: n.layer, parent: n.parent })),
      }));
    return {
      kind: 'snapshot' as const,
      at: sessions[0]?.updated ?? 0, sessions,
    };
  }, [teamView, s.panel, s.sessions]);
  // 备注优先显示名（本机备注，memchain-team-remarks）：
  // 席位/看板/聊天/卡片/菜单贯穿，原名在备注时小字保留
  const origName = (id: string): string =>
    displayName(collab.profiles, id);
  const nameOf = (id: string): string => remarks[id] || origName(id);
  // 有效绑定 = 本机绑定 + 事件流重建：任务 childSessionId 在
  // 本机真实存在时以事件为准（清 localStorage/换机后左栏
  // 头像、接管、打开子对话仍对得上，不靠本机缓存单点）。
  const effectiveTaskSessions = useMemo(() => {
    // 后台也算（左栏头像/自动导入）：只认 id 集合，不订阅
    // sessions 本体，流式 token 不触发重算
    const localIds = new Set(
      s.sessionIdsKey ? s.sessionIdsKey.split('\0') : []);
    // 跨房间绑定过滤（0.4.12）：只认当前房任务或本房
    // 新建绑定的 taskId，旧房 taskSessions 不串进来
    // （否则左栏头像/改派都指着旧房任务）。
    const currentTaskIds = new Set(collab.tasks.map((t) => t.id));
    const out: Record<string, string> = {};
    for (const [taskId, sessionId] of Object.entries(taskSessions)) {
      if (currentTaskIds.has(taskId)
        || boundTaskIdsRef.current.has(taskId)) out[taskId] = sessionId;
    }
    for (const t of collab.tasks) {
      if (t.childSessionId && localIds.has(t.childSessionId)) {
        out[t.id] = t.childSessionId;
      }
    }
    return out;
  }, [taskSessions, collab.tasks, s.sessionIdsKey]);
  // 清失效绑定（0.4.17）：事件已拉到且对话列表已加载
  // 时，任务不在当前房/对话已删的绑定从 state 与
  // localStorage 一起清，不让旧房绑定长期占 must/头像。
  useEffect(() => {
    if (!events.length || !s.sessionIdsKey) return;
    const currentTaskIds = new Set(collab.tasks.map((t) => t.id));
    const localIds = new Set(s.sessionIdsKey.split('\0'));
    setTaskSessions((prev) => {
      const valid = Object.entries(prev).filter(([taskId, sessionId]) =>
        (currentTaskIds.has(taskId)
          || boundTaskIdsRef.current.has(taskId))
        && localIds.has(sessionId));
      if (valid.length === Object.keys(prev).length) return prev;
      const cleaned = Object.fromEntries(valid);
      try {
        localStorage.setItem(
          'memchain-team-task-sessions', JSON.stringify(cleaned));
      } catch { /* state 已清，下次发布再清 localStorage */ }
      return cleaned;
    });
    // collab.tasks/对话增删变化时对账即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collab.tasks, s.sessionIdsKey, events.length]);
  const myId = s.team?.role === 'captain' ? CAPTAIN_ID : (s.team?.memberId ?? '');
  const roomKey = s.team
    ? `${s.team.role}|${s.team.captainUrl ?? ''}|${s.team.code}` : '';
  // 席位成员：拉到权威名单后只认名单（被踢/退出即消失）；
  // 还没拉到时退回名单+归约并集，避免进房瞬间席位闪空
  const rosterMembers = roomKey && rosterRoomRef.current === roomKey
    ? [...new Set(s.team?.members ?? [])]
    : [...new Set([...(s.team?.members ?? []), ...collab.members])];
  const cursorRef = useRef(0);
  // 退出进行中标记（0.4.19）：leave 前先停同步循环/
  // 心跳/自动快照，在途长轮询与心跳不再自动补 join
  // 把已退出的人拉回房间；leave 失败清标记恢复同步
  const leavingRef = useRef(false);
  // leave 失败后重启同步循环的代次（长轮询已因
  // leavingRef 退出，roomKey 不变 effect 不会自重启）
  const [syncEpoch, setSyncEpoch] = useState(0);
  // Sidebar 右键改派/接管两阶段连带：发布阶段 prepare
  // 的子任务清单暂存，父事件 push 后 Sidebar 再触发推
  const cascadePreparedRef = useRef(new Map<string, {
    subs: TeamTask[]; warnings: string[];
  }>());
  const eventsRef = useRef<TeamEvent[]>([]);
  const roomKeyRef = useRef('');
  const handledTransferRef = useRef('');
  const profileSigRef = useRef('');
  const profileRetryRef = useRef(0);
  // 自动快照：内容签名不变不发、发送中不重入、两次至少隔 4 秒
  const autoSnapSigRef = useRef('');
  const autoSnapCheapRef = useRef('');
  const autoSnapBusyRef = useRef(false);
  const autoSnapAtRef = useRef(0);
  // publish 串行队列：自动快照与改派/手动发布并发时旧的
  // 后完成会覆盖新的（交接 extra 被自动快照盖掉就是这条），
  // 全部 publish 排队逐个执行，后发的一定最后落地。
  const publishQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  // 交接 extra 注册表（按房间码落 localStorage）：改派摘的
  // 上一位进度每次队长快照都并入，自动快照不再覆盖掉。
  const handoverExtrasRef = useRef<{
    code: string; extras: TeamSnapshotSession[];
  }>({ code: '', extras: [] });
  // 队长机时钟偏移（队长机-本机，心跳往返实测）：在线判定
  // 把本机 now 换算到队长机时钟，两机时钟差几分钟不误判。
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const clockOffsetRef = useRef(0);
  // 本人心跳 push 的 seq+发送/确认时刻：事件回流时配对
  // 算时钟偏移（at 是队长机打戳、落在往返之间）。
  const heartbeatProbeRef = useRef<{
    seq: number; sentAt: number; ackAt: number;
  } | null>(null);
  // 待我回执的接管请求在场标记：不在团队页时心跳时钟
  // 本可停跳（防整页重渲染），但接管弹窗过期判定靠时钟，
  // 有待回执请求时照常跳，弹窗到期自动消失不挂死。
  const pendingTakeoverRef = useRef(false);
  // 聊天在途文本集合：连按回车/双击发送时输入框状态还没
  // 清空，同一句会以不同 id 发两次；同文本在途只发一次。
  const sendingChatRef = useRef(new Set<string>());
  // 子任务草稿：建了本机子对话但事件没发出去时，保留
  // subId+childId 重试复用，不再建第二个孤儿子对话
  const subtaskDraftRef = useRef<{
    parentTaskId: string; title: string; subId: string; childId: string;
  } | null>(null);
  // 已导入标记持久化：组件重挂/刷新后不重复导入同一镜像对话
  const [imported, setImported] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('memchain-team-imported');
      return new Set(raw ? JSON.parse(raw) as string[] : []);
    } catch { return new Set(); }
  });
  const markImported = (key: string) => setImported((prev) => {
    const next = new Set(prev).add(key);
    try {
      localStorage.setItem(
        'memchain-team-imported', JSON.stringify([...next].slice(-200)));
    } catch { /* 存不下只影响跨刷新防重 */ }
    return next;
  });
  // 同步防重复点击：busy state 是异步的，双击/连按回车在
  // 重渲染前能进来两次（建两间房/分派两条任务），ref 先拦
  const busyRef = useRef(false);
  const run = async (fn: () => Promise<void>, label = '处理中…') => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setBusyLabel(label);
    try { await fn(); } finally {
      busyRef.current = false;
      setBusy(false);
      setBusyLabel('');
    }
  };
  // 导入中断续传进度（按镜像对话 id）：失败重试从断点续，
  // 不新建第二个半截对话、不重复写已导入消息
  const importProgress = useRef(new Map<string, {
    sessionId: string; msgIndex: number; nodeIndex: number;
    idMap: Map<string, string>;
  }>());

  /** 交接 extra 注册表读写（按房间码）：改派摘的上一位
   * 进度持久并入每次队长快照，自动快照不覆盖；队长本机
   * 版更新超过 extra 后由 mergeHandoverExtras 摘除。 */
  const loadHandoverExtras = (code: string): TeamSnapshotSession[] => {
    if (handoverExtrasRef.current.code === code) {
      return handoverExtrasRef.current.extras;
    }
    let extras: TeamSnapshotSession[] = [];
    try {
      extras = sanitizeHandoverExtras(JSON.parse(
        localStorage.getItem(`memchain-team-handover-extras:${code}`)
        || '[]'));
    } catch { extras = []; }
    handoverExtrasRef.current = { code, extras };
    return extras;
  };
  const saveHandoverExtras = (
    code: string, extras: TeamSnapshotSession[],
  ) => {
    handoverExtrasRef.current = { code, extras };
    try {
      if (extras.length) {
        localStorage.setItem(
          `memchain-team-handover-extras:${code}`,
          JSON.stringify(extras));
      } else {
        localStorage.removeItem(`memchain-team-handover-extras:${code}`);
      }
    } catch { /* 存不下时本次会话注册表仍并入，重启后靠改派重摘 */ }
  };

  /** 发布工作区镜像：队长推 snapshot（成员只读看队长），队员推
   * member-snapshot（队长只读看队员，体积小一档不堵聊天）。
   * 全部 publish 串行排队：自动/手动/改派并发时旧发布后
   * 完成覆盖新发布（交接 extra 被盖）不再发生。 */
  const publish = async (
    code: string, kind: 'snapshot' | 'member-snapshot' = 'snapshot',
    auto = false, mustIncludeIds: string[] = [],
    extraSessions: TeamSnapshotSession[] = [],
  ) => {
    // 捕获调用时 roomKey（0.4.17）：publish 排队+组装
    // 耗时，期间换房/退出后旧房快照不能推进新房（或以
    // 新房身份推旧内容），推送前复检中止。转让接任
    // publish(新房码) 时 team 还是旧房成员，roomKeyAtCall
    // 为空走 code 口径（见 publishOnce 复检）。
    const teamAtCall = useAppStore.getState().team;
    const roomKeyAtCall = teamAtCall && teamAtCall.code === code
      ? `${teamAtCall.role}|${teamAtCall.captainUrl ?? ''}|${code}` : '';
    const runPublish = () => publishOnce(
      code, kind, auto, mustIncludeIds, extraSessions, roomKeyAtCall);
    const result = publishQueueRef.current.then(runPublish, runPublish);
    publishQueueRef.current = result.catch(() => {});
    return result;
  };
  const publishOnce = async (
    code: string, kind: 'snapshot' | 'member-snapshot' = 'snapshot',
    auto = false, mustIncludeIds: string[] = [],
    incomingExtras: TeamSnapshotSession[] = [],
    roomKeyAtCall = '',
  ) => {
    const assertRoomStill = () => {
      const team = useAppStore.getState().team;
      if (!team) throw new Error('已退出房间，镜像未发布');
      if (!roomKeyAtCall) return; // 转让新房：team 尚未切过去
      const currentKey =
        `${team.role}|${team.captainUrl ?? ''}|${team.code}`;
      if (currentKey === roomKeyAtCall) return;
      // 接任完成切成新房队长且 code 相同：同一间房放行
      if (kind === 'snapshot' && team.role === 'captain'
        && team.code === code) return;
      throw new Error('已切换房间，旧房镜像未发布');
    };
    assertRoomStill();
    const now0 = useAppStore.getState();
    // 交接 extra 持久并入：本次传入的先入注册表，之后每
    // 次队长快照（含自动）都带上，直到本机版更新超过它。
    const extraSessions = kind === 'snapshot'
      ? mergeHandoverExtras(
        loadHandoverExtras(code), incomingExtras,
        // 本机版传对话本体按内容判包含（条数+末条），
        // 不比跨机 updated 时钟；未加载对话不参与判定，
        // extra 保留继续并入（0.4.19）
        Object.fromEntries(now0.sessions
          .filter((x) => x.loaded)
          .map((x) => [x.id, x])))
      : incomingExtras;
    if (kind === 'snapshot') saveHandoverExtras(code, extraSessions);
    const now = useAppStore.getState();
    // 强制包含：分配/改派/接管时任务对话必须进快照，
    // 不然队员 ensureTaskSession 只能建空对话、只交接
    // 标题。自动发布同样优先带全部任务对话（队长快照
    // 带 child/parent，队员快照带本机绑定的任务对话），
    // 不被最近 50/20 条的窗口挤掉。
    const currentTasks = reduceTeamEvents(eventsRef.current).tasks;
    const taskSessionIds = kind === 'snapshot'
      ? currentTasks
        .flatMap((x) => [x.childSessionId, x.parentSessionId])
      : (() => {
        // 队员 must 只取当前房 effectiveTaskSessions 口径
        // （0.4.17）：旧版读 localStorage 全部绑定，旧房
        // 任务对话被强制塞进新房快照（隐私+体积），失效
        // 绑定（任务不在当前房/对话已删）顺手清理。
        const currentTaskIds = new Set(currentTasks.map((t) => t.id));
        const localIds = new Set(now.sessions.map((x) => x.id));
        let stored: Record<string, string> = {};
        try {
          stored = JSON.parse(
            localStorage.getItem('memchain-team-task-sessions')
            || '{}') as Record<string, string>;
        } catch { stored = {}; }
        const eventsLoaded = eventsRef.current.length > 0;
        const valid = Object.entries(stored).filter(
          ([taskId, sessionId]) =>
            (!eventsLoaded || currentTaskIds.has(taskId)
              || boundTaskIdsRef.current.has(taskId))
            && (localIds.size === 0 || localIds.has(sessionId)));
        if (valid.length !== Object.keys(stored).length) {
          const cleaned = Object.fromEntries(valid);
          try {
            localStorage.setItem(
              'memchain-team-task-sessions', JSON.stringify(cleaned));
          } catch { /* 本次 must 已按清理后口径 */ }
          setTaskSessions((prev) => Object.fromEntries(
            Object.entries(prev).filter(([taskId, sessionId]) =>
              cleaned[taskId] === sessionId
              || boundTaskIdsRef.current.has(taskId))));
        }
        return [
          ...valid.map(([, sessionId]) => sessionId),
          ...currentTasks.map((t) => t.childSessionId)
            .filter((id) => id && localIds.has(id)),
        ];
      })();
    const must = new Set(
      [...mustIncludeIds, ...taskSessionIds,
        ...extraSessions.map((x) => x.id)].filter(Boolean));
    const sortedSessions = [...now.sessions]
      .sort((a, b) => Number(a.archived) - Number(b.archived)
        || b.updated - a.updated);
    const limit = kind === 'snapshot' ? 50 : 20;
    const sessions = [
      ...sortedSessions.filter((x) => must.has(x.id)),
      ...sortedSessions.filter((x) => !must.has(x.id)),
    ].slice(0, Math.max(limit,
      sortedSessions.filter((x) => must.has(x.id)).length));
    // 廉价签名先行：入选对话元数据没变就跳过，不读未加载
    // 对话、不组装全量快照（旧版每 15 秒检查都把 50 个
    // 对话全量读一遍+stringify 签名，内容没变也卡主线程）。
    // skipped 同样更新 autoSnapAt，下轮检查推迟满 4 秒。
    const cheapSig = snapshotCheapSignature(kind, [
      ...sessions.map((x) => ({
        id: x.id, title: x.title, goal: x.goal, parent: x.parent,
        archived: x.archived, updated: x.updated, loaded: x.loaded,
        messageCount: x.messages.length,
        lastMessageLength: x.messages[x.messages.length - 1]?.text.length ?? 0,
        nodeCount: x.nodes.length,
      })),
      ...extraSessions.map((x) => ({
        id: x.id, title: x.title, goal: x.goal, parent: x.parent,
        archived: false, updated: x.updated, loaded: true,
        messageCount: x.messages.length,
        lastMessageLength: x.messages[x.messages.length - 1]?.text.length ?? 0,
        nodeCount: x.nodes.length,
      })),
    ], [...must]);
    if (auto && cheapSig === autoSnapCheapRef.current) {
      autoSnapAtRef.current = Date.now();
      return { n: sessions.length, truncated: false, skipped: true };
    }
    const snapSessions: TeamSnapshotSession[] = [];
    for (const sess of sessions) {
      // 任一对话读失败中止发布、保留旧镜像（0.4.12）：
      // 旧版 catch 成空数组照发，队友看到对话被清空的
      // 假镜像且签名变化覆盖真镜像。
      let messages = sess.messages;
      let nodes = sess.nodes;
      if (!sess.loaded) {
        try {
          [messages, nodes] = await Promise.all([
            api.listMessages(sess.id),
            api.listNodes(sess.id),
          ]);
        } catch (e) {
          throw new Error(
            `读取对话「${sess.title}」失败，镜像未发布（保留旧镜像）：${errText(e)}`);
        }
      }
      snapSessions.push({
        id: sess.id, title: sess.title, goal: sess.goal,
        parent: sess.parent, updated: sess.updated,
        messages: messages.slice(kind === 'snapshot' ? -200 : -100).map((m) => ({
          role: m.role, text: m.text.slice(0, 4000), meta: m.meta,
        })),
        nodes: nodes.slice(0, kind === 'snapshot' ? 200 : 100).map((n) => ({
          id: n.id, title: n.title, body: n.body.slice(0, 2000),
          kind: n.kind, tags: n.tags, keys: n.keys, score: n.score,
          layer: n.layer, parent: n.parent,
        })),
      });
    }
    // 交接片段并入（改派/接管上一位任务对话）：同 id 替换
    // 队长本机旧版，新指派人按 childSessionId 导入到进度版
    for (const extra of extraSessions) {
      const at = snapSessions.findIndex((x) => x.id === extra.id);
      if (at >= 0) snapSessions[at] = extra;
      else snapSessions.unshift(extra);
    }
    // 任务对话附件随快照（第3轮）：must 对话消息标记里
    // 的 attachments/… 小文件本体 base64 一并发布，队员
    // 导入落回自己工作区同路径；超限/读不到的记
    // filesOmitted 明说，不假装已交接。非 must 对话不带
    // （隐私+体积，投屏只看文字）。
    {
      const ws = useAppStore.getState().health?.workspace;
      let filesTotal = 0;
      for (const sess of snapSessions) {
        if (!must.has(sess.id) || sess.files?.length) continue;
        const paths = extractSnapshotFilePaths(sess.messages);
        if (!paths.length) continue;
        const files: NonNullable<TeamSnapshotSession['files']> = [];
        const omitted: string[] = [];
        for (const path of paths) {
          const name = path.split('/').pop() ?? path;
          if (!ws) { omitted.push(name); continue; }
          try {
            const dataUrl = await api.readFileDataUrl(`${ws}/${path}`);
            const size = Math.round(
              (dataUrl.split(',')[1]?.length ?? 0) * 3 / 4);
            if (size > SNAPSHOT_FILE_MAX_BYTES
              || filesTotal + size > SNAPSHOT_FILES_TOTAL_MAX_BYTES) {
              omitted.push(name);
              continue;
            }
            filesTotal += size;
            files.push({ path, name, size, dataUrl });
          } catch { omitted.push(name); }
        }
        if (files.length) sess.files = files;
        if (omitted.length) sess.filesOmitted = omitted;
      }
    }
    const snapshot: TeamSnapshot = {
      kind: 'snapshot', at: Date.now(), sessions: snapSessions,
    };
    const maxBytes = kind === 'snapshot' ? SNAPSHOT_MAX_BYTES : 2_000_000;
    // 按 UTF-8 字节计（旧版用 UTF-16 length，中文实际约
    // 3 倍会被队长机拒绝且静默）；超限自适应从尾部旧对话
    // 逐个丢弃直到装下，任务对话靠 updated 排序在前保留。
    // 每对话字节只算一遍再累减：旧版每 pop 一次全量
    // stringify+encode 整个快照，50 对话 8MB 时 O(n^2)
    // 卡主线程。估算含分隔符余量，最后整包复核一次。
    const enc = new TextEncoder();
    const byteLen = (v: unknown) => enc.encode(JSON.stringify(v)).length;
    const sessionBytes = snapshot.sessions.map((x) => byteLen(x) + 1);
    let totalBytes = byteLen({ ...snapshot, sessions: [] })
      + sessionBytes.reduce((a, b) => a + b, 0);
    // 超限从尾部丢非任务对话；任务对话（must）永不丢，
    // 丢了队员就只拿到标题。只剩任务对话仍超限则报错，
    // 分配方据此中止、不发只有标题的任务。
    while (snapshot.sessions.length > 1 && totalBytes > maxBytes) {
      let dropAt = -1;
      for (let i = snapshot.sessions.length - 1; i >= 0; i--) {
        if (!must.has(snapshot.sessions[i].id)) { dropAt = i; break; }
      }
      if (dropAt < 0) break;
      totalBytes -= sessionBytes[dropAt];
      sessionBytes.splice(dropAt, 1);
      snapshot.sessions.splice(dropAt, 1);
    }
    if (byteLen(snapshot) > maxBytes) {
      throw new Error(mustIncludeIds.length
        ? '任务对话内容太大，快照装不下，先归档/拆小该对话再分配'
        : '工作区太大（单对话快照超限），先归档一些旧对话再发布');
    }
    const missing = mustIncludeIds.filter((id) => id
      && now.sessions.some((x) => x.id === id)
      && !snapshot.sessions.some((x) => x.id === id));
    if (missing.length) {
      throw new Error('任务对话没能进快照，分配中止（不交接只有标题的任务）');
    }
    // 签名在截断后算：旧版签全量、发截断版，被截掉的
    // 尾部对话一变签名就变，自动发布每 4 秒重发同一份
    // 截断快照，白占局域网与房间日志。
    const sig = JSON.stringify({ ...snapshot, at: 0 });
    if (auto && sig === autoSnapSigRef.current) {
      // 全量签名没变也更新检查时刻 + 廉价签名：不更新时
      // 每 15 秒 tick 都重组装全量快照白卡主线程
      autoSnapCheapRef.current = cheapSig;
      autoSnapAtRef.current = Date.now();
      return { n: snapshot.sessions.length, truncated: false, skipped: true };
    }
    assertRoomStill();
    if (kind === 'snapshot') {
      await api.teamPush({ code, type: 'snapshot', payload: snapshot });
    } else {
      const team = useAppStore.getState().team;
      if (!team?.captainUrl || !team.memberId) throw new Error('还没加入房间');
      await api.teamPushRemote({
        captainUrl: team.captainUrl, code, memberId: team.memberId,
        type: 'member-snapshot', payload: { snapshot },
      });
    }
    autoSnapSigRef.current = sig;
    autoSnapCheapRef.current = cheapSig;
    autoSnapAtRef.current = Date.now();
    return {
      n: snapshot.sessions.length,
      truncated: now.sessions.length > snapshot.sessions.length,
      skipped: false,
    };
  };

  /** 本机用量（profile 心跳自报）：对话总数 + 已加载对话的
   * 消息/节点/字数。未加载对话不读内容冒充全量。 */
  const localUsage = (): TeamUsage => {
    const sessions = useAppStore.getState().sessions;
    let messages = 0; let nodes = 0; let chars = 0;
    for (const sess of sessions) {
      if (!sess.loaded) continue;
      messages += sess.messages.length;
      nodes += sess.nodes.length;
      for (const m of sess.messages) chars += m.text.length;
    }
    return { sessions: sessions.length, messages, nodes, chars,
      busy: useAppStore.getState().busyIds.length > 0 };
  };
  const myVersion = (): string =>
    useAppStore.getState().health?.version ?? '';

  /** 推一条协同事件：队长走本机房间，队员经本机 sidecar 回推队长机 */
  const pushEventDetailed = async (
    type: string, payload: unknown, clientEventId?: string,
  ): Promise<api.TeamPushResult> => {
    const team = useAppStore.getState().team;
    if (!team) throw new Error('还没加入房间');
    if (team.role === 'captain') {
      return api.teamPushDetailed({
        code: team.code, type, payload, memberId: CAPTAIN_ID, clientEventId,
      });
    }
    if (!team.captainUrl || !team.memberId) throw new Error('还没加入房间');
    return api.teamPushRemoteDetailed({
      captainUrl: team.captainUrl, code: team.code,
      memberId: team.memberId, type, payload, clientEventId,
    });
  };
  const pushEvent = async (
    type: string, payload: unknown, clientEventId?: string,
  ): Promise<number> => (await pushEventDetailed(
    type, payload, clientEventId)).seq;

  /** 应用一次拉取结果：增量合并（seq 去重），truncated 全量替换 */
  const applyPull = (
    r: api.TeamPull, reset = false, expectedRoomKey?: string,
  ): boolean => {
    // 房间身份守卫（0.4.17）：拉取期间换房/退出，旧房
    // 响应不能盖新房事件/名单（手动刷新旧版无此守卫）
    if (expectedRoomKey !== undefined) {
      const teamNow = useAppStore.getState().team;
      const currentKey = teamNow
        ? `${teamNow.role}|${teamNow.captainUrl ?? ''}|${teamNow.code}`
        : '';
      if (currentKey !== expectedRoomKey) return false;
    }
    // 时钟偏移实测：本人心跳事件回流时 at（队长机打戳）与
    // 发送/确认时刻配对。队长本人 at 即本机时钟，偏移约 0。
    const probe = heartbeatProbeRef.current;
    if (probe) {
      const ev = r.events.find((e) => e.seq === probe.seq);
      if (ev && typeof ev.at === 'number') {
        const offset = clockOffsetFromHeartbeat(
          ev.at, probe.sentAt, probe.ackAt);
        if (offset !== null
          && Math.abs(offset - clockOffsetRef.current) > 1_000) {
          clockOffsetRef.current = offset;
          setClockOffsetMs(offset);
        }
        heartbeatProbeRef.current = null;
      }
    }
    const merged = reset || r.truncated
      ? mergeTeamEvents([], r.events)
      : mergeTeamEvents(eventsRef.current, r.events);
    // 队长改码自动迁移（不掉线）：pull.code 或 room-code
    // 事件带当前码，与本机码不同即切 s.team.code；预置
    // roomKeyRef/rosterRoomRef 让同步 effect 重启时认作
    // 同一房间，不清事件/游标全量重拉。旧码别名 10 分钟
    // 内在途请求仍可达，迁移后新请求走新码。
    const pulledCode = normalizeTeamCode(r.code ?? '');
    const reducedPull = reduceTeamEvents(merged.events);
    const eventCode = reducedPull.roomCode;
    const currentCode = isValidTeamCode(pulledCode)
      ? pulledCode : eventCode;
    const teamBefore = useAppStore.getState().team;
    const migratedCode = teamBefore && currentCode
      && currentCode !== teamBefore.code ? currentCode : '';
    if (migratedCode && teamBefore) {
      const newKey = `${teamBefore.role}|${teamBefore.captainUrl ?? ''}|${migratedCode}`;
      roomKeyRef.current = newKey;
      rosterRoomRef.current = newKey;
      // 交接 extra 注册表随码迁移，不丢改派进度片段
      try {
        const extrasRaw = localStorage.getItem(
          `memchain-team-handover-extras:${teamBefore.code}`);
        if (extrasRaw && !localStorage.getItem(
          `memchain-team-handover-extras:${migratedCode}`)) {
          localStorage.setItem(
            `memchain-team-handover-extras:${migratedCode}`, extrasRaw);
        }
      } catch { /* 注册表本次会话仍在 ref 里 */ }
      if (handoverExtrasRef.current.code === teamBefore.code) {
        handoverExtrasRef.current = {
          code: migratedCode, extras: handoverExtrasRef.current.extras,
        };
      }
    }
    eventsRef.current = merged.events;
    const bannedNow = r.banned;
    if (bannedNow) setBannedIds((prev) => (
      JSON.stringify(prev) === JSON.stringify(bannedNow)
        ? prev : bannedNow));
    cursorRef.current = Math.max(merged.cursor, reset ? 0 : cursorRef.current);
    if (r.truncated) cursorRef.current = merged.cursor;
    // 无新事件（长轮询超时回空/心跳剪枝后内容等价）不写
    // 状态：旧版每轮 setEvents+setTeam(updatedAt) 整页重
    // 渲染，投屏四窗跟着闪、主对话被牵连。added=0 且非
    // reset/truncated 时 merged 与现事件集等价（已剪枝）。
    if (merged.added > 0 || reset || r.truncated) {
      setEvents(merged.events);
    }
    const team = useAppStore.getState().team;
    if (team) {
      const codeNow = migratedCode || team.code;
      rosterRoomRef.current =
        `${team.role}|${team.captainUrl ?? ''}|${codeNow}`;
      goneStreakRef.current = 0;
      if (migratedCode || team.seq !== r.seq
        || JSON.stringify(team.members) !== JSON.stringify(r.members)) {
        useAppStore.getState().setTeam({
          ...team, code: codeNow,
          members: r.members, seq: r.seq, updatedAt: Date.now(),
        });
      }
      if (migratedCode) {
        useAppStore.getState().showNotice(
          `队长已把房间码改成 ${migratedCode}，你已自动迁移、不用重新加入`
          + '（旧码 10 分钟内仍可达）');
      }
    }
    // 本地回显对账：已回流的待确认聊天移除
    const confirmed = new Set(
      reducedPull.chat
        .map((m) => `${m.from}\0${m.id}`));
    setPendingChat((prev) => {
      const next = prev.filter(
        (m) => !confirmed.has(`${m.from}\0${m.id}`));
      return next.length === prev.length ? prev : next;
    });
    return true;
  };

  /** 被踢/房间撤销确认后退出房间态（最小版，0.4.12） */
  const exitRoomState = (reason: 'team_banned' | 'team_room_gone' | 'team_token_invalid' | 'team_left') => {
    const msg = reason === 'team_banned'
      ? '你已被队长移出这个团队，已退出房间。想回来凭房间码手动重新加入即可（不用等队长解除移出）'
      : reason === 'team_left'
        ? '你已退出这个团队，已退出房间。想回来在加入页手动重新加入'
        : reason === 'team_token_invalid'
        ? '成员令牌不对，已退出房间。队长换 IP 时本会自动轮换令牌；还进不去就在加入页点「换一个成员标识」再加入，或让队长把你移出后重新邀请'
        : '房间已不存在（队长已退出或重建房间），已退出房间';
    useAppStore.getState().setTeam(null);
    setEvents([]);
    eventsRef.current = [];
    cursorRef.current = 0;
    roomKeyRef.current = '';
    rosterRoomRef.current = '';
    boundTaskIdsRef.current.clear();
    goneStreakRef.current = 0;
    setBannedIds([]);
    autoSnapSigRef.current = '';
    autoSnapCheapRef.current = '';
    setPendingChat([]);
    setSyncLive(false);
    try {
      localStorage.removeItem(TEAM_SIDEBAR_KEY);
      localStorage.removeItem('memchain-team-dissolved');
    } catch { /* 忽略 */ }
    window.dispatchEvent(new CustomEvent(TEAM_SIDEBAR_EVENT, { detail: null }));
    setError(msg);
    useAppStore.getState().showNotice(msg);
  };

  // 实时同步循环：长轮询挂起等新事件（队长机 push 即唤醒），
  // 失败指数退避重试；房间切换（建房/加入/转让迁移）重置游标全量拉。
  useEffect(() => {
    if (!roomKey || offline) { setSyncLive(false); return; }
    let stopped = false;
    let backoff = 1000;
    if (roomKeyRef.current !== roomKey) {
      roomKeyRef.current = roomKey;
      cursorRef.current = 0;
      eventsRef.current = [];
      setEvents([]);
      profileSigRef.current = '';
      // 换房清旧房状态（0.4.12）：自动快照签名不清会
      // 误判内容未变不发新房镜像，待确认聊天会串房
      autoSnapSigRef.current = '';
      autoSnapCheapRef.current = '';
      setPendingChat([]);
      setBannedIds([]);
      boundTaskIdsRef.current.clear();
      goneStreakRef.current = 0;
    }
    const loop = async () => {
      while (!stopped) {
        if (leavingRef.current) return;
        const team = useAppStore.getState().team;
        if (!team) return;
        try {
          const since = cursorRef.current;
          const r = team.role === 'captain'
            ? await api.teamPull(team.code, since, 20_000)
            : await api.teamMirror({
              captainUrl: team.captainUrl ?? '', code: team.code,
              since, memberId: team.memberId ?? 'member', wait: 20_000,
            });
          if (stopped || leavingRef.current) return;
          // 期间已切换房间：旧响应不盖新房间
          if (roomKeyRef.current !== roomKey) return;
          if (!applyPull(r, since === 0, roomKey)) return;
          setSyncLive(true);
          setSyncFailStreak(0);
          setSyncOkAt(Date.now());
          if (r.captainVersion) setCaptainVersion(r.captainVersion);
          backoff = 1000;
        } catch (e) {
          if (stopped || leavingRef.current) return;
          setSyncLive(false);
          setSyncFailStreak((n) => Math.min(n + 1, 99));
          // 被踢/房间不存在：连续两次命中提示并退出
          // 房间态，不再无限重连（0.4.12）
          const gone = api.teamGoneReason(e);
          if (gone) {
            goneStreakRef.current += 1;
            if (goneStreakRef.current >= 2) {
              exitRoomState(gone);
              return;
            }
          } else {
            goneStreakRef.current = 0;
          }
          await new Promise((res) => setTimeout(res, backoff));
          backoff = Math.min(15_000, backoff * 2);
        }
      }
    };
    void loop();
    return () => { stopped = true; };
    // roomKey 变化才重启循环（syncEpoch 为 leave 失败
    // 后的手动重启）；applyPull 只用 ref 与 getState
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomKey, offline, syncEpoch]);

  // 资料发布：昵称/当前模型/多智能体模型变化防抖合并，
  // 内容不变不发（签名比对），队友在成员资料里看到各自模型。
  /** 本机可用模型 slot 列表（profile 上报供队长选模型，
   * 封顶 60 防 profile payload 超 16KB 被拒）。 */
  const localAvailableModels = (): string[] => {
    const st = useAppStore.getState();
    // 当前/多智能体模型排最前：提供商模型表为空或超 60 个时，
    // 旧口径只按表顺序截断，队长读不到他正在用的模型；
    // 借来的中转/超级槽位不是本机模型，不上报。
    return [...new Set([
      st.modelId ?? '', ...st.multi.slots,
      ...st.models.map((m) => m.id),
    ].filter((m) => m && !m.startsWith(api.TEAM_RELAY_SLOT_PREFIX)
      && !m.startsWith(api.TEAM_SUPER_SLOT_PREFIX)))].slice(0, 60);
  };
  const profileDebounce = useRef(debounceLatest(() => {
    if (leavingRef.current) return;
    const st = useAppStore.getState();
    if (!st.team) return;
    const profile = {
      name: st.team.name
        || (st.team.role === 'captain' ? '队长' : st.team.memberId || ''),
      model: st.modelId ?? '',
      multiModels: [...st.multi.slots],
      availableModels: localAvailableModels(),
      lanUrl: lan.status === 'ok'
        ? (lan.info.addresses[0]?.url ?? '') : '',
      peerId: discoverSelf?.id || '',
      usage: localUsage(), version: myVersion(),
    };
    const sig = profileSignature(profile);
    if (sig === profileSigRef.current) return;
    profileSigRef.current = sig;
    void pushEvent('profile', profile).then(() => {
      profileRetryRef.current = 0;
    }).catch(() => {
      // 失败退避重试（队长机短暂离线时资料不能永远不发：
      // 模型不变就没有下一次变化触发）。最多重试 12 次
      // 约一分钟，之后等下一次资料变化/重连再发。
      profileSigRef.current = '';
      if (profileRetryRef.current < 12) {
        profileRetryRef.current += 1;
        setTimeout(() => profileDebounce.current.call(), 5_000);
      }
    });
  }, 800));
  useEffect(() => {
    if (roomKey && syncLive) profileDebounce.current.call();
  }, [roomKey, syncLive, s.modelId, s.multi, s.team?.name, s.models,
    s.busyCount]);
  // 本页时钟 5 秒一跳：大厅（没进房）时邀请过期倒计时、
  // 好友/附近在线点也要实时变灰，不能只靠进房后的心跳
  // 10 秒刷新（大厅 nowTick 冻结会一直显示「在线」）。
  useEffect(() => {
    // 0.4.68：团队页常驻挂载，隐藏时也每 5 秒整页重渲染
    // 纯浪费主线程；不在团队页/窗口隐藏时不跳时钟，回页
    // 下一跳即刷新在线点。
    const iv = setInterval(() => {
      if (document.hidden) return;
      if (useAppStore.getState().panel !== 'team') return;
      setNowTick(Date.now());
    }, 5_000);
    return () => clearInterval(iv);
  }, []);
  // 在线心跳：每 10 秒发资料（队友据此判在线/离线），
  // 同时刷新本页时钟让在线点实时变灰。
  useEffect(() => {
    if (!roomKey || offline) return;
    const iv = setInterval(() => {
      // 时钟只在团队页可见/有接管待回执时跳：旧版无条件
      // 每 10 秒整页重渲染，人在主对话也被牵连卡顿
      if (useAppStore.getState().panel === 'team'
        || pendingTakeoverRef.current) setNowTick(Date.now());
      if (leavingRef.current) return;
      const st = useAppStore.getState();
      if (!st.team) return;
      const sentAt = Date.now();
      void pushEvent('profile', {
        name: st.team.name
          || (st.team.role === 'captain' ? '队长' : st.team.memberId || ''),
        model: st.modelId ?? '', multiModels: [...st.multi.slots],
        availableModels: localAvailableModels(),
        lanUrl: lan.status === 'ok'
          ? (lan.info.addresses[0]?.url ?? '') : '',
        peerId: discoverSelf?.id || '',
        usage: localUsage(), version: myVersion(),
      }).then((seq) => {
        if (typeof seq !== 'number' || seq <= 0) return;
        const ackAt = Date.now();
        // 事件可能已先于 push 响应经长轮询回流：先在本机
        // 事件集里配对，找不到再记探针等下一轮 pull
        const ev = eventsRef.current.find((e) => e.seq === seq);
        if (ev && typeof ev.at === 'number') {
          const offset = clockOffsetFromHeartbeat(ev.at, sentAt, ackAt);
          if (offset !== null
            && Math.abs(offset - clockOffsetRef.current) > 1_000) {
            clockOffsetRef.current = offset;
            setClockOffsetMs(offset);
          }
        } else {
          heartbeatProbeRef.current = { seq, sentAt, ackAt };
        }
      }).catch(() => { /* 离线时下个心跳再发 */ });
    }, HEARTBEAT_MS);
    return () => clearInterval(iv);
    // pushEvent 只用 getState，roomKey 变化重启即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomKey, offline]);
  // 自动快照（第3轮压延迟）：对话一变就排一次发布
  // （store 订阅触发、1.2 秒合并窗），两次发布至少隔
  // 4 秒（队员快照限流 20/分=3 秒一发，4 秒留余量；
  // 旧版 5 秒 tick+10 秒门控镜像延迟上限约 15 秒，
  // 现上限约 5.2 秒）。内容签名不变不发（publish 廉价
  // 签名先行），2 秒兜底 tick 防订阅漏触发，解散/离线
  // 不发，失败下轮重试；手动发布按钮保留作立即刷新。
  // 增量 delta 快照未做：旧版归约会把 delta 当全量丢
  // 对话，跨版本不安全，先用提频+长轮询即时唤醒。
  useEffect(() => {
    if (!roomKey || offline || !syncLive || collab.dissolved) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = () => {
      if (stopped || leavingRef.current || autoSnapBusyRef.current) return;
      const wait = 4_000 - (Date.now() - autoSnapAtRef.current);
      if (wait > 0) {
        if (!timer) {
          timer = setTimeout(() => { timer = null; tick(); }, wait);
        }
        return;
      }
      const team = useAppStore.getState().team;
      if (!team) return;
      autoSnapBusyRef.current = true;
      const kind = team.role === 'captain' ? 'snapshot' : 'member-snapshot';
      void publish(team.code, kind, true)
        .catch(() => { /* 下轮自动重试 */ })
        .finally(() => { autoSnapBusyRef.current = false; });
    };
    const schedule = () => {
      if (timer) return;
      timer = setTimeout(() => { timer = null; tick(); }, 1_200);
    };
    let lastSessions = useAppStore.getState().sessions;
    const unsub = useAppStore.subscribe((st) => {
      if (st.sessions !== lastSessions) {
        lastSessions = st.sessions;
        schedule();
      }
    });
    const first = setTimeout(tick, 1_500);
    const iv = setInterval(tick, 2_000);
    return () => {
      stopped = true; unsub();
      clearTimeout(first); clearInterval(iv);
      if (timer) clearTimeout(timer);
    };
    // publish 只用 getState/ref，房间/同步状态变化重启即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roomKey, offline, syncLive, collab.dissolved]);
  // 局域网搜索轮询（第3轮 5s→3s）：信标 3 秒+发现请求
  // 触发对方立即广播，队友上线约 3 秒内可见；页面隐藏
  // 时跳过；
  // 团队页不在前台也继续搜，好友上线状态与直邀不依赖开着
  // 团队页。旧核心不支持时 loadDiscover 内部停轮询。
  useEffect(() => {
    if (offline) return;
    void loadDiscover();
    const iv = setInterval(() => {
      if (document.hidden) return;
      void loadDiscover();
    }, 3_000);
    const onFocus = () => { void loadDiscover(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => {
      clearInterval(iv);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
    };
    // loadDiscover 只用 ref/setState，offline 变化重启即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offline]);
  // 好友自动化：发现名单里对上的好友，地址/昵称自动跟随
  // （好友换 IP/改名后不用手动删了重加，邀请直达新地址）
  useEffect(() => {
    if (!peers.length || !friends.length) return;
    let changed = false;
    const next = friends.map((f) => {
      // 只认 memberId 身份对账：地址对上只证明那个 IP 上
      // 有个忆链，DHCP 把地址分给别人时按地址绑定会把
      // 好友身份劫持给陌生人、邀请直达陌生人。手动按
      // 地址加的好友保持未绑定，在线点仍按地址匹配显示，
      // 用户在附近列表点添加时才显式绑身份。
      if (!f.memberId) return f;
      // 过期 peer 不跟随改地址：冒充信标/旧名单不能把好友
      // 地址劫持到陌生机器（直邀前另有身份确认）
      const peer = peers.find((x) => x.id && f.memberId === x.id
        && isPeerFresh({ id: x.id, url: '', lastSeen: x.lastSeen }));
      if (!peer) return f;
      const refreshed = {
        ...f,
        address: peerUrl(peer) || f.address,
      };
      if (JSON.stringify(refreshed) !== JSON.stringify(f)) changed = true;
      return refreshed;
    });
    if (changed) { setFriends(next); saveFriends(next); }
    // peerUrl 只读 peer 字段；friends/peers 变化才对账
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peers, friends]);
  // 直邀收件轮询：5 秒一轮（团队页不在前台也收），新邀请
  // 弹一次通知引导到团队页接受；旧核心无接口静默停轮询，
  // 复制邀请的旧路不受影响。
  useEffect(() => {
    if (offline) return;
    let stopped = false;
    let unsupported = false;
    const tick = async () => {
      if (stopped || unsupported || document.hidden) return;
      try {
        const list = await api.teamInvites();
        if (stopped) return;
        // 签名不变不写状态：旧版每 5 秒无条件 setInvites
        // 新数组，隐藏页也整页重渲染牵连主对话
        setInvites((prev) => (
          JSON.stringify(prev) === JSON.stringify(list) ? prev : list));
        for (const inv of list) seenInviteIdsRef.current.add(inv.id);
        // 新邀请走居中大弹窗（alertsBlock），不再顶部小字提示
        // 已过期/已处理的 id 不再占已见集合，重发同房间能再提醒
        const live = new Set(list.map((i) => i.id));
        seenInviteIdsRef.current = new Set(
          [...seenInviteIdsRef.current].filter((id) => live.has(id)));
      } catch (e) {
        if (api.isTeamDiscoverUnsupported(e)) unsupported = true;
      }
    };
    void tick();
    const iv = setInterval(() => void tick(), 5_000);
    return () => { stopped = true; clearInterval(iv); };
  }, [offline]);
  // 好友状态轮询（0.4.70）：申请/私信未读 5 秒一轮，不在
  // 团队页也收；新申请/新私信顶部彩色小弹窗（首轮只记
  // 基线不刷屏）；sidecar 好友合并进本地好友名单（邀请/
  // 在线判定共用一份），签名不变不写状态防整页重渲染。
  useEffect(() => {
    if (offline) return;
    let stopped = false;
    let unsupported = false;
    const tick = async () => {
      if (stopped || unsupported || document.hidden) return;
      try {
        const st = await api.teamFriendsState();
        if (stopped) return;
        const sig = JSON.stringify(st);
        if (sig !== friendStateSigRef.current) {
          friendStateSigRef.current = sig;
          setFriendState(st);
        }
        // 合并 sidecar 好友到本地名单
        if (st.friends.length) {
          setFriends((prev) => {
            let changed = false;
            const next = [...prev];
            for (const sf of st.friends) {
              const hit = next.find((f) => f.memberId === sf.peerId);
              if (!hit) {
                next.push({
                  id: uid('friend'), name: sf.name,
                  address: sf.address, memberId: sf.peerId,
                });
                changed = true;
              } else if (sf.address && hit.address !== sf.address) {
                next[next.indexOf(hit)] = { ...hit, address: sf.address };
                changed = true;
              }
            }
            if (changed) saveFriends(sanitizeFriends(next));
            return changed ? sanitizeFriends(next) : prev;
          });
        }
        // 新申请弹窗（确认类 sticky，点开好友面板处理）
        const reqIds = new Set(st.requestsIn.map((r) => r.id));
        if (seenFriendReqRef.current === null) {
          seenFriendReqRef.current = reqIds;
        } else {
          for (const r of st.requestsIn) {
            if (!seenFriendReqRef.current.has(r.id)) {
              pushTeamToast('friend', `${r.fromName} 想加你为好友`,
                '同意后可以局域网私信、直接邀请进房。',
                {
                  sticky: true, actionLabel: '查看申请',
                  onAction: () => {
                    useAppStore.getState().setPanel('team');
                    setFriendTab('requests');
                    setFriendPanelOpen(true);
                  },
                });
            }
          }
          seenFriendReqRef.current = reqIds;
        }
        // 新私信未读弹窗（正在看该私信不弹）
        if (seenUnreadRef.current === null) {
          seenUnreadRef.current = st.unread;
        } else {
          for (const [pid, n] of Object.entries(st.unread)) {
            if (n > (seenUnreadRef.current[pid] ?? 0)) {
              const f = st.friends.find((x) => x.peerId === pid);
              pushTeamToast('friend', `${f?.name ?? '好友'} 发来私信`,
                st.lastDm[pid]?.text ?? '',
                {
                  actionLabel: '查看私信',
                  onAction: () => {
                    useAppStore.getState().setPanel('team');
                    setDmPeerId(pid);
                    setFriendTab('dm');
                    setFriendPanelOpen(true);
                  },
                });
            }
          }
          seenUnreadRef.current = st.unread;
        }
      } catch (e) {
        // 旧 sidecar 无好友接口：停轮询，界面点好友时明说
        if (e instanceof api.ApiError && e.status === 404) {
          unsupported = true;
        }
      }
    };
    void tick();
    const iv = setInterval(() => void tick(), 5_000);
    return () => { stopped = true; clearInterval(iv); };
    // pushTeamToast 只用 setState/ref
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offline]);
  // 队长分配模型轮询（0.4.71）：新分配顶部青色 sticky
  // 弹窗确认（接受/拒绝）；已接受的模型注入输入框模型
  // 列表并可直接选；被撤销时从列表摘除、正在用则明示
  // 失效并切回自己的第一个模型（没有自己的则未选）。
  useEffect(() => {
    if (offline) return;
    let stopped = false;
    let unsupported = false;
    const tick = async () => {
      if (stopped || unsupported || document.hidden) return;
      try {
        const st = await api.teamModelRelayState();
        if (stopped) return;
        const sig = JSON.stringify(st);
        if (sig !== relaySigRef.current) {
          relaySigRef.current = sig;
          setRelayState(st);
        }
        // 已接受注入模型列表 / 已撤销摘除
        const store = useAppStore.getState();
        const accepted = st.incoming.find(
          (g) => g.status === 'accepted' && g.kind !== 'super');
        // 超级智能体：已同意的队员模型逐个注入模型列表
        const supers = st.incoming.filter(
          (g) => g.status === 'accepted' && g.kind === 'super');
        const superModels = supers.map((g) => ({
          id: `${api.TEAM_SUPER_SLOT_PREFIX}${g.id}`,
          name: `${g.memberName || g.captainName} · ${g.model}`,
          provider: '超级智能体', providerId: 'team-super',
          model: g.model, sessionId: g.sessionId,
        }));
        const curSuper = store.models.filter(
          (m) => m.providerId === 'team-super');
        // 全字段比对：同 id 换队友名/模型/作用对话也要同步，
        // 只比 id 会让标签与 sessionId 停在旧值
        if (JSON.stringify(curSuper) !== JSON.stringify(superModels)) {
          useAppStore.setState({
            models: [...store.models.filter(
              (m) => m.providerId !== 'team-super'), ...superModels],
          });
        }
        const relaySlot = accepted
          ? `${api.TEAM_RELAY_SLOT_PREFIX}${accepted.model}` : '';
        const hasRelay = store.models.some(
          (m) => m.id.startsWith(api.TEAM_RELAY_SLOT_PREFIX));
        if (accepted && !store.models.some((m) => m.id === relaySlot)) {
          useAppStore.setState({
            models: [...store.models.filter(
              (m) => !m.id.startsWith(api.TEAM_RELAY_SLOT_PREFIX)), {
              id: relaySlot, name: accepted.model,
              provider: '队长分配', providerId: 'team-relay',
              model: accepted.model,
            }],
          });
        } else if (!accepted && hasRelay) {
          const own = store.models.filter(
            (m) => !m.id.startsWith(api.TEAM_RELAY_SLOT_PREFIX));
          const wasUsing = (store.modelId ?? '')
            .startsWith(api.TEAM_RELAY_SLOT_PREFIX);
          useAppStore.setState({ models: own });
          if (wasUsing) {
            store.setModel(own[0]?.id ?? null);
            pushTeamToast('warn', '队长分配的模型已失效',
              own.length
                ? `已切回你自己的模型「${own[0].id}」`
                : '你还没有自己的模型，到设置 → 模型添加，或让队长重新分配');
          }
        }
      } catch (e) {
        if (e instanceof api.ApiError && e.status === 404) {
          unsupported = true;
        }
      }
    };
    void tick();
    const iv = setInterval(() => void tick(), 5_000);
    return () => { stopped = true; clearInterval(iv); };
    // pushTeamToast/decideRelayOffer 只用 setState/ref
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offline]);
  // Sidebar 右键「分配给队员」成功后广播绑定：任务 -> 本机对话，
  // 左栏头像与解散变灰据此对上（Sidebar 已先落 localStorage，
  // 这里同步进本组件 state，免得下一次发布把绑定冲掉）。
  useEffect(() => {
    const onAssign = (e: Event) => {
      const d = (e as CustomEvent<{
        taskId?: string; sessionId?: string;
        publishSessionIds?: string[];
        onPublishDone?: (err?: string) => void;
        cascadeTaskId?: string; cascadeTo?: string;
        cascadePush?: { taskId: string; to: string;
          mode: 'reassign' | 'takeover' };
        onCascadeDone?: (err?: string, n?: number,
          warnings?: string[]) => void;
      }>).detail;
      if (d?.taskId && d?.sessionId) bindTaskSession(d.taskId, d.sessionId);
      // Sidebar 父事件已 push：推连带子任务事件（发布
      // 阶段已 prepare 清单+交接快照，0.4.19）
      if (d?.cascadePush && d.onCascadeDone) {
        const { taskId, to, mode } = d.cascadePush;
        void (async () => {
          const prepared = cascadePreparedRef.current.get(taskId);
          cascadePreparedRef.current.delete(taskId);
          const subs = prepared?.subs ?? await (async () => {
            const st = reduceTeamEvents(eventsRef.current);
            const parent = st.tasks.find((t) => t.id === taskId);
            return parent
              ? (await prepareCascade(parent, to)).subs : [];
          })();
          const n = await pushCascade(subs, to, mode);
          d.onCascadeDone?.(undefined, n, prepared?.warnings ?? []);
        })().catch((err) => d.onCascadeDone?.(errText(err)));
        return;
      }
      // Sidebar 右键分配前强制发布含该对话的快照：发布
      // 成功才回调放行分配事件，队员拿到的是内容不是
      // 只有标题；失败回调错误、Sidebar 中止分配。
      if (d?.publishSessionIds?.length && d.onPublishDone) {
        const team = useAppStore.getState().team;
        if (!team || team.role !== 'captain') {
          d.onPublishDone('只有队长能分配，确认已创建房间');
          return;
        }
        // 右键改派同样带上一位进度片段（同 publishTaskSnapshot）
        const st = reduceTeamEvents(eventsRef.current);
        if (st.tasks.some((t) => t.status === 'done'
          && d.publishSessionIds!.includes(t.childSessionId))) {
          d.onPublishDone('任务已完成，不能改派');
          return;
        }
        const extras = st.tasks
          .filter((t) => d.publishSessionIds!.includes(t.childSessionId))
          .map((t) => handoverSession(t, st.memberSnapshots,
            useAppStore.getState().sessions
              .find((x) => x.id === t.childSessionId) ?? null))
          .filter((x): x is TeamSnapshotSession => !!x);
        void (async () => {
          await publish(team.code, 'snapshot', false,
            d.publishSessionIds, extras);
          // 右键改派/接管连带子任务：先发布子任务交接
          // 快照并暂存清单，父事件后 Sidebar 触发推
          if (d.cascadeTaskId && d.cascadeTo) {
            const parent = st.tasks.find(
              (t) => t.id === d.cascadeTaskId);
            if (parent) {
              cascadePreparedRef.current.set(d.cascadeTaskId,
                await prepareCascade(parent, d.cascadeTo));
            }
          }
          d.onPublishDone?.();
        })().catch((err) => d.onPublishDone?.(errText(err)));
      }
    };
    window.addEventListener(TEAM_ASSIGN_EVENT, onAssign);
    return () => window.removeEventListener(TEAM_ASSIGN_EVENT, onAssign);
    // bindTaskSession 只用 setState 函数式更新
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 解散状态同步到左栏：团队任务对话变灰，重开恢复。
  // 不在房间时清左栏快照：否则退出后旧绑定还会以「未指派」
  // 头像挂在对话旁（常驻挂载后每次启动都会重写一遍）。
  useEffect(() => {
    if (!s.team) {
      s.setTeamRoomState(false, []);
      try {
        localStorage.removeItem(TEAM_SIDEBAR_KEY);
        localStorage.removeItem('memchain-team-dissolved');
      } catch { /* 忽略 */ }
      window.dispatchEvent(
        new CustomEvent(TEAM_SIDEBAR_EVENT, { detail: null }));
      return;
    }
    s.setTeamRoomState(collab.dissolved, Object.values(effectiveTaskSessions));
    try { localStorage.setItem('memchain-team-dissolved', JSON.stringify({ dissolved: collab.dissolved, ids: Object.values(effectiveTaskSessions) })); } catch { /* 忽略 */ }
    // 左栏在场快照：队员头像/在线点 + 任务对话指派人，Sidebar 只读渲染。
    // 事件还没拉全时（任务/资料未到）沿用上次快照的同项，避免头像闪没。
    const team = s.team;
    let prev: TeamSidebarState | null = null;
    try {
      prev = JSON.parse(localStorage.getItem(TEAM_SIDEBAR_KEY) || 'null');
    } catch { prev = null; }
    if (prev && prev.code !== team.code) prev = null;
    const memberIds = team ? [CAPTAIN_ID, ...rosterMembers] : [];
    const snapshot: TeamSidebarState = {
      role: team?.role ?? null, code: team?.code ?? '',
      myId,
      dissolved: collab.dissolved,
      members: memberIds.map((id) => ({
        id,
        name: remarks[id] || collab.profiles[id]?.name
          || prev?.members.find((m) => m.id === id)?.name
          || nameOf(id),
        // lastSeen 换算到本机时钟（at 是队长机时钟）：左栏
        // 按本机 now 判在线，不换算时钟差会全员误判
        lastSeen: id === myId
          ? Date.now()
          : Math.max(0, (collab.profiles[id]?.at ?? 0) - clockOffsetMs),
      })),
      taskSessions: Object.fromEntries(
        Object.entries(effectiveTaskSessions).map(([taskId, sessionId]) => {
          const task = collab.tasks.find((x) => x.id === taskId);
          const old = prev?.taskSessions[sessionId];
          if (!task && old?.taskId === taskId) return [sessionId, old];
          const assigneeId = task?.assignee ?? '';
          return [sessionId, {
            taskId,
            assigneeId,
            assigneeName: assigneeId
              ? nameOf(assigneeId) : '未指派',
            assigneeLastSeen: assigneeId === myId
              ? Date.now()
              : Math.max(0,
                (collab.profiles[assigneeId]?.at ?? 0) - clockOffsetMs),
            status: task?.status ?? '',
          }];
        })),
      updatedAt: Date.now(),
    };
    try {
      localStorage.setItem(TEAM_SIDEBAR_KEY, JSON.stringify(snapshot));
    } catch { /* 存不下时本次广播仍让左栏更新 */ }
    window.dispatchEvent(new CustomEvent(TEAM_SIDEBAR_EVENT, { detail: snapshot }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collab, effectiveTaskSessions, s.team, nowTick, remarks]);

  // 历史队员记录：进房名单/资料出现即记（本机
  // memchain-team-history），队长添加抽屉里可再邀请。
  // 队长以 'captain' 出现无真实 memberId，不记；本人不记。
  useEffect(() => {
    if (!s.team) return;
    const seen = new Map<string, string>();
    for (const id of rosterMembers) {
      if (id && id !== CAPTAIN_ID && id !== myId) {
        seen.set(id, collab.profiles[id]?.name || '');
      }
    }
    for (const [id, prof] of Object.entries(collab.profiles)) {
      if (id !== CAPTAIN_ID && id !== myId && prof.name) {
        seen.set(id, prof.name);
      }
    }
    if (!seen.size) return;
    setHistory((prev) => {
      const now = Date.now();
      let changed = false;
      const byId = new Map(prev.map((h) => [h.memberId, h]));
      for (const [memberId, name] of seen) {
        const old = byId.get(memberId);
        const nextName = name || old?.name || memberId;
        if (!old || old.name !== nextName || now - old.at > 60_000) {
          byId.set(memberId, { memberId, name: nextName, at: now });
          changed = true;
        }
      }
      if (!changed) return prev;
      const next = [...byId.values()]
        .sort((a, b) => b.at - a.at).slice(0, 50);
      try { localStorage.setItem(HISTORY_KEY, JSON.stringify(next)); }
      catch { /* 本次会话抽屉仍可用 */ }
      return next;
    });
    // rosterMembers 每渲染新数组，靠 profiles/team 变化触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collab.profiles, collab.members, s.team?.code, myId]);

  // Skill 作用域作用到我：队长定的 scope 对我任务绑定的
  // 对话真生效（store setScope，父级上限内）。新绑定的
  // 任务对话补应用；同签名只提示一次。setScope 自带
  // 提示，汇总提示最后发不被覆盖。
  useEffect(() => {
    if (!s.team || !myId || myId === CAPTAIN_ID) return;
    const scope = collab.skillScopes[myId];
    if (!scope) return;
    const sig = `${scope.seq}|${scope.skills.join(',')}|${scope.mcp.join(',')}`;
    // 0.4.69：队长分配 Skill 需我确认才生效，顶部小弹窗
    // 接受/拒绝；拒绝同签名不再弹也不应用
    const decision = skillDecision(sig);
    if (decision === 'rejected') return;
    if (decision !== 'accepted') {
      setSkillConfirm((prev) => (prev?.sig === sig ? prev
        : { sig, skills: scope.skills, mcp: scope.mcp }));
      return;
    }
    const mine = collab.tasks.filter((x) => x.assignee === myId);
    const pending = mine
      .map((task) => effectiveTaskSessions[task.id])
      .filter((sessionId): sessionId is string => !!sessionId)
      .filter((sessionId) => {
        const key = `${sessionId}|${sig}`;
        if (appliedScopeRef.current.has(key)) return false;
        appliedScopeRef.current.add(key);
        return true;
      });
    if (pending.length) {
      // 预检：队长选的 Skill 本机可能没有。先 detectSkills
      // 核对，缺的明说并跳过（不整轮报错），有的正常启用；
      // 预检本身失败则全量应用，core 发送时再降级跳过。
      void (async () => {
        let usable = scope.skills;
        let missing: string[] = [];
        if (scope.skills.length) {
          try {
            const r = await api.detectSkills();
            const have = new Set(r.skills.map((sk) => sk.name));
            usable = scope.skills.filter((n) => have.has(n));
            missing = scope.skills.filter((n) => !have.has(n));
          } catch { /* 预检失败不挡应用，core 降级兜底 */ }
        }
        for (const sessionId of pending) {
          // 队长 Skill 与我自己的 Skill 并存（并集），
          // 不覆盖我右键对话自己定的作用域
          const own = useAppStore.getState().scopes[sessionId]?.skills ?? [];
          s.setScope(sessionId, 'skills',
            [...new Set([...usable, ...own])]);
          if (scope.mcp.length) s.setScope(sessionId, 'mcp', scope.mcp);
        }
        if (promptedScopeRef.current !== sig) {
          promptedScopeRef.current = sig;
          pushTeamToast('skill', '队长 Skill 已生效',
            `队长分配的 Skill（${usable.join('、') || '未启用'}）`
            + `已作用到你的 ${pending.length} 个任务对话，你自己的 Skill 照常可用`
            + (missing.length
              ? `；本机缺 Skill「${missing.join('、')}」已跳过未启用，`
                + '到插件 → Skill 导入同名 Skill 后让队长重发作用域即可'
              : '（子对话父级范围更小时以父级上限为准）'));
        }
      })();
      return;
    }
    if (!mine.length && promptedScopeRef.current !== sig) {
      promptedScopeRef.current = sig;
      pushTeamToast('skill', '队长 Skill 已接受',
        `队长分配的 Skill（${scope.skills.join('、') || '未启用'}）`
        + '已确认，分派到你的任务对话后自动生效，你自己的 Skill 照常可用');
    }
    // s 每次渲染新对象，靠 scope/任务/绑定变化触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collab.skillScopes, collab.tasks, effectiveTaskSessions, myId, skillDecisionTick]);

  // 队长为我选模型（model-assign）：本地有该模型才真切换
  // （全局 modelId + 多智能体主槽位，任务对话同走全局模型），
  // 没有明说未切换、添加该模型后自动生效。同 seq 只应用
  // 一次（落 localStorage），之后我手动换模型不被反复覆盖。
  const promptedModelAssignRef = useRef('');
  useEffect(() => {
    if (!s.team || !myId || myId === CAPTAIN_ID) return;
    const assign = collab.modelAssigns[myId];
    if (!assign) return;
    const appliedKey = `${s.team.code}|${assign.seq}|${assign.model}`;
    let applied = '';
    try {
      applied = localStorage.getItem(
        'memchain-team-model-assign-applied') || '';
    } catch { applied = ''; }
    if (applied === appliedKey) return;
    if (!assign.model) {
      try {
        localStorage.setItem(
          'memchain-team-model-assign-applied', appliedKey);
      } catch { /* 本次会话靠 prompted 去重 */ }
      if (promptedModelAssignRef.current !== appliedKey) {
        promptedModelAssignRef.current = appliedKey;
        s.showNotice('队长已撤销为你指定的模型，你可自己选模型');
      }
      return;
    }
    const local = s.models.some((m) => m.id === assign.model);
    if (!local) {
      const promptKey = `${appliedKey}|missing`;
      if (promptedModelAssignRef.current !== promptKey) {
        promptedModelAssignRef.current = promptKey;
        s.showNotice(
          `队长为你选了模型「${assign.model}」，但你本机没有`
          + '这个模型（还没添加该提供商/模型），未切换；'
          + '在设置里添加后会自动生效');
      }
      return;
    }
    s.setModel(assign.model);
    if (s.multi.enabled && s.multi.slots[0] !== assign.model) {
      s.setMulti({
        ...s.multi,
        slots: [assign.model, s.multi.slots[1], s.multi.slots[2]],
      });
    }
    try {
      localStorage.setItem(
        'memchain-team-model-assign-applied', appliedKey);
    } catch { /* 下次启动再应用一次同模型无害 */ }
    promptedModelAssignRef.current = appliedKey;
    pushTeamToast('model', '队长已为你选模型',
      `模型「${assign.model}」已切换`
      + '（任务对话与全局模型生效）');
    // s 每次渲染新对象，靠指定/模型列表变化触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collab.modelAssigns, s.models, myId, s.team?.code]);

  // 队长接管我的任务通知：takeover 事件带 fromMemberId，
  // 我上线/打开团队页时逐条提示（落 localStorage 记已提示
  // seq 不重复弹；只提示近 24 小时的，旧账不刷屏）。
  useEffect(() => {
    if (!s.team || !myId || myId === CAPTAIN_ID) return;
    const key = `memchain-team-takeover-notified:${s.team.code}`;
    let seen = 0;
    try { seen = Number(localStorage.getItem(key) || 0) || 0; }
    catch { seen = 0; }
    const mine = events.filter((e) => e.type === 'takeover'
      && e.seq > seen
      && (e.payload as { fromMemberId?: string } | null)
        ?.fromMemberId === myId);
    if (!mine.length) return;
    const fresh = mine.filter((e) => !e.at
      || Date.now() - e.at < 24 * 3600_000).slice(-5);
    for (const e of fresh) {
      const title = (e.payload as { title?: string } | null)?.title;
      s.showNotice(
        `队长已接管你的任务${title ? `「${title}」` : ''}`
        + '，指派已改回队长，你不用再做这一项');
    }
    try {
      localStorage.setItem(key,
        String(Math.max(seen, ...mine.map((e) => e.seq))));
    } catch { /* 本次会话 events 不变不重弹 */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events, myId, s.team?.code]);

  // 接任意图落盘（防响应丢失分裂）：建房前先写意图，
  // 建房带确定性幂等键，重试落回同一间新房。
  const TRANSFER_INTENT_KEY = 'memchain-team-transfer-intent';
  const loadTransferIntent = (): TransferIntent | null => {
    try {
      return sanitizeTransferIntent(JSON.parse(
        localStorage.getItem(TRANSFER_INTENT_KEY) || 'null'));
    } catch { return null; }
  };
  const saveTransferIntent = (intent: TransferIntent | null) => {
    try {
      if (intent) {
        localStorage.setItem(TRANSFER_INTENT_KEY, JSON.stringify(intent));
      } else {
        localStorage.removeItem(TRANSFER_INTENT_KEY);
      }
    } catch { /* 存不下时幂等键仍确定性，重试同键回同码 */ }
  };

  // 队长转让迁移：看到 transfer-accept 且我不是新队长时，
  // 自动切到新队长机房间（权限随之切换）；只处理一次。
  useEffect(() => {
    const acc = collab.transferAccept;
    const team = s.team;
    if (!acc || !team) return;
    const key = `${team.code}|${acc.seq}|${acc.code}`;
    if (handledTransferRef.current === key) return;
    const iAmNewCaptain = team.role === 'captain' && team.code === acc.code;
    if (iAmNewCaptain) return;
    // 我就是接任者但 transfer-accept 响应丢失、本机还没切
    // 队长态：按意图认领新房队长身份，不把自己迁成队员
    // （全队已去新房，我再以队员身份进去就没队长了）。
    const intent = loadTransferIntent();
    if (intent && intent.oldCode === team.code
      && intent.memberId === (team.memberId ?? '')
      && acc.fromMemberId === intent.memberId
      && (!intent.newCode || intent.newCode === acc.code)) {
      handledTransferRef.current = key;
      saveTransferIntent(null);
      rosterRoomRef.current = `captain||${acc.code}`;
      s.setTeam({
        role: 'captain', code: acc.code, name: team.name,
        memberId: team.memberId, members: [], seq: 0,
        updatedAt: Date.now(),
      });
      s.showNotice('你已接任队长，全队正在自动切到你的房间');
      return;
    }
    handledTransferRef.current = key;
    const memberId = team.memberId
      || localStorage.getItem('memchain-team-member')
      || uid('member');
    try { localStorage.setItem('memchain-team-member', memberId); }
    catch { /* 本次会话内仍由 team 状态保存 */ }
    s.setTeam({
      role: 'member', code: acc.code, captainUrl: acc.captainUrl,
      memberId, name: team.name, members: [], seq: 0,
      updatedAt: Date.now(),
    });
    s.showNotice(
      `队长已转让给 ${nameOf(acc.fromMemberId)}，`
      + '已自动切到新队长机房间');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collab.transferAccept, s.team?.code]);

  const inviteText = () => {
    const addr = s.team?.role === 'member' ? (s.team.captainUrl ?? '')
      : lan.status === 'ok' ? lan.info.addresses[0]?.url : '';
    return `来忆链组队（五排房间）\n队长机地址：${addr || '（队长发你局域网地址）'}`
      + `\n房间码：${s.team?.code ?? ''}\n连同一个 WiFi，打开忆链「团队协作」加入房间填这两项`;
  };
  const addFriend = () => {
    const name = friendName.trim();
    if (!name) return;
    const address = friendAddr.trim() ? (api.normalizeCaptainUrl(friendAddr) ?? '') : '';
    if (friendAddr.trim() && !address) { s.showNotice('好友地址不对，填 IP 或 IP:端口，如 192.168.1.8'); return; }
    if (friends.some((f) => (address && f.address === address && !f.memberId)
      || (f.name === name && f.address === address))) {
      s.showNotice('这位好友已经添加过了'); return;
    }
    if (friends.length >= MAX_TEAM_FRIENDS) {
      s.showNotice(`好友已满 ${MAX_TEAM_FRIENDS} 位，先删一位再添加`); return;
    }
    if (address) {
      // 有地址走真申请（0.4.70）：对方同意后自动进好友
      // 名单，不再单方面添加冒充好友
      void sendFriendRequest(address, '', name);
      setFriendName(''); setFriendAddr('');
      return;
    }
    const next = sanitizeFriends([...friends, {
      id: uid('friend'), name, address, memberId: '',
    }]);
    setFriends(next); saveFriends(next);
    setFriendName(''); setFriendAddr('');
    s.showNotice(`好友「${name}」已添加（没填地址，邀请靠复制发送；`
      + '填地址可发好友申请，同意后能私信）');
  };
  const peerUrl = (peer: TeamDiscoverPeer) => api.normalizeCaptainUrl(
    peer.address.includes('://') ? peer.address
      : `${peer.address.includes(':') && !peer.address.startsWith('[')
        ? `[${peer.address}]` : peer.address}:${peer.port || 17890}`) ?? '';
  const peerRefs = () => peers.map((peer) => ({
    id: peer.id, url: peerUrl(peer), lastSeen: peer.lastSeen,
  }));
  const pingFriend = async (f: TeamFriend) => {
    // 检索不到信标也探上次已知/手填地址（HTTP 直连不依赖
    // UDP 广播）；已绑定好友回 identity id 核对，地址被
    // DHCP 换人时探活成功也不算他在线。
    const target = friendInviteAddress(f, peerRefs());
    if (!target) {
      s.showNotice('这位好友没填地址，先填他的局域网 IP:端口或复制邀请发给他');
      return;
    }
    let ok = false; let identityId = '';
    try {
      const r = await api.teamPingFriend(target);
      identityId = r.identityId;
      ok = r.online && (!f.memberId || identityId === f.memberId);
    } catch { ok = false; }
    setFriendOnline((prev) => ({
      ...prev, [f.id]: { online: ok, at: Date.now(), identityId },
    }));
    s.showNotice(ok ? `${f.name} 在线（忆链已打开），可以邀请`
      : `${f.name} 没检测到上线（地址不可达、没开忆链或地址已换人）`);
  };
  /** 邀请好友进房：好友在线且有地址时直发到对方忆链收件箱
   * （对方点接受进房）；直发失败/离线退回复制邀请文本。 */
  const inviteFriend = async (f: TeamFriend) => {
    if (!s.team) { s.showNotice('先创建或加入房间，再邀请好友'); return; }
    // 队长重新邀请=明确 readmit：他若在已移出名单（同名唯一
    // 匹配），先解除移出再发邀请，否则他点接受仍被黑名单
    // 挡下（踢后重进误封）。同名多人不猜，提示手动解除。
    if (s.team.role === 'captain') {
      const banned = [...new Set([...bannedIds, ...collab.banned])]
        .filter((id) => !rosterMembers.includes(id));
      const matched = banned.filter((id) => origName(id) === f.name);
      if (matched.length === 1) {
        const ok = await roomAction('unban',
          { memberId: matched[0] },
          `已解除移出 ${f.name}，邀请发出后他可重新加入`);
        if (!ok) return;
        setBannedIds((prev) => prev.filter((x) => x !== matched[0]));
      } else if (matched.length > 1) {
        s.showNotice(`已移出名单里有多个叫「${f.name}」的，`
          + '先在房间席位下方认准人点「解除移出」再邀请');
        return;
      }
    }
    if (collab.dissolved) { s.showNotice('房间已解散，重新开房后再邀请'); return; }
    if (new Set(rosterMembers).size >= MAX_TEAM_SLOTS - 1) { s.showNotice('五排已满员，有人退出后再邀请'); return; }
    const captainUrl = s.team.role === 'member'
      ? (s.team.captainUrl ?? '')
      : lan.status === 'ok' ? (lan.info.addresses[0]?.url ?? '') : '';
    // 优先当前发现地址；检索不到退回上次已知地址直连，
    // core 发码前核 identity id，换人拒发；送不到落发件箱
    // 排队自动重试，不再一抖就只剩复制邀请。
    const inviteAddr = friendInviteAddress(f, peerRefs(), nowTick);
    if (inviteAddr && captainUrl) {
      try {
        // 已绑定好友带 expectedPeerId：core 发房间码前先向
        // 目标机核对发现 id（信标可伪造，冒充信标劫持的
        // 地址上若是真忆链但不是好友本人，身份对不上不
        // 直发）。api.teamInviteSend 签名不带此字段，走
        // 通用 api 直达同一路由。
        const r = await api.api('/api/team/invite-send', {
          method: 'POST',
          body: JSON.stringify({
            toUrl: inviteAddr,
            fromName: s.team.name
              || localStorage.getItem('memchain-team-nickname') || '队友',
            captainUrl, code: s.team.code,
            expectedPeerId: f.memberId || undefined,
          }),
          timeoutMs: 30_000,
        }) as { acked?: boolean; queued?: boolean; hint?: string };
        s.showNotice(r.queued
          ? (r.hint || `邀请已排队，${f.name} 上线/网络恢复后自动发到`)
          : `邀请已直接发到 ${f.name} 的忆链（对方已确认收到），点「接受邀请」即可进房`);
        return;
      } catch { /* 身份对不上/对方旧版/离线：退回复制邀请 */ }
    }
    const ok = await copyText(inviteText());
    s.showNotice(ok ? `邀请已复制，发给 ${f.name} 即可进房`
      : `复制失败，房间码 ${s.team.code} 手动发给 ${f.name}`);
  };
  /** 手动 IP:端口直邀（修复D）：检索不到好友时填对方地址
   * 直接发邀请，不依赖 UDP 广播/发现列表；送不到自动排队。 */
  const manualInviteByAddress = async () => {
    if (!s.team) { s.showNotice('先创建或加入房间，再邀请好友'); return; }
    const toUrl = api.normalizeCaptainUrl(friendAddr);
    if (!toUrl) {
      s.showNotice('填好友的局域网地址，如 192.168.1.8 或 192.168.1.8:17890');
      return;
    }
    const captainUrl = s.team.role === 'member'
      ? (s.team.captainUrl ?? '')
      : lan.status === 'ok' ? (lan.info.addresses[0]?.url ?? '') : '';
    if (!captainUrl) { s.showNotice('还没检测到本机局域网地址，稍后再试'); return; }
    try {
      const r = await api.teamInviteSend({
        toUrl,
        fromName: s.team.name
          || localStorage.getItem('memchain-team-nickname') || '队友',
        captainUrl, code: s.team.code,
      });
      s.showNotice(r.queued
        ? (r.hint || '邀请已排队，对方上线/网络恢复后自动发到')
        : '邀请已直接发到对方忆链（对方已确认收到），点「接受邀请」即可进房');
    } catch (e) {
      s.showNotice(`直邀没发出去：${errText(e)}，可复制邀请手动发`);
    }
  };
  const friendOfPeer = (peer: TeamDiscoverPeer) => {
    const url = peerUrl(peer);
    return friends.find((f) => (peer.id && f.memberId === peer.id)
      || (url && f.address === url && !f.memberId)
      // 好友重装换 peer.id（0.4.19）：同地址旧绑定 peer
      // 已不新鲜（不在发现名单/过期）时认作同一好友，
      // addPeerFriend 刷新 memberId，不再新建被去重吞掉；
      // 旧 peer 还新鲜在别处时不认，防地址被占劫持绑定
      || (url && f.address === url && f.memberId
        && f.memberId !== peer.id
        && !peers.some((x) => x.id === f.memberId
          && isPeerFresh(
            { id: x.id, url: '', lastSeen: x.lastSeen }, nowTick))));
  };
  const isSelfPeer = (peer: TeamDiscoverPeer) => {
    // 本机发现身份为准（core discover self）；旧核心无 self
    // 时退回队长地址比对，不再拿 memberId 猜（另一套 id）
    if (discoverSelf?.id && peer.id === discoverSelf.id) return true;
    if (discoverSelf?.address
      && peer.address === discoverSelf.address
      && (peer.port || 17890) === discoverSelf.port) return true;
    const url = peerUrl(peer);
    return !!url && lan.status === 'ok'
      && lan.info.addresses.some((a) => a.url === url);
  };
  /** 附近好友一键添加（已是好友刷新地址/昵称），invite 时直邀 */
  const addPeerFriend = async (peer: TeamDiscoverPeer, invite: boolean) => {
    if (isSelfPeer(peer)) { s.showNotice('这是本机，不用添加自己'); return; }
    if (invite && !isPeerFresh(
      { id: peer.id, url: peerUrl(peer), lastSeen: peer.lastSeen }, nowTick)) {
      s.showNotice('这位好友的发现信息已过期，先刷新附近列表确认他还在线再邀请');
      return;
    }
    const existing = friendOfPeer(peer);
    if (existing) {
      const refreshed = {
        ...existing, name: peer.name || existing.name,
        address: peerUrl(peer) || existing.address,
        memberId: peer.id || existing.memberId,
      };
      const next = friends.map((f) => f.id === existing.id ? refreshed : f);
      setFriends(next); saveFriends(next);
      if (invite) await inviteFriend(refreshed);
      else s.showNotice(`「${refreshed.name}」已经是好友了`);
      return;
    }
    if (friends.length >= MAX_TEAM_FRIENDS) {
      s.showNotice(`好友已满 ${MAX_TEAM_FRIENDS} 位，先删一位再添加`); return;
    }
    if (!invite) {
      // 加好友走真申请（0.4.70 游戏式）：对方弹窗同意后
      // 双向好友、可私信；不再单方面添加
      await sendFriendRequest(
        peerUrl(peer), peer.id, peer.name || peer.address);
      return;
    }
    const friend: TeamFriend = {
      id: uid('friend'), name: peer.name || peer.address,
      address: peerUrl(peer), memberId: peer.id,
    };
    const next = sanitizeFriends([...friends, friend]);
    setFriends(next); saveFriends(next);
    await inviteFriend(friend);
  };
  // ---- 好友系统操作（0.4.70） ----
  const myDisplayName = () => s.team?.name
    || localStorage.getItem('memchain-team-nickname') || '队友';
  const refreshFriendState = async (peerId?: string) => {
    try {
      const st = await api.teamFriendsState(peerId);
      friendStateSigRef.current = JSON.stringify(
        { ...st, dms: undefined });
      setFriendState(st);
      if (peerId) setDmList(st.dms ?? []);
      return st;
    } catch { return null; }
  };
  const sendFriendRequest = async (
    toUrl: string, toPeerId: string, toName: string,
  ) => {
    if (!toUrl) {
      s.showNotice('没记到对方的局域网地址：确认对方打开忆链、'
        + '连同一 WiFi，从附近列表里再加');
      return;
    }
    try {
      const r = await api.teamFriendRequestSend({
        toUrl, toPeerId, toName,
        fromName: myDisplayName(), myPeerId: discoverSelf?.id || '',
      });
      if (r.already) s.showNotice(`「${toName}」已经是你的好友了`);
      else if (r.mutual) {
        s.showNotice(`你和「${toName}」互加成功，已是好友，可以私信了`);
      } else {
        s.showNotice(`好友申请已发给「${toName}」，对方同意后`
          + '就能私信、直接邀请进房');
      }
      void refreshFriendState();
    } catch (e) {
      s.showNotice(`好友申请没发出去：${errText(e)}`);
    }
  };
  const decideFriendRequest = async (id: string, accept: boolean) => {
    try {
      const r = await api.teamFriendRequestDecide({
        id, accept, myPeerId: discoverSelf?.id || '',
        myName: myDisplayName(),
      });
      s.showNotice(r.warn || (accept
        ? `已同意「${r.name}」的好友申请，可以私信了`
        : `已拒绝「${r.name}」的好友申请`));
      void refreshFriendState();
    } catch (e) {
      s.showNotice(`处理好友申请失败：${errText(e)}`);
    }
  };
  const openDm = (peerId: string) => {
    setDmPeerId(peerId);
    setFriendTab('dm');
    setFriendPanelOpen(true);
    void (async () => {
      await refreshFriendState(peerId);
      try { await api.teamFriendDmRead(peerId); } catch { /* 下轮轮询再清 */ }
      void refreshFriendState(peerId);
    })();
  };
  const sendDm = async () => {
    const text = dmText.trim();
    if (!text || !dmPeerId) return;
    const f = friends.find((x) => x.memberId === dmPeerId);
    // 附近发现有更新地址就用新地址（好友换 IP 不用重加）
    const peer = peers.find((p) => p.id === dmPeerId
      && isPeerFresh({ id: p.id, url: '', lastSeen: p.lastSeen }, nowTick));
    try {
      await api.teamFriendDmSend({
        peerId: dmPeerId,
        address: peer ? peerUrl(peer) : (f?.address || ''),
        text, fromName: myDisplayName(),
        myPeerId: discoverSelf?.id || '',
      });
      setDmText('');
      void refreshFriendState(dmPeerId);
    } catch (e) {
      // 发送失败保留输入内容，明说原因，不假装已发送
      s.showNotice(`私信没发出去：${errText(e)}`);
    }
  };
  // 私信窗口打开时 3 秒刷新线程并清未读（对方回复实时可见）
  useEffect(() => {
    if (!friendPanelOpen || friendTab !== 'dm' || !dmPeerId) return;
    const tick = () => {
      void refreshFriendState(dmPeerId).then(() => {
        void api.teamFriendDmRead(dmPeerId).catch(() => { /* 下轮再清 */ });
      });
    };
    tick();
    const iv = setInterval(tick, 3_000);
    return () => clearInterval(iv);
    // refreshFriendState 只用 setState/ref
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [friendPanelOpen, friendTab, dmPeerId]);
  /** 房间成员加好友：地址解析——队长目标用队长机地址，
   * 其他成员用附近发现唯一同名 peer；解析不到明说，不猜。 */
  const addMemberFriend = (memberId: string) => {
    const name = origName(memberId);
    const existing = friends.find((f) => f.name === name && f.memberId);
    if (existing) { openDm(existing.memberId); return; }
    if (memberId === CAPTAIN_ID && s.team?.captainUrl) {
      const peer = peers.find((p) => p.name === name && !isSelfPeer(p));
      void sendFriendRequest(s.team.captainUrl, peer?.id ?? '', name);
      return;
    }
    const sameName = peers.filter((p) => p.name === name
      && !isSelfPeer(p)
      && isPeerFresh({ id: p.id, url: '', lastSeen: p.lastSeen }, nowTick));
    if (sameName.length === 1) {
      void sendFriendRequest(peerUrl(sameName[0]), sameName[0].id, name);
      return;
    }
    s.showNotice(sameName.length > 1
      ? `附近有多个叫「${name}」的，分不清哪个是他：到添加队员的「附近」页签里认准地址再加`
      : `没在附近发现「${name}」的地址：确认他打开忆链、连同一 WiFi 后再右击加好友`);
  };
  const peerSeenLabel = (peer: TeamDiscoverPeer) => {
    if (!peer.lastSeen) return '刚刚发现';
    const diff = Math.max(0, nowTick - peer.lastSeen);
    if (diff < 60_000) return '刚刚在线';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前在线`;
    return `${new Date(peer.lastSeen).toLocaleTimeString('zh-CN')} 在线`;
  };
  const roomAction = async (
    type: string, payload: unknown, msg: string,
  ): Promise<boolean> => {
    if (collab.dissolved && !['reopen', 'unban'].includes(type)) {
      s.showNotice('房间已解散，重新开房后才能操作'); return false;
    }
    try { await pushEvent(type, payload); s.showNotice(msg); return true; }
    catch (e) {
      // 失败必须弹提示：只写页尾 error 时解除移出点了没反应、
      // 队长以为已解封，队友重进仍被黑名单挡（误封）
      setError(`没同步出去：${errText(e)}`);
      s.showNotice(`没同步出去：${errText(e)}，再点一次重试`);
      return false;
    }
  };

  /** 头像右击菜单：定位光标，点外/Esc 关（渲染在页尾
   * fixed 层，席位与协作信息卡头像共用）。 */
  const openCtxMenu = (e: React.MouseEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();
    setCtxMenu({ id, x: e.clientX, y: e.clientY });
  };
  // 一次 Esc 只关最上层（第6轮）：旧写法六个 capture 监听
  // 同挂 document，stopPropagation 拦不住同节点监听，开着
  // 抽屉+编辑框按一次 Esc 全关。合并一条链按层级关：
  // 右击菜单/备注 > 模型/Skill 编辑 > 添加/好友抽屉 > 团队抽屉。
  useEscape(() => {
    if (ctxMenu || remarkEdit) { setCtxMenu(null); setRemarkEdit(null); return; }
    if (modelEdit) { setModelEdit(null); return; }
    if (skillEdit) { setSkillEdit(null); return; }
    if (addDrawerOpen) { setAddDrawerOpen(false); return; }
    if (friendPanelOpen) { setFriendPanelOpen(false); return; }
    if (teamDrawer) setTeamDrawer(null);
  }, {
    enabled: !!(ctxMenu || remarkEdit || modelEdit || skillEdit
      || addDrawerOpen || friendPanelOpen || teamDrawer),
    capture: true,
  });

  const saveRemark = (id: string, value: string) => {
    const next = { ...remarks };
    const v = value.trim().slice(0, 32);
    if (v) next[id] = v; else delete next[id];
    setRemarks(next);
    try { localStorage.setItem(REMARKS_KEY, JSON.stringify(next)); }
    catch { /* 本次会话仍生效 */ }
    setRemarkEdit(null);
    s.showNotice(v ? `备注已设为「${v}」（只存本机）` : '备注已清除');
  };

  /** 菜单「指派分配对话」：预选队员、开协作抽屉分派页
   * 聚焦任务输入。队员继承子对话内容、用自己的模型做。 */
  const gotoAssign = (id: string) => {
    setAssignee(id);
    setTeamDrawer('assign');
    setCtxMenu(null);
    s.showNotice(
      `已预选 ${nameOf(id)}：填任务点「拆分分派」，对方继承子对话内容、`
      + '用自己的模型做，只能控制自己的任务');
    setTimeout(() => taskTitleRef.current?.focus(), 80);
  };
  /** 队长为队友选模型：推 model-assign 事件（队长专属），
   * 对方本地有该模型自动切换、没有会明说未切换。 */
  const assignModel = async (memberId: string, model: string) => {
    if (collab.dissolved) {
      s.showNotice('房间已解散，重新开房后才能操作'); return;
    }
    try {
      await pushEvent('model-assign', { memberId, model });
      setModelEdit(null);
      const online = isOnline(
        collab.profiles, memberId, nowTick, clockOffsetMs);
      s.showNotice(model
        ? `已为 ${nameOf(memberId)} 选模型「${model}」`
          + (online
            ? '，对方本地有这个模型会自动切换，没有会明说未切换'
            : '，对方上线后本地有这个模型会自动切换')
        : `已撤销为 ${nameOf(memberId)} 指定的模型`);
    } catch (e) {
      setError(`选模型没同步出去：${errText(e)}`);
    }
  };
  /** 队友确认队长分配模型：接受后注入模型列表并切到它；
   * 拒绝本地明示。队长离线接受会失败明说，不假装。 */
  const decideRelayOffer = async (id: string, accept: boolean) => {
    try {
      const r = await api.teamModelRelayOfferDecide({ id, accept });
      relaySigRef.current = '';
      if (accept) {
        const slot = `${api.TEAM_RELAY_SLOT_PREFIX}${r.incoming.model}`;
        const store = useAppStore.getState();
        if (!store.models.some((m) => m.id === slot)) {
          useAppStore.setState({
            models: [...store.models.filter(
              (m) => !m.id.startsWith(api.TEAM_RELAY_SLOT_PREFIX)), {
              id: slot, name: r.incoming.model, provider: '队长分配',
              providerId: 'team-relay', model: r.incoming.model,
            }],
          });
        }
        store.setModel(slot);
        pushTeamToast('model', '队长分配模型已生效',
          `模型「${r.incoming.model}」已切换，对话经队长机中转；`
          + '你自己的模型照常可在输入框切回');
      } else {
        s.showNotice('已拒绝队长分配的模型');
      }
    } catch (e) {
      s.showNotice(`处理模型分配失败：${errText(e)}`);
    }
  };
  /** 队长分配自己的模型给队友（中转）：地址解析同加好友
   * （好友地址/附近唯一同名），解析不到明说不猜。 */
  const grantRelayModel = async (
    memberId: string, providerId: string,
    providerName: string, model: string,
  ) => {
    const name = origName(memberId);
    const prof = collab.profiles[memberId];
    const friend = friends.find((f) => f.name === name && f.address);
    const fresh = (x: TeamDiscoverPeer) => !isSelfPeer(x)
      && isPeerFresh({ id: x.id, url: '', lastSeen: x.lastSeen }, nowTick);
    const byId = prof?.peerId
      ? peers.filter((x) => x.id === prof.peerId && fresh(x)) : [];
    const sameName = peers.filter((x) => x.name === name && fresh(x));
    const toUrl = prof?.lanUrl || friend?.address
      || (byId.length === 1 ? peerUrl(byId[0]) : '')
      || (sameName.length === 1 ? peerUrl(sameName[0]) : '');
    if (!toUrl) {
      s.showNotice(sameName.length > 1
        ? `附近有多个叫「${name}」的，分不清哪个是他：到添加队员的「附近」页签认准地址、加为好友后再分配`
        : `没认准「${name}」的局域网地址：确认他打开忆链、连同一 WiFi 后再分配（或先加他为好友）`);
      return;
    }
    const captainUrl = lan.status === 'ok'
      ? (lan.info.addresses[0]?.url ?? '') : '';
    if (!captainUrl) {
      s.showNotice('没拿到队长机局域网地址：确认本机连了 WiFi，刷新地址后再分配');
      return;
    }
    try {
      await api.teamModelRelayGrantSend({
        roomCode: s.team?.code ?? '', memberId,
        memberName: name, toUrl, captainUrl,
        captainName: myDisplayName(),
        providerId, providerName, model,
      });
      relaySigRef.current = '';
      setModelEdit(null);
      s.showNotice(`已把你的模型「${model}」分配给 ${name}`
        + '，对方顶部弹窗确认后经你的电脑中转使用，密钥不下发');
    } catch (e) {
      setError(`分配模型没发出去：${errText(e)}`);
    }
  };
  const revokeRelayGrant = async (id: string, memberName: string) => {
    try {
      const r = await api.teamModelRelayGrantRevoke(id);
      relaySigRef.current = '';
      s.showNotice(r.warn
        || `已撤销分配给 ${memberName} 的模型，立即失效`);
    } catch (e) {
      setError(`撤销分配失败：${errText(e)}`);
    }
  };
  useEffect(() => {
    const onSuper = (e: Event) => {
      const d = (e as CustomEvent<{ sessionId?: string;
        sessionTitle?: string }>).detail;
      if (d?.sessionId) setSuperPanel({
        sessionId: d.sessionId, sessionTitle: d.sessionTitle || '对话' });
    };
    window.addEventListener('memchain-super-agent', onSuper);
    return () => window.removeEventListener('memchain-super-agent', onSuper);
  }, []);
  const memberLanUrl = (memberId: string): string => {
    if (memberId === CAPTAIN_ID && s.team?.captainUrl)
      return s.team.captainUrl;
    // 首选 profile 心跳自报地址：房间内在线即有，不依赖
    // UDP 广播（交换机/AP 隔离挡发现）也不靠昵称对人。
    // 地址只是直发加速，解析不到不再阻断申请（房间事件
    // 主路径，2026-12-28 进房申请全部模型）。
    const prof = collab.profiles[memberId];
    if (prof?.lanUrl) return prof.lanUrl;
    const name = origName(memberId);
    const friend = friends.find((f) => f.name === name && f.address);
    if (friend?.address) return friend.address;
    const fresh = (x: TeamDiscoverPeer) => !isSelfPeer(x)
      && isPeerFresh({ id: x.id, url: '', lastSeen: x.lastSeen }, nowTick);
    const byId = prof?.peerId
      ? peers.filter((x) => x.id === prof.peerId && fresh(x)) : [];
    if (byId.length === 1) return peerUrl(byId[0]);
    const sameName = peers.filter((x) => x.name === name && fresh(x));
    return sameName.length === 1 ? peerUrl(sameName[0]) : '';
  };
  // 房间 super 事件落账：pull 到的申请/回执/撤销转发本机
  // sidecar 生成本地弹窗/授权/失效。只认发给我的事件，
  // sidecar 再验发送者对得上对方；已落账 seq 不重复处理，
  // 换房清空（旧房事件不串新房）。
  useEffect(() => {
    appliedSuperSeqRef.current = new Set();
  }, [roomKey]);
  useEffect(() => {
    if (!s.team || offline) return;
    const team = s.team;
    const mine = team.role === 'captain'
      ? CAPTAIN_ID : (team.memberId ?? '');
    if (!mine) return;
    const fresh = events.filter((e) =>
      (e.type === 'super-request' || e.type === 'super-response'
        || e.type === 'super-revoke')
      && !appliedSuperSeqRef.current.has(e.seq)
      && (e.payload as { toMemberId?: string } | null)
        ?.toMemberId === mine);
    if (!fresh.length) return;
    let stopped = false;
    void (async () => {
      for (const e of fresh) {
        if (stopped) return;
        try {
          const fromId = e.memberId ?? '';
          await api.teamSuperRoomApply({
            myId: mine, roomCode: team.code,
            memberUrlHint: memberLanUrl(fromId),
            event: { type: e.type, memberId: fromId,
              payload: e.payload },
          });
          appliedSuperSeqRef.current.add(e.seq);
          relaySigRef.current = '';
        } catch { /* 本机 sidecar 暂不可达，下轮事件变化重试 */ }
      }
    })();
    return () => { stopped = true; };
    // memberLanUrl 只读当前 profiles/peers 快照
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [events, s.team, offline]);
  const pushSuperRoom = async (
    type: string, payload: api.SuperRoomPayload | undefined,
    clientEventId?: string,
  ): Promise<boolean> => {
    if (!payload) return false;
    try {
      await pushEvent(type, payload, clientEventId);
      return true;
    } catch { return false; }
  };
  const sendSuperRequest = async (memberId: string) => {
    if (!superPanel || !s.team) return;
    const all = assignableModels(collab.profiles[memberId]);
    const picked = superModelPick[memberId];
    const models = picked
      ? all.filter((m) => picked.includes(m)) : all;
    if (all.length && !models.length) {
      s.showNotice('先勾选至少一个模型再申请（默认全部勾选）');
      return;
    }
    setSuperBusy(memberId);
    try {
      const r = await api.teamSuperAgentRequestSend({
        roomCode: s.team.code, memberId,
        memberName: origName(memberId),
        toUrl: memberLanUrl(memberId),
        captainUrl: lan.status === 'ok'
          ? (lan.info.addresses[0]?.url ?? '') : '',
        captainName: myDisplayName(),
        requesterId: myId, models,
        sessionId: superPanel.sessionId,
        sessionTitle: superPanel.sessionTitle,
      });
      const roomOk = await pushSuperRoom(
        'super-request', r.roomPayload, r.request.id);
      relaySigRef.current = '';
      if (!roomOk && !r.directDelivered) {
        await api.teamSuperAgentRequestFailed(r.request.id)
          .catch(() => undefined);
        relaySigRef.current = '';
        setError(`申请没发出去：房间事件与直发都没送到`
          + `（确认你在房间里、队长机在线后重试）`);
        return;
      }
      s.showNotice(`已向 ${nameOf(memberId)} 申请`
        + (models.length ? ` ${models.length} 个模型` : '全部模型')
        + `组成超级智能体，等他弹窗同意`
        + (roomOk ? '（经房间送达，不用 IP 添加）' : '（直发送达）'));
    } catch (e) { setError(`超级智能体申请没发出去：${errText(e)}`); }
    finally { setSuperBusy(''); }
  };
  const decideSuperRequest = async (
    req: api.SuperAgentRequest, accept: boolean,
  ) => {
    const store = useAppStore.getState();
    const own = store.models.filter((m) =>
      m.providerId !== 'team-relay' && m.providerId !== 'team-super');
    // 授权全部所选模型：申请清单与本机模型取交集；申请
    // 清单为空（对方还没读到你的列表）=授权本机全部模型
    const wanted = req.models?.length
      ? own.filter((m) => req.models!.includes(m.id)) : own;
    // 成员 lan 可能还没检测完：同意时现查地址，查不到
    // 也不阻断同意（房间回执先送达，地址可后补）
    let memberUrl = lan.status === 'ok'
      ? (lan.info.addresses[0]?.url ?? '') : '';
    if (accept && wanted.length && !memberUrl) {
      try {
        const info = await api.teamLanAddress();
        memberUrl = info.addresses[0]?.url ?? '';
        if (memberUrl) setLan({ status: 'ok', info });
      } catch { /* 地址缺席不阻断同意，sidecar 明示 warn */ }
    }
    if (accept && !wanted.length) {
      s.showNotice('申请的模型你本机没有（或还没配置自己的模型）：'
        + '到设置 → 模型添加后再同意');
      return;
    }
    try {
      const r = await api.teamSuperAgentDecide({
        id: req.id, accept, memberUrl,
        ...(accept ? {
          models: wanted.map((m) => ({
            slot: m.id,
            providerId: m.providerId
              ?? m.id.split(' / ')[0] ?? '',
            providerName: m.provider ?? m.providerId ?? '',
            model: m.model
              ?? m.id.slice(m.id.indexOf(' / ') + 3),
          })),
        } : {}),
      });
      const roomOk = await pushSuperRoom(
        'super-response', r.roomPayload, `${req.id}-response`);
      relaySigRef.current = '';
      if (accept) {
        s.showNotice(`已同意：你的 ${wanted.length} 个模型经你电脑`
          + `中转给 ${req.captainName} 用，密钥不出你电脑`
          + (!roomOk && !r.directDelivered
            ? '。但回执没送到对方，让他重新申请一次' : '')
          + (r.warn ? `（${r.warn}）` : ''));
      } else {
        s.showNotice('已拒绝超级智能体申请，对方可再申请');
      }
    } catch (e) { s.showNotice(`处理超级智能体申请失败：${errText(e)}`); }
  };
  // 撤销单模型/整队友（队长撤队员、队员撤自己授权同路）：
  // 本机立即失效+房间事件与直发双路通知，勾选名单同步摘除
  const revokeSuper = async (
    id: string, busyKey: string,
    opts?: { modelSlot?: string; scope?: 'model' | 'all' },
  ) => {
    if (superBusy) return;
    setSuperBusy(busyKey);
    try {
      const r = await api.teamSuperAgentRevoke(id, opts);
      const roomOk = await pushSuperRoom(
        'super-revoke', r.roomPayload,
        `${String(r.roomPayload?.requestId ?? id)}-revoke-`
        + `${opts?.modelSlot ?? opts?.scope ?? 'all'}`);
      relaySigRef.current = '';
      s.dropSuperSlot(`${api.TEAM_SUPER_SLOT_PREFIX}${id}`);
      s.showNotice((r.hint || '已撤销，立即失效')
        + (!roomOk && !r.directDelivered
          ? '；通知没送到对方，他下次调用时会明示失效' : ''));
    } catch (e) {
      s.showNotice(`撤销失败：${errText(e)}`);
    } finally { setSuperBusy(''); }
  };
  const gotoGod = (id: string, section?: 'usage' | 'console') => {
    setGodMemberId(id);
    setGodOrder((prev) => [id, ...prev.filter((x) => x !== id)]);
    setTeamView('god');
    setCtxMenu(null);
    if (section) {
      setTimeout(() => {
        document.querySelector(`[data-team-god-${section}]`)
          ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 60);
    }
  };

  /** 队长打开 Skill 作用域面板：detectSkills 多选，
   * 预选当前 scope；已设但本机没检测到的保留可取消。 */
  const openSkillPanel = async (memberId: string) => {
    setCtxMenu(null);
    const cur = collab.skillScopes[memberId];
    setSkillEdit({
      memberId, selected: [...(cur?.skills ?? [])],
      mcp: [...(cur?.mcp ?? [])], all: [], loading: true,
      err: '', query: '',
    });
    try {
      const r = await api.detectSkills();
      const all = r.skills.map((sk) => ({ name: sk.name, desc: sk.desc }));
      for (const name of cur?.skills ?? []) {
        if (!all.some((x) => x.name === name)) {
          all.unshift({ name, desc: '当前已启用（本机未检测到）' });
        }
      }
      setSkillEdit((prev) => (prev && prev.memberId === memberId
        ? { ...prev, all, loading: false } : prev));
    } catch (e) {
      setSkillEdit((prev) => (prev && prev.memberId === memberId
        ? { ...prev, loading: false, err: errText(e) } : prev));
    }
  };
  const saveSkillScope = async () => {
    if (!skillEdit) return;
    const { memberId, selected, mcp } = skillEdit;
    try {
      await pushEvent('skill-scope', {
        memberId, skills: selected, mcp,
      });
      setSkillEdit(null);
      s.showNotice(
        `已把 Skill 作用域（${selected.join('、') || '未启用'}）`
        + `作用到 ${nameOf(memberId)}，对方任务对话自动生效`);
    } catch (e) {
      setError(`Skill 作用域没同步出去：${errText(e)}`);
    }
  };

  /** 队长改房间码：成功即切本机码（预置 roomKeyRef 防
   * 同步 effect 清事件），队员自动迁移、旧码别名 10 分钟。 */
  const changeRoomCode = async () => {
    const team = useAppStore.getState().team;
    if (!team || team.role !== 'captain') return;
    const next = normalizeTeamCode(changeCodeText);
    if (!isValidTeamCode(next)) {
      setError('新房间码要 4-12 位字母、数字或连字符（如 TEAM-01）。');
      return;
    }
    if (next === team.code) { s.showNotice('这就是当前房间码'); return; }
    setError(null);
    try {
      const r = await api.teamChangeCode(team.code, next);
      const codeNow = r.code || next;
      roomKeyRef.current = `captain||${codeNow}`;
      rosterRoomRef.current = `captain||${codeNow}`;
      try {
        const extrasRaw = localStorage.getItem(
          `memchain-team-handover-extras:${team.code}`);
        if (extrasRaw) {
          localStorage.setItem(
            `memchain-team-handover-extras:${codeNow}`, extrasRaw);
        }
      } catch { /* 注册表本次会话仍在 ref 里 */ }
      if (handoverExtrasRef.current.code === team.code) {
        handoverExtrasRef.current = {
          code: codeNow, extras: handoverExtrasRef.current.extras,
        };
      }
      s.setTeam({ ...team, code: codeNow, updatedAt: Date.now() });
      setChangeCodeText('');
      s.showNotice(
        `房间码已改成 ${codeNow}：队员自动迁移不用重新加入，`
        + '旧码 10 分钟内仍可达；新邀请用新码');
    } catch (e) {
      setError(`改房间码失败：${errText(e)}`);
    }
  };
  /** 改派/接管前强制发布含任务对话的快照（同分配）：
   * 新接手的人 ensureTaskSession 按 childSessionId 从
   * 快照导入内容；发布失败中止改派，不只交接标题。
   * ids 与 extra 皆空但任务带 childSessionId 时明确
   * 回警告（内容不在队长手里，只能交接标题，上一位
   * 上线发布后重新改派可补），不假报内容已同步。 */
  const publishTaskSnapshot = async (
    task: TeamTask,
  ): Promise<string> => {
    const team = useAppStore.getState().team;
    if (!team || team.role !== 'captain') return '';
    // 读最新状态（Sidebar 右键经事件回调进来时闭包是
    // 首渲染的，collab/s.sessions 会过期）
    const sessionsNow = useAppStore.getState().sessions;
    let boundId = '';
    try {
      boundId = (JSON.parse(localStorage.getItem(
        'memchain-team-task-sessions') || '{}') as
        Record<string, string>)[task.id] ?? '';
    } catch { boundId = ''; }
    const ids = [
      boundId || task.childSessionId,
      task.parentSessionId,
    ].filter((id) => id && sessionsNow.some((x) => x.id === id));
    // member->member 改派交接：上一位进度只在他自己的
    // member-snapshot 里（新指派人拿不到他人快照），队长
    // 把任务对话一条摘进队长快照（handoverSession，内容
    // 口径判包含不比跨机时钟），不然新指派人导入的是
    // 队长本机没动过的旧版。
    const extra = handoverSession(task,
      reduceTeamEvents(eventsRef.current).memberSnapshots,
      sessionsNow.find((x) => x.id === task.childSessionId) ?? null);
    if (ids.length || extra) {
      await publish(team.code, 'snapshot', false, ids,
        extra ? [extra] : []);
      return '';
    }
    return task.childSessionId
      ? '注意：任务对话内容不在队长快照里（上一位还没发布过），'
        + '这次只交接了标题；等上一位上线发布后再改派一次可补交接内容'
      : '';
  };
  /** 发布快照耗时，push 前按最新事件流复检（0.4.17）：
   * 期间任务完成/目标退出/接管对象上线时中止，不发
   * 归约会忽略或抢活的事件还假报成功。 */
  const freshTaskForPush = (taskId: string) => {
    const st = reduceTeamEvents(eventsRef.current);
    const team = useAppStore.getState().team;
    const key = team
      ? `${team.role}|${team.captainUrl ?? ''}|${team.code}` : '';
    const roster = team && rosterRoomRef.current === key
      ? (team.members ?? []) : st.members;
    return { st, team, roster, task: st.tasks.find((t) => t.id === taskId) };
  };
  /** 改派/接管连带未完成子任务（0.4.19）：父任务换人后
   * 子任务还挂在上一位名下，新接手看不到分工、上一位
   * 已失去父任务也推不动。逐条摘交接 extra 发布后
   * reassign/takeover 到同一人；只连带指派为上一位
   * （或已不在房间的幽灵指派）的子任务，第三人正在做
   * 的子任务不抢。回连带条数与警告。 */
  // 先发布全部子任务交接快照（失败在父任务 push 前
  // 中止，不留父已改派子没交接的半截），父 push 后
  // 再逐条推子任务事件
  const prepareCascade = async (
    parent: TeamTask, to: string,
  ): Promise<{ subs: TeamTask[]; warnings: string[] }> => {
    const fresh = freshTaskForPush(parent.id);
    const prevAssignee = fresh.task?.assignee ?? parent.assignee;
    const subs = unfinishedDescendants(fresh.st.tasks, parent.id)
      .filter((t) => t.assignee !== to
        && (t.assignee === prevAssignee || !t.assignee
          || (t.assignee !== CAPTAIN_ID
            && !fresh.roster.includes(t.assignee))));
    const warnings: string[] = [];
    for (const sub of subs) {
      const w = await publishTaskSnapshot(sub);
      if (w) warnings.push(`子任务「${sub.title}」${w}`);
    }
    return { subs, warnings };
  };
  const pushCascade = async (
    subs: TeamTask[], to: string, mode: 'reassign' | 'takeover',
  ): Promise<number> => {
    let n = 0;
    for (const sub of subs) {
      if (mode === 'reassign') {
        await pushEvent('reassign', { taskId: sub.id, assignee: to });
      } else {
        await pushEvent('takeover', {
          taskId: sub.id, fromMemberId: sub.assignee,
          title: sub.title, at: Date.now(),
        });
      }
      n++;
    }
    return n;
  };
  const reassignTask = async (task: TeamTask, to: string) => {
    if (collab.dissolved) { s.showNotice('房间已解散，重新开房后才能操作'); return; }
    try {
      const warning = await publishTaskSnapshot(task);
      const fresh = freshTaskForPush(task.id);
      if (!fresh.task) throw new Error('任务已不在当前房间，改派中止');
      if (fresh.st.dissolved) throw new Error('房间已解散，改派中止');
      if (fresh.task.status === 'done') {
        throw new Error('任务刚已完成，不能改派');
      }
      if (to !== CAPTAIN_ID && !fresh.roster.includes(to)) {
        throw new Error('指派的队员已不在房间，改派中止，重新选人');
      }
      // 同意门控预检（归约层同口径）：原指派人在线未同意时
      // 改派给任何人（含队长本人）都会被归约拒绝，先明示
      // 取消，不 push 后假报已改派
      const gate = takeoverGateReason(fresh.st, fresh.task, to,
        Date.now() + clockOffsetRef.current);
      if (gate) {
        throw new Error(`${gate}；改派已取消，可用「接管任务」`
          + '发请求等对方同意，或等对方离线后再改派');
      }
      const cascade = await prepareCascade(fresh.task, to);
      await pushEvent('reassign', { taskId: task.id, assignee: to });
      const cascadeN = await pushCascade(cascade.subs, to, 'reassign');
      s.showNotice(
        `已改派给 ${displayName(fresh.st.profiles, to)}`
        + (cascadeN ? `，连带 ${cascadeN} 个未完成子任务一起改派` : '')
        + (warning ? `。${warning}` : '，任务对话内容已同步')
        + (cascade.warnings.length
          ? `。${cascade.warnings.join('；')}` : ''));
    } catch (e) { setError(`改派没同步出去：${errText(e)}`); }
  };
  /** 接管单条任务（队长）：在线队员须先经接管请求同意
   * （握手 effect 在同意后调用本函数），离线直接接管；
   * 同意门控预检与归约层同口径，在线未同意明示拒绝不
   * push 假成功。quiet 时不弹单条
   * 提示（批量接管汇总一条），失败抛错由调用方汇总。
   * 已被连带接管/已完成回 skipped，批量循环不误报。 */
  const takeoverTask = async (
    task: TeamTask,
    opts?: { quiet?: boolean },
  ): Promise<{ cascadeN: number; warning: string;
    warnings: string[]; skipped: boolean }> => {
    if (collab.dissolved) {
      throw new Error('房间已解散，重新开房后才能操作');
    }
    const warning = await publishTaskSnapshot(task);
    const fresh = freshTaskForPush(task.id);
    if (!fresh.task) throw new Error('任务已不在当前房间，接管中止');
    if (fresh.st.dissolved) throw new Error('房间已解散，接管中止');
    if (fresh.task.status === 'done'
      || fresh.task.assignee === CAPTAIN_ID) {
      return { cascadeN: 0, warning: '', warnings: [], skipped: true };
    }
    if (fresh.task.assignee !== task.assignee) {
      throw new Error('任务指派刚已变化，接管中止，刷新后再看');
    }
    const gate = takeoverGateReason(fresh.st, fresh.task,
      CAPTAIN_ID, Date.now() + clockOffsetRef.current);
    if (gate) throw new Error(`${gate}；接管已取消`);
    const fromMemberId = fresh.task.assignee;
    const online = !!fromMemberId && isOnline(
      fresh.st.profiles, fromMemberId,
      Date.now(), clockOffsetRef.current);
    const cascade = await prepareCascade(fresh.task, CAPTAIN_ID);
    await pushEvent('takeover', {
      taskId: task.id, fromMemberId, title: fresh.task.title,
      online, at: Date.now(),
    });
    const cascadeN = await pushCascade(
      cascade.subs, CAPTAIN_ID, 'takeover');
    if (!opts?.quiet) {
      s.showNotice(
        `已接管${online ? '在线' : '离线'}队员的任务`
        + `「${fresh.task.title}」，指派改回队长，对方会收到通知`
        + (cascadeN ? `，连带 ${cascadeN} 个未完成子任务一起接管` : '')
        + (warning ? `。${warning}` : '')
        + (cascade.warnings.length
          ? `。${cascade.warnings.join('；')}` : ''));
    }
    return {
      cascadeN, warning, warnings: cascade.warnings, skipped: false,
    };
  };
  /** 发接管请求（在线队员）：对方弹窗同意后队长端自动执行
   * 真接管（见下方握手 effect），拒绝则明说不接管。已有
   * 同任务待回执请求不重复发。 */
  const requestTakeover = async (memberId: string, tasks: TeamTask[]) => {
    const pending = Object.values(collab.takeoverRequests).find(
      (r) => r.status === 'pending' && r.toMemberId === memberId
        && r.taskIds.some((id) => tasks.some((x) => x.id === id))
        && (!r.expiresAt || r.expiresAt > Date.now()));
    if (pending) {
      s.showNotice(
        `接管请求已发给 ${nameOf(memberId)}，等他弹窗同意/拒绝，不用重复发`);
      return;
    }
    await pushEvent('takeover-request', {
      requestId: uid('tk'),
      toMemberId: memberId,
      taskIds: tasks.map((x) => x.id),
      taskTitles: tasks.map((x) => x.title),
      expiresAt: Date.now() + 10 * 60_000,
    });
    s.showNotice(
      `接管请求已发给 ${nameOf(memberId)}（${tasks.length} 个任务），`
      + '他弹窗同意后自动接管，拒绝则不接管');
  };
  /** 单条接管入口（任务卡）：在线发请求等同意，离线直接接管。 */
  const takeoverOne = async (task: TeamTask) => {
    const online = !!task.assignee && task.assignee !== CAPTAIN_ID
      && isOnline(collab.profiles, task.assignee,
        nowTick, clockOffsetMs);
    try {
      if (online) await requestTakeover(task.assignee, [task]);
      else await takeoverTask(task);
    } catch (e) { setError(`接管没同步出去：${errText(e)}`); }
  };
  /** 上帝窗/右击接管某队员全部未完成任务：在线发请求等
   * 对方弹窗同意，离线逐条直接接管（连带子任务已接管的
   * 跳过不误报），汇总提示 + 队伍聊天通知全队。 */
  const takeoverMember = async (id: string) => {
    if (s.team?.role !== 'captain') {
      s.showNotice('只有队长能接管队员任务'); return;
    }
    if (collab.dissolved) {
      s.showNotice('房间已解散，重新开房后才能操作'); return;
    }
    const mine = collab.tasks.filter((x) => x.assignee === id
      && x.status !== 'done');
    if (!mine.length) {
      s.showNotice(`${nameOf(id)} 没有未完成任务可接管`); return;
    }
    const online = isOnline(
      collab.profiles, id, nowTick, clockOffsetMs);
    if (online) {
      // 在线：发接管请求，对方弹窗同意后自动全部接管
      try { await requestTakeover(id, mine); }
      catch (e) { setError(`接管请求没发出去：${errText(e)}`); }
      return;
    }
    let done = 0; let cascadeN = 0;
    const errors: string[] = []; const warnings: string[] = [];
    for (const task of mine) {
      try {
        const r = await takeoverTask(task, { quiet: true });
        if (!r.skipped) { done++; cascadeN += r.cascadeN; }
        if (r.warning) warnings.push(r.warning);
        warnings.push(...r.warnings);
      } catch (e) {
        errors.push(`「${task.title}」${errText(e)}`);
      }
    }
    if (done > 0) {
      // 队伍聊天通知（best-effort，失败不回滚接管；
      // 对方本人另有 takeover 事件定向提示）
      void pushEvent('chat', {
        id: uid('chat'),
        text: `队长已接管 ${nameOf(id)} 的 ${done} 个未完成任务`
          + (cascadeN ? `（连带 ${cascadeN} 个子任务）` : '')
          + '，指派已改回队长。',
      }).catch(() => {});
    }
    s.showNotice(
      done > 0
        ? `已接管 ${nameOf(id)} 的 ${done} 个未完成任务`
          + (cascadeN ? `，连带 ${cascadeN} 个子任务` : '')
          + '，已通知对方'
          + (warnings.length ? `。${warnings.join('；')}` : '')
        : `没有接管成功${errors.length ? `：${errors.join('；')}` : ''}`);
    if (errors.length && done > 0) {
      setError(`部分任务接管失败：${errors.join('；')}`);
    }
  };

  // 接管握手队长端：对方同意 -> 自动执行真接管；拒绝 ->
  // 明说不接管。已处理 requestId 落 localStorage（按房间
  // 码），刷新/重挂不重复执行；执行前先标记，失败明说
  // 可重新发请求，不静默重试。
  const takeoverHandledRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (s.team?.role !== 'captain' || collab.dissolved) return;
    const storeKey = `memchain-team-takeover-handled:${s.team.code}`;
    let handled: string[] = [];
    try {
      handled = JSON.parse(localStorage.getItem(storeKey) || '[]');
    } catch { handled = []; }
    const handledSet = new Set(handled);
    for (const req of Object.values(collab.takeoverRequests)) {
      if (req.status === 'pending' || handledSet.has(req.requestId)
        || takeoverHandledRef.current.has(req.requestId)) continue;
      takeoverHandledRef.current.add(req.requestId);
      handledSet.add(req.requestId);
      try {
        localStorage.setItem(storeKey,
          JSON.stringify([...handledSet].slice(-100)));
      } catch { /* 本会话 ref 仍防重复 */ }
      if (req.status === 'refused') {
        pushTeamToast('warn', '对方拒绝了接管',
          `${nameOf(req.toMemberId)} 拒绝接管`
          + `「${req.taskTitles.join('、') || '任务'}」，任务仍归他。`);
        continue;
      }
      // 同意但请求已过期很久（对方迟回/队长久未上线）：
      // 不凭旧同意接管，重新发请求确认
      if (req.expiresAt && Date.now() > req.expiresAt + 5 * 60_000) {
        pushTeamToast('warn', '接管同意已过期',
          `${nameOf(req.toMemberId)} 的同意回执太晚（请求已过期），`
          + '未执行接管，需要时重新发请求。');
        continue;
      }
      void (async () => {
        let done = 0; const errors: string[] = [];
        for (const taskId of req.taskIds) {
          const task = collab.tasks.find((x) => x.id === taskId);
          if (!task || task.status === 'done'
            || task.assignee !== req.toMemberId) continue;
          try {
            const r = await takeoverTask(task, { quiet: true });
            if (!r.skipped) done++;
          } catch (e) { errors.push(errText(e)); }
        }
        if (done > 0) {
          void pushEvent('chat', {
            id: uid('chat'),
            text: `${nameOf(req.toMemberId)} 已同意接管，队长已接管 `
              + `${done} 个任务，指派改回队长。`,
          }).catch(() => {});
          pushTeamToast('done', '接管完成',
            `${nameOf(req.toMemberId)} 已同意，已接管 ${done} 个任务。`);
        } else {
          pushTeamToast('warn', '同意了但没接管成',
            errors.length
              ? `接管失败：${errors.join('；')}，可重新发请求。`
              : '任务指派已变化或已完成，未执行接管。');
        }
      })();
    }
    // collab 变化时对账即可（takeoverTask/pushEvent 读最新状态）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collab.takeoverRequests, s.team?.role, s.team?.code, collab.dissolved]);

  // 接管握手队员端：待我回执的请求（未过期）弹窗同意/拒绝
  const [takeoverResponding, setTakeoverResponding] = useState(false);
  const pendingTakeoverForMe = s.team?.role === 'member'
    ? Object.values(collab.takeoverRequests)
      .filter((r) => r.status === 'pending' && r.toMemberId === myId
        && (!r.expiresAt
          || r.expiresAt > nowTick + clockOffsetMs))
      .sort((a, b) => a.seq - b.seq)[0]
    : undefined;
  pendingTakeoverRef.current = !!pendingTakeoverForMe;
  const respondTakeover = async (accept: boolean) => {
    if (!pendingTakeoverForMe || takeoverResponding) return;
    setTakeoverResponding(true);
    try {
      await pushEvent('takeover-response', {
        requestId: pendingTakeoverForMe.requestId, accept,
      });
      s.showNotice(accept
        ? '已同意接管，队长会接手这些任务'
        : '已拒绝接管，任务仍归你');
    } catch (e) {
      setError(`接管回执没发出去：${errText(e)}，再点一次重试`);
    } finally { setTakeoverResponding(false); }
  };

  const createImpl = async () => {
    setError(null);
    const desired = normalizeTeamCode(desiredCode);
    if (desired && !isValidTeamCode(desired)) {
      setError('自定义房间码要 4-12 位字母、数字或连字符（如 TEAM-01），不填则随机生成。');
      return;
    }
    try {
      const r = await api.teamCreate(desired || undefined);
      rosterRoomRef.current = `captain||${r.code}`;
      // 队长也预置自己的 memberId：转让时随 transfer
      // 事件报给接任者 remap 归属，迁移后以此 id 进新房
      let captainMemberId = s.team?.memberId ?? '';
      if (!captainMemberId) {
        try { captainMemberId = localStorage.getItem('memchain-team-member') ?? ''; }
        catch { captainMemberId = ''; }
      }
      if (!captainMemberId) {
        captainMemberId = uid('member');
        try { localStorage.setItem('memchain-team-member', captainMemberId); }
        catch { /* 本次会话内仍由 team 状态保存 */ }
      }
      s.setTeam({
        role: 'captain', code: r.code,
        name: s.team?.name
          || localStorage.getItem('memchain-team-nickname') || undefined,
        memberId: captainMemberId, members: [], seq: 0,
        updatedAt: Date.now(),
      });
      const pub = await publish(r.code).catch((e) => {
        setError(`房间已建，但镜像没发出去：${errText(e)}。点「发布镜像」重试。`);
        return null;
      });
      s.showNotice(pub
        ? `团队已创建，镜像已发布（最近 ${pub.n} 个对话`
          + `${pub.truncated ? '，更早的对话未包含' : ''}），把邀请码发给成员`
        : r.hint || '团队已创建，把邀请码发给成员');
    } catch (e) {
      setError(`建房失败：${errText(e)}`);
    }
  };
  const create = () => run(createImpl, '建房中…');

  const joinImpl = async (override?: { url: string; code: string }) => {
    // 只填 IP 或 IP:端口也认（规范化规则见 api.normalizeCaptainUrl，
    // 真值在 Rust lan::normalize_captain_url）；直邀接受带参直达
    const url = api.normalizeCaptainUrl(override?.url ?? captainUrl);
    const code = normalizeTeamCode(override?.code ?? joinCode);
    if (!url) {
      setError('填队长机地址，如 http://192.168.1.5:17890（队长电脑的局域网 IP + 端口，只填 IP 也行）；也可以只填房间码点「查找并加入」。');
      return false;
    }
    if (!isValidTeamCode(code)) {
      setError('房间码是队长给的 4-12 位字母、数字或连字符（旧房是 6 位数字）。');
      return false;
    }
    setError(null);
    try {
      // memberId 先落本地再加入：加入失败重试沿用同一 id，
      // 不在队长成员名单里多出一个重复的我
      let memberId = s.team?.memberId ?? '';
      if (!memberId) {
        try { memberId = localStorage.getItem('memchain-team-member') ?? ''; }
        catch { memberId = ''; }
      }
      if (!memberId) {
        memberId = `member-${Math.random().toString(36).slice(2, 8)}`;
        try { localStorage.setItem('memchain-team-member', memberId); }
        catch { /* 存不下时本次会话内仍由 team 状态保存 */ }
      }
      // 手动加入带 explicitJoin 清退出墓碑（0.4.19）；
      // 同步循环的自动 mirror 不带，leave 后不复活
      // 手动直连加入带重试（修复D）：网络波动/队长机刚启动
      // 时瞬时失败退避重试，同一 memberId 不重复进名单
      let r: Awaited<ReturnType<typeof api.teamMirror>> | null = null;
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 3 && !r; attempt += 1) {
        if (attempt > 0) {
          await new Promise((res) => setTimeout(res, attempt * 1200));
        }
        try {
          r = await api.teamMirror({
            captainUrl: url, code, since: 0, memberId, explicitJoin: true,
          });
        } catch (e) { lastErr = e; }
      }
      if (!r) throw lastErr instanceof Error ? lastErr : new Error('连接失败');
      try {
        localStorage.setItem('memchain-team-last-join',
          JSON.stringify({ url, code }));
      } catch { /* 预填只是便利 */ }
      // 用旧码别名进房时 pull.code 是当前码，直接落新码
      const codeNow = r.code && isValidTeamCode(r.code) ? r.code : code;
      rosterRoomRef.current = `member|${url}|${codeNow}`;
      roomKeyRef.current = `member|${url}|${codeNow}`;
      goneStreakRef.current = 0;
      s.setTeam({
        role: 'member', code: codeNow, captainUrl: url, memberId,
        name: s.team?.name
          || localStorage.getItem('memchain-team-nickname') || undefined,
        members: r.members, seq: r.seq, updatedAt: Date.now(),
      });
      eventsRef.current = r.events;
      cursorRef.current = r.seq;
      setEvents(r.events);
      s.showNotice('已加入房间并拉取队长镜像');
      return true;
    } catch (e) {
      if (api.teamGoneReason(e) === 'team_banned') {
        setError('你还在这个房间的已移出名单里，暂时进不去：'
          + '让队长在团队页房间席位下方点「解除移出」，'
          + '或队长重新邀请你（会自动解除），再点加入。');
        return false;
      }
      // 连不上核查清单：同 WiFi/队长建房/地址端口之外，
      // 最常见是队长机 Windows 防火墙没放行、校园网/访客
      // WiFi 的 AP 隔离挡设备互访——逐项明说，不让用户瞎试
      setError(`没连上队长机：${errText(e)}。逐项核查：①和队长连同一个 WiFi；`
        + '②队长已建房、地址和端口抄对（队长机地址块可整段复制）；'
        + '③队长电脑弹 Windows 防火墙提示时选「允许访问」并勾专用网络；'
        + '④校园网/访客 WiFi 可能有 AP 隔离挡设备互访，换手机热点大家连同一个再试。');
      return false;
    }
  };
  const join = () => run(async () => { await joinImpl(); }, '连接中…');
  /** 只填房间码查找加入：算慢哈希指纹与附近 peers 的
   * roomHash 匹配，匹配到队长地址自动 join。找不到明说
   * 同 WiFi/队长已开房，手动地址+码入口保留在下方。 */
  const findAndJoin = async () => {
    const code = normalizeTeamCode(joinCode);
    if (!isValidTeamCode(code)) {
      setError('先填房间码（4-12 位字母、数字或连字符，旧房是 6 位数字），再点查找加入。');
      return;
    }
    setError(null);
    const hash = await roomCodeHash(code);
    if (!hash) {
      setError('当前环境算不了房间码指纹（crypto.subtle 不可用，'
        + '用 127.0.0.1 打开忆链可用），改用下方手动填队长机地址+房间码加入。');
      return;
    }
    let list = peers;
    try {
      const r = await api.teamDiscover(
        localStorage.getItem('memchain-team-nickname') || '');
      list = r.peers;
      setPeers(r.peers);
      setDiscoverSelf(r.self);
      setDiscoverHint(r.hint);
      discoverAtRef.current = Date.now();
      setDiscoverAt(discoverAtRef.current);
      setDiscoverState('ok');
    } catch (e) {
      if (api.isTeamDiscoverUnsupported(e)) {
        setError('当前核心版本还不支持按房间码查找（附近发现接口缺席），'
          + '更新核心后可用；现在改用下方手动填队长机地址+房间码加入。');
        return;
      }
      // 发现请求失败时退回上次名单匹配，没有再明说
      if (!list.length) {
        setError(`查找没连上本地服务（${errText(e)}），稍后再试，`
          + '或用下方手动填队长机地址+房间码加入。');
        return;
      }
    }
    const match = list
      .filter((peer) => peer.roomHash && peer.roomHash === hash
        && !isSelfPeer(peer) && peerUrl(peer))
      .sort((a, b) => b.lastSeen - a.lastSeen)[0];
    if (!match) {
      setError('附近没找到这个房间码的房间：确认和队长连同一个 WiFi、'
        + '队长已开房且房间码没填错；校园网/访客 WiFi 的 AP 隔离会挡发现'
        + '和互访，连不上就改用手机热点。也可以用下方手动填队长机地址+房间码加入。');
      return;
    }
    const url = peerUrl(match);
    setCaptainUrl(url);
    s.showNotice(`已找到队长机 ${url}，正在加入…`);
    await joinImpl({ url, code });
  };
  /** 接受好友直邀：已在同一房间直接清掉；在别的房间先退出
   * 再接受（不静默把人从当前房间拽走）；加入成功才清邀请，
   * 失败保留可重试。 */
  const acceptInvite = async (inv: TeamInvite) => {
    const team = useAppStore.getState().team;
    if (team && team.code === inv.code
      && (team.role === 'captain'
        || api.normalizeCaptainUrl(team.captainUrl ?? '') === inv.captainUrl)) {
      await api.teamInviteDismiss(inv.id).catch(() => {});
      setInvites((prev) => prev.filter((x) => x.id !== inv.id));
      s.showNotice('你已经在这个房间里了');
      s.setPanel('team');
      return;
    }
    if (team) {
      s.showNotice('你已在另一个房间，先退出当前房间再接受邀请');
      return;
    }
    setCaptainUrl(inv.captainUrl);
    setJoinCode(inv.code);
    const ok = await joinImpl({ url: inv.captainUrl, code: inv.code });
    if (ok) {
      await api.teamInviteDismiss(inv.id).catch(() => {});
      setInvites((prev) => prev.filter((x) => x.id !== inv.id));
      // 接受组队邀请自动跳转房间（0.4.69 Avery）
      s.setPanel('team');
      pushTeamToast('done', '已进入房间',
        `已加入 ${inv.fromName} 的房间（房间码 ${inv.code}）`);
    }
  };
  const dismissInvite = async (inv: TeamInvite) => {
    await api.teamInviteDismiss(inv.id).catch(() => {});
    setInvites((prev) => prev.filter((x) => x.id !== inv.id));
    s.showNotice(`已忽略 ${inv.fromName} 的组队邀请`);
  };

  /** 手动刷新：按 seq 游标增量拉（平时长轮询自动实时同步） */
  const refreshImpl = async () => {
    const team = useAppStore.getState().team;
    if (!team) return;
    const keyAtCall =
      `${team.role}|${team.captainUrl ?? ''}|${team.code}`;
    setError(null);
    try {
      const since = cursorRef.current;
      const r = team.role === 'captain'
        ? await api.teamPull(team.code, since)
        : await api.teamMirror({
          captainUrl: team.captainUrl ?? '', code: team.code,
          since, memberId: team.memberId ?? 'member',
        });
      if (!applyPull(r, since === 0, keyAtCall)) {
        s.showNotice('已切换房间，旧房同步结果已丢弃');
        return;
      }
      s.showNotice('已同步到最新');
    } catch (e) {
      setError(team.role === 'captain'
        ? `房间读不到了：${errText(e)}。确认本地服务已启动后再刷新；房间与邀请码重启后仍保留。`
        : `同步失败：${errText(e)}。队长机可能已关软件，等队长打开软件后用原邀请码再同步。`);
    }
  };
  const refresh = () => run(refreshImpl, '同步中…');

  const republishImpl = async () => {
    if (!s.team) return;
    setError(null);
    try {
      const kind = s.team.role === 'captain' ? 'snapshot' : 'member-snapshot';
      const pub = await publish(s.team.code, kind);
      s.showNotice(kind === 'snapshot'
        ? `镜像已更新发布（最近 ${pub.n} 个对话`
          + `${pub.truncated ? '，更早的对话未包含' : ''}），成员实时可见`
        : `我的工作区已发布（最近 ${pub.n} 个对话），队长可只读查看`);
    } catch (e) {
      setError(`镜像没发出去：${errText(e)}`);
    }
  };
  const republish = () => run(republishImpl, '发布中…');

  /** 队长拆分主对话：本机建子对话 + 分派事件（指派人+状态） */
  const assignTaskImpl = async () => {
    if (!s.team || s.team.role !== 'captain' || !taskTitle.trim()) return;
    const sentTitle = taskTitle.trim();
    setError(null);
    try {
      const parent = useAppStore.getState().sessions.find(
        (x) => x.id === (parentSessionId || s.activeId));
      let childId = '';
      if (assignee && assignee !== CAPTAIN_ID && !rosterMembers.includes(assignee)) throw new Error('指派的队员已不在房间，重新选人');
      if (existingChildId && useAppStore.getState().sessions.find((x) => x.id === existingChildId)?.parent === parent?.id) {
        childId = existingChildId;
      } else if (parent) {
        const child = await api.createSession(sentTitle, parent.id);
        childId = child.id; setExistingChildId(child.id); // 失败重试复用，不产生孤儿对话
        await s.refreshSessions();
      }
      // 同一子对话已分派过：不再建第二条任务（改派走任务
      // 列表/右键菜单），防两名队员同时控制同一对话
      const already = childId
        ? collab.tasks.find((t) => t.childSessionId === childId) : undefined;
      if (already) {
        throw new Error(
          `这个子对话已分派给 ${nameOf(already.assignee) || '未指派'}，改派在任务列表里选人`);
      }
      // taskId 与子对话绑定确定性生成：响应丢失重试/右键再分
      // 同一对话都落到同一任务，core 幂等去重不重复入列
      const taskId = childId ? `task-${childId}` : uid('task');
      if (childId) bindTaskSession(taskId, childId);
      // 分配前强制发布含子对话+主对话的快照：队员
      // ensureTaskSession 按 childSessionId 从快照导入
      // 内容；发布失败中止分配，不发只有标题的任务。
      await publish(s.team.code, 'snapshot', false,
        [childId, parent?.id ?? ''].filter(Boolean));
      // 发布后复检（0.4.17）：期间指派人退出/房间解散
      // 不再发任务假报分派成功
      {
        const fresh = freshTaskForPush(taskId);
        if (fresh.st.dissolved) throw new Error('房间已解散，分派中止');
        if (assignee && assignee !== CAPTAIN_ID
          && !fresh.roster.includes(assignee)) {
          throw new Error('指派的队员已不在房间，分派中止，重新选人');
        }
      }
      const pushed = await pushEventDetailed('task', {
        taskId, title: sentTitle, assignee,
        parentSessionId: parent?.id ?? '',
        parentSessionTitle: parent?.title ?? '',
        childSessionId: childId, at: Date.now(),
      }, taskId);
      if (pushed.deduped) {
        // 撞幂等键假成功（0.4.19）：事件没新入列，房间
        // 里是旧任务。拉最新事件复检 assignee，不同就
        // 改发 reassign 到本次指派人，复检不到就报错，
        // 不乐观更新假报已分派。
        const teamNow = useAppStore.getState().team;
        if (teamNow?.role === 'captain') {
          const r = await api.teamPull(
            teamNow.code, cursorRef.current).catch(() => null);
          if (r) applyPull(r, false,
            `captain||${teamNow.code}`);
        }
        const freshExisting = freshTaskForPush(taskId);
        const existing = freshExisting.task;
        if (!existing) {
          throw new Error(
            '分派撞了幂等键且房间里查不到原任务，没分派成功，刷新后再试');
        }
        if (existing.status === 'done') {
          throw new Error('这个子对话的任务已完成，不能再分派');
        }
        if (existing.assignee !== assignee) {
          if (!assignee) {
            throw new Error(
              `这个子对话已分派给 ${nameOf(existing.assignee) || '未指派'}，改派在任务列表里选人`);
          }
          // 同意门控（归约层同口径）：原指派人在线未同意时
          // 改派不生效，明示中止不假报已分派
          const gate = takeoverGateReason(freshExisting.st,
            existing, assignee, Date.now() + clockOffsetRef.current);
          if (gate) {
            throw new Error(`${gate}；这个子对话仍归`
              + `${nameOf(existing.assignee)}，未改派`);
          }
          await pushEvent('reassign', { taskId, assignee });
        }
      }
      setTaskTitle((cur) => (cur.trim() === sentTitle ? '' : cur));
      setExistingChildId('');
      s.showNotice(assignee
        ? `已分派给 ${nameOf(assignee)}，已提示开多智能体并行、结论汇总队长`
        : '任务已分派（未指派，队员可认领）');
    } catch (e) {
      setError(`分派失败：${errText(e)}`);
    }
  };
  const assignTask = () => run(assignTaskImpl, '分派中…');

  /** 聊天附件选择（第3轮）：图片先压到上限内（最长边
   * 1280、JPEG），文件超 180KB 明说改走任务对话附件。 */
  const pickChatAttachment = async (file: File) => {
    try {
      let attachment: TeamChatAttachment;
      if (file.type.startsWith('image/')) {
        const url = URL.createObjectURL(file);
        try {
          const img = await new Promise<HTMLImageElement>((res, rej) => {
            const el = new Image();
            el.onload = () => res(el);
            el.onerror = () => rej(new Error('图片读不出来'));
            el.src = url;
          });
          const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(img.width * scale));
          canvas.height = Math.max(1, Math.round(img.height * scale));
          canvas.getContext('2d')?.drawImage(img, 0, 0,
            canvas.width, canvas.height);
          let dataUrl = canvas.toDataURL('image/jpeg', 0.82);
          if (dataUrl.length > CHAT_ATTACHMENT_MAX_BYTES * 4 / 3) {
            dataUrl = canvas.toDataURL('image/jpeg', 0.6);
          }
          const size = Math.round(dataUrl.length * 3 / 4);
          if (size > CHAT_ATTACHMENT_MAX_BYTES) {
            throw new Error('图片压缩后仍超过 180KB，裁小一点再发');
          }
          attachment = { name: file.name, kind: 'image', size, dataUrl };
        } finally { URL.revokeObjectURL(url); }
      } else {
        if (file.size > CHAT_ATTACHMENT_MAX_BYTES) {
          throw new Error(
            `文件 ${(file.size / 1024).toFixed(0)}KB 超过聊天附件上限 180KB，`
            + '大文件放进任务对话附件随分配走，或压缩后再发');
        }
        const dataUrl = await new Promise<string>((res, rej) => {
          const reader = new FileReader();
          reader.onload = () => res(String(reader.result ?? ''));
          reader.onerror = () => rej(new Error('文件读不出来'));
          reader.readAsDataURL(file);
        });
        attachment = { name: file.name, kind: 'file',
          size: file.size, dataUrl };
      }
      if (!sanitizeChatAttachment(attachment)) {
        throw new Error('这个附件格式队伍聊天不支持，换图片或普通文件再试');
      }
      setChatAttachment(attachment);
    } catch (e) {
      setError(errText(e));
    }
  };

  /** 队伍聊天：本地回显先上屏，事件回流按 id 对账；失败保留可重试 */
  const sendChat = async (retry?: TeamChatMsg) => {
    const text = (retry?.text ?? chatText).trim();
    const attachment = retry?.attachment ?? chatAttachment ?? undefined;
    if ((!text && !attachment) || !s.team) return;
    // 同文本在途防重复（连按回车）；重试走原 id 不受此限
    if (!retry) {
      if (sendingChatRef.current.has(text)) return;
      sendingChatRef.current.add(text);
    }
    const msg: TeamChatMsg = retry
      ? { ...retry, pending: true, failed: false }
      : {
        seq: 0, id: uid('chat'), from: myId, text, attachment,
        at: Date.now(), pending: true,
      };
    setPendingChat((prev) => [
      ...prev.filter((m) => m.id !== msg.id), msg]);
    if (!retry) { setChatText(''); setChatAttachment(null); }
    try {
      await pushEvent('chat',
        { id: msg.id, text, ...(attachment ? { attachment } : {}) },
        msg.id);
      // 成功后等长轮询回流对账移除 pending；队长本机回流同样走事件
    } catch (e) {
      setPendingChat((prev) => prev.map(
        (m) => (m.id === msg.id ? { ...m, pending: false, failed: true } : m)));
      setError(`聊天没发出去：${errText(e)}。点消息旁「重试」再发。`);
    } finally {
      if (!retry) sendingChatRef.current.delete(text);
    }
  };

  const setTaskStatus = async (task: TeamTask, status: TeamTaskStatus) => {
    try {
      await pushEvent('task-status', { taskId: task.id, status });
    } catch (e) {
      setError(`状态没同步出去：${errText(e)}`);
    }
  };

  /** 队员在自己任务下建子对话分工：本机子对话 + subtask 事件。
   * 父任务本机对话还没建时先建（子对话真挂在任务对话下，
   * 不建顶层孤儿）；事件发送失败保留草稿重试复用。 */
  const addSubtask = async (task: TeamTask) => {
    const title = subtaskTitle.trim();
    if (!title) return;
    setError(null);
    try {
      // push 前复检父任务仍归本人（0.4.19）：父任务已被
      // 改派/接管/解散时归约层会丢弃 subtask 事件，旧版
      // 照样报「子任务已建」假成功、子对话成孤儿
      const checkParent = () => {
        const fresh = freshTaskForPush(task.id);
        if (!fresh.task) {
          throw new Error('父任务已不在当前房间，子任务没建');
        }
        if (fresh.st.dissolved) {
          throw new Error('房间已解散，子任务没建');
        }
        if (fresh.task.assignee !== myId) {
          throw new Error(fresh.task.assignee
            ? '父任务刚已改派给别人，子任务没建（建了也会被房间丢弃）'
            : '父任务还没指派给任何人，先认领/等队长指派再建子任务');
        }
        if (fresh.task.status === 'done') {
          throw new Error('父任务已完成，不再建子任务');
        }
      };
      checkParent();
      let parentLocal = effectiveTaskSessions[task.id];
      if (!parentLocal
        || !useAppStore.getState().sessions.some((x) => x.id === parentLocal)) {
        parentLocal = await ensureTaskSession(task);
      }
      const draft = subtaskDraftRef.current;
      const reuse = draft && draft.parentTaskId === task.id
        && draft.title === title
        && useAppStore.getState().sessions.some((x) => x.id === draft.childId)
        ? draft : null;
      const childId = reuse?.childId
        ?? (await api.createSession(title, parentLocal)).id;
      const subId = reuse?.subId ?? `sub-${childId}`;
      subtaskDraftRef.current = {
        parentTaskId: task.id, title, subId, childId,
      };
      bindTaskSession(subId, childId);
      await s.refreshSessions();
      checkParent();
      await pushEvent('subtask', {
        subId, parentTaskId: task.id, title, assignee: myId,
        childSessionId: childId, at: Date.now(),
      }, subId);
      // 立即发布含子对话的快照（0.4.19）：旧版只靠自动
      // 快照，队长改派/接管父任务时子任务对话内容还没
      // 到队长手里，交接只有标题。发布失败不回滚事件，
      // 明说内容待自动快照补发。
      let snapNote = '';
      const teamNow = useAppStore.getState().team;
      if (teamNow) {
        try {
          await publish(teamNow.code,
            teamNow.role === 'captain' ? 'snapshot' : 'member-snapshot',
            false, [childId, parentLocal]);
        } catch {
          snapNote = '；子对话内容快照没发出去，自动快照会补发';
        }
      }
      subtaskDraftRef.current = null;
      setSubtaskTitle('');
      setSubtaskFor(null);
      s.showNotice(`子任务已建，子对话已在本机创建${snapNote}`);
    } catch (e) {
      setError(`子任务没建起来：${errText(e)}。再点「建子任务」会复用已建子对话重试，不会重复建。`);
    }
  };

  /** 确保任务在本机有子对话并回 id：已有绑定且对话还在就
   * 复用。任务带 childSessionId 时按它从队长快照（或
   * 创建者队员快照）导入对话内容（消息+记忆节点），
   * 不再只建一个同名空对话——分配/改派/接管交接的是
   * 内容。快照里还没有该对话时报错等同步，不建空对话
   * 冒充已交接（建了绑定后快照到了也不会再导入）。
   * 无 childSessionId 的旧任务才新建子对话挂主对话下。
   * 同任务并发调用合并为一次（自动导入与用户点「接受
   * 并打开」/开始任务并发时，旧版两路都见无绑定、各导入
   * 一份重复对话）。 */
  const ensureInFlightRef = useRef(new Map<string, Promise<string>>());
  const ensureTaskSession = (task: TeamTask): Promise<string> => {
    const flying = ensureInFlightRef.current.get(task.id);
    if (flying) return flying;
    const p = ensureTaskSessionImpl(task)
      .finally(() => ensureInFlightRef.current.delete(task.id));
    ensureInFlightRef.current.set(task.id, p);
    return p;
  };
  const ensureTaskSessionImpl = async (task: TeamTask): Promise<string> => {
    const bound = effectiveTaskSessions[task.id];
    const boundSession = bound
      ? useAppStore.getState().sessions.find((x) => x.id === bound) : undefined;
    // 候选进度先挑好（队长快照精确版 vs 队员快照交接版，
    // 选最新有消息、节点并集，见 pickTaskSnapshotSession）：
    // 已绑定不再短路——改派交接的新进度比本机绑定版新时
    // 导入新副本改绑，旧版短路返回会让新进度永远进不来。
    let snapSession: TeamSnapshotSession | undefined;
    if (task.childSessionId) {
      const captainExact = (collab.captainSnapshot?.sessions ?? [])
        .filter((x) => x.id === task.childSessionId)
        .sort((a, b) => b.updated - a.updated)
        .find((x) => x.messages.length > 0)
        ?? (collab.captainSnapshot?.sessions ?? [])
          .find((x) => x.id === task.childSessionId);
      const memberSessions = Object.values(collab.memberSnapshots)
        .flatMap((snap) => snap.sessions);
      const memberPick = pickTaskSnapshotSession(memberSessions, task)
        ?? undefined;
      // 内容判新旧（条数+末条包含），不比跨机 updated：
      // 时钟偏差时旧版会选到进度少的那份（0.4.19）
      snapSession = memberPick && captainExact
        ? (sessionHasMoreProgress(memberPick, captainExact)
          || captainExact.messages.length === 0
          ? memberPick : captainExact)
        : memberPick ?? captainExact;
    }
    if (bound && boundSession) {
      if (!snapSession) return bound;
      const importKey = `${s.team?.captainUrl ?? ''}|${s.team?.code ?? ''}`
        + `|${snapSession.id}|${snapSession.updated}`;
      const alreadyImported = imported.has(importKey);
      if (!shouldImportBoundProgress({
        boundUpdated: boundSession.updated,
        snapshotUpdated: snapSession.updated,
        snapshotMessages: snapSession.messages.length,
        importedUpdated: alreadyImported ? snapSession.updated : 0,
        boundSession: boundSession.loaded ? boundSession : null,
        snapshotSession: snapSession,
      })) return bound;
      // 有更新进度：走下面导入新副本改绑（旧副本保留不删）
    }
    let parentLocalId: string | undefined;
    if (task.parentTaskId) {
      const parentTask = collab.tasks.find((t) => t.id === task.parentTaskId);
      if (parentTask) parentLocalId = await ensureTaskSession(parentTask);
    } else if (task.parentSessionId
      && useAppStore.getState().sessions.some((x) => x.id === task.parentSessionId)) {
      parentLocalId = task.parentSessionId;
    } else if (task.parentSessionId && collab.captainSnapshot) {
      const snap = collab.captainSnapshot.sessions
        .find((x) => x.id === task.parentSessionId);
      if (snap) {
        parentLocalId = await importMirrorImpl(snap) ?? undefined;
      }
    }
    if (task.childSessionId) {
      if (snapSession) {
        const importedId = await importMirrorImpl(snapSession, {
          parentLocalId, title: task.title,
        });
        if (!importedId) {
          throw new Error(
            '任务对话内容导入中断，点「建子对话做任务」重试会从断点续上');
        }
        bindTaskSession(task.id, importedId);
        await s.refreshSessions();
        return importedId;
      }
      if (bound && boundSession) return bound;
      // 队长本机子对话已删且快照也没有：内容确实没了，
      // 新建空对话继续（队长自己的任务不卡死）
      const iAmCaptainOwner = s.team?.role === 'captain'
        && task.createdBy === CAPTAIN_ID;
      if (!iAmCaptainOwner) {
        throw new Error(
          '队长快照里还没有这个任务对话的内容（可能还没同步到），'
          + '等几秒再打开；一直没有就让队长在任务列表改派一次，'
          + '会强制发布含该对话的快照');
      }
    }
    const created = await api.createSession(task.title, parentLocalId);
    bindTaskSession(task.id, created.id);
    if (task.parentSessionTitle) {
      await api.patchSession(created.id, {
        goal: `团队任务（主对话：${task.parentSessionTitle}）`,
      }).catch(() => {});
    }
    await s.refreshSessions();
    return created.id;
  };

  /** 队员开始做分派任务：本机建子对话（或打开已建的）+ 状态进行中 */
  const startTask = async (task: TeamTask) => {
    setError(null);
    try {
      const localId = await ensureTaskSession(task);
      if (task.status !== 'doing') await setTaskStatus(task, 'doing');
      if (s.team?.role === 'member') {
        void publish(s.team.code, 'member-snapshot').catch(() => {});
      }
      s.setPanel(null);
      await s.selectSession(localId);
    } catch (e) {
      setError(`任务子对话没打开：${errText(e)}`);
    }
  };

  // ---- 0.4.69 分配到达自动化（Avery）----
  // 队长分配对话：自动导入进我的对话列表（左栏带
  // 「队长分配」标记），顶部蓝色小弹窗确认，接受自动
  // 跳转该对话（草稿按对话保存，切走不丢，Composer 口径）。
  const seenAssignRef = useRef<Set<string>>((() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(
        'memchain-team-seen-assign') || '[]'));
    } catch { return new Set<string>(); }
  })());
  const assignImportingRef = useRef<Set<string>>(new Set());
  const openAssignedTask = async (task: TeamTask) => {
    try {
      const localId = await ensureTaskSession(task);
      s.setPanel(null);
      await s.selectSession(localId);
    } catch (e) {
      pushTeamToast('warn', '分配对话还没同步到',
        `${errText(e)}；等几秒再点，或让队长改派一次强制同步`,
        { sticky: true, actionLabel: '重试打开',
          onAction: () => void openAssignedTask(task) });
    }
  };
  useEffect(() => {
    if (!s.team || s.team.role !== 'member' || !myId) return;
    const mine = collab.tasks.filter(
      (x) => x.assignee === myId && x.status !== 'done');
    const mineIds = new Set(mine.map((x) => x.id));
    // 任务离开我（改派走）后摘掉已见，再分配回来会再提醒
    let seenChanged = false;
    for (const id of [...seenAssignRef.current]) {
      if (!mineIds.has(id)) {
        seenAssignRef.current.delete(id); seenChanged = true;
      }
    }
    for (const task of mine) {
      const bound = effectiveTaskSessions[task.id];
      if (!bound && !assignImportingRef.current.has(task.id)) {
        assignImportingRef.current.add(task.id);
        void ensureTaskSession(task)
          .catch(() => { /* 快照未到：下轮 collab 变化重试 */ })
          .finally(() => assignImportingRef.current.delete(task.id));
      }
      if (!seenAssignRef.current.has(task.id)) {
        seenAssignRef.current.add(task.id); seenChanged = true;
        pushTeamToast('assign', '队长分配了对话给你',
          `「${task.title}」已进你的对话列表。建议开多智能体三路并行，结论汇总给队长`,
          { sticky: true, actionLabel: '接受并打开',
            onAction: () => void openAssignedTask(task) });
      }
    }
    if (seenChanged) {
      try {
        localStorage.setItem('memchain-team-seen-assign',
          JSON.stringify([...seenAssignRef.current]));
      } catch { /* 本会话已见集合仍生效 */ }
    }
    // ensure/open 闭包随渲染更新，靠任务/绑定变化触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collab.tasks, effectiveTaskSessions, myId, s.team?.code]);

  // Skill 确认接受/拒绝：接受后作用域生效（effect 按
  // 决定重跑）并自动跳转我的任务对话；无任务跳房间页
  const acceptSkillConfirm = () => {
    if (!skillConfirm) return;
    saveSkillDecision(skillConfirm.sig, 'accepted');
    setSkillConfirm(null);
    setSkillDecisionTick((n) => n + 1);
    const mine = collab.tasks.find(
      (x) => x.assignee === myId && x.status !== 'done');
    if (mine) void openAssignedTask(mine);
    else s.setPanel('team');
  };
  const rejectSkillConfirm = () => {
    if (!skillConfirm) return;
    saveSkillDecision(skillConfirm.sig, 'rejected');
    setSkillConfirm(null);
    setSkillDecisionTick((n) => n + 1);
    pushTeamToast('system', '已拒绝队长 Skill',
      '这次分配的 Skill 不会启用，你自己的 Skill 照常可用；队长重新分配时会再确认');
  };

  // 其他自动化小通知（不打断）：任务完成（队长侧）、
  // 队员上线/离线、房间解散/重开。首帧只记基线不弹。
  const autoPrevRef = useRef<{
    status: Record<string, string>; online: Record<string, boolean>;
    dissolved: boolean | null;
  }>({ status: {}, online: {}, dissolved: null });
  useEffect(() => {
    if (!s.team) return;
    const prev = autoPrevRef.current;
    const first = prev.dissolved === null;
    if (!first && s.team.role === 'captain') {
      for (const task of collab.tasks) {
        if (prev.status[task.id] && prev.status[task.id] !== 'done'
          && task.status === 'done' && task.assignee !== myId) {
          pushTeamToast('done', '任务已完成',
            `${nameOf(task.assignee)} 完成了「${task.title}」`,
            { actionLabel: '去房间看',
              onAction: () => s.setPanel('team') });
        }
      }
    }
    if (!first) {
      for (const id of rosterMembers) {
        if (!id || id === myId) continue;
        const on = id === CAPTAIN_ID
          ? true
          : isOnline(collab.profiles, id, nowTick, clockOffsetMs);
        if (prev.online[id] !== undefined && prev.online[id] !== on) {
          pushTeamToast(on ? 'done' : 'system',
            on ? '队员上线' : '队员离线',
            `${nameOf(id)} ${on ? '已上线，可以分配任务了' : '已离线，任务可接管或改派'}`);
        }
        prev.online[id] = on;
      }
      if (prev.dissolved !== collab.dissolved) {
        pushTeamToast(collab.dissolved ? 'warn' : 'done',
          collab.dissolved ? '房间已解散' : '房间已重开',
          collab.dissolved
            ? '团队任务对话已变灰，内容保留在本机'
            : '可以继续组队分配了',
          { actionLabel: '去房间看', onAction: () => s.setPanel('team') });
      }
    } else {
      for (const id of rosterMembers) {
        if (id && id !== myId) {
          prev.online[id] = id === CAPTAIN_ID
            || isOnline(collab.profiles, id, nowTick, clockOffsetMs);
        }
      }
    }
    prev.status = Object.fromEntries(
      collab.tasks.map((x) => [x.id, x.status]));
    prev.dissolved = collab.dissolved;
    // nowTick 每 5 秒一跳只在团队页；在线判定随 profiles 变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [collab.tasks, collab.profiles, collab.dissolved, s.team?.code]);

  /** 队长转让：发 transfer 事件，等对方接任广播新房间 */
  const transferCaptain = async () => {
    if (!transferTo) return;
    setError(null);
    try {
      const team = useAppStore.getState().team;
      let captainMemberId = team?.memberId ?? '';
      if (!captainMemberId) {
        try { captainMemberId = localStorage.getItem('memchain-team-member') ?? ''; }
        catch { captainMemberId = ''; }
      }
      if (!captainMemberId) {
        captainMemberId = uid('member');
        try { localStorage.setItem('memchain-team-member', captainMemberId); }
        catch { /* 本次会话内仍由 team 状态保存 */ }
      }
      if (team && team.memberId !== captainMemberId) {
        s.setTeam({ ...team, memberId: captainMemberId });
      }
      await pushEvent('transfer', {
        toMemberId: transferTo, captainMemberId, at: Date.now(),
      });
      s.showNotice(
        `已请 ${nameOf(transferTo)} 接任队长，`
        + '对方点「接任队长」后全队自动切到新队长机');
      setTransferTo('');
    } catch (e) {
      setError(`转让没发出去：${errText(e)}`);
    }
  };

  /** 接任队长：意图落盘 -> 本机建新房（确定性幂等键，
   * 响应丢失重试同码）-> 重放旧房状态 -> 发布镜像 ->
   * 向旧房间广播新地址/邀请码（确定性 clientEventId，
   * 广播响应丢失重试不重复入列）。任一步失败重试都落
   * 回同一间新房，不再建第二间把全队劈成两半。 */
  const acceptTransfer = async () => {
    const team = s.team;
    if (!team || team.role !== 'member') return;
    const pending = collab.pendingTransfer;
    if (!pending || pending.toMemberId !== (team.memberId ?? '')) {
      // 广播已落地但本机没切队长态（响应丢失）：迁移
      // effect 会按意图认领，这里不重复接任建房
      if (collab.transferAccept?.fromMemberId === (team.memberId ?? '')) {
        s.showNotice('接任广播已发出，正在切到新队长机房间');
        return;
      }
      setError('没有待接任的转让（可能已被队长撤销或已接任）');
      return;
    }
    setError(null);
    try {
      const lan = await api.teamLanAddress();
      const url = lan.addresses[0]?.url;
      if (!url) {
        setError('没检测到本机局域网地址，接任后队员连不上：先连 WiFi 再重试。');
        return;
      }
      const memberId = team.memberId ?? '';
      const prevIntent = loadTransferIntent();
      const intent: TransferIntent = prevIntent
        && prevIntent.oldCode === team.code
        && prevIntent.memberId === memberId
        && prevIntent.pendingSeq === pending.seq
        ? { ...prevIntent, captainUrl: url }
        : {
          oldCode: team.code, memberId, pendingSeq: pending.seq,
          idempotencyKey: transferIdempotencyKey(
            team.code, pending.seq, memberId),
          newCode: '', captainUrl: url, at: Date.now(),
        };
      saveTransferIntent(intent);
      // api.teamCreate 签名不带幂等键，走通用 api 同一路由
      const created = await api.api<{ code?: string }>(
        '/api/team/create', {
          method: 'POST',
          body: JSON.stringify({
            idempotencyKey: intent.idempotencyKey,
          }),
          timeoutMs: 15_000,
        });
      const newCode = String(created.code ?? '');
      if (!isValidTeamCode(newCode)) {
        throw new Error('建房没回邀请码，稍后重试接任（会落回同一间房）');
      }
      saveTransferIntent({ ...intent, newCode });
      // 接任重放旧房协同状态到新房（任务/聊天/公告/
      // 资料，归属 remap，幽灵/banned 收尾）：不重放全队
      // 进空房。重放事件确定性 id，同房重试不重复入列。
      const replay = buildTransferReplay(eventsRef.current, {
        oldCaptainMemberId: pending.captainMemberId ?? '',
        newCaptainMemberId: memberId,
      });
      for (const ev of replay) {
        await api.teamPush({
          code: newCode, type: ev.type, payload: ev.payload,
          memberId: ev.memberId, clientEventId: ev.clientEventId,
        });
      }
      await publish(newCode);
      await pushEvent('transfer-accept', {
        fromMemberId: memberId, captainUrl: url, code: newCode,
        at: Date.now(),
      }, `transfer-accept:${team.code}:${pending.seq}:${memberId}`);
      handledTransferRef.current = `${team.code}|self|${newCode}`;
      rosterRoomRef.current = `captain||${newCode}`;
      saveTransferIntent(null);
      s.setTeam({
        role: 'captain', code: newCode, name: team.name,
        memberId: team.memberId, members: [], seq: 0,
        updatedAt: Date.now(),
      });
      s.showNotice('你已接任队长，全队正在自动切到你的房间');
    } catch (e) {
      setError(`接任失败：${errText(e)}。重试接任会落回同一间新房，不会重复建房。`);
    }
  };

  /** 成员把镜像对话导入本机：新会话 + 消息 + 记忆节点（父链
   * 重映射）。回本机会话 id（任务子对话挂父级用）；已导入
   * 过回持久映射里的 id，映射丢失/对话已删回 null 不冒充。
   * 同 importKey 并发合并：旧版两路并发都在 createSession
   * 前查不到进度、各建一份重复对话。 */
  const importInFlightRef = useRef(
    new Map<string, Promise<string | null>>());
  const importMirrorImpl = (
    snap: TeamSnapshotSession,
    opts?: { parentLocalId?: string; title?: string },
  ): Promise<string | null> => {
    const key = `${s.team?.captainUrl ?? ''}|${s.team?.code ?? ''}`
      + `|${snap.id}|${snap.updated}`;
    const flying = importInFlightRef.current.get(key);
    if (flying) return flying;
    const p = importMirrorOnce(snap, opts)
      .finally(() => importInFlightRef.current.delete(key));
    importInFlightRef.current.set(key, p);
    return p;
  };
  const importMirrorOnce = async (
    snap: TeamSnapshotSession,
    opts?: { parentLocalId?: string; title?: string },
  ): Promise<string | null> => {
    const importKey = `${s.team?.captainUrl ?? ''}|${s.team?.code ?? ''}`
      + `|${snap.id}|${snap.updated}`;
    const readImportMap = (): Record<string, string> => {
      try {
        return JSON.parse(
          localStorage.getItem('memchain-team-imported-map') || '{}');
      } catch { return {}; }
    };
    if (imported.has(importKey)) {
      const mapped = readImportMap()[importKey];
      if (mapped && useAppStore.getState().sessions
        .some((x) => x.id === mapped)) return mapped;
      // 已导入的对话被删/映射丢失：任务交接路径允许
      // 重新导入内容，手动镜像导入仍回 null 不重复建
      if (!opts) return null;
    }
    setError(null);
    try {
      let prog = importProgress.current.get(importKey);
      if (!prog) {
        const created = await api.createSession(
          opts?.title ?? `${snap.title}（团队镜像）`,
          opts?.parentLocalId);
        prog = {
          sessionId: created.id, msgIndex: 0, nodeIndex: 0,
          idMap: new Map(),
        };
        importProgress.current.set(importKey, prog);
        if (snap.goal) await api.patchSession(created.id, { goal: snap.goal });
      }
      // 附件本体落回本机工作区同路径（第3轮）：路径先过
      // 安全校验防快照伪造 ../ 写出工作区；写失败不挡
      // 对话导入，完成后明说哪些没落下。
      const fileNotes: string[] = [];
      if (snap.files?.length) {
        const ws = useAppStore.getState().health?.workspace;
        for (const f of snap.files) {
          if (!ws || !isSafeTeamFilePath(f.path) || !f.dataUrl) {
            fileNotes.push(f.name || f.path);
            continue;
          }
          try {
            const saved = await api.writeFileBase64(
              `${ws}/${f.path}`, f.dataUrl);
            if (!saved.bytes) fileNotes.push(f.name || f.path);
          } catch { fileNotes.push(f.name || f.path); }
        }
      }
      if (snap.filesOmitted?.length) {
        fileNotes.push(...snap.filesOmitted.map((n) => `${n}（太大未随快照）`));
      }
      for (; prog.msgIndex < snap.messages.length; prog.msgIndex++) {
        const m = snap.messages[prog.msgIndex];
        await api.postMessage(prog.sessionId, m.role, m.text, m.meta ?? '团队镜像');
      }
      for (; prog.nodeIndex < snap.nodes.length; prog.nodeIndex++) {
        const n = snap.nodes[prog.nodeIndex];
        const node = await api.createNode({
          sessionId: prog.sessionId, title: n.title, body: n.body,
          kind: n.kind, tags: n.tags, keys: n.keys, layer: n.layer,
          score: n.score,
          parent: n.parent ? prog.idMap.get(n.parent) ?? null : null,
        });
        prog.idMap.set(n.id, node.id);
      }
      importProgress.current.delete(importKey);
      await s.refreshSessions();
      markImported(importKey);
      try {
        const map = readImportMap();
        map[importKey] = prog.sessionId;
        const keys = Object.keys(map).slice(-200);
        localStorage.setItem('memchain-team-imported-map',
          JSON.stringify(Object.fromEntries(keys.map((k) => [k, map[k]]))));
      } catch { /* 映射存不下只影响子对话挂父级 */ }
      s.showNotice(`「${snap.title}」已导入本机（${snap.messages.length} 条消息、${snap.nodes.length} 个记忆节点${snap.files?.length ? `、${snap.files.length - fileNotes.filter((n) => !n.includes('太大')).length} 个附件` : ''}）${fileNotes.length ? `；附件没落下：${fileNotes.join('、')}，让对方压缩后重发或改派一次` : ''}`);
      return prog.sessionId;
    } catch (e) {
      // 进度保留：再点导入从断点续，不新建半截对话
      setError(`导入中断：${errText(e)}。再点「导入到本机」会从断点续上，不会重复。`);
      return null;
    }
  };
  const importMirror = (snap: TeamSnapshotSession) =>
    run(async () => {
      setImportingId(snap.id);
      try { await importMirrorImpl(snap); } finally { setImportingId(null); }
    }, '导入中…');

  const leave = () => {
    // await leave 落地再退本机（0.4.17）：旧版发完不等
    // 就退，队长机没收到时成员占五排名额成幽灵、队长
    // 退出删房失败也假报已退。带超时，失败保留房间态
    // 与确认按钮重试；房间已不存在/已被移出视为已退。
    void run(async () => {
      // 先停同步循环/心跳/自动快照再发 leave（0.4.19）：
      // 在途长轮询与心跳的自动补 join 会把已退出的人
      // 拉回房间占席位；队长机另有退出墓碑兜底
      leavingRef.current = true;
      setSyncLive(false);
      try {
        await Promise.race([
          pushEvent('leave', {}),
          new Promise<never>((_, reject) => setTimeout(
            () => reject(new Error('等队长机确认超时')), 8_000)),
        ]);
      } catch (e) {
        if (!api.teamGoneReason(e)) {
          // 退出失败恢复同步循环（roomKey 未变，靠心跳/
          // 长轮询 effect 依赖不变不会自重启，手动刷新
          // 一轮并清标记让后续心跳继续）
          leavingRef.current = false;
          setSyncEpoch((n) => n + 1);
          setError(`退出没同步到队长机：${errText(e)}。`
            + '你还在房间里，确认同一 WiFi 后点「确认退出」重试。');
          return;
        }
      }
      leavingRef.current = false;
      s.setTeam(null);
      setEvents([]);
      eventsRef.current = [];
      cursorRef.current = 0;
      roomKeyRef.current = '';
      setPendingChat([]);
      rosterRoomRef.current = '';
      boundTaskIdsRef.current.clear();
      autoSnapSigRef.current = '';
      autoSnapCheapRef.current = '';
      goneStreakRef.current = 0;
      setConfirmLeave(false);
      try { localStorage.removeItem(TEAM_SIDEBAR_KEY); localStorage.removeItem('memchain-team-dissolved'); } catch { /* 忽略 */ }
      window.dispatchEvent(new CustomEvent(TEAM_SIDEBAR_EVENT, { detail: null }));
      s.showNotice('已退出团队协作（本机记录已清除，已导入的对话保留）');
    }, '退出中…');
  };

  /** 换成员标识入口（令牌轮换也救不回时）：新标识进房
   * 是新成员，旧任务指派不跟随，队长需重新分派。 */
  const resetMemberId = () => {
    const memberId = uid('member');
    try { localStorage.setItem('memchain-team-member', memberId); }
    catch { /* 本次会话 join 时仍会生成并保存 */ }
    if (s.team?.role === 'member') {
      s.setTeam({ ...s.team, memberId });
    }
    setError(null);
    s.showNotice('已换新的成员标识，填队长机地址和房间码重新加入；'
      + '旧任务指派不会跟随，队长需重新分派');
  };

  const friendBadge = (friendState?.requestsIn.length ?? 0)
    + Object.values(friendState?.unread ?? {})
      .reduce((a, n) => a + n, 0);
  const pageHead = page ? (
    <div className="team-page-head">
      <div className="team-head-main">
        <span className="team-eyebrow">TEAM COLLABORATION</span>
        <h1>团队协作</h1>
        <p>游戏房间式组队 · 五排（队长+4）· 房间码进房 · 各用各的模型</p>
      </div>
      {s.team && (
        <span className="team-room-code">房间码 <b>{s.team.code}</b></span>
      )}
      <button className="team-friend-btn"
        aria-label={friendBadge
          ? `好友，${friendBadge} 条待处理` : '好友'}
        onClick={() => {
          setFriendTab((friendState?.requestsIn.length ?? 0) > 0
            ? 'requests' : 'friends');
          setFriendPanelOpen(true);
          void refreshFriendState();
        }}>
        好友
        {friendBadge > 0 && (
          <i className="team-friend-badge">{friendBadge}</i>
        )}
      </button>
    </div>
  ) : null;
  const invitesBlock = invites.length > 0 && (
    <div className="team-invites" role="alert">
      {invites.map((inv) => (
        <div className="team-invite" key={inv.id}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <b>{inv.fromName} 邀请你组队</b>
            <small>房间码 {inv.code} · 队长机 {inv.captainUrl}
              {' · '}{Math.max(0, Math.ceil((inv.expiresAt - nowTick) / 60000))} 分钟内有效</small>
            {inv.hostMismatch && (
              <small role="alert" style={{ display: 'block' }}>
                注意：这条邀请不是队长机本人发的（可能是队员转邀，
                也可能是冒名）。确认是队友发的再接受。
              </small>
            )}
          </div>
          <button className="btn primary" disabled={busy}
            onClick={() => void run(() => acceptInvite(inv), '进房中…')}>
            接受邀请</button>
          <button className="chip-btn" disabled={busy}
            onClick={() => void dismissInvite(inv)}>忽略</button>
        </div>
      ))}
    </div>
  );
  const friendsBlock = (
    <div>
      <h2 className="team-mod-t">好友（{friends.length}）</h2>
      {friends.length === 0 && (
        <p className="mp-intro">还没有好友：添加后，上线就能直接邀请进房。</p>
      )}
      {friends.map((f) => {
        const ping = friendOnline[f.id];
        const peerOnline = isFriendOnline(f, peerRefs(), ping, nowTick);
        return (
        <div className={`member${peerOnline ? '' : ' friend-offline'}`} key={f.id}>
          <div className="ava guest">{f.name.slice(0, 1).toUpperCase()}<i className={`team-ava-dot${peerOnline ? ' on' : ''}`} /></div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <b>{f.name}
              {peerOnline ? ' · 在线' : ' · 离线'}</b>
            <small>{f.address || '没填地址（邀请靠复制发送）'}</small>
          </div>
          <button className="chip-btn" onClick={() => void pingFriend(f)}>
            看上线没</button>
          {f.memberId && (
            <button className="chip-btn"
              onClick={() => openDm(f.memberId)}>私信</button>
          )}
          {s.team && (
            <button className="chip-btn" onClick={() => void inviteFriend(f)}>
              邀请进房</button>
          )}
          <button className="chip-btn" onClick={() => {
            if (friendDeleteId !== f.id) {
              setFriendDeleteId(f.id);
              s.showNotice(`再点一次「确认删除」才会删掉好友 ${f.name}（地址一并删，不能恢复）`);
              return;
            }
            setFriendDeleteId(null);
            const next = friends.filter((x) => x.id !== f.id);
            setFriends(next); saveFriends(next);
            if (f.memberId) {
              void api.teamFriendRemove(f.memberId)
                .then(() => refreshFriendState())
                .catch(() => { /* 本地已删，sidecar 下轮对账 */ });
            }
            s.showNotice(`已删除好友 ${f.name}`);
          }}>{friendDeleteId === f.id ? '确认删除' : '删除'}</button>
        </div>
        );
      })}
      <div className="team-discover" ref={discoverBoxRef}>
        <div className="team-discover-head">
          <b>局域网搜索</b>
          <span>同一 WiFi 附近打开忆链的好友，自动刷新</span>
          <button className="chip-btn" disabled={discoverState === 'loading'}
            onClick={() => void loadDiscover(true)}>
            {discoverState === 'loading' ? '搜索中…' : '刷新'}</button>
        </div>
        {discoverState === 'unsupported' && (
          <p className="mp-intro" role="status">
            当前核心版本还不支持局域网搜索，更新核心（重启忆链装新版）后
            这里会自动列出附近好友；现在先用下方手动添加好友。
          </p>
        )}
        {discoverState === 'error' && (
          <p className="mp-intro" role="status">
            局域网搜索没连上本地服务（{discoverErr}），会自动重试，
            也可以点「刷新」或用下方手动添加。
          </p>
        )}
        {discoverState === 'loading' && peers.length === 0 && (
          <p className="mp-intro" role="status">正在搜索附近好友…</p>
        )}
        {discoverState === 'ok' && peers.length === 0 && (
          <p className="mp-intro">
{discoverHint || '附近暂未发现好友：确认对方和你连同一个 WiFi、已打开忆链；Windows 首次弹窗请选「允许访问」并勾专用网络，校园网/访客 WiFi 可能隔离设备互访（换手机热点大家连同一个）。这里每 3 秒自动再搜，也可以手动填队长地址加入。'}
          </p>
        )}
        {peers.map((peer) => {
          const online = isPeerFresh(
            { id: peer.id, url: '', lastSeen: peer.lastSeen }, nowTick);
          const existing = friendOfPeer(peer);
          const self = isSelfPeer(peer);
          return (
            <div className="member team-peer" key={peer.id || peerUrl(peer)}>
              <div className="ava guest team-peer-ava">
                {(peer.name || '?').slice(0, 1).toUpperCase()}
                <i className={`team-peer-dot${online ? ' on' : ''}`}
                  title={online ? '在线' : '离线'} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <b>{peer.name}{self ? '（本机）' : ''}
                  {peer.version ? ` · v${peer.version.replace(/^v/i, '')}` : ''}{peer.version && versionMismatch(s.healthVersion, peer.version) ? ' · 版本不一致，建议全队更新到同一版' : ''}</b>
                <small>{peer.address}{peer.port ? `:${peer.port}` : ''}
                  {' · '}{peerSeenLabel(peer)}
                  {existing ? ' · 已是好友' : ''}</small>
              </div>
              {!self && !existing && (
                <button className="chip-btn"
                  onClick={() => void addPeerFriend(peer, false)}>
                  添加好友</button>
              )}
              {!self && (
                <button className="chip-btn" disabled={!s.team}
                  title={s.team ? '复制邀请发给对方进房'
                    : '先创建或加入房间，再邀请好友'}
                  onClick={() => void addPeerFriend(peer, true)}>
                  {existing ? '邀请进房' : '添加并邀请'}</button>
              )}
            </div>
          );
        })}
        {discoverAt > 0 && discoverState === 'ok' && (
          <p className="mp-intro team-discover-at">
            上次搜索 {new Date(discoverAt).toLocaleTimeString('zh-CN')}
            ，每 3 秒自动刷新{discoverErr ? `（最近一次失败：${discoverErr}，名单为上次结果）` : ''}
          </p>
        )}
      </div>
      <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
        <input className="team-input" style={{ marginTop: 0, flex: 1, minWidth: 110 }}
          value={friendName} placeholder="好友昵称"
          onChange={(e) => setFriendName(e.target.value)} />
        <input className="team-input" style={{ marginTop: 0, flex: 2, minWidth: 160 }}
          value={friendAddr} placeholder="好友地址（可选，如 192.168.1.8）"
          onChange={(e) => setFriendAddr(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) addFriend();
          }} />
        <button className="btn-line" disabled={!friendName.trim()}
          onClick={addFriend}>添加好友</button>
        <button className="btn-line" disabled={!friendAddr.trim() || !s.team}
          title="检索不到好友时，填对方 IP:端口直接发邀请（不依赖局域网搜索）"
          onClick={() => void manualInviteByAddress()}>按地址直邀进房</button>
      </div>
    </div>
  );

  // ---- 队长添加队员抽屉：附近 / 历史 / 好友三组，搜索过滤，
  // 在线绿灰点实时（peers 5 秒轮询 + 好友探活 + 资料心跳
  // 已在房成员不重复邀）。有地址直接邀请，无地址复制邀请。
  const drawerQ = drawerQuery.trim().toLowerCase();
  const drawerMatch = (...fields: string[]) => !drawerQ
    || fields.some((f) => f.toLowerCase().includes(drawerQ));
  const drawerRow = (args: {
    key: string; name: string; remark?: string; sub: string;
    online: boolean; onlineLabel: string;
    inviteLabel: string; onInvite: () => void; disabled?: boolean;
    extraLabel?: string; onExtra?: () => void; extraDisabled?: boolean;
  }) => (
    <div className="team-drawer-row" key={args.key}>
      <div className="ava guest team-peer-ava">
        {(args.remark || args.name || '?').slice(0, 1).toUpperCase()}
        <i className={`team-peer-dot${args.online ? ' on' : ''}`}
          title={args.onlineLabel} />
      </div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <b>{args.remark || args.name}
          {args.remark && args.remark !== args.name
            && <small className="team-orig-name">（{args.name}）</small>}
        </b>
        <small>{args.onlineLabel} · {args.sub}</small>
      </div>
      {args.extraLabel && (
        <button className="chip-btn" disabled={args.extraDisabled}
          onClick={args.onExtra}>{args.extraLabel}</button>
      )}
      <button className="chip-btn" disabled={args.disabled}
        onClick={args.onInvite}>{args.inviteLabel}</button>
    </div>
  );
  const addDrawer = addDrawerOpen && (
    <div className="team-overlay" role="presentation"
      onClick={() => setAddDrawerOpen(false)}>
      <aside className="team-drawer team-add-drawer" role="dialog"
        aria-label="添加队员"
        onClick={(e) => e.stopPropagation()}>
        <div className="team-drawer-head">
          <b>添加队员</b>
          <span>左侧切换好友 / 历史 / 附近，点邀请直接进房</span>
          <button className="chip-btn"
            disabled={discoverState === 'loading'}
            onClick={() => void loadDiscover(true)}>
            {discoverState === 'loading' ? '刷新中…' : '刷新'}</button>
          <button className="chip-btn"
            onClick={() => setAddDrawerOpen(false)}>关闭</button>
        </div>
        <div className="team-add-body">
          <nav className="team-add-tabs" aria-label="添加队员分类">
            <button className={addTab === 'friends' ? 'on' : ''}
              onClick={() => setAddTab('friends')}>
              好友<small>{friends.length}</small></button>
            <button className={addTab === 'history' ? 'on' : ''}
              onClick={() => setAddTab('history')}>
              历史<small>{history.length}</small></button>
            <button className={addTab === 'nearby' ? 'on' : ''}
              onClick={() => setAddTab('nearby')}>
              附近<small>{peers.filter((x) => !isSelfPeer(x)).length}</small>
            </button>
          </nav>
          <div className="team-add-main">
            <input className="team-input team-drawer-search" autoFocus
              value={drawerQuery}
              placeholder={addTab === 'friends' ? '搜索好友名字 / 地址'
                : addTab === 'history' ? '搜索历史队员名字'
                : '搜索附近名字 / 地址'}
              onChange={(e) => setDrawerQuery(e.target.value)} />
            {addTab === 'friends' && (<>
              {friends.filter((f) => drawerMatch(
                f.name, remarks[f.memberId] ?? '', f.address)).map((f) => {
                const online = isFriendOnline(
                  f, peerRefs(), friendOnline[f.id], nowTick);
                return drawerRow({
                  key: `friend-${f.id}`,
                  name: f.name, remark: remarks[f.memberId],
                  sub: f.address || '没填地址（邀请靠复制发送）',
                  online,
                  onlineLabel: online ? '在线' : '离线',
                  inviteLabel: '直接邀请',
                  onInvite: () => void inviteFriend(f),
                  extraLabel: f.memberId ? '私信' : undefined,
                  onExtra: f.memberId
                    ? () => { setAddDrawerOpen(false); openDm(f.memberId); }
                    : undefined,
                });
              })}
              {friends.length === 0 && (
                <p className="mp-intro">还没有好友：到「附近」页签
                  给同一 WiFi 的队友发好友申请，对方同意后出现在这里，
                  还能私信。</p>
              )}
            </>)}
            {addTab === 'history' && (<>
              {history.filter((h) => drawerMatch(
                h.name, remarks[h.memberId] ?? '')).map((h) => {
                const peerById = peers.find((peer) => peer.id === h.memberId
                  && isPeerFresh(
                    { id: peer.id, url: '', lastSeen: peer.lastSeen }, nowTick));
                const sameNamePeers = peers.filter((peer) => peer.name === h.name
                  && !isSelfPeer(peer) && isPeerFresh(
                    { id: peer.id, url: '', lastSeen: peer.lastSeen }, nowTick));
                const peerMatch = peerById
                  ?? (sameNamePeers.length === 1 ? sameNamePeers[0] : undefined);
                const friendMatch = friends.find(
                  (f) => f.memberId === h.memberId)
                  ?? (friends.filter((f) => f.name === h.name).length === 1
                    ? friends.find((f) => f.name === h.name) : undefined);
                const friendOn = !!friendMatch && isFriendOnline(
                  friendMatch, peerRefs(), friendOnline[friendMatch.id], nowTick);
                const inRoom = rosterMembers.includes(h.memberId);
                const online = !!peerMatch || friendOn
                  || (inRoom && isOnline(
                    collab.profiles, h.memberId, nowTick, clockOffsetMs));
                return drawerRow({
                  key: `hist-${h.memberId}`,
                  name: h.name, remark: remarks[h.memberId],
                  sub: `上次见 ${new Date(h.at).toLocaleString('zh-CN')}`,
                  online,
                  onlineLabel: inRoom
                    ? (online ? '已在房中 · 在线（资料心跳）' : '已在房中 · 离线')
                    : peerById ? '在线（附近发现）'
                    : peerMatch ? '在线（附近同名发现）'
                    : friendOn ? '在线（好友探活）'
                    : '离线（未在附近发现）',
                  inviteLabel: inRoom ? '已在房中'
                    : peerMatch || friendMatch ? '直接邀请' : '复制邀请',
                  disabled: inRoom,
                  onInvite: () => {
                    if (peerMatch) void addPeerFriend(peerMatch, true);
                    else if (friendMatch) void inviteFriend(friendMatch);
                    else {
                      void copyText(inviteText()).then((ok) => s.showNotice(
                        ok ? `邀请已复制，发给 ${remarks[h.memberId] || h.name} 即可`
                          : `复制失败，房间码 ${s.team?.code ?? ''} 手动发给对方`));
                    }
                  },
                });
              })}
              {history.length === 0 && (
                <p className="mp-intro">还没有历史队员：队员进过房后
                  会自动记在这里，下次一键再邀。</p>
              )}
            </>)}
            {addTab === 'nearby' && (<>
              {peers.filter((peer) => !isSelfPeer(peer)
                && drawerMatch(peer.name, remarks[peer.id] ?? '',
                  peer.address)).map((peer) => {
                const online = isPeerFresh(
                  { id: peer.id, url: '', lastSeen: peer.lastSeen }, nowTick);
                const existing = friendOfPeer(peer);
                const pending = friendState?.requestsOut
                  .some((r) => r.toPeerId === peer.id);
                return drawerRow({
                  key: `peer-${peer.id || peerUrl(peer)}`,
                  name: peer.name, remark: remarks[peer.id],
                  sub: `${peer.address}${peer.port ? `:${peer.port}` : ''}`
                    + `${existing ? ' · 已是好友' : pending ? ' · 申请待同意' : ''}`
                    + `${peer.roomHash ? ' · 已开房' : ''}`,
                  online,
                  onlineLabel: online ? '在线（附近发现）' : '离线（发现信息过期）',
                  inviteLabel: '直接邀请',
                  onInvite: () => void addPeerFriend(peer, true),
                  extraLabel: existing ? '私信'
                    : pending ? '已申请' : '加好友',
                  extraDisabled: !!pending && !existing,
                  onExtra: () => {
                    if (existing?.memberId) {
                      setAddDrawerOpen(false);
                      openDm(existing.memberId);
                    } else if (!pending) {
                      void sendFriendRequest(
                        peerUrl(peer), peer.id, peer.name || peer.address);
                    }
                  },
                });
              })}
              {peers.filter((peer) => !isSelfPeer(peer)).length === 0 && (
                <p className="mp-intro">附近暂未发现队员：确认对方连同一个
                  WiFi 并打开忆链，这里每 5 秒自动再搜。</p>
              )}
            </>)}
          </div>
        </div>
      </aside>
    </div>
  );

  // ---- 头像右击菜单（席位/协作信息卡/上帝视角选择器共用）
  const ctxTarget = ctxMenu?.id ?? '';
  const ctxIsCaptain = s.team?.role === 'captain';
  const ctxMenuBlock = ctxMenu && (
    <div className="team-ctx-mask" role="presentation"
      onClick={() => setCtxMenu(null)}
      onContextMenu={(e) => { e.preventDefault(); setCtxMenu(null); }}>
      <div className="team-ctx-menu" role="menu"
        style={{
          left: Math.max(8, Math.min(ctxMenu.x, window.innerWidth - 248)),
          top: Math.max(8, Math.min(ctxMenu.y, window.innerHeight - 540)),
        }}
        onClick={(e) => e.stopPropagation()}>
        <div className="team-ctx-head">
          <b>{nameOf(ctxTarget)}</b>
          {remarks[ctxTarget] && remarks[ctxTarget] !== origName(ctxTarget)
            && <small>原名 {origName(ctxTarget)}</small>}
          <small>{ctxTarget === CAPTAIN_ID ? '队长'
            : ctxTarget === myId ? '我' : '队员'}
            {' · '}{(ctxTarget === myId || isOnline(
              collab.profiles, ctxTarget, nowTick, clockOffsetMs))
              ? '在线' : '离线'}</small>
        </div>
        {ctxIsCaptain && ctxTarget !== CAPTAIN_ID && (
          <button role="menuitem" onClick={() => gotoAssign(ctxTarget)}>
            指派分配对话
            <small>继承子对话内容，用自己的模型做</small>
          </button>
        )}
        <button role="menuitem" onClick={() => gotoGod(ctxTarget)}>
          查看他的视角</button>
        <button role="menuitem"
          onClick={() => gotoGod(ctxTarget, 'usage')}>
          查看用量</button>
        <button role="menuitem"
          onClick={() => gotoGod(ctxTarget, 'console')}>
          链式记忆控制台</button>
        {ctxIsCaptain && ctxTarget !== CAPTAIN_ID && (
          <button role="menuitem"
            onClick={() => void openSkillPanel(ctxTarget)}>
            Skill 作用域
            <small>作用到他的任务对话</small>
          </button>
        )}
        {ctxIsCaptain && ctxTarget !== CAPTAIN_ID && (
          <button role="menuitem" onClick={() => {
            setModelEdit({ memberId: ctxTarget, manual: '' });
            setCtxMenu(null);
          }}>
            分配模型
            <small>选你自己的模型给他中转用，或选他本机的</small>
          </button>
        )}
        {ctxIsCaptain && ctxTarget !== CAPTAIN_ID && (
          <button role="menuitem" onClick={() => {
            setCtxMenu(null);
            gotoGod(ctxTarget);
            void takeoverMember(ctxTarget);
          }}>
            接管他的全部任务
            <small>在线发请求等他弹窗同意，离线直接接管</small>
          </button>
        )}
        {ctxIsCaptain && ctxTarget !== CAPTAIN_ID && (
          <button role="menuitem" onClick={() => {
            setTransferTo(ctxTarget);
            setTeamDrawer('assign');
            setCtxMenu(null);
          }}>
            转让队长给他…
            <small>在抽屉里确认转让</small>
          </button>
        )}
        {ctxTarget !== myId && (
          <button role="menuitem" onClick={() => {
            setCtxMenu(null);
            addMemberFriend(ctxTarget);
          }}>
            {friends.some((f) => f.name === origName(ctxTarget)
              && f.memberId) ? '私信' : '加好友'}
            <small>对方同意后可局域网私信、直接邀请进房</small>
          </button>
        )}
        <button role="menuitem" onClick={() => {
          setRemarkEdit({ id: ctxTarget, value: remarks[ctxTarget] ?? '' });
          setCtxMenu(null);
        }}>设置备注<small>只存本机，显示名优先</small></button>
        {ctxIsCaptain && ctxTarget !== CAPTAIN_ID
          && ctxTarget !== myId && (
          <button role="menuitem" className="danger" onClick={() => {
            setCtxMenu(null);
            void roomAction('kick', { memberId: ctxTarget },
              `已把 ${nameOf(ctxTarget)} 移出房间，想让他回来在席位下方点解除移出或重新邀请他`);
          }}>移出房间</button>
        )}
      </div>
    </div>
  );

  const remarkBlock = remarkEdit && (
    <div className="team-overlay center" role="presentation"
      onClick={() => setRemarkEdit(null)}>
      <div className="team-remark-box" role="dialog" aria-label="设置备注"
        onClick={(e) => e.stopPropagation()}>
        <b>给 {origName(remarkEdit.id)} 设置备注</b>
        <p className="mp-intro">只存本机，席位/卡片/聊天里备注优先显示，
          原名小字保留。留空保存即清除。</p>
        <input className="team-input" autoFocus maxLength={32}
          value={remarkEdit.value} placeholder="备注名"
          onChange={(e) => setRemarkEdit(
            { ...remarkEdit, value: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              saveRemark(remarkEdit.id, remarkEdit.value);
            }
          }} />
        <div className="team-remark-foot">
          <button className="btn-line"
            onClick={() => setRemarkEdit(null)}>取消</button>
          <button className="btn primary"
            onClick={() => saveRemark(remarkEdit.id, remarkEdit.value)}>
            保存备注</button>
        </div>
      </div>
    </div>
  );

  // ---- Skill 作用域面板（队长）：多选保存推 skill-scope
  const skillBlock = skillEdit && (
    <div className="team-overlay" role="presentation"
      onClick={() => setSkillEdit(null)}>
      <aside className="team-drawer" role="dialog"
        aria-label="Skill 作用域"
        onClick={(e) => e.stopPropagation()}>
        <div className="team-drawer-head">
          <b>Skill 作用域 · {nameOf(skillEdit.memberId)}</b>
          <span>保存后作用到他的任务对话</span>
          <button className="chip-btn"
            onClick={() => setSkillEdit(null)}>关闭</button>
        </div>
        <p className="mp-intro">勾选的 Skill 会在对方任务对话里启用；对方本机缺同名 Skill 时会自动跳过并提示他，不会整轮报错
          （对方子对话父级范围更小时以父级上限为准）。
          已选 {skillEdit.selected.length} 个。</p>
        <input className="team-input team-drawer-search"
          value={skillEdit.query} placeholder="搜索 Skill"
          onChange={(e) => setSkillEdit(
            { ...skillEdit, query: e.target.value })} />
        {skillEdit.loading && (
          <p className="mp-intro" role="status">正在检测本机 Skill…</p>
        )}
        {skillEdit.err && (
          <div className="form-err" role="alert">
            Skill 检测失败：{skillEdit.err}。已选的仍可保存/取消。
          </div>
        )}
        {!skillEdit.loading && skillEdit.all.length === 0
          && !skillEdit.err && (
          <p className="mp-intro">本机没检测到 Skill，先到插件页
            导入/检测 Skill 再来设置作用域。</p>
        )}
        <div className="team-skill-list">
          {skillEdit.all
            .filter((sk) => !skillEdit.query.trim()
              || sk.name.toLowerCase().includes(
                skillEdit.query.trim().toLowerCase())
              || sk.desc.includes(skillEdit.query.trim()))
            .map((sk) => {
              const on = skillEdit.selected.includes(sk.name);
              return (
                <label className="team-skill-row" key={sk.name}>
                  <input type="checkbox" checked={on}
                    onChange={() => setSkillEdit({
                      ...skillEdit,
                      selected: on
                        ? skillEdit.selected.filter((x) => x !== sk.name)
                        : [...skillEdit.selected, sk.name],
                    })} />
                  <span>
                    <b>{sk.name}</b>
                    {sk.desc && <small>{sk.desc}</small>}
                  </span>
                </label>
              );
            })}
        </div>
        <div className="team-remark-foot">
          <button className="btn-line"
            onClick={() => setSkillEdit(null)}>取消</button>
          <button className="btn primary" disabled={skillEdit.loading}
            onClick={() => void saveSkillScope()}>
            保存并作用到队员</button>
        </div>
      </aside>
    </div>
  );
  // ---- 为队友选模型面板（队长）：可用列表来自对方
  // profile 上报；没上报明说（旧版/还没打开团队页），
  // 可手动填 slot，对方本地没有会明说未切换。
  const modelBlock = modelEdit && (() => {
    const prof = collab.profiles[modelEdit.memberId];
    // 上报列表为空时退回他当前/多智能体模型，不读成没模型
    const avail = assignableModels(prof);
    const assigned = collab.modelAssigns[modelEdit.memberId]?.model ?? '';
    return (
      <div className="team-overlay" role="presentation"
        onClick={() => setModelEdit(null)}>
        <aside className="team-drawer" role="dialog"
          aria-label="为队友选模型"
          onClick={(e) => e.stopPropagation()}>
          <div className="team-drawer-head">
            <b>为 {nameOf(modelEdit.memberId)} 分配模型</b>
            <span>你的模型中转给他用，或选他本机的</span>
            <button className="chip-btn"
              onClick={() => setModelEdit(null)}>关闭</button>
          </div>
          <p className="mp-intro">
            他现在用：{prof?.model || '未选'}
            {assigned ? ` · 你已指定：${assigned}` : ''}
          </p>
          {/* 队长分配自己的模型中转（0.4.71）：他没配模型
              也能用，密钥只留在队长机 */}
          <p className="mp-intro"><b>分配你的模型给他用（中转）</b>
            <br />他确认后对话经你的电脑调用，密钥不下发；
            你离线时他不可用，可随时撤销。</p>
          {(() => {
            const grant = relayState?.grants.find(
              (g) => g.memberId === modelEdit.memberId
                && g.roomCode === (s.team?.code ?? '')
                && (g.status === 'pending' || g.status === 'accepted'));
            return grant ? (
              <div className="team-drawer-row">
                <div style={{ flex: 1, minWidth: 0 }}>
                  <b>{grant.model}</b>
                  <small>{grant.status === 'accepted'
                    ? `已接受 · 已用 ${grant.usage.calls} 次`
                      + ` · 约 ${grant.usage.total} tokens`
                    : '等他顶部弹窗确认'}</small>
                </div>
                <button className="chip-btn"
                  onClick={() => void revokeRelayGrant(
                    grant.id, nameOf(modelEdit.memberId))}>
                  撤销分配</button>
              </div>
            ) : null;
          })()}
          {s.models.filter(
            (m) => !m.id.startsWith(api.TEAM_RELAY_SLOT_PREFIX),
          ).length === 0 ? (
            <p className="mp-intro" role="status">
              你还没配置模型：到设置 → 模型添加提供商后，
              这里就能把你的模型分配给他。</p>
          ) : s.models.filter(
            (m) => !m.id.startsWith(api.TEAM_RELAY_SLOT_PREFIX),
          ).map((m) => (
            <div className="team-drawer-row" key={`relay-${m.id}`}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <b>{m.name}</b>
                <small>{m.provider || m.providerId} · 你的模型，中转给他</small>
              </div>
              <button className="chip-btn"
                onClick={() => void grantRelayModel(
                  modelEdit.memberId, m.providerId ?? '',
                  m.provider ?? '', m.model ?? m.name)}>
                分配给他</button>
            </div>
          ))}
          <p className="mp-intro"><b>或选他本机的模型</b></p>
          {avail.length === 0 ? (
            <p className="mp-intro" role="status">
              {prof
                ? '他已上报资料但本机还没配置自己的模型'
                  + '（当前模型为空）：用上面的中转分配你的模型给他，'
                  + '或让他先在设置 → 模型添加提供商。'
                : '他还没上报可用模型列表（旧版本，或还没打开过'
                  + '团队页发心跳）。让他更新忆链并打开团队页等'
                  + '十秒心跳后这里会列出他本机的模型；也可以在'
                  + '下面手动填模型 slot（提供商 / 模型），他本地'
                  + '没有会明说未切换。'}
            </p>
          ) : avail.map((m) => (
            <div className="team-drawer-row" key={m}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <b>{m}</b>
                <small>{m === prof?.model ? '他当前在用'
                  : m === assigned ? '你已指定'
                    : prof?.multiModels.includes(m)
                      ? '他多智能体在用' : '他本机可用'}</small>
              </div>
              <button className="chip-btn"
                disabled={m === assigned}
                onClick={() => void assignModel(modelEdit.memberId, m)}>
                {m === assigned ? '已指定' : '选这个'}</button>
            </div>
          ))}
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <input className="team-input"
              style={{ marginTop: 0, flex: 1, minWidth: 0 }}
              value={modelEdit.manual} maxLength={160}
              placeholder="手动填 slot，如 deepseek / deepseek-chat"
              onChange={(e) => setModelEdit(
                { ...modelEdit, manual: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing
                  && modelEdit.manual.trim()) {
                  void assignModel(
                    modelEdit.memberId, modelEdit.manual.trim());
                }
              }} />
            <button className="btn-line"
              disabled={!modelEdit.manual.trim()}
              onClick={() => void assignModel(
                modelEdit.memberId, modelEdit.manual.trim())}>
              指定</button>
          </div>
          {assigned && (
            <button className="btn-line" style={{ marginTop: 12 }}
              onClick={() => void assignModel(modelEdit.memberId, '')}>
              撤销指定（让他自己选）</button>
          )}
        </aside>
      </div>
    );
  })();
  // ---- 好友面板（0.4.70）：好友列表在线状态 / 申请同意
  // 拒绝 / 局域网私信（历史保留、未读红点）
  const dmFriend = friends.find((f) => f.memberId === dmPeerId)
    ?? friendState?.friends.find((f) => f.peerId === dmPeerId);
  const friendPanel = friendPanelOpen && (
    <div className="team-overlay" role="presentation"
      onClick={() => setFriendPanelOpen(false)}>
      <aside className="team-drawer team-friend-panel" role="dialog"
        aria-label="好友"
        onClick={(e) => e.stopPropagation()}>
        <div className="team-drawer-head">
          <b>好友</b>
          <span>局域网好友：申请同意后可私信、直接邀请进房</span>
          <button className="chip-btn"
            onClick={() => void refreshFriendState(
              friendTab === 'dm' ? dmPeerId : undefined)}>刷新</button>
          <button className="chip-btn"
            onClick={() => setFriendPanelOpen(false)}>关闭</button>
        </div>
        <div className="team-drawer-tabs" role="tablist" aria-label="好友分类">
          <button role="tab"
            className={friendTab === 'friends' ? 'on' : ''}
            onClick={() => setFriendTab('friends')}>
            好友（{friends.length}）</button>
          <button role="tab"
            className={friendTab === 'requests' ? 'on' : ''}
            onClick={() => setFriendTab('requests')}>
            申请{friendState?.requestsIn.length
              ? `（${friendState.requestsIn.length}）` : ''}</button>
          <button role="tab"
            className={friendTab === 'dm' ? 'on' : ''}
            onClick={() => setFriendTab('dm')}>
            私信{Object.values(friendState?.unread ?? {})
              .reduce((a, n) => a + n, 0) > 0
              ? `（${Object.values(friendState?.unread ?? {})
                .reduce((a, n) => a + n, 0)}）` : ''}</button>
        </div>
        {friendTab === 'friends' && (<>
          {friends.length === 0 && (
            <p className="mp-intro">还没有好友：打开添加队员抽屉的
              「附近」页签，给同一 WiFi 的队友发好友申请；或在房间里
              右击队员加好友。对方同意后出现在这里。</p>
          )}
          {friends.map((f) => {
            const online = isFriendOnline(
              f, peerRefs(), friendOnline[f.id], nowTick);
            const unread = f.memberId
              ? (friendState?.unread[f.memberId] ?? 0) : 0;
            return (
              <div className="team-drawer-row" key={f.id}>
                <div className="ava guest team-peer-ava">
                  {f.name.slice(0, 1).toUpperCase()}
                  <i className={`team-peer-dot${online ? ' on' : ''}`}
                    title={online ? '在线' : '离线'} />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <b>{f.name}{unread > 0 ? ` · ${unread} 条未读` : ''}</b>
                  <small>{online ? '在线' : '离线'} · {f.address
                    || '没填地址（邀请靠复制发送）'}</small>
                </div>
                {f.memberId && (
                  <button className="chip-btn"
                    onClick={() => openDm(f.memberId)}>私信</button>
                )}
                {s.team && (
                  <button className="chip-btn"
                    onClick={() => void inviteFriend(f)}>邀请进房</button>
                )}
              </div>
            );
          })}
        </>)}
        {friendTab === 'requests' && (<>
          {(friendState?.requestsIn.length ?? 0) === 0
            && (friendState?.requestsOut.length ?? 0) === 0 && (
            <p className="mp-intro">没有待处理的好友申请。别人加你时
              这里会出现，同意后就能私信。</p>
          )}
          {friendState?.requestsIn.map((r) => (
            <div className="team-drawer-row" key={r.id}>
              <div className="ava guest team-peer-ava">
                {r.fromName.slice(0, 1).toUpperCase()}
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <b>{r.fromName} 想加你为好友</b>
                <small>{r.address} · {new Date(r.at)
                  .toLocaleString('zh-CN')}</small>
              </div>
              <button className="chip-btn"
                onClick={() => void decideFriendRequest(r.id, true)}>
                同意</button>
              <button className="chip-btn"
                onClick={() => void decideFriendRequest(r.id, false)}>
                拒绝</button>
            </div>
          ))}
          {friendState?.requestsOut.map((r) => (
            <div className="team-drawer-row" key={r.toPeerId}>
              <div className="ava guest team-peer-ava">
                {r.toName.slice(0, 1).toUpperCase()}
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <b>已向 {r.toName} 发出申请</b>
                <small>等待对方同意 · {r.address}</small>
              </div>
            </div>
          ))}
        </>)}
        {friendTab === 'dm' && (dmPeerId ? (<>
          <div className="team-dm-head">
            <button className="chip-btn"
              onClick={() => { setDmPeerId(''); setDmList([]); }}>
              返回</button>
            <b>{dmFriend?.name ?? '好友'}</b>
            <small>局域网私信，历史保存在本机</small>
          </div>
          <div className="team-dm-list">
            {(dmList ?? []).length === 0 && (
              <p className="mp-intro">还没有私信记录，发一条打个招呼吧。</p>
            )}
            {(dmList ?? []).map((m) => (
              <div key={m.id}
                className={`team-dm-msg${m.from === 'me' ? ' mine' : ''}`}>
                <p>{m.text}</p>
                <small>{new Date(m.at).toLocaleString('zh-CN')}</small>
              </div>
            ))}
          </div>
          <div className="team-dm-send">
            <input className="team-input" value={dmText} maxLength={2000}
              placeholder={`给 ${dmFriend?.name ?? '好友'} 发私信（同一 WiFi）`}
              onChange={(e) => setDmText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  void sendDm();
                }
              }} />
            <button className="btn primary" disabled={!dmText.trim()}
              onClick={() => void sendDm()}>发送</button>
          </div>
        </>) : (<>
          {friends.filter((f) => f.memberId).length === 0 && (
            <p className="mp-intro">还没有可私信的好友：先加好友，
              对方同意后这里能聊天。</p>
          )}
          {friends.filter((f) => f.memberId).map((f) => {
            const last = friendState?.lastDm[f.memberId];
            const unread = friendState?.unread[f.memberId] ?? 0;
            const online = isFriendOnline(
              f, peerRefs(), friendOnline[f.id], nowTick);
            return (
              <div className="team-drawer-row team-dm-row" key={f.id}
                role="button" tabIndex={0}
                onClick={() => openDm(f.memberId)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') openDm(f.memberId);
                }}>
                <div className="ava guest team-peer-ava">
                  {f.name.slice(0, 1).toUpperCase()}
                  <i className={`team-peer-dot${online ? ' on' : ''}`} />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <b>{f.name}{unread > 0 ? ` · ${unread} 条未读` : ''}</b>
                  <small>{last
                    ? `${last.from === 'me' ? '我：' : ''}${last.text}`
                    : online ? '在线，点开私信' : '离线，点开看历史'}</small>
                </div>
              </div>
            );
          })}
        </>))}
      </aside>
    </div>
  );
  // 0.4.69 弹窗层（Portal 到 body，常驻挂载不在团队页
  // 也可见）：邀请居中大弹窗；小消息顶部彩色弹窗按
  // 类型分色（分配蓝/Skill 紫/模型青/完成绿/系统琥珀/
  // 警告玫红），昼夜同为饱和彩面白字，不用黑色面；
  // Skill 确认 sticky 带接受/拒绝，不自动消失防误触。
  const centerInvite = invites.find(
    (inv) => !hiddenInviteIds.has(inv.id));
  const alertsBlock = createPortal(
    <>
      {teamToasts.length > 0 || skillConfirm
        || (relayState?.superRequests ?? []).some(
          (g) => g.status === 'pending')
        || (relayState?.incoming ?? []).some(
          (g) => g.status === 'pending' && g.kind !== 'super') ? (
        <div className="team-alerts" aria-live="polite">
          {(relayState?.superRequests ?? [])
            .filter((g) => g.status === 'pending').map((g) => (
            <div key={g.id} className="team-alert kind-model"
              role="alertdialog" aria-label="超级智能体申请">
              <b>{g.captainName} 申请组成超级智能体</b>
              <p>
                想用你的{g.models?.length
                  ? ` ${g.models.length} 个模型（${g.models.join('、')}）`
                  : '全部模型'}作用到对话「{g.sessionTitle}」共同解题。
                同意后全部所选模型经你电脑中转调用，密钥不出你电脑，
                用量记在你这边，可随时单模型或全部撤销；
                拒绝则不用你的模型，对方可再申请。
              </p>
              <div className="team-alert-btns">
                <button className="team-alert-ok"
                  onClick={() => void decideSuperRequest(g, true)}>
                  同意，授权全部所选模型</button>
                <button className="team-alert-ghost"
                  onClick={() => void decideSuperRequest(g, false)}>
                  拒绝</button>
              </div>
            </div>
          ))}
          {(relayState?.incoming ?? [])
            .filter((g) => g.status === 'pending' && g.kind !== 'super').map((g) => (
            <div key={g.id} className="team-alert kind-model"
              role="alertdialog" aria-label="队长分配模型确认">
              <b>{g.captainName} 分配了模型给你</b>
              <p>
                模型「{g.model}」（{g.providerName || '队长提供商'}）
                经队长机中转使用，密钥不下发到你电脑。
                接受后你的对话可直接用它，队长离线时不可用，
                你自己的模型照常可切回。
              </p>
              <div className="team-alert-btns">
                <button className="team-alert-ok"
                  onClick={() => void decideRelayOffer(g.id, true)}>
                  接受并使用</button>
                <button className="team-alert-ghost"
                  onClick={() => void decideRelayOffer(g.id, false)}>
                  拒绝</button>
              </div>
            </div>
          ))}
          {skillConfirm && (
            <div className="team-alert kind-skill" role="alertdialog"
              aria-label="队长分配 Skill 确认">
              <b>队长分配了 Skill 给你</b>
              <p>
                {skillConfirm.skills.join('、') || '未启用 Skill'}
                {skillConfirm.mcp.length
                  ? ` · MCP ${skillConfirm.mcp.join('、')}` : ''}
                。接受后在你的任务对话生效，你自己的 Skill 照常可用。
              </p>
              <div className="team-alert-btns">
                <button className="team-alert-ok"
                  onClick={acceptSkillConfirm}>接受并打开任务</button>
                <button className="team-alert-ghost"
                  onClick={rejectSkillConfirm}>拒绝</button>
              </div>
            </div>
          )}
          {teamToasts.map((x) => (
            <div key={x.id} className={`team-alert kind-${x.kind}`}
              role="status">
              <b>{x.title}</b>
              <p>{x.body}</p>
              <div className="team-alert-btns">
                {x.actionLabel && (
                  <button className="team-alert-ok" onClick={() => {
                    dismissTeamToast(x.id); x.onAction?.();
                  }}>{x.actionLabel}</button>
                )}
                <button className="team-alert-ghost"
                  onClick={() => dismissTeamToast(x.id)}>
                  {x.sticky ? '稍后' : '知道了'}</button>
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {pendingTakeoverForMe && (
        <div className="team-invite-mask" role="presentation">
          <div className="team-invite-card" role="alertdialog"
            aria-modal="true" aria-label="接管请求">
            <div className="team-invite-ava" aria-hidden="true">
              {nameOf(CAPTAIN_ID).slice(0, 1).toUpperCase()}
            </div>
            <h2>队长请求接管你的任务</h2>
            <p>
              队长想接管你 {pendingTakeoverForMe.taskIds.length} 个任务：
              <b>{pendingTakeoverForMe.taskTitles.join('、')
                || pendingTakeoverForMe.taskIds.join('、')}</b>
              。同意后指派改回队长、由队长继续；拒绝则任务仍归你。
            </p>
            <div className="team-invite-btns">
              <button className="team-invite-ok"
                disabled={takeoverResponding}
                onClick={() => void respondTakeover(true)}>
                同意接管</button>
              <button className="team-invite-ghost"
                disabled={takeoverResponding}
                onClick={() => void respondTakeover(false)}>
                拒绝</button>
            </div>
          </div>
        </div>
      )}
      {centerInvite && (
        <div className="team-invite-mask" role="presentation"
          onClick={() => setHiddenInviteIds(
            (prev) => new Set(prev).add(centerInvite.id))}>
          <div className="team-invite-card" role="alertdialog"
            aria-modal="true" aria-label="组队邀请"
            onClick={(e) => e.stopPropagation()}>
            <div className="team-invite-ava" aria-hidden="true">
              {centerInvite.fromName.slice(0, 1).toUpperCase()}
            </div>
            <h2>{centerInvite.fromName} 邀请你组队</h2>
            <p>
              房间码 <b>{centerInvite.code}</b> · 五排局域网协同，
              各用各的模型，队长分配对话与 Skill 给你。
            </p>
            {s.team && s.team.code !== centerInvite.code && (
              <p className="team-invite-warn">
                你已在另一个房间，先退出当前房间再接受邀请。
              </p>
            )}
            <div className="team-invite-btns">
              <button className="team-invite-ok" disabled={busy}
                onClick={() => void run(
                  () => acceptInvite(centerInvite), '进房中…')}>
                接受邀请进房</button>
              <button className="team-invite-ghost" onClick={() => {
                setHiddenInviteIds(
                  (prev) => new Set(prev).add(centerInvite.id));
              }}>稍后</button>
              <button className="team-invite-ghost"
                onClick={() => void dismissInvite(centerInvite)}>
                忽略</button>
            </div>
          </div>
        </div>
      )}
    </>, document.body);
  // 0.4.72 分配对话层级树：缩进+展开折叠+子对话数+
  // 搜索保留祖先路径；选中子对话默认分这个对话，可切
  // 「在其下新建子对话」，选中根对话在其下新建。
  const renderAssignTree = () => {
    const live = s.sessions.filter((x) => !x.archived);
    const byId = new Map(live.map((x) => [x.id, x]));
    const kids = new Map<string, typeof live>();
    const roots: typeof live = [];
    for (const x of live) {
      if (x.parent && byId.has(x.parent)) {
        const arr = kids.get(x.parent) ?? [];
        arr.push(x); kids.set(x.parent, arr);
      } else roots.push(x);
    }
    const q = assignSearch.trim().toLowerCase();
    const match = new Set<string>();
    if (q) {
      for (const x of live) {
        if (!x.title.toLowerCase().includes(q)) continue;
        let cur: typeof x | undefined = x;
        while (cur && !match.has(cur.id)) {
          match.add(cur.id);
          cur = cur.parent ? byId.get(cur.parent) : undefined;
        }
      }
    }
    const pickId = assignPickId || s.activeId || '';
    const pick = byId.get(pickId);
    const rows: React.ReactNode[] = [];
    const walk = (list: typeof live, depth: number,
      path: string[]) => {
      for (const x of list) {
        if (q && !match.has(x.id)) continue;
        const childList = kids.get(x.id) ?? [];
        const collapsed = !q && assignCollapsed.has(x.id);
        const isMatch = !q || x.title.toLowerCase().includes(q);
        rows.push(
          <div key={x.id} style={{ marginLeft: depth * 20 }}>
            <div className={`team-assign-row${x.id === pickId ? ' on' : ''}`
              + `${q && !isMatch ? ' ancestor' : ''}`}
              role="button" tabIndex={0} aria-pressed={x.id === pickId}
              title={[...path, x.title].join(' / ')}
              onClick={() => {
                setAssignPickId(x.id);
                if (x.parent && byId.has(x.parent)) {
                  setParentSessionId(x.parent);
                  setExistingChildId(x.id);
                } else {
                  setParentSessionId(x.id);
                  setExistingChildId('');
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  (e.currentTarget as HTMLElement).click();
                }
              }}>
              {childList.length > 0 ? (
                <button type="button" className="team-assign-toggle"
                  aria-label={collapsed ? `展开 ${x.title}` : `折叠 ${x.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setAssignCollapsed((prev) => {
                      const next = new Set(prev);
                      if (next.has(x.id)) next.delete(x.id);
                      else next.add(x.id);
                      return next;
                    });
                  }}>{collapsed ? '▶' : '▼'}</button>
              ) : <span className="team-assign-toggle leaf">·</span>}
              <span className="team-assign-title">{x.title}</span>
              {childList.length > 0 && (
                <span className="team-assign-count">
                  {childList.length} 个子对话</span>)}
            </div>
          </div>);
        if (!collapsed) walk(childList, depth + 1, [...path, x.title]);
      }
    };
    walk(roots, 0, []);
    const pickIsChild = !!(pick?.parent && byId.has(pick.parent));
    return (<>
      <input className="team-input team-assign-search"
        value={assignSearch} placeholder="搜索对话（保留层级路径）"
        aria-label="搜索要分配的对话"
        onChange={(e) => setAssignSearch(e.target.value)} />
      <div className="team-assign-tree" role="tree"
        aria-label="按层级选择要分配的对话">
        {rows.length ? rows
          : <p className="team-assign-empty">没有匹配的对话，换个关键词。</p>}
      </div>
      {pick && (
        <p className="mp-intro" style={{ marginTop: 8 }}>
          {existingChildId
            ? `把已有子对话「${pick.title}」分给队友`
              + `（父对话「${byId.get(pick.parent!)?.title ?? ''}」）`
            : `在「${pick.title}」下新建子对话分派`}
        </p>)}
      {pickIsChild && (
        <div className="team-assign-mode">
          <button type="button"
            className={`chip-btn${existingChildId ? ' on' : ''}`}
            aria-pressed={!!existingChildId}
            onClick={() => {
              setParentSessionId(pick!.parent!);
              setExistingChildId(pick!.id);
            }}>分这个对话</button>
          <button type="button"
            className={`chip-btn${existingChildId ? '' : ' on'}`}
            aria-pressed={!existingChildId}
            onClick={() => {
              setParentSessionId(pick!.id);
              setExistingChildId('');
            }}>在其下新建子对话</button>
        </div>)}
    </>);
  };

  // 超级智能体面板（进房申请全部模型）：按队友列出其
  // profile 上报的全部模型，默认全选一键申请全部（可逐
  // 模型取消勾选只申请子集）；同意后每模型一路可勾选
  // 并行、单模型撤销或整队友撤销。不用 IP 添加/先加好友，
  // 只要在同一房间就能申请，申请经房间事件送达。
  const superOthers = [CAPTAIN_ID, ...rosterMembers]
    .filter((id) => id !== myId);
  const superIncoming = (relayState?.incoming ?? [])
    .filter((g) => g.status === 'accepted' && g.kind === 'super'
      && (!superPanel || g.sessionId === superPanel.sessionId));
  const superAcceptedSlots = superPanel
    ? superIncoming.map(
      (g) => `${api.TEAM_SUPER_SLOT_PREFIX}${g.id}`) : [];
  const superPicked = superPanel
    ? selectedSuperSlots(s.superSelection, superPanel.sessionId,
      superAcceptedSlots) : [];
  const superGranted = (relayState?.grants ?? [])
    .filter((g) => g.status === 'accepted' && g.kind === 'super');
  const gotoTeamPage = () => {
    setSuperPanel(null);
    s.setPanel('team');
  };
  const superBlock = superPanel && createPortal(
    <div className="team-overlay center" role="presentation"
      onClick={() => setSuperPanel(null)}>
      <div className="team-remark-box" role="dialog"
        aria-label="组成超级智能体"
        style={{ width: 560, maxWidth: '94vw',
          maxHeight: '86vh', overflowY: 'auto' }}
        onClick={(e) => e.stopPropagation()}>
        <b>组成超级智能体 · {superPanel.sessionTitle}</b>
        <p className="mp-intro">
          队友只要进入房间，他的全部模型就在下面列出，不用
          IP 添加、不用先加好友：默认全选，一键申请全部
          （也可取消勾选只申请子集），对方弹窗同意后每模型
          一路、勾选谁发送时就用谁并行解题，经他电脑中转、
          密钥不出他电脑。难度路由：简单题只跑首路、未命中
          升级三路、难题才全路并行；弱路无新事实自动摘除。
          {superAcceptedSlots.length > 0
            ? `当前已勾选 ${superPicked.length}/${superAcceptedSlots.length} 路。`
            : ''}
        </p>
        {!s.team ? (
          <div className="super-empty">
            <p className="mp-intro">还没组队：先到团队协作建房或加入房间，
              队员进来后右击对话再组成超级智能体。</p>
            <button type="button" className="btn primary"
              onClick={gotoTeamPage}>
              <span className="ic">{IconTeam}</span>
              去团队协作建房/加入</button>
          </div>
        ) : superOthers.length === 0 ? (
          <div className="super-empty">
            <p className="mp-intro">房间里还没有其他队员：
              先去团队页邀请队员进来，他一进房全部模型就
              能在这里申请。</p>
            <button type="button" className="btn primary"
              onClick={gotoTeamPage}>
              <span className="ic">{IconTeam}</span>
              去团队页邀请队员</button>
          </div>
        ) : (
          <div className="team-skill-list">
            {superOthers.map((id) => {
              const out = [...(relayState?.superOutgoing ?? [])]
                .reverse().find((r) => r.memberId === id
                  && r.sessionId === superPanel.sessionId);
              const online = isOnline(
                collab.profiles, id, nowTick, clockOffsetMs);
              const allModels = assignableModels(
                collab.profiles[id]);
              const pickedModels = superModelPick[id]
                ? allModels.filter(
                  (m) => superModelPick[id].includes(m))
                : allModels;
              const grantedHere = superIncoming.filter(
                (g) => g.memberId === id
                  || (out && g.requestId === out.id));
              const toggleModel = (slot: string) => {
                const cur = superModelPick[id] ?? allModels;
                setSuperModelPick((prev) => ({ ...prev,
                  [id]: cur.includes(slot)
                    ? cur.filter((m) => m !== slot)
                    : [...cur, slot] }));
              };
              return (
                <div key={id} style={{ marginBottom: 10 }}>
                  <div className="team-drawer-row">
                    <span style={{ flex: 1, minWidth: 0 }}>
                      <b>{nameOf(id)}</b>
                      <small>{online ? '在线' : '离线（申请先经房间送达，他回来能看到）'}
                        {allModels.length
                          ? ` · 全部模型 ${allModels.length} 个`
                          : ' · 模型列表还没上报'}
                        {out ? ` · ${out.status === 'accepted'
                          ? `已授权 ${grantedHere.length} 个模型`
                          : out.status === 'pending'
                            ? '已申请，等他同意'
                            : out.status === 'declined'
                              ? '已拒绝，可再申请'
                              : '申请失败，可重试'}` : ''}</small>
                    </span>
                    {grantedHere.length > 0 && (
                      <button type="button" className="chip-btn"
                        disabled={superBusy === id}
                        onClick={() => void revokeSuper(
                          out?.id ?? grantedHere[0].requestId
                            ?? grantedHere[0].id,
                          id, { scope: 'all' })}>
                        撤销全部</button>)}
                    <button type="button" className="chip-btn"
                      disabled={superBusy === id
                        || out?.status === 'pending'}
                      onClick={() => void sendSuperRequest(id)}>
                      {out?.status === 'pending' ? '等待同意'
                        : superBusy === id ? '申请中…'
                        : allModels.length
                          && pickedModels.length < allModels.length
                          ? `申请所选 ${pickedModels.length} 个`
                          : '一键申请全部模型'}</button>
                  </div>
                  {allModels.length === 0 ? (
                    <p className="mp-intro" style={{ margin: '2px 0 6px 12px' }}>
                      还没读到他的模型列表（对方打开团队页/心跳
                      上报后自动显示）；也可以直接点申请全部，
                      他同意时授权本机全部模型。</p>
                  ) : allModels.map((slot) => {
                    const granted = grantedHere.find(
                      (g) => g.slot === slot);
                    const laneSlot = granted
                      ? `${api.TEAM_SUPER_SLOT_PREFIX}${granted.id}`
                      : '';
                    const picked = !!laneSlot
                      && superPicked.includes(laneSlot);
                    const applyPicked = pickedModels.includes(slot);
                    return (
                      <div className="team-drawer-row" key={slot}
                        style={{ marginLeft: 12 }}>
                        <span style={{ flex: 1, minWidth: 0 }}>
                          <small>{slot}
                            {granted
                              ? (picked
                                ? ' · 已授权，发送时参与'
                                : ' · 已授权，未勾选不参与')
                              : ''}</small>
                        </span>
                        {granted ? (<>
                          <button type="button"
                            className={`chip-btn super-check${picked ? ' on' : ''}`}
                            aria-pressed={picked}
                            title={picked
                              ? '取消勾选：发送时不用这一路'
                              : '勾选：发送时用这一路并行'}
                            onClick={() => s.toggleSuperSlot(
                              superPanel.sessionId, laneSlot,
                              superAcceptedSlots)}>
                            <span className="ic">{IconCheck}</span>
                            {picked ? '已勾选' : '勾选'}</button>
                          <button type="button" className="chip-btn"
                            disabled={superBusy === granted.id}
                            onClick={() => void revokeSuper(
                              granted.id, granted.id,
                              { modelSlot: slot })}>
                            撤销此模型</button>
                        </>) : (
                          <button type="button"
                            className={`chip-btn super-check${applyPicked ? ' on' : ''}`}
                            aria-pressed={applyPicked}
                            title={applyPicked
                              ? '取消勾选：这次不申请这个模型'
                              : '勾选：申请这个模型'}
                            onClick={() => toggleModel(slot)}>
                            <span className="ic">{IconCheck}</span>
                            {applyPicked ? '申请' : '不申请'}</button>)}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        )}
        {superGranted.length > 0 && (
          <div className="team-skill-list">
            <p className="mp-intro">你已授权给队友的模型
              （经你电脑中转，撤销立即失效）：</p>
            {superGranted.map((g) => (
              <div key={g.id} style={{ marginBottom: 8 }}>
                <div className="team-drawer-row">
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <b>{g.memberName}</b>
                    <small>作用于对话「{g.sessionTitle}」
                      · {(g.models ?? []).filter((m) =>
                        !(g.revokedModels ?? [])
                          .includes(m.slot)).length} 个模型</small>
                  </span>
                  <button type="button" className="chip-btn"
                    disabled={superBusy === g.id}
                    onClick={() => void revokeSuper(
                      g.id, g.id, { scope: 'all' })}>
                    撤销授权（全部）</button>
                </div>
                {(g.models ?? [])
                  .filter((m) => !(g.revokedModels ?? [])
                    .includes(m.slot))
                  .map((m) => (
                    <div className="team-drawer-row" key={m.slot}
                      style={{ marginLeft: 12 }}>
                      <span style={{ flex: 1, minWidth: 0 }}>
                        <small>{m.slot}</small></span>
                      <button type="button" className="chip-btn"
                        disabled={superBusy === `${g.id}:${m.slot}`}
                        onClick={() => void revokeSuper(
                          g.id, `${g.id}:${m.slot}`,
                          { modelSlot: m.slot })}>
                        撤销此模型</button>
                    </div>
                  ))}
              </div>
            ))}
          </div>
        )}
        <div className="team-remark-foot">
          <button type="button" className="btn-line"
            onClick={() => {
              const store = useAppStore.getState();
              store.setMulti({ ...store.multi, enabled: true });
              s.showNotice(store.multi.slots[0] || store.modelId
                ? '你的多智能体已开启：回对话发送即与勾选队友并行'
                : '先在输入框选一个自己的模型，多智能体主智能体才有模型');
            }}>开启我的多智能体</button>
          <button type="button" className="btn primary"
            onClick={() => {
              const targetId = superPanel.sessionId;
              setSuperPanel(null);
              s.setPanel(null);
              void s.selectSession(targetId);
            }}>完成，回对话</button>
        </div>
      </div>
    </div>, document.body);

  const overlays = <>{alertsBlock}{addDrawer}{friendPanel}{ctxMenuBlock}{remarkBlock}{skillBlock}{modelBlock}{superBlock}</>;


  if (offline) {
    return (
      <div>{pageHead}{overlays}<div className="empty"><div className="ring-lg" />
        本地服务未连接<br />团队房间由本地服务托管，连上本地服务后再组队
      </div></div>
    );
  }

  if (s.team) {
    const team = s.team;
    const snapshot = collab.captainSnapshot;
    const topTasks = collab.tasks.filter((t) => !t.parentTaskId);
    const subtasksOf = (id: string) =>
      collab.tasks.filter((t) => t.parentTaskId === id);
    const chatMsgs = reconcileChat(collab.chat, pendingChat);
    const memberIds = rosterMembers;
    const canEditStatus = (t: TeamTask) =>
      team.role === 'captain' || !t.assignee || t.assignee === myId
      // 指派人已不在房间（退出/被踢）：队员改状态即认领，
      // 与归约层同口径，界面不把可认领任务锁死
      || (t.assignee !== CAPTAIN_ID && !memberIds.includes(t.assignee));
    const profileLine = (id: string) => {
      const p = collab.profiles[id];
      if (!p) return '资料未同步（对方打开团队页后自动显示模型）';
      const multi = p.multiModels.filter(Boolean);
      const assigned = collab.modelAssigns[id]?.model;
      return `模型 ${p.model || '未选'}`
        + (assigned && assigned !== p.model
          ? ` · 队长指定 ${assigned}（待生效）` : '')
        + (multi.length > 1 ? ` · 多智能体 ${multi.join(' / ')}` : '');
    };
    const renderTask = (t: TeamTask, depth: number): React.ReactNode => {
      const assigneeOnline = !!t.assignee
        && (t.assignee === myId
          || isOnline(collab.profiles, t.assignee, nowTick, clockOffsetMs));
      const taskGrey = collab.dissolved
        || (!!t.assignee && t.status !== 'done' && !assigneeOnline);
      return (
      <div key={t.id} style={{ marginLeft: depth * 18 }}>
        <div className={`task-item${taskGrey ? ' team-task-grey' : ''}`}>
          <b className="ic-inline">{IconScope} {t.title}</b>
          <p className="mp-intro" style={{ margin: '4px 0' }}>
            {t.parentSessionTitle ? `主对话「${t.parentSessionTitle}」拆分 · ` : ''}
            指派 {t.assignee
              ? `${nameOf(t.assignee)}（${assigneeOnline ? '在线' : '离线'}）`
              : '未指派'}
            {t.assignee === myId ? ' · 我的任务' : ''}
            {' '}<span className={`team-task-status st-${t.status}`}>
              {TASK_STATUS_LABEL[t.status]}</span>
          </p>
          <div className="plug-meta">
            {canEditStatus(t) && (['todo', 'doing', 'done'] as TeamTaskStatus[])
              .filter((st) => st !== t.status)
              .map((st) => (
                <button
                  key={st} className="chip-btn"
                  onClick={() => void setTaskStatus(t, st)}
                >标{TASK_STATUS_LABEL[st]}</button>
              ))}
            {(t.assignee === myId || team.role === 'captain') && (
              <button
                className="chip-btn" disabled={busy}
                onClick={() => void run(() => startTask(t), '打开中…')}
              >{effectiveTaskSessions[t.id] ? '打开我的子对话' : '建子对话做任务'}</button>
            )}
            {team.role === 'captain' && t.status !== 'done' && t.assignee
              && t.assignee !== CAPTAIN_ID && (
              <button className="chip-btn"
                onClick={() => void takeoverOne(t)}>
                {Object.values(collab.takeoverRequests).some(
                  (r) => r.status === 'pending'
                    && r.taskIds.includes(t.id))
                  ? '已请求接管，等对方同意' : '接管任务'}</button>
            )}
            {team.role === 'captain' && t.status !== 'done' && (
              <McSelect aria-label={`改派任务 ${t.title}`}
                value={t.assignee || CAPTAIN_ID}
                options={[
                  { value: CAPTAIN_ID, label: '改派：队长自己' },
                  ...memberIds.map((id) => ({
                    value: id,
                    label: `改派：${nameOf(id)}`
                      + (isOnline(collab.profiles, id, nowTick, clockOffsetMs) ? '（在线）' : '（离线）'),
                  })),
                ]}
                onChange={(v) => {
                  if (v === t.assignee) return;
                  void reassignTask(t, v);
                }} />
            )}
            {(t.assignee === myId || team.role === 'captain') && (
            <button
              className="chip-btn"
              onClick={() => {
                setSubtaskFor(subtaskFor === t.id ? null : t.id);
                setSubtaskTitle('');
              }}
            >加子任务分工</button>
            )}
          </div>
          {subtaskFor === t.id && (
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <input
                className="team-input" style={{ marginTop: 0, flex: 1, minWidth: 0 }}
                value={subtaskTitle} placeholder="子任务：我来负责这一块"
                onChange={(e) => setSubtaskTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    void run(() => addSubtask(t), '建子任务中…');
                  }
                }}
              />
              <button
                className="btn primary" disabled={busy || !subtaskTitle.trim()}
                onClick={() => void run(() => addSubtask(t), '建子任务中…')}
              >建子任务</button>
            </div>
          )}
        </div>
        {subtasksOf(t.id).map((sub) => renderTask(sub, depth + 1))}
      </div>
      );
    };
    const renderSnapSessions = (
      snap: TeamSnapshot, ownerLabel: string, importable: boolean,
    ) => orderSnapTree(snap.sessions).map(({ sess, depth, last, orphan }) => (
      <div className="plug-card" key={`${ownerLabel}-${sess.id}`}
        style={{
          marginLeft: depth * 22,
          borderLeft: depth ? '2px solid var(--line, rgba(128,128,128,.35))' : undefined,
        }}>
        <b>{depth ? `${last ? '└─ ' : '├─ '}` : ''}{sess.title}</b>
        <span className="src-badge" style={{ marginLeft: 8 }}>
          {snapDepthLabel(depth, orphan)}
        </span>
        <p>
          {sess.messages.length} 条消息 · {sess.nodes.length} 个记忆节点
          {sess.goal ? ` · 目标：${sess.goal}` : ''}
        </p>
        <div className="plug-meta">
          <button
            className="chip-btn"
            onClick={() => setOpenMirrorId(
              openMirrorId === `${ownerLabel}-${sess.id}`
                ? null : `${ownerLabel}-${sess.id}`)}
          >{openMirrorId === `${ownerLabel}-${sess.id}` ? '收起' : '只读查看'}</button>
          {importable && (
            <button
              className="chip-btn"
              disabled={busy || imported.has(`${team.captainUrl ?? ''}|${team.code}|${sess.id}|${sess.updated}`)}
              onClick={() => void importMirror(sess)}
            >{imported.has(`${team.captainUrl ?? ''}|${team.code}|${sess.id}|${sess.updated}`)
              ? '已导入本机'
              : importingId === sess.id ? '导入中…' : '导入到本机'}</button>
          )}
        </div>
        {openMirrorId === `${ownerLabel}-${sess.id}` && (
          <div className="mirror-msgs">
            {sess.messages.length === 0 && <p className="mp-intro">暂无消息</p>}
            {sess.messages.map((m, i) => (
              <div key={i} className={`mirror-msg${m.role === 'user' ? ' user' : ''}`}>
                <b>{m.role === 'user' ? ownerLabel : '忆链'}</b>
                <MirrorMsgText text={m.text} limit={600}
                  showNotice={s.showNotice} />
              </div>
            ))}
          </div>
        )}
      </div>
    ));
    const slots: (string | null)[] = [
      CAPTAIN_ID, ...memberIds,
      ...Array.from({ length: Math.max(0, MAX_TEAM_SLOTS - 1 - memberIds.length) },
        () => null),
    ].slice(0, MAX_TEAM_SLOTS);
    // ready 只算在线：离线者旧准备态不凑全员已准备
    const readyCount = readyOnlineCount(collab.ready, collab.profiles,
      [CAPTAIN_ID, ...memberIds], myId, nowTick, clockOffsetMs);
    const allReady = memberIds.length > 0
      && readyCount === memberIds.length + 1;
    const flow = events.filter((e) => !['profile','snapshot','member-snapshot'].includes(e.type)).slice(-30).reverse();
    return (
      <div className={`team-inroom${collab.dissolved ? ' team-dissolved' : ''}`}>
        {pageHead}
        {overlays}
        {collab.dissolved && (
          <div className="form-err" role="alert">
            房间已解散：团队任务对话已变灰。
            {team.role === 'captain'
              ? '点下方「重新开房」恢复，队友上线后自动可用。'
              : '等队长重新开房，你上线后自动恢复可用。'}
          </div>
        )}
        {collab.announcement && (
          <p className="team-announce">队长公告：{collab.announcement}</p>
        )}
        {invitesBlock}
        {collab.pendingTransfer
          && collab.pendingTransfer.toMemberId === myId
          && team.role === 'member' && (
          <div className="form-err" role="alert">
            队长要把队长转给你。接任后你的电脑成为新队长机，
            全队自动切到你的房间。
            <button
              className="btn primary" style={{ marginLeft: 10 }} disabled={busy}
              onClick={() => void run(acceptTransfer, '接任中…')}
            >接任队长</button>
          </div>
        )}
        <div className="team-refactor-layout">
          {/* 0.4.71 Avery：房间界面繁琐，左侧 deco 分类
              导航一页一类不堆叠，每类一句说明新手能玩懂 */}
          <nav className="team-deco" aria-label="团队分类导航">
            {([
              ['home', '房间', `席位 · 准备 ${readyCount}/${memberIds.length + 1} · 码`, IconTeam],
              ['work', '协作', `任务 ${collab.tasks.length} · 分派 · 视角`, IconScope],
              ['msg', '消息', `聊天 ${chatMsgs.length} · 好友 · 申请`, IconStar],
            ] as const).map(([cat, label, desc, icon]) => {
              const on = cat === 'home'
                ? teamView === 'home' && !teamDrawer
                : cat === 'work'
                  ? teamDrawer === 'assign' || teamDrawer === 'tasks'
                  : teamDrawer === 'chat';
              return (
                <button key={cat} className={on ? 'on' : ''} aria-pressed={on} title={`${label} · ${desc}`} aria-label={label}
                  onClick={() => {
                    if (cat === 'home') { setTeamView('home'); setTeamDrawer(null); }
                    else if (cat === 'work') setTeamDrawer(team.role === 'captain' ? 'assign' : 'tasks');
                    else setTeamDrawer('chat');
                  }}>
                  <span className="team-deco-row">
                    <span className="ic-inline">{icon}</span>
                  </span>
                  
                </button>
              );
            })}
            <button className={teamView === 'info' && !teamDrawer ? 'on' : ''} aria-pressed={teamView === 'info' && !teamDrawer} aria-label="协作信息" onClick={() => { setTeamView('info'); setTeamDrawer(null); }} title="协作信息">{IconTable}</button>
            <button className={teamView === 'god' && !teamDrawer ? 'on' : ''} aria-pressed={teamView === 'god' && !teamDrawer} aria-label="上帝视角" onClick={() => { setTeamView('god'); setTeamDrawer(null); }} title="上帝视角">{IconLayout}</button>
            <button className={teamDrawer === 'room' ? 'on' : ''} aria-pressed={teamDrawer === 'room'} aria-label="房间设置" onClick={() => setTeamDrawer('room')} title="房间设置">{IconGear}</button>
            <button className={teamDrawer === 'flow' ? 'on' : ''} aria-pressed={teamDrawer === 'flow'} aria-label="动态" onClick={() => setTeamDrawer('flow')} title="动态">{IconRefresh}</button>
            <button className={teamDrawer === 'friends' ? 'on' : ''} aria-pressed={teamDrawer === 'friends'} aria-label="好友申请/私信" onClick={() => setTeamDrawer('friends')} title="好友申请/私信">{IconUser}</button>
          </nav>
          <div className="team-refactor-main">
        {teamView === 'info' && (<>
          <section className="team-mod" aria-label="协作信息">
            <h2 className="team-mod-t">协作信息
              <span className="team-board-sub">
                点行进上帝视角，头像右击更多操作</span></h2>
            <div className="team-info-summary">
              <div><b>{memberIds.length + 1}/{MAX_TEAM_SLOTS}</b><span>在房</span></div>
              <div><b>{[CAPTAIN_ID, ...memberIds].filter((id) => id === myId
                || isOnline(collab.profiles, id, nowTick, clockOffsetMs)).length}</b><span>在线</span></div>
              <div><b>{readyCount}/{memberIds.length + 1}</b><span>已准备</span></div>
              <div><b>{collab.tasks.filter((x) => x.status === 'done').length}/{collab.tasks.length}</b><span>任务完成</span></div>
              <div><b>{chatMsgs.length}</b><span>队伍消息</span></div>
              <div><b>{syncLive ? '实时' : '重连'}</b><span>同步</span></div>
            </div>
            <div className="team-info-tablewrap">
            <table className="team-info-table">
              <thead><tr>
                <th>队员</th><th>状态</th><th>模型</th><th>任务进度</th>
                <th>用量（已加载）</th><th>Skill 作用域</th><th>快照</th>
              </tr></thead>
              <tbody>
              {[CAPTAIN_ID, ...memberIds].map((id) => {
                const mine = collab.tasks.filter((x) => x.assignee === id);
                const done = mine.filter((x) => x.status === 'done').length;
                const doing = mine.filter((x) => x.status === 'doing').length;
                const todo = mine.filter((x) => x.status === 'todo').length;
                const pct = mine.length ? Math.round(done / mine.length * 100) : 0;
                const online = id === myId || isOnline(
                  collab.profiles, id, nowTick, clockOffsetMs);
                const ready = isReadyOnline(collab.ready, collab.profiles,
                  id, myId, nowTick, clockOffsetMs);
                const prof = collab.profiles[id];
                const usage = id === myId ? localUsage() : prof?.usage;
                const scope = collab.skillScopes[id];
                const snap = id === CAPTAIN_ID ? snapshot
                  : collab.memberSnapshots[id];
                const maxChars = Math.max(1, ...[CAPTAIN_ID, ...memberIds]
                  .map((x) => (x === myId ? localUsage()
                    : collab.profiles[x]?.usage)?.chars ?? 0));
                return (
                  <tr key={id} onClick={() => gotoGod(id)}
                    className={online ? '' : 'off'}>
                    <td><div className="team-info-who">
                      <span className="ava team-ctx-ava" title="右击更多操作"
                        onContextMenu={(e) => openCtxMenu(e, id)}>
                        {nameOf(id).slice(0, 1).toUpperCase()}
                        <i className={`team-peer-dot${online ? ' on' : ''}`} />
                      </span>
                      <span><b>{nameOf(id)}{id === myId ? '（我）' : ''}
                        {id === CAPTAIN_ID ? ' · 队长' : ''}</b>
                        {remarks[id] && remarks[id] !== origName(id)
                          && <small>原名 {origName(id)}</small>}
                        {(id === myId ? s.healthVersion : prof?.version)
                          && <small>v{(id === myId ? s.healthVersion
                            : prof?.version ?? '').replace(/^v/i, '')}
                            {versionMismatch(s.healthVersion,
                              id === myId ? s.healthVersion
                                : prof?.version ?? '')
                              ? ' · 版本不一致' : ''}</small>}</span>
                    </div></td>
                    <td><span className={`team-state${online ? ' on' : ''}`}>
                      {online ? '在线' : '离线'}</span>
                      <small>{ready ? '已准备' : '未准备'}
                        {usage?.busy ? ' · 生成中' : ''}</small></td>
                    <td><b>{prof?.model || '未选'}</b>
                      {collab.modelAssigns[id]?.model
                        && collab.modelAssigns[id].model !== prof?.model
                        && <small>队长指定 {collab.modelAssigns[id].model}（待生效）</small>}
                      {(() => {
                        const grant = relayState?.grants.find(
                          (g) => g.memberId === id
                            && (g.status === 'pending'
                              || g.status === 'accepted'));
                        return grant ? (
                          <small>队长分配 {grant.model}
                            {grant.status === 'accepted'
                              ? ` · 已用 ${grant.usage.calls} 次`
                                + ` · 约 ${grant.usage.total} tokens`
                              : ' · 等他确认'}</small>
                        ) : null;
                      })()}
                      {prof && prof.multiModels.filter(Boolean).length > 1
                        && <small>多智能体 {prof.multiModels.filter(Boolean).join(' / ')}</small>}
                      {!prof && <small>资料未同步</small>}
                      {team.role === 'captain' && id !== CAPTAIN_ID && (
                        <button className="chip-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            setModelEdit({ memberId: id, manual: '' });
                          }}>分配模型</button>
                      )}</td>
                    <td><div className="team-viz-bar" role="img"
                        aria-label={`任务完成 ${pct}%`}>
                        <i style={{ width: `${pct}%` }} /></div>
                      <small>{mine.length
                        ? `完成 ${done}/${mine.length}（${pct}%）· 进行 ${doing} · 待办 ${todo}`
                        : '暂无任务'}</small></td>
                    <td>{usage ? (<>
                      <div className="team-viz-bar chars"><i style={{
                        width: `${Math.round(usage.chars / maxChars * 100)}%` }} /></div>
                      <small>对话 {usage.sessions} · 消息 {usage.messages}
                        {' '}· 节点 {usage.nodes} · 字 {usage.chars}</small>
                    </>) : <small>未同步</small>}</td>
                    <td>{scope && scope.skills.length > 0
                      ? <span className="team-skill-chips">
                          {scope.skills.slice(0, 3).map((sk) => <i key={sk}>{sk}</i>)}
                          {scope.skills.length > 3
                            && <i>+{scope.skills.length - 3}</i>}
                        </span>
                      : <small>未设置</small>}</td>
                    <td>{snap
                      ? <small>{snap.sessions.length} 个对话<br />
                          {new Date(snap.at).toLocaleTimeString('zh-CN')}</small>
                      : <small>未发布</small>}</td>
                  </tr>
                );
              })}
              {Array.from({ length: Math.max(0,
                MAX_TEAM_SLOTS - 1 - memberIds.length) },
                (_, i) => (
                  <tr key={`empty-${i}`} className="team-info-empty">
                    <td><div className="team-info-who">
                      <span className="ava">+</span>
                      <span><b>空位</b><small>等待队员加入</small></span>
                    </div></td>
                    <td><small>—</small></td><td><small>—</small></td>
                    <td><small>—</small></td><td><small>—</small></td>
                    <td><small>—</small></td><td><small>—</small></td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </section>
        </>)}
        {teamView === 'god' && (() => {
          const allIds = [CAPTAIN_ID, ...memberIds];
          const ordered = [...godOrder.filter((id) => allIds.includes(id)),
            ...allIds.filter((id) => !godOrder.includes(id))];
          const snapOf = (id: string): TeamSnapshot | null => (
            // 本人窗口走本机实时组装（队长也不等自己发布的
            // 快照回流），队长窗口（队员视角）走发布快照
            id === myId ? myGodSnap
            : id === CAPTAIN_ID ? snapshot
            : collab.memberSnapshots[id] ?? null);
          const moveWin = (id: string, dir: -1 | 1) => {
            const cur = [...ordered];
            const i = cur.indexOf(id); const j = i + dir;
            if (i < 0 || j < 0 || j >= cur.length) return;
            [cur[i], cur[j]] = [cur[j], cur[i]];
            setGodOrder(cur);
          };
          const takeoverWin = (id: string) => {
            if (id === myId) { s.setPanel(null); return; }
            // 在线发接管请求等对方弹窗同意；离线直接全部接管
            void takeoverMember(id);
          };
          const winIds = godFocus && allIds.includes(godFocus)
            ? [godFocus]
            : godLayout === 'one' ? ordered.slice(0, 1)
            : ordered.slice(0, 4);
          return (
            <section className="team-mod team-god" aria-label="上帝视角">
              <div className="team-god-bar">
                <h2 className="team-mod-t">上帝视角
                  <span className="team-board-sub">
                    投屏四窗 · 一行两个 · 克隆对话窗口</span></h2>
                <div className="team-god-layouts" role="group"
                  aria-label="窗口组合">
                  {([['2x2', '四窗 2×2'], ['row', '横排'],
                    ['col', '竖排'], ['one', '单窗']] as const)
                    .map(([v, label]) => (
                      <button key={v}
                        className={godLayout === v && !godFocus ? 'on' : ''}
                        onClick={() => { setGodLayout(v); setGodFocus(''); }}>
                        {label}</button>
                    ))}
                </div>
                <label className="team-god-zoom">缩放
                  <input type="range" min={0.6} max={1.5} step={0.1}
                    value={godZoom} aria-label="投屏缩放"
                    onChange={(e) => setGodZoom(Number(e.target.value))} />
                  {Math.round(godZoom * 100)}%
                </label>
              </div>
              <div className={`team-god-grid lay-${godFocus ? 'one' : godLayout}`}
                style={{ fontSize: `${godZoom}em` }}>
                {winIds.map((id) => {
                  const snap = snapOf(id);
                  const online = id === myId || isOnline(
                    collab.profiles, id, nowTick, clockOffsetMs);
                  const sess = snap?.sessions.find(
                    (x) => x.id === godSess[id]) ?? snap?.sessions[0];
                  const usage = id === myId ? localUsage()
                    : collab.profiles[id]?.usage;
                  const nodeCount = snap?.sessions.reduce(
                    (n, x) => n + x.nodes.length, 0) ?? 0;
                  return (
                    <article key={id}
                      className={`team-god-win${online ? '' : ' off'}`}
                      data-team-god-usage={id === godMemberId ? '' : undefined}>
                      <header className="team-god-winhead">
                        <span className="ava team-ctx-ava" title="右击更多操作"
                          onContextMenu={(e) => openCtxMenu(e, id)}>
                          {nameOf(id).slice(0, 1).toUpperCase()}
                          <i className={`team-peer-dot${online ? ' on' : ''}`} />
                        </span>
                        <span className="team-god-who">
                          <b>{nameOf(id)}{id === CAPTAIN_ID ? ' · 队长' : ''}
                            {id === myId ? '（我）' : ''}</b>
                          <small>{online ? '在线' : '离线'} · {profileLine(id)}</small>
                        </span>
                        <span className="team-god-winbtns">
                          <button title="左移组合" aria-label="左移窗口"
                            onClick={() => moveWin(id, -1)}>←</button>
                          <button title="右移组合" aria-label="右移窗口"
                            onClick={() => moveWin(id, 1)}>→</button>
                          <button onClick={() => setGodFocus(
                            godFocus === id ? '' : id)}>
                            {godFocus === id ? '还原' : '放大'}</button>
                          {(id === myId || team.role === 'captain') && (
                          <button className="take" disabled={busy}
                            onClick={() => takeoverWin(id)}>
                            {id === myId ? '回我的对话'
                              : Object.values(collab.takeoverRequests).some(
                                (r) => r.status === 'pending'
                                  && r.toMemberId === id)
                                ? '已请求接管，等对方同意'
                                : '接管控制'}</button>
                          )}
                        </span>
                      </header>
                      <div className="team-god-clone">
                        <aside className="team-god-sesslist">
                          {orderSnapTree(snap?.sessions ?? [])
                            .map(({ sess: x, depth, last, orphan }) => (
                            <button key={x.id}
                              className={sess?.id === x.id ? 'on' : ''}
                              style={{ marginLeft: depth * 16, textAlign: 'left' }}
                              title={snapDepthLabel(depth, orphan)}
                              onClick={() => setGodSess(
                                (prev) => ({ ...prev, [id]: x.id }))}>
                              <b>{depth ? `${last ? '└─ ' : '├─ '}` : ''}{x.title}</b>
                              <small>{snapDepthLabel(depth, orphan)} · {x.messages.length} 条 · {x.nodes.length} 节点</small>
                            </button>
                          ))}
                          {!snap && <p>还没发布工作区快照</p>}
                          {snap && snap.sessions.length === 0
                            && <p>快照里还没有对话</p>}
                        </aside>
                        <div className="team-god-chat">
                          <div className="team-god-chattitle">
                            {sess ? sess.title : '暂无对话'}
                            {sess?.goal ? <small>目标：{sess.goal}</small> : null}
                          </div>
                          <StickScroll className="team-god-msgs"
                            sig={`${sess?.id ?? ''}:${sess?.messages.length ?? 0}:${sess?.messages[sess.messages.length - 1]?.text.length ?? 0}`}>
                            {(sess?.messages ?? []).map((m, i) => (
                              <div key={`${sess?.id ?? ''}-${i}`}
                                className={`team-god-msg ${m.role}`}>
                                <MirrorMsgText text={m.text} limit={1200}
                                  showNotice={s.showNotice} />
                              </div>
                            ))}
                            {sess && sess.messages.length === 0
                              && <p className="mp-intro">暂无消息</p>}
                          </StickScroll>
                          <div className="team-god-composer" aria-hidden="true">
                            <span>{online
                              ? '投屏只读 · 点接管控制发请求，对方弹窗同意后接管'
                              : '离线投屏 · 点接管控制接手全部任务'}</span>
                          </div>
                        </div>
                      </div>
                      <footer className="team-god-winfoot"
                        data-team-god-console={id === godMemberId ? '' : undefined}>
                        <span>{usageLine(usage)}</span>
                        <span>链式记忆节点 {nodeCount}
                          {snap ? ` · 快照 ${new Date(snap.at)
                            .toLocaleTimeString('zh-CN')}` : ''}</span>
                        {(collab.skillScopes[id]?.skills.length ?? 0) > 0 && (
                          <span className="team-skill-chips">
                            {collab.skillScopes[id].skills.map(
                              (sk) => <i key={sk}>{sk}</i>)}
                          </span>
                        )}
                        {id === myId && (
                          <button className="chip-btn"
                            onClick={() => s.setConsoleOpen(true)}>
                            打开完整链式记忆控制台</button>
                        )}
                        {team.role === 'captain' && id !== CAPTAIN_ID && (<>
                          <button className="chip-btn" onClick={() =>
                            setModelEdit({ memberId: id, manual: '' })}>
                            分配模型</button>
                          <button className="chip-btn"
                            onClick={() => gotoAssign(id)}>
                            指派任务</button>
                          <button className="chip-btn"
                            onClick={() => void openSkillPanel(id)}>
                            Skill 作用域</button>
                        </>)}
                      </footer>
                    </article>
                  );
                })}
              </div>
              {ordered.length > 4 && !godFocus && (
                <p className="mp-intro">共 {ordered.length} 人，投屏显示前四窗；
                  用窗口 ← → 调顺序换人进四窗，或右击头像查看他的视角。</p>
              )}
            </section>
          );
        })()}
        {teamView === 'home' && (<>
        <section className="team-mod team-mod-seats">
          <div className="team-seats-head">
            <h2 className="team-mod-t">房间席位（{memberIds.length + 1}/{MAX_TEAM_SLOTS} 五排）
            {allReady ? ' · 全员已准备，可以开始分派' : ''}</h2>
          </div>
        <div className="team-slots">
          {slots.map((id, i) => id === null ? (
            <div className="team-slot empty" key={`empty-${i}`}>
              <span className="team-seat-no">P{i + 1}</span>
              <button type="button" className="ava guest team-slot-plus"
                aria-label="添加队员"
                title={team.role === 'captain'
                  ? '点加号打开队员列表邀请' : '等队长邀请队员'}
                onClick={() => {
                  if (team.role !== 'captain') {
                    s.showNotice('只有队长能邀请队员');
                    return;
                  }
                  setAddDrawerOpen(true);
                  void loadDiscover();
                }}>+</button>
              <b>空位</b>
              <small>{team.role === 'captain'
                ? '点加号选队员邀请' : '发房间码邀请好友'}</small>
              <button className="chip-btn" onClick={() => {
                void copyText(inviteText()).then((ok) => s.showNotice(
                  ok ? '邀请已复制，发给好友即可' : `房间码 ${team.code}`));
              }}>复制邀请</button>
            </div>
          ) : (
            <div className={`team-slot${isReadyOnline(collab.ready, collab.profiles, id, myId, nowTick, clockOffsetMs) ? ' ready' : ''}`}
              key={id}>
              <span className="team-seat-no">P{i + 1}</span>
              {id === CAPTAIN_ID && (
                <span className="team-badge host ic-inline">{IconStar} 队长</span>
              )}
              <div className="ava team-ctx-ava" title="右击更多操作"
                onContextMenu={(e) => openCtxMenu(e, id)}>
                {nameOf(id).slice(0, 1).toUpperCase()}
              </div>
              <b>{nameOf(id)}
                {id === myId ? '（我）' : ''}</b>
              {remarks[id] && remarks[id] !== origName(id)
                && <small>原名 {origName(id)}</small>}
              <span className={`team-badge${isReadyOnline(collab.ready, collab.profiles, id, myId, nowTick, clockOffsetMs) ? ' ready' : ''}`}>
                {isReadyOnline(collab.ready, collab.profiles, id, myId, nowTick, clockOffsetMs)
                  ? <span className="ic-inline">{IconCheck} 已准备</span>
                  : collab.ready[id] ? '已准备（离线）' : '未准备'}
              </span>
              <small className="team-presence">
                <i className={(id === myId
                  || isOnline(collab.profiles, id, nowTick, clockOffsetMs)) ? 'on' : ''} />
                {(id === myId || isOnline(collab.profiles, id, nowTick, clockOffsetMs))
                  ? '在线' : '离线'}
              </small>
              <small>{profileLine(id)}</small>
              {team.role === 'captain' && id !== CAPTAIN_ID && (
                <button className="chip-btn" onClick={() => void roomAction(
                  'kick', { memberId: id },
                  `已把 ${nameOf(id)} 移出房间，想让他回来在席位下方点解除移出或重新邀请他`)}>
                  移出</button>
              )}
            </div>
          ))}
        </div>
        {team.role === 'captain'
          && [...new Set([...bannedIds, ...collab.banned])]
            .filter((id) => !memberIds.includes(id)).length > 0 && (
          <div style={{ marginTop: 8 }}>
            <p className="mp-intro">
              已移出名单（解除后对方凭邀请码可重新加入）：
            </p>
            {[...new Set([...bannedIds, ...collab.banned])]
              .filter((id) => !memberIds.includes(id))
              .map((id) => (
                <div key={id} style={{
                  display: 'flex', gap: 8, alignItems: 'center',
                  marginTop: 4,
                }}>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    {nameOf(id)}
                  </span>
                  <button className="chip-btn" onClick={() => {
                    // 成功才摘名单：乐观先摘时 push 失败名单消失、
                    // 黑名单还在，队友重进被误封且无入口再解
                    void roomAction('unban', { memberId: id },
                      `已解除移出 ${nameOf(id)}，对方凭邀请码可重新加入`)
                      .then((ok) => {
                        if (ok) setBannedIds(
                          (prev) => prev.filter((x) => x !== id));
                      });
                  }}>解除移出</button>
                </div>
              ))}
          </div>
        )}
        <div className="team-ready-progress" aria-hidden="true">
          <i style={{ width: `${Math.round(
            readyCount / Math.max(1, memberIds.length + 1) * 100)}%` }} />
        </div>
        <div className="team-ready-bar">
          <span className="team-ready-count">
            {allReady ? '全员已准备，可以开始分派'
              : `已准备 ${readyCount}/${memberIds.length + 1}`}
          </span>
          <button className="btn primary team-ready-btn" onClick={() => void roomAction(
            'ready', { ready: !collab.ready[myId] },
            collab.ready[myId] ? '已取消准备' : '已准备')}>
            {collab.ready[myId] ? '取消准备' : '准备'}</button>
          {team.role === 'captain' && !collab.dissolved && (
            <button className="btn-line mp-del" onClick={() => {
              if (!dissolveArmed) {
                setDissolveArmed(true);
                s.showNotice('再点一次「确认解散」才会解散房间，全队对话变灰（之后可重新开房）');
                return;
              }
              setDissolveArmed(false);
              void roomAction('dissolve', {}, '房间已解散，团队对话变灰');
            }}>{dissolveArmed ? '确认解散' : '解散房间'}</button>
          )}
          {team.role === 'captain' && collab.dissolved && (
            <button className="btn primary" onClick={() => void roomAction(
              'reopen', {}, '房间已重新打开，队友上线自动恢复')}>
              重新开房</button>
          )}
        </div>
        <div className="team-home-code">
          <span>房间码</span><b>{team.code}</b>
          <button className="chip-btn" onClick={() => {
            void copyText(team.code).then((ok) => s.showNotice(
              ok ? '房间码已复制' : `复制失败，手动记下 ${team.code}`));
          }}>复制</button>
          {team.role === 'captain' && (<>
            <input className="team-input" value={changeCodeText}
              maxLength={12} placeholder="改房间码"
              onChange={(e) => setChangeCodeText(
                e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, ''))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  void run(changeRoomCode, '改码中…');
                }
              }} />
            <button className="chip-btn" disabled={busy
              || !changeCodeText.trim()}
              onClick={() => void run(changeRoomCode, '改码中…')}>
              改码</button>
          </>)}
        </div>
        </section>
        </>)}
          </div>
        </div>
        {teamDrawer && (
          <div className="team-overlay" role="presentation"
            onClick={() => setTeamDrawer(null)}>
            <aside className="team-drawer wide" role="dialog"
              aria-label="协作抽屉"
              onClick={(e) => e.stopPropagation()}>
              <div className="team-drawer-head">
                <b>协作</b>
                <span>分派 / 任务 / 聊天 / 房间都在这里，协作信息页只看表格</span>
                <button className="chip-btn"
                  onClick={() => setTeamDrawer(null)}>关闭</button>
              </div>
              <div className="team-drawer-tabs" role="tablist"
                aria-label="协作抽屉页签">
                {([
                  ...(team.role === 'captain'
                    ? [['assign', '分派/转让']] as const : []),
                  ['tasks', `任务（${collab.tasks.length}）`],
                  ['chat', '队伍聊天'],
                  ['room', '房间/公告'],
                  ['friends', '好友'],
                  ['profile', '我的资料'],
                  ['mirror', '镜像'],
                  ['flow', '动态'],
                ] as const).map(([tab, label]) => (
                  <button key={tab} role="tab"
                    aria-selected={teamDrawer === tab}
                    className={teamDrawer === tab ? 'on' : ''}
                    onClick={() => setTeamDrawer(tab)}>
                    {label}</button>
                ))}
              </div>
              {teamDrawer === 'assign' && (<>
              {team.role !== 'captain' && (
                <p className="mp-intro">只有队长能分派任务和转让队长。</p>
              )}
        {team.role === 'captain' && (
        <section className="team-mod" data-team-assign>
            <h2 className="team-mod-t">拆分主对话分派</h2>
            <p className="mp-intro">队员继承子对话内容、用自己的模型做，只能控制自己的任务。超级智能体打法：四人各开三智能体并行，结论汇总队长裁决；头像右击可预选队员。</p>
            <div className="mp-field">
              <label>选要分配的对话（按层级）</label>
              {renderAssignTree()}
            </div>
            <div className="mp-field">
              <label>指派给</label>
              <McSelect
                aria-label="指派给哪位队员"
                value={assignee}
                onChange={setAssignee}
                options={[
                  { value: '', label: '未指派（队员认领）' },
                  ...memberIds.map((m) => ({
                    value: m, label: nameOf(m),
                  })),
                ]}
              />
            </div>
            <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
              <input ref={taskTitleRef}
                className="team-input" style={{ marginTop: 0, flex: 1, minWidth: 0 }}
                value={taskTitle} placeholder="子对话任务，如：查三篇资料并汇总"
                onChange={(e) => setTaskTitle(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void assignTask(); }}
              />
              <button
                className="btn primary" disabled={busy || !taskTitle.trim()}
                onClick={() => void assignTask()}
              >拆分分派</button>
            </div>
            <h2 className="team-mod-t team-mod-sub">队长转让</h2>
            <div style={{ display: 'flex', gap: 8 }}>
              <McSelect
                aria-label="转让给哪位队员" style={{ flex: 1, minWidth: 0 }}
                value={transferTo}
                onChange={setTransferTo}
                options={[
                  { value: '', label: '选一位队员接任队长' },
                  ...memberIds.map((m) => ({
                    value: m, label: nameOf(m),
                  })),
                ]}
              />
              <button
                className="btn-line" disabled={busy || !transferTo}
                onClick={() => void run(transferCaptain, '转让中…')}
              >转让队长</button>
            </div>
          </section>
        )}
              </>)}
              {teamDrawer === 'tasks' && (<>
        <section className="team-mod">
        <h2 className="team-mod-t">团队任务（{collab.tasks.length}）</h2>
        {topTasks.length === 0 && (
          <p className="mp-intro">
            {team.role === 'captain'
              ? '还没有分派任务：在上面把主对话拆成子对话分给队员。'
              : '队长还没分派任务，分派后这里实时出现。'}
          </p>
        )}
        {topTasks.map((t) => renderTask(t, 0))}

        </section>
              </>)}
              {teamDrawer === 'chat' && (<>
        <section className="team-mod">
        <h2 className="team-mod-t">消息</h2><div className="team-wx"><div className="team-wx-list"><button className="on" aria-pressed="true" onClick={() => setTeamDrawer('chat')}>队伍群聊<small>{chatMsgs.length} 条</small></button><button onClick={() => setTeamDrawer('friends')}>好友私信<small>申请 · 私信</small></button></div><div className="team-wx-main"><StickScroll className="team-chat" sig={`${chatMsgs.length}:${chatMsgs[chatMsgs.length - 1]?.id ?? ''}`}>
          {chatMsgs.length === 0 && (
            <p className="mp-intro">还没有消息，打个招呼开始协同。</p>
          )}
          {chatMsgs.map((m) => (
            <div
              key={`${m.from}:${m.id}`}
              className={`team-chat-msg${m.from === myId ? ' mine' : ''}`}
            >
              <b>{nameOf(m.from)}
                {remarks[m.from] && remarks[m.from] !== origName(m.from)
                  ? `（${origName(m.from)}）` : ''}
                {m.from === myId ? '（我）' : ''}
                {' '}{m.at ? new Date(m.at).toLocaleTimeString('zh-CN') : ''}
                {m.pending ? ' · 发送中…' : ''}
                {m.failed ? ' · 没发出去' : ''}</b>
              {m.text && <p>{m.text}</p>}
              {m.attachment?.kind === 'image' && (
                <img src={m.attachment.dataUrl} alt={m.attachment.name}
                  style={{ maxWidth: 260, maxHeight: 200,
                    borderRadius: 8, display: 'block', marginTop: 4 }} />
              )}
              {m.attachment?.kind === 'file' && (
                <p><a href={m.attachment.dataUrl}
                  download={m.attachment.name}>
                  {m.attachment.name}
                  （{(m.attachment.size / 1024).toFixed(1)}KB，点此下载）
                </a></p>
              )}
              {m.failed && (
                <button
                  className="chip-btn"
                  onClick={() => void sendChat(m)}
                >重试</button>
              )}
            </div>
          ))}
        </StickScroll>
        {chatAttachment && (
          <p className="mp-intro">
            待发附件：{chatAttachment.name}
            （{(chatAttachment.size / 1024).toFixed(1)}KB）
            {' '}<button className="chip-btn"
              onClick={() => setChatAttachment(null)}>移除</button>
          </p>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <label className="btn-line" style={{ cursor: 'pointer' }}>
            图片/文件
            <input type="file" style={{ display: 'none' }}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) void pickChatAttachment(f);
              }} />
          </label>
          <input
            className="team-input" style={{ marginTop: 0, flex: 1, minWidth: 0 }}
            value={chatText} maxLength={2000} placeholder="发给全队…"
            onChange={(e) => setChatText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                void sendChat();
              }
            }}
          />
          <button
            className="btn primary"
            disabled={!chatText.trim() && !chatAttachment}
            onClick={() => void sendChat()}
          >发送</button>
        </div></div></div>
        </section>
              </>)}
              {teamDrawer === 'room' && (<>
        <section className="team-mod">
          <h2 className="team-mod-t">队长公告</h2>
        {team.role !== 'captain' && (
          <p className="mp-intro">{collab.announcement
            || '队长还没发公告。'}</p>
        )}
        {team.role === 'captain' && (
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <input className="team-input"
              style={{ marginTop: 0, flex: 1, minWidth: 0 }}
              value={announceText} maxLength={2000} placeholder="队长公告（全队可见，最长 2000 字）"
              onChange={(e) => setAnnounceText(e.target.value)} />
            <button className="btn-line" disabled={!announceText.trim()}
              onClick={() => {
                void roomAction('announce', { text: announceText.trim() },
                  '公告已发布');
                setAnnounceText('');
              }}>发公告</button>
          </div>
        )}
        </section>
        <section className="team-mod">
          <h2 className="team-mod-t">房间</h2>
        <p className="mp-intro">
          {team.role === 'captain'
            ? '你是队长（权威节点）：拆分主对话分派给队员，聊天与状态实时同步。'
            : `你是成员，队长机 ${team.captainUrl}。任务、聊天与队长镜像实时同步。`}
          {' '}{syncLive ? '● 实时同步中' : '○ 同步重连中…'}
        </p>
        {team.role !== 'captain' && !syncLive && syncFailStreak >= 3 && (
          <p className="mp-intro" role="alert">
            队长机连接中断，协同已暂停：聊天、任务状态和投屏暂时
            不会同步，你的本地对话可以继续做；队长回来会自动
            重连、事件不丢。先确认和队长连同一个 WiFi、队长已
            打开忆链{syncOkAt ? `（上次同步 ${new Date(syncOkAt).toLocaleTimeString('zh-CN')}）` : ''}。
            不要自己另建房间，队长长时间回不来再让队长转让或全队
            约好换一台机建房重新加入。
            {' '}<button className="chip-btn"
              onClick={() => setSyncEpoch((n) => n + 1)}>立即重试</button>
          </p>
        )}
        {captainVersion && versionMismatch(s.healthVersion, captainVersion) && (
          <p className="mp-intro" role="status">
            版本不一致：队长机 v{captainVersion.replace(/^v/i, '')}，
            本机 v{s.healthVersion.replace(/^v/i, '') || '未知'}。
            比赛前全队更新到同一版；旧版按房间码查找、聊天附件
            等新功能可能对不上，手动填地址加入不受影响。
          </p>
        )}
        <div className="invite-code">
          <span style={{ color: 'var(--muted)', fontSize: 12, fontWeight: 700 }}>房间码</span>
          <b>{team.code}</b>
          <button
            className="btn-line"
            onClick={() => {
              void copyText(team.code).then((ok) => s.showNotice(
                ok ? '邀请码已复制' : `复制失败，手动记下邀请码 ${team.code}`));
            }}
          >复制</button>
        </div>
        {team.role === 'captain' && (
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            <input className="team-input"
              style={{ marginTop: 0, flex: 1, minWidth: 0 }}
              value={changeCodeText} maxLength={12}
              placeholder="改房间码：4-12 位字母数字连字符，如 TEAM-01"
              onChange={(e) => setChangeCodeText(
                e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, ''))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  void run(changeRoomCode, '改码中…');
                }
              }} />
            <button className="btn-line" disabled={busy
              || !changeCodeText.trim()}
              onClick={() => void run(changeRoomCode, '改码中…')}>
              改房间码</button>
          </div>
        )}
        {team.role === 'captain' && (
          <p className="mp-intro">改码后队员自动迁移不用重新加入，
            旧码 10 分钟内仍可达；之后新邀请用新码。</p>
        )}
        {team.role === 'captain' && (
          <LanAddressBlock
            lan={lan} code={team.code}
            onRefresh={() => void loadLan()} showNotice={s.showNotice}
          />
        )}
        {collab.pendingTransfer && team.role === 'captain' && (
          <p className="mp-intro" style={{ marginTop: 12 }}>
            已请 {nameOf(collab.pendingTransfer.toMemberId)}
            {' '}接任队长，等对方确认后全队自动迁移。
          </p>
        )}

        </section>
              </>)}
              {teamDrawer === 'friends' && (<>
        <section className="team-mod">
        {friendsBlock}
        </section>
              </>)}
              {teamDrawer === 'profile' && (<>
        <section className="team-mod">
          <h2 className="team-mod-t">我的资料</h2>
        <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
          <input
            className="team-input" style={{ marginTop: 0, flex: 1, minWidth: 0 }}
            value={team.name ?? ''} placeholder="我的昵称（队友可见）"
            onChange={(e) => {
              s.setTeam({ ...team, name: e.target.value });
              try {
                localStorage.setItem('memchain-team-nickname', e.target.value);
              } catch { /* 存不下只影响下次发现昵称 */ }
            }}
          />
          <button
            className="btn-line"
            onClick={() => s.setPanel('multi')}
          >我的多智能体{s.multi.enabled ? '（已开启）' : ''}</button>
        </div>
        <p className="mp-intro">
          每位队员在自己电脑上开多智能体（主+两副，各选各的模型），
          所用模型会显示在上面的成员资料里；密钥不出本机。
        </p>

        </section>
              </>)}
              {teamDrawer === 'mirror' && (<>
        <section className="team-mod">
        {team.role === 'captain' && (
          <>
            <h2 className="team-mod-t">工作区镜像</h2>
            <p className="mp-intro">
              {snapshot
                ? `上次发布 ${new Date(snapshot.at).toLocaleTimeString('zh-CN')} · ${snapshot.sessions.length} 个对话。之后自动更新发布，成员实时可见。`
                : '还没发布镜像：进房后会自动发布，成员能看到你的对话与记忆。'}
            </p>
            <h2 className="team-mod-t team-mod-sub">队员工作区（只读）</h2>
            {Object.keys(collab.memberSnapshots).length === 0 && (
              <p className="mp-intro">
                还没有队员发布工作区。队员进房后会自动发布，
                你能在这里只读查看他们的对话。
              </p>
            )}
            {Object.entries(collab.memberSnapshots).map(([mid, snap]) => (
              <div key={mid}>
                <button
                  className="btn-line" style={{ marginBottom: 8 }}
                  onClick={() => setOpenMemberSnap(
                    openMemberSnap === mid ? null : mid)}
                >{nameOf(mid)} 的工作区
                  （{snap.sessions.length} 个对话 ·{' '}
                  {new Date(snap.at).toLocaleTimeString('zh-CN')} 发布）
                  {openMemberSnap === mid ? ' 收起' : ' 查看'}</button>
                {openMemberSnap === mid
                  && renderSnapSessions(
                    snap, nameOf(mid), false)}
              </div>
            ))}
          </>
        )}

        {team.role === 'member' && (
          <>
            <h2 className="team-mod-t">
              队长工作区镜像{snapshot
                ? `（${snapshot.sessions.length} 个对话 · ${new Date(snapshot.at).toLocaleTimeString('zh-CN')} 发布）`
                : ''}
            </h2>
            {!snapshot && (
              <p className="mp-intro">
                队长还没发布镜像。队长发布后这里实时出现。
              </p>
            )}
            {snapshot && snapshot.sessions.length === 0 && (
              <p className="mp-intro">队长镜像里还没有对话。</p>
            )}
            {snapshot && renderSnapSessions(snapshot, '队长', true)}
            <p className="mp-intro" style={{ marginTop: 10 }}>
              你的工作区会自动发布，队长能只读查看你的对话进度。
            </p>
          </>
        )}

        </section>

              </>)}
              {teamDrawer === 'flow' && (<>
        <section className="team-mod">
        <h2 className="team-mod-t">协作流程（队长可看全队动态）</h2>
        <div className="team-flow">
          {flow.length === 0 && <p className="mp-intro">暂无动态</p>}
          {flow.map((ev) => (
            <p key={ev.seq} className="mp-intro" style={{ margin: '2px 0' }}>
              {ev.at ? new Date(ev.at).toLocaleTimeString('zh-CN') : ''}
              {' '}{nameOf(ev.memberId || '')}
              {' · '}{{ join: '进房', chat: '聊天', task: '分派任务',
                subtask: '建子任务', 'task-status': '更新任务状态',
                ready: '准备状态', dissolve: '解散房间', reopen: '重新开房',
                takeover: '接管任务', reassign: '改派任务', kick: '移出队员', unban: '解除移出', announce: '发公告',
                snapshot: '发布镜像', 'member-snapshot': '发布工作区',
                profile: '更新资料/模型', transfer: '转让队长',
                'room-code': '改房间码', 'skill-scope': '设置 Skill 作用域',
                'transfer-accept': '接任队长', 'model-assign': '为队友选模型' }[ev.type] ?? ev.type}
            </p>
          ))}
        </div>
        </section>
              </>)}
            </aside>
          </div>
        )}
        <p className="mp-intro team-sync-line">
          上次同步 {new Date(team.updatedAt).toLocaleTimeString('zh-CN')} ·
          房间保存在队长机本地，队长重启软件后自动恢复、邀请码不变。
        </p>
        {error && <div className="form-err" role="alert">{error}</div>}
        {busy && <p className="mp-intro" role="status">{busyLabel}</p>}
        <div className="mp-foot">
          {confirmLeave ? (
            <>
              <button
                className="btn-line" disabled={busy}
                onClick={() => setConfirmLeave(false)}
              >取消</button>
              <button className="btn-line mp-del" disabled={busy} onClick={leave}>
                确认退出{team.role === 'captain'
                  ? '（房间将被撤销，队员将无法再同步）' : ''}
              </button>
            </>
          ) : (
            <button
              className="btn-line mp-del" disabled={busy}
              onClick={() => setConfirmLeave(true)}
            >退出团队</button>
          )}
          <button
            className="btn-line" disabled={busy}
            onClick={() => void republish()}
          >{busy && busyLabel === '发布中…' ? busyLabel
            : team.role === 'captain' ? '发布镜像' : '发布我的工作区'}</button>
          <button
            className="btn-black" disabled={busy}
            onClick={() => void refresh()}
          >{busy && busyLabel === '同步中…' ? busyLabel : '立即同步'}</button>
        </div>
      </div>
    );
  }

  return (
    <div>
      {pageHead}
      {overlays}
      {invitesBlock}
      <div className="team-stats lobby" aria-label="组队说明">
        <div className="team-stat"><b>五排</b><span>队长 + 4 名队员</span></div>
        <div className="team-stat"><b>房间码</b><span>只填房间码也能找房进房</span></div>
        <div className="team-stat"><b>各用模型</b><span>每人自己的模型与密钥</span></div>
        <div className="team-stat"><b>局域网</b><span>队长机权威同步</span></div>
      </div>
      <div className="team-grid team-grid-lobby">
        <section className="team-mod">
          <h2 className="team-mod-t">开房 / 进房</h2>
          <p className="mp-intro">
            游戏房间式组队：队长开房拿房间码，好友凭房间码进房（五排），
            各用各的模型，队长把子对话分给队友，队友只能控制自己的任务。
          </p>
      <div className="team-tabs">
        <button
          className={tab === 'create' ? 'on' : ''} disabled={busy}
          onClick={() => { setTab('create'); setError(null); }}
        >创建房间（我是队长）</button>
        <button
          className={tab === 'join' ? 'on' : ''} disabled={busy}
          onClick={() => { setTab('join'); setError(null); }}
        >加入房间</button>
      </div>
      {tab === 'create' ? (
        <>
          <p className="mp-intro">
            在本机建房并发布工作区镜像。房间码可自定义（4-12 位
            字母、数字或连字符，如 TEAM-01），不填随机生成；
            成员和你连同一个 WiFi，只填房间码就能找到房间加入，
            也可以填你的局域网地址（下面检测到的这个）+房间码。
          </p>
          <div className="mp-field">
            <label>自定义房间码（可选）</label>
            <input
              value={desiredCode} maxLength={12}
              placeholder="如 TEAM-01，不填随机生成"
              style={{ letterSpacing: 2 }}
              onChange={(e) => setDesiredCode(
                e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, ''))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  void create();
                }
              }}
            />
          </div>
          <LanAddressBlock
            lan={lan}
            onRefresh={() => void loadLan()} showNotice={s.showNotice}
          />
          {error && <div className="form-err" role="alert">{error}</div>}
          <button
            className="btn primary" style={{ width: '100%' }} disabled={busy}
            onClick={() => void create()}
          >{busy ? busyLabel : desiredCode.trim()
            ? `创建房间（房间码 ${normalizeTeamCode(desiredCode)}）`
            : '创建房间并生成房间码'}</button>
        </>
      ) : (
        <>
          <div className="mp-field">
            <label>房间码（只填这个就能找房）</label>
            <input
              value={joinCode} maxLength={12}
              placeholder="队长给的房间码，如 TEAM-01"
              style={{ letterSpacing: 3 }}
              onChange={(e) => setJoinCode(
                e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, ''))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  void run(findAndJoin, '查找房间中…');
                }
              }}
            />
          </div>
          {error && <div className="form-err" role="alert">{error}</div>}
          <button
            className="btn primary" style={{ width: '100%' }} disabled={busy}
            onClick={() => void run(findAndJoin, '查找房间中…')}
          >{busy ? busyLabel : '查找并加入'}</button>
          <p className="mp-intro" style={{ marginTop: 8 }}>
            查找不到（不在同一 WiFi / 队长还没开房）时，
            手动填队长机地址+房间码加入：
          </p>
          <div className="mp-field">
            <label>队长机地址（手动）</label>
            <input
              value={captainUrl} placeholder="http://192.168.1.5:17890"
              onChange={(e) => setCaptainUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void join();
              }}
            />
          </div>
          <button
            className="btn-line" style={{ width: '100%' }} disabled={busy}
            onClick={() => void join()}
          >{busy ? busyLabel : '手动地址加入'}</button>
          <p className="mp-intro" style={{ marginTop: 8 }}>
            队长换了 IP 时令牌会自动轮换，不用换标识。
            一直提示令牌不对（可能被移出/旧标识被占用）时：
          </p>
          <button className="btn-line" disabled={busy}
            onClick={resetMemberId}>
            换一个成员标识再加入</button>
        </>
      )}
        </section>
        <section className="team-mod">{friendsBlock}</section>
      </div>
    </div>
  );
}
