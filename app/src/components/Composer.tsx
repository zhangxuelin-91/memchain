// 输入区：目标条 + 回退/附件/权限上弹/优化按钮/模型选择/语音/发送蓝圆钮。
// 对应单文件 .composer（L772）+ v37 权限往上弹 + 优化单击按钮·语音·蓝色圆钮。
import { useEffect, useRef, useState } from 'react';
import {
  PERMISSION_DESC, PERMISSION_LABELS, slotModelName,
  type EffortLevel, type ModelOption, type PermissionMode,
} from '../lib/types';
import { pickTranscribeSlot, useVoiceInput } from '../lib/voice';
import { optimizePrompt } from '../lib/api';
import { effortNote } from '../lib/effort';
import { isDegraded, loadLaneStates } from '../lib/freeModels';
import {
  ATTACH_COUNT_MAX, fmtSize, readAttachment,
} from '../lib/compose';
import { MENTION_PREFIX, type Attachment, type MentionItem } from '../lib/types';
import { IconChain, IconChevronD, IconClose, IconFile, IconWand } from './icons';
import { errText, useEscape } from '../lib/ui';
import type { QuoteItem } from '../lib/messageTools';
import GoalPlanBar from './GoalPlanBar';
import {
  CRASH_DRAFT_KEY, decodeCrashDraft, encodeCrashDraft, mergeCrashDraft,
} from '../lib/draftCrash';

export interface ComposerProps {
  sessionId?: string | null;
  /** 本对话用户消息：判断项目型需求才显示目标任务分布 */
  userTexts?: string[];
  goal?: string;
  /** 目标是自动派生的（非手动设定），目标条标注来源 */
  goalAuto?: boolean;
  /** 多智能体协同开关（模型菜单里切换，与左栏面板同状态） */
  multiOn?: boolean;
  onToggleMulti?: () => void;
  permission: PermissionMode;
  models: ModelOption[];
  modelId: string | null;
  effort: EffortLevel;
  busy?: boolean;
  /** 生成中点发送钮改为停止生成 */
  onStop?: () => void;
  /** 返回/Promise 解析 false = 未受理或落库失败，输入框保留原文与附件不清空；
   * 只有确认受理（用户消息已落库）才清输入 */
  onSend?: (text: string, attachments: Attachment[]) =>
    boolean | void | Promise<boolean | void>;
  /** 回退上一轮，返回原文放回输入框（null=无可回退） */
  onRollback?: () => Promise<string | null>;
  /** @ 引用候选（会话/记忆节点由上层给，文件懒加载） */
  mentionItems?: MentionItem[];
  onLoadFileMentions?: () => Promise<MentionItem[]>;
  /** 外部插入文本（如右栏文件页「引用」），nonce 变化时插入光标处 */
  insertRequest?: { text: string; nonce: number } | null;
  /** 引用篮：选区/气泡拖/右击回复/多选批量引用进这里，逐条可删，
   * 发送时拼多个【引用：来源·谁说的】块随消息带上 */
  quotes?: QuoteItem[];
  onRemoveQuote?: (id: string) => void;
  onClearQuotes?: () => void;
  onPermissionChange?: (mode: PermissionMode) => void;
  onModelChange?: (id: string) => void;
  onEffortChange?: (effort: EffortLevel) => void;
  /** 语音识别状态/失败提示 */
  onNotice?: (text: string) => void;
  onSetGoal?: () => void;
  onClearGoal?: () => void;
  /** 语音转写参数（上下文热词）：会话 id + 标题/最近消息拼的上下文 */
  voiceEnabled?: boolean;
  voiceSessionId?: string | null;
  voiceContext?: string;
  voiceOnline?: boolean;
  /** 斜杠命令：/fork 开子对话、/compact 压缩进记忆、/clear 新对话 */
  /** 发送快捷键偏好（设置→通用，真生效） */
  sendKey?: 'enter' | 'ctrl-enter';
  /** 审批策略（设置→权限）：ask 时工作区档敏感操作发送前弹审批卡 */
  approval?: 'ask' | 'never';
  onOpenModelSettings?: () => void;
  onFork?: () => void;
  onCompact?: () => void;
  onClear?: () => void;
}

const SLASH_CMDS: [string, string][] = [
  ['/model', '切换模型'], ['/permission', '权限预设'], ['/plan', 'Plan 模式'],
  ['/goal', '设定会话目标'], ['/skill', '引用 Skill'],
  ['/compact', '压缩上下文到记忆'], ['/fork', '从此处开子对话'],
  ['/clear', '开新对话（当前对话保留）'],
];

const MIC = (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round">
    <rect x="9" y="2.5" width="6" height="11" rx="3" />
    <path d="M5.5 11a6.5 6.5 0 0 0 13 0" /><path d="M12 17.5V21" /><path d="M8 21h8" />
  </svg>
);
// 0.4.64 五档（Codex 口径 minimal/low/medium/high/xhigh）
const EFFORTS: { id: EffortLevel; label: string }[] = [
  { id: 'minimal', label: '极低' }, { id: 'low', label: '低' },
  { id: 'medium', label: '中' }, { id: 'high', label: '高' },
  { id: 'xhigh', label: '极高' },
];

// 草稿按对话隔离并持久化：切对话存下当前草稿、恢复目标对话草稿，
// 不串会话误发；落 localStorage，刷新页面/重启软件/重新检测
// 都不丢。附件正文过大时降级只存文本（图片 dataUrl 与长文本
// 附件不进 localStorage，免得撑爆配额把文本草稿也挤掉）。
type Draft = { text: string; attachments: Attachment[] };
const DRAFTS_KEY = 'memchain-drafts-v1';
const DRAFT_BUDGET = 1_800_000; // 全部草稿序列化上限（字符）
function loadDrafts(): Map<string, Draft> {
  const out = new Map<string, Draft>();
  try {
    const raw = localStorage.getItem(DRAFTS_KEY);
    if (raw) {
      const obj = JSON.parse(raw) as Record<string, Draft>;
      for (const [k, v] of Object.entries(obj)) {
        if (v && typeof v.text === 'string') {
          out.set(k, {
            text: v.text,
            attachments: Array.isArray(v.attachments) ? v.attachments : [],
          });
        }
      }
    }
  } catch { /* 全量草稿损坏：靠崩溃小键救当前草稿，不全丢 */ }
  // 崩溃小键合并：进程被杀时防抖未落盘的最后输入以小键为准
  try {
    mergeCrashDraft(out,
      decodeCrashDraft(localStorage.getItem(CRASH_DRAFT_KEY)),
      (text) => ({ text, attachments: [] }));
  } catch { /* 存取不了不挡启动 */ }
  return out;
}
const drafts = loadDrafts();
function persistDrafts() {
  try {
    const slim = (d: Draft): Draft => ({
      text: d.text,
      attachments: d.attachments.map((a) => {
        const copy = { ...a };
        if (copy.dataUrl && copy.dataUrl.length > 400_000) delete copy.dataUrl;
        if (copy.content && copy.content.length > 100_000) {
          copy.content = copy.content.slice(0, 100_000);
          copy.truncated = true;
        }
        return copy;
      }).filter((a) => (a.kind !== 'image' && a.kind !== 'file') || !!a.dataUrl),
    });
    let entries = [...drafts.entries()]
      .filter(([, d]) => d.text || d.attachments.length)
      .map(([k, d]) => [k, slim(d)] as [string, Draft]);
    let json = JSON.stringify(Object.fromEntries(entries));
    // 超预算先丢最旧对话的附件、再丢整条，只保文本优先
    while (json.length > DRAFT_BUDGET && entries.length > 1) {
      entries = entries.slice(1);
      json = JSON.stringify(Object.fromEntries(entries));
    }
    if (json.length > DRAFT_BUDGET) {
      json = JSON.stringify(Object.fromEntries(
        entries.map(([k, d]) => [k, { text: d.text, attachments: [] }])));
    }
    localStorage.setItem(DRAFTS_KEY, json);
  } catch {
    // 配额满：退到只存当前文本草稿，文本不丢优先于附件
    try {
      const texts = Object.fromEntries([...drafts.entries()]
        .filter(([, d]) => d.text)
        .map(([k, d]) => [k, { text: d.text, attachments: [] }]));
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(texts));
    } catch { /* 存不了只影响重启恢复，本次会话内 Map 仍在 */ }
  }
}
let persistTimer: ReturnType<typeof setTimeout> | null = null;
function flushDrafts() {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  persistDrafts();
}
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', flushDrafts);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushDrafts();
  });
}
function setDraft(key: string, d: Draft) {
  // 刷新插入序：persistDrafts 超预算从最旧开始丢，当前正在
  // 编辑的草稿不能因为键是早建的就被当最旧丢掉
  drafts.delete(key);
  if (d.text || d.attachments.length) drafts.set(key, d);
  else drafts.delete(key);
  // 崩溃小键同步落盘（只文本、封顶）：全量落盘有 300ms 防抖，
  // 进程崩溃/被杀时最后几字靠小键恢复，不等防抖
  try {
    const enc = encodeCrashDraft(key, d.text, Date.now());
    if (enc) localStorage.setItem(CRASH_DRAFT_KEY, enc);
  } catch { /* 配额满靠全量防抖落盘兜底 */ }
  // 打字每字全量序列化会卡：300ms 防抖落盘，关窗/切后台 flush
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(flushDrafts, 300);
}

export default function Composer(p: ComposerProps) {
  const initialDraft = drafts.get(p.voiceSessionId ?? 'new');
  const [text, setText] = useState(initialDraft?.text ?? '');
  const [attachments, setAttachments] = useState<Attachment[]>(
    initialDraft?.attachments ?? []);
  const draftKeyRef = useRef<string>(p.voiceSessionId ?? 'new');
  const draftStateRef = useRef<Draft>({
    text: initialDraft?.text ?? '',
    attachments: initialDraft?.attachments ?? [],
  });
  draftStateRef.current = { text, attachments };
  // 输入即落盘：打字/加删附件/语音填入/优化替换都同步持久化，
  // 刷新、重启、重新检测后原样回来
  useEffect(() => {
    setDraft(draftKeyRef.current, { text, attachments });
  }, [text, attachments]);
  useEffect(() => {
    const key = p.voiceSessionId ?? 'new';
    if (key === draftKeyRef.current) return;
    setDraft(draftKeyRef.current, draftStateRef.current);
    draftKeyRef.current = key;
    const saved = drafts.get(key);
    setText(saved?.text ?? '');
    setAttachments(saved?.attachments ?? []);
  }, [p.voiceSessionId]);
  const [dragOver, setDragOver] = useState(false);
  const [atQuery, setAtQuery] = useState<string | null>(null);
  const [atIndex, setAtIndex] = useState(0);
  const [fileMentions, setFileMentions] = useState<MentionItem[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileMentionsLoaded = useRef(0);
  const [menu, setMenu] = useState<'perm' | 'model' | null>(null);
  const [confirmFull, setConfirmFull] = useState(false);
  const permRef = useRef<HTMLButtonElement>(null);
  const modelRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // 推理等级科幻进度条（0.4.59 Avery：换成进度条那种科幻
  // 进度条，类似 ChatGPT 推理强度滑杆）：轨道+填充+刻度+
  // 水珠滑块，点按/拖动/方向键切档，档位数据流不变。
  const effortIdx = Math.max(0, EFFORTS.findIndex((e) => e.id === p.effort));
  const effortPick = (idx: number) => {
    const e = EFFORTS[Math.max(0, Math.min(EFFORTS.length - 1, idx))];
    if (e && e.id !== p.effort) p.onEffortChange?.(e.id);
  };
  const effortFromPointer = (ev: React.PointerEvent<HTMLDivElement>) => {
    const r = ev.currentTarget.getBoundingClientRect();
    const ratio = r.width ? (ev.clientX - r.left) / r.width : 0;
    effortPick(Math.round(ratio * (EFFORTS.length - 1)));
  };
  // 弹层定位：锚点上方/下方按剩余空间翻转，左右钳制在视口内
  const [menuPos, setMenuPos] = useState<React.CSSProperties>({});
  const placeMenu = (kind: 'perm' | 'model') => {
    const anchor = kind === 'perm' ? permRef.current : modelRef.current;
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    const width = Math.min(kind === 'perm' ? 260 : 320, innerWidth - 16);
    const estH = kind === 'perm' ? 240 : 360;
    const below = innerHeight - r.bottom - 16;
    const above = r.top - 16;
    const left = Math.max(8, Math.min(r.left, innerWidth - width - 8));
    setMenuPos(below >= Math.min(estH, 220) || below >= above
      ? { left, top: r.bottom + 8, width, maxHeight: Math.max(120, below) }
      : { left, bottom: innerHeight - r.top + 8, width, maxHeight: Math.max(120, above) });
  };
  const openMenu = (kind: 'perm' | 'model') => {
    if (menu === kind) { setMenu(null); return; }
    placeMenu(kind);
    setMenu(kind);
  };
  // 滚动/resize 重定位（锚点移出视口则关闭）；点外部/Esc 关闭
  useEffect(() => {
    if (!menu) return;
    const reposition = () => {
      const anchor = menu === 'perm' ? permRef.current : modelRef.current;
      if (!anchor) { setMenu(null); return; }
      const r = anchor.getBoundingClientRect();
      if (r.bottom < 0 || r.top > innerHeight) { setMenu(null); return; }
      placeMenu(menu);
    };
    const onDown = (e: PointerEvent) => {
      const el = e.target as Node;
      if (menuRef.current?.contains(el)
        || permRef.current?.contains(el) || modelRef.current?.contains(el)) return;
      setMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopImmediatePropagation(); setMenu(null);
        // Esc 关闭后焦点回锚点按钮，键盘用户不丢位置
        (menu === 'perm' ? permRef : modelRef).current?.focus();
      }
    };
    addEventListener('resize', reposition);
    addEventListener('scroll', reposition, true);
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      removeEventListener('resize', reposition);
      removeEventListener('scroll', reposition, true);
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [menu]);
  const currentModel = p.models.find((m) => m.id === p.modelId);
  const modelName = currentModel?.name ?? slotModelName(p.modelId);
  // 模型替补：单聊实际在跑替补时胶囊明示（替补中·降级+实际模型）
  const chatState = loadLaneStates().chat;
  const subActive = p.modelId && chatState?.active
    && chatState.active !== p.modelId ? chatState.active : null;
  const subLabel = subActive
    ? `替补中${isDegraded(p.modelId!, subActive) ? '·降级' : ''} ${slotModelName(subActive)}`
    : null;
  const voiceBaseRef = useRef('');
  const waveRef = useRef<HTMLCanvasElement>(null);
  const voiceRef = useRef<{ recording: boolean; transcribing: boolean;
    retryText: string | null; cancel: () => void } | null>(null);
  const voice = useVoiceInput({
    onLiveText: (t) => setText(voiceBaseRef.current + t),
    onNotice: (t) => p.onNotice?.(t),
    slot: pickTranscribeSlot(p.models, p.modelId),
    sessionId: p.voiceSessionId,
    context: p.voiceContext, online: p.voiceOnline,
  });
  voiceRef.current = voice;
  const prevVoiceSessionRef = useRef(p.voiceSessionId);
  useEffect(() => {
    if (prevVoiceSessionRef.current === p.voiceSessionId) return;
    prevVoiceSessionRef.current = p.voiceSessionId;
    const v = voiceRef.current;
    if (v && (v.recording || v.transcribing || v.retryText)) {
      v.cancel();
      p.onNotice?.('已切换对话，刚才的录音已取消，不会串到这个对话');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.voiceSessionId]);
  const toggleVoice = () => {
    // 转写中点麦克风不重置拼接基线：基线是录音开始时的原文，
    // 重置成当前框内文字（已含实时识别）会让转写/重试结果
    // 拼出重复段。只交给 voice 给「等出字」提示，基线不动，
    // 之后点「重新转写」仍按原基线 + 转写结果拼接。
    if (voice.transcribing) { voice.toggle(); return; }
    if (!voice.recording) {
      voiceBaseRef.current = text.trim() ? `${text.replace(/\s+$/, '')} ` : '';
    }
    voice.toggle();
  };
  // 输入框内优化：单击「优化」按钮才优化并替换输入框内容
  // （不是开关、不停顿自动优化），用户可编辑、可还原；
  // 发送只发框内当前内容，不在发送时偷偷改。
  const [optNote, setOptNote] = useState<string | null>(null);
  const [optUndoArmed, setOptUndoArmed] = useState(false);
  const undoRef = useRef('');
  const lastOptimizedRef = useRef('');
  const optimizingRef = useRef(false);
  const [optimizing, setOptimizing] = useState(false);
  const textRef = useRef('');
  textRef.current = text;
  // Avery 2026-12-23：不再停顿自动优化，单击优化按钮才在输入框内优化
  const runOptimize = () => {
    // 点完按钮焦点必须回输入框：留在按钮上打字没反应，
    // 按空格/回车还会重复触发优化
    const refocus = () =>
      requestAnimationFrame(() => inputRef.current?.focus());
    const v = text.trim();
    if (!v) { p.onNotice?.('先输入内容，再点优化'); refocus(); return; }
    if (optimizingRef.current) return;
    if (voice.recording || voice.transcribing) {
      p.onNotice?.('语音还在识别，等文字填入输入框后再点优化');
      return;
    }
    if (v.startsWith('/') || v.includes('【目标】')) {
      p.onNotice?.('斜杠命令/目标条内容不做优化，先改成普通需求再点优化');
      refocus();
      return;
    }
    optimizingRef.current = true;
    setOptimizing(true);
    optimizePrompt(v, p.modelId)
      .then((r) => {
        if (textRef.current.trim() !== v) {
          // 优化期间改过/已发送：结果丢弃要明说，不能点了没反应
          if (textRef.current.trim()) {
            p.onNotice?.('优化期间输入已改动，优化结果已丢弃，保留你现在的文字；想优化再点一次「优化」');
          }
          refocus();
          return;
        }
        setOptUndoArmed(false);
        undoRef.current = textRef.current;
        lastOptimizedRef.current = r.optimized;
        setText(r.optimized);
        setOptNote(`已优化，可编辑后发送 · ${r.note}`);
        refocus();
      })
      .catch((e: unknown) => {
        p.onNotice?.(
          `优化失败，原文保留在输入框：${errText(e)}`);
        refocus();
      })
      .finally(() => { optimizingRef.current = false; setOptimizing(false); });
  };

  // 切对话清优化残留：optNote/还原原文是上一对话的，
  // 带到新对话点「还原原文」会把别对话的文字塞进来
  const optSessionRef = useRef(p.voiceSessionId);
  useEffect(() => {
    if (optSessionRef.current === p.voiceSessionId) return;
    optSessionRef.current = p.voiceSessionId;
    setOptNote(null);
    setOptUndoArmed(false);
    undoRef.current = '';
    lastOptimizedRef.current = '';
  }, [p.voiceSessionId]);

  // Plan 模式按对话隔离持久化：localStorage 按 voiceSessionId 存，
  // 切对话读目标对话自己的开关，重启后仍在；无会话（新对话）用 'new'。
  const planKey = `memchain-plan-${p.voiceSessionId ?? 'new'}`;
  const loadPlan = (key: string) => {
    try { return localStorage.getItem(key) === '1'; } catch { return false; }
  };
  const [planOn, setPlanOnState] = useState(() => loadPlan(planKey));
  const planKeyRef = useRef(planKey);
  // 审阅门快照：开卡时记下文字+附件指纹，批准时比对——
  // 开卡后改字/增删附件（含语音、优化、粘贴等任何路径）都算变化，
  // 第一次点批准只刷新审阅卡重新确认，绝不按旧批准直接发送。
  const [gate, setGate] = useState<'plan' | 'approval' | null>(null);
  const [gateSnap, setGateSnap] = useState<string | null>(null);
  const gateFingerprint = JSON.stringify([
    text,
    attachments.map((a) => [a.id, a.name, a.size, a.kind, !!a.truncated]),
  ]);
  const gateStale = !!gate && gateSnap !== gateFingerprint;
  const focusInput = () => requestAnimationFrame(() => inputRef.current?.focus());
  const openGate = (kind: 'plan' | 'approval') => {
    setGateSnap(gateFingerprint);
    setGate(kind);
  };
  const closeGate = (focus = true) => {
    setGate(null);
    setGateSnap(null);
    if (focus) focusInput();
  };
  useEffect(() => {
    if (planKeyRef.current === planKey) return;
    planKeyRef.current = planKey;
    setPlanOnState(loadPlan(planKey));
    // 切对话时旧对话的审阅卡不能带到新对话批准
    setGate(null);
    setGateSnap(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planKey]);
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === planKey) setPlanOnState(loadPlan(planKey));
    };
    addEventListener('storage', onStorage);
    return () => removeEventListener('storage', onStorage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planKey]);
  const setPlanOn = (next: boolean) => {
    setPlanOnState(next);
    try {
      if (next) localStorage.setItem(planKey, '1');
      else localStorage.removeItem(planKey);
    } catch { /* 存不了只影响重启后恢复，本次会话内仍生效 */ }
  };

  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState('');
  const slashList = text.startsWith('/') && !text.includes(' ')
    && slashDismissed !== text
    ? SLASH_CMDS.filter(([c]) => c.startsWith(text)) : [];
  // 斜杠/@ 菜单点到输入框与菜单之外就收起：不然菜单一直浮在
  // 对话区上方挡内容，Esc 又只在输入框聚焦时才管用
  const menusOpen = slashList.length > 0 || atQuery !== null;
  useEffect(() => {
    if (!menusOpen) return;
    const onDown = (e: PointerEvent) => {
      const el = e.target as HTMLElement;
      if (el === inputRef.current || el.closest('.slash')) return;
      setSlashDismissed(textRef.current);
      setAtQuery(null);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [menusOpen]);
  const runSlash = (cmd: string) => {
    setText('');
    if (cmd === '/model') openMenu('model');
    else if (cmd === '/permission') openMenu('perm');
    else if (cmd === '/goal') p.onSetGoal?.();
    else if (cmd === '/fork') p.onFork?.();
    else if (cmd === '/compact') p.onCompact?.();
    else if (cmd === '/clear') p.onClear?.();
    else if (cmd === '/skill') p.onNotice?.('引用 Skill 在左栏「插件 → Skill」里检测导入，作用域在对话右键菜单里设。');
    else if (cmd === '/plan') {
      const next = !planOn;
      setPlanOn(next);
      if (!next) closeGate();
      p.onNotice?.(next
        ? 'Plan 模式已开启（本对话）：发送前先出计划，批准后才真正发送'
        : 'Plan 模式已关闭，发送不再先审计划');
    }
  };

  // Plan 审阅 + 敏感操作审批（单文件 ui-approval / Plan 审阅的真门控版）：
  // 单文件是先发送再弹卡、批准不执行；这里批准前不调用 onSend，
  // 拒绝保留输入原文与附件。审批仅工作区档 + 策略 ask 时触发
  // （仅可查看不执行写操作、完全权限不再逐项询问，与权限文案一致）。
  const apprAlwaysKey = `memchain-appr-always-${p.voiceSessionId ?? 'default'}`;
  const needsApproval = (v: string) =>
    p.permission === 'workspace' && p.approval !== 'never'
    && /(删除|运行|执行|修改文件|安装|部署|发送邮件)/.test(v)
    && (() => { try { return !localStorage.getItem(apprAlwaysKey); }
      catch { return true; } })();

  // 录音波形：Analyser 时域数据实时绘制
  useEffect(() => {
    if (!voice.recording) return;
    let raf = 0;
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const canvas = waveRef.current;
      if (!canvas) return;
      const dpr = window.devicePixelRatio || 1;
      const w = canvas.clientWidth; const h = canvas.clientHeight;
      if (!w || !h) return;
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr; canvas.height = h * dpr;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      ctx.strokeStyle = document.documentElement.dataset.theme === 'dark' ? '#f2f2f2' : '#222';
      ctx.lineWidth = 2; ctx.lineJoin = 'round'; ctx.beginPath();
      const analyser = voice.analyserRef.current;
      if (analyser) {
        const data = new Uint8Array(analyser.fftSize);
        analyser.getByteTimeDomainData(data);
        const step = Math.max(1, Math.floor(data.length / w));
        for (let x = 0; x < w; x++) {
          const v = data[Math.min(data.length - 1, x * step)] / 255;
          const y = h / 2 + (v - 0.5) * h * 1.7;
          if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
      } else { ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); }
      ctx.stroke();
    };
    draw();
    return () => cancelAnimationFrame(raf);
  }, [voice.recording, voice.analyserRef]);

  const [attaching, setAttaching] = useState(false);
  const attachingRef = useRef(false);
  const addFiles = async (files: FileList | File[]) => {
    const list = [...files];
    if (!list.length) return;
    if (attachingRef.current) {
      p.onNotice?.('上一批附件还在读取，等读完再加这一批');
      return;
    }
    attachingRef.current = true;
    setAttaching(true);
    try { await addFilesImpl(list); } finally {
      attachingRef.current = false;
      setAttaching(false);
    }
  };
  const addFilesImpl = async (list: File[]) => {
    const startKey = draftKeyRef.current;
    const room = ATTACH_COUNT_MAX - attachments.length;
    if (room <= 0) {
      p.onNotice?.(`附件最多 ${ATTACH_COUNT_MAX} 个，先移除一些再加。`);
      return;
    }
    const added: Attachment[] = [];
    const seen = new Set<string>();
    for (const f of list.slice(0, room)) {
      const batchKey = `${f.name}|${f.size}|${f.lastModified}`;
      const dupExisting = attachments.some((a) => a.name === f.name && a.size === f.size
        && a.mtime === f.lastModified);
      if (seen.has(batchKey) || dupExisting) {
        p.onNotice?.(`「${f.name}」已经附加过了，不重复添加`);
        continue;
      }
      seen.add(batchKey);
      try { added.push(await readAttachment(f)); }
      catch (e) { p.onNotice?.(errText(e)); }
    }
    if (list.length > room) {
      p.onNotice?.(`附件最多 ${ATTACH_COUNT_MAX} 个，多出的 ${list.length - room} 个没加。`);
    }
    if (added.length) {
      if (draftKeyRef.current === startKey) {
        setAttachments((prev) => [...prev, ...added]);
      } else {
        const d = drafts.get(startKey) ?? { text: '', attachments: [] };
        setDraft(startKey, { ...d, attachments: [...d.attachments, ...added] });
        p.onNotice?.('附件已加到刚才那个对话的草稿里');
      }
    }
  };

  // @ 引用菜单：光标前 @查询 触发，候选 = 会话/记忆/文件，按查询过滤
  const allMentions = [...(p.mentionItems ?? []), ...fileMentions];
  const atItems = atQuery === null ? [] : allMentions
    .filter((m) => !atQuery || m.label.toLowerCase().includes(atQuery.toLowerCase()))
    .slice(0, 9);
  const updateAtMenu = (value: string, caret: number) => {
    const m = value.slice(0, caret).match(/(?:^|[\s，。；：、（【])@([^\s@]*)$/);
    if (!m) { setAtQuery(null); return; }
    setAtQuery(m[1]);
    setAtIndex(0);
    if (Date.now() - fileMentionsLoaded.current > 15000 && p.onLoadFileMentions) {
      fileMentionsLoaded.current = Date.now();
      p.onLoadFileMentions().then(setFileMentions).catch(() => {
        fileMentionsLoaded.current = 0;
        p.onNotice?.('工作区文件列表没读出来，@ 引用暂时只有会话和记忆');
      });
    }
  };
  const pickMention = (item: MentionItem) => {
    const el = inputRef.current;
    const caret = el?.selectionStart ?? text.length;
    const before = text.slice(0, caret).replace(/@[^\s@]*$/, '');
    const insert = `${MENTION_PREFIX[item.kind]}${item.label} `;
    const next = before + insert + text.slice(caret);
    setText(next);
    setAtQuery(null);
    requestAnimationFrame(() => {
      el?.focus();
      const pos = before.length + insert.length;
      el?.setSelectionRange(pos, pos);
    });
  };

  // 外部插入（右栏文件引用等）
  const insertNonce = p.insertRequest?.nonce;
  useEffect(() => {
    if (!p.insertRequest) return;
    setText((prev) => (prev && !prev.endsWith(' ') ? `${prev} ` : prev)
      + p.insertRequest!.text);
    inputRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insertNonce]);

  const [sending, setSending] = useState(false);
  // 同步守卫：useState 在双击/连按回车的同一 tick 里还是
  // 旧值，只靠它会真发两遍；ref 同步置位才拦得住。
  const sendingRef = useRef(false);
  const doSend = async () => {
    if (sendingRef.current) return;
    if (voice.recording || voice.transcribing) { p.onNotice?.('还在录音/转写，等文字落框再发送'); return; }
    if (attaching) { p.onNotice?.('附件还在读取，等读完再发送'); return; }
    if (optimizing) { p.onNotice?.('提示词还在优化，等优化完确认后再发送'); return; }
    if (p.busy) { p.onNotice?.('上一条还在生成，等它回完再发（输入已保留）。'); return; }
    const snapshotText = text;
    const snapshotAtt = attachments;
    const sendKey = draftKeyRef.current;
    sendingRef.current = true;
    setSending(true);
    try {
      const accepted = await p.onSend?.(snapshotText.trim(), snapshotAtt);
      if (accepted !== false) {
        // 只清已发送的那份：落库期间新打的字/新加的附件不误删
        if (textRef.current === snapshotText) {
          setText(''); setOptNote(null); setAtQuery(null);
        }
        const sentIds = new Set(snapshotAtt.map((a) => a.id));
        setAttachments((prev) => prev.filter((a) => !sentIds.has(a.id)));
        // 已发送：优化撤销/语音重试都是上一条的残留，清掉防误还原/误重转
        setOptNote(null);
        setOptUndoArmed(false);
        undoRef.current = '';
        lastOptimizedRef.current = '';
        voice.clearRetry();
        // 已受理内容不许切走切回时以草稿复活
        const d = drafts.get(sendKey);
        if (d && d.text === snapshotText) setDraft(sendKey, { text: '', attachments: [] });
        setGate(null); setGateSnap(null);
      }
      // false = 未受理/落库失败：原文与附件原样保留，门控关掉可改了重发
      else { setGate(null); setGateSnap(null); }
    } catch (e) {
      setGate(null); setGateSnap(null);
      p.onNotice?.(`发送失败，输入已保留：${errText(e)}`);
    } finally { sendingRef.current = false; setSending(false); }
  };
  const send = () => {
    const v = text.trim();
    if (sendingRef.current) return;
    if (gate) {
      p.onNotice?.('先批准或拒绝上方卡片，再发送');
      return;
    }
    if (p.busy) {
      p.onNotice?.('上一条还在生成，等它回完再发（输入已保留）');
      return;
    }
    if (!v && attachments.length === 0 && !(p.quotes?.length)) {
      p.onNotice?.('先输入内容或加附件，再发送');
      inputRef.current?.focus();
      return;
    }
    // 完整斜杠命令回车 = 执行命令，不当普通消息发给模型
    if (SLASH_CMDS.some(([c]) => c === v)) { runSlash(v); return; }
    if (/^\/[a-z]+$/.test(v)) {
      p.onNotice?.(`没有 ${v} 这个命令，输入 / 看可用命令；想发给模型就在后面加空格和内容`);
      return;
    }
    if (planOn && (v || attachments.length > 0)) { openGate('plan'); return; }
    if (needsApproval(v)) { openGate('approval'); return; }
    void doSend();
  };
  /** Plan 批准后仍要过审批门；审批批准直接真发送 */
  const approveGate = (always = false) => {
    if (!gate || sending) return;
    if (gateStale) {
      // 开卡后内容变了：这次点击只把审阅卡刷新到当前内容，
      // 必须再看一遍、再点批准才发送，不按旧批准放行
      setGateSnap(gateFingerprint);
      p.onNotice?.('审阅后内容已变化，审阅卡已刷新为当前内容，请重新确认后再批准（刚才没有发送）');
      return;
    }
    if (gate === 'plan' && needsApproval(text.trim())) {
      openGate('approval');
      return;
    }
    if (gate === 'approval' && always) {
      try { localStorage.setItem(apprAlwaysKey, '1'); } catch { /* 存不了就只批一次 */ }
    }
    closeGate(); // 批准后焦点回输入框
    void doSend();
  };
  useEscape(() => { setConfirmFull(false); focusInput(); },
    { enabled: confirmFull, capture: true });
  useEscape(() => closeGate(), { enabled: !!gate && !confirmFull, capture: true });
  const [rollingBack, setRollingBack] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState(false);
  const rollback = async () => {
    if (rollingBack) return;
    if (text.trim() || attachments.length) {
      p.onNotice?.('输入框里有草稿，先发送或清空再回退，草稿不会被覆盖');
      return;
    }
    const startKey = draftKeyRef.current;
    setRollingBack(true);
    try {
      const original = await p.onRollback?.();
      if (original != null) {
        if (draftKeyRef.current === startKey) {
          setText(original);
          setOptNote(null);
          inputRef.current?.focus();
        } else {
          setDraft(startKey, { text: original, attachments: [] });
          p.onNotice?.('已回退，原文放回了刚才那个对话的草稿里');
        }
      }
    } finally { setRollingBack(false); }
  };
  const pickPerm = (mode: PermissionMode) => {
    setMenu(null);
    // 完全权限先弹风险确认（自绘弹窗，不用浏览器原生 alert），
    // 焦点进确认卡；其余选中后焦点回输入框
    if (mode === 'full' && p.permission !== 'full') setConfirmFull(true);
    else { p.onPermissionChange?.(mode); focusInput(); }
  };

  return (
    <div className={`composer${voice.recording ? ' recording' : ''}`}>
      <GoalPlanBar
        sessionId={p.sessionId} goal={p.goal} goalAuto={p.goalAuto}
        userTexts={p.userTexts ?? []} onSetGoal={p.onSetGoal} onClearGoal={p.onClearGoal}
        onDispatch={(task) => void p.onSend?.(task, [])}
      />
      {planOn && (
        <div className="goalbar has-goal">
          <span>Plan 模式已开启：发送前先审计划</span>
          <button
            type="button" title="点此关闭 Plan 模式"
            onClick={() => { setPlanOn(false); closeGate(); }}
          >关闭 Plan {IconClose}</button>
        </div>
      )}
      {gate === 'plan' && (
        <div className="plan-card" role="dialog" aria-label="Plan 审阅">
          <b>Plan 审阅</b>
          <p>实施前请审阅计划，批准后才真正发送执行；拒绝则保留输入，不发送。</p>
          {gateStale && (
            <p role="alert">审阅后内容已变化：点「重新审阅」先刷新到当前内容，
              再确认批准，不会按旧内容直接发送。</p>
          )}
          <ol>
            <li>理解需求：{text.trim()
              ? text.trim().slice(0, 40)
              : `（无文字，纯附件 ${attachments.length} 个）`}</li>
            {attachments.length > 0 && (
              <li>附件 {attachments.length} 个：
                {attachments.map((a) => a.name).join('、').slice(0, 80)}</li>
            )}
            <li>检索相关记忆节点（TAG 因果链优先）</li>
            <li>分步执行并逐步沉淀记忆点</li>
            <li>交付前自检与汇报</li>
          </ol>
          <div className="appr-btns">
            <button className="allow" onClick={() => approveGate()}>
              {gateStale ? '重新审阅' : '批准执行'}
            </button>
            <button onClick={() => closeGate()}>拒绝（保留输入）</button>
          </div>
        </div>
      )}
      {gate === 'approval' && (
        <div className="plan-card" role="dialog" aria-label="操作审批">
          <b>需要你的批准</b>
          <p>Agent 请求执行：{text.trim().slice(0, 60)}。批准后将继续发送，
            拒绝则不发送、输入保留。</p>
          {gateStale && (
            <p role="alert">审阅后内容已变化：点「重新审阅」先刷新到当前内容，
              再确认批准，不会按旧内容直接发送。</p>
          )}
          <div className="appr-btns">
            <button className="allow" onClick={() => approveGate()}>
              {gateStale ? '重新审阅' : '允许一次'}
            </button>
            {!gateStale && (
              <button onClick={() => approveGate(true)}>本会话总是允许</button>
            )}
            <button onClick={() => closeGate()}>拒绝</button>
          </div>
        </div>
      )}
      {slashList.length > 0 && (
        <div className="slash show" id="slashMenu">
          {slashList.map(([cmd, desc], i) => (
            <button
              type="button"
              key={cmd} className={i === slashIndex ? 'sel' : ''}
              onMouseEnter={() => setSlashIndex(i)}
              onMouseDown={(e) => { e.preventDefault(); runSlash(cmd); }}
            >
              <code>{cmd}</code><span>{desc}</span>
            </button>
          ))}
        </div>
      )}
      {atQuery !== null && atItems.length === 0 && (
        <div className="slash show at-menu">
          <div className="empty" style={{ padding: '12px 14px' }}>
            没有匹配的会话/记忆/文件，换个关键词或按 Esc 关闭
          </div>
        </div>
      )}
      {atQuery !== null && atItems.length > 0 && (
        <div className="slash show at-menu" id="atMenu">
          {atItems.map((item, i) => (
            <button
              type="button"
              key={`${item.kind}-${item.ref}`}
              className={i === atIndex ? 'sel' : ''}
              onMouseDown={(e) => { e.preventDefault(); pickMention(item); }}
              onMouseEnter={() => setAtIndex(i)}
            >
              <code>{item.kind === 'session' ? '› 会话'
                : item.kind === 'node'
                  ? <span className="ic-inline">{IconChain} 记忆</span>
                  : <span className="ic-inline">{IconFile} 文件</span>}</code>
              <span className="at-label">{item.label}</span>
              {item.hint && <span>{item.hint}</span>}
            </button>
          ))}
        </div>
      )}
      {optNote && (
        <div id="optNote" className="show" role="status">
          <span id="optNoteText" title={optNote}>{optNote}</span>
          <button
            type="button" id="optUndo"
            onClick={() => {
              // 优化后又改过：直接还原会覆盖新改动，先警告再确认
              if (text !== lastOptimizedRef.current && !optUndoArmed) {
                setOptUndoArmed(true);
                p.onNotice?.('优化后你又改过输入框，再点一次「确认还原」才会覆盖这些改动');
                return;
              }
              setText(undoRef.current);
              lastOptimizedRef.current = undoRef.current;
              setOptNote(null);
              setOptUndoArmed(false);
              inputRef.current?.focus();
            }}
          >{optUndoArmed && text !== lastOptimizedRef.current
            ? '确认还原（覆盖改动）' : '还原原文'}</button>
        </div>
      )}
      {!!p.quotes?.length && (
        <div className="quote-basket" role="note" aria-label="引用篮">
          <div className="quote-basket-head">
            <span>引用篮 · {p.quotes.length} 条（发送时带上，忆链会联想相关记忆）</span>
            <button type="button" onClick={() => p.onClearQuotes?.()}>清空</button>
          </div>
          {p.quotes.map((q) => (
            <div className="quote-bar" key={q.id}>
              <span className="quote-tag">
                {q.sourceTitle || '当前对话'} · {q.role === 'user' ? '我说的' : '忆链说的'}
              </span>
              <span className="quote-text" title={q.text}>{q.text}</span>
              <button type="button" aria-label="移除这条引用"
                onClick={() => p.onRemoveQuote?.(q.id)}>{IconClose}</button>
            </div>
          ))}
        </div>
      )}
      <div
        className={`box${dragOver ? ' drag-over' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
        onDragLeave={(e) => {
          // 拖到子元素上也会触发 dragleave，relatedTarget 还在框内就不算离开
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDragOver(false);
          }
        }}
        onDrop={(e) => {
          e.preventDefault(); setDragOver(false);
          void addFiles(e.dataTransfer.files);
        }}
      >
        {attachments.length > 0 && (
          <div className="attach-chips">
            {attachments.map((a) => (
              <span className="attach-chip" key={a.id} title={a.name}>
                {a.kind === 'image' && a.dataUrl
                  ? <img src={a.dataUrl} alt="" />
                  : <span className="attach-ic">{IconFile}</span>}
                <span className="attach-name">{a.name}</span>
                <small>{fmtSize(a.size)}{a.truncated ? ' · 已截断' : ''}</small>
                <button
                  type="button" aria-label={`移除附件 ${a.name}`}
                  onClick={() => setAttachments(
                    (prev) => prev.filter((x) => x.id !== a.id))}
                >{IconClose}</button>
              </span>
            ))}
          </div>
        )}
        <textarea
          id="input" rows={1} value={text} ref={(el) => {
            inputRef.current = el;
            if (el) { el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 144)}px`; }
          }}
          placeholder="发消息给忆链… 输入 / 查看命令，@ 引用会话/记忆/文件，可粘贴或拖入任意文件附件（zip 等）"
          onChange={(e) => {
            setText(e.target.value);
            setSlashIndex(0);
            // 审阅卡打开后改字不关卡：快照比对会标为已变化，
            // 批准时先重新审阅（见 approveGate），不会按旧批准发送
            updateAtMenu(e.target.value, e.target.selectionStart ?? 0);
          }}
          onPaste={(e) => {
            if (e.clipboardData.files.length) {
              // 同时带文字时不拦默认粘贴，文字和附件都收下
              if (!e.clipboardData.getData('text')) e.preventDefault();
              void addFiles(e.clipboardData.files);
            }
          }}
          onKeyDown={(e) => {
            if (slashList.length > 0 && !e.nativeEvent.isComposing) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSlashIndex((i) => (i + 1) % slashList.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSlashIndex((i) => (i - 1 + slashList.length) % slashList.length);
                return;
              }
              if (e.key === 'Tab') {
                // Tab 只补全不执行：/cl 按 Tab 不该直接开新对话，
                // 补全后看清命令再按 Enter 执行
                e.preventDefault();
                setText(slashList[Math.min(slashIndex, slashList.length - 1)][0]);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault(); e.stopPropagation();
                setSlashDismissed(text); return;
              }
              if (e.key === 'Enter' && !SLASH_CMDS.some(([c]) => c === text.trim())
                && (p.sendKey === 'ctrl-enter'
                  ? (e.ctrlKey || e.metaKey) : !e.shiftKey)) {
                // 半截命令回车先补全选中项，不报错也不误执行
                e.preventDefault();
                setText(slashList[Math.min(slashIndex, slashList.length - 1)][0]);
                return;
              }
              // 完整命令 Enter 落到下方 send() 执行
            }
            if (atQuery !== null && atItems.length === 0
              && !e.nativeEvent.isComposing
              && (e.key === 'Escape' || e.key === 'Enter')) {
              // @ 无匹配时 Enter 不误发半截 @xxx：先关菜单，再按一次才发送
              e.preventDefault(); e.stopPropagation(); setAtQuery(null); return;
            }
            if (atQuery !== null && atItems.length > 0
              && !e.nativeEvent.isComposing) {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setAtIndex((i) => (i + 1) % atItems.length);
                return;
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault();
                setAtIndex((i) => (i - 1 + atItems.length) % atItems.length);
                return;
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault();
                pickMention(atItems[Math.min(atIndex, atItems.length - 1)]);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault(); e.stopPropagation(); setAtQuery(null); return;
              }
            }
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              const want = p.sendKey === 'ctrl-enter'
                ? (e.ctrlKey || e.metaKey) : !e.shiftKey;
              if (want && (voice.recording || voice.transcribing)) {
                e.preventDefault();
                p.onNotice?.('还在录音/转写，先点方形停止钮等文字落框再发送');
                return;
              }
              if (want) { e.preventDefault(); send(); }
            }
          }}
        />
        <input
          ref={fileInputRef} type="file" multiple hidden
          onChange={(e) => {
            if (e.target.files) void addFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <div className="bar">
          <button
            id="rollbackBtn" type="button" disabled={rollingBack}
            title="回退上一轮：撤下上一条发送并把原文放回输入框"
            onClick={() => { if (text.trim() || attachments.length) { p.onNotice?.('输入框里有草稿，先发送或清空再回退，草稿不会被覆盖'); return; } setConfirmRollback(true); }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 14 4 9l5-5" /><path d="M4 9h10a6 6 0 0 1 0 12h-3" />
            </svg>{rollingBack ? '回退中…' : '回退'}
          </button>
          <button
            className="chip-btn" id="attachBtn" type="button" disabled={attaching}
            title="附加任意文件（文本/图片/zip 等，也可粘贴或拖入；文件落工作区给模型用工具处理）"
            onClick={() => fileInputRef.current?.click()}
          >{attaching ? '读取附件中…'
            : `＋ 附件${attachments.length ? ` ${attachments.length}` : ''}`}</button>
          <button
            ref={permRef} className="chip-btn" id="permMenuBtn"
            aria-haspopup="menu" aria-expanded={menu === 'perm'}
            onClick={() => openMenu('perm')}
          >{PERMISSION_LABELS[p.permission]} {IconChevronD}</button>
          <button
            className={`chip-btn${optimizing ? ' busy' : ''}`} id="optBtn"
            type="button" aria-label="提示词优化"
            disabled={optimizing || voice.transcribing}
            aria-busy={optimizing}
            title={voice.transcribing
              ? '语音识别中，文字填入输入框后再点优化'
              : '提示词优化：输入完或语音输入完后单击，在输入框内优化，可改可还原（手动触发，不自动优化）'}
            onClick={runOptimize}
          ><span className="opt-t" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>{IconWand}{optimizing ? '优化中…' : '优化'}</span></button>
          <button
            ref={modelRef} className="model-btn" id="modelBtn"
            title={`${modelName}${subLabel ? `（${subLabel}，主模型恢复后自动换回）` : ''} · 推理强度${EFFORTS.find((e) => e.id === p.effort)?.label ?? ''}，点击切换模型/推理等级`}
            aria-haspopup="menu" aria-expanded={menu === 'model'}
            onClick={() => openMenu('model')}
          ><span className="model-btn-name">{modelName}{subLabel ? ` · ${subLabel}` : ''}</span><span className="model-btn-effort">· {EFFORTS.find((e) => e.id === p.effort)?.label} {IconChevronD}</span></button>
          {voice.recording && (
            <div id="voiceWave" aria-live="polite">
              <span className="vw-dot" />
              <canvas ref={waveRef} />
              <span className="vw-text">{voice.liveText || '正在听…'}</span>
              <span className="vw-time">
                {Math.floor(voice.elapsed / 60)}:{String(voice.elapsed % 60).padStart(2, '0')}
              </span>
            </div>
          )}
          {(voice.retryText || voice.transcribing) && !voice.recording && (
            <button
              type="button" id="voiceRetryBtn" className="chip-btn voice-retry-chip"
              disabled={voice.transcribing}
              title={voice.retryText ?? '语音转写中，文字马上填入输入框'}
              onClick={voice.retry}
            >{voice.transcribing ? '转写中…' : '重新转写'}</button>
          )}
          {p.voiceEnabled !== false && (
          <button
            id="voiceBtn" type="button" aria-label="语音输入"
            className={voice.recording ? 'rec' : ''}
            title={voice.recording
              ? '停止录音并识别'
              : '语音输入：点击开始说话，文字实时填入输入框，再点停止校准'}
            onClick={toggleVoice}
          >{voice.recording
            ? (<svg viewBox="0 0 24 24" fill="currentColor">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>)
            : MIC}</button>
          )}
          <button
            id="sendBtn" aria-label={p.busy ? '停止生成' : '发送'}
            title={p.busy
              ? '停止生成（已收到的部分保留）'
              : voice.recording ? '正在录音，先停止录音、等文字落框再发送'
              : voice.transcribing ? '语音还在转写，等文字落框再发送'
              : attaching ? '附件还在读取，等读完再发送'
              : optimizing ? '提示词还在优化，等优化完确认后再发送'
              : sending ? '正在发送…'
              : p.sendKey === 'ctrl-enter' ? '发送（Ctrl+Enter）' : '发送（Enter）'}
            className={sending ? 'busy' : ''} disabled={!p.busy && (sending || attaching || optimizing || voice.transcribing || voice.recording)}
            onClick={p.busy ? () => p.onStop?.() : send}
          >
            {p.busy ? (
              <svg viewBox="0 0 24 24" fill="currentColor">
                <rect x="6" y="6" width="12" height="12" rx="2" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4"
                strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 19V5" /><path d="M5 12l7-7 7 7" />
              </svg>
            )}
          </button>
        </div>
      </div>
      {menu === 'perm' && (
        <div className="perm-menu" role="menu" ref={menuRef} style={menuPos}>
          {(Object.keys(PERMISSION_LABELS) as PermissionMode[]).map((mode) => (
            <button
              key={mode} className={`dsh-row${p.permission === mode ? ' sel' : ''}`}
              onClick={() => pickPerm(mode)}
            >
              <span className="k">
                {PERMISSION_LABELS[mode]}
                <small>{PERMISSION_DESC[mode]}</small>
              </span>
              {p.permission === mode && <span style={{ marginLeft: 'auto', fontWeight: 700 }}>✓</span>}
            </button>
          ))}
        </div>
      )}

      {menu === 'model' && (
        <div className="model-pop mp-rows" role="menu" ref={menuRef} style={menuPos}>
          {/* 大众审美（ChatGPT/Claude 式）：分组小标题 + 列表行 +
              推理等级分段选择，一眼看全，不用点开二级才看得见 */}
          <div className="mp-sec">模型</div>
          <div className="mp-list">
            {p.models.length === 0 && (
              <div className="empty">未接入模型<br />
                <button
                  className="btn-line" style={{ marginTop: 10 }}
                  onClick={() => { setMenu(null); p.onOpenModelSettings?.(); }}
                >去设置 → 模型添加</button>
              </div>
            )}
            {p.models.map((m) => (
              <button
                key={m.id} type="button" role="menuitemradio"
                aria-checked={m.id === p.modelId}
                className={`mp-opt${m.id === p.modelId ? ' sel' : ''}`}
                onClick={() => {
                  p.onModelChange?.(m.id);
                  setMenu(null); focusInput();
                }}
              >
                <span className="mp-opt-main">
                  <span className="mp-opt-name">{m.name}</span>
                  {m.provider && <span className="mp-opt-sub">{m.provider}</span>}
                </span>
                {m.id === p.modelId && <span className="mp-check" aria-hidden="true">✓</span>}
              </button>
            ))}
          </div>
          <div className="mp-sec">推理等级</div>
          <div className="effort-wrap">
            <div
              className="effort-slider" role="slider" tabIndex={0}
              aria-label="推理等级" aria-valuemin={0}
              aria-valuemax={EFFORTS.length - 1} aria-valuenow={effortIdx}
              aria-valuetext={EFFORTS[effortIdx]?.label}
              style={{ '--effort-p': `${(effortIdx / (EFFORTS.length - 1)) * 100}%` } as React.CSSProperties}
              onPointerDown={(ev) => {
                ev.currentTarget.setPointerCapture(ev.pointerId);
                effortFromPointer(ev);
              }}
              onPointerMove={(ev) => {
                if (ev.buttons & 1) effortFromPointer(ev);
              }}
              onKeyDown={(ev) => {
                if (ev.key === 'ArrowRight' || ev.key === 'ArrowUp') {
                  ev.preventDefault(); effortPick(effortIdx + 1);
                } else if (ev.key === 'ArrowLeft' || ev.key === 'ArrowDown') {
                  ev.preventDefault(); effortPick(effortIdx - 1);
                } else if (ev.key === 'Home') {
                  ev.preventDefault(); effortPick(0);
                } else if (ev.key === 'End') {
                  ev.preventDefault(); effortPick(EFFORTS.length - 1);
                }
              }}
            >
              <span className="effort-track" aria-hidden="true">
                <span className="effort-fill" />
                {EFFORTS.map((e, i) => (
                  <i
                    key={e.id}
                    className={`effort-tick${i <= effortIdx ? ' on' : ''}`}
                    style={{ left: `${(i / (EFFORTS.length - 1)) * 100}%` }}
                  />
                ))}
                <span className="effort-thumb" />
              </span>
            </div>
            <div className="effort-labels">
              {EFFORTS.map((e, i) => (
                <button
                  key={e.id} type="button"
                  aria-pressed={e.id === p.effort}
                  className={e.id === p.effort ? 'sel' : ''}
                  onClick={() => effortPick(i)}
                >{e.label}{e.id === 'medium' ? ' · 默认' : ''}</button>
              ))}
            </div>
            {/* 实际参数标注：厂商档位不足/模型不支持时明说，
                滑杆不装支持（映射表见 lib/effort.ts） */}
            <div className="effort-note">
              {effortNote(currentModel?.providerId, currentModel?.model ?? currentModel?.name, p.effort)}
              {p.multiOn ? '；多智能体每一路同带此等级' : ''}
            </div>
          </div>
          {p.onToggleMulti && (
            <button
              type="button" className="mp-opt mp-multi" role="switch"
              aria-checked={!!p.multiOn}
              onClick={() => p.onToggleMulti?.()}
            >
              <span className="mp-opt-main">
                <span className="mp-opt-name">多智能体协同</span>
                <span className="mp-opt-sub">主智能体 + 两位副智能体商讨</span>
              </span>
              <span className={`switch${p.multiOn ? ' on' : ''}`} aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {confirmRollback && (
        <div className="mc-dlg" onPointerDown={(e) => { if (e.target === e.currentTarget) { setConfirmRollback(false); focusInput(); } }}>
          <div className="mc-card">
            <h3>回退上一轮？上一条发送会撤下、原文放回输入框；助手回复和当时带的附件不会恢复。</h3>
            <div className="mc-btns">
              <button className="mc-cancel" autoFocus onClick={() => { setConfirmRollback(false); focusInput(); }}>取消</button>
              <button className="mc-danger" onClick={() => { setConfirmRollback(false); void rollback(); }}>确认回退</button>
            </div>
          </div>
        </div>
      )}
      {confirmFull && (
        <div className="mc-dlg" onClick={() => { setConfirmFull(false); focusInput(); }}>
          <div className="mc-card" onClick={(e) => e.stopPropagation()}>
            <h3>开启完全权限？Agent 将可读写任意文件、执行命令且不再逐项询问，误操作可能损坏或泄露数据。请确认你了解风险。</h3>
            <div className="mc-btns">
              <button
                className="mc-cancel" autoFocus
                onClick={() => { setConfirmFull(false); focusInput(); }}
              >已取消，权限不变</button>
              <button
                className="mc-danger"
                onClick={() => {
                  setConfirmFull(false);
                  p.onPermissionChange?.('full');
                  focusInput();
                }}
              >我了解风险，开启</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
