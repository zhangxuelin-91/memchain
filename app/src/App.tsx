// 三栏组装：顶栏 + Sidebar / ChatView+Composer / RightPanel，
// ChainConsole 全屏覆盖，SettingsModal 弹窗。数据走 zustand 真数据主链路
// （store/useAppStore → lib/api → sidecar），黑白 UI 与窗口圆点保持原样。
import { useEffect, useState } from 'react';
import TrafficLights from './components/TrafficLights';
import Sidebar from './components/Sidebar';
import ChatView from './components/ChatView';
import Composer from './components/Composer';
import RightPanel from './components/RightPanel';
import ChainConsole from './components/ChainConsole';
import SettingsModal from './components/SettingsModal';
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
  | { kind: 'rename'; sessionId: string; initial: string };

export default function App() {
  const s = useAppStore();
  const session = useActiveSession();
  const nodes = (session?.nodes ?? []).filter((n) => !n.kind.includes('起点'));
  const [ctxMenu, setCtxMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [textDlg, setTextDlg] = useState<TextDlg | null>(null);
  const [dlgText, setDlgText] = useState('');
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [confirmFull, setConfirmFull] = useState(false);

  useEffect(() => { void s.init(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Tauri 壳内才显示红黄绿圆点与边缘缩放（CSS 以 body.mc-tauri 为开关）
  useEffect(() => {
    if (isTauri()) document.body.classList.add('mc-tauri');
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
    else void s.renameSession(textDlg.sessionId, dlgText);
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
    models: (
      <>
        <h3>模型</h3>
        <p style={{ color: 'var(--muted)', fontSize: 13, lineHeight: 1.7 }}>
          当前：<b style={{ color: 'var(--ink)' }}>{slotModelName(s.modelId)}</b>
          {s.modelId ? `（${s.modelId}）` : '，在下方或输入框下方选择'}
        </p>
        {s.providers.length === 0 && (
          <div className="empty"><div className="ring-lg" />
            还没有已保存的提供商<br />
            添加提供商的表单本阶段还没接进来，先在现行版本设置 → 模型里添加，
            添加后这里会列出来并可直接选用
          </div>
        )}
        {s.providers.map((p) => (
          <div className="provider-card" key={p.id}>
            <b>{p.name}</b>
            <p style={{ color: 'var(--muted)', fontSize: 12, margin: '4px 0 10px' }}>
              {p.baseUrl || '内置地址'}{p.keyTail ? ` · 密钥 ${p.keyTail}` : ' · 未存密钥'}
            </p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              {p.models.length === 0 && <span style={{ color: 'var(--muted)', fontSize: 12 }}>未保存模型列表</span>}
              {p.models.map((m) => {
                const slot = `${p.id} / ${m}`;
                return (
                  <button
                    key={slot}
                    className={`chip-btn${s.modelId === slot ? ' on' : ''}`}
                    onClick={() => { s.setModel(slot); s.showNotice(`已切换模型：${slot}`); }}
                  >{m}{s.modelId === slot ? ' ✓' : ''}</button>
                );
              })}
            </div>
          </div>
        ))}
      </>
    ),
    account: (
      <>
        <h3>账号</h3>
        <div className="empty"><div className="ring-lg" />
          注册 / 登录本阶段还没接进来<br />现在是本地模式，对话与记忆都保存在本机
        </div>
      </>
    ),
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
        <div className="empty"><div className="ring-lg" />
          插件 / MCP / Skill 管理本阶段还没接进来
        </div>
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
          title={s.conn === 'online' ? '选择模型' : '本地服务未连接'}
          onClick={() => { s.setSettingsSection('models'); s.setSettingsOpen(true); }}
        >
          <span className="dot" style={s.conn === 'online' ? undefined : { opacity: 0.3 }} />
          <span className="pname">{slotModelName(s.modelId)}</span>
          <span className="chev">▾</span>
        </button>
        <button
          className="icon-btn" aria-label="记忆"
          onClick={() => {
            if (s.activeId) void s.selectSession(s.activeId);
            s.setConsoleOpen(true);
          }}
        >⛓</button>
        <button className="icon-btn" aria-label="昼夜" onClick={s.toggleTheme}>◐</button>
      </header>
      <main>
        <Sidebar
          sessions={s.sessions}
          activeId={s.activeId}
          loading={s.loading || s.conn === 'checking'}
          offline={s.conn === 'offline'}
          userSub={s.conn === 'online'
            ? `本地模式 · v${s.health?.version ?? ''}`
            : s.conn === 'checking' ? '正在连接本地服务…' : '本地服务未连接'}
          onNew={() => void s.newSession()}
          onSelect={(id) => void s.selectSession(id)}
          onOpenPanel={(panel) => s.showNotice(
            `「${panel === 'team' ? '团队协作' : panel === 'plugins' ? '插件' : '多智能体协同'}」本阶段还没接进来，主链路先行。`)}
          onOpenSettings={() => s.setSettingsOpen(true)}
          onContextMenu={(id, e) => {
            e.preventDefault();
            setCtxMenu({
              id,
              x: Math.min(e.clientX, innerWidth - 284),
              y: Math.min(e.clientY, innerHeight - 240),
            });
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
                if (lastUser) s.sendMessage(lastUser.text);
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
            onRollback={() => s.showNotice('回退本阶段还没接进来。')}
            onAttach={() => s.showNotice('附件本阶段还没接进来，先发文字消息。')}
            onVoice={() => s.showNotice('语音输入本阶段还没接进来，可用输入法自带语音输入。')}
            onSetGoal={() => {
              if (!session) { s.showNotice('先新建或选中一个对话，再设定目标。'); return; }
              openTextDlg({ kind: 'goal', initial: session.goal ?? '' });
            }}
            onPermissionChange={s.setPermission}
            onPromptOptChange={s.setPromptOpt}
            onModelChange={(id) => { s.setModel(id); s.showNotice(`已切换模型：${id}`); }}
            onEffortChange={s.setEffort}
          />
        </section>
        <RightPanel
          tab={s.rightTab}
          nodes={nodes}
          models={s.models}
          selectedNodeId={s.selectedNodeId}
          slcLabel={s.slc ? fmtTok(slcUsed(s.slc)) : undefined}
          onTabChange={s.setRightTab}
          onSelectNode={s.selectNode}
          onSemanticEdit={s.semanticEdit}
        />
      </main>
      {s.consoleOpen && (
        <ChainConsole
          nodes={nodes}
          models={s.models}
          selectedId={s.selectedNodeId}
          onBack={() => s.setConsoleOpen(false)}
          onSelectNode={s.selectNode}
          onSemanticEdit={s.semanticEdit}
          onExportSnapshot={() => s.showNotice('Snapshot 导出本阶段还没接进来。')}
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

      {ctxMenu && menuSession && (
        <>
          <div
            style={{ position: 'fixed', inset: 0, zIndex: 89 }}
            onClick={() => setCtxMenu(null)}
            onContextMenu={(e) => { e.preventDefault(); setCtxMenu(null); }}
          />
          <div className="ctxmenu show" style={{ left: ctxMenu.x, top: ctxMenu.y }}>
            <button onClick={() => {
              setCtxMenu(null);
              openTextDlg({ kind: 'rename', sessionId: menuSession.id, initial: menuSession.title });
            }}><span className="ic">✎</span>重命名</button>
            <button onClick={() => { setCtxMenu(null); void s.togglePin(menuSession.id); }}>
              <span className="ic">📌</span>{menuSession.pinned ? '取消置顶' : '置顶'}
            </button>
            <button onClick={() => { setCtxMenu(null); void s.toggleArchive(menuSession.id); }}>
              <span className="ic">🗄</span>{menuSession.archived ? '取消归档' : '归档'}
            </button>
            <hr />
            <button className="danger" onClick={() => { setCtxMenu(null); setDeleteId(menuSession.id); }}>
              <span className="ic">🗑</span>删除对话
            </button>
          </div>
        </>
      )}

      {textDlg && (
        <div className="mc-dlg" onClick={() => setTextDlg(null)}>
          <div className="mc-card" onClick={(e) => e.stopPropagation()}>
            <h3>{textDlg.kind === 'goal' ? '设定本对话目标' : '重命名对话'}</h3>
            <input
              autoFocus value={dlgText}
              placeholder={textDlg.kind === 'goal' ? '如：把记忆检索做到可验收' : '对话标题'}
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

      <div className={`toast${s.notice ? ' show' : ''}`} role="status">{s.notice ?? ''}</div>
    </>
  );
}
