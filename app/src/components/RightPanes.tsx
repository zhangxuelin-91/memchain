// 右栏 文件/轨迹/任务/预览 页签（真数据）：
// 文件 = sidecar /api/files/list|read 浏览工作区（权限档由 sidecar 控，
// 读不到明说原因）；轨迹 = 本会话消息/记忆沉淀/子对话的真实时间线；
// 任务 = 自动化任务存 sidecar kv（调度执行未接，界面明说）+ 子对话任务；
// 预览 = 网址 iframe 或本地选文件（图片/PDF/HTML/文本）直接看。
import { useCallback, useEffect, useRef, useState } from 'react';
import * as api from '../lib/api';
import { fmtSize } from '../lib/compose';
import type { FileEntry, TaskItem } from '../lib/types';
import { useActiveSession, useAppStore } from '../store/useAppStore';
import { IconChain, IconChevronR, IconFile } from './icons';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const joinPath = (dir: string, name: string) =>
  `${dir.replace(/[\\/]+$/, '')}/${name}`;
const parentPath = (p: string) => {
  const cut = p.replace(/[\\/]+$/, '');
  const i = Math.max(cut.lastIndexOf('/'), cut.lastIndexOf('\\'));
  return i > 0 ? cut.slice(0, i) : cut;
};
const fmtTime = (t?: number) => (t
  ? new Date(t).toLocaleString('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  })
  : '');

// ---------------- 文件 ----------------

export function FilesPane({ onMentionFile }: {
  onMentionFile?: (relPath: string) => void;
}) {
  const s = useAppStore();
  const session = useActiveSession();
  const root = session?.workPath || s.health?.workspace || '';
  const [path, setPath] = useState<string | null>(null);
  const [files, setFiles] = useState<FileEntry[] | null>(null);
  const [workspace, setWorkspace] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<
    { name: string; rel: string; content: string; size: number } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (dir?: string) => {
    setBusy(true);
    try {
      const d = await api.listFiles(dir || undefined);
      setPath(d.path);
      setWorkspace(d.workspace);
      setFiles(d.files);
      setError(null);
    } catch (e) {
      setError(errText(e));
      setFiles(null);
    } finally { setBusy(false); }
  }, []);

  useEffect(() => {
    setPreview(null);
    if (s.conn === 'online') void load(root || undefined);
    // 会话切换/工作路径变化时回到其根目录
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, s.conn]);

  if (s.conn !== 'online') {
    return (
      <div className="empty"><div className="ring-lg" />
        本地服务未连接<br />文件在本地工作区，连上 sidecar 后浏览
      </div>
    );
  }
  if (preview) {
    return (
      <div className="file-pane">
        <div className="file-bar">
          <button className="chip-btn" onClick={() => setPreview(null)}>← 返回</button>
          <b title={preview.rel}>{preview.name}</b>
          <span>{fmtSize(preview.size)}</span>
        </div>
        <pre className="file-preview">{preview.content.slice(0, 100_000)}</pre>
        {preview.content.length > 100_000 && (
          <p className="mp-intro">只显示前 100K 字符，全文引用到对话时同样截断。</p>
        )}
        <button
          className="btn primary" style={{ width: '100%' }}
          onClick={() => onMentionFile?.(preview.rel)}
        >引用到对话（@文件）</button>
      </div>
    );
  }
  const relOf = (abs: string) => (workspace && abs.startsWith(workspace)
    ? abs.slice(workspace.length).replace(/^[\\/]+/, '') : abs);
  const openFile = async (f: FileEntry) => {
    if (!path) return;
    const abs = joinPath(path, f.name);
    if (f.dir) { void load(abs); return; }
    setBusy(true);
    try {
      const d = await api.readFile(abs);
      setPreview({
        name: f.name, rel: relOf(abs), content: d.content, size: d.size,
      });
      setError(null);
    } catch (e) {
      setError(`「${f.name}」读不了：${errText(e)}`);
    } finally { setBusy(false); }
  };

  return (
    <div className="file-pane">
      <div className="file-bar">
        <button
          className="chip-btn" disabled={!path || path === workspace}
          onClick={() => path && void load(parentPath(path))}
        >↑ 上级</button>
        <b title={path ?? ''}>{path ? (relOf(path) || '工作区根目录') : '工作区'}</b>
        <button className="chip-btn" disabled={busy}
          onClick={() => void load(path ?? undefined)}>
          {busy ? '读取中…' : '刷新'}
        </button>
      </div>
      {session?.workPath && (
        <p className="mp-intro">本对话工作路径：{session.workPath}</p>
      )}
      {error && <div className="form-err" role="alert">{error}</div>}
      {files === null && !error && <p className="mp-intro">正在读取工作区文件…</p>}
      {files?.length === 0 && (
        <div className="empty"><div className="ring-lg" />
          这个目录是空的<br />对话附件与产生的文件会出现在这里
        </div>
      )}
      {files?.map((f) => (
        <button
          key={f.name} className="file-row" disabled={busy}
          onClick={() => void openFile(f)}
        >
          <span className="file-ic">{f.dir ? IconChevronR : IconFile}</span>
          <span className="file-name">{f.name}</span>
          <small>{f.dir ? '文件夹' : fmtSize(f.size)}
            {f.mtime ? ` · ${fmtTime(f.mtime)}` : ''}</small>
        </button>
      ))}
    </div>
  );
}

// ---------------- 轨迹 ----------------

interface TrajEvent {
  at: number; kind: 'user' | 'assistant' | 'node' | 'child';
  title: string; sub: string; nodeId?: string; sessionId?: string;
}

export function TrajectoryPane() {
  const s = useAppStore();
  const session = useActiveSession();
  if (!session) {
    return (
      <div className="empty"><div className="ring-lg" />
        暂无执行轨迹<br />选中一个对话后，这里按时间列出消息、记忆沉淀与子对话
      </div>
    );
  }
  const events: TrajEvent[] = [
    ...session.messages.map((m, i) => ({
      at: m.created ?? session.created + i,
      kind: m.role,
      title: m.role === 'user' ? '发送消息' : '模型回复',
      sub: m.text.replace(/\s+/g, ' ').slice(0, 60),
    })),
    ...session.nodes.map((n) => ({
      at: n.created, kind: 'node' as const,
      title: `记忆沉淀 · ${n.kind}`, sub: n.title, nodeId: n.id,
    })),
    ...s.sessions.filter((x) => x.parent === session.id).map((x) => ({
      at: x.created, kind: 'child' as const,
      title: '子对话', sub: x.title, sessionId: x.id,
    })),
  ].sort((a, b) => b.at - a.at).slice(0, 100);

  if (!events.length) {
    return (
      <div className="empty"><div className="ring-lg" />
        暂无执行轨迹<br />发消息、沉淀记忆、开子对话后会出现在这里
      </div>
    );
  }
  const ICON = { user: '我', assistant: '忆', node: IconChain, child: '›' } as const;
  return (
    <div>
      <p className="mp-intro">
        本对话真实轨迹：消息、记忆沉淀、子对话（最新在上，共 {events.length} 条）。
      </p>
      {events.map((ev, i) => (
        <button
          key={`${ev.at}-${i}`} className="traj-row"
          onClick={() => {
            if (ev.nodeId) { s.selectNode(ev.nodeId); s.setConsoleOpen(true); }
            else if (ev.sessionId) void s.selectSession(ev.sessionId);
          }}
        >
          <span className={`traj-ic ${ev.kind}`}>{ICON[ev.kind]}</span>
          <span className="traj-main">
            <b>{ev.title}</b>
            <small>{ev.sub}</small>
          </span>
          <time>{fmtTime(ev.at)}</time>
        </button>
      ))}
    </div>
  );
}

// ---------------- 任务 ----------------

export function TasksPane() {
  const s = useAppStore();
  const session = useActiveSession();
  const [tasks, setTasks] = useState<TaskItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [title, setTitle] = useState('');
  const [rule, setRule] = useState('每天 9:00');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (s.conn !== 'online') return;
    api.listTasks().then(setTasks)
      .catch((e) => setError(`任务没读出来：${errText(e)}`));
  }, [s.conn]);

  const persist = async (next: TaskItem[]) => {
    setBusy(true);
    try {
      setTasks(await api.saveTasks(next));
      setError(null);
      return true;
    } catch (e) {
      setError(`任务没保存：${errText(e)}`);
      return false;
    } finally { setBusy(false); }
  };
  const add = async () => {
    if (!title.trim()) { setError('先填任务内容'); return; }
    if (!rule.trim()) { setError('先填触发规则，如「每天 9:00」'); return; }
    const ok = await persist([...(tasks ?? []), {
      id: `task-${Date.now().toString(36)}`, title: title.trim(),
      rule: rule.trim(), enabled: true, createdAt: Date.now(),
    }]);
    if (ok) { setTitle(''); s.showNotice('自动化任务已保存'); }
  };

  const children = session
    ? s.sessions.filter((x) => x.parent === session.id) : [];

  if (s.conn !== 'online') {
    return (
      <div className="empty"><div className="ring-lg" />
        本地服务未连接<br />任务保存在本地服务里，连上 sidecar 后管理
      </div>
    );
  }
  return (
    <div>
      <div className="mp-field">
        <label>新建自动化任务</label>
        <input
          value={title} placeholder="任务内容，如：提醒我复习记忆链"
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') void add(); }}
        />
      </div>
      <div className="mp-field">
        <label>触发规则</label>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            style={{ flex: 1 }} value={rule} placeholder="每天 9:00 / 每周一 9:00"
            onChange={(e) => setRule(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void add(); }}
          />
          <button className="btn primary" disabled={busy} onClick={() => void add()}>
            ＋ 创建
          </button>
        </div>
      </div>
      <p className="mp-intro">
        任务保存在本地服务、重启不丢；到点自动执行的调度器还没接，
        现在不会自动触发——接上后这里的任务直接生效。
      </p>
      {error && <div className="form-err" role="alert">{error}</div>}
      {tasks === null && !error && <p className="mp-intro">正在读取任务…</p>}
      {tasks?.length === 0 && (
        <div className="empty">暂无自动化任务<br />定时提醒与周期任务会出现在这里</div>
      )}
      {tasks?.map((t) => (
        <div className="task-item" key={t.id}>
          <b>⏰ {t.title}</b>
          <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 4 }}>
            {t.rule} · {t.enabled ? '已启用' : '已停用'} · 建于 {fmtTime(t.createdAt)}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 9 }}>
            <button
              className="chip-btn" disabled={busy}
              onClick={() => void persist((tasks ?? []).map(
                (x) => (x.id === t.id ? { ...x, enabled: !x.enabled } : x)))}
            >{t.enabled ? '停用' : '启用'}</button>
            <button
              className="chip-btn" style={{ color: '#c62f3b' }} disabled={busy}
              onClick={() => void persist(
                (tasks ?? []).filter((x) => x.id !== t.id))}
            >删除</button>
          </div>
        </div>
      ))}
      {children.length > 0 && (
        <>
          <div className="sec-title">子对话任务（{children.length}）</div>
          {children.map((c) => (
            <button
              key={c.id} className="traj-row"
              onClick={() => void s.selectSession(c.id)}
            >
              <span className="traj-ic child">›</span>
              <span className="traj-main">
                <b>{c.title}</b>
                <small>{c.goal ? `目标：${c.goal}` : '未设目标'} · 更新于 {fmtTime(c.updated)}</small>
              </span>
            </button>
          ))}
        </>
      )}
    </div>
  );
}

// ---------------- 预览 ----------------

export function PreviewPane() {
  const [url, setUrl] = useState('');
  const [view, setView] = useState<
    { name: string; kind: 'url' | 'image' | 'frame' | 'text'; src: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const objectUrl = useRef<string | null>(null);

  const clearObjectUrl = () => {
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = null;
  };
  const go = () => {
    const v = url.trim();
    if (!v) return;
    clearObjectUrl();
    setView({
      name: v, kind: 'url',
      src: /^https?:\/\//.test(v) ? v : `https://${v}`,
    });
  };
  const pick = async (f: File) => {
    clearObjectUrl();
    if (f.type.startsWith('image/')) {
      objectUrl.current = URL.createObjectURL(f);
      setView({ name: f.name, kind: 'image', src: objectUrl.current });
    } else if (f.type === 'application/pdf' || f.type === 'text/html') {
      objectUrl.current = URL.createObjectURL(f);
      setView({ name: f.name, kind: 'frame', src: objectUrl.current });
    } else {
      setView({ name: f.name, kind: 'text', src: (await f.text()).slice(0, 200_000) });
    }
  };

  if (view) {
    return (
      <div className="preview-pane">
        <div className="file-bar">
          <button
            className="chip-btn"
            onClick={() => { clearObjectUrl(); setView(null); }}
          >← 返回</button>
          <b title={view.name}>{view.name}</b>
        </div>
        {view.kind === 'image' && (
          <img className="preview-img" src={view.src} alt={view.name} />
        )}
        {(view.kind === 'url' || view.kind === 'frame') && (
          <iframe
            title="预览" src={view.src}
            sandbox="allow-scripts allow-same-origin allow-forms"
          />
        )}
        {view.kind === 'text' && <pre className="file-preview">{view.src}</pre>}
        {view.kind === 'url' && (
          <p className="mp-intro">部分站点禁止内嵌，空白时在浏览器打开该网址。</p>
        )}
      </div>
    );
  }
  return (
    <div className="preview-pane">
      <div className="preview-bar">
        <input
          placeholder="输入网址直接看，如 example.com" value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') go(); }}
        />
        <button className="btn-line" onClick={go}>打开</button>
      </div>
      <button
        className="btn primary" style={{ width: '100%' }}
        onClick={() => fileRef.current?.click()}
      >选择文件预览</button>
      <input
        ref={fileRef} type="file" hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void pick(f);
        }}
      />
      <div className="empty"><div className="ring-lg" />
        暂无预览<br />图片、文本、HTML、PDF 选完直接预览，网页输入网址打开
      </div>
    </div>
  );
}
