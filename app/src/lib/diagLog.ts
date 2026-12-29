// 一键诊断日志（Avery 2026-12-28）：测试完把单个日志文件
// 发回来优化，所以日志必须「拿来就能分析」——顶部 summary
// 先给结论数（墙钟/路数/token/工具耗时/错误/剪枝/判无解/
// 停滞/重复），下面是统一时间线 + 原始分段（轨迹/黑板/
// 路数/协同/错误），全程脱敏密钥，单文件 JSON 导出。
// 纯函数拼装（可单测），不调用模型、不联网。

import type { BoardSnapshot } from './api';
import type { LaneRateSnapshot } from './laneRate';
import type { Health, Message, MemoryNode, TeamEvent } from './types';
// 去重口径与 eventDedupe.ts / sidecar narration.mjs 镜像
// （本文件被 node 契约直引，值导入无扩展名会解析失败）
const normalizeDedupeText = (text: string): string =>
  String(text || '').toLowerCase()
    .replace(/\d+(\.\d+)?/g, '#')
    .replace(/[\s，。；：、,.!?！？|｜\-—_（）()【】[\]·]+/g, '');
const dedupeClassOf = (kind: string, text: string):
  'prune' | 'summary' | null => {
  if (kind === 'board' || kind === 'lane-rate'
    || kind.startsWith('tool')) return null;
  if (/剪枝|长尾放弃/.test(text)) return 'prune';
  if (/开始汇总|开始裁决|汇总裁决|汇总中|主路汇总|主智能体汇总|汇总各路|裁决各路|汇总模板/.test(text)
    && ['thinking', 'info', 'lane-start', 'narration', '']
      .includes(kind)) return 'summary';
  return null;
};

export const DIAG_SCHEMA = 'memchain-diag/1';
const MAX_EVENTS = 5000;
const MAX_TEXT = 2000;

// ---------- 脱敏 ----------
// 密钥永不进日志：字段名命中敏感词整值打码；文本里
// sk-/Bearer/Authorization/flag 全文等形态就地打码。
const SECRET_KEY_RE =
  /(api[-_]?key|secret|token|password|passwd|authorization|credential|private[-_]?key|sealed|grant|auth[-_]?code|验证码|授权码|密钥|密码)/i;

export function redactText(raw: string): string {
  return String(raw ?? '')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[A-Z0-9]{12,})/g,
      '«密钥已脱敏»')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1«已脱敏»')
    .replace(/((?:api[-_]?key|secret|token|password|passwd|authorization)\s*[:=]\s*)[^\s,;"']+/gi,
      '$1«已脱敏»')
    // flag 只留形态不留全文（与 WP 导出同口径）
    .replace(/\b([A-Za-z][A-Za-z0-9_]{1,30})\{[^{}]{4,200}\}/g,
      (m, p: string) => (/flag|ctf/i.test(p) ? `${p}{«已脱敏»}` : m))
    // 邮箱只留域名，够判断发信通道、不暴露账号
    .replace(/([A-Za-z0-9._%+-]{2})[A-Za-z0-9._%+-]*(@[A-Za-z0-9.-]+)/g,
      '$1***$2');
}

export function redactValue(v: unknown, key = '', depth = 0): unknown {
  if (SECRET_KEY_RE.test(key)) return '«已脱敏»';
  if (typeof v === 'string') return redactText(v);
  if (v == null || typeof v !== 'object') return v;
  if (depth > 6) return '«过深已截断»';
  if (Array.isArray(v)) {
    return v.slice(0, 500).map((x) => redactValue(x, '', depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    out[k] = redactValue(val, k, depth + 1);
  }
  return out;
}

const clip = (s: string, n = MAX_TEXT): string => {
  const t = redactText(s);
  return t.length > n ? `${t.slice(0, n)}…«截断 ${t.length - n} 字»` : t;
};

// ---------- 本机错误环形缓冲 ----------
// 前端未捕获错误/拒绝进环（上限 200 条），导出时带上；
// 没装捕获时导出仍靠轨迹/协同事件，不假装全。
export interface DiagError { at: number; kind: string; text: string }
const errorRing: DiagError[] = [];
export function recordDiagError(kind: string, text: string): void {
  errorRing.push({ at: Date.now(), kind, text: clip(text, 1000) });
  if (errorRing.length > 200) errorRing.splice(0, errorRing.length - 200);
}
export function diagErrors(): DiagError[] { return [...errorRing]; }
let captureInstalled = false;
export function installDiagCapture(): void {
  if (captureInstalled || typeof window === 'undefined') return;
  captureInstalled = true;
  window.addEventListener('error', (e) => {
    recordDiagError('window-error',
      `${e.message || '未知错误'}${e.filename ? ` @${e.filename}:${e.lineno}` : ''}`);
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason as { message?: string } | undefined;
    recordDiagError('unhandled-rejection', r?.message ?? String(e.reason));
  });
}

// ---------- 事件分类 ----------
export type DiagEventKind =
  | 'tool' | 'model' | 'prune' | 'no-solution' | 'error'
  | 'board' | 'team' | 'narration' | 'other';

export function classifyTraceEvent(kind: string, text: string): DiagEventKind {
  const k = kind.toLowerCase();
  const t = text;
  // error 只认真实错误事件（G9）：tool-start 参数里的
  // timeout_ms、播报/step-done 正文里复述的「失败/超时」
  // 不是新错误，旧口径把 41 条全算 error（真值 10）
  if (k === 'tool-error' || k === 'lane-failed') return 'error';
  if (k.includes('no-solution')) return 'no-solution';
  if (/剪枝|长尾放弃|prune/i.test(t)) return 'prune';
  // 判无解只认肯定式结论（G9）：「非整体无解」「不扩大为
  // 整体判无解」「未突破」是明确没判无解，正文顺带提及
  // （step-done/thinking/播报）也不算；只看结论类事件
  if (!['step-done', 'thinking', 'narration', 'tool-start',
    'tool-done', 'lane-start', 'planning', 'mode'].includes(k)
    && /(?:结论|判定|判为|本题|整体)[^。；\n]{0,10}(?:无解|没有解)/.test(t)
    && !/(?:非|不|未|没)[^。；\n]{0,8}(?:无解|没有解)/.test(t)) {
    return 'no-solution';
  }
  // 已知事件类按类归位，不再靠正文猜：thinking/播报里
  // 提到工具不算工具调用（旧口径 toolCalls 116 虚高）
  if (k === 'tool-start' || k === 'tool-done' || k === 'tool') {
    return 'tool';
  }
  if (k.includes('board') || k.includes('fact') || k.includes('intent')) {
    return 'board';
  }
  if (k.includes('narrat') || k.includes('播报')) return 'narration';
  if (k === 'thinking' || k === 'step-done' || k === 'final'
    || k.startsWith('lane-') || k.includes('model')) return 'model';
  if (['planning', 'mode', 'profile', 'lesson-pending'].includes(k)) {
    return 'other';
  }
  if (/工具|run_command|recon|执行命令/.test(t)) return 'tool';
  if (/模型|商讨|推理/.test(t)) return 'model';
  return 'other';
}

/** 从轨迹文本抽工具耗时：只认工具完成文案的真实耗时
 * （「工具 run_command 完成（46s）」/旧式「工具 46s」）。
 * 播报里的「已用时 1640s」是整轮墙钟、命令参数里的
 * timeout_ms 是上限，都不是工具耗时，绝不抽（G8：
 * 真实日志 toolMsKnown 36006041 全是已用时误读）。 */
export function toolMsFromText(text: string): number | null {
  const done = text.match(
    /工具\s+\S+\s+完成[（(](\d+(?:\.\d+)?)\s*(ms|s)[）)]/i);
  if (done) {
    return Math.round(Number(done[1])
      * (done[2].toLowerCase() === 'ms' ? 1 : 1000));
  }
  const legacy = text.match(/工具\s+(\d+(?:\.\d+)?)\s*(ms|s)\b/i);
  if (legacy) {
    return Math.round(Number(legacy[1])
      * (legacy[2].toLowerCase() === 'ms' ? 1 : 1000));
  }
  return null;
}

export interface DiagTimelineEvent {
  at: number; /** 距上一事件毫秒（停滞分析用） */
  gapMs: number; kind: DiagEventKind; source: string; text: string;
  toolMs?: number;
  /** 同文剪枝/汇总模板合并计数（总出现次数，含首条） */
  count?: number; lastAt?: number;
}

export interface DiagInput {
  exportedAt?: number;
  version?: string;
  health?: Health | null;
  sessionId?: string | null;
  sessionTitle?: string;
  messages?: Message[];
  nodes?: MemoryNode[];
  board?: BoardSnapshot | null;
  lanes?: LaneRateSnapshot | null;
  teamEvents?: TeamEvent[];
  teamRole?: string | null;
  errors?: DiagError[];
  /** 协同事件没拉到的原因（明说，不假装没有） */
  teamNote?: string;
  /** Rust core/代码版本（缺省从 health/trace 解析） */
  coreVersion?: string;
  /** mode 来源（缺省从 trace 的 mode 事件解析） */
  requestedMode?: string; finalMode?: string;
  modeSource?: string; solvingContext?: boolean;
}

export interface DiagLog {
  schema: string;
  exportedAt: string;
  summary: Record<string, unknown>;
  timeline: DiagTimelineEvent[];
  board: unknown;
  lanes: unknown;
  team: { role: string | null; note?: string; events: unknown[] };
  errors: DiagError[];
  messages: unknown[];
  nodes: { count: number; byKind: Record<string, number> };
}

export function diagFilename(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `memchain-diag-${now.getFullYear()}${p(now.getMonth() + 1)}`
    + `${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`
    + `${p(now.getSeconds())}.json`;
}

export function buildDiagLog(input: DiagInput): DiagLog {
  const exportedAt = input.exportedAt ?? Date.now();
  const messages = input.messages ?? [];
  const timeline: DiagTimelineEvent[] = [];

  // 轨迹事件（解题过程主线）
  let traceStart: number | null = null;
  let traceEnd: number | null = null;
  // mode 来源/coreVersion 从 trace 解析兜底（持久化轨迹
  // 里有 sidecar/前端写的 mode 事件，刷新后导出也不丢）
  let modeInfo: { requestedMode?: string; finalMode?: string;
    modeSource?: string; solvingContext?: boolean;
    coreVersion?: string } = {};
  let narrationTokens = 0;
  for (const m of messages) {
    if (!m.trace) continue;
    traceStart = traceStart == null
      ? m.trace.startedAt : Math.min(traceStart, m.trace.startedAt);
    const end = m.trace.endedAt
      ?? m.trace.events[m.trace.events.length - 1]?.at;
    if (end) traceEnd = traceEnd == null ? end : Math.max(traceEnd, end);
    for (const e of m.trace.events) {
      const kind = classifyTraceEvent(e.kind, e.text);
      // 耗时只挂工具完成事件本身：播报/thinking 里复述的
      // 「工具 X 完成（0s）…已用时 Ns」不重复计（G8）
      const toolMs = e.kind === 'tool-done' || e.kind === 'tool'
        ? toolMsFromText(e.text) : null;
      if (e.narration?.totalTokens) {
        narrationTokens = Math.max(narrationTokens,
          e.narration.totalTokens);
      }
      if (e.kind === 'mode' || e.text.startsWith('mode来源：')) {
        const g = (re: RegExp) => e.text.match(re)?.[1];
        modeInfo = {
          requestedMode: g(/请求mode=(\S+)/) ?? modeInfo.requestedMode,
          finalMode: g(/最终mode=(\S+)/) ?? modeInfo.finalMode,
          modeSource: g(/来源=(\S+)/) ?? modeInfo.modeSource,
          solvingContext: /solvingContext=true/.test(e.text)
            ? true : modeInfo.solvingContext,
          coreVersion: g(/coreVersion=(\S+)/) ?? modeInfo.coreVersion,
        };
      }
      timeline.push({
        at: e.at, gapMs: 0, kind, source: `trace:${e.kind}`,
        text: clip(e.text), ...(toolMs != null ? { toolMs } : {}),
        ...((e.count ?? 1) > 1
          ? { count: e.count, lastAt: e.lastAt ?? e.at } : {}),
      });
    }
  }
  // 协同事件（申请/授权/拒绝/撤销/踢人/接管全进时间线）
  for (const e of input.teamEvents ?? []) {
    const payload = e.payload && typeof e.payload === 'object'
      ? Object.entries(e.payload as Record<string, unknown>)
        .filter(([k]) => !SECRET_KEY_RE.test(k))
        .slice(0, 8)
        .map(([k, v]) => `${k}=${typeof v === 'string' ? v.slice(0, 80) : JSON.stringify(v)?.slice(0, 80)}`)
        .join(' ')
      : '';
    timeline.push({
      at: e.at ?? exportedAt, gapMs: 0, kind: 'team',
      source: `team:${e.type}`,
      text: clip(`${e.memberId ?? ''} ${payload}`.trim()),
    });
  }
  for (const err of input.errors ?? []) {
    timeline.push({
      at: err.at, gapMs: 0, kind: 'error',
      source: `frontend:${err.kind}`, text: clip(err.text),
    });
  }
  timeline.sort((a, b) => a.at - b.at);
  // 诊断层去重合并计数（0.7.4）：同文剪枝/汇总模板只留
  // 一条、count 累加总出现次数（旧 trace 连发 357 条也
  // 在导出时合并，不再刷满诊断）；其余事件原样。
  const dedupedTimeline: DiagTimelineEvent[] = [];
  const dedupeIndex = new Map<string, number>();
  let dedupedAway = 0;
  for (const e of timeline) {
    const rawKind = e.source.startsWith('trace:')
      ? e.source.slice(6) : '';
    const cls = dedupeClassOf(rawKind, e.text);
    const key = rawKind === 'mode'
      ? `mode|${normalizeDedupeText(e.text)}`
      : cls ? `${cls}|${normalizeDedupeText(e.text)}` : null;
    const at = key ? dedupeIndex.get(key) : undefined;
    if (key && at !== undefined) {
      const prev = dedupedTimeline[at];
      prev.count = (prev.count ?? 1) + (e.count ?? 1);
      prev.lastAt = Math.max(prev.lastAt ?? prev.at, e.lastAt ?? e.at);
      dedupedAway += e.count ?? 1;
    } else {
      if (key) dedupeIndex.set(key, dedupedTimeline.length);
      dedupedTimeline.push(e);
    }
  }
  // gap 只在本会话时间窗内有意义（G9）：协同事件常带
  // 几天前的旧事件，跨窗间隔不是本轮停滞（真实日志
  // stalls gapMs 高达 92369434）；无 trace 时退回全程
  const inSession = (at: number): boolean =>
    traceStart == null || traceEnd == null
    || (at >= traceStart && at <= traceEnd);
  for (let i = 1; i < dedupedTimeline.length; i++) {
    dedupedTimeline[i].gapMs = inSession(dedupedTimeline[i].at)
      && inSession(dedupedTimeline[i - 1].at)
      ? Math.max(0, dedupedTimeline[i].at - dedupedTimeline[i - 1].at)
      : 0;
  }
  const truncated = dedupedTimeline.length > MAX_EVENTS;
  const kept = truncated
    ? dedupedTimeline.slice(-MAX_EVENTS) : dedupedTimeline;

  // ---- summary：拿来先看这段，定位慢/笨/错在哪 ----
  const byKind: Record<string, number> = {};
  // 分类计数按合并 count 加权：pruneEvents 是总出现次数，
  // timelineEvents 是去重后条数，两者都如实给
  for (const e of kept) {
    byKind[e.kind] = (byKind[e.kind] ?? 0) + (e.count ?? 1);
  }
  const toolEvents = kept.filter((e) => e.kind === 'tool');
  const slowestTools = [...toolEvents]
    .filter((e) => e.toolMs != null)
    .sort((a, b) => (b.toolMs ?? 0) - (a.toolMs ?? 0))
    .slice(0, 10)
    .map((e) => ({ toolMs: e.toolMs, text: e.text.slice(0, 200) }));
  const stalls = kept.filter((e) => inSession(e.at))
    .sort((a, b) => b.gapMs - a.gapMs).slice(0, 10)
    .filter((e) => e.gapMs > 0)
    .map((e) => ({ gapMs: e.gapMs, before: e.text.slice(0, 200), kind: e.kind }));
  // 重复事件（同文案多次出现 = 重复试/刷屏信号）
  const textCount = new Map<string, number>();
  for (const e of kept) {
    const k = e.text.slice(0, 120);
    textCount.set(k, (textCount.get(k) ?? 0) + (e.count ?? 1));
  }
  const repeated = [...textCount.entries()]
    .filter(([, c]) => c >= 3).sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([text, count]) => ({ count, text }));
  const usage = messages.filter((m) => m.usage);
  const board = input.board ?? null;
  const lanes = input.lanes ?? null;
  const teamByType: Record<string, number> = {};
  for (const e of input.teamEvents ?? []) {
    teamByType[e.type] = (teamByType[e.type] ?? 0) + 1;
  }
  const nodeByKind: Record<string, number> = {};
  for (const n of input.nodes ?? []) {
    nodeByKind[n.kind] = (nodeByKind[n.kind] ?? 0) + 1;
  }

  const summary: Record<string, unknown> = {
    version: input.version ?? input.health?.version ?? '未知',
    shellVersion: input.health?.shellVersion ?? null,
    core: input.health?.core ?? null,
    coreVersion: input.coreVersion ?? input.health?.coreVersion
      ?? input.health?.codeVersion ?? modeInfo.coreVersion ?? null,
    requestedMode: input.requestedMode
      ?? modeInfo.requestedMode ?? null,
    finalMode: input.finalMode ?? modeInfo.finalMode ?? null,
    modeSource: input.modeSource ?? modeInfo.modeSource ?? null,
    solvingContext: input.solvingContext
      ?? modeInfo.solvingContext ?? null,
    sessionId: input.sessionId ?? null,
    sessionTitle: clip(input.sessionTitle ?? '', 200),
    wallMs: traceStart != null && traceEnd != null
      ? traceEnd - traceStart : null,
    messages: messages.length,
    timelineEvents: kept.length,
    timelineDedupedAway: dedupedAway,
    timelineTruncated: truncated,
    eventsByKind: byKind,
    // 调用数只数发起（tool-start/旧式 tool），完成事件
    // 不重复计（旧口径 start+done+播报复述全算，116 虚高）
    toolCalls: kept.filter((e) => e.source === 'trace:tool-start'
      || e.source === 'trace:tool')
      .reduce((a, e) => a + (e.count ?? 1), 0),
    toolMsKnown: toolEvents.reduce((a, e) => a + (e.toolMs ?? 0), 0),
    slowestTools,
    stalls,
    repeated,
    pruneEvents: byKind.prune ?? 0,
    noSolutionEvents: byKind['no-solution'] ?? 0,
    errorEvents: byKind.error ?? 0,
    // token 汇总与 lane 对齐（0.7.0 汇总 0 vs lane 69077）
    tokens: (() => {
      const prompt = usage.reduce((a, m) => a + (m.usage?.prompt ?? 0), 0);
      const replyU = usage.reduce((a, m) => a + (m.usage?.reply ?? 0), 0);
      const totalU = usage.reduce((a, m) => a + (m.usage?.total ?? 0), 0);
      // 以 lane 为准：各路之和 / lane-rate aggTokens /
      // 播报累计三口径取大，无 usage 时也不为 0
      const laneTotal = Math.max(lanes?.totalTokens ?? 0,
        lanes?.aggTokens ?? 0, narrationTokens);
      const fromLanes = laneTotal > replyU;
      return {
        prompt,
        reply: fromLanes ? laneTotal : replyU,
        total: Math.max(totalU, prompt + (fromLanes ? laneTotal : replyU)),
        laneTotal,
        aggTokens: lanes?.aggTokens ?? 0,
        narrationTokens,
        source: fromLanes ? 'lanes（usage 缺失，以各路累计对齐）' : 'usage',
        estimatedRows: usage.filter((m) => m.usage?.estimated).length,
      };
    })(),
    lanes: lanes ? {
      count: lanes.lanes.length,
      totalTokens: lanes.totalTokens,
      aggRate5s: Math.round(lanes.aggRate5s),
      elapsedSecs: Math.round(lanes.elapsedSecs),
      rows: lanes.lanes.map((l) => ({
        lane: l.lane, model: l.model, tokens: l.tokens,
        reasoningTokens: l.reasoningTokens,
        toolSecs: Math.round(l.toolSecs), modelSecs: Math.round(l.modelSecs),
        elapsedSecs: Math.round(l.elapsedSecs),
        done: l.done, failed: l.failed, phase: l.phase,
        estimated: l.estimated,
      })),
    } : null,
    board: board ? {
      seq: board.seq,
      facts: board.facts.length,
      factsRefuted: board.facts.filter((f) => f.refuted).length,
      intents: board.intents.length,
      intentsDone: board.intents.filter((i) => i.done).length,
      intentsEliminated: board.intents.filter((i) => i.eliminated).length,
      hints: board.hints.length,
      rejected: board.rejected.length,
      goal: board.goal ? clip(board.goal.text, 300) : null,
    } : null,
    team: { role: input.teamRole ?? null, eventsByType: teamByType },
    errors: (input.errors ?? []).length,
    redacted: '密钥/token/密码/flag全文/邮箱账号已脱敏',
  };

  return {
    schema: DIAG_SCHEMA,
    exportedAt: new Date(exportedAt).toISOString(),
    summary,
    timeline: kept,
    board: redactValue(board),
    lanes: redactValue(lanes),
    team: {
      role: input.teamRole ?? null,
      ...(input.teamNote ? { note: input.teamNote } : {}),
      events: (input.teamEvents ?? []).slice(-1000).map((e) => ({
        seq: e.seq, type: e.type, memberId: e.memberId ?? null,
        at: e.at ?? null, payload: redactValue(e.payload ?? null),
      })),
    },
    errors: input.errors ?? [],
    messages: messages.map((m) => ({
      role: m.role, created: m.created ?? null,
      text: clip(m.text, 4000),
      usage: m.usage ?? null,
      trace: m.trace ? {
        startedAt: m.trace.startedAt, endedAt: m.trace.endedAt ?? null,
        wallMs: (m.trace.endedAt ?? m.trace.startedAt) - m.trace.startedAt,
        events: m.trace.events.length,
      } : null,
    })),
    nodes: { count: (input.nodes ?? []).length, byKind: nodeByKind },
  };
}

export function renderDiagLog(input: DiagInput): string {
  return JSON.stringify(buildDiagLog(input), null, 1);
}
