// 中栏对话流：SLC 上下文条 + 消息气泡（用户右 / Agent 左，单文件 v45 L5432）。
// 无消息时脱敏空状态 hero（无演示内容）。流式回复逐字上屏并跟随滚动；
// 用户上翻看历史时不强拉到底部。
import { useEffect, useMemo, useRef, useState } from 'react';
import { type Message } from '../lib/types';
import { Markdown } from '../lib/markdown';
import {
  extractImageAttachments, splitMessageBlocks,
  type ImageAttachmentRef,
} from '../lib/compose';
import * as api from '../lib/api';
import { scrubVerbatimText } from '../lib/paths';

// 图片附件回读缓存：同一路径只读一次（刷新/切会话不重复拉）
const imageCache = new Map<string, Promise<string>>();

/** 图片附件：按落库标记的相对路径从工作区回读重显（刷新不丢） */
function MessageImage({ image }: { image: ImageAttachmentRef }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    let pending = imageCache.get(image.path);
    if (!pending) {
      pending = api.readFileDataUrl(image.path);
      imageCache.set(image.path, pending);
      pending.catch(() => imageCache.delete(image.path));
    }
    pending.then((url) => { if (alive) setSrc(url); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [image.path, attempt]);
  if (failed) {
    return (
      <div className="msg-img-missing">
        【图片附件：{image.name}】文件没读出来（可能已被移走：{scrubVerbatimText(image.path)}）
        <button
          type="button" className="chip-btn" style={{ marginLeft: 8 }}
          onClick={() => {
            imageCache.delete(image.path);
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
        >重新读取</button>
      </div>
    );
  }
  if (!src) return <div className="msg-img-missing">图片「{image.name}」读取中…</div>;
  return (
    <img
      className="msg-img" src={src} alt={image.name} title={image.name}
    />
  );
}

/** 消息正文：Markdown 渲染，【附件/引用】块折叠收起（点开看全文） */
interface AskQ { q: string; options: string[] }
// 解析全部 ```ask 块（0.4.12）：旧版只认第一块，第二块裸露 JSON；
// 坏 JSON/无有效题的块保留原文不静默吞；超限（>3 题/题、>6 选项）
// 明确提示截断了什么。只对 assistant 消息调用——user 粘贴的 ask
// 原样显示，不变成可点（却发不出去）的假卡。
function parseAsk(text: string): { clean: string; asks: AskQ[]; notes: string[] } {
  const asks: AskQ[] = [];
  const notes: string[] = [];
  let clean = '';
  let last = 0;
  for (const m of text.matchAll(/```ask\s*([\s\S]*?)```/g)) {
    clean += text.slice(last, m.index);
    last = m.index + m[0].length;
    let blockAsks: AskQ[] = [];
    let broken = false;
    try {
      const d = JSON.parse(m[1]) as { questions?: unknown };
      const raw = Array.isArray(d.questions) ? d.questions : [];
      // 总题封顶 3（跨全部 ask 块）：旧版每块各 3 题，多块
      // 能堆出十几题的询问墙。超额明示，不静默吞。
      const room = Math.max(0, 3 - asks.length);
      if (raw.length > room) {
        notes.push(room > 0
          ? `询问有 ${asks.length + raw.length} 道题，只显示前 3 道，其余 ${raw.length - room} 道未显示`
          : `询问已达 3 道上限，另有 ${raw.length} 道未显示`);
      }
      let invalid = 0;
      for (const x of raw.slice(0, room)) {
        const q = (x as AskQ)?.q; const opts = (x as AskQ)?.options;
        if (typeof q !== 'string' || !q.trim() || !Array.isArray(opts)) {
          invalid += 1; continue;
        }
        // 先 trim 再去重：旧版「 A」与「A 」算两个选项，
        // 界面显示一样、答案却分两份。
        const all = [...new Set(opts
          .filter((o): o is string => typeof o === 'string')
          .map((o) => o.trim()).filter(Boolean))];
        if (all.length > 6) {
          notes.push(`「${q.trim()}」有 ${all.length} 个选项，只显示前 6 个`);
        }
        const options = all.slice(0, 6);
        if (options.length >= 2) blockAsks.push({ q: q.trim(), options });
        else invalid += 1;
      }
      if (invalid > 0 && blockAsks.length > 0) {
        notes.push(`另有 ${invalid} 道询问格式不完整，未显示`);
      }
      if (blockAsks.length === 0 && room > 0) broken = true;
    } catch { broken = true; }
    if (broken) {
      // 保留原文 + 明说，不让问题凭空消失
      notes.push('有一段询问格式无法解析，已按原文显示在上方');
      clean += m[0];
    } else {
      asks.push(...blockAsks);
    }
  }
  clean += text.slice(last);
  return { clean: clean.trim(), asks, notes };
}
function MessageBody({ text, onAsk, busy, askEnabled = false,
  expired = false, identity = '', streaming = false,
  historyAnswer = null }: {
  text: string; onAsk?: (a: string) => Promise<boolean>; busy?: boolean;
  /** 仅 assistant 消息解析 ask 卡 */
  askEnabled?: boolean;
  /** 被后续对话越过且未答的旧询问卡：已过期，不可再提交 */
  expired?: boolean;
  /** 消息身份（sessionId+下标+落库时间），ask 落库键的一部分 */
  identity?: string;
  /** 本条正在流式生成：未闭合的 ask 块先隐藏，不裸露半截 JSON */
  streaming?: boolean;
  /** 后续用户消息里查到的已答选择（已答判定真源） */
  historyAnswer?: {
    picked: Record<number, string[]>;
    custom: Record<number, string>;
  } | null;
}) {
  const shownText = stripAskData(
    streaming ? stripUnclosedAsk(text) : text);
  const { clean, asks, notes } = askEnabled
    ? parseAsk(shownText)
    : { clean: shownText, asks: [] as AskQ[], notes: [] as string[] };
  // AI 中途询问：多题整卡一次合并提交（逐题发送会在生成中丢答案）；
  // 选项可多选组合+自定义补充；发送被受理才锁定，被拒可重答。
  // 初值优先级：历史已答（落库消息）> 本机落库选中态 > 空。
  const askKey = asks.length ? askKeyOf(asks, identity) : '';
  const [saved] = useState(() => (askKey ? loadAskSaved(askKey) : null));
  const sanitize = (
    v: Record<number, string[]> | undefined,
  ): Record<number, string[]> => Object.fromEntries(
    asks.map((a, i) => [i, (v?.[i] ?? []).filter(
      (o) => a.options.includes(o))]));
  const [picked, setPicked] = useState<Record<number, string[]>>(
    () => sanitize(historyAnswer?.picked ?? saved?.picked));
  const asksSig = asks.map((a) => a.options.join('\u0001')).join('\u0002');
  useEffect(() => {
    setPicked((v) => {
      const next = sanitize(v);
      return JSON.stringify(next) === JSON.stringify(v) ? v : next;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [asksSig]);
  const [custom, setCustom] = useState<Record<number, string>>(
    () => historyAnswer?.custom ?? saved?.custom ?? {});
  const [answered, setAnswered] = useState(
    () => !!historyAnswer || !!saved?.answered);
  // 流式挂载时 ask 块还没闭合、askKey 为空，saved 初值是 null；
  // ask 卡出现后旧版不再读落库，刷新前选好的/已答的选中态
  // 全丢（只剩空卡或误判过期）。askKey 首次出现时补读一次；
  // 补读那一轮的落库 effect 跳过，免得用空态盖掉存档再写回。
  const loadedAskKeyRef = useRef('');
  const skipSaveOnceRef = useRef(false);
  useEffect(() => {
    if (!askKey || loadedAskKeyRef.current === askKey) return;
    const firstMount = loadedAskKeyRef.current === '' && !!saved;
    loadedAskKeyRef.current = askKey;
    if (firstMount || historyAnswer) return;
    const v = loadAskSaved(askKey);
    if (!v) return;
    skipSaveOnceRef.current = true;
    setPicked(sanitize(v.picked));
    setCustom(v.custom);
    setAnswered(v.answered);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askKey]);
  // 提交中锁：answered 只在发送被受理后置位，await 期间连点/连按
  // Enter 会重复发同一份答案（审计 0.4.8 后小修）
  const [submitting, setSubmitting] = useState(false);
  // 选中态落库：每次变更写本机，刷新/切会话回来还在
  useEffect(() => {
    if (skipSaveOnceRef.current) {
      skipSaveOnceRef.current = false;
      return;
    }
    if (askKey) {
      saveAskSaved(askKey, { picked, custom, answered, at: Date.now() });
    }
  }, [askKey, picked, custom, answered]);
  const locked = answered || expired;
  const partsOf = (i: number) =>
    [...(picked[i] ?? []), (custom[i] ?? '').trim()].filter(Boolean);
  const ready = asks.length > 0 && asks.every((_, i) => partsOf(i).length > 0);
  const answerAll = async () => {
    if (!ready || locked || busy || submitting) return;
    setSubmitting(true);
    try {
      const msg = encodeAskAnswer(asks, picked, custom, identity);
      if (await onAsk?.(msg)) setAnswered(true);
    } finally { setSubmitting(false); }
  };
  const { head, folds } = splitMessageBlocks(clean);
  const { text: headText, images } = extractImageAttachments(head);
  return (
    <div className="body">
      {headText && <Markdown text={headText} />}
      {images.map((im) => <MessageImage key={im.path} image={im} />)}
      {folds.map((f, i) => (
        <details className="msg-fold" key={i}>
          <summary>{f.title}</summary>
          <Markdown text={f.body} />
        </details>
      ))}
      {asks.map((a, i) => (
        <div className={`ask-card${locked ? ' answered' : ''}`} key={i}>
          <b>{a.q}</b>
          {expired && !answered && <span className="pv-live">（已过期）</span>}
          <div className="ask-opts" role="group" aria-label={a.q}>
            {a.options.map((o) => (
              <button key={o} type="button" disabled={locked || submitting}
                className={`ask-opt${(picked[i] ?? []).includes(o) ? ' on' : ''}`}
                aria-pressed={(picked[i] ?? []).includes(o)}
                onClick={() => setPicked((v) => {
                  const cur = v[i] ?? [];
                  return { ...v, [i]: cur.includes(o)
                    ? cur.filter((x) => x !== o) : [...cur, o] };
                })}>{o}</button>
            ))}
          </div>
          <div className="ask-custom">
            <input value={custom[i] ?? ''} disabled={locked || submitting}
              aria-label={`补充：${a.q}`}
              placeholder={expired && !answered ? '这张询问已过期' : '或自己补充一句…'}
              onChange={(e) => setCustom((v) => ({ ...v, [i]: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void answerAll();
              }} />
          </div>
        </div>
      ))}
      {notes.map((n, i) => (
        <p className="pv-live" key={`note-${i}`}>{n}</p>
      ))}
      {asks.length > 0 && (
        <div className="ask-custom">
          <button type="button" className="ask-opt"
            disabled={locked || busy || submitting || !ready}
            onClick={() => void answerAll()}>
            {answered ? '已回答' : expired ? '已过期'
              : submitting ? '发送中…' : busy ? '生成中，稍等再答'
              : ready ? '确定' : '每题选一项或补充后确定'}
          </button>
        </div>
      )}
    </div>
  );
}

// ask 选中态落库（本机 localStorage）：旧版只在组件 state，
// 切会话/刷新/窗口外重挂载后选择与已答标记全丢，旧卡只剩
// 「已过期」。键 = 消息身份（含 sessionId）+ 题目内容哈希，
// 同题不同消息/不同对话不串；条目封顶 200 条按时间淘汰，
// 坏数据直接忽略。
interface AskSaved {
  picked: Record<number, string[]>;
  custom: Record<number, string>;
  answered: boolean;
  at: number;
}
const ASK_STORE_KEY = 'memchain-ask-state-v1';
function askKeyOf(asks: AskQ[], identity: string): string {
  const raw = asks.map((a) => `${a.q}\u0000${a.options.join('\u0001')}`).join('\u0002');
  let h = 5381;
  for (let i = 0; i < raw.length; i++) h = ((h << 5) + h + raw.charCodeAt(i)) >>> 0;
  // 身份含 sessionId：旧键只有落库时间+内容哈希，两个对话里
  // 同一时刻同题的选中态会串（0.4.13）。
  return `${identity}:${h.toString(36)}:${asks.length}`;
}
function loadAskSaved(key: string): AskSaved | null {
  try {
    const all = JSON.parse(localStorage.getItem(ASK_STORE_KEY) || '{}');
    const v = all?.[key];
    if (!v || typeof v !== 'object') return null;
    const picked: Record<number, string[]> = {};
    if (v.picked && typeof v.picked === 'object') {
      for (const [k, arr] of Object.entries(v.picked)) {
        if (Array.isArray(arr)) {
          picked[Number(k)] = arr.filter(
            (x): x is string => typeof x === 'string');
        }
      }
    }
    const custom: Record<number, string> = {};
    if (v.custom && typeof v.custom === 'object') {
      for (const [k, s] of Object.entries(v.custom)) {
        if (typeof s === 'string') custom[Number(k)] = s;
      }
    }
    return { picked, custom, answered: !!v.answered,
      at: typeof v.at === 'number' ? v.at : 0 };
  } catch { return null; }
}
function saveAskSaved(key: string, v: AskSaved) {
  try {
    const all = JSON.parse(localStorage.getItem(ASK_STORE_KEY) || '{}');
    const map = all && typeof all === 'object' ? all : {};
    map[key] = v;
    const keys = Object.keys(map);
    if (keys.length > 200) {
      keys.sort((a, b) => (map[a]?.at ?? 0) - (map[b]?.at ?? 0));
      for (const k of keys.slice(0, keys.length - 200)) delete map[k];
    }
    localStorage.setItem(ASK_STORE_KEY, JSON.stringify(map));
  } catch { /* 存不了不挡答题 */ }
}
/** 已答判定真源 = 后续用户消息里的答案行（落库消息本身），
 * 不是「不是最后一条就过期」：答过的是已答并回填选择，
 * 没答又被后续对话越过的才是过期。 */
// ask 答案结构化编码（0.4.13）：展示行保持「题面 —— 我选：A、B」
// 不变，末尾附一行 base64url(JSON) 数据行作回填真源。旧版只靠
// 展示行反解：选项含「、」会被拆错、题面含换行找不到行、同
// 题面两题串成一份、补充含换行被截断。数据行在展示层被摘掉
// （stripAskData），用户看到的答案消息与旧版一字不差；模型
// 读到的是展示行+结构化数据。旧消息无数据行走旧反解兜底。
const ASK_DATA_RE = /\n?【询问答案数据：([A-Za-z0-9_-]+)】/g;
function stripAskData(text: string): string {
  return text.replace(ASK_DATA_RE, '');
}
function encodeAskAnswer(
  asks: AskQ[], picked: Record<number, string[]>,
  custom: Record<number, string>, identity = '',
): string {
  const lines = asks.map((a, i) => {
    const parts = [...(picked[i] ?? []),
      (custom[i] ?? '').trim()].filter(Boolean);
    return `${a.q} —— 我选：${parts.join('、')}`;
  }).join('\n');
  const data = {
    v: 2, identity,
    answers: asks.map((a, i) => ({
      q: a.q, picked: picked[i] ?? [],
      custom: (custom[i] ?? '').trim(),
    })),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  const b64 = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${lines}\n【询问答案数据：${b64}】`;
}
function decodeAskAnswer(text: string): {
  identity?: string;
  answers: { q: string; picked: string[]; custom: string }[];
} | null {
  const m = [...text.matchAll(ASK_DATA_RE)].pop();
  if (!m) return null;
  try {
    const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - b64.length % 4) % 4));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const d = JSON.parse(new TextDecoder().decode(bytes)) as {
      answers?: unknown; identity?: unknown;
    };
    if (!Array.isArray(d.answers)) return null;
    const out: { q: string; picked: string[]; custom: string }[] = [];
    for (const x of d.answers) {
      const a = x as { q?: unknown; picked?: unknown; custom?: unknown };
      if (typeof a?.q !== 'string' || !Array.isArray(a.picked)) return null;
      out.push({
        q: a.q,
        picked: a.picked.filter(
          (o): o is string => typeof o === 'string'),
        custom: typeof a.custom === 'string' ? a.custom : '',
      });
    }
    return { identity: typeof d.identity === 'string'
      ? d.identity : undefined, answers: out };
  } catch { return null; }
}
/** 流式未闭合 ask 隐藏：最后一个 ```ask 没有闭合 ``` 时，
 * 从它起整段先不显示（半截 JSON 裸露），闭合后整卡出现。 */
function stripUnclosedAsk(text: string): string {
  const at = text.lastIndexOf('```ask');
  if (at < 0) return text;
  const rest = text.slice(at + 6);
  return rest.includes('```') ? text : text.slice(0, at).trimEnd();
}
function answeredFromHistory(
  asks: AskQ[], later: Message[], identity = '',
): { picked: Record<number, string[]>; custom: Record<number, string> } | null {
  for (const m of later) {
    if (m.role !== 'user') continue;
    // 结构化数据行优先：按题序对位，同题面两题各归各份
    const decoded = decodeAskAnswer(m.text);
    if (decoded) {
      const structured = decoded.answers;
      // 带身份的答案只认同一张卡（同题面两次询问不串答）；
      // 旧版无身份才按题面兜底
      if (decoded.identity && identity
        && decoded.identity !== identity) continue;
      if (structured.length === asks.length && asks.length > 0
        && structured.every((a, i) => a.q === asks[i].q)) {
        const picked: Record<number, string[]> = {};
        const custom: Record<number, string> = {};
        structured.forEach((a, i) => {
          picked[i] = a.picked.filter((x) => asks[i].options.includes(x));
          const extra = a.picked.filter(
            (x) => !asks[i].options.includes(x));
          const allCustom = [...extra, a.custom].filter(Boolean);
          if (allCustom.length) custom[i] = allCustom.join('、');
        });
        return { picked, custom };
      }
      continue; // 是别的询问卡的答案，不拿展示行误认
    }
    // 旧格式兜底：按行顺序消费，同题面两题依次取两行
    const lines = m.text.split('\n');
    const used = new Set<number>();
    const picked: Record<number, string[]> = {};
    const custom: Record<number, string> = {};
    let hit = 0;
    asks.forEach((a, i) => {
      const li = lines.findIndex((l, j) => !used.has(j)
        && l.startsWith(`${a.q} —— 我选：`));
      if (li < 0) return;
      used.add(li);
      hit += 1;
      const parts = lines[li].slice(a.q.length + 7).split('、')
        .map((x) => x.trim()).filter(Boolean);
      picked[i] = parts.filter((x) => a.options.includes(x));
      const extra = parts.filter((x) => !a.options.includes(x));
      if (extra.length) custom[i] = extra.join('、');
    });
    if (hit === asks.length && asks.length > 0) return { picked, custom };
  }
  return null;
}

/** 目录条目文案：去掉附件/引用标记，只留用户原话首行（截断靠 CSS 省略号） */
function turnLabel(text: string): string {
  const clean = stripAskData(text)
    .replace(/【(?:附件|引用|图片附件)[^】]*】/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean || '（图片 / 附件）';
}

export interface ChatViewProps {
  messages: Message[];
  /** 当前对话 id，ask 身份/落库键的一部分 */
  sessionId?: string | null;
  /** 全局生成中（任一对话）：ask 提交禁用，typing 只管本对话打字点 */
  busy?: boolean;
  /** SLC 三级占比 0..1 与文案，如 ctxLabel="0 / 1M"（真数据由 /api/memory/slc 换算） */
  ctx?: { l1: number; l2: number; l3: number; label: string };
  typing?: boolean;
  onMessageAction?: (index: number, action: 'copy' | 'retry' | 'edit' | 'export') => void;
  onAsk?: (answer: string) => Promise<boolean>;
}

export default function ChatView({ messages, sessionId = null, busy, ctx, typing = false, onMessageAction, onAsk }: ChatViewProps) {
  const pct = (v: number) => `${Math.max(0, Math.min(1, v)) * 100}%`;
  const [showCount, setShowCount] = useState(120);
  const streamRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  // 滚动中短暂显示滚动条（.is-scrolling，base.css）：停滚 0.9s 后摘掉，
  // 触屏/键盘滚动没有 hover 也能看见自己滚到哪了
  const scrollHideRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(scrollHideRef.current), []);
  const lastText = messages[messages.length - 1]?.text ?? '';
  // 刻度滚动条（0.3.62，Avery 两张截图）：右侧一列短横线，一道 = 一轮
  // 用户提问，当前轮加长变黑；鼠标移上展开对话目录（提问列表），
  // 点哪条跳到哪条。原生滚动条对 #stream 隐藏（base.css），滚轮/触摸照常。
  const turns = useMemo(
    () => messages
      .map((m, i) => ({ i, label: turnLabel(m.text) }))
      .filter((_, i) => messages[i].role === 'user' && messages[i].text),
    [messages]);
  const [railOpen, setRailOpen] = useState(false);
  const [activeTurn, setActiveTurn] = useState(-1);
  const panelRef = useRef<HTMLDivElement>(null);
  const flashRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(flashRef.current), []);

  /** 按滚动位置算当前轮：视口上部 40% 处之前最后一道用户提问 */
  const syncActiveTurn = () => {
    const el = streamRef.current;
    if (!el || turns.length === 0) return;
    const probe = el.scrollTop + el.clientHeight * 0.4;
    let cur = turns[0].i;
    for (const t of turns) {
      const node = el.querySelector<HTMLElement>(`[data-msg-index="${t.i}"]`);
      if (!node) continue; // 更早的还没渲染（showCount 窗口外）
      if (node.offsetTop <= probe) cur = t.i;
      else break;
    }
    setActiveTurn((prev) => (prev === cur ? prev : cur));
  };
  // 消息增减/切会话后重算当前轮（等一帧让 DOM 落位）
  useEffect(() => {
    const raf = requestAnimationFrame(syncActiveTurn);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length, showCount]);
  // 目录展开时把当前轮滚进面板可视区
  useEffect(() => {
    if (!railOpen) return;
    panelRef.current
      ?.querySelector('.turn-item.active')
      ?.scrollIntoView({ block: 'nearest' });
  }, [railOpen]);

  const jumpToTurn = (index: number) => {
    const el = streamRef.current;
    if (!el) return;
    stickRef.current = false;
    const start = messages.length - Math.min(messages.length, showCount);
    if (index < start) setShowCount(messages.length - index);
    // 扩窗后等渲染再定位；已渲染时下一帧同样成立
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const node = el.querySelector<HTMLElement>(`[data-msg-index="${index}"]`);
      if (!node) return;
      el.scrollTo({ top: Math.max(0, node.offsetTop - 14), behavior: 'smooth' });
      setActiveTurn(index);
      node.classList.remove('flash');
      void node.offsetWidth; // 重启动画
      node.classList.add('flash');
      window.clearTimeout(flashRef.current);
      flashRef.current = window.setTimeout(() => node.classList.remove('flash'), 1600);
    }));
  };

  // 新消息/流式增量：仅当用户贴在底部附近时跟随滚动
  useEffect(() => {
    const el = streamRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages.length, lastText, typing]);

  return (
    <>
      <div className="ctxbar">
        <div className="row">
          <span>上下文 · <b>SLC 三级缓存</b></span>
          <span>{ctx?.label ?? '0 / 1M'}</span>
        </div>
        <div className="track">
          <div className="track-clip">
            <i className="l1" style={{ width: pct(ctx?.l1 ?? 0) }} />
            <i className="l2" style={{ width: pct(ctx?.l2 ?? 0) }} />
            <i className="l3" style={{ width: pct(ctx?.l3 ?? 0) }} />
          </div>
          {/* 进度头光影（参照图）：粉色光晕锥 + 白色亮芯，锚在总占用末端 */}
          {((ctx?.l1 ?? 0) + (ctx?.l2 ?? 0) + (ctx?.l3 ?? 0)) > 0 && (
            <i className="ctx-head" style={{
              left: pct((ctx?.l1 ?? 0) + (ctx?.l2 ?? 0) + (ctx?.l3 ?? 0)),
              ['--p' as string]: Math.max(0, Math.min(1,
                (ctx?.l1 ?? 0) + (ctx?.l2 ?? 0) + (ctx?.l3 ?? 0))) * 100,
            } as React.CSSProperties} />
          )}
        </div>
        <div className="legend">
          <span><i style={{ background: 'color-mix(in srgb,var(--ink) 88%,transparent)' }} />一级 · 近期原文</span>
          <span><i style={{ background: 'color-mix(in srgb,var(--ink) 36%,transparent)' }} />二级 · 摘要</span>
          <span><i style={{ background: 'color-mix(in srgb,var(--ink) 14%,transparent)' }} />三级 · 全量索引</span>
          {ctx?.label.startsWith('0 /') && <span>暂无记忆占用</span>}
        </div>
      </div>
      <div className="stream-wrap">
      <div
        id="stream" ref={streamRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
          syncActiveTurn();
          el.classList.add('is-scrolling');
          window.clearTimeout(scrollHideRef.current);
          scrollHideRef.current = window.setTimeout(
            () => el.classList.remove('is-scrolling'), 900);
        }}
      >
        <div className="thread" id="thread">
          {messages.length === 0 && !typing && (
            <div className="hero">
              <h1>Mem<span className="gray">Cha<span className="idot">ı</span>n</span></h1>
              <p>忆链 · 换模型，不换记忆</p>
            </div>
          )}
          {messages.length > showCount && (
            <div className="more-hint">
              仅显示最近 {showCount} 条，全部 {messages.length} 条已保存在本机与记忆链中
              <button
                type="button" className="chip-btn"
                style={{ marginLeft: 8 }}
                onClick={() => setShowCount((n) => n + 120)}
              >显示更早 120 条</button>
            </div>
          )}
          {messages.slice(-showCount).map((m, j) => {
            const i = messages.length - Math.min(messages.length, showCount) + j;
            return (
            <div key={i} data-msg-index={i} className={`msg${m.role === 'user' ? ' user' : ''}`}>
              {m.text
                ? (() => {
                    // 已答判定：后续用户消息有答案行 = 已答（回填
                    // 选择）；被越过且没答才是过期。旧版一律按
                    // 「不是最后一条」判过期，答过的也显示已过期。
                    const asks = m.role === 'assistant'
                      && m.text.includes('```ask')
                      ? parseAsk(m.text).asks : [];
                    const identity = `${sessionId ?? ''}:${i}:${m.created ?? ''}`;
                    const historyAnswer = asks.length
                      ? answeredFromHistory(
                        asks, messages.slice(i + 1), identity)
                      : null;
                    return (
                      <MessageBody
                        key={identity}
                        text={m.text} busy={busy ?? typing}
                        askEnabled={m.role === 'assistant'}
                        identity={identity}
                        streaming={typing
                          && i === messages.length - 1
                          && m.role === 'assistant'}
                        historyAnswer={historyAnswer}
                        expired={asks.length > 0 && !historyAnswer
                          // 只有被后续用户消息越过才过期：旧版
                          // 后面跟一条助手消息（续写/交付说明）
                          // 就把卡锁死，答案再也发不出去。
                          && messages.slice(i + 1)
                            .some((x) => x.role === 'user')}
                        onAsk={m.role === 'assistant' ? onAsk : undefined} />
                    );
                  })()
                : <div className="typing"><i /><i /><i /></div>}
              {onMessageAction && m.text && (
                <div className="msg-actions">
                  <button onClick={() => onMessageAction(i, 'copy')}>复制</button>
                  {m.role === 'user' && (
                    <button onClick={() => onMessageAction(i, 'edit')}>编辑重发</button>
                  )}
                  {m.role === 'assistant' && (
                    <button onClick={() => onMessageAction(i, 'retry')}>重试</button>
                  )}
                  <button onClick={() => onMessageAction(i, 'export')}>导出对话</button>
                </div>
              )}
            </div>
            );
          })}
          {typing && (
            <div className="msg">
              <div className="typing"><i /><i /><i /></div>
            </div>
          )}
        </div>
      </div>
      {turns.length > 0 && (
        <nav
          className={`turn-rail${railOpen ? ' open' : ''}`}
          aria-label="对话目录"
          onMouseEnter={() => setRailOpen(true)}
          onMouseLeave={() => setRailOpen(false)}
          onFocus={() => setRailOpen(true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setRailOpen(false);
          }}
        >
          <div
            className="turn-ticks"
            style={turns.length > 28
              ? { height: 'min(62vh, 560px)', justifyContent: 'space-between', gap: Math.max(2, Math.min(13, (560 - turns.length * 2) / Math.max(1, turns.length - 1))) }
              : undefined}
          >
            {turns.map((t) => (
              <button
                key={t.i} type="button" tabIndex={-1}
                className={`turn-tick${t.i === activeTurn ? ' active' : ''}`}
                title={t.label} aria-label={`跳到：${t.label}`}
                onClick={() => jumpToTurn(t.i)}
              />
            ))}
          </div>
          <div className="turn-panel" ref={panelRef} role="listbox" aria-label="提问目录">
            {turns.map((t) => (
              <button
                key={t.i} type="button" role="option"
                aria-selected={t.i === activeTurn}
                className={`turn-item${t.i === activeTurn ? ' active' : ''}`}
                title={t.label}
                onClick={() => jumpToTurn(t.i)}
              >
                <span className="turn-item-text">{t.label}</span>
                <i className="turn-item-tick" />
              </button>
            ))}
          </div>
        </nav>
      )}
      </div>
    </>
  );
}
