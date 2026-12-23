// 插件 / Skill / MCP 管理（设置 → 连接器 与左栏「插件」共用同一组件）。
// 插件市场：已安装（启停/卸载/作用域）/ 发现（社区目录一键安装）/
// 添加（npm/GitHub#ref/本地目录/离线包 .tgz 真解包校验，须含
// dsh.bundle + cordis.patch.yml）+ 沙箱真加载验证工具。
// 分类/来源/作用域走落库字段（PluginInfo），不靠硬编码目录猜。
// Skill：扫描本机目录 + 按路径导入，实时搜索；只读检测，不假装已启用。
// MCP：可视化配置持久化 + 真启动握手测试；env 打码值保存时不回写。
import { useCallback, useEffect, useRef, useState } from 'react';
import * as api from '../lib/api';
import {
  extractTgzTextFiles, inspectBundleFiles, parseGithubSpec,
} from '../lib/pluginBundle';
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

// 插件市场目录（单文件 DISCOVER + 内置 bundle）：发现页索引为社区目录，
// 安装时真拉 npm/GitHub 的 package.json 交后端校验 dsh.bundle 登记，
// 分类/来源随安装落库；拉不到/不是 DSH 插件就如实报错，不假装已安装。
// catOf 只作旧登记（无落库分类）的兜底展示。
const PLUG_CATS = ['全部', '记忆', 'Skills', 'Tools', 'Web',
  'Infrastructure', 'Integration', 'Workflow', 'Experimental'];
const BUILTIN_PLUGINS = [
  { name: 'memchain-memory', desc: '忆链记忆引擎：TAG+RAG+SLC 链式记忆、会话树、控制台（内置 bundle）', cat: '记忆' },
  { name: 'memchain-team', desc: '局域网团队协作：队长权威、邀请码、成员镜像（内置 bundle）', cat: 'Workflow' },
];
const DISCOVER = [
  { name: 'dsh-marketplace', desc: 'DSH 社区插件市场：浏览、搜索并一键安装社区插件', cat: 'Infrastructure', src: 'npm' },
  { name: '@dsh-electron/dsh-plugin-git', desc: 'Git 面板：仓库状态、提交与分支可视化', cat: 'Tools', src: 'npm' },
  { name: '@deepseek-ai/dsh-experimental-session-search', desc: '会话全文搜索（官方实验插件）', cat: 'Experimental', src: 'npm' },
];
const catOf = (name: string) =>
  [...BUILTIN_PLUGINS, ...DISCOVER].find((x) => x.name === name)?.cat;

async function fetchNpmManifest(
  spec: string,
): Promise<{ manifest: Record<string, unknown>; source: string }> {
  // 支持 name / @scope/name / name@版本 / @scope/name@版本
  const at = spec.lastIndexOf('@');
  const name = at > 0 ? spec.slice(0, at) : spec;
  const version = at > 0 ? spec.slice(at + 1) : 'latest';
  const r = await fetch(
    `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`);
  if (!r.ok) throw new Error(`npm 上找不到 ${spec}（${r.status}），检查包名或网络`);
  return {
    manifest: (await r.json()) as Record<string, unknown>,
    source: `npm:${spec}`,
  };
}
async function fetchGithubManifest(
  spec: string,
): Promise<{ manifest: Record<string, unknown>; source: string }> {
  const parsed = parseGithubSpec(spec);
  const r = await fetch(parsed.rawUrl);
  if (!r.ok) {
    throw new Error(
      `读不到 ${parsed.owner}/${parsed.repo}`
      + `${parsed.ref ? `#${parsed.ref}` : ''} 的 package.json（${r.status}），检查仓库名/分支`);
  }
  return {
    manifest: (await r.json()) as Record<string, unknown>,
    source: parsed.source,
  };
}

function PluginsTab() {
  const showNotice = useAppStore((st) => st.showNotice);
  const [sub, setSub] = useState<'installed' | 'discover' | 'add'>('installed');
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [loadResult, setLoadResult] = useState<string | null>(null);
  const [cat, setCat] = useState('全部');
  const [query, setQuery] = useState('');
  const [addMode, setAddMode] = useState<'npm' | 'git' | 'local' | 'tarball'>('npm');
  const [spec, setSpec] = useState('');
  const [scopeDraft, setScopeDraft] = useState<Record<string, string>>({});
  const dirRef = useRef<HTMLInputElement>(null);
  const tgzRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try {
      setPlugins(await api.listPlugins());
      setError(null);
    } catch (e) {
      setError(`插件列表没读出来：${errText(e)}`);
    }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  const installManifest = async (
    manifest: Record<string, unknown>,
    meta?: { category?: string; source?: string },
    notice?: string,
  ) => {
    const name = await api.installPlugin(manifest, meta);
    await refresh();
    showNotice(notice ?? `插件 ${name} 已登记安装并启用`);
    setSub('installed');
  };
  const installFrom = async (
    kind: 'npm' | 'git', value: string, category?: string,
  ) => {
    const v = value.trim();
    if (!v) { setError(kind === 'npm' ? '先填 npm 包名' : '先填 GitHub 仓库 owner/repo'); return; }
    setBusy(true);
    setError(null);
    try {
      const { manifest, source } = kind === 'npm'
        ? await fetchNpmManifest(v) : await fetchGithubManifest(v);
      await installManifest(manifest, { category, source });
    } catch (e) {
      setError(`安装失败：${errText(e)}`);
    } finally { setBusy(false); }
  };
  // 本地目录 / 离线包：真校验（manifest+patch+bundle 入口）+
  // 沙箱真加载注册工具，全过才登记；任一步失败如实报错不登记。
  const importBundleFiles = async (
    files: Map<string, string>, source: string,
  ) => {
    const insp = inspectBundleFiles(files);
    const loaded = await api.loadPluginCode(insp.bundleCode);
    const tools = loaded.tools.map((t) => t.name).join('、') || '无工具';
    await installManifest(
      insp.manifest,
      { category: insp.category || undefined, source },
      `插件 ${String(insp.manifest.name)} 已校验安装并启用`
      + `（patch ${insp.patchEntries.length} 条，沙箱注册工具：${tools}）`,
    );
  };
  const importLocalDir = async (picked: FileList) => {
    setBusy(true);
    setError(null);
    try {
      const files = new Map<string, string>();
      for (const f of [...picked]) {
        // webkitRelativePath 形如 文件夹/dist/index.js，剥掉顶层文件夹名
        const rel = (f.webkitRelativePath || f.name).split('/').slice(1).join('/');
        if (!rel || rel.includes('node_modules/')) continue;
        files.set(rel, /\.(json|ya?ml|m?js|cjs|ts|md|txt)$/i.test(rel)
          ? await f.text() : '');
      }
      if (!files.size) throw new Error('这个文件夹是空的');
      await importBundleFiles(files, 'local');
    } catch (e) {
      setError(`导入失败：${errText(e)}`);
    } finally { setBusy(false); }
  };
  const importTarball = async (file: File) => {
    setBusy(true);
    setError(null);
    try {
      const files = await extractTgzTextFiles(file);
      await importBundleFiles(files, `tarball:${file.name}`);
    } catch (e) {
      setError(`离线包导入失败：${errText(e)}`);
    } finally { setBusy(false); }
  };
  const saveScope = async (p: PluginInfo) => {
    const draft = (scopeDraft[p.name] ?? '').trim();
    const scope = draft
      ? draft.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean)
      : null;
    setBusy(true);
    setError(null);
    try {
      await api.setPluginScope(p.name, scope);
      await refresh();
      showNotice(scope
        ? `${p.name} 作用域已收窄到 ${scope.length} 个对话`
        : `${p.name} 作用域已设为全部对话`);
    } catch (e) {
      setError(`作用域保存失败：${errText(e)}`);
    } finally { setBusy(false); }
  };
  const remove = async (name: string) => {
    setBusy(true);
    try {
      await api.deletePlugin(name);
      await refresh();
      showNotice(`已移除插件 ${name}`);
    } catch (e) {
      setError(`移除失败：${errText(e)}`);
    } finally { setBusy(false); }
  };
  const toggle = async (p: PluginInfo) => {
    setBusy(true);
    try {
      await api.setPluginEnabled(p.name, !p.enabled);
      await refresh();
      showNotice(`${p.name} ${p.enabled ? '已停用' : '已启用'}`);
    } catch (e) {
      setError(`启停失败：${errText(e)}`);
    } finally { setBusy(false); }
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
    } finally { setBusy(false); }
  };

  const installedNames = new Set((plugins ?? []).map((x) => x.name));
  const q = query.trim().toLowerCase();
  const matchQ = (name: string, desc: string) =>
    !q || name.toLowerCase().includes(q) || desc.toLowerCase().includes(q);
  const catRow = (
    <div className="cat-row">
      {PLUG_CATS.map((c) => (
        <button
          key={c} className={`cat-chip${cat === c ? ' on' : ''}`}
          onClick={() => setCat(c)}
        >{c}</button>
      ))}
    </div>
  );
  const ADD_META = {
    npm: ['npm 包名', '如 @scope/dsh-plugin-xxx（可带 @版本）'],
    git: ['GitHub 仓库', 'github:owner/repo#分支/tag/commit'],
    local: ['本地插件文件夹', '选择含 package.json 与 cordis.patch.yml 的文件夹'],
    tarball: ['离线包 .tgz', '选择 .tgz 后真解包校验安装'],
  } as const;
  const addCmd = `等效命令：dsh plugin --profile memchain add ${
    addMode === 'git' && spec && !spec.startsWith('github:')
      ? `github:${spec}` : spec || '<spec>'}`;

  return (
    <div>
      <div className="plug-tabs sub">
        {([['installed', '已安装'], ['discover', '发现'], ['add', '添加']] as const)
          .map(([id, label]) => (
            <button
              key={id} className={sub === id ? 'on' : ''}
              onClick={() => { setSub(id); setError(null); }}
            >{label}</button>
          ))}
      </div>
      {sub !== 'add' && (
        <>
          <div className="mp-field">
            <input
              className="v39-search" placeholder="搜索插件…"
              value={query} onChange={(e) => setQuery(e.target.value)}
            />
          </div>
          {catRow}
        </>
      )}

      {sub === 'installed' && (
        <>
          {plugins === null && !error && <p className="mp-intro">正在读取已安装插件…</p>}
          {BUILTIN_PLUGINS
            .filter((b) => (cat === '全部' || b.cat === cat) && matchQ(b.name, b.desc))
            .map((b) => (
              <div className="plug-card" key={b.name}>
                <b>{b.name}</b><span className="mp-tag">内置</span>
                <p>{b.desc}</p>
                <div className="plug-meta">
                  <span className="src-badge">内置</span>
                  <span className="src-badge">{b.cat}</span>
                  <span className="src-badge">随软件提供，不可卸载</span>
                </div>
              </div>
            ))}
          {(plugins ?? [])
            .filter((p) => (cat === '全部'
              || (p.category || catOf(p.name)) === cat)
              && matchQ(p.name, p.category))
            .map((p) => (
              <div className="plug-card" key={p.name}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 11 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <b>{p.name}</b>
                    {p.version && <span className="mp-tag">v{p.version}</span>}
                    <p>{p.enabled ? '已启用' : '已停用'}
                      {p.installedAt
                        ? ` · 安装于 ${new Date(p.installedAt).toLocaleDateString('zh-CN')}`
                        : ''}
                    </p>
                  </div>
                  <button
                    className={`switch${p.enabled ? ' on' : ''}`}
                    aria-label={`${p.enabled ? '停用' : '启用'} ${p.name}`}
                    disabled={busy} onClick={() => void toggle(p)}
                  />
                </div>
                <div className="plug-meta">
                  {(p.category || catOf(p.name)) && (
                    <span className="src-badge">{p.category || catOf(p.name)}</span>
                  )}
                  {p.source && <span className="src-badge">{p.source}</span>}
                  <span className="src-badge">
                    {p.scope === null
                      ? '作用域：全部对话'
                      : `作用域：${p.scope.length} 个对话`}
                  </span>
                  <button
                    className="btn-line mp-del" disabled={busy}
                    onClick={() => void remove(p.name)}
                  >卸载</button>
                </div>
                <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                  <input
                    style={{ flex: 1 }} disabled={busy}
                    placeholder={p.scope === null
                      ? '收窄作用域：填对话 id（逗号分隔），留空保存 = 全部对话'
                      : `当前：${p.scope.join(', ')}（改后保存，留空 = 全部对话）`}
                    value={scopeDraft[p.name] ?? ''}
                    onChange={(e) => setScopeDraft(
                      (prev) => ({ ...prev, [p.name]: e.target.value }))}
                  />
                  <button
                    className="btn-line" disabled={busy}
                    onClick={() => void saveScope(p)}
                  >保存作用域</button>
                </div>
              </div>
            ))}
          {plugins?.length === 0 && cat === '全部' && !q && (
            <p className="mp-intro">
              除内置外还没有已安装插件：到「发现」一键安装，或「添加」从 npm/GitHub/本地导入。
            </p>
          )}
        </>
      )}

      {sub === 'discover' && (
        <>
          {DISCOVER
            .filter((d) => (cat === '全部' || d.cat === cat) && matchQ(d.name, d.desc))
            .map((d) => (
              <div className="plug-card" key={d.name}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 11 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <b>{d.name}</b>
                    <p>{d.desc}</p>
                    <div className="plug-meta">
                      <span className="src-badge">{d.src}</span>
                      <span className="src-badge">{d.cat}</span>
                    </div>
                  </div>
                  <button
                    className="chip-btn" disabled={busy || installedNames.has(d.name)}
                    onClick={() => void installFrom('npm', d.name, d.cat)}
                  >{installedNames.has(d.name) ? '已安装' : busy ? '安装中…' : '安装'}</button>
                </div>
              </div>
            ))}
          {DISCOVER.filter((d) => (cat === '全部' || d.cat === cat)
            && matchQ(d.name, d.desc)).length === 0 && (
            <div className="empty">该分类/搜索下暂无插件</div>
          )}
          <p className="mp-intro">
            发现页索引来自社区插件市场与 GitHub 的 dsh-plugin 主题；DSH 本身不预置
            官方索引。安装时拉取该包的 package.json 校验 dsh.bundle 后登记，
            分类与来源随安装落库；不是 DSH 插件会被拒绝并说明原因。
          </p>
        </>
      )}

      {sub === 'add' && (
        <>
          <div className="cat-row">
            {([['npm', 'npm'], ['git', 'GitHub'], ['local', '本地'], ['tarball', '离线包']] as const)
              .map(([id, label]) => (
                <button
                  key={id} className={`cat-chip${addMode === id ? ' on' : ''}`}
                  onClick={() => setAddMode(id)}
                >{label}</button>
              ))}
          </div>
          <div className="mp-field">
            <label>{ADD_META[addMode][0]}</label>
            {(addMode === 'npm' || addMode === 'git') && (
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  style={{ flex: 1 }} value={spec}
                  placeholder={ADD_META[addMode][1]}
                  onChange={(e) => setSpec(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void installFrom(addMode, spec);
                  }}
                />
                <button
                  className="btn primary" disabled={busy}
                  onClick={() => void installFrom(addMode, spec)}
                >{busy ? '安装中…' : '安装'}</button>
              </div>
            )}
            {addMode === 'local' && (
              <>
                <button
                  className="mp-add" disabled={busy}
                  onClick={() => dirRef.current?.click()}
                >＋ 选择插件文件夹校验安装</button>
                <p className="mp-intro" style={{ marginTop: 10 }}>
                  读取文件夹里的 package.json、cordis.patch.yml 与
                  dsh.bundle 入口，沙箱真加载注册工具后才登记；
                  缺任一项都会如实报错，不登记跑不起来的包。
                </p>
              </>
            )}
            {addMode === 'tarball' && (
              <>
                <button
                  className="mp-add" disabled={busy}
                  onClick={() => tgzRef.current?.click()}
                >选择 .tgz 离线包解包校验安装</button>
                <p className="mp-intro" style={{ marginTop: 10 }}>
                  真解包校验（拒绝路径穿越/符号链接条目），再按
                  manifest + cordis.patch.yml + bundle 入口全量校验、
                  沙箱真加载后登记。
                </p>
              </>
            )}
            {(addMode === 'npm' || addMode === 'git') && (
              <p className="mp-intro" style={{ marginTop: 10 }}>{addCmd}</p>
            )}
          </div>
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
          <div className="mp-foot">
            <button
              className="btn-black" disabled={busy}
              onClick={() => void verifyCode()}
            >{busy ? '处理中…' : '沙箱加载验证'}</button>
          </div>
        </>
      )}

      <input
        ref={(el) => {
          dirRef.current = el;
          // 文件夹选择（Chromium/WebView2 支持 webkitdirectory）
          el?.setAttribute('webkitdirectory', '');
        }}
        type="file" hidden
        onChange={(e) => {
          const picked = e.target.files;
          e.target.value = '';
          if (picked?.length) void importLocalDir(picked);
        }}
      />
      <input
        ref={tgzRef} type="file" accept=".tgz" hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void importTarball(f);
        }}
      />
      {error && <div className="form-err" role="alert">{error}</div>}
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
