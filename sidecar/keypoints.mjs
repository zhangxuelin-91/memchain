// 关键点/突破判定（2026-12-28 Avery：看进度、看关键点，
// 突破发表情包+红色外发光；最外层只显示重要关键点）。
// 确定性纯函数、零模型 token、通用机制不针对特定题：
// - 只有带证据的事实才算突破（无证据自述不亮、不发光，
//   与 GOAL 三重门控/禁无证据判无解同纪律）；
// - 关键点分级：goal 目标达成 > breakthrough 关键突破
//   （定位到关键点/原语验证/拿到中间量）> progress 进展
//   （定型/排除死路，排除也是进展不是失败）；
// - 子目标五段（文献 §7 Cybench 子任务点亮）：侦察定型→
//   定位关键点→原语/探针验证→完整利用/求解→结论验证，
//   进度按点亮段数算，不冒充真实完成率；
// - 竞速意图：同一关键点异构方法竞速（文献 §2 小队竞速），
//   意图带 [竞速:方法] 标签，去重只拦同方法重复。

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// 强信号：命中即关键突破候选（仍须带证据）
const STRONG = /关键(点|函数|常量|参数|变换)|入口(函数|点)?(在|是|定位)|漏洞点|溢出点|校验(逻辑|函数)(在|是)|变换(函数|算法)(是|为)|原语(成立|可用|验证)|任意(读|写|执行)|getshell|拿到\s*(shell|flag|密钥|key)|flag\s*\{|correct|验证(通过|成功)|复现成功|求逆成功|解密(成功|得到)|明文(是|为)|密钥(是|为|恢复)|偏移(是|为)|地址(是|为|泄露)/i;
// 中信号：带具体数值/路径/偏移的实测事实算进展关键点
const CONCRETE = /0x[0-9a-f]{3,}|第\s*\d+\s*行|\b\d{3,}\b|[\w./-]+\.(py|c|js|so|elf|bin|txt|zip|pcap|apk)\b|偏移|offset/i;
const RECON = /侦察画像|分诊|类别\s*=|定型/;
const ELIM = /淘汰|证伪|排除|诱饵|走不通|不成立/;

export const SUBGOALS = ['侦察定型', '定位关键点', '原语验证',
  '完整利用', '结论验证'];

/** 单条事实的关键点分级。fact={text,evidence,source,id}
 *  返回 null（普通事实不进外层）或
 *  {level:'breakthrough'|'progress', score, emoji, title}。 */
export function classifyFact(fact) {
  const text = String(fact?.text || '');
  if (!text || fact?.id === 0) return null;
  const evidenced = Boolean(String(fact?.evidence || '').trim());
  if (RECON.test(text) && fact?.source === 'recon')
    return { level: 'progress', score: 40, emoji: '🧭',
      title: '侦察定型完成' };
  // 无证据不算突破：自述再像关键点也只留在展开层
  if (!evidenced) return null;
  if (STRONG.test(text))
    return { level: 'breakthrough', score: 90, emoji: '🔥',
      title: '关键突破' };
  if (ELIM.test(text))
    return { level: 'progress', score: 55, emoji: '🧭',
      title: '排除一条死路' };
  if (CONCRETE.test(text))
    return { level: 'progress', score: 60, emoji: '📌',
      title: '实测进展' };
  return null;
}

/** 子目标点亮：按事实文本+阶段+目标判定五段状态。
 *  只前进不后退由调用方单调合并（narrator 持有最高段）。 */
export function subgoalStates({ facts = [], goal = '',
  stageIdx = 0 } = {}) {
  const evidenced = facts.filter(f => f && f.id !== 0
    && String(f.evidence || '').trim());
  const hay = evidenced.map(f => f.text).join('\n');
  const lit = [
    facts.some(f => f?.source === 'recon' || RECON.test(f?.text || ''))
      || evidenced.length > 0 || stageIdx >= 1,
    STRONG.test(hay) || stageIdx >= 2,
    /原语|探针|payload|构造|绕过|求逆|解密|利用/.test(hay)
      && evidenced.length >= 2 || stageIdx >= 3,
    /flag\s*\{|明文|getshell|拿到|求解|还原/.test(hay) || Boolean(goal),
    Boolean(goal),
  ];
  // 单调：后面亮了前面自动算亮（不出现跳段黑洞）
  for (let i = lit.length - 2; i >= 0; i--)
    if (lit[i + 1]) lit[i] = true;
  const active = lit.findIndex(v => !v);
  return SUBGOALS.map((name, i) => ({
    name,
    state: lit[i] ? 'done' : i === active ? 'active' : 'todo',
  }));
}

/** 关键点汇总：外层只显示这些（重要关键点如进度）。
 *  输入黑板快照形状 {facts,intents,goal,stageIdx}，
 *  输出 {keypoints, breakthrough, subgoals, progressPct,
 *  headline}。breakthrough 为最新一条关键突破/目标达成
 *  （前端中间红光显示+表情），无则 null。 */
export function deriveKeypoints(board = {}) {
  const facts = Array.isArray(board.facts) ? board.facts : [];
  const goalText = String(board.goal?.text || board.goal || '');
  const keypoints = [];
  const seen = new Set();
  for (const f of facts) {
    const c = classifyFact(f);
    if (!c) continue;
    const key = `${c.title}|${clip(f.text, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    keypoints.push({
      level: c.level, score: c.score, emoji: c.emoji,
      title: c.title, text: clip(f.text, 90),
      evidence: clip(f.evidence || '', 60),
      source: f.source || '', factId: f.id ?? null,
    });
  }
  for (const el of (Array.isArray(board.eliminated) ? board.eliminated : [])) {
    const t = clip(el?.text || el?.reason || el || '', 90);
    if (!t) continue;
    const key = `排除一条死路|${t}`;
    if (seen.has(key)) continue;
    seen.add(key);
    keypoints.push({ level: 'progress', score: 55, emoji: '🧭',
      title: '排除一条死路', text: t,
      evidence: clip(el?.reason || '', 60), source: '', factId: null });
  }
  if (goalText)
    keypoints.push({
      level: 'goal', score: 100, emoji: '🎉',
      title: '目标达成', text: clip(goalText, 90),
      evidence: '', source: board.goal?.who || '', factId: null,
    });
  // 外层只留重要关键点：突破全留，进展留最近 3 条
  const breakthroughs = keypoints.filter(k => k.level !== 'progress');
  const progresses = keypoints.filter(k => k.level === 'progress')
    .slice(-3);
  const outer = [...progresses, ...breakthroughs]
    .sort((a, b) => (a.factId ?? 1e9) - (b.factId ?? 1e9));
  const breakthrough = breakthroughs.length
    ? breakthroughs[breakthroughs.length - 1] : null;
  const subgoals = subgoalStates({
    facts, goal: goalText, stageIdx: board.stageIdx ?? 0 });
  const done = subgoals.filter(s => s.state === 'done').length;
  const progressPct = goalText ? 100
    : Math.min(96, Math.round(done / SUBGOALS.length * 100));
  const headline = breakthrough
    ? `${breakthrough.emoji} ${breakthrough.title}：${breakthrough.text}`
    : outer.length
      ? `${outer[outer.length - 1].emoji} ${outer[outer.length - 1].title}：${outer[outer.length - 1].text}`
      : '尚未突破：先侦察定型，找第一个关键点';
  return { keypoints: outer, breakthrough, subgoals,
    progressPct, headline };
}

/** 竞速意图：同一关键点三种异构打法并行竞速，先命中
 *  先停（文献 §2）。带 [竞速:方法] 标签，去重按方法区分。 */
export function racingIntents(keypointText, factRef = 0) {
  const kp = clip(keypointText, 60) || '当前关键点';
  return [
    { text: `竞速[竞速:巧路探针] 同一关键点「${kp}」：站出题人`
      + '角度找巧路，最小探针先验一击命中[成本:低]',
      refs: [factRef] },
    { text: `竞速[竞速:常规工具链] 同一关键点「${kp}」：现成`
      + '工具/库正路推进，工具证据回板[成本:中]',
      refs: [factRef] },
    { text: `竞速[竞速:换表示] 同一关键点「${kp}」：换表示形式`
      + '/数据源/工具复核同一目标[成本:低]',
      refs: [factRef] },
  ];
}

/** 意图竞速方法标签：无标签返回 ''。去重口径：同关键点
 *  不同方法不算重复（竞速），同方法近重复仍拦。 */
export function intentRaceMethod(text) {
  const m = String(text || '').match(/\[竞速[:：]([^\]]+)\]/);
  return m ? m[1].trim() : '';
}
export function isRacingPair(a, b) {
  const ma = intentRaceMethod(a);
  const mb = intentRaceMethod(b);
  return Boolean(ma && mb && ma !== mb);
}
