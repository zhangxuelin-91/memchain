// 中栏对话流：SLC 上下文条 + 消息气泡（用户右 / Agent 左，单文件 v45 L5432）。
// 无消息时脱敏空状态 hero（无演示内容）。流式回复逐字上屏并跟随滚动；
// 用户上翻看历史时不强拉到底部。
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { type Message } from '../lib/types';
import { Markdown } from '../lib/markdown';
import {
  extractImageAttachments, splitMessageBlocks,
  type ImageAttachmentRef,
} from '../lib/compose';
import * as api from '../lib/api';
import { scrubVerbatimText } from '../lib/paths';
import { extractDeliverMarkers } from '../lib/deliverFile';
import { DeliverableCard } from './Deliverables';
import LaneRateTable from './LaneRateTable';
import NarrationPanel from './NarrationPanel';
import {
  deriveStepRows, shouldAutoFoldThinking, splitKeyProcess,
  toolSummaryText,
} from '../lib/keyProcess';
import { copyText, errText } from '../lib/ui';
import { useTokRate } from '../lib/tokRate';
import { speakText, stopSpeaking } from '../lib/tts';
import {
  downloadExport, loadOverlays, makeQuote, messageKey,
  type ExportFormat, type ExportSection, type QuoteItem,
} from '../lib/messageTools';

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
  const cleanLines: string[] = [];
  const lines = text.split('\n');
  // 按行扫描（0.4.17）：开围栏容忍 ```ask json；闭合只认独占
  // 一行的 ```——选项字符串里含 ```（同行）不再提前截断 JSON。
  // 未闭合块（生成已结束仍没闭合）不裸露半截 JSON，明示格式
  // 不完整；流式中由 stripUnclosedAsk 先摘掉，不出提示。
  // 只认顶层 ```ask（0.4.19）：跟踪外层围栏（```/````/~~~
  // 及长度），````markdown 内嵌的 ```ask 示例、~~~ 块内、
  // 4 空格/Tab 缩进（缩进代码块）的 ask 都不是真卡，原文
  // 保留且不占 identity 序号。开围栏缩进 ≤3（CommonMark），
  // 反引号围栏的 info 含反引号不是围栏（```code``` 同行
  // 代码段不误入围栏态吞掉后面的真 ask）。
  const OPEN_RE = /^ {0,3}```ask(?=$|\s|\{)(?:\s+json)?\s*(.*)$/;
  const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
  let fenceCh = ''; // ''=不在外层围栏内
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    if (fenceCh) {
      cleanLines.push(lines[i]);
      const close = FENCE_RE.exec(lines[i]);
      if (close && close[1][0] === fenceCh
        && close[1].length >= fenceLen && !close[2].trim()) {
        fenceCh = '';
      }
      continue;
    }
    const open = OPEN_RE.exec(lines[i]);
    if (!open) {
      const f = FENCE_RE.exec(lines[i]);
      if (f && !(f[1][0] === '`' && f[2].includes('`'))) {
        fenceCh = f[1][0]; fenceLen = f[1].length;
      }
      cleanLines.push(lines[i]);
      continue;
    }
    const rawLines = [lines[i]];
    const bodyLines: string[] = [];
    let closed = false;
    const head = open[1].trim();
    if (head) {
      // 单行块 ```ask {...}```：行尾围栏即闭合
      if (head.endsWith('```') && head.length > 3) {
        bodyLines.push(head.slice(0, -3));
        closed = true;
      } else bodyLines.push(head);
    }
    while (!closed && ++i < lines.length) {
      rawLines.push(lines[i]);
      if (lines[i].trim() === '```') { closed = true; break; }
      // 内容行以 ``` 收尾且拼上后 JSON 可解析（如 }```）也算
      // 闭合；解析不了说明 ``` 在选项字符串里，继续收行。
      const tail = lines[i].trimEnd();
      if (tail.endsWith('```')) {
        const cand = [...bodyLines, tail.slice(0, -3)].join('\n');
        try { JSON.parse(cand); bodyLines.push(tail.slice(0, -3)); closed = true; break; }
        catch { /* 选项内含围栏，整行都是内容 */ }
      }
      bodyLines.push(lines[i]);
    }
    if (!closed) {
      notes.push('有一段询问格式不完整（未闭合），未显示');
      continue;
    }
    let blockAsks: AskQ[] = [];
    let broken = false;
    try {
      const d = JSON.parse(bodyLines.join('\n')) as { questions?: unknown };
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
      cleanLines.push(...rawLines);
    } else {
      asks.push(...blockAsks);
    }
  }
  return { clean: cleanLines.join('\n').trim(), asks, notes };
}
function MessageBody({ text, onAsk, busy, askEnabled = false,
  expired = false, identity = '', streaming = false,
  historyAnswer = null }: {
  text: string; onAsk?: (a: string) => Promise<boolean>; busy?: boolean;
  /** 仅 assistant 消息解析 ask 卡 */
  askEnabled?: boolean;
  /** 被后续对话越过且未答的旧询问卡：已过期，不可再提交 */
  expired?: boolean;
  /** 消息身份（sessionId+同内容 ask 出现序号），ask 落库键的一部分 */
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
  // 状态同步（0.4.17）：historyAnswer 后到（消息后加载/答案
  // 后落库）必须回填已答，旧版只在挂载初值读一次，后到的
  // 已答判定永远不回填、卡停在未答/已过期。askKey 变化
  // （流式补齐/组件复用到另一张卡）按新键重读存档，无存档
  // 清零，旧版把上一张卡的选中态串到新卡。已答优先于存档。
  // 同步那一轮跳过落库 effect，免得用旧态盖新键存档。
  const syncedRef = useRef<{ key: string; hist: string } | null>(null);
  const skipSaveOnceRef = useRef(false);
  const histSig = historyAnswer ? JSON.stringify(historyAnswer) : '';
  useEffect(() => {
    const prev = syncedRef.current;
    if (prev && prev.key === askKey && prev.hist === histSig) return;
    const first = prev === null;
    syncedRef.current = { key: askKey, hist: histSig };
    if (historyAnswer) {
      skipSaveOnceRef.current = true;
      setPicked(sanitize(historyAnswer.picked));
      setCustom(historyAnswer.custom);
      setAnswered(true);
      return;
    }
    if (first) return; // 初值已按 saved/historyAnswer 初始化
    if (prev && prev.key !== askKey) {
      const v = askKey ? loadAskSaved(askKey) : null;
      skipSaveOnceRef.current = true;
      setPicked(sanitize(v?.picked));
      setCustom(v?.custom ?? {});
      setAnswered(!!v?.answered);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [askKey, histSig]);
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
  // 文件真交付卡：标记行渲染成真文档卡（可预览/选打开方式，
  // 同底部交付条）；原始 deliver 块（流式未落盘）不裸露正文。
  const deliver = askEnabled
    ? extractDeliverMarkers(clean)
    : { clean, files: [], pending: false };
  const { head, folds } = splitMessageBlocks(deliver.clean);
  const { text: headText, images } = extractImageAttachments(head);
  return (
    <div className="body">
      {/* 最终产物置顶（0.7.7 B 路）：交付卡在正文之前，
          长回复/过程再多也不埋产物；生成中同样置顶提示 */}
      {(deliver.files.length > 0 || deliver.pending) && (
        <div className="final-product" aria-label="最终产物">
          <div className="final-product-label">最终产物</div>
          {deliver.files.map((f) => (
            <DeliverableCard key={f.path} file={f} />
          ))}
          {deliver.pending && (
            <p className="pv-live">正在生成交付文件…</p>
          )}
        </div>
      )}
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
  // 身份含 sessionId+同内容序号：同题不同卡/不同对话不串
  return `${identity}:${askContentHash(asks)}:${asks.length}`;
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
      q: a.q, options: a.options, picked: picked[i] ?? [],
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
interface DecodedAskAnswer {
  identity?: string;
  answers: { q: string; options?: string[]; picked: string[]; custom: string }[];
}
function decodeAskAnswer(text: string): DecodedAskAnswer | null {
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
    const out: DecodedAskAnswer['answers'] = [];
    for (const x of d.answers) {
      const a = x as { q?: unknown; options?: unknown; picked?: unknown; custom?: unknown };
      if (typeof a?.q !== 'string' || !Array.isArray(a.picked)) return null;
      out.push({
        q: a.q,
        options: Array.isArray(a.options)
          ? a.options.filter((o): o is string => typeof o === 'string')
          : undefined,
        picked: a.picked.filter(
          (o): o is string => typeof o === 'string'),
        custom: typeof a.custom === 'string' ? a.custom : '',
      });
    }
    return { identity: typeof d.identity === 'string'
      ? d.identity : undefined, answers: out };
  } catch { return null; }
}
/** 流式未闭合 ask 隐藏：最后一个开围栏（```ask / ```ask json）
 * 没有独占一行的闭合 ``` 时，从它起整段先不显示（半截 JSON
 * 裸露），闭合后整卡出现。选项同行含 ``` 不算闭合。 */
function stripUnclosedAsk(text: string): string {
  const lines = text.split('\n');
  let openAt = -1;
  // 与 parseAsk 同口径（0.4.19）：外层围栏内/缩进 ≥4 的
  // ```ask 示例不算开块，不把示例后面的正文整段隐藏。
  let fenceCh = '';
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    if (openAt >= 0) {
      if (lines[i].trimEnd().endsWith('```')) {
        // 独占一行或 }``` 内联收尾都算闭合（选项字符串行尾
        // 是引号/逗号，不会以围栏结尾）
        openAt = -1;
      }
      continue;
    }
    if (fenceCh) {
      const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[i]);
      if (close && close[1][0] === fenceCh
        && close[1].length >= fenceLen) fenceCh = '';
      continue;
    }
    if (/^ {0,3}```ask(?=$|\s|\{)(?:\s+json)?\s*(.*)$/.test(lines[i])) {
      const head = lines[i].replace(/^ {0,3}```ask(?:\s+json)?\s*/, '').trim();
      openAt = head.endsWith('```') && head.length > 3 ? -1 : i;
      continue;
    }
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (f && !(f[1][0] === '`' && f[2].includes('`'))) {
      fenceCh = f[1][0]; fenceLen = f[1].length;
    }
  }
  return openAt < 0 ? text : lines.slice(0, openAt).join('\n').trimEnd();
}

type AskHistoryAnswer = {
  picked: Record<number, string[]>;
  custom: Record<number, string>;
};
interface AskCardInfo {
  identity: string;
  asks: AskQ[];
  historyAnswer: AskHistoryAnswer | null;
}
const askContentHash = (asks: AskQ[]): string => {
  const raw = asks.map((a) => `${a.q}\u0000${a.options.join('\u0001')}`).join('\u0002');
  let h = 5381;
  for (let i = 0; i < raw.length; i++) h = ((h << 5) + h + raw.charCodeAt(i)) >>> 0;
  return h.toString(36);
};
function structuredToAnswer(
  asks: AskQ[], answers: DecodedAskAnswer['answers'],
): AskHistoryAnswer {
  const picked: Record<number, string[]> = {};
  const custom: Record<number, string> = {};
  answers.forEach((a, i) => {
    picked[i] = a.picked.filter((x) => asks[i].options.includes(x));
    const extra = a.picked.filter((x) => !asks[i].options.includes(x));
    const allCustom = [...extra, a.custom].filter(Boolean);
    if (allCustom.length) custom[i] = allCustom.join('、');
  });
  return { picked, custom };
}
/** 全部 ask 卡的身份与已答回填（0.4.17）。
 * 身份 = sessionId + 内容哈希 + 同内容 ask 在本对话的出现
 * 序号：旧版含消息下标+落库时间 created，流式临时消息与
 * 落库后 created 不一致，重启后答案身份对不上、已答卡变
 * 「已过期」。序号只数同内容卡，前面增删无关消息不漂移。
 * 认领：答案按消息序逐条分配给未认领卡——身份全等优先；
 * 旧身份（对不上任何卡）按题面+选项全等认领最近一张未
 * 认领卡（旧答案无 options 时以 picked⊆选项为准）；旧
 * 展示行格式同样最近未认领认领。同题两卡各归各份，不串答。 */
function resolveAskCards(
  messages: Message[], sessionId: string | null,
): Map<number, AskCardInfo> {
  const cards = new Map<number, AskCardInfo>();
  const ordinal = new Map<string, number>();
  messages.forEach((m, i) => {
    if (m.role !== 'assistant' || !m.text.includes('```ask')) return;
    const asks = parseAsk(m.text).asks;
    if (!asks.length) return;
    const hash = askContentHash(asks);
    const n = ordinal.get(hash) ?? 0;
    ordinal.set(hash, n + 1);
    cards.set(i, {
      identity: `${sessionId ?? ''}:ask:${hash}:${n}`,
      asks, historyAnswer: null,
    });
  });
  if (!cards.size) return cards;
  const claimed = new Set<number>();
  const sameQuestions = (
    asks: AskQ[], answers: DecodedAskAnswer['answers'],
  ) => answers.length === asks.length && asks.length > 0
    && answers.every((a, i) => a.q === asks[i].q
      && (a.options
        ? a.options.length === asks[i].options.length
          && a.options.every((o, j) => o === asks[i].options[j])
        : a.picked.every((x) => asks[i].options.includes(x))));
  messages.forEach((m, j) => {
    if (m.role !== 'user') return;
    const before = [...cards.entries()]
      .filter(([i]) => i < j && !claimed.has(i))
      .sort((a, b) => b[0] - a[0]); // 最近的在前
    if (!before.length) return;
    const decoded = decodeAskAnswer(m.text);
    if (decoded) {
      let hit = before.find(([, c]) => decoded.identity
        && c.identity === decoded.identity
        && sameQuestions(c.asks, decoded.answers));
      if (!hit && !(decoded.identity && [...cards.values()]
        .some((c) => c.identity === decoded.identity))) {
        // 旧身份认领：身份对不上任何卡时才按内容认最近未认领
        hit = before.find(([, c]) => sameQuestions(c.asks, decoded.answers));
      }
      if (hit) {
        claimed.add(hit[0]);
        hit[1].historyAnswer = structuredToAnswer(hit[1].asks, decoded.answers);
      }
      return;
    }
    // 旧格式兜底：展示行全题命中才认领最近未认领卡
    const lines = m.text.split('\n');
    for (const [i, card] of before) {
      const used = new Set<number>();
      const picked: Record<number, string[]> = {};
      const custom: Record<number, string> = {};
      let hitCount = 0;
      card.asks.forEach((a, ai) => {
        const li = lines.findIndex((l, lj) => !used.has(lj)
          && l.startsWith(`${a.q} —— 我选：`));
        if (li < 0) return;
        used.add(li);
        hitCount += 1;
        const parts = lines[li].slice(a.q.length + 7).split('、')
          .map((x) => x.trim()).filter(Boolean);
        picked[ai] = parts.filter((x) => a.options.includes(x));
        const extra = parts.filter((x) => !a.options.includes(x));
        if (extra.length) custom[ai] = extra.join('、');
      });
      if (hitCount === card.asks.length && card.asks.length > 0) {
        claimed.add(i);
        card.historyAnswer = { picked, custom };
        break;
      }
    }
  });
  return cards;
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
  /** 当前对话标题（引用来源/导出文件名） */
  sessionTitle?: string;
  /** 控制台打开时隐藏光束与选区/右击浮层，不混入控制台 */
  consoleOpen?: boolean;
  /** 已收藏消息键集（messageKey），气泡标记用 */
  favoriteKeys?: ReadonlySet<string>;
  onToggleFavorite?: (index: number) => void;
  /** 批量收藏（多选操作条） */
  onFavoriteMany?: (indices: number[]) => void;
  /** 修改 AI 回复保存（overlay + 记错节点，App 层落） */
  onEditAssistant?: (index: number, text: string) => void;
  /** 收藏夹跳转定位 */
  jumpRequest?: { index: number; nonce: number } | null;
  /** 全局生成中（任一对话）：ask 提交禁用，typing 只管本对话打字点 */
  busy?: boolean;
  /** SLC 三级占比 0..1 与文案，如 ctxLabel="0 / 1M"（真数据由 /api/memory/slc 换算） */
  ctx?: { l1: number; l2: number; l3: number; label: string };
  typing?: boolean;
  onMessageAction?: (index: number, action: 'copy' | 'retry' | 'edit' | 'export') => void;
  onAsk?: (answer: string) => Promise<boolean>;
  /** 引用进引用篮（选区工具条/气泡横拖/右击回复/多选批量） */
  onQuote?: (item: QuoteItem) => void;
  onQuoteMany?: (items: QuoteItem[]) => void;
  /** 选区「解释」：引用（真实 role）+预填追问 */
  onExplain?: (item: QuoteItem) => void;
  /** 选区「存记忆」：真建记忆节点 */
  onSaveMemory?: (text: string) => void;
  onNotice?: (text: string) => void;
  /** 多选创建文档：App 层真落盘进工作区并出交付卡（右栏文件同源）；
   *  未提供时回退浏览器下载 */
  onExportDocument?: (
    name: string, sections: ExportSection[], format: ExportFormat,
  ) => Promise<string>;
  /** 朗读设置（右上开关/设置→通用同源） */
  tts?: { enabled: boolean; voice: string; rate: number; pitch: number };
}

/** 无 trace 时的等待指示：带已等秒数，久等明说下一步，不让人对着三点猜卡死 */
function TypingDots() {
  const [secs, setSecs] = useState(0);
  useEffect(() => {
    const t0 = Date.now();
    const t = window.setInterval(
      () => setSecs(Math.floor((Date.now() - t0) / 1000)), 500);
    return () => window.clearInterval(t);
  }, []);
  return (
    <div className="typing" role="status" aria-live="polite">
      <i /><i /><i />
      <span className="typing-secs">
        {secs > 0 ? `已等 ${secs} 秒` : '正在连接模型…'}
        {secs >= 30 ? ' · 还没首字，可点停止后重试或换模型' : ''}
      </span>
    </div>
  );
}

/** 思索/工具流程面板（0.4.95，0.7.7 B 路 DSH 折叠，
 *  三槽位呈现）：关键过程区固定 思考→工具→正文 顺序
 *  （正文 MessageBody 紧随本面板之后渲染）。思考槽在
 *  工具或正文出现时自动折叠，用户手动展开过不自动折；
 *  工具槽一行摘要默认闭合，与标题行共用同一 DSH 折叠
 *  开关，点开回看工具/播报明细/各路速率。播报关键点
 *  （NarrationPanel）与逐步验证行仍外显不藏折叠。最终
 *  产物卡在 MessageBody 置顶，不埋在过程与正文下面。 */
function TracePanel({ trace, live, hasBody }: {
  trace: NonNullable<Message['trace']>; live: boolean;
  /** 正文槽是否已有内容（思考槽自动折叠触发条件之一） */
  hasBody: boolean;
}) {
  const [, setTick] = useState(0);
  // 工具槽/DSH 小过程折叠：默认闭合（原口径不变）
  const [open, setOpen] = useState(false);
  const split = splitKeyProcess(trace.events);
  const { thinkingEvents, hiddenThinking, detailEvents,
    hiddenDetail, toolCount, hasTool, detailCount } = split;
  // 思考槽：仅「还在思考、工具与正文都没出现」时默认
  // 展开看流式思考；历史轮/已进工具或正文默认折叠。
  const [thinkOpen, setThinkOpen] = useState(
    () => live && !hasTool && !hasBody);
  // 用户手动展开过思考槽后，自动折叠不再抢方向盘
  const thinkManualRef = useRef(false);
  useEffect(() => {
    if (shouldAutoFoldThinking({
      hasTool, hasBody, manualExpanded: thinkManualRef.current,
    })) setThinkOpen(false);
  }, [hasTool, hasBody]);
  const toggleThink = () => {
    const next = !thinkOpen;
    thinkManualRef.current = next;
    setThinkOpen(next);
  };
  // 思考槽展开且贴在底部附近时跟随流式思考滚动；
  // 用户上翻回看时不强拉（与正文流跟随口径一致）
  const thinkBoxRef = useRef<HTMLDivElement>(null);
  const lastThinkLen = thinkingEvents.length
    ? thinkingEvents[thinkingEvents.length - 1].text.length : 0;
  useEffect(() => {
    const box = thinkBoxRef.current;
    if (!box || !live || !thinkOpen) return;
    if (box.scrollHeight - box.scrollTop - box.clientHeight < 60) {
      box.scrollTop = box.scrollHeight;
    }
  }, [live, thinkOpen, thinkingEvents.length, lastThinkLen]);
  useEffect(() => {
    if (!live) return;
    const t = window.setInterval(() => setTick((x) => x + 1), 500);
    return () => window.clearInterval(t);
  }, [live]);
  const secs = Math.max(0, Math.round(
    ((trace.endedAt ?? Date.now()) - trace.startedAt) / 1000));
  // 逐步验证行：哪步执行中/实测结果/对证通过/卡在哪步
  const { rows: stepRows, hidden: hiddenSteps } =
    deriveStepRows(trace.events, live);
  const toolSummary = toolSummaryText(trace.events);
  const lastThink = thinkingEvents.length
    ? thinkingEvents[thinkingEvents.length - 1].text
      .replace(/\s+/g, ' ').trim() : '';
  const evRow = (e: typeof trace.events[number], i: number) => (
    <div key={i} className={`trace-ev k-${e.kind}`}>
      <span className="trace-t">
        {Math.max(0, Math.round((e.at - trace.startedAt) / 1000))}s
      </span>
      <span>{e.text}{(e.count ?? 1) > 1
        ? `（同文合并 ×${e.count}）` : ''}</span>
    </div>
  );
  return (
    <div className={`trace-panel${live ? ' live' : ''}`}>
      <button type="button" className="trace-head"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title={open ? '收起小过程' : '展开工具/播报明细（小过程）'}>
        <span className="trace-dot" aria-hidden="true" />
        {live ? `正在深度思索 ${secs} 秒` : `思索 ${secs} 秒`}
        {toolCount ? ` · 工具 ${toolCount} 次` : ''}
        {detailCount > 0
          ? ` · ${open ? '▾ 收起小过程' : `▸ 小过程 ${detailCount} 条`}`
          : ''}
      </button>
      <NarrationPanel events={trace.events} live={live}
        startedAt={trace.startedAt} detailOpen={open} />
      {/* 槽位一 · 思考：工具/正文出现自动折（手动展开过除外） */}
      {thinkingEvents.length > 0 && (
        <div className="trace-slot" aria-label="思考">
          <button type="button" className="trace-head trace-slot-head"
            onClick={toggleThink} aria-expanded={thinkOpen}
            title={thinkOpen ? '收起思考' : '展开思考'}>
            <span className="trace-slot-label">
              {thinkOpen ? '▾' : '▸'} 思考
            </span>
            <span className="trace-slot-summary">
              {thinkOpen
                ? `${thinkingEvents.length + hiddenThinking} 条`
                : lastThink}
            </span>
          </button>
          {thinkOpen && (
            <div className="trace-events" ref={thinkBoxRef}>
              {hiddenThinking > 0 && (
                <div className="trace-ev trace-fold-hint">
                  <span className="trace-t" aria-hidden="true" />
                  <span>…更早 {hiddenThinking} 条思考未渲染（防卡顿）</span>
                </div>
              )}
              {thinkingEvents.map(evRow)}
            </div>
          )}
        </div>
      )}
      {/* 槽位二 · 工具：一行摘要默认闭合，展开即 DSH 小过程 */}
      {detailEvents.length > 0 && (
        <div className="trace-slot" aria-label="工具">
          <button type="button" className="trace-head trace-slot-head"
            onClick={() => setOpen((o) => !o)} aria-expanded={open}
            title={open ? '收起工具明细' : '展开工具明细'}>
            <span className="trace-slot-label">
              {open ? '▾' : '▸'} {toolCount > 0
                ? `工具 ${toolCount} 次` : '小过程'}
            </span>
            <span className="trace-slot-summary">{toolSummary}</span>
          </button>
        </div>
      )}
      {/* 0.7.3 关键步骤常显 + 0.7.7 逐步验证：逐行显
          执行中/实测结果/对证通过/卡在这步，不藏折叠里；
          更早步骤在折叠事件流回看 */}
      {stepRows.length > 0 && (
        <div className="trace-key-steps" aria-label="逐步执行验证">
          {hiddenSteps > 0 && (
            <div className="trace-ev trace-fold-hint">
              <span className="trace-t" aria-hidden="true" />
              <span>…更早 {hiddenSteps} 步在小过程里</span>
            </div>
          )}
          {stepRows.map((r, i) => (
            <div key={i} className={`trace-ev key-step ph-${r.phase}`}>
              <span className="trace-t">
                {Math.max(0, Math.round((r.at - trace.startedAt) / 1000))}s
              </span>
              <span className={`step-phase ph-${r.phase}`}>{r.label}</span>
              <span>{r.step}
                {r.result ? ` · 实测：${r.result}` : ''}</span>
            </div>
          ))}
        </div>
      )}
      {open && <LaneRateTable live={live} />}
      {open && detailEvents.length > 0 && (
        <div className="trace-events">
          {hiddenDetail > 0 && (
            <div className="trace-ev trace-fold-hint">
              <span className="trace-t" aria-hidden="true" />
              <span>…更早 {hiddenDetail} 条小过程未渲染（防卡顿），
                关键步骤与对证结果在外层逐步行</span>
            </div>
          )}
          {detailEvents.map(evRow)}
        </div>
      )}
    </div>
  );
}
export default function ChatView({ messages, sessionId = null, sessionTitle = '当前对话', consoleOpen = false, favoriteKeys, onToggleFavorite, onFavoriteMany, onEditAssistant, jumpRequest, busy, ctx, typing = false, onMessageAction, onAsk, onQuote, onQuoteMany, onExplain, onSaveMemory, onNotice, onExportDocument, tts }: ChatViewProps) {
  const pct = (v: number) => `${Math.max(0, Math.min(1, v)) * 100}%`;
  const tokRate = useTokRate();
  // SLC 光束 Portal 到 body 固定层（0.4.24）：光束向左拖尾伸出
  // SLC 卡片是设计本意，但在中栏层叠里会被左栏 deco 盖住/切掉
  // （Avery 两次截图「还是被切了」）。挂 body 后物理上不在任何
  // 栏的裁剪/层叠内，rAF 跟随轨道真实坐标（折叠/拖栏/缩放都跟）。
  const trackRef = useRef<HTMLDivElement>(null);
  const beamRef = useRef<HTMLDivElement>(null);
  const ctxTotal = Math.max(0, Math.min(1,
    (ctx?.l1 ?? 0) + (ctx?.l2 ?? 0) + (ctx?.l3 ?? 0)));
  const ctxTotalRef = useRef(ctxTotal);
  ctxTotalRef.current = ctxTotal;
  const consoleOpenRef = useRef(consoleOpen);
  consoleOpenRef.current = consoleOpen;
  useEffect(() => {
    let raf = 0;
    let last = '';
    const place = () => {
      raf = requestAnimationFrame(place);
      const track = trackRef.current;
      const beam = beamRef.current;
      if (!track || !beam) return;
      // 控制台打开时光束不显示（z60 高于控制台 z55，曾混入）
      if (consoleOpenRef.current) {
        if (last !== 'hide') { beam.style.opacity = '0'; last = 'hide'; }
        return;
      }
      const r = track.getBoundingClientRect();
      if (r.width < 10 || r.bottom < 0 || r.top > innerHeight) {
        if (last !== 'hide') { beam.style.opacity = '0'; last = 'hide'; }
        return;
      }
      const headX = r.left + Math.max(16, Math.min(r.width - 16,
        ctxTotalRef.current * r.width));
      const key = `${Math.round(headX)}|${Math.round(r.top + r.height / 2)}|${ctxTotalRef.current.toFixed(3)}`;
      if (key === last) return;
      last = key;
      beam.style.opacity = String(0.65 + 0.35 * ctxTotalRef.current);
      beam.style.setProperty('--p', ctxTotalRef.current.toFixed(3));
      beam.style.left = `${Math.round(headX)}px`;
      beam.style.top = `${Math.round(r.top + r.height / 2)}px`;
    };
    raf = requestAnimationFrame(place);
    return () => cancelAnimationFrame(raf);
  }, []);
  const [showCount, setShowCount] = useState(120);
  const streamRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  // 「显示更早」锚定（第6轮滚动跳位）：上方 prepend 120 条后
  // scrollTop 不变=正在看的内容被顶下去一屏。记展开前
  // scrollHeight，渲染后按高度差补 scrollTop，视口不动。
  const prependAnchorRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = streamRef.current;
    if (!el || prependAnchorRef.current === null) return;
    el.scrollTop += el.scrollHeight - prependAnchorRef.current;
    prependAnchorRef.current = null;
  }, [showCount]);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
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
  const [railMoving, setRailMoving] = useState(false);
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

  // ask 卡身份/已答认领全对话统一算（同内容序号+最近未认领）
  const askCards = useMemo(
    () => resolveAskCards(messages, sessionId), [messages, sessionId]);
  // 已修正标记键集（messages 变化即重算，编辑保存后立即生效）
  const overlayKeys = useMemo(
    () => new Set(loadOverlays()
      .filter((o) => o.sessionId === sessionId).map((o) => o.key)),
    [messages, sessionId]);

  // 选区工具条：选中对话文字自动弹出引用/复制/朗读/解释/存记忆；
  // Esc/点外/滚动收起。气泡横拖引用：横向拖过阈值才触发。
  // 右击菜单/微信式多选/长按进多选/修改 AI 回复同在此段。
  const [selBar, setSelBar] = useState<{
    text: string; role: 'user' | 'assistant'; idx: number;
    x: number; y: number;
  } | null>(null);
  const [msgMenu, setMsgMenu] = useState<{
    idx: number; x: number; y: number;
  } | null>(null);
  const [multiMode, setMultiMode] = useState(false);
  const [multiSel, setMultiSel] = useState<ReadonlySet<number>>(new Set());
  const [editDlg, setEditDlg] = useState<{ idx: number; text: string } | null>(null);
  const [speakingIdx, setSpeakingIdx] = useState(-1);
  const dragRef = useRef<{
    idx: number; x0: number; y0: number; active: boolean;
  } | null>(null);
  const [dragX, setDragX] = useState<{ idx: number; dx: number } | null>(null);
  const longPressRef = useRef<number | undefined>(undefined);
  const jumpNonceRef = useRef(0);
  const multiDragRef = useRef<{ value: boolean } | null>(null);
  useEffect(() => () => {
    stopSpeaking();
    window.clearTimeout(longPressRef.current);
  }, [sessionId]);
  // 切会话/开控制台：浮层与多选不残留到别处
  useEffect(() => {
    setSelBar(null); setMsgMenu(null); setEditDlg(null);
    setMultiMode(false); setMultiSel(new Set());
    // 切会话重置渲染窗口并贴底（第6轮）：旧版 showCount/stick
    // 跨会话残留——上一会话展开过 240 条、或上翻阅读中切过来，
    // 新会话打开在半截历史处。收藏跳转（jumpRequest 新 nonce）
    // 时让下方跳转 effect 定位，这里不抢滚动。
    setShowCount(120);
    if (!jumpRequest || jumpRequest.nonce === jumpNonceRef.current) {
      stickRef.current = true;
      requestAnimationFrame(() => {
        const el = streamRef.current;
        if (el && stickRef.current) el.scrollTop = el.scrollHeight;
      });
    }
  }, [sessionId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (consoleOpen) { setSelBar(null); setMsgMenu(null); }
  }, [consoleOpen]);
  // 收藏夹跳转
  useEffect(() => {
    if (!jumpRequest || jumpRequest.nonce === jumpNonceRef.current) return;
    jumpNonceRef.current = jumpRequest.nonce;
    jumpToTurn(jumpRequest.index);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpRequest]);
  const quoteOf = (idx: number, text?: string): QuoteItem | null => {
    const m = messages[idx];
    const t = (text ?? m?.text ?? '').trim();
    if (!m || !t) return null;
    return makeQuote({
      text: t, role: m.role, messageId: idx,
      sessionId, sourceTitle: sessionTitle,
    });
  };
  const speakMsg = (idx: number, text: string) => {
    if (speakingIdx === idx) { stopSpeaking(); setSpeakingIdx(-1); return; }
    if (tts && !tts.enabled) {
      onNotice?.('朗读已关闭：点右上方朗读开关打开后再听');
      return;
    }
    setSpeakingIdx(idx);
    void speakText(text, {
      voiceURI: tts?.voice, rate: tts?.rate, pitch: tts?.pitch,
      onDone: () => setSpeakingIdx((v) => (v === idx ? -1 : v)),
      onError: (m) => onNotice?.(m),
    });
  };
  const onStreamMouseUp = () => {
    if (multiMode) { multiDragRef.current = null; return; }
    requestAnimationFrame(() => {
      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? '';
      if (!sel || sel.isCollapsed || text.length < 2) { setSelBar(null); return; }
      const anchor = sel.anchorNode?.parentElement?.closest<HTMLElement>('.msg');
      if (!anchor || !streamRef.current?.contains(anchor)) { setSelBar(null); return; }
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      const idx = Number(anchor.dataset.msgIndex ?? -1);
      const role = messages[idx]?.role
        ?? (anchor.classList.contains('user') ? 'user' : 'assistant');
      setSelBar({
        text: text.slice(0, 4000), role, idx,
        x: Math.max(8, Math.min(rect.left + rect.width / 2 - 150, innerWidth - 308)),
        y: Math.max(8, rect.top - 52),
      });
    });
  };
  const closeSelBar = () => setSelBar(null);
  // 选区条/右击菜单 Esc + 点外关闭（捕获阶段，先于 App 全局 Esc）
  useEffect(() => {
    if (!selBar && !msgMenu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault(); e.stopImmediatePropagation();
      setSelBar(null); setMsgMenu(null);
    };
    const onDown = (e: PointerEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest('.sel-bar,.msg-menu')) return;
      setSelBar(null); setMsgMenu(null);
    };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
    };
  }, [selBar, msgMenu]);
  // 多选 Esc 退出（编辑框打开时先关编辑框）
  useEffect(() => {
    if (!multiMode && !editDlg) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault(); e.stopImmediatePropagation();
      if (editDlg) setEditDlg(null);
      else { setMultiMode(false); setMultiSel(new Set()); }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [multiMode, editDlg]);
  const enterMulti = (idx: number) => {
    setMultiMode(true);
    setMultiSel(new Set([idx]));
    setMsgMenu(null); setSelBar(null);
    window.getSelection()?.removeAllRanges();
    onNotice?.('已进入多选：点选或按住拖过气泡批量选，底部操作条打包/导出/引用/收藏');
  };
  const exitMulti = () => { setMultiMode(false); setMultiSel(new Set()); };
  // Avery 0.4.66 bug：取消全部选中后悬浮操作条还留着。选中数
  // 归零（取消全选/逐个取消/拖选取消）即退出多选，操作条随
  // multiMode 一起消失，状态单一真源不残留。
  useEffect(() => {
    if (multiMode && multiSel.size === 0) setMultiMode(false);
  }, [multiMode, multiSel]);
  const toggleMulti = (idx: number, value?: boolean) => {
    setMultiSel((prev) => {
      const next = new Set(prev);
      const on = value ?? !next.has(idx);
      if (on) next.add(idx); else next.delete(idx);
      return next;
    });
  };
  const exportSelected = async (format: ExportFormat, pack = false) => {
    const idxs = [...multiSel].sort((a, b) => a - b);
    if (!idxs.length) { onNotice?.('先选至少一条消息再导出'); return; }
    const name = pack
      ? `${sessionTitle}-会话打包` : `${sessionTitle}-所选${idxs.length}条`;
    const sections = [{
      title: sessionTitle, depth: 0,
      messages: idxs.map((i) => messages[i]).filter(Boolean),
    }];
    try {
      // Avery 0.4.66：创建的文档存进右侧 deco「文件」——App 层
      // 真落盘工作区+交付标记，右栏文件/底部交付条同源可见可预览
      const file = onExportDocument
        ? await onExportDocument(name, sections, format)
        : downloadExport(name, sections, format);
      onNotice?.(`已创建文档 ${file}（${idxs.length} 条，右侧「文件」里可预览）`);
      exitMulti();
    } catch (e) {
      onNotice?.(`创建文档失败：${errText(e)}`);
    }
  };
  const bubblePointer = (idx: number) => ({
    onContextMenu: (e: React.MouseEvent) => {
      const el = e.target as HTMLElement;
      if (el.closest('input,textarea,[contenteditable="true"]')) return;
      if (!messages[idx]?.text.trim()) return;
      e.preventDefault(); e.stopPropagation();
      setSelBar(null);
      setMsgMenu({
        idx,
        x: Math.max(8, Math.min(e.clientX, innerWidth - 238)),
        y: Math.max(8, Math.min(e.clientY, innerHeight - 348)),
      });
    },
    onPointerDown: (e: React.PointerEvent) => {
      if (e.button !== 0) return;
      // Avery 0.4.64：按住 Ctrl（Mac 为 Cmd）拖动 = 原生选字
      // 复制，不触发横拖引用/长按多选，两者不再打架
      if (e.ctrlKey || e.metaKey) {
        dragRef.current = null; setDragX(null);
        window.clearTimeout(longPressRef.current);
        return;
      }
      const el = e.target as HTMLElement;
      if (el.closest('button,input,textarea,a,details,summary,.ask-card,.deliver-card')) return;
      if (multiMode) {
        const value = !multiSel.has(idx);
        multiDragRef.current = { value };
        toggleMulti(idx, value);
        return;
      }
      dragRef.current = { idx, x0: e.clientX, y0: e.clientY, active: false };
      // 长按 550ms 进多选（移动/松手取消，不抢横拖引用与选字）
      window.clearTimeout(longPressRef.current);
      longPressRef.current = window.setTimeout(() => {
        if (dragRef.current?.idx === idx && !dragRef.current.active) {
          dragRef.current = null; setDragX(null);
          enterMulti(idx);
        }
      }, 550);
    },
    onPointerEnter: (e: React.PointerEvent) => {
      // 多选拖选：按住拖过气泡批量同值选中/取消
      if (multiMode && multiDragRef.current && e.buttons & 1) {
        toggleMulti(idx, multiDragRef.current.value);
      }
    },
    onPointerMove: (e: React.PointerEvent) => {
      // 拖动中途按下 Ctrl 立刻让位给选字，取消引用拖
      if (e.ctrlKey || e.metaKey) {
        if (dragRef.current) { dragRef.current = null; setDragX(null); }
        window.clearTimeout(longPressRef.current);
        return;
      }
      const d = dragRef.current;
      if (!d || d.idx !== idx) return;
      const dx = e.clientX - d.x0;
      const dy = e.clientY - d.y0;
      if (Math.hypot(dx, dy) > 10) window.clearTimeout(longPressRef.current);
      if (!d.active) {
        if (Math.abs(dx) < 14 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
        if (window.getSelection()?.toString().trim()) { dragRef.current = null; return; }
        d.active = true;
      }
      e.preventDefault();
      setDragX({ idx, dx: Math.max(-72, Math.min(72, dx * 0.55)) });
    },
    onPointerUp: (e: React.PointerEvent) => {
      window.clearTimeout(longPressRef.current);
      multiDragRef.current = null;
      const d = dragRef.current;
      dragRef.current = null;
      setDragX(null);
      if (!d || d.idx !== idx || !d.active) return;
      const dx = e.clientX - d.x0;
      if (Math.abs(dx) >= 56) {
        const q = quoteOf(idx);
        if (q) {
          onQuote?.(q);
          window.getSelection()?.removeAllRanges();
        }
      }
    },
    onPointerCancel: () => {
      window.clearTimeout(longPressRef.current);
      multiDragRef.current = null;
      dragRef.current = null; setDragX(null);
    },
  });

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
          <span className="ctx-rate" title="所有对话/多智能体各路聚合生成速率（估算）">
            {tokRate > 0 ? `≈ ${tokRate} tok/s · ` : ''}{ctx?.label ?? '0 / 1M'}
          </span>
        </div>
        <div className="track" ref={trackRef}>
          <div className="track-clip">
            <i className="l1" style={{ width: pct(ctx?.l1 ?? 0) }} />
            <i className="l2" style={{ width: pct(ctx?.l2 ?? 0) }} />
            <i className="l3" style={{ width: pct(ctx?.l3 ?? 0) }} />
          </div>
        </div>
        {/* 进度头光束：暖橙手电筒锥向左拖尾（140px，暗色原橙/
            浅色陶土珊瑚，glass.css 末段），Portal 到 body 固定层，
            伸出卡片压过左栏完整露出，永不被切；占用为 0 也常显 */}
        {createPortal(
          <div className="ctx-beam" ref={beamRef} aria-hidden="true">
            <i className="ctx-beam-core" />
          </div>,
          document.body,
        )}
        <div className="legend">
          <span><i style={{ background: '#cf5836' }} />一级 · 近期原文</span>
          <span><i style={{ background: '#f0a07e' }} />二级 · 摘要</span>
          <span><i style={{ background: 'rgba(226,106,69,.38)' }} />三级 · 全量索引</span>
          {ctx?.label.startsWith('0 /') && <span>暂无记忆占用</span>}
        </div>
      </div>
      <div className="stream-wrap">
      <div
        id="stream" ref={streamRef}
        onMouseUp={onStreamMouseUp}
        onScroll={(e) => {
          closeSelBar();
          const el = e.currentTarget;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
          setAwayFromBottom(!stickRef.current);
          syncActiveTurn();
          el.classList.add('is-scrolling');
          setRailMoving(true);
          window.clearTimeout(scrollHideRef.current);
          scrollHideRef.current = window.setTimeout(
            () => { el.classList.remove('is-scrolling'); setRailMoving(false); }, 900);
        }}
      >
        <div className="thread" id="thread">
          {messages.length === 0 && !typing && (
            <div className="hero">
              <h1>Mem<span className="gray">Cha<span className="idot">ı</span>n</span></h1>
              <p>忆链 · 换模型，不换记忆</p>
              <p className="hero-hint">在下方输入题目，或把附件/图片拖进来；Ctrl+N 新对话 · Ctrl+K 搜索</p>
            </div>
          )}
          {messages.length > showCount && (
            <div className="more-hint">
              仅显示最近 {showCount} 条，全部 {messages.length} 条已保存在本机与记忆链中
              <button
                type="button" className="chip-btn"
                style={{ marginLeft: 8 }}
                onClick={() => {
                  prependAnchorRef.current =
                    streamRef.current?.scrollHeight ?? null;
                  setShowCount((n) => n + 120);
                }}
              >显示更早 120 条</button>
            </div>
          )}
          {messages.slice(-showCount).map((m, j) => {
            const i = messages.length - Math.min(messages.length, showCount) + j;
            return (
            <div key={i} data-msg-index={i}
              className={`msg${m.role === 'user' ? ' user' : ''}${dragX?.idx === i ? ' drag-quote' : ''}${multiMode ? ' multi-mode' : ''}${multiSel.has(i) ? ' multi-on' : ''}${favoriteKeys?.has(messageKey(sessionId, i, m)) ? ' fav' : ''}`}
              style={dragX?.idx === i
                ? { transform: `translateX(${dragX.dx}px)` } : undefined}
              title={multiMode ? '点选/拖选这条' : '横向拖动引用 · 按住 Ctrl 拖动选字复制 · 右击菜单 · 长按多选'}
              {...bubblePointer(i)}>
              {multiMode && (
                <span className={`msg-check${multiSel.has(i) ? ' on' : ''}`}
                  aria-hidden="true">{multiSel.has(i) ? '✓' : ''}</span>
              )}
              {(favoriteKeys?.has(messageKey(sessionId, i, m))
                || (m.role === 'assistant' && overlayKeys.has(messageKey(sessionId, i, m)))) && (
                <div className="msg-marks">
                  {favoriteKeys?.has(messageKey(sessionId, i, m))
                    && <span className="msg-fav-mark" title="已收藏，右栏收藏夹可浏览">★ 已收藏</span>}
                  {m.role === 'assistant' && overlayKeys.has(messageKey(sessionId, i, m))
                    && <span className="msg-edit-mark" title="这条回复已被你修正，后续上下文以修正版为准">已修正</span>}
                </div>
              )}
              {/* 三槽位固定顺序：思考→工具（TracePanel 内）
                  →正文（下方 MessageBody）；正文一出现思考槽
                  自动折叠（手动展开过除外） */}
              {m.role === 'assistant' && m.trace && (
                <TracePanel trace={m.trace} hasBody={!!m.text?.trim()}
                  live={!!typing && i === messages.length - 1 && !m.trace.endedAt} />
              )}
              {m.text
                ? (() => {
                    // 已答判定：后续用户消息有答案行 = 已答（回填
                    // 选择）；被越过且没答才是过期。旧版一律按
                    // 「不是最后一条」判过期，答过的也显示已过期。
                    const card = askCards.get(i);
                    const asks = card?.asks ?? [];
                    const identity = card?.identity ?? '';
                    const historyAnswer = card?.historyAnswer ?? null;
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
                : m.trace ? null : <TypingDots />}
              {m.role === 'assistant' && m.usage && (
                <div className="msg-usage" title={m.usage.estimated
                  ? '模型没返回 usage，本地估算（中文约1.6字/token）'
                  : '模型返回的 usage 真值'}>
                  {m.usage.total.toLocaleString()} tokens
                  {m.usage.estimated ? ' · 估算' : ''}
                  {`（入 ${m.usage.prompt.toLocaleString()} / 出 ${m.usage.reply.toLocaleString()}）`}
                </div>
              )}
              {onMessageAction && m.text && !multiMode && (
                <div className="msg-actions">
                  <button onClick={() => { const q = quoteOf(i); if (q) onQuote?.(q); }}>引用</button>
                  <button onClick={() => onToggleFavorite?.(i)}>
                    {favoriteKeys?.has(messageKey(sessionId, i, m)) ? '取消收藏' : '收藏'}
                  </button>
                  <button onClick={() => enterMulti(i)}>多选</button>
                  {m.role === 'assistant' && (
                    <button onClick={() => speakMsg(i, m.text)}>
                      {speakingIdx === i ? '停止朗读' : '朗读'}
                    </button>
                  )}
                  <button onClick={() => onMessageAction(i, 'copy')}>复制</button>
                  {(() => {
                    // 比赛交 flag：整条复制要自己挑，识别到
                    // xxx{...} 形态给一键只复制 flag 本身
                    const flag = m.text.match(
                      /[A-Za-z][A-Za-z0-9_]{1,30}\{[^}\s]{1,200}\}/)?.[0];
                    return flag ? (
                      <button onClick={() => void copyText(flag).then((ok) =>
                        onNotice?.(ok ? `已复制 flag：${flag}`
                          : '复制失败，手动选中文字复制吧'))}>复制 flag</button>
                    ) : null;
                  })()}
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
          {typing && messages[messages.length - 1]?.role !== 'assistant' && (
            <div className="msg">
              <TypingDots />
            </div>
          )}
        </div>
      </div>
      {awayFromBottom && (
        <button type="button" className="back-to-bottom"
          title="回到最新消息（你上翻看历史时新回复不会把你拽走）"
          onClick={() => {
            const el = streamRef.current;
            if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
            stickRef.current = true;
            setAwayFromBottom(false);
          }}>↓ 回到最新</button>
      )}
      {turns.length > 0 && (
        <nav
          className={`turn-rail${railOpen ? ' open' : ''}${railMoving ? ' moving' : ''}`}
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
            style={turns.length > 18
              ? { height: 'min(36vh, 320px)', justifyContent: 'space-between', gap: Math.max(2, Math.min(13, (320 - turns.length * 2) / Math.max(1, turns.length - 1))) }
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
      {multiMode && (
        <div className="multi-bar" role="toolbar" aria-label="多选操作">
          <span className="multi-count">已选 {multiSel.size} 条</span>
          <button type="button" disabled={!multiSel.size}
            onClick={() => exportSelected('html', true)}>打包会话文档</button>
          <button type="button" disabled={!multiSel.size}
            onClick={() => exportSelected('docx')}>Word</button>
          <button type="button" disabled={!multiSel.size}
            onClick={() => exportSelected('md')}>MD</button>
          <button type="button" disabled={!multiSel.size}
            onClick={() => exportSelected('txt')}>TXT</button>
          <button type="button" disabled={!multiSel.size}
            onClick={() => exportSelected('html')}>HTML</button>
          <button type="button" disabled={!multiSel.size} onClick={() => {
            const items = [...multiSel].sort((a, b) => a - b)
              .map((i) => quoteOf(i)).filter((q): q is QuoteItem => !!q);
            if (items.length) onQuoteMany?.(items);
            exitMulti();
          }}>引用所选</button>
          <button type="button" disabled={!multiSel.size} onClick={() => {
            onFavoriteMany?.([...multiSel].sort((a, b) => a - b));
            exitMulti();
          }}>收藏所选</button>
          <button type="button" onClick={() => {
            const all = messages.map((m, i) => (m.text.trim() ? i : -1))
              .filter((i) => i >= 0);
            setMultiSel(new Set(
              multiSel.size === all.length ? [] : all));
          }}>{multiSel.size === messages.filter((m) => m.text.trim()).length
            ? '取消全选' : '全选'}</button>
          <button type="button" onClick={() => {
            const all = messages.map((m, i) => (m.text.trim() ? i : -1))
              .filter((i) => i >= 0);
            setMultiSel(new Set(all.filter((i) => !multiSel.has(i))));
          }}>反选</button>
          <button type="button" onClick={exitMulti}>取消多选</button>
        </div>
      )}
      </div>
      {selBar && !consoleOpen && createPortal(
        <div className="sel-bar" role="toolbar" aria-label="选中文字操作"
          style={{ left: selBar.x, top: selBar.y }}
          onMouseDown={(e) => e.preventDefault()}>
          <button type="button" onClick={() => {
            const q = quoteOf(selBar.idx, selBar.text);
            if (q) onQuote?.(q);
            closeSelBar();
            window.getSelection()?.removeAllRanges();
          }}>引用</button>
          <button type="button" onClick={() => {
            void copyText(selBar.text).then((ok) =>
              onNotice?.(ok ? '已复制选中文字' : '复制失败，再试一次'));
            closeSelBar();
          }}>复制</button>
          <button type="button" onClick={() => {
            speakMsg(-2, selBar.text); closeSelBar();
          }}>朗读</button>
          <button type="button" onClick={() => {
            const q = quoteOf(selBar.idx, selBar.text);
            if (q) onExplain?.(q);
            closeSelBar();
            window.getSelection()?.removeAllRanges();
          }}>解释</button>
          <button type="button" onClick={() => {
            onSaveMemory?.(selBar.text); closeSelBar();
            window.getSelection()?.removeAllRanges();
          }}>存记忆</button>
        </div>,
        document.body,
      )}
      {msgMenu && !consoleOpen && messages[msgMenu.idx] && createPortal(
        <div className="ctxmenu show msg-menu" role="menu" aria-label="消息操作"
          style={{ left: msgMenu.x, top: msgMenu.y }}>
          {(() => {
            const i = msgMenu.idx;
            const m = messages[i];
            const fav = favoriteKeys?.has(messageKey(sessionId, i, m));
            const close = () => setMsgMenu(null);
            return (<>
              <button type="button" onClick={() => { close(); onToggleFavorite?.(i); }}>
                {fav ? '★ 取消收藏' : '☆ 收藏'}
              </button>
              <button type="button" onClick={() => {
                close();
                const q = quoteOf(i);
                if (q) onQuote?.(q);
              }}>回复（引用整条）</button>
              <button type="button" onClick={() => {
                close();
                void copyText(m.text).then((ok) => onNotice?.(
                  ok ? '已复制这条消息' : '复制失败，手动选中文字复制吧'));
              }}>复制</button>
              {m.role === 'assistant' && (
                <button type="button" onClick={() => { close(); speakMsg(i, m.text); }}>
                  {speakingIdx === i ? '停止朗读' : '朗读'}
                </button>
              )}
              {m.role === 'assistant' && (
                <button type="button" onClick={() => {
                  close(); setEditDlg({ idx: i, text: m.text });
                }}>修改 AI 回复</button>
              )}
              <button type="button" onClick={() => {
                close();
                onSaveMemory?.(m.text.trim().slice(0, 4000));
              }}>存为记忆点</button>
              <hr />
              <button type="button" onClick={() => enterMulti(i)}>多选</button>
            </>);
          })()}
        </div>,
        document.body,
      )}
      {editDlg && createPortal(
        <div className="mc-dlg" onClick={() => setEditDlg(null)}>
          <div className="mc-card msg-edit-card" role="dialog" aria-modal="true"
            aria-label="修改 AI 回复" onClick={(e) => e.stopPropagation()}>
            <h3>修改 AI 回复</h3>
            <p className="msg-edit-note">
              保存后本机立即显示修正版，后续发送的上下文也以修正版为准，
              并沉淀一条「记错（已纠正）」记忆点；原始落库消息不删
              （core 还没有消息 patch 接口，下一块补真落库）。
            </p>
            <textarea autoFocus rows={10} value={editDlg.text}
              aria-label="修正后的回复文本"
              onChange={(e) => setEditDlg({ ...editDlg, text: e.target.value })} />
            <div className="mc-btns">
              <button type="button" className="mc-cancel"
                onClick={() => setEditDlg(null)}>取消</button>
              <button type="button" className="mc-ok"
                disabled={!editDlg.text.trim()}
                title={!editDlg.text.trim() ? '修正版不能为空' : undefined}
                onClick={() => {
                  onEditAssistant?.(editDlg.idx, editDlg.text.trim());
                  setEditDlg(null);
                }}>保存修正</button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
