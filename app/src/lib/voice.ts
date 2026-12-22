// 语音输入：Web Speech API 中文识别（与单文件 v46 同口径）。
// 环境不支持/没授权/识别服务连不上时如实报错并引导用输入法语音，
// 不假装在录。识别文字回调给输入框追加，不自动发送。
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
  aborted: '语音输入已停止',
};

function recognitionCtor(): (new () => SpeechRecognitionLike) | null {
  const w = window as unknown as Record<string, unknown>;
  const ctor = w.SpeechRecognition ?? w.webkitSpeechRecognition;
  return typeof ctor === 'function'
    ? (ctor as new () => SpeechRecognitionLike) : null;
}

export function useVoiceInput(args: {
  /** 识别出的最终文字（追加进输入框） */
  onText: (text: string) => void;
  onNotice: (text: string) => void;
}): { recording: boolean; toggle: () => void } {
  const [recording, setRecording] = useState(false);
  const recRef = useRef<SpeechRecognitionLike | null>(null);
  const cbRef = useRef(args);
  cbRef.current = args;

  useEffect(() => () => { recRef.current?.stop(); }, []);

  const toggle = useCallback(() => {
    if (recRef.current) {
      recRef.current.stop();
      return;
    }
    const Ctor = recognitionCtor();
    if (!Ctor) {
      cbRef.current.onNotice(
        '当前环境不支持语音识别。软件版 WebView2 的语音识别依赖系统组件、可能不可用，可先用输入法自带语音输入');
      return;
    }
    const rec = new Ctor();
    rec.lang = 'zh-CN';
    rec.interimResults = false;
    rec.continuous = false;
    rec.onresult = (e) => {
      let text = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) text += e.results[i][0].transcript;
      }
      if (text.trim()) cbRef.current.onText(text.trim());
    };
    rec.onerror = (e) => {
      if (e.error !== 'aborted') {
        cbRef.current.onNotice(ERROR_TEXT[e.error] ?? `语音识别失败：${e.error}`);
      }
    };
    rec.onend = () => {
      recRef.current = null;
      setRecording(false);
    };
    try {
      rec.start();
      recRef.current = rec;
      setRecording(true);
      cbRef.current.onNotice('识别中…说完再点麦克风停止，文字会填入输入框');
    } catch {
      cbRef.current.onNotice('语音识别启动失败，再点一次试试');
    }
  }, []);

  return { recording, toggle };
}
