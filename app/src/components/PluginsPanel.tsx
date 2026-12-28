// 插件 / Skill / MCP 管理（设置 → 连接器 与左栏「插件」共用同一组件）。
// 插件市场：已安装（启停/卸载/作用域/双面插件打开界面 + profile 区）/
// 发现（社区目录一键安装）/ 添加（npm/GitHub 由后端真下载落盘校验，
// 本地目录/离线包 .tgz 先浏览器侧真校验（错误人话），再把
// 文件字节真上传后端解包落盘登记）+ 沙箱真加载验证工具。
// 分类/来源/作用域走落库字段（PluginInfo），不靠硬编码目录猜。
// Skill：扫描本机目录 + 按路径导入，实时搜索；只读检测，不假装已启用。
// MCP：可视化配置持久化 + 真启动握手测试；env 打码值保存时不回写。
import { useCallback, useEffect, useRef, useState } from 'react';
import { errText } from '../lib/ui';
import { createPortal } from 'react-dom';
import * as api from '../lib/api';
import { packFilesToTgz } from '../lib/pluginBundle';
import type { McpServer, PluginInfo, SkillInfo } from '../lib/types';
import { domainName } from '../lib/domains';
import { useAppStore } from '../store/useAppStore';
import { useShallow } from 'zustand/shallow';
import { useDeliverables } from './Deliverables';
import { DomainGrid } from './DomainPicker';
import MultiPanel from './MultiPanel';
import McSelect from './McSelect';
import PluginClientView from './PluginClientView';
import {
  IconBot, IconChain, IconChevronD, IconChevronR, IconChevronU, IconClose,
  IconEdit, IconFile, IconLayers, IconLayout, IconMic, IconPlugin,
  IconRefresh, IconScope, IconShield, IconTeam,
} from './icons';

const MASKED = /^••••/;

type Tab = 'builtin' | 'plugins' | 'skills' | 'mcp';
type AddMode = 'npm' | 'git' | 'local' | 'tarball';
interface PageSignal { nonce: number; kind: 'refresh' | 'add' | 'discover'; mode?: AddMode }

/** 左栏「插件」= 全页（非弹窗）：页眉刷新/添加插件、忆链内置功能、
 * 功能开关、已安装/发现/添加。设置→连接器内嵌时 page=false，
 * 只显示原管理区。内置区只列忆链自己的功能：点行真跳转
 * （控制台/右栏）或页内展开真面板（领域/团队/多智能体/记错本），
 * 不开设置弹窗；开关只留真生效的（自动沉淀=提炼门控、
 * 语音=麦克风显隐、审批=发送前门控、插件索引=发现页显隐）。
 * 记忆预取等后端未开放手调的偏好不在这里冒充开关。 */
export default function PluginsPanel({ page = false }: { page?: boolean }) {
  // 选择器订阅（0.7.1）：插件页常驻挂载 hidden 保活，旧版
  // 整 store 订阅让每次新建对话/流式 token 都整页重渲染，
  // 是新建卡屏的同步重活之一。只订本页真用字段。
  const s = useAppStore(useShallow((st) => ({
    conn: st.conn, prefs: st.prefs, setPref: st.setPref,
  })));
  const offline = s.conn !== 'online';
  const [tab, setTab] = useState<Tab>(page ? 'builtin' : 'plugins');
  const [signal, setSignal] = useState<PageSignal>({ nonce: 0, kind: 'refresh' });
  const [addMenu, setAddMenu] = useState(false);
  // 0.4.55 Avery：添加菜单太窄且不是高斯。病根：菜单在
  // plug-head（backdrop-filter 玻璃）内，祖先成 backdrop root，
  // 菜单 blur 只糊页头平灰、下层文字锐利透上来。改 Portal 到
  // body 固定定位（同 McSelect），真高斯糊下层内容；宽 340。
  const addWrapRef = useRef<HTMLDivElement>(null);
  const [addPos, setAddPos] = useState<{ top: number; right: number } | null>(null);
  const toggleAddMenu = () => {
    if (!addMenu) {
      const r = addWrapRef.current?.getBoundingClientRect();
      if (r) setAddPos({ top: Math.max(8, Math.min(r.bottom + 6, Math.max(8, innerHeight - 8 - Math.min(320, innerHeight - 16)))), right: Math.max(12, Math.min(innerWidth - r.right, Math.max(12, innerWidth - 352))) });
    }
    setAddMenu((v) => !v);
  };
  const fire = (kind: PageSignal['kind'], mode?: AddMode) => {
    if (kind !== 'refresh') setTab('plugins'); setAddMenu(false);
    setSignal((v) => ({ nonce: v.nonce + 1, kind, mode }));
  };
  useEffect(() => {
    if (!addMenu) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element).closest('.plug-add-wrap,.plug-add-menu')) setAddMenu(false);
    };
    // capture+stopImmediate：只关添加菜单，不连带 App 的 Esc 关整页
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault(); e.stopImmediatePropagation();
      setAddMenu(false);
    };
    const onScroll = () => setAddMenu(false);
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey, true);
    addEventListener('resize', onScroll);
    document.addEventListener('scroll', onScroll, true);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey, true); removeEventListener('resize', onScroll); document.removeEventListener('scroll', onScroll, true); };
  }, [addMenu]);
  // 0.3.95 插件页分区：一级导航一次只看一区（内置功能/外部插件/
  // Skill/MCP），不再内置+开关+已安装三段长堆、两层页签叠着看。
  const nav = (
    <nav className="plug-nav" aria-label="插件页分区">
      {([
        ...(page ? [['builtin', '内置功能', '忆链自带，点开直接用']] as const : []),
        ['plugins', '外部插件', '已安装 · 发现 · 添加'],
        ['skills', 'Skill', '本机技能检索与导入'],
        ['mcp', 'MCP', '工具服务连接'],
      ] as [Tab, string, string][]).map(([id, label, desc]) => (
        <button key={id} className={tab === id ? 'on' : ''}
          aria-pressed={tab === id} onClick={() => setTab(id)}>
          <b>{label}</b><small>{desc}</small>
        </button>
      ))}
    </nav>
  );
  const body = offline ? (
    <div className="empty"><div className="ring-lg" />
      本地服务未连接<br />插件 / Skill / MCP 配置保存在本地服务里，连上本地服务后再管理
    </div>
  ) : (
    <div>
      {!page && nav}
      <div className="plug-page" hidden={tab !== 'plugins'}>
        <PluginsTab signal={signal} pluginIndex={s.prefs.pluginIndex} />
      </div>
      <div className="plug-page" hidden={tab !== 'skills'}><SkillsTab /></div>
      <div className="plug-page" hidden={tab !== 'mcp'}><McpTab /></div>
    </div>
  );
  if (!page) return body;
  return (
    <div className="plug-page-wrap">
      <div className="plug-page-inner">
        <div className="plug-head">
          <div>
            <h1>插件</h1>
            <p>忆链内置功能、功能开关与外部插件，都在本页直接用</p>
          </div>
          <div className="plug-head-actions">
            <button className="plug-refresh" onClick={() => fire('refresh')}>
              {IconRefresh}刷新
            </button>
            <div className="plug-add-wrap" ref={addWrapRef}>
              <button className="plug-add" onClick={() => fire('add', 'npm')}>
                ＋ 添加插件
              </button>
              <button className="plug-add-chev" aria-label="选择添加方式"
                aria-expanded={addMenu}
                onClick={toggleAddMenu}>{IconChevronD}</button>
              {addMenu && addPos && createPortal(
                <div className="plug-add-menu" role="menu"
                  style={{ top: addPos.top, right: addPos.right }}>
                  {([['npm', 'npm 包', '真下载并校验完整性'],
                    ['git', 'GitHub 仓库', 'owner/repo，可带分支/子目录'],
                    ['local', '本地文件夹', '含 package.json 与 cordis.patch.yml'],
                    ['tarball', '离线包 .tgz', '真解包校验后安装']] as [AddMode, string, string][])
                    .map(([mode, label, desc]) => (
                      <button key={mode} role="menuitem"
                        onClick={() => fire('add', mode)}>
                        {label}<small>{desc}</small>
                      </button>
                    ))}
                  {s.prefs.pluginIndex && (
                    <button role="menuitem" onClick={() => fire('discover')}>
                      从发现页安装<small>社区插件索引一键安装</small>
                    </button>
                  )}
                </div>, document.body)}
            </div>
          </div>
        </div>
        {nav}
        <div hidden={tab !== 'builtin'}>
        <BuiltinSection active={tab === 'builtin'}
          onGoDiscover={() => fire('discover')} />
        <section className="plug-sec">
          <div className="plug-sec-head"><h2>功能开关</h2>
            <span className="plug-sec-note">拨动立即生效，不用保存</span>
          </div>
          {([
            [IconLayers, '自动沉淀记忆点',
              '每轮对话后自动提炼关键点打 TAG 进分层记忆；关掉后不再自动提炼，手动压缩仍可用。',
              s.prefs.memoryWrite,
              () => s.setPref('memoryWrite', !s.prefs.memoryWrite)],
            [IconShield, '敏感操作审批',
              '工作区权限档下，发送含删除/运行/修改文件等敏感意图前先弹审批卡确认；完全权限档不逐项询问。',
              s.prefs.approval === 'ask',
              () => s.setPref('approval',
                s.prefs.approval === 'ask' ? 'never' : 'ask')],
            [IconPlugin, '插件发现索引',
              '在本页下方显示「发现」标签，从社区索引浏览安装外部插件；关掉后只剩已安装与添加。',
              s.prefs.pluginIndex,
              () => s.setPref('pluginIndex', !s.prefs.pluginIndex)],
          ] as [React.ReactNode, string, string, boolean, () => void][])
            .map(([icon, name, desc, on, toggle]) => (
              <div key={name} className="plug-row">
                <span className="plug-ic">{icon}</span>
                <span className="plug-row-main">
                  <span className="plug-row-name">{name}</span>
                  <span className="plug-row-desc">{desc}</span>
                </span>
                <button role="switch" aria-checked={on}
                  aria-label={`${on ? '关闭' : '开启'}${name}`}
                  className={`switch${on ? ' on' : ''}`} onClick={toggle} />
              </div>
            ))}
        </section>
        </div>
        <section className="plug-sec" hidden={tab === 'builtin'}>
          {body}
        </section>
      </div>
    </div>
  );
}


// 忆链内置功能区（全页专用）：每行状态取自 store 真数据，
// 动作要么真跳转（链式控制台全屏 / 右栏页签），要么页内
// 展开真面板（领域网格、团队房间、多智能体、记错本、SLC
// 分层占用），语音行是真开关。不开设置弹窗、不摆假入口。
type BuiltinId = 'memory' | 'mistakes' | 'domains' | 'team' | 'multi' | 'dshhot';
function BuiltinSection({ active = true, onGoDiscover }: {
  active?: boolean; onGoDiscover?: () => void;
}) {
  const s = useAppStore(useShallow((st) => ({
    conn: st.conn, panel: st.panel, slc: st.slc, domains: st.domains,
    setDomains: st.setDomains, team: st.team, multi: st.multi,
    prefs: st.prefs, setPref: st.setPref,
    setConsoleOpen: st.setConsoleOpen, setPanel: st.setPanel,
    setRightTab: st.setRightTab,
  })));
  // 只在插件页可见时订当前对话：hidden 保活时新建对话/
  // 流式更新不牵动本区重渲染（打开时 panel 变化即补订）
  const session = useAppStore((st) => (st.panel === 'plugins'
    ? st.sessions.find((x) => x.id === st.activeId) ?? null : null));
  // 插件页 hidden 保活/非内置分区时不跑交付提取扫描
  // （0.4.19）：旧版保活实例与底部条/右栏各扫一遍全历史。
  const files = useDeliverables(active && s.panel === 'plugins');
  const [open, setOpen] = useState<BuiltinId | null>(null);
  const nodes = session?.nodes ?? [];
  const mistakes = nodes.filter((n) => n.mistake || n.kind.includes('记错'));
  const toggle = (id: BuiltinId) => setOpen((v) => (v === id ? null : id));
  const goRight = (tab: 'memory' | 'files') => {
    s.setRightTab(tab);
    s.setPanel(null);
  };
  const row = (
    id: BuiltinId | null, icon: React.ReactNode, name: string,
    desc: string, status: string, onClick: () => void,
  ) => (
    <button
      key={name} className="plug-row" onClick={onClick}
      aria-expanded={id ? open === id : undefined}
    >
      <span className="plug-ic">{icon}</span>
      <span className="plug-row-main">
        <span className="plug-row-name">{name}
          <span className="plug-status">{status}</span></span>
        <span className="plug-row-desc">{desc}</span>
      </span>
      <span className="plug-chev" aria-hidden>
        {id && open === id ? IconChevronU : IconChevronR}
      </span>
    </button>
  );
  const slcTotal = (s.slc?.layers ?? []).reduce((n, l) => n + l.count, 0);
  return (
    <section className="plug-sec">
      <div className="plug-sec-head"><h2>忆链内置功能</h2>
        <span className="plug-sec-note">随软件提供，点开直接用</span>
      </div>
      {row(null, IconChain, '链式记忆控制台',
        '石堆树状看当前对话的记忆链：回放、快照、记错本都在里面（Alt 单击对话也可进）。',
        session ? `当前对话 ${nodes.length} 个记忆节点` : '未选对话',
        () => s.setConsoleOpen(true))}
      {row('memory', IconLayers, 'TAG + RAG + SLC 分层记忆',
        '关键点打 TAG、语义召回走 RAG、SLC 按优先级分层装进上下文预算，换模型不换记忆。',
        s.slc ? `共 ${slcTotal} 个节点` : '占用读取中',
        () => toggle('memory'))}
      {open === 'memory' && (
        <div className="plug-expand">
          {s.slc ? (
            <>
              <div className="plug-slc">
                {s.slc.layers.map((l) => (
                  <div className="plug-slc-row" key={l.layer}>
                    <span className="plug-slc-layer">{l.layer}</span>
                    <span className="plug-slc-bar" aria-hidden>
                      <i style={{
                        width: `${slcTotal
                          ? Math.max(2, (l.count / slcTotal) * 100) : 0}%`,
                      }} />
                    </span>
                    <span className="plug-slc-num">
                      {l.count} 个 · {(l.bytes / 1024).toFixed(1)} KB
                    </span>
                  </div>
                ))}
              </div>
              <p className="mp-intro">
                SLC 工作预算 {(s.slc.budgetTokens / 10000).toFixed(0)} 万
                token；上下文压力大时先降级低优先级节点，原始事件流只追加不删。
              </p>
            </>
          ) : (
            <p className="mp-intro">
              {s.conn === 'online'
                ? 'SLC 占用还没读回来，稍等或点页眉刷新。'
                : '本地服务未连接，连上后这里显示各层真实占用。'}
            </p>
          )}
          <div className="plug-expand-actions">
            <button className="btn-line" onClick={() => goRight('memory')}>
              打开右栏记忆
            </button>
            <button className="btn-line" onClick={() => s.setConsoleOpen(true)}>
              打开链式控制台
            </button>
          </div>
        </div>
      )}
      {row('mistakes', IconEdit, '记错本',
        '曾记错又被纠正的记忆点单独收在这里，推理时会避开旧错误。',
        session ? `当前对话 ${mistakes.length} 条` : '未选对话',
        () => toggle('mistakes'))}
      {open === 'mistakes' && (
        <div className="plug-expand">
          {!session ? (
            <p className="mp-intro">先在左栏选中一个对话，这里列它的记错条目。</p>
          ) : mistakes.length === 0 ? (
            <p className="mp-intro">
              当前对话还没有记错条目；对话中纠正过的错误会自动收进记错本。
            </p>
          ) : mistakes.map((n) => (
            <div className="plug-mistake" key={n.id}>
              <b>{n.title}</b>
              {n.body && <p>{n.body}</p>}
            </div>
          ))}
          <div className="plug-expand-actions">
            <button className="btn-line" onClick={() => s.setConsoleOpen(true)}>
              在控制台打开记错本页签
            </button>
          </div>
        </div>
      )}
      {row('domains', IconScope, '领域知识库',
        '可多选领域（最多 8 个），对话时从对应行业知识库检索条目注入推理链。',
        s.domains.length
          ? `已选 ${s.domains.map(domainName).join('、')}` : '未选领域',
        () => toggle('domains'))}
      {open === 'domains' && (
        <div className="plug-expand">
          <DomainGrid value={s.domains} onChange={s.setDomains} />
          <p className="mp-intro">
            点选立即保存，下一次发送就按新领域检索注入；再点已选领域取消。
          </p>
        </div>
      )}
      {row('team', IconTeam, '团队房间',
        '局域网组队：队长建房拆子对话分派，队员各用自己的模型，记忆与进度实时同步。',
        s.team
          ? (s.team.role === 'captain' ? '已建房（队长）' : '已加入房间')
          : '未组队',
        () => s.setPanel('team'))}
      {row('multi', IconBot, '多智能体协同',
        '最多 3 个模型（主 + 两副）商讨或分方向推理，主智能体汇总，时长到或收敛即停。',
        s.multi.enabled
          ? `已开启 · 商讨上限 ${s.multi.durationMin} 分钟` : '未开启',
        () => toggle('multi'))}
      {open === 'multi' && (
        <div className="plug-expand"><MultiPanel /></div>
      )}
      <div className="plug-row">
        <span className="plug-ic">{IconMic}</span>
        <span className="plug-row-main">
          <span className="plug-row-name">语音输入
            <span className="plug-status">
              {s.prefs.voiceInput ? '已开启' : '已关闭'}
            </span></span>
          <span className="plug-row-desc">
            输入框麦克风录音转写、带上下文热词填入输入框；关掉后输入框不再显示麦克风。
          </span>
        </span>
        <button role="switch" aria-checked={s.prefs.voiceInput}
          aria-label={`${s.prefs.voiceInput ? '关闭' : '开启'}语音输入`}
          className={`switch${s.prefs.voiceInput ? ' on' : ''}`}
          onClick={() => s.setPref('voiceInput', !s.prefs.voiceInput)} />
      </div>
      {row('dshhot', IconPlugin, 'DSH 热门精选',
        '社区热门 DSH 插件目录（来源：阿里云开发者社区 2026-12-19 盘点与 dshfind 总榜）：能一键安装的在发现页真下载校验，与忆链原生能力重叠的标注并可跳转。',
        `${DSH_HOT.length} 个 · ${DSH_HOT.filter((d) => d.native).length} 个已原生具备`,
        () => toggle('dshhot'))}
      {open === 'dshhot' && (
        <div className="plug-expand">
          {DSH_HOT.map((d) => (
            <div className="plug-mistake" key={d.name}>
              <b>{d.name}</b>
              <p>{d.desc}{d.native ? `（忆链已原生具备：${d.native}）` : ''}
                {d.note ? ` ${d.note}` : ''}</p>
            </div>
          ))}
          <div className="plug-expand-actions">
            <button className="btn-line" onClick={() => onGoDiscover?.()}>
              去发现页一键安装
            </button>
          </div>
        </div>
      )}
      {row(null, IconFile, '文件交付',
        '当前对话（含子对话）交付的文件在右栏「文件」和对话底部横条，点开选打开方式。',
        session ? `当前对话 ${files.length} 个文件` : '未选对话',
        () => goRight('files'))}
    </section>
  );
}

// 插件市场目录（单文件 DISCOVER + 内置 bundle）：发现页索引为社区目录，
// 安装走后端真下载（import-npm/import-github：下载 tarball、校验
// dsh.bundle 后落盘登记），分类随安装落库；下载不到/不是 DSH 插件
// 就把后端 hint 如实报错，不假装已安装。
// catOf 只作旧登记（无落库分类）的兜底展示。
const PLUG_CATS = ['全部', '记忆', 'Skills', 'Tools', 'Web',
  'Infrastructure', 'Integration', 'Workflow', 'Experimental'];
const BUILTIN_PLUGINS = [
  { name: 'memchain-memory', desc: '忆链记忆引擎：TAG+RAG+SLC 链式记忆、会话树、控制台（内置 bundle）', cat: '记忆' },
  { name: 'memchain-team', desc: '局域网团队协作：队长权威、邀请码、成员镜像（内置 bundle）', cat: 'Workflow' },
];
// DSH 热门精选（2026-12-25）：来源阿里云开发者社区
// 2026-12-19 盘点与 dshfind 总榜；星数为社区盘点口径
// （约数、会变，以仓库页为准）。spec 为已核实的 npm 包名
// 或 GitHub owner/repo，走现有 DSH bundle 真导入（下载→
// 校验 dsh.bundle→落盘登记），装不了后端如实报错。
// native = 忆链已原生具备的对应能力（可跳转，不必重复装）。
interface DshHot {
  name: string; desc: string; cat: string; stars: string;
  repo: string; kind: 'npm' | 'git'; spec: string;
  native?: string; jump?: 'console' | 'memory' | 'files';
  note?: string;
}
const DSH_HOT: DshHot[] = [
  { name: 'dsh-market', desc: '插件市场本体：分类浏览、搜索、一键安装社区插件', cat: 'Infrastructure', stars: '约 1.3 万星', repo: 'https://github.com/dsh-market/dsh-market', kind: 'npm', spec: 'dshmarket', note: 'npm 包名是 dshmarket（少一个短横线）。忆链发现页已能浏览安装，装它多一层市场界面。' },
  { name: 'modlens', desc: '视觉 OCR：给纯文本模型装眼睛，截图转结构化证据', cat: 'Tools', stars: '约 5.1 千星', repo: 'https://github.com/liustack/modlens', kind: 'npm', spec: '@liustack/modlens', note: '装后需自配视觉模型 Key 才能工作。' },
  { name: 'dsh-at-file', desc: '输入框 @ 引用工作区文件进上下文', cat: 'Tools', stars: '约 0.5 千星', repo: 'https://github.com/omdsh-dev/dsh-at-file', kind: 'git', spec: 'omdsh-dev/dsh-at-file', native: '@文件引用（输入框 @ 选文件、右栏文件页引用到对话）', jump: 'files', note: '上游 README 已说明官方新版内置同类能力；忆链原生已有，一般不必装。' },
  { name: 'dsh-web-search-pro', desc: '聚合搜索：多引擎+平台来源、持久缓存、证据包', cat: 'Web', stars: '社区热门', repo: 'https://github.com/anweat/dsh-web-search-pro', kind: 'npm', spec: 'dsh-web-search-pro', note: '部分来源需自备 Key；装后工具在作用域内启用。' },
  { name: 'OpenViking 长期记忆', desc: '跨会话长期记忆与上下文数据库（viking:// 分层）', cat: '记忆', stars: '约 4.2 万星', repo: 'https://github.com/volcengine/OpenViking', kind: 'npm', spec: '@openviking/dsh-memory-plugin', native: 'TAG+RAG+SLC 分层记忆与链式控制台', jump: 'console', note: '需另行部署 OpenViking 服务端并配连接；忆链原生记忆已覆盖日常需求。' },
  { name: 'dsh-cost-meter', desc: '费用监控：会话/轮次费用、token 与额度看板', cat: 'Tools', stars: '社区热门', repo: 'https://github.com/Han-1413141/dsh-cost-meter', kind: 'git', spec: 'Han-1413141/dsh-cost-meter', native: '每条消息 token 用量 + 右栏本对话 token 汇总', jump: 'memory', note: '忆链原生显示用量；费用金额需模型单价，装它可看估算费用。' },
  { name: 'dsh-session-library', desc: '会话知识库：可搜索分页的会话库、回收站与归档', cat: 'Workflow', stars: '社区热门', repo: 'https://github.com/Huakira/dsh-session-library', kind: 'npm', spec: '@huakirax/dsh-session-library', note: '忆链已有会话树与顶栏记忆搜索；装它多一个归档/回收站视图。' },
  { name: 'dsh-web-all', desc: 'Web 控制台全家桶：界面增强与工作台组件', cat: 'Web', stars: '约 6.4 千星', repo: 'https://github.com/zhu1090093659/dsh-web', kind: 'npm', spec: 'dsh-web-all', note: '界面类插件在忆链里以插件界面打开，不会替换忆链壳；与现有界面重叠较多。' },
  { name: 'dsh-better-sidebar', desc: '侧栏工作台：文件、终端、任务等侧边面板', cat: 'Workflow', stars: '约 5.2 千星', repo: 'https://github.com/omdsh-dev/DSH-better-sidebar', kind: 'git', spec: 'omdsh-dev/DSH-better-sidebar', native: '右栏记忆/文件/轨迹三页签', jump: 'memory', note: '忆链右栏已覆盖主要用途；装后在插件界面使用。' },
  { name: 'dsh-context', desc: '上下文面板：组成、时间线、token 与费用洞察', cat: 'Tools', stars: '约 5.6 千星', repo: 'https://github.com/bowenliang123/dsh-context', kind: 'npm', spec: 'dsh-context', native: 'SLC 分层占用 + 右栏 token 汇总 + 链式控制台', jump: 'console', note: '忆链原生已有占用与用量；装它多逐请求上下文明细。' },
];
const DISCOVER = [
  { name: 'dsh-marketplace', desc: 'DSH 社区插件市场：浏览、搜索并一键安装社区插件', cat: 'Infrastructure', src: 'npm' },
  { name: '@dsh-electron/dsh-plugin-git', desc: 'Git 面板：仓库状态、提交与分支可视化', cat: 'Tools', src: 'npm' },
  { name: '@deepseek-ai/dsh-experimental-session-search', desc: '会话全文搜索（官方实验插件）', cat: 'Experimental', src: 'npm' },
];
const catOf = (name: string) =>
  [...BUILTIN_PLUGINS, ...DISCOVER].find((x) => x.name === name)?.cat;

function PluginsTab({ signal, pluginIndex }: {
  signal?: PageSignal; pluginIndex?: boolean;
}) {
  const showNotice = useAppStore((st) => st.showNotice);
  const [sub, setSub] = useState<'installed' | 'discover' | 'add'>('installed');
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [loadResult, setLoadResult] = useState<string | null>(null);
  const [cat, setCat] = useState('全部');
  const [query, setQuery] = useState('');
  const [addMode, setAddMode] = useState<AddMode>('npm');
  const [specs, setSpecs] = useState<{ npm: string; git: string }>({ npm: '', git: '' });
  const spec = addMode === 'git' ? specs.git : specs.npm;
  const setSpec = (v: string) => setSpecs((prev) => ({
    ...prev, [addMode === 'git' ? 'git' : 'npm']: v,
  }));
  const [scopeDraft, setScopeDraft] = useState<Record<string, string>>({});
  // 正在真下载安装的 spec（发现页/添加页按钮显示「下载安装中…」）
  const [installing, setInstalling] = useState<string | null>(null);
  // 双面插件界面：hasClient 探测结果缓存 + 当前打开界面的插件
  const [clientKnown, setClientKnown] = useState<Record<string, boolean>>({});
  const [openClient, setOpenClient] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const probedRef = useRef<Set<string>>(new Set());
  // 同步防重复：busy state 异步，双击安装/导入在重渲染前能进两次
  const busyRef = useRef(false);
  const runBusy = async (fn: () => Promise<void>) => {
    if (busyRef.current) {
      showNotice('正在处理上一项操作，等它完成再点');
      return;
    }
    busyRef.current = true;
    setBusy(true);
    try { await fn(); } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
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
  // 全页页眉的刷新/添加/发现信号
  const signalNonce = signal?.nonce ?? 0;
  useEffect(() => {
    if (!signalNonce || !signal) return;
    if (signal.kind === 'refresh') void refresh();
    else if (signal.kind === 'discover') { setSub('discover'); setError(null); }
    else { setSub('add'); if (signal.mode) setAddMode(signal.mode); setError(null); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signalNonce]);
  useEffect(() => {
    if (pluginIndex === false && sub === 'discover') setSub('installed');
  }, [pluginIndex, sub]);

  // list 回包可能没有 hasClient：缺字段的插件逐个用 client 接口探测
  // （探测失败按无界面处理，不刷错误；真下载安装回包直接种子缓存）
  useEffect(() => {
    for (const p of plugins ?? []) {
      if (p.hasClient !== undefined || p.name in clientKnown
        || probedRef.current.has(p.name)) continue;
      probedRef.current.add(p.name);
      void api.getPluginClient(p.name)
        .then((c) => setClientKnown((prev) => ({ ...prev, [p.name]: c.hasClient })))
        .catch(() => setClientKnown((prev) => ({ ...prev, [p.name]: false })));
    }
  }, [plugins, clientKnown]);
  const hasClientOf = (p: PluginInfo) => p.hasClient ?? clientKnown[p.name];

  // npm/GitHub/发现页安装：后端真下载落盘校验（不再浏览器拉
  // package.json 登记级安装）；失败 hint 原样显示，成功报工具数/
  // 是否带界面/npm 完整性校验结果。
  const installFrom = (kind: 'npm' | 'git', value: string, category?: string) =>
    runBusy(async () => {
    const v = value.trim();
    if (!v) { setError(kind === 'npm' ? '先填 npm 包名' : '先填 GitHub 仓库 owner/repo'); return; }
    if (kind === 'npm' && /\s/.test(v)) {
      setError('npm 包名不能带空格，如 @scope/dsh-plugin-xxx');
      return;
    }
    if (kind === 'git'
      && !/^(github:)?[\w.-]+\/[\w.-]+(#.+)?$/.test(v)) {
      setError('GitHub 仓库格式不对：填 owner/repo，如 dsh-plugins/my-plugin');
      return;
    }
    setInstalling(v);
    setError(null);
    try {
      const r = kind === 'npm'
        ? await api.importPluginNpm(v, category)
        : await api.importPluginGithub(v, category);
      probedRef.current.add(r.name);
      setClientKnown((prev) => ({ ...prev, [r.name]: r.hasClient }));
      await refresh();
      const bits = [`工具 ${r.toolCount} 个`];
      if (r.hasClient) bits.push('带界面，可在已安装里打开');
      if (r.integrityVerified === true) bits.push('完整性校验通过');
      if (r.integrityVerified === false) bits.push('registry 未提供完整性校验值，未做校验');
      if (!r.downloaded) bits.push('本地已有包，未重新下载');
      showNotice(
        `插件 ${r.name}${r.version ? ` v${r.version}` : ''} 已下载安装并启用`
        + `（${bits.join('，')}）`);
      // 只清掉刚装的那个 spec，下载期间新打的内容不误删
      setSpecs((prev) => (prev[kind].trim() === v
        ? { ...prev, [kind]: '' } : prev));
      setSub('installed');
    } catch (e) {
      setError(`安装失败：${errText(e)}`);
    } finally { setInstalling(null); }
    });
  // 本地目录 / 离线包：先浏览器侧真校验（manifest+patch+bundle
  // 入口，错误人话早失败），再把文件字节真上传后端解包落盘
  // 登记（import-tarball）。旧路径只登记 manifest、文件不落盘，
  // install_dir 为空导致插件界面/profile 加载全坏，已废弃。
  const reportImported = async (
    r: api.PluginImportResult, how: string,
  ) => {
    probedRef.current.add(r.name);
    setClientKnown((prev) => ({ ...prev, [r.name]: r.hasClient }));
    await refresh();
    showNotice(
      `插件 ${r.name}${r.version ? ` v${r.version}` : ''} 已${how}并启用`
      + `（工具 ${r.toolCount} 个${r.hasClient ? '，带界面，可在已安装里打开' : ''}）`);
    setSub('installed');
  };
  const importLocalDir = (picked: FileList) => runBusy(async () => {
    setError(null);
    try {
      const files: { path: string; data: Uint8Array }[] = [];
      let total = 0;
      for (const f of [...picked]) {
        // webkitRelativePath 形如 文件夹/dist/index.js，剥掉顶层文件夹名
        const rel = (f.webkitRelativePath || f.name).split('/').slice(1).join('/');
        if (!rel || rel.includes('node_modules/')) continue;
        total += f.size;
        if (total > api.PLUGIN_TGZ_MAX_BYTES) {
          throw new Error(
            `文件夹太大（上限 ${api.PLUGIN_TGZ_MAX_BYTES >> 20}MB），`
            + '去掉 node_modules 等大文件再导入');
        }
        const data = new Uint8Array(await f.arrayBuffer());
        files.push({ path: rel, data });
      }
      if (!files.length) throw new Error('这个文件夹是空的');
      const tgz = await packFilesToTgz(files);
      const r = await api.importPluginTarballBytes(tgz, 'local');
      await reportImported(r, '打包上传安装');
    } catch (e) {
      setError(`导入失败：${errText(e)}`);
    }
  });
  const importTarball = (file: File) => runBusy(async () => {
    setError(null);
    try {
      api.validatePluginTarballFile(file);
      // 内容校验唯一真源在 Rust bundle（上传后全量重验，人话 hint）
      const r = await api.importPluginTarball(file);
      await reportImported(r, '上传安装');
    } catch (e) {
      setError(`离线包导入失败：${errText(e)}`);
    }
  });
  const saveScope = (p: PluginInfo) => runBusy(() => saveScopeImpl(p));
  const saveScopeImpl = async (p: PluginInfo) => {
    if (!(p.name in scopeDraft)) return;
    if (scopeDraft[p.name].trim() === (p.scope?.join(', ') ?? '')) {
      showNotice(`${p.name} 作用域没有变化，不用保存`);
      return;
    }
    const draft = scopeDraft[p.name].trim();
    const scope = draft
      ? draft.split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean)
      : null;
    setError(null);
    try {
      await api.setPluginScope(p.name, scope);
      setScopeDraft((prev) => {
        const next = { ...prev };
        delete next[p.name];
        return next;
      });
      await refresh();
      showNotice(scope
        ? `${p.name} 作用域已收窄到 ${scope.length} 个对话`
        : `${p.name} 作用域已设为全部对话`);
    } catch (e) {
      setError(`作用域保存失败：${errText(e)}`);
    }
  };
  const remove = (name: string) => runBusy(() => removeImpl(name));
  const removeImpl = async (name: string) => {
    try {
      await api.deletePlugin(name);
      if (openClient === name) setOpenClient(null);
      probedRef.current.delete(name);
      await refresh();
      showNotice(`已移除插件 ${name}`);
    } catch (e) {
      setError(`移除失败：${errText(e)}`);
    }
  };
  const toggle = (p: PluginInfo) => runBusy(() => toggleImpl(p));
  const toggleImpl = async (p: PluginInfo) => {
    try {
      await api.setPluginEnabled(p.name, !p.enabled);
      if (p.enabled && openClient === p.name) setOpenClient(null);
      await refresh();
      showNotice(`${p.name} ${p.enabled ? '已停用' : '已启用'}`);
    } catch (e) {
      setError(`启停失败：${errText(e)}`);
    }
  };
  const verifyCode = () => runBusy(verifyCodeImpl);
  const verifyCodeImpl = async () => {
    if (!code.trim()) { setError('先粘贴插件代码（导出 apply(ctx) 的 JS）。'); return; }
    setError(null);
    setLoadResult(null);
    try {
      const r = await api.loadPluginCode(code);
      setLoadResult(r.tools.length
        ? `${r.hint}：${r.tools.map((t) => t.name).join('、')}`
        : `${r.hint}，但没有注册任何工具`);
    } catch (e) {
      setError(errText(e));
    }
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
    <div className="plug-manage">
      <div className="plug-toolbar">
      <div className="plug-tabs sub">
        {([['installed', '已安装'],
          ...(pluginIndex === false ? [] : [['discover', '发现'] as const]),
          ['add', '添加']] as const)
          .map(([id, label]) => (
            <button
              key={id} className={sub === id ? 'on' : ''}
              onClick={() => { setSub(id); setError(null); }}
            >{label}</button>
          ))}
      </div>
      {sub !== 'add' && (
        <input
          className="v39-search plug-search" placeholder="搜索插件…" aria-label="搜索插件"
          value={query} onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }}
        />
      )}
      </div>
      {error && <div className="form-err" role="alert">{error}</div>}
      {error && plugins === null && (
        <button
          className="btn-line" disabled={busy} style={{ marginBottom: 12 }}
          onClick={() => void refresh()}
        >重新读取插件列表</button>
      )}
      {sub !== 'add' && catRow}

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
                    role="switch" aria-checked={p.enabled}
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
                  {hasClientOf(p) && (
                    <button
                      className="chip-btn"
                      onClick={() => setOpenClient(
                        openClient === p.name ? null : p.name)}
                    >{IconLayout}{openClient === p.name ? '关闭界面' : '打开界面'}</button>
                  )}
                  {confirmRemove === p.name ? (
                    <>
                      <button
                        className="btn-line" disabled={busy}
                        onClick={() => setConfirmRemove(null)}
                      >取消</button>
                      <button
                        className="btn-line mp-del" disabled={busy}
                        onClick={() => {
                          setConfirmRemove(null);
                          void remove(p.name);
                        }}
                      >确认卸载</button>
                    </>
                  ) : (
                    <button
                      className="btn-line mp-del" disabled={busy}
                      onClick={() => setConfirmRemove(p.name)}
                    >卸载</button>
                  )}
                </div>
                {openClient === p.name && (
                  <PluginClientView
                    name={p.name} version={p.version}
                    onClose={() => setOpenClient(null)}
                  />
                )}
                <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                  <input
                    style={{ flex: 1, minWidth: 0 }} disabled={busy}
                    aria-label={`${p.name} 作用域`}
                    placeholder="收窄作用域：填对话 id（逗号分隔），留空保存 = 全部对话"
                    value={scopeDraft[p.name] ?? (p.scope?.join(', ') ?? '')}
                    onChange={(e) => setScopeDraft(
                      (prev) => ({ ...prev, [p.name]: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        void saveScope(p);
                      }
                    }}
                  />
                  <button
                    className="btn-line"
                    disabled={busy || !(p.name in scopeDraft)
                      || scopeDraft[p.name].trim()
                        === (p.scope?.join(', ') ?? '')}
                    title={p.name in scopeDraft ? undefined : '先改作用域再保存'}
                    onClick={() => void saveScope(p)}
                  >保存作用域</button>
                </div>
              </div>
            ))}
          {plugins !== null && plugins.length > 0
            && !plugins.some((p) => (cat === '全部'
              || (p.category || catOf(p.name)) === cat) && matchQ(p.name, p.category))
            && !BUILTIN_PLUGINS.some((b) => (cat === '全部' || b.cat === cat)
              && matchQ(b.name, b.desc)) && (
            <div className="empty">该分类/搜索下暂无已安装插件</div>
          )}
          {plugins?.length === 0 && cat === '全部' && !q && (
            <p className="mp-intro">
              除内置外还没有已安装插件：到「发现」一键安装，或「添加」从 npm/GitHub/本地导入。
            </p>
          )}
          <div className="plug-advanced">
            <p className="plug-advanced-t">高级 · 插件 Profile（加载顺序与启停组合）</p>
            <PluginProfileSection plugins={plugins} />
          </div>
        </>
      )}

      {sub === 'discover' && (
        <>
          <div className="sec-title">DSH 热门精选</div>
          <p className="mp-intro">
            来源：阿里云开发者社区 2026-12-19 盘点与 dshfind 总榜；
            星数为社区盘点约数（会变，以仓库页为准）。安装走真下载
            校验 dsh.bundle 后落盘，失败如实报错；标注「已原生具备」
            的忆链自带对应功能，可直接跳转使用，不必重复装。
          </p>
          {DSH_HOT
            .filter((d) => (cat === '全部' || d.cat === cat)
              && matchQ(d.name, d.desc))
            .map((d) => (
              <div className="plug-card" key={d.name}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 11 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <b>{d.name}</b>
                    <p>{d.desc}</p>
                    {d.native && (
                      <p>忆链已原生具备：{d.native}</p>
                    )}
                    {d.note && <p>{d.note}</p>}
                    <div className="plug-meta">
                      <span className="src-badge">{d.kind === 'npm' ? `npm ${d.spec}` : `GitHub ${d.spec}`}</span>
                      <span className="src-badge">{d.cat}</span>
                      <span className="src-badge">{d.stars}</span>
                      <button type="button" className="chip-btn"
                        onClick={() => window.open(d.repo, '_blank', 'noopener')}>
                        来源仓库
                      </button>
                      {d.jump && (
                        <button type="button" className="chip-btn"
                          onClick={() => {
                            if (d.jump === 'console') useAppStore.getState().setConsoleOpen(true);
                            else {
                              useAppStore.getState().setRightTab(d.jump === 'files' ? 'files' : 'memory');
                              useAppStore.getState().setPanel(null);
                            }
                          }}>
                          打开忆链原生功能
                        </button>
                      )}
                    </div>
                  </div>
                  <button
                    className="chip-btn"
                    disabled={busy || installedNames.has(d.spec)
                      || installedNames.has(d.name)}
                    title={installedNames.has(d.spec) || installedNames.has(d.name)
                      ? '已安装，在「已安装」里启停或卸载' : undefined}
                    onClick={() => void installFrom(d.kind, d.spec, d.cat)}
                  >{installedNames.has(d.spec) || installedNames.has(d.name)
                    ? '已安装'
                    : installing === d.spec ? '下载安装中…' : '安装'}</button>
                </div>
              </div>
            ))}
          <div className="sec-title">社区发现</div>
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
                    title={installedNames.has(d.name)
                      ? '已安装，在「已安装」里启停或卸载' : undefined}
                    onClick={() => void installFrom('npm', d.name, d.cat)}
                  >{installedNames.has(d.name) ? '已安装'
                    : installing === d.name ? '下载安装中…' : '安装'}</button>
                </div>
              </div>
            ))}
          {DISCOVER.filter((d) => (cat === '全部' || d.cat === cat)
            && matchQ(d.name, d.desc)).length === 0 && (
            <div className="empty">该分类/搜索下暂无插件</div>
          )}
          <p className="mp-intro">
            发现页索引来自社区插件市场与 GitHub 的 dsh-plugin 主题；DSH 本身不预置
            官方索引。安装时由本地服务真下载该包、校验完整性与 dsh.bundle
            后落盘登记，分类随安装落库；下载不到或不是 DSH 插件会被拒绝
            并说明原因。带界面的插件装好后可在「已安装」里打开界面。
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
                  style={{ flex: 1, minWidth: 0 }} value={spec}
                  placeholder={ADD_META[addMode][1]}
                  onChange={(e) => setSpec(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      void installFrom(addMode, spec);
                    }
                  }}
                />
                <button
                  className="btn primary" disabled={busy}
                  onClick={() => void installFrom(addMode, spec)}
                >{installing ? '下载安装中…' : '安装'}</button>
              </div>
            )}
            {(addMode === 'npm' || addMode === 'git') && (
              <p className="mp-intro" style={{ marginTop: 10 }}>
                由本地服务真下载{addMode === 'npm'
                  ? ' npm 包并校验完整性' : ' GitHub 仓库包'}，
                校验 dsh.bundle 后落盘安装；失败会说明原因，
                不会只登记一个跑不起来的名字。
              </p>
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
                  先真解包校验（拒绝路径穿越/符号链接条目，含
                  manifest + cordis.patch.yml + bundle 入口全量校验），
                  再把文件真上传本地服务解包落盘登记。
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
              onChange={(e) => { setCode(e.target.value); setLoadResult(null); }}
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
        ref={tgzRef} type="file" accept=".tgz,.tar.gz,application/gzip" hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (f) void importTarball(f);
        }}
      />
    </div>
  );
}

// 插件 profile 区（已安装页顶部，可折叠）：bundles 顺序即加载顺序，
// 可上移/下移/移出、把已安装插件加入、patch 禁用开关（config 原样
// 保留不编辑）；保存走 PUT，「按 profile 加载」真加载并展示
// loaded 工具数 / conflicts / skipped。有未保存改动时先保存再加载。
function PluginProfileSection({ plugins }: { plugins: PluginInfo[] | null }) {
  const showNotice = useAppStore((st) => st.showNotice);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<api.PluginProfile | null>(null);
  const [savedJson, setSavedJson] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pick, setPick] = useState('');
  const [result, setResult] = useState<api.PluginProfileLoadResult | null>(null);
  const [confirmReload, setConfirmReload] = useState(false);

  const load = useCallback(async () => {
    try {
      const p = await api.getPluginProfile();
      setDraft(p);
      setSavedJson(JSON.stringify(p));
      setLoadError(null);
    } catch (e) {
      setLoadError(`profile 没读出来：${errText(e)}`);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const dirty = draft !== null && JSON.stringify(draft) !== savedJson;
  const installedNames = new Set((plugins ?? []).map((p) => p.name));
  const addable = (plugins ?? []).filter(
    (p) => draft !== null && !draft.bundles.includes(p.name));
  const patchOf = (name: string) => draft?.patch.find((x) => x.name === name);

  const mutate = (fn: (p: api.PluginProfile) => api.PluginProfile) => {
    setConfirmReload(false);
    setDraft((prev) => (prev ? fn(prev) : prev));
  };
  const move = (i: number, dir: -1 | 1) => mutate((p) => {
    const bundles = [...p.bundles];
    const j = i + dir;
    if (j < 0 || j >= bundles.length) return p;
    [bundles[i], bundles[j]] = [bundles[j], bundles[i]];
    return { ...p, bundles };
  });
  const removeBundle = (name: string) => mutate((p) => ({
    ...p, bundles: p.bundles.filter((b) => b !== name),
  }));
  const addBundle = () => {
    const name = pick || addable[0]?.name;
    if (!name) return;
    mutate((p) => (p.bundles.includes(name)
      ? p : { ...p, bundles: [...p.bundles, name] }));
    setPick('');
  };
  const toggleDisabled = (name: string) => mutate((p) => {
    const cur = p.patch.find((x) => x.name === name);
    const patch = cur
      ? p.patch.map((x) => (x.name === name ? { ...x, disabled: !x.disabled } : x))
      : [...p.patch, { name, disabled: true }];
    return { ...p, patch };
  });

  const save = async (): Promise<boolean> => {
    if (!draft) return false;
    const saved = await api.putPluginProfile(draft);
    setDraft(saved);
    setSavedJson(JSON.stringify(saved));
    return true;
  };
  const profileBusyRef = useRef(false);
  const runProfile = async (fn: () => Promise<void>) => {
    if (profileBusyRef.current) return;
    profileBusyRef.current = true;
    setBusy(true);
    try { await fn(); } finally {
      profileBusyRef.current = false;
      setBusy(false);
    }
  };
  const onSave = () => runProfile(async () => {
    if (!draft?.name.trim()) {
      setError('Profile 名不能为空，填一个名字再保存。');
      return;
    }
    setError(null);
    try {
      if (await save() && draft) {
        showNotice(`profile「${draft.name}」已保存（${draft.bundles.length} 个 bundle）`);
      }
    } catch (e) {
      setError(`profile 保存失败：${errText(e)}`);
    }
  });
  const onLoadProfile = () => runProfile(async () => {
    setError(null);
    setResult(null);
    try {
      if (dirty) await save();
      const r = await api.loadPluginProfile();
      setResult(r);
      const tools = r.loaded.reduce((n, x) => n + x.toolCount, 0);
      showNotice(
        `已按 profile 加载 ${r.loaded.length} 个插件、共 ${tools} 个工具`
        + (r.conflicts.length ? `，${r.conflicts.length} 处冲突` : '')
        + (r.skipped.length ? `，跳过 ${r.skipped.length} 个` : ''));
    } catch (e) {
      setError(`按 profile 加载失败：${errText(e)}`);
    }
  });

  const summary = draft
    ? `${draft.name} · ${draft.bundles.length} 个 bundle${dirty ? ' · 有未保存改动' : ''}`
    : loadError ? '读取失败，展开重试' : '读取中…';

  return (
    <div className="plug-profile">
      <button
        className="plug-profile-head" aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {IconLayers}
        <span className="grow">插件 Profile<small>　{summary}</small></span>
        {open ? IconChevronU : IconChevronD}
      </button>
      {open && (
        <div className="plug-profile-body">
          {!draft && loadError && (
            <>
              <div className="form-err" role="alert">{loadError}</div>
              <button
                className="btn-line" disabled={busy}
                onClick={() => void runProfile(load)}
              >重新读取</button>
            </>
          )}
          {!draft && !loadError && <p className="mp-intro">正在读取 profile…</p>}
          {draft && (
            <>
              <p className="mp-intro">
                bundles 顺序即加载顺序；禁用开关只改 patch 的 disabled，
                已有 config 原样保留。保存后点「按 profile 加载」真加载验证。
              </p>
              <div className="mp-field">
                <label>Profile 名</label>
                <input
                  value={draft.name} disabled={busy}
                  onChange={(e) => mutate((p) => ({ ...p, name: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      void onSave();
                    }
                  }}
                />
              </div>
              {draft.bundles.length === 0 && (
                <p className="mp-intro">profile 里还没有 bundle，从下面把已安装插件加入。</p>
              )}
              {draft.bundles.map((name, i) => {
                const disabled = patchOf(name)?.disabled === true;
                return (
                  <div className="plug-bundle-row" key={name}>
                    <span className="src-badge">{i + 1}</span>
                    <span className="grow">
                      <b>{name}</b>
                      {!installedNames.has(name) && (
                        <span className="mp-tag">未安装</span>
                      )}
                      {disabled && <span className="mp-tag">profile 中已禁用</span>}
                    </span>
                    <button
                      className="btn-line sm" disabled={busy}
                      onClick={() => toggleDisabled(name)}
                    >{disabled ? '启用' : '禁用'}</button>
                    <button
                      className="icon-btn sm" disabled={busy || i === 0}
                      title="上移" aria-label={`上移 ${name}`}
                      onClick={() => move(i, -1)}
                    >{IconChevronU}</button>
                    <button
                      className="icon-btn sm"
                      disabled={busy || i === draft.bundles.length - 1}
                      title="下移" aria-label={`下移 ${name}`}
                      onClick={() => move(i, 1)}
                    >{IconChevronD}</button>
                    <button
                      className="icon-btn sm" disabled={busy}
                      title="移出 profile" aria-label={`移出 ${name}`}
                      onClick={() => removeBundle(name)}
                    >{IconClose}</button>
                  </div>
                );
              })}
              <div className="mp-field" style={{ marginTop: 12 }}>
                <label>把已安装插件加入 profile</label>
                {addable.length > 0 ? (
                  <div style={{ display: 'flex', gap: 8 }}>
                    <McSelect
                      style={{ flex: 1, minWidth: 0, width: 'auto' }}
                      value={pick || addable[0].name} disabled={busy}
                      onChange={setPick}
                      options={addable.map((p) => ({
                        value: p.name,
                        label: `${p.name}${p.version ? ` v${p.version}` : ''}`,
                      }))}
                    />
                    <button className="btn-line" disabled={busy} onClick={addBundle}>
                      加入
                    </button>
                  </div>
                ) : (
                  <p className="mp-intro" style={{ margin: 0 }}>
                    {plugins === null
                      ? '正在读取已安装插件…'
                      : plugins.length === 0
                        ? '还没有已安装插件，先到「发现」或「添加」安装。'
                        : '已安装插件都已在 profile 里。'}
                  </p>
                )}
              </div>
              {error && <div className="form-err" role="alert">{error}</div>}
              {result && (
                <div className="form-ok" role="status">
                  <b>已加载 {result.loaded.length} 个插件</b>
                  {result.loaded.map((x) => (
                    <div key={x.name}>
                      {x.name}：工具 {x.toolCount} 个
                      {x.tools.length > 0
                        ? `（${x.tools.map((t) => t.name).join('、')}）` : ''}
                      {x.effectsRun > 0 ? `，副作用 ${x.effectsRun} 个` : ''}
                      {x.logs.length > 0 && (
                        <details className="plug-client-logs">
                          <summary>加载日志（{x.logs.length}）</summary>
                          <pre>{x.logs.join('\n')}</pre>
                        </details>
                      )}
                    </div>
                  ))}
                  {result.conflicts.length > 0 && (
                    <div>冲突：{result.conflicts.join('；')}</div>
                  )}
                  {result.skipped.length > 0 && (
                    <div>跳过：{result.skipped.join('；')}</div>
                  )}
                </div>
              )}
              <div className="mp-foot">
                <button
                  className="btn-line" disabled={busy}
                  onClick={() => {
                    if (dirty && !confirmReload) {
                      setConfirmReload(true);
                      setError('有未保存改动，再点一次「放弃改动并重新读取」才会丢弃。');
                      return;
                    }
                    setConfirmReload(false);
                    setResult(null);
                    void runProfile(load);
                  }}
                >{confirmReload && dirty
                  ? '放弃改动并重新读取' : '重新读取'}</button>
                <button
                  className="btn-line" disabled={busy || !dirty}
                  onClick={() => void onSave()}
                >{busy ? '处理中…' : '保存 profile'}</button>
                <button
                  className="btn-black" disabled={busy}
                  onClick={() => void onLoadProfile()}
                >{busy ? '处理中…' : dirty ? '保存并按 profile 加载' : '按 profile 加载'}</button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function SkillsTab() {
  const showNotice = useAppStore((st) => st.showNotice);
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [scanned, setScanned] = useState<{ dir: string; source: string; found: number }[]>([]);
  const [query, setQuery] = useState('');
  const [path, setPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [busyKind, setBusyKind] = useState<'detect' | 'import' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const detect = useCallback(async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setBusyKind('detect');
    try {
      const r = await api.detectSkills();
      setSkills(r.skills);
      setScanned(r.scanned);
      setError(null);
    } catch (e) {
      setError(`Skill 检测失败：${errText(e)}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
      setBusyKind(null);
    }
  }, []);
  useEffect(() => { void detect(); }, [detect]);

  const importPath = async () => {
    if (busyRef.current) return;
    if (!path.trim()) { setError('先填 Skill 路径（单个 Skill 文件夹或装有多个 Skill 的目录）。'); return; }
    busyRef.current = true;
    setBusy(true);
    setBusyKind('import');
    setError(null);
    try {
      const found = await api.importSkills(path.trim());
      if (!found.length) {
        setError(`这个路径下没找到 Skill：${path.trim()}，确认文件夹里有 SKILL.md 再导入`);
        return;
      }
      showNotice(`已导入 ${found.length} 个 Skill，作用域在对话右键菜单里设`);
      setSkills((prev) => {
        const byPath = new Map((prev ?? []).map((x) => [x.path, x]));
        for (const x of found) byPath.set(x.path, x);
        return [...byPath.values()];
      });
      setPath('');
    } catch (e) {
      setError(errText(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
      setBusyKind(null);
    }
  };

  const q = query.trim().toLowerCase();
  const visible = (skills ?? []).filter(
    (x) => !q || x.name.toLowerCase().includes(q) || x.desc.toLowerCase().includes(q),
  );

  return (
    <div>
      <p className="mp-intro">
        全盘检索本机 Skill（各家 agent 目录 + 用户目录与各盘符递归找 SKILL.md）{scanned.length
          ? `（${scanned
            .filter((x) => x.found > 0 || x.source.includes('全盘检索'))
            .map((x) => `${x.source} ${x.found} 个`).join('、') || '各目录均未发现'}）` : ''}。
        检测结果只读展示，作用域在对话右键菜单里管。
      </p>
      <div className="mp-field">
        <input
          className="v39-search" placeholder="搜索 Skill…" aria-label="搜索 Skill"
          value={query} onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }}
        />
      </div>
      {error && <div className="form-err" role="alert">{error}</div>}
      {skills === null && !error && <p className="mp-intro">正在检测本机 Skill…</p>}
      {skills !== null && visible.length === 0 && (
        <div className="empty"><div className="ring-lg" />
          {q ? '没有匹配的 Skill，换个关键词或按 Esc 清空搜索'
            : '本机目录里还没检测到 Skill，在下方按路径导入'}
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
            style={{ flex: 1, minWidth: 0 }} value={path}
            placeholder="如 D:\skills\my-skill 或 /home/you/skills"
            onChange={(e) => setPath(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void importPath(); }}
          />
          <button className="btn-line" disabled={busy} onClick={() => void importPath()}>
            {busyKind === 'import' ? '导入中…' : '导入'}
          </button>
          <button className="btn-line" disabled={busy} onClick={() => void detect()}>
            {busyKind === 'detect' ? '检测中…' : '重新检测'}
          </button>
        </div>
      </div>
    </div>
  );
}

interface McpDraft extends McpServer {
  argsText: string;
  envText: string;
}

const quoteArg = (a: string) => (/\s/.test(a) ? `"${a}"` : a);
const splitArgs = (v: string): string[] => {
  // 支持双引号包住带空格的路径：-y "D:\\my dir\\server.js"
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(v)) !== null) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
};
const toDraft = (sv: McpServer): McpDraft => ({
  ...sv,
  argsText: sv.args.map(quoteArg).join(' '),
  envText: Object.entries(sv.env).map(([k, v]) => `${k}=${v}`).join('\n'),
});
const fromDraft = (d: McpDraft): McpServer => ({
  name: d.name.trim(),
  command: d.command.trim(),
  args: splitArgs(d.argsText),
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
  const [confirmDelete, setConfirmDelete] = useState<number | null>(null);
  const [found, setFound] = useState<api.DiscoveredMcp[] | null>(null);
  const [finding, setFinding] = useState(false);
  const busyRef = useRef(false);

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

  const patch = (i: number, p: Partial<McpDraft>) => {
    setDrafts((prev) => (prev ? prev.map((d, j) => (j === i ? { ...d, ...p } : d)) : prev));
    // 改过配置后旧测试结果作废，不拿旧成功冒充新配置已通
    setTestResult((prev) => {
      if (!(i in prev)) return prev;
      const next = { ...prev };
      delete next[i];
      return next;
    });
  };

  const save = async () => {
    if (!drafts || busyRef.current) return;
    const servers = drafts.map(fromDraft).filter((sv) => sv.name || sv.command);
    if (servers.some((sv) => !sv.name || !sv.command)) {
      setError('每个 MCP 服务器都要填名称和启动命令，空行请删掉。');
      return;
    }
    const names = servers.map((sv) => sv.name);
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) {
      setError(`MCP 服务器名称「${dup}」重复了，改成不同的名字再保存。`);
      return;
    }
    for (const d of drafts) {
      const badLine = d.envText.split('\n').map((l) => l.trim()).filter(Boolean)
        .find((l) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(l));
      if (badLine) {
        setError(`环境变量格式不对：「${badLine}」，每行填 KEY=value。`);
        return;
      }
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
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const count = await api.saveMcpServers(servers);
      await refresh();
      showNotice(`已保存 ${count} 个 MCP 服务器`);
    } catch (e) {
      setError(`保存失败：${errText(e)}`);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const test = async (i: number) => {
    if (!drafts || busyRef.current) return;
    const sv = fromDraft(drafts[i]);
    if (!sv.command) { setError('先填启动命令再测试。'); return; }
    // 打码 env 测不出真连接：剔除并明说
    const masked = Object.entries(sv.env).filter(([, v]) => MASKED.test(v)).map(([k]) => k);
    for (const k of masked) delete sv.env[k];
    busyRef.current = true;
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
      busyRef.current = false;
      setBusy(false);
    }
  };

  // 全盘检索：读 Claude Code/Cursor/Windsurf/Codex 等各家配置，
  // env 值不回传（只键名），一键添加后需自己补 env 真值。
  const discover = async () => {
    if (finding) return;
    setFinding(true);
    try {
      const list = await api.discoverMcp();
      setFound(list);
      if (!list.length) {
        showNotice('全盘检索没发现 MCP 配置：各家 agent 的配置文件里都没有登记服务器');
      }
    } catch (e) {
      setError(`MCP 全盘检索失败：${errText(e)}`);
    } finally { setFinding(false); }
  };
  const addFound = (m: api.DiscoveredMcp) => {
    setDrafts((prev) => [...(prev ?? []), toDraft({
      name: m.name, command: m.command || m.url, args: m.args,
      env: Object.fromEntries(m.envKeys.map((k) => [k, ''])),
    })]);
    showNotice(m.envKeys.length
      ? `已加入草稿，补上 ${m.envKeys.join('、')} 的真值再保存`
      : '已加入草稿，点保存 MCP 配置生效');
  };

  return (
    <div>
      <p className="mp-intro">
        MCP 服务器配置保存在本地服务里；「测试连接」会真启动命令做握手。
        环境变量已存的值只显示尾号，改动时填新值。
      </p>
      {error && <div className="form-err" role="alert">{error}</div>}
      {error && drafts === null && (
        <button
          className="btn-line" disabled={busy} style={{ marginBottom: 12 }}
          onClick={() => void refresh()}
        >重新读取 MCP 配置</button>
      )}
      {drafts === null && !error && <p className="mp-intro">正在读取 MCP 配置…</p>}
      {drafts?.length === 0 && (
        <div className="empty"><div className="ring-lg" />
          还没有 MCP 服务器<br />点下方「添加 MCP 服务器」填名称和启动命令
        </div>
      )}
      {drafts?.map((d, i) => (
        <div
          className="provider-card" key={i}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing
              && (e.target as HTMLElement).tagName === 'INPUT') {
              e.preventDefault();
              void save();
            }
          }}
        >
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
            <label>参数（空格分隔，带空格的路径用双引号包住）</label>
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
            {confirmDelete === i ? (
              <>
                <button
                  className="btn-line" disabled={busy}
                  onClick={() => setConfirmDelete(null)}
                >取消</button>
                <button
                  className="btn-line mp-del" disabled={busy}
                  onClick={() => {
                    setConfirmDelete(null);
                    setDrafts((prev) => prev?.filter((_, j) => j !== i) ?? prev);
                    setTestResult((prev) => Object.fromEntries(
                      Object.entries(prev)
                        .filter(([k]) => Number(k) !== i)
                        .map(([k, v]) => [Number(k) > i ? Number(k) - 1 : k, v])));
                  }}
                >确认删除（保存后生效）</button>
              </>
            ) : (
              <button
                className="btn-line mp-del" disabled={busy}
                onClick={() => setConfirmDelete(i)}
              >删除</button>
            )}
            <button
              className="btn-line" disabled={busy}
              onClick={() => void test(i)}
            >测试连接</button>
          </div>
        </div>
      ))}
      <button
        className="mp-add" disabled={finding}
        onClick={() => void discover()}
      >{finding ? '全盘检索中…' : '全盘检索 MCP（Claude Code / Cursor / Codex 等配置）'}</button>
      {found !== null && found.length > 0 && (
        <div>
          <p className="mp-intro">本机发现 {found.length} 个（环境变量只显示键名，值不读取）：</p>
          {found.map((m) => {
            const added = (drafts ?? []).some((d) => d.name === m.name);
            return (
              <div className="provider-card" key={`${m.source}-${m.name}-${m.command}`}>
                <div className="grow">
                  <b>{m.name}</b>
                  <small>{m.source} · {m.command || m.url} {m.args.join(' ')}
                    {m.envKeys.length ? ` · 需填 ${m.envKeys.join('、')}` : ''}</small>
                </div>
                <button className="btn-line" disabled={added}
                  onClick={() => addFound(m)}>
                  {added ? '已添加' : '一键添加'}
                </button>
              </div>
            );
          })}
        </div>
      )}
      <button
        className="mp-add" disabled={busy || drafts === null}
        onClick={() => setDrafts((prev) => [...(prev ?? []),
          toDraft({ name: '', command: '', args: [], env: {} })])}
      >＋ 添加 MCP 服务器</button>
      <div className="mp-foot">
        <button
          className="btn-black" disabled={busy || drafts === null}
          onClick={() => void save()}
        >{busy ? '处理中…' : '保存 MCP 配置'}</button>
      </div>
    </div>
  );
}
