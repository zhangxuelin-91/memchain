// 智能体工具箱纯逻辑：全局搜索、上下文透视、记忆体检、交接简报、
// 检查点、用��账本、提示词模板、离线发件箱。全部本地计算/存储，
// 不发网络请求；界面在 components/AgentHub.tsx。

import type { MemoryNode, Message, Session } from './types';

// ---------- 全局搜索 ----------
export interface SearchHit {
  sessionId: string; sessionTitle: string;
  kind: 'session' | 'message' | 'node';
  text: string; score: number;
}

/** 在已加载会话/消息/记忆节点里搜（标题权重最高，其次节点、消息） */
export function globalSearch(sessions: Session[], query: string, limit = 40): SearchHit[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: SearchHit[] = [];
  const scoreOf = (text: string, base: number) => {
    const t = text.toLowerCase();
    const i = t.indexOf(q);
    if (i < 0) return 0;
    return base + Math.max(0, 20 - i / 10);
  };
  for (const s of sessions) {
    const ts = scoreOf(s.title, 100);
    if (ts) hits.push({ sessionId: s.id, sessionTitle: s.title, kind: 'session', text: s.title, score: ts });
    for (const m of s.messages ?? []) {
      const sc = scoreOf(m.text, m.role === 'user' ? 60 : 50);
      if (sc) hits.push({
        sessionId: s.id, sessionTitle: s.title, kind: 'message',
        text: snippet(m.text, q), score: sc,
      });
    }
    for (const n of s.nodes ?? []) {
      const sc = scoreOf(`${n.title} ${n.body} ${(n.tags ?? []).join(' ')}`, 70);
      if (sc) hits.push({
        sessionId: s.id, sessionTitle: s.title, kind: 'node',
        text: snippet(`${n.title}：${n.body}`, q), score: sc,
      });
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

export function snippet(text: string, q: string, radius = 42): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const i = flat.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return flat.slice(0, radius * 2);
  const start = Math.max(0, i - radius);
  const end = Math.min(flat.length, i + q.length + radius);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`;
}

// ---------- 上下文透视 ----------
/** 粗估 token：中文约 1.6 字/token、英文约 4 字符/token，取保守值 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[一-鿿぀-ヿ가-힯]/g) ?? []).length;
  const rest = text.length - cjk;
  return Math.ceil(cjk / 1.6 + rest / 4);
}

export interface ContextReport {
  historyTurns: number;
  historyTokens: number;
  nodeCount: number;
  nodeTokens: number;
  totalTokens: number;
  topNodes: { title: string; tokens: number; layer: string }[];
}

/** 发送前透视：将带入的历史轮次 + 记忆节点估算占用（SLC 注入的近似口径） */
export function contextReport(session: Session | null): ContextReport {
  const msgs = (session?.messages ?? []).filter((m) => m.text.trim());
  const history = msgs.slice(-20);
  const nodes = [...(session?.nodes ?? [])]
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const historyTokens = history.reduce((a, m) => a + estimateTokens(m.text), 0);
  const nodeTokens = nodes.reduce((a, n) => a + estimateTokens(`${n.title} ${n.body}`), 0);
  return {
    historyTurns: history.length,
    historyTokens,
    nodeCount: nodes.length,
    nodeTokens,
    totalTokens: historyTokens + nodeTokens,
    topNodes: nodes.slice(0, 8).map((n) => ({
      title: n.title, tokens: estimateTokens(`${n.title} ${n.body}`),
      layer: n.layer ?? 'L2',
    })),
  };
}

// ---------- 记忆体检 ----------
export interface MemoryIssue { kind: string; detail: string; nodeIds: string[] }

/** 查重复/冲突/陈旧/低价值节点，给可执行的整理建议（只报告不自动删） */
export function memoryHealth(nodes: MemoryNode[], now = Date.now()): MemoryIssue[] {
  const issues: MemoryIssue[] = [];
  const byKey = new Map<string, MemoryNode[]>();
  for (const n of nodes) {
    const key = ((n.keys?.[0] || n.title) || '').trim().toLowerCase();
    if (!key) continue;
    byKey.set(key, [...(byKey.get(key) ?? []), n]);
  }
  for (const [key, group] of byKey) {
    if (group.length < 2) continue;
    const texts = new Set(group.map((n) => n.body.trim()));
    issues.push({
      kind: texts.size > 1 ? '疑似冲突' : '重复记忆',
      detail: `「${key}」有 ${group.length} 条${texts.size > 1 ? '说法不一致，建议在控制台核对保留最新' : '内容相同，可合并'}`,
      nodeIds: group.map((n) => n.id),
    });
  }
  const stale = nodes.filter((n) => n.created && now - n.created > 90 * 86400_000
    && (n.score ?? 0) < 30);
  if (stale.length) {
    issues.push({
      kind: '陈旧低价值',
      detail: `${stale.length} 条超过 90 天且重要度低，可降级到 L3 或清理`,
      nodeIds: stale.map((n) => n.id),
    });
  }
  const noTag = nodes.filter((n) => !(n.tags?.length));
  if (noTag.length) {
    issues.push({
      kind: '缺 TAG 标签',
      detail: `${noTag.length} 条没有 TAG 标签，检索召回会变差`,
      nodeIds: noTag.map((n) => n.id),
    });
  }
  return issues;
}

// ---------- 交接简报（本地抽取，不调模型） ----------
export function handoffBrief(session: Session | null): string {
  if (!session) return '';
  const msgs = session.messages ?? [];
  const nodes = [...(session.nodes ?? [])]
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, 10);
  const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
  const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
  const lines = [
    `# 交接简报：${session.title}`,
    session.goal ? `目标：${session.goal}` : '',
    '',
    '## 关键记忆',
    ...nodes.map((n) => `- [${n.layer ?? 'L2'}] ${n.title}：${n.body}`),
    '',
    '## 最近进展',
    lastUser ? `- 最近提问：${snippet(lastUser.text, '', 120)}` : '',
    lastAssistant ? `- 最近回复：${snippet(lastAssistant.text, '', 160)}` : '',
    '',
    `共 ${msgs.length} 条消息、${session.nodes?.length ?? 0} 个记忆节点。`,
  ];
  return lines.filter((l) => l !== '').join('\n');
}

// ---------- 检查点 ----------
export interface Checkpoint {
  id: string; sessionId: string; title: string; created: number;
  messages: Message[]; nodeCount: number;
}
const CK_KEY = 'memchain-checkpoints-v1';

function lsJson<T>(k: string, fallback: T): T {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch { return fallback; }
}
function lsSet(k: string, v: unknown): boolean {
  try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; }
}

export function loadCheckpoints(): Checkpoint[] {
  const v = lsJson<Checkpoint[]>(CK_KEY, []);
  return Array.isArray(v) ? v : [];
}
export function saveCheckpoint(session: Session): Checkpoint | null {
  const ck: Checkpoint = {
    id: `ck-${Date.now()}`, sessionId: session.id, title: session.title,
    created: Date.now(),
    messages: (session.messages ?? []).map((m) => ({ ...m })),
    nodeCount: session.nodes?.length ?? 0,
  };
  const all = [ck, ...loadCheckpoints()].slice(0, 30);
  return lsSet(CK_KEY, all) ? ck : null;
}
export function deleteCheckpoint(id: string): void {
  lsSet(CK_KEY, loadCheckpoints().filter((c) => c.id !== id));
}

// ---------- 用量账本（本地估算） ----------
export interface UsageEntry {
  at: number; slot: string; sessionId: string;
  promptTokens: number; replyTokens: number; ms: number; ok: boolean;
}
const USAGE_KEY = 'memchain-usage-v1';
export function loadUsage(): UsageEntry[] {
  const v = lsJson<UsageEntry[]>(USAGE_KEY, []);
  return Array.isArray(v) ? v : [];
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

// ---------- 提示词模板 ----------
export interface PromptTemplate { id: string; name: string; body: string }
const TPL_KEY = 'memchain-templates-v1';
export const DEFAULT_TEMPLATES: PromptTemplate[] = [
  { id: 'tpl-plan', name: '先计划后执行', body: '先给出分步计划和风险点，我确认后再执行。目标：' },
  { id: 'tpl-review', name: '代码审查', body: '审查下面代码：先列 P0/P1 问题（文件:行、复现、修法），再给最小修复。\n\n' },
  { id: 'tpl-compare', name: '方案对比', body: '给 3 个方案做对比表（成本/速度/可靠性/维护），最后给推荐和理由。问题：' },
  { id: 'tpl-summary', name: '结构化总结', body: '把下面内容总结成：结论 / 证据 / 待办 / 风险，四段，每段不超过 5 条。\n\n' },
  { id: 'tpl-debug', name: '排障', body: '按现象→证据→根因→修复→验证排查，不要猜。现象：' },
];
export function loadTemplates(): PromptTemplate[] {
  const v = lsJson<PromptTemplate[]>(TPL_KEY, []);
  return Array.isArray(v) && v.length ? v : DEFAULT_TEMPLATES;
}
export function saveTemplates(list: PromptTemplate[]): void {
  lsSet(TPL_KEY, list.slice(0, 50));
}

// ---------- 离线发件箱 ----------
export interface OutboxItem { id: string; sessionId: string | null; text: string; at: number }
const OUTBOX_KEY = 'memchain-outbox-v1';
export function loadOutbox(): OutboxItem[] {
  const v = lsJson<OutboxItem[]>(OUTBOX_KEY, []);
  return Array.isArray(v) ? v : [];
}
export function queueOutbox(sessionId: string | null, text: string): OutboxItem {
  const item: OutboxItem = {
    id: `ob-${Date.now()}`, sessionId, text, at: Date.now(),
  };
  lsSet(OUTBOX_KEY, [...loadOutbox(), item].slice(-20));
  return item;
}
export function removeOutbox(id: string): void {
  lsSet(OUTBOX_KEY, loadOutbox().filter((x) => x.id !== id));
}
