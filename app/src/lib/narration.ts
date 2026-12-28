// 过程播报前端类型与兜底推导：结构化播报由 sidecar 本地叙述
// 引擎生成（零模型 token），对话进度流与链式控制台读同一份
// trace 播报事件（同源）；旧 trace 无结构化播报时，只按真实
// 工具/路/事实事件推导，无真实事件返回 null（等待首帧），
// 不编 CTF 五段阶段/百分比/ETA（0.7.5 U1/U2）。

export interface NarrationLane {
  label: string; role: string; state: string; doing: string;
}
export interface NarrationKeypoint {
  level: 'goal' | 'breakthrough' | 'progress';
  score: number; emoji: string; title: string; text: string;
  evidence?: string; source?: string; factId?: number | null;
}
export interface NarrationSubgoal {
  name: string; state: 'done' | 'active' | 'todo';
}
export interface NarrationSnapshot {
  keypoints?: NarrationKeypoint[];
  breakthrough?: NarrationKeypoint | null;
  /** 旧 trace 残留字段，新播报不再产出，界面不渲染 */
  subgoals?: NarrationSubgoal[];
  progressPct?: number; kpHeadline?: string;
  stage?: string; stageIdx?: number; round: number; headline: string;
  lanes: NarrationLane[];
  facts: { text: string; evidence?: string | null; source?: string }[];
  factCount: number;
  intents: { text: string; claimedBy?: string | null }[];
  next: string; stuck: string;
  eta?: { lo: number; hi: number; text: string };
  goal: string; elapsedMs: number; at: number; text: string;
  totalTokens?: number;
  /** 同文剪枝/汇总模板合并计数（sidecar 叙述层） */
  repeatCounts?: { prune: number; summary: number;
    suppressed: number };
  signature?: string;
}
export interface TraceEventLike {
  kind: string; text: string; at: number;
  agent?: string; count?: number; lastAt?: number;
  narration?: NarrationSnapshot;
}

/** 播报签名：内容不变签名不变，面板据此门控不重渲染/不闪烁。 */
export function narrationSignature(events: TraceEventLike[]): string {
  const narr = events.filter((e) => e.kind === 'narration');
  const last = narr[narr.length - 1];
  if (last?.narration?.signature)
    return `${narr.length}:${last.narration.signature}`;
  if (last) return `${narr.length}:${last.at}:${last.text}`;
  // 无结构化播报：用事件尾部签名，推导结果随事件变化才更新
  const tail = events.slice(-12)
    .map((e) => `${e.kind}|${e.text}`).join('§');
  return `derive:${events.length}:${tail}`;
}

const clip = (s: string, n: number) =>
  s.length > n ? `${s.slice(0, n - 1)}…` : s;

/** 工具错误人话（与 sidecar narration.mjs 同口径镜像）。 */
export function humanizeToolError(text: string): string {
  const raw = clip(String(text || '').replace(/\s+/g, ' ').trim(), 60);
  const rules: [RegExp, string][] = [
    [/enoent|no such file|文件不存在|找不到文件|路径不存在/i,
      '要找的文件/路径不存在，正在换路径重新定位'],
    [/eacces|eperm|permission denied|access denied|权限不足|拒绝访问/i,
      '没权限碰这个位置，正在换目录或等权限档调整'],
    [/timed? ?out|etimedout|超时/i, '这步等太久超时了，正在缩小范围或拆小步重试'],
    [/command not found|not recognized as|未安装|找不到命令/i,
      '要用的工具没装，正在给安装命令或换等价工具'],
    [/econnrefused|connection refused|连接被拒绝|连不上|无法连接/i,
      '连不上目标服务，正在查端口和服务是否开着'],
    [/\b401\b|\b403\b|unauthorized|forbidden|密钥.*(无效|错误)|鉴权失败/i,
      '密钥或权限被对方拒绝，正在换可用凭据或路线'],
    [/\b429\b|rate.?limit|限流|too many requests/i, '被限流了，正在等一等或换一路继续'],
    [/module not found|no module named|importerror|cannot find module|缺.*(库|依赖|模块)/i,
      '缺依赖库，正在装依赖或改用已有库'],
    [/syntaxerror|syntax error|语法错误|parse error|解析失败/i,
      '脚本/数据格式有错，正在改了再跑'],
    [/校验不通过|验证失败|incorrect|wrong|不正确/i,
      '验证没通过，说明假设不对，正在换假设'],
  ];
  for (const [re, human] of rules)
    if (re.test(text)) return raw ? `${human}（原文：${raw}）` : human;
  return raw ? `这步没跑通，正在看输出换办法（原文：${raw}）`
    : '这步没跑通，正在换办法绕过去';
}

const factKeyOf = (s: string) => s.toLowerCase()
  .replace(/[\s，。；：、,.!?！？|｜\-—_]+/g, '');

/** 旧 trace 兜底推导：只报真实事件——各路状态/在做什么
 *  （事件原文）、已确认事实、工具错误卡点、已用时。
 *  无工具/路/事实真实事件返回 null，界面显等待首帧，
 *  不拿模板阶段/百分比/ETA 填充（U2）。 */
export function deriveNarration(
  events: TraceEventLike[],
): NarrationSnapshot | null {
  const narr = events.filter((e) => e.kind === 'narration' && e.narration);
  if (narr.length) return narr[narr.length - 1].narration ?? null;
  const facts: NarrationSnapshot['facts'] = [];
  const laneMap = new Map<string, NarrationLane>();
  let stuck = '';
  let real = 0;
  const lane = (label: string) => {
    const key = label || '主路';
    if (!laneMap.has(key)) {
      const role = /主/.test(key) || /^路1(?!\d)/.test(key) ? '主路'
        : /队友|队员/.test(key) ? '队友路' : '副路';
      laneMap.set(key, { label: key, role, state: '未开始', doing: '' });
    }
    return laneMap.get(key)!;
  };
  for (const e of events) {
    const t = e.text || '';
    const laneName = e.agent
      || t.match(/^(路\d+[^·：]*|主路|主智能体)/)?.[1]?.trim();
    const fm = t.match(/(?:FACT:|事实[:：]|新事实[:：])\s*([^\n|]+)/);
    if (fm && !facts.some((f) => factKeyOf(f.text) === factKeyOf(fm[1].trim()))) {
      facts.push({ text: clip(fm[1].trim(), 120) });
      real++;
    }
    if (e.kind === 'tool-start' || e.kind === 'tool-done') {
      const l = lane(laneName ?? '主路');
      l.state = '执行中';
      l.doing = clip(t.replace(/^[^·]*·\s*/, ''), 80);
      real++;
    } else if (e.kind === 'tool-error' || e.kind === 'lane-failed') {
      stuck = humanizeToolError(t);
      const l = lane(laneName ?? '主路');
      l.state = e.kind === 'lane-failed' ? '失败' : '执行中';
      l.doing = stuck;
      real++;
    } else if (e.kind === 'lane-done') {
      const l = lane(laneName ?? '主路');
      l.state = '完成'; l.doing = clip(t, 80);
      real++;
    } else if (e.kind === 'lane-start' || e.kind === 'claim') {
      const l = lane(laneName ?? '主路');
      l.state = '执行中'; l.doing = clip(t, 80);
      real++;
    }
  }
  if (!real) return null;
  const lanes = [...laneMap.values()];
  const firstAt = events[0]?.at ?? 0;
  const lastAt = events[events.length - 1]?.at ?? firstAt;
  const text = clip([
    lanes.filter((l) => l.doing).map((l) =>
      `${l.role}（${clip(l.label, 26)}）${l.state}：${l.doing}`).join('；'),
    facts.length
      ? `已确认 ${facts.length} 条事实，最新：${clip(facts[facts.length - 1].text, 60)}`
      : '',
    stuck ? `卡点：${stuck}` : '',
    `已用时 ${elapsedText(Math.max(0, lastAt - firstAt))}`,
  ].filter(Boolean).join('。') + '。', 380);
  return {
    round: 1, headline: '', lanes,
    keypoints: facts.slice(-3).map((f) => ({
      level: 'progress' as const, score: 50, emoji: '📌',
      title: '实测进展', text: f.text })),
    breakthrough: null,
    kpHeadline: facts.length
      ? `📌 最新进展：${clip(facts[facts.length - 1].text, 60)}` : '',
    facts: facts.slice(-5), factCount: facts.length, intents: [],
    next: '', stuck, goal: '',
    elapsedMs: Math.max(0, lastAt - firstAt), at: lastAt, text,
  };
}

/** 控制台播报绑定本轮（U1）：生成中只认最后一条消息的
 *  trace（本轮占位），本轮还没落占位/无帧时显等待首帧，
 *  绝不拿上一轮冒充实时；非生成中展示的旧轮标「上一轮」。
 *  roundKey 绑消息序号+trace 起始时刻，换轮强制重挂面板。 */
export interface ConsoleNarrationSelection {
  events: TraceEventLike[];
  startedAt?: number;
  roundKey: string;
  state: 'live' | 'waiting' | 'previous' | 'none';
  label: string;
}
export function selectConsoleNarration(
  messages: { role: string;
    trace?: { startedAt: number; endedAt?: number;
      events: TraceEventLike[] } }[],
  live: boolean,
): ConsoleNarrationSelection {
  const lastIdx = messages.length - 1;
  const last = messages[lastIdx];
  if (live) {
    if (last?.role === 'assistant' && last.trace) {
      return {
        events: last.trace.events, startedAt: last.trace.startedAt,
        roundKey: `${lastIdx}:${last.trace.startedAt}`,
        state: 'live', label: '本轮实时',
      };
    }
    // 本轮占位还没落（附件展开/建会话中）：等待首帧，
    // 上一轮 trace 不进控制台冒充本轮
    return { events: [], roundKey: `waiting:${lastIdx}`,
      state: 'waiting', label: '等待首帧' };
  }
  for (let i = lastIdx; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'assistant' && m.trace?.events.length) {
      return {
        events: m.trace.events, startedAt: m.trace.startedAt,
        roundKey: `${i}:${m.trace.startedAt}`,
        state: 'previous', label: '上一轮',
      };
    }
  }
  return { events: [], roundKey: 'none', state: 'none', label: '' };
}

/** 历史播报时间线（回看，默认折叠）：只显关键点——每条
 *  只留 headline/关键点头条；相同/近似全局去重。 */
export function narrationTimeline(events: TraceEventLike[]) {
  const out: { at: number; text: string; stage: string }[] = [];
  const seen = new Set<string>();
  for (const e of events) {
    if (e.kind !== 'narration') continue;
    const snap = e.narration;
    const keyText = snap?.headline || snap?.kpHeadline || e.text;
    const key = keyText.toLowerCase().replace(/\d+(\.\d+)?/g, '#')
      .replace(/[\s，。；：、,.!?！？|｜\-—_（）()【】\[\]]+/g, '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ at: e.at, text: keyText, stage: '' });
  }
  return out;
}

/** V17 证据置信文案：有结构化 confidence 用之，无则按事实证据算。 */
export function confidenceText(snap: NarrationSnapshot): string {
  const c = (snap as { confidence?: { text?: string } }).confidence;
  if (c?.text) return c.text;
  if (!snap.factCount) return '尚无确认事实';
  const backed = snap.facts.filter((f) => f.evidence).length;
  return `带证据事实 ${backed}/${snap.facts.length}（最近事实口径）`;
}
export function elapsedText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}
