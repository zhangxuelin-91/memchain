// 团队协作（局域网组队）：队长在本机建房生成邀请码，成员填队长机
// 地址+邀请码经本机 sidecar 同步。房间在队长机 sidecar 内存里，
// 重启即失效——界面明说，失效时引导重新建房，不假装还在。
import { useState } from 'react';
import * as api from '../lib/api';
import { useAppStore } from '../store/useAppStore';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export default function TeamPanel() {
  const s = useAppStore();
  const offline = s.conn !== 'online';
  const [tab, setTab] = useState<'create' | 'join'>('create');
  const [captainUrl, setCaptainUrl] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [events, setEvents] = useState<{ seq: number; type: string }[]>([]);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.teamCreate();
      s.setTeam({
        role: 'captain', code: r.code, members: [], seq: 0,
        updatedAt: Date.now(),
      });
      setEvents([]);
      s.showNotice(r.hint || '团队已创建，把邀请码发给成员');
    } catch (e) {
      setError(`建房失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const join = async () => {
    const url = captainUrl.trim().replace(/\/+$/, '');
    const code = joinCode.trim();
    if (!/^https?:\/\/.+/.test(url)) {
      setError('填队长机地址，如 http://192.168.1.5:17890（队长电脑的局域网 IP + 端口）。');
      return;
    }
    if (!/^\d{6}$/.test(code)) {
      setError('邀请码是队长给的 6 位数字。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await api.teamSyncFrom({ captainUrl: url, code, since: 0 });
      s.setTeam({
        role: 'member', code, captainUrl: url,
        members: r.members, seq: r.seq, updatedAt: Date.now(),
      });
      setEvents(r.events);
      s.showNotice('已连上队长机并同步一次');
    } catch (e) {
      setError(`没连上队长机：${errText(e)}。确认同一 WiFi、队长已建房且地址端口对。`);
    } finally {
      setBusy(false);
    }
  };

  /** 刷新成员/事件：队长查本机房间，成员再向队长机同步增量 */
  const refresh = async () => {
    const team = s.team;
    if (!team) return;
    setBusy(true);
    setError(null);
    try {
      const r = team.role === 'captain'
        ? await api.teamPull(team.code, 0)
        : await api.teamSyncFrom({
          captainUrl: team.captainUrl ?? '', code: team.code, since: team.seq,
        });
      s.setTeam({
        ...team, members: r.members, seq: r.seq, updatedAt: Date.now(),
      });
      setEvents((prev) => (team.role === 'captain' ? r.events : [...prev, ...r.events]));
      s.showNotice(team.role === 'captain' ? '已刷新成员名单' : '已同步队长机最新状态');
    } catch (e) {
      setError(team.role === 'captain'
        ? `房间读不到了：${errText(e)}。本地服务重启后房间会失效，重新建房生成新邀请码。`
        : `同步失败：${errText(e)}。队长机可能已关软件或房间失效，让队长重新建房。`);
    } finally {
      setBusy(false);
    }
  };

  const leave = () => {
    s.setTeam(null);
    setEvents([]);
    s.showNotice('已退出团队协作（本机记录已清除）');
  };

  if (offline) {
    return (
      <div className="empty"><div className="ring-lg" />
        本地服务未连接<br />团队房间由本地服务托管，连上 sidecar 后再组队
      </div>
    );
  }

  if (s.team) {
    const team = s.team;
    return (
      <div>
        <p className="mp-intro">
          {team.role === 'captain'
            ? '你是队长（权威节点）：成员在同一 WiFi 下填你的局域网地址和邀请码加入。'
            : `你是成员，队长机 ${team.captainUrl}。同步只确认连通与成员/事件，`
              + '本界面的对话仍走本机数据，不冒充已镜像队长工作区。'}
        </p>
        <div className="invite-code">
          <span style={{ color: 'var(--muted)', fontSize: 12, fontWeight: 700 }}>邀请码</span>
          <b>{team.code}</b>
          <button
            className="btn-line"
            onClick={() => {
              navigator.clipboard?.writeText(team.code)
                .then(() => s.showNotice('邀请码已复制'))
                .catch(() => s.showNotice('复制失败，手动记下邀请码吧'));
            }}
          >复制</button>
        </div>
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
            <div><b>{m}</b><small>成员 ID（队长机登记）</small></div>
          </div>
        ))}
        {events.length > 0 && (
          <>
            <div className="set-group">房间事件</div>
            {events.slice(-10).map((ev) => (
              <div className="v39-row" key={ev.seq}>
                <div className="grow"><b>#{ev.seq} {ev.type}</b></div>
              </div>
            ))}
          </>
        )}
        <p className="mp-intro" style={{ marginTop: 12 }}>
          上次同步 {new Date(team.updatedAt).toLocaleTimeString('zh-CN')} ·
          房间在队长机本地服务内存里，队长重启软件后需重新建房。
        </p>
        {error && <div className="form-err" role="alert">{error}</div>}
        <div className="mp-foot">
          <button className="btn-line mp-del" disabled={busy} onClick={leave}>
            退出团队
          </button>
          <button
            className="btn-black" disabled={busy}
            onClick={() => void refresh()}
          >{busy ? '同步中…' : team.role === 'captain' ? '刷新成员' : '同步队长机'}</button>
        </div>
      </div>
    );
  }

  return (
    <div>
      <p className="mp-intro">
        局域网组队 · 队长权威 · 同一 WiFi 下免安装，成员凭邀请码加入。
      </p>
      <div className="team-tabs">
        <button
          className={tab === 'create' ? 'on' : ''}
          onClick={() => { setTab('create'); setError(null); }}
        >创建团队（我是队长）</button>
        <button
          className={tab === 'join' ? 'on' : ''}
          onClick={() => { setTab('join'); setError(null); }}
        >加入团队</button>
      </div>
      {tab === 'create' ? (
        <>
          <p className="mp-intro">
            在本机建房并生成 6 位邀请码。成员需要你的局域网地址
            （如 http://192.168.1.5:17890）和邀请码。
          </p>
          {error && <div className="form-err" role="alert">{error}</div>}
          <button
            className="btn primary" style={{ width: '100%' }} disabled={busy}
            onClick={() => void create()}
          >{busy ? '建房中…' : '创建并生成邀请码'}</button>
        </>
      ) : (
        <>
          <div className="mp-field">
            <label>队长机地址</label>
            <input
              value={captainUrl} placeholder="http://192.168.1.5:17890"
              onChange={(e) => setCaptainUrl(e.target.value)}
            />
          </div>
          <div className="mp-field">
            <label>邀请码</label>
            <input
              value={joinCode} maxLength={6} inputMode="numeric"
              placeholder="队长给的 6 位邀请码"
              style={{ letterSpacing: 3 }}
              onChange={(e) => setJoinCode(e.target.value.replace(/\D/g, ''))}
            />
          </div>
          {error && <div className="form-err" role="alert">{error}</div>}
          <button
            className="btn primary" style={{ width: '100%' }} disabled={busy}
            onClick={() => void join()}
          >{busy ? '连接中…' : '加入并同步一次'}</button>
        </>
      )}
    </div>
  );
}
