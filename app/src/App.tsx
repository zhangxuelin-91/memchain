// 三栏组装：顶栏 + Sidebar / ChatView+Composer / RightPanel，
// ChainConsole 全屏覆盖，SettingsModal 弹窗。数据走 zustand 真数据主链路
// （store/useAppStore → lib/api → sidecar），黑白 UI 与窗口圆点保持原样。
import { useEffect, useRef, useState } from 'react';
import { copyText, downloadBlob, hasDirtyDrafts, useEscape } from './lib/ui';
import { scrubVerbatimText } from './lib/paths';
import TrafficLights from './components/TrafficLights';
import Sidebar from './components/Sidebar';
import ChatView from './components/ChatView';
import Composer from './components/Composer';
import { DeliverableStrip } from './components/Deliverables';
import RightPanel from './components/RightPanel';
import ChainConsole, { NodeTableModal } from './components/ChainConsole';
import {
  IconArchive, IconChain, IconChevronD, IconChild, IconClose, IconCopy,
  IconEdit, IconExternal, IconFolder, IconLayout, IconMenu, IconScope,
  IconSearch, IconShare, IconSort, IconStar, IconTable, IconTheme, IconTrash,
} from './components/icons';
import * as api from './lib/api';
import SettingsModal from './components/SettingsModal';
import InstallerUpdateDialog from './components/InstallerUpdateDialog';
import {
  parseInstallerStatus, readDismissedInstaller, rememberDismissedInstaller,
  shouldShowInstaller, type InstallerInfo,
} from './lib/installerUpdate';
import ProviderSettings from './components/ProviderSettings';
import AccountSettings from './components/AccountSettings';
import PluginsPanel from './components/PluginsPanel';
import TeamPanel from './components/TeamPanel';
import MultiPanel from './components/MultiPanel';
import AgentHub from './components/AgentHub';
import DomainOnboarding, { DomainGrid } from './components/DomainPicker';
import { domainName } from './lib/domains';
import {
  isGoalManual, scopeCap, shareGroupOf, subtreeIds, useActiveSession,
  useAppStore,
} from './store/useAppStore';
import { isTauri, startResize, winAct } from './lib/window';
import {
  PERMISSION_DESC, PERMISSION_LABELS, slotModelName,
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
  const [items, setItems] = useState<{ name: string; desc: string }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [manual, setManual] = useState('');
  useEffect(() => {
    const load = kind === 'mcp'
      ? api.listMcpServers().then((list) => list.map((sv) => ({
        name: sv.name, desc: `${sv.command} ${sv.args.join(' ')}`.trim(),
      })))
      : api.detectSkills().then((d) => d.skills.map((sk) => ({
        name: sk.name, desc: scrubVerbatimText(sk.desc || sk.source || sk.path),
      })));
    load.then(setItems).catch((e: unknown) => {
      setItems([]);
      setError(`候选列表拉取失败（${e instanceof Error ? e.message : String(e)}），`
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
          开关决定这个对话能用哪些 {label}（子对话只能缩小）。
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
                  disabled={!!cap && !cap.includes(r.name)
                    && !current.includes(r.name)}
                  title={cap && !cap.includes(r.name)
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

/**
 * 数字偏好输入：草稿态可清空重打（旧版受控值非法即忽略，
 * 如 80 删成 8 不在 50–95 内就永远删不掉）。
 * Enter/失焦提交并钳制到范围，Esc 还原，非法明说。
 */
function NumberField({ value, min, max, label, onCommit, disabled }: {
  value: number; min: number; max: number; label: string;
  onCommit: (v: number) => void; disabled?: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const s = useAppStore();
  const commit = () => {
    if (draft === null) return;
    const v = Number(draft);
    setDraft(null);
    if (!draft.trim() || !Number.isFinite(v)) {
      s.showNotice(`${label}没改：填 ${min}–${max} 之间的数字`);
      return;
    }
    const clamped = Math.max(min, Math.min(max, Math.round(v)));
    if (clamped !== v) s.showNotice(`${label}已调整到 ${clamped}（范围 ${min}–${max}）`);
    if (clamped !== value) onCommit(clamped);
  };
  return (
    <input
      type="number" min={min} max={max} aria-label={label} disabled={disabled}
      title={disabled ? '这个功能还没开放，现在改了也不会生效' : undefined}
      value={draft ?? String(value)}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault(); commit();
        }
        if (e.key === 'Escape') { e.stopPropagation(); setDraft(null); }
      }}
    />
  );
}

/** 关于页：检查更新/通道/更新源（sidecar /api/update/*，单文件同口径） */
function UpdateRows() {
  const s = useAppStore();
  const [busy, setBusy] = useState(false);
  const [channel, setChannel] = useState(s.health?.channel ?? 'stable');
  const [repo, setRepo] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);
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
        e instanceof Error ? e.message : String(e)}`);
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
        `更新源没保存：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => setRepoBusy(false));
  };
  useEscape(() => setConfirm(null), { enabled: confirm !== null, capture: true });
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
      } else if (d.hasUpdate) setConfirm(d.latest ?? '');
      else s.showNotice(d.hint || `已是最新版 ${d.current}`);
    } catch (e) {
      s.showNotice(s.conn === 'online'
        ? `检查更新失败：${e instanceof Error ? e.message : String(e)}`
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
        <select
          className="model-sel" aria-label="更新通道" value={channel} disabled={channelBusy}
          onChange={(e) => {
            const prev = channel;
            const next = e.target.value;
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
        >
          <option value="stable">正式通道</option>
          <option value="debug">调试通道</option>
        </select>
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
        <div className="mc-dlg" onClick={() => setConfirm(null)}>
          <div className="mc-card" onClick={(e) => e.stopPropagation()}>
            <h3>发现新版本 {confirm}（当前 {s.health?.version ?? ''}），现在更新？数据保留，更新后刷新即新版。</h3>
            <div className="mc-btns">
              <button className="mc-cancel" onClick={() => setConfirm(null)}>暂不更新</button>
              <button
                className="mc-ok"
                onClick={() => {
                  setConfirm(null);
                  api.applyUpdate()
                    .then((hint) => s.showNotice(hint))
                    .catch((e: unknown) => s.showNotice(
                      `更新失败：${e instanceof Error ? e.message : String(e)}`));
                }}
              >现在更新</button>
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
  // 大改重装弹窗：status 轮询/手动检查触发；「稍后」按版本记本会话
  const [installerDlg, setInstallerDlg] = useState<
    { installer: InstallerInfo; current?: string } | null>(null);
  const [installerDismissed, setInstallerDismissed] = useState<string | null>(
    () => readDismissedInstaller());
  // 小屏抽屉：左栏 ≤720px、右栏 ≤1080px，顶栏按钮开、遮罩/Esc 关
  const [drawer, setDrawer] = useState<'left' | 'right' | null>(null);
  const [hubOpen, setHubOpen] = useState(false);
  // 面板/控制台常驻挂载（打开过才挂）：关掉再打开不丢加入团队的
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
  useEffect(() => {
    if (s.panel) return;
    // 关面板时焦点若还在面板内先失焦，隐藏输入框不吃后续 Esc
    const el = document.activeElement as HTMLElement | null;
    if (el?.closest('.panel-modal')) el.blur();
  }, [s.panel]);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawer(null);
    };
    const onResize = () => {
      if (drawer === 'left' && innerWidth > 720) setDrawer(null);
      if (drawer === 'right' && innerWidth > 1080) setDrawer(null);
    };
    document.addEventListener('keydown', onKey);
    addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKey);
      removeEventListener('resize', onResize);
    };
  }, [drawer]);

  useEffect(() => { void s.init(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Tauri 壳内才显示红黄绿圆点与边缘缩放（CSS 以 body.mc-tauri 为开关）
  useEffect(() => {
    if (isTauri()) document.body.classList.add('mc-tauri');
  }, []);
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
      if ((e.ctrlKey || e.metaKey) && k === 'k') {
        e.preventDefault(); setHubOpen((v) => !v); return;
      }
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
  // 三栏拖宽（单文件 v20）：宽度存本机，刷新保留；轨道折叠时左宽由 Sidebar 接管
  useEffect(() => {
    const lw = localStorage.getItem('memchain-lw');
    const rw = localStorage.getItem('memchain-rw');
    if (lw) document.documentElement.style.setProperty('--lw', lw);
    if (rw) document.documentElement.style.setProperty('--rw', rw);
  }, []);
  const startColResize = (side: 'l' | 'r') => (e: React.MouseEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    const cur = parseInt(getComputedStyle(document.documentElement)
      .getPropertyValue(side === 'l' ? '--lw' : '--rw')) || (side === 'l' ? 292 : 330);
    const move = (ev: MouseEvent) => {
      const d = ev.clientX - x0;
      const w = Math.max(200, Math.min(520, side === 'l' ? cur + d : cur - d));
      document.documentElement.style.setProperty(
        side === 'l' ? '--lw' : '--rw', `${w}px`);
    };
    const up = () => {
      removeEventListener('mousemove', move);
      removeEventListener('mouseup', up);
      const v = document.documentElement.style.getPropertyValue(
        side === 'l' ? '--lw' : '--rw');
      if (v && v !== '56px') {
        localStorage.setItem(side === 'l' ? 'memchain-lw' : 'memchain-rw', v);
      }
    };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  };
  // 更新事件轮询：启动即查、之后每分钟——小更新事件 toast 一次；
  // 大改 needsReinstall 时弹更新窗口（稍后本会话不再弹同版本）
  useEffect(() => {
    if (s.conn !== 'online') return;
    let seen = '';
    const tick = () => {
      api.updateStatus().then((ev) => {
        if (!ev) return;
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
    const iv = setInterval(tick, 60_000);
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
  // 快捷键：Ctrl+G 共享 / Esc 取消多选 / 右键菜单标注的 Ctrl+Alt+G 重命名、
  // Ctrl+Shift+A 归档（标注了就必须真能用）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.repeat) return; // 按住不放不连发共享/归档
      const tag = (document.activeElement as HTMLElement)?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA';
      if (e.key === 'Escape' && selectedIds.length) {
        setSelectedIds([]); setBulkMenu(null); return;
      }
      if (typing) return;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && !e.altKey && k === 'g') {
        e.preventDefault();
        if (selectedIds.length < 2) {
          s.showNotice('先多选对话再共享：Ctrl 单击选多个，或 Shift 单击选一段，然后按 Ctrl+G');
        } else void shareSelected(selectedIds);
      } else if ((e.ctrlKey || e.metaKey) && e.altKey && k === 'g' && session) {
        e.preventDefault();
        openTextDlg({ kind: 'rename', sessionId: session.id, initial: session.title });
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && k === 'a' && session) {
        e.preventDefault();
        void s.toggleArchive(session.id);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedIds, session?.id, session?.title]);
  useEscape(() => {
    if (hubOpen) { setHubOpen(false); return; }
    if (installerDlg) return; // 更新弹窗自己的 Esc（稍后）处理
    if (confirmFull) { setConfirmFull(false); return; }
    if (bulkDelete) { setBulkDelete(false); return; }
    if (deleteId) { setDeleteId(null); return; }
    if (textDlg) { setTextDlg(null); return; }
    if (scopeDlg) { setScopeDlg(null); return; }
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
          <div className="info"><b>我的领域（选 2 个）</b>
            <p>{s.domains.length
              ? `当前：${s.domains.map(domainName).join('、')}。对话时会从对应行业知识库检索相关条目注入，让回答更懂行`
              : '还没选领域：选 2 个后，对话会带上对应行业知识库'}</p></div>
        </div>
        <DomainGrid value={s.domains} onChange={s.setDomains} />
        <div className="set-row">
          <div className="info"><b>提示词优化</b><p>输入完单击输入框下方的「优化」按钮，在框内提炼成明确需求，可改可还原（有模型走大模型，无模型本地规则并标注）；手动触发，不会自动优化</p></div>
        </div>
        <div className="set-group">常规</div>
        <details className="set-soon"><summary>尚未开放（界面语言）</summary><div className="set-row">
          <div className="info"><b>界面语言</b><p>界面目前只有简体中文，英文版还没做，所以这里先不能选；做出来后会在这里开放</p></div>
          <select className="model-sel" aria-label="界面语言" disabled title="这个功能还没开放，现在改了也不会生效" value={s.prefs.language}
            onChange={(e) => s.setPref('language', e.target.value as 'zh-CN' | 'en')}>
            <option value="zh-CN">简体中文</option>
            <option value="en">English（界面暂为简体中文）</option>
          </select>
        </div>
        </details>
        <div className="set-row">
          <div className="info"><b>发送快捷键</b><p>输入框内立即生效</p></div>
          <select className="model-sel" aria-label="发送快捷键" value={s.prefs.sendKey}
            onChange={(e) => s.setPref('sendKey', e.target.value as 'enter' | 'ctrl-enter')}>
            <option value="enter">Enter 发送</option>
            <option value="ctrl-enter">Ctrl+Enter 发送</option>
          </select>
        </div>
        <details className="set-soon"><summary>尚未开放（日志上传 / 遥测）</summary><div className="set-group">会话</div>
        <div className="set-row">
          <div className="info"><b>会话日志上传</b><p>现在反馈和日志只存在你电脑上、不会上传；上传功能还没做，这个开关先不能动</p></div>
          <button role="switch" aria-checked={s.prefs.sessionLogUpload}
            className={`switch${s.prefs.sessionLogUpload ? ' on' : ''}`}
            aria-label="会话日志上传开关" disabled title="这个功能还没开放，现在改了也不会生效"
            onClick={() => s.setPref('sessionLogUpload', !s.prefs.sessionLogUpload)} />
        </div>
        <div className="set-row">
          <div className="info"><b>遥测</b><p>现在不会上传任何使用数据；以后真要加遥测，会先在这里让你选，所以目前不能改</p></div>
          <select className="model-sel" aria-label="遥测" disabled title="这个功能还没开放，现在改了也不会生效" value={s.prefs.telemetry}
            onChange={(e) => s.setPref('telemetry', e.target.value as 'feedback' | 'disabled')}>
            <option value="feedback">仅反馈时</option>
            <option value="disabled">完全关闭</option>
          </select>
        </div>
        </details>
        <div className="set-row">
          <div className="info"><b>本地服务</b>
            <p>{s.conn === 'online'
              ? `已连接 · 版本 ${s.health?.version ?? ''} · 记忆引擎 ${s.health?.core ? 'Rust 核心' : 'JS（Rust 核心未就绪）'}`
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
          <select className="model-sel" aria-label="沙箱模式"
            value={s.permission === 'view' ? 'read-only'
              : s.permission === 'full' ? 'danger-full-access' : 'workspace-write'}
            onChange={(e) => {
              const v = e.target.value;
              if (v === 'danger-full-access' && s.permission !== 'full') setConfirmFull(true);
              else s.setPermission(v === 'read-only' ? 'view' : 'workspace');
            }}>
            <option value="read-only">只读</option>
            <option value="workspace-write">工作区可写</option>
            <option value="danger-full-access">完全访问</option>
          </select>
        </div>
        <div className="set-row">
          <div className="info"><b>审批策略</b><p>危险动作前询问，或从不询问（偏好存本机）</p></div>
          <select className="model-sel" aria-label="审批策略" value={s.prefs.approval}
            onChange={(e) => s.setPref('approval', e.target.value as 'ask' | 'never')}>
            <option value="ask">询问</option>
            <option value="never">从不询问</option>
          </select>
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
        <details className="set-soon"><summary>尚未开放（并行上限 / 最大步数 / 命令超时 / 联网搜索）</summary><div className="set-group">Agent Loop</div>
        <div className="set-row">
          <div className="info"><b>并行工具调用上限</b><p>一轮里同时跑几个工具由本地服务自己决定，还没开放手调，改了也不会生效，所以先禁用</p></div>
          <NumberField value={s.prefs.parallelCap} min={1} max={16} label="并行工具调用上限"
            onCommit={(v) => s.setPref('parallelCap', v)} disabled />
        </div>
        <div className="set-row">
          <div className="info"><b>单轮最大步数</b><p>单轮步数上限由本地服务固定，还没开放手调，改了也不会生效，所以先禁用</p></div>
          <NumberField value={s.prefs.maxSteps} min={5} max={500} label="单轮最大步数"
            onCommit={(v) => s.setPref('maxSteps', v)} disabled />
        </div>
        <div className="set-group">Shell</div>
        <div className="set-row">
          <div className="info"><b>命令超时（秒）</b><p>命令超时由本地服务固定处理，还没开放手调，改了也不会生效，所以先禁用</p></div>
          <NumberField value={s.prefs.shellTimeoutSec} min={10} max={3600} label="命令超时"
            onCommit={(v) => s.setPref('shellTimeoutSec', v)} disabled />
        </div>
        <div className="set-group">Web Search</div>
        <div className="set-row">
          <div className="info"><b>启用联网搜索</b><p>联网搜索还没做：现在对话不会自己上网查资料，这个开关先不能开</p></div>
          <button role="switch" aria-checked={s.prefs.webSearchEnabled}
            className={`switch${s.prefs.webSearchEnabled ? ' on' : ''}`}
            aria-label="联网搜索开关" disabled title="这个功能还没开放，现在改了也不会生效"
            onClick={() => s.setPref('webSearchEnabled', !s.prefs.webSearchEnabled)} />
        </div>
        <div className="set-row">
          <div className="info"><b>搜索提供方</b><p>联网搜索做出来之前没得选，先禁用</p></div>
          <select className="model-sel" aria-label="搜索提供方" disabled title="这个功能还没开放，现在改了也不会生效" value={s.prefs.webSearchProvider}
            onChange={(e) => s.setPref('webSearchProvider', e.target.value)}>
            <option value="deepseek">DeepSeek</option>
            <option value="exa">Exa</option>
            <option value="perplexity">Perplexity</option>
          </select>
        </div>
        </details>
        <div className="set-group">记忆引擎（内置）</div>
        <div className="set-row">
          <div className="info"><b>自动沉淀记忆点</b><p>对话后自动提炼关键点并打 TAG；关闭后不再自动提炼（手动压缩仍可用）</p></div>
          <button role="switch" aria-checked={s.prefs.memoryWrite}
            className={`switch${s.prefs.memoryWrite ? ' on' : ''}`}
            aria-label="自动沉淀开关"
            onClick={() => s.setPref('memoryWrite', !s.prefs.memoryWrite)} />
        </div>
        <details className="set-soon"><summary>尚未开放（SLC 阈值 / 因果预取 / 回收顺序）</summary><div className="set-row">
          <div className="info"><b>SLC 压缩阈值（%）</b><p>记忆分层现在由本地服务按预算自动整理（提炼后重分层），阈值还没开放手调，改了也不会生效，所以先禁用</p></div>
          <NumberField value={s.prefs.slcThreshold} min={50} max={95} label="SLC 压缩阈值"
            onCommit={(v) => s.setPref('slcThreshold', v)} disabled />
        </div>
        <div className="set-row">
          <div className="info"><b>因果预取</b><p>因果预取现在由记忆引擎自动做，还没开放手动开关，关掉也不会真的停，所以先禁用</p></div>
          <button role="switch" aria-checked={s.prefs.memoryPrefetch}
            className={`switch${s.prefs.memoryPrefetch ? ' on' : ''}`}
            aria-label="因果预取开关" disabled title="这个功能还没开放，现在改了也不会生效"
            onClick={() => s.setPref('memoryPrefetch', !s.prefs.memoryPrefetch)} />
        </div>
        <div className="set-row">
          <div className="info"><b>回收顺序</b><p>空间不足时先清 RAG 片段是引擎固定策略，还没开放改顺序，所以先禁用</p></div>
          <select className="model-sel" aria-label="回收顺序" disabled title="这个功能还没开放，现在改了也不会生效" value={s.prefs.memoryRecycle}
            onChange={(e) => s.setPref('memoryRecycle',
              e.target.value as 'rag-first' | 'oldest-first')}>
            <option value="rag-first">先清 RAG 片段（推荐）</option>
            <option value="oldest-first">先清最旧节点</option>
          </select>
        </div>
</details>
              </>
    ),
    about: (
      <>
        <h3>关于</h3>
        <div className="set-row"><div className="info"><b>忆链 MemChain</b>
          <p>换模型，不换记忆 · TAG + RAG + SLC 分层记忆</p></div></div>
        <div className="set-row"><div className="info"><b>版本</b>
          <p>{s.health?.version ?? '本地服务未连接，读不到版本'}
            {s.health?.channel ? ` · ${s.health.channel === 'debug' ? '调试' : '正式'}通道` : ''}</p></div></div>
        <div className="set-row"><div className="info"><b>记忆引擎</b>
          <p>{s.conn !== 'online' ? '未连接'
            : s.health?.core ? 'Rust 核心可用' : 'JS 引擎（Rust 核心未就绪时自动降级）'}</p></div></div>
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
          if (el.closest('button,input,textarea,select,a,[contenteditable="true"],[role="menu"],[role="button"],#mcTraffic')) return;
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
        <div className="logo">
          <div>
            <div className="name">Mem<span className="gray">Cha<span className="idot">ı</span>n</span></div>
            <div className="sub">忆链 · 换模型，不换记忆</div>
          </div>
        </div>
        <div className="spacer" />
        <button
          className="pill" id="modelPill"
          aria-label={s.multi.enabled ? '多智能体协同设置' : '选择模型'}
          title={s.multi.enabled ? '多智能体协同已开启，点开调整'
            : s.conn === 'online' ? '选择模型'
            : '本地服务未连接，点开可先看模型配置'}
          onClick={() => {
            if (s.multi.enabled) s.setPanel('multi');
            else { s.setSettingsSection('models'); s.setSettingsOpen(true); }
          }}
        >
          <span className="dot" style={s.conn === 'online' ? undefined : { opacity: 0.3 }} />
          <span className="pname">
            {s.multi.enabled ? '多智能体协同' : slotModelName(s.modelId)}
          </span>
          <span className="chev">{IconChevronD}</span>
        </button>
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
        <button className="icon-btn" aria-label="智能体工具箱" title="智能体工具箱（Ctrl+K）"
          onClick={() => setHubOpen(true)}>{IconSearch}</button>
        <button className="icon-btn" aria-label="昼夜" onClick={s.toggleTheme}>{IconTheme}</button>
      </header>
      <main style={{ position: 'relative' }} data-drawer={drawer ?? undefined}>
        {drawer && (
          <div
            className="drawer-mask" aria-hidden="true"
            onClick={() => setDrawer(null)}
          />
        )}
        <div className="resize-h" style={{ left: 'calc(var(--lw, 292px) - 4px)' }}
          onMouseDown={startColResize('l')} title="拖动调整左栏宽度" />
        <div className="resize-h" style={{ right: 'calc(var(--rw, 330px) - 4px)' }}
          onMouseDown={startColResize('r')} title="拖动调整右栏宽度" />
        <Sidebar
          sessions={s.sessions}
          activeId={s.activeId}
          loading={s.loading || s.conn === 'checking'}
          offline={s.conn === 'offline'}
          userName={s.accountEmail ?? '未登录'}
          userSub={s.accountEmail
            ? '本机账号 · 数据在本机'
            : s.conn === 'online'
              ? `本地模式 · v${s.health?.version ?? ''}`
              : s.conn === 'checking' ? '正在连接本地服务…' : '本地服务未连接'}
          teamActive={!!s.team}
          drawerOpen={drawer === 'left'}
          generatingId={s.generatingId}
          onNew={() => { setDrawer(null); void s.newSession(); }}
          onSelect={(id) => { setDrawer(null); void s.selectSession(id); }}
          onOpenPanel={(panel) => { setDrawer(null); s.setPanel(panel); }}
          onOpenSettings={() => { setDrawer(null); s.setSettingsOpen(true); }}
          selectedIds={selectedIds}
          onSelectionChange={setSelectedIds}
          onShareSelected={() => void shareSelected(selectedIds)}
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
        <section id="center">
          <ChatView
            key={session?.id ?? 'none'}
            messages={session?.messages ?? []}
            ctx={ctx}
            onMessageAction={(i, action) => {
              const msgs = session?.messages ?? [];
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
              setInsertRequest({ text: `@文件：${rel} `, nonce: Date.now() });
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
            busy={s.busy}
            onStop={s.stopGeneration}
            onSend={s.sendMessage}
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
            onPermissionChange={s.setPermission}
            onModelChange={(id) => { s.setModel(id); s.showNotice(`已切换模型：${id}`); }}
            onEffortChange={s.setEffort}
            sendKey={s.prefs.sendKey}
            approval={s.prefs.approval}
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
          nodes={nodes}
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
            setInsertRequest({ text: `@文件：${rel} `, nonce: Date.now() });
            s.showNotice(`已把 @文件：${rel} 放进输入框，发送时展开文件内容`);
          }}
        />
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
      {hubOpen && (
        <AgentHub onClose={() => setHubOpen(false)}
          onInsert={(text) => setInsertRequest({ text, nonce: Date.now() })} />
      )}
      {/* 首次引导只给新用户（无对话）；老用户在设置→通用选，不打扰 */}
      {!s.domainsChosen && !s.loading && s.conn === 'online' && s.sessions.length === 0 && (
        <DomainOnboarding onDone={(ids) => {
          s.setDomains(ids);
          if (ids.length) s.showNotice(`已选领域：${ids.map(domainName).join('、')}，知识库已启用`);
        }} />
      )}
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

      {visitedPanels.size > 0 && (
        <div
          className="mask show" hidden={!s.panel} aria-hidden={!s.panel}
          onClick={() => s.setPanel(null)}
        >
          <div className="modal panel-modal" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center' }}>
              <h2 style={{ flex: 1 }}>
                {s.panel === 'team' ? '团队协作'
                  : s.panel === 'plugins' ? '插件' : '多智能体协同'}
              </h2>
              <button
                className="set-close" aria-label="关闭"
                onClick={() => s.setPanel(null)}
              >{IconClose}</button>
            </div>
            {visitedPanels.has('team') && (
              <div className="panel-page" hidden={s.panel !== 'team'}><TeamPanel /></div>
            )}
            {visitedPanels.has('plugins') && (
              <div className="panel-page" hidden={s.panel !== 'plugins'}><PluginsPanel /></div>
            )}
            {visitedPanels.has('multi') && (
              <div className="panel-page" hidden={s.panel !== 'multi'}><MultiPanel /></div>
            )}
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
                  `排序刷新失败：${e instanceof Error ? e.message : String(e)}`));
            }}><span className="ic">{IconSort}</span>自动排序（实验）</button>
            <button className="danger" onClick={() => { closeCtxMenu(); setDeleteId(menuSession.id); }}>
              <span className="ic">{IconTrash}</span>彻底删除对话（删除所有产物）
            </button>
            <hr />
            <button onClick={() => { closeCtxMenu(); void s.toggleArchive(menuSession.id); }}>
              <span className="ic">{IconArchive}</span>{menuSession.archived ? '取消归档' : '归档会话'}
              <kbd>Ctrl + Shift + A</kbd>
            </button>
          </div>
        </>
      )}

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
            <button onClick={() => {
              closeBulkMenu();
              const ids = selectedIds.filter((id) =>
                !s.sessions.find((x) => x.id === id)?.archived);
              if (!ids.length) {
                s.showNotice('已选对话都已归档，不用重复归档');
                return;
              }
              void (async () => {
                for (const id of ids) await s.toggleArchive(id);
                setSelectedIds([]);
                s.showNotice(`已批量归档 ${ids.length} 个对话`);
              })();
            }}>
              <span className="ic">{IconArchive}</span>批量归档
            </button>
            <button className="danger" onClick={() => {
              closeBulkMenu(); setBulkDelete(true);
            }}>
              <span className="ic">{IconTrash}</span>批量删除（{selectedIds.length} 个）
            </button>
            <hr />
            <button onClick={() => { closeBulkMenu(); setSelectedIds([]); }}>
              <span className="ic">{IconArchive}</span>取消多选<kbd>Esc</kbd>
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
        onClick={s.notice ? s.dismissNotice : undefined}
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
