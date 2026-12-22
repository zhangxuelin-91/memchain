// sidecar API 客户端：与 sidecar/server.mjs 契约对齐（只读契约，不改 sidecar）。
// - 写操作必须带 x-memchain-client: 1（sidecar 防跨站校验，缺失直接 403）
// - 错误体 { ok:false, hint }：hint 是给用户看的中文原因，原样抛给界面
// - 会话/消息/节点走结构化接口；不 PUT /api/state（那是单文件前端镜像，
//   拆表会按传入 sessions 删改消息，组件版数据不全时写它会丢数据）
import type {
  Health, MemoryNode, Message, ModelOption, PermissionMode,
  Provider, Session, SlcStatus,
} from './types';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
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
    | (T & { ok?: boolean; hint?: string })
    | null;
  if (!r.ok || (data && data.ok === false)) {
    throw new ApiError(data?.hint || `请求失败 ${r.status}`, r.status);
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

export async function createSession(title = '新对话'): Promise<Session> {
  const d = await post<{ session: Row }>('/api/sessions', { title });
  return { ...toSession(d.session), loaded: true };
}

export async function patchSession(
  id: string,
  patch: Partial<{ title: string; pinned: boolean; archived: boolean; goal: string }>,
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

export interface ChatTurn { role: 'user' | 'assistant'; content: string }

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
