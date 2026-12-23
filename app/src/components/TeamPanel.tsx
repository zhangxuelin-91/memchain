// 团队协作（局域网组队 + 工作区镜像）：队长在本机建房生成邀请码，
// 把本机对话/记忆快照发布到房间；成员填队长机地址+邀请码，经本机
// sidecar 代理登记加入并拉取镜像（只读展示，导入才落本机，不冒充
// 本机数据）。房间状态落队长机本地库，队长重启软件后自动恢复，邀请码不变。
import { useEffect, useRef, useState } from 'react';
import * as api from '../lib/api';
import { scrubVerbatimText } from '../lib/paths';
import type { TeamEvent, TeamSnapshot, TeamSnapshotSession } from '../lib/types';
import { useAppStore } from '../store/useAppStore';
import { IconScope } from './icons';
import { copyText, useEscape } from '../lib/ui';

const errText = (e: unknown) =>
  scrubVerbatimText(e instanceof Error ? e.message : String(e));
const SNAPSHOT_MAX_BYTES = 8_000_000;

function isSnapshot(payload: unknown): payload is TeamSnapshot {
  const p = payload as TeamSnapshot | null;
  return !!p && p.kind === 'snapshot' && Array.isArray(p.sessions);
}

type LanState =
  | { status: 'loading' }
  | { status: 'ok'; info: api.TeamLanInfo }
  | { status: 'error'; message: string };

/** 队长机局域网地址块：可复制地址 + 同一 WiFi 提示；查不到
 * 如实给 ipconfig 手查指引，不编地址。code 有值时（已建房）
 * 多一个「复制地址+邀请码」整段发给成员。 */
function LanAddressBlock({ lan, code, onRefresh, showNotice }: {
  lan: LanState;
  code?: string;
  onRefresh: () => void;
  showNotice: (msg: string) => void;
}) {
  const copy = (text: string, okMsg: string) => {
    void copyText(text).then((ok) => showNotice(
      ok ? okMsg : `复制失败，手动记下：${text}`));
  };
  if (lan.status === 'loading') {
    return <p className="mp-intro" role="status">正在检测本机局域网地址…</p>;
  }
  if (lan.status === 'error') {
    return (
      <div>
        <div className="form-err" role="alert">
          局域网地址没检测出来：{lan.message}。也可以按 Win+R 输入 cmd
          回车，运行 ipconfig，看 WLAN/以太网下的 IPv4 地址，
          拼成 http://该地址:17890 发给成员。
        </div>
        <button className="btn-line" onClick={onRefresh}>重新检测</button>
      </div>
    );
  }
  const { addresses, hint } = lan.info;
  if (addresses.length === 0) {
    return (
      <div>
        <div className="form-err" role="alert">
          {hint || '没查到局域网地址：确认已连 WiFi 或网线后重新检测。'}
        </div>
        <button className="btn-line" onClick={onRefresh}>重新检测</button>
      </div>
    );
  }
  const [main, ...alternates] = addresses;
  return (
    <div>
      <div className="set-group">队长机地址（发给成员）</div>
      <div className="invite-code">
        <span style={{ color: 'var(--muted)', fontSize: 12, fontWeight: 700 }}>
          地址
        </span>
        <b style={{ fontSize: 14, wordBreak: 'break-all' }}>{main.url}</b>
        <button
          className="btn-line"
          onClick={() => copy(main.url, '队长机地址已复制')}
        >复制</button>
        {code && (
          <button
            className="btn-line"
            onClick={() => copy(
              `队长机地址：${main.url}\n邀请码：${code}\n`
                + '（连同一个 WiFi，在忆链团队页「加入团队」填这两项）',
              '地址+邀请码已复制，整段发给成员即可')}
          >复制地址+邀请码</button>
        )}
      </div>
      {main.virtual && (
        <p className="mp-intro">
          注意：只查到虚拟网卡（{main.name}）的地址，成员多半连不上。
          先连上 WiFi 或网线，再点下方重新检测。
        </p>
      )}
      {alternates.map((a) => (
        <p className="mp-intro" key={a.url}>
          备选 {a.url}（{a.name}{a.virtual ? '，虚拟网卡' : ''}）
          {' '}
          <button
            className="chip-btn"
            onClick={() => copy(a.url, '备选地址已复制')}
          >复制</button>
        </p>
      ))}
      <p className="mp-intro">
        成员要和你连同一个 WiFi（同一局域网），在团队页「加入团队」
        填上面地址和邀请码。成员第一次连不上时，你电脑可能弹 Windows
        防火墙提示，选「允许访问」并勾选专用网络；校园网/访客 WiFi
        可能隔离设备互访，连不上就改用手机热点，大家连同一个热点。
      </p>
      <button className="btn-line" onClick={onRefresh}>重新检测地址</button>
    </div>
  );
}

export default function TeamPanel() {
  const s = useAppStore();
  const offline = s.conn !== 'online';
  const [tab, setTab] = useState<'create' | 'join'>('create');
  const [captainUrl, setCaptainUrl] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState('');
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [lan, setLan] = useState<LanState>({ status: 'loading' });
  const lanBusyRef = useRef(false);
  const loadLan = async () => {
    if (lanBusyRef.current) return;
    lanBusyRef.current = true;
    setLan({ status: 'loading' });
    try {
      setLan({ status: 'ok', info: await api.teamLanAddress() });
    } catch (e) {
      setLan({ status: 'error', message: errText(e) });
    } finally {
      lanBusyRef.current = false;
    }
  };
  // 队长（含建房前预览）才需要本机地址；成员填的是队长的，不检测
  const needLan = !s.team || s.team.role === 'captain';
  useEffect(() => {
    if (needLan && !offline) void loadLan();
    // 只在挂载/身份变化时检测，手动刷新走按钮
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needLan, offline]);
  useEscape(() => setConfirmLeave(false),
    { enabled: confirmLeave, capture: true });
  const [error, setError] = useState<string | null>(null);
  const [events, setEvents] = useState<TeamEvent[]>([]);
  const [taskTitle, setTaskTitle] = useState('');
  const [openMirrorId, setOpenMirrorId] = useState<string | null>(null);
  // 已导入标记持久化：组件重挂/刷新后不重复导入同一镜像对话
  const [imported, setImported] = useState<Set<string>>(() => {
    try {
      const raw = localStorage.getItem('memchain-team-imported');
      return new Set(raw ? JSON.parse(raw) as string[] : []);
    } catch { return new Set(); }
  });
  const markImported = (key: string) => setImported((prev) => {
    const next = new Set(prev).add(key);
    try {
      localStorage.setItem(
        'memchain-team-imported', JSON.stringify([...next].slice(-200)));
    } catch { /* 存不下只影响跨刷新防重 */ }
    return next;
  });
  // 同步防重复点击：busy state 是异步的，双击/连按回车在
  // 重渲染前能进来两次（建两间房/分派两条任务），ref 先拦
  const busyRef = useRef(false);
  const run = async (fn: () => Promise<void>, label = '处理中…') => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setBusyLabel(label);
    try { await fn(); } finally {
      busyRef.current = false;
      setBusy(false);
      setBusyLabel('');
    }
  };
  // 导入中断续传进度（按镜像对话 id）：失败重试从断点续，
  // 不新建第二个半截对话、不重复写已导入消息
  const importProgress = useRef(new Map<string, {
    sessionId: string; msgIndex: number; nodeIndex: number;
    idMap: Map<string, string>;
  }>());

  /** 队长发布镜像：本机全部对话（消息+记忆节点）打包推到房间 */
  const publish = async (code: string) => {
    const sessions = [...s.sessions]
      .sort((a, b) => Number(a.archived) - Number(b.archived)
        || b.updated - a.updated)
      .slice(0, 50);
    const snapSessions: TeamSnapshotSession[] = [];
    for (const sess of sessions) {
      const [messages, nodes] = sess.loaded
        ? [sess.messages, sess.nodes]
        : await Promise.all([
          api.listMessages(sess.id).catch(() => []),
          api.listNodes(sess.id).catch(() => []),
        ]);
      snapSessions.push({
        id: sess.id, title: sess.title, goal: sess.goal,
        parent: sess.parent, updated: sess.updated,
        messages: messages.slice(-200).map((m) => ({
          role: m.role, text: m.text.slice(0, 4000), meta: m.meta,
        })),
        nodes: nodes.slice(0, 200).map((n) => ({
          id: n.id, title: n.title, body: n.body.slice(0, 2000),
          kind: n.kind, tags: n.tags, keys: n.keys, score: n.score,
          layer: n.layer, parent: n.parent,
        })),
      });
    }
    const snapshot: TeamSnapshot = {
      kind: 'snapshot', at: Date.now(), sessions: snapSessions,
    };
    if (JSON.stringify(snapshot).length > SNAPSHOT_MAX_BYTES) {
      throw new Error('工作区太大（快照超过 8MB），先归档一些旧对话再发布镜像');
    }
    await api.teamPush({ code, type: 'snapshot', payload: snapshot });
    return {
      n: snapSessions.length,
      truncated: s.sessions.length > snapSessions.length,
    };
  };

  const createImpl = async () => {
    setError(null);
    try {
      const r = await api.teamCreate();
      s.setTeam({
        role: 'captain', code: r.code, members: [], seq: 0,
        updatedAt: Date.now(),
      });
      setEvents([]);
      const pub = await publish(r.code).catch((e) => {
        setError(`房间已建，但镜像没发出去：${errText(e)}。点「发布镜像」重试。`);
        return null;
      });
      s.showNotice(pub
        ? `团队已创建，镜像已发布（最近 ${pub.n} 个对话`
          + `${pub.truncated ? '，更早的对话未包含' : ''}），把邀请码发给成员`
        : r.hint || '团队已创建，把邀请码发给成员');
    } catch (e) {
      setError(`建房失败：${errText(e)}`);
    }
  };
  const create = () => run(createImpl, '建房中…');

  const joinImpl = async () => {
    // 只填 IP 或 IP:端口也认（规范化规则见 api.normalizeCaptainUrl，
    // 真值在 Rust lan::normalize_captain_url）
    const url = api.normalizeCaptainUrl(captainUrl);
    const code = joinCode.trim();
    if (!url) {
      setError('填队长机地址，如 http://192.168.1.5:17890（队长电脑的局域网 IP + 端口，只填 IP 也行）。');
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      setError('邀请码是队长给的 6 位数字。');
      return;
    }
    setError(null);
    try {
      // memberId 先落本地再加入：加入失败重试沿用同一 id，
      // 不在队长成员名单里多出一个重复的我
      let memberId = s.team?.memberId ?? '';
      if (!memberId) {
        try { memberId = localStorage.getItem('memchain-team-member') ?? ''; }
        catch { memberId = ''; }
      }
      if (!memberId) {
        memberId = `member-${Math.random().toString(36).slice(2, 8)}`;
        try { localStorage.setItem('memchain-team-member', memberId); }
        catch { /* 存不下时本次会话内仍由 team 状态保存 */ }
      }
      const r = await api.teamMirror({ captainUrl: url, code, since: 0, memberId });
      s.setTeam({
        role: 'member', code, captainUrl: url, memberId,
        members: r.members, seq: r.seq, updatedAt: Date.now(),
      });
      setEvents(r.events);
      s.showNotice('已加入团队并拉取队长镜像');
    } catch (e) {
      setError(`没连上队长机：${errText(e)}。确认同一 WiFi、队长已建房且地址端口对。`);
    }
  };
  const join = () => run(joinImpl, '连接中…');

  /** 刷新：队长查本机房间成员/事件；成员增量拉镜像与任务 */
  const refreshImpl = async () => {
    const team = s.team;
    if (!team) return;
    setError(null);
    try {
      if (team.role === 'captain') {
        const r = await api.teamPull(team.code, 0);
        s.setTeam({ ...team, members: r.members, seq: r.seq, updatedAt: Date.now() });
        setEvents(r.events);
        s.showNotice('已刷新成员名单');
      } else {
        const r = await api.teamMirror({
          captainUrl: team.captainUrl ?? '', code: team.code,
          since: 0, memberId: team.memberId ?? 'member',
        });
        s.setTeam({ ...team, members: r.members, seq: r.seq, updatedAt: Date.now() });
        setEvents(r.events);
        s.showNotice('已同步队长镜像');
      }
    } catch (e) {
      setError(team.role === 'captain'
        ? `房间读不到了：${errText(e)}。确认本地服务已启动后再刷新；房间与邀请码重启后仍保留。`
        : `同步失败：${errText(e)}。队长机可能已关软件，等队长打开软件后用原邀请码再同步。`);
    }
  };
  const refresh = () => run(refreshImpl, '同步中…');

  const republishImpl = async () => {
    if (!s.team) return;
    setError(null);
    try {
      const pub = await publish(s.team.code);
      s.showNotice(`镜像已更新发布（最近 ${pub.n} 个对话`
        + `${pub.truncated ? '，更早的对话未包含' : ''}），成员同步后可见`);
      await refreshImpl();
    } catch (e) {
      setError(`镜像没发出去：${errText(e)}`);
    }
  };
  const republish = () => run(republishImpl, '发布中…');

  const assignTaskImpl = async () => {
    if (!s.team || !taskTitle.trim()) return;
    const sentTitle = taskTitle;
    setError(null);
    try {
      await api.teamPush({
        code: s.team.code, type: 'task',
        payload: { title: sentTitle.trim(), at: Date.now() },
      });
      // 分派期间新打的下一条任务不被清空
      setTaskTitle((cur) => (cur === sentTitle ? '' : cur));
      s.showNotice('任务已分派，成员同步后在团队页可见');
      await refreshImpl();
    } catch (e) {
      setError(`分派失败：${errText(e)}`);
    }
  };
  const assignTask = () => run(assignTaskImpl, '分派中…');

  /** 成员把镜像对话导入本机：新会话 + 消息 + 记忆节点（父链重映射） */
  const importMirrorImpl = async (snap: TeamSnapshotSession) => {
    const importKey = `${s.team?.captainUrl ?? ''}|${s.team?.code ?? ''}`
      + `|${snap.id}|${snap.updated}`;
    if (imported.has(importKey)) return;
    setError(null);
    try {
      let prog = importProgress.current.get(importKey);
      if (!prog) {
        const created = await api.createSession(`${snap.title}（团队镜像）`);
        prog = {
          sessionId: created.id, msgIndex: 0, nodeIndex: 0,
          idMap: new Map(),
        };
        importProgress.current.set(importKey, prog);
        if (snap.goal) await api.patchSession(created.id, { goal: snap.goal });
      }
      for (; prog.msgIndex < snap.messages.length; prog.msgIndex++) {
        const m = snap.messages[prog.msgIndex];
        await api.postMessage(prog.sessionId, m.role, m.text, m.meta ?? '团队镜像');
      }
      for (; prog.nodeIndex < snap.nodes.length; prog.nodeIndex++) {
        const n = snap.nodes[prog.nodeIndex];
        const node = await api.createNode({
          sessionId: prog.sessionId, title: n.title, body: n.body,
          kind: n.kind, tags: n.tags, keys: n.keys, layer: n.layer,
          score: n.score,
          parent: n.parent ? prog.idMap.get(n.parent) ?? null : null,
        });
        prog.idMap.set(n.id, node.id);
      }
      importProgress.current.delete(importKey);
      await s.refreshSessions();
      markImported(importKey);
      s.showNotice(`「${snap.title}」已导入本机（${snap.messages.length} 条消息、${snap.nodes.length} 个记忆节点）`);
    } catch (e) {
      // 进度保留：再点导入从断点续，不新建半截对话
      setError(`导入中断：${errText(e)}。再点「导入到本机」会从断点续上，不会重复。`);
    }
  };
  const importMirror = (snap: TeamSnapshotSession) =>
    run(async () => {
      setImportingId(snap.id);
      try { await importMirrorImpl(snap); } finally { setImportingId(null); }
    }, '导入中…');

  const leave = () => {
    s.setTeam(null);
    setEvents([]);
    s.showNotice('已退出团队协作（本机记录已清除，已导入的对话保留）');
  };

  if (offline) {
    return (
      <div className="empty"><div className="ring-lg" />
        本地服务未连接<br />团队房间由本地服务托管，连上本地服务后再组队
      </div>
    );
  }

  if (s.team) {
    const team = s.team;
    const snapshot = [...events].reverse()
      .map((ev) => ev.payload).find(isSnapshot) ?? null;
    const tasks = events.filter((ev) => ev.type === 'task')
      .map((ev) => (ev.payload as { title?: string } | null)?.title)
      .filter(Boolean) as string[];
    return (
      <div>
        <p className="mp-intro">
          {team.role === 'captain'
            ? '你是队长（权威节点）：成员在同一 WiFi 下填你的局域网地址和邀请码加入，镜像你的工作区（只读）。'
            : `你是成员，队长机 ${team.captainUrl}。下方是队长发布的只读镜像，导入后才成为本机对话。`}
        </p>
        <div className="invite-code">
          <span style={{ color: 'var(--muted)', fontSize: 12, fontWeight: 700 }}>邀请码</span>
          <b>{team.code}</b>
          <button
            className="btn-line"
            onClick={() => {
              void copyText(team.code).then((ok) => s.showNotice(
                ok ? '邀请码已复制' : `复制失败，手动记下邀请码 ${team.code}`));
            }}
          >复制</button>
        </div>
        {team.role === 'captain' && (
          <LanAddressBlock
            lan={lan} code={team.code}
            onRefresh={() => void loadLan()} showNotice={s.showNotice}
          />
        )}
        <div className="set-group">成员（{team.members.length}）</div>
        {team.members.length === 0 && (
          <p className="mp-intro">
            {team.role === 'captain'
              ? '还没有成员加入，把邀请码和你的局域网地址发给队友。'
              : '队长机还没返回成员名单，点下方同步再看。'}
          </p>
        )}
        {team.members.map((m) => (
          <div className="member" key={m}>
            <div className="ava guest">{m.slice(0, 1).toUpperCase()}</div>
            <div>
              <b>{m}{m === team.memberId ? '（我）' : ''}</b>
              <small>{team.role === 'member' ? '镜像队长工作区' : '成员（只读镜像）'}</small>
            </div>
          </div>
        ))}

        {team.role === 'captain' && (
          <>
            <div className="set-group">工作区镜像</div>
            <p className="mp-intro">
              {snapshot
                ? `上次发布 ${new Date(snapshot.at).toLocaleTimeString('zh-CN')} · ${snapshot.sessions.length} 个对话。新增对话后重新发布，成员同步即可见。`
                : '还没发布镜像：点下方「发布镜像」，成员才能看到你的对话与记忆。'}
            </p>
            <div className="set-group">分派任务</div>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="team-input" style={{ marginTop: 0, flex: 1, minWidth: 0 }}
                value={taskTitle} placeholder="分派给成员的子对话任务"
                onChange={(e) => setTaskTitle(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void assignTask(); }}
              />
              <button
                className="btn primary" disabled={busy || !taskTitle.trim()}
                title={busy ? '正在处理，等一下'
                  : !taskTitle.trim() ? '先填要分派的任务内容' : undefined}
                onClick={() => void assignTask()}
              >分派</button>
            </div>
          </>
        )}

        {tasks.length > 0 && (
          <>
            <div className="set-group">分派任务（{tasks.length}）</div>
            {tasks.map((t, i) => (
              <div className="task-item" key={i}><b className="ic-inline">{IconScope} {t}</b></div>
            ))}
          </>
        )}

        {team.role === 'member' && (
          <>
            <div className="set-group">
              队长工作区镜像{snapshot
                ? `（${snapshot.sessions.length} 个对话 · ${new Date(snapshot.at).toLocaleTimeString('zh-CN')} 发布）`
                : ''}
            </div>
            {!snapshot && (
              <p className="mp-intro">
                队长还没发布镜像。让队长在团队页点「发布镜像」后，再点下方同步。
              </p>
            )}
            {snapshot && snapshot.sessions.length === 0 && (
              <p className="mp-intro">队长镜像里还没有对话，让队长先聊几句再重新发布。</p>
            )}
            {snapshot?.sessions.map((snap) => (
              <div className="plug-card" key={snap.id}>
                <b>{snap.title}</b>
                <p>
                  {snap.messages.length} 条消息 · {snap.nodes.length} 个记忆节点
                  {snap.goal ? ` · 目标：${snap.goal}` : ''}
                </p>
                <div className="plug-meta">
                  <button
                    className="chip-btn"
                    onClick={() => setOpenMirrorId(
                      openMirrorId === snap.id ? null : snap.id)}
                  >{openMirrorId === snap.id ? '收起' : '查看'}</button>
                  <button
                    className="chip-btn" disabled={busy || imported.has(`${team.captainUrl ?? ''}|${team.code}|${snap.id}|${snap.updated}`)}
                    onClick={() => void importMirror(snap)}
                  >{imported.has(`${team.captainUrl ?? ''}|${team.code}|${snap.id}|${snap.updated}`)
                    ? '已导入本机'
                    : importingId === snap.id ? '导入中…' : '导入到本机'}</button>
                </div>
                {openMirrorId === snap.id && (
                  <div className="mirror-msgs">
                    {snap.messages.length === 0 && <p className="mp-intro">暂无消息</p>}
                    {snap.messages.map((m, i) => (
                      <div key={i} className={`mirror-msg${m.role === 'user' ? ' user' : ''}`}>
                        <b>{m.role === 'user' ? '队长' : '忆链'}</b>
                        <p>{m.text.slice(0, 600)}
                        {m.text.length > 600 ? '…（只预览前 600 字，导入后看全文）' : ''}</p>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </>
        )}

        <p className="mp-intro" style={{ marginTop: 12 }}>
          上次同步 {new Date(team.updatedAt).toLocaleTimeString('zh-CN')} ·
          房间保存在队长机本地，队长重启软件后自动恢复、邀请码不变，成员用原码继续同步。
        </p>
        {error && <div className="form-err" role="alert">{error}</div>}
        {busy && <p className="mp-intro" role="status">{busyLabel}</p>}
        <div className="mp-foot">
          {confirmLeave ? (
            <>
              <button
                className="btn-line" disabled={busy}
                onClick={() => setConfirmLeave(false)}
              >取消</button>
              <button className="btn-line mp-del" disabled={busy} onClick={leave}>
                确认退出{team.role === 'captain'
                  ? '（本机不再显示房间，房间记录仍在本地服务里）' : ''}
              </button>
            </>
          ) : (
            <button
              className="btn-line mp-del" disabled={busy}
              onClick={() => setConfirmLeave(true)}
            >退出团队</button>
          )}
          {team.role === 'captain' && (
            <button
              className="btn-line" disabled={busy}
              onClick={() => void republish()}
            >{busy && busyLabel === '发布中…' ? busyLabel : '发布镜像'}</button>
          )}
          <button
            className="btn-black" disabled={busy}
            onClick={() => void refresh()}
          >{busy && busyLabel === '同步中…' ? busyLabel : team.role === 'captain' ? '刷新成员' : '同步队长镜像'}</button>
        </div>
      </div>
    );
  }

  return (
    <div>
      <p className="mp-intro">
        局域网组队 · 队长权威 · 同一 WiFi 下免安装，成员凭邀请码加入并镜像队长工作区。
      </p>
      <div className="team-tabs">
        <button
          className={tab === 'create' ? 'on' : ''} disabled={busy}
          onClick={() => { setTab('create'); setError(null); }}
        >创建团队（我是队长）</button>
        <button
          className={tab === 'join' ? 'on' : ''} disabled={busy}
          onClick={() => { setTab('join'); setError(null); }}
        >加入团队</button>
      </div>
      {tab === 'create' ? (
        <>
          <p className="mp-intro">
            在本机建房、生成 6 位邀请码并发布工作区镜像。成员需要你的局域网地址
            （下面检测到的这个）和邀请码，且要和你连同一个 WiFi。
          </p>
          <LanAddressBlock
            lan={lan}
            onRefresh={() => void loadLan()} showNotice={s.showNotice}
          />
          {error && <div className="form-err" role="alert">{error}</div>}
          <button
            className="btn primary" style={{ width: '100%' }} disabled={busy}
            onClick={() => void create()}
          >{busy ? busyLabel : '创建并生成邀请码'}</button>
        </>
      ) : (
        <>
          <div className="mp-field">
            <label>队长机地址</label>
            <input
              value={captainUrl} placeholder="http://192.168.1.5:17890"
              onChange={(e) => setCaptainUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void join();
              }}
            />
          </div>
          <div className="mp-field">
            <label>邀请码</label>
            <input
              value={joinCode} maxLength={6} inputMode="numeric"
              placeholder="队长给的 6 位邀请码"
              style={{ letterSpacing: 3 }}
              onChange={(e) => setJoinCode(e.target.value.replace(/\D/g, ''))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void join();
              }}
            />
          </div>
          {error && <div className="form-err" role="alert">{error}</div>}
          <button
            className="btn primary" style={{ width: '100%' }} disabled={busy}
            onClick={() => void join()}
          >{busy ? busyLabel : '加入并拉取镜像'}</button>
        </>
      )}
    </div>
  );
}
