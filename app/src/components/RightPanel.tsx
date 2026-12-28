// 右栏：记忆/文件/轨迹 三页签（预览/任务已去掉）。
// 记忆页 = 链式记忆控制台摘要（统计 + 树形节点 + 本会话作用域）；
// 语义修改固定钉在右栏底部（0.3.64 Avery 规格）：上方内容自己滚动，
// 修改框永远贴底可见，不随节点列表滚走、内容少时也不悬在半空。
// 文件 = 本对话交付产物；轨迹 = RightPanes 真数据页签。
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  RIGHT_TABS, type MemoryNode, type Message, type ModelOption, type RightTab,
} from '../lib/types';
import { MemoryTree, SemanticEditBox } from './ChainConsole';
import { successPathIds } from '../lib/successPath';
import WriteupPanel from './WriteupPanel';
import { IconDoc } from './icons';
import type { BoardSnapshot } from '../lib/api';
import { FilesPane, TrajectoryPane } from './RightPanes';
import type { FavoriteItem } from '../lib/messageTools';
import { useAppStore } from '../store/useAppStore';

export interface ScopeItem { name: string; desc: string; on: boolean }
export interface RightPanelProps {
  tab: RightTab;
  activeId?: string | null;
  nodes: MemoryNode[];
  /** 本对话消息（token 用量汇总/健康度用） */
  messages?: Message[];
  models: ModelOption[];
  selectedNodeId?: string | null;
  scope?: ScopeItem[];
  /** SLC 全局占用文案（/api/memory/slc），未接时显示 — */
  slcLabel?: string;
  onTabChange?: (tab: RightTab) => void;
  onSelectNode?: (id: string) => void;
  onSemanticEdit?: (instruction: string, modelId: string | null) =>
    boolean | void | Promise<boolean>;
  onScopeToggle?: (name: string, on: boolean) => void;
  /** 文件页「引用到对话」：把 @文件：相对路径 插入输入框 */
  onMentionFile?: (relPath: string) => void;
  /** 收藏夹（跨会话，localStorage 持久）：浏览/跳转/引用/移除 */
  favorites?: FavoriteItem[];
  onOpenFavorite?: (fav: FavoriteItem) => void;
  onQuoteFavorite?: (fav: FavoriteItem) => void;
  onRemoveFavorite?: (fav: FavoriteItem) => void;
  /** WP 生成：会话标题 + 最新黑板快照 + 导出落盘 */
  sessionTitle?: string;
  board?: BoardSnapshot | null;
  onExportWriteup?: (filename: string, markdown: string) =>
    Promise<string | null>;
  /** 一键导出诊断日志（单文件 JSON，脱敏） */
  onExportDiag?: () => void;
  onNotice?: (text: string) => void;
}

export default function RightPanel(p: RightPanelProps) {
  // 成功红线与控制台同一集（U3：右栏树此前未传 successIds，
  // 目标达成后右栏不发光）
  const successIds = useMemo(
    () => successPathIds(p.nodes, p.board), [p.nodes, p.board]);
  const count = (layer: string) => p.nodes.filter((n) => n.layer === layer).length;
  // 记忆优先级口径：P0 突破/关键，P1 TAG/重要，P2 语义，P3 低优先
  const priorityOf = (n: MemoryNode) =>
    (n.kind.includes('突破') || n.score >= 80) ? 'P0'
      : (n.kind.startsWith('TAG') || n.score >= 55) ? 'P1'
        : n.score >= 40 ? 'P2' : 'P3';
  const priorityCount = (level: string) =>
    p.nodes.filter((n) => priorityOf(n) === level).length;
  // 本对话 token 用量汇总：聚合每条 usage 真值，估算条数
  // 单独标注；无 usage 的旧消息按字数粗估并明说估算。
  const msgs = p.messages ?? [];
  const usageRows = msgs.filter((m) => m.usage);
  const tokPrompt = usageRows.reduce((a, m) => a + (m.usage?.prompt ?? 0), 0);
  const tokReply = usageRows.reduce((a, m) => a + (m.usage?.reply ?? 0), 0);
  const tokTotal = usageRows.reduce((a, m) => a + (m.usage?.total ?? 0), 0);
  const tokEstimated = usageRows.filter((m) => m.usage?.estimated).length;
  const tokMissing = msgs.length - usageRows.length;
  const fmtTok = (n: number) => (n >= 10000
    ? `${(n / 10000).toFixed(1)}万` : String(n));
  // 对话健康度 + 记忆周报（创意功能）：近 7 天新节点、
  // 高优先占比、记错数、热门 TAG；健康分只作参考口径写清。
  const weekAgo = Date.now() - 7 * 24 * 3600 * 1000;
  const weekNodes = p.nodes.filter((n) => n.created >= weekAgo);
  const mistakeCount = p.nodes.filter(
    (n) => n.mistake || n.kind.includes('记错')).length;
  const tagFreq = new Map<string, number>();
  for (const n of weekNodes) {
    for (const tg of n.tags) tagFreq.set(tg, (tagFreq.get(tg) ?? 0) + 1);
  }
  const topTags = [...tagFreq.entries()]
    .sort((a, b) => b[1] - a[1]).slice(0, 5);
  const highShare = p.nodes.length
    ? (priorityCount('P0') + priorityCount('P1')) / p.nodes.length : 0;
  const healthScore = Math.round(Math.min(100, Math.max(0,
    40 + highShare * 40 + Math.min(20, weekNodes.length * 2)
    - mistakeCount * 3)));
  const [copied, setCopied] = useState(false);
  // 右侧 deco 真实时（0.7.1）：旧版只有生成期节点轮询+
  // 结束时刷 SLC，「实时」圆点是假动画，数据常停在旧值。
  // 现在记忆页可见时每 4s 拉当前对话节点+SLC 真值（签名
  // 不变 store 不 setState，不牵动整页），切对话/挂载立即
  // 拉一次；标签显示最近一次成功确认的时间，拉不到明说
  // 未更新，不冒充实时。页面隐藏时停拉，回来立即补拉。
  const refreshRightLive = useAppStore((st) => st.refreshRightLive);
  const conn = useAppStore((st) => st.conn);
  const [liveAt, setLiveAt] = useState<number | null>(null);
  const [liveOk, setLiveOk] = useState(false);
  const liveBusy = useRef(false);
  useEffect(() => {
    if (p.tab !== 'memory') return;
    let dead = false;
    const tick = async () => {
      if (liveBusy.current || document.visibilityState !== 'visible') return;
      liveBusy.current = true;
      const ok = await refreshRightLive().catch(() => false);
      liveBusy.current = false;
      if (dead) return;
      setLiveOk(ok);
      if (ok) setLiveAt(Date.now());
    };
    void tick();
    const iv = setInterval(() => { void tick(); }, 4000);
    const onVis = () => { void tick(); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      dead = true; clearInterval(iv);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [p.tab, p.activeId, conn, refreshRightLive]);
  const liveLabel = conn !== 'online' ? '未连接'
    : liveAt ? `实时 · 更新于 ${new Date(liveAt).toLocaleTimeString('zh-CN', { hour12: false })}${liveOk ? '' : '（刚拉失败）'}`
    : '实时 · 读取中…';
  const [wpOpen, setWpOpen] = useState(false);
  // 待办提取（创意功能 0.4.61）：从本对话消息与记忆节点里
  // 抽含待办信号的句子，去重封顶 12 条；勾选仅本机本次
  // 会话状态，复制为清单文本可粘贴到任何地方。
  const [todoDone, setTodoDone] = useState<Set<string>>(new Set());
  const [todoCopied, setTodoCopied] = useState(false);
  const TODO_RE = /(待办|TODO|记得|别忘了|需要|要做|下一步|明天|今晚|截止|deadline|跟进|确认一下)/i;
  const todoItems: string[] = [];
  const seenTodo = new Set<string>();
  const pushTodo = (raw: string) => {
    for (const seg of raw.split(/[。；;\n]/)) {
      const s = seg.trim().replace(/^[-*•\d.、\s]+/, '');
      if (s.length < 4 || s.length > 90 || !TODO_RE.test(s)) continue;
      const k = s.slice(0, 40);
      if (seenTodo.has(k)) continue;
      seenTodo.add(k); todoItems.push(s);
      if (todoItems.length >= 12) return;
    }
  };
  for (const m of msgs) { pushTodo(m.text); if (todoItems.length >= 12) break; }
  if (todoItems.length < 12) for (const n of p.nodes) {
    pushTodo(`${n.title} ${n.body ?? ''}`); if (todoItems.length >= 12) break;
  }
  const weeklyReport = [
    `记忆周报（近 7 天）`,
    `新记忆节点 ${weekNodes.length} 个（全对话共 ${p.nodes.length} 个）`,
    `高优先级 P0/P1 占比 ${Math.round(highShare * 100)}%，记错 ${mistakeCount} 条`,
    topTags.length
      ? `热门 TAG：${topTags.map(([tg, c]) => `${tg}×${c}`).join('、')}`
      : '热门 TAG：本周暂无新节点',
    `本对话 token：输入 ${tokPrompt} · 输出 ${tokReply} · 合计 ${tokTotal}`
      + (tokEstimated ? `（含 ${tokEstimated} 条估算）` : ''),
    ...weekNodes.slice(-8).map((n) => `- [${n.kind}] ${n.title}`),
  ].join('\n');
  // 页签常驻挂载（打开过才挂）：切页签不丢文件位置/
  // 语义修改指令；没打开过的页签不预加载不轮询
  const [visited, setVisited] = useState<Set<RightTab>>(() => new Set([p.tab]));
  // 渲染期登记新页签，切换当帧就挂载，不闪一帧空白
  if (!visited.has(p.tab)) setVisited(new Set(visited).add(p.tab));
  return (
    <aside id="right">
      <div className="tabs" id="rightTabs">
        {RIGHT_TABS.map((t) => (
          <button
            key={t.id} data-tab={t.id} aria-pressed={p.tab === t.id}
            className={p.tab === t.id ? 'sel' : ''}
            onClick={() => p.onTabChange?.(t.id)}
          >{t.label}</button>
        ))}
      </div>
      {visited.has('memory') && (
        <div id="tabMemory" className="right-page right-page-flex" hidden={p.tab !== 'memory'}>
          <div className="right-scroll">
          <h3>链式记忆控制台 <span className={`live${liveOk && conn === 'online' ? '' : ' stale'}`}
            title="每 4 秒拉当前对话记忆节点与 SLC 占用真值；显示的是最近一次成功确认的时间">
            <i />{liveLabel}</span>
            <button
              type="button" className={`chip-btn wp-entry${wpOpen ? ' on' : ''}`}
              aria-pressed={wpOpen}
              title="基于黑板事实/意图/轨迹自动生成 WP（writeup），随生成实时更新，可编辑导出"
              onClick={() => setWpOpen((v) => !v)}
            >{IconDoc} WP</button>
            <button
              type="button" className="chip-btn"
              title="一键导出诊断日志：轨迹/黑板/工具耗时/路数token/剪枝判无解/协同/错误，单文件已脱敏，测试完发回优化"
              onClick={() => p.onExportDiag?.()}
            >诊断日志</button>
          </h3>
          {wpOpen && (
            <WriteupPanel
              sessionId={p.activeId} title={p.sessionTitle}
              board={p.board} nodes={p.nodes} messages={msgs}
              onExport={p.onExportWriteup} onNotice={p.onNotice}
              onClose={() => setWpOpen(false)}
            />
          )}
          <div className="stats" style={{ marginTop: 16 }}>
            <div className="stat"><b>{p.nodes.length}</b><span>记忆节点</span></div>
            <div className="stat stat-layers">
              <b>{p.nodes.length ? `L1 ${count('L1')} · L2 ${count('L2')} · L3 ${count('L3')}` : '—'}</b>
              <span>SLC 分层</span>
            </div>
            <div className="stat"><b>{p.slcLabel ?? '—'}</b><span>占用 / 1M 预算</span></div>
          </div>
          <p style={{
            color: 'var(--ink)', fontSize: 12.5, fontWeight: 600,
            margin: '12px 0 4px',
          }}>
            优先级分布：P0 突破/关键 {priorityCount('P0')} · P1 重要 {priorityCount('P1')}
            {' '}· P2 语义 {priorityCount('P2')} · P3 低优先 {priorityCount('P3')}
          </p>
          <p className="mp-intro" style={{ marginBottom: 4 }}>
            记忆只提炼关键点、过滤废话，不记对话原文；
            上下文压力大时低优先级先降级丢弃，P0/P1 优先保留。
          </p>
          <p style={{
            color: 'var(--ink)', fontSize: 12.5, fontWeight: 600,
            margin: '4px 0',
          }}>
            本对话 token 用量：输入 {fmtTok(tokPrompt)} · 输出 {fmtTok(tokReply)}
            {' '}· 合计 {fmtTok(tokTotal)}
            {usageRows.length
              ? `（${usageRows.length} 条有记录${tokEstimated
                ? `，其中 ${tokEstimated} 条为估算` : '，均为模型真值'}`
                + `${tokMissing ? `；${tokMissing} 条旧消息无记录未计入` : ''}）`
              : '（暂无 usage 记录，发一轮后这里汇总）'}
          </p>
          <div className="sec-title">记忆周报 · 对话健康度</div>
          <p className="mp-intro" style={{ marginBottom: 4 }}>
            健康度 {healthScore}/100（高优先占比、近 7 天新节点、
            记错数综合，仅作参考）· 近 7 天新节点 {weekNodes.length} 个
            · 记错 {mistakeCount} 条
            {topTags.length
              ? ` · 热门 TAG ${topTags.map(([tg, c]) => `${tg}×${c}`).join('、')}`
              : ''}
          </p>
          <div className="plug-expand-actions" style={{ marginBottom: 8 }}>
            <button type="button" className="btn-line"
              onClick={() => {
                void navigator.clipboard?.writeText(weeklyReport)
                  .then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); })
                  .catch(() => setCopied(false));
              }}>
              {copied ? '周报已复制' : '复制记忆周报'}
            </button>
          </div>
          <div className="sec-title">TAG 因果链</div>
          <MemoryTree nodes={p.nodes} selectedId={p.selectedNodeId} onSelect={p.onSelectNode} successIds={successIds} />
          {p.scope && p.scope.length > 0 && (
            <>
              <div className="sec-title">本会话作用域</div>
              <div className="scope">
                {p.scope.map((s) => (
                  <div className="row" key={s.name}>
                    <div><b>{s.name}</b><small>{s.desc}</small></div>
                    <button
                      role="switch" aria-checked={s.on}
                      className={`switch${s.on ? ' on' : ''}`}
                      aria-label={`${s.name} 作用域开关（关闭后本会话不再启用）`}
                      onClick={() => p.onScopeToggle?.(s.name, !s.on)}
                    />
                  </div>
                ))}
              </div>
            </>
          )}
          <div className="sec-title">待办提取（{todoItems.length}）</div>
          {todoItems.length ? (
            <>
              <div className="fav-list">
                {todoItems.map((item) => (
                  <label className="fav-item" key={item}
                    style={{ cursor: 'pointer', alignItems: 'flex-start' }}>
                    <input type="checkbox" checked={todoDone.has(item)}
                      aria-label={`标记完成：${item}`}
                      onChange={() => setTodoDone((prev) => {
                        const next = new Set(prev);
                        if (next.has(item)) next.delete(item); else next.add(item);
                        return next;
                      })} />
                    <span style={todoDone.has(item)
                      ? { textDecoration: 'line-through', opacity: 0.55 } : undefined}>
                      {item}
                    </span>
                  </label>
                ))}
              </div>
              <div className="plug-expand-actions" style={{ marginBottom: 8 }}>
                <button type="button" className="btn-line"
                  onClick={() => {
                    const text = todoItems.map((i) =>
                      `${todoDone.has(i) ? '[x]' : '[ ]'} ${i}`).join('\n');
                    void navigator.clipboard?.writeText(text)
                      .then(() => { setTodoCopied(true); setTimeout(() => setTodoCopied(false), 2000); })
                      .catch(() => setTodoCopied(false));
                  }}>
                  {todoCopied ? '待办已复制' : '复制待办清单'}
                </button>
              </div>
            </>
          ) : (
            <p className="mp-intro">本对话暂未抽到待办：消息或记忆里出现「记得 / 待办 / 下一步 / 截止」等说法时，会自动汇到这里可勾选复制。</p>
          )}
          <div className="sec-title">收藏夹（{p.favorites?.length ?? 0}）</div>
          {p.favorites?.length ? (
            <div className="fav-list">
              {[...p.favorites].reverse().slice(0, 60).map((f) => (
                <div className="fav-item" key={f.key}>
                  <button type="button" className="fav-main"
                    title="跳到这条收藏所在对话位置"
                    onClick={() => p.onOpenFavorite?.(f)}>
                    <b>★ {f.sessionTitle || '对话'} · {f.role === 'user' ? '我说的' : '忆链说的'}</b>
                    <span>{f.text.replace(/\s+/g, ' ').slice(0, 120)}</span>
                  </button>
                  <span className="fav-acts">
                    <button type="button" title="引用进引用篮"
                      onClick={() => p.onQuoteFavorite?.(f)}>引用</button>
                    <button type="button" title="取消收藏"
                      onClick={() => p.onRemoveFavorite?.(f)}>移除</button>
                  </span>
                </div>
              ))}
              {p.favorites.length > 60 && (
                <p className="mp-intro">只列最近 60 条，共 {p.favorites.length} 条收藏</p>
              )}
            </div>
          ) : (
            <p className="mp-intro">还没有收藏：右击任意气泡选「收藏」，或多选后「收藏所选」，收藏会出现在这里，点一条跳回原对话。</p>
          )}
          </div>
          <SemanticEditBox key={p.activeId ?? 'none'}
            models={p.models} onSubmit={p.onSemanticEdit}
            selectedTitle={p.nodes.find((n) => n.id === p.selectedNodeId)?.title ?? null}
          />
        </div>
      )}
      {visited.has('files') && (
        <div className="right-page" hidden={p.tab !== 'files'}>
          <FilesPane onMentionFile={p.onMentionFile} />
        </div>
      )}
      {visited.has('trajectory') && (
        <div className="right-page" hidden={p.tab !== 'trajectory'}><TrajectoryPane /></div>
      )}
    </aside>
  );
}
