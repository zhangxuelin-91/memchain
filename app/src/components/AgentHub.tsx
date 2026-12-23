// 智能体工具箱（Ctrl/Cmd+K 命令面板）：全局搜索、免费模型健康与
// 故障链、上下文透视、记忆体检、模型对比、检查点、交接简报、
// 提示词模板、用量账本、离线发件箱。全部真接现有数据链，黑白 UI。
import { useEffect, useMemo, useRef, useState } from 'react';
import * as api from '../lib/api';
import { useAppStore } from '../store/useAppStore';
import { copyText } from '../lib/ui';
import {
  FREE_PRESETS, fallbackOrder, healthScore, loadFallbackSlots,
  loadHealth, recordHealth, saveFallbackSlots,
} from '../lib/freeModels';
import {
  contextReport, deleteCheckpoint, estimateTokens, globalSearch,
  handoffBrief, loadCheckpoints, loadOutbox, loadTemplates, loadUsage,
  memoryHealth, recordUsage, removeOutbox, saveCheckpoint, saveTemplates, usageSummary,
  type PromptTemplate,
} from '../lib/agentTools';

type Tab = 'search' | 'free' | 'context' | 'compare' | 'tools';

export default function AgentHub({ onClose, onInsert }: {
  onClose: () => void; onInsert: (text: string) => void;
}) {
  const s = useAppStore();
  const [tab, setTab] = useState<Tab>('search');
  const [query, setQuery] = useState('');
  const [fallbacks, setFallbacks] = useState<string[]>(loadFallbackSlots);
  const [healthTick, setHealthTick] = useState(0);
  const [checking, setChecking] = useState(false);
  const [compareSlots, setCompareSlots] = useState<string[]>([]);
  const [comparePrompt, setComparePrompt] = useState('');
  const [compareOut, setCompareOut] = useState<{ slot: string; text: string; ms: number }[]>([]);
  const [comparing, setComparing] = useState(false);
  const [templates, setTemplates] = useState<PromptTemplate[]>(loadTemplates);
  const [ckTick, setCkTick] = useState(0);
  const [restoring, setRestoring] = useState(false);
  const compareAbort = useRef<AbortController | null>(null);
  // 关工具箱即中止对比调用，不让后台继续耗免费额度
  useEffect(() => () => compareAbort.current?.abort(), []);

  const active = s.sessions.find((x) => x.id === s.activeId) ?? null;
  const configured = s.models.map((m) => m.id);
  const health = useMemo(loadHealth, [healthTick]);
  const hits = useMemo(() => globalSearch(s.sessions, query), [s.sessions, query]);
  const ctx = useMemo(() => contextReport(active), [active]);
  const issues = useMemo(() => memoryHealth(active?.nodes ?? []), [active]);
  const usage = useMemo(() => usageSummary(loadUsage()), [tab]);
  const order = fallbackOrder(s.modelId, fallbacks, configured, health);

  const toggleFallback = (slot: string) => {
    const next = fallbacks.includes(slot)
      ? fallbacks.filter((x) => x !== slot) : [...fallbacks, slot].slice(0, 6);
    setFallbacks(next); saveFallbackSlots(next);
  };

  // 健康检查：对已配置模型逐个拉模型列表验活（不发对话、不耗对话额度），
  // 结果进健康账本，故障链排序与熔断都读它。
  const runHealthCheck = async () => {
    if (checking) return;
    setChecking(true);
    let okCount = 0;
    for (const p of s.providers) {
      const slots = p.models.map((m) => `${p.id} / ${m}`);
      const mark = (ok: boolean, err = '') => {
        // 该提供商全部已配置模型都记账，只记第一个会让备用槽位健康分失真
        for (const slot of slots) recordHealth(slot, ok, err);
      };
      const local = /127\.0\.0\.1|localhost/.test(p.baseUrl);
      if (!p.keyTail && !local) {
        // 有些厂商 /models 公开可拉、无密钥也回 200：没存密钥不能报连通
        mark(false, '未存 API 密钥');
        continue;
      }
      if (!slots.length) continue;
      try {
        const fetched = await api.fetchModels({ providerId: p.id });
        if (!p.models.some((m) => fetched.includes(m))) {
          mark(false, '已配置模型不在厂商列表里（可能已下线）');
          continue;
        }
        mark(true); okCount++;
      } catch (e) {
        mark(false, e instanceof Error ? e.message : String(e));
      }
    }
    setChecking(false); setHealthTick((x) => x + 1);
    const total = s.providers.filter((p) => p.models.length).length;
    s.showNotice(total
      ? `健康检查完成：${okCount}/${total} 个提供商连通（已配置模型在列表内）`
      : '还没有已添加的提供商，先去设置 → 模型添加免费模型');
  };

  const runCompare = async () => {
    const prompt = comparePrompt.trim();
    if (!prompt || compareSlots.length < 2 || comparing) {
      s.showNotice('模型对比要选至少 2 个模型并填同一个问题');
      return;
    }
    if (!active) { s.showNotice('先选中一个对话再对比'); return; }
    setComparing(true); setCompareOut([]);
    const abort = new AbortController();
    compareAbort.current = abort;
    // 并行对比（串行时一个慢模型堵住全部），单模型 120s 超时中止；
    // 结果按勾选顺序展示，完成一个先显示一个
    const slots = compareSlots.slice(0, 3);
    const results: ({ slot: string; text: string; ms: number } | null)[] =
      slots.map(() => null);
    await Promise.all(slots.map(async (slot, i) => {
      const t0 = Date.now();
      const timer = setTimeout(() => abort.abort(), 120_000);
      try {
        const text = await api.chatStream({
          slot, sessionId: active.id,
          messages: [{ role: 'user', content: prompt }],
          useMemory: false, signal: abort.signal,
          onDelta: () => {},
        });
        const ok = !!text.trim();
        recordHealth(slot, ok, ok ? '' : '模型返回空回复');
        recordUsage({
          at: Date.now(), slot, sessionId: active.id,
          promptTokens: estimateTokens(prompt),
          replyTokens: estimateTokens(text), ms: Date.now() - t0, ok,
        });
        results[i] = { slot, text: ok ? text : '（无返回）', ms: Date.now() - t0 };
      } catch (e) {
        const aborted = e instanceof api.ApiError && e.reason === 'aborted';
        if (!aborted) {
          recordHealth(slot, false, e instanceof Error ? e.message : String(e));
          recordUsage({
            at: Date.now(), slot, sessionId: active.id,
            promptTokens: estimateTokens(prompt), replyTokens: 0,
            ms: Date.now() - t0, ok: false,
          });
        }
        results[i] = {
          slot, ms: Date.now() - t0,
          text: aborted ? '（已中止/超时）'
            : `调用失败：${e instanceof Error ? e.message : String(e)}`,
        };
      } finally {
        clearTimeout(timer);
        setCompareOut(results.filter((r): r is NonNullable<typeof r> => !!r));
      }
    }));
    compareAbort.current = null;
    setComparing(false); setHealthTick((x) => x + 1);
  };

  const restoreCheckpoint = async (ckId: string) => {
    if (restoring) return;
    const ck = loadCheckpoints().find((c) => c.id === ckId);
    if (!ck) return;
    setRestoring(true);
    let done = 0;
    try {
      const created = await api.createSession(`${ck.title}（检查点恢复）`);
      for (const m of ck.messages) {
        await api.postMessage(created.id, m.role, m.text, m.meta ?? '检查点');
        done++;
      }
      await s.refreshSessions();
      await s.selectSession(created.id);
      s.showNotice(`已从检查点恢复 ${ck.messages.length} 条消息到新对话（记忆节点未随检查点保存）`);
      onClose();
    } catch (e) {
      // 中途失败如实报已恢复几条：新对话已建好保留，不假装全失败/全成功
      await s.refreshSessions().catch(() => {});
      s.showNotice(done
        ? `恢复中断：已恢复 ${done}/${ck.messages.length} 条到新对话（保留在左栏），原因：${e instanceof Error ? e.message : String(e)}`
        : `恢复失败：${e instanceof Error ? e.message : String(e)}`);
    } finally { setRestoring(false); }
  };

  const insertTemplate = (t: PromptTemplate) => {
onInsert(t.body);
    onClose();
  };

  const tabs: { id: Tab; label: string }[] = [
    { id: 'search', label: '全局搜索' }, { id: 'free', label: '免费模型与容灾' },
    { id: 'context', label: '上下文与记忆' }, { id: 'compare', label: '模型对比' },
    { id: 'tools', label: '工具箱' },
  ];

  return (
    <div className="mc-dlg" onClick={onClose}>
      <div className="mc-card v39-modal hub-card" onClick={(e) => e.stopPropagation()}>
        <div className="hub-head">
          <h3>智能体工具箱</h3>
          <span className="hub-sub">Ctrl/Cmd+K 随时打开</span>
          <button className="btn-line sm" onClick={onClose}>关闭</button>
        </div>
        <div className="hub-tabs">
          {tabs.map((t) => (
            <button key={t.id} className={tab === t.id ? 'on' : ''}
              onClick={() => setTab(t.id)}>{t.label}</button>
          ))}
        </div>

        {tab === 'search' && (
          <div className="hub-body">
            <input autoFocus className="hub-input" value={query}
              placeholder="搜对话标题、消息、记忆节点…"
              onChange={(e) => setQuery(e.target.value)} />
            {!query && <p className="hub-note">输入关键词，跨全部已加载对话搜索；点结果跳到那个对话。</p>}
            {query && hits.length === 0 && <p className="hub-note">没搜到「{query}」</p>}
            {hits.map((h, i) => (
              <button key={i} className="hub-row" onClick={() => {
                void s.selectSession(h.sessionId); onClose();
              }}>
                <b>{h.kind === 'session' ? '对话' : h.kind === 'node' ? '记忆' : '消息'}</b>
                <span>{h.text}</span><em>{h.sessionTitle}</em>
              </button>
            ))}
          </div>
        )}

        {tab === 'free' && (
          <div className="hub-body">
            <p className="hub-note">
              免费模型聚合官方免费层（各家 key 自己填、本机保存）；多源容灾：
              主模型限流/故障时自动切备用。免费额度由各提供商提供，可能调整。
            </p>
            <button className="btn-black" disabled={checking}
              onClick={() => void runHealthCheck()}>
              {checking ? '检查中…' : '一键健康检查全部提供商'}
            </button>
            <div className="hub-sec">故障链顺序（主模型 → 备用，健康分高优先）</div>
            {order.length === 0 && <p className="hub-note">还没配置模型，去设置 → 模型添加免费模型。</p>}
            {order.map((slot, i) => (
              <div key={slot} className="hub-line">
                <b>{i === 0 ? '主' : `备${i}`}</b><span>{slot}</span>
                <em>健康 {healthScore(health[slot])}</em>
              </div>
            ))}
            <div className="hub-sec">勾选备用模型（最多 6 个）</div>
            {configured.map((slot) => (
              <label key={slot} className="hub-line">
                <input type="checkbox" checked={fallbacks.includes(slot)}
                  disabled={slot === s.modelId}
                  onChange={() => toggleFallback(slot)} />
                <span>{slot}{slot === s.modelId ? '（当前主模型）' : ''}</span>
                <em>健康 {healthScore(health[slot])}
                  {health[slot]?.lastError ? ` · ${health[slot].lastError}` : ''}</em>
              </label>
            ))}
            <div className="hub-sec">免费来源目录（设置 → 模型一键添加）</div>
            {FREE_PRESETS.map((p) => (
              <div key={p.id} className="hub-line">
                <b>{p.category === 'free' ? '免费' : p.category === 'trial' ? '试用' : '退役'}</b>
                <span>{p.name}：{p.quotaNote}</span>
                <a href={p.signupUrl} target="_blank" rel="noreferrer noopener">
                  {p.status === 'retired' ? '退役说明' : '申请 key'}</a>
              </div>
            ))}
          </div>
        )}

        {tab === 'context' && (
          <div className="hub-body">
            {!active && <p className="hub-note">先选中一个对话。</p>}
            {active && (
              <>
                <div className="hub-sec">上下文透视 · {active.title}</div>
                <div className="hub-line"><span>将带入历史 {ctx.historyTurns} 轮 ≈ {ctx.historyTokens} tokens</span></div>
                <div className="hub-line"><span>记忆节点 {ctx.nodeCount} 个 ≈ {ctx.nodeTokens} tokens</span></div>
                <div className="hub-line"><b>合计 ≈ {ctx.totalTokens} tokens</b></div>
                {ctx.topNodes.map((n, i) => (
                  <div key={i} className="hub-line"><em>{n.layer}</em><span>{n.title}</span><em>{n.tokens} tok</em></div>
                ))}
                <div className="hub-sec">记忆体检</div>
                {issues.length === 0 && <p className="hub-note">没发现重复/冲突/陈旧问题。</p>}
                {issues.map((it, i) => (
                  <div key={i} className="hub-line"><b>{it.kind}</b><span>{it.detail}</span></div>
                ))}
                <div className="hub-sec">交接简报（本地生成，不调模型）</div>
                <button className="btn-line" onClick={() => {
                  void copyText(handoffBrief(active)).then((ok) =>
                    s.showNotice(ok ? '交接简报已复制' : '复制失败'));
                }}>复制交接简报</button>
              </>
            )}
          </div>
        )}

        {tab === 'compare' && (
          <div className="hub-body">
            <p className="hub-note">同一个问题发给 2–3 个模型并排看（会真调用、耗各家额度，不注入记忆、结果不落库）。</p>
            {configured.map((slot) => (
              <label key={slot} className="hub-line">
                <input type="checkbox" checked={compareSlots.includes(slot)}
                  onChange={() => setCompareSlots((cur) => cur.includes(slot)
                    ? cur.filter((x) => x !== slot) : [...cur, slot].slice(0, 3))} />
                <span>{slot}</span>
              </label>
            ))}
            <textarea className="hub-input" rows={3} value={comparePrompt}
              placeholder="输入要对比的问题…"
              onChange={(e) => setComparePrompt(e.target.value)} />
            <button className="btn-black" disabled={comparing}
              onClick={() => void runCompare()}>
              {comparing ? '对比中…' : '开始对比'}
            </button>
            {compareOut.map((r) => (
              <div key={r.slot} className="hub-compare">
                <b>{r.slot}</b><em>{r.ms}ms · ≈{estimateTokens(r.text)} tokens</em>
                <p>{r.text}</p>
              </div>
            ))}
          </div>
        )}

        {tab === 'tools' && (
          <div className="hub-body">
            <div className="hub-sec">用量账本（本地估算）</div>
            <div className="hub-line"><span>今日 {usage.today.calls} 次 · ≈{usage.today.tokens} tokens · 失败 {usage.today.fails} · 平均 {usage.today.avgMs}ms</span></div>
            <div className="hub-line"><span>累计 {usage.total.calls} 次 · ≈{usage.total.tokens} tokens</span></div>

            <div className="hub-sec">检查点</div>
            <button className="btn-line" disabled={!active} onClick={() => {
              if (!active) return;
              const ck = saveCheckpoint(active);
              setCkTick((x) => x + 1);
              s.showNotice(ck ? `已保存检查点（${ck.messages.length} 条消息）` : '检查点保存失败：已满 30 个或本机存储满，先删旧检查点再保存');
            }}>保存当前对话检查点</button>
            {loadCheckpoints().map((ck) => (
              <div key={`${ck.id}-${ckTick}`} className="hub-line">
                <span>{ck.title} · {ck.messages.length} 条 · {new Date(ck.created).toLocaleString()}</span>
                <button className="btn-line sm" disabled={restoring} onClick={() => void restoreCheckpoint(ck.id)}>{restoring ? '恢复中…' : '恢复到新对话'}</button>
                <button className="btn-line sm" onClick={() => {
                  deleteCheckpoint(ck.id); setCkTick((x) => x + 1);
                }}>删除</button>
              </div>
            ))}

            <div className="hub-sec">提示词模板（点填入输入框，可改再发）</div>
            {templates.map((t) => (
              <div key={t.id} className="hub-line">
                <span>{t.name}</span>
                <button className="btn-line sm" onClick={() => insertTemplate(t)}>填入</button>
                <button className="btn-line sm" onClick={() => {
                  const next = templates.filter((x) => x.id !== t.id);
                  setTemplates(next); saveTemplates(next);
                }}>删除</button>
              </div>
            ))}
            <button className="btn-line" onClick={() => {
              const name = `模板 ${templates.length + 1}`;
              const next = [...templates, {
                id: `tpl-${Date.now()}`, name, body: '在这里写模板内容…',
              }];
              setTemplates(next); saveTemplates(next);
              s.showNotice('已加模板，填入后改成你的内容再发');
            }}>＋ 新模板</button>

            <div className="hub-sec">离线发件箱</div>
            {loadOutbox().length === 0 && <p className="hub-note">空。断连时发送的消息会排这里，连上自动发。</p>}
            {loadOutbox().map((o) => (
              <div key={o.id} className="hub-line">
                <span>{o.text.slice(0, 60)}</span>
                <button className="btn-line sm" onClick={() => {
                  removeOutbox(o.id); setCkTick((x) => x + 1);
                }}>删除</button>
              </div>
            ))}

            <div className="hub-sec">快捷键</div>
            <div className="hub-line"><span>Ctrl/Cmd+K 工具箱 · Ctrl+G 多对话共享 · Alt+点击对话进链式控制台 · Esc 关闭弹层</span></div>
          </div>
        )}
      </div>
    </div>
  );
}
