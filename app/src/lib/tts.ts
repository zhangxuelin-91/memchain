// 语音朗读（0.4.60）：系统语音合成兜底（speechSynthesis，无密钥、
// 离线可用、拿不到音频文件）+ 可选 OpenAI 兼容 /audio/speech
// 自定义引擎（硅基流动 CosyVoice 等，用户自填地址/模型/密钥，
// 密钥只存本机 localStorage，绝不进代码/公开仓/热更新包/配置导出）。
// 唱歌原调不在此列：TTS 变调不是唱歌，无简谱/MIDI/原曲不假唱。
export interface TtsCustom {
  endpoint: string; model: string; voice: string; apiKey: string;
}
const CUSTOM_KEY = 'memchain-tts-custom-v1';
export function loadTtsCustom(): TtsCustom {
  try {
    const v = JSON.parse(localStorage.getItem(CUSTOM_KEY) || '{}');
    return {
      endpoint: String(v.endpoint ?? ''), model: String(v.model ?? ''),
      voice: String(v.voice ?? ''), apiKey: String(v.apiKey ?? ''),
    };
  } catch { return { endpoint: '', model: '', voice: '', apiKey: '' }; }
}
export function saveTtsCustom(v: TtsCustom): void {
  try { localStorage.setItem(CUSTOM_KEY, JSON.stringify(v)); } catch { /* 本机存不下则本次会话外不保留 */ }
}

/** 朗读前清洗：剥 Markdown/代码块/链接/交付标记，长文按句切分排队，
 * 防网络音色长文截断，也防把标记符号念出来。 */
export function ttsChunks(text: string): string[] {
  const clean = text
    .replace(/```[\s\S]*?```/g, '（代码块略）')
    .replace(/【(?:附件|引用|图片附件|询问答案数据)[^】]*】/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '链接')
    .replace(/[#>*_`|~-]{1,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return [];
  const parts = clean.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) ?? [clean];
  const out: string[] = [];
  for (const p of parts) {
    const s = p.trim();
    if (!s) continue;
    if (s.length <= 180) { out.push(s); continue; }
    for (let i = 0; i < s.length; i += 180) out.push(s.slice(i, i + 180));
  }
  return out;
}

export interface SpeakOpts {
  voiceURI?: string; rate?: number; pitch?: number;
  onDone?: () => void; onError?: (msg: string) => void;
}

let currentAudio: HTMLAudioElement | null = null;
let speakSeq = 0;

export function stopSpeaking(): void {
  speakSeq += 1;
  try { window.speechSynthesis?.cancel(); } catch { /* 无合成引擎 */ }
  if (currentAudio) { currentAudio.pause(); currentAudio = null; }
}
export function isSpeaking(): boolean {
  return !!currentAudio || !!(window.speechSynthesis?.speaking);
}

/** 系统音色列表（中文优先）；Chromium 首次常为空，监听 voiceschanged 补齐 */
export function listSystemVoices(
  cb: (voices: SpeechSynthesisVoice[]) => void,
): () => void {
  const synth = window.speechSynthesis;
  if (!synth) { cb([]); return () => {}; }
  const emit = () => {
    const all = synth.getVoices();
    const zh = all.filter((v) => /^zh/i.test(v.lang));
    cb([...zh, ...all.filter((v) => !/^zh/i.test(v.lang))]);
  };
  emit();
  synth.addEventListener?.('voiceschanged', emit);
  return () => synth.removeEventListener?.('voiceschanged', emit);
}

function speakSystem(text: string, opts: SpeakOpts, seq: number): void {
  const synth = window.speechSynthesis;
  if (!synth) { opts.onError?.('这台设备没有系统语音合成，朗读用不了'); opts.onDone?.(); return; }
  const chunks = ttsChunks(text);
  if (!chunks.length) { opts.onDone?.(); return; }
  const voice = synth.getVoices().find((v) => v.voiceURI === opts.voiceURI)
    ?? synth.getVoices().find((v) => /^zh/i.test(v.lang));
  let left = chunks.length;
  let failed = false;
  for (const c of chunks) {
    const u = new SpeechSynthesisUtterance(c);
    if (voice) u.voice = voice;
    u.lang = voice?.lang ?? 'zh-CN';
    u.rate = Math.min(2, Math.max(0.5, opts.rate ?? 1));
    u.pitch = Math.min(2, Math.max(0.5, opts.pitch ?? 1));
    u.onend = () => { if (seq === speakSeq && --left <= 0) opts.onDone?.(); };
    u.onerror = () => {
      if (seq !== speakSeq || failed) return;
      failed = true;
      opts.onError?.('系统朗读中断了，再点一次朗读试试');
      opts.onDone?.();
    };
    synth.speak(u);
  }
}

/** 朗读一段文字：配了自定义引擎先走它（出真音频），失败回退系统语音并明说 */
export async function speakText(text: string, opts: SpeakOpts = {}): Promise<void> {
  stopSpeaking();
  const seq = ++speakSeq;
  const custom = loadTtsCustom();
  if (custom.endpoint.trim() && custom.model.trim()) {
    try {
      const base = custom.endpoint.trim().replace(/\/+$/, '');
      const url = /\/audio\/speech$/.test(base) ? base : `${base}/audio/speech`;
      const r = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(custom.apiKey ? { authorization: `Bearer ${custom.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: custom.model.trim(),
          voice: custom.voice.trim() || 'alloy',
          input: ttsChunks(text).join('').slice(0, 4000),
        }),
      });
      if (!r.ok) throw new Error(`语音引擎返回 ${r.status}`);
      const blob = await r.blob();
      if (seq !== speakSeq) return;
      const audio = new Audio(URL.createObjectURL(blob));
      currentAudio = audio;
      audio.onended = () => {
        URL.revokeObjectURL(audio.src);
        if (currentAudio === audio) currentAudio = null;
        if (seq === speakSeq) opts.onDone?.();
      };
      audio.onerror = () => { if (seq === speakSeq) { opts.onError?.('语音播放失败'); opts.onDone?.(); } };
      await audio.play();
      return;
    } catch (e) {
      if (seq !== speakSeq) return;
      opts.onError?.(`自定义语音引擎没连上（${e instanceof Error ? e.message : String(e)}），已改用系统语音朗读`);
    }
  }
  speakSystem(text, opts, seq);
}
