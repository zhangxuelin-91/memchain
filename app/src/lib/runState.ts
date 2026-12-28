// 每对话运行状态（0.7.1）：左栏行标识与提示音共用同一判定。
// running 由 store.generatingIds 真值驱动（不落这里）；
// done/stopped/asking 是「上一轮结果」标记，存 store 内存，
// 用户点开该对话或发新一轮即清。asking = 回复里有真 ask
// 询问块（与 ChatView parseAsk 同口径的轻量判定：顶层
// ```ask 围栏 + JSON questions 至少一题有题面与 ≥2 选项），
// 坏块/示例块不冒充提问。
export type SessionRunMark = 'done' | 'stopped' | 'asking';

export const RUN_MARK_LABEL: Record<SessionRunMark, string> = {
  done: '已完成',
  stopped: '已停止',
  asking: '等你回答',
};

/** 回复文本是否含可答的 ask 询问块（只认顶层围栏）。 */
export function hasAskBlock(text: string): boolean {
  if (!text || !text.includes('```ask')) return false;
  const lines = text.split('\n');
  const OPEN_RE = /^ {0,3}```ask(?=$|\s|\{)(?:\s+json)?\s*(.*)$/;
  const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
  let fenceCh = '';
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    if (fenceCh) {
      const close = FENCE_RE.exec(lines[i]);
      if (close && close[1][0] === fenceCh
        && close[1].length >= fenceLen && !close[2].trim()) fenceCh = '';
      continue;
    }
    const open = OPEN_RE.exec(lines[i]);
    if (!open) {
      const f = FENCE_RE.exec(lines[i]);
      if (f && !(f[1][0] === '`' && f[2].includes('`'))) {
        fenceCh = f[1][0]; fenceLen = f[1].length;
      }
      continue;
    }
    const body: string[] = [];
    let closed = false;
    const head = open[1].trim();
    if (head) {
      if (head.endsWith('```') && head.length > 3) {
        body.push(head.slice(0, -3)); closed = true;
      } else body.push(head);
    }
    while (!closed && ++i < lines.length) {
      if (lines[i].trim() === '```') { closed = true; break; }
      const tail = lines[i].trimEnd();
      if (tail.endsWith('```')) {
        const cand = [...body, tail.slice(0, -3)].join('\n');
        try {
          JSON.parse(cand); body.push(tail.slice(0, -3)); closed = true; break;
        } catch { /* 选项内含围栏，整行都是内容 */ }
      }
      body.push(lines[i]);
    }
    if (!closed) continue;
    try {
      const d = JSON.parse(body.join('\n')) as { questions?: unknown };
      const raw = Array.isArray(d.questions) ? d.questions : [];
      const valid = raw.some((x) => {
        const q = (x as { q?: unknown })?.q;
        const opts = (x as { options?: unknown })?.options;
        return typeof q === 'string' && !!q.trim() && Array.isArray(opts)
          && new Set(opts.filter((o): o is string => typeof o === 'string')
            .map((o) => o.trim()).filter(Boolean)).size >= 2;
      });
      if (valid) return true;
    } catch { /* 坏块不是提问，继续找下一块 */ }
  }
  return false;
}

/** 一轮结束的标记判定：停止 > 提问 > 完成；失败/空回复不标。 */
export function endMarkOf(args: {
  stopped: boolean; reply: string;
}): SessionRunMark | null {
  if (args.stopped) return 'stopped';
  const reply = args.reply.trim();
  if (!reply || reply.startsWith('调用失败')) return null;
  return hasAskBlock(reply) ? 'asking' : 'done';
}
