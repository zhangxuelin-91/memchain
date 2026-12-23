// 语音输入（单文件 v51+v53 同口径）：
// getUserMedia 真录音 + WebAudio Analyser 实时波形；录音同时 MediaRecorder
// 存音频，停止后优先厂商转写接口带上下文热词 prompt（当前对话+记忆关键词），
// 无接口/连不上回退浏览器识别结果并词表纠错；浏览器识别 network 错误不
// 中断录音；转写失败录音保留可重试。无权限如实报错，不假装在录。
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
  toggle: () => void;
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
  const cbRef = useRef(args);
  cbRef.current = args;

  const cleanup = useCallback(() => {
    window.clearInterval(timerRef.current);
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

  useEffect(() => () => {
    try { recRef.current?.stop(); } catch { /* 已停 */ }
    cleanup();
  }, [cleanup]);

  /** 录音结束：转写接口优先，失败回退浏览器识别+纠错，录音保留可重试 */
  const finishWithBlob = useCallback(async (blob: Blob) => {
    lastBlobRef.current = blob.size > 0 ? blob : null;
    const hadBrowser = browserFinalRef.current.trim();
    const a = cbRef.current;
    cleanup();
    if (a.online && blob.size > 0) {
      setTranscribing(true);
      setLiveText('转写中…');
      try {
        const d = await transcribeAudio(
          blob, a.slot ?? '', a.sessionId ?? '', a.context ?? '');
        a.onLiveText(d.text);
        a.onNotice(`转写完成（${d.model}，已带上下文热词${
          d.fixes?.length ? `，纠正 ${d.fixes.join('、')}` : ''}）`);
        lastBlobRef.current = null;
        setRetryText(null);
        return;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (hadBrowser) {
          let text = correctLocal(hadBrowser);
          try {
            text = await correctVoiceText({
              text, sessionId: a.sessionId, context: a.context,
            });
          } catch { /* 纠错接口没通就用本地词表结果 */ }
          a.onLiveText(text);
          a.onNotice(`转写接口没通（${msg}），已用浏览器识别结果并按上下文词表纠错`);
          setRetryText('想要更准可重试转写接口。录音还在，可重试。');
          return;
        }
        setRetryText(`${msg} 录音还在，可重试。`);
        return;
      } finally {
        setTranscribing(false);
        setLiveText('');
      }
    }
    if (hadBrowser) a.onLiveText(correctLocal(hadBrowser));
    else {
      a.onNotice(
        srFailedRef.current === 'network' || srFailedRef.current === 'service-not-allowed'
          ? '语音识别服务连不上（浏览器识别走厂商服务器、需要联网）。在设置→模型添加带转写（whisper）的提供商后，录音可走转写接口'
          : '没识别到文字，靠近麦克风再试一次');
    }
  }, [cleanup]);

  const stop = useCallback(() => {
    if (stateRef.current !== 'recording') return;
    stateRef.current = 'stopping';
    setLiveText('识别中…');
    try { recRef.current?.stop(); } catch { /* 已停 */ }
    const media = mediaRef.current;
    if (media && media.state !== 'inactive') {
      media.onstop = () => void finishWithBlob(
        new Blob(chunksRef.current, { type: media.mimeType || 'audio/webm' }));
      try { media.stop(); } catch {
        void finishWithBlob(new Blob(chunksRef.current, { type: 'audio/webm' }));
      }
    } else {
      void finishWithBlob(new Blob([], { type: 'audio/webm' }));
    }
  }, [finishWithBlob]);

  const start = useCallback(async () => {
    if (!navigator.mediaDevices?.getUserMedia) {
      cbRef.current.onNotice('当前环境拿不到麦克风，可先用输入法自带语音输入');
      return;
    }
    stateRef.current = 'starting';
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      stateRef.current = 'idle';
      const name = (e as { name?: string })?.name;
      cbRef.current.onNotice(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? '麦克风没授权，在系统设置里允许忆链使用麦克风'
          : name === 'NotFoundError' ? '没找到麦克风设备'
            : `麦克风打开失败：${(e as Error)?.message ?? e}`);
      return;
    }
    streamRef.current = stream;
    browserFinalRef.current = '';
    srFailedRef.current = '';
    chunksRef.current = [];
    setRetryText(null);
    setLiveText('');
    setElapsed(0);
    const t0 = Date.now();
    timerRef.current = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - t0) / 1000)), 250);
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
      const media = new MediaRecorder(stream);
      media.ondataavailable = (e) => {
        if (e.data && e.data.size) chunksRef.current.push(e.data);
      };
      media.start(250);
      mediaRef.current = media;
    } catch { mediaRef.current = null; }
    const Ctor = recognitionCtor();
    if (Ctor) {
      const rec = new Ctor();
      rec.lang = 'zh-CN';
      rec.interimResults = true;
      rec.continuous = true;
      rec.onresult = (e) => {
        let fin = ''; let mid = '';
        for (let i = 0; i < e.results.length; i++) {
          if (e.results[i].isFinal) fin += e.results[i][0].transcript;
          else mid += e.results[i][0].transcript;
        }
        browserFinalRef.current = fin;
        const show = (fin + mid).trim();
        if (show) setLiveText(show);
        cbRef.current.onLiveText(fin + mid);
      };
      rec.onerror = (e) => {
        // 连不上不中断录音，停止后走转写接口/重试（单文件 v53）
        srFailedRef.current = e.error;
        if (e.error === 'not-allowed' || e.error === 'audio-capture') stop();
      };
      rec.onend = () => { /* 录音以 MediaRecorder 为准，识别结束不收尾 */ };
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
    if (!blob) return;
    setRetryText(null);
    const a = cbRef.current;
    setTranscribing(true);
    transcribeAudio(blob, a.slot ?? '', a.sessionId ?? '', a.context ?? '')
      .then((d) => {
        a.onLiveText(d.text);
        a.onNotice(`转写完成（${d.model}，已带上下文热词）`);
        lastBlobRef.current = null;
      })
      .catch((e: unknown) => {
        setRetryText(`${e instanceof Error ? e.message : String(e)} 录音还在，可重试。`);
      })
      .finally(() => setTranscribing(false));
  }, []);

  return {
    recording, transcribing, liveText, elapsed, analyserRef,
    retryText, retry, toggle,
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
): Promise<TranscribeResult> {
  const buf = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < buf.length; i += 32768)
    bin += String.fromCharCode(...buf.subarray(i, i + 32768));
  const r = await fetch('/api/voice/transcribe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
    body: JSON.stringify({
      audioBase64: btoa(bin), mime: blob.type, slot, sessionId, context,
    }),
  });
  const d = await r.json().catch(() => ({}));
  if (!d.ok) throw new Error(d.hint || '转写失败');
  return d as TranscribeResult;
}
