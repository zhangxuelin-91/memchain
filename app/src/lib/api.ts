// sidecar API 客户端：与 sidecar/server.mjs 契约对齐（只读契约，不改 sidecar）。
// - 写操作必须带 x-memchain-client: 1（sidecar 防跨站校验，缺失直接 403）
// - 错误体 { ok:false, hint }：hint 是给用户看的中文原因，原样抛给界面
// - 会话/消息/节点走结构化接口；不 PUT /api/state（那是单文件前端镜像，
//   拆表会按传入 sessions 删改消息，组件版数据不全时写它会丢数据）
import type {
  ShareGroup,
  FileList, Health, MailConfig, McpServer, MemoryNode, Message, ModelOption,
  PermissionMode, PluginInfo, Provider, Session, SkillInfo, SlcStatus,
  TaskFire, TaskItem, TeamDiscoverPeer, TeamEvent, TeamInvite,
} from './types';
import { scrubVerbatimText } from './paths';
import type { MovePosition } from './sessionTree';
import { isValidTeamCode, normalizeCaptainUrl, normalizeTeamCode } from './teamCollab';
import { laneRatePush, laneRateReset } from './laneRate';
import { reportTokens } from './tokRate';

export class ApiError extends Error {
  status: number;
  /** sidecar 错误体 reason（如 mail_not_configured），界面据此给下一步引导；
   *  网络层失败为 'network'，主动中止/超时为 'aborted' */
  reason?: string;
  /** 流式对话断流/报错前已收到的部分回复（界面可保留展示，不整段丢） */
  partial?: string;
  /** sidecar 错误体全文（解析后的 JSON）：界面据此读结构化字段，
   *  如更新 409 的 needsReinstall/installer；非 JSON 错误体为空 */
  data?: unknown;
  constructor(
    message: string, status: number, reason?: string, partial?: string,
    data?: unknown,
  ) {
    super(message);
    this.status = status;
    this.reason = reason;
    if (partial) this.partial = partial;
    if (data !== undefined) this.data = data;
  }
}

// ---------- 离线重连监控（单例，退避探活，恢复后广播） ----------
// 背景：启动时 health 失败一次界面就永久 offline，只能刷新页面。
// 这里做 api 层单例监控：任一请求网络层失败（或 health 失败）即
// 启动退避探活（1s→2s→…→30s 封顶，带抖动）；单 timer + 单在途
// 探活，重复调用/重复失败不叠加轮询；浏览器 online 事件立即探
// 一次（不等退避）；探活成功（或任一请求成功证明 sidecar 已回）
// 广播 memchain:reconnected + 通知订阅者，界面据此把 conn 置
// online 并重拉数据。探活走 health 本身，不经 note 逻辑防递归。
export const RECONNECTED_EVENT = 'memchain:reconnected';
export const DISCONNECTED_EVENT = 'memchain:disconnected';
export type ConnState = 'unknown' | 'online' | 'offline';
export interface ConnEvent { state: ConnState; health?: Health }

/** 退避间隔（纯函数可测）：attempt 从 0 起，指数增长封顶 */
export function reconnectDelayMs(
  attempt: number, initialMs = 1000, maxMs = 30_000,
): number {
  const base = Math.min(maxMs, initialMs * 2 ** Math.max(0, attempt));
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

const connListeners = new Set<(e: ConnEvent) => void>();
let connState: ConnState = 'unknown';
let connTimer: ReturnType<typeof setTimeout> | null = null;
let connProbing = false;
let connAttempt = 0;
let connListenersWired = false;
let connProbe: (() => Promise<Health>) | null = null;
// 可达证据序号：任一请求成功即递增。探活失败若发生在更新的
// 可达证据之后（探活在途时别的请求已成功），是过期结果，
// 不许把刚恢复的 online 又打回 offline（第9轮断线恢复竞态）。
let connEvidenceSeq = 0;
let connInitialMs = 1000;
let connMaxMs = 30_000;

export function connectionState(): ConnState { return connState; }

/** 订阅连接状态变化（恢复/断开）；返回取消订阅函数 */
export function subscribeConnection(cb: (e: ConnEvent) => void): () => void {
  connListeners.add(cb);
  return () => { connListeners.delete(cb); };
}

function emitConn(state: ConnState, health?: Health): void {
  const changed = connState !== state;
  connState = state;
  if (!changed) return; // 只在状态真变化时通知，防重复刷新
  const ev: ConnEvent = { state, health };
  for (const cb of [...connListeners]) {
    try { cb(ev); } catch { /* 订阅者异常不挡监控 */ }
  }
  if (typeof window !== 'undefined' && changed) {
    window.dispatchEvent(new CustomEvent(
      state === 'online' ? RECONNECTED_EVENT : DISCONNECTED_EVENT,
      { detail: ev },
    ));
  }
}

function scheduleProbe(delayMs?: number): void {
  if (connTimer !== null || connProbing) return; // 已有轮询，不叠加
  connTimer = setTimeout(() => {
    connTimer = null;
    void probeConnection();
  }, delayMs ?? reconnectDelayMs(connAttempt, connInitialMs, connMaxMs));
  // Node 测试环境别让探活 timer 吊住进程
  (connTimer as { unref?: () => void }).unref?.();
}

async function probeConnection(): Promise<void> {
  if (connProbing) return;
  connProbing = true;
  const seqAtStart = connEvidenceSeq;
  try {
    const h = await (connProbe ?? (() => health(4500)))();
    connAttempt = 0;
    emitConn('online', h);
  } catch {
    connProbing = false;
    if (connEvidenceSeq !== seqAtStart && connState === 'online') {
      // 探活在途期间已有请求成功证明服务在：过期失败丢弃，
      // 不打回 offline、不叠加退避轮询
      return;
    }
    connAttempt += 1;
    emitConn('offline');
    scheduleProbe();
    return;
  }
  connProbing = false;
}

function wireBrowserEvents(): void {
  if (connListenersWired || typeof window === 'undefined') return;
  connListenersWired = true;
  // 网络恢复：不等退避，立即探活（sidecar 是本机服务，online
  // 只作加速信号，状态仍以探活结果为准）
  window.addEventListener('online', () => {
    if (connState !== 'offline') return;
    connAttempt = 0;
    if (connTimer !== null) { clearTimeout(connTimer); connTimer = null; }
    void probeConnection();
  });
  window.addEventListener('offline', () => {
    // 本机 sidecar 不依赖外网：不直接判离线，探一次确认
    if (connState === 'online') void probeConnection();
  });
}

/**
 * 启动重连监控（幂等：重复调用不叠加轮询/监听）。
 * opts 供测试注入探活与间隔；界面一般无参调用一次即可，
 * 之后任何网络层失败也会自动启动。
 */
export function startConnectionMonitor(opts?: {
  probe?: () => Promise<Health>;
  initialDelayMs?: number;
  maxDelayMs?: number;
}): void {
  if (opts?.probe) connProbe = opts.probe;
  if (opts?.initialDelayMs) connInitialMs = opts.initialDelayMs;
  if (opts?.maxDelayMs) connMaxMs = opts.maxDelayMs;
  wireBrowserEvents();
  if (connState === 'offline') scheduleProbe();
}

/** 网络层失败时内部调用：判离线 + 启动退避探活 */
function noteNetworkFailure(): void {
  wireBrowserEvents();
  emitConn('offline');
  scheduleProbe();
}

/** 任一请求成功证明 sidecar 已回：离线态下即恢复并广播 */
function noteReachable(healthInfo?: Health): void {
  connEvidenceSeq += 1;
  if (connState !== 'offline') {
    if (connState === 'unknown') connState = 'online';
    return;
  }
  connAttempt = 0;
  if (connTimer !== null) { clearTimeout(connTimer); connTimer = null; }
  emitConn('online', healthInfo);
}

// ---------- 在途请求去重（幂等前端防重复点击） ----------
// 同 key 请求在途时重复调用直接返回同一 Promise，不再发第二份
// （建房/分派任务/多智能体/插件安装双击或连按回车只生效一次）。
const inflight = new Map<string, Promise<unknown>>();
export function dedupeInflight<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const cur = inflight.get(key);
  if (cur) return cur as Promise<T>;
  const p = fn().finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

function headers(init?: RequestInit): Headers {
  const h = new Headers(init?.headers);
  if (!h.has('content-type')) h.set('content-type', 'application/json');
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method !== 'GET') h.set('x-memchain-client', '1');
  return h;
}

/** 错误体人话提取：hint > error > message（字符串或 {message}） */
function hintOf(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const d = data as Record<string, unknown>;
  for (const k of ['hint', 'error', 'message']) {
    const v = d[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (v && typeof v === 'object') {
      const m = (v as Record<string, unknown>).message;
      if (typeof m === 'string' && m.trim()) return m.trim();
    }
  }
  return '';
}

/**
 * 上游英文报错人话化：常见失败（密钥错/限流/模型不存在/超时/连不上）
 * 先给中文原因与下一步，原文保留在括号里供排查；已是中文的 hint 原样。
 */
export function humanizeError(raw: string, status?: number): string {
  // 报错里嵌的工作区路径先剥 verbatim 前缀，中文 hint 也不能露 \\?\
  const msg = scrubVerbatimText((raw || '').trim());
  if (!msg) return status ? `请求失败（${status}），稍后再试` : '请求失败，稍后再试';
  if (/[\u4e00-\u9fff]/.test(msg)) return msg;
  const low = msg.toLowerCase();
  const wrap = (zh: string) => `${zh}（原文：${msg.slice(0, 160)}）`;
  if (status === 401 || status === 403
    || /invalid api key|incorrect api key|unauthorized|authentication|invalid_api_key/.test(low)) {
    return wrap('密钥不对或没权限：到设置 → 模型检查这个提供商的 API 密钥');
  }
  if (status === 429 || /rate limit|too many requests|quota|insufficient.*balance|billing/.test(low)) {
    return wrap('被限流或额度不足：等一会儿再试，或检查提供商账户额度');
  }
  if (/context.*(length|window|limit)|maximum context|too many tokens|prompt is too long|input.*too long/.test(low)) {
    return wrap('上下文太长装不下：开子对话分段做，或先压缩上下文到记忆再继续');
  }
  if (/content.*(policy|filter)|safety|moderation|refused/.test(low)) {
    return wrap('被模型安全策略拦下：换个说法、去掉敏感片段，或换一个模型再试');
  }
  if (/overloaded|service unavailable|temporarily unavailable/.test(low) || status === 529) {
    return wrap('对方服务过载：等几十秒再试，或切备用模型');
  }
  if (/image.*(not support|unsupported|invalid)|does not support image|vision.*not/.test(low)) {
    return wrap('这个模型看不了图片：切到视觉模型再发，或先把图转成文字描述');
  }
  // 模型不存在/不支持工具常以 400 返回，必须排在泛化 400 前，
  // 否则比赛时只看到「请求被拒绝」不知道换模型还是改参数
  if (/model.*(not found|does not exist|not exist)|no such model|unknown model/.test(low)) {
    return wrap('这个模型不存在或账号无权用：到设置 → 模型重新拉取模型列表再选');
  }
  if (/function call|tool_choice|tools.*(not support|unsupported)|does not support tools/.test(low)) {
    return wrap('这个模型不支持工具调用：换支持 function calling 的模型，或关掉多智能体用单聊');
  }
  if (/unsupported parameter|unknown parameter|unrecognized.*parameter/.test(low)) {
    return wrap('模型不认当前某个参数：换模型或调低推理等级再试');
  }
  if (status === 400 || /invalid request|invalid_request|bad request/.test(low)) {
    return wrap('请求被对方拒绝（400）：多半是模型不支持当前参数/附件格式，换模型或去掉附件再试');
  }
  if (/timeout|timed out|deadline/.test(low)) {
    return wrap('请求超时：网络或上游太慢，稍后再试');
  }
  if (/econnrefused|enotfound|fetch failed|network|socket|connection (reset|closed|refused)/.test(low)) {
    return wrap('连不上对方服务：检查网络和 API 地址是否填对');
  }
  if (status === 404) return wrap('地址不对（404）：检查 API 地址是不是 OpenAI 兼容接口');
  if (status && status >= 500) return wrap(`对方服务出错（${status}）：稍后再试`);
  return wrap('请求失败');
}

/** api() 入参：RequestInit + timeoutMs（毫秒）。
 *  timeoutMs 计时覆盖 fetch + 读 body 全程（只掐响应头不够：
 *  头回了 body 挂住同样永久转圈）；与调用方 signal 并存时
 *  任一先触发即中止。不传 timeoutMs 时：有 signal 归调用方
 *  自管、无 signal 默认 45s，挂起不再永久转圈。长任务按
 *  sidecar/core 额度 + 余量显式传 timeoutMs。 */
export interface ApiInit extends RequestInit { timeoutMs?: number }

export async function api<T>(path: string, init?: ApiInit): Promise<T> {
  const { timeoutMs, signal: callerSignal, ...rest } = init ?? {};
  const limit = timeoutMs === undefined
    ? (callerSignal ? undefined : 45_000)
    : (timeoutMs > 0 ? timeoutMs : undefined);
  const ctl = new AbortController();
  const onCallerAbort = () => ctl.abort();
  if (callerSignal) {
    if (callerSignal.aborted) ctl.abort();
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = limit !== undefined
    ? setTimeout(() => ctl.abort(), limit) : null;
  try {
    let r: Response;
    let text: string;
    try {
      r = await fetch(path, { ...rest, signal: ctl.signal, headers: headers(init) });
      // 先读文本再解析：非 JSON 错误体（代理 HTML/纯文本）也要把
      // 原文片段带给用户，而不是只剩一个状态码。读 body 在
      // 计时内：超时/断连在这里同样抛，不吞成空体假成功。
      text = await r.text();
    } catch (e) {
      // 网络层失败（sidecar 没起/端口不通）与 HTTP 错误分开，界面据此降级；
      // 真断连（非主动中止）启动重连监控，恢复后广播自动刷新
      const aborted = e instanceof Error && e.name === 'AbortError';
      if (!aborted) noteNetworkFailure();
      throw new ApiError(
        aborted
          ? '请求超时：本地服务没有响应'
          : '连不上本地服务（sidecar 未启动或端口不通），正在自动重连…',
        0,
        aborted ? 'aborted' : 'network',
      );
    }
    type ApiBody = T & { ok?: boolean; hint?: string; reason?: string };
    let data: ApiBody | null = null;
    if (text.trim()) {
      try { data = JSON.parse(text) as ApiBody; } catch { data = null; }
    }
    noteReachable(); // 收到 HTTP 响应即证明 sidecar 在，错误不等于断连
    if (!r.ok || (data && data.ok === false)) {
      const snippet = !data && text.trim()
        ? `：${text.trim().replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 120)}`
        : '';
      throw new ApiError(
        humanizeError(hintOf(data) || `请求失败 ${r.status}${snippet}`, r.status),
        r.status, data?.reason, undefined, data ?? undefined,
      );
    }
    noteReachable();
    if (data == null) {
      if (!text.trim()) return {} as T; // 204/空体成功不当错误
      throw new ApiError(`本地服务返回了看不懂的内容（${r.status}），重启忆链后再试`, r.status);
    }
    return data;
  } finally {
    if (timer) clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

const post = <T>(path: string, body: unknown, timeoutMs?: number) =>
  api<T>(path, { method: 'POST', body: JSON.stringify(body), timeoutMs });

// ---------- 行 → 领域对象（SQLite 行字段与前端类型对齐） ----------

type Row = Record<string, unknown>;
const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function parseArr(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(str).filter(Boolean);
  if (typeof v === 'string' && v.trim()) {
    try {
      const d: unknown = JSON.parse(v);
      if (Array.isArray(d)) return d.map((x) => str(
        x && typeof x === 'object' ? (x as Row).id ?? (x as Row).name : x,
      )).filter(Boolean);
    } catch { /* 非 JSON 时按逗号拆，与 sidecar 入库口径一致 */ }
    return v.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
  }
  return [];
}

export function toSession(row: Row): Session {
  return {
    id: str(row.id),
    title: str(row.title) || '新对话',
    parent: row.parent ? str(row.parent) : null,
    pinned: !!num(row.pinned),
    archived: !!num(row.archived),
    goal: str(row.goal),
    workPath: scrubVerbatimText(str(row.work_path ?? row.workPath)),
    created: num(row.created),
    updated: num(row.updated),
    sortOrder: num(row.sortOrder ?? row.order ?? row.sort_order),
    messages: [],
    nodes: [],
    loaded: false,
  };
}

/** trace 持久化：后端 messages 表只有 role/text/meta，思索/
 * 工具流程编码进 meta 尾段随回复一起落库，刷新/重开对话
 * 后 toMessage 解回，不再刷新即丢。事件封顶 80 条、单条
 * 文本截 400 字，meta 不无限膨胀；旧消息无标记原样。 */
const TRACE_MARK = '\n@@memchain-trace@@';
export function encodeTraceMeta(
  meta: string, trace?: Message['trace'],
): string {
  if (!trace || !trace.events.length) return meta;
  try {
    const slim = {
      startedAt: trace.startedAt,
      endedAt: trace.endedAt ?? Date.now(),
      // 历史播报文本逐条保留（时间线回看）；结构化快照只留
      // 最新一条，meta 不无限膨胀，刷新后仍能渲染当前播报
      events: trace.events.slice(-80).map((e, i, arr) => ({
        kind: e.kind, at: e.at, text: e.text.slice(0, 400),
        ...(e.agent ? { agent: e.agent } : {}),
        ...((e.count ?? 1) > 1 ? { count: e.count, lastAt: e.lastAt } : {}),
        ...(e.narration && i === arr.map((x) => !!x.narration).lastIndexOf(true)
          ? { narration: e.narration } : {}),
      })),
    };
    return meta + TRACE_MARK + JSON.stringify(slim);
  } catch { return meta; }
}
function decodeTraceMeta(meta: string): {
  meta: string; trace?: Message['trace'];
} {
  const i = meta.indexOf(TRACE_MARK);
  if (i < 0) return { meta };
  try {
    const t = JSON.parse(meta.slice(i + TRACE_MARK.length)) as
      Message['trace'];
    if (!t || !Array.isArray(t.events)) return { meta: meta.slice(0, i) };
    return { meta: meta.slice(0, i), trace: t };
  } catch { return { meta: meta.slice(0, i) }; }
}

export function toMessage(row: Row): Message {
  const { meta, trace } = decodeTraceMeta(str(row.meta));
  return {
    role: row.role === 'assistant' ? 'assistant' : 'user',
    text: str(row.text),
    meta: meta || undefined,
    trace,
    created: num(row.created) || undefined,
  };
}

export function toNode(row: Row, mistakeNodeIds?: Set<string>): MemoryNode {
  const kind = str(row.kind) || 'RAG 语义点';
  return {
    id: str(row.id),
    title: str(row.title),
    body: str(row.body),
    kind,
    tags: parseArr(row.tags),
    keys: parseArr(row.sem_keys ?? row.keys),
    score: num(row.score),
    layer: str(row.layer) || 'L1',
    parent: row.parent ? str(row.parent) : null,
    created: num(row.created),
    source: kind.includes('RAG') ? 'RAG 语义召回' : 'TAG 因果链',
    mistake: mistakeNodeIds?.has(str(row.id)) || undefined,
  };
}

export function toProvider(row: Row): Provider {
  return {
    id: str(row.id),
    name: str(row.name) || str(row.id),
    baseUrl: str(row.base_url ?? row.baseUrl),
    models: parseArr(row.models),
    keyTail: str(row.key_tail ?? row.keyTail),
    custom: !!num(row.custom),
  };
}

/** 提供商 → Composer 模型选项；id 即 /api/chat 的 slot「providerId / model」 */
/** 视觉能力三态（与 Rust vision::classify_model / sidecar
 *  vision.mjs 同口径）：明确纯文本先否决，明确视觉词才认，
 *  其余 unknown 不猜——unknown 不当视觉用，走本地画像层
 *  （识图引擎未落地时只有画像，未真识图）。 */
export function classifyModel(model: string): 'vision' | 'text-only' | 'unknown' {
  const m = model.toLowerCase();
  if (/(deepseek-chat|deepseek-reasoner|deepseek-v3|deepseek-r1|text-embedding|embedding|whisper|tts|rerank)/.test(m))
    return 'text-only';
  if (/(vision|qwen2\.5-vl|qwen2-vl|qwen-vl|qwen3-vl|qvq|glm-4v|glm-4\.[56]v|gpt-4o|gpt-4\.1|gpt-5|claude|gemini|doubao-seed|doubao-vision|kimi|moonshot|step-1v|yi-vision|llava|minicpm-v|internvl|pixtral|llama-?3\.2-vision|florence-2|grok-2-vision|grok-4|omni)/.test(m))
    return 'vision';
  const vlForm = m.split(/[^a-z0-9]+/).some((t) =>
    t === 'vl' || (t.endsWith('vl') && t.length <= 8 && /[a-z]/.test(t)));
  return vlForm ? 'vision' : 'unknown';
}
export function isVisionModel(model: string): boolean {
  return classifyModel(model) === 'vision';
}

/** 本地画像层：当前只有图像画像结构化证据，未真识图。
 * RapidOCR runner/权重未落地、Florence-2-large 可选下载
 * 未默认装，引擎真就绪后才有 OCR/场景证据，不提前宣称。
 *  旧 sidecar 无此接口会抛错，调用方降级明示，不假装分析。 */
export interface VisionAnalyzeResult {
  render: string;
  boardLines: string[];
  evidence: {
    totalMs: number;
    uncertainty: string[];
    stages: { name: string; status: string; elapsedMs: number }[];
    ocr: { engine: string; lines: unknown[] } | null;
    scene: { engine: string; caption: string } | null;
  };
}
export async function analyzeVisionLocal(
  dataUrl: string,
): Promise<VisionAnalyzeResult> {
  return post<VisionAnalyzeResult>('/api/vision/analyze',
    { dataUrl, need: 'auto' }, 120_000);
}
export function modelsOf(providers: Provider[]): ModelOption[] {
  return providers.flatMap((p) =>
    p.models.map((m) => ({
      id: `${p.id} / ${m}`, name: m, provider: p.name,
      providerId: p.id, model: m,
    })),
  );
}

// ---------- 接口 ----------

export async function health(timeoutMs = 4500): Promise<Health> {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const h = await api<Health>('/api/health', { signal: c.signal });
    // 版本同步：旧 core 的 version 是 kv 旧值（安装包升级后
    // 仍停在旧版），codeVersion 是运行代码真值，显示取高者。
    const cmpV = (a: string, b: string) => {
      const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
      for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
      return 0;
    };
    if (h.codeVersion && /^\d+\.\d+\.\d+$/.test(h.codeVersion)
      && (!/^\d+\.\d+\.\d+$/.test(h.version || '') || cmpV(h.codeVersion, h.version) > 0)) {
      h.version = h.codeVersion;
    }
    // coreVersion 只认 core 二进制自报，缺失=旧 core 不冒充同版
    if (h.workspace) h.workspace = scrubVerbatimText(h.workspace);
    noteReachable(h);
    return h;
  } catch (e) {
    // health 超时中止也算断连证据：启动退避重连。探活在途时
    // 不在此判离线——探活的 catch 统一裁决（期间有更新的可达
    // 证据则丢弃过期失败，见 probeConnection），防刚恢复又被打回
    if (!connProbing) noteNetworkFailure();
    throw e;
  } finally {
    clearTimeout(t);
  }
}

export async function listSessions(): Promise<Session[]> {
  const d = await api<{ sessions: Row[] }>('/api/sessions');
  return (d.sessions ?? []).map(toSession);
}

export async function createSession(
  title = '新对话', parent?: string | null,
): Promise<Session> {
  const d = await post<{ session: Row }>('/api/sessions',
    { title, parent: parent || undefined });
  return { ...toSession(d.session), loaded: true };
}

export async function patchSession(
  id: string,
  patch: Partial<{
    title: string; pinned: boolean; archived: boolean; goal: string;
    workPath: string;
  }>,
): Promise<void> {
  const body = patch.workPath
    ? { ...patch, workPath: scrubVerbatimText(patch.workPath) } : patch;
  await api(`/api/sessions/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: JSON.stringify(body),
  });
}

/**
 * 拖拽调层级：PATCH 带 move{targetId,position} + 前端按同级
 * 规则算出的预期 parentId/order，后端同规则校验后落库并回
 * 全量会话（parent/sortOrder 已重编号）；校验不过抛中文原因。
 */
export async function moveSession(
  id: string,
  move: { targetId: string | null; position: MovePosition },
  expect: { parentId: string | null; order: number },
): Promise<Session[]> {
  const d = await api<{ sessions: Row[] }>(
    `/api/sessions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        move: {
          targetId: move.targetId ?? undefined,
          position: move.position,
        },
        parentId: expect.parentId,
        order: expect.order,
      }),
    });
  return (d.sessions ?? []).map(toSession);
}

export async function deleteSession(id: string): Promise<void> {
  await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function listMessages(sessionId: string): Promise<Message[]> {
  const d = await api<{ messages: Row[] }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
  );
  return (d.messages ?? []).map(toMessage);
}

/** 改单条消息文本真落库（core messages.patch）：只改 text，
 * 旧说法由 core 进记错本+墓碑。旧 core/离线会抛错，
 * 调用方降级 overlay 兜底。 */
export async function patchMessage(
  sessionId: string, index: number, text: string, created?: number,
): Promise<{ mistake: boolean; mistakeError?: string }> {
  const d = await api<{ mistake?: unknown; mistakeError?: string }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: 'PATCH',
      body: JSON.stringify({ index, text, created }),
    },
  );
  return { mistake: !!d.mistake, mistakeError: d.mistakeError };
}

export async function postMessage(
  sessionId: string, role: Message['role'], text: string, meta = '',
): Promise<void> {
  await post(`/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    { role, text, meta });
}

/** 记忆节点 + 记错本标记（mistakes 失败不挡节点列表，红点只是标注） */
export async function listNodes(sessionId: string): Promise<MemoryNode[]> {
  const [d, mk] = await Promise.all([
    api<{ nodes: Row[] }>(
      `/api/memory/nodes?sessionId=${encodeURIComponent(sessionId)}`),
    api<{ mistakes: Row[] }>(
      `/api/memory/mistakes?sessionId=${encodeURIComponent(sessionId)}`)
      .catch(() => ({ mistakes: [] as Row[] })),
  ]);
  const mistakeIds = new Set(
    (mk.mistakes ?? []).map((m) => str(m.node_id)).filter(Boolean),
  );
  return (d.nodes ?? []).map((n) => toNode(n, mistakeIds));
}

export interface MemorySearchHit {
  id: string; sessionId: string; title: string; body: string;
  kind: string; tags: string[]; keys: string[]; layer: string;
  rank: number; vecSrc: string;
  sharedKeys?: string[]; anchorId?: string; chainHop?: number;
  correction?: { wrong: string; correct: string };
  mistakeBlocked?: { wrong: string; correct: string };
}

/** TAG+RAG 混合检索（core search_memory）：sessionId 给定时只搜
 * 该对话作用域（本对话+祖先/共享链，core memory_scope_of 口径），
 * 不给则全库。顶栏智能搜索实时调用。 */
export async function searchMemory(
  q: string, sessionId?: string | null, limit = 12,
): Promise<MemorySearchHit[]> {
  const p = new URLSearchParams({ q, limit: String(limit) });
  if (sessionId) p.set('sessionId', sessionId);
  const d = await api<{ results: Row[] }>(`/api/memory/search?${p}`);
  return (d.results ?? []).map((r) => {
    const corr = r.correction as Row | undefined;
    const blocked = r.mistakeBlocked as Row | undefined;
    return {
      id: str(r.id), sessionId: str(r.session_id),
      title: str(r.title), body: str(r.body),
      kind: str(r.kind), tags: parseArr(r.tags),
      keys: parseArr(r.sem_keys), layer: str(r.layer) || 'L1',
      rank: num(r.rank), vecSrc: str(r.vecSrc),
      sharedKeys: Array.isArray(r.sharedKeys) ? r.sharedKeys.map(str) : undefined,
      anchorId: str(r.anchorId) || undefined,
      chainHop: typeof r.chainHop === 'number' ? r.chainHop : undefined,
      correction: corr
        ? { wrong: str(corr.wrong), correct: str(corr.correct) } : undefined,
      mistakeBlocked: blocked
        ? { wrong: str(blocked.wrong), correct: str(blocked.correct) }
        : undefined,
    };
  });
}

/** 从已落库消息提炼记忆节点（extract 读 messages 表，调用前消息须先落库） */
export async function extractMemory(sessionId: string): Promise<number> {
  const d = await post<{ created: number }>('/api/memory/extract', { sessionId }, 130_000);
  return d.created ?? 0;
}

export async function semanticEdit(args: {
  instruction: string; nodeId?: string | null; sessionId?: string | null;
  slot?: string | null;
}): Promise<{ engine: string; note: string; node: MemoryNode }> {
  const d = await post<{ engine: string; note: string; node: Row }>(
    '/api/memory/semantic-edit',
    {
      instruction: args.instruction,
      nodeId: args.nodeId || undefined,
      sessionId: args.sessionId || undefined,
      slot: args.slot || undefined,
    },
    190_000, // sidecar 额度 180s + 余量
  );
  return { engine: d.engine, note: d.note, node: toNode(d.node) };
}

export async function listProviders(): Promise<Provider[]> {
  const d = await api<{ providers: Row[] }>('/api/providers');
  return (d.providers ?? []).map(toProvider);
}

export async function getPerm(): Promise<PermissionMode> {
  const d = await api<{ mode: string }>('/api/perm');
  return d.mode === 'view' || d.mode === 'full' ? d.mode : 'workspace';
}

export async function setPerm(mode: PermissionMode): Promise<void> {
  await api('/api/perm', { method: 'PUT', body: JSON.stringify({ mode }) });
}

/**
 * 对话 MCP/Skill 作用域整表同步到 core 后端真值（scope.set）：
 * 后端按父链只缩不扩收窄落库，chat 时强制执行（工具环只
 * 暴露作用域内 MCP 工具）。显式空名单也同步——空是子对话
 * 上限，与没设过严格区分。失败由调用方决定提示口径
 * （旧 core 无此 op 回 503，界面作用域仍按本地名单发送）。
 */
export async function syncScopes(
  scopes: Record<string, { mcp: string[]; skills: string[] }>,
): Promise<{ count: number; dropped: unknown[] }> {
  return api('/api/scope', {
    method: 'POST', body: JSON.stringify({ scopes }),
  });
}

export async function getSlc(): Promise<SlcStatus> {
  const d = await api<{
    layers: { layer: string; c: number; bytes: number }[];
    budgetTokens: number; prefetchSize?: number;
    prefetchHitRate?: number | null;
    tokens?: number; utilizationPerMille?: number;
    overTokens?: number; shouldRebalance?: boolean;
  }>('/api/memory/slc');
  return {
    layers: (d.layers ?? []).map((l) => ({
      layer: str(l.layer), count: num(l.c), bytes: num(l.bytes),
    })),
    budgetTokens: num(d.budgetTokens) || 1_000_000,
    prefetchSize: d.prefetchSize,
    prefetchHitRate: d.prefetchHitRate,
    tokens: d.tokens === undefined ? undefined : num(d.tokens),
    utilizationPerMille: d.utilizationPerMille === undefined
      ? undefined : num(d.utilizationPerMille),
    overTokens: d.overTokens === undefined ? undefined : num(d.overTokens),
    shouldRebalance: d.shouldRebalance,
  };
}

export async function optimizePrompt(
  text: string, slot?: string | null,
): Promise<{ optimized: string; note: string; engine: string }> {
  return post('/api/prompt/optimize', { text, slot: slot || undefined }, 310_000);
}

/**
 * 单文件前端镜像里保存的已选模型 slot（只读恢复，不回写镜像）。
 * 组件版自己的选择存 localStorage；此处仅作首次启动兜底。
 */
export async function mirroredModelSlot(): Promise<string | null> {
  const d = await api<{ state: { model?: unknown } | null }>('/api/state');
  const m = d.state?.model;
  return typeof m === 'string' && m.includes(' / ') ? m : null;
}

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };
export interface ChatTurn {
  role: 'user' | 'assistant';
  /** 纯文本，或多模态 part 数组（图片附件；sidecar 原样转发上游） */
  content: string | ChatContentPart[];
}

/**
 * /api/chat SSE 解析器（纯逻辑可测）。
 * sidecar 口径：data: {"choices":[{"delta":{"content":..}}]} 逐段，
 * 出错时（哪怕已发过 delta）发 data: {"error":{"message":hint}}，
 * 最后 data: [DONE]。旧解析把 error 事件当普通行吞掉，用户只看到
 * 「模型没有返回内容」，真原因（密钥错/限流/上游断）全丢——这里
 * error 事件、ok:false、非 JSON data 行都抛 ApiError 透传 hint，
 * 并把已收到的部分回复挂在 error.partial 上供界面保留。
 */
export interface ChatUsage {
  prompt: number; reply: number; total: number;
}
export interface ChatSseParser {
  /** 喂一段文本（可任意切分，半行内部拼接）；出错抛 ApiError */
  push: (chunk: string) => void;
  /** 流结束时调用：处理无换行尾行；没收到 [DONE] 视为断流抛错 */
  finish: () => string;
  readonly full: string;
  readonly done: boolean;
  /** 模型返回的 usage 真值（末帧）；上游没给为 null，界面走估算并标注 */
  readonly usage: ChatUsage | null;
}
export function parseUsage(v: unknown): ChatUsage | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const n = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : 0);
  const prompt = n(o.prompt_tokens ?? o.promptTokens ?? o.input_tokens);
  const reply = n(o.completion_tokens ?? o.completionTokens ?? o.output_tokens);
  const total = n(o.total_tokens ?? o.totalTokens) || prompt + reply;
  return total > 0 ? { prompt, reply, total } : null;
}

function deltaText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    // 部分厂商 delta.content 是 part 数组 [{type:'text',text}]
    return v.map((x) => {
      if (typeof x === 'string') return x;
      const o = x as Record<string, unknown> | null;
      return typeof o?.text === 'string' ? o.text : '';
    }).join('');
  }
  return '';
}

export interface ChatTraceEvent {
  kind: 'thinking' | 'tool-start' | 'tool-done' | 'tool-error' | 'reasoning' | 'info' | 'narration';
  text: string; at: number;
  /** 0.7.3 关键步骤/关键节点：折叠外常显（写文件/执行/
   *  部署/危险/出错），普通只读步骤只进折叠流 */
  key?: boolean;
  narration?: import('./narration').NarrationSnapshot;
}
export function createChatSseParser(
  onDelta: (delta: string, full: string) => void,
  onUsage?: (u: ChatUsage) => void,
  onEvent?: (e: ChatTraceEvent) => void,
): ChatSseParser {
  let buf = '';
  let full = '';
  let done = false;
  let usage: ChatUsage | null = null;
  let eventName = '';
  const emit = (delta: string) => {
    if (!delta) return;
    full += delta;
    onDelta(delta, full);
  };
  const fail = (message: string, status = 502): never => {
    throw new ApiError(humanizeError(message, status), status, undefined, full || undefined);
  };
  const handleData = (data: string) => {
    if (!data || data === '[DONE]') {
      if (data === '[DONE]') done = true;
      return;
    }
    let j: Record<string, unknown>;
    try {
      j = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return fail(`模型流返回了无法解析的内容：${data.slice(0, 120)}`);
    }
    if (eventName === 'error' || j.error != null || j.ok === false) {
      fail(hintOf(j) || '模型调用失败（上游返回错误）',
        typeof j.status === 'number' ? j.status : 502);
    }
    // 0.4.95 core 进度/工具事件（memchain_event 帧）
    const me = j.memchain_event as Record<string, unknown> | undefined;
    if (me && onEvent) {
      const now = Date.now();
      if (me.event === 'progress' && me.kind === 'narration') {
        // 过程播报帧：人话阶段叙述+结构化快照，进 trace 同源渲染
        onEvent({ kind: 'narration', text: String(me.text ?? ''), at: now,
          narration: me.narration as ChatTraceEvent['narration'] });
      } else if (me.event === 'progress' && me.kind === 'board') {
        // 黑板原始增量帧只喂叙述引擎，播报帧随后到，不重复进 trace
      } else if (me.event === 'progress') {
        onEvent({ kind: 'thinking', text: String(me.text ?? '思索中'), at: now,
          key: me.key === true });
      } else if (me.event === 'tool') {
        // 0.7.3 关键步骤人话：在做什么/为什么/风险/结果，
        // 系统真实执行记录常显，不靠模型自述
        const name = String(me.name ?? '工具');
        const step = String(me.step ?? `调用 ${name}`);
        const why = me.why ? `（${String(me.why)}）` : '';
        const risk = me.risk && me.risk !== '只读' ? ` [${String(me.risk)}]` : '';
        if (me.phase === 'start') {
          onEvent({ kind: 'tool-start', at: now, key: me.key === true,
            text: `▶ ${step}${why}${risk}` });
        } else {
          onEvent({ kind: me.phase === 'error' ? 'tool-error' : 'tool-done', at: now,
            key: me.key === true || me.phase === 'error',
            text: `${me.phase === 'error' ? '✗' : '✓'} ${step}${risk}${me.result ? ` · 结果：${String(me.result).replace(/\s+/g, ' ').slice(0, 200)}` : ''}` });
        }
      }
      return;
    }
    const choices = j.choices as
      | { delta?: { content?: unknown; reasoning_content?: unknown };
          message?: { content?: unknown } }[]
      | undefined;
    // 思考流（reasoning_content）进流程面板，不混正文——
    // 旧版直接丢弃，用户只看到三点干等
    const rc = choices?.[0]?.delta?.reasoning_content;
    if (typeof rc === 'string' && rc && onEvent) {
      onEvent({ kind: 'reasoning', text: rc, at: Date.now() });
    }
    emit(deltaText(choices?.[0]?.delta?.content)
      || deltaText(choices?.[0]?.message?.content));
    const u = parseUsage(j.usage);
    if (u) { usage = u; onUsage?.(u); }
  };
  const handleLine = (line: string) => {
    const s = line.replace(/\r$/, '');
    if (!s.trim()) { eventName = ''; return; }
    if (s.startsWith(':')) return; // 心跳注释行
    if (s.startsWith('event:')) { eventName = s.slice(6).trim(); return; }
    if (s.startsWith('data:')) {
      handleData(s.slice(5).trim());
      return;
    }
    // 非 SSE 行（上游直出纯文本错误等）：不静默吞，透传原文
    fail(`模型流返回了无法解析的内容：${s.trim().slice(0, 120)}`);
  };
  return {
    get full() { return full; },
    get done() { return done; },
    get usage() { return usage; },
    push(chunk: string) {
      if (done) return;
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        handleLine(line);
        if (done) { buf = ''; return; }
      }
    },
    finish() {
      // 尾行可能没有换行符，旧解析直接丢掉最后一截回复
      if (buf.trim()) handleLine(buf);
      buf = '';
      if (!done) {
        fail(full
          ? '模型回复中途断开（连接提前结束），已收到的部分在上方，重新发送可续问'
          : '模型没有返回内容（连接提前结束），检查模型配置后重试');
      }
      return full;
    },
  };
}

/**
 * /api/chat 流式对话：sidecar 转发上游 OpenAI 兼容 SSE。
 * sessionId 传给 sidecar 做记忆作用域召回；无模型/无密钥等错误
 * （含流中途 error 事件）以 ApiError 抛出，hint 原样透传，
 * 已收到的部分回复在 error.partial。返回完整回复文本。
 */
/** 当前会话 MCP/Skill 作用域（开关真消费的契约：随 chat 发后端，
 * core 按后端真值上限收窄（只缩不扩）、注入已启用 Skill 正文，
 * MCP 工具经 function calling 真调用并回注结果；未启用的不注入、
 * 不暴露工具。旧 core 不认此字段会忽略——界面靠 health.chatScope
 * 明说降级，health.chatTools 表示真工具环可用） */
export interface ChatScope { mcp: string[]; skills: string[] }

/** 读流与停止信号赛跑：WebView 里 fetch abort 偶有迟滞，
 * 停止必须立刻返回，不能等下一帧/工具跑完。 */
async function readWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (!signal) return reader.read();
  if (signal.aborted) {
    void reader.cancel().catch(() => {});
    const e = new Error('已停止生成'); e.name = 'AbortError'; throw e;
  }
  return Promise.race([
    reader.read(),
    new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        void reader.cancel().catch(() => {});
        const e = new Error('已停止生成'); e.name = 'AbortError'; reject(e);
      }, { once: true });
    }),
  ]);
}

export async function chatStream(args: {
  slot: string; sessionId: string; messages: ChatTurn[];
  scope?: ChatScope;
  /** 推理等级五档原样发后端（含中档），core 按厂商/模型
   * 映射成真参数；不再把极低/极高压成低/高、中档省略 */
  effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  /** false 时不注入长期记忆（模型对比隔离，避免记忆污染对比） */
  useMemory?: boolean;
  /** 使用领域 id（知识库检索注入范围，最多 8 个） */
  domains?: string[];
  role?: string;
  onDelta: (delta: string, full: string) => void;
  /** 模型 usage 真值回调（末帧到达）；没回调=上游没给，界面估算标注 */
  onUsage?: (u: ChatUsage) => void;
  /** 思索/工具流程事件（0.4.95 实时面板） */
  onEvent?: (e: ChatTraceEvent) => void;
  signal?: AbortSignal;
}): Promise<string> {
  let r: Response;
  try {
    r = await fetch('/api/chat', {
      method: 'POST',
      headers: headers({ method: 'POST' }),
      body: JSON.stringify({
        slot: args.slot, sessionId: args.sessionId, messages: args.messages,
        ...(args.scope ? { scope: args.scope } : {}),
        ...(args.effort ? { effort: args.effort } : {}),
        ...(args.useMemory === false ? { useMemory: false } : {}),
        ...(args.domains?.length ? { domains: args.domains } : {}),
        ...(args.role ? { role: args.role } : {}), ...(args.sessionId ? { sessionId: args.sessionId } : {}),
      }),
      signal: args.signal,
    });
  } catch (e) {
    const aborted = e instanceof Error && e.name === 'AbortError';
    if (!aborted) noteNetworkFailure();
    throw new ApiError(
      aborted
        ? '已停止生成'
        : '连不上本地服务（sidecar 未启动或端口不通），正在自动重连…',
      0,
      aborted ? 'aborted' : 'network',
    );
  }
  if (!r.ok) {
    const text = await r.text().catch(() => '');
    let d: unknown = null;
    try { d = JSON.parse(text); } catch { /* 非 JSON 错误体走原文片段 */ }
    const hint = hintOf(d);
    throw new ApiError(
      humanizeError(hint || `模型调用失败 ${r.status}`, r.status)
        // 已有人话 hint 就不再把原始 JSON 糊在后面重复一遍
        + (!hint && text.trim() ? `：${text.trim().slice(0, 120)}` : ''),
      r.status,
      (d as { reason?: string } | null)?.reason,
      undefined,
      d ?? undefined,
    );
  }
  noteReachable();
  // 200 但回 JSON（非流式错误/聚合响应）：别当 SSE 空流吞掉
  if ((r.headers.get('content-type') ?? '').includes('application/json')) {
    const d = (await r.json().catch(() => null)) as Record<string, unknown> | null;
    if (!d || d.ok === false || d.error != null) {
      throw new ApiError(humanizeError(hintOf(d) || '模型调用失败', 502), 502);
    }
    const choices = d.choices as
      | { message?: { content?: unknown } }[] | undefined;
    const text = deltaText(choices?.[0]?.message?.content)
      || (typeof d.content === 'string' ? d.content : '');
    if (text) args.onDelta(text, text);
    const u = parseUsage(d.usage);
    if (u) args.onUsage?.(u);
    return text;
  }
  if (!r.body) throw new ApiError('模型没有返回内容流，检查模型配置后重试', 502);

  const reader = r.body.getReader();
  const dec = new TextDecoder();
  const parser = createChatSseParser(args.onDelta, args.onUsage, args.onEvent);
  try {
    for (;;) {
      const { done, value } = await readWithAbort(reader, args.signal);
      if (done) break;
      parser.push(dec.decode(value, { stream: true }));
      if (parser.done) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    parser.push(dec.decode());
  } catch (e) {
    if (e instanceof ApiError) throw e;
    // 读流中途断开/被中止：人话 + 保留已收到部分，不抛裸 TypeError
    const aborted = e instanceof Error && e.name === 'AbortError';
    if (!aborted) noteNetworkFailure();
    throw new ApiError(
      aborted
        ? '已停止生成'
        : '模型回复中途断开（连接中断），已收到的部分在上方，重新发送可续问',
      0,
      aborted ? 'aborted' : 'network',
      parser.full || undefined,
    );
  }
  return parser.finish();
}

// ---------- 提供商添加/编辑/删除 + 拉取模型 ----------

/**
 * 保存提供商（添加与编辑同一接口，id 冲突即更新）。
 * sidecar 口径：apiKey 留空保留旧密钥尾号；baseUrl 留空保留旧地址；
 * models 全量覆盖，调用方必须传完整列表。密钥只进本地凭据文件。
 */
export async function saveProvider(args: {
  id: string; name?: string; baseUrl?: string; models: string[];
  apiKey?: string; custom?: boolean;
}): Promise<{ keyStored: boolean }> {
  return post('/api/providers', {
    id: args.id,
    name: args.name || args.id,
    baseUrl: args.baseUrl?.trim() || '',
    models: args.models,
    apiKey: args.apiKey?.trim() || '',
    custom: !!args.custom,
  });
}

export async function deleteProvider(id: string): Promise<void> {
  await api(`/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/**
 * 拉取模型列表（sidecar 代理 /models，解决 CORS）。
 * 传 providerId 时用已存地址+密钥；传 baseUrl/apiKey 时用表单当前值试拉。
 */
export async function fetchModels(args: {
  providerId?: string; baseUrl?: string; apiKey?: string;
}): Promise<string[]> {
  const d = await post<{ models: string[] }>('/api/models/fetch', {
    providerId: args.providerId || undefined,
    baseUrl: args.baseUrl?.trim() || undefined,
    apiKey: args.apiKey?.trim() || undefined,
  }, 70_000);
  return (d.models ?? []).map(str).filter(Boolean);
}

/**
 * 测试连接：sidecar 真发请求验密钥/地址（拉 /models），成功报模型数
 * 与延迟并带回模型列表供勾选；失败抛 ApiError，hint 是人话原因
 * （密钥错/地址错/网络/限流）。传 model 时额外校验该模型是否存在。
 */
export async function testProvider(args: {
  providerId?: string; baseUrl?: string; apiKey?: string; model?: string;
}): Promise<{ models: string[]; modelCount: number; latencyMs: number; hint: string }> {
  const d = await post<{
    models: string[]; modelCount: number; latencyMs: number; hint: string;
  }>('/api/providers/test', {
    providerId: args.providerId || undefined,
    baseUrl: args.baseUrl?.trim() || undefined,
    apiKey: args.apiKey?.trim() || undefined,
    model: args.model?.trim() || undefined,
  }, 70_000);
  return {
    models: (d.models ?? []).map(str).filter(Boolean),
    modelCount: d.modelCount ?? (d.models ?? []).length,
    latencyMs: d.latencyMs ?? 0,
    hint: d.hint || '连接成功',
  };
}

// ---------- 远程 embedding（记忆语义检索；密钥复用提供商的） ----------

export interface EmbeddingConfig {
  configured: boolean; provider: string; model: string;
  envOverride: boolean; hint: string;
}

export async function getEmbeddingConfig(): Promise<EmbeddingConfig> {
  const d = await api<Partial<EmbeddingConfig>>('/api/embedding/config');
  return {
    configured: !!d.configured, provider: str(d.provider),
    model: str(d.model), envOverride: !!d.envOverride, hint: str(d.hint),
  };
}

/** 保存 embedding 配置；provider/model 同填同清（清空=停用远程，
 * 回本地哈希向量）。提供商未添加时后端明说拒绝。 */
export async function saveEmbeddingConfig(args: {
  provider: string; model: string;
}): Promise<EmbeddingConfig & { hint: string }> {
  const d = await post<Partial<EmbeddingConfig>>('/api/embedding/config', {
    provider: args.provider.trim(), model: args.model.trim(),
  });
  return {
    configured: !!d.configured, provider: str(d.provider),
    model: str(d.model), envOverride: !!d.envOverride,
    hint: str(d.hint) || 'embedding 配置已保存',
  };
}

/** 测试 embedding：后端真调 /embeddings 一条短文本，成功报维度；
 * 没配/调不通抛 ApiError 人话原因，不拿本地向量冒充。 */
export async function testEmbedding(args: {
  provider?: string; model?: string;
} = {}): Promise<{ dimension: number; latencyMs: number; hint: string }> {
  const d = await post<{ dimension: number; latencyMs: number; hint: string }>(
    '/api/embedding/test', {
      provider: args.provider?.trim() || undefined,
      model: args.model?.trim() || undefined,
    }, 70_000);
  return {
    dimension: d.dimension ?? 0, latencyMs: d.latencyMs ?? 0,
    hint: d.hint || 'embedding 连通',
  };
}

// ---------- 账号（邮箱注册/登录，账号落 sidecar SQLite） ----------

/** 发注册验证码；发信通道未配置时抛 ApiError(reason=mail_not_configured) */
export async function sendAuthCode(email: string): Promise<void> {
  await post('/api/auth/send-code', { email: email.trim().toLowerCase() }, 70_000);
}

/**
 * 注册。邮箱验证码强制校验，不降级绕过；未配发信时 sidecar 拒绝
 * （reason=mail_not_configured），界面引导去设置 → 账号配发信。
 */
export async function registerAccount(args: {
  email: string; password: string; code?: string;
}): Promise<{ email: string; codeVerified: boolean }> {
  const d = await post<{ email: string; codeVerified?: boolean }>(
    '/api/auth/register',
    { email: args.email.trim().toLowerCase(), password: args.password, code: args.code?.trim() || '' },
  );
  return { email: d.email, codeVerified: !!d.codeVerified };
}

export async function loginAccount(args: {
  email: string; password: string;
}): Promise<{ email: string }> {
  const d = await post<{ email: string }>('/api/auth/login', {
    email: args.email.trim().toLowerCase(), password: args.password,
  });
  return { email: d.email };
}

// ---------- 发信通道（SMTP；服务器预填，只填邮箱+授权码） ----------

export async function getMailConfig(): Promise<MailConfig> {
  const d = await api<Partial<MailConfig>>('/api/mail/config');
  return {
    configured: !!d.configured,
    host: str(d.host) || 'smtp.qq.com',
    port: num(d.port) || 465,
    user: str(d.user), from: str(d.from), hint: str(d.hint),
  };
}

/** 保存发信配置；授权码留空且邮箱未变时 sidecar 保留旧授权码 */
export async function saveMailConfig(args: {
  user: string; pass?: string;
}): Promise<string> {
  const d = await post<{ hint?: string }>('/api/mail/config', {
    user: args.user.trim(), pass: args.pass || '',
  });
  return str(d.hint) || '发信配置已保存';
}

export async function testMail(to?: string): Promise<string> {
  const d = await post<{ hint?: string }>('/api/mail/test', { to: to?.trim() || undefined }, 70_000);
  return str(d.hint) || '测试邮件已发送';
}

// ---------- 插件 / Skill / MCP（连接器） ----------

export async function listPlugins(): Promise<PluginInfo[]> {
  const d = await api<{ plugins: Row[] }>('/api/plugins');
  return (d.plugins ?? []).map((r) => ({
    name: str(r.name), version: str(r.version),
    enabled: !!num(r.enabled), installedAt: num(r.installed_at),
    category: str(r.category), source: str(r.source),
    scope: Array.isArray(r.scope)
      ? (r.scope as unknown[]).map((x) => str(x)).filter(Boolean)
      : null,
    installDir: str(r.install_dir ?? r.installDir),
    // 列表可能不带 hasClient：带了才填，没带留 undefined 走 client 接口探测
    hasClient: typeof (r.hasClient ?? r.has_client) === 'boolean'
      ? (r.hasClient ?? r.has_client) as boolean
      : undefined,
  }));
}

/**
 * 登记插件（manifest 须含 dsh.bundle，否则后端拒绝并说明）。
 * category/source 一并落库：分类筛选与来源回溯走落库字段。
 */
export async function installPlugin(
  manifest: Record<string, unknown>,
  meta?: { category?: string; source?: string },
): Promise<string> {
  const d = await post<{ name: string }>('/api/plugins', {
    manifest,
    category: meta?.category || undefined,
    source: meta?.source || undefined,
  });
  return d.name;
}

/** 设置插件作用域白名单（null = 全部对话，数组 = 仅这些对话） */
export async function setPluginScope(
  name: string, scope: string[] | null,
): Promise<void> {
  await api(`/api/plugins/${encodeURIComponent(name)}`, {
    method: 'PATCH', body: JSON.stringify({ scope }),
  });
}

export async function deletePlugin(name: string): Promise<void> {
  await api(`/api/plugins/${encodeURIComponent(name)}`, { method: 'DELETE' });
}

/** 在 vm 沙箱里真加载插件代码，返回它注册的工具（验证插件能不能跑） */
export async function loadPluginCode(
  code: string,
): Promise<{ tools: { name: string; desc: string }[]; hint: string }> {
  const d = await post<{ tools?: { name: string; desc: string }[]; hint?: string }>(
    '/api/plugins/load', { code },
  );
  return { tools: d.tools ?? [], hint: str(d.hint) };
}

// ---------- 插件真下载导入 / 双面 UI client / profile ----------
// 后端真下载落盘校验（不再浏览器拉 package.json 登记级安装）；
// 错误体 { ok:false, hint } 由 api() 原样抛 ApiError，界面直接显示 hint。

export interface PluginToolRef { name: string; desc: string }

/** tools 可能是工具数组，也可能只是个数：统一成数组 + 计数，界面只认计数 */
function toToolRefs(v: unknown): { tools: PluginToolRef[]; toolCount: number } {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return { tools: [], toolCount: Math.max(0, Math.trunc(v)) };
  }
  if (!Array.isArray(v)) return { tools: [], toolCount: 0 };
  const tools = v.map((t) => (typeof t === 'string'
    ? { name: t, desc: '' }
    : {
      name: str((t as Row)?.name),
      desc: str((t as Row)?.desc ?? (t as Row)?.description),
    })).filter((t) => t.name);
  return { tools, toolCount: tools.length };
}

/** conflicts/skipped/logs 可能是字符串数组或对象数组：压成人话行 */
function toLines(v: unknown): string[] {
  if (typeof v === 'string') return v.trim() ? [v] : [];
  if (!Array.isArray(v)) return [];
  return v.map((x) => {
    if (typeof x === 'string') return x;
    if (x && typeof x === 'object') {
      const r = x as Row;
      const head = str(r.name ?? r.plugin ?? r.id);
      const tail = str(r.reason ?? r.hint ?? r.message ?? r.desc ?? r.detail);
      if (head || tail) return head && tail ? `${head}：${tail}` : head || tail;
      try { return JSON.stringify(x); } catch { return String(x); }
    }
    return str(x);
  }).filter(Boolean);
}

export interface PluginImportResult {
  name: string; version: string; source: string; installDir: string;
  /** 双面插件：包内带 client 界面入口 */
  hasClient: boolean;
  tools: PluginToolRef[];
  toolCount: number;
  /** npm 包完整性（integrity）校验结果；GitHub 导入无此字段 */
  integrityVerified?: boolean;
  /** 本次是否真下载了包（false = 本地已有，直接复用） */
  downloaded: boolean;
}

function toImportResult(d: Row): PluginImportResult {
  const { tools, toolCount } = toToolRefs(d.tools);
  return {
    name: str(d.name), version: str(d.version), source: str(d.source),
    installDir: str(d.installDir ?? d.install_dir),
    hasClient: d.hasClient === true,
    tools, toolCount,
    integrityVerified: typeof d.integrityVerified === 'boolean'
      ? d.integrityVerified : undefined,
    downloaded: typeof d.downloaded === 'boolean' ? d.downloaded : true,
  };
}

/**
 * 从 npm 真下载安装：spec 支持 name / @scope/name / name@版本。
 * 后端下载 tarball、验 integrity 与 dsh.bundle 后落盘登记；
 * 失败抛 ApiError，hint 是人话原因（包不存在/不是 DSH 插件/网络等）。
 */
export async function importPluginNpm(
  spec: string, category?: string,
): Promise<PluginImportResult> {
  return dedupeInflight(`plugin-npm:${spec.trim()}`, async () => {
    const d = await post<Row>('/api/plugins/import-npm', {
      spec: spec.trim(), category: category || undefined,
    }, 310_000);
    return toImportResult(d);
  });
}

/**
 * 从 GitHub 真下载安装：spec 形如 github:owner/repo#分支/tag/commit
 * （裸 owner/repo 后端同样认）。无 integrityVerified 字段。
 */
export async function importPluginGithub(
  spec: string, category?: string,
): Promise<PluginImportResult> {
  return dedupeInflight(`plugin-github:${spec.trim()}`, async () => {
    const d = await post<Row>('/api/plugins/import-github', {
      spec: spec.trim(), category: category || undefined,
    }, 310_000);
    return toImportResult(d);
  });
}

/**
 * 本地 .tgz 离线包真导入：文件字节真上传后端
 * （POST /api/plugins/import-tarball {dataBase64}，core
 * plugins.importTarball 真解包落盘登记），不再只在浏览器
 * 校验后登记 manifest（旧路径 install_dir 为空，插件界面/
 * 按 profile 加载全是坏的）。
 * 大小上限 60MB：sidecar import-tarball 请求体上限 90M 字符，
 * base64 膨胀 4/3，60MB 包编码后约 80M 字符仍在限内；
 * core 解包上限 64MB。超了先在前端人话拦下，不等后端报错。
 */
export const PLUGIN_TGZ_MAX_BYTES = 60 << 20;

export function validatePluginTarballFile(
  file: { name: string; size: number },
): void {
  if (!/\.(tgz|tar\.gz)$/i.test(file.name)) {
    throw new ApiError(
      `「${file.name}」不是离线包：请选择 .tgz / .tar.gz 文件`, 400);
  }
  if (file.size === 0) {
    throw new ApiError(`「${file.name}」是空文件，重新打包后再导入`, 400);
  }
  if (file.size > PLUGIN_TGZ_MAX_BYTES) {
    throw new ApiError(
      `离线包 ${(file.size / 1048576).toFixed(1)}MB 太大`
      + `（上限 ${PLUGIN_TGZ_MAX_BYTES >> 20}MB），`
      + '先精简包内文件（去掉 node_modules 等）再导入', 400);
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 32768) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 32768));
  }
  return btoa(bin);
}

/** 上传 tarball 字节真导入（本地目录打包后也走这条） */
export async function importPluginTarballBytes(
  bytes: Uint8Array, source: string, category?: string,
): Promise<PluginImportResult> {
  if (bytes.length === 0) throw new ApiError('离线包是空的', 400);
  if (bytes.length > PLUGIN_TGZ_MAX_BYTES) {
    throw new ApiError(
      `离线包过大（上限 ${PLUGIN_TGZ_MAX_BYTES >> 20}MB），`
      + '先精简包内文件（去掉 node_modules 等）再导入', 400);
  }
  // gzip 魔数先验：选错文件（zip/普通 tar）给人话，不等后端报错
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
    throw new ApiError(
      '这个文件不是 gzip 压缩的 .tgz（魔数不对），'
      + 'zip 包请先解压后用「本地插件文件夹」导入', 400);
  }
  const sample = [...bytes.subarray(0, 64), ...bytes.subarray(-64)]
    .reduce((h, b) => ((h * 31 + b) >>> 0), 7);
  return dedupeInflight(`plugin-tarball:${source}:${bytes.length}:${sample}`, async () => {
    const d = await post<Row>('/api/plugins/import-tarball', {
      dataBase64: bytesToBase64(bytes),
      source,
      category: category || undefined,
    }, 190_000);
    return toImportResult(d);
  });
}

export async function importPluginTarball(
  file: File, category?: string,
): Promise<PluginImportResult> {
  validatePluginTarballFile(file);
  const bytes = new Uint8Array(await file.arrayBuffer());
  return importPluginTarballBytes(bytes, `tarball:${file.name}`, category);
}

export interface PluginClientInfo {
  name: string; version: string;
  /** 是否带界面；false 时 code 为空，hint 说明原因 */
  hasClient: boolean;
  /** client 入口在包内的相对路径 */
  clientRel?: string;
  /** client 代码全文（module/exports 形，导出 apply(ctx)） */
  code?: string;
  hint?: string;
}

/** 取已安装插件的 client 界面代码；无界面/未安装时 hint 原样抛或随回包带回 */
export async function getPluginClient(name: string): Promise<PluginClientInfo> {
  const d = await api<Row>(`/api/plugins/${encodeURIComponent(name)}/client`);
  return {
    name: str(d.name) || name,
    version: str(d.version),
    hasClient: d.hasClient === true,
    clientRel: str(d.clientRel) || undefined,
    code: typeof d.code === 'string' && d.code ? d.code : undefined,
    hint: str(d.hint) || undefined,
  };
}

export interface PluginProfilePatch {
  name: string;
  disabled?: boolean;
  config?: Record<string, unknown>;
}
export interface PluginProfile {
  name: string;
  /** bundle（插件）按加载顺序排列的名字列表 */
  bundles: string[];
  patch: PluginProfilePatch[];
}

function toProfile(v: unknown): PluginProfile {
  const r = (v && typeof v === 'object' ? v : {}) as Row;
  const bundles = Array.isArray(r.bundles)
    ? r.bundles.map((b) => (typeof b === 'string'
      ? b : str((b as Row)?.name))).filter(Boolean)
    : [];
  const patch = Array.isArray(r.patch)
    ? r.patch.map((p) => {
      const e = (p && typeof p === 'object' ? p : {}) as Row;
      return {
        name: str(e.name),
        disabled: typeof e.disabled === 'boolean' ? e.disabled : undefined,
        config: (e.config && typeof e.config === 'object'
          && !Array.isArray(e.config))
          ? e.config as Record<string, unknown> : undefined,
      };
    }).filter((p) => p.name)
    : [];
  return { name: str(r.name) || 'memchain', bundles, patch };
}

export async function getPluginProfile(): Promise<PluginProfile> {
  const d = await api<{ profile: unknown }>('/api/plugins/profile');
  return toProfile(d.profile);
}

/** 保存 profile（PUT 与 GET 同形：{ profile: {...} }），返回落库后的 profile */
export async function putPluginProfile(
  profile: PluginProfile,
): Promise<PluginProfile> {
  const d = await api<{ profile?: unknown }>('/api/plugins/profile', {
    method: 'PUT', body: JSON.stringify({ profile }),
  });
  return d.profile ? toProfile(d.profile) : profile;
}

export interface PluginProfileLoadResult {
  loaded: {
    name: string;
    tools: PluginToolRef[];
    toolCount: number;
    logs: string[];
    /** 加载时执行了的副作用（effect）个数 */
    effectsRun: number;
  }[];
  /** 人话行：冲突说明 */
  conflicts: string[];
  /** 人话行：被跳过的 bundle 及原因 */
  skipped: string[];
}

/** 按当前 profile 的 bundles 顺序真加载插件，返回工具/冲突/跳过明细 */
export async function loadPluginProfile(): Promise<PluginProfileLoadResult> {
  const d = await post<Row>('/api/plugins/load-profile', {}, 310_000);
  const loaded = Array.isArray(d.loaded)
    ? d.loaded.map((x) => {
      const r = (x && typeof x === 'object' ? x : {}) as Row;
      const { tools, toolCount } = toToolRefs(r.tools);
      return {
        name: str(r.name), tools, toolCount,
        logs: toLines(r.logs),
        effectsRun: Array.isArray(r.effectsRun)
          ? r.effectsRun.length : num(r.effectsRun),
      };
    }).filter((x) => x.name)
    : [];
  return { loaded, conflicts: toLines(d.conflicts), skipped: toLines(d.skipped) };
}

export async function detectSkills(): Promise<{
  skills: SkillInfo[];
  scanned: { dir: string; source: string; found: number }[];
}> {
  // 真全盘检索（用户目录+各盘符）可能跑几十秒：超时放宽到
  // 130s（sidecar 120s、core 扫描预算 75s），默认 45s 会误杀
  const d = await api<{ skills: Row[]; scanned: Row[] }>('/api/skills/detect', { timeoutMs: 130_000 });
  return {
    skills: (d.skills ?? []).map(toSkill),
    scanned: (d.scanned ?? []).map((r) => ({
      dir: str(r.dir), source: str(r.source), found: num(r.found),
    })),
  };
}

export async function importSkills(path: string): Promise<SkillInfo[]> {
  const d = await post<{ skills: Row[] }>('/api/skills/import', { path: path.trim() });
  return (d.skills ?? []).map(toSkill);
}

function toSkill(r: Row): SkillInfo {
  return { name: str(r.name), desc: str(r.desc), path: str(r.path), source: str(r.source) };
}

export async function listMcpServers(): Promise<McpServer[]> {
  const d = await api<{ servers: Row[] }>('/api/mcp/servers');
  return (d.servers ?? []).map((r) => ({
    name: str(r.name), command: str(r.command),
    args: parseArr(r.args),
    env: (r.env && typeof r.env === 'object' && !Array.isArray(r.env))
      ? Object.fromEntries(Object.entries(r.env as Row).map(([k, v]) => [k, str(v)]))
      : {},
  }));
}

/**
 * 全量保存 MCP 配置。GET 回传的 env 是打码值（••••尾号）：
 * 保存前先扫一遍，任一 env 值还是打码串就人话拒绝、不发请求，
 * 防把已存的真实值覆盖成打码串（调用方应剔除未改动的打码
 * 值或让用户重填真值；sidecar 同口径拦截兜底）。
 */
export interface DiscoveredMcp {
  name: string; command: string; args: string[]; url: string;
  envKeys: string[]; source: string; configPath: string;
}

/** MCP 全盘检索：读各家 agent 配置（env 只回键名，值不回传）。 */
export async function discoverMcp(): Promise<DiscoveredMcp[]> {
  const d = await api<{ servers: Row[] }>('/api/mcp/discover');
  return (d.servers ?? []).map((r) => ({
    name: str(r.name), command: str(r.command), args: parseArr(r.args),
    url: str(r.url), envKeys: parseArr(r.envKeys),
    source: str(r.source), configPath: str(r.configPath),
  })).filter((x) => x.name);
}

export async function saveMcpServers(servers: McpServer[]): Promise<number> {
  for (const sv of servers) {
    for (const [k, v] of Object.entries(sv.env ?? {})) {
      if (typeof v === 'string' && /^••••/.test(v)) {
        throw new ApiError(
          `MCP「${sv.name}」的环境变量 ${k} 还是打码值，不能保存：`
          + '请重新填写真实值后再保存，直接保存会把已存的真实值覆盖掉',
          400);
      }
    }
  }
  const d = await api<{ count: number }>('/api/mcp/servers', {
    method: 'PUT', body: JSON.stringify({ servers }),
  });
  return num(d.count);
}

/** 真启动 MCP 服务器做 initialize 握手，成功返回 sidecar 的连接信息 */
export async function testMcpServer(sv: McpServer): Promise<string> {
  const d = await post<{ hint?: string }>('/api/mcp/test', sv, 70_000);
  return str(d.hint) || '连接成功';
}

// ---------- 团队协作（局域网：队长建房，成员凭邀请码同步） ----------

/**
 * 成员填写的队长机地址规范化。纯逻辑真值与单测在 Rust
 * memchain-team lan::normalize_captain_url，前端镜像单份
 * 实现在 teamCollab.normalizeCaptainUrl（归约层转让校验
 * 共用），此处 re-export 保持既有调用口径：只填 IP:端口
 * 补 http://、只填 IP 补默认端口 17890（https 不补）、尾
 * 斜杠与路径剥到 origin、非 http(s)/带账号密码/含空白/
 * 端口越界/主机名标签非法/纯数字主机非合法 IPv4 回 null。
 */
export { normalizeCaptainUrl };

/** 同步/镜像前先规范化队长地址，填错在本机就拦下人话提示，
 * 不拿坏地址去连队长机等超时 */
function mustCaptainUrl(raw: string): string {
  const url = normalizeCaptainUrl(raw);
  if (!url) {
    throw new ApiError(
      '队长机地址不对：填队长给的地址，如 http://192.168.1.5:17890', 400);
  }
  return url;
}

export interface TeamLanAddress {
  name: string; address: string; url: string;
  /** 虚拟网卡地址（成员多半连不上，界面标注备选） */
  virtual: boolean;
}
export interface TeamLanInfo {
  port: number; urls: string[]; addresses: TeamLanAddress[];
  /** 查不到地址时 sidecar 给的 ipconfig 手查指引；有地址时为空串 */
  hint: string;
}

/** 队长侧：本机局域网地址（sidecar 读网卡，urls 带实际端口） */
export async function teamLanAddress(): Promise<TeamLanInfo> {
  const d = await api<{
    port?: number; urls?: string[];
    addresses?: TeamLanAddress[]; hint?: string;
  }>('/api/team/lan-address');
  const addresses = (d.addresses ?? []).map((a) => ({
    name: str(a.name), address: str(a.address), url: str(a.url),
    virtual: !!a.virtual,
  })).filter((a) => a.url);
  return {
    port: num(d.port),
    urls: (d.urls ?? []).map(str).filter(Boolean),
    addresses,
    hint: str(d.hint),
  };
}

/** 旧核心没有局域网搜索接口：404/405/501 都按「需更新核心」降级，
 * 界面据此优雅提示并停轮询，不把人话错误当故障刷屏。 */
export function isTeamDiscoverUnsupported(e: unknown): boolean {
  return e instanceof ApiError && [404, 405, 501, 503].includes(e.status);
}

/** 局域网搜索附近好友：GET /api/team/discover。
 * 返回 {peers:[{id,name,address,port,version,lastSeen}]}；
 * lastSeen 兼容秒/毫秒/ISO 字符串，统一归一为毫秒；
 * 按 id（无 id 按地址:端口）去重，lastSeen 新的在前。 */
export interface TeamDiscoverSelf { id: string; address: string; port: number }
export async function teamDiscover(name = ''): Promise<{
  peers: TeamDiscoverPeer[]; hint: string; self: TeamDiscoverSelf;
}> {
  const d = await api<{ peers?: unknown[]; hint?: unknown; self?: Row }>(
    `/api/team/discover${name.trim() ? `?name=${encodeURIComponent(name.trim())}` : ''}`, {
    timeoutMs: 8_000,
  });
  const byKey = new Map<string, TeamDiscoverPeer>();
  for (const raw of Array.isArray(d.peers) ? d.peers : []) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Row;
    const address = str(r.address).trim();
    const port = Math.trunc(num(r.port)) || 17890;
    const id = str(r.id).trim();
    if (!address && !id) continue;
    let lastSeen = 0;
    if (typeof r.lastSeen === 'string') {
      const parsed = Date.parse(r.lastSeen);
      lastSeen = Number.isFinite(parsed) ? parsed : num(r.lastSeen);
    } else lastSeen = num(r.lastSeen);
    if (lastSeen > 0 && lastSeen < 1e12) lastSeen *= 1000; // 秒 -> 毫秒
    const peer: TeamDiscoverPeer = {
      id, name: str(r.name).trim() || address || id,
      address, port, version: str(r.version).trim(), lastSeen,
      // 房间码指纹（sha256 前 16 hex）：只填码查找加入比对用
      roomHash: str(r.roomHash).trim().toLowerCase() || undefined,
    };
    const key = id || `${address}:${port}`;
    const prev = byKey.get(key);
    if (!prev || peer.lastSeen >= prev.lastSeen) byKey.set(key, peer);
  }
  // self 是本机发现身份：界面据此准确识别「本机」peer，
  // 不再靠 memberId（另一套 id）/队长地址猜（成员侧猜不到）
  const selfRaw = (d.self && typeof d.self === 'object') ? d.self : {};
  return {
    peers: [...byKey.values()].sort((a, b) => b.lastSeen - a.lastSeen),
    hint: str(d.hint),
    self: {
      id: str(selfRaw.id).trim(),
      address: str(selfRaw.address).trim(),
      port: Math.trunc(num(selfRaw.port)) || 17890,
    },
  };
}

/** 好友直邀：把房间邀请发到好友忆链收件箱（对方点接受才进房）。
 * 旧核心无此接口回 503，调用方退回复制邀请。 */
export async function teamInviteSend(args: {
  toUrl: string; fromName: string; captainUrl: string; code: string;
  expectedPeerId?: string;
}): Promise<{ acked: boolean; queued: boolean; hint: string }> {
  const d = await post<{ acked?: boolean; queued?: boolean; hint?: string }>(
    '/api/team/invite-send', {
      toUrl: mustCaptainUrl(args.toUrl), fromName: args.fromName,
      captainUrl: mustCaptainUrl(args.captainUrl), code: args.code.trim(),
      expectedPeerId: args.expectedPeerId || undefined,
    });
  return { acked: d.acked === true, queued: d.queued === true, hint: str(d.hint) };
}

/** 本机待处理直邀列表（过期 core 已清）。 */
export async function teamInvites(): Promise<TeamInvite[]> {
  const d = await api<{ invites?: unknown[] }>('/api/team/invites', {
    timeoutMs: 8_000,
  });
  return (Array.isArray(d.invites) ? d.invites : [])
    .filter((x): x is Row => !!x && typeof x === 'object')
    .map((r) => ({
      id: str(r.id), fromName: str(r.fromName) || '队友',
      captainUrl: str(r.captainUrl),
      code: normalizeTeamCode(str(r.code)),
      at: num(r.at), expiresAt: num(r.expiresAt),
      hostMismatch: r.hostMismatch === true,
    }))
    .filter((i) => i.id && i.captainUrl && isValidTeamCode(i.code));
}

export async function teamInviteDismiss(id: string): Promise<void> {
  await post('/api/team/invites/dismiss', { id });
}

// ---- 好友系统（0.4.70，sidecar 传输层）：申请/同意/私信 ----
// peerId 与发现 id 同套；旧 sidecar 无此接口回 404，界面明说
// 更新后可用，不假装已发送。
export interface TeamFriendState {
  selfId: string;
  friends: { peerId: string; name: string; address: string; at: number }[];
  requestsIn: { id: string; fromPeerId: string; fromName: string;
    address: string; at: number }[];
  requestsOut: { toPeerId: string; toName: string; address: string;
    at: number }[];
  unread: Record<string, number>;
  lastDm: Record<string, { text: string; at: number; from: string }>;
  dms?: { id: string; from: 'me' | 'peer'; text: string; at: number;
    read: boolean }[];
}
export async function teamFriendsState(
  peerId?: string,
): Promise<TeamFriendState> {
  const d = await api<TeamFriendState>(
    `/api/team/friends-state${peerId
      ? `?peerId=${encodeURIComponent(peerId)}` : ''}`,
    { timeoutMs: 8_000 });
  return {
    selfId: str(d.selfId),
    friends: Array.isArray(d.friends) ? d.friends : [],
    requestsIn: Array.isArray(d.requestsIn) ? d.requestsIn : [],
    requestsOut: Array.isArray(d.requestsOut) ? d.requestsOut : [],
    unread: d.unread && typeof d.unread === 'object' ? d.unread : {},
    lastDm: d.lastDm && typeof d.lastDm === 'object' ? d.lastDm : {},
    dms: Array.isArray(d.dms) ? d.dms : undefined,
  };
}
export async function teamFriendRequestSend(args: {
  toUrl: string; toPeerId?: string; toName: string;
  fromName: string; myPeerId?: string;
}): Promise<{ already?: boolean; mutual?: boolean; pending?: boolean }> {
  return post('/api/team/friend-request-send', {
    toUrl: mustCaptainUrl(args.toUrl), toPeerId: args.toPeerId || '',
    toName: args.toName, fromName: args.fromName,
    myPeerId: args.myPeerId || '',
  }, 15_000);
}
export async function teamFriendRequestDecide(args: {
  id: string; accept: boolean; myPeerId?: string; myName: string;
}): Promise<{ accepted: boolean; peerId: string; name: string;
  address: string; warn?: string }> {
  return post('/api/team/friend-request-decide', {
    id: args.id, accept: args.accept,
    myPeerId: args.myPeerId || '', myName: args.myName,
  }, 15_000);
}
export async function teamFriendDmSend(args: {
  peerId: string; address?: string; text: string;
  fromName: string; myPeerId?: string;
}): Promise<void> {
  await post('/api/team/friend-dm-send', {
    peerId: args.peerId,
    address: args.address ? mustCaptainUrl(args.address) : '',
    text: args.text, fromName: args.fromName,
    myPeerId: args.myPeerId || '',
  }, 15_000);
}
export async function teamFriendDmRead(peerId: string): Promise<void> {
  await post('/api/team/friend-dm-read', { peerId });
}
export async function teamFriendRemove(peerId: string): Promise<void> {
  await post('/api/team/friend-remove', { peerId });
}

// ---- 队长分配模型中转（0.4.71，sidecar 传输层）----
// 队长选自己已配置模型分配给没配模型的队友：队友确认后
// 对话经队长机中转，密钥只留在队长机，队友只见模型名与
// 来源「队长分配」。slot 口径「team-relay / 模型名」。
export const TEAM_RELAY_SLOT_PREFIX = 'team-relay / ';
export interface TeamRelayGrant {
  id: string; roomCode: string; memberId: string;
  memberName: string; providerName: string; model: string;
  status: 'pending' | 'accepted' | 'revoked' | 'declined';
  usage: { calls: number; prompt: number; reply: number;
    total: number; lastAt: number };
  createdAt: number; acceptedAt: number;
  kind?: 'relay' | 'super'; models?: SuperModelInfo[];
  revokedModels?: string[]; sessionId?: string;
  sessionTitle?: string;
}
export interface TeamRelayIncoming {
  id: string; roomCode: string; captainName: string;
  providerName: string; model: string;
  status: 'pending' | 'accepted' | 'revoked' | 'declined';
  at: number; kind?: 'relay' | 'super'; memberName?: string;
  sessionId?: string; sessionTitle?: string;
  /** 多模型授权：申请 id / 队友模型 slot / 队友 memberId */
  requestId?: string; slot?: string; memberId?: string;
}
export interface SuperModelInfo {
  slot: string; providerId: string; providerName: string;
  model: string;
}
export interface SuperAgentRequest {
  id: string; roomCode: string; captainName: string;
  sessionId: string; sessionTitle: string;
  status: 'pending' | 'accepted' | 'declined'; at: number;
  /** 申请者 memberId / 申请的全部模型 slot（空=申请全部） */
  requesterId?: string; models?: string[]; via?: string;
}
export interface SuperAgentOutgoing {
  id: string; roomCode: string; memberId: string;
  memberName: string; sessionId: string; sessionTitle: string;
  status: 'pending' | 'accepted' | 'declined' | 'failed';
  model: string; at: number;
  models?: string[]; grantedModels?: string[]; via?: string;
}
/** 房间事件载荷（super-request/response/revoke）：前端经
 * teamPush/teamPushRemote 发出，令牌只在密封回执里 */
export type SuperRoomPayload = Record<string, unknown>;
export interface TeamRelayState {
  grants: TeamRelayGrant[]; incoming: TeamRelayIncoming[];
  superRequests: SuperAgentRequest[];
  superOutgoing: SuperAgentOutgoing[];
}
export const TEAM_SUPER_SLOT_PREFIX = 'team-super / ';
export async function teamModelRelayState(): Promise<TeamRelayState> {
  const d = await api<TeamRelayState>('/api/team/model-relay-state',
    { timeoutMs: 8_000 });
  return {
    grants: Array.isArray(d.grants) ? d.grants : [],
    incoming: Array.isArray(d.incoming) ? d.incoming : [],
    superRequests: Array.isArray(d.superRequests) ? d.superRequests : [],
    superOutgoing: Array.isArray(d.superOutgoing) ? d.superOutgoing : [],
  };
}
export async function teamModelRelayGrantSend(args: {
  roomCode: string; memberId: string; memberName: string;
  toUrl: string; captainUrl: string; captainName: string;
  providerId: string; providerName: string; model: string;
}): Promise<TeamRelayGrant> {
  const d = await post<{ grant: TeamRelayGrant }>(
    '/api/team/model-relay-grant-send', {
      ...args,
      toUrl: mustCaptainUrl(args.toUrl),
      captainUrl: mustCaptainUrl(args.captainUrl),
    }, 15_000);
  return d.grant;
}
export async function teamModelRelayGrantRevoke(
  id: string,
): Promise<{ grant: TeamRelayGrant; warn?: string }> {
  return post('/api/team/model-relay-grant-revoke', { id }, 15_000);
}
export async function teamModelRelayOfferDecide(args: {
  id: string; accept: boolean;
}): Promise<{ status: string; incoming: TeamRelayIncoming }> {
  return post('/api/team/model-relay-offer-decide', args, 15_000);
}
// 超级智能体进房申请全部模型（2026-12-28）：只要队友在
// 房间里就能申请其全部模型（或勾选子集），不用 IP 添加/
// 先加好友。申请经房间事件传输（roomPayload 由调用方
// teamPush 发出），直发只是加速、地址可缺席；成员同意后
// 每模型一路 slot 进模型列表，经队员机中转密钥不出队员机。
const optCaptainUrl = (raw?: string): string =>
  raw && normalizeCaptainUrl(raw) ? mustCaptainUrl(raw) : '';
export async function teamSuperAgentRequestSend(args: {
  roomCode: string; memberId: string; memberName: string;
  toUrl?: string; captainUrl?: string; captainName: string;
  requesterId: string; models: string[];
  sessionId: string; sessionTitle: string;
}): Promise<{ request: SuperAgentOutgoing;
  roomPayload: SuperRoomPayload; directDelivered: boolean;
  warn?: string }> {
  return post('/api/team/super-agent-request-send', {
    ...args, toUrl: optCaptainUrl(args.toUrl),
    captainUrl: optCaptainUrl(args.captainUrl),
  }, 15_000);
}
export async function teamSuperAgentRequestFailed(
  id: string,
): Promise<void> {
  await post('/api/team/super-agent-request-failed', { id }, 8_000);
}
/** 房间 super-* 事件落账到本机 sidecar（申请弹窗/密封
 * 授权回执/撤销通知），发送者与目标在此再验一遍 */
export async function teamSuperRoomApply(args: {
  myId: string; roomCode: string; memberUrlHint?: string;
  event: { type: string; memberId?: string; payload?: unknown };
}): Promise<{ known: boolean; applied: boolean;
  status?: string; models?: string[]; hint?: string }> {
  return post('/api/team/super-agent-room-apply', {
    ...args, memberUrlHint: optCaptainUrl(args.memberUrlHint),
  }, 8_000);
}
export async function teamSuperAgentDecide(args: {
  id: string; accept: boolean; providerId?: string;
  providerName?: string; model?: string; memberUrl?: string;
  models?: SuperModelInfo[];
}): Promise<{ status: string; model?: string;
  models?: string[]; directDelivered?: boolean;
  roomPayload?: SuperRoomPayload; warn?: string;
  hint?: string }> {
  return post('/api/team/super-agent-decide', {
    ...args, memberUrl: optCaptainUrl(args.memberUrl),
  }, 15_000);
}

/** 好友探活：经本机 core 探对方忆链 sidecar（不走错码 pull，
 * 不触发对方邀请码限速）。地址非法抛错、连不上回 false。 */
export async function teamPingFriend(address: string): Promise<{
  online: boolean; identityId: string;
}> {
  const d = await post<{ online?: boolean; identityId?: string }>(
    '/api/team/ping-friend', { address: mustCaptainUrl(address) });
  return { online: d.online === true, identityId: str(d.identityId) };
}

export async function teamCreate(
  desiredCode?: string,
): Promise<{ code: string; hint: string }> {
  // 自定义房间码（可选，4-12 位字母数字连字符大写）；
  // 不填后端随机生成。填错本机先拦，不拿坏码去建房。
  const desired = desiredCode ? normalizeTeamCode(desiredCode) : '';
  if (desired && !isValidTeamCode(desired)) {
    throw new ApiError(
      '自定义房间码要 4-12 位字母、数字或连字符（如 TEAM-01）', 400);
  }
  // 双击建房只建一间：在途重复调用返回同一结果
  return dedupeInflight(`team-create:${desired}`, async () => {
    const d = await post<{ code: string; hint?: string }>(
      '/api/team/create', desired ? { desiredCode: desired } : {});
    return { code: normalizeTeamCode(str(d.code)), hint: str(d.hint) };
  });
}

/** 队长改房间码：旧码别名保留 10 分钟，队员经 room-code
 * 事件/pull.code 自动迁移，不掉线。回当前（新）码。 */
export async function teamChangeCode(
  code: string, newCode: string,
): Promise<{ code: string }> {
  const next = normalizeTeamCode(newCode);
  if (!isValidTeamCode(next)) {
    throw new ApiError(
      '新房间码要 4-12 位字母、数字或连字符（如 TEAM-01）', 400);
  }
  const d = await post<{ code?: string }>('/api/team/change-code', {
    code: normalizeTeamCode(code), newCode: next,
  });
  return { code: normalizeTeamCode(str(d.code)) || next };
}

export interface TeamPull {
  seq: number; members: string[];
  /** 房间当前码（队长改码后与请求用的旧码不同）：成员据此
   * 自动迁移 s.team.code。旧核心缺席。 */
  code?: string;
  /** 旧版黑名单字段（0.7.1 起恒空/缺席）：踢人只移出
   * 不拉黑、凭房间码可重进，界面不再读此字段 */
  banned?: string[];
  /** 队长机版本（第3轮 pull/join 下发；旧核心缺席，
   * 跨版本提示据此） */
  captainVersion?: string;
  events: TeamEvent[];
  /** since 之前的事件已被裁剪/序号重置：须全量重同步 */
  truncated?: boolean;
}

/** 队长侧：看本机房间增量事件。wait>0 长轮询挂起（sidecar
 * 有新事件立刻唤醒，毫秒级）；light 不带状态镜像大字段。 */
export async function teamPull(
  code: string, since = 0, wait = 0,
): Promise<TeamPull> {
  const d = await api<TeamPull>(
    `/api/team/pull?code=${encodeURIComponent(code)}&since=${since}`
      + `&wait=${Math.max(0, Math.trunc(wait))}&light=1`,
    { timeoutMs: Math.max(0, Math.trunc(wait)) + 15_000 },
  );
  return {
    seq: num(d.seq), members: (d.members ?? []).map(str),
    code: d.code ? normalizeTeamCode(str(d.code)) : undefined,
    banned: Array.isArray(d.banned) ? d.banned.map(str) : undefined,
    captainVersion: str(d.captainVersion) || undefined,
    events: d.events ?? [], truncated: !!d.truncated,
  };
}

/**
 * 成员侧：经本机 sidecar 连队长机同步。
 * 注意 sidecar 会把队长的前端状态镜像写入本机 kv（frontend-state），
 * 组件版不读该镜像做会话数据（会话走结构化接口），同步结果只用于
 * 确认连通、成员名单与事件序号，不冒充「工作区已镜像到本界面」。
 */
export async function teamSyncFrom(args: {
  captainUrl: string; code: string; since?: number;
}): Promise<TeamPull> {
  const d = await post<TeamPull>('/api/team/sync-from', {
    captainUrl: mustCaptainUrl(args.captainUrl),
    code: args.code.trim(), since: args.since ?? 0,
  });
  return {
    seq: num(d.seq), members: (d.members ?? []).map(str),
    code: d.code ? normalizeTeamCode(str(d.code)) : undefined,
    banned: Array.isArray(d.banned) ? d.banned.map(str) : undefined,
    captainVersion: str(d.captainVersion) || undefined,
    events: d.events ?? [], truncated: !!d.truncated,
  };
}

// ---------- 多智能体协同 ----------

export interface MultiResult {
  mode: string;
  /** mode 来源留痕（0.7.4）：请求 mode / 最终 mode / 来源 */
  requestedMode?: string; finalMode?: string; modeSource?: string;
  solvingContext?: boolean; coreVersion?: string;
  /** token 计量以 lane 累计为准（无 usage 时 aggTokens） */
  usage?: { prompt: number; reply: number; total: number;
    estimated: boolean; aggTokens?: number };
  steps: { agent: string; phase: string; text: string }[];
  final: string;
  /** 模型替补账本回传（每路状态/健康/实际模型），前端持久化 */
  failover?: {
    states: unknown[];
    health: Record<string, unknown>;
    actual: (string | null)[];
  };
}
/** 黑板结构化快照（sidecar super-board / Rust board 事件同口径；
 * seq 单调递增，0=渲染文本解析的兜底快照无序号） */
export interface BoardFact {
  id: number; text: string; source: string; evidence: string | null;
  refuted?: boolean; correctedBy?: number | null;
}
export interface BoardIntent {
  id: number; text: string; refs: number[]; source: string;
  eliminated: string | null; claimedBy: string | null;
  done: boolean; doneBy: string | null;
}
export interface BoardHint {
  id: number; text: string; source: string; absorbedBy: string | null;
}
export interface BoardSnapshot {
  seq: number; facts: BoardFact[]; intents: BoardIntent[];
  hints: BoardHint[]; rejected: string[];
  goal: { who: string; text: string; refs: number[] } | null;
}

/** 结构化 board 字段清洗：形状不对返回 null，调用方走文本兜底 */
export function normalizeBoard(raw: unknown): BoardSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.facts) || !Array.isArray(r.intents)) return null;
  const numArr = (v: unknown) => (Array.isArray(v) ? v.map(Number).filter(Number.isFinite) : []);
  const optStr = (v: unknown) => (v == null ? null : String(v));
  const g = r.goal as Record<string, unknown> | null | undefined;
  return {
    seq: Number(r.seq) || 0,
    facts: (r.facts as Record<string, unknown>[]).map((f) => ({
      id: Number(f.id) || 0, text: str(f.text), source: str(f.source),
      evidence: optStr(f.evidence), refuted: !!f.refuted,
      correctedBy: f.correctedBy == null ? null : Number(f.correctedBy),
    })),
    intents: (r.intents as Record<string, unknown>[]).map((it) => ({
      id: Number(it.id) || 0, text: str(it.text), refs: numArr(it.refs),
      source: str(it.source), eliminated: optStr(it.eliminated),
      claimedBy: optStr(it.claimedBy), done: !!it.done,
      doneBy: optStr(it.doneBy),
    })),
    hints: (Array.isArray(r.hints) ? r.hints as Record<string, unknown>[] : [])
      .map((h, i) => ({
        id: Number(h.id ?? i) || 0, text: str(h.text),
        source: str(h.source), absorbedBy: optStr(h.absorbedBy),
      })),
    rejected: Array.isArray(r.rejected) ? r.rejected.map(str) : [],
    goal: g && typeof g === 'object'
      ? { who: str(g.who), text: str(g.text), refs: numArr(g.refs) } : null,
  };
}

/** 旧 core / Rust 未带结构化字段时，解析 board 事件的 render
 * 文本（JS 与 Rust render 同格式）兜底成快照；正文恰以状态
 * 后缀结尾会被误剥，结构化字段到达后自动以结构化为准。 */
export function parseBoardRender(text: string): BoardSnapshot | null {
  if (!text || !text.includes('【黑板 fact-intent】')) return null;
  const facts: BoardFact[] = []; const intents: BoardIntent[] = [];
  const hints: BoardHint[] = []; const rejected: string[] = [];
  let goal: BoardSnapshot['goal'] = null;
  let section = '';
  for (const line of text.split('\n')) {
    if (line === '提示：') { section = 'hint'; continue; }
    if (line.startsWith('被拒（')) { section = 'rejected'; continue; }
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^F(\d+) \[([^\]]*)\] (.*)$/))) {
      let body = m[3]; let evidence: string | null = null;
      const ev = body.match(/^(.*) \| 证据：(.*)$/);
      if (ev) { body = ev[1]; evidence = ev[2]; }
      let refuted = false; let correctedBy: number | null = null;
      const cm = body.match(/^(.*)（已被 F(\d+) 纠错）$/);
      if (cm) { body = cm[1]; correctedBy = Number(cm[2]); }
      if (body.endsWith('（已证伪）')) { refuted = true; body = body.slice(0, -5); }
      if (body.endsWith('（缺证据）')) body = body.slice(0, -5);
      facts.push({ id: Number(m[1]), text: body, source: m[2], evidence, refuted, correctedBy });
    } else if ((m = line.match(/^I(\d+) \[([^\]→]*)→([^\]]*)\] (.*)$/))) {
      let body = m[4];
      let eliminated: string | null = null; let claimedBy: string | null = null;
      let done = false; let doneBy: string | null = null;
      let sm: RegExpMatchArray | null;
      if ((sm = body.match(/^(.*)（已淘汰：(.*)）$/))) { body = sm[1]; eliminated = sm[2]; }
      else if ((sm = body.match(/^(.*)（已完成：(.*)）$/))) { body = sm[1]; done = true; doneBy = sm[2] || null; }
      else if ((sm = body.match(/^(.*)（认领中：(.*)）$/))) { body = sm[1]; claimedBy = sm[2]; }
      intents.push({
        id: Number(m[1]), text: body, source: m[2],
        refs: m[3].split(',').map((x) => Number(x.replace(/^F/i, ''))).filter(Number.isFinite),
        eliminated, claimedBy, done, doneBy,
      });
    } else if ((m = line.match(/^目标已达成（([^，]*)，支撑 ([^）]*)）：(.*)$/))) {
      goal = { who: m[1], text: m[3],
        refs: m[2].split(',').map((x) => Number(x.replace(/^F/i, ''))).filter(Number.isFinite) };
    } else if (section === 'hint' && (m = line.match(/^- \[([^\]]*)\] (.*)$/))) {
      let body = m[2]; let absorbedBy: string | null = null;
      const am = body.match(/^(.*)（已由 (.*) 吸收）$/);
      if (am) { body = am[1]; absorbedBy = am[2]; }
      if (body.endsWith('（待吸收，下一轮必须吸收）')) body = body.slice(0, -13);
      hints.push({ id: hints.length, text: body, source: m[1], absorbedBy });
    } else if (section === 'rejected' && line.startsWith('- ')) {
      rejected.push(line.slice(2));
    }
  }
  if (!facts.length && !intents.length) return null;
  return { seq: 0, facts, intents, hints, rejected, goal };
}


/** 主+副商讨/分方向（sidecar 编排，mode=auto 按有无副智能体决定）。
 * 商讨按情况进行、不按轮数：durationMin 为商讨时长（分钟），
 * 到时或各方收敛（无新增分歧）提前停，主智能体汇总。 */
export interface DowngradeProposal {
  id: string;
  breakthroughPct: number;
  reasons: string[];
  options: { id: string; label: string }[];
  waitMs: number;
}
/** 降级提议四选项回传：用户点才执行；超时 sidecar 默认继续 */
export async function downgradeDecide(id: string, choice: string): Promise<boolean> {
  try {
    const r = await fetch('/api/multi/downgrade-decide', {
      method: 'POST', headers: headers({ method: 'POST' }),
      body: JSON.stringify({ id, choice }),
    });
    return r.ok;
  } catch { return false; }
}
export async function runMulti(args: {
  slots: string[]; task: string; durationMin: number; signal?: AbortSignal; role?: string; sessionId?: string;
  /** 人注入 Hint（逐条入黑板首轮吸收）与输出 token 预算熔断 */
  hints?: string[]; tokenBudget?: number;
  /** auto=默认分工并行执行（明确商讨才商讨）；execute/discuss 显式指定 */
  mode?: 'auto' | 'execute' | 'discuss';
  /** 会话解题上下文信号（附件/解题历史）：续聊「继续」
   *  不丢解题语境，后端据此纠正商讨→执行并留痕 */
  solvingContext?: boolean; solvingContextReasons?: string[];
  /** 使用领域：知识库注入多智能体商讨推理链 */
  domains?: string[];
  /** 推理等级五档：主/副每一路都带，与普通对话同口径 */
  effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
  /** 每路替补链（与 slots 对齐，只含替补顺序）+ 替补状态/健康账 */
  chains?: string[][];
  failover?: { states: unknown[]; health: Record<string, unknown> };
  onEvent?: (text: string, kind?: string, agent?: string,
    narration?: import('./narration').NarrationSnapshot) => void;
  /** 黑板快照实时回调（kind=board，不进 trace 文本流） */
  onBoard?: (board: BoardSnapshot) => void;
  /** 降级提议弹窗（多信号全满足才发）：四选项+突破度，用户点才执行 */
  onDowngradeProposal?: (p: DowngradeProposal) => void;
}): Promise<MultiResult> {
  // 模型可重复（同一模型配多个智能体是允许的）；只去空白。
  // 时长夹到 1..120 分钟（缺省 30）；同任务在途重复提交只跑一次
  const slots = args.slots.map((x) => x.trim()).filter(Boolean);
  if (!slots.length) {
    throw new ApiError('多智能体还没选模型：先给主智能体选一个', 400);
  }
  const durationMin = Math.min(120, Math.max(1, Math.trunc(args.durationMin) || 30));
  const run = async () => {
      // 0.4.97 SSE 进度：每路事件实时回调，终局 multi_result
      laneRateReset();
      // SLC 条聚合 tok/s：lane-rate 累计帧的增量实时报入，
      // 多路并行时顶部数字是各路之和，不等全部跑完才跳
      const lanePrev = new Map<string, number>();
      let laneAggTokens = 0;
      let laneEstimated = false;
      const r = await fetch('/api/multi', { method: 'POST', signal: args.signal,
        headers: headers({ method: 'POST' }),
        body: JSON.stringify({ slots, task: args.task, durationMin, mode: args.mode ?? 'auto', ...(args.solvingContext !== undefined ? { solvingContext: args.solvingContext, solvingContextReasons: args.solvingContextReasons ?? [] } : {}), ...(args.chains ? { chains: args.chains } : {}), ...(args.failover ? { failover: args.failover } : {}), ...(args.hints?.length ? { hints: args.hints } : {}), ...(args.tokenBudget !== undefined ? { tokenBudget: args.tokenBudget } : {}), ...(args.effort ? { effort: args.effort } : {}), ...(args.domains?.length ? { domains: args.domains } : {}), ...(args.role ? { role: args.role } : {}), ...(args.sessionId ? { sessionId: args.sessionId } : {}) }) });
      if (!r.ok || !r.body) {
        // 409 去重等 JSON 错误带 hint 人话，不吞成状态码
        let hint = '';
        try { hint = str((await r.clone().json())?.hint); } catch { /* 非 JSON */ }
        throw new ApiError(hint || `多智能体请求失败 ${r.status}`, r.status);
      }
      const reader = r.body.getReader(); const dec = new TextDecoder();
      let buf = ''; let result: MultiResult | null = null;
      for (;;) { const { done, value } = await readWithAbort(reader, args.signal); if (done) break;
        buf += dec.decode(value, { stream: true });
        let i; while ((i = buf.indexOf('\n\n')) >= 0) { const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          const line = frame.split('\n').find((x) => x.startsWith('data:')); if (!line) continue;
          const data = line.slice(5).trim(); if (data === '[DONE]') continue;
          try { const j = JSON.parse(data);
            // 黑板快照：结构化 board 优先，旧 core 只有 render
            // 文本时解析兜底；不进 trace，控制台节点实时更新
            if (j.memchain_event?.kind === 'board') {
              const e = j.memchain_event;
              const b = normalizeBoard(e.board)
                ?? parseBoardRender(String(e.text ?? ''));
              if (b) args.onBoard?.(b);
            // 聚合速率表：lane-rate 帧推总线（不进 trace 文本流防刷屏）
            } else if (j.memchain_event?.kind === 'lane-rate') {
              const e = j.memchain_event;
              const lane = String(e.agent ?? '');
              const tokens = Number(e.tokens) || 0;
              laneAggTokens = Math.max(laneAggTokens,
                Number(e.aggTokens) || 0);
              if (e.estimated) laneEstimated = true;
              laneRatePush({ lane, model: String(e.model ?? ''),
                tokens, estimated: !!e.estimated,
                aggTokens: Number(e.aggTokens) || 0,
                done: !!e.done, failed: !!e.failed,
                phase: String(e.phase ?? ''),
                reasoningTokens: Number(e.reasoningTokens) || 0,
                toolMs: Number(e.toolMs) || 0,
                modelMs: Number(e.modelMs) || 0 });
              // 同一份增量报 SLC 条聚合：顶部 tok/s 与速率表
              // 同源实时（不再结束后闪一个事后平均双口径）
              const prev = lanePrev.get(lane) ?? 0;
              if (tokens > prev) reportTokens(tokens - prev);
              lanePrev.set(lane, Math.max(prev, tokens));
            } else if (j.memchain_event?.kind === 'downgrade-proposal') {
              const e = j.memchain_event;
              args.onDowngradeProposal?.({
                id: String(e.id ?? ''),
                breakthroughPct: Number(e.breakthroughPct) || 0,
                reasons: Array.isArray(e.reasons) ? e.reasons.map(String) : [],
                options: Array.isArray(e.options) ? e.options : [],
                waitMs: Number(e.waitMs) || 60000,
              });
              if (e.text) args.onEvent?.(String(e.text), 'downgrade-proposal', '', undefined);
            } else if (j.memchain_event?.text) args.onEvent?.(String(j.memchain_event.text), String(j.memchain_event.kind ?? 'info'), String(j.memchain_event.agent ?? ''), j.memchain_event.narration);
            if (j.multi_result) result = j.multi_result;
            if (j.error?.message) throw new ApiError(String(j.error.message), 0);
          } catch (e) { if (e instanceof ApiError) throw e; }
        } }
      if (!result) throw new ApiError('多智能体没有返回结果（连接中断）', 0);
      const d = result as MultiResult;
      // token 计量对齐：usage 以 lane 累计为准，无 usage
      // 时用 lane-rate aggTokens/各路之和，不再汇总 0
      const laneTotal = Math.max(laneAggTokens,
        [...lanePrev.values()].reduce((a, n) => a + n, 0));
      const du = d.usage;
      const usage = laneTotal > (du?.reply ?? 0)
        ? { prompt: du?.prompt ?? 0, reply: laneTotal,
            total: Math.max(du?.total ?? 0, (du?.prompt ?? 0) + laneTotal),
            estimated: du ? du.estimated : laneEstimated,
            aggTokens: laneTotal }
        : du ? { ...du, aggTokens: du.aggTokens ?? laneTotal }
        : laneTotal > 0
          ? { prompt: 0, reply: laneTotal, total: laneTotal,
              estimated: laneEstimated, aggTokens: laneTotal }
          : undefined;
      return { mode: str(d.mode), steps: d.steps ?? [], final: str(d.final),
        requestedMode: d.requestedMode ?? args.mode ?? 'auto',
        finalMode: d.finalMode ?? str(d.mode),
        modeSource: d.modeSource ?? 'request',
        solvingContext: d.solvingContext ?? args.solvingContext ?? false,
        coreVersion: d.coreVersion,
        ...(usage ? { usage } : {}),
        ...(d.failover ? { failover: d.failover } : {}) };
  };
  // 带停止信号时不去重：停掉后同任务重发必须真重跑
  try { return await run(); } catch (e) {
    if (args.signal?.aborted || (e instanceof Error && e.name === 'AbortError'))
      throw new ApiError('已停止生成', 0, 'aborted');
    throw e;
  }
}

// ---------- 更新（关于页：检查/应用/通道/更新源，sidecar 已有接口） ----------

export interface UpdateCheck {
  current: string; latest?: string; hasUpdate: boolean;
  channel?: string; hint?: string;
  /** 大改需重装（小更新恒 false，静默热更新不弹窗） */
  needsReinstall?: boolean;
  installer?: { version: string; url: string; notes: string } | null;
  shellVersion?: string;
}
export async function checkUpdate(): Promise<UpdateCheck> {
  const d = await api<UpdateCheck>('/api/update/check', { timeoutMs: 30_000 });
  return { ...d, current: str(d.current), hasUpdate: !!d.hasUpdate };
}

/**
 * 大改安装包：后端下载并启动安装（POST /api/update/installer，
 * core op update.installer，只认 manifest 同步的大改信息）。
 * 失败抛 ApiError，调用方兜底 window.open(installer.url)。
 */
export async function downloadInstaller(
  version: string,
): Promise<{
  hint: string; launched: boolean; path: string;
  silent: boolean; autoRestart: boolean;
}> {
  const d = await post<{
    hint?: string; launched?: boolean; path?: string;
    silent?: boolean; autoRestart?: boolean;
  }>(
    '/api/update/installer', { version }, 610_000,
  );
  return {
    hint: str(d.hint) || '已下载安装包并启动安装，按向导覆盖安装即可，数据保留',
    launched: !!d.launched,
    path: str(d.path),
    silent: !!d.silent,
    autoRestart: !!d.autoRestart,
  };
}

/** 安装包下载/安装进度（core 落文件、状态接口带回）；
 *  旧 core 无此字段 → null，界面走不确定进度条。 */
export interface InstallerProgress {
  version: string;
  phase: 'downloading' | 'verifying' | 'installing' | 'done' | 'failed';
  received: number;
  total: number | null;
  percent: number | null;
}
export async function applyUpdate(): Promise<string> {
  try {
    const d = await post<{ hint?: string }>(
      '/api/update/apply', { fromUrl: true }, 180_000);
    return str(d.hint) || '已更新，刷新页面即新版';
  } catch (e) {
    // 大改需重装：core 回 409 + needsReinstall/installer，拒绝热装。
    // 复用 App 已有监听 memchain:installer-update（detail 形状
    // { installer, current }，与手动检查更新派发一致）弹更新
    // 窗口；错误仍原样抛，调用方照常提示 hint。
    if (e instanceof ApiError && e.status === 409
      && e.data && typeof e.data === 'object'
      && (e.data as Row).needsReinstall
      && typeof window !== 'undefined') {
      const data = e.data as Row;
      window.dispatchEvent(new CustomEvent('memchain:installer-update', {
        detail: {
          installer: data.installer ?? null,
          current: typeof data.current === 'string'
            ? data.current
            : typeof data.shellVersion === 'string'
              ? data.shellVersion : undefined,
        },
      }));
    }
    throw e;
  }
}

/** 回滚到上一版（POST /api/update/rollback，sidecar 额度 180s）；
 *  无备份时抛 ApiError，hint 是人话原因 */
export async function rollbackUpdate(): Promise<string> {
  const d = await post<{ hint?: string }>('/api/update/rollback', {}, 190_000);
  return str(d.hint) || '已回滚到上一版，刷新页面即旧版';
}
export interface UpdateChannelInfo {
  channel: string; source: string; hint: string;
}
/** 读后端真通道/更新源（关于页挂载与 health 变化时同步，
 *  不靠挂载那一刻的 health 快照猜，health 晚到也不显示错通道） */
export async function getUpdateChannel(): Promise<UpdateChannelInfo> {
  const d = await api<{ channel?: string; source?: string }>(
    '/api/update/channel');
  return { channel: str(d.channel), source: str(d.source), hint: '' };
}
export async function setUpdateChannel(
  patch: { channel?: string; repo?: string },
): Promise<UpdateChannelInfo> {
  const d = await api<{ hint?: string; channel?: string; source?: string }>(
    '/api/update/channel', {
      method: 'PUT', body: JSON.stringify(patch),
    });
  return {
    channel: str(d.channel), source: str(d.source), hint: str(d.hint),
  };
}

/** 语音纠错：浏览器识别结果按上下文词表纠正（转写接口没通时回退路径） */
export async function correctVoiceText(args: {
  text: string; sessionId?: string | null; context?: string;
}): Promise<string> {
  const d = await post<{ text: string }>('/api/voice/correct', {
    text: args.text,
    sessionId: args.sessionId || undefined,
    context: args.context || undefined,
  });
  return str(d.text) || args.text;
}

// ---------- 回退 / 节点增删改（控制台图谱与回退按钮） ----------

/**
 * 回退截断：只保留前 keep 条消息，其余从 sidecar 删除（真删，刷新不回来）。
 * keep 由界面按「最后一条用户消息下标」算；返回实际删除条数。
 */
export async function truncateMessages(
  sessionId: string, keep: number,
): Promise<{ removed: number; remaining: number }> {
  const d = await api<{ removed: number; remaining: number }>(
    `/api/sessions/${encodeURIComponent(sessionId)}/messages?keep=${keep}`,
    { method: 'DELETE' },
  );
  return { removed: num(d.removed), remaining: num(d.remaining) };
}

/** 手动建节点（Hint 注入 / 子节点 / Intent / 目标，图谱控制台用） */
export async function createNode(args: {
  sessionId: string; title: string; body?: string; kind?: string;
  parent?: string | null; tags?: string[]; keys?: string[];
  layer?: string; score?: number;
}): Promise<MemoryNode> {
  const d = await post<{ node: Row }>('/api/memory/nodes', {
    sessionId: args.sessionId, title: args.title, body: args.body ?? '',
    kind: args.kind || '手动节点', parent: args.parent || undefined,
    tags: args.tags ?? [], keys: args.keys ?? [],
    layer: args.layer || 'L1', score: args.score ?? 60,
  });
  return toNode(d.node);
}

export async function patchNode(
  id: string,
  patch: Partial<{
    title: string; body: string; kind: string; tags: string[];
    keys: string[]; layer: string; score: number; parent: string | null;
  }>,
): Promise<MemoryNode> {
  const d = await api<{ node: Row }>(
    `/api/memory/nodes/${encodeURIComponent(id)}`,
    { method: 'PATCH', body: JSON.stringify(patch) },
  );
  return toNode(d.node);
}

export async function deleteNode(id: string): Promise<void> {
  await api(`/api/memory/nodes/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ---------- 本地文件（右栏文件页 / @文件 引用 / 附件落盘，权限档由 sidecar 控） ----------

export async function listFiles(path?: string): Promise<FileList> {
  const d = await api<{
    path: string; workspace: string; mode: string; files: Row[];
  }>(`/api/files/list${path ? `?path=${encodeURIComponent(path)}` : ''}`);
  return {
    path: scrubVerbatimText(str(d.path)),
    workspace: scrubVerbatimText(str(d.workspace)), mode: str(d.mode),
    files: (d.files ?? []).map((f) => ({
      name: str(f.name), dir: !!f.dir, size: num(f.size), mtime: num(f.mtime),
    })).sort((a, b) => Number(b.dir) - Number(a.dir)
      || a.name.localeCompare(b.name, 'zh-CN')),
  };
}

export async function readFile(path: string): Promise<{ path: string; size: number; content: string }> {
  const d = await api<{ path: string; size: number; content: string }>(
    `/api/files/read?path=${encodeURIComponent(path)}`,
  );
  return { path: scrubVerbatimText(str(d.path)), size: num(d.size), content: str(d.content) };
}

/** 系统打开/资源管理器定位交付文件（core spawn，中文空格安全） */
export async function openFileExternal(
  path: string, mode: 'open' | 'reveal',
): Promise<{ path: string }> {
  const d = await post<{ path: string }>('/api/files/open', { path, mode });
  return { path: scrubVerbatimText(str(d.path)) };
}

export async function writeFile(
  path: string, content: string,
): Promise<{ path: string; bytes: number }> {
  const d = await post<{ path: string; bytes: number }>(
    '/api/files/write', { path, content },
  );
  return { path: scrubVerbatimText(str(d.path)), bytes: num(d.bytes) };
}

/** 二进制落盘（图片附件存工作区 attachments/，刷新后回读重显） */
export async function writeFileBase64(
  path: string, dataBase64: string,
): Promise<{ path: string; bytes: number }> {
  const d = await post<{ path: string; bytes: number }>(
    '/api/files/write', { path, dataBase64 },
  );
  return { path: scrubVerbatimText(str(d.path)), bytes: num(d.bytes) };
}

/** 二进制回读为 data URL（图片附件重显；mime 按扩展名） */
export async function readFileDataUrl(path: string): Promise<string> {
  const d = await api<{ contentBase64: string }>(
    `/api/files/read?path=${encodeURIComponent(path)}&encoding=base64`,
  );
  if (!str(d.contentBase64)) throw new Error('图片数据为空');
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  // MIME 真源与预览/提取扩展名一致（0.4.12）：webm/mov/m4a 等
  // 旧表缺项时落 octet-stream，<video>/<audio> 拒播、下载类型错。
  const MIME: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
    gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
    bmp: 'image/bmp', ico: 'image/x-icon',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
    m4v: 'video/x-m4v',
    mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4',
    ogg: 'audio/ogg', flac: 'audio/flac',
    pdf: 'application/pdf', html: 'text/html', htm: 'text/html',
    txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
    json: 'application/json', csv: 'text/csv', tsv: 'text/tab-separated-values',
    xml: 'application/xml', yaml: 'application/yaml', yml: 'application/yaml',
    log: 'text/plain', sh: 'application/x-sh',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    doc: 'application/msword', xls: 'application/vnd.ms-excel',
    ppt: 'application/vnd.ms-powerpoint',
    zip: 'application/zip', jar: 'application/java-archive',
    epub: 'application/epub+zip', gz: 'application/gzip',
    apk: 'application/vnd.android.package-archive',
    // 0.4.17 补齐与提取/预览扩展名表一致的 MIME：缺项落
    // octet-stream 时媒体拒播、下载类型错、doc 引擎认不出。
    heic: 'image/heic', heif: 'image/heif', jfif: 'image/jpeg',
    avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff',
    ppm: 'image/x-portable-pixmap', pgm: 'image/x-portable-graymap',
    xlsb: 'application/vnd.ms-excel.sheet.binary.macroEnabled.12',
    xlsm: 'application/vnd.ms-excel.sheet.macroEnabled.12',
    xltx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.template',
    xltm: 'application/vnd.ms-excel.template.macroEnabled.12',
    ods: 'application/vnd.oasis.opendocument.spreadsheet',
    fods: 'application/vnd.oasis.opendocument.spreadsheet-flat-xml',
    odt: 'application/vnd.oasis.opendocument.text',
    odp: 'application/vnd.oasis.opendocument.presentation',
    rtf: 'application/rtf', ipynb: 'application/x-ipynb+json',
    ogv: 'video/ogg', avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv',
    flv: 'video/x-flv', '3gp': 'video/3gpp', mpg: 'video/mpeg',
    mpeg: 'video/mpeg', mkv: 'video/x-matroska',
    aac: 'audio/aac', opus: 'audio/opus', wma: 'audio/x-ms-wma',
    mid: 'audio/midi', midi: 'audio/midi',
  };
  const mime = MIME[ext] ?? 'application/octet-stream';
  return `data:${mime};base64,${str(d.contentBase64)}`;
}

// ---------- 自动化任务（core 调度器到点触发；右栏任务页已去掉，保留触发提醒） ----------

function taskOf(t: Row): TaskItem {
  return {
    id: str(t.id), title: str(t.title), rule: str(t.rule),
    enabled: t.enabled !== false, createdAt: num(t.createdAt),
    ruleOk: t.ruleOk !== false,
    nextRunAt: t.nextRunAt == null ? null : num(t.nextRunAt),
    lastRunAt: num(t.lastRunAt) || undefined,
    lastFiredAt: num(t.lastFiredAt) || undefined,
  };
}

export async function listTasks(): Promise<TaskItem[]> {
  const d = await api<{ tasks: Row[] }>('/api/tasks');
  return (d.tasks ?? []).map(taskOf);
}

export async function saveTasks(tasks: TaskItem[]): Promise<TaskItem[]> {
  const d = await api<{ tasks: Row[] }>('/api/tasks', {
    method: 'PUT', body: JSON.stringify({ tasks }),
  });
  return (d.tasks ?? []).map(taskOf);
}

/** 轮询新触发记录（core 先 tick 再回 since 之后的 fires） */
export async function listTaskFires(since: number): Promise<TaskFire[]> {
  const d = await api<{ fires: Row[] }>(`/api/tasks/fires?since=${since}`);
  return (d.fires ?? []).map((f) => ({
    id: str(f.id), taskId: str(f.taskId), title: str(f.title),
    rule: str(f.rule), slotAt: num(f.slotAt), firedAt: num(f.firedAt),
  }));
}

// ---------- 插件启停（市场已安装页开关） ----------

export async function setPluginEnabled(
  name: string, enabled: boolean,
): Promise<void> {
  await api(`/api/plugins/${encodeURIComponent(name)}`, {
    method: 'PATCH', body: JSON.stringify({ enabled }),
  });
}

// ---------- 团队镜像（队长发布快照事件，成员经本机 sidecar 代理拉取） ----------

/** 被踢/房间已撤销识别（0.4.12）：优先结构化 reason，
 * 旧队长机无 reason 时退到文案。命中后界面连续确认
 * 即提示并退出房间态，不再无限重连/心跳。 */
export function teamGoneReason(
  e: unknown,
): 'team_banned' | 'team_room_gone' | 'team_token_invalid' | 'team_left' | null {
  if (e instanceof ApiError) {
    if (e.reason === 'team_banned' || e.reason === 'team_room_gone'
      || e.reason === 'team_token_invalid' || e.reason === 'team_left') {
      return e.reason;
    }
    if (e.status === 403 && /已被队长移出|已被移出/.test(e.message))
      return 'team_banned';
    if (e.status === 403 && /成员令牌不对/.test(e.message))
      return 'team_token_invalid';
  }
  return null;
}

/** persisted=false = 事件进了队长机内存但没落盘：
 * 抛错让发送方重试（同 clientEventId 去重、重试时
 * core 再试落盘），不把没存下的事件当已发送。 */
function mustPersisted(d: { persisted?: boolean }): void {
  if (d.persisted === false) {
    throw new ApiError(
      '事件没存下（队长机本地数据库写入失败），稍后重试',
      500, 'team_persist_failed');
  }
}

/** 队长侧：向本机房间推事件（快照/任务分派），成员拉取时带 payload */
export interface TeamPushResult { seq: number; deduped: boolean }
/** 带 deduped 回传的 push（0.4.19）：分配撞幂等键时
 * deduped=true 表示事件没新入列、房间里是旧事件，
 * 调用方须复检 assignee 再决定改派/报错，不能把
 * 撞键当分派成功乐观更新。 */
export async function teamPushDetailed(args: {
  code: string; type: string; payload: unknown; memberId?: string;
  clientEventId?: string;
}): Promise<TeamPushResult> {
  // 同内容在途去重：分派任务连按回车/双击只推一条事件
  let payloadKey = '';
  try { payloadKey = JSON.stringify(args.payload) ?? ''; } catch { payloadKey = ''; }
  return dedupeInflight(
    `team-push:${args.code}:${args.type}:${payloadKey}`,
    async () => {
      const d = await post<{ seq: number; persisted?: boolean; deduped?: boolean }>(
        '/api/team/push', {
          code: args.code, type: args.type, payload: args.payload,
          memberId: args.memberId || 'captain',
          clientEventId: args.clientEventId || undefined,
        });
      mustPersisted(d);
      return { seq: num(d.seq), deduped: d.deduped === true };
    },
  );
}
export async function teamPush(args: {
  code: string; type: string; payload: unknown; memberId?: string;
  clientEventId?: string;
}): Promise<number> {
  return (await teamPushDetailed(args)).seq;
}

/**
 * 成员侧镜像拉取：本机 sidecar 代理先在队长机登记加入（成员名单才有我），
 * 再拉事件（含队长发布的快照 payload）。不写 frontend-state 镜像，
 * 不冒充本机数据；镜像内容只读展示，导入才落本机。
 */
export async function teamMirror(args: {
  captainUrl: string; code: string; since?: number; memberId: string;
  /** 长轮询挂起毫秒（增量同步用，队长机有新事件立刻返回） */
  wait?: number;
  /** 用户手动加入（清队长机退出墓碑）；同步循环绝不带，
   * leave 后自动补 join 命中墓碑回 team_left 不复活 */
  explicitJoin?: boolean;
}): Promise<TeamPull> {
  const wait = Math.min(25_000, Math.max(0, Math.trunc(args.wait ?? 0)));
  const d = await post<TeamPull>('/api/team/mirror', {
    captainUrl: mustCaptainUrl(args.captainUrl),
    code: args.code.trim(), since: args.since ?? 0, memberId: args.memberId,
    wait, explicitJoin: args.explicitJoin === true || undefined,
  }, wait + 20_000);
  return {
    seq: num(d.seq), members: (d.members ?? []).map(str),
    code: d.code ? normalizeTeamCode(str(d.code)) : undefined,
    banned: Array.isArray(d.banned) ? d.banned.map(str) : undefined,
    captainVersion: str(d.captainVersion) || undefined,
    events: d.events ?? [], truncated: !!d.truncated,
  };
}

/** 成员侧回推队长机：聊天/资料/任务状态/子任务/队员快照/
 * 转让接任。经本机 sidecar 代理，队长机按成员白名单把关。 */
export async function teamPushRemoteDetailed(args: {
  captainUrl: string; code: string; memberId: string;
  type: string; payload: unknown; clientEventId?: string;
}): Promise<TeamPushResult> {
  const d = await post<{ seq: number; persisted?: boolean; deduped?: boolean }>(
    '/api/team/push-remote', {
      captainUrl: mustCaptainUrl(args.captainUrl),
      code: args.code.trim(), memberId: args.memberId,
      type: args.type, payload: args.payload,
      clientEventId: args.clientEventId || undefined,
    });
  mustPersisted(d);
  return { seq: num(d.seq), deduped: d.deduped === true };
}
export async function teamPushRemote(args: {
  captainUrl: string; code: string; memberId: string;
  type: string; payload: unknown; clientEventId?: string;
}): Promise<number> {
  return (await teamPushRemoteDetailed(args)).seq;
}

// ---------- 多对话记忆共享（单文件 v39：Ctrl+G 规整，sidecar kv 落组） ----------

const mapShareGroup = (g: Row): ShareGroup => ({
  id: str(g.id), name: str(g.name) || '共享记忆域',
  members: Array.isArray(g.members) ? g.members.map(str) : [],
  created: num(g.created),
  kind: g.kind === 'tree' ? 'tree' : undefined,
  rootId: g.rootId ? str(g.rootId) : null,
});

/** 共享组 + 「子孙关键记忆汇总」关掉的对话名单（默认开，只记关的） */
export async function listShareState(): Promise<{
  groups: ShareGroup[]; descendantSummaryOff: string[];
}> {
  const d = await api<{ groups: Row[]; descendantSummaryOff?: unknown[] }>(
    '/api/share/groups');
  return {
    groups: (d.groups ?? []).map(mapShareGroup)
      .filter((g) => g.id && g.members.length > 1),
    descendantSummaryOff: Array.isArray(d.descendantSummaryOff)
      ? d.descendantSummaryOff.map(str).filter(Boolean) : [],
  };
}

export async function listShareGroups(): Promise<ShareGroup[]> {
  return (await listShareState()).groups;
}

export interface ShareOrganizeResult {
  group: ShareGroup;
  sharedNodes: { id: string; title: string; kind: string; sessionId: string; sourceTitle: string }[];
  extracted: number; deduped: number;
}
export async function organizeShare(args: {
  sessionIds: string[]; groupId?: string; name?: string;
  /** 整棵树共享：只给根 id，成员由 core 按 parent 链算子树 */
  treeRootId?: string;
}): Promise<ShareOrganizeResult> {
  const d = await post<{ group: Row; sharedNodes: Row[]; extracted?: number; deduped?: number }>(
    '/api/share/organize', args, 130_000);
  return {
    group: mapShareGroup(d.group ?? {}),
    sharedNodes: (d.sharedNodes ?? []).map((n) => ({
      id: str(n.id), title: str(n.title), kind: str(n.kind),
      sessionId: str(n.sessionId), sourceTitle: str(n.sourceTitle),
    })),
    extracted: num(d.extracted), deduped: num(d.deduped),
  };
}

export async function deleteShareGroup(id: string): Promise<void> {
  await api(`/api/share/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** 子孙关键记忆汇总开关（默认开）：落 core kv，检索时真生效 */
export async function setDescendantSummary(
  sessionId: string, enabled: boolean,
): Promise<string[]> {
  const d = await post<{ descendantSummaryOff?: unknown[] }>(
    '/api/share/descendant-summary', { sessionId, enabled });
  return Array.isArray(d.descendantSummaryOff)
    ? d.descendantSummaryOff.map(str).filter(Boolean) : [];
}

/**
 * 更新状态轮询（/api/update/status）：event 有值 toast 提示；
 * needsReinstall+installer 为大改重装信息，界面据此弹窗
 * （小更新恒 needsReinstall=false，静默热更新不弹窗）。
 */
export async function updateStatus(): Promise<{
  hint?: string; version?: string;
  needsReinstall: boolean;
  installer: { version: string; url: string; notes: string } | null;
  current?: string; shellVersion?: string;
  /** 有可回滚备份（界面据此显示回滚入口）；prevVersion 为备份对应版本 */
  hasBackup: boolean; prevVersion?: string;
  installerProgress: InstallerProgress | null;
} | null> {
  const d = await api<{
    event?: Row | null; needsReinstall?: boolean;
    installer?: { version: string; url: string; notes: string } | null;
    current?: string; shellVersion?: string;
    hasBackup?: boolean; prevVersion?: string | null;
    installerProgress?: Row | null;
  }>('/api/update/status');
  const installer = d.installer && d.installer.version && d.installer.url
    ? {
      version: str(d.installer.version),
      url: str(d.installer.url),
      notes: str(d.installer.notes),
    }
    : null;
  return {
    hint: d.event ? str(d.event.hint) || undefined : undefined,
    version: d.event ? str(d.event.version) || undefined : undefined,
    needsReinstall: d.needsReinstall === true && installer !== null,
    installer,
    current: d.current ? str(d.current) : undefined,
    shellVersion: d.shellVersion ? str(d.shellVersion) : undefined,
    hasBackup: d.hasBackup === true,
    prevVersion: d.prevVersion ? str(d.prevVersion) : undefined,
    installerProgress: (() => {
      const p = d.installerProgress;
      if (!p || typeof p !== 'object') return null;
      const phase = str(p.phase);
      if (!['downloading', 'verifying', 'installing', 'done', 'failed']
        .includes(phase)) return null;
      const num = (v: unknown) =>
        (typeof v === 'number' && Number.isFinite(v) ? v : null);
      return {
        version: str(p.version),
        phase: phase as InstallerProgress['phase'],
        received: num(p.received) ?? 0,
        total: num(p.total),
        percent: num(p.percent),
      };
    })(),
  };
}

/** 知识库实时更新：从更新源拉最新知识包并落本机（core 校验后合并检索） */
export interface KnowledgeSyncResult { ok: boolean; version?: string; entries?: number; added?: number; updatedAt?: string; hint?: string }
export async function knowledgeSync(): Promise<KnowledgeSyncResult> {
  const r = await fetch('/api/knowledge/sync', { method: 'POST', headers: headers({ method: 'POST' }), body: '{}' });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) return { ok: false, hint: d?.hint ?? `同步失败（${r.status}）` };
  return d as KnowledgeSyncResult;
}
export async function knowledgeStatus(): Promise<{ version: string; entries: number; packEntries: number; updatedAt: string }> {
  const r = await fetch('/api/knowledge/status', { headers: headers() });
  if (!r.ok) throw new ApiError('知识库状态读取失败', r.status);
  return r.json();
}

export async function teamSuperAgentRevoke(
  id: string, opts?: { modelSlot?: string;
    scope?: 'model' | 'all' },
): Promise<{ warn?: string; hint?: string;
  directDelivered?: boolean;
  roomPayload?: SuperRoomPayload }> {
  return post('/api/team/super-agent-revoke',
    { id, ...(opts ?? {}) }, 15_000);
}
