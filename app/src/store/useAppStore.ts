// 全局状态（zustand）+ sidecar 真数据主链路：
// 启动探活 → 会话列表/提供商/权限/SLC → 选中会话懒加载消息与记忆节点 →
// 发送：落库用户消息 → /api/chat 流式（无模型走诚实降级提示）→ 落库回复 →
// 记忆提炼 extract → 刷新右栏节点。sidecar 不通时界面保持脱敏空状态并明说，
// 不假装回复、不丢输入（sendMessage 返回 false 时 Composer 不清空）。
import { create } from 'zustand';
import * as api from '../lib/api';
import {
  composeStoredText, findMentions, type MentionBlock,
} from '../lib/compose';
import type {
  Attachment, EffortLevel, Health, MemoryNode, MentionItem, ModelOption, MultiConfig,
  AppPrefs, PermissionMode, Provider, RightTab, Session, SettingsSection,
  ShareGroup, SidePanel, SlcStatus, TeamState,
} from '../lib/types';
import { DEFAULT_PREFS } from '../lib/types';
import { errText, scrubVerbatimText } from '../lib/ui';
import { checkMove, type MovePosition } from '../lib/sessionTree';
import { roleById, sanitizeDomains } from '../lib/domains';
import { findComplexDemand, isComplexDemand } from '../lib/goalPlan';
import { askNotifyPermission, chime, notifyDone } from '../lib/notify';
import { endMarkOf, type SessionRunMark } from '../lib/runState';
import { processDeliveries, wantsMultipleDeliveries }
  from '../lib/deliverFile';
import { applyOverlays } from '../lib/messageTools';
import {
  isDegraded, loadChains, loadHealth, loadLaneStates, runWithFailover,
  sanitizeLaneState, saveHealth, saveLaneStates,
} from '../lib/freeModels';
import {
  estimateTokens, loadOutbox, queueOutbox, recordUsage, removeOutbox,
} from '../lib/agentTools';
import { reportTokens } from '../lib/tokRate';
import { laneRateReset, laneRateSnapshot } from '../lib/laneRate';
import {
  diagErrors, diagFilename, installDiagCapture, renderDiagLog,
} from '../lib/diagLog';
import { planDegrade } from '../lib/degradePlan';
import { mergeTraceEvents } from '../lib/eventDedupe';
import { solvingContextOf } from '../lib/solvingContext';

const LS = {
  theme: 'memchain-theme',
  model: 'memchain-model-slot',
  effort: 'memchain-effort',
  account: 'memchain-account-email',
  multi: 'memchain-multi',
  superSelection: 'memchain-super-selection',
  team: 'memchain-team',
  scopes: 'memchain-scopes',
  prefs: 'memchain-prefs',
  feedback: 'memchain-feedback',
  collapsed: 'memchain-collapsed',
  domains: 'memchain-domains',
  role: 'memchain-role',
  active: 'memchain-active-session',
};
const lsGet = (k: string): string | null => {
  try { return localStorage.getItem(k); } catch { return null; }
};
const lsSet = (k: string, v: string | null) => {
  try {
    if (v == null) localStorage.removeItem(k);
    else localStorage.setItem(k, v);
  } catch { /* 隐私模式等存不了就算了，不挡主链路 */ }
};
let permSeq=0; let refreshSeq=0;
const lsJson = <T,>(k: string): T | null => {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : null;
  } catch { return null; }
};

/** 生成中 trace 快照（刷新恢复）：多智能体/单路生成途中刷新
 * 页面，fetch 已断、回复不会再来，但已走的流程不能无声
 * 消失——事件推进时节流写 localStorage，加载会话时若快照
 * 比最后一条落库消息新，补一条「被刷新打断」占位消息带
 * trace 回看；正常完成/停止落库后清快照。 */
const LIVE_TRACE_KEY = 'memchain-live-trace';
let liveTraceAt = 0;
function snapshotLiveTrace(sid: string, trace: unknown): void {
  const now = Date.now();
  if (now - liveTraceAt < 800) return;
  liveTraceAt = now;
  lsSet(LIVE_TRACE_KEY, JSON.stringify({ sid, at: now, trace }));
}
function clearLiveTrace(sid: string): void {
  const v = lsJson<{ sid?: string }>(LIVE_TRACE_KEY);
  if (v?.sid === sid) lsSet(LIVE_TRACE_KEY, null);
}
function takeLiveTrace(sid: string, afterCreated: number):
  { startedAt: number; endedAt: number;
    events: { kind: string; text: string; at: number }[] } | null {
  const v = lsJson<{ sid?: string; at?: number; trace?: {
    startedAt: number;
    events: { kind: string; text: string; at: number }[];
  } }>(LIVE_TRACE_KEY);
  if (!v || v.sid !== sid || !v.trace?.events?.length) return null;
  if ((v.at ?? 0) <= afterCreated) { clearLiveTrace(sid); return null; }
  clearLiveTrace(sid);
  return { startedAt: v.trace.startedAt, endedAt: v.at ?? Date.now(),
    events: [...v.trace.events.slice(-79),
      { kind: 'info', at: v.at ?? Date.now(),
        text: '生成途中页面刷新，已收到的流程保留在此，重新发送即可继续' }] };
}

// 目标条自动设定：没手动设过目标的复杂需求对话，从该需求
// 派生一句目标落库；手动设定/清除过的对话记在本机名单里，
// 自动逻辑永不覆盖、也不在清除后偷偷填回。
const GOAL_MANUAL_KEY = 'memchain-goal-manual';
const goalManualIds = (): Set<string> => {
  const v = lsJson<unknown>(GOAL_MANUAL_KEY);
  return new Set(Array.isArray(v) ? v.map(String) : []);
};
const markGoalManual = (id: string) => {
  const ids = goalManualIds();
  ids.add(id);
  lsSet(GOAL_MANUAL_KEY, JSON.stringify([...ids].slice(-500)));
};
export const isGoalManual = (id: string | null | undefined): boolean =>
  !!id && goalManualIds().has(id);
/** 从一条用户消息派生目标：剥附件/引用块与 @引用，取首句截断；
 *  寒暄/斜杠命令/太短不算目标，返回空串 */
export function deriveGoal(raw: string): string {
  let t = (raw ?? '').split(/\n\n(?=【(?:附件|引用|图片附件)：)/)[0];
  t = t.replace(/@(?:会话|记忆|文件)：[^\s@]+/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (!t || t.startsWith('/') || t === '（见附件）') return '';
  if (/^(你好|您好|hi|hello|在吗|谢谢|好的|嗯|哦)[。！!？?~～\s]*$/i.test(t)) return '';
  const first = t.split(/[。；;\n]/)[0].trim();
  if (first.length < 4) return '';
  return first.length > 42 ? `${first.slice(0, 42)}…` : first;
}

export type ScopeMap = Record<string, { mcp: string[]; skills: string[] }>;

/** 作用域持久化清洗：坏形状不进状态，免得开关面板/右栏崩 */
function loadScopes(): ScopeMap {
  const raw = lsJson<Record<string, unknown>>(LS.scopes);
  const out: ScopeMap = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, v] of Object.entries(raw)) {
    if (!v || typeof v !== 'object') continue;
    const o = v as Record<string, unknown>;
    const names = (x: unknown) => Array.isArray(x)
      ? [...new Set(x.map(String).filter(Boolean))] : [];
    out[id] = { mcp: names(o.mcp), skills: names(o.skills) };
  }
  return out;
}

/**
 * 子对话作用域上限：最近的、显式设过作用域的祖先的名单（只缩不扩）。
 * 祖先都没设过 = null（不设限）；祖先设成空 = 上限为空，子对话一个都不能开。
 */
export function scopeCap(
  sessions: Session[], scopes: ScopeMap, id: string, kind: 'mcp' | 'skills',
): string[] | null {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  let cur = byId.get(id)?.parent ?? null;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    if (scopes[cur]) return scopes[cur][kind];
    cur = byId.get(cur)?.parent ?? null;
  }
  return null;
}

/**
 * 当前会话实际生效作用域（发送时传后端消费）：本会话显式名单
 * 再与祖先上限取交集（防旧存档越界）；没设过 = 两表皆空
 * （开关默认关，不注入任何 MCP/Skill）。
 */
export function effectiveScope(
  sessions: Session[], scopes: ScopeMap, id: string,
): { mcp: string[]; skills: string[] } {
  const own = scopes[id] ?? { mcp: [], skills: [] };
  const capMcp = scopeCap(sessions, scopes, id, 'mcp');
  const capSkills = scopeCap(sessions, scopes, id, 'skills');
  return {
    mcp: capMcp ? own.mcp.filter((n) => capMcp.includes(n)) : [...own.mcp],
    skills: capSkills
      ? own.skills.filter((n) => capSkills.includes(n)) : [...own.skills],
  };
}

/** 整棵子树 id（自己+全部子孙，成环截断）；根不存在返回空 */
export function subtreeIds(sessions: Session[], rootId: string): string[] {
  if (!sessions.some((s) => s.id === rootId)) return [];
  const kidsOf = new Map<string, string[]>();
  for (const s of sessions) {
    if (s.parent && s.parent !== s.id) {
      kidsOf.set(s.parent, [...(kidsOf.get(s.parent) ?? []), s.id]);
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  const queue = [rootId];
  while (queue.length) {
    const id = queue.shift() as string;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    queue.push(...(kidsOf.get(id) ?? []));
  }
  return out;
}

/**
 * 对话所在的共享组：普通组按 members 快照，整棵树组按当前
 * parent 链动态判定（后建子孙不在快照里也算在组内，左栏
 * 徽标/右键菜单与 core 检索同口径）。
 */
export function shareGroupOf(
  groups: ShareGroup[], sessions: Session[], id: string,
): ShareGroup | undefined {
  return groups.find((g) => g.members.includes(id)
    || (g.kind === 'tree' && !!g.rootId
      && subtreeIds(sessions, g.rootId).includes(id)));
}

/**
 * 超级智能体勾选（按对话）：sessionId → 已勾选的队员 slot
 * 名单。没有记录 = 还没明确勾选过，默认已同意的全部参与
 * （面板里显示为全勾）；一旦勾/取消过就以记录为准——
 * 取消到空名单就是一路队友都不用，后来新同意的队友也不
 * 自动加入，必须回面板勾选。发送只用勾选路。
 */
export type SuperSelection = Record<string, string[]>;
function loadSuperSelection(): SuperSelection {
  const raw = lsJson<Record<string, unknown>>(LS.superSelection);
  const out: SuperSelection = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, v] of Object.entries(raw)) {
    if (Array.isArray(v)) {
      out[id] = [...new Set(v.map(String).filter(Boolean))];
    }
  }
  return out;
}
/** 该对话实际参与发送的队员 slot：勾选记录与已同意名单取交集 */
export function selectedSuperSlots(
  selection: SuperSelection, sessionId: string, acceptedSlots: string[],
): string[] {
  const picked = selection[sessionId];
  if (!picked) return [...acceptedSlots];
  return acceptedSlots.filter((slot) => picked.includes(slot));
}
/** 模型列表里作用到该对话的已同意队员 slot */
export function acceptedSuperSlots(
  models: ModelOption[], sessionId: string,
): string[] {
  return models.filter((m) => m.providerId === 'team-super'
    && m.sessionId === sessionId).map((m) => m.id);
}

function loadMulti(): MultiConfig {
  const m = lsJson<Partial<MultiConfig>>(LS.multi);
  const slots = Array.isArray(m?.slots) ? m.slots.map((x) => String(x || '')) : [];
  return {
    enabled: !!m?.enabled,
    slots: [slots[0] ?? '', slots[1] ?? '', slots[2] ?? ''],
    // 旧配置的 rounds（商讨轮数）已废弃、直接忽略；时长缺省 30 分钟
    durationMin: Math.min(120, Math.max(1, Math.trunc(Number(m?.durationMin)) || 30)),
    mode: m?.mode === 'execute' || m?.mode === 'discuss' ? m.mode : 'auto',
  };
}

export type ConnState = 'checking' | 'online' | 'offline';

export interface AppState {
  // 真数据
  conn: ConnState;
  health: Health | null;
  sessions: Session[];
  activeId: string | null;
  providers: Provider[];
  models: ModelOption[];
  slc: SlcStatus | null;
  loading: boolean;
  /** 正在生成回复（流式中或降级处理中） */
  busy: boolean;
  busyIds: string[];
  generatingId: string | null;
  generatingIds: string[];
  /** 每对话上一轮结果标记（完成/停止/等你回答），左栏行标识用；
   * 运行中由 generatingIds 驱动；点开对话/发新一轮清标记 */
  runMarks: Record<string, SessionRunMark>;
  /** 右栏实时刷新：拉当前对话节点+SLC 真值，签名不变不 setState；
   * 成功回 true（数据已确认新鲜），离线/无对话回 false */
  refreshRightLive: () => Promise<boolean>;
  /** 当前 toast 文案（自绘 .toast，不用浏览器原生弹窗）；null=无提示 */
  notice: string | null;
  /** 排队等着显示的 toast（不含当前条），按先后顺序逐条显示 */
  noticeQueue: string[];
  /** 降级提议弹窗（null=无）：四选项+突破度，超时自动关默认继续 */
  downgradeProposal: api.DowngradeProposal | null;
  // UI 状态
  theme: 'light' | 'dark';
  rightTab: RightTab;
  consoleOpen: boolean;
  selectedNodeId: string | null;
  settingsOpen: boolean;
  settingsSection: SettingsSection;
  permission: PermissionMode;
  /** 已选模型 slot「providerId / model」，null=未接入 */
  modelId: string | null;
  effort: EffortLevel;
  /** 已登录账号邮箱（账号在 sidecar SQLite；登录标记记在本机，null=未登录） */
  accountEmail: string | null;
  /** 左栏入口面板（团队/插件/多智能体），null=未打开 */
  panel: SidePanel | null;
  multi: MultiConfig;
  /** 超级智能体按对话勾选的队员 slot（见 selectedSuperSlots） */
  superSelection: SuperSelection;
  team: TeamState | null;
  /** 房间已解散：团队任务对话变灰（TeamPanel 同步） */
  teamDissolved: boolean;
  teamTaskSessionIds: string[];
  setTeamRoomState: (dissolved: boolean, ids: string[]) => void;
  /** 每对话 MCP/Skill 作用域（本机保存，右键菜单设置、右栏展示） */
  scopes: ScopeMap;
  /** 多对话记忆共享组（sidecar kv 为真源，启动拉取） */
  shareGroups: ShareGroup[];
  /** 「子孙关键记忆汇总」关掉的对话 id（默认开，只记关的，core kv 真源） */
  descendantSummaryOff: string[];
  /** 本机偏好（设置六页对应行，sendKey 真生效） */
  prefs: AppPrefs;
  /** 使用领域（最多 8 个，知识库注入范围；本机保存） */
  domains: string[];
  /** 是否已完成首次领域选择（跳过也算完成，不再弹引导） */
  domainsChosen: boolean;
  setDomains: (ids: string[]) => void;
  role: string | null;
  setRole: (id: string | null) => void;
  // 动作
  init: () => Promise<void>;
  /** 手动重新检测本地服务：原地探活+重拉，不刷新页面、不丢草稿 */
  reconnect: () => Promise<boolean>;
  refreshSessions: () => Promise<void>;
  /** 提供商增删改后重拉列表并重建模型选项（已选模型被删时如实清掉） */
  refreshProviders: () => Promise<void>;
  setAccount: (email: string | null) => void;
  setPanel: (panel: SidePanel | null) => void;
  setMulti: (multi: MultiConfig) => void;
  /** 勾选/取消一路队友智能体；acceptedSlots 为该对话当前
   * 已同意名单（无记录时以全勾为基线再切换） */
  toggleSuperSlot: (
    sessionId: string, slot: string, acceptedSlots: string[]) => void;
  /** 撤销/失效后把该 slot 从所有对话勾选里摘掉 */
  dropSuperSlot: (slot: string) => void;
  setTeam: (team: TeamState | null) => void;
  selectSession: (id: string) => Promise<void>;
  newSession: () => Promise<void>;
  /** Promise 解析 false = 未受理/用户消息落库失败，Composer 保留输入不清空；
   * 解析 true = 用户消息已落库（回复仍在生成中，busy 另管） */
  sendMessage: (text: string, attachments?: Attachment[]) => Promise<boolean>;
  /** 停止当前生成：中止流式请求，已收到的部分回复保留 */
  stopGeneration: () => void;
  /**
   * 回退上一轮：删掉最后一条用户消息及其后回复（sidecar 真删），
   * 返回原文供 Composer 放回输入框；无可回退返回 null。
   */
  rollbackLast: () => Promise<string | null>;
  /** 图谱控制台节点增删改（落 sidecar 后刷新当前会话节点） */
  createNode: (args: {
    title: string; body?: string; kind?: string; parent?: string | null;
  }) => Promise<boolean>;
  updateNode: (id: string, patch: {
    title?: string; body?: string; kind?: string;
  }) => Promise<boolean>;
  deleteNode: (id: string) => Promise<boolean>;
  semanticEdit: (instruction: string, slot: string | null) => Promise<boolean>;
  setGoal: (goal: string) => Promise<void>;
  renameSession: (id: string, title: string) => Promise<void>;
  togglePin: (id: string) => Promise<void>;
  toggleArchive: (id: string) => Promise<void>;
  removeSession: (id: string) => Promise<boolean>;
  /** 新建子对话（继承父会话记忆语义，parent 落库） */
  newChildSession: (parentId: string) => Promise<void>;
  /**
   * 左栏拖拽调层级（同级规则见 lib/sessionTree）：本地先校验
   * 给即时原因，后端 patch 再校验落 parentId/order 并回全量；
   * 成功 true，失败已 toast 原因并回 false（本地不假改）。
   */
  moveSession: (
    id: string, targetId: string | null, position: MovePosition,
  ) => Promise<boolean>;
  setWorkPath: (id: string, workPath: string) => Promise<void>;
  setScope: (id: string, kind: 'mcp' | 'skills', names: string[]) => void;
  setPref: <K extends keyof AppPrefs>(key: K, value: AppPrefs[K]) => void;
  /** Ctrl+G 共享规整：落 sidecar 组并返回结果（失败 null 并已 toast） */
  organizeShare: (ids: string[]) =>
    Promise<{ group: ShareGroup; extracted: number; deduped: number;
      sharedNodes: { id: string; title: string; kind: string;
        sessionId: string; sourceTitle: string }[] } | null>;
  dissolveShare: (groupId: string) => Promise<void>;
  /**
   * 右键一键整棵树共享/取消：以 rootId 为根、整棵子树全量互见
   * （后建子孙自动加入）；已整棵树共享则取消。shared 时回规整
   * 结果供共享面板展示，cancelled/失败回对应标记/null。
   */
  toggleTreeShare: (rootId: string) => Promise<
    | { action: 'shared'; group: ShareGroup; extracted: number;
        deduped: number; sharedNodes: { id: string; title: string;
          kind: string; sessionId: string; sourceTitle: string }[] }
    | { action: 'cancelled' } | null>;
  /** 子孙关键记忆汇总开关（默认开）：父对话检索时带子孙关键点 */
  setDescendantSummary: (id: string, enabled: boolean) => Promise<void>;
  /** 头像菜单意见反馈：存本机列表（单文件同口径，不假装已上传） */
  addFeedback: (text: string) => void;
  /** /compact：把当前对话提炼进记忆节点并刷新右栏 */
  compactMemory: () => Promise<void>;
  /** 每会话最新黑板快照（board 事件实时写入，WP 生成同源） */
  boards: Record<string, api.BoardSnapshot>;
  /** WP 导出：走交付协议真落盘并在对话出文档卡；失败明示回 null */
  exportWriteup: (filename: string, markdown: string) =>
    Promise<string | null>;
  /** 一键导出诊断日志（单文件 JSON，脱敏）：轨迹/黑板/路数
   * token/工具耗时/剪枝判无解/协同申请授权/错误，测试完
   * 发回优化用；失败明示回 null */
  exportDiagLog: () => Promise<string | null>;
  showNotice: (text: string) => void;
  setDowngradeProposal: (p: api.DowngradeProposal | null) => void;
  decideDowngrade: (choice: string) => void;
  /** 关掉当前 toast（点击或到时），队列里下一条顶上 */
  dismissNotice: () => void;
  setActive: (id: string | null) => void;
  toggleTheme: () => void;
  setRightTab: (tab: RightTab) => void;
  setConsoleOpen: (open: boolean) => void;
  selectNode: (id: string | null) => void;
  setSettingsOpen: (open: boolean) => void;
  setSettingsSection: (section: SettingsSection) => void;
  setPermission: (mode: PermissionMode) => void;
  setModel: (id: string | null) => void;
  setEffort: (effort: EffortLevel) => void;
}

let initPromise: Promise<void> | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
/** 连接监听只接一次（init 可被 StrictMode/重复调用，防叠加监听） */
let connWired = false;
/** 恢复重拉在途去重：订阅回调与窗口事件同发只跑一轮 */
let reloadPromise: Promise<void> | null = null;
/** 重拉在途时又断又连：排队补跑一轮，不拿断连前的数据冒充已恢复 */
let reloadQueued: { health?: Health } | null = null;
/** 新建/子对话/压缩/共享/语义修改防重复提交（双击、连按快捷键） */
const inflight = new Set<string>();
/** 当前生成的中止控制器（停止生成按钮用）；无生成时 null */
const chatAborts = new Map<string, AbortController>();
const generatingSids = new Map<string, AbortController>();
/** 每轮生成的所有权记录：停止时同步收尾，旧轮迟到回调不得碰新一轮。 */
const chatGenerations = new Map<AbortController, {
  key: string; sid?: string; assistant: boolean; meta?: string;
  /** 已进入交付/落库尾段：停止不再另行落库，尾段只落一次 */
  tail?: boolean;
}>();
const loadInflight = new Map<string, Promise<void>>();
/** 乐观新建对话（0.7.1）：点击当帧先上本地临时会话切过去，
 * POST /api/sessions 后台跑、回来换真 id。旧版 await 接口才
 * 切界面，main 通道被长 op 占着时点完像卡屏。临时 id 前缀
 * __pending__:，发送会等它换真 id 再落库，删除会取消并
 * 在真会话建好后静默删掉，不留幽灵对话。 */
export const PENDING_SESSION_PREFIX = '__pending__:';
const pendingSessions = new Map<string, {
  promise: Promise<Session | null>; cancelled: boolean;
}>();

export const useAppStore = create<AppState>()((set, get) => {
  const patchLocal = (id: string, fn: (s: Session) => Session) =>
    set((st) => ({
      sessions: st.sessions.map((s) => (s.id === id ? fn(s) : s)),
    }));
  // ---- 控制台实时性：黑板临时节点 + 生成期节点增量拉取 ----
  // 黑板 fact/intent 转稳定 ID 临时 MemoryNode（board: 前缀）
  // 合并进 session.nodes，右栏与 Alt 全屏同源自动实时；签名
  // 不变不 setState，防闪烁/丢滚动与选中。生成结束 extract+
  // listNodes 校准：真提炼完成临时节点退场去重，没开自动
  // 沉淀则保留作本轮记录。单路生成期高频签名门控拉取兜底
  // （core 中途落的节点不等结束才可见）。
  const boardTemp = new Map<string, {
    run: string; seq: number; sig: string;
    nodes: MemoryNode[]; seen: Map<string, number>;
  }>();
  const clipTitle = (t: string) => (t.length > 36 ? `${t.slice(0, 36)}…` : t);
  const boardNodesOf = (
    run: string, b: api.BoardSnapshot, seen: Map<string, number>,
  ): MemoryNode[] => {
    const mk = (id: string, n: Omit<MemoryNode, 'id' | 'created'>): MemoryNode => {
      if (!seen.has(id)) seen.set(id, Date.now());
      return { ...n, id, created: seen.get(id) as number };
    };
    const fid = (i: number) => `board:${run}:F${i}`;
    const out: MemoryNode[] = [];
    for (const f of b.facts) {
      const bad = !!f.refuted || f.correctedBy != null;
      out.push(mk(fid(f.id), {
        title: `F${f.id} ${clipTitle(f.text)}`,
        body: [f.text,
          f.evidence ? `证据：${f.evidence}` : (f.id === 0 ? '' : '（缺证据）'),
          `来源：${f.source}`,
          f.refuted ? '状态：已证伪' : '',
          f.correctedBy != null ? `状态：已被 F${f.correctedBy} 纠错` : '',
        ].filter(Boolean).join('\n'),
        kind: f.id === 0 ? '起点' : bad ? '记错（已纠正）' : 'TAG 关键点',
        tags: ['黑板', f.source, ...(f.refuted ? ['已证伪'] : [])],
        keys: [`F${f.id}`], score: 1, layer: 'L1',
        parent: f.id === 0 ? null : fid(0), source: '黑板 fact',
      }));
    }
    for (const it of b.intents) {
      const state = it.eliminated ? `已淘汰：${it.eliminated}`
        : it.done ? `已完成${it.doneBy ? `：${it.doneBy}` : ''}`
        : it.claimedBy ? `认领中：${it.claimedBy}` : '待认领';
      out.push(mk(`board:${run}:I${it.id}`, {
        title: `I${it.id} ${clipTitle(it.text)}`,
        body: [it.text,
          `引用：${it.refs.map((r) => `F${r}`).join(',') || '无'}`,
          `来源：${it.source}`, `状态：${state}`].join('\n'),
        kind: it.eliminated ? '记错（已纠正）' : 'Intent 方向',
        tags: ['黑板', it.source, state.split('：')[0]],
        keys: [`I${it.id}`], score: 1, layer: 'L1',
        parent: it.refs.length ? fid(it.refs[0]) : fid(0),
        source: '黑板 intent',
      }));
    }
    for (const h of b.hints) {
      out.push(mk(`board:${run}:H${h.id}`, {
        title: `Hint ${clipTitle(h.text)}`,
        body: [h.text, `来源：${h.source}`,
          h.absorbedBy ? `状态：已由 ${h.absorbedBy} 吸收` : '状态：待吸收'].join('\n'),
        kind: 'Hint 提示', tags: ['黑板', h.source], keys: [],
        score: 1, layer: 'L1', parent: fid(0), source: '黑板 hint',
      }));
    }
    b.rejected.slice(-20).forEach((r, i) => {
      out.push(mk(`board:${run}:R${i}`, {
        title: `被拒 ${clipTitle(r)}`, body: r,
        kind: '记错（已纠正）', tags: ['黑板', '被拒'], keys: [],
        score: 1, layer: 'L1', parent: fid(0), source: '黑板 rejected',
      }));
    });
    if (b.goal) {
      out.push(mk(`board:${run}:GOAL`, {
        title: `目标达成 ${clipTitle(b.goal.text)}`,
        body: [b.goal.text, `达成者：${b.goal.who}`,
          `支撑：${b.goal.refs.map((r) => `F${r}`).join(',')}`].join('\n'),
        kind: '目标', tags: ['黑板', b.goal.who], keys: [],
        score: 1, layer: 'L1',
        parent: b.goal.refs.length ? fid(b.goal.refs[0]) : fid(0),
        source: '黑板 goal',
      }));
    }
    return out;
  };
  const applyBoard = (sid: string, run: string, b: api.BoardSnapshot) => {
    const prev = boardTemp.get(sid);
    // 同轮旧序号快照（乱序/重发）直接丢；seq=0 文本兜底靠签名门控
    if (prev && prev.run === run && b.seq > 0 && b.seq <= prev.seq) return;
    const seen = prev && prev.run === run ? prev.seen : new Map<string, number>();
    const nodes = boardNodesOf(run, b, seen);
    const sig = JSON.stringify(nodes.map((n) => [n.id, n.title, n.body, n.kind, n.parent]));
    if (prev && prev.run === run && prev.sig === sig) {
      prev.seq = Math.max(prev.seq, b.seq);
      return; // 签名不变不 setState：不闪烁、不丢滚动/选中
    }
    boardTemp.set(sid, { run, seq: b.seq, sig, nodes, seen });
    set((st) => ({ boards: { ...st.boards, [sid]: b } }));
    patchLocal(sid, (s) => ({
      ...s,
      nodes: [...s.nodes.filter((n) => !n.id.startsWith('board:')), ...nodes],
    }));
  };
  /** 真节点与临时黑板节点合并；dropTemp=校准完成临时退场 */
  const mergeRealNodes = (
    sid: string, real: MemoryNode[], dropTemp: boolean,
  ): MemoryNode[] => {
    if (dropTemp) { boardTemp.delete(sid); return real; }
    const t = boardTemp.get(sid);
    return t
      ? [...real.filter((n) => !n.id.startsWith('board:')), ...t.nodes]
      : real;
  };
  const nodesSig = (ns: MemoryNode[]) => ns.map((n) => {
    let h = 0;
    for (let i = 0; i < n.body.length; i++) h = ((h << 5) - h + n.body.charCodeAt(i)) | 0;
    return `${n.id}|${n.title}|${n.body.length}|${h}`;
  }).join(';');
  /** 生成期节点增量拉取兜底：2s 一拉、签名不变不 setState、
   * 在途不叠加、停止即停；失败静默（结束校准兜底）。 */
  const startNodePoll = (sid: string, signal: AbortSignal) => {
    let flying = false;
    const timer = setInterval(() => {
      if (signal.aborted || flying) return;
      flying = true;
      api.listNodes(sid).then((real) => {
        if (signal.aborted) return;
        const cur = get().sessions.find((s) => s.id === sid);
        if (!cur) return;
        const curReal = cur.nodes.filter((n) => !n.id.startsWith('board:'));
        if (nodesSig(curReal) === nodesSig(real)) return;
        const nodes = mergeRealNodes(sid, real, false);
        patchLocal(sid, (s) => ({ ...s, nodes }));
      }).catch(() => { /* 静默 */ }).finally(() => { flying = false; });
    }, 2000);
    return () => clearInterval(timer);
  };


  // toast 队列：新提示不再覆盖还没读完的当前条，排队逐条显示；
  // 当前+排队上限 5 条，超了丢最旧的排队条（当前条不丢）；
  // 与上一条（当前或队尾）完全相同的连续重复直接忽略。
  const NOTICE_MAX = 5;
  // 长提示多停一会儿，4 秒读不完的报错等于没说；每条按自己长度计时
  const noticeDuration = (text: string) =>
    Math.min(12000, 4200 + Math.max(0, text.length - 40) * 60);
  const armNoticeTimer = () => {
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = null;
    const cur = get().notice;
    if (cur) noticeTimer = setTimeout(dismissNotice, noticeDuration(cur));
  };
  const dismissNotice = () => {
    const [next, ...rest] = get().noticeQueue;
    set({ notice: next ?? null, noticeQueue: rest });
    armNoticeTimer();
  };
  const showNotice = (rawText: string) => {
    // 所有 toast 统一剥 verbatim 路径前缀，报错不露 \\?\
    const text = scrubVerbatimText(rawText);
    if (!text) return;
    const { notice, noticeQueue } = get();
    if (text === noticeQueue[noticeQueue.length - 1]) return;
    if (!notice) {
      set({ notice: text });
      armNoticeTimer();
      return;
    }
    if (!noticeQueue.length && text === notice) return;
    const waiting = noticeQueue.length >= NOTICE_MAX - 1
      ? noticeQueue.slice(-(NOTICE_MAX - 2)) : noticeQueue;
    set({ noticeQueue: [...waiting, text] });
  };

  /** 拉某会话消息+节点（懒加载）；已加载且非强制时跳过 */
  const loadSessionData = async (id: string, force = false) => {
    const cur = get().sessions.find((s) => s.id === id);
    if (!cur || (cur.loaded && !force)) return;
    const flying = loadInflight.get(id);
    if (flying && !force) return flying;
    const p = (async () => {
      const [messages, nodes] = await Promise.all([
        api.listMessages(id), api.listNodes(id),
      ]);
      patchLocal(id, (s) => {
        // 加载期间本地已上屏的新消息不能被旧快照盖掉
        const maxFetched = messages.reduce((m, x) => Math.max(m, x.created || 0), 0);
        const localNew = s.messages.filter((x) => (x.created || 0) > maxFetched
          && !messages.some((y) => y.created === x.created && y.text === x.text));
        const merged = [...messages, ...localNew];
        // 生成途中刷新：补回被打断的 trace 占位（只补一次，
        // takeLiveTrace 已清快照；本地已有同轮消息不重复补）
        const liveTrace = localNew.length ? null
          : takeLiveTrace(id, maxFetched);
        if (liveTrace) merged.push({
          role: 'assistant', text: '（上次生成被页面刷新打断）',
          meta: '生成中断', created: liveTrace.endedAt,
          trace: liveTrace,
        });
        return { ...s, messages: merged, nodes, loaded: true };
      });
      // 老对话没目标：打开即按复杂需求自动补目标条
      maybeAutoGoal(id);
    })().finally(() => { if (loadInflight.get(id) === p) loadInflight.delete(id); });
    loadInflight.set(id, p);
    return p;
  };

  const refreshSlc = () => {
    api.getSlc().then((slc) => {
      // 签名不变不 setState：右栏轮询不牵动整页重渲染
      if (JSON.stringify(get().slc) !== JSON.stringify(slc)) set({ slc });
    }).catch(() => { /* 条形图降级为空 */ });
  };

  /** 上一轮结果标记 + 提示音（设置总开关 prefs.notifyDone，
   * 默认开；完成/停止/提问三音可区分，见 lib/notify） */
  const markRunEnd = (sid: string, mark: SessionRunMark | null) => {
    if (!mark || !sid) return;
    set((st) => ({ runMarks: { ...st.runMarks, [sid]: mark } }));
    if (!get().prefs.notifyDone) return;
    if (mark === 'asking') {
      chime('asking');
      showNotice('忆链在等你回答，点开对话选一下');
    } else if (mark === 'stopped') {
      chime('stopped');
    }
    // done 的音+系统通知走 notifyDone（调用处带回复摘要）
  };
  const clearRunMark = (sid: string | null) => {
    if (!sid || !get().runMarks[sid]) return;
    set((st) => {
      const runMarks = { ...st.runMarks };
      delete runMarks[sid];
      return { runMarks };
    });
  };

  /** 乐观新建：本地临时会话当帧上屏并切过去，接口后台换真 id。
   * 换 id 时保留期间已打的消息/标题/作用域/标记，activeId
   * 跟着换；失败撤下临时会话、切回原对话并明说。 */
  const optimisticCreate = (parentId: string | null): Promise<Session | null> => {
    const prevActive = get().activeId;
    const tempId = `${PENDING_SESSION_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const now = Date.now();
    const temp: Session = {
      id: tempId, title: '新对话', parent: parentId, pinned: false,
      archived: false, created: now, updated: now, goal: '',
      messages: [], nodes: [], loaded: true,
    };
    set((st) => ({
      sessions: [temp, ...st.sessions], activeId: tempId,
      selectedNodeId: null,
    }));
    window.dispatchEvent(new Event('memchain:new-session'));
    const entry: { promise: Promise<Session | null>; cancelled: boolean } = {
      cancelled: false, promise: Promise.resolve(null),
    };
    entry.promise = (async () => {
        try {
          const real = await api.createSession('新对话', parentId);
          if (entry.cancelled) {
            void api.deleteSession(real.id).catch(() => { /* 已删就算了 */ });
            return null;
          }
          set((st) => {
            const cur = st.sessions.find((x) => x.id === tempId);
            const merged: Session = cur
              ? { ...real, title: cur.title, goal: cur.goal,
                messages: cur.messages, nodes: cur.nodes, loaded: true }
              : real;
            const scopes = { ...st.scopes };
            if (scopes[tempId]) {
              scopes[real.id] = scopes[tempId]; delete scopes[tempId];
              lsSet(LS.scopes, JSON.stringify(scopes));
            }
            const runMarks = { ...st.runMarks };
            if (runMarks[tempId]) {
              runMarks[real.id] = runMarks[tempId]; delete runMarks[tempId];
            }
            return {
              sessions: st.sessions.map((x) => (x.id === tempId ? merged : x)),
              activeId: st.activeId === tempId ? real.id : st.activeId,
              scopes, runMarks,
            };
          });
          return get().sessions.find((x) => x.id === real.id) ?? real;
        } catch (e) {
          set((st) => ({
            sessions: st.sessions.filter((x) => x.id !== tempId),
            activeId: st.activeId === tempId
              ? (st.sessions.some((x) => x.id === prevActive)
                ? prevActive : null)
              : st.activeId,
          }));
          if (!entry.cancelled) {
            showNotice(`新建对话失败：${errText(e)}`);
          }
          return null;
        } finally {
          pendingSessions.delete(tempId);
        }
    })();
    pendingSessions.set(tempId, entry);
    return entry.promise;
  };

  /** 目标条自动设定：无目标且没手动管过的对话，从非常复杂的
   *  需求派生目标并落库；失败撤回本地值不假装已设 */
  const maybeAutoGoal = (sid: string, seedText?: string) => {
    const sess = get().sessions.find((s) => s.id === sid);
    if (!sess || sess.goal.trim() || isGoalManual(sid)) return;
    // 打开老对话时扫全部用户消息找复杂需求（首条简单、后来转复杂也算）；
    // 发送时只看本条，简单任务永不自动设目标
    const seed = seedText
      ?? findComplexDemand(
        sess.messages.filter((m) => m.role === 'user').map((m) => m.text));
    // 不是每个对话都有最终目标：只有非常复杂、多阶段的需求才自动
    // 设目标并拆任务，普通问答/单步任务不设目标条
    if (!isComplexDemand(seed)) return;
    const goal = deriveGoal(seed);
    if (!goal) return;
    patchLocal(sid, (s) => (s.goal.trim() ? s : { ...s, goal }));
    api.patchSession(sid, { goal }).catch(() => {
      patchLocal(sid, (s) => (s.goal === goal ? { ...s, goal: '' } : s));
    });
  };

  let outboxFlushing = false;
  const flushOutbox = async () => {
    if (outboxFlushing || get().conn !== 'online') return;
    const items = loadOutbox();
    if (!items.length) return;
    outboxFlushing = true;
    try {
      let skipped = 0;
      for (const item of items) {
        if (get().conn !== 'online') break;
        if (item.sessionId
          && !get().sessions.some((s) => s.id === item.sessionId)) {
          // 原对话已被删：绝不能把消息发进当前对话，丢弃并明说
          removeOutbox(item.id); skipped++;
          continue;
        }
        if (item.sessionId) await get().selectSession(item.sessionId);
        const ok = await get().sendMessage(item.text);
        if (!ok) break;
        removeOutbox(item.id);
        // 等本轮生成结束再发下一条，不并发串话。无 sessionId
        // 的条目发送后落进新会话，等待目标取当前 activeId；
        // busy 残留但已不在 generating（停止后残留）超 5s 不死等，
        // 断连即停（剩余条目留在发件箱，下次恢复续发）
        const waitSid = item.sessionId ?? get().activeId;
        let staleSince = 0;
        while (waitSid && get().busyIds.includes(waitSid)
          && get().conn === 'online') {
          if (!get().generatingIds.includes(waitSid)) {
            if (!staleSince) staleSince = Date.now();
            else if (Date.now() - staleSince > 5000) break;
          } else staleSince = 0;
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      if (skipped) {
        showNotice(`离线发件箱有 ${skipped} 条消息的原对话已删除，已丢弃（没发进其他对话）`);
      } else if (!loadOutbox().length) showNotice('离线发件箱已全部发出');
    } finally { outboxFlushing = false; }
  };

  /**
   * 连上后重拉全量：sessions/providers/权限/共享组/SLC +
   * 当前会话消息与节点（force，断连期间的数据变化要看见）。
   * 保留当前 activeId（还在列表里就不跳走）与已加载会话内容；
   * 正在生成回复时不强刷当前会话消息，免得盖掉流式中的回复。
   */
  const reloadOnline = (health?: Health): Promise<void> => {
    if (reloadPromise) {
      // 在途重拉期间又发生恢复事件：旧一轮可能读的是断连前
      // 数据/已失败，排队在本轮结束后补跑，不静默丢恢复
      reloadQueued = { health };
      return reloadPromise;
    }
    reloadPromise = (async () => {
      try {
        const h = health ?? await api.health();
        set({ conn: 'online', health: h });
        const [sessions, providers, permission] = await Promise.all([
          api.listSessions(),
          api.listProviders().catch(() => get().providers),
          api.getPerm().catch(() => get().permission),
        ]);
        let modelId = get().modelId;
        if (!modelId) {
          modelId = await api.mirroredModelSlot().catch(() => null);
          if (modelId) lsSet(LS.model, modelId);
        }
        const prev = new Map(get().sessions.map((s) => [s.id, s]));
        const merged = sessions.map((r) => {
          const old = prev.get(r.id);
          return old?.loaded
            ? { ...r, messages: old.messages, nodes: old.nodes, loaded: true }
            : r;
        });
        const curActive = get().activeId;
        const active = merged.find((s) => s.id === curActive)
          ?? merged.find((s) => !s.archived) ?? merged[0] ?? null;
        set({
          sessions: merged, providers,
          // 保留团队注入的超级/中转模型：全量重拉抹掉后要等
          // TeamPanel 5 秒轮询才回来，期间发送会静默丢队友路
          models: [...api.modelsOf(providers), ...get().models.filter(
            (m) => m.providerId === 'team-super'
              || m.providerId === 'team-relay')],
          permission, modelId, activeId: active?.id ?? null, loading: false,
        });
        refreshSlc();
        // 作用域全表同步后端真值（旧存档显式条目含空名单
        // 也进后端，子对话上限才有据；失败不挡主链路）
        if (h.chatTools) {
          void api.syncScopes(get().scopes).catch(() => { /* 旧 core 降级口径见 setScope */ });
        }
        api.listShareState()
          .then(({ groups, descendantSummaryOff }) =>
            set({ shareGroups: groups, descendantSummaryOff }))
          .catch(() => { /* 共享组读不到不挡主链路 */ });
        if (active && !get().busyIds.includes(active.id)) await loadSessionData(active.id, true);
        void flushOutbox();
      } catch (e) {
        set({ loading: false });
        // 断连已由连接监听明说并在重连，这里不叠第二条提示
        if (get().conn !== 'offline') {
          showNotice(`读取本地数据失败：${errText(e)}`);
        }
      } finally {
        reloadPromise = null;
        if (reloadQueued) {
          const q = reloadQueued;
          reloadQueued = null;
          if (get().conn === 'online') void reloadOnline(q.health);
        }
      }
    })();
    return reloadPromise;
  };

  /**
   * 连接监控接线（只接一次）：api 退避探活 + 订阅回调 +
   * memchain:reconnected/disconnected 窗口事件双路都接，
   * 同一状态变化双发时靠 conn 状态与 reloadPromise 去重，
   * 不重复重拉、不重复提示。断开置 offline 明说正在重连；
   * 恢复自动重拉，不再需要刷新页面。
   */
  const wireConnection = () => {
    if (connWired) return;
    connWired = true;
    const onState = (state: 'online' | 'offline', health?: Health) => {
      if (state === 'offline') {
        if (get().conn === 'offline') return;
        set({ conn: 'offline', loading: false });
        showNotice('本地服务连接断开，正在自动重连…已打开的对话内容保留，恢复后自动刷新。');
        return;
      }
      const wasOffline = get().conn === 'offline';
      if (!wasOffline && !reloadPromise && get().conn === 'online') return;
      void reloadOnline(health).then(() => {
        if (wasOffline && get().conn === 'online') {
          showNotice('本地服务已恢复连接，对话与模型已刷新。');
        }
      });
    };
    api.subscribeConnection((e) => {
      if (e.state === 'online' || e.state === 'offline') {
        onState(e.state, e.health);
      }
    });
    if (typeof window !== 'undefined') {
      window.addEventListener(api.RECONNECTED_EVENT, (e) => {
        const detail = (e as CustomEvent<api.ConnEvent>).detail;
        onState('online', detail?.health);
      });
      window.addEventListener(api.DISCONNECTED_EVENT, () => {
        onState('offline');
      });
    }
    api.startConnectionMonitor();
  };

  /**
   * @引用展开：@会话：标题 → 该会话最近消息；@记忆：标题 → 节点正文；
   * @文件：相对路径 → 工作区文件内容（截断）。展开失败逐项标注，不假装。
   */
  const expandMentions = async (
    text: string, activeSid: string,
  ): Promise<MentionBlock[]> => {
    const st = get();
    const active = st.sessions.find((s) => s.id === activeSid);
    const items: MentionItem[] = [
      ...st.sessions.map((s) => ({
        kind: 'session' as const, label: s.title, ref: s.id,
      })),
      ...(active?.nodes ?? []).map((n) => ({
        kind: 'node' as const, label: n.title, ref: n.id,
      })),
    ];
    const blocks: MentionBlock[] = [];
    for (const item of findMentions(text, items)) {
      if (item.kind === 'session') {
        const target = st.sessions.find((s) => s.id === item.ref);
        const msgs = target?.loaded
          ? target.messages
          : await api.listMessages(item.ref).catch(() => []);
        const body = applyOverlays(msgs, item.ref).slice(-12)
          .map((m) => `${m.role === 'user' ? '我' : '忆链'}：${m.text.slice(0, 800)}`)
          .join('\n');
        blocks.push({
          title: `会话《${item.label}》最近 ${Math.min(msgs.length, 12)} 条`,
          content: body || '（该会话暂无消息）',
        });
      } else {
        const node = active?.nodes.find((n) => n.id === item.ref);
        if (node) {
          blocks.push({
            title: `记忆节点《${node.title}》`,
            content: node.body || node.keys.join(' · ') || '（无正文）',
          });
        }
      }
    }
    // @文件：「路径」引号包裹防空格截断（0.7.20）；兼容旧无引号
    const fileRefs = [...text.matchAll(/@文件：(?:「([^」]+)」|([^\s@]+))/g)]
      .map((m) => m[1] ?? m[2]);
    const ws = st.sessions.find((x) => x.id === activeSid)?.workPath
      || st.health?.workspace || '';
    for (const rel of [...new Set(fileRefs)]) {
      const abs = /^([a-zA-Z]:[\\/]|\/)/.test(rel) ? rel : `${ws}/${rel}`;
      // 二进制不假展开：给模型路径用工具读，不报读取失败块
      if (/\.(docx|xlsx|pptx|pdf|zip|7z|rar|apk|exe|dll|png|jpe?g|gif|webp|mp4|mp3)$/i.test(rel)) {
        blocks.push({ title: `文件 ${rel}`,
          content: `（二进制文件，路径 ${abs}，请用工具读取/解压，不要假装已展开正文）` });
        continue;
      }
      try {
        const f = await api.readFile(abs);
        blocks.push({
          title: `文件 ${rel}`,
          content: f.content.length > 20000
            ? `${f.content.slice(0, 20000)}\n…（已截断）` : f.content,
        });
      } catch (e) {
        blocks.push({ title: `文件 ${rel}`, content: `（读取失败：${errText(e)}）` });
      }
    }
    return blocks;
  };

  return {
    conn: 'checking',
    health: null,
    sessions: [],
    // 热更新 reload 后回到原对话：activeId 持久化恢复，
    // reloadOnline 校验还在列表里才用，已删则回退首条
    activeId: lsGet(LS.active),
    providers: [],
    models: [],
    slc: null,
    loading: false,
    busy: false,
    busyIds: [],
    generatingId: null,
    generatingIds: [],
    runMarks: {},
    refreshRightLive: async () => {
      const sid = get().activeId;
      if (get().conn !== 'online' || !sid
        || sid.startsWith(PENDING_SESSION_PREFIX)) return false;
      try {
        const [real, slc] = await Promise.all([
          api.listNodes(sid), api.getSlc(),
        ]);
        const cur = get().sessions.find((x) => x.id === sid);
        if (cur) {
          const curReal = cur.nodes.filter((n) => !n.id.startsWith('board:'));
          if (nodesSig(curReal) !== nodesSig(real)) {
            patchLocal(sid, (x) => ({
              ...x, nodes: mergeRealNodes(sid, real, false),
            }));
          }
        }
        if (JSON.stringify(get().slc) !== JSON.stringify(slc)) set({ slc });
        return true;
      } catch {
        return false; // 拉不到如实回 false，右栏显示未更新
      }
    },
    notice: null,
    downgradeProposal: null,
    setDowngradeProposal: (p) => set({ downgradeProposal: p }),
    decideDowngrade: (choice) => {
      const p = get().downgradeProposal;
      set({ downgradeProposal: null });
      if (p) void api.downgradeDecide(p.id, choice).then((ok) => {
        if (!ok) get().showNotice('降级提议已超时，已默认继续');
      });
    },
    noticeQueue: [],
    boards: {},
    exportWriteup: async (filename, markdown) => {
      const sid = get().activeId;
      if (!sid) { showNotice('还没有打开会话，先打开一个对话再导出 WP。'); return null; }
      const dir = get().sessions.find((x) => x.id === sid)?.workPath
        || get().health?.workspace || '';
      // 走交付协议：deliver 块真落盘（md 原样、docx 宿主转真
      // OOXML），消息换文档卡标记；四反引号围栏容正文三反引号。
      const safe = markdown.replace(/````/g, '```');
      const reply = 'WP 已生成并导出：\n\n'
        + '````deliver filename="' + filename + '" desc="WP 自动生成"\n'
        + safe + '\n````';
      try {
        const delivered = await processDeliveries(reply, dir, {
          writeText: (path, content) => api.writeFile(path, content),
          writeBase64: (path, b64) => api.writeFileBase64(path, b64),
        });
        if (!delivered.files.length) {
          showNotice('WP 没能落盘，原因已写进对话消息（多半是权限，'
            + '切到「工作区内修改」后重试）');
        }
        patchLocal(sid, (s) => ({ ...s, messages: [...s.messages,
          { role: 'assistant', text: delivered.text, created: Date.now() }] }));
        await api.postMessage(sid, 'assistant', delivered.text)
          .catch((e) => showNotice(`WP 导出消息没能落库：${errText(e)}`));
        const f = delivered.files[0];
        if (f) showNotice(`WP 已导出：${f.path}`);
        return f ? f.path : null;
      } catch (e) {
        showNotice(`WP 导出失败：${errText(e)}`);
        return null;
      }
    },
    exportDiagLog: async () => {
      installDiagCapture();
      const sid = get().activeId;
      const session = get().sessions.find((x) => x.id === sid);
      const dir = session?.workPath || get().health?.workspace || '';
      // 协同事件尽力拉全量（队长机房间日志）；拉不到明说原因，
      // 不假装没有协同事件。成员侧房间日志在队长机，本机拉
      // 不到属正常，note 写清。
      let teamEvents: Awaited<ReturnType<typeof api.teamPull>>['events'] = [];
      let teamNote: string | undefined;
      const team = get().team;
      if (team?.code) {
        try {
          const pulled = await api.teamPull(team.code, 0);
          teamEvents = pulled.events;
          if (pulled.truncated) {
            teamNote = '协同事件序号已裁剪，只带回现存部分';
          }
        } catch (e) {
          teamNote = `协同事件没拉到（${errText(e)}）；`
            + '成员侧房间日志在队长机，请队长导出或截图申请状态';
        }
      } else {
        teamNote = '未组队，无协同事件';
      }
      const json = renderDiagLog({
        health: get().health,
        coreVersion: get().health?.coreVersion
          ?? get().health?.codeVersion ?? get().health?.version,
        sessionId: sid,
        sessionTitle: session?.title ?? '',
        messages: session?.messages ?? [],
        nodes: session?.nodes ?? [],
        board: sid ? get().boards[sid] ?? null : null,
        lanes: laneRateSnapshot(),
        teamEvents,
        teamRole: team?.role ?? null,
        teamNote,
        errors: diagErrors(),
      });
      const filename = diagFilename();
      // 无会话也允许导出（协同/错误日志照样有用）：有会话走
      // 交付协议出文档卡，无会话直接写工作区。
      if (!sid) {
        try {
          const path = dir ? `${dir.replace(/[/\\]+$/, '')}/${filename}` : filename;
          await api.writeFile(path, json);
          showNotice(`诊断日志已导出：${path}（单文件，已脱敏）`);
          return path;
        } catch (e) {
          showNotice(`诊断日志导出失败：${errText(e)}`);
          return null;
        }
      }
      const reply = '诊断日志已导出（单文件 JSON，已脱敏密钥）：\n\n'
        + '````deliver filename="' + filename + '" desc="诊断日志"\n'
        + json.replace(/````/g, '```') + '\n````';
      try {
        const delivered = await processDeliveries(reply, dir, {
          writeText: (path, content) => api.writeFile(path, content),
          writeBase64: (path, b64) => api.writeFileBase64(path, b64),
        });
        if (!delivered.files.length) {
          showNotice('诊断日志没能落盘，多半是权限，切到'
            + '「工作区内修改」后重试');
          return null;
        }
        patchLocal(sid, (x) => ({ ...x, messages: [...x.messages,
          { role: 'assistant', text: delivered.text, created: Date.now() }] }));
        await api.postMessage(sid, 'assistant', delivered.text)
          .catch((e) => showNotice(`诊断日志消息没能落库：${errText(e)}`));
        showNotice(`诊断日志已导出：${delivered.files[0].path}（单文件，已脱敏）`);
        return delivered.files[0].path;
      } catch (e) {
        showNotice(`诊断日志导出失败：${errText(e)}`);
        return null;
      }
    },
    theme: lsGet(LS.theme) === 'light' ? 'light' : 'dark', // 0.4.69 Avery：默认黑色界面，已选日间的用户不被覆盖
    rightTab: 'memory',
    consoleOpen: false,
    selectedNodeId: null,
    settingsOpen: false,
    settingsSection: 'general',
    permission: 'workspace',
    modelId: lsGet(LS.model),
    effort: (['minimal', 'low', 'medium', 'high', 'xhigh'].includes(lsGet(LS.effort) ?? '')
      ? lsGet(LS.effort) : 'medium') as EffortLevel,
    accountEmail: lsGet(LS.account),
    panel: null,
    multi: (() => {
      const m = loadMulti();
      // 主智能体模型与对话主模型一致：旧配置不一致以对话为准
      return { ...m, slots: [lsGet(LS.model) ?? '', m.slots[1], m.slots[2]] as typeof m.slots,
        enabled: m.enabled && !!lsGet(LS.model) };
    })(),
    team: lsJson<TeamState>(LS.team),
    teamDissolved: lsJson<{ dissolved?: boolean }>('memchain-team-dissolved')?.dissolved === true,
    teamTaskSessionIds: lsJson<{ ids?: string[] }>('memchain-team-dissolved')?.ids ?? [],
    setTeamRoomState: (dissolved, ids) => set({ teamDissolved: dissolved, teamTaskSessionIds: ids }),
    superSelection: loadSuperSelection(),
    scopes: loadScopes(),
    shareGroups: [],
    descendantSummaryOff: [],
    prefs: { ...DEFAULT_PREFS, ...(lsJson<Partial<AppPrefs>>(LS.prefs) ?? {}) },
    domains: sanitizeDomains(lsJson<unknown>(LS.domains)),
    domainsChosen: lsGet(LS.domains) != null,
    setDomains: (ids) => {
      const clean = sanitizeDomains(ids);
      lsSet(LS.domains, JSON.stringify(clean));
      set({ domains: clean, domainsChosen: true });
    },
    role: roleById(lsGet(LS.role))?.id ?? null,
    setRole: (id) => {
      const r = roleById(id);
      lsSet(LS.role, r?.id ?? null);
      set({ role: r?.id ?? null });
      if (r && r.domains.length) get().setDomains(r.domains);
    },

    showNotice,
    dismissNotice,

    init: () => {
      installDiagCapture();
      if (initPromise) return initPromise;
      initPromise = (async () => {
        document.documentElement.dataset.theme = get().theme;
        // 先接连接监控：启动时连不上也退避探活，恢复后自动
        // 重拉（reloadOnline），不再永久 offline 等刷新页面
        wireConnection();
        set({ loading: true });
        let health: Health;
        try {
          health = await api.health();
        } catch {
          set({ conn: 'offline', loading: false });
          showNotice('本地服务未连接：会话与记忆暂时读不到。正在自动重连，确认忆链本地服务（sidecar）已启动，恢复后会自动刷新，不用手动刷页面。');
          return;
        }
        await reloadOnline(health);
      })();
      return initPromise;
    },

    // 重新检测不刷新页面：旧版 location.reload 会把输入框草稿、
    // 设置未保存输入全丢掉。原地探活，通了重拉数据，
    // 不通明说且界面原样保留（草稿已持久化，双保险）。
    reconnect: async () => {
      wireConnection();
      set({ conn: 'checking' });
      try {
        const health = await api.health();
        await reloadOnline(health);
        if (get().conn === 'online') {
          showNotice('本地服务已连接，对话与模型已刷新，草稿保留');
          return true;
        }
        return false;
      } catch {
        set({ conn: 'offline', loading: false });
        showNotice('还是连不上本地服务：确认忆链本地服务（sidecar）已启动后再点重新检测，输入草稿已保留不会丢');
        return false;
      }
    },

    refreshSessions: async () => {
      if (get().conn !== 'online') return;
      const seq = ++refreshSeq;
      const rows = await api.listSessions();
      if (seq !== refreshSeq) return; // 旧快照不盖新状态
      // 保留已加载会话的消息/节点，只更新元信息与顺序
      const prev = new Map(get().sessions.map((s) => [s.id, s]));
      set({
        sessions: rows.map((r) => {
          const old = prev.get(r.id);
          return old?.loaded
            ? { ...r, messages: old.messages, nodes: old.nodes, loaded: true }
            : r;
        }),
      });
    },

    refreshProviders: async () => {
      const providers = await api.listProviders();
      // 同 reloadOnline：团队注入模型不被提供商刷新抹掉
      const models = [...api.modelsOf(providers), ...get().models.filter(
        (m) => m.providerId === 'team-super'
          || m.providerId === 'team-relay')];
      const cur = get().modelId;
      const modelId = cur && models.some((m) => m.id === cur) ? cur : null;
      if (modelId !== cur) lsSet(LS.model, modelId);
      const multi = get().multi;
      const slots = multi.slots.map((sl) => (sl && models.some((m) => m.id === sl) ? sl : null)) as typeof multi.slots;
      // 主智能体与对话主模型一致，不一致以对话模型为准
      slots[0] = modelId ?? '';
      const multiFixed = slots.some((sl, i) => sl !== multi.slots[i]) ? { ...multi, slots, enabled: multi.enabled && !!slots[0] } : multi;
      if (multiFixed !== multi) { lsSet(LS.multi, JSON.stringify(multiFixed)); showNotice('多智能体里有模型已被删除，已清掉失效槽位'); }
      set({ providers, models, modelId, multi: multiFixed });
    },

    setAccount: (email) => {
      lsSet(LS.account, email);
      set({ accountEmail: email });
    },
    setPanel: (panel) => set({ panel }),
    setMulti: (multi) => {
      // 主智能体模型与对话主模型一致，不可单独切换：想换
      // 主模型去切对话模型，这里选其他只提醒不生效
      const main = get().modelId ?? '';
      if ((multi.slots[0] ?? '') !== main) {
        showNotice(main
          ? `主智能体模型与对话主模型一致（${main}），不可单独切换；要换主模型先切对话模型`
          : '还没选对话主模型：先在输入框下方选模型，主智能体自动跟随，不可单独切换');
      }
      const fixed = {
        ...multi,
        slots: [main, multi.slots[1] ?? '', multi.slots[2] ?? ''] as typeof multi.slots,
        enabled: multi.enabled && !!main,
      };
      lsSet(LS.multi, JSON.stringify(fixed));
      set({ multi: fixed });
    },
    toggleSuperSlot: (sessionId, slot, acceptedSlots) => {
      const cur = selectedSuperSlots(
        get().superSelection, sessionId, acceptedSlots);
      const next = cur.includes(slot)
        ? cur.filter((x) => x !== slot) : [...cur, slot];
      const superSelection = { ...get().superSelection,
        [sessionId]: next };
      lsSet(LS.superSelection, JSON.stringify(superSelection));
      set({ superSelection });
      // 勾上队友路即开启多智能体（有本机主模型时）：发送时
      // 本机三路 + 勾选队友并行；没本机模型也能只跑队友路
      if (next.includes(slot) && !get().multi.enabled
        && get().modelId) {
        get().setMulti({ ...get().multi, enabled: true });
      }
    },
    dropSuperSlot: (slot) => {
      const prev = get().superSelection;
      let changed = false;
      const superSelection: SuperSelection = {};
      for (const [id, slots] of Object.entries(prev)) {
        const kept = slots.filter((x) => x !== slot);
        if (kept.length !== slots.length) changed = true;
        superSelection[id] = kept;
      }
      if (!changed) return;
      lsSet(LS.superSelection, JSON.stringify(superSelection));
      set({ superSelection });
    },
    setTeam: (team) => {
      lsSet(LS.team, team ? JSON.stringify(team) : null);
      set({ team });
    },

    selectSession: async (id) => {
      set({ activeId: id, selectedNodeId: null });
      clearRunMark(id); // 点开即已读，完成/停止/提问标记退场
      if (id.startsWith(PENDING_SESSION_PREFIX)) return;
      if (get().conn !== 'online') return;
      try {
        await loadSessionData(id);
      } catch (e) {
        showNotice(`这个对话没读出来：${errText(e)}`);
      }
    },

    newSession: async () => {
      if (get().conn !== 'online') {
        showNotice('本地服务未连接，新建对话需要先连上 sidecar。');
        return;
      }
      const active = get().sessions.find((x) => x.id === get().activeId);
      if (active?.loaded && active.messages.length === 0 && active.title === '新对话') {
        window.dispatchEvent(new Event('memchain:new-session'));
        showNotice('已经在一条空的新对话里，直接发消息就行。');
        return;
      }
      // 乐观新建：当帧切到空对话，接口后台换真 id（不卡屏）
      await optimisticCreate(null);
    },

    sendMessage: (raw, attachments = []) => {
      if (get().prefs.notifyDone) askNotifyPermission();
      const text = raw.trim();
      if (!text && attachments.length === 0) return Promise.resolve(false);
      const st = get();
      // 双击/连按去重：同对话在途直接拒；无 activeId 的
      // 新对话首发以 __new__ 占位，第二次同步调用同样拒
      // （原守卫只看 activeId，新对话双击会建两条会话）。
      if ((st.activeId && st.busyIds.includes(st.activeId))
        || (!st.activeId && st.busyIds.includes('__new__'))) {
        showNotice('这个对话上一条还在生成，等它回完再发；其他对话可正常发送。');
        return Promise.resolve(false);
      }
      // 自知直答（0.7.20 P0）：纯身份问不依赖模型/在线，
      // 无模型/离线/多智能体未选主模型都先答身份不报错误
      const pureIdentity = text.length <= 60 && !attachments.length
        && /你是谁|什么模型|哪个模型|什么内核|什么架构|谁制作|什么智能体|哪个智能体/.test(text)
        && !/顺便|帮我|分析|改|写|解/.test(text);
      const noModel = !(st.multi.enabled ? st.multi.slots[0] : st.modelId);
      if (pureIdentity && (st.conn !== 'online' || noModel)) {
        const ver = st.health?.coreVersion || st.health?.version || '未知（本地服务未连接）';
        const answer = `我是忆链 MemChain（记忆的忆、链接的链），由 BEST 制作，运行 BEST 内核 ${ver}。`
          + '架构：TAG+RAG+SLC 分层记忆、黑板多智能体、局域网协同、第三方模型导入不内置模型，Tauri+Rust+React。'
          + '当前还没配置/选中模型：到设置 → 模型添加提供商，再在输入框下方选一个模型。';
        if (st.activeId) {
          patchLocal(st.activeId, (s2) => ({ ...s2, messages: [...s2.messages,
            { role: 'user', text, created: Date.now() },
            { role: 'assistant', text: answer, meta: 'BEST 内核自知', created: Date.now() }] }));
        } else {
          showNotice(answer);
        }
        return Promise.resolve(true);
      }
      if (st.conn !== 'online') {
        if (text && attachments.length === 0) {
          if (!queueOutbox(st.activeId, text)) {
            showNotice('离线发件箱已满（20 条）或本机存不下，消息没排进去，输入已保留；连上后先把发件箱发完再发这条。');
            return Promise.resolve(false);
          }
          showNotice('本地服务未连接，消息已进离线发件箱，连上后自动发送');
          return Promise.resolve(true);
        }
        showNotice('本地服务未连接，带附件的消息先保留输入，连上后再发送。');
        return Promise.resolve(false);
      }
      const pickedSupers = st.activeId
        ? selectedSuperSlots(st.superSelection, st.activeId,
          acceptedSuperSlots(st.models, st.activeId)) : [];
      if (st.multi.enabled && !st.multi.slots[0] && !pickedSupers.length) {
        showNotice('多智能体已开启但主智能体还没选模型：左侧「多智能体协同」里先选（输入已保留）。');
        return Promise.resolve(false);
      }
      const abort = new AbortController();
      // 目标对话在调用当帧锁定：等乐观新建换真 id 期间用户
      // 切走，消息也绝不串进别的对话
      const targetId = st.activeId;
      let busyKey = targetId ?? '__new__';
      chatAborts.set(busyKey, abort);
      chatGenerations.set(abort, { key: busyKey, assistant: false });
      const throwIfStopped = () => {
        if (abort.signal.aborted) {
          const e = new Error('已停止生成'); e.name = 'AbortError'; throw e;
        }
      };
      set((s2) => ({ busy: true, busyIds: [...new Set([...s2.busyIds, busyKey])] }));
      // 受理确认与整轮生成解耦：用户消息落库即 true，落库前失败即 false
      let accept!: (ok: boolean) => void;
      const accepted = new Promise<boolean>((r) => { accept = r; });
      let stopNodePoll: (() => void) | null = null;
      void (async () => {
        try {
          // 1) 确保会话存在并已加载历史；乐观新建的临时会话
          // 先等它换真 id 再落库（失败已明说，这里直接收尾）
          let targetRealId = targetId;
          if (targetId?.startsWith(PENDING_SESSION_PREFIX)) {
            const real = await pendingSessions.get(targetId)?.promise;
            if (!real) { accept(false); return; }
            targetRealId = real.id;
          }
          let sess = targetRealId
            ? get().sessions.find((x) => x.id === targetRealId) ?? null
            : null;
          clearRunMark(sess?.id ?? null); // 发新一轮，旧标记退场
          if (!sess) {
            sess = await api.createSession();
            set((s2) => ({
              sessions: [sess as Session, ...s2.sessions], activeId: sess?.id,
            }));
          } else if (!sess.loaded) {
            await loadSessionData(sess.id);
            sess = get().sessions.find((s) => s.id === sess?.id) ?? sess;
          }
          throwIfStopped();
          const sid = sess.id;
          if (busyKey !== sid) { chatAborts.delete(busyKey); chatAborts.set(sid, abort); }
          busyKey = sid; generatingSids.set(sid, abort);
          const genRec = chatGenerations.get(abort);
          if (genRec) { genRec.key = sid; genRec.sid = sid; }
          set((s2) => ({ busyIds: [...new Set([...s2.busyIds.filter((x) => x !== '__new__' && x !== busyKey), sid])],
            generatingId: sid, generatingIds: [...generatingSids.keys()] }));
          // 生成期节点实时兜底（单路/多路同开，签名门控）
          stopNodePoll = startNodePoll(sid, abort.signal);
          const slot = (get().multi.enabled
            ? get().multi.slots[0] : '') || get().modelId;

          // 2) 优化在输入框内完成（停顿自动优化、可改可还原，Composer 负责）；
          //    发送只发输入框当前内容，不在发送时/发送后偷偷改（单文件 v53 口径）
          //    附件与 @引用在此展开拼进全文落库（展示层折叠），模型/记忆看全文
          const mentionBlocks = await expandMentions(text, sid).catch((e) => {
            throwIfStopped();
            showNotice(`引用展开失败，按原文发送：${errText(e)}`);
            return [] as MentionBlock[];
          });
          // 附件先存工作区 attachments/ 再拼消息：图片标记带
          // 路径刷新回读；任意文件（zip 等）路径给模型用工具
          // 解压/读；文本附件路径一并进标记。存不下不挡发送，
          // 标记如实写没存下（模型不会假装能读）。
          const ws = get().health?.workspace;
          if (ws) {
            for (const a of attachments) {
              const safe = a.name.replace(/[\\/:*?"<>|]/g, '_') || '附件';
              // 带附件 id：同名不同内容附件同毫秒落盘不互相覆盖，
              // 否则两个 savedPath 指向同一文件、模型读错包
              const rel = `attachments/${Date.now()}-${a.id}-${safe}`;
              try {
                if ((a.kind === 'image' || a.kind === 'file') && a.dataUrl) {
                  const saved = await api.writeFileBase64(
                    `${ws}/${rel}`, a.dataUrl);
                  // 旧 core 不认 dataBase64 会写出空文件回
                  // bytes=0；任意文件还须字节数与原文件一致，
                  // 不能把假/残路径写进标记让模型读坏包
                  if (!saved.bytes) {
                    throw new Error('核心版本太旧，不支持附件落盘');
                  }
                  if (a.kind === 'file' && saved.bytes !== a.size) {
                    throw new Error(
                      `落盘字节数对不上（${saved.bytes}/${a.size}）`);
                  }
                  a.savedPath = rel;
                } else if (a.kind === 'text' && a.content != null) {
                  await api.writeFile(`${ws}/${rel}`, a.content);
                  a.savedPath = rel;
                }
              } catch (e) {
                showNotice(a.kind === 'image'
                  ? `图片「${a.name}」没存进工作区（${errText(e)}），本轮照常发给模型，刷新后只剩文字标记`
                  : a.kind === 'file'
                    ? `文件「${a.name}」没存进工作区（${errText(e)}），模型本轮读不到它，检查权限档后重发`
                    : `附件「${a.name}」没存进工作区（${errText(e)}），内容已随消息发送`);
              }
            }
          } else if (attachments.some((a) => a.kind === 'file')) {
            showNotice('还没读到工作区路径，文件附件本轮没落盘，模型读不到它');
          }
          throwIfStopped();
          const sendText = composeStoredText(
            text || '（见附件）', attachments, mentionBlocks);
          const userMeta = '刚刚';

          // 3) 用户消息上屏 + 落库（extract 读 messages 表，必须先落）
          const userMsg = {
            role: 'user' as const, text: sendText,
            meta: userMeta, created: Date.now(),
          };
          patchLocal(sid, (s) => ({
            ...s, updated: Date.now(),
            title: s.title === '新对话'
              ? (text || attachments[0]?.name || '新对话').slice(0, 22) : s.title,
            messages: [...s.messages, userMsg],
          }));
          try {
            await api.postMessage(sid, 'user', sendText, userMeta);
          } catch (e) {
            // 没落库就撤下乐观消息，输入保留在 Composer，改了重发不重复
            patchLocal(sid, (s) => ({
              ...s, messages: s.messages.filter((m) => m !== userMsg),
            }));
            throw e;
          }
          throwIfStopped();
          accept(true);
          // 目标条自动设定：非常复杂的需求才派生（手动管过的不碰）
          maybeAutoGoal(sid, text);
          const titled = get().sessions.find((s) => s.id === sid);
          if (titled && titled.title !== '新对话') {
            api.patchSession(sid, { title: titled.title }).catch(() => {});
          }

          // 4) 回复：多智能体走 sidecar 编排；无模型诚实降级；
          //    有模型真流式，错误原因写进回复
          let reply: string;
          let replyMeta: string;
          // 超级智能体：只用勾选的队友路，且多智能体开关是总闸
          // ——关掉时界面明说「发送走单模型」，队友路不能还在
          // 后台参与（默认全勾时尤其会劫持普通单聊）。
          const pickedSupers = get().multi.enabled
            ? selectedSuperSlots(
              get().superSelection, sid,
              acceptedSuperSlots(get().models, sid))
            : [];
          // 带配置路号（主/副1/副2），替补链按路号对齐不串路
          const ownLanes = get().multi.enabled
            ? [get().modelId ?? get().multi.slots[0],
              get().multi.slots[1], get().multi.slots[2]]
              .map((slot, lane) => ({ slot, lane }))
              .filter((x): x is { slot: string; lane: number } => !!x.slot
                && !pickedSupers.includes(x.slot)
                && !x.slot.startsWith('team-super / '))
            : [];
          const ownSlots = ownLanes.map((x) => x.slot);
          const multiSlots = [...ownSlots, ...pickedSupers];
          if (multiSlots.length) {
            replyMeta = pickedSupers.length
              ? '超级智能体协同' : '多智能体协同';
            const multiStart = Date.now();
            const genRecM = chatGenerations.get(abort);
            if (genRecM) { genRecM.assistant = true; genRecM.meta = replyMeta; }
            const laneNames = multiSlots.map((slot) =>
              get().models.find((x) => x.id === slot)?.name ?? slot);
            // 会话解题上下文（0.7.4）：续聊「继续」不丢解题
            // 信号——按 session 附件/解题历史判定，随 multi
            // 请求带 solvingContext，mode 来源进 trace/诊断
            const solving = solvingContextOf(
              get().sessions.find((x) => x.id === sid)?.messages ?? [],
              { attachmentCount: attachments.length,
                hasBoard: !!get().boards[sid]
                  && (get().boards[sid].facts.length > 1
                    || get().boards[sid].intents.length > 0) });
            const requestedMode = get().multi.mode ?? 'auto';
            const coreVersion = get().health?.coreVersion
              ?? get().health?.codeVersion
              ?? get().health?.version ?? '未知';
            // holder 对象：闭包内赋值不被 TS 窄化成 never
            const multiMetaRef: { current: {
              requestedMode?: string; finalMode?: string;
              modeSource?: string; coreVersion?: string;
              usage?: { prompt: number; reply: number;
                total: number; estimated: boolean } } | null }
              = { current: null };
            patchLocal(sid, (s) => ({
              ...s, messages: [...s.messages,
                { role: 'assistant', text: '多智能体分工执行中…', meta: replyMeta, created: Date.now(),
                  trace: { startedAt: multiStart, events: [
                    { kind: 'info', at: multiStart, text: `多智能体启动：${laneNames.join('、')} 各路并行、主合并` },
                    { kind: 'mode', at: multiStart,
                      text: `mode来源：请求mode=${requestedMode}`
                        + ` 最终mode=${solving.active && requestedMode !== 'execute' ? 'execute' : requestedMode}`
                        + ` 来源=${solving.active && requestedMode !== 'execute' ? 'solvingContext' : 'request'}`
                        + ` solvingContext=${solving.active}`
                        + (solving.reasons.length
                          ? `（${solving.reasons.join('、')}）` : '')
                        + ` coreVersion=${coreVersion}` },
                  ] } }],
            }));
            // 降级路线（第9轮）：超级整轮失败 → 本机三路 → 单路
            // 逐级续跑（planDegrade 判定）；工具已执行/已停止/
            // 断连不重试防副作用重跑。已确认黑板事实随降级任务
            // 带过去，不丢进展。
            let toolRan = false;
            let boardFacts = '';
            const degradeNotes: string[] = [];
            type LaneEntry = { slot: string; lane: number | null };
            const attemptMulti = async (
              entries: LaneEntry[], taskText: string,
            ) => {
              const m = get().multi;
              const foChainsCfg = loadChains();
              const foStates = loadLaneStates();
              const foChains = entries.map((en) => en.lane !== null
                ? foChainsCfg.multi[en.lane].filter((x) => x !== en.slot
                  && get().models.some((mm) => mm.id === x))
                : []);
              const r = await api.runMulti({
                slots: entries.map((en) => en.slot),
                chains: foChains,
                failover: {
                  states: entries.map((en) =>
                    en.lane !== null ? foStates.multi[en.lane] : null),
                  health: loadHealth() as Record<string, unknown>,
                },
                task: taskText, durationMin: m.durationMin,
                mode: m.mode ?? 'auto', effort: get().effort,
                solvingContext: solving.active,
                solvingContextReasons: solving.reasons,
                hints: (m.hint ?? '').split('\n').map((x) => x.trim()).filter(Boolean),
                tokenBudget: (m.tokenBudgetWan ?? 150) * 10000,
                signal: abort.signal, domains: get().domains, role: get().role ?? undefined, sessionId: sid,
                // 进度事件 200ms 批处理合并一帧，终局事件立即刷，
                // 防每事件全量 patchLocal 主线程抖动
                onEvent: (() => {
                  let queue: { kind: string; at: number; text: string;
                    agent?: string;
                    narration?: import('../lib/narration').NarrationSnapshot }[] = [];
                  let timer: ReturnType<typeof setTimeout> | null = null;
                  const flush = () => {
                    timer = null;
                    if (!queue.length || abort.signal.aborted) { queue = []; return; }
                    const batch = queue; queue = [];
                    // 前端 trace 层去重：同文剪枝/汇总模板
                    // 合并计数（×N），不连发刷屏/进诊断
                    patchLocal(sid, (s) => ({ ...s, messages: s.messages.map((msg, i) =>
                      i === s.messages.length - 1 && msg.trace
                        ? { ...msg, trace: { ...msg.trace, events: mergeTraceEvents(msg.trace.events, batch).slice(-200) } } : msg) }));
                    const liveMsg = get().sessions.find((x) => x.id === sid)
                      ?.messages.at(-1);
                    if (liveMsg?.trace) snapshotLiveTrace(sid, liveMsg.trace);
                  };
                  return (text: string, kind?: string, agent?: string,
                    narration?: import('../lib/narration').NarrationSnapshot) => {
                    if (kind?.startsWith('tool') || text.includes('调用工具'))
                      toolRan = true;
                    if (abort.signal.aborted) return;
                    queue.push({ kind: kind ?? 'info', at: Date.now(), text,
                      ...(agent ? { agent } : {}),
                      ...(narration ? { narration } : {}) });
                    if (kind === 'profile' || kind === 'multi-done') {
                      if (timer) clearTimeout(timer);
                      flush();
                    } else if (!timer) timer = setTimeout(flush, 200);
                  };
                })(),
                // 黑板快照实时进控制台节点（不进 trace）；已确认
                // 事实留存，降级续跑时随任务带过去不丢进展
                onDowngradeProposal: (p) => {
                  if (abort.signal.aborted) return;
                  get().setDowngradeProposal(p);
                  // 超时未选：关弹窗，sidecar 同步默认继续
                  setTimeout(() => {
                    if (get().downgradeProposal?.id === p.id)
                      get().setDowngradeProposal(null);
                  }, p.waitMs);
                },
                onBoard: (b) => {
                  if (b.facts.length > 1) {
                    boardFacts = b.facts.slice(1).slice(-20)
                      .map((f) => `F${f.id} ${f.text}`).join('\n');
                  }
                  if (!abort.signal.aborted) applyBoard(sid, String(multiStart), b);
                },
              });
              multiMetaRef.current = { requestedMode: r.requestedMode,
                finalMode: r.finalMode, modeSource: r.modeSource,
                coreVersion: r.coreVersion, usage: r.usage };
              if (r.failover) {
                const states = loadLaneStates();
                r.failover.states.forEach((st, i) => {
                  const lane = entries[i]?.lane;
                  if (lane !== null && lane !== undefined && st)
                    states.multi[lane] = st as never;
                });
                saveLaneStates(states);
                if (r.failover.health) saveHealth(r.failover.health as never);
                const subs = r.failover.actual
                  .map((actual, i) => actual && actual !== entries[i]?.slot
                    ? `路${i + 1} 替补中${isDegraded(entries[i].slot, actual) ? '·降级' : ''}（${actual}）`
                    : null)
                  .filter(Boolean);
                if (subs.length) showNotice(subs.join('；'));
              }
              return r;
            };
            try {
              let entries: LaneEntry[] = [
                ...ownLanes,
                ...pickedSupers.map((slot) => ({ slot, lane: null })),
              ];
              let stages: ReturnType<typeof planDegrade> | null = null;
              let r: Awaited<ReturnType<typeof attemptMulti>> | null = null;
              for (;;) {
                try {
                  r = await attemptMulti(entries, degradeNotes.length
                    && boardFacts
                    ? `${sendText}\n\n【降级续跑：上一轮已确认事实，不要重做已完成部分】\n${boardFacts}`
                    : sendText);
                  break;
                } catch (e) {
                  if (abort.signal.aborted) throw e;
                  if (stages === null) {
                    stages = planDegrade({
                      ownSlots, superSlots: pickedSupers,
                      toolRan, aborted: abort.signal.aborted,
                      connOnline: get().conn === 'online',
                      errorText: errText(e),
                      errorReason: (e as api.ApiError)?.reason,
                    });
                  }
                  const next = toolRan ? undefined : stages.shift();
                  if (!next) throw e;
                  degradeNotes.push(
                    `${next.label}（上一阶段失败：${errText(e).slice(0, 120)}）`);
                  showNotice(degradeNotes[degradeNotes.length - 1]);
                  entries = next.kind === 'own'
                    ? [...ownLanes]
                    : ownLanes.length
                      ? [ownLanes[0]]
                      : [{ slot: next.slots[0], lane: null }];
                }
              }
              reply = [
                ...(degradeNotes.length
                  ? [`【降级续跑】\n${degradeNotes.join('\n')}`] : []),
                ...r.steps.map((x) => `【${x.agent} · ${x.phase}】\n${x.text}`),
                `【主智能体结论】\n${r.final}`,
              ].join('\n\n');
              if (!r.final.trim()) reply = '（多智能体没有返回结论，检查各智能体模型配置后重试）';
            } catch (e) {
              if (abort.signal.aborted) {
                reply = '已停止生成。';
              } else {
                reply = `调用失败：${errText(e)}\n消息已保存在本机对话中，修好配置后重新发送即可。`
                  + (toolRan
                    ? '\n（本轮工具已执行，为防副作用重跑未自动降级重试）' : '');
                showNotice('多智能体调用失败，原因已写在回复里');
              }
            }
            if (!abort.signal.aborted) {
              const laneSnap = laneRateSnapshot();
              const multiMeta = multiMetaRef.current;
              // token 计量对齐：multi usage 与 lane 累计
              // （含 aggTokens）取大写回消息，诊断以此为准
              const laneTotal = Math.max(laneSnap.totalTokens,
                laneSnap.aggTokens, multiMeta?.usage?.reply ?? 0);
              const finalModeText = `mode来源：请求mode=${multiMeta?.requestedMode ?? requestedMode}`
                + ` 最终mode=${multiMeta?.finalMode ?? requestedMode}`
                + ` 来源=${multiMeta?.modeSource ?? 'request'}`
                + ` solvingContext=${solving.active}`
                + (solving.reasons.length
                  ? `（${solving.reasons.join('、')}）` : '')
                + ` coreVersion=${multiMeta?.coreVersion ?? coreVersion}`;
              patchLocal(sid, (s) => ({
                ...s,
                messages: s.messages.map((msg, i) =>
                  i === s.messages.length - 1 ? { ...msg, text: reply,
                    ...(laneTotal > 0 ? { usage: {
                      prompt: multiMeta?.usage?.prompt ?? 0,
                      reply: laneTotal,
                      total: Math.max(multiMeta?.usage?.total ?? 0,
                        (multiMeta?.usage?.prompt ?? 0) + laneTotal),
                      estimated: multiMeta?.usage
                        ? multiMeta.usage.estimated
                        : laneSnap.estimated,
                    } } : {}),
                    trace: msg.trace ? { ...msg.trace,
                      endedAt: Date.now(),
                      events: mergeTraceEvents(msg.trace.events,
                        [{ kind: 'mode', at: Date.now(),
                          text: finalModeText }]) } : msg.trace } : msg),
              }));
            }
          } else if (!slot) {
            reply = '消息已保存在本机对话中。还没接入模型：到设置 → 模型添加提供商，'
              + '再在输入框下方选一个模型，就能真回复；记忆提炼照常进行。';
            replyMeta = '未接入模型';
            const genRecN = chatGenerations.get(abort);
            if (genRecN) { genRecN.assistant = true; genRecN.meta = replyMeta; }
            patchLocal(sid, (s) => ({
              ...s, messages: [...s.messages,
                { role: 'assistant', text: reply, meta: replyMeta, created: Date.now() }],
            }));
          } else {
            replyMeta = slot;
            // 0.4.95 图片轮路由：当前模型非视觉时自动切已配置
            // 视觉模型（modlens 思路）；没有视觉模型明示配置入口，
            // 图片不硬塞文本模型（会被忽略/报错，假装分析）
            const imgAtts = attachments.filter((a) => a.kind === 'image' && a.dataUrl);
            let visionSlot: string | null = null;
            if (imgAtts.length) {
              const cur = get().models.find((m) => m.id === slot);
              if (cur && slot && api.isVisionModel(cur.model ?? cur.id)) visionSlot = slot;
              else {
                const vm = get().models.find((m) => api.isVisionModel(m.model ?? m.id));
                if (vm) {
                  visionSlot = vm.id;
                  showNotice(`当前模型不支持图片，已自动用视觉模型 ${vm.id} 分析本轮图片`);
                } else {
                  showNotice('当前无视觉模型，本地识图引擎（RapidOCR）尚未就绪：本轮只有图像画像，未真识图，不能据此描述图片内容。Florence-2-large 为可选下载、未默认装；配置一个视觉模型即可真分析图片。');
                }
              }
            }
            const traceStart = Date.now();
            const genRecC = chatGenerations.get(abort);
            // 速率表是全局单例：单聊开始先清上一轮多智能体的
            // 残留行，不让旧各路速率串进这条单聊的流程面板
            laneRateReset();
            if (genRecC) { genRecC.assistant = true; genRecC.meta = slot; }
            patchLocal(sid, (s) => ({
              ...s, messages: [...s.messages,
                { role: 'assistant', text: '', meta: slot, created: Date.now(),
                  trace: { startedAt: traceStart, events: [
                    { kind: 'info', at: traceStart,
                      text: imgAtts.length
                        ? (visionSlot ? `图片 ${imgAtts.length} 张 → 视觉模型 ${visionSlot}` : `图片 ${imgAtts.length} 张 · 无视觉模型，未真分析`)
                        : '开始思索' }] } }],
            }));
            const history: api.ChatTurn[] =
              applyOverlays(
                get().sessions.find((s) => s.id === sid)?.messages ?? [], sid)
                .slice(0, -1)
                .filter((m) => m.text.trim() && m.meta !== '未接入模型'
                  && !m.text.startsWith('调用失败：'))
                .slice(-20)
                .map((m) => ({ role: m.role, content: m.text }));
            // 图片附件：单独一条多模态消息放在正文之前——sidecar 记忆检索
            // 取最后一条用户消息的文本，正文保持纯文本才不丢记忆召回
            const images = visionSlot
              ? attachments.filter((a) => a.kind === 'image' && a.dataUrl) : [];
            if (!visionSlot && imgAtts.length && history.length) {
              // 本地画像层：结构化证据喂文本模型（图片不出本机）；
              // 本地识图引擎 runner/权重未落地，实际只有画像，
              // 失败/旧 sidecar 明示未真识图，不假装分析
              const renders: string[] = [];
              for (const a of imgAtts.slice(0, 4)) {
                try {
                  const r = await api.analyzeVisionLocal(a.dataUrl as string);
                  renders.push(r.render);
                } catch {
                  renders.push('【识图证据】本地识图层不可用（旧版本或服务未就绪），未真识图，不得描述图片内容。');
                }
              }
              history[history.length - 1] = { ...history[history.length - 1],
                content: `${history[history.length - 1].content}\n${renders.join('\n')}` };
            }
            if (images.length && history.length) {
              history.splice(history.length - 1, 0, {
                role: 'user',
                content: images.map((a) => ({
                  type: 'image_url' as const,
                  image_url: { url: a.dataUrl as string },
                })),
              });
            }
            let lastFlush = 0;
            // token 用量实时（0.4.60）：流式中按已收文字估算实时涨，
            // 模型 usage 真值末帧到达即换真值定格；无真值全程标注估算
            const promptEst = estimateTokens(sendText);
            let realUsage = null as api.ChatUsage | null;
            // 单路 trace 快照与多路同口径（节流，见 snapshotLiveTrace）
            const snapTrace = () => {
              const m = get().sessions.find((x) => x.id === sid)
                ?.messages.at(-1);
              if (m?.trace) snapshotLiveTrace(sid, m.trace);
            };
            const pushTrace = (kind: string, text: string,
              narration?: import('../lib/narration').NarrationSnapshot) => {
              if (abort.signal.aborted) return;
              if (kind === 'reasoning') reportTokens(estimateTokens(text));
              patchLocal(sid, (s) => ({
              ...s, messages: s.messages.map((m, i) => {
                const tr = m.trace;
                if (i !== s.messages.length - 1 || !tr) return m;
                // reasoning 碎片合并进上一条，避免刷屏
                const events = kind === 'reasoning'
                  && tr.events[tr.events.length - 1]?.kind === 'reasoning'
                  ? tr.events.map((e, j) => j === tr.events.length - 1
                    ? { ...e, text: (e.text + text).slice(-600) } : e)
                  : [...tr.events.slice(-79),
                    { kind, text: text.slice(0, 400), at: Date.now(),
                      ...(narration ? { narration } : {}) }];
                return { ...m, trace: { ...tr, events } };
              }),
            })); snapTrace(); };
            let prevReplyEst = 0;
            const flush = (full: string) => {
              if (abort.signal.aborted) return;
              // 0.5.4 实时 tok/s：回复估算增量报聚合计数
              const est = estimateTokens(full);
              if (est > prevReplyEst) reportTokens(est - prevReplyEst);
              prevReplyEst = Math.max(prevReplyEst, est);
              patchLocal(sid, (s) => ({
              ...s,
              messages: s.messages.map((m, i) =>
                i === s.messages.length - 1 ? {
                  ...m, text: full,
                  usage: realUsage
                    ? { ...realUsage, estimated: false }
                    : {
                      prompt: promptEst,
                      reply: estimateTokens(full),
                      total: promptEst + estimateTokens(full),
                      estimated: true,
                    },
                } : m),
            })); };
            // 作用域开关真消费：当前会话生效名单随 chat 发后端
            // （core 校验+注入）；旧 core 不消费时明说降级不假装
            const scope = effectiveScope(get().sessions, get().scopes, sid);
            if ((scope.mcp.length || scope.skills.length)
              && get().health?.chatScope !== true) {
              showNotice('当前核心版本太旧，本会话 MCP/Skill 作用域这次未生效（消息照常发送）；安装最新版忆链后开关才真正生效。');
            }
            // 模型替补：主选掉线同轮切替补继续（已出字不切换防
            // 拼接），后续轮粘性走替补，主选冷却期满试探、连续
            // 成功 2 次才换回（滞回防抖）。状态/健康账持久化本机。
            const primarySlot = visionSlot ?? slot;
            const configured = new Set(get().models.map((m) => m.id));
            // 图片轮替补链只留视觉模型：替补到文本模型会把图片
            // 硬塞过去被忽略/报错，还假装分析（识图层护栏）
            const visionIds = new Set(get().models
              .filter((m) => api.isVisionModel(m.model ?? m.id))
              .map((m) => m.id));
            const chain = imgAtts.length && visionSlot
              ? [...new Set([primarySlot,
                  ...[...visionIds].filter((x) => x !== primarySlot),
                  ...loadChains().chat.filter((x) =>
                    x !== primarySlot && configured.has(x) && visionIds.has(x))])]
              : [primarySlot, ...loadChains().chat
                  .filter((x) => x !== primarySlot && configured.has(x))];
            const laneStates = loadLaneStates();
            const chatState = sanitizeLaneState(laneStates.chat, chain);
            const health = loadHealth();
            let lastErr: unknown = null;
            reply = '';
            try {
              const r = await runWithFailover({
                chain, state: chatState, health,
                call: (curSlot) => api.chatStream({
                  slot: curSlot, sessionId: sid, messages: history, scope,
                  effort: get().effort, signal: abort.signal,
                  domains: get().domains, role: get().role ?? undefined,
                  onDelta: (_d, full) => {
                    if (abort.signal.aborted) return;
                    const now = Date.now();
                    if (now - lastFlush > 60) { lastFlush = now; flush(full); }
                  },
                  onUsage: (u) => { realUsage = u; },
                  onEvent: (e) => pushTrace(e.kind, e.text, e.narration),
                }),
                onEvent: (ev) => {
                  pushTrace(ev.kind, ev.text);
                  flush(`（${ev.text}）`);
                  showNotice(ev.text);
                },
                onAttempt: (curSlot, ok, ms) => {
                  if (ok) return; // 成功用量拿到正文后统一记
                  recordUsage({
                    at: Date.now(), slot: curSlot, sessionId: sid,
                    promptTokens: estimateTokens(sendText),
                    replyTokens: 0, ms, ok: false,
                  });
                },
              });
              reply = r.text;
              recordUsage({
                at: Date.now(), slot: r.slot, sessionId: sid,
                promptTokens: (realUsage as api.ChatUsage | null)?.prompt
                  ?? promptEst,
                replyTokens: (realUsage as api.ChatUsage | null)?.reply
                  ?? estimateTokens(reply),
                ms: Date.now() - traceStart, ok: true,
              });
              if (r.slot !== slot) {
                replyMeta = r.slot;
                showNotice(r.degraded
                  ? `替补中·降级：本轮由 ${r.slot} 回复（能力弱于主模型）`
                  : `替补中：本轮由 ${r.slot} 回复`);
              }
            } catch (e) {
              lastErr = e;
            } finally {
              laneStates.chat = chatState;
              saveLaneStates(laneStates);
              saveHealth(health);
            }
            if (lastErr) {
              const e = lastErr;
              // 断流/流中途报错：已收到的部分回复保留展示，
              // 错误原因附在部分回复下方，不整段覆盖成失败文案
              const partial = e instanceof api.ApiError ? e.partial : undefined;
              if (e instanceof api.ApiError && e.reason === 'aborted') {
                reply = partial?.trim()
                  ? `${partial.replace(/\s+$/, '')}\n\n（已停止生成）`
                  : '（已停止生成）';
              } else if (partial?.trim()) {
                reply = `${partial.replace(/\s+$/, '')}\n\n（回复中断：${errText(e)}）`;
                showNotice('回复中途中断，已收到的部分已保留，原因附在回复下方');
              } else {
                reply = `调用失败：${errText(e)}\n消息已保存在本机对话中，修好配置后重新发送即可。`;
                showNotice('调用失败，原因已写在回复里');
              }
            } else if (!reply.trim()) {
              reply = '（模型没有返回内容，检查模型配置后重试）';
            }
            flush(reply);
            if (!abort.signal.aborted) patchLocal(sid, (s) => ({ ...s, messages: s.messages.map((m, i) =>
              i === s.messages.length - 1 && m.trace
                ? { ...m, trace: { ...m.trace, endedAt: Date.now() } } : m) }));
          }
          if (abort.signal.aborted) return;
          // 进入尾段与上面的中止检查同 tick：此后停止只清
          // UI，交付/落库由尾段完成且只落一次，不与停止的
          // 部分回复落库重复，旧轮也不再 patch 新轮消息。
          const genRecT = chatGenerations.get(abort);
          if (genRecT) genRecT.tail = true;
          // 文件真交付：deliver 块（或「不能发附件」救援）真写进
          // 本对话工作路径，消息换成文档卡标记再落库（刷新还在）；
          // 写失败在回复里明示原因并保留内容，不出假卡。
          if (reply.trim() && !reply.startsWith('调用失败')) {
            try {
              const dir = get().sessions.find((x) => x.id === sid)?.workPath
                || get().health?.workspace || '';
              // 交付收敛：默认只交付最终产物一个；用户原话
              // 明确要多个/一套时才多交付（final 标记同理）。
              const lastUser = [...(get().sessions
                .find((x) => x.id === sid)?.messages ?? [])]
                .reverse().find((m) => m.role === 'user')?.text ?? '';
              const delivered = await processDeliveries(reply, dir, {
                writeText: (path, content) => api.writeFile(path, content),
                writeBase64: (path, b64) => api.writeFileBase64(path, b64),
              }, { allowMultiple: wantsMultipleDeliveries(lastUser) });
              if (delivered.text !== reply) {
                reply = delivered.text;
                if (!abort.signal.aborted) patchLocal(sid, (s) => ({
                  ...s,
                  messages: s.messages.map((msg, i) =>
                    i === s.messages.length - 1 ? { ...msg, text: reply } : msg),
                }));
              }
              if (delivered.files.length && !abort.signal.aborted) {
                showNotice(`已交付 ${delivered.files.map((f) => f.name).join('、')}`);
              }
            } catch (e) {
              if (!abort.signal.aborted) {
                showNotice(`文件交付处理失败：${errText(e)}`);
              }
            }
          }
          if (!abort.signal.aborted) {
            const mark = endMarkOf({ stopped: false, reply });
            markRunEnd(sid, mark);
            if (mark === 'done' && get().prefs.notifyDone) {
              notifyDone('忆链已完成', reply.replace(/\s+/g, ' ').slice(0, 100));
              showNotice('已完成 ✓');
            }
          }
          // trace 随回复 meta 落库（刷新不丢）；落库后清生成中快照
          const finalTrace = get().sessions.find((x) => x.id === sid)
            ?.messages.at(-1)?.trace;
          await api.postMessage(sid, 'assistant', reply,
            api.encodeTraceMeta(replyMeta, finalTrace))
            .catch((e) => showNotice(`回复没能落库：${errText(e)}`));
          clearLiveTrace(sid);

          // 5) 记忆沉淀：提炼落库后刷新右栏节点与 SLC 条
          // 设置→连接器「自动沉淀记忆点」关闭时不自动提炼（手动压缩仍可用）
          try {
            if (abort.signal.aborted) return;
            const wrote = get().prefs.memoryWrite;
            if (wrote) await api.extractMemory(sid);
            const real = await api.listNodes(sid);
            // 校准去重：真提炼完成临时黑板节点退场、真节点为
            // 准；没开自动沉淀则保留黑板节点作本轮记录不消失
            const nodes = mergeRealNodes(sid, real, wrote);
            patchLocal(sid, (s) => ({ ...s, nodes }));
            refreshSlc();
          api.listShareState()
            .then(({ groups, descendantSummaryOff }) =>
              set({ shareGroups: groups, descendantSummaryOff }))
            .catch(() => { /* 共享组读不到不挡主链路 */ });
          } catch (e) {
            showNotice(`记忆提炼失败：${errText(e)}`);
          }
        } catch (e) {
          accept(false);
          if (!abort.signal.aborted) showNotice(`发送失败，输入已保留：${errText(e)}`);
        } finally {
          stopNodePoll?.();
          chatGenerations.delete(abort);
          const ownsBusy = chatAborts.get(busyKey) === abort;
          if (ownsBusy) chatAborts.delete(busyKey);
          if (generatingSids.get(busyKey) === abort) generatingSids.delete(busyKey);
          // 停止后用户已发新一轮：旧轮 finally 不得清新轮 busy
          if (ownsBusy || !chatAborts.has(busyKey)) {
            set((s2) => { const busyIds = s2.busyIds.filter((x) => x !== busyKey);
              return { busy: busyIds.length > 0, busyIds,
                generatingId: [...generatingSids.keys()][0] ?? null,
                generatingIds: [...generatingSids.keys()] }; });
          }
        }
      })();
      return accepted;
    },

    stopGeneration: () => {
      const id = get().activeId;
      const ctl = (id ? chatAborts.get(id) : undefined) ?? chatAborts.get('__new__');
      if (!ctl) {
        // 无在途控制器但 busy 残留：直接清，UI 不许卡死
        if (id && get().busyIds.includes(id)) {
          generatingSids.delete(id);
          set((s2) => { const busyIds = s2.busyIds.filter((x) => x !== id);
            return { busy: busyIds.length > 0, busyIds,
              generatingId: [...generatingSids.keys()][0] ?? null,
              generatingIds: [...generatingSids.keys()] }; });
          markRunEnd(id, 'stopped');
          showNotice('已停止生成');
        }
        return;
      }
      const rec = chatGenerations.get(ctl);
      const sid = rec?.sid ?? id ?? undefined;
      // 1) 先同步收尾可见消息 + 立即恢复 UI，不等网络/落库/提炼
      let stoppedText = '';
      let stoppedMeta = rec?.meta ?? '已停止生成';
      if (sid && rec?.assistant && !rec.tail) {
        patchLocal(sid, (s) => {
          const idx = s.messages.map((m) => m.role).lastIndexOf('assistant');
          if (idx < 0) return s;
          const msg = s.messages[idx];
          stoppedMeta = msg.meta || stoppedMeta;
          const base = msg.text === '多智能体分工执行中…' ? '' : msg.text.replace(/\s+$/, '');
          stoppedText = base.includes('（已停止生成）') ? base
            : base ? `${base}\n\n（已停止生成）` : '（已停止生成）';
          const messages = [...s.messages];
          messages[idx] = { ...msg, text: stoppedText,
            trace: msg.trace ? { ...msg.trace, endedAt: Date.now(),
              events: [...msg.trace.events.slice(-199),
                { kind: 'info', at: Date.now(), text: '用户已停止生成' }] } : msg.trace };
          return { ...s, messages };
        });
      }
      for (const [k, v] of [...chatAborts]) if (v === ctl) chatAborts.delete(k);
      if (sid && generatingSids.get(sid) === ctl) generatingSids.delete(sid);
      set((s2) => {
        const busyIds = s2.busyIds.filter((x) => x !== sid && x !== rec?.key && x !== '__new__');
        return { busy: busyIds.length > 0, busyIds,
          generatingId: [...generatingSids.keys()][0] ?? null,
          generatingIds: [...generatingSids.keys()] };
      });
      // 2) 再中止流：fetch 断开 → sidecar 杀 core 进程树（工具一并停）
      ctl.abort();
      if (sid) markRunEnd(sid, 'stopped');
      showNotice('已停止生成，已收到的部分已保留');
      // 3) 部分回复后台落库，不阻塞 UI；失败明示
      if (sid && stoppedText) {
        const stoppedTrace = get().sessions.find((x) => x.id === sid)
          ?.messages.at(-1)?.trace;
        void api.postMessage(sid, 'assistant', stoppedText,
          api.encodeTraceMeta(stoppedMeta, stoppedTrace))
          .catch((e) => showNotice(`已停止，但部分回复没能落库：${errText(e)}`));
        clearLiveTrace(sid);
      }
    },

    semanticEdit: async (instruction, slot) => {
      if (inflight.has('semanticEdit')) {
        showNotice('上一条语义修改还在处理，等它完成再改');
        return false;
      }
      const st = get();
      const sid = st.activeId;
      if (!sid || st.conn !== 'online') {
        showNotice('先选中一个对话并连上本地服务，再修改记忆。');
        return false;
      }
      inflight.add('semanticEdit');
      try {
        const r = await api.semanticEdit({
          instruction, nodeId: st.selectedNodeId, sessionId: sid,
          slot: slot ?? null,
        });
        const nodes = await api.listNodes(sid).catch(() => null);
        patchLocal(sid, (s) => ({
          ...s,
          nodes: nodes ?? s.nodes.map((n) => (n.id === r.node.id ? r.node : n)),
        }));
        showNotice(r.note || '记忆已修改');
        return true;
      } catch (e) {
        showNotice(errText(e));
        return false;
      } finally { inflight.delete('semanticEdit'); }
    },

    rollbackLast: async () => {
      const st = get();
      if (st.activeId && st.busyIds.includes(st.activeId)) { showNotice('这个对话正在生成，等它回完再回退。'); return null; }
      const sess = st.sessions.find((s) => s.id === st.activeId);
      if (!sess || st.conn !== 'online') {
        showNotice('没有可回退的对话（先选中对话并连上本地服务）。');
        return null;
      }
      if (!sess.loaded) await loadSessionData(sess.id).catch(() => {});
      const cur = get().sessions.find((s) => s.id === sess.id);
      const msgs = cur?.messages ?? [];
      let idx = -1;
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === 'user') { idx = i; break; }
      }
      if (idx < 0) { showNotice('没有可回退的发送'); return null; }
      // 原文 = 正文部分（附件/引用块不回填，附件需重新选择）
      const original = msgs[idx].text.split(/\n\n(?=【(?:附件|引用|图片附件)：)/)[0];
      try {
        await api.truncateMessages(sess.id, idx);
      } catch (e) {
        showNotice(`回退失败，消息未删：${errText(e)}`);
        return null;
      }
      patchLocal(sess.id, (s) => ({ ...s, messages: s.messages.slice(0, idx) }));
      showNotice('已回退上一轮，原文已放回输入框');
      return original === '（见附件）' ? '' : original;
    },

    createNode: async (args) => {
      const st = get();
      const sid = st.activeId;
      if (!sid || st.conn !== 'online') {
        showNotice('先选中一个对话并连上本地服务，再添加节点。');
        return false;
      }
      try {
        const node = await api.createNode({ sessionId: sid, ...args });
        patchLocal(sid, (s) => ({ ...s, nodes: [...s.nodes, node] }));
        set({ selectedNodeId: node.id });
        showNotice(`节点「${node.title}」已添加`);
        return true;
      } catch (e) {
        showNotice(`添加节点失败：${errText(e)}`);
        return false;
      }
    },

    updateNode: async (id, patch) => {
      const sid = get().activeId;
      try {
        const node = await api.patchNode(id, patch);
        if (sid) {
          patchLocal(sid, (s) => ({
            ...s, nodes: s.nodes.map((n) => (n.id === id ? { ...n, ...node } : n)),
          }));
        }
        showNotice('节点已保存');
        return true;
      } catch (e) {
        showNotice(`节点没保存：${errText(e)}`);
        return false;
      }
    },

    deleteNode: async (id) => {
      const sid = get().activeId;
      try {
        await api.deleteNode(id);
      } catch (e) {
        showNotice(`删除节点失败：${errText(e)}`);
        return false;
      }
      if (sid) {
        patchLocal(sid, (s) => ({
          ...s,
          nodes: s.nodes.filter((n) => n.id !== id)
            .map((n) => (n.parent === id ? { ...n, parent: null } : n)),
        }));
      }
      if (get().selectedNodeId === id) set({ selectedNodeId: null });
      showNotice('节点已删除（子节点已断开父链）');
      return true;
    },

    setGoal: async (goal) => {
      const sid = get().activeId;
      if (!sid) { showNotice('先新建或选中一个对话，再设定目标。'); return; }
      const prev = get().sessions.find((x) => x.id === sid)?.goal ?? '';
      patchLocal(sid, (s) => ({ ...s, goal }));
      try {
        await api.patchSession(sid, { goal });
        // 手动设定/清除都算用户接管，自动目标不再覆盖/填回
        markGoalManual(sid);
        showNotice(goal ? '目标已设定' : '目标已清除');
      } catch (e) {
        patchLocal(sid, (s) => ({ ...s, goal: prev }));
        showNotice(`目标没保存，已恢复原目标：${errText(e)}`);
      }
    },

    renameSession: async (id, title) => {
      const t = title.trim();
      if (!t) { showNotice('对话标题不能为空'); return; }
      patchLocal(id, (s) => ({ ...s, title: t }));
      try { await api.patchSession(id, { title: t }); }
      catch (e) { showNotice(`重命名没保存：${errText(e)}`); void get().refreshSessions(); }
    },

    togglePin: async (id) => {
      const cur = get().sessions.find((s) => s.id === id);
      if (!cur) return;
      const pinned = !cur.pinned;
      patchLocal(id, (s) => ({ ...s, pinned }));
      try {
        await api.patchSession(id, { pinned });
        await get().refreshSessions();
      } catch (e) {
        patchLocal(id, (s) => ({ ...s, pinned: cur.pinned }));
        showNotice(`置顶没保存：${errText(e)}`);
      }
    },

    toggleArchive: async (id) => {
      const cur = get().sessions.find((s) => s.id === id);
      if (!cur) return;
      const archived = !cur.archived;
      patchLocal(id, (s) => ({ ...s, archived }));
      try {
        await api.patchSession(id, { archived });
        showNotice(archived ? '已归档，对话仍在左栏列表里' : '已取消归档');
        if (archived && get().activeId === id) {
          const next = get().sessions.find((s) => !s.archived && s.id !== id);
          if (next) await get().selectSession(next.id);
          else set({ activeId: null });
        }
      } catch (e) {
        patchLocal(id, (s) => ({ ...s, archived: cur.archived }));
        showNotice(`归档没保存：${errText(e)}`);
      }
    },

    removeSession: async (id) => {
      const pending = pendingSessions.get(id);
      if (pending) {
        // 还没建好的乐观对话：取消并撤下，真会话建好后
        // optimisticCreate 会静默删掉，不留幽灵
        pending.cancelled = true;
        const rest = get().sessions.filter((x) => x.id !== id);
        set({ sessions: rest,
          activeId: get().activeId === id ? (rest[0]?.id ?? null)
            : get().activeId });
        showNotice('对话已删除');
        return true;
      }
      if (generatingSids.has(id)) {
        showNotice('这个对话正在生成，先点停止再删除');
        return false;
      }
      try {
        await api.deleteSession(id);
      } catch (e) {
        showNotice(`删除失败：${errText(e)}`);
        return false;
      }
      const rest = get().sessions.filter((s) => s.id !== id)
        .map((s) => (s.parent === id ? { ...s, parent: null } : s));
      clearRunMark(id);
      set({ sessions: rest });
      // 同步清理本机残留：作用域/折叠记录不留已删会话
      if (get().scopes[id]) {
        const scopes = { ...get().scopes };
        delete scopes[id];
        lsSet(LS.scopes, JSON.stringify(scopes));
        set({ scopes });
      }
      try {
        const collapsed = lsJson<string[]>(LS.collapsed) ?? [];
        if (collapsed.includes(id)) {
          lsSet(LS.collapsed, JSON.stringify(collapsed.filter((x) => x !== id)));
          window.dispatchEvent(new Event('memchain:collapsed-changed'));
        }
      } catch { /* 清理失败不挡删除 */ }
      showNotice('对话已删除');
      if (get().activeId === id) {
        const next = rest.find((s) => !s.archived) ?? rest[0] ?? null;
        if (next) await get().selectSession(next.id);
        else set({ activeId: null, selectedNodeId: null });
      }
      return true;
    },

    newChildSession: async (parentId) => {
      if (get().conn !== 'online') {
        showNotice('本地服务未连接，新建子对话需要先连上 sidecar。');
        return;
      }
      if (parentId.startsWith(PENDING_SESSION_PREFIX)) {
        const real = await pendingSessions.get(parentId)?.promise;
        if (!real) return;
        parentId = real.id;
      }
      // 新建子对话自动展开父级（折叠状态清掉父链）
      try {
        const collapsed = lsJson<string[]>(LS.collapsed) ?? [];
        const byId = new Map(get().sessions.map((x) => [x.id, x]));
        let cur: string | null = parentId;
        const drop = new Set<string>();
        while (cur) { drop.add(cur); cur = byId.get(cur)?.parent ?? null; }
        lsSet(LS.collapsed, JSON.stringify(collapsed.filter((id) => !drop.has(id))));
        window.dispatchEvent(new Event('memchain:collapsed-changed'));
      } catch { /* 折叠状态存不了不挡主链路 */ }
      // 乐观新建当帧切过去；子对话继承父级显式作用域先挂
      // 临时 id，换真 id 时 optimisticCreate 一并迁移
      const created = optimisticCreate(parentId);
      const tempId = get().activeId;
      const parentScope = get().scopes[parentId];
      if (parentScope && tempId) {
        const scopes = {
          ...get().scopes,
          [tempId]: { mcp: [...parentScope.mcp], skills: [...parentScope.skills] },
        };
        lsSet(LS.scopes, JSON.stringify(scopes));
        set({ scopes });
      }
      const real = await created;
      if (real) showNotice('子对话已创建，继承父会话记忆');
    },

    moveSession: async (id, targetId, position) => {
      if (get().conn !== 'online') {
        showNotice('本地服务未连接，拖动调层级需要先连上 sidecar。');
        return false;
      }
      const check = checkMove(get().sessions, id, targetId, position);
      if (!check.ok) { showNotice(check.reason); return false; }
      if (inflight.has('moveSession')) return false;
      inflight.add('moveSession');
      try {
        const rows = await api.moveSession(
          id, { targetId, position },
          { parentId: check.parentId, order: check.order });
        // 后端回全量（parent/sortOrder 已重编号）：保留已加载
        // 会话的消息/节点，只换元信息与顺序（同 refreshSessions）
        const prev = new Map(get().sessions.map((x) => [x.id, x]));
        set({
          sessions: rows.map((r) => {
            const old = prev.get(r.id);
            return old?.loaded
              ? { ...r, messages: old.messages, nodes: old.nodes, loaded: true }
              : r;
          }),
        });
        // 拖成子对话/换父后展开新父链，免得拖完被折叠藏住
        if (check.parentId) {
          try {
            const collapsed = lsJson<string[]>(LS.collapsed) ?? [];
            const byId = new Map(rows.map((x) => [x.id, x]));
            const drop = new Set<string>();
            let cur: string | null = check.parentId;
            while (cur && !drop.has(cur)) {
              drop.add(cur);
              cur = byId.get(cur)?.parent ?? null;
            }
            if (collapsed.some((x) => drop.has(x))) {
              lsSet(LS.collapsed, JSON.stringify(
                collapsed.filter((x) => !drop.has(x))));
              window.dispatchEvent(new Event('memchain:collapsed-changed'));
            }
          } catch { /* 折叠状态存不了不挡主链路 */ }
        }
        const targetTitle = targetId
          ? get().sessions.find((x) => x.id === targetId)?.title : '';
        showNotice(position === 'child'
          ? `已拖成「${targetTitle || '未命名对话'}」的子对话`
          : position === 'root' ? '已升为顶层对话'
          : position === 'up' ? '已升一级'
          : '已按同级顺序排好');
        return true;
      } catch (e) {
        showNotice(`拖动没保存：${errText(e)}`);
        void get().refreshSessions().catch(() => {});
        return false;
      } finally { inflight.delete('moveSession'); }
    },

    setWorkPath: async (id, rawWorkPath) => {
      const workPath = scrubVerbatimText(rawWorkPath.trim());
      const prev = get().sessions.find((x) => x.id === id)?.workPath ?? '';
      patchLocal(id, (s) => ({ ...s, workPath }));
      try {
        await api.patchSession(id, { workPath });
        showNotice(workPath ? `工作路径已设为 ${workPath}` : '工作路径已清除');
      } catch (e) {
        patchLocal(id, (s) => ({ ...s, workPath: prev }));
        showNotice(`工作路径没保存，已恢复原路径：${errText(e)}`);
      }
    },

    setScope: (id, kind, names) => {
      const st = get();
      // 父子只缩不扩：超出祖先上限的直接剔除并明说
      const cap = scopeCap(st.sessions, st.scopes, id, kind);
      const uniq = [...new Set(names.filter(Boolean))];
      const kept = cap ? uniq.filter((n) => cap.includes(n)) : uniq;
      const dropped = uniq.filter((n) => !kept.includes(n));
      const prev = st.scopes[id] ?? { mcp: [], skills: [] };
      const scopes: ScopeMap = {
        ...st.scopes,
        [id]: { ...prev, [kind]: kept },
      };
      // 父级缩小同步收窄已设作用域的子孙（不留越界启用项）
      const kidsOf = new Map<string, string[]>();
      for (const s of st.sessions) {
        if (s.parent) kidsOf.set(s.parent, [...(kidsOf.get(s.parent) ?? []), s.id]);
      }
      const queue = [...(kidsOf.get(id) ?? [])];
      const seen = new Set<string>();
      while (queue.length) {
        const cid = queue.shift() as string;
        if (seen.has(cid)) continue;
        seen.add(cid);
        queue.push(...(kidsOf.get(cid) ?? []));
        if (scopes[cid]) {
          scopes[cid] = {
            ...scopes[cid],
            [kind]: scopes[cid][kind].filter((n) => kept.includes(n)),
          };
        }
      }
      lsSet(LS.scopes, JSON.stringify(scopes));
      set({ scopes });
      // 整表同步后端真值：core 按父链只缩不扩收窄落库，
      // chat 工具环据此强制执行。同步失败不挡本地开关
      // （旧 core 无 scope.set 时界面已靠 health 明说降级；
      // 本轮 chat 仍带生效名单，后端补记非空条目兜底）。
      void api.syncScopes(scopes).catch(() => { /* 见上 */ });
      showNotice(dropped.length
        ? `子对话作用域只能缩小：${dropped.join('、')} 不在父对话范围内，未启用`
        : `${kind === 'mcp' ? 'MCP' : 'Skill'} 作用域已更新：${kept.join('、') || '未启用'}`);
    },
    setPref: (key, value) => {
      const prefs = { ...get().prefs, [key]: value };
      lsSet(LS.prefs, JSON.stringify(prefs));
      set({ prefs });
      showNotice('设置已保存');
    },
    organizeShare: async (ids) => {
      if (inflight.has('share')) {
        showNotice('共享规整还在处理，等它完成再按 Ctrl+G');
        return null;
      }
      const uniq = [...new Set(ids)];
      if (uniq.length < 2) {
        showNotice('至少多选对话才能开启记忆共享（Ctrl/Shift 多选后按 Ctrl+G）');
        return null;
      }
      if (get().conn !== 'online') {
        showNotice('本地服务未连接，共享组落不了本地服务，连上 sidecar 再试');
        return null;
      }
      // 并入已有组：组 id/名沿用，成员取并集（单文件同口径，sidecar 负责去重落组）；
      // 整棵树组按当前子树判定，后建子孙参与 Ctrl+G 也不把树组冲掉
      const existing = uniq
        .map((id) => shareGroupOf(get().shareGroups, get().sessions, id))
        .find((g) => !!g);
      // 整棵树组只认当前子树：外部对话并入会假共享（界面像加入、检索不到），明确拦截
      if (existing?.kind === 'tree' && existing.rootId) {
        const tree = new Set(subtreeIds(get().sessions, existing.rootId));
        if (uniq.some((id) => !tree.has(id))) {
          showNotice('整棵树共享组不能并入树外对话：先解除整棵树共享，或只选树内对话再 Ctrl+G');
          return null;
        }
      }
      const members = existing
        ? [...new Set([...existing.members,
          ...(existing.kind === 'tree' && existing.rootId
            ? subtreeIds(get().sessions, existing.rootId) : []),
          ...uniq])] : uniq;
      inflight.add('share');
      try {
        const r = await api.organizeShare({
          sessionIds: members,
          groupId: existing?.id,
          name: existing?.name
            ?? `共享记忆域 ${get().shareGroups.length + 1}`,
        });
        const state = await api.listShareState().catch(() => null);
        if (state) {
          set({ shareGroups: state.groups,
            descendantSummaryOff: state.descendantSummaryOff });
        }
        showNotice(`已开启多对话记忆共享：「${r.group.name}」${r.group.members.length} 个对话，`
          + `规整节点 ${r.sharedNodes.length} 个`
          + (r.deduped ? `，去重 ${r.deduped} 个` : ''));
        return r;
      } catch (e) {
        showNotice(`共享规整失败：${errText(e)}`);
        return null;
      } finally { inflight.delete('share'); }
    },
    dissolveShare: async (groupId) => {
      try {
        await api.deleteShareGroup(groupId);
        set((st) => ({
          shareGroups: st.shareGroups.filter((g) => g.id !== groupId),
        }));
        showNotice('已解除记忆共享，各对话自己的记忆节点保留');
      } catch (e) {
        showNotice(`解除共享失败：${errText(e)}`);
      }
    },
    toggleTreeShare: async (rootId) => {
      if (inflight.has('share')) {
        showNotice('共享规整还在处理，等它完成再试');
        return null;
      }
      if (get().conn !== 'online') {
        showNotice('本地服务未连接，整棵树共享落不了本地服务，连上 sidecar 再试');
        return null;
      }
      const tree = subtreeIds(get().sessions, rootId);
      if (tree.length < 2) {
        showNotice('这个对话还没有子对话，先新建子对话再整棵树共享');
        return null;
      }
      const existingTree = get().shareGroups.find(
        (g) => g.kind === 'tree' && g.rootId === rootId);
      inflight.add('share');
      try {
        if (existingTree) {
          await api.deleteShareGroup(existingTree.id);
          set((st) => ({
            shareGroups: st.shareGroups.filter((g) => g.id !== existingTree.id),
          }));
          showNotice('已取消整棵树共享：子对话仍继承祖先记忆，'
            + '父对话仍汇总子孙关键点（右键可关）');
          return { action: 'cancelled' as const };
        }
        const prevGroup = shareGroupOf(get().shareGroups, get().sessions, rootId);
        const title = get().sessions.find((s) => s.id === rootId)?.title;
        const r = await api.organizeShare({
          sessionIds: tree,
          treeRootId: rootId,
          name: `整棵树共享${title ? ` · ${title}` : ''}`,
        });
        const state = await api.listShareState().catch(() => null);
        if (state) {
          set({ shareGroups: state.groups,
            descendantSummaryOff: state.descendantSummaryOff });
        } else {
          set((st) => ({
            shareGroups: [...st.shareGroups.filter(
              (g) => !g.members.some((m) => tree.includes(m))), r.group],
          }));
        }
        showNotice(`已开启整棵树共享：${r.group.members.length} 个对话全量互见，`
          + '之后新建的子对话自动加入'
          + (prevGroup ? '（原共享组已解除）' : ''));
        return { action: 'shared' as const, ...r };
      } catch (e) {
        showNotice(`整棵树共享失败：${errText(e)}`);
        return null;
      } finally { inflight.delete('share'); }
    },
    setDescendantSummary: async (id, enabled) => {
      if (get().conn !== 'online') {
        showNotice('本地服务未连接，子孙汇总开关落不了本地服务，连上 sidecar 再试');
        return;
      }
      try {
        const off = await api.setDescendantSummary(id, enabled);
        set({ descendantSummaryOff: off });
        showNotice(enabled
          ? '子孙关键记忆汇总已开：这个对话检索时会带上子孙的关键点'
          : '子孙关键记忆汇总已关：这个对话不再召回子孙记忆'
            + '（子对话继承祖先记忆不受影响）');
      } catch (e) {
        showNotice(`子孙汇总开关没保存：${errText(e)}`);
      }
    },
    addFeedback: (text) => {
      const list = lsJson<{ text: string; at: number }[]>(LS.feedback) ?? [];
      list.push({ text, at: Date.now() });
      lsSet(LS.feedback, JSON.stringify(list.slice(-50)));
      showNotice('反馈已记录在本机，谢谢你的反馈');
    },

    compactMemory: async () => {
      if (inflight.has('compact')) {
        showNotice('正在压缩上下文，等它完成再试');
        return;
      }
      const sid = get().activeId;
      if (!sid || get().conn !== 'online') {
        showNotice('先选中一个对话并连上本地服务，再压缩上下文。');
        return;
      }
      inflight.add('compact');
      try {
        const created = await api.extractMemory(sid);
        const nodes = await api.listNodes(sid);
        patchLocal(sid, (s) => ({ ...s, nodes }));
        refreshSlc();
        showNotice(created > 0
          ? `已压缩进记忆：新增 ${created} 个记忆节点`
          : '已提炼过，没有新的内容可压缩');
      } catch (e) {
        showNotice(`压缩失败：${errText(e)}`);
      } finally { inflight.delete('compact'); }
    },

    setActive: (id) => { if (id) void get().selectSession(id); else set({ activeId: null }); },
    toggleTheme: () =>
      set((s) => {
        const theme = s.theme === 'light' ? 'dark' : 'light';
        document.documentElement.dataset.theme = theme;
        lsSet(LS.theme, theme);
        return { theme };
      }),
    setRightTab: (rightTab) => set({ rightTab }),
    setConsoleOpen: (consoleOpen) => set({ consoleOpen }),
    selectNode: (selectedNodeId) => set({ selectedNodeId }),
    setSettingsOpen: (settingsOpen) => set({ settingsOpen }),
    setSettingsSection: (settingsSection) => set({ settingsSection }),
    setPermission: (mode) => {
      const prev = get().permission;
      if (mode === prev) return;
      set({ permission: mode });
      const seq = ++permSeq;
      // 权限档由 sidecar 执行，必须真落库；失败回滚，不假装已切换
      api.setPerm(mode)
        .then(() => { if (seq !== permSeq) return; showNotice(`权限：${mode === 'view' ? '仅可查看'
          : mode === 'full' ? '完全权限' : '工作区内修改'}`); })
        .catch((e) => {
          if (seq !== permSeq) return;
          set({ permission: prev });
          showNotice(`权限没保存，已保持原档：${errText(e)}`);
        });
    },
    setModel: (modelId) => {
      lsSet(LS.model, modelId);
      // 对话主模型切换 -> 多智能体主智能体同步跟随
      const multi = get().multi;
      const fixed = {
        ...multi,
        slots: [modelId ?? '', multi.slots[1], multi.slots[2]] as typeof multi.slots,
        enabled: multi.enabled && !!modelId,
      };
      lsSet(LS.multi, JSON.stringify(fixed));
      set({ modelId, multi: fixed });
    },
    // 推理等级五档随 chat/multi 发送（含中档），core 按
    // 厂商/模型映射真参数（见 lib/effort.ts 标注口径）
    setEffort: (effort) => {
      lsSet(LS.effort, effort);
      set({ effort });
      showNotice(get().health && get().health?.chatScope !== true
        ? '推理强度已保存，但当前核心版本太旧、这次不会传给模型；安装最新版忆链后生效。'
        : `推理强度：${{ minimal: '极低', low: '低', medium: '中（默认）', high: '高', xhigh: '极高' }[effort]}，下一次发送生效`);
    },
  };
});

// activeId 任何路径变更都落盘（选对话/新建/删除回退/发送建会话），
// 热更新 reload 后恢复原对话，不退回第一条
useAppStore.subscribe((s, prev) => {
  if (s.activeId !== prev.activeId) lsSet(LS.active, s.activeId);
});

/** 当前会话（无则 null，界面走脱敏空状态） */
export const useActiveSession = (): Session | null =>
  useAppStore((s) => s.sessions.find((x) => x.id === s.activeId) ?? null);
