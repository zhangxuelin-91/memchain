// 关键过程外显 / 小过程 DSH 折叠（0.7.7 B 路）纯逻辑：
// 外层默认只显关键点行（播报 keypoints + 最近关键步骤）
// 与最终产物卡；小过程（工具/思考/播报明细事件流）全部
// 收进一层折叠，点开回看全程。不改 trace 数据口径，
// 只决定哪几行露在外层、哪几行进折叠。

export interface KeyProcessEvent {
  kind: string; text: string; at: number;
  key?: boolean; count?: number;
}

/** 外层常显的最近关键步骤条数（写文件/执行/部署/危险/
 *  出错，0.7.3 口径不藏；更早的进折叠回看，不刷屏） */
export const OUTER_KEY_STEPS = 3;
/** 外层常显的关键点行上限（超出进折叠明细计数） */
export const OUTER_KEYPOINTS = 5;
/** 折叠内小过程渲染封顶（日志实测单轮 tool 615 条） */
export const DETAIL_RENDER_CAP = 300;

/** 三槽位分类：思考槽只收思考流，工具槽收工具及其余
 *  小过程（播报快照归 NarrationPanel 关键点外显） */
export const isThinkingEvent = (e: KeyProcessEvent): boolean =>
  e.kind === 'reasoning' || e.kind === 'thinking';
export const isToolEvent = (e: KeyProcessEvent): boolean =>
  e.kind === 'tool-start' || e.kind === 'tool-done'
  || e.kind === 'tool-error';

export interface KeyProcessSplit<E extends KeyProcessEvent> {
  /** 外层关键步骤行（最近 OUTER_KEY_STEPS 条，时间正序） */
  outerKeySteps: E[];
  /** 被折叠的更早关键步骤条数 */
  hiddenKeySteps: number;
  /** 思考槽事件（封顶同 DETAIL_RENDER_CAP，更早只计数） */
  thinkingEvents: E[];
  hiddenThinking: number;
  /** 工具槽折叠内事件流（思考/播报快照除外；超长跑封顶
   *  最近 DETAIL_RENDER_CAP 条防点开卡顿，更早只计数） */
  detailEvents: E[];
  hiddenDetail: number;
  /** 工具调用次数（tool-start） */
  toolCount: number;
  /** 是否已有任一工具事件（思考槽自动折叠触发条件之一） */
  hasTool: boolean;
  /** 折叠内小过程条数（折叠标题计数用，含思考槽） */
  detailCount: number;
}

export function splitKeyProcess<E extends KeyProcessEvent>(
  events: E[],
): KeyProcessSplit<E> {
  const keySteps = events.filter((e) => e.key);
  const thinking = events.filter(isThinkingEvent);
  const detailEvents = events.filter(
    (e) => e.kind !== 'narration' && !isThinkingEvent(e));
  return {
    outerKeySteps: keySteps.slice(-OUTER_KEY_STEPS),
    hiddenKeySteps: Math.max(0, keySteps.length - OUTER_KEY_STEPS),
    thinkingEvents: thinking.slice(-DETAIL_RENDER_CAP),
    hiddenThinking: Math.max(0, thinking.length - DETAIL_RENDER_CAP),
    detailEvents: detailEvents.slice(-DETAIL_RENDER_CAP),
    hiddenDetail: Math.max(0, detailEvents.length - DETAIL_RENDER_CAP),
    toolCount: events.filter((e) => e.kind === 'tool-start').length,
    hasTool: events.some(isToolEvent),
    detailCount: thinking.length + detailEvents.length,
  };
}

/** 思考槽自动折叠判定：工具或正文一出现就折；用户手动
 *  展开过则不自动折（手动收起后 manualExpanded 复位，
 *  但触发条件不再变化时不会被重新打开） */
export function shouldAutoFoldThinking(opts: {
  hasTool: boolean; hasBody: boolean; manualExpanded: boolean;
}): boolean {
  return (opts.hasTool || opts.hasBody) && !opts.manualExpanded;
}

/** 工具槽一行摘要：最近一条工具事件压成单行（无工具
 *  事件时退到最近一条小过程；都没有返回空串） */
export function toolSummaryText<E extends KeyProcessEvent>(
  events: E[],
): string {
  const last = [...events].reverse().find(isToolEvent)
    ?? [...events].reverse().find(
      (e) => e.kind !== 'narration' && !isThinkingEvent(e));
  return last ? last.text.replace(/\s+/g, ' ').trim() : '';
}

/** 关键点行外层截断：保序取前 OUTER_KEYPOINTS 行，
 *  其余只报条数（明细在折叠的事实/播报里回看） */
export function capKeypoints<T>(keypoints: T[]): {
  shown: T[]; hidden: number;
} {
  return {
    shown: keypoints.slice(0, OUTER_KEYPOINTS),
    hidden: Math.max(0, keypoints.length - OUTER_KEYPOINTS),
  };
}

/** 外层逐步验证行上限（更早步骤进折叠回看） */
export const OUTER_STEP_ROWS = 6;

export type StepPhase = 'executing' | 'passed' | 'done' | 'stuck' | 'info';
export interface StepRow {
  phase: StepPhase;
  /** 状态人话：执行中 / 对证通过 / 已完成 / 卡在这步 */
  label: string;
  /** 步骤名（去掉 ▶/✓/✗、why、risk、结果后缀） */
  step: string;
  /** 实测结果（✓/✗ 的「结果：…」原文，无则空，不编） */
  result: string;
  at: number;
}

const STEP_LABEL: Record<StepPhase, string> = {
  executing: '执行中', passed: '对证通过', done: '已完成',
  stuck: '卡在这步', info: '关键点',
};

function parseStep(e: KeyProcessEvent): {
  phase: StepPhase; step: string; result: string;
} {
  const raw = e.text.replace(/\s+/g, ' ').trim();
  const rm = raw.match(/·\s*结果：(.+)$/);
  const result = rm ? rm[1].trim() : '';
  let step = raw.replace(/^[▶✓✗]\s*/, '')
    .replace(/·\s*结果：.+$/, '').trim();
  // 尾部 why（…）与 risk […] 顺序不定，剥到剥不动为止
  for (;;) {
    const next = step.replace(/（[^）]*）\s*$/, '')
      .replace(/\s*\[[^\]]*\]\s*$/, '').trim();
    if (next === step) break;
    step = next;
  }
  step = step || raw;
  if (e.kind === 'tool-error' || e.kind === 'lane-failed'
    || raw.startsWith('✗')) return { phase: 'stuck', step, result };
  if (e.kind === 'tool-done' || raw.startsWith('✓'))
    return { phase: result ? 'passed' : 'done', step, result };
  if (e.kind === 'tool-start' || raw.startsWith('▶'))
    return { phase: 'executing', step, result: '' };
  return { phase: 'info', step: raw, result: '' };
}

/** 逐步执行验证（0.7.7 追加）：外层逐行显哪步在执行、
 *  实测结果、对证通过还是卡在哪步。同名步骤的 ▶→✓/✗
 *  合并为一行状态流转（不刷三行）；关键步骤全显（封顶
 *  OUTER_STEP_ROWS），当前正在执行的普通工具步也露一行
 *  （回答「现在在干哪步」），其余小过程仍折叠。无结果
 *  回传的完成只标「已完成」，不冒充对证通过。 */
export function deriveStepRows<E extends KeyProcessEvent>(
  events: E[], live: boolean,
): { rows: StepRow[]; hidden: number } {
  const rows: StepRow[] = [];
  const byStep = new Map<string, StepRow>();
  const upsert = (e: E) => {
    const { phase, step, result } = parseStep(e);
    const prev = byStep.get(step);
    if (prev && prev.phase !== 'info' && phase !== 'info') {
      prev.phase = phase; prev.label = STEP_LABEL[phase];
      prev.result = phase === 'executing' ? '' : (result || prev.result);
      prev.at = e.at;
      return;
    }
    const row: StepRow = {
      phase, label: STEP_LABEL[phase], step, result, at: e.at };
    rows.push(row);
    if (phase !== 'info') byStep.set(step, row);
  };
  for (const e of events) if (e.key) upsert(e);
  if (live) {
    // 当前执行步：最后一个未收尾的 tool-start（关键步已在列）
    const lastStart = [...events].reverse()
      .find((e) => e.kind === 'tool-start');
    if (lastStart && !lastStart.key) {
      const { step } = parseStep(lastStart);
      const settled = events.some((e) => e.at >= lastStart.at
        && (e.kind === 'tool-done' || e.kind === 'tool-error')
        && parseStep(e).step === step);
      if (!settled && !byStep.has(step)) upsert(lastStart);
    }
    // 生成已结束的执行中行不冒充还在跑
  } else {
    for (const r of rows) if (r.phase === 'executing') {
      r.phase = 'info'; r.label = '未收尾';
    }
  }
  return {
    rows: rows.slice(-OUTER_STEP_ROWS),
    hidden: Math.max(0, rows.length - OUTER_STEP_ROWS),
  };
}
