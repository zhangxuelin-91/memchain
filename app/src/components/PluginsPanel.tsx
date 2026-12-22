// 插件 / Skill / MCP 管理（设置 → 连接器 与左栏「插件」共用同一组件）。
// 插件：已安装登记列表 + 本地导入 package.json（须含 dsh.bundle）+
//       粘贴代码在 sidecar vm 沙箱真加载验证注册的工具。
// Skill：扫描本机目录 + 按路径导入，实时搜索；只读检测，不假装已启用。
// MCP：可视化配置持久化 + 真启动握手测试；env 打码值保存时不回写。
import { useCallback, useEffect, useRef, useState } from 'react';
import * as api from '../lib/api';
import type { McpServer, PluginInfo, SkillInfo } from '../lib/types';
import { useAppStore } from '../store/useAppStore';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const MASKED = /^••••/;

type Tab = 'plugins' | 'skills' | 'mcp';

export default function PluginsPanel() {
  const s = useAppStore();
  const offline = s.conn !== 'online';
  const [tab, setTab] = useState<Tab>('plugins');
  if (offline) {
    return (
      <div className="empty"><div className="ring-lg" />
        本地服务未连接<br />插件 / Skill / MCP 配置保存在本地服务里，连上 sidecar 后再管理
      </div>
    );
  }
  return (
    <div>
      <div className="plug-tabs">
        {([['plugins', '插件'], ['skills', 'Skill'], ['mcp', 'MCP']] as [Tab, string][])
          .map(([id, label]) => (
            <button
              key={id} className={tab === id ? 'on' : ''}
              onClick={() => setTab(id)}
            >{label}</button>
          ))}
      </div>
      {tab === 'plugins' && <PluginsTab />}
      {tab === 'skills' && <SkillsTab />}
      {tab === 'mcp' && <McpTab />}
    </div>
  );
}

function PluginsTab() {
  const showNotice = useAppStore((st) => st.showNotice);
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [loadResult, setLoadResult] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      setPlugins(await api.listPlugins());
      setError(null);
    } catch (e) {
      setError(`插件列表没读出来：${errText(e)}`);
    }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  const importManifest = async (file: File) => {
    setBusy(true);
    setError(null);
    try {
      const manifest = JSON.parse(await file.text()) as Record<string, unknown>;
      const name = await api.installPlugin(manifest);
      await refresh();
      showNotice(`插件 ${name} 已登记安装`);
    } catch (e) {
      setError(e instanceof SyntaxError
        ? '这个文件不是合法 JSON：请选择插件的 package.json。'
        : `导入失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (name: string) => {
    setBusy(true);
    try {
      await api.deletePlugin(name);
      await refresh();
      showNotice(`已移除插件 ${name}`);
    } catch (e) {
      setError(`移除失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const verifyCode = async () => {
    if (!code.trim()) { setError('先粘贴插件代码（导出 apply(ctx) 的 JS）。'); return; }
    setBusy(true);
    setError(null);
    setLoadResult(null);
    try {
      const r = await api.loadPluginCode(code);
      setLoadResult(r.tools.length
        ? `${r.hint}：${r.tools.map((t) => t.name).join('、')}`
        : `${r.hint}，但没有注册任何工具`);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      {plugins === null && !error && <p className="mp-intro">正在读取已安装插件…</p>}
      {plugins?.length === 0 && (
        <div className="empty"><div className="ring-lg" />
          还没有已安装插件<br />导入 DSH 插件的 package.json 登记安装
        </div>
      )}
      {plugins?.map((p) => (
        <div className="plug-card" key={p.name}>
          <b>{p.name}</b>
          {p.version && <span className="mp-tag">v{p.version}</span>}
          <p>{p.enabled ? '已启用（登记状态）' : '未启用'}
            {p.installedAt ? ` · 安装于 ${new Date(p.installedAt).toLocaleDateString('zh-CN')}` : ''}
          </p>
          <div className="plug-meta">
            <button
              className="btn-line mp-del" disabled={busy}
              onClick={() => void remove(p.name)}
            >移除</button>
          </div>
        </div>
      ))}
      <input
        ref={fileRef} type="file" accept=".json,application/json" hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void importManifest(f);
        }}
      />
      <button
        className="mp-add" disabled={busy}
        onClick={() => fileRef.current?.click()}
      >＋ 本地导入插件（选择 package.json）</button>
      <div className="set-group">验证插件代码</div>
      <p className="mp-intro">
        粘贴导出 apply(ctx) 的插件 JS，在本地服务的沙箱里真加载一次，
        看它注册了哪些工具（沙箱无文件/网络直达）。
      </p>
      <div className="mp-field">
        <textarea
          className="code-input" rows={5} value={code}
          placeholder="module.exports = { apply(ctx) { ctx.tools.register({ name: 'hello', desc: '示例' }) } }"
          onChange={(e) => setCode(e.target.value)}
        />
      </div>
      {loadResult && <div className="form-ok" role="status">{loadResult}</div>}
      {error && <div className="form-err" role="alert">{error}</div>}
      <div className="mp-foot">
        <button
          className="btn-black" disabled={busy}
          onClick={() => void verifyCode()}
        >{busy ? '处理中…' : '沙箱加载验证'}</button>
      </div>
    </div>
  );
}

function SkillsTab() {
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [scanned, setScanned] = useState<{ dir: string; source: string; found: number }[]>([]);
  const [query, setQuery] = useState('');
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const detect = useCallback(async () => {
    setBusy(true);
    try {
      const r = await api.detectSkills();
      setSkills(r.skills);
      setScanned(r.scanned);
      setError(null);
    } catch (e) {
      setError(`Skill 检测失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => { void detect(); }, [detect]);

  const importPath = async () => {
    if (!path.trim()) { setError('先填 Skill 路径（单个 Skill 文件夹或装有多个 Skill 的目录）。'); return; }
    setBusy(true);
    setError(null);
    try {
      const found = await api.importSkills(path);
      setSkills((prev) => {
        const byPath = new Map((prev ?? []).map((x) => [x.path, x]));
        for (const x of found) byPath.set(x.path, x);
        return [...byPath.values()];
      });
      setPath('');
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const q = query.trim().toLowerCase();
  const visible = (skills ?? []).filter(
    (x) => !q || x.name.toLowerCase().includes(q) || x.desc.toLowerCase().includes(q),
  );

  return (
    <div>
      <p className="mp-intro">
        自动检测本机 Skill 目录{scanned.length
          ? `（${scanned.map((x) => `${x.source} ${x.found} 个`).join('、')}）` : ''}。
        检测结果只读展示，作用域在对话右键菜单里管。
      </p>
      <div className="mp-field">
        <input
          className="v39-search" placeholder="搜索 Skill…"
          value={query} onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      {skills === null && !error && <p className="mp-intro">正在检测本机 Skill…</p>}
      {skills !== null && visible.length === 0 && (
        <div className="empty"><div className="ring-lg" />
          {q ? '没有匹配的 Skill' : '本机目录里还没检测到 Skill'}
        </div>
      )}
      {visible.slice(0, 25).map((x) => (
        <div className="v39-row" key={x.path}>
          <div className="grow">
            <b>{x.name}</b>
            <small title={x.path}>{x.desc || x.path}</small>
          </div>
          <span className="tagchip">{x.source}</span>
        </div>
      ))}
      {visible.length > 25 && (
        <p className="mp-intro">共 {visible.length} 个，只显示前 25 个，搜索缩小范围。</p>
      )}
      <div className="set-group">按路径导入</div>
      <div className="mp-field">
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            style={{ flex: 1 }} value={path}
            placeholder="如 D:\skills\my-skill 或 /home/you/skills"
            onChange={(e) => setPath(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void importPath(); }}
          />
          <button className="btn-line" disabled={busy} onClick={() => void importPath()}>
            导入
          </button>
          <button className="btn-line" disabled={busy} onClick={() => void detect()}>
            重新检测
          </button>
        </div>
      </div>
      {error && <div className="form-err" role="alert">{error}</div>}
    </div>
  );
}

interface McpDraft extends McpServer {
  argsText: string;
  envText: string;
}

const toDraft = (sv: McpServer): McpDraft => ({
  ...sv,
  argsText: sv.args.join(' '),
  envText: Object.entries(sv.env).map(([k, v]) => `${k}=${v}`).join('\n'),
});
const fromDraft = (d: McpDraft): McpServer => ({
  name: d.name.trim(),
  command: d.command.trim(),
  args: d.argsText.split(/\s+/).map((x) => x.trim()).filter(Boolean),
  env: Object.fromEntries(
    d.envText.split('\n').map((line) => line.trim()).filter(Boolean)
      .map((line) => {
        const i = line.indexOf('=');
        return i < 0 ? [line, ''] : [line.slice(0, i).trim(), line.slice(i + 1).trim()];
      })
      .filter(([k]) => k),
  ),
});

function McpTab() {
  const showNotice = useAppStore((st) => st.showNotice);
  const [drafts, setDrafts] = useState<McpDraft[] | null>(null);
  // 已存 env 原值界面拿不到（GET 打码）：记下打码键，保存时剔除，
  // 避免把 ••••尾号 写回去覆盖真值；代价是未改动的 env 会被清掉，
  // 所以保存前明确提醒，改过的键（新值）正常保存。
  const [maskedKeys, setMaskedKeys] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<Record<number, string>>({});

  const refresh = useCallback(async () => {
    try {
      const servers = await api.listMcpServers();
      setDrafts(servers.map(toDraft));
      setMaskedKeys(Object.fromEntries(servers.map((sv) => [
        sv.name,
        Object.entries(sv.env).filter(([, v]) => MASKED.test(v)).map(([k]) => k),
      ])));
      setError(null);
    } catch (e) {
      setError(`MCP 配置没读出来：${errText(e)}`);
    }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  const patch = (i: number, p: Partial<McpDraft>) =>
    setDrafts((prev) => (prev ? prev.map((d, j) => (j === i ? { ...d, ...p } : d)) : prev));

  const save = async () => {
    if (!drafts) return;
    const servers = drafts.map(fromDraft).filter((sv) => sv.name || sv.command);
    if (servers.some((sv) => !sv.name || !sv.command)) {
      setError('每个 MCP 服务器都要填名称和启动命令，空行请删掉。');
      return;
    }
    // 打码值不能回写（会覆盖真值），也不能悄悄删掉：拦下保存，
    // 让用户重填真值，或删掉那一行明确表示不要这个变量。
    const masked: string[] = [];
    for (const sv of servers) {
      for (const k of maskedKeys[sv.name] ?? []) {
        if (MASKED.test(sv.env[k] ?? '')) masked.push(`${sv.name}.${k}`);
      }
    }
    if (masked.length) {
      setError(`已存环境变量 ${masked.join('、')} 只显示尾号，界面拿不到真值，`
        + '直接保存会把它覆盖掉。保存前请重填这些变量的真值，或删掉对应行。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const count = await api.saveMcpServers(servers);
      await refresh();
      showNotice(`已保存 ${count} 个 MCP 服务器`);
    } catch (e) {
      setError(`保存失败：${errText(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const test = async (i: number) => {
    if (!drafts) return;
    const sv = fromDraft(drafts[i]);
    if (!sv.command) { setError('先填启动命令再测试。'); return; }
    // 打码 env 测不出真连接：剔除并明说
    const masked = Object.entries(sv.env).filter(([, v]) => MASKED.test(v)).map(([k]) => k);
    for (const k of masked) delete sv.env[k];
    setBusy(true);
    setError(null);
    try {
      const hint = await api.testMcpServer(sv);
      setTestResult((prev) => ({
        ...prev,
        [i]: masked.length
          ? `${hint}（${masked.join('、')} 是打码值未参与测试）` : hint,
      }));
    } catch (e) {
      setTestResult((prev) => ({ ...prev, [i]: `连接失败：${errText(e)}` }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <p className="mp-intro">
        MCP 服务器配置保存在本地服务里；「测试连接」会真启动命令做握手。
        环境变量已存的值只显示尾号，改动时填新值。
      </p>
      {drafts === null && !error && <p className="mp-intro">正在读取 MCP 配置…</p>}
      {drafts?.length === 0 && (
        <div className="empty"><div className="ring-lg" />还没有 MCP 服务器</div>
      )}
      {drafts?.map((d, i) => (
        <div className="provider-card" key={i}>
          <div className="mp-field">
            <label>名称</label>
            <input value={d.name} placeholder="如 filesystem"
              onChange={(e) => patch(i, { name: e.target.value })} />
          </div>
          <div className="mp-field">
            <label>启动命令</label>
            <input value={d.command} placeholder="如 npx"
              onChange={(e) => patch(i, { command: e.target.value })} />
          </div>
          <div className="mp-field">
            <label>参数（空格分隔）</label>
            <input value={d.argsText} placeholder="-y @modelcontextprotocol/server-filesystem ."
              onChange={(e) => patch(i, { argsText: e.target.value })} />
          </div>
          <div className="mp-field">
            <label>环境变量（每行 KEY=value，已存值打码显示）</label>
            <textarea
              className="code-input" rows={2} value={d.envText}
              placeholder="API_KEY=…"
              onChange={(e) => patch(i, { envText: e.target.value })}
            />
          </div>
          {testResult[i] && <div className="form-ok" role="status">{testResult[i]}</div>}
          <div className="mp-foot">
            <button
              className="btn-line mp-del" disabled={busy}
              onClick={() => setDrafts((prev) => prev?.filter((_, j) => j !== i) ?? prev)}
            >删除</button>
            <button
              className="btn-line" disabled={busy}
              onClick={() => void test(i)}
            >测试连接</button>
          </div>
        </div>
      ))}
      <button
        className="mp-add" disabled={busy || drafts === null}
        onClick={() => setDrafts((prev) => [...(prev ?? []),
          toDraft({ name: '', command: '', args: [], env: {} })])}
      >＋ 添加 MCP 服务器</button>
      {error && <div className="form-err" role="alert">{error}</div>}
      <div className="mp-foot">
        <button
          className="btn-black" disabled={busy || drafts === null}
          onClick={() => void save()}
        >{busy ? '处理中…' : '保存 MCP 配置'}</button>
      </div>
    </div>
  );
}
