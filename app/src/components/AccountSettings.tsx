// 设置 → 账号：邮箱注册/登录（账号落 sidecar SQLite）+ 发信通道配置。
// 注册强制邮箱验证码，不降级绕过；未配发信时拒绝注册并引导先配
// 发信（服务器已预填 smtp.qq.com:465，只填邮箱+授权码，测试邮件确认）。
import { useEffect, useRef, useState } from 'react';
import * as api from '../lib/api';
import { scrubVerbatimText } from '../lib/paths';
import type { MailConfig } from '../lib/types';
import { useAppStore } from '../store/useAppStore';
import { downloadBlob, errText, useDirtyGuard, useEscape } from '../lib/ui';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function AccountSettings() {
  const s = useAppStore();
  const offline = s.conn !== 'online';
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [password2, setPassword2] = useState('');
  const [code, setCode] = useState('');
  const [countdown, setCountdown] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mail, setMail] = useState<MailConfig | null>(null);
  const [mailUser, setMailUser] = useState('');
  const [mailPass, setMailPass] = useState('');
  const [mailBusy, setMailBusy] = useState<'save' | 'test' | null>(null);
  const [mailError, setMailError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [mailLoadError, setMailLoadError] = useState<string | null>(null);
  const [sendingCode, setSendingCode] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const passwordRef = useRef<HTMLInputElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  const [codeEmail, setCodeEmail] = useState('');
  const [mailLoading, setMailLoading] = useState(false);
  const mailBusyRef = useRef(false);
  // 已保存的发信邮箱基线（读取/保存成功时更新）：输入偏离它
  // 或授权码非空 = 发信草稿未保存，关闭设置前先确认
  const mailSavedUser = useRef('');
  const mailUserRef = useRef('');
  mailUserRef.current = mailUser;
  useEscape(() => setConfirmClear(false),
    { enabled: confirmClear, capture: true });
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadMail = () => {
    if (mailLoading) return;
    setMailLoading(true);
    api.getMailConfig()
      .then((cfg) => {
        setMail(cfg); setMailLoadError(null);
        // 配置慢加载/重连重读不能覆盖用户已打的发信邮箱：
        // 框里是未保存改动时保留输入，基线仍按已保存值算
        const cur = mailUserRef.current.trim().toLowerCase();
        if (!cur || cur === mailSavedUser.current.trim().toLowerCase()) {
          setMailUser(cfg.user);
        }
        mailSavedUser.current = cfg.user;
      })
      .catch((e) => setMailLoadError(
        `发信配置没读出来：${errText(e)}，点「重新读取」再试`))
      .finally(() => setMailLoading(false));
  };
  useEffect(() => {
    if (offline) return;
    loadMail();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offline]);

  useEffect(() => () => { if (timer.current) clearInterval(timer.current); }, []);

  // 未保存输入守卫：注册表单填了任何一项（未登录时）或发信
  // 邮箱偏离已保存基线/授权码非空，关闭设置先确认；
  // 注册/保存发信成功后字段清空、基线更新，dirty 自动清掉
  useDirtyGuard(
    'account-drafts', '账号注册/发信配置',
    () => (!s.accountEmail && (mode === 'register'
        ? !!(email || password || password2 || code)
        // 登录只守密码：邮箱留着方便下次登录，不因此拦关闭
        : !!password))
      || !!mailPass
      || mailUser.trim().toLowerCase()
        !== mailSavedUser.current.trim().toLowerCase(),
    () => {
      setEmail(''); setPassword(''); setPassword2(''); setCode('');
      setError(null);
      setMailPass(''); setMailUser(mailSavedUser.current);
      setMailError(null);
    },
  );

  const startCountdown = () => {
    setCountdown(60);
    if (timer.current) clearInterval(timer.current);
    timer.current = setInterval(() => {
      setCountdown((n) => {
        if (n <= 1) {
          if (timer.current) clearInterval(timer.current);
          return 0;
        }
        return n - 1;
      });
    }, 1000);
  };

  const sendCode = async () => {
    if (sendingCode || countdown > 0) return;
    const em = email.trim().toLowerCase();
    if (!EMAIL_RE.test(em)) { setError('先填对邮箱，再获取验证码。'); return; }
    setError(null);
    setSendingCode(true);
    startCountdown();
    try {
      await api.sendAuthCode(em);
      setCodeEmail(em);
      s.showNotice('验证码已发到邮箱，5 分钟内有效');
    } catch (e) {
      setCountdown(0);
      if (timer.current) clearInterval(timer.current);
      if (e instanceof api.ApiError && e.reason === 'mail_not_configured') {
        setError('发信通道还没配，验证码发不出去：下方「发信通道」服务器已预填'
          + '（smtp.qq.com:465），填一次发信邮箱和授权码保存，发测试邮件确认后回来注册。');
      } else {
        setError(`验证码没发出去：${errText(e)}`);
      }
    } finally {
      setSendingCode(false);
    }
  };

  const submit = async () => {
    if (busy) return;
    const em = email.trim().toLowerCase();
    if (!EMAIL_RE.test(em)) { setError('邮箱格式不对，再检查一下。'); return; }
    if (password.length < 6) { setError('密码至少 6 位。'); return; }
    if (mode === 'register' && password !== password2) {
      setError('两次密码不一致。');
      return;
    }
    if (mode === 'register' && !/^\d{6}$/.test(code.trim())) {
      setError('注册必须填邮箱验证码：先点「获取验证码」，把邮箱里的 6 位验证码填上。');
      return;
    }
    if (mode === 'register' && codeEmail && codeEmail !== em) {
      setError(`验证码是发到 ${codeEmail} 的，你把邮箱改成了 ${em}，对不上。改回原邮箱，或对新邮箱重新获取验证码。`);
      return;
    }
    const pwSnap = password; const pw2Snap = password2; const codeSnap = code;
    setBusy(true);
    setError(null);
    try {
      if (mode === 'register') {
        const r = await api.registerAccount({ email: em, password: pwSnap, code: codeSnap.trim() });
        s.setAccount(r.email);
        s.showNotice('注册成功，邮箱已验证');
      } else {
        const r = await api.loginAccount({ email: em, password: pwSnap });
        s.setAccount(r.email);
        s.showNotice('登录成功');
      }
      // 只清提交快照那份，期间新打的不误删（busy 时字段已禁用，双保险）
      setPassword((cur) => (cur === pwSnap ? '' : cur));
      setPassword2((cur) => (cur === pw2Snap ? '' : cur));
      setCode((cur) => (cur === codeSnap ? '' : cur));
      // 注册成功清邮箱，免得退出登录后残留邮箱被误判成注册草稿
      if (mode === 'register') {
        setEmail((cur) => (cur.trim().toLowerCase() === em ? '' : cur));
      }
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const saveMail = async () => {
    if (mailBusyRef.current) return;
    if (!EMAIL_RE.test(mailUser.trim())) {
      setMailError('发信邮箱格式不对。');
      return;
    }
    if (!mailPass && !(mail?.configured
      && mail.user.toLowerCase() === mailUser.trim().toLowerCase())) {
      setMailError('填授权码（不是邮箱登录密码，在 QQ 邮箱设置里生成）。');
      return;
    }
    const userSnap = mailUser.trim().toLowerCase();
    const passSnap = mailPass;
    mailBusyRef.current = true;
    setMailBusy('save');
    setMailError(null);
    try {
      const hint = await api.saveMailConfig({
        user: userSnap, pass: passSnap.trim(),
      });
      // 只清快照那份授权码，期间新打的不误删
      setMailPass((cur) => (cur === passSnap ? '' : cur));
      // 保存成功即清 dirty：基线更新到刚保存的邮箱
      // （重读配置失败也不把已保存的输入误判成草稿）
      mailSavedUser.current = userSnap;
      let refreshErr = '';
      const cfg = await api.getMailConfig().catch((e: unknown) => {
        refreshErr = errText(e);
        return null;
      });
      if (cfg) { setMail(cfg); mailSavedUser.current = cfg.user; }
      if (refreshErr) {
        // 已保存但状态未刷新：明说，别让用户以为保存失败重填授权码
        setMailError(`发信配置已保存，但状态没刷新出来（${refreshErr}），`
          + '重新打开设置或点「重新读取」确认，不用再填授权码。');
        // mail 还没读出来时靠这个出「重新读取」按钮
        setMailLoadError(`发信配置已保存，但状态没刷新出来（${refreshErr}）`);
        s.showNotice(`${hint}（已保存，但发信状态未刷新，重新打开设置确认）`);
      } else {
        s.showNotice(hint);
      }
    } catch (e) {
      setMailError(errText(e));
    } finally {
      mailBusyRef.current = false;
      setMailBusy(null);
    }
  };

  const testMail = async () => {
    if (mailBusyRef.current) return;
    const user = mailUser.trim().toLowerCase();
    if (user && !EMAIL_RE.test(user)) {
      setMailError('发信邮箱格式不对，先改对再发测试邮件。');
      return;
    }
    if (mailPass.trim() || (mail && user !== mail.user.toLowerCase())) {
      setMailError('发信配置有未保存的改动：先点「保存发信配置」，再发测试邮件，'
        + '不然测的是旧配置。');
      return;
    }
    if (!mail?.configured) {
      setMailError('还没保存过发信配置：填发信邮箱和授权码，先保存再发测试邮件。');
      return;
    }
    mailBusyRef.current = true;
    setMailBusy('test');
    setMailError(null);
    try {
      s.showNotice(await api.testMail(mailUser.trim() || undefined));
    } catch (e) {
      setMailError(errText(e));
    } finally {
      mailBusyRef.current = false;
      setMailBusy(null);
    }
  };

  return (
    <>
      <h3>账号</h3>
      {s.accountEmail ? (
        <div className="acct-card">
          <div className="acct-ava">{s.accountEmail.slice(0, 1).toUpperCase()}</div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <b>{s.accountEmail}</b>
            <div className="mp-state">
              本机账号 · 对话与记忆保存在本机{offline ? '（本地服务未连接，登录标记保留在本机）' : ''}
            </div>
          </div>
          <button
            className="btn-line"
            onClick={() => { s.setAccount(null); s.showNotice('已退出登录，对话与记忆仍在本机'); }}
          >退出登录</button>
        </div>
      ) : offline ? (
        <div className="empty"><div className="ring-lg" />
          本地服务未连接<br />账号保存在本地服务里，连上本地服务后再注册或登录；
          现在是本地模式，对话与记忆都保存在本机
        </div>
      ) : (
        <div>
          <div className="mp-seg">
            <button
              className={mode === 'login' ? 'on' : ''} disabled={busy}
              onClick={() => { setMode('login'); setError(null); }}
            >登录</button>
            <button
              className={mode === 'register' ? 'on' : ''} disabled={busy}
              onClick={() => { setMode('register'); setError(null); }}
            >注册</button>
          </div>
          <div className="mp-field">
            <label>邮箱</label>
            <input
              type="email" value={email} autoComplete="email"
              disabled={busy || sendingCode}
              placeholder="you@example.com"
              onChange={(e) => setEmail(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                // 密码还没填时回车先跳到密码框，不直接报错
                if (!password) passwordRef.current?.focus();
                else void submit();
              }}
            />
          </div>
          <div className="mp-field">
            <label>密码（至少 6 位）</label>
            <div style={{ display: 'flex', gap: 8 }}>
            <input
              ref={passwordRef} style={{ flex: 1, minWidth: 0 }} disabled={busy}
              type={showPassword ? 'text' : 'password'} value={password}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              placeholder="输入密码"
              onChange={(e) => setPassword(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit();
              }}
            />
            <button
              className="btn-line" type="button" aria-pressed={showPassword} disabled={busy}
              onClick={() => setShowPassword((v) => !v)}
            >{showPassword ? '隐藏' : '显示'}</button>
            </div>
          </div>
          {mode === 'register' && (
            <>
              <div className="mp-field">
                <label>确认密码</label>
                <input
                  type="password" value={password2} autoComplete="new-password" disabled={busy}
                  placeholder="再输一次密码"
                  onChange={(e) => setPassword2(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
                    if (!code) codeRef.current?.focus();
                    else void submit();
                  }}
                />
              </div>
              <div className="mp-field">
                <label>邮箱验证码</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    ref={codeRef} disabled={busy}
                    value={code} inputMode="numeric" style={{ flex: 1, minWidth: 0 }}
                    placeholder="6 位验证码" maxLength={6} autoComplete="one-time-code"
                    onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submit();
                    }}
                  />
                  <button
                    className="btn-line" style={{ whiteSpace: 'nowrap' }}
                    disabled={countdown > 0 || sendingCode || busy}
                    onClick={() => void sendCode()}
                  >{sendingCode ? '发送中…'
                    : countdown > 0 ? `${countdown}s 后重发` : '获取验证码'}</button>
                </div>
                <div className="mp-state" style={{ marginTop: 6, lineHeight: 1.6 }}>
                  {mail?.configured
                    ? '验证码会发到你的邮箱，5 分钟内有效。'
                    : '发信通道还没配（见下方）：注册必须验证码，先配好发信、发测试邮件确认，验证码才能发到邮箱。'}
                </div>
              </div>
            </>
          )}
          {error && <div className="form-err" role="alert">{error}</div>}
          <div className="mp-foot">
            <button
              className="btn-black" disabled={busy}
              onClick={() => void submit()}
            >{busy ? '处理中…' : mode === 'register' ? '注册并登录' : '登录'}</button>
          </div>
        </div>
      )}

      <div className="set-row">
        <div className="info"><b>本地数据</b>
          <p>导出已加载的对话、消息与记忆节点（不含 API Key；未打开过的对话只有元信息）</p></div>
        <button
          className="btn btn-line"
          onClick={() => {
            downloadBlob(new Blob([JSON.stringify({
              app: '忆链 MemChain', exportedAt: new Date().toISOString(),
              sessions: s.sessions, scopes: s.scopes,
            }, null, 2)], { type: 'application/json' }), 'memchain-data.json');
            s.showNotice(`已导出 ${s.sessions.length} 个对话`);
          }}
        >导出</button>
      </div>

      <div className="set-row">
        <div className="info"><b>清除本机偏好</b>
          <p>只清这台浏览器/壳里的主题、偏好、作用域、反馈、登录标记与
            界面记录（栏宽/折叠/团队导入标记等），
            不删本地服务里的对话、记忆与账号；清完自动刷新</p></div>
        <button
          className="btn btn-line" style={{ color: '#c62f3b' }}
          onClick={() => setConfirmClear(true)}
        >清除</button>
      </div>
      {confirmClear && (
        <div className="mc-dlg" onClick={() => setConfirmClear(false)}>
          <div className="mc-card" onClick={(e) => e.stopPropagation()}>
            <h3>清除本机偏好？主题、设置偏好、MCP/Skill 作用域、意见反馈
              与登录标记会被清掉并刷新界面；对话、记忆、账号与模型配置
              在本地服务里，不受影响；未发送草稿也会保留。</h3>
            <div className="mc-btns">
              <button className="mc-cancel" autoFocus onClick={() => setConfirmClear(false)}>
                取消
              </button>
              <button
                className="mc-danger"
                onClick={() => {
                  try {
                    Object.keys(localStorage)
                      .filter((k) => k.startsWith('memchain-') && k !== 'memchain-drafts-v1'
                      && k !== 'memchain-draft-current-v1'
                      && k !== 'memchain-node-drafts-v1')
                      .forEach((k) => localStorage.removeItem(k));
                  } catch { /* 存取不了也照样刷新 */ }
                  location.reload();
                }}
              >清除并刷新</button>
            </div>
          </div>
        </div>
      )}

      <div className="set-row">
        <div className="info"><b>模型用量</b>
          <p>本机累计约 {s.sessions.reduce((n, x) => n + x.messages
            .reduce((a, m) => a + Math.ceil(m.text.length * 0.6), 0), 0)
            .toLocaleString()} tokens（按已加载消息长度估算）</p></div>
        <button className="btn btn-line" onClick={() => {
          s.setSettingsSection('models');
        }}>查看模型</button>
      </div>

      <div className="set-group">发信通道</div>
      {offline ? (
        <p className="mp-intro">本地服务未连接，读不到发信配置。</p>
      ) : (
        <div className="provider-card">
          <b>{mail?.configured ? '已配置' : '未配置'}</b>
          <p className="mp-state" style={{ lineHeight: 1.7 }}>
            {mail
              ? `${mail.hint}（${mail.host}:${mail.port} SSL，服务器已预填）`
              : mailLoadError ?? '正在读取发信配置…'}
            {' '}你只需填两样：发信邮箱 + SMTP 授权码。授权码在 QQ 邮箱
            网页版「设置 → 账号 → POP3/IMAP/SMTP/Exchange/CardDAV/CalDAV
            服务」里开启 SMTP 后生成（不是邮箱登录密码）；填好保存，
            再点「发送测试邮件」收到才算通，之后注册验证码才能真发。
          </p>
          {mailLoadError && !mail && (
            <button className="btn-line" disabled={mailLoading} onClick={loadMail}>
              {mailLoading ? '读取中…' : '重新读取'}
            </button>
          )}
          <div className="mp-field" style={{ marginTop: 12 }}>
            <label>发信邮箱</label>
            <input
              type="email" value={mailUser} placeholder="发验证码用的邮箱"
              disabled={mailBusy !== null}
              onChange={(e) => setMailUser(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void saveMail();
              }}
            />
          </div>
          <div className="mp-field">
            <label>
              授权码（不是邮箱登录密码）
              {mail?.configured ? '，已保存过则留空不改' : ''}
            </label>
            <input
              type="password" value={mailPass} autoComplete="off"
              disabled={mailBusy !== null}
              placeholder="邮箱 SMTP 授权码"
              onChange={(e) => setMailPass(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void saveMail();
              }}
            />
          </div>
          {mailError && <div className="form-err" role="alert">{mailError}</div>}
          <div className="mp-foot">
            <button
              className="btn-line" disabled={mailBusy !== null}
              onClick={() => void testMail()}
            >{mailBusy === 'test' ? '发送中…' : '发送测试邮件'}</button>
            <button
              className="btn-black" disabled={mailBusy !== null}
              onClick={() => void saveMail()}
            >{mailBusy === 'save' ? '保存中…' : '保存发信配置'}</button>
          </div>
        </div>
      )}
    </>
  );
}
