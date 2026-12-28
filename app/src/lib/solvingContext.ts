// 会话解题上下文信号（0.7.4 路B）：续聊只发「继续」时
// 任务文本本身没有解题信号，multi 请求若只带本轮文本，
// 后端会丢掉上一轮的解题语境、仍走商讨。前端按 session
// 历史判定：有附件（本轮或历史消息附件块）/有解题历史
// （多智能体轨迹、黑板、解题关键词）即带 solvingContext
// 标记 + reasons，sidecar/core 据此纠正 mode 并留痕。
import type { Message } from './types';

export interface SolvingContext {
  active: boolean;
  reasons: string[];
}

const ATTACH_RE = /【(?:图片)?附件：|attachments\//;
const SOLVING_RE =
  /解题|题目|题面|附件|flag\s*\{|CTF|黑板|已确认事实|新事实入板|认领了新方向|开始汇总裁决|剪枝/i;

/** 从 session 历史 + 本轮附件/黑板判定解题上下文（纯函数）。 */
export function solvingContextOf(
  messages: Message[],
  opts: { attachmentCount?: number; hasBoard?: boolean } = {},
): SolvingContext {
  const reasons: string[] = [];
  if ((opts.attachmentCount ?? 0) > 0) reasons.push('本轮附件');
  if (opts.hasBoard) reasons.push('黑板已有事实/意图');
  let historyAttach = false;
  let multiHistory = false;
  let toolHistory = false;
  let solvingText = false;
  for (const m of messages) {
    if (ATTACH_RE.test(m.text)) historyAttach = true;
    if (m.meta && /多智能体|超级智能体/.test(m.meta)) multiHistory = true;
    for (const e of m.trace?.events ?? []) {
      if (e.kind.startsWith('tool') || e.kind === 'board'
        || e.kind === 'narration') toolHistory = true;
      if (SOLVING_RE.test(e.text)) solvingText = true;
    }
    // 只看用户历史文本的解题信号（助手长回复易误报）
    if (m.role === 'user' && SOLVING_RE.test(m.text)) solvingText = true;
  }
  if (historyAttach) reasons.push('历史附件');
  if (multiHistory) reasons.push('多智能体解题历史');
  if (toolHistory) reasons.push('工具/黑板轨迹');
  if (solvingText && !multiHistory && !toolHistory) {
    reasons.push('解题关键词历史');
  }
  return { active: reasons.length > 0, reasons: reasons.slice(0, 6) };
}
