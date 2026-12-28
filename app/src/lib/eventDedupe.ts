// 同文事件去重合并计数（0.7.4 路B，前端 trace 层）：
// 与 sidecar narration.mjs / 诊断导出同口径——只对剪枝与
// 汇总模板两类模板事件去重，归一化数字/标点后同文只留
// 一条、count 累加（界面显 ×N）；工具/黑板/lane-rate 等
// 真实增量事件永不合并。0.7.3 实机剪枝连发 357 次进
// trace/诊断、汇总模板复读，根因即三层都没合并计数。

export type DedupeClass = 'prune' | 'summary';

export function normalizeDedupeText(text: string): string {
return String(text || '').toLowerCase()
.replace(/\d+(\.\d+)?/g, '#')
.replace(/[\s，。；：、,.!?！？|｜\-—_（）()[\]·]+/g, '');
}

const SUMMARY_TEMPLATE_RE =
/开始汇总|开始裁决|汇总裁决|汇总中|主路汇总|主智能体汇总|汇总各路|裁决各路|汇总模板/;

/** 事件去重类别：'prune' | 'summary' | null（不去重） */
export function dedupeClassOf(
kind: string, text: string,
): DedupeClass | null {
const k = String(kind || '');
const t = String(text || '');
if (k === 'board' || k === 'lane-rate' || k.startsWith('tool')) return null;
if (/剪枝|长尾放弃/.test(t)) return 'prune';
if (SUMMARY_TEMPLATE_RE.test(t)
&& ['thinking', 'info', 'lane-start', 'narration', ''].includes(k)) {
return 'summary';
}
return null;
}

export interface TraceEventLike2 {
kind: string; text: string; at: number;
agent?: string; count?: number; lastAt?: number;
narration?: { headline?: string};
}

/** 去重键：narration 用 headline（正文含阶段模板会误合并
* 不同进展），其余用全文归一；agent 不同不合并。 */
export function dedupeKeyOf(e: TraceEventLike2): string | null {
const headline = e.kind === 'narration'
? (e.narration?.headline || ''): '';
const basis = headline || e.text;
const cls = dedupeClassOf(e.kind, basis);
if (!cls) return null;
return `${cls}|${e.agent || ''}|${normalizeDedupeText(basis)}`;
}

/** 把一批新事件合并进已有 trace：同文剪枝/汇总只累加
* count 并更新 lastAt，其余原样追加。纯函数不改入参。 */
export function mergeTraceEvents<T extends TraceEventLike2>(
existing: T[], incoming: T[],
): T[] {
const out = [...existing];
const index = new Map<string, number>();
out.forEach((e, i) => {
const k = dedupeKeyOf(e);
if (k &&!index.has(k)) index.set(k, i);
});
for (const e of incoming) {
const k = dedupeKeyOf(e);
const at = k? index.get(k): undefined;
if (k && at!== undefined) {
const prev = out[at];
out[at] = {
...prev,
count: (prev.count?? 1) + (e.count?? 1),
lastAt: Math.max(prev.lastAt?? prev.at, e.at),
};
} else {
if (k) index.set(k, out.length);
out.push(e);
}
}
return out;
}
