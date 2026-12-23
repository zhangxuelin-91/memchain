// 语音输入录音态（与单文件 v51 同口径）：
// getUserMedia 真录音 + WebAudio Analyser 实时波形数据；
// webkitSpeechRecognition zh-CN 实时 interim，停止后文字填入输入框。
// 无权限/识别不可用如实报错并恢复界面，不假装在录。
import { useCallback, useEffect, useRef, useState } from 'react';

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

const ERROR_TEXT: Record<string, string> = {
  'not-allowed': '麦克风没授权，在系统设置里允许忆链使用麦克风',
  'no-speech': '没听到声音，靠近麦克风再试一次',
  'audio-capture': '没找到麦克风设备',
  network: '语音识别服务连不上（识别需要联网），检查网络或改打字',
  'service-not-allowed': '当前环境不允许语音识别服务，可用输入法自带语音输入',
};

function recognitionCtor(): (new () => SpeechRecognitionLike) | null {
  const w = window as unknown as Record<string, unknown>;
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return typeof ctor === 'function'
    ? (ctor as new () => SpeechRecognitionLike) : null;
}

export interface VoiceInput {
  recording: boolean;
  liveText: string;
  elapsed: number;
  analyserRef: React.RefObject<AnalyserNode | null>;
  toggle: () => void;
}

export function useVoiceInput(args: {
  onLiveText: (text: string) => void;
  onNotice: (text: string) => void;
}): VoiceInput {
  const [recording, setRecording] = useState(false);
  const [liveText, setLiveText] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const stateRef = useRef<'idle' | 'starting' | 'recording' | 'stopping'>('idle');
  const streamRef = useRef<MediaStream | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const timerRef = useRef<number>(0);
  const gotTextRef = useRef(false);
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
    stateRef.current = 'idle';
    setRecording(false);
    setLiveText('');
    setElapsed(0);
  }, []);

  const finish = useCallback((notice?: string) => {
    const had = gotTextRef.current;
    cleanup();
    if (notice) cbRef.current.onNotice(notice);
    else if (!had) cbRef.current.onNotice('没识别到文字，靠近麦克风再试一次');
  }, [cleanup]);

  useEffect(() => () => { recRef.current?.stop(); cleanup(); }, [cleanup]);

  const start = useCallback(async () => {
    const Ctor = recognitionCtor();
    if (!Ctor) {
      cbRef.current.onNotice(
        '当前环境不支持语音识别。软件版 WebView2 的语音识别依赖系统组件、可能不可用，可先用输入法自带语音输入');
      return;
    }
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
    gotTextRef.current = false;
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
      const show = (fin + mid).trim();
      if (show) { gotTextRef.current = true; setLiveText(show); }
      cbRef.current.onLiveText(fin + mid);
    };
    rec.onerror = (e) => {
      if (stateRef.current === 'stopping' && e.error === 'aborted') return;
      finish(ERROR_TEXT[e.error] ?? `语音识别失败：${e.error}`);
    };
    rec.onend = () => {
      if (stateRef.current === 'recording' || stateRef.current === 'stopping') finish();
    };
    recRef.current = rec;
    stateRef.current = 'recording';
    setRecording(true);
    try { rec.start(); } catch { finish('语音识别启动失败，再点一次试试'); }
  }, [finish]);

  const toggle = useCallback(() => {
    if (stateRef.current === 'idle') { void start(); return; }
    if (stateRef.current !== 'recording') return;
    stateRef.current = 'stopping';
    try { recRef.current?.stop(); } catch { finish(); return; }
    window.setTimeout(() => {
      if (stateRef.current === 'stopping') finish();
    }, 2000);
  }, [start, finish]);

  return { recording, liveText, elapsed, analyserRef, toggle };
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
