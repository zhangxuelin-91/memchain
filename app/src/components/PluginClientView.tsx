// 双面插件界面（client）：在插件面板内打开插件自带的 UI。
// 安全口径：iframe sandbox="allow-scripts" 且不给 allow-same-origin，
// client 代码跑在不透明源里，拿不到宿主 DOM/存储/同源接口；
// 宿主只通过 srcdoc 注入桥对象 ctx 与 postMessage 通信。
// 桥契约：client 代码以 module/exports 形执行，导出 apply(ctx)；
// ctx.ui.register({ slot, title, html }) 或
// ctx.ui.register({ slot, title, render: () => html字符串 }) 注册界面区块，
// 桥在 iframe 内渲染（黑白基础样式），并 postMessage 回父级
// { type:'memchain-plugin-ui', plugin, slots:[{slot,title}], done?, error?, log? }。
// ctx.log 写 iframe 日志区并回传父级；ctx.config 为 profile patch 里
// 该插件的 config（读不到时为空对象）。关闭按钮卸载整个 iframe。
import { useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../lib/api';
import { scrubVerbatimText } from '../lib/paths';
import { IconClose, IconLayout, IconRefresh } from './icons';

interface SlotInfo { slot: string; title: string }
type Phase = 'code' | 'run' | 'ready' | 'error' | 'timeout';

const errText = (e: unknown) =>
  scrubVerbatimText(e instanceof Error ? e.message : String(e));
/** JSON 注入 <script> 前转义 <，防 client 代码里的 </script> 截断文档 */
const jsonForScript = (v: unknown) =>
  JSON.stringify(v ?? null).replace(/</g, '\\u003c');

// 宿主桥（iframe 内执行）：不用模板字符串语法，占位符由父级替换为 JSON。
const BRIDGE = `
(function () {
  var PLUGIN = __MC_NAME__;
  var VERSION = __MC_VERSION__;
  var CONFIG = __MC_CONFIG__;
  var CODE = __MC_CODE__;
  var root = document.getElementById('root');
  var logBox = document.getElementById('logs');
  var slots = [];
  var sections = {};
  var finished = false;
  var errored = false;
  function post(extra) {
    var msg = { type: 'memchain-plugin-ui', plugin: PLUGIN, slots: slots.slice() };
    if (extra) for (var k in extra) msg[k] = extra[k];
    // sandbox 不透明源拿不到父级 origin，只能用 *；父级按 event.source 校验
    try { parent.postMessage(msg, '*'); } catch (e) { /* 父级已关闭则忽略 */ }
  }
  function showError(message) {
    var box = document.createElement('div');
    box.className = 'mc-error';
    box.textContent = '插件界面出错：' + message;
    if (!slots.length) root.innerHTML = '';
    root.appendChild(box);
    if (!errored) { errored = true; post({ error: message, done: true }); }
    else post({ error: message });
  }
  function logLine(args) {
    var line = Array.prototype.map.call(args, function (a) {
      if (typeof a === 'string') return a;
      try { return JSON.stringify(a); } catch (e) { return String(a); }
    }).join(' ');
    var div = document.createElement('div');
    div.textContent = line;
    logBox.appendChild(div);
    while (logBox.children.length > 50) logBox.removeChild(logBox.firstChild);
    post({ log: line });
  }
  function renderInto(body, def) {
    function setHtml(html) { body.innerHTML = html == null ? '' : String(html); }
    try {
      if (typeof def.render === 'function') {
        var out = def.render();
        if (out && typeof out.then === 'function') {
          body.innerHTML = '<div class="mc-empty">渲染中…</div>';
          out.then(setHtml, function (e) {
            showError('界面区块「' + def.title + '」渲染失败：'
              + (e && e.message ? e.message : e));
          });
        } else setHtml(out);
      } else setHtml(def.html);
    } catch (e) {
      showError('界面区块「' + def.title + '」渲染失败：'
        + (e && e.message ? e.message : e));
    }
  }
  function register(def) {
    if (!def || typeof def !== 'object') {
      throw new Error('ctx.ui.register 需要 { slot, title, html }'
        + ' 或 { slot, title, render }');
    }
    var slot = typeof def.slot === 'string' && def.slot ? def.slot : 'main';
    var title = typeof def.title === 'string' && def.title ? def.title : slot;
    var norm = { slot: slot, title: title, html: def.html, render: def.render };
    var existing = sections[slot];
    if (existing) {
      existing.querySelector('.mc-slot-title').textContent = title;
      renderInto(existing.querySelector('.mc-slot-body'), norm);
      for (var i = 0; i < slots.length; i++) {
        if (slots[i].slot === slot) slots[i].title = title;
      }
    } else {
      if (!slots.length) root.innerHTML = '';
      var sec = document.createElement('section');
      sec.className = 'mc-slot';
      sec.innerHTML = '<div class="mc-slot-title"></div>'
        + '<div class="mc-slot-body"></div>';
      sec.querySelector('.mc-slot-title').textContent = title;
      root.appendChild(sec);
      sections[slot] = sec;
      slots.push({ slot: slot, title: title });
      renderInto(sec.querySelector('.mc-slot-body'), norm);
    }
    post(finished ? { done: true } : null);
  }
  var ctx = {
    plugin: { name: PLUGIN, version: VERSION },
    config: CONFIG,
    log: function () { logLine(arguments); },
    ui: { register: register }
  };
  window.addEventListener('error', function (ev) {
    showError(ev.message || '未知错误');
  });
  window.addEventListener('unhandledrejection', function (ev) {
    var r = ev.reason;
    showError(r && r.message ? r.message : String(r));
  });
  function finish() {
    finished = true;
    if (!slots.length && !errored) {
      root.innerHTML = '<div class="mc-empty">插件已加载，'
        + '但没有注册界面区块（ctx.ui.register）。</div>';
    }
    post({ done: true });
  }
  try {
    // 契约是 module/exports 形；顺手认三种常见 ESM 导出写法
    var code = CODE
      .replace(/^\\s*export\\s+default\\s+/m, 'module.exports.default = ')
      .replace(/^\\s*export\\s+(?:const|let|var)\\s+apply\\s*=/m, 'exports.apply =')
      .replace(/^\\s*export\\s+function\\s+apply\\s*\\(/m,
        'exports.apply = function apply(');
    var module = { exports: {} };
    var exports = module.exports;
    var require = function (id) {
      throw new Error('插件界面里不能 require("' + id + '")，请用宿主提供的 ctx');
    };
    new Function('module', 'exports', 'require', code)(module, exports, require);
    var exp = module.exports || {};
    var apply = exp.apply
      || (exp.default && exp.default.apply)
      || (typeof exp.default === 'function' ? exp.default : null)
      || (typeof exp === 'function' ? exp : null);
    if (typeof apply !== 'function') {
      throw new Error('client 代码没有导出 apply(ctx)');
    }
    var out = apply(ctx);
    if (out && typeof out.then === 'function') {
      out.then(finish, function (e) {
        showError(e && e.message ? e.message : String(e));
      });
    } else finish();
  } catch (e) {
    showError(e && e.message ? e.message : String(e));
  }
})();
`;

/** 组装 srcdoc：黑白基础样式跟随宿主当前主题变量，桥 + client 代码注入 */
function buildSrcdoc(args: {
  name: string; version: string; config: Record<string, unknown>; code: string;
}): string {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string, fallback: string) =>
    cs.getPropertyValue(n).trim() || fallback;
  const bridge = BRIDGE
    .replace('__MC_NAME__', () => jsonForScript(args.name))
    .replace('__MC_VERSION__', () => jsonForScript(args.version))
    .replace('__MC_CONFIG__', () => jsonForScript(args.config))
    .replace('__MC_CODE__', () => jsonForScript(args.code));
  return '<!doctype html><html><head><meta charset="utf-8"><style>'
    + ':root{'
    + `--ink:${v('--ink', '#101013')};--panel:${v('--panel', '#ffffff')};`
    + `--muted:${v('--muted', '#9a9ba3')};--line:${v('--line', '#e6e6ea')};`
    + `--chip:${v('--chip', '#f0f0f3')};--on-accent:${v('--on-accent', '#ffffff')};}`
    + '*{box-sizing:border-box}'
    + 'body{margin:0;padding:14px;color:var(--ink);background:var(--panel);'
    + 'font:13.5px/1.65 -apple-system,"Segoe UI","PingFang SC",'
    + '"Microsoft YaHei",sans-serif}'
    + '.mc-slot{border:1px solid var(--line);border-radius:12px;'
    + 'margin-bottom:12px;overflow:hidden}'
    + '.mc-slot-title{padding:9px 13px;font-weight:700;font-size:13px;'
    + 'background:var(--chip);border-bottom:1px solid var(--line)}'
    + '.mc-slot-body{padding:13px}'
    + '.mc-empty{color:var(--muted);text-align:center;padding:22px 10px}'
    + '.mc-error{border:1.5px solid var(--ink);border-radius:12px;'
    + 'padding:12px 14px;margin-bottom:12px;background:var(--chip);'
    + 'white-space:pre-wrap;word-break:break-word}'
    + '#logs{color:var(--muted);font-size:11.5px;white-space:pre-wrap;'
    + 'word-break:break-word}'
    + '#logs:empty{display:none}'
    + 'button{font:inherit;font-size:13px;font-weight:650;padding:8px 14px;'
    + 'border-radius:9px;border:1.5px solid var(--line);background:var(--panel);'
    + 'color:var(--ink);cursor:pointer}'
    + 'button:hover{border-color:var(--ink)}'
    + 'input,select,textarea{font:inherit;font-size:13.5px;padding:9px 11px;'
    + 'border:1.5px solid var(--line);border-radius:10px;background:var(--panel);'
    + 'color:var(--ink);outline:none}'
    + 'input:focus,select:focus,textarea:focus{border-color:var(--ink)}'
    + 'a{color:inherit}'
    + '</style></head><body>'
    + '<div id="root"><div class="mc-empty">插件界面加载中…</div></div>'
    + '<div id="logs"></div>'
    + `<script>${bridge}</script>`
    + '</body></html>';
}

export default function PluginClientView(props: {
  name: string;
  version?: string;
  /** 显式 config（不传则读 profile patch 里该插件的 config） */
  config?: Record<string, unknown>;
  onClose: () => void;
}) {
  const { name, onClose } = props;
  const [phase, setPhase] = useState<Phase>('code');
  const [code, setCode] = useState<string | null>(null);
  const [version, setVersion] = useState(props.version ?? '');
  const [config, setConfig] = useState<Record<string, unknown>>(props.config ?? {});
  const [slots, setSlots] = useState<SlotInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [reloadKey, setReloadKey] = useState(0);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const doneRef = useRef(false);

  // 拉 client 代码（+ profile patch config，读不到不挡界面）
  useEffect(() => {
    let cancelled = false;
    doneRef.current = false;
    setPhase('code');
    setCode(null);
    setSlots([]);
    setError(null);
    setLogs([]);
    void (async () => {
      try {
        const [client, profile] = await Promise.all([
          api.getPluginClient(name),
          props.config
            ? Promise.resolve(null)
            : api.getPluginProfile().catch(() => null),
        ]);
        if (cancelled) return;
        if (!client.hasClient || !client.code) {
          setPhase('error');
          setError(client.hint || `插件 ${name} 没有界面（client），只有工具面`);
          return;
        }
        setVersion(client.version || props.version || '');
        if (!props.config) {
          setConfig(profile?.patch.find((p) => p.name === name)?.config ?? {});
        }
        setCode(client.code);
        setPhase('run');
      } catch (e) {
        if (cancelled) return;
        setPhase('error');
        setError(`插件界面没打开：${errText(e)}`);
      }
    })();
    return () => { cancelled = true; };
    // props.config/version 只作初值，变化不重拉（重载按钮手动触发）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, reloadKey]);

  // 桥回传：只认本 iframe 发来的 memchain-plugin-ui 消息
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (!iframeRef.current || ev.source !== iframeRef.current.contentWindow) return;
      const d = ev.data as {
        type?: unknown; plugin?: unknown; slots?: unknown;
        done?: unknown; error?: unknown; log?: unknown;
      } | null;
      if (!d || d.type !== 'memchain-plugin-ui' || d.plugin !== name) return;
      if (Array.isArray(d.slots)) {
        setSlots(d.slots
          .filter((s): s is SlotInfo => !!s && typeof s === 'object'
            && typeof (s as SlotInfo).slot === 'string')
          .map((s) => ({
            slot: s.slot,
            title: typeof s.title === 'string' && s.title ? s.title : s.slot,
          })));
      }
      if (typeof d.log === 'string' && d.log) {
        setLogs((prev) => [...prev.slice(-49), d.log as string]);
      }
      if (typeof d.error === 'string' && d.error) {
        doneRef.current = true;
        setPhase('error');
        setError(`插件 ${name} 界面出错：${d.error}`);
      } else if (d.done === true) {
        doneRef.current = true;
        setPhase((p) => (p === 'error' ? p : 'ready'));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [name]);

  // apply 长时间不返回也不报错：提示超时，不杀 iframe（可能还在跑）
  useEffect(() => {
    if (phase !== 'run') return;
    const t = setTimeout(() => {
      if (!doneRef.current) setPhase('timeout');
    }, 10_000);
    return () => clearTimeout(t);
  }, [phase, reloadKey]);

  const configJson = JSON.stringify(config);
  const srcdoc = useMemo(
    () => (code === null ? null : buildSrcdoc({
      name, version, code,
      config: JSON.parse(configJson) as Record<string, unknown>,
    })),
    [code, name, version, configJson],
  );

  const status = phase === 'code' ? '正在读取插件界面代码…'
    : phase === 'run' ? '界面加载中…'
      : phase === 'ready'
        ? (slots.length ? `已加载 ${slots.length} 个界面区块` : '已加载，插件没有注册界面区块')
        : phase === 'timeout' ? '加载超时，插件可能还在运行，可重新加载或关闭'
          : '界面出错';

  return (
    <div className="plug-client">
      <div className="plug-client-head">
        <span className="ic-inline">{IconLayout}<b>{name} 界面</b></span>
        {version && <span className="src-badge">v{version}</span>}
        {slots.map((s) => (
          <span className="src-badge" key={s.slot}>{s.title}</span>
        ))}
        <span className="plug-client-status" role="status">{status}</span>
        <span style={{ flex: 1 }} />
        <button
          className="icon-btn sm" title="重新加载插件界面" aria-label="重新加载插件界面"
          onClick={() => setReloadKey((k) => k + 1)}
        >{IconRefresh}</button>
        <button
          className="icon-btn sm" title="关闭插件界面" aria-label="关闭插件界面"
          onClick={onClose}
        >{IconClose}</button>
      </div>
      {error && <div className="form-err" role="alert" style={{ margin: 12 }}>{error}</div>}
      {srcdoc !== null && (
        <iframe
          key={reloadKey}
          ref={iframeRef}
          title={`${name} 插件界面`}
          sandbox="allow-scripts"
          srcDoc={srcdoc}
        />
      )}
      {logs.length > 0 && (
        <details className="plug-client-logs">
          <summary>插件日志（{logs.length}）</summary>
          <pre>{logs.join('\n')}</pre>
        </details>
      )}
    </div>
  );
}
