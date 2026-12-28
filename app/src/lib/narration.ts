// 过程播报前端类型与兜底推导：结构化播报由 sidecar 本地叙述
// 引擎生成（零模型 token），对话进度流与链式控制台读同一份
// trace 播报事件（同源）；旧 trace 无结构化播报时，按工具/路
// 事件本地模板推导一份快照兜底，不让用户只看到文件/工具名。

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
  subgoals?: NarrationSubgoal[];
  progressPct?: number; kpHeadline?: string;
  stage: string; stageIdx: number; round: number; headline: string;
  lanes: NarrationLane[];
  facts: { text: string; evidence?: string | null; source?: string }[];
  factCount: number;
  intents: { text: string; claimedBy?: string | null }[];
  next: string; stuck: string;
  eta: { lo: number; hi: number; text: string };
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

export const NARRATION_STAGES = ['侦察', '定位', '利用', '验证', '汇总', '完成'];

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

/** 旧 trace 兜底推导：阶段/各路/事实/卡点/预计剩余本地模板。 */
export function deriveNarration(
  events: TraceEventLike[],
): NarrationSnapshot | null {
  const narr = events.filter((e) => e.kind === 'narration' && e.narration);
  if (narr.length) return narr[narr.length - 1].narration ?? null;
  if (!events.length) return null;
  let stageIdx = 0;
  let stuck = '';
  const facts: NarrationSnapshot['facts'] = [];
  const laneMap = new Map<string, NarrationLane>();
  const lane = (label: string) => {
    const key = label || '主路';
    if (!laneMap.has(key)) {
      const role = laneMap.size === 0 || /主/.test(key) ? '主路'
        : /队友|队员/.test(key) ? '队友路' : '副路';
      laneMap.set(key, { label: key, role, state: '执行中', doing: '正在推进' });
    }
    return laneMap.get(key)!;
  };
  for (const e of events) {
    const t = e.text;
    const laneName = t.match(/^(路\d+[^·：]*|主路|主智能体)/)?.[1]?.trim();
    if (/校验|验证|flag\s*\{|目标达成/.test(t)) stageIdx = Math.max(stageIdx, 3);
    else if (/payload|利用|构造|绕过|求逆|解密/.test(t)) stageIdx = Math.max(stageIdx, 2);
    else if (/入口|定位|已确认/.test(t)) stageIdx = Math.max(stageIdx, 1);
    if (/汇总|裁决/.test(t)) stageIdx = Math.max(stageIdx, 4);
    const fm = t.match(/(?:FACT:|事实[:：]|新事实[:：])\s*([^\n|]+)/);
    if (fm && !facts.some((f) => factKeyOf(f.text) === factKeyOf(fm[1].trim()))) {
      facts.push({ text: clip(fm[1].trim(), 120) });
      stageIdx = Math.max(stageIdx, 1);
    }
    if (e.kind === 'tool-start') {
      const l = lane(laneName ?? '主路');
      l.state = '执行中';
      l.doing = /解压|unzip/i.test(t) ? '正在解开附件、看里面有什么'
        : /grep|search|搜索/i.test(t) ? '正在搜关键线索、缩小范围'
        : /读|read|cat/i.test(t) ? '正在读内容、摸清结构'
        : /写|write/i.test(t) ? '正在写脚本/文件、把想法落成可跑的东西'
        : '正在跑命令实测、看真实输出';
    } else if (e.kind === 'tool-error' || e.kind === 'lane-failed') {
      stuck = humanizeToolError(t);
      lane(laneName ?? '主路').doing = stuck;
    } else if (e.kind === 'lane-done') {
      const l = lane(laneName ?? '主路');
      l.state = '完成'; l.doing = '本轮跑完，产出已回黑板';
    } else if (e.kind === 'lane-start') {
      const l = lane(laneName ?? '主路');
      l.state = '执行中'; l.doing = '独立探索一条假设、找证据';
    }
  }
  if (!laneMap.size) lane('主路');
  const stage = NARRATION_STAGES[stageIdx];
  const etaMap: Record<string, [number, number]> = {
    '侦察': [3, 5], '定位': [2, 4], '利用': [1, 3],
    '验证': [1, 1], '汇总': [0, 1], '完成': [0, 0],
  };
  const [lo, hi] = etaMap[stage];
  const next = stageIdx >= 4 ? '主路汇总裁决各路结果'
    : facts.length ? '基于已有事实推进下一步方向，跑出新事实再重规划'
    : '先摸清题面和附件里有什么，再定方向';
  const etaText = `预计剩余约 ${lo === hi ? lo : `${lo}-${hi}`} 轮（估算）`;
  const lanes = [...laneMap.values()];
  const text = clip(`【${stage}阶段】`
    + lanes.map((l) => `${l.role}（${clip(l.label, 26)}）${l.state}：${l.doing}`).join('；')
    + `。${facts.length ? `已确认 ${facts.length} 条事实，最新：${clip(facts[facts.length - 1].text, 60)}` : '还没有确认的事实'}。`
    + `下一步：${next}。${stuck ? `卡点：${stuck}。` : ''}${etaText}。`, 380);
  const subgoalNames = ['侦察定型', '定位关键点', '原语验证',
    '完整利用', '结论验证'];
  const doneCount = Math.min(5, stageIdx + (facts.length ? 1 : 0));
  return {
    stage, stageIdx, round: 1, headline: '', lanes,
    keypoints: facts.slice(-3).map((f) => ({
      level: 'progress' as const, score: 50, emoji: '📌',
      title: '实测进展', text: f.text })),
    breakthrough: null,
    subgoals: subgoalNames.map((name, i) => ({
      name, state: i < doneCount ? 'done' as const
        : i === doneCount ? 'active' as const : 'todo' as const })),
    progressPct: Math.min(96, doneCount * 20),
    kpHeadline: facts.length
      ? `📌 最新进展：${clip(facts[facts.length - 1].text, 60)}`
      : '尚未突破：先侦察定型，找第一个关键点',
    facts: facts.slice(-5), factCount: facts.length, intents: [],
    next, stuck, eta: { lo, hi, text: etaText }, goal: '',
    elapsedMs: 0, at: events[events.length - 1]?.at ?? 0, text,
  };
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
    out.push({ at: e.at, text: keyText, stage: snap?.stage ?? '' });
  }
  return out;
}

/** V17 阶段进度（0..100）：阶段序号为主、ETA 轮次微调，
 *  完成恒 100；只作可视进度不冒充真实完成率。 */
export function stageProgress(snap: NarrationSnapshot): number {
  if (snap.stageIdx >= NARRATION_STAGES.length - 1) return 100;
  const base = snap.stageIdx / (NARRATION_STAGES.length - 1) * 100;
  const etaBonus = Math.max(0, 8 - (snap.eta?.hi ?? 4) * 2);
  return Math.min(96, Math.round(base + etaBonus));
}
/** V17 证据置信文案：有结构化 confidence 用之，无则按事实证据算。 */
export function confidenceText(snap: NarrationSnapshot): string {
  const c = (snap as { confidence?: { text?: string } }).confidence;
  if (c?.text) return c.text;
  if (!snap.factCount) return '尚无确认事实，播报仅为计划';
  const backed = snap.facts.filter((f) => f.evidence).length;
  return `带证据事实 ${backed}/${snap.facts.length}（最近事实口径）`;
}
export function elapsedText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}
