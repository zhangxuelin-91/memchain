// 三栏组装：顶栏 + Sidebar / ChatView+Composer / RightPanel，
// ChainConsole 全屏覆盖，SettingsModal 弹窗。数据走 zustand 真数据主链路
// （store/useAppStore → lib/api → sidecar），黑白 UI 与窗口圆点保持原样。
import { useEffect, useState } from 'react';
import TrafficLights from './components/TrafficLights';
import Sidebar from './components/Sidebar';
import ChatView from './components/ChatView';
import Composer from './components/Composer';
import RightPanel from './components/RightPanel';
import ChainConsole, { NodeTableModal } from './components/ChainConsole';
import { IconChain } from './components/icons';
import * as api from './lib/api';
import SettingsModal from './components/SettingsModal';
import ProviderSettings from './components/ProviderSettings';
import AccountSettings from './components/AccountSettings';
import PluginsPanel from './components/PluginsPanel';
import TeamPanel from './components/TeamPanel';
import MultiPanel from './components/MultiPanel';
import { useActiveSession, useAppStore } from './store/useAppStore';
import { isTauri, startResize } from './lib/window';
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
  | { kind: 'goal'; initial: string }
  | { kind: 'rename'; sessionId: string; initial: string }
  | { kind: 'workpath'; sessionId: string; initial: string }
  | { kind: 'scope-mcp' | 'scope-skills'; sessionId: string; initial: string };

const DLG_TITLE: Record<TextDlg['kind'], string> = {
  goal: '设定本对话目标', rename: '重命名对话', workpath: '工作路径',
  'scope-mcp': 'MCP 作用域（逗号分隔，留空为不启用）',
  'scope-skills': 'Skill 作用域（逗号分隔，留空为不启用）',
};

/** 关于页：检查更新/通道/更新源（sidecar /api/update/*，单文件同口径） */
function UpdateRows() {
  const s = useAppStore();
  const [busy, setBusy] = useState(false);
  const [channel, setChannel] = useState(s.health?.channel ?? 'stable');
  const [repo, setRepo] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);
  const check = async () => {
    setBusy(true);
    try {
      const d = await api.checkUpdate();
      if (d.channel) setChannel(d.channel);
      if (d.hasUpdate) setConfirm(d.latest ?? '');
      else s.showNotice(d.hint || `已是最新版 ${d.current}`);
    } catch {
      s.showNotice('预览版没有本地服务，软件版里可检查更新');
    } finally { setBusy(false); }
  };
  return (
    <>
      <div className="set-row">
        <div className="info"><b>检查更新</b><p>发现新版自动下载更新，数据保留</p></div>
        <button className="btn btn-line" disabled={busy} onClick={() => void check()}>
          {busy ? '检查中…' : '检查'}
        </button>
      </div>
      <div className="set-row">
        <div className="info"><b>更新通道</b><p>调试：10 秒轮询实时更新；正式：30 分钟轮询</p></div>
        <select
          className="model-sel" value={channel}
          onChange={(e) => {
            setChannel(e.target.value);
            api.setUpdateChannel({ channel: e.target.value })
              .then((hint) => s.showNotice(hint || '通道已切换'))
              .catch(() => s.showNotice('预览版没有本地服务，软件版里可切换通道'));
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
          />
          <button
            className="btn btn-line"
            onClick={() => {
              if (!repo.trim()) { s.showNotice('先填仓库名，如 用户名/memchain'); return; }
              api.setUpdateChannel({ repo: repo.trim() })
                .then(() => s.showNotice('更新源已保存，正在检查新版'))
                .catch(() => s.showNotice('预览版没有本地服务，软件版里可设置更新源'));
            }}
          >保存</button>
        </span>
      </div>
      {confirm !== null && (
        <div className="mc-dlg">
          <div className="mc-card">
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
  const [dlgText, setDlgText] = useState('');
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [confirmFull, setConfirmFull] = useState(false);
  const [tableId, setTableId] = useState<string | null>(null);
  const [insertRequest, setInsertRequest] = useState<
    { text: string; nonce: number } | null>(null);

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
      if ((e.ctrlKey || e.metaKey) && ['r', 'p', 's', 'u'].includes(k)) e.preventDefault();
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
  const submitTextDlg = () => {
    if (!textDlg) return;
    if (textDlg.kind === 'goal') void s.setGoal(dlgText.trim());
    else if (textDlg.kind === 'rename') void s.renameSession(textDlg.sessionId, dlgText);
    else if (textDlg.kind === 'workpath') void s.setWorkPath(textDlg.sessionId, dlgText.trim());
    else {
      s.setScope(textDlg.sessionId,
        textDlg.kind === 'scope-mcp' ? 'mcp' : 'skills',
        dlgText.split(/[,，]/).map((x) => x.trim()).filter(Boolean));
    }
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
        <div className="set-row">
          <div className="info"><b>提示词优化</b><p>开启后发送前自动提炼成明确需求（有模型走大模型，无模型本地规则并标注）</p></div>
          <button
            className={`switch${s.promptOpt ? ' on' : ''}`} aria-label="提示词优化开关"
            onClick={() => s.setPromptOpt(!s.promptOpt)}
          />
        </div>
        <div className="set-row">
          <div className="info"><b>本地服务</b>
            <p>{s.conn === 'online'
              ? `已连接 · 版本 ${s.health?.version ?? ''} · 记忆引擎 ${s.health?.core ? 'Rust 核心' : 'JS（Rust 核心未就绪）'}`
              : s.conn === 'checking' ? '正在连接…'
              : '未连接：确认忆链本地服务（sidecar）已启动后刷新页面'}</p></div>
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
              <b>{PERMISSION_LABELS[mode].slice(0, -2)}</b>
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
        <p style={{ color: 'var(--muted)', fontSize: 12, lineHeight: 1.7 }}>
          权限档保存在本地服务里，由它执行文件与命令的边界，不是界面摆设。
        </p>
      </>
    ),
    plugins: (
      <>
        <h3>连接器</h3>
        <PluginsPanel />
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
      <TrafficLights />
      {RESIZE_DIRS.map((d) => (
        <div
          key={d} className={`mc-rsz ${d}`}
          onMouseDown={(e) => { e.preventDefault(); startResize(RESIZE_NAME[d]); }}
        />
      ))}
      <header>
        <div className="logo">
          <div>
            <div className="name">Mem<span className="gray">Cha<span className="idot">ı</span>n</span></div>
            <div className="sub">忆链 · 换模型，不换记忆</div>
          </div>
        </div>
        <div className="spacer" />
        <button
          className="pill" id="modelPill"
          title={s.multi.enabled ? '多智能体协同已开启，点开调整'
            : s.conn === 'online' ? '选择模型' : '本地服务未连接'}
          onClick={() => {
            if (s.multi.enabled) s.setPanel('multi');
            else { s.setSettingsSection('models'); s.setSettingsOpen(true); }
          }}
        >
          <span className="dot" style={s.conn === 'online' ? undefined : { opacity: 0.3 }} />
          <span className="pname">
            {s.multi.enabled ? '多智能体协同' : slotModelName(s.modelId)}
          </span>
          <span className="chev">▾</span>
        </button>
        <button
          className="icon-btn" aria-label="记忆"
          onClick={() => {
            if (s.activeId) void s.selectSession(s.activeId);
            s.setConsoleOpen(true);
          }}
        >{IconChain}</button>
        <button className="icon-btn" aria-label="昼夜" onClick={s.toggleTheme}>◐</button>
      </header>
      <main>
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
          onNew={() => void s.newSession()}
          onSelect={(id) => void s.selectSession(id)}
          onOpenPanel={(panel) => s.setPanel(panel)}
          onOpenSettings={() => s.setSettingsOpen(true)}
          onContextMenu={(id, e) => {
            e.preventDefault();
            setCtxMenu({
              id,
              x: Math.min(e.clientX, innerWidth - 284),
              y: Math.min(e.clientY, innerHeight - 520),
            });
          }}
          onAltSelect={(id) => {
            void s.selectSession(id);
            s.setConsoleOpen(true);
          }}
        />
        <section id="center">
          <ChatView
            messages={session?.messages ?? []}
            ctx={ctx}
            onMessageAction={(i, action) => {
              const msgs = session?.messages ?? [];
              if (action === 'copy') {
                navigator.clipboard?.writeText(msgs[i]?.text ?? '')
                  .then(() => s.showNotice('已复制'))
                  .catch(() => s.showNotice('复制失败，手动选中文字复制吧'));
              } else {
                const lastUser = [...msgs.slice(0, i)].reverse()
                  .find((m) => m.role === 'user');
                if (lastUser) {
                  s.sendMessage(lastUser.text
                    .split(/\n\n(?=【(?:附件|引用|图片附件)：)/)[0]);
                }
                else s.showNotice('这条回复前面没有可重试的用户消息');
              }
            }}
          />
          <Composer
            goal={session?.goal}
            permission={s.permission}
            promptOpt={s.promptOpt}
            models={s.models}
            modelId={s.modelId}
            effort={s.effort}
            busy={s.busy}
            onSend={s.sendMessage}
            onRollback={s.rollbackLast}
            mentionItems={[
              ...s.sessions.filter((x) => !x.archived).slice(0, 12).map((x) => ({
                kind: 'session' as const, label: x.title, ref: x.id,
                hint: x.id === s.activeId ? '当前对话' : undefined,
              })),
              ...nodes.slice(0, 12).map((n) => ({
                kind: 'node' as const, label: n.title, ref: n.id, hint: n.kind,
              })),
            ]}
            onLoadFileMentions={async () => {
              const d = await api.listFiles();
              return d.files.filter((f) => !f.dir).slice(0, 30).map((f) => ({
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
            onPromptOptChange={s.setPromptOpt}
            onModelChange={(id) => { s.setModel(id); s.showNotice(`已切换模型：${id}`); }}
            onEffortChange={s.setEffort}
            voiceSessionId={s.activeId}
            voiceOnline={s.conn === 'online'}
            voiceContext={session
              ? `${session.title}\n${session.messages.slice(-8)
                .map((m) => m.text).join('\n').slice(-1500)}`
              : ''}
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
          nodes={nodes}
          models={s.models}
          selectedNodeId={s.selectedNodeId}
          slcLabel={s.slc ? fmtTok(slcUsed(s.slc)) : undefined}
          scope={s.activeId && s.scopes[s.activeId]
            ? [
              ...s.scopes[s.activeId].mcp.map((name) => ({
                name, desc: 'MCP 作用域（本会话）', on: true,
              })),
              ...s.scopes[s.activeId].skills.map((name) => ({
                name, desc: 'Skill 作用域（本会话）', on: true,
              })),
            ]
            : undefined}
          onTabChange={s.setRightTab}
          onSelectNode={s.selectNode}
          onSemanticEdit={s.semanticEdit}
          onMentionFile={(rel) => {
            setInsertRequest({ text: `@文件：${rel} `, nonce: Date.now() });
            s.showNotice(`已把 @文件：${rel} 放进输入框，发送时展开文件内容`);
          }}
        />
      </main>
      {s.consoleOpen && (
        <ChainConsole
          nodes={nodes}
          models={s.models}
          selectedId={s.selectedNodeId}
          sessionTitle={session?.title}
          goal={session?.goal}
          onBack={() => s.setConsoleOpen(false)}
          onSelectNode={s.selectNode}
          onSemanticEdit={s.semanticEdit}
          onCreateNode={s.createNode}
          onUpdateNode={s.updateNode}
          onDeleteNode={s.deleteNode}
          onExportSnapshot={() => {
            const blob = new Blob([JSON.stringify({
              app: '忆链 MemChain', exportedAt: new Date().toISOString(),
              session: session
                ? { id: session.id, title: session.title, goal: session.goal }
                : null,
              nodes,
            }, null, 2)], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = 'memchain-snapshot.json';
            a.click();
            URL.revokeObjectURL(a.href);
            s.showNotice(`Snapshot 已导出（${nodes.length} 个记忆节点）`);
          }}
        />
      )}
      <SettingsModal
        open={s.settingsOpen}
        section={s.settingsSection}
        onSectionChange={s.setSettingsSection}
        onClose={() => s.setSettingsOpen(false)}
        onOpenConfig={() => s.showNotice('打开配置文件本阶段还没接进来。')}
      >
        {settingsChildren}
      </SettingsModal>

      {s.panel && (
        <div className="mask show" onClick={() => s.setPanel(null)}>
          <div className="modal panel-modal" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', alignItems: 'center' }}>
              <h2 style={{ flex: 1 }}>
                {s.panel === 'team' ? '团队协作'
                  : s.panel === 'plugins' ? '插件' : '多智能体协同'}
              </h2>
              <button
                className="set-close" aria-label="关闭"
                onClick={() => s.setPanel(null)}
              >✕</button>
            </div>
            {s.panel === 'team' && <TeamPanel />}
            {s.panel === 'plugins' && <PluginsPanel />}
            {s.panel === 'multi' && <MultiPanel />}
          </div>
        </div>
      )}

      {ctxMenu && menuSession && (
        <>
          <div
            style={{ position: 'fixed', inset: 0, zIndex: 89 }}
            onClick={() => setCtxMenu(null)}
            onContextMenu={(e) => { e.preventDefault(); setCtxMenu(null); }}
          />
          <div className="ctxmenu show" style={{ left: ctxMenu.x, top: ctxMenu.y }}>
            <button onClick={() => { setCtxMenu(null); void s.togglePin(menuSession.id); }}>
              <span className="ic">☆</span>{menuSession.pinned ? '取消置顶' : '置顶会话'}
            </button>
            <button onClick={() => {
              setCtxMenu(null);
              openTextDlg({ kind: 'rename', sessionId: menuSession.id, initial: menuSession.title });
            }}><span className="ic">✎</span>重命名<kbd>Ctrl + Alt + G</kbd></button>
            <hr />
            <button onClick={() => {
              setCtxMenu(null);
              navigator.clipboard?.writeText(menuSession.id)
                .then(() => s.showNotice(`Session ID 已复制：${menuSession.id}`))
                .catch(() => s.showNotice(`Session ID：${menuSession.id}`));
            }}><span className="ic">⧉</span>复制 Session ID</button>
            <button onClick={() => {
              setCtxMenu(null);
              void s.selectSession(menuSession.id);
              s.setConsoleOpen(false);
            }}><span className="ic">↗</span>在应用中打开<kbd>›</kbd></button>
            <button onClick={() => {
              setCtxMenu(null);
              void s.selectSession(menuSession.id);
              s.setConsoleOpen(true);
            }}><span className="ic">⛓</span>记忆图谱（链式）...</button>
            <button onClick={() => {
              setCtxMenu(null);
              void s.newChildSession(menuSession.id);
            }}><span className="ic">＋</span>新建子对话</button>
            <button onClick={() => {
              setCtxMenu(null);
              void s.selectSession(menuSession.id);
              setTableId(menuSession.id);
            }}><span className="ic">▦</span>纵横表</button>
            <button onClick={() => {
              setCtxMenu(null);
              openTextDlg({
                kind: 'scope-mcp', sessionId: menuSession.id,
                initial: (s.scopes[menuSession.id]?.mcp ?? []).join(','),
              });
            }}><span className="ic">◆</span>MCP 作用域...</button>
            <button onClick={() => {
              setCtxMenu(null);
              openTextDlg({
                kind: 'scope-skills', sessionId: menuSession.id,
                initial: (s.scopes[menuSession.id]?.skills ?? []).join(','),
              });
            }}><span className="ic">◆</span>Skill 作用域...</button>
            <button onClick={() => {
              setCtxMenu(null);
              openTextDlg({
                kind: 'workpath', sessionId: menuSession.id,
                initial: menuSession.workPath ?? '',
              });
            }}><span className="ic">▸</span>工作路径...</button>
            <button onClick={() => {
              setCtxMenu(null);
              void s.selectSession(menuSession.id).then(() => s.compactMemory());
              s.setConsoleOpen(true);
            }}><span className="ic">⌕</span>索引本对话并打开图谱</button>
            <button onClick={() => {
              setCtxMenu(null);
              void s.refreshSessions();
              s.showNotice('已按最近更新排序');
            }}><span className="ic">⇅</span>自动排序（实验）</button>
            <button className="danger" onClick={() => { setCtxMenu(null); setDeleteId(menuSession.id); }}>
              <span className="ic">✕</span>彻底删除对话（删除所有产物）
            </button>
            <hr />
            <button onClick={() => { setCtxMenu(null); void s.toggleArchive(menuSession.id); }}>
              <span className="ic">◆</span>{menuSession.archived ? '取消归档' : '归档会话'}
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
              placeholder={textDlg.kind === 'goal' ? '如：把记忆检索做到可验收'
                : textDlg.kind === 'rename' ? '对话标题'
                : textDlg.kind === 'workpath' ? '如：D:\\projects\\memchain（留空清除）'
                : '名称，逗号分隔'}
              onChange={(e) => setDlgText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) submitTextDlg();
                if (e.key === 'Escape') setTextDlg(null);
              }}
            />
            <div className="mc-btns">
              <button className="mc-cancel" onClick={() => setTextDlg(null)}>取消</button>
              <button className="mc-ok" onClick={submitTextDlg}>保存</button>
            </div>
          </div>
        </div>
      )}

      {deleteId && (
        <div className="mc-dlg" onClick={() => setDeleteId(null)}>
          <div className="mc-card" onClick={(e) => e.stopPropagation()}>
            <h3>删除这个对话？它的消息与记忆节点会一并删除，不能恢复。</h3>
            <div className="mc-btns">
              <button className="mc-cancel" onClick={() => setDeleteId(null)}>取消</button>
              <button
                className="mc-danger"
                onClick={() => { const id = deleteId; setDeleteId(null); void s.removeSession(id); }}
              >删除</button>
            </div>
          </div>
        </div>
      )}

      {confirmFull && (
        <div className="mc-dlg">
          <div className="mc-card">
            <h3>开启完全权限？Agent 将可读写任意文件、执行命令且不再逐项询问，误操作可能损坏或泄露数据。请确认你了解风险。</h3>
            <div className="mc-btns">
              <button className="mc-cancel" onClick={() => setConfirmFull(false)}>已取消，权限不变</button>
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
          title={s.sessions.find((x) => x.id === tableId)?.title}
          onClose={() => setTableId(null)}
        />
      )}

      <div className={`toast${s.notice ? ' show' : ''}`} role="status">{s.notice ?? ''}</div>
    </>
  );
}
