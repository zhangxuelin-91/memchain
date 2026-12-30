// 三栏组装：顶栏 + Sidebar / ChatView+Composer / RightPanel，
// ChainConsole 全屏覆盖，SettingsModal 弹窗。数据走 zustand 真数据主链路
// （store/useAppStore → lib/api → sidecar），黑白 UI 与窗口圆点保持原样。
import { useEffect, useRef, useState } from 'react';
import { copyText, downloadBlob, errText, hasDirtyDrafts, useEscape } from './lib/ui';
import { scrubVerbatimText } from './lib/paths';
import { selectConsoleNarration } from './lib/narration';
import TrafficLights from './components/TrafficLights';
import Sidebar from './components/Sidebar';
import ChatView from './components/ChatView';
import Composer from './components/Composer';
import { DeliverableStrip } from './components/Deliverables';
import RightPanel from './components/RightPanel';
import ChainConsole, { NodeTableModal } from './components/ChainConsole';
import {
  IconChain, IconChild, IconClose, IconCopy,
  IconEdit, IconExternal, IconFile, IconFolder, IconLayout, IconMenu, IconScope,
  IconSearch, IconShare, IconSort, IconStar, IconTable, IconTeam, IconTheme, IconTrash,
} from './components/icons';
import * as api from './lib/api';
import SettingsModal from './components/SettingsModal';
import InstallerUpdateDialog from './components/InstallerUpdateDialog';
import {
  compareVersions, parseInstallerStatus, readDismissedInstaller, rememberDismissedInstaller,
  shouldShowInstaller, type InstallerInfo,
} from './lib/installerUpdate';
import {
  decodeReloadPending, encodeReloadPending, fakeUpdateNotice,
  formatReloadAttempts, parseReloadAttempts, reloadDecision,
  markPendingReload, reloadOutcome, shouldDeferReload, snapshotActiveSession, uiSignature,
} from './lib/hotUpdate';
import ProviderSettings from './components/ProviderSettings';
import AccountSettings from './components/AccountSettings';
import PluginsPanel from './components/PluginsPanel';
import TopSearch from './components/TopSearch';
import TeamPanel from './components/TeamPanel';
import McSelect from './components/McSelect';
import MultiPanel from './components/MultiPanel';
import { DomainGrid, FirstRun, RoleGrid } from './components/DomainPicker';
import Splash from './components/Splash';
import VoiceSettings from './components/VoiceSettings';
import { speakText, stopSpeaking } from './lib/tts';
import {
  applyOverlays, buildExportFile, composeWithQuotes, downloadExport,
  EXPORT_FORMATS, loadFavorites, makeQuote, messageKey, saveFavorites,
  saveOverlay, type ExportFormat, type ExportSection,
  type FavoriteItem, type QuoteItem,
} from './lib/messageTools';
import { domainName, roleById } from './lib/domains';
import memchainIcon from './assets/memchain-icon.png';
import {
  isGoalManual, scopeCap, shareGroupOf, subtreeIds, useActiveSession,
  useAppStore,
} from './store/useAppStore';
import { installBlankWindowDrag, isTauri, startResize, winAct } from './lib/window';
import {
  PERMISSION_DESC, PERMISSION_LABELS,
  type PermissionMode, type SettingsSection, type SlcStatus,
} from './lib/types';

/** SLC 占用估算与 sidecar 降级回收同口径：L1 原文 / L2 摘要 1/4 / L3 索引 1/16 */
function slcUsed(slc: SlcStatus | null, layer?: string): number {
  if (!slc) return 0;
  const w: Record<string, number> = { L1: 1, L2: 0.25, L3: 0.0625 };
  return slc.layers
    .filter((l) => !layer || l.layer === layer)
    .reduce((a, l) => a + l.bytes * (w[l.layer] ?? 1), 0);
}
const fmtTok = (n: number) =>
  n < 1000 ? `${Math.round(n)}`
    : n < 1_000_000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K`
    : `${(n / 1_000_000).toFixed(2).replace(/0$/, '')}M`;

/** 假更新显形：界面/服务版本（热更新可抬）与壳/引擎版本脱钩时明说，
 * 不让显示新版冒充引擎已更新。shellVersion 缺失（浏览器预览）不判。 */
function engineMismatch(h: { version?: string; shellVersion?: string; codeVersion?: string; core?: boolean; chatTools?: boolean } | null | undefined): string {
  if (!h?.version) return '';
  const shell = h.shellVersion ?? '';
  if (shell && compareVersions(shell, h.version) < 0) {
    return `注意：界面/服务已是 ${h.version}，但安装包引擎还是 ${shell}，`
      + '新工具/记忆等引擎功能可能缺席——热更新换不了引擎，需装新版安装包。';
  }
  if (shell && compareVersions(shell, h.version) > 0) {
    return `注意：安装包引擎已是 ${shell}，但界面/服务还是 ${h.version}，`
      + '热更新包未同步到新版——这不是已更新到最新，检查更新或重启忆链。';
  }
  if (h.codeVersion && compareVersions(h.codeVersion, h.version) !== 0) {
    return `注意：显示版本 ${h.version} 与运行代码 ${h.codeVersion} 不一致，`
      + '更新可能未真正落地，重启忆链后以运行代码版本为准。';
  }
  if (h.core && h.chatTools !== true) {
    return '注意：当前引擎版本较旧（缺工具环能力位），工具调用等新功能可能不可用，需装新版安装包。';
  }
  return '';
}

const RESIZE_DIRS = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] as const;
const RESIZE_NAME: Record<string, string> = {
  n: 'North', s: 'South', e: 'East', w: 'West',
  ne: 'NorthEast', nw: 'NorthWest', se: 'SouthEast', sw: 'SouthWest',
};

type TextDlg =
  | { kind: 'feedback'; initial: string }
  | { kind: 'goal'; initial: string }
  | { kind: 'rename'; sessionId: string; initial: string }
  | { kind: 'workpath'; sessionId: string; initial: string };

const DLG_TITLE: Record<TextDlg['kind'], string> = {
  feedback: '意见反馈（记录在本机）',
  goal: '设定本对话目标', rename: '重命名对话', workpath: '工作路径',
};

/**
 * MCP/Skill 作用域可视化开关面板（单文件 mcpPanel/skillPanel 同口径）：
 * 候选来自真接口（/api/mcp/servers、/api/skills/detect），开关即时存
 * 本机作用域；接口拉不到时如实报错，已启用项仍可关、也可手动加名称。
 */
function ScopePanel({ kind, sessionId, title, onClose }: {
  kind: 'mcp' | 'skills'; sessionId: string; title: string;
  onClose: () => void;
}) {
  const s = useAppStore();
  const current = s.scopes[sessionId]?.[kind] ?? [];
  const [items, setItems] = useState<
    { name: string; desc: string; foundOnly?: boolean }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [manual, setManual] = useState('');
  useEffect(() => {
    const load = kind === 'mcp'
      ? Promise.all([api.listMcpServers(), api.discoverMcp().catch(() => [])])
        .then(([list, found]) => [
          ...list.map((sv) => ({
            name: sv.name, desc: `${sv.command} ${sv.args.join(' ')}`.trim(),
          })),
          // 全盘检索发现但还没添加的：看得见，先到插件 → MCP 一键添加
          ...found.filter((m) => !list.some((sv) => sv.name === m.name))
            .map((m) => ({
              name: m.name, foundOnly: true,
              desc: `本机发现 · ${m.source} · 还没添加，到插件 → MCP 全盘检索一键添加`,
            })),
        ])
      : api.detectSkills().then((d) => d.skills.map((sk) => ({
        name: sk.name,
        desc: scrubVerbatimText(
          `${sk.source}${sk.desc ? ` · ${sk.desc}` : ''}`),
      })));
    load.then(setItems).catch((e: unknown) => {
      setItems([]);
      setError(`候选列表拉取失败（${errText(e)}），`
        + '已启用项仍可关闭，也可手动添加名称。');
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind]);
  const rows = [...(items ?? [])];
  for (const name of current) {
    if (!rows.some((r) => r.name === name)) {
      rows.push({ name, desc: '已启用（不在候选列表中）' });
    }
  }
  const q = query.trim().toLowerCase();
  const matched = rows.filter((r) => !q
    || `${r.name} ${r.desc}`.toLowerCase().includes(q));
  const shown = kind === 'skills' ? matched.slice(0, 25) : matched;
  const cap = scopeCap(s.sessions, s.scopes, sessionId, kind);
  const toggle = (name: string): boolean => {
    if (!current.includes(name) && cap && !cap.includes(name)) {
      s.showNotice(`子对话作用域只能缩小：「${name}」不在父对话范围内，不能启用`);
      return false;
    }
    s.setScope(sessionId, kind, current.includes(name)
      ? current.filter((n) => n !== name) : [...current, name]);
    return true;
  };
  const addManual = () => {
    const name = manual.trim();
    if (!name) return;
    if (current.includes(name)) {
      s.showNotice(`「${name}」已经启用了，不用重复添加`);
      return;
    }
    if (toggle(name)) setManual('');
  };
  useEscape(() => {
    const ae = document.activeElement as HTMLElement | null;
    // 在手动添加框里按 Esc 只失焦，不关面板丢掉已填名称
    if (ae?.dataset.scopeManual) { ae.blur(); return; }
    if (query && ae?.dataset.scopeSearch) { setQuery(''); return; }
    onClose();
  }, { capture: true });
  const label = kind === 'mcp' ? 'MCP' : 'Skill';
  return (
    <div className="mc-dlg" onClick={onClose}>
      <div className="mc-card v39-modal" onClick={(e) => e.stopPropagation()}>
        <h3>{label} 作用域 · {title}</h3>
        <p style={{ color: 'var(--muted)', fontSize: 12.5, lineHeight: 1.7 }}>
          {label === 'MCP' ? '登记这个对话的 MCP 名单（子对话只能缩小）；工具调用环未接入聊天，当前不会真正调用 MCP 工具。' : `开关决定这个对话能用哪些 ${label}（子对话只能缩小）。`}
          {cap ? `父对话上限：${cap.join('、') || '未启用任何项'}，超出范围的不能开。` : ''}
          {kind === 'skills' ? '列表最多显示 25 个，搜索缩小范围。' : ''}
        </p>
        <input
          className="scope-search" value={query} autoFocus data-scope-search="1"
          placeholder={`搜索 ${label}…`}
          onChange={(e) => setQuery(e.target.value)}
        />
        {error && <div className="form-err" role="alert">{error}</div>}
        {items === null
          ? <div className="empty">正在拉取候选列表…</div>
          : shown.length
            ? shown.map((r) => (
              <div className="v39-row" key={r.name}>
                <div className="grow"><b>{r.name}</b><small>{r.desc}</small></div>
                <button
                  role="switch"
                  className={`switch${current.includes(r.name) ? ' on' : ''}`}
                  aria-label={`${r.name} 作用域开关`}
                  aria-checked={current.includes(r.name)}
                  disabled={r.foundOnly || (!!cap && !cap.includes(r.name)
                    && !current.includes(r.name))}
                  title={r.foundOnly
                    ? '本机发现但还没添加：到插件 → MCP 全盘检索一键添加后再启用'
                    : cap && !cap.includes(r.name)
                      ? '不在父对话作用域内，子对话不能扩大' : undefined}
                  onClick={() => toggle(r.name)}
                />
              </div>
            ))
            : <div className="empty">
              {rows.length ? `没有匹配的 ${label}，换个关键词`
                : kind === 'mcp'
                  ? '还没有 MCP 服务器，先到设置 → 连接器添加'
                  : '本机还没检测到 Skill，先到插件 → Skill 检测导入'}
            </div>}
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <input
            value={manual} placeholder="手动添加名称" data-scope-manual="1"
            style={{ flex: 1 }}
            onChange={(e) => setManual(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) addManual();
            }}
          />
          <button
            className="btn btn-line" disabled={!manual.trim()}
            onClick={addManual}
          >添加并启用</button>
        </div>
        <div className="mc-btns">
          <button className="mc-ok" onClick={onClose}>完成</button>
        </div>
      </div>
    </div>
  );
}

/** 关于页：检查更新/通道/更新源（sidecar /api/update/*，单文件同口径） */
function UpdateRows() {
  const s = useAppStore();
  const [busy, setBusy] = useState(false);
  const [channel, setChannel] = useState(s.health?.channel ?? 'stable');
  const [repo, setRepo] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);
  const [applyBusy, setApplyBusy] = useState(false);
  const [repoBusy, setRepoBusy] = useState(false);
  const [channelBusy, setChannelBusy] = useState(false);
  // 回滚上一版：有备份才显示（updateStatus.hasBackup/prevVersion）
  const [backup, setBackup] = useState<
    { hasBackup: boolean; prevVersion?: string } | null>(null);
  const [rollbackBusy, setRollbackBusy] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState(false);
  const refreshBackup = () => {
    api.updateStatus()
      .then((d) => setBackup(d
        ? { hasBackup: !!d.hasBackup, prevVersion: d.prevVersion }
        : null))
      .catch(() => setBackup(null));
  };
  useEffect(refreshBackup, []); // eslint-disable-line react-hooks/exhaustive-deps
  // 通道同步：挂载时读后端真值；health 晚到/重连后变化也跟上，
  // 不再停在挂载那一刻猜的 stable（实际调试通道却显示正式）。
  // 正在切换（乐观值）时不被旧 health 盖回。
  const healthChannel = s.health?.channel;
  useEffect(() => {
    if (healthChannel && !channelBusy) setChannel(healthChannel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [healthChannel]);
  useEffect(() => {
    let alive = true;
    api.getUpdateChannel()
      .then((d) => { if (alive && d.channel) setChannel(d.channel); })
      .catch(() => { /* 离线时靠 health 同步，不报错打扰 */ });
    return () => { alive = false; };
  }, []);
  useEscape(() => setConfirmRollback(false),
    { enabled: confirmRollback && !rollbackBusy, capture: true });
  const doRollback = async () => {
    if (rollbackBusy) return;
    setRollbackBusy(true);
    try {
      const hint = await api.rollbackUpdate();
      setConfirmRollback(false);
      s.showNotice(typeof hint === 'string' && hint
        ? hint
        : `已回滚到上一版${backup?.prevVersion ? ` ${backup.prevVersion}` : ''}，刷新页面即生效，数据保留`);
      refreshBackup();
    } catch (e) {
      s.showNotice(`回滚没成功，还停留在当前版本：${
        errText(e)}`);
    } finally { setRollbackBusy(false); }
  };
  const saveRepo = () => {
    if (repoBusy) return;
    const v = repo.trim();
    if (!/^[\w.-]+\/[\w.-]+$/.test(v)) {
      s.showNotice('更新源格式不对：填「用户名/仓库名」，如 zhangxuelin-91/memchain');
      return;
    }
    setRepoBusy(true);
    api.setUpdateChannel({ repo: v })
      .then((d) => {
        if (d.channel) setChannel(d.channel);
        s.showNotice('更新源已保存，正在检查新版');
      })
      .catch((e: unknown) => s.showNotice(
        `更新源没保存：${errText(e)}`))
      .finally(() => setRepoBusy(false));
  };
  useEscape(() => setConfirm(null), { enabled: confirm !== null && !applyBusy, capture: true });
  const check = async () => {
    setBusy(true);
    try {
      const d = await api.checkUpdate();
      if (d.channel) setChannel(d.channel);
      // 大改需重装：弹更新窗口（手动检查强制弹，不看「稍后」记录），
      // 不走热更新确认；小更新照常确认/静默
      const inst = parseInstallerStatus(d);
      if (inst.needsReinstall && inst.installer) {
        window.dispatchEvent(new CustomEvent('memchain:installer-update', {
          detail: { installer: inst.installer, current: inst.shellVersion || d.current },
        }));
      } else if (d.hasUpdate) {
        // 0.3.99 全自动：手动检查发现小更新直接下载应用，
        // 不再弹确认等二次点击（进度在确认框里显示）
        setConfirm(d.latest ?? '');
        setApplyBusy(true);
        try {
          await api.applyUpdate();
          if (useAppStore.getState().busyIds.length) {
            // 关掉进度框：不关会卡在 applyBusy 禁用态关不掉
            setApplyBusy(false);
            setConfirm(null);
            s.showNotice('更新已落地，正在生成中不打断；生成完自动进新版');
          } else {
            // 不预写 ui-version：落 pending+资产签名，reload 后
            // 签名变了才算真更新，没生效按尝试次数明示假更新
            snapshotActiveSession(useAppStore.getState().activeId);
            markPendingReload(d.latest ?? '');
            window.location.reload();
          }
        } catch (e) {
          setApplyBusy(false);
          setConfirm(null);
          s.showNotice(
            `更新失败：${errText(e)}`);
        }
      } else s.showNotice(d.hint || `已是最新版 ${d.current}`);
    } catch (e) {
      s.showNotice(s.conn === 'online'
        ? `检查更新失败：${errText(e)}`
        : '本地服务未连接，连上后再检查更新');
    } finally { setBusy(false); refreshBackup(); }
  };
  return (
    <>
      <div className="set-row">
        <div className="info"><b>检查更新</b><p>小更新自动下载；大改会弹出更新窗口，点更新即可重装，数据保留</p></div>
        <button className="btn btn-line" disabled={busy} onClick={() => void check()}>
          {busy ? '检查中…' : '检查'}
        </button>
      </div>
      {backup?.hasBackup && (
        <div className="set-row">
          <div className="info"><b>回滚到上一版</b>
            <p>新版不好用可退回{backup.prevVersion ? ` ${backup.prevVersion}` : '上一版'}，数据保留，刷新后生效</p></div>
          <button
            className="btn btn-line" disabled={rollbackBusy || busy}
            title={rollbackBusy ? '正在回滚，等一下' : undefined}
            onClick={() => setConfirmRollback(true)}
          >
            {rollbackBusy ? '回滚中…' : '回滚'}
          </button>
        </div>
      )}
      <div className="set-row">
        <div className="info"><b>更新通道</b><p>调试：10 秒轮询实时更新；正式：30 分钟轮询</p></div>
        <McSelect
          className="model-sel" aria-label="更新通道" value={channel} disabled={channelBusy}
          onChange={(next) => {
            const prev = channel;
            setChannel(next);
            setChannelBusy(true);
            api.setUpdateChannel({ channel: next })
              .then((d) => {
                // 以后端回传真值为准校正显示，不停在乐观值
                if (d.channel) setChannel(d.channel);
                s.showNotice(d.hint || '通道已切换');
              })
              .catch((err: unknown) => {
                setChannel(prev);
                s.showNotice(`通道没切换成功，已保持原通道：${
                  err instanceof Error ? err.message : String(err)}`);
              })
              .finally(() => setChannelBusy(false));
          }}
          options={[
            { value: 'stable', label: '正式通道' },
            { value: 'debug', label: '调试通道' },
          ]}
        />
      </div>
      <div className="set-row">
        <div className="info"><b>GitHub 更新源</b><p>默认 zhangxuelin-91/memchain，可改</p></div>
        <span style={{ display: 'flex', gap: 6 }}>
          <input
            placeholder="用户名/memchain" value={repo} style={{ width: 150 }}
            onChange={(e) => setRepo(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) saveRepo();
            }}
          />
          <button className="btn btn-line" disabled={repoBusy || !repo.trim()}
            title={!repo.trim() ? '先填用户名/仓库名再保存' : undefined} onClick={saveRepo}>
            {repoBusy ? '保存中…' : '保存'}
          </button>
        </span>
      </div>
      {confirmRollback && (
        <div className="mc-dlg" onClick={() => !rollbackBusy && setConfirmRollback(false)}>
          <div className="mc-card" onClick={(e) => e.stopPropagation()}>
            <h3>回滚到上一版{backup?.prevVersion ? ` ${backup.prevVersion}` : ''}？
              当前版本会被替换，对话与记忆数据保留，刷新页面后生效。</h3>
            <div className="mc-btns">
              <button
                className="mc-cancel" disabled={rollbackBusy}
                onClick={() => setConfirmRollback(false)}
              >先不回滚</button>
              <button
                className="mc-ok" disabled={rollbackBusy}
                onClick={() => void doRollback()}
              >{rollbackBusy ? '回滚中…' : '确认回滚'}</button>
            </div>
          </div>
        </div>
      )}
      {confirm !== null && (
        <div className="mc-dlg" onClick={() => { if (!applyBusy) setConfirm(null); }}>
          <div className="mc-card" onClick={(e) => e.stopPropagation()}>
            <h3>发现新版本 {confirm}（当前 {s.health?.version ?? ''}），正在全自动更新，数据保留，更新完自动重启软件。</h3>
            {applyBusy && (
              <div className="update-progress" role="status" aria-live="polite">
                <div className="update-progress-head">
                  <span>正在下载并应用更新</span>
                </div>
                <div className="update-bar" role="progressbar" aria-label="更新进度">
                  <div className="update-bar-fill indeterminate" />
                </div>
                <p className="installer-desc">更新完会自动重启，不用再操作。</p>
              </div>
            )}
            <div className="mc-btns">
              <button className="mc-cancel" disabled={applyBusy}
                onClick={() => setConfirm(null)}>暂不更新</button>
              <button
                className="mc-ok" disabled={applyBusy}
                onClick={() => {
                  setApplyBusy(true);
                  api.applyUpdate()
                    .then(() => {
                      if (useAppStore.getState().busyIds.length) {
                        setApplyBusy(false);
                        setConfirm(null);
                        s.showNotice('更新已落地，正在生成中不打断；生成完自动进新版');
                      } else {
                        snapshotActiveSession(useAppStore.getState().activeId);
                        markPendingReload(confirm ?? '');
                        window.location.reload();
                      }
                    })
                    .catch((e: unknown) => {
                      setApplyBusy(false);
                      s.showNotice(
                        `更新失败：${errText(e)}`);
                    });
                }}
              >{applyBusy ? '更新中…' : '现在更新'}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

export default function App() {
  const s = useAppStore();
  const session = useActiveSession();
  // 控制台播报绑定本轮（U1）：生成中只认本轮 trace，无帧
  // 等待首帧；非生成中旧轮标上一轮，不拿上一轮冒充实时
  const consoleNarration = selectConsoleNarration(
    session?.messages ?? [],
    !!session && s.generatingIds.includes(session.id));
  const nodes = (session?.nodes ?? []).filter((n) => !n.kind.includes('起点'));
  const [ctxMenu, setCtxMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [textDlg, setTextDlg] = useState<TextDlg | null>(null);
  const [scopeDlg, setScopeDlg] = useState<
    { kind: 'mcp' | 'skills'; sessionId: string } | null>(null);
  const [dlgText, setDlgText] = useState('');
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [confirmFull, setConfirmFull] = useState(false);
  const [tableId, setTableId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkMenu, setBulkMenu] = useState<{ x: number; y: number } | null>(null);
  // 右键菜单焦点：打开时焦点进首项，Esc/点外部关闭时
  // 焦点回触发的那一行（行已不在 DOM 就静默跳过，不报错）
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const restoreMenuFocus = () => {
    const el = menuTriggerRef.current;
    menuTriggerRef.current = null;
    try {
      if (el?.isConnected) el.focus();
    } catch { /* 触发行已消失就算了 */ }
  };
  const closeCtxMenu = () => { setCtxMenu(null); restoreMenuFocus(); };
  const closeBulkMenu = () => { setBulkMenu(null); setBulkDissolveArmed(false); restoreMenuFocus(); };
  useEffect(() => {
    if (!ctxMenu && !bulkMenu) return;
    document.querySelector<HTMLElement>('.ctxmenu.show button')?.focus();
  }, [ctxMenu, bulkMenu]);
  const [sharePanel, setSharePanel] = useState<{
    groupId: string; extracted: number; deduped: number;
    sharedNodes: { id: string; title: string; kind: string;
      sessionId: string; sourceTitle: string }[];
  } | null>(null);
  const [bulkDelete, setBulkDelete] = useState(false);
  const [insertRequest, setInsertRequest] = useState<
    { text: string; nonce: number } | null>(null);
  // 0.7.17 交付卡「引用到对话」全入口接线：消息内/右栏/底部条
  // 任一卡片无 onMention 时发此事件，统一进输入框（原消息内卡
  // 没传 onMention 是死控件，点了没反应）。
  useEffect(() => {
    const onMentionFile = (e: Event) => {
      const rel = (e as CustomEvent<string>).detail;
      if (!rel) return;
      setInsertRequest({ text: `@文件：「${rel}」 `, nonce: Date.now() + Math.random() });
      s.showNotice(`已把 @文件：${rel} 放进输入框，发送时展开文件内容`);
    };
    addEventListener('memchain:mention-file', onMentionFile);
    return () => removeEventListener('memchain:mention-file', onMentionFile);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // 引用篮：选区/气泡横拖/右击回复/多选/收藏夹引用进输入框上方，
  // 逐条可删可清空；发送拼多个【引用：来源·谁说的】块+用途说明
  const [quotes, setQuotes] = useState<QuoteItem[]>([]);
  const addQuotes = (items: QuoteItem[]) => {
    if (!items.length) return;
    setQuotes((prev) => {
      const seen = new Set(prev.map((q) => q.id));
      const fresh = items.filter((q) => !seen.has(q.id));
      if (!fresh.length) {
        s.showNotice('这条已经在引用篮里了，不用重复引用');
        return prev;
      }
      const next = [...prev, ...fresh].slice(0, 12);
      if (prev.length + fresh.length > 12) {
        s.showNotice('引用篮最多 12 条，已保留前 12 条，删掉几条再加');
      } else {
        s.showNotice(`已加入引用篮（共 ${next.length} 条），写下想问的再发送`);
      }
      return next;
    });
  };
  // 收藏夹（localStorage 持久）+ AI 回复修正 overlay 版本号
  const [favorites, setFavorites] = useState<FavoriteItem[]>(() => loadFavorites());
  const [overlayVer, setOverlayVer] = useState(0);
  const [jumpRequest, setJumpRequest] = useState<
    { index: number; nonce: number } | null>(null);
  const [exportDlg, setExportDlg] = useState<
    { sessionId: string; includeChildren: boolean } | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const displayMessages = applyOverlays(session?.messages ?? [], session?.id ?? null);
  void overlayVer; // overlay 保存后 bump 触发重渲染套用修正版
  const toggleFavoriteAt = (index: number) => {
    const m = displayMessages[index];
    if (!m?.text.trim() || !session) return;
    const key = messageKey(session.id, index, m);
    setFavorites((prev) => {
      const exists = prev.some((f) => f.key === key);
      const next = exists
        ? prev.filter((f) => f.key !== key)
        : [...prev, {
          key, sessionId: session.id, sessionTitle: session.title,
          index, created: m.created, role: m.role,
          text: m.text.trim().slice(0, 8000), savedAt: Date.now(),
        }];
      saveFavorites(next);
      s.showNotice(exists ? '已取消收藏' : '已收藏，右栏收藏夹可浏览/跳转');
      return next;
    });
  };
  const favoriteMany = (indices: number[]) => {
    if (!session) return;
    setFavorites((prev) => {
      const seen = new Set(prev.map((f) => f.key));
      const fresh: FavoriteItem[] = [];
      for (const index of indices) {
        const m = displayMessages[index];
        if (!m?.text.trim()) continue;
        const key = messageKey(session.id, index, m);
        if (seen.has(key)) continue;
        seen.add(key);
        fresh.push({
          key, sessionId: session.id, sessionTitle: session.title,
          index, created: m.created, role: m.role,
          text: m.text.trim().slice(0, 8000), savedAt: Date.now(),
        });
      }
      const next = [...prev, ...fresh];
      saveFavorites(next);
      s.showNotice(fresh.length
        ? `已收藏 ${fresh.length} 条，右栏收藏夹可浏览`
        : '所选都已经收藏过了');
      return next;
    });
  };
  const editAssistantAt = (index: number, text: string) => {
    const m = session?.messages[index];
    if (!session || !m || m.role !== 'assistant') return;
    const original = displayMessages[index]?.text ?? m.text;
    const sessionId = session.id;
    // 先 overlay 即时显示（与落库版一致时 applyOverlays 无差），
    // 再走 core messages.patch 真落库；离线/旧 core 失败时
    // overlay 作兜底并走旧记错节点路径。core 改动需新安装包
    // 才在实机生效，旧包自动走兜底不丢修正。
    saveOverlay({
      key: messageKey(sessionId, index, m),
      sessionId, index, created: m.created,
      text, editedAt: Date.now(),
    });
    setOverlayVer((v) => v + 1);
    void (async () => {
      try {
        const r = await api.patchMessage(sessionId, index, text, m.created);
        s.showNotice(r.mistakeError
          ? `已保存修正并落库（${r.mistakeError}）`
          : '已保存修正并落库：旧说法已进记错本，后续上下文以修正版为准');
      } catch {
        s.showNotice('已保存修正（本机 overlay 兜底）：连上新版本地服务后显示与上下文仍以修正版为准');
        if (s.conn === 'online' && original.trim() !== text.trim()) {
          void s.createNode({
            title: `修正：${text.replace(/\s+/g, ' ').slice(0, 36)}`,
            body: `原回复：${original.slice(0, 1500)}\n\n修正版：${text.slice(0, 1500)}`,
            kind: '记错（已纠正）',
          });
        }
      }
    })();
  };
  /** 创建文档真落盘（Avery 0.4.66）：写进本对话工作路径，
   *  再落一条交付标记消息——右栏 deco「文件」与底部交付条
   *  同源提取，立即可见可预览，刷新还在。落盘失败抛错明说，
   *  不出假卡；无工作路径/未连服务时回退浏览器下载并明说。 */
  const exportDocumentToFiles = async (
    name: string, sections: ExportSection[], format: ExportFormat,
    sess = session,
  ): Promise<string> => {
    const { filename, bytes } = buildExportFile(name, sections, format);
    const dir = sess?.workPath || s.health?.workspace || '';
    if (!sess || !dir || s.conn !== 'online') {
      downloadExport(name, sections, format);
      s.showNotice('本地服务/工作路径未就绪，已改为浏览器下载，未存进右侧「文件」');
      return filename;
    }
    let b64 = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      b64 += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    const path = `${dir.replace(/[\\/]+$/, '')}/${filename}`;
    await api.writeFileBase64(path, btoa(b64));
    const total = sections.reduce((n, x) => n + x.messages.length, 0);
    const marker = `已创建文档（${total} 条消息）\n[[交付文件|${encodeURIComponent(filename)}|${encodeURIComponent('多选/对话创建的文档')}|${encodeURIComponent(path)}]]`;
    await api.postMessage(sess.id, 'assistant', marker);
    useAppStore.setState((st) => ({
      sessions: st.sessions.map((x) => (x.id === sess.id
        ? {
          ...x, updated: Date.now(),
          messages: [...x.messages, {
            role: 'assistant' as const, text: marker, created: Date.now(),
          }],
        }
        : x)),
    }));
    return filename;
  };
  /** 整对话导出：逐会话拉消息（未加载走 listMessages），层级标题拼装 */
  const exportConversation = async (
    rootId: string, includeChildren: boolean, format: ExportFormat,
  ) => {
    if (exportBusy) return;
    const root = s.sessions.find((x) => x.id === rootId);
    if (!root) { s.showNotice('这个对话不存在了，没法导出'); return; }
    setExportBusy(true);
    try {
      const ids = includeChildren ? subtreeIds(s.sessions, rootId) : [rootId];
      const idSet = new Set(ids);
      // DFS 前序（父在子前），深度按 parent 链相对根算
      const ordered: { id: string; depth: number }[] = [];
      const walk = (id: string, depth: number, seen: Set<string>) => {
        if (seen.has(id) || !idSet.has(id)) return;
        seen.add(id);
        ordered.push({ id, depth });
        for (const c of s.sessions.filter((x) => x.parent === id)) {
          walk(c.id, depth + 1, seen);
        }
      };
      walk(rootId, 0, new Set());
      const sections = [];
      let total = 0;
      for (const { id, depth } of ordered) {
        const sess = s.sessions.find((x) => x.id === id);
        if (!sess) continue;
        let msgs = sess.loaded ? sess.messages : null;
        if (!msgs) {
          try { msgs = await api.listMessages(id); }
          catch (e) {
            s.showNotice(`导出中止：「${sess.title}」消息拉取失败（${
              errText(e)}），连上本地服务再试`);
            return;
          }
        }
        const applied = applyOverlays(msgs, id);
        total += applied.length;
        sections.push({ title: sess.title, depth, messages: applied });
      }
      const base = includeChildren && ordered.length > 1
        ? `${root.title}-含子对话` : root.title;
      const file = await exportDocumentToFiles(base, sections, format, root);
      setExportDlg(null);
      s.showNotice(`已创建文档 ${file}（${ordered.length} 个对话 · ${total} 条消息，右侧「文件」可预览）`);
    } catch (e) {
      s.showNotice(`导出失败：${errText(e)}`);
    } finally { setExportBusy(false); }
  };
  const lastReadRef = useRef('');
  // 自动朗读：回复完成（busy 落下）且开关开时读最新一条，只读一次
  useEffect(() => {
    if (s.busy || !s.prefs.readAloud || !s.prefs.autoReadReply) return;
    const msgs = session?.messages ?? [];
    const last = msgs[msgs.length - 1];
    if (!last || last.role !== 'assistant' || !last.text.trim()) return;
    const key = `${s.activeId}:${msgs.length}:${last.text.length}`;
    if (lastReadRef.current === key) return;
    lastReadRef.current = key;
    void speakText(last.text, {
      voiceURI: s.prefs.ttsVoice, rate: s.prefs.ttsRate,
      pitch: s.prefs.ttsPitch,
      onError: (m) => s.showNotice(m),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.busy, s.prefs.readAloud, s.prefs.autoReadReply, s.activeId,
    session?.messages.length]);
  // 大改重装弹窗：status 轮询/手动检查触发；「稍后」按版本记本会话
  const [installerDlg, setInstallerDlg] = useState<
    { installer: InstallerInfo; current?: string } | null>(null);
  const [installerDismissed, setInstallerDismissed] = useState<string | null>(
    () => readDismissedInstaller());
  // 小屏抽屉：左栏 ≤720px、右栏 ≤1080px，顶栏按钮开、遮罩/Esc 关
  const [drawer, setDrawer] = useState<'left' | 'right' | null>(null);
  // 开屏：粒子聚合+M慢旋，加载完且最短1.4s后扩散淡出；4.5s兜底不挡人
  const [splash, setSplash] = useState<'show'|'leaving'|'gone'>('show');
  const [kbLine, setKbLine] = useState('');
  useEffect(() => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const waited = Date.now() - t0;
      if ((waited > 1400 && !s.loading) || waited > 4500) {
        clearInterval(iv); setSplash('leaving');
        setTimeout(() => setSplash('gone'), 650);
      }
    }, 120);
    return () => clearInterval(iv);
  }, [s.loading]);
  // 0.4.54 Avery：吸附+柔光梦幻动效（大肥鱼/济职社区同款）。
  // 0.4.55 Avery：主界面卡片/行也要吸附到鼠标带光效，光更亮；
  // 全部元素向指针磁吸（幅度按尺寸缩放）、柔光跟随，离开
  // 归零弹簧回弹。rAF 节流、细指针才启用、reduced-motion 关。
  useEffect(() => {
    if (!matchMedia('(pointer:fine)').matches
      || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const SEL = '.icon-btn,.pill,.chip-btn,.btn-line,.tool-btn,'
      + '.left-panel .new-btn,.team-deco button,.rail-bar button,'
      + '.tabs button,.team-tabs button,.plug-tabs button,.ts-chip,'
      + '.tagchip,.cfg-btn,.deliver-open,.switch,.dsh-switch,.mp-seg-btn,.effort-slider,'
      + '.mp-opt,.sessrow,.plug-nav button,.set-nav button,.preset-card,'
      + '.role-card,.ask-opt,.mc-opt,.node .card,.plug-row,.plug-card,'
      + '.team-slot,.team-info-card,.deliver-card,.msg .body,.set-row,'
      + '.hub-row,.file-row,.task-item,.traj-row,.multi-agent,'
      + '.ctxmenu button,.plug-add-menu button,.model-pop button,'
      + '.btn,.btn-black,.mc-ok,.mc-cancel,.model-btn,.plug-add,'
      + '.plug-add-chev,.team-ready-btn,.team-god-winbtns button,'
      + '.team-god-layouts button,.team-god-sesslist button,'
      + '.team-drawer-tabs button,.domain-card,.provider-card,'
      + '.acct-card,.balance-card,.kb-card,.free-card,.mirror-card,'
      + '.stat,.detail-card,.hint-item,.mk-item,.log-item,.member,'
      + '.team-drawer-row,.tool-card,.plan-card,.multi-node,.v39-row,'
      + '.turn-item,.cat-chip,.dsh-row,.hub-tabs button,.mp-seg button,'
      + '.mp-modeseg button,.setnav button,.prov button,.lan button,'
      + '.crumb button,.deliver-viewer-bar button,.goalbar button,'
      + '.slash button,.ava-menu button,.team-ctx-menu button,'
      + '.team-assign-menu button,.rail-btn,.add-card,.invite-code,'
      + '.appr-btns button,#rightTabs button,#sideTabs button,.goalplan-head';
    let cur: HTMLElement | null = null;
    let raf = 0;
    let last: PointerEvent | null = null;
    // 0.4.68 Avery 实机：插件/团队页鼠标只能移动、单击右击
    // 无反应。根源之一：磁吸每帧写 --mag/--glow，而行/卡
    // transition:transform .42s 每帧被重启、永不落定，叠加
    // 逐行 backdrop-filter 在 WebView2 里整页重绘饱和，点击
    // 排队像死机。修：跟随期挂 .mag-live 关 transition 直接
    // 跟手（离开摘类弹簧回弹），值未变不写样式，大卡不位移。
    // 0.6.3 光晕卡顿：液态玻璃（backdrop 高斯）全保留，只砍
    // 逐帧重绘——①大元素（气泡/大卡）光晕静态居中不再跟随
    // 指针逐帧改 background-image 逼整面 backdrop 重糊，hover
    // 柔光与玻璃面都在；②同 target 不重跑近百选择器 closest；
    // ③rect 缓存 200ms 不逐帧量布局；④只写真变了的变量；
    // 0.7.17 大模块光晕改量化跟随（不再居中写死），reduced-motion 上面已整关；
    // ⑤滚动/失焦/切后台立即复位，不让光晕在滚动中追赶重绘。
    let lastKey = '';
    let lastTarget: EventTarget | null = null;
    let rect: DOMRect | null = null;
    let rectAt = 0;
    const reset = (el: HTMLElement | null) => {
      if (!el) return;
      el.classList.remove('mag-live');
      el.style.setProperty('--mag-x', '0px');
      el.style.setProperty('--mag-y', '0px');
      lastKey = '';
      rect = null;
    };
    const apply = () => {
      raf = 0;
      const e = last;
      if (!e) return;
      // 同一 target 节点内移动（绝大多数帧）直接复用 cur，
      // 不重跑近百个选择器的 closest 匹配
      const el = e.target === lastTarget && cur
        ? cur
        : (e.target as HTMLElement | null)?.closest?.(SEL) as
          HTMLElement | null;
      lastTarget = e.target;
      if (el !== cur) {
        reset(cur); cur = el;
        if (cur) cur.classList.add('mag-live');
      }
      if (!el) return;
      const now = performance.now();
      if (!rect || now - rectAt > 200) {
        rect = el.getBoundingClientRect();
        rectAt = now;
      }
      const r = rect;
      if (!r.width || !r.height) return;
      const dx = (e.clientX - r.left) / r.width - 0.5;
      const dy = (e.clientY - r.top) / r.height - 0.5;
      const small = r.width <= 220 && r.height <= 64;
      const big = r.width > 420 || r.height > 180;
      // 0.7.17 Avery：每模块光晕跟随鼠标，不再大元素写死
      // 中间。性能靠 rAF 节流+量化步进+只写变化变量：大模块
      // 4% 步进（光心真跟手、重绘次数封顶），小控件 5% 步进；
      // 磁吸位移仍只给小/中控件，大模块只光跟随不位移防布局抖。
      const step = big ? 25 : 20;
      const gx = Math.round((dx + 0.5) * step) * (100 / step);
      const gy = Math.round((dy + 0.5) * step) * (100 / step);
      const mx = big ? 0 : Math.round(dx * (small ? 9 : 7) * 2) / 2;
      const my = big ? 0 : Math.round(dy * (small ? 7 : 6) * 2) / 2;
      const key = `${gx}|${gy}|${mx}|${my}`;
      if (key === lastKey) return;
      const prev = lastKey ? lastKey.split('|').map(Number) : [];
      lastKey = key;
      if (prev[0] !== gx) el.style.setProperty('--glow-x', `${gx}%`);
      if (prev[1] !== gy) el.style.setProperty('--glow-y', `${gy}%`);
      if (prev[2] !== mx) el.style.setProperty('--mag-x', `${mx}px`);
      if (prev[3] !== my) el.style.setProperty('--mag-y', `${my}px`);
    };
    const move = (e: PointerEvent) => {
      last = e;
      if (!raf) raf = requestAnimationFrame(apply);
    };
    const out = (e: PointerEvent) => {
      if (cur && !cur.contains(e.relatedTarget as Node | null)) {
        reset(cur); cur = null; lastTarget = null;
      }
    };
    const drop = () => { reset(cur); cur = null; lastTarget = null; };
    addEventListener('pointermove', move, { passive: true });
    addEventListener('pointerout', out, { passive: true });
    addEventListener('pointercancel', drop, { passive: true });
    addEventListener('scroll', drop, { passive: true, capture: true });
    addEventListener('blur', drop);
    document.addEventListener('visibilitychange', drop);
    return () => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerout', out);
      removeEventListener('pointercancel', drop);
      removeEventListener('scroll', drop, { capture: true });
      removeEventListener('blur', drop);
      document.removeEventListener('visibilitychange', drop);
      if (raf) cancelAnimationFrame(raf);
      reset(cur);
    };
  }, []);
  // 0.4.62 Avery 参考图：导航栏手电筒光束选中效果。每个导航
  // 容器内挂一层 .nav-beam（顶部亮条+梯形光锥，CSS 画），
  // JS 只负责量选中项位置/尺寸写 transform，切换时 CSS
  // transition 让光束平滑滑到新选中项，与吸附弹簧同曲线。
  // 容器名单：左图标栏/右栏页签/团队页签/插件页签+分区/
  // 设置左导航/控制台页签/团队抽屉页签。MutationObserver
  // 跟随 class 变化与新挂载容器（设置/抽屉后开），resize
  // 与容器尺寸变化重定位；无选中项时光束淡出。光束层
  // pointer-events none 不挡点击，reduced-motion 由 CSS 关滑动。
  useEffect(() => {
    const NAV = '.rail-bar,#rightTabs,.team-tabs,.plug-tabs,.plug-nav,'
      + '#setNav,#sideTabs,.team-drawer-tabs,.team-add-tabs,.team-deco';
    const SEL = ':scope > button.active,:scope > button.sel,'
      + ':scope > button.on';
    let raf = 0;
    let ro: ResizeObserver | null = null;
    const place = (box: HTMLElement) => {
      let beam = box.querySelector<HTMLElement>(':scope > .nav-beam');
      const fresh = !beam;
      if (!beam) {
        beam = document.createElement('span');
        // 左侧 deco（图标栏）光束从右往左照（Avery 0.4.64），
        // 横排导航保持向下光锥；方向类挂在光束层上。
        beam.className = box.classList.contains('rail-bar')
          || box.classList.contains('team-add-tabs')
          || box.classList.contains('team-deco')
          || box.id === 'setNav'
          ? 'nav-beam beam-left' : 'nav-beam';
        beam.setAttribute('aria-hidden', 'true');
        box.appendChild(beam);
      }
      const sel = box.querySelector<HTMLElement>(SEL);
      if (!sel || !sel.offsetWidth) {
        if (beam.dataset.key !== 'hide') {
          beam.dataset.key = 'hide';
          beam.style.opacity = '0';
        }
        return;
      }
      // offsetLeft/Top 相对 offsetParent；容器需 position:relative
      // （CSS 已给），按钮磁吸 transform 不影响 offset 读数，
      // 光束不跟磁吸抖动，只跟选中项走。
      // 0.4.64 白闪根源：MutationObserver 对导航内任意 class
      // 变化都重跑 place 并无条件重写 width/height/transform/
      // opacity，transition 被反复重启、光束在原地闪烁重绘。
      // 改为几何未变绝不写样式；首次挂载关 transition 直接
      // 落位，不从左上角滑入闪过屏幕。
      // 竖排导航（图标栏/团队 deco/添加页签/设置左导航）光束
      // 从右往左照；几何与选中项严格对位：横排光束宽=项宽、
      // 顶边在项顶上方 12px（亮条落在项顶外）；竖排高=项高、
      // 右边伸出项右 12px（亮条落在项右外）。旧几何横排
      // y-7+亮条 top8 使亮条压进项内 1px、竖排 x-8/w+16 使
      // 亮条压进项内 5px，看着就是光束没对准选中项。
      const left = box.classList.contains('rail-bar')
        || box.classList.contains('team-add-tabs')
        || box.classList.contains('team-deco')
        || box.id === 'setNav';
      const w = sel.offsetWidth + (left ? 12 : 0);
      const h = sel.offsetHeight + (left ? 0 : 12);
      const x = sel.offsetLeft;
      const y = sel.offsetTop - (left ? 0 : 12);
      const key = `${x}|${y}|${w}|${h}`;
      if (beam.dataset.key === key) return;
      beam.dataset.key = key;
      if (fresh) beam.style.transition = 'none';
      beam.style.width = `${w}px`;
      beam.style.height = `${h}px`;
      beam.style.transform = `translate(${x}px,${y}px)`;
      beam.style.opacity = '1';
      if (fresh) {
        requestAnimationFrame(() => { beam.style.transition = ''; });
      }
    };
    const placeAll = () => {
      raf = 0;
      document.querySelectorAll<HTMLElement>(NAV).forEach((box) => {
        // 后开的设置/抽屉容器也要进 ResizeObserver（第6轮）：
        // 只观察首帧容器时，新容器尺寸变（抽屉动画/窄屏换行）
        // 光束不对位。observe 同一元素重复调用是规范 no-op。
        ro?.observe(box);
        place(box);
      });
    };
    const queue = () => { if (!raf) raf = requestAnimationFrame(placeAll); };
    const mo = new MutationObserver((ms) => {
      // 只关心导航容器内 class 变化与新节点挂载；光束层自身
      // style 写入不触发（未监听 style），防自激循环。
      // 0.4.68：旧写法对全 body 每个 childList 变更都跑
      // t.querySelector(NAV) 扫子树，团队/插件页轮询重渲染
      // 变更成百上千时主线程被观察者吃满、点击排队。改只
      // 看新增节点本身是否导航容器/含导航容器（新增子树小）。
      for (const m of ms) {
        const t = m.target as HTMLElement;
        if (m.type === 'attributes') {
          // hidden 变化（常驻面板/抽屉显隐）也要重定位：隐藏时
          // 量到 0 宽光束被藏，显形后若无按钮 class 变化就
          // 一直不回来（团队/插件页光束消失根因之一）
          if (m.attributeName === 'hidden'
            || (t.tagName === 'BUTTON' && t.closest?.(NAV))) {
            queue(); return;
          }
          continue;
        }
        for (const n of m.addedNodes) {
          if (n.nodeType !== 1) continue;
          const el = n as HTMLElement;
          if (el.matches?.(NAV) || el.querySelector?.(NAV)) { queue(); return; }
        }
      }
    });
    mo.observe(document.body, {
      subtree: true, childList: true,
      attributes: true, attributeFilter: ['class', 'hidden'],
    });
    // 0.4.68：去掉 ResizeObserver(document.body)——body 尺寸
    // 任何变化都全量 placeAll 量 8 个导航强制布局；窗口
    // resize + 挂载/class 变更已足够重定位。
    // 只观察导航容器本身尺寸（左栏折叠/抽屉开合/窄屏换行时
    // 容器变宽高但窗口没 resize），回调只 queue 一帧
    ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(queue) : null;
    document.querySelectorAll<HTMLElement>(NAV)
      .forEach((b) => ro?.observe(b));
    addEventListener('resize', queue);
    queue();
    // 字体/图标晚到会改按钮尺寸，首秒再补定位两次
    const t1 = setTimeout(queue, 350);
    const t2 = setTimeout(queue, 1200);
    return () => {
      mo.disconnect();
      ro?.disconnect();
      removeEventListener('resize', queue);
      if (raf) cancelAnimationFrame(raf);
      clearTimeout(t1); clearTimeout(t2);
      document.querySelectorAll('.nav-beam').forEach((b) => b.remove());
    };
  }, []);
  // 启动后后台同步知识库（实时更新，不挡开屏/聊天）
  useEffect(() => {
    if (s.conn !== 'online') return;
    const id = setTimeout(() => { void api.knowledgeSync().then((r) => {
      if (r.ok) setKbLine(`知识库已同步 v${r.version}，共 ${r.entries} 条`);
    }).catch(() => {}); }, 2500);
    return () => clearTimeout(id);
  }, [s.conn]);
  // 面板/控制台常驻挂载（打开过才挂；已在团队中则启动即挂，
  // 心跳/同步/自动快照上提到 App 层，不用先打开团队页）：关掉再打开不丢加入团队的
  // 地址邀请码、插件/MCP 草稿、节点编辑草稿；隐藏时不挡界面
  const [visitedPanels, setVisitedPanels] = useState<Set<string>>(new Set());
  const [consoleVisited, setConsoleVisited] = useState(false);
  const [shareDissolveArmed, setShareDissolveArmed] = useState(false);
  const [bulkDissolveArmed, setBulkDissolveArmed] = useState(false);
  // 渲染期登记，打开当帧就挂载不闪空白
  if (s.panel && !visitedPanels.has(s.panel)) {
    setVisitedPanels(new Set(visitedPanels).add(s.panel));
  }
  if (s.consoleOpen && !consoleVisited) setConsoleVisited(true);
  const prevPanelRef = useRef<string | null>(null);
  useEffect(() => {
    if (s.panel === 'multi' && prevPanelRef.current
      && prevPanelRef.current !== 'multi') {
      sessionStorage.setItem('memchain-multi-return', prevPanelRef.current);
    }
    if (s.panel) prevPanelRef.current = s.panel;
  }, [s.panel]);
  const closeMulti = () => {
    const back = sessionStorage.getItem('memchain-multi-return');
    sessionStorage.removeItem('memchain-multi-return');
    s.setPanel(back === 'team' || back === 'plugins' ? back : null);
  };
  // 0.3.95 多智能体弹窗开合动画：此前 hidden 硬切，打开无过渡、
  // 关闭瞬间消失（Avery：动画生硬）。phase 状态机 enter→open→
  // closing，关闭先播退场再卸载遮罩，内容常驻不丢配置草稿。
  const [multiPhase, setMultiPhase] =
    useState<'closed' | 'enter' | 'open' | 'closing'>('closed');
  useEffect(() => {
    if (s.panel === 'multi') {
      setMultiPhase('enter');
      const raf = requestAnimationFrame(() =>
        requestAnimationFrame(() => setMultiPhase('open')));
      return () => cancelAnimationFrame(raf);
    }
    setMultiPhase((ph) => (ph === 'closed' ? ph : 'closing'));
    const timer = setTimeout(() => setMultiPhase('closed'), 280);
    return () => clearTimeout(timer);
  }, [s.panel]);
  useEffect(() => {
    if (s.panel) return;
    // 关面板时焦点若还在面板内先失焦，隐藏输入框不吃后续 Esc
    const el = document.activeElement as HTMLElement | null;
    if (el?.closest('.panel-modal')) el.blur();
  }, [s.panel]);
  useEffect(() => {
    if (!drawer) return;
    // Esc 关抽屉由下方 useEscape 链统一管（排在菜单/面板之后）：
    // 这里再挂一个监听会一次 Esc 同时关菜单+抽屉（第6轮）
    const onResize = () => {
      if (drawer === 'left' && innerWidth > 720) setDrawer(null);
      if (drawer === 'right' && innerWidth > 1080) setDrawer(null);
    };
    addEventListener('resize', onResize);
    return () => {
      removeEventListener('resize', onResize);
    };
  }, [drawer]);

  useEffect(() => { void s.init(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Tauri 壳内才显示红黄绿圆点与边缘缩放（CSS 以 body.mc-tauri 为开关）
  useEffect(() => {
    if (isTauri()) document.body.classList.add('mc-tauri');
  }, []);
  // 任意空白处拖动窗口（顶栏即时拖动之外补全局空白区，
  // 按钮/输入/选字不误拖，见 lib/window.ts）
  useEffect(() => installBlankWindowDrag(s.showNotice), []); // eslint-disable-line react-hooks/exhaustive-deps
  // 软件感：禁网页右键菜单/拖图/F5 刷新；自有右键菜单保留，输入框内保留原生菜单
  useEffect(() => {
    const onCtx = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      const el = e.target as HTMLElement;
      if (el.closest('input,textarea,[contenteditable="true"]')) return;
      e.preventDefault();
    };
    const onDrag = (e: DragEvent) => {
      if ((e.target as HTMLElement).closest('img,a')) e.preventDefault();
    };
    const onKey = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if (k === 'f5' || k === 'f12') { e.preventDefault(); return; }
      // Ctrl+K 是顶栏智能搜索（TopSearch 自己监听）；智能体工具箱
      // 已按 Avery 要求去掉（0.3.64），备用模型改到设置 → 模型勾选
      if ((e.ctrlKey || e.metaKey) && ['r', 'p', 's', 'u'].includes(k)) {
        e.preventDefault();
        // Ctrl+S 被拦下要说话：在输入框里按是想存草稿，
        // 明说草稿切对话自动保留，不用手动保存
        if (k === 's' && (e.target as HTMLElement)?.id === 'input') {
          s.showNotice('草稿不用手动保存：切对话、刷新、重启软件后输入框内容都还在');
        }
      }
    };
    document.addEventListener('contextmenu', onCtx);
    document.addEventListener('dragstart', onDrag);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('contextmenu', onCtx);
      document.removeEventListener('dragstart', onDrag);
      document.removeEventListener('keydown', onKey, true);
    };
  }, []);

  const budget = s.slc?.budgetTokens ?? 1_000_000;
  const ctx = {
    l1: slcUsed(s.slc, 'L1') / budget,
    l2: slcUsed(s.slc, 'L2') / budget,
    l3: slcUsed(s.slc, 'L3') / budget,
    label: `${fmtTok(slcUsed(s.slc))} / ${fmtTok(budget)}`,
  };
  const menuSession = ctxMenu
    ? s.sessions.find((x) => x.id === ctxMenu.id) : null;

  const openTextDlg = (d: TextDlg) => { setTextDlg(d); setDlgText(d.initial); };
  const shareSelected = async (ids: string[]) => {
    const r = await s.organizeShare(ids);
    if (r) {
      setSelectedIds([]);
      setSharePanel({
        groupId: r.group.id, extracted: r.extracted,
        deduped: r.deduped, sharedNodes: r.sharedNodes,
      });
    }
  };
  // 右键菜单父子孙共享状态：整棵树组（本对话为根/在别人树里）、
  // 子孙数、子孙关键记忆汇总开关（默认开）
  const menuTreeIds = menuSession ? subtreeIds(s.sessions, menuSession.id) : [];
  const menuShareGroup = menuSession
    ? shareGroupOf(s.shareGroups, s.sessions, menuSession.id) : undefined;
  const menuTreeGroup = menuShareGroup?.kind === 'tree'
    ? menuShareGroup : undefined;
  const menuSummaryOn = menuSession
    ? !s.descendantSummaryOff.includes(menuSession.id) : true;
  const toggleTreeShareFromMenu = async (rootId: string) => {
    const r = await s.toggleTreeShare(rootId);
    if (r?.action === 'shared') {
      setSharePanel({
        groupId: r.group.id, extracted: r.extracted,
        deduped: r.deduped, sharedNodes: r.sharedNodes,
      });
    }
  };
  // 三栏拖宽：左列 = 图标栏 64 + 对话面板宽（memchain-lw 存面板宽，
  // 0.3.66 双层栏）；面板开关由 Sidebar 接管，这里只做首帧防闪
  useEffect(() => {
    const pw = Math.max(200, Math.min(440,
      parseInt(localStorage.getItem('memchain-lw') ?? '') || 272));
    // 左侧默认折叠：首帧就只有 64px 图标栏，单击对话气泡才展开
    void pw;
    document.documentElement.style.setProperty('--lw', '64px');
    const rw = Math.max(200, Math.min(520, parseInt(localStorage.getItem('memchain-rw') ?? '') || 330));
    document.documentElement.style.setProperty('--rw', `${rw}px`);
  }, []);
  const startColResize = (side: 'l' | 'r') => (e: React.MouseEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    const cur = parseInt(getComputedStyle(document.documentElement)
      .getPropertyValue(side === 'l' ? '--lw' : '--rw')) || (side === 'l' ? 336 : 330);
    const move = (ev: MouseEvent) => {
      const d = ev.clientX - x0;
      // 左列含 64px 图标栏，面板宽钳 200–440
      const w = side === 'l'
        ? Math.max(264, Math.min(504, cur + d))
        : Math.max(200, Math.min(520, cur - d));
      document.documentElement.style.setProperty(
        side === 'l' ? '--lw' : '--rw', `${w}px`);
    };
    const up = () => {
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', up);
      const v = parseInt(document.documentElement.style.getPropertyValue(
        side === 'l' ? '--lw' : '--rw'));
      if (v) {
        localStorage.setItem(side === 'l' ? 'memchain-lw' : 'memchain-rw',
          `${side === 'l' ? v - 64 : v}px`);
      }
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  };
  // 热更新落地后界面进新版（第9轮）：生成中/正在输入/弹窗开着
  // 推迟不打断；reload 前不预写 ui-version（没生效不冒充已更新），
  // 只记尝试次数，2 次仍旧版明示假更新不无限刷新。
  const uiSigNow = () => uiSignature([
    ...[...document.querySelectorAll('script[src]')]
      .map((el) => (el as HTMLScriptElement).src),
    ...[...document.querySelectorAll('link[rel="stylesheet"][href]')]
      .map((el) => (el as HTMLLinkElement).href),
  ]);
  const maybeHotReload = (landed: string | null | undefined): boolean => {
    if (!landed) return false;
    const seen = sessionStorage.getItem('memchain-ui-version');
    if (!seen) { sessionStorage.setItem('memchain-ui-version', landed); return false; }
    // reload 后裁决：资产签名变了才算真进新版并记 seen；
    // 签名没变是旧界面没换掉，按尝试次数重试/明示假更新
    const pending = decodeReloadPending(
      sessionStorage.getItem('memchain-ui-reload-pending'));
    const outcome = reloadOutcome(pending, landed, uiSigNow());
    if (outcome === 'landed') {
      sessionStorage.setItem('memchain-ui-version', landed);
      sessionStorage.removeItem('memchain-ui-reload-pending');
      sessionStorage.removeItem('memchain-ui-reload-attempt');
      sessionStorage.removeItem('memchain-ui-reload-giveup');
      return false;
    }
    if (seen === landed && outcome !== 'stale') return false;
    const att = parseReloadAttempts(
      sessionStorage.getItem('memchain-ui-reload-attempt'));
    const attempts = att.version === landed ? att.count : 0;
    const decision = reloadDecision(
      outcome === 'stale' ? seen : seen, landed, attempts);
    if (decision === 'giveup') {
      if (sessionStorage.getItem('memchain-ui-reload-giveup') !== landed) {
        sessionStorage.setItem('memchain-ui-reload-giveup', landed);
        useAppStore.getState().showNotice(fakeUpdateNotice(seen, landed));
      }
      return true;
    }
    if (decision !== 'reload') return false;
    const el = document.activeElement as HTMLElement | null;
    if (shouldDeferReload({
      busyCount: useAppStore.getState().busyIds.length,
      activeTag: el?.tagName ?? '',
      activeEditable: !!el?.isContentEditable,
      dialogOpen: !!document.querySelector('.mc-dlg'),
    })) return true; // 推迟：下一轮轮询再判，不打断输入/生成/弹窗
    sessionStorage.setItem('memchain-ui-reload-attempt',
      formatReloadAttempts(landed, attempts + 1));
    sessionStorage.setItem('memchain-ui-reload-pending',
      encodeReloadPending({ version: landed, sig: uiSigNow() }));
    snapshotActiveSession(useAppStore.getState().activeId);
    window.location.reload();
    return true;
  };
  useEffect(() => {
    maybeHotReload(s.health?.version);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.health?.version, s.busyIds]);
  // 更新事件轮询：启动即查、之后每分钟——小更新事件 toast 一次；
  // 大改 needsReinstall 时弹更新窗口（稍后本会话不再弹同版本）
  useEffect(() => {
    if (s.conn !== 'online') return;
    let seen = '';
    const tick = () => {
      api.updateStatus().then((ev) => {
        if (!ev) return;
        // 热更新已落地（kv current 已是新版）但界面还是旧版：
        // sidecar 重启重连没触发 health 变化时靠这里兜底 reload，
        // 否则更新装上了界面永远旧版（Avery 0.4.28 没效果）。
        if (maybeHotReload(ev.current)) return;
        const inst = parseInstallerStatus(ev);
        if (shouldShowInstaller(inst, installerDismissed) && inst.installer) {
          setInstallerDlg({
            installer: inst.installer,
            current: inst.shellVersion || inst.current,
          });
          return;
        }
        if (!ev.version && !ev.hint) return;
        const key = `${ev.version ?? ''}|${ev.hint ?? ''}`;
        if (key && key !== seen) {
          seen = key;
          s.showNotice(ev.hint
            || `发现新版本 ${ev.version ?? ''}，到设置 → 关于检查更新`);
        }
      }).catch(() => { /* 轮询失败静默，下轮再试 */ });
    };
    tick();
    const iv = setInterval(tick, 15_000);
    return () => clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.conn, installerDismissed]);
  // 自动化任务触发提醒：每 30 秒轮询 core fires（轮询本身也
  // 触发 tick），新触发弹通知；已看位置存 localStorage，界面
  // 关着期间触发的（6 小时内）回来补弹一次，不重复弹。
  useEffect(() => {
    if (s.conn !== 'online') return;
    const KEY = 'memchain-task-fires-seen';
    let since = 0;
    try { since = Number(localStorage.getItem(KEY)) || 0; } catch { /* 存不了就只看本会话 */ }
    since = Math.max(since, Date.now() - 6 * 3_600_000);
    const tick = () => {
      api.listTaskFires(since).then((fires) => {
        if (!fires.length) return;
        since = Math.max(since, ...fires.map((f) => f.firedAt));
        try { localStorage.setItem(KEY, String(since)); } catch { /* 同上 */ }
        s.showNotice(fires.length === 1
          ? `自动化任务到点：${fires[0].title}`
          : `自动化任务到点 ${fires.length} 条：${fires.map((f) => f.title).join('、')}`);
      }).catch(() => { /* 轮询失败静默，下轮再试 */ });
    };
    tick();
    const iv = setInterval(tick, 30_000);
    return () => clearInterval(iv);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.conn]);
  // 设置→关于手动检查发现大改：强制弹窗（不看「稍后」记录）
  useEffect(() => {
    const onInstaller = (e: Event) => {
      const detail = (e as CustomEvent<{
        installer: InstallerInfo; current?: string;
      }>).detail;
      if (detail?.installer) setInstallerDlg(detail);
    };
    window.addEventListener('memchain:installer-update', onInstaller);
    return () => window.removeEventListener('memchain:installer-update', onInstaller);
  }, []);
  // 快捷键：Ctrl+G 共享 / Esc 取消多选 / 右键菜单标注的 Ctrl+Alt+G 重命名
  // （归档入口已随左栏归档按钮一并去掉，不留无处找回的死路）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat) return; // 按住不放不连发共享
      const tag = (document.activeElement as HTMLElement)?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA';
      if (e.key === 'Escape' && selectedIds.length) {
        setSelectedIds([]); setBulkMenu(null); return;
      }
      // 输入框里 Ctrl/Cmd 组合键照常生效（Ctrl+N/1/2/3/G），
      // 只有无修饰键的按键才让给打字——否则比赛手在输入框里按快捷键全是死键
      if (typing && !e.ctrlKey && !e.metaKey) return;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && k === 'g') {
        e.preventDefault();
        if (selectedIds.length < 2) {
          s.showNotice('先多选对话再共享：Ctrl 单击选多个，或 Shift 单击选一段，然后按 Ctrl+G');
        } else void shareSelected(selectedIds);
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && k === 'n') {
        e.preventDefault(); s.setPanel(null); void s.newSession();
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && k === '1') {
        e.preventDefault(); s.setPanel('team');
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && k === '2') {
        e.preventDefault(); s.setPanel('plugins');
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && k === '3') {
        e.preventDefault(); s.setPanel('multi');
      } else if ((e.ctrlKey || e.metaKey) && e.altKey && k === 'g' && session) {
        e.preventDefault();
        openTextDlg({ kind: 'rename', sessionId: session.id, initial: session.title });
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedIds, session?.id, session?.title]);
  useEscape(() => {
    if (installerDlg) return; // 更新弹窗自己的 Esc（稍后）处理
    if (confirmFull) { setConfirmFull(false); return; }
    if (bulkDelete) { setBulkDelete(false); return; }
    if (deleteId) { setDeleteId(null); return; }
    if (textDlg) { setTextDlg(null); return; }
    if (scopeDlg) { setScopeDlg(null); return; }
    if (exportDlg && !exportBusy) { setExportDlg(null); return; }
    if (sharePanel) { setSharePanel(null); return; }
    if (tableId) { setTableId(null); return; }
    if (ctxMenu) { closeCtxMenu(); return; }
    if (bulkMenu) { closeBulkMenu(); return; }
    // 正在面板/设置/控制台的输入框里打字：Esc 不关整层丢草稿
    // （设置与控制台有各自的 Esc 失焦处理，这里只拦面板层）
    const ae = document.activeElement as HTMLElement | null;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA'
      || ae.tagName === 'SELECT' || ae.isContentEditable)) {
      // 面板里打字时 Esc 先失焦（同设置/控制台口径），
      // 不关整层丢草稿，也不是按了没反应；再按一次关面板
      if (s.panel) ae.blur();
      return;
    }
    if (s.panel) { s.setPanel(null); return; }
    if (s.settingsOpen) {
      // 有未保存草稿时不直接关：转 SettingsModal 弹确认，绕不过
      if (hasDirtyDrafts()) {
        window.dispatchEvent(new Event('memchain:request-settings-close'));
      } else s.setSettingsOpen(false);
      return;
    }
    if (s.consoleOpen) { s.setConsoleOpen(false); return; }
    if (drawer) { setDrawer(null); return; }
    if (selectedIds.length) { setSelectedIds([]); }
  });
  const submitTextDlg = () => {
    if (!textDlg) return;
    if ((textDlg.kind === 'feedback' || textDlg.kind === 'rename')
      && !dlgText.trim()) {
      s.showNotice(textDlg.kind === 'feedback'
        ? '先写一句反馈再保存，或点取消'
        : '对话标题不能为空，填一个标题或点取消');
      return;
    }
    if (textDlg.kind === 'feedback') {
      s.addFeedback(dlgText.trim());
    } else if (textDlg.kind === 'goal') void s.setGoal(dlgText.trim());
    else if (textDlg.kind === 'rename') void s.renameSession(textDlg.sessionId, dlgText);
    else if (textDlg.kind === 'workpath') void s.setWorkPath(textDlg.sessionId, dlgText.trim());
    setTextDlg(null);
  };

  const settingsChildren: Partial<Record<SettingsSection, React.ReactNode>> = {
    general: (
      <>
        <h3>通用</h3>
        <div className="set-row">
          <div className="info"><b>昼夜主题</b><p>当前{s.theme === 'dark' ? '夜间' : '日间'}，选择会保存在本机</p></div>
          <button className="btn btn-line" onClick={s.toggleTheme}>
            切到{s.theme === 'dark' ? '日间' : '夜间'}
          </button>
        </div>
        <div className="set-group">使用领域</div>
        <div className="set-row">
          <div className="info"><b>我的领域（可多选）</b>
            <p>{s.domains.length
              ? `当前：${s.domains.map(domainName).join('、')}。对话时会从对应行业知识库检索相关条目注入，让回答更懂行`
              : '还没选领域：选好后，对话会带上对应行业知识库'}</p></div>
        </div>
        <DomainGrid value={s.domains} onChange={s.setDomains} />
        <div className="set-group">角色</div>
        <div className="set-row"><div className="info"><b>当前角色</b>
          <p>{roleById(s.role) ? `${roleById(s.role)!.name}：${roleById(s.role)!.desc}` : '未选角色，选一个会带上对应专用知识库'}</p></div></div>
        <RoleGrid value={s.role} onChange={(id) => s.setRole(id)} />
        <div className="set-row">
          <div className="info"><b>知识库实时更新</b>
            <p>{kbLine || '启动后自动同步，也可手动拉最新知识包（条目合并进本机检索，不用重装）'}</p></div>
          <button className="btn btn-line" onClick={() => {
            setKbLine('正在同步知识库…');
            void api.knowledgeSync().then((r) => setKbLine(r.ok
              ? `知识库已同步 v${r.version}，共 ${r.entries} 条（新增 ${r.added ?? 0}）`
              : (r.hint ?? '同步失败，稍后重试'))).catch(() => setKbLine('同步失败，稍后重试'));
          }}>立即同步</button>
        </div>
        <div className="set-row">
          <div className="info"><b>完成 / 停止 / 提问提示音</b>
            <p>回复完成、被停止、忆链提问等你回答时各响一种可区分的提示音；窗口不在前台时完成还会弹系统通知。默认开启，可关</p></div>
          <button className="btn btn-line" onClick={() => s.setPref('notifyDone', !s.prefs.notifyDone)}>
            {s.prefs.notifyDone ? '已开启' : '已关闭'}
          </button>
        </div>
        <VoiceSettings />
        <div className="set-row">
          <div className="info"><b>提示词优化</b><p>输入完单击输入框下方的「优化」按钮，在框内提炼成明确需求，可改可还原（有模型走大模型，无模型本地规则并标注）；手动触发，不会自动优化</p></div>
        </div>
        <div className="set-group">常规</div>
        <div className="set-row">
          <div className="info"><b>发送快捷键</b><p>输入框内立即生效</p></div>
          <McSelect className="model-sel" aria-label="发送快捷键" value={s.prefs.sendKey}
            onChange={(v) => s.setPref('sendKey', v as 'enter' | 'ctrl-enter')}
            options={[
              { value: 'enter', label: 'Enter 发送' },
              { value: 'ctrl-enter', label: 'Ctrl+Enter 发送' },
            ]}
          />
        </div>
        <div className="set-group">快捷键</div>
        <p className="mp-intro" style={{ lineHeight: 1.9 }}>
          Ctrl+K 智能搜索 · Ctrl+N 新对话 · Ctrl+1 团队房间 ·
          Ctrl+2 插件 · Ctrl+3 多智能体 · Ctrl+G 多对话记忆共享 ·
          Alt 单击对话进链式控制台 · 控制台内 Ctrl+滚轮缩放
        </p>
        <div className="set-row">
          <div className="info"><b>本地服务</b>
            <p>{s.conn === 'online'
              ? `已连接 · 版本 ${s.health?.version ?? ''} · 记忆引擎 ${s.health?.core ? 'Rust 核心' : 'JS（Rust 核心未就绪）'}${engineMismatch(s.health) ? ` · ${engineMismatch(s.health)}` : ''}`
              : s.conn === 'checking' ? '正在连接…'
              : '未连接：确认忆链本地服务已启动，或点右侧重新检测（不刷新页面，草稿不丢）'}</p></div><button className="btn-line" disabled={s.conn === 'checking'} onClick={() => void s.reconnect()}>{s.conn === 'checking' ? '检测中…' : '重新检测'}</button>
        </div>
      </>
    ),
    models: <ProviderSettings />,
    account: <AccountSettings />,
    permissions: (
      <>
        <h3>权限</h3>
        {(Object.keys(PERMISSION_LABELS) as PermissionMode[]).map((mode) => (
          <div className="set-row" key={mode}>
            <div className="info">
              <b>{PERMISSION_LABELS[mode]}</b>
              <p>{PERMISSION_DESC[mode]}</p>
            </div>
            <button
              className={`btn ${s.permission === mode ? 'btn-black' : 'btn-line'}`}
              onClick={() => {
                if (mode === 'full' && s.permission !== 'full') setConfirmFull(true);
                else s.setPermission(mode);
              }}
            >{s.permission === mode ? '当前' : '切换'}</button>
          </div>
        ))}
        <div className="set-group">沙箱与审批</div>
        <div className="set-row">
          <div className="info"><b>沙箱模式</b><p>决定能碰哪里，与上方三档一一对应</p></div>
          <McSelect className="model-sel" aria-label="沙箱模式"
            value={s.permission === 'view' ? 'read-only'
              : s.permission === 'full' ? 'danger-full-access' : 'workspace-write'}
            onChange={(v) => {
              if (v === 'danger-full-access' && s.permission !== 'full') setConfirmFull(true);
              else s.setPermission(v === 'read-only' ? 'view' : 'workspace');
            }}
            options={[
              { value: 'read-only', label: '只读' },
              { value: 'workspace-write', label: '工作区可写' },
              { value: 'danger-full-access', label: '完全访问' },
            ]}
          />
        </div>
        <div className="set-row">
          <div className="info"><b>审批策略</b><p>危险动作前询问，或从不询问（偏好存本机）</p></div>
          <McSelect className="model-sel" aria-label="审批策略" value={s.prefs.approval}
            onChange={(v) => s.setPref('approval', v as 'ask' | 'never')}
            options={[
              { value: 'ask', label: '询问' },
              { value: 'never', label: '从不询问' },
            ]}
          />
        </div>
        <p style={{ color: 'var(--muted)', fontSize: 12, lineHeight: 1.7 }}>
          当前组合：{s.permission === 'view' ? '只读预设'
            : s.prefs.approval === 'never' || s.permission === 'full'
              ? '完全访问预设' : '工作区预设（默认）'}。
          权限档保存在本地服务里，由它执行文件与命令的边界，不是界面摆设。
        </p>
      </>
    ),
    plugins: (
      <>
        <h3>连接器</h3>
        <PluginsPanel />
        <div className="set-group">记忆引擎（内置）</div>
        <div className="set-row">
          <div className="info"><b>自动沉淀记忆点</b><p>对话后自动提炼关键点并打 TAG；关闭后不再自动提炼（手动压缩仍可用）</p></div>
          <button role="switch" aria-checked={s.prefs.memoryWrite}
            className={`switch${s.prefs.memoryWrite ? ' on' : ''}`}
            aria-label="自动沉淀开关"
            onClick={() => s.setPref('memoryWrite', !s.prefs.memoryWrite)} />
        </div>
              </>
    ),
    about: (
      <>
        <h3>关于</h3>
        <div className="set-row"><div className="info"><b>忆链 MemChain</b>
          <p>由 BEST 制作 · 换模型，不换记忆 · TAG + RAG + SLC 分层记忆</p></div></div>
        <div className="set-row"><div className="info"><b>BEST 内核</b>
          <p>{s.health?.coreVersion
            ? `BEST 内核 ${s.health.coreVersion}（coreVersion=${s.health.coreVersion}）`
            : 'BEST 内核版本未知（旧 core 未自报 coreVersion）'}</p></div></div>
        <div className="set-row"><div className="info"><b>版本</b>
          <p>{s.health?.version ?? '本地服务未连接，读不到版本'}
            {s.health?.channel ? ` · ${s.health.channel === 'debug' ? '调试' : '正式'}通道` : ''}
            {s.health?.shellVersion ? ` · 引擎/安装包 ${s.health.shellVersion}` : ''}
            {engineMismatch(s.health) ? <><br />{engineMismatch(s.health)}</> : null}</p></div></div>
        <div className="set-row"><div className="info"><b>记忆引擎</b>
          <p>{s.conn !== 'online' ? '未连接'
            : s.health?.core ? 'Rust 核心可用' : 'JS 引擎（Rust 核心未就绪时自动降级）'}</p></div></div>
        <div className="set-row"><div className="info"><b>诊断日志</b>
          <p>一键导出单文件 JSON（已脱敏密钥）：解题轨迹、黑板事实/意图、
            工具耗时、模型路数与 token、剪枝/判无解、协同申请授权、错误。
            测试完把这个文件发回来就能定位优化。</p></div>
          <button type="button" className="btn-line"
            onClick={() => void s.exportDiagLog()}>导出诊断日志</button></div>
        <UpdateRows />
      </>
    ),
  };

  return (
    <>
      <TrafficLights onNotice={s.showNotice} />
      {RESIZE_DIRS.map((d) => (
        <div
          key={d} className={`mc-rsz ${d}`}
          onMouseDown={(e) => { e.preventDefault(); startResize(RESIZE_NAME[d]); }}
        />
      ))}
      <header
        title={isTauri() ? '拖动移动窗口，双击最大化/还原' : undefined}
        onMouseDown={(e) => {
          // 顶栏拖动窗口 + 双击最大化/还原（与系统标题栏同手感），
          // 统一在这里走 Tauri start_dragging，不再用
          // data-tauri-drag-region：那个属性只认元素本身，logo 里的
          // span、spacer 等子元素没挂属性就漏拖（「顶栏拖不动」根因），
          // 且与 JS 调用叠加会双触发。壳侧 capability 已放行
          // allow-start-dragging；internal_toggle_maximize 已 deny，
          // 双击只走下面 detail===2 这一处，不会双重 toggle 抵消。
          // 必须在第二次 mousedown 处理双击，不能等 dblclick：
          // 第一次按下已启动原生拖拽，WebView2 里 dblclick 常被吞。
          // 按钮/输入/链接/菜单/窗口圆点不触发（小屏抽屉开关按钮
          // 照常点）；右键与带修饰键的点击不拖；浏览器预览无窗口
          // 不打扰。invoke 取法与 lib/window.ts 同口径。
          if (e.button !== 0 || e.altKey || e.ctrlKey || e.metaKey || !isTauri()) return;
          const el = e.target as HTMLElement;
          // .top-search 整块不拖窗：搜索框展开后点框边/图标/下拉
          // 曾被当成拖窗（与搜索冲突、窗口乱跑），搜索区只管搜索
          if (el.closest('button,input,textarea,select,a,[contenteditable="true"],[role="menu"],[role="button"],#mcTraffic,.top-search')) return;
          if (e.detail === 2) {
            e.preventDefault();
            e.stopPropagation();
            void winAct('toggle_maximize', s.showNotice);
            return;
          }
          if (e.detail !== 1) return;
          e.preventDefault();
          const w = window as unknown as Record<string, any>;
          const inv = w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke;
          inv?.('plugin:window|start_dragging', { label: 'main' })
            .catch((err: unknown) => {
              console.error('[memchain] 顶栏拖动窗口失败：', err);
              s.showNotice('拖动窗口失败：窗口控制没响应，可先用系统窗口按钮操作；若一直如此，重启忆链后再试。');
            });
        }}
      >
        <button
          className="icon-btn" id="menuBtn" aria-label="打开对话列表"
          aria-expanded={drawer === 'left'}
          onClick={() => setDrawer(drawer === 'left' ? null : 'left')}
        >{IconMenu}</button>
        <div className="logo" aria-label="忆链 MemChain">
          <img className="logo-mark" src={memchainIcon} alt="" draggable={false} />
          <div className="logo-copy">
            <div className="name">Mem<span className="gray">Chain</span></div>
            <div className="sub">忆链 · 换模型，不换记忆</div>
          </div>
        </div>
        <div className="spacer" />
        <button
          className="icon-btn" id="memBtn" aria-label="打开记忆栏"
          aria-expanded={drawer === 'right'}
          onClick={() => setDrawer(drawer === 'right' ? null : 'right')}
        >{IconLayout}</button>
        <button
          className="icon-btn" aria-label="链式记忆控制台"
          onClick={() => {
            setDrawer(null);
            if (s.activeId) void s.selectSession(s.activeId);
            s.setConsoleOpen(true);
          }}
        >{IconChain}</button>
        <TopSearch
          sessions={s.sessions} activeId={s.activeId}
          online={s.conn === 'online'}
          onOpen={(sid, nodeId) => {
            s.setPanel(null);
            void s.selectSession(sid).then(() => {
              if (nodeId) s.selectNode(nodeId);
            });
          }}
        />
        <button
          className={`icon-btn read-toggle${s.prefs.readAloud ? ' on' : ''}`}
          aria-label={s.prefs.readAloud ? '关闭朗读' : '打开朗读'}
          aria-pressed={s.prefs.readAloud}
          title={s.prefs.readAloud ? '朗读已开（点此禁止朗读）' : '朗读已关（点此打开）'}
          onClick={() => {
            if (s.prefs.readAloud) stopSpeaking();
            s.setPref('readAloud', !s.prefs.readAloud);
            s.showNotice(s.prefs.readAloud ? '朗读已关闭' : '朗读已打开');
          }}
        >{s.prefs.readAloud ? (
            <svg viewBox="0 0 24 24" width="19" height="19" fill="none"
              stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
              strokeLinejoin="round" aria-hidden="true">
              <path d="M11 5 6 9H3v6h3l5 4z" />
              <path d="M15.5 8.5a5 5 0 0 1 0 7" />
              <path d="M18.5 5.5a9 9 0 0 1 0 13" />
            </svg>
          ) : (
            <svg viewBox="0 0 24 24" width="19" height="19" fill="none"
              stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
              strokeLinejoin="round" aria-hidden="true">
              <path d="M11 5 6 9H3v6h3l5 4z" />
              <path d="m16 9 6 6M22 9l-6 6" />
            </svg>
          )}</button>
        <button className="icon-btn" aria-label="昼夜" onClick={s.toggleTheme}>{IconTheme}</button>
      </header>
      <main style={{ position: 'relative' }} data-drawer={drawer ?? undefined}>
        {drawer && (
          <div
            className="drawer-mask" aria-hidden="true"
            onClick={() => setDrawer(null)}
          />
        )}
        <div className="resize-h resize-h-l" style={{ left: 'calc(var(--lw, 336px) + 8px)' }}
          onMouseDown={startColResize('l')} title="拖动调整左栏宽度" />
        {s.panel !== 'plugins' && s.panel !== 'team' && (<div className="resize-h resize-h-r" style={{ right: 'calc(var(--rw, 330px) + 8px)' }}
          onMouseDown={startColResize('r')} title="拖动调整右栏宽度" />)}
        <Sidebar
          sessions={s.sessions}
          activeId={s.activeId}
          loading={s.loading || s.conn === 'checking'}
          offline={s.conn === 'offline'}
          teamActive={!!s.team}
          activePanel={s.panel}
          settingsOpen={s.settingsOpen}
          onShowChat={() => { s.setPanel(null); s.setSettingsOpen(false); }}
          greySessionIds={s.teamDissolved ? s.teamTaskSessionIds : []}
          drawerOpen={drawer === 'left'}
          generatingId={s.generatingId}
          generatingIds={s.generatingIds}
          runMarks={s.runMarks}
          onNew={() => { setDrawer(null); s.setPanel(null); void s.newSession(); }}
          onSelect={(id) => { setDrawer(null); s.setPanel(null); void s.selectSession(id); }}
          onOpenPanel={(panel) => { setDrawer(null); s.setPanel(panel); }}
          onOpenSettings={() => { setDrawer(null); s.setSettingsOpen(true); }}
          selectedIds={selectedIds}
          onSelectionChange={setSelectedIds}
          shareBadgeOf={(id) => {
            const g = shareGroupOf(s.shareGroups, s.sessions, id);
            if (!g) return undefined;
            return g.kind === 'tree'
              ? { label: '树共享',
                  title: `整棵树共享：${g.name}（整棵子树全量互见，新建子对话自动加入）` }
              : { label: '共享', title: `记忆共享：${g.name}` };
          }}
          accountEmail={s.accountEmail}
          onAvatarAction={(action) => {
            setDrawer(null);
            if (action === 'login') {
              s.setSettingsSection('account'); s.setSettingsOpen(true);
            } else if (action === 'settings') s.setSettingsOpen(true);
            else if (action === 'feedback') {
              openTextDlg({ kind: 'feedback', initial: '' });
            } else {
              s.setAccount(null);
              s.showNotice('已退出登录，对话与记忆仍在本机');
            }
          }}
          onContextMenu={(id, e) => {
            e.preventDefault();
            menuTriggerRef.current = e.currentTarget as HTMLElement;
            if (selectedIds.length >= 2 && selectedIds.includes(id)) {
              setBulkMenu({
                x: Math.max(8, Math.min(e.clientX, innerWidth - 284)),
                y: Math.max(8, Math.min(e.clientY, innerHeight - 320)),
              });
              return;
            }
            setCtxMenu({
              id,
              x: Math.max(8, Math.min(e.clientX, innerWidth - 284)),
              y: Math.max(8, Math.min(e.clientY, innerHeight - 600)),
            });
          }}
          onAltSelect={(id) => {
            setDrawer(null);
            void s.selectSession(id);
            s.setConsoleOpen(true);
          }}
        />
        {/* 团队页常驻挂载（hidden 不卸载）：心跳/长轮询/局域网
            发现/好友直邀收件不依赖开着团队页，好友上线与邀请
            在对话页也能收到；解散/离线变灰快照持续发布左栏 */}
        <div className="team-page-wrap" hidden={s.panel !== 'team'}>
          <TeamPanel page />
        </div>
        {visitedPanels.has('plugins') && (
          <div className="plug-keep" hidden={s.panel !== 'plugins'}>
            <PluginsPanel page />
          </div>
        )}
        {s.panel !== 'plugins' && (<>
          {s.panel !== 'team' && (<>
        <section id="center">
          <ChatView
            key={session?.id ?? 'none'}
            messages={displayMessages}
            sessionId={session?.id ?? null}
            sessionTitle={session?.title ?? '当前对话'}
            consoleOpen={s.consoleOpen}
            favoriteKeys={new Set(favorites.map((f) => f.key))}
            onToggleFavorite={toggleFavoriteAt}
            onFavoriteMany={favoriteMany}
            onEditAssistant={editAssistantAt}
            jumpRequest={jumpRequest}
            typing={!!session && s.generatingIds.includes(session.id)}
            busy={!!session && s.busyIds.includes(session.id)}
            ctx={ctx}
            onAsk={(a) => s.sendMessage(a)}
            onQuote={(item) => addQuotes([item])}
            onQuoteMany={(items) => addQuotes(items)}
            onExplain={(item) => {
              // 解释用真实 role（选用户的话就标我说的，不写死忆链）
              addQuotes([item]);
              setInsertRequest({ text: '解释一下这段：', nonce: Date.now() });
            }}
            onSaveMemory={(text) => {
              void s.createNode({
                title: text.replace(/\s+/g, ' ').slice(0, 40),
                body: text, kind: '事实',
              }).then((ok) => {
                if (ok) s.showNotice('已存为记忆点（右栏记忆可见）');
              });
            }}
            onNotice={s.showNotice}
            onExportDocument={(name, sections, format) =>
              exportDocumentToFiles(name, sections, format)}
            tts={{
              enabled: s.prefs.readAloud, voice: s.prefs.ttsVoice,
              rate: s.prefs.ttsRate, pitch: s.prefs.ttsPitch,
            }}
            onMessageAction={(i, action) => {
              const msgs = displayMessages;
              if (action === 'edit') {
                setInsertRequest({
                  text: msgs[i]?.text
                    .split(/\n\n(?=【(?:附件|引用|图片附件)：)/)[0] ?? '',
                  nonce: Date.now(),
                });
                s.showNotice('原文已放回输入框（已有草稿时会接在草稿后面），检查后重新发送');
              } else if (action === 'export') {
                const md = `# ${session?.title ?? '对话'}\n\n`
                  + msgs.map((m) => `## ${m.role === 'user' ? '我' : '忆链'}\n\n${m.text}`)
                    .join('\n\n');
                downloadBlob(new Blob([md], { type: 'text/markdown' }),
                  'memchain-conversation.md');
                s.showNotice(`对话已导出（${msgs.length} 条）`);
              } else if (action === 'copy') {
                void copyText(msgs[i]?.text ?? '').then((ok) => s.showNotice(
                  ok ? '已复制' : '复制失败，手动选中文字复制吧'));
              } else {
                const lastUser = [...msgs.slice(0, i)].reverse()
                  .find((m) => m.role === 'user');
                if (lastUser) {
                  void s.sendMessage(lastUser.text
                    .split(/\n\n(?=【(?:附件|引用|图片附件)：)/)[0]);
                }
                else s.showNotice('这条回复前面没有可重试的用户消息');
              }
            }}
          />
          <DeliverableStrip
            onMention={(rel) => {
              setInsertRequest({ text: `@文件：「${rel}」 `, nonce: Date.now() + Math.random() });
              s.showNotice(`已把 @文件：${rel} 放进输入框，发送时展开文件内容`);
            }}
          />
          <Composer
            sessionId={session?.id ?? null}
            userTexts={(session?.messages ?? [])
              .filter((m) => m.role === 'user').map((m) => m.text)}
            goal={session?.goal}
            goalAuto={!!session?.goal && !isGoalManual(session.id)}
            multiOn={s.multi.enabled}
            onToggleMulti={() => {
              const next = !s.multi.enabled;
              if (next) {
                const slots = s.multi.slots.filter(Boolean);
                if (!slots.length) {
                  s.showNotice('先到左栏「多智能体协同」给主智能体选模型');
                  s.setPanel('multi'); return;
                }
              }
              s.setMulti({ ...s.multi, enabled: next });
              s.showNotice(next
                ? (s.multi.slots[0]
                  ? '多智能体协同已开启，发送走主+副智能体商讨'
                  : '多智能体协同已开启，先到左栏「多智能体协同」给主智能体选模型')
                : '多智能体协同已关闭，发送走单模型');
            }}
            permission={s.permission}
            models={s.models}
            modelId={s.modelId}
            effort={s.effort}
            busy={!!session && s.busyIds.includes(session.id)}
            onStop={s.stopGeneration}
            quotes={quotes}
            onRemoveQuote={(id) =>
              setQuotes((prev) => prev.filter((q) => q.id !== id))}
            onClearQuotes={() => setQuotes([])}
            onSend={async (text, attachments) => {
              const full = composeWithQuotes(text, quotes);
              const ok = await s.sendMessage(full, attachments);
              if (ok !== false) setQuotes([]);
              return ok;
            }}
            onRollback={s.rollbackLast}
            mentionItems={[
              ...s.sessions.filter((x) => !x.archived).map((x) => ({
                kind: 'session' as const, label: x.title, ref: x.id,
                hint: x.id === s.activeId ? '当前对话' : undefined,
              })),
              ...nodes.map((n) => ({
                kind: 'node' as const, label: n.title, ref: n.id, hint: n.kind,
              })),
            ]}
            onLoadFileMentions={async () => {
              const d = await api.listFiles();
              return d.files.filter((f) => !f.dir).map((f) => ({
                kind: 'file' as const, label: f.name, ref: f.name,
                hint: '工作区文件',
              }));
            }}
            insertRequest={insertRequest}
            onNotice={s.showNotice}
            onSetGoal={() => {
              if (!session) { s.showNotice('先新建或选中一个对话，再设定目标。'); return; }
              openTextDlg({ kind: 'goal', initial: session.goal ?? '' });
            }}
            onClearGoal={() => { void s.setGoal(''); }}
            onPermissionChange={s.setPermission}
            onModelChange={(id) => { s.setModel(id); s.showNotice(`已切换模型：${id}`); }}
            onEffortChange={s.setEffort}
            sendKey={s.prefs.sendKey}
            approval={s.prefs.approval}
            voiceEnabled={s.prefs.voiceInput}
            voiceSessionId={s.activeId}
            voiceOnline={s.conn === 'online'}
            voiceContext={session
              ? `${session.title}\n${session.messages.slice(-8)
                .map((m) => m.text).join('\n').slice(-1500)}`
              : ''}
            onOpenModelSettings={() => {
              s.setSettingsSection('models'); s.setSettingsOpen(true);
            }}
            onFork={() => {
              if (s.activeId) void s.newChildSession(s.activeId);
              else s.showNotice('暂无对话可分支，先新建一个对话。');
            }}
            onCompact={() => void s.compactMemory()}
            onClear={() => void s.newSession()}
          />
        </section>
        <RightPanel
          tab={s.rightTab}
          activeId={s.activeId}
          sessionTitle={session?.title}
          board={s.activeId ? s.boards[s.activeId] ?? null : null}
          onExportWriteup={s.exportWriteup}
          onExportDiag={() => void s.exportDiagLog()}
          onNotice={s.showNotice}
          nodes={nodes}
          messages={displayMessages}
          models={s.models}
          selectedNodeId={s.selectedNodeId}
          slcLabel={s.slc ? fmtTok(slcUsed(s.slc)) : undefined}
          scope={s.activeId && s.scopes[s.activeId]
            ? [...new Set([
              ...s.scopes[s.activeId].mcp, ...s.scopes[s.activeId].skills,
            ])].map((name) => {
              const inMcp = s.scopes[s.activeId as string].mcp.includes(name);
              const inSkill = s.scopes[s.activeId as string].skills.includes(name);
              return {
                name, on: true,
                desc: inMcp && inSkill ? 'MCP + Skill 作用域（本会话）'
                  : inMcp ? 'MCP 作用域（本会话）' : 'Skill 作用域（本会话）',
              };
            })
            : undefined}
          onScopeToggle={(name, on) => {
            // 右栏只列已启用项：关 = 从本会话 MCP/Skill 两表都摘掉并持久化
            if (!s.activeId || on) return;
            const cur = s.scopes[s.activeId];
            if (!cur) return;
            if (cur.mcp.includes(name)) {
              s.setScope(s.activeId, 'mcp', cur.mcp.filter((n) => n !== name));
            }
            if (cur.skills.includes(name)) {
              s.setScope(s.activeId, 'skills',
                cur.skills.filter((n) => n !== name));
            }
          }}
          onTabChange={s.setRightTab}
          onSelectNode={s.selectNode}
          onSemanticEdit={s.semanticEdit}
          onMentionFile={(rel) => {
            setInsertRequest({ text: `@文件：「${rel}」 `, nonce: Date.now() + Math.random() });
            s.showNotice(`已把 @文件：${rel} 放进输入框，发送时展开文件内容`);
          }}
          favorites={favorites}
          onOpenFavorite={(fav) => {
            if (!fav.sessionId) return;
            s.setPanel(null); s.setConsoleOpen(false);
            void s.selectSession(fav.sessionId).then(() => {
              setJumpRequest({ index: fav.index, nonce: Date.now() });
            });
          }}
          onQuoteFavorite={(fav) => addQuotes([makeQuote({
            text: fav.text, role: fav.role, messageId: fav.index,
            sessionId: fav.sessionId, sourceTitle: fav.sessionTitle,
          })])}
          onRemoveFavorite={(fav) => {
            setFavorites((prev) => {
              const next = prev.filter((f) => f.key !== fav.key);
              saveFavorites(next);
              return next;
            });
            s.showNotice('已取消收藏');
          }}
        />
          </>)}
        </>)}
      </main>
      {consoleVisited && (
        <ChainConsole
          open={s.consoleOpen}
          sessionId={s.activeId}
          nodes={nodes}
          models={s.models}
          selectedId={s.selectedNodeId}
          sessionTitle={session?.title}
          goal={session?.goal}
          narrationEvents={consoleNarration.events}
          narrationStartedAt={consoleNarration.startedAt}
          narrationLive={consoleNarration.state === 'live'}
          narrationWaiting={consoleNarration.state === 'waiting'}
          narrationRoundKey={consoleNarration.roundKey}
          narrationRoundLabel={consoleNarration.label}
          board={s.activeId ? s.boards[s.activeId] ?? null : null}
          messages={displayMessages}
          onExportWriteup={s.exportWriteup}
          onExportDiag={() => void s.exportDiagLog()}
          onBack={() => s.setConsoleOpen(false)}
          onSelectNode={s.selectNode}
          onSemanticEdit={s.semanticEdit}
          onNotice={s.showNotice}
          onCreateNode={s.createNode}
          onUpdateNode={s.updateNode}
          onDeleteNode={s.deleteNode}
          onExportSnapshot={() => {
            downloadBlob(new Blob([JSON.stringify({
              app: '忆链 MemChain', exportedAt: new Date().toISOString(),
              session: session
                ? { id: session.id, title: session.title, goal: session.goal }
                : null,
              nodes,
            }, null, 2)], { type: 'application/json' }),
              'memchain-snapshot.json');
            s.showNotice(`Snapshot 已导出（${nodes.length} 个记忆节点）`);
          }}
        />
      )}
      {/* 首次引导只给新用户（无对话）；老用户在设置→通用选，不打扰 */}
      {splash === 'gone' && !s.domainsChosen && !s.loading && s.conn === 'online' && s.sessions.length === 0 && (
        <FirstRun onDone={(ids, role) => {
          if (role) s.setRole(role);
          s.setDomains(ids);
          if (ids.length) s.showNotice(`已选 ${ids.map(domainName).join('、')}${role ? ` · ${roleById(role)?.name}` : ''}，专用知识库已启用`);
        }} />
      )}
      {splash !== 'gone' && <Splash leaving={splash === 'leaving'} />}
      <SettingsModal
        open={s.settingsOpen}
        section={s.settingsSection}
        onSectionChange={s.setSettingsSection}
        onClose={() => s.setSettingsOpen(false)}
        onOpenConfig={() => {
          const cfg = {
            profile: 'memchain', theme: s.theme, permission: s.permission,
            promptOpt: 'manual-button', model: s.modelId, effort: s.effort,
            prefs: s.prefs, scopes: s.scopes,
            note: '忆链配置文件：命名空间分区，API Key 不在此文件内（凭据库只写）',
          };
          downloadBlob(new Blob([JSON.stringify(cfg, null, 2)],
            { type: 'application/json' }), 'memchain.config.json');
          s.showNotice('配置文件已下载（memchain.config.json）');
        }}
      >
        {settingsChildren}
      </SettingsModal>

      {/* 降级提议弹窗：多信号全满足才出现，四选项用户点才执行，
          超时自动关（sidecar 默认继续），带突破度与触发原因 */}
      {s.downgradeProposal && (
        <div className="mc-dlg" role="dialog" aria-modal="true" aria-label="降级提议">
          <div className="mc-card v39-modal" onClick={(e) => e.stopPropagation()}>
            <h3>进展卡住，要调整吗？（突破度约 {s.downgradeProposal.breakthroughPct}%）</h3>
            <p style={{ color: 'var(--muted)', fontSize: 12.5, lineHeight: 1.7 }}>
              {s.downgradeProposal.reasons.join('；')}。
              不选将在 {Math.round(s.downgradeProposal.waitMs / 1000)} 秒后默认继续，不会自动降级或停下。
            </p>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {s.downgradeProposal.options.map((o) => (
                <button key={o.id} className="btn" type="button"
                  onClick={() => s.decideDowngrade(o.id)}>
                  {o.label}{o.id === 'stop' ? `（带突破度 ${s.downgradeProposal!.breakthroughPct}% 交付已有进展）` : ''}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
      {visitedPanels.has('multi') && multiPhase !== 'closed' && (
        <div
          className={`mask show multi-mask phase-${multiPhase}`}
          aria-hidden={s.panel !== 'multi'}
          onClick={closeMulti}
        >
          <div className="modal panel-modal multi-modal"
            role="dialog" aria-modal="true" aria-label="多智能体协同"
            onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center' }}>
              <h2 style={{ flex: 1 }}>
                多智能体协同
              </h2>
              <button
                className="set-close" aria-label="关闭"
                onClick={closeMulti}
              >{IconClose}</button>
            </div>
            <div className="panel-page"><MultiPanel /></div>
          </div>
        </div>
      )}

      {ctxMenu && menuSession && (
        <>
          <div
            style={{ position: 'fixed', inset: 0, zIndex: 89 }}
            onClick={closeCtxMenu}
            onContextMenu={(e) => { e.preventDefault(); closeCtxMenu(); }}
          />
          <div
            className="ctxmenu show" role="menu" aria-label="对话操作"
            style={{ left: ctxMenu.x, top: ctxMenu.y }}
          >
            <button onClick={() => { closeCtxMenu(); void s.togglePin(menuSession.id); }}>
              <span className="ic">{IconStar}</span>{menuSession.pinned ? '取消置顶' : '置顶会话'}
            </button>
            <button onClick={() => {
              closeCtxMenu();
              openTextDlg({ kind: 'rename', sessionId: menuSession.id, initial: menuSession.title });
            }}><span className="ic">{IconEdit}</span>重命名<kbd>Ctrl + Alt + G</kbd></button>
            <hr />
            <button onClick={() => {
              closeCtxMenu();
              void copyText(menuSession.id).then((ok) => s.showNotice(
                ok ? `Session ID 已复制：${menuSession.id}`
                  : `复制失败，Session ID：${menuSession.id}`));
            }}><span className="ic">{IconCopy}</span>复制 Session ID</button>
            <button onClick={() => {
              closeCtxMenu();
              void s.selectSession(menuSession.id);
              s.setConsoleOpen(false);
            }}><span className="ic">{IconExternal}</span>在应用中打开<kbd>›</kbd></button>
            <button onClick={() => {
              closeCtxMenu();
              void s.selectSession(menuSession.id);
              s.setConsoleOpen(true);
            }}><span className="ic">{IconChain}</span>记忆图谱（链式）...</button>
            <button onClick={() => {
              closeCtxMenu();
              void s.newChildSession(menuSession.id);
            }}><span className="ic">{IconChild}</span>新建子对话</button>
            <button onClick={() => {
              closeCtxMenu();
              window.dispatchEvent(new CustomEvent(
                'memchain-super-agent', { detail: {
                  sessionId: menuSession.id,
                  sessionTitle: menuSession.title,
                } }));
            }}><span className="ic">{IconTeam}</span>组成超级智能体
              <small>申请队员智能体 + 自己多智能体共同解题</small>
            </button>
            {(menuTreeIds.length > 1 || menuTreeGroup) && (
              <button onClick={() => {
                closeCtxMenu();
                void toggleTreeShareFromMenu(
                  menuTreeGroup?.rootId ?? menuSession.id);
              }}>
                <span className="ic">{IconShare}</span>
                {menuTreeGroup
                  ? (menuTreeGroup.rootId === menuSession.id
                    ? '取消与子对话共享（整棵树）'
                    : '取消整棵树共享（根对话）')
                  : `与子对话共享（整棵树 ${menuTreeIds.length} 个）`}
              </button>
            )}
            {menuTreeIds.length > 1 && (
              <button onClick={() => {
                closeCtxMenu();
                void s.setDescendantSummary(menuSession.id, !menuSummaryOn);
              }}>
                <span className="ic">{IconChain}</span>
                子孙关键记忆汇总：{menuSummaryOn ? '开' : '关'}
              </button>
            )}
            <button onClick={() => {
              closeCtxMenu();
              void s.selectSession(menuSession.id);
              setTableId(menuSession.id);
            }}><span className="ic">{IconTable}</span>纵横表</button>
            <button onClick={() => {
              closeCtxMenu();
              setScopeDlg({ kind: 'mcp', sessionId: menuSession.id });
            }}><span className="ic">{IconScope}</span>MCP 作用域...</button>
            <button onClick={() => {
              closeCtxMenu();
              setScopeDlg({ kind: 'skills', sessionId: menuSession.id });
            }}><span className="ic">{IconScope}</span>Skill 作用域...</button>
            <button onClick={() => {
              closeCtxMenu();
              openTextDlg({
                kind: 'workpath', sessionId: menuSession.id,
                initial: menuSession.workPath ?? '',
              });
            }}><span className="ic">{IconFolder}</span>工作路径...</button>
            <button onClick={() => {
              closeCtxMenu();
              void s.selectSession(menuSession.id).then(() => s.compactMemory());
              s.setConsoleOpen(true);
            }}><span className="ic">{IconSearch}</span>索引本对话并打开图谱</button>
            <button onClick={() => {
              closeCtxMenu();
              if (s.conn !== 'online') {
                s.showNotice('本地服务未连接，暂时没法重新排序，连上后再试');
                return;
              }
              void s.refreshSessions()
                .then(() => s.showNotice('已按最近更新排序'))
                .catch((e: unknown) => s.showNotice(
                  `排序刷新失败：${errText(e)}`));
            }}><span className="ic">{IconSort}</span>自动排序（实验）</button>
            <hr />
            <button onClick={() => {
              closeCtxMenu();
              setExportDlg({ sessionId: menuSession.id, includeChildren: true });
            }}>
              <span className="ic">{IconFile}</span>创建文档（含子对话）...
            </button>
            <button onClick={() => {
              closeCtxMenu();
              setExportDlg({ sessionId: menuSession.id, includeChildren: false });
            }}>
              <span className="ic">{IconFile}</span>创建文档（不含子对话）...
            </button>
            <button className="danger" onClick={() => { closeCtxMenu(); setDeleteId(menuSession.id); }}>
              <span className="ic">{IconTrash}</span>彻底删除对话（删除所有产物）
            </button>
          </div>
        </>
      )}

      {exportDlg && (() => {
        const root = s.sessions.find((x) => x.id === exportDlg.sessionId);
        const count = exportDlg.includeChildren
          ? subtreeIds(s.sessions, exportDlg.sessionId).length : 1;
        return (
          <div className="mc-dlg" onClick={() => !exportBusy && setExportDlg(null)}>
            <div className="mc-card" role="dialog" aria-modal="true"
              aria-label="创建文档" onClick={(e) => e.stopPropagation()}>
              <h3>创建文档{exportDlg.includeChildren ? '（含子对话）' : '（不含子对话）'}</h3>
              <p style={{ color: 'var(--muted)', fontSize: 12.5, lineHeight: 1.7 }}>
                「{root?.title ?? '对话'}」{exportDlg.includeChildren
                  ? `及全部子孙共 ${count} 个对话` : '本对话'}，
                逐会话拉消息按层级标题拼装，选格式生成真文件下载。
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {EXPORT_FORMATS.map((f) => (
                  <button key={f.id} type="button" className="btn btn-line"
                    disabled={exportBusy}
                    onClick={() => void exportConversation(
                      exportDlg.sessionId, exportDlg.includeChildren, f.id)}>
                    {exportBusy ? '正在生成…' : f.label}
                  </button>
                ))}
              </div>
              <div className="mc-btns">
                <button type="button" className="mc-cancel" disabled={exportBusy}
                  onClick={() => setExportDlg(null)}>取消</button>
              </div>
            </div>
          </div>
        );
      })()}

      {textDlg && (
        <div className="mc-dlg" onClick={() => setTextDlg(null)}>
          <div className="mc-card" onClick={(e) => e.stopPropagation()}>
            <h3>{DLG_TITLE[textDlg.kind]}</h3>
            <input
              autoFocus value={dlgText}
              placeholder={textDlg.kind === 'feedback' ? '哪里不好用、想要什么功能'
                : textDlg.kind === 'goal' ? '如：把记忆检索做到可验收'
                : textDlg.kind === 'rename' ? '对话标题'
                : '如：D:\\projects\\memchain（留空清除）'}
              onChange={(e) => setDlgText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) submitTextDlg();
                if (e.key === 'Escape') setTextDlg(null);
              }}
            />
            <div className="mc-btns">
              <button className="mc-cancel" onClick={() => setTextDlg(null)}>取消</button>
              <button
                className="mc-ok" onClick={submitTextDlg}
                disabled={((textDlg.kind === 'feedback'
                  || textDlg.kind === 'rename') && !dlgText.trim())
                  || ((textDlg.kind === 'goal' || textDlg.kind === 'workpath')
                    && !dlgText.trim() && !textDlg.initial.trim())}
                title={(textDlg.kind === 'goal' || textDlg.kind === 'workpath')
                  && !dlgText.trim() && !textDlg.initial.trim()
                  ? '本来就是空的，没有可清除的' : undefined}
              >{(textDlg.kind === 'goal' || textDlg.kind === 'workpath')
                && !dlgText.trim() ? '清除' : '保存'}</button>
            </div>
          </div>
        </div>
      )}

      {scopeDlg && (
        <ScopePanel
          kind={scopeDlg.kind}
          sessionId={scopeDlg.sessionId}
          title={s.sessions.find((x) => x.id === scopeDlg.sessionId)?.title ?? ''}
          onClose={() => setScopeDlg(null)}
        />
      )}

      {deleteId && (
        <div className="mc-dlg" onClick={() => setDeleteId(null)}>
          <div className="mc-card" onClick={(e) => e.stopPropagation()}>
            <h3>删除这个对话？它的消息与记忆节点会一并删除，不能恢复。</h3>
            <div className="mc-btns">
              <button className="mc-cancel" autoFocus onClick={() => setDeleteId(null)}>取消</button>
              <button
                className="mc-danger"
                onClick={() => { const id = deleteId; setDeleteId(null); void s.removeSession(id); }}
              >删除</button>
            </div>
          </div>
        </div>
      )}

      {confirmFull && (
        <div className="mc-dlg" onClick={() => setConfirmFull(false)}>
          <div className="mc-card" onClick={(e) => e.stopPropagation()}>
            <h3>开启完全权限？Agent 将可读写任意文件、执行命令且不再逐项询问，误操作可能损坏或泄露数据。请确认你了解风险。</h3>
            <div className="mc-btns">
              <button className="mc-cancel" autoFocus onClick={() => setConfirmFull(false)}>已取消，权限不变</button>
              <button
                className="mc-danger"
                onClick={() => { setConfirmFull(false); s.setPermission('full'); }}
              >我了解风险，开启</button>
            </div>
          </div>
        </div>
      )}

      {tableId && (
        <NodeTableModal
          nodes={nodes}
          loading={!!session && !session.loaded}
          title={s.sessions.find((x) => x.id === tableId)?.title}
          onClose={() => setTableId(null)}
        />
      )}

      {bulkMenu && selectedIds.length >= 2 && (
        <>
          <div style={{ position: 'fixed', inset: 0, zIndex: 89 }}
            onClick={closeBulkMenu}
            onContextMenu={(e) => { e.preventDefault(); closeBulkMenu(); }} />
          <div
            className="ctxmenu show" role="menu" aria-label="多选对话操作"
            style={{ left: bulkMenu.x, top: bulkMenu.y }}
          >
            <div style={{ padding: '8px 12px', fontSize: 12, color: 'var(--muted)' }}>
              已选 {selectedIds.length} 个对话
            </div>
            <button onClick={() => {
              closeBulkMenu(); void shareSelected(selectedIds);
            }}>
              <span className="ic">{IconShare}</span>链接多对话记忆共享<kbd>Ctrl + G</kbd>
            </button>
            {s.shareGroups.some((g) =>
              g.members.some((id) => selectedIds.includes(id))) && (
              <button onClick={() => {
                if (!bulkDissolveArmed) {
                  setBulkDissolveArmed(true);
                  return;
                }
                setBulkDissolveArmed(false);
                closeBulkMenu();
                const groups = s.shareGroups.filter((g) =>
                  g.members.some((id) => selectedIds.includes(id)));
                void (async () => {
                  for (const g of groups) await s.dissolveShare(g.id);
                  setSelectedIds([]);
                })();
              }}>
                <span className="ic">{IconChain}</span>
                {bulkDissolveArmed ? '确认解除共享（不能撤销）' : '解除这些对话的共享'}
              </button>
            )}
            <hr />
            <button className="danger" onClick={() => {
              closeBulkMenu(); setBulkDelete(true);
            }}>
              <span className="ic">{IconTrash}</span>批量删除（{selectedIds.length} 个）
            </button>
            <hr />
            <button onClick={() => { closeBulkMenu(); setSelectedIds([]); }}>
              取消多选<kbd>Esc</kbd>
            </button>
          </div>
        </>
      )}

      {bulkDelete && (
        <div className="mc-dlg" onClick={() => setBulkDelete(false)}>
          <div className="mc-card" onClick={(e) => e.stopPropagation()}>
            <h3>彻底删除已选的 {selectedIds.length} 个对话及其记忆节点？不能恢复。</h3>
            <div className="mc-btns">
              <button className="mc-cancel" autoFocus onClick={() => setBulkDelete(false)}>取消</button>
              <button className="mc-danger" onClick={() => {
                const ids = [...selectedIds];
                setBulkDelete(false); setSelectedIds([]);
                void (async () => {
                  let done = 0;
                  for (const id of ids) {
                    if (await s.removeSession(id)) done++;
                  }
                  s.showNotice(done === ids.length
                    ? `已批量删除 ${done} 个对话`
                    : `已删除 ${done} 个，${ids.length - done} 个没删掉（原因见上方提示）`);
                })();
              }}>删除</button>
            </div>
          </div>
        </div>
      )}

      {sharePanel && (() => {
        const group = s.shareGroups.find((g) => g.id === sharePanel.groupId);
        const memberIds = group?.kind === 'tree' && group.rootId
          ? subtreeIds(s.sessions, group.rootId)
          : group?.members ?? [];
        const members = memberIds
          .map((id) => s.sessions.find((x) => x.id === id)).filter(Boolean);
        return (
          <div className="mc-dlg" onClick={() => { setShareDissolveArmed(false); setSharePanel(null); }}>
            <div className="mc-card v39-modal" onClick={(e) => e.stopPropagation()}>
              <h3>共享 · {group?.name ?? '共享记忆域'}</h3>
              <p style={{ color: 'var(--muted)', fontSize: 12.5, lineHeight: 1.7 }}>
                {group?.kind === 'tree'
                  ? '整棵树共享：根对话与全部子孙全量互见，之后新建的子对话自动加入；取消在根对话右键菜单。'
                  : '成员对话互相共享记忆，发送时自动召回共享域节点。'}
                本次规整：新增提炼 {sharePanel.extracted} 个、
                去重 {sharePanel.deduped} 个、
                共享节点共 {sharePanel.sharedNodes.length} 个。
              </p>
              <div className="sec-title">成员对话（{members.length}）</div>
              {members.map((m) => m && (
                <div className="v39-row" key={m.id}>
                  <div className="grow"><b>{m.title}</b>
                    <small>{m.loaded ? `${m.nodes.length} 个记忆节点` : '记忆节点在本地服务中'}</small>
                  </div>
                </div>
              ))}
              <div className="sec-title">
                共享记忆（{sharePanel.sharedNodes.length}，标注来源）
              </div>
              {sharePanel.sharedNodes.length
                ? sharePanel.sharedNodes.slice(0, 50).map((n) => (
                  <div className="v39-row" key={n.id}>
                    <div className="grow"><b>{n.title}</b>
                      <small>来源「{n.sourceTitle}」 · {n.kind}</small></div>
                  </div>
                ))
                : <div className="empty">暂无记忆节点，先在成员对话里聊几句</div>}
              {sharePanel.sharedNodes.length > 50 && (
                <p style={{ color: 'var(--muted)', fontSize: 12.5 }}>
                  只列前 50 个，其余 {sharePanel.sharedNodes.length - 50} 个
                  在各成员对话的记忆栏里看。
                </p>
              )}
              <div className="mc-btns">
                <button className="mc-cancel" style={{ color: '#c62f3b' }}
                  onClick={() => {
                    if (!shareDissolveArmed) {
                      setShareDissolveArmed(true);
                      s.showNotice('再点一次「确认解除共享」才会解除，成员对话不再互相召回记忆');
                      return;
                    }
                    const id = sharePanel.groupId;
                    setShareDissolveArmed(false);
                    setSharePanel(null);
                    void s.dissolveShare(id);
                  }}>{shareDissolveArmed ? '确认解除共享' : '解除共享'}</button>
                <button className="mc-ok" onClick={() => {
                  setShareDissolveArmed(false);
                  setSharePanel(null);
                }}>完成</button>
              </div>
            </div>
          </div>
        );
      })()}

      {installerDlg && (
        <InstallerUpdateDialog
          installer={installerDlg.installer}
          current={installerDlg.current}
          onLater={(version) => {
            rememberDismissedInstaller(version);
            setInstallerDismissed(version);
            setInstallerDlg(null);
          }}
          onNotice={s.showNotice}
        />
      )}
      <div
        className={`toast${s.notice ? ' show' : ''}`} role="status"
        aria-live="polite"
        title={s.notice
          ? (s.noticeQueue.length ? '点击看下一条提示' : '点击关闭这条提示')
          : undefined}
        style={s.notice
          ? { pointerEvents: 'auto', cursor: 'pointer' } : undefined}
        onClick={s.notice ? () => {
          // 正在选字复制报错时点击不误关 toast（第6轮）
          if (window.getSelection()?.toString().trim()) return;
          s.dismissNotice();
        } : undefined}
      >
        {s.notice ?? ''}
        {s.notice && s.noticeQueue.length > 0 && (
          <span style={{ opacity: 0.65, marginLeft: 8, fontSize: 12 }}>
            +{s.noticeQueue.length} 条待看 · 点击看下一条
          </span>
        )}
      </div>
    </>
  );
}
