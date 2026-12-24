// 大改重装弹窗：壳/core 大改、热更新装不了时出现（小更新不弹）。
// 「立即更新」后弹窗内显示真进度条（core 下载进度经状态接口
// 轮询；旧 core 无进度字段走不确定进度条），下载校验完自动
// 静默安装、装完自动重启软件，用户不用再点向导/手动打开。
// 后端没接通/下载失败兜底打开下载页。「稍后」本会话不再弹
// （按版本记，见 lib/installerUpdate）。黑白风格复用 mc-dlg/mc-card。
import { useEffect, useRef, useState } from 'react';
import * as api from '../lib/api';
import { useEscape } from '../lib/ui';
import type { InstallerInfo } from '../lib/installerUpdate';

const PHASE_TEXT: Record<string, string> = {
  downloading: '正在下载安装包',
  verifying: '下载完成，正在校验',
  installing: '正在安装，软件会自动关闭并重新打开',
  done: '安装已启动，软件即将自动重启',
  failed: '下载失败',
};

const fmtMB = (bytes: number) =>
  `${(bytes / 1_048_576).toFixed(1)} MB`;

export default function InstallerUpdateDialog({ installer, current, onLater, onNotice }: {
  installer: InstallerInfo;
  /** 当前版本（壳版本优先，缺省传当前热更新版本），仅展示 */
  current?: string;
  onLater: (version: string) => void;
  onNotice: (text: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] =
    useState<api.InstallerProgress | null>(null);
  const [finished, setFinished] = useState<string | null>(null);
  // Esc / 点遮罩 = 稍后（下载中不许关，免得以为取消了其实还在装）
  useEscape(() => onLater(installer.version),
    { enabled: !busy && !finished, capture: true });
  const [failed, setFailed] = useState<string | null>(null);
  const pollRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearInterval(pollRef.current), []);

  const updateNow = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    setFinished(null);
    setProgress(null);
    // 轮询真进度（500ms）；旧 core 无字段时保持不确定进度条
    const startedAt = Date.now();
    pollRef.current = window.setInterval(() => {
      void api.updateStatus()
        .then((st) => {
          const p = st?.installerProgress;
          if (p && (!p.version || p.version === installer.version)
            && !(Date.now() - startedAt < 2000 && (p.phase === 'done' || p.phase === 'installing'))) {
            setProgress(p);
          }
        })
        .catch(() => { /* 状态读不到不打断下载，进度条继续转 */ });
    }, 500);
    try {
      const r = await api.downloadInstaller(installer.version);
      setProgress({
        version: installer.version, phase: 'done',
        received: 0, total: null, percent: 100,
      });
      if (r.launched && r.silent) {
        // 静默安装已启动：软件马上被关、装完自动重启，
        // 弹窗留着说明，不用用户再做任何操作
        setFinished(r.autoRestart
          ? '正在安装，软件会自动关闭，装完自动重新打开。'
            + '对话和记忆数据都保留，不用再操作。'
          : '正在安装，软件会自动关闭；装完重新打开忆链即可，数据保留。');
        onNotice(r.hint);
      } else {
        onNotice(r.hint);
        onLater(installer.version);
      }
    } catch (e) {
      // 后端下载失败/路由未接通：兜底打开下载页，弹窗保留可重试
      const msg = e instanceof Error ? e.message : String(e);
      const opened = window.open(installer.url, '_blank', 'noopener');
      setFailed(opened
        ? `自动下载没成功（${msg}），已为你打开下载页，下载后双击安装即可，数据保留。`
        : `自动下载没成功（${msg}），下载页也被浏览器拦下了，点下方「打开下载页」手动下载，数据保留。`);
    } finally {
      window.clearInterval(pollRef.current);
      setBusy(false);
    }
  };

  const percent = progress?.percent ?? null;
  const phaseText = finished
    ? '正在安装'
    : progress ? PHASE_TEXT[progress.phase] : '正在连接更新源';

  return (
    <div
      className="mc-dlg" role="dialog" aria-modal="true" aria-label="发现大版本更新"
      onClick={() => { if (!busy && !finished) onLater(installer.version); }}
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
          这次是大改。点「立即更新」后全自动下载、覆盖安装，
          装完软件自动重启，你只需等待，不用卸载、不用点向导，
          对话和记忆数据都保留。
        </p>
        {installer.notes && <p className="installer-notes">{installer.notes}</p>}
        {(busy || finished) && (
          <div className="update-progress" role="status" aria-live="polite">
            <div className="update-progress-head">
              <span>{phaseText}</span>
              <span>
                {percent !== null ? `${percent}%`
                  : progress?.received
                    ? fmtMB(progress.received) : ''}
              </span>
            </div>
            <div
              className="update-bar" role="progressbar"
              aria-label="更新进度"
              aria-valuemin={0} aria-valuemax={100}
              aria-valuenow={percent ?? undefined}
            >
              <div
                className={`update-bar-fill${percent === null ? ' indeterminate' : ''}`}
                style={percent !== null ? { width: `${percent}%` } : undefined}
              />
            </div>
            <p className="installer-desc">
              {finished ?? (progress?.total
                ? `已下载 ${fmtMB(progress.received)} / ${fmtMB(progress.total)}，这期间不要关闭软件。`
                : '这期间不要关闭软件，装完会自动重启。')}
            </p>
          </div>
        )}
        {failed && <p className="installer-failed" role="alert">{failed}</p>}
        {failed && (
          <p style={{ marginTop: 10 }}>
            <a href={installer.url} target="_blank" rel="noreferrer noopener">
              打开下载页
            </a>
          </p>
        )}
        {!finished && (
          <div className="mc-btns">
            <button
              className="mc-cancel" autoFocus disabled={busy}
              onClick={() => onLater(installer.version)}
            >稍后</button>
            <button
              className="mc-ok" disabled={busy}
              onClick={() => void updateNow()}
            >{busy ? '更新中…' : failed ? '重试更新' : '立即更新'}</button>
          </div>
        )}
      </div>
    </div>
  );
}
