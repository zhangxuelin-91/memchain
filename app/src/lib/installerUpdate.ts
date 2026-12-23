// 大改重装弹窗的纯逻辑（与渲染/请求分离，可无头单测）：
// manifest 带 installer 且壳太旧时 core 在 update.check/status
// 返回 needsReinstall + installer{version,url,notes}；小更新
// needsReinstall 恒 false、走静默热更新，永不弹窗。
// 「稍后」按版本记在本会话（sessionStorage + 调用方内存态），
// 同版本本会话不再弹；出现更高 installer 版本重新弹；
// 设置→关于手动检查则强制弹（用户明确意图，不看稍后记录）。

export interface InstallerInfo {
  version: string;
  url: string;
  notes: string;
}

export interface InstallerStatus {
  needsReinstall: boolean;
  installer: InstallerInfo | null;
  current?: string;
  shellVersion?: string;
}

export const INSTALLER_DISMISSED_KEY = 'memchain-installer-dismissed';

/** 从 update.check/status 响应里提取大改信息（字段缺失/畸形按无处理，旧 sidecar 兼容） */
export function parseInstallerStatus(d: unknown): InstallerStatus {
  const row = (d && typeof d === 'object' ? d : {}) as Record<string, unknown>;
  const raw = row.installer;
  const inst = (raw && typeof raw === 'object' ? raw : null) as
    | Record<string, unknown> | null;
  const version = typeof inst?.version === 'string' ? inst.version : '';
  const rawUrl = typeof inst?.url === 'string' ? inst.url : '';
  // 只放行 http(s) 下载地址：manifest 被污染时 javascript:/data:
  // 之类不进弹窗的 window.open 兜底
  const url = /^https?:\/\//i.test(rawUrl) ? rawUrl : '';
  const installer: InstallerInfo | null = version && url
    ? { version, url, notes: typeof inst?.notes === 'string' ? inst.notes : '' }
    : null;
  return {
    needsReinstall: row.needsReinstall === true && installer !== null,
    installer,
    current: typeof row.current === 'string' ? row.current : undefined,
    shellVersion: typeof row.shellVersion === 'string' ? row.shellVersion : undefined,
  };
}

/** 是否该弹大改弹窗：needsReinstall 且本会话没对该版本点过「稍后」（force 时无视稍后） */
/** 版本号比较（纯数字段，容忍 v 前缀与后缀）：a<b 返回 -1 等 */
export function compareVersions(a: string, b: string): number {
  const seg = (v: string) => v.replace(/^v/i, '').split(/[.\-+]/)
    .map((x) => parseInt(x, 10)).filter((x) => Number.isFinite(x));
  const [sa, sb] = [seg(a), seg(b)];
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    const d = (sa[i] ?? 0) - (sb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

export function shouldShowInstaller(
  status: InstallerStatus,
  dismissedVersion: string | null,
  force = false,
): boolean {
  if (!status.needsReinstall || !status.installer) return false;
  if (force) return true;
  if (!dismissedVersion) return true;
  // 对该版本或更高版本点过「稍后」都不再弹（回滚到更低
  // installer 版本也不重复打扰）；只有更高版本重新弹
  return compareVersions(status.installer.version, dismissedVersion) > 0;
}

export function readDismissedInstaller(): string | null {
  try {
    return sessionStorage.getItem(INSTALLER_DISMISSED_KEY);
  } catch {
    return null;
  }
}

export function rememberDismissedInstaller(version: string): void {
  try {
    sessionStorage.setItem(INSTALLER_DISMISSED_KEY, version);
  } catch {
    // sessionStorage 不可用时靠调用方内存态兜底，本会话内仍不再弹
  }
}
