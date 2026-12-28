// 过程播报叙述引擎（本地模板生成，零模型 token）：吃黑板事件
// （fact/intent/淘汰/证伪/目标/被拒）、工具事件、各路状态事件，
// 产出人话播报——当前阶段（侦察/定位/利用/验证/汇总）、每路
// 正在做什么、已产出什么事实、下一步打算、卡在哪、预计剩余
// （阶段/轮次估算，标注估算）。模型自述摘要有则用（调用方从
// 已有产出里摘一句传入，不额外调模型），无则模板兜底。
// 0.7.1 去模板化：播报正文只报增量真实内容（哪路验证哪个
// 假设/刚拿到什么证据/工具真实输出要点/下一步为什么），不再
// 每帧复读阶段+各路状态+事实数+ETA 全套模板；相同/近似
// 事件（数字不同也算近似，如剪枝连发）全局只报一次。
// 签名门控：播报内容签名不变不重复发（心跳只涨秒数不刷屏、
// 界面不闪烁）；历史播报只追加，时间线可回看。
// 文献依据（忆链文献优化报告-20261227）：§3 ReAct 工具锚定
// ——播报只报工具/黑板实测事实、无证据明示缺证据；§5 推理
// 预算分配——叙述本地模板生成不额外烧模型 token；§7 过程
// 验证——目标达成播报须带支撑事实核对；§8 D-CIPHER/EnIGMA/
// HackSynth 全轨迹+反馈摘要——历史播报时间线即轨迹摘要回看。
// 反模式规避：不做纯自省式播报（无外部反馈的自评不进播报，
// 模型自述仅摘已有产出首句且标注自述）。

import { narrationConfidence } from './innovation.mjs';
import { deriveKeypoints } from './keypoints.mjs';

export const STAGES = ['侦察', '定位', '利用', '验证', '汇总', '完成'];
// 各阶段预计剩余轮次区间（估算口径：首轮侦察+跟进轮+汇总）
const STAGE_ETA = {
  '侦察': [3, 5], '定位': [2, 4], '利用': [1, 3],
  '验证': [1, 1], '汇总': [0, 1], '完成': [0, 0],
};
const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// 工具名/参数 → 人话动作（不是只列工具名/文件名：说清在干什么、
// 为什么）。顺序敏感：先具体后泛化。
const TOOL_VERBS = [
  [/unzip|解压|extract|7z|tar/i, '正在解开附件、看里面有什么'],
  [/grep|search|搜索|查找|find/i, '正在搜关键线索、缩小范围'],
  [/read|cat|open|读|查看|list|ls|dir|列/i, '正在读内容、摸清结构'],
  [/write|edit|写|保存/i, '正在写脚本/文件、把想法落成可跑的东西'],
  [/exec|run|shell|command|bash|python|运行|执行|命令/i, '正在跑命令实测、看真实输出'],
  [/fetch|http|request|网络|请求|curl/i, '正在请求远端、拿真实响应'],
  [/download|下载/i, '正在下载需要的东西'],
];
export function humanizeTool(name, detail = '') {
  const hay = `${name || ''} ${detail || ''}`;
  for (const [re, verb] of TOOL_VERBS) if (re.test(hay)) return verb;
  return name ? `正在用「${clip(name, 24)}」处理这一步` : '正在处理这一步';
}

// 工具错误 → 人话：说清卡在哪、正在怎么绕，原文只留短摘
// 要（不把英文堆栈/errno 原样甩给用户）。category 供去重：
// 同一路同一类错误重复出现只报一次。
const TOOL_ERROR_RULES = [
  ['not-found', /enoent|no such file|not found.*(file|path)|文件不存在|找不到文件|路径不存在/i,
    '要找的文件/路径不存在，正在换路径重新定位'],
  ['permission', /eacces|eperm|permission denied|access denied|权限不足|拒绝访问|越界.*拒绝/i,
    '没权限碰这个位置，正在换目录或等权限档调整'],
  ['timeout', /timed? ?out|etimedout|超时/i,
    '这步等太久超时了，正在缩小范围或拆小步重试'],
  ['no-tool', /command not found|not recognized as|未安装|找不到命令|no such command/i,
    '要用的工具没装，正在给安装命令或换等价工具'],
  ['conn', /econnrefused|connection refused|连接被拒绝|连不上|无法连接|econnreset/i,
    '连不上目标服务，正在查端口和服务是否开着'],
  ['auth', /\b401\b|\b403\b|unauthorized|forbidden|密钥.*(无效|错误)|鉴权失败/i,
    '密钥或权限被对方拒绝，正在换可用凭据或路线'],
  ['rate', /\b429\b|rate.?limit|限流|too many requests/i,
    '被限流了，正在等一等或换一路继续'],
  ['dep', /module not found|no module named|importerror|cannot find module|缺.*(库|依赖|模块)/i,
    '缺依赖库，正在装依赖或改用已有库'],
  ['syntax', /syntaxerror|syntax error|语法错误|parse error|解析失败/i,
    '脚本/数据格式有错，正在改了再跑'],
  ['verify', /校验不通过|验证失败|incorrect|wrong|不正确/i,
    '验证没通过，说明假设不对，正在换假设'],
];
export function humanizeToolError(name, detail = '') {
  const raw = clip(detail || name || '', 60);
  const hay = `${name || ''} ${detail || ''}`;
  for (const [category, re, human] of TOOL_ERROR_RULES)
    if (re.test(hay)) return { category, text: raw ? `${human}（原文：${raw}）` : human };
  return { category: 'generic',
    text: raw ? `这步没跑通，正在看输出换办法（原文：${raw}）`
      : '这步没跑通，正在换办法绕过去' };
}

// 文本关键词 → 阶段信号（fact/intent/工具细节里出现即推进）
const STAGE_SIGNALS = [
  ['验证', /校验|验证|远端.*(correct|通过)|flag\s*\{|拿到\s*flag|目标达成|复现成功/i],
  ['利用', /payload|利用|构造|绕过|注入|求逆|解密|还原.*(变换|算法)|exp\b|脚本.*(跑|运行)/i],
  ['定位', /入口|定位|变换函数|漏洞点|关键(函数|常量|参数)|已确认.*(在|是)/i],
];

// ---------- 同文事件去重合并计数（0.7.4 路B） ----------
// 0.7.3 实机：剪枝同文连发 357 次进诊断、汇总模板复读。
// 三层同口径（sidecar narration / 前端 trace / 诊断导出）：
// 只对剪枝与汇总模板两类模板事件去重，归一化数字/标点后
// 同文只报一次，后续只累加计数，终局合并报 ×N；工具/黑板/
// lane-rate 等真实增量事件永不抑制。
export function normalizeDedupeText(text) {
  return String(text || '').toLowerCase()
    .replace(/\d+(\.\d+)?/g, '#')
    .replace(/[\s，。；：、,.!?！？|｜\-—_（）()【】\[\]·]+/g, '');
}
const SUMMARY_TEMPLATE_RE =
  /开始汇总|开始裁决|汇总裁决|汇总中|主路汇总|主智能体汇总|汇总各路|裁决各路|汇总模板/;
/** 事件去重类别：'prune' | 'summary' | null（不去重） */
export function dedupeClassOf(kind, text) {
  const k = String(kind || '');
  const t = String(text || '');
  if (k === 'board' || k === 'lane-rate' || k.startsWith('tool')) return null;
  if (/剪枝|长尾放弃/.test(t)) return 'prune';
  if (SUMMARY_TEMPLATE_RE.test(t)
    && ['thinking', 'info', 'lane-start', 'narration', ''].includes(k))
    return 'summary';
  return null;
}
/** 原始事件流去重器（server 转发层用）：首条放行、同文抑制计数。 */
export function createEventDeduper() {
  const seen = new Map(); // key -> {cls, count}
  return {
    /** 返回 true=抑制（重复），false=放行 */
    check(ev) {
      if (!ev || typeof ev !== 'object') return false;
      const cls = dedupeClassOf(ev.kind, ev.text);
      if (!cls) return false;
      const key = `${cls}|${ev.agent || ''}|${normalizeDedupeText(ev.text)}`;
      const hit = seen.get(key);
      if (hit) { hit.count++; return true; }
      seen.set(key, { cls, count: 1 });
      return false;
    },
    /** 各类总出现次数（含首条）与被抑制条数 */
    counts() {
      const out = { prune: 0, summary: 0, suppressed: 0 };
      for (const v of seen.values()) {
        out[v.cls] += v.count;
        out.suppressed += v.count - 1;
      }
      return out;
    },
    summaryText() {
      const c = this.counts();
      if (!c.suppressed) return '';
      const parts = [];
      if (c.prune > 1) parts.push(`剪枝×${c.prune}`);
      if (c.summary > 1) parts.push(`汇总模板×${c.summary}`);
      return `同文事件已合并计数：${parts.join('、')}（各只报一次，重复帧已抑制）`;
    },
  };
}

export function laneRoleOf(label, index) {
  if (index === 0 || /主路|主智能体|bootstrap|reason|汇总/.test(label || ''))
    return '主路';
  if (/队友|队员|team/i.test(label || '')) return '队友路';
  return '副路';
}

/** 把 core/sidecar 各种事件形状归一成叙述引擎事件。 */
export function normalizeEvent(ev) {
  if (!ev || typeof ev !== 'object') return null;
  if (ev.event === 'tool') {
    return {
      type: ev.phase === 'start' ? 'tool-start'
        : ev.phase === 'error' ? 'tool-error' : 'tool-done',
      agent: ev.agent || '', name: ev.name || '',
      detail: String(ev.args || ev.result || ''),
      summary: ev.summary || '',
    };
  }
  const kind = String(ev.kind || '');
  const text = String(ev.text || '');
  const agent = String(ev.agent || '');
  if (kind === 'board' && ev.board) return { type: 'board', agent, board: ev.board, text };
  if (kind === 'claim') return { type: 'claim', agent, intent: ev.intent || text };
  if (kind === 'lane-rate') return { type: 'lane-rate', agent,
    tokens: Number(ev.tokens) || 0, phase: ev.phase || '',
    aggTokens: Number(ev.aggTokens) || 0, text };
  if (kind === 'lane-start') return { type: 'lane-start', agent, phase: ev.phase || text, text };
  if (kind === 'lane-done') return { type: 'lane-done', agent, text, summary: ev.summary || '' };
  if (kind === 'lane-failed') return { type: 'lane-failed', agent, text };
  if (kind === 'multi-done' || kind === 'done') return { type: 'done', agent, text };
  if (kind === 'multi-start') return { type: 'start', agent, text };
  if (kind === 'tool-start' || kind === 'tool-done' || kind === 'tool-error') {
    // sidecar laneToolEvent 已拼成「路名 · 调用工具 X · 参数」
    const m = text.match(/(?:调用工具|工具完成|工具出错)\s*([^\s·]*)\s*(?:·\s*(.*))?$/);
    return { type: kind, agent, name: m?.[1] || '', detail: m?.[2] || text, text };
  }
  // 剪枝单独归类：monitor 连发同文时叙述层全局只报一次
  // （0.7.0 剪枝 26 次重复 25 次，含「汇总裁决」还被误判
  // summary-start，汇总模板又复读 8+5 次）
  if (/剪枝|长尾放弃/.test(text) && kind !== 'board')
    return { type: 'prune', agent, text };
  // 汇总开始只认明确信号：lane-start 汇总阶段或「开始汇总」
  // 明文；规划/剪枝/计量带「汇总/裁决」字样不算
  if (kind === 'thinking' && /开始汇总|开始裁决/.test(text))
    return { type: 'summary-start', agent, text };
  // 汇总模板复读（「汇总裁决中」类状态句）：只计数不播报，
  // 真汇总开始由 lane-start/summary-start 明文报一次
  if ((kind === 'thinking' || kind === 'info')
    && dedupeClassOf(kind, text) === 'summary')
    return { type: 'summary-template', agent, text };
  // 进度文本里带黑板协议行（core 多路路径无结构化 board 帧时兜底解析）
  const facts = [...text.matchAll(/(?:FACT:|事实[:：])\s*([^\n|]+)/g)]
    .map(m => ({ text: m[1].trim(), source: agent }));
  const intents = [...text.matchAll(/INTENT(?:\[[^\]]*\])?[:：]\s*([^\n]+)/g)]
    .map(m => ({ text: m[1].trim(), source: agent }));
  const goal = text.match(/GOAL(?:\[[^\]]*\])?[:：]\s*([^\n]+)/);
  if (facts.length || intents.length || goal)
    return { type: 'board', agent, text,
      board: { facts, intents, goal: goal ? { text: goal[1].trim(), who: agent } : null } };
  if (kind === 'thinking' || kind === 'info' || text)
    return { type: 'thinking', agent, text, summary: ev.summary || '' };
  return null;
}

export function createNarrator(opts = {}) {
  const now = opts.now || (() => Date.now());
  const stuckMs = opts.stuckMs ?? 45000;
  const startedAt = now();
  let stageIdx = 0;
  let round = 1;
  let lastProgressAt = startedAt;
  let stuck = '';
  let stuckSince = 0;
  let nextStep = '先摸清题面和附件里有什么，再定方向';
  let goalText = '';
  let summarizing = false;
  let doneAll = false;
  const facts = [];        // {text, evidence, source}
  const seenRejected = new Set();   // 全量快照重复帧去重
  const seenToolErrors = new Set(); // 同路同类工具错误只报一次
  const seenFactKeys = new Set();   // 事实近重复去重（归一化）
  let lastHeadline = '';            // 同 headline 连发去重
  let lastHeadlineAt = 0;
  const seenHeadlineKeys = new Set(); // 近似 headline 全局去重（数字归一）
  const seenPruneKeys = new Set();    // 剪枝只报一次
  // 同文合并计数（0.7.4）：剪枝/汇总模板总出现次数进快照
  // repeatCounts，终局播报合并报 ×N，不再连发进 trace/诊断
  const repeatCounts = { prune: 0, summary: 0, suppressed: 0 };
  let lastEmitted = null;  // 上一帧增量基线
  let totalTokens = 0;     // lane-rate 累计（与速率表同源）
  let tokensAtEmit = 0;
  const seenEliminated = new Set(); // 同上（淘汰只报一次）
  const aliveIntents = []; // {id?, text, claimedBy}
  const eliminatedList = []; // 排除死路=进展关键点（外层可见）
  let lastBreakthroughKey = '';
  const history = [];      // 已发播报（时间线回看）
  let lastSig = '';
  const lanes = new Map(); // label -> {label, role, state, doing, since}
  const laneOrder = [];
  // 路名别名归一：初始路表「路1 模型名」，core 事件用
  // 「主智能体/副智能体 N」，不归一面板双份路、播报翻倍
  const resolveLabel = (label) => {
    const t = String(label || '');
    if (/^主智能体/.test(t) && laneOrder.length) return laneOrder[0];
    const m = t.match(/^副智能体\s*(\d+)/);
    if (m && laneOrder[Number(m[1])]) return laneOrder[Number(m[1])];
    return t;
  };
  const ensureLane = (label) => {
    const key = resolveLabel(label) || '主路';
    if (!lanes.has(key)) {
      const role = laneRoleOf(key, laneOrder.length);
      lanes.set(key, {
        label: key, role,
        state: role === '主路' ? '规划中' : '待命',
        doing: role === '主路' ? '正在看题面、拆方向' : '等主路分方向',
        since: now(), tokens: 0,
      });
      laneOrder.push(key);
    }
    return lanes.get(key);
  };
  (opts.lanes || []).forEach(ensureLane);
  if (!laneOrder.length) ensureLane('主路');

  const bumpStage = (name, why) => {
    const i = STAGES.indexOf(name);
    if (i > stageIdx) { stageIdx = i; return why || ''; }
    return '';
  };
  const scanStage = (text) => {
    for (const [name, re] of STAGE_SIGNALS)
      if (re.test(text || '')) return bumpStage(name);
    return '';
  };
  const eta = () => {
    const stage = STAGES[stageIdx];
    let [lo, hi] = STAGE_ETA[stage];
    // 存活意图多 → 还要多跑跟进轮；全被认领且有事实 → 接近收尾
    const open = aliveIntents.filter(i => !i.claimedBy).length;
    if (stage !== '完成' && stage !== '汇总' && open > 2) { lo += 1; hi += 1; }
    if (stuck && stage !== '完成') hi += 1; // 卡住时上界放宽，不假装快好
    const text = stage === '完成' ? '已完成'
      : hi === 0 ? '马上收尾（估算）'
      : `预计剩余约 ${lo === hi ? lo : `${lo}-${hi}`} 轮（估算）`;
    return { lo, hi, text };
  };
  const refreshNext = () => {
    if (doneAll || goalText) { nextStep = goalText ? '核对结论和证据，然后交付' : '汇总各路结果后交付'; return; }
    if (summarizing) { nextStep = '主路汇总裁决各路结果，冲突以证据为准'; return; }
    const open = aliveIntents.find(i => !i.claimedBy);
    if (open) { nextStep = `下一步打算推进方向「${clip(open.text, 42)}」，因为它还没人认领、且能区分当前假设成败`; return; }
    if (aliveIntents.length)
      { nextStep = '等各路把认领的方向跑出带证据事实，主路周期纠偏读全图判跑偏、再定下一步（不干等）'; return; }
    if (facts.length)
      { nextStep = '主路读黑板全图，基于已有事实提新的探索方向'; return; }
    nextStep = '先摸清题面和附件里有什么，再定方向';
  };
  const snapshot = (headline) => {
    refreshNext();
    const e = eta();
    const laneList = laneOrder.map(k => ({ ...lanes.get(k) }));
    const main = laneList.find(l => l.role === '主路');
    // 主路状态口径：规划中/等事实/汇总（执行中/完成/失败除外）
    // 主路本轮完成但整题未完 = 等各路回事实/规划下一步，
    // 不能显示「完成」误导用户以为解完了
    if (main && !doneAll && main.state === '完成') {
      main.state = summarizing ? '汇总'
        : aliveIntents.some(i => i.claimedBy) ? '等事实' : '规划中';
      if (main.state === '等事实')
        main.doing = '等各路回事实，再读全图定下一步';
    } else if (main && !doneAll
      && !['执行中', '失败'].includes(main.state))
      main.state = summarizing ? '汇总'
        : facts.length && aliveIntents.some(i => i.claimedBy) ? '等事实' : '规划中';
    const kp = deriveKeypoints({ facts, eliminated: eliminatedList,
      goal: goalText ? { text: goalText } : null, stageIdx });
    // 增量正文（0.7.1 去模板）：只写本帧新发生的真实内容；
    // 结构化字段仍全量给面板，正文不每帧复读全套模板
    const prev = lastEmitted;
    const changedLanes = laneList.filter(l =>
      !prev || prev.lanes.get(l.label) !== `${l.state}|${l.doing}`);
    const parts = [`【${STAGES[stageIdx]}阶段·第${round}轮】`];
    if (kp.breakthrough && !headline.includes(kp.headline)
      && (!prev || prev.breakthrough !== kp.headline))
      parts.push(`${kp.headline}。`);
    if (headline) parts.push(`${headline}。`);
    const laneShow = prev ? changedLanes : laneList;
    if (laneShow.length && !(headline && laneShow.length === 1
      && headline.includes(laneShow[0].doing.slice(0, 12))))
      parts.push(laneShow.map(l =>
        `${l.role}（${clip(l.label, 26)}）${l.state}：${clip(l.doing, 60)}`)
        .join('；') + '。');
    if (!prev || prev.factCount !== facts.length)
      parts.push(facts.length
        ? `已确认 ${facts.length} 条事实，最新：${clip(facts[facts.length - 1].text, 70)}${facts[facts.length - 1].evidence ? `（证据：${clip(facts[facts.length - 1].evidence, 40)}）` : '（缺证据）'}。`
        : '还没有确认的事实。');
    if (totalTokens > 0 && totalTokens - tokensAtEmit >= 2000)
      parts.push(`各路累计输出约 ${totalTokens} token。`);
    if (!prev || prev.next !== nextStep)
      parts.push(`${nextStep.startsWith('下一步') ? nextStep : `下一步：${nextStep}`}。`);
    if (stuck && (!prev || prev.stuck !== stuck))
      parts.push(`卡点：${clip(stuck, 70)}。`);
    if (!prev || prev.stageIdx !== stageIdx) parts.push(`${e.text}。`);
    const text = clip(parts.join(''), 420);
    return {
      stage: STAGES[stageIdx], stageIdx, round, headline: headline || '',
      lanes: laneList, facts: facts.slice(-5), factCount: facts.length,
      intents: aliveIntents.slice(-5).map(i => ({ text: i.text, claimedBy: i.claimedBy || null })),
      next: nextStep, stuck, eta: e, goal: goalText,
      keypoints: kp.keypoints, breakthrough: kp.breakthrough,
      subgoals: kp.subgoals, progressPct: kp.progressPct,
      kpHeadline: kp.headline,
      totalTokens,
      repeatCounts: { ...repeatCounts },
      confidence: narrationConfidence({ facts: facts.map((f, i) => ({
        id: i + 1, text: f.text, evidence: f.evidence })) }),
      elapsedMs: now() - startedAt, at: now(), text,
    };
  };
  const emit = (headline, force = false) => {
    const snap = snapshot(headline);
    // 签名门控：阶段/各路状态与在做事/事实数/下一步/卡点/预计
    // 任一不变就不重发——心跳秒数、重复 thinking 不刷屏不闪烁
    const sig = [snap.stage, snap.round, snap.headline, snap.factCount,
      snap.breakthrough?.text || '', snap.progressPct,
      snap.keypoints?.length || 0,
      snap.next, snap.stuck, snap.eta.text,
      ...snap.lanes.map(l => `${l.label}|${l.state}|${l.doing}`)].join('§');
    if (!force && sig === lastSig) return null;
    // 播报去重：同一 headline 30 秒内连发（工具重试/心跳
    // 抖动只改细节）不重复刷屏，状态已静默更新进快照
    if (!force && headline && headline === lastHeadline
      && now() - lastHeadlineAt < 30000) return null;
    // 近似 headline 全局去重：数字不同也算同一条，整场只报一次
    const hKey = headline ? headline.toLowerCase()
      .replace(/\d+(\.\d+)?/g, '#')
      .replace(/[\s，。；：、,.!?！？|｜\-—_（）()【】\[\]]+/g, '') : '';
    if (!force && hKey && seenHeadlineKeys.has(hKey)) return null;
    if (hKey) seenHeadlineKeys.add(hKey);
    lastSig = sig;
    lastEmitted = { stageIdx, factCount: facts.length, next: nextStep,
      stuck, breakthrough: snap.kpHeadline || '',
      lanes: new Map(snap.lanes.map(l => [l.label, `${l.state}|${l.doing}`])) };
    tokensAtEmit = totalTokens;
    if (headline) { lastHeadline = headline; lastHeadlineAt = now(); }
    snap.signature = sig;
    history.push(snap);
    return { event: 'progress', kind: 'narration',
      agent: snap.lanes[0]?.label || '主路', text: snap.text, narration: snap };
  };
  const progress = () => { lastProgressAt = now(); if (stuckSince && stuck.startsWith('长时间')) { stuck = ''; stuckSince = 0; } };

  /** 吃一个归一事件，返回播报帧或 null（签名未变）。 */
  const push = (raw) => {
    const ev = raw?.type ? raw : normalizeEvent(raw);
    if (!ev) return null;
    let headline = '';
    let force = false;
    switch (ev.type) {
      case 'start':
        headline = '开始解题，各路并行推进'; force = true; break;
      case 'lane-start': {
        const l = ensureLane(ev.agent);
        if (/汇总|裁决/.test(ev.phase || '') && !/商讨|等事实/.test(ev.phase || '')) {
          repeatCounts.summary++;
          if (summarizing) { repeatCounts.suppressed++; return null; }
          summarizing = true; bumpStage('汇总');
          l.state = '汇总'; l.doing = '汇总各路结果、按证据裁决冲突（采纳/否决给理由）';
          headline = facts.length
            ? `主路开始汇总裁决：基于已确认 ${facts.length} 条事实核对各路结论`
            : '主路开始汇总裁决：核对各路结论与已有证据';
          progress(); break;
        }
        l.state = '执行中'; l.since = now();
        l.doing = /bootstrap/.test(ev.phase || '')
          ? '先尝试直解，同时把关键事实写上黑板'
          : /reason|重规划/.test(ev.phase || '')
            ? '读黑板全图、按各路反馈重新规划方向'
            : /跟进/.test(ev.phase || '')
              ? `推进认领的方向（${clip(ev.phase, 20)}）`
              : '独立探索一条假设、找能区分成败的证据';
        if (/reason|重规划/.test(ev.phase || '')) round += 1;
        const phaseHint = clip(String(ev.phase || '')
          .replace(/^.*?·\s*/, '').replace(/^路\d+\s*开始\s*/, '')
          .replace(/开始（.*$/, '').trim(), 28);
        headline = `${l.role}执行中${phaseHint ? `（${phaseHint}）` : ''}：${l.doing}`;
        progress(); break;
      }
      case 'claim': {
        const l = ensureLane(ev.agent);
        l.state = '执行中';
        const intentText = clip(String(ev.intent || '').replace(/^跟进\s*I\d+\s*/, ''), 60);
        l.doing = intentText ? `推进方向「${intentText}」` : '推进认领的方向';
        const it = aliveIntents.find(i => i.text === intentText)
          || aliveIntents.find(i => !i.claimedBy);
        if (it) it.claimedBy = ev.agent;
        scanStage(intentText);
        headline = intentText ? `${l.role}认领了新方向「${clip(intentText, 30)}」`
          : `${l.role}认领了新方向`; progress(); break;
      }
      case 'tool-start': {
        const l = ensureLane(ev.agent);
        l.state = '执行中';
        // 模型自述摘要有则用，无则工具模板兜底（不额外烧 token）
        l.doing = ev.summary ? clip(ev.summary, 60) : humanizeTool(ev.name, ev.detail);
        scanStage(`${ev.name} ${ev.detail}`);
        const argHint = clip(String(ev.detail || '')
          .replace(/^[^·]*·\s*/, ''), 44);
        headline = `${l.role}${l.doing}${argHint && !l.doing.includes(argHint.slice(0, 10)) ? `（${argHint}）` : ''}`;
        progress(); break;
      }
      case 'tool-done': {
        const l = ensureLane(ev.agent);
        for (const k of [...seenToolErrors])
          if (k.startsWith(`${ev.agent}|`)) seenToolErrors.delete(k);
        const outHint = clip(String(ev.detail || '')
          .replace(/^[^·]*·\s*/, ''), 64);
        l.doing = outHint
          ? `刚拿到工具结果「${outHint}」，正在判断说明了什么`
          : '刚拿到工具结果（无输出摘要），正在判断说明了什么';
        scanStage(ev.detail);
        headline = outHint
          ? `${l.role}实测拿到：${outHint}`
          : `${l.role}一步实测完成（工具无输出摘要）`;
        progress(); break;
      }
      case 'tool-error': {
        const l = ensureLane(ev.agent);
        const human = humanizeToolError(ev.name, ev.detail);
        l.doing = human.text;
        stuck = `${l.role}工具出错：${human.text}`;
        stuckSince = now();
        // 同路同类错误重复（重试连环失败）只报第一次，
        // 后续静默更新卡点，不刷屏
        const ekey = `${ev.agent}|${human.category}`;
        if (seenToolErrors.has(ekey)) return null;
        seenToolErrors.add(ekey);
        headline = `${l.role}碰到工具错误：${human.text.split('，')[0]}`; break;
      }
      case 'board': {
        const b = ev.board || {};
        const src = ensureLane(ev.agent || b.facts?.[0]?.source || '主路');
        for (const f of b.facts || []) {
          // 全量快照含 F0 题面（id 0），不是确认事实，不计数
          if (f.id === 0) continue;
          const factKey = String(f.text || '').toLowerCase()
            .replace(/[\s，。；：、,.!?！？|｜\-—_]+/g, '');
          if (f.text && factKey && !seenFactKeys.has(factKey)) {
            seenFactKeys.add(factKey);
            facts.push({ id: f.id ?? null, text: clip(f.text, 120), evidence: f.evidence || null,
              source: f.source || ev.agent || '' });
            scanStage(f.text);
            headline = `新事实入板：${clip(f.text, 56)}`;
            if (stageIdx === 0) bumpStage('定位');
            progress();
          }
        }
        for (const it of b.intents || []) {
          // 全量快照：已淘汰/已完成意图不进存活表，认领状态同步
          if (!it.text || it.eliminated || it.done) {
            const j = aliveIntents.findIndex(x =>
              (it.id != null && x.id === it.id) || x.text === it.text);
            if (j >= 0) aliveIntents.splice(j, 1);
            continue;
          }
          const cur = aliveIntents.find(x => x.text === it.text);
          if (!cur) {
            aliveIntents.push({ id: it.id, text: clip(it.text, 90),
              claimedBy: it.claimedBy || null });
            if (!headline) headline = `主路提出新方向：${clip(it.text, 50)}`;
            // 意图只是计划、还没开跑：不推进阶段，认领执行时再推进
            progress();
          } else if (it.claimedBy && !cur.claimedBy) {
            cur.claimedBy = it.claimedBy;
          }
        }
        // 淘汰：增量帧 b.eliminated 与全量快照 intents[].eliminated
        // 两种形状都认，同一淘汰只报一次（快照每帧重复带）
        const elimList = [...(b.eliminated || []),
          ...(b.intents || []).filter(x => x.eliminated)
            .map(x => ({ id: x.id, text: x.text, reason: x.eliminated }))];
        for (const el of elimList) {
          const ekey = `${el.id ?? ''}|${el.text || ''}|${el.reason || ''}`;
          if (seenEliminated.has(ekey)) continue;
          seenEliminated.add(ekey);
          eliminatedList.push({ text: el.text || '', reason: el.reason || '' });
          const i = aliveIntents.findIndex(x =>
            (el.id != null && x.id === el.id) || x.text === el.text);
          if (i >= 0) aliveIntents.splice(i, 1);
          stuck = `方向被淘汰：${clip(el.reason || el.text || '', 54)}`;
          stuckSince = now();
          // 利用阶段方向被证伪 → 退回定位重找入口（明说，不假装推进）
          if (stageIdx === STAGES.indexOf('利用')) stageIdx = STAGES.indexOf('定位');
          headline = `方向「${clip(el.text || '', 36)}」被证据淘汰（${clip(el.reason || '与实测矛盾', 44)}），释放给其他假设`;
        }
        for (const r of b.rejected || []) {
          if (seenRejected.has(r)) continue; // 快照累计列表去重
          seenRejected.add(r);
          stuck = `有产出被黑板拒绝（无引用/无支撑）：${clip(r, 44)}`;
          stuckSince = now();
          headline = `无依据产出被拦下不算数：${clip(r, 52)}`;
        }
        if (b.goal?.text && clip(b.goal.text, 80) !== goalText) {
          goalText = clip(b.goal.text, 80);
          bumpStage('验证');
          src.state = '执行中'; src.doing = '已拿到目标结论，正在核对支撑证据';
          headline = `目标达成：${goalText}`; progress(); force = true;
        }
        // 新关键突破强制发帧（表情+红光中间显示），不被去重吞
        const kpNow = deriveKeypoints({ facts,
          eliminated: eliminatedList,
          goal: goalText ? { text: goalText } : null, stageIdx });
        const bk = kpNow.breakthrough
          ? `${kpNow.breakthrough.title}|${kpNow.breakthrough.text}` : '';
        if (bk && bk !== lastBreakthroughKey) {
          lastBreakthroughKey = bk; force = true;
          headline = headline && !headline.includes(kpNow.headline)
            ? `${kpNow.headline}；${headline}` : kpNow.headline;
        }
        if (!headline) return null;
        break;
      }
      case 'lane-done': {
        const l = ensureLane(ev.agent);
        if (/早停|宽限/.test(ev.text || '')) {
          l.state = '已停'; l.doing = clip(ev.text, 56);
        } else {
          l.state = '完成';
          l.doing = ev.summary
            ? `本轮自述：${clip(ev.summary, 56)}`
            : '本轮跑完，产出已回黑板，等下一步安排';
        }
        headline = ev.summary
          ? `${l.role}本轮产出：${clip(ev.summary, 64)}`
          : `${l.role}本轮完成${ev.text ? `（${clip(ev.text.replace(/^[^·]*·\s*/, ''), 44)}）` : ''}，产出已回黑板`;
        progress(); break;
      }
      case 'lane-failed': {
        const l = ensureLane(ev.agent);
        l.state = '失败'; l.doing = '这一路失败，其余路继续，不拖全队';
        stuck = `${l.role}失败：${humanizeToolError('', ev.text).text}`;
        stuckSince = now();
        headline = `${l.role}失败（${clip(humanizeToolError('', ev.text).text, 52)}），其余路继续不拖全队`; break;
      }
      case 'summary-start': {
        repeatCounts.summary++;
        if (summarizing) { repeatCounts.suppressed++; return null; }
        summarizing = true; bumpStage('汇总');
        const l = ensureLane(ev.agent || laneOrder[0]);
        l.state = '汇总'; l.doing = '汇总各路结果、按证据裁决冲突（采纳/否决给理由）';
        headline = facts.length
          ? `主路开始汇总裁决：基于已确认 ${facts.length} 条事实核对各路结论`
          : '主路开始汇总裁决：核对各路结论与已有证据';
        progress(); break;
      }
      case 'summary-template': {
        repeatCounts.summary++;
        repeatCounts.suppressed++;
        return null; // 只计数，终局合并报 ×N
      }
      case 'prune': {
        repeatCounts.prune++;
        const pKey = `${ev.agent}|${normalizeDedupeText(ev.text)}`;
        if (seenPruneKeys.has(pKey)) { repeatCounts.suppressed++; return null; }
        seenPruneKeys.add(pKey);
        headline = clip(ev.text, 90);
        stuck = clip(ev.text, 70); stuckSince = now();
        break;
      }
      case 'lane-rate': {
        const l = ensureLane(ev.agent);
        l.tokens = Math.max(l.tokens || 0, ev.tokens || 0);
        const sum = [...lanes.values()]
          .reduce((a, x) => a + (x.tokens || 0), 0);
        totalTokens = Math.max(totalTokens, sum, ev.aggTokens || 0);
        if (ev.phase && /汇总|裁决/.test(ev.phase)
          && !/商讨|等事实/.test(ev.phase) && !summarizing) {
          summarizing = true; bumpStage('汇总');
          l.state = '汇总';
          l.doing = '汇总各路结果、按证据裁决冲突（采纳/否决给理由）';
          headline = '主路开始汇总裁决：核对各路结论与已有证据';
          progress(); break;
        }
        if (totalTokens - tokensAtEmit < 4000) return null;
        headline = `各路累计输出约 ${totalTokens} token，仍在推进`;
        break;
      }
      case 'done': {
        doneAll = true; bumpStage('完成');
        for (const l of lanes.values())
          if (['执行中', '规划中', '等事实', '汇总'].includes(l.state))
            { l.state = '完成'; l.doing = '已收尾'; }
        headline = goalText ? '解题完成，结论有事实支撑' : '本轮结束，主路已汇总';
        const merged = [];
        if (repeatCounts.prune > 1) merged.push(`剪枝×${repeatCounts.prune}`);
        if (repeatCounts.summary > 1) merged.push(`汇总模板×${repeatCounts.summary}`);
        if (merged.length)
          headline += `（同文已合并计数：${merged.join('、')}，各只报一次）`;
        force = true; break;
      }
      case 'thinking': {
        const tText = clip(ev.text || '', 96);
        if (tText && !/执行中 · 已 \d+s|思索中$/.test(tText)
          && /纠偏|Observer|换思路|续跑|预算|熔断|计量|规划|降级|压缩|停滞|收敛|认领|新事实|上板|模式纠正|中途事实共享|已验证解/.test(tText)) {
          headline = tText;
          if (/纠偏|重规划/.test(tText)) {
            const l = ensureLane(ev.agent || laneOrder[0]);
            if (l.role === '主路') {
              l.state = '执行中';
              l.doing = '周期纠偏：读黑板/商讨判跑偏、补漏洞与新方向';
            }
          }
          progress(); break;
        }
        // 心跳/思索：只在长时间无新事实/工具进展时报卡点，
        // 其余签名不变被门控吞掉，不刷屏
        if (ev.summary) {
          const l = ensureLane(ev.agent);
          if (l.doing !== clip(ev.summary, 60)) {
            l.doing = clip(ev.summary, 60);
            headline = `${l.role}更新了自述进展`;
            break;
          }
        }
        const idle = now() - lastProgressAt;
        if (!doneAll && idle > stuckMs && !stuck.startsWith('长时间')) {
          stuck = `长时间没有新事实（已 ${Math.round(idle / 1000)} 秒），可能卡在模型推理或工具等待`;
          stuckSince = now();
          headline = '进展停滞，正在等这一路出结果';
          break;
        }
        return null;
      }
      default: return null;
    }
    return emit(headline, force);
  };

  return {
    push,
    snapshot: () => snapshot(''),
    history: () => [...history],
    get stage() { return STAGES[stageIdx]; },
  };
}
