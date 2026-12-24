// 本地用量/离线发件箱纯逻辑（工具箱界面已移除，无 UI 的
// 搜索/体检/检查点/模板死逻辑已删，不留假功能）。

/** 粗估 token：中文约 1.6 字/token、英文约 4 字符/token，取保守值 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[一-鿿぀-ヿ가-힯]/g) ?? []).length;
  const rest = text.length - cjk;
  return Math.ceil(cjk / 1.6 + rest / 4);
}

let idSeq = 0;
/** 本地条目 id：同毫秒连点/批量也不能撞（撞 id 会误删/误恢复另一条） */
export function localId(prefix: string): string {
  idSeq = (idSeq + 1) % 1_000_000;
  return `${prefix}-${Date.now()}-${idSeq}-${Math.random().toString(36).slice(2, 8)}`;
}

function lsJson<T>(k: string, fallback: T): T {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch { return fallback; }
}
function lsSet(k: string, v: unknown): boolean {
  try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; }
}

// ---------- 用量账本（本地估算） ----------
export interface UsageEntry {
  at: number; slot: string; sessionId: string;
  promptTokens: number; replyTokens: number; ms: number; ok: boolean;
}
const USAGE_KEY = 'memchain-usage-v1';
export function loadUsage(): UsageEntry[] {
  const v = lsJson<UsageEntry[]>(USAGE_KEY, []);
  if (!Array.isArray(v)) return [];
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0);
  return v.filter((e) => e && typeof e === 'object').map((e) => ({
    at: num(e.at), slot: String(e.slot ?? ''), sessionId: String(e.sessionId ?? ''),
    promptTokens: num(e.promptTokens), replyTokens: num(e.replyTokens),
    ms: num(e.ms), ok: !!e.ok,
  }));
}
export function recordUsage(e: UsageEntry): void {
  lsSet(USAGE_KEY, [e, ...loadUsage()].slice(0, 500));
}
export function usageSummary(entries: UsageEntry[], now = Date.now()) {
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
  const today = entries.filter((e) => e.at >= dayStart.getTime());
  const sum = (list: UsageEntry[]) => ({
    calls: list.length,
    tokens: list.reduce((a, e) => a + e.promptTokens + e.replyTokens, 0),
    fails: list.filter((e) => !e.ok).length,
    avgMs: list.length ? Math.round(list.reduce((a, e) => a + e.ms, 0) / list.length) : 0,
  });
  return { today: sum(today), total: sum(entries) };
}

// ---------- 离线发件箱 ----------
export interface OutboxItem { id: string; sessionId: string | null; text: string; at: number }
const OUTBOX_KEY = 'memchain-outbox-v1';
export function loadOutbox(): OutboxItem[] {
  const v = lsJson<OutboxItem[]>(OUTBOX_KEY, []);
  if (!Array.isArray(v)) return [];
  return v.filter((o) => o && typeof o.id === 'string'
    && typeof o.text === 'string' && o.text.trim());
}
/** 排队进发件箱；满 20 条或本机存不下时回 null（不静默丢最旧消息，
 *  调用方保留输入并明说），成功回条目 */
export function queueOutbox(sessionId: string | null, text: string): OutboxItem | null {
  const existing = loadOutbox();
  if (existing.length >= 20) return null;
  const item: OutboxItem = {
    id: localId('ob'), sessionId, text, at: Date.now(),
  };
  return lsSet(OUTBOX_KEY, [...existing, item]) ? item : null;
}
export function removeOutbox(id: string): void {
  lsSet(OUTBOX_KEY, loadOutbox().filter((x) => x.id !== id));
}
