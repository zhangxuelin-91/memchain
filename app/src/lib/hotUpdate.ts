// 热更新 reload 纯逻辑（第9轮）：
// - 不打断：生成中 / 正在输入（输入框聚焦）/ 更新弹窗开着时
//   推迟 reload，等下一轮轮询再判，不抢用户正在打的字与弹窗。
// - 假更新显形：reload 前不再预先把 ui-version 写成新版
//   （旧写法 reload 没生效也记成已更新，界面旧版冒充新版）；
//   改记尝试次数，同版本最多自动刷新 2 次仍没进新版就停
//   并明示「更新没生效」，不无限刷新、也不假装已更新。

export interface ReloadContext {
  busyCount: number;
  /** document.activeElement 的 tagName（无焦点传空串） */
  activeTag: string;
  activeEditable: boolean;
  dialogOpen: boolean;
}

export function shouldDeferReload(ctx: ReloadContext): boolean {
  if (ctx.busyCount > 0) return true;
  if (ctx.dialogOpen) return true;
  const tag = (ctx.activeTag || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (ctx.activeEditable) return true;
  return false;
}

export const MAX_RELOAD_ATTEMPTS = 2;

export type ReloadDecision = 'none' | 'reload' | 'giveup';

/**
 * seenVersion=界面当前自报版本（sessionStorage memchain-ui-version），
 * landedVersion=后端已落地版本（health.version / status.current），
 * attempts=已为 landedVersion 自动刷新过的次数。
 */
export function reloadDecision(
  seenVersion: string | null,
  landedVersion: string | null | undefined,
  attempts: number,
): ReloadDecision {
  if (!landedVersion || !seenVersion) return 'none';
  if (seenVersion === landedVersion) return 'none';
  return attempts >= MAX_RELOAD_ATTEMPTS ? 'giveup' : 'reload';
}

/** 尝试记录序列化：`version:count`（sessionStorage 单键） */
export function parseReloadAttempts(raw: string | null): {
  version: string; count: number;
} {
  if (!raw) return { version: '', count: 0 };
  const i = raw.lastIndexOf(':');
  if (i <= 0) return { version: '', count: 0 };
  const count = Number(raw.slice(i + 1));
  return {
    version: raw.slice(0, i),
    count: Number.isFinite(count) && count > 0 ? Math.trunc(count) : 0,
  };
}

export function formatReloadAttempts(version: string, count: number): string {
  return `${version}:${count}`;
}

/** 假更新显形文案：刷新多次界面仍旧版时明说，不冒充已更新 */
export function fakeUpdateNotice(
  uiVersion: string, landedVersion: string,
): string {
  return `更新已落地到 ${landedVersion}，但界面仍是 ${uiVersion}`
    + `（已自动刷新 ${MAX_RELOAD_ATTEMPTS} 次未生效，这不是已更新）：`
    + '请手动重启忆链再看版本号；仍不对就装最新版安装包。';
}

/** 界面资产签名：script/link 地址拼接（生产构建带 hash，
 * 热更新换包后签名必变；reload 后签名没变 = 旧界面没换掉） */
export function uiSignature(srcs: string[]): string {
  return [...srcs].filter(Boolean).sort().join('|');
}

export interface ReloadPending { version: string; sig: string }

export function encodeReloadPending(p: ReloadPending): string {
  return JSON.stringify(p);
}

export function decodeReloadPending(raw: string | null): ReloadPending | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<ReloadPending>;
    if (typeof v.version !== 'string' || !v.version) return null;
    return { version: v.version, sig: typeof v.sig === 'string' ? v.sig : '' };
  } catch {
    return null;
  }
}

/**
 * reload 后裁决：pending 版本已落地且资产签名变了 = 真进新版；
 * 签名没变 = 旧界面缓存没换掉（假更新），按尝试次数重试/明示。
 * 开发模式签名恒定无法核验，按已落地处理不误报。
 */
export function reloadOutcome(
  pending: ReloadPending | null,
  landedVersion: string | null | undefined,
  sigNow: string,
): 'none' | 'landed' | 'stale' {
  if (!pending || !landedVersion || pending.version !== landedVersion)
    return 'none';
  if (!pending.sig || pending.sig.includes('/src/main.')) return 'landed';
  return sigNow !== pending.sig ? 'landed' : 'stale';
}

/** reload 前落 pending 标记（手动更新路径用）：reload 后靠
 * 资产签名裁决是否真进新版，见 reloadOutcome。 */
export function markPendingReload(version: string): void {
  try {
    const sig = uiSignature([
      ...[...document.querySelectorAll('script[src]')]
        .map((el) => (el as HTMLScriptElement).src),
      ...[...document.querySelectorAll('link[rel="stylesheet"][href]')]
        .map((el) => (el as HTMLLinkElement).href),
    ]);
    sessionStorage.setItem('memchain-ui-reload-pending',
      encodeReloadPending({ version, sig }));
    sessionStorage.setItem('memchain-ui-reload-attempt',
      formatReloadAttempts(version, 1));
  } catch { /* sessionStorage 不可用时退回旧 reload 行为 */ }
}

/** reload 前快照当前对话 id（与 store 持久化同键，双保险：
 * 订阅落盘若被浏览器节流，reload 前这一笔必落） */
export function snapshotActiveSession(id: string | null | undefined): void {
  try {
    if (id) localStorage.setItem('memchain-active-session', id);
  } catch { /* 存不了退回 store 订阅口径 */ }
}
