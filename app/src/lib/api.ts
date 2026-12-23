// sidecar API 客户端：与 sidecar/server.mjs 契约对齐（只读契约，不改 sidecar）。
// - 写操作必须带 x-memchain-client: 1（sidecar 防跨站校验，缺失直接 403）
// - 错误体 { ok:false, hint }：hint 是给用户看的中文原因，原样抛给界面
// - 会话/消息/节点走结构化接口；不 PUT /api/state（那是单文件前端镜像，
//   拆表会按传入 sessions 删改消息，组件版数据不全时写它会丢数据）
import type {
  ShareGroup,
  FileList, Health, MailConfig, McpServer, MemoryNode, Message, ModelOption,
  PermissionMode, PluginInfo, Provider, Session, SkillInfo, SlcStatus,
  TaskItem, TeamEvent,
} from './types';

export class ApiError extends Error {
  status: number;
  /** sidecar 错误体 reason（如 mail_not_configured），界面据此给下一步引导 */
  reason?: string;
  constructor(message: string, status: number, reason?: string) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

function headers(init?: RequestInit): Headers {
  const h = new Headers(init?.headers);
  if (!h.has('content-type')) h.set('content-type', 'application/json');
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method !== 'GET') h.set('x-memchain-client', '1');
  return h;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  let r: Response;
  try {
    r = await fetch(path, { ...init, headers: headers(init) });
  } catch (e) {
    // 网络层失败（sidecar 没起/端口不通）与 HTTP 错误分开，界面据此降级
    throw new ApiError(
      e instanceof Error && e.name === 'AbortError'
        ? '请求超时：本地服务没有响应'
        : '连不上本地服务（sidecar 未启动或端口不通）',
      0,
    );
  }
  const data = (await r.json().catch(() => null)) as
    | (T & { ok?: boolean; hint?: string; reason?: string })
    | null;
  if (!r.ok || (data && data.ok === false)) {
    throw new ApiError(data?.hint || `请求失败 ${r.status}`, r.status, data?.reason);
  }
  if (data == null) throw new ApiError(`请求失败 ${r.status}：响应不是 JSON`, r.status);
  return data;
}

const post = <T>(path: string, body: unknown) =>
  api<T>(path, { method: 'POST', body: JSON.stringify(body) });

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
    workPath: str(row.work_path ?? row.workPath),
    created: num(row.created),
    updated: num(row.updated),
    messages: [],
    nodes: [],
    loaded: false,
  };
}

export function toMessage(row: Row): Message {
  return {
    role: row.role === 'assistant' ? 'assistant' : 'user',
    text: str(row.text),
    meta: str(row.meta) || undefined,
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
export function modelsOf(providers: Provider[]): ModelOption[] {
  return providers.flatMap((p) =>
    p.models.map((m) => ({
      id: `${p.id} / ${m}`, name: m, provider: p.name,
      providerId: p.id, model: m,
    })),
  );
}

// ---------- 接口 ----------

export async function health(timeoutMs = 3000): Promise<Health> {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    return await api<Health>('/api/health', { signal: c.signal });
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
  await api(`/api/sessions/${encodeURIComponent(id)}`, {
    method: 'PATCH', body: JSON.stringify(patch),
  });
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

/** 从已落库消息提炼记忆节点（extract 读 messages 表，调用前消息须先落库） */
export async function extractMemory(sessionId: string): Promise<number> {
  const d = await post<{ created: number }>('/api/memory/extract', { sessionId });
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

export async function getSlc(): Promise<SlcStatus> {
  const d = await api<{
    layers: { layer: string; c: number; bytes: number }[];
    budgetTokens: number; prefetchSize?: number;
    prefetchHitRate?: number | null;
  }>('/api/memory/slc');
  return {
    layers: (d.layers ?? []).map((l) => ({
      layer: str(l.layer), count: num(l.c), bytes: num(l.bytes),
    })),
    budgetTokens: num(d.budgetTokens) || 1_000_000,
    prefetchSize: d.prefetchSize,
    prefetchHitRate: d.prefetchHitRate,
  };
}

export async function optimizePrompt(
  text: string, slot?: string | null,
): Promise<{ optimized: string; note: string; engine: string }> {
  return post('/api/prompt/optimize', { text, slot: slot || undefined });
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
 * /api/chat 流式对话：sidecar 转发上游 OpenAI 兼容 SSE（data: {...delta}）。
 * sessionId 传给 sidecar 做记忆作用域召回；无模型/无密钥等错误以 hint 抛出。
 * 返回完整回复文本；onDelta 收到增量（界面逐字上屏）。
 */
export async function chatStream(args: {
  slot: string; sessionId: string; messages: ChatTurn[];
  onDelta: (delta: string, full: string) => void;
  signal?: AbortSignal;
}): Promise<string> {
  let r: Response;
  try {
    r = await fetch('/api/chat', {
      method: 'POST',
      headers: headers({ method: 'POST' }),
      body: JSON.stringify({
        slot: args.slot, sessionId: args.sessionId, messages: args.messages,
      }),
      signal: args.signal,
    });
  } catch (e) {
    throw new ApiError(
      e instanceof Error && e.name === 'AbortError'
        ? '已停止生成'
        : '连不上本地服务（sidecar 未启动或端口不通）',
      0,
    );
  }
  if (!r.ok) {
    const d = (await r.json().catch(() => null)) as { hint?: string } | null;
    throw new ApiError(d?.hint || `模型调用失败 ${r.status}`, r.status);
  }
  if (!r.body) throw new ApiError('模型没有返回内容流，检查模型配置后重试', 502);

  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let full = '';
  const emit = (delta: string) => {
    if (!delta) return;
    full += delta;
    args.onDelta(delta, full);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith('data:')) continue;
      const data = s.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        const j = JSON.parse(data) as {
          choices?: { delta?: { content?: string };
                      message?: { content?: string } }[];
        };
        emit(j.choices?.[0]?.delta?.content
          ?? j.choices?.[0]?.message?.content ?? '');
      } catch { /* 半行/心跳行忽略，完整行下轮拼齐 */ }
    }
  }
  return full;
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
  });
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
  });
  return {
    models: (d.models ?? []).map(str).filter(Boolean),
    modelCount: d.modelCount ?? (d.models ?? []).length,
    latencyMs: d.latencyMs ?? 0,
    hint: d.hint || '连接成功',
  };
}

// ---------- 账号（邮箱注册/登录，账号落 sidecar SQLite） ----------

/** 发注册验证码；发信通道未配置时抛 ApiError(reason=mail_not_configured) */
export async function sendAuthCode(email: string): Promise<void> {
  await post('/api/auth/send-code', { email: email.trim().toLowerCase() });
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
  const d = await post<{ hint?: string }>('/api/mail/test', { to: to?.trim() || undefined });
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
  const d = await post<Row>('/api/plugins/import-npm', {
    spec: spec.trim(), category: category || undefined,
  });
  return toImportResult(d);
}

/**
 * 从 GitHub 真下载安装：spec 形如 github:owner/repo#分支/tag/commit
 * （裸 owner/repo 后端同样认）。无 integrityVerified 字段。
 */
export async function importPluginGithub(
  spec: string, category?: string,
): Promise<PluginImportResult> {
  const d = await post<Row>('/api/plugins/import-github', {
    spec: spec.trim(), category: category || undefined,
  });
  return toImportResult(d);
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
  const d = await post<Row>('/api/plugins/load-profile', {});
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
  const d = await api<{ skills: Row[]; scanned: Row[] }>('/api/skills/detect');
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
 * 全量保存 MCP 配置。注意：GET 回传的 env 是打码值（••••尾号），
 * 调用方保存前必须把未改动的打码值剔除/还原，否则会把真值覆盖成打码串。
 */
export async function saveMcpServers(servers: McpServer[]): Promise<number> {
  const d = await api<{ count: number }>('/api/mcp/servers', {
    method: 'PUT', body: JSON.stringify({ servers }),
  });
  return num(d.count);
}

/** 真启动 MCP 服务器做 initialize 握手，成功返回 sidecar 的连接信息 */
export async function testMcpServer(sv: McpServer): Promise<string> {
  const d = await post<{ hint?: string }>('/api/mcp/test', sv);
  return str(d.hint) || '连接成功';
}

// ---------- 团队协作（局域网：队长建房，成员凭邀请码同步） ----------

export async function teamCreate(): Promise<{ code: string; hint: string }> {
  const d = await post<{ code: string; hint?: string }>('/api/team/create', {});
  return { code: str(d.code), hint: str(d.hint) };
}

export interface TeamPull {
  seq: number; members: string[];
  events: TeamEvent[];
}

/** 队长侧：看本机房间成员与事件（房间在 sidecar 内存，重启即失效） */
export async function teamPull(code: string, since = 0): Promise<TeamPull> {
  const d = await api<TeamPull>(
    `/api/team/pull?code=${encodeURIComponent(code)}&since=${since}`,
  );
  return { seq: num(d.seq), members: (d.members ?? []).map(str), events: d.events ?? [] };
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
    captainUrl: args.captainUrl.trim().replace(/\/+$/, ''),
    code: args.code.trim(), since: args.since ?? 0,
  });
  return { seq: num(d.seq), members: (d.members ?? []).map(str), events: d.events ?? [] };
}

// ---------- 多智能体协同 ----------

export interface MultiResult {
  mode: string;
  steps: { agent: string; phase: string; text: string }[];
  final: string;
}

/** 主+副商讨/分方向（sidecar 编排，mode=auto 按有无副智能体决定） */
export async function runMulti(args: {
  slots: string[]; task: string; rounds: number;
}): Promise<MultiResult> {
  const d = await post<MultiResult>('/api/multi', {
    slots: args.slots, task: args.task, rounds: args.rounds, mode: 'auto',
  });
  return { mode: str(d.mode), steps: d.steps ?? [], final: str(d.final) };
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
  const d = await api<UpdateCheck>('/api/update/check');
  return { ...d, current: str(d.current), hasUpdate: !!d.hasUpdate };
}

/**
 * 大改安装包：后端下载并启动安装（POST /api/update/installer，
 * core op update.installer，只认 manifest 同步的大改信息）。
 * 失败抛 ApiError，调用方兜底 window.open(installer.url)。
 */
export async function downloadInstaller(
  version: string,
): Promise<{ hint: string; launched: boolean; path: string }> {
  const d = await post<{ hint?: string; launched?: boolean; path?: string }>(
    '/api/update/installer', { version },
  );
  return {
    hint: str(d.hint) || '已下载安装包并启动安装，按向导覆盖安装即可，数据保留',
    launched: !!d.launched,
    path: str(d.path),
  };
}
export async function applyUpdate(): Promise<string> {
  const d = await post<{ hint?: string }>('/api/update/apply', { fromUrl: true });
  return str(d.hint) || '已更新，刷新页面即新版';
}
export async function setUpdateChannel(
  patch: { channel?: string; repo?: string },
): Promise<string> {
  const d = await api<{ hint?: string }>('/api/update/channel', {
    method: 'PUT', body: JSON.stringify(patch),
  });
  return str(d.hint);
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
    path: str(d.path), workspace: str(d.workspace), mode: str(d.mode),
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
  return { path: str(d.path), size: num(d.size), content: str(d.content) };
}

export async function writeFile(
  path: string, content: string,
): Promise<{ path: string; bytes: number }> {
  const d = await post<{ path: string; bytes: number }>(
    '/api/files/write', { path, content },
  );
  return { path: str(d.path), bytes: num(d.bytes) };
}

// ---------- 自动化任务（右栏任务页；存 sidecar，调度执行未接） ----------

export async function listTasks(): Promise<TaskItem[]> {
  const d = await api<{ tasks: Row[] }>('/api/tasks');
  return (d.tasks ?? []).map((t) => ({
    id: str(t.id), title: str(t.title), rule: str(t.rule),
    enabled: t.enabled !== false, createdAt: num(t.createdAt),
  }));
}

export async function saveTasks(tasks: TaskItem[]): Promise<TaskItem[]> {
  const d = await api<{ tasks: Row[] }>('/api/tasks', {
    method: 'PUT', body: JSON.stringify({ tasks }),
  });
  return (d.tasks ?? []).map((t) => ({
    id: str(t.id), title: str(t.title), rule: str(t.rule),
    enabled: t.enabled !== false, createdAt: num(t.createdAt),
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

/** 队长侧：向本机房间推事件（快照/任务分派），成员拉取时带 payload */
export async function teamPush(args: {
  code: string; type: string; payload: unknown; memberId?: string;
}): Promise<number> {
  const d = await post<{ seq: number }>('/api/team/push', {
    code: args.code, type: args.type, payload: args.payload,
    memberId: args.memberId || 'captain',
  });
  return num(d.seq);
}

/**
 * 成员侧镜像拉取：本机 sidecar 代理先在队长机登记加入（成员名单才有我），
 * 再拉事件（含队长发布的快照 payload）。不写 frontend-state 镜像，
 * 不冒充本机数据；镜像内容只读展示，导入才落本机。
 */
export async function teamMirror(args: {
  captainUrl: string; code: string; since?: number; memberId: string;
}): Promise<TeamPull> {
  const d = await post<TeamPull>('/api/team/mirror', {
    captainUrl: args.captainUrl.trim().replace(/\/+$/, ''),
    code: args.code.trim(), since: args.since ?? 0, memberId: args.memberId,
  });
  return {
    seq: num(d.seq), members: (d.members ?? []).map(str),
    events: d.events ?? [],
  };
}

// ---------- 多对话记忆共享（单文件 v39：Ctrl+G 规整，sidecar kv 落组） ----------

export async function listShareGroups(): Promise<ShareGroup[]> {
  const d = await api<{ groups: Row[] }>('/api/share/groups');
  return (d.groups ?? []).map((g) => ({
    id: str(g.id), name: str(g.name) || '共享记忆域',
    members: Array.isArray(g.members) ? g.members.map(str) : [],
    created: num(g.created),
  })).filter((g) => g.id && g.members.length > 1);
}

export interface ShareOrganizeResult {
  group: ShareGroup;
  sharedNodes: { id: string; title: string; kind: string; sessionId: string; sourceTitle: string }[];
  extracted: number; deduped: number;
}
export async function organizeShare(args: {
  sessionIds: string[]; groupId?: string; name?: string;
}): Promise<ShareOrganizeResult> {
  const d = await post<{ group: Row; sharedNodes: Row[]; extracted?: number; deduped?: number }>(
    '/api/share/organize', args);
  const g = d.group ?? {};
  return {
    group: {
      id: str(g.id), name: str(g.name) || '共享记忆域',
      members: Array.isArray(g.members) ? g.members.map(str) : args.sessionIds,
      created: num(g.created),
    },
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
} | null> {
  const d = await api<{
    event?: Row | null; needsReinstall?: boolean;
    installer?: { version: string; url: string; notes: string } | null;
    current?: string; shellVersion?: string;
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
  };
}
