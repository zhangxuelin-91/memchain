// 大改重装弹窗：壳/core 大改、热更新装不了时出现（小更新不弹）。
// 「立即更新」优先调后端下载安装包并启动安装；后端没接通/下载
// 失败兜底打开下载页，不让用户自己找链接。「稍后」本会话不再弹
// （按版本记，见 lib/installerUpdate）。黑白风格复用 mc-dlg/mc-card。
import { useState } from 'react';
import * as api from '../lib/api';
import { useEscape } from '../lib/ui';
import type { InstallerInfo } from '../lib/installerUpdate';

export default function InstallerUpdateDialog({ installer, current, onLater, onNotice }: {
  installer: InstallerInfo;
  /** 当前版本（壳版本优先，缺省传当前热更新版本），仅展示 */
  current?: string;
  onLater: (version: string) => void;
  onNotice: (text: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  // Esc / 点遮罩 = 稍后（下载中不许关，免得以为取消了其实还在装）
  useEscape(() => onLater(installer.version),
    { enabled: !busy, capture: true });
  const [failed, setFailed] = useState<string | null>(null);

  const updateNow = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    try {
      const r = await api.downloadInstaller(installer.version);
      onNotice(r.hint);
      // 已启动安装（或已下载到本地）：关弹窗，本会话不再弹
      onLater(installer.version);
    } catch (e) {
      // 后端下载失败/路由未接通：兜底打开下载页，弹窗保留可重试
      const msg = e instanceof Error ? e.message : String(e);
      const opened = window.open(installer.url, '_blank', 'noopener');
      setFailed(opened
        ? `自动下载没成功（${msg}），已为你打开下载页，下载后双击安装即可，数据保留。`
        : `自动下载没成功（${msg}），下载页也被浏览器拦下了，点下方「打开下载页」手动下载，数据保留。`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="mc-dlg" role="dialog" aria-modal="true" aria-label="发现大版本更新"
      onClick={() => { if (!busy) onLater(installer.version); }}
    >
      <div
        className="mc-card installer-card"
        onClick={(e) => e.stopPropagation()}
      >
        <h3>
          发现新版本 {installer.version}
          {current ? `（当前 ${current}）` : ''}
        </h3>
        <p className="installer-desc">
          这次是大改，需要重新安装一次。点「立即更新」会自动下载并启动安装，
          覆盖安装即可，对话和记忆数据都保留。
        </p>
        {installer.notes && <p className="installer-notes">{installer.notes}</p>}
        {busy && (
          <p className="installer-desc" role="status">
            正在下载安装包，下载完成会自动启动安装；这期间不要关闭软件。
          </p>
        )}
        {failed && <p className="installer-failed" role="alert">{failed}</p>}
        {failed && (
          <p style={{ marginTop: 10 }}>
            <a href={installer.url} target="_blank" rel="noreferrer noopener">
              打开下载页
            </a>
          </p>
        )}
        <div className="mc-btns">
          <button
            className="mc-cancel" autoFocus disabled={busy}
            onClick={() => onLater(installer.version)}
          >稍后</button>
          <button
            className="mc-ok" disabled={busy}
            onClick={() => void updateNow()}
          >{busy ? '正在下载安装包…' : '立即更新'}</button>
        </div>
      </div>
    </div>
  );
}
