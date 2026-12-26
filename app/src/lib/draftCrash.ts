// 草稿崩溃恢复纯逻辑（第9轮）：Composer 草稿全量落盘有
// 300ms 防抖，进程崩溃/被杀时最后几字还没落盘就丢。
// 对策：当前正在编辑的草稿文本同步写一个小键（只存文本、
// 封顶长度，每次输入都写），启动时与全量草稿合并取新者；
// 全量草稿 JSON 损坏时靠这个小键至少救回当前草稿。

export const CRASH_DRAFT_KEY = 'memchain-draft-current-v1';
/** 同步小键文本封顶（字符）：超长粘贴不每字全量写 localStorage */
export const CRASH_DRAFT_MAX = 200_000;

export interface CrashDraft {
  key: string;
  text: string;
  at: number;
}

export function encodeCrashDraft(
  key: string, text: string, at: number,
): string | null {
  if (!key) return null;
  if (text.length > CRASH_DRAFT_MAX) return null; // 超长靠防抖全量落盘
  return JSON.stringify({ key, text, at } satisfies CrashDraft);
}

export function decodeCrashDraft(raw: string | null): CrashDraft | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<CrashDraft>;
    if (typeof v.key !== 'string' || !v.key) return null;
    if (typeof v.text !== 'string') return null;
    return {
      key: v.key, text: v.text,
      at: typeof v.at === 'number' && Number.isFinite(v.at) ? v.at : 0,
    };
  } catch {
    return null;
  }
}

/**
 * 把崩溃小键合并进全量草稿表：小键文本与表内不一致时以
 * 小键为准（它是最后一次输入的同步落盘，更新）；小键文本
 * 为空表示用户已清空/已发送，表内同键残留一并清掉防复活。
 * 返回是否改动了表。
 */
export function mergeCrashDraft<T extends { text: string }>(
  drafts: Map<string, T>,
  crash: CrashDraft | null,
  make: (text: string) => T,
): boolean {
  if (!crash) return false;
  const cur = drafts.get(crash.key);
  if (!crash.text) {
    if (cur && cur.text) { drafts.delete(crash.key); return true; }
    return false;
  }
  if (cur && cur.text === crash.text) return false;
  if (cur) cur.text = crash.text;
  else drafts.set(crash.key, make(crash.text));
  return true;
}
