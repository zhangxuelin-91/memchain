// 语音输入（单文件 v51+v53 同口径）：
// getUserMedia 真录音 + WebAudio Analyser 实时波形；录音同时 MediaRecorder
// 存音频。WebView2 的浏览器识别常不可用/连不上厂商服务，所以录音中还会把
// 已录的累计音频周期性送厂商转写接口， interim 文字实时显示并填入输入框；
// 停止后再整段转写校准。无接口/连不上回退浏览器识别结果并词表纠错；
// 浏览器识别 network 错误不中断录音；转写失败录音保留可重试。
import { useCallback, useEffect, useRef, useState } from 'react';
import { correctVoiceText } from './api';

interface SpeechResultEvent {
  resultIndex: number;
  results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>;
}
interface SpeechErrorEvent { error: string }
interface SpeechRecognitionLike {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: SpeechResultEvent) => void) | null;
  onerror: ((e: SpeechErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

function recognitionCtor(): (new () => SpeechRecognitionLike) | null {
  const w = window as unknown as Record<string, unknown>;
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return typeof ctor === 'function'
    ? (ctor as new () => SpeechRecognitionLike) : null;
}

/** 本地词表纠错（与单文件 correctLocal 同口径，服务端纠错前的兜底） */
function correctLocal(t: string): string {
  const map: Record<string, string> = {
    记忆链: '忆链', 一链: '忆链', 意链: '忆链', 亿链: '忆链',
    记错版: '记错本', 提示词优话: '提示词优化',
  };
  let out = t;
  for (const k of Object.keys(map)) out = out.split(k).join(map[k]);
  return out;
}

/** 单次录音上限（秒）：到点自动停止转写，防忘关录音把音频撑爆 */
export const VOICE_MAX_SECONDS = 120;
/** 录音字节上限：超了自动停止（转写请求体/内存保护） */
export const VOICE_MAX_BYTES = 15 << 20;
/** 录音中累计音频送转写接口的检查间隔：浏览器识别不可用时靠它实时出字 */
export const VOICE_LIVE_INTERVAL_MS = 1200;
/** 首次实时转写至少要有这么多音频，避免把半个词送去识别 */
export const VOICE_LIVE_MIN_BYTES = 6144;
/** 两次实时转写之间至少新增这么多音频，避免同一段反复请求 */
export const VOICE_LIVE_MIN_NEW_BYTES = 4096;

export function shouldLiveTranscribe(args: {
  online?: boolean; recording: boolean; busy: boolean; disabled: boolean;
  bytes: number; lastBytes: number;
}): boolean {
  return !!args.online && args.recording && !args.busy && !args.disabled
    && args.bytes >= VOICE_LIVE_MIN_BYTES
    && (args.lastBytes === 0
      || args.bytes - args.lastBytes >= VOICE_LIVE_MIN_NEW_BYTES);
}

/** 浏览器 interim 与接口累计转写谁更完整显示谁，短结果不覆盖已出文字 */
export function pickLiveTranscript(current: string, next: string): string {
  const a = current.trim(); const b = next.trim();
  return b.length >= a.length ? b : a;
}

/**
 * 转写不必绑当前聊天模型：聊天用 DeepSeek、另配了 Groq/硅基流动时，
 * 自动借带 whisper/ASR 的提供商做实时与整段转写。找不到才用当前 slot
 *（后端还会按 OpenAI/Groq/硅基流动地址给默认转写模型）。
 */
export function pickTranscribeSlot(
  models: { id: string; name?: string; providerId?: string; model?: string }[],
  currentSlot?: string | null,
): string {
  const currentProvider = (currentSlot ?? '').split(' / ')[0];
  const isStt = (m: { name?: string; model?: string }) =>
    /whisper|transcribe|asr|paraformer|sensevoice|funasr/i
      .test(`${m.model ?? ''} ${m.name ?? ''}`);
  const explicit = models.filter(isStt);
  const same = explicit.find((m) => m.providerId === currentProvider);
  if (same) return same.id;
  if (explicit[0]) return explicit[0].id;
  const known = models.find((m) =>
    /^(openai|groq|siliconflow)$/i.test(m.providerId ?? ''));
  return known?.id ?? currentSlot ?? '';
}

export interface VoiceInput {
  recording: boolean;
  /** 停止后转写接口处理中（波形区显示「转写中…」） */
  transcribing: boolean;
  liveText: string;
  elapsed: number;
  analyserRef: React.RefObject<AnalyserNode | null>;
  /** 转写失败且录音还在：重试条文案，null=不显示 */
  retryText: string | null;
  retry: () => void;
  /** 清掉转写重试条与保留录音（发送成功后用，不动正在录的） */
  clearRetry: () => void;
  toggle: () => void;
  /** 取消录音并丢弃（切对话用，结果不串话） */
  cancel: () => void;
}

export function useVoiceInput(args: {
  /** 输入框现有文字（录音开始时快照由 Composer 传入的 base 由 onLiveText 拼接） */
  onLiveText: (text: string) => void;
  onNotice: (text: string) => void;
  /** 转写接口参数：当前模型 slot / 会话 / 上下文（标题+最近消息） */
  slot?: string | null;
  sessionId?: string | null;
  context?: string;
  /** 本地服务是否在线（离线不走转写接口，直接浏览器识别） */
  online?: boolean;
}): VoiceInput {
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [liveText, setLiveText] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [retryText, setRetryText] = useState<string | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const stateRef = useRef<'idle' | 'starting' | 'recording' | 'stopping'>('idle');
  const streamRef = useRef<MediaStream | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const mediaRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number>(0);
  const browserFinalRef = useRef('');
  const srFailedRef = useRef('');
  const lastBlobRef = useRef<Blob | null>(null);
  const mountedRef = useRef(true);
  const cancelStartRef = useRef(false);
  const transcribingRef = useRef(false);
  const discardRef = useRef(false);
  // 录音/转写代次：start/cancel/卸载递增。转写是异步的，cancel 后
  // 旧代次结果回来必须丢弃，绝不写进（可能已切走的）输入框
  const genRef = useRef(0);
  const chunksBytesRef = useRef(0);
  const srRestartsRef = useRef(0);
  const srBaseRef = useRef('');
  const srEndResolveRef = useRef<(() => void) | null>(null);
  const liveTimerRef = useRef<number>(0);
  const liveBusyRef = useRef(false);
  const liveDisabledRef = useRef(false);
  const liveFailuresRef = useRef(0);
  const liveSeqRef = useRef(0);
  const liveLastBytesRef = useRef(0);
  const liveVendorRef = useRef('');
  const browserLiveRef = useRef('');
  const cbRef = useRef(args);
  cbRef.current = args;

  const cleanup = useCallback(() => {
    window.clearInterval(timerRef.current);
    window.clearInterval(liveTimerRef.current);
    liveSeqRef.current++;
    liveBusyRef.current = false;
    srEndResolveRef.current?.();
    srEndResolveRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    ctxRef.current?.close().catch(() => {});
    ctxRef.current = null;
    analyserRef.current = null;
    recRef.current = null;
    mediaRef.current = null;
    stateRef.current = 'idle';
    setRecording(false);
    setLiveText('');
    setElapsed(0);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      genRef.current++;
      cancelStartRef.current = true;
      try { recRef.current?.stop(); } catch { /* 已停 */ }
      try {
        if (mediaRef.current && mediaRef.current.state !== 'inactive') {
          mediaRef.current.onstop = null;
          mediaRef.current.stop();
        }
      } catch { /* 已停 */ }
      cleanup();
    };
  }, [cleanup]);

  /** 录音结束：转写接口优先，失败回退浏览器识别+纠错，录音保留可重试 */
  const finishWithBlob = useCallback(async (blob: Blob, gen = genRef.current) => {
    const stale = () => gen !== genRef.current;
    // 过期代次（cancel 后旧 onstop 迟到）：直接丢，不 cleanup 新录音
    if (stale()) return;
    if (discardRef.current) { discardRef.current = false; cleanup(); return; }
    // 等浏览器识别把最后一句 final 送到再读（rec.stop 是异步的，
    // 立刻读 browserFinal 会丢尾句）；最多等 600ms 不吊死
    if (srEndResolveRef.current) {
      await Promise.race([
        new Promise<void>((r) => {
          const prev = srEndResolveRef.current;
          srEndResolveRef.current = () => { prev?.(); r(); };
        }),
        new Promise<void>((r) => setTimeout(r, 600)),
      ]);
      // 等尾句期间被 cancel/切对话：整段丢弃（cancel 已清理，
      // 这里再 cleanup 会误杀新开的录音）
      if (stale() || discardRef.current) { discardRef.current = false; return; }
    }
    lastBlobRef.current = blob.size > 0 ? blob : null;
    // 整段转写失败时，录音中已经实时出的字也不能丢
    const hadBrowser = pickLiveTranscript(
      browserFinalRef.current, liveVendorRef.current);
    const a = cbRef.current;
    cleanup();
    if (!mountedRef.current) return;
    if (a.online && blob.size > 0) {
      transcribingRef.current = true;
      setTranscribing(true);
      setLiveText('转写中…');
      try {
        const d = await transcribeAudio(
          blob, a.slot ?? '', a.sessionId ?? '', a.context ?? '');
        if (stale()) return;
        if (!d.text.trim()) throw new Error('转写没识别出文字');
        a.onLiveText(d.text);
        a.onNotice(`转写完成（${d.model}，已带上下文热词${
          d.fixes?.length ? `，纠正 ${d.fixes.join('、')}` : ''}）`);
        lastBlobRef.current = null;
        setRetryText(null);
        return;
      } catch (e) {
        if (stale()) return;
        const msg = e instanceof Error ? e.message : String(e);
        if (hadBrowser) {
          let text = correctLocal(hadBrowser);
          try {
            text = await correctVoiceText({
              text, sessionId: a.sessionId, context: a.context,
            });
          } catch { /* 纠错接口没通就用本地词表结果 */ }
          if (stale()) return;
          a.onLiveText(text);
          a.onNotice(`整段转写没通（${msg}），已保留实时识别文字并按上下文词表纠错`);
          setRetryText('想要更准可重试转写接口。录音还在，可重试。');
          return;
        }
        setRetryText(`${msg} 录音还在，可重试。`);
        return;
      } finally {
        // 过期代次不许清新一代的转写状态（cancel 已重置旧状态）
        if (!stale()) {
          transcribingRef.current = false;
          if (mountedRef.current) {
            setTranscribing(false);
            setLiveText('');
          }
        }
      }
    }
    if (hadBrowser) a.onLiveText(correctLocal(hadBrowser));
    else {
      a.onNotice(
        blob.size > 0 && blob.size < 1024
          ? '录音太短没录到声音，按住说完再停一次'
          : srFailedRef.current === 'network' || srFailedRef.current === 'service-not-allowed'
            ? '语音识别服务连不上（浏览器识别走厂商服务器、需要联网）。在设置→模型添加带转写（whisper）的提供商后，录音可走转写接口'
            : '没识别到文字，靠近麦克风再试一次');
    }
  }, [cleanup]);

  const stop = useCallback(() => {
    if (stateRef.current !== 'recording') return;
    const gen = genRef.current;
    stateRef.current = 'stopping';
    window.clearInterval(liveTimerRef.current);
    liveSeqRef.current++;
    liveBusyRef.current = false;
    setLiveText('识别中…');
    // 浏览器识别尾句等待句柄：onend 时 resolve（finishWithBlob 等它）
    if (recRef.current) {
      srEndResolveRef.current = () => {};
      try { recRef.current.stop(); } catch { srEndResolveRef.current = null; }
    }
    const media = mediaRef.current;
    if (media && media.state !== 'inactive') {
      media.onstop = () => void finishWithBlob(
        new Blob(chunksRef.current, { type: media.mimeType || 'audio/webm' }), gen);
      try { media.stop(); } catch {
        void finishWithBlob(new Blob(chunksRef.current, { type: 'audio/webm' }), gen);
      }
    } else {
      void finishWithBlob(new Blob([], { type: 'audio/webm' }), gen);
    }
  }, [finishWithBlob]);

  const start = useCallback(async () => {
    if (transcribingRef.current) {
      cbRef.current.onNotice('上一段还在转写，等它出字再录下一段');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      cbRef.current.onNotice('当前环境拿不到麦克风，可先用输入法自带语音输入');
      return;
    }
    stateRef.current = 'starting';
    cancelStartRef.current = false;
    // 上一轮 cancel 留下的丢弃标记不能带进新录音（否则录完被吞）
    discardRef.current = false;
    const gen = ++genRef.current;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      stateRef.current = 'idle';
      if (!mountedRef.current) return;
      const name = (e as { name?: string })?.name;
      cbRef.current.onNotice(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? '麦克风没授权，在系统设置里允许忆链使用麦克风'
          : name === 'NotFoundError' || name === 'OverconstrainedError'
            ? '没找到麦克风设备，插上耳机/麦克风再试'
            : name === 'NotReadableError' || name === 'AbortError'
              ? '麦克风被其他软件占着，关掉占用它的软件再试'
              : `麦克风打开失败：${(e as Error)?.message ?? e}`);
      return;
    }
    // 等授权期间用户又点了停止/组件已卸载：立刻关流，不偷偷开录
    if (cancelStartRef.current || !mountedRef.current) {
      stream.getTracks().forEach((t) => t.stop());
      stateRef.current = 'idle';
      if (mountedRef.current) cbRef.current.onNotice('已取消录音');
      return;
    }
    streamRef.current = stream;
    browserFinalRef.current = '';
    browserLiveRef.current = '';
    liveVendorRef.current = '';
    liveBusyRef.current = false;
    liveDisabledRef.current = false;
    liveFailuresRef.current = 0;
    liveLastBytesRef.current = 0;
    liveSeqRef.current++;
    srFailedRef.current = '';
    srRestartsRef.current = 0;
    srBaseRef.current = '';
    chunksRef.current = [];
    chunksBytesRef.current = 0;
    setRetryText(null);
    setLiveText('正在听，实时转写中…');
    setElapsed(0);
    const t0 = Date.now();
    timerRef.current = window.setInterval(() => {
      const sec = Math.floor((Date.now() - t0) / 1000);
      setElapsed(sec);
      if (sec >= VOICE_MAX_SECONDS && stateRef.current === 'recording') {
        cbRef.current.onNotice(
          `录音到 ${VOICE_MAX_SECONDS} 秒上限，已自动停止转写`);
        stop();
      }
    }, 250);
    try {
      const ctx = new AudioContext();
      ctxRef.current = ctx;
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      ctx.createMediaStreamSource(stream).connect(analyser);
      analyserRef.current = analyser;
    } catch { analyserRef.current = null; }
    // 并行存音频：停止后送转写接口（浏览器识别只是实时预览+回退）
    try {
      const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4']
        .find((m) => typeof MediaRecorder !== 'undefined'
          && MediaRecorder.isTypeSupported?.(m));
      const media = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
      media.ondataavailable = (e) => {
        if (e.data && e.data.size) {
          chunksRef.current.push(e.data);
          chunksBytesRef.current += e.data.size;
          if (chunksBytesRef.current > VOICE_MAX_BYTES
            && stateRef.current === 'recording') {
            cbRef.current.onNotice('录音文件太大了，已自动停止转写');
            stop();
          }
        }
      };
      media.start(250);
      mediaRef.current = media;
    } catch { mediaRef.current = null; }
    // 实时转写：不依赖 WebView2 的 SpeechRecognition。MediaRecorder
    // 从头累计的 WebM 可直接送转写；请求串行，旧结果/停录后结果丢弃。
    const runLiveTranscribe = () => {
      const a = cbRef.current;
      if (!shouldLiveTranscribe({
        online: a.online, recording: stateRef.current === 'recording',
        busy: liveBusyRef.current, disabled: liveDisabledRef.current,
        bytes: chunksBytesRef.current, lastBytes: liveLastBytesRef.current,
      })) return;
      const seq = ++liveSeqRef.current;
      const bytes = chunksBytesRef.current;
      liveLastBytesRef.current = bytes;
      liveBusyRef.current = true;
      const blob = new Blob(chunksRef.current, {
        type: mediaRef.current?.mimeType || 'audio/webm',
      });
      transcribeAudio(blob, a.slot ?? '', a.sessionId ?? '', a.context ?? '',
        { timeoutMs: 15_000 })
        .then((d) => {
          if (seq !== liveSeqRef.current || gen !== genRef.current
            || stateRef.current !== 'recording') return;
          liveFailuresRef.current = 0;
          const text = correctLocal(d.text.trim());
          if (!text) return;
          liveVendorRef.current = text;
          const show = pickLiveTranscript(browserLiveRef.current, text);
          setLiveText(show);
          cbRef.current.onLiveText(show);
        })
        .catch((e: unknown) => {
          // 开头停顿的空结果不算接口故障，不关停实时转写
          if (e instanceof Error && e.message.includes('没识别出文字')) return;
          if (seq !== liveSeqRef.current || gen !== genRef.current
            || stateRef.current !== 'recording') return;
          liveFailuresRef.current += 1;
          // 没配转写模型/接口不通时别每秒打一次；浏览器识别若可用
          // 仍继续实时出字，停录后整段转写与重试也照常。
          if (liveFailuresRef.current >= 2) {
            liveDisabledRef.current = true;
            if (!browserLiveRef.current && !liveVendorRef.current) {
              setLiveText('实时转写接口未接通，停止后整段转写…');
            }
          }
        })
        .finally(() => {
          if (seq === liveSeqRef.current) liveBusyRef.current = false;
        });
    };
    window.clearInterval(liveTimerRef.current);
    liveTimerRef.current = window.setInterval(
      runLiveTranscribe, VOICE_LIVE_INTERVAL_MS);
    const Ctor = recognitionCtor();
    if (Ctor) {
      const rec = new Ctor();
      rec.lang = 'zh-CN';
      rec.interimResults = true;
      rec.continuous = true;
      rec.onresult = (e) => {
        if (gen !== genRef.current) return;
        let fin = ''; let mid = '';
        for (let i = 0; i < e.results.length; i++) {
          if (e.results[i].isFinal) fin += e.results[i][0].transcript;
          else mid += e.results[i][0].transcript;
        }
        // 识别重启后 results 从零计：拼上重启前已确认的文本
        browserFinalRef.current = srBaseRef.current + fin;
        browserLiveRef.current = (browserFinalRef.current + mid).trim();
        const show = pickLiveTranscript(
          liveVendorRef.current, browserLiveRef.current);
        if (show) {
          setLiveText(show);
          cbRef.current.onLiveText(show);
        }
      };
      rec.onerror = (e) => {
        if (gen !== genRef.current) return;
        // 连不上不中断录音，停止后走转写接口/重试（单文件 v53）
        srFailedRef.current = e.error;
        if (e.error === 'not-allowed' || e.error === 'audio-capture') {
          cbRef.current.onNotice(
            e.error === 'not-allowed'
              ? '浏览器语音识别没授权，已停止录音'
              : '麦克风采集不到声音，已停止录音，检查麦克风再试');
          stop();
        }
      };
      rec.onend = () => {
        srEndResolveRef.current?.();
        srEndResolveRef.current = null;
        // Chrome 静默一段时间会自己结束识别：还在录就重启，
        // 否则实时预览和浏览器回退文本冻在半句。致命错误不重启
        // 防死循环，重启次数有上限。
        if (stateRef.current === 'recording'
          && !['network', 'service-not-allowed', 'not-allowed',
            'audio-capture'].includes(srFailedRef.current)
          && srRestartsRef.current < 20) {
          srRestartsRef.current += 1;
          srBaseRef.current = browserFinalRef.current;
          setTimeout(() => {
            if (stateRef.current !== 'recording') return;
            try { rec.start(); } catch { srFailedRef.current = 'start-failed'; }
          }, 300);
        }
      };
      recRef.current = rec;
      try { rec.start(); } catch { srFailedRef.current = 'start-failed'; }
    } else {
      srFailedRef.current = 'unsupported';
    }
    stateRef.current = 'recording';
    setRecording(true);
  }, [stop]);

  const toggle = useCallback(() => {
    if (stateRef.current === 'idle') { void start(); return; }
    if (stateRef.current === 'starting') {
      // 授权等待中再点 = 取消，授权回来立刻关流（start 里处理）
      cancelStartRef.current = true;
      return;
    }
    if (stateRef.current === 'stopping' || transcribingRef.current) {
      cbRef.current.onNotice('正在转写，等出字后再录');
      return;
    }
    stop();
  }, [start, stop]);

  // Esc 停止录音（单文件同口径）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && stateRef.current === 'recording') stop();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [stop]);

  const retry = useCallback(() => {
    const blob = lastBlobRef.current;
    if (!blob || transcribingRef.current
      || stateRef.current !== 'idle') return;
    setRetryText(null);
    const a = cbRef.current;
    const gen = genRef.current;
    transcribingRef.current = true;
    setTranscribing(true);
    transcribeAudio(blob, a.slot ?? '', a.sessionId ?? '', a.context ?? '')
      .then((d) => {
        if (gen !== genRef.current) return;
        if (!d.text.trim()) throw new Error('转写没识别出文字');
        a.onLiveText(d.text);
        a.onNotice(`转写完成（${d.model}，已带上下文热词）`);
        lastBlobRef.current = null;
      })
      .catch((e: unknown) => {
        if (gen !== genRef.current) return;
        setRetryText(`${e instanceof Error ? e.message : String(e)} 录音还在，可重试。`);
      })
      .finally(() => {
        if (gen !== genRef.current) return;
        transcribingRef.current = false;
        if (mountedRef.current) setTranscribing(false);
      });
  }, []);

  // 切对话/关面板时取消：丢弃录音不转写，结果绝不串到别的对话
  const clearRetry = useCallback(() => {
    lastBlobRef.current = null;
    setRetryText(null);
  }, []);

  const cancel = useCallback(() => {
    // 代次递增作废在途转写/识别结果，回来也不写输入框
    genRef.current++;
    discardRef.current = true;
    cancelStartRef.current = true;
    lastBlobRef.current = null;
    setRetryText(null);
    transcribingRef.current = false;
    setTranscribing(false);
    try { recRef.current?.stop(); } catch { /* 已停 */ }
    try {
      if (mediaRef.current && mediaRef.current.state !== 'inactive') {
        mediaRef.current.onstop = null;
        mediaRef.current.stop();
      }
    } catch { /* 已停 */ }
    cleanup();
  }, [cleanup]);

  return {
    recording, transcribing, liveText, elapsed, analyserRef,
    retryText, retry, clearRetry, toggle, cancel,
  };
}

// 上下文偏置转写：录音音频送 sidecar，带当前对话/记忆热词 prompt
// 走厂商 /audio/transcriptions；无转写接口时抛人话错误，调用方回退
// 浏览器识别结果。Rust 侧同口径逻辑在 crates/memchain-model/src/voice.rs。
export interface TranscribeResult {
  text: string; model: string; hotwords: string[]; fixes: string[];
}
export async function transcribeAudio(
  blob: Blob, slot: string, sessionId: string, context: string,
  options?: { timeoutMs?: number },
): Promise<TranscribeResult> {
  if (blob.size === 0) throw new Error('没有录音数据，再录一次');
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 32768)
    bin += String.fromCharCode(...buf.subarray(i, i + 32768));
  let r: Response;
  // 转写超时兜底：厂商接口挂住时不能无限转圈（录音保留可重试）
  const ctl = new AbortController();
  const timeoutMs = options?.timeoutMs ?? 190_000;
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    r = await fetch('/api/voice/transcribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
      body: JSON.stringify({
        audioBase64: btoa(bin), mime: blob.type, slot, sessionId, context,
      }),
      signal: ctl.signal,
    });
  } catch (e) {
    if ((e as { name?: string })?.name === 'AbortError') {
      throw new Error(timeoutMs >= 60_000
        ? '转写等太久没回来（超过约 3 分钟），录音还在，可重试'
        : '实时转写等太久没回来');
    }
    // 不把裸 "Failed to fetch" 甩给用户
    throw new Error('连不上本地服务，转写没送出去');
  } finally {
    clearTimeout(timer);
  }
  const text = await r.text().catch(() => '');
  let d: Record<string, unknown> | null = null;
  try { d = JSON.parse(text) as Record<string, unknown>; } catch { d = null; }
  if (!r.ok || !d || d.ok === false) {
    const err = d?.error;
    const hint = (typeof d?.hint === 'string' && d.hint)
      || (typeof err === 'string' && err)
      || (err && typeof err === 'object'
        && typeof (err as Record<string, unknown>).message === 'string'
        ? (err as Record<string, unknown>).message as string : '')
      || (text.trim() && !d ? text.trim().slice(0, 120) : '');
    throw new Error(hint || `转写失败（${r.status}）`);
  }
  const out = d as unknown as TranscribeResult;
  if (!out.text?.trim()) throw new Error('转写没识别出文字，靠近麦克风再试');
  return out;
}
