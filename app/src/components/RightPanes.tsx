// 右栏 文件/轨迹/任务/预览 页签（真数据）：
// 文件 = sidecar /api/files/list|read 浏览工作区（权限档由 sidecar 控，
// 读不到明说原因）；轨迹 = 只记关键节点（突破/TAG/高分沉淀）+子对话，
// 普通消息与低优先级节点过滤不列；
// 任务 = 自动化任务（core 调度器到点触发提醒）+ 子对话任务；
// 预览 = 网址 iframe 或本地选文件（图片/PDF/HTML/文本）直接看。
import { useCallback, useEffect, useRef, useState } from 'react';
import * as api from '../lib/api';
import { fmtSize } from '../lib/compose';
import type { FileEntry, TaskItem } from '../lib/types';
import { useActiveSession, useAppStore } from '../store/useAppStore';
import { IconChain, IconChevronR, IconClock, IconFile } from './icons';
import { scrubVerbatimText } from '../lib/paths';

const errText = (e: unknown) =>
  scrubVerbatimText(e instanceof Error ? e.message : String(e));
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
    { name: string; rel: string; content: string; size: number;
      image?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const loadSeq = useRef(0);

  const load = useCallback(async (dir?: string) => {
    const seq = ++loadSeq.current;
    setBusy(true);
    try {
      const d = await api.listFiles(dir || undefined);
      if (seq !== loadSeq.current) return; // 旧请求不覆盖新目录
      setPath(d.path);
      setWorkspace(d.workspace);
      setFiles(d.files);
      setError(null);
    } catch (e) {
      if (seq !== loadSeq.current) return;
      setError(errText(e));
      setFiles(null);
    } finally { if (seq === loadSeq.current) setBusy(false); }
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
        本地服务未连接<br />文件在本地工作区，连上本地服务后浏览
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
        {preview.image
          ? <img className="preview-img" src={preview.content} alt={preview.name} />
          : <pre className="file-preview">{preview.content.slice(0, 100_000)}</pre>}
        {!preview.image && preview.content.length > 100_000 && (
          <p className="mp-intro">只显示前 100K 字符，全文引用到对话时同样截断。</p>
        )}
        <button
          className="btn primary" style={{ width: '100%' }}
          onClick={() => onMentionFile?.(preview.rel)}
        >引用到对话（@文件）</button>
      </div>
    );
  }
  // 相对化走 verbatim/斜杠/盘符大小写等价比较：后端给的
  // workspace 与 path 形式不一致时也不能把 \\?\ 绝对路径露出来
  const relOf = (rawAbs: string) => {
    const abs = scrubVerbatimText(rawAbs);
    const ws = scrubVerbatimText(workspace).replace(/[\\/]+$/, '');
    if (!ws) return abs;
    const norm = (x: string) => x.replace(/\\/g, '/');
    const a = norm(abs); const w = norm(ws);
    const win = /^[A-Za-z]:/.test(w) || w.startsWith('//');
    const eq = win
      ? a.toLowerCase().startsWith(w.toLowerCase()) : a.startsWith(w);
    // 前缀后必须是分隔符或结尾，C:\ws2 不能算在 C:\ws 里
    const rest = eq ? a.slice(w.length) : '';
    return eq && (rest === '' || rest.startsWith('/'))
      ? rest.replace(/^\/+/, '') : abs;
  };
  const atWorkspaceRoot = !!path && !!workspace
    && relOf(path) === '' ;
  const openFile = async (f: FileEntry) => {
    if (!path) return;
    const abs = joinPath(path, f.name);
    if (f.dir) { void load(abs); return; }
    const ext = f.name.split('.').pop()?.toLowerCase() ?? '';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico'].includes(ext)) {
      setBusy(true);
      try {
        const url = await api.readFileDataUrl(abs);
        setPreview({ name: f.name, rel: relOf(abs), content: url,
          size: f.size, image: true });
        setError(null);
      } catch (e) {
        setError(`「${f.name}」读不了：${errText(e)}`);
      } finally { setBusy(false); }
      return;
    }
    if (['pdf', 'zip', 'gz', 'tgz', 'exe', 'dll', 'so', 'dylib', 'bin',
      'docx', 'xlsx', 'pptx', 'mp3', 'mp4', 'mov', 'woff', 'woff2', 'ttf']
      .includes(ext)) {
      setError(`「${f.name}」是二进制文件，这里不做文本预览（显示出来也是乱码）；`
        + '需要看内容时到「预览」页选择该文件，或引用到对话让模型处理。');
      return;
    }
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
          className="chip-btn" disabled={busy || !path || atWorkspaceRoot}
          title={atWorkspaceRoot ? '已经在工作区根目录' : '回到上级目录'}
          onClick={() => path && void load(parentPath(path))}
        >↑ 上级</button>
        <b title={path ? scrubVerbatimText(path) : ''}>{path ? (relOf(path) || '工作区根目录') : '工作区'}</b>
        <button className="chip-btn" disabled={busy}
          onClick={() => void load(path ?? undefined)}>
          {busy ? '读取中…' : '刷新'}
        </button>
      </div>
      {session?.workPath && (
        <p className="mp-intro">本对话工作路径：{scrubVerbatimText(session.workPath)}</p>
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
  at: number; kind: 'node' | 'child';
  title: string; sub: string; nodeId?: string; sessionId?: string;
  /** 节点优先级徽标：P0 突破/高分，P1 TAG/重要；子对话无徽标 */
  priority?: 'P0' | 'P1';
}

// 轨迹只记关键节点，不记每场对话原文：突破、TAG 因果链、
// 高分沉淀（score>=55）才上轨迹，普通消息与低优先级节点过滤掉
const isKeyNode = (n: { kind: string; score: number }) =>
  n.kind.includes('突破') || n.kind.startsWith('TAG') || n.score >= 55;
const nodePriority = (n: { kind: string; score: number }): 'P0' | 'P1' =>
  (n.kind.includes('突破') || n.score >= 80) ? 'P0' : 'P1';

export function TrajectoryPane() {
  const s = useAppStore();
  const session = useActiveSession();
  if (!session) {
    return (
      <div className="empty"><div className="ring-lg" />
        暂无关键轨迹<br />选中一个对话后，这里只列关键节点（突破 / TAG / 高分沉淀）
        与子对话，不记每条对话原文，普通消息会被过滤
      </div>
    );
  }
  const keyNodes = session.nodes.filter(isKeyNode);
  const filteredMessages = session.messages.length;
  const filteredNodes = session.nodes.length - keyNodes.length;
  const events: TrajEvent[] = [
    ...keyNodes.map((n) => ({
      at: n.created, kind: 'node' as const,
      title: `关键节点 · ${n.kind}`, sub: n.title, nodeId: n.id,
      priority: nodePriority(n),
    })),
    ...s.sessions.filter((x) => x.parent === session.id).map((x) => ({
      at: x.created, kind: 'child' as const,
      title: '子对话', sub: x.title, sessionId: x.id,
    })),
  ].sort((a, b) => b.at - a.at);
  const totalEvents = events.length;
  const shownEvents = events.slice(0, 100);
  const filteredNote =
    `已过滤 ${filteredMessages} 条普通消息、${filteredNodes} 个低优先级节点`;

  if (!events.length) {
    return (
      <div className="empty"><div className="ring-lg" />
        暂无关键轨迹<br />这里只记关键节点（突破 / TAG / 高分沉淀）与子对话，
        不记对话原文；{filteredNote}。
        出现突破、TAG 沉淀或开子对话后会出现在这里
      </div>
    );
  }
  const ICON = { node: IconChain, child: '›' } as const;
  return (
    <div>
      <p className="mp-intro">
        只记关键节点（突破 / TAG / 高分沉淀）与子对话，不记每条对话原文；
        {filteredNote}。最新在上，共 {totalEvents} 条
        {totalEvents > 100 ? '，只显示最近 100 条' : ''}。
      </p>
      {shownEvents.map((ev, i) => (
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
          {ev.priority && (
            <span
              title={ev.priority === 'P0' ? 'P0 突破/关键' : 'P1 重要'}
              style={{
                flex: 'none', fontSize: 11, fontWeight: 800, lineHeight: 1,
                padding: '3px 7px', borderRadius: 99,
                border: '1px solid var(--ink)',
                background: ev.priority === 'P0' ? 'var(--ink)' : 'transparent',
                color: ev.priority === 'P0' ? 'var(--bg)' : 'var(--ink)',
              }}
            >{ev.priority}</span>
          )}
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
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const busyRef = useRef(false);

  const loadTasks = useCallback(() => {
    if (busyRef.current) return; // 保存中不被轮询旧数据盖回去
    void api.listTasks().then((list) => { setTasks(list); setError(null); })
      .catch((e) => setError(`任务没读出来：${errText(e)}，点下方重新读取再试`));
  }, []);
  useEffect(() => {
    if (s.conn !== 'online') return;
    loadTasks();
    // 调度器触发后 lastRunAt/nextRunAt 会变，停留本页时自动刷新
    const iv = setInterval(loadTasks, 30_000);
    return () => clearInterval(iv);
  }, [s.conn, loadTasks]);

  const persist = async (next: TaskItem[]) => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    try {
      setTasks(await api.saveTasks(next));
      setError(null);
      return true;
    } catch (e) {
      setError(`任务没保存：${errText(e)}`);
      return false;
    } finally { busyRef.current = false; setBusy(false); }
  };
  const add = async () => {
    if (busy) return;
    if (tasks === null) {
      setError('任务还没读出来，等读完再创建，免得覆盖已有任务');
      return;
    }
    if (!title.trim()) { setError('先填任务内容'); return; }
    // 与 core 调度器同一套规则形态（最终以保存后 ruleOk 为准）
    if (!/^(每天|每日|天天|每晚|每早|每周[一二三四五六日天、，,和及]+|每周末|工作日|周末|每月\d{1,2}[号日]?|(每年)?\d{1,2}月\d{1,2}[号日]|\d{4}[-/]\d{1,2}[-/]\d{1,2})\s*(上午|早上|凌晨|中午|下午|晚上)?\s*([01]?\d|2[0-3])[:：][0-5]\d$/.test(rule.trim())
      && !/^每\d*(分钟|小时|天)$/.test(rule.trim())
      && !/^(每天|每日|天天)?\s*(上午|早上|凌晨|中午|下午|晚上)?\s*[一二两三四五六七八九十\d]{1,2}点(半|\d{1,2}分?)?$/.test(rule.trim())
      && !/^(每晚|每早)$/.test(rule.trim())) {
      setError('触发规则没识别：如「每天 9:00」「每周一 9:00」「工作日 8:30」「每月1号 9:00」「每30分钟」');
      return;
    }
    const sentTitle = title;
    const ok = await persist([...(tasks ?? []), {
      id: `task-${Date.now().toString(36)}`, title: sentTitle.trim(),
      rule: rule.trim(), enabled: true, createdAt: Date.now(),
    }]);
    if (ok) {
      setTitle((cur) => (cur === sentTitle ? '' : cur));
      s.showNotice('自动化任务已保存');
    }
  };

  const children = session
    ? s.sessions.filter((x) => x.parent === session.id) : [];

  if (s.conn !== 'online') {
    return (
      <div className="empty"><div className="ring-lg" />
        本地服务未连接<br />任务保存在本地服务里，连上本地服务后管理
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
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void add(); }}
        />
      </div>
      <div className="mp-field">
        <label>触发规则</label>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            style={{ flex: 1, minWidth: 0 }} value={rule} placeholder="每天 9:00 / 每周一 9:00"
            onChange={(e) => setRule(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void add(); }}
          />
          <button
            className="btn primary" disabled={busy || tasks === null}
            title={tasks === null ? (error ? '任务没读出来，先重新读取' : '任务读取中') : undefined}
            onClick={() => void add()}
          >
            ＋ 创建
          </button>
        </div>
      </div>
      <p className="mp-intro">
        任务保存在本地服务、重启不丢；本地服务运行中到点会自动
        弹出提醒（关机错过超过 6 小时的那一次不补弹，下一周期照常）。
        支持每天/每周几/工作日/每月几号/每 N 分钟等规则。
      </p>
      {error && <div className="form-err" role="alert">{error}</div>}
      {error && tasks === null && (
        <button className="btn-line" style={{ marginBottom: 12 }} onClick={loadTasks}>
          重新读取任务
        </button>
      )}
      {tasks === null && !error && <p className="mp-intro">正在读取任务…</p>}
      {tasks?.length === 0 && (
        <div className="empty">暂无自动化任务<br />定时提醒与周期任务会出现在这里</div>
      )}
      {tasks?.map((t) => (
        <div className="task-item" key={t.id}>
          <b className="ic-inline">{IconClock} {t.title}</b>
          <div style={{ color: 'var(--muted)', fontSize: 12, marginTop: 4 }}>
            {t.rule} · {t.enabled ? '已启用' : '已停用'} · 建于 {fmtTime(t.createdAt)}
            {t.ruleOk === false && (
              <><br />注意：这条规则调度器没识别，不会触发——删掉按上面的格式重建</>
            )}
            {t.enabled && t.ruleOk !== false && t.nextRunAt != null && (
              <><br />下次触发 {fmtTime(t.nextRunAt)}
                {t.lastFiredAt ? ` · 上次提醒 ${fmtTime(t.lastFiredAt)}` : ''}</>
            )}
            {t.enabled && t.ruleOk !== false && t.nextRunAt == null && (
              <><br />已无下一次触发（一次性任务已过）</>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 9 }}>
            <button
              className="chip-btn" disabled={busy}
              onClick={() => void persist((tasks ?? []).map(
                (x) => (x.id === t.id ? { ...x, enabled: !x.enabled } : x)))}
            >{t.enabled ? '停用' : '启用'}</button>
            {confirmDeleteId === t.id ? (
              <>
                <button
                  className="chip-btn" disabled={busy}
                  onClick={() => setConfirmDeleteId(null)}
                >取消</button>
                <button
                  className="chip-btn" style={{ color: '#c62f3b' }} disabled={busy}
                  onClick={() => {
                    setConfirmDeleteId(null);
                    void persist((tasks ?? []).filter((x) => x.id !== t.id));
                  }}
                >确认删除</button>
              </>
            ) : (
              <button
                className="chip-btn" style={{ color: '#c62f3b' }} disabled={busy}
                onClick={() => setConfirmDeleteId(t.id)}
              >删除</button>
            )}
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
  const [error, setError] = useState<string | null>(null);
  const [view, setView] = useState<
    { name: string; kind: 'url' | 'image' | 'frame' | 'text'; src: string } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const objectUrl = useRef<string | null>(null);

  const clearObjectUrl = () => {
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = null;
  };
  useEffect(() => clearObjectUrl, []);
  const go = () => {
    const v = url.trim();
    if (!v) { setError('先输入网址，如 example.com'); return; }
    let parsed: URL;
    try {
      // 本机/局域网地址默认 http（本地预览服务多半没配 https 证书）
      const local = /^(localhost|127\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)(:\d+)?([/?#]|$)/.test(v);
      parsed = new URL(/^https?:\/\//i.test(v) ? v
        : `${local ? 'http' : 'https'}://${v}`);
    } catch {
      setError(`「${v}」不是有效网址，检查一下再打开`);
      return;
    }
    if (!parsed.hostname.includes('.') && parsed.hostname !== 'localhost') {
      setError(`「${v}」看起来不是完整网址，如 example.com 或 http://192.168.1.5:8080`);
      return;
    }
    setError(null);
    clearObjectUrl();
    setView({ name: parsed.href, kind: 'url', src: parsed.href });
  };
  const [picking, setPicking] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const pick = async (f: File) => {
    if (picking) return;
    setError(null);
    const ext = f.name.split('.').pop()?.toLowerCase() ?? '';
    const textExts = ['txt', 'md', 'markdown', 'json', 'csv', 'log', 'xml',
      'yaml', 'yml', 'toml', 'ini', 'css', 'js', 'mjs', 'ts', 'tsx', 'jsx',
      'py', 'rs', 'go', 'java', 'c', 'h', 'cpp', 'sh', 'sql', 'vue', 'php', 'rb'];
    if (!f.type.startsWith('image/') && f.type !== 'application/pdf'
      && f.type !== 'text/html' && ext !== 'pdf' && ext !== 'html'
      && ext !== 'htm' && !textExts.includes(ext)
      && !f.type.startsWith('text/')) {
      setError(`「${f.name}」暂不支持预览：只支持图片、PDF、HTML 和文本类文件`);
      return;
    }
    if (f.size > 20 * 1024 * 1024) {
      setError(`「${f.name}」超过 20MB，预览会卡，先压缩或换小文件`);
      return;
    }
    setPicking(true);
    try {
      clearObjectUrl();
      if (f.type.startsWith('image/')) {
        objectUrl.current = URL.createObjectURL(f);
        setView({ name: f.name, kind: 'image', src: objectUrl.current });
      } else if (f.type === 'application/pdf' || f.type === 'text/html'
        || ext === 'pdf' || ext === 'html' || ext === 'htm') {
        objectUrl.current = URL.createObjectURL(f);
        setView({ name: f.name, kind: 'frame', src: objectUrl.current });
      } else {
        setView({ name: f.name, kind: 'text', src: (await f.text()).slice(0, 200_000) });
      }
    } catch (e) {
      setError(`「${f.name}」没读出来：${errText(e)}，换个文件再试`);
    } finally { setPicking(false); }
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
          {(view.kind === 'url' || view.kind === 'frame') && (
            <button
              className="chip-btn" title="重新加载预览"
              onClick={() => setReloadKey((k) => k + 1)}
            >刷新</button>
          )}
        </div>
        {view.kind === 'image' && (
          <img className="preview-img" src={view.src} alt={view.name} />
        )}
        {(view.kind === 'url' || view.kind === 'frame') && (
          <iframe
            key={reloadKey}
            title="预览" src={view.src}
            sandbox="allow-scripts allow-forms"
          />
        )}
        {view.kind === 'text' && <pre className="file-preview">{view.src}</pre>}
        {view.kind === 'text' && view.src.length >= 200_000 && (
          <p className="mp-intro">文件较长，只显示前 20 万字符。</p>
        )}
        {view.kind === 'url' && (
          <p className="mp-intro">
            部分站点禁止内嵌，空白时
            <a href={view.src} target="_blank" rel="noreferrer noopener">
              在浏览器打开该网址
            </a>。
          </p>
        )}
      </div>
    );
  }
  return (
    <div className="preview-pane">
      <div className="preview-bar">
        <input
          placeholder="输入网址直接看，如 example.com" value={url}
          aria-label="预览网址" inputMode="url" autoCapitalize="off"
          autoCorrect="off" spellCheck={false}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) go();
            if (e.key === 'Escape') setUrl('');
          }}
        />
        <button className="btn-line" onClick={go}>打开</button>
      </div>
      {error && <div className="form-err" role="alert">{error}</div>}
      <button
        className="btn primary" style={{ width: '100%' }} disabled={picking}
        onClick={() => fileRef.current?.click()}
      >{picking ? '读取文件中…' : '选择文件预览'}</button>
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
