// 原调唱歌链路（分片 B）：无乐谱不假唱。
// - 简谱文本 / MIDI 文件真解析成音符序列（音高/起止/歌词）；
// - 无真歌声合成（SVS）引擎时，按谱合成「哼唱」WAV 诚实降级：
// 音高节奏严格按谱，但音色是合成音、没有歌词发音，界面必须
// 标注「非真人演唱」，绝不冒充原唱/真人歌声；
// - 真 SVS 走用户自部署引擎配置位（协议见 synthesizeWithSvsEngine
// 注释）：查证结论是 OpenUtau+DiffSinger（本地编辑器+声库）与
// SoulX-Singer（本地权重/GPU）都是本地部署形态，没有可直接填
// 密钥调用的现成云 SVS API，故不内置任何厂商地址冒充连通；
// 另可导出带歌词的 MIDI，导入 OpenUtau 选 DiffSinger 声库渲染
// 真歌声，或喂 SoulX-Singer 的 score 模式。
// 密钥只存本机 localStorage，不进代码/公开仓/配置导出。

export interface ScoreNote {
/** MIDI 音高；null = 休止 */
midi: number | null;
startBeat: number;
beats: number;
startSec: number;
durSec: number;
lyric: string;
}

export interface Score {
title: string;
tempo: number; // BPM（四分音符/分钟），MIDI 变速时为首个速度
source: 'jianpu' | 'midi';
notes: ScoreNote[];
durationSec: number;
}

export interface MidiTrackInfo {
index: number;
name: string;
noteCount: number;
lyricCount: number;
}

export interface MidiParseResult {
score: Score;
tracks: MidiTrackInfo[];
trackIndex: number;
}

/** 简谱调号 → 主音 MIDI（1 所在音高，默认 C4=60 附近取最近） */
export const JIANPU_KEYS: Record<string, number> = {
C: 60, 'C#': 61, Db: 61, D: 62, Eb: 63, E: 64, F: 65,
'F#': 66, Gb: 66, G: 55, Ab: 56, A: 57, Bb: 58, B: 59,
};
const DEGREE_SEMITONES = [0, 0, 2, 4, 5, 7, 9, 11]; // 1..7

function finishScore(
title: string, tempo: number, source: Score['source'],
raw: { midi: number | null; startBeat: number; beats: number;
startSec?: number; durSec?: number; lyric: string}[],
): Score {
const secPerBeat = 60 / tempo;
const notes: ScoreNote[] = raw
.filter((x) => x.beats > 0)
.sort((a, b) => a.startBeat - b.startBeat)
.map((x) => ({
midi: x.midi,
startBeat: x.startBeat,
beats: x.beats,
startSec: x.startSec?? x.startBeat * secPerBeat,
durSec: x.durSec?? x.beats * secPerBeat,
lyric: x.lyric,
}));
const durationSec = notes.reduce(
(m, x) => Math.max(m, x.startSec + x.durSec), 0);
return { title, tempo, source, notes, durationSec};
}

/** 歌词文本切字：中文逐字、英文按词，标点/空白丢弃，`-`/`—` 占一音延音 */
export function splitLyrics(text: string): string[] {
const out: string[] = [];
const cleaned = text.replace(/[，。！？、；：「」『』（）()《》〈〉""''·…]/g, ' ');
for (const tok of cleaned.split(/\s+/)) {
if (!tok) continue;
if (/^[A-Za-z][A-Za-z'-]*$/.test(tok)) { out.push(tok); continue;}
for (const ch of tok) {
if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(ch)) out.push(ch);
else if (ch === '-' || ch === '—' || ch === '~') out.push('-');
}
}
return out;
}

/** 把歌词按顺序对到非休止音符；歌词不够的音符留空（哼唱），多了截断并回报 */
export function applyLyrics(
score: Score, lyricsText: string,
): { score: Score; used: number; leftover: number; unlyriced: number} {
const words = splitLyrics(lyricsText);
let i = 0;
let unlyriced = 0;
const notes = score.notes.map((n) => {
if (n.midi === null) return {...n, lyric: ''};
if (n.lyric && n.lyric!== '-') return n; // MIDI 自带歌词优先
const w = words[i];
if (w === undefined) { unlyriced++; return {...n, lyric: ''};}
i++;
if (w === '-') return {...n, lyric: '-'};
return {...n, lyric: w};
});
return {
score: {...score, notes},
used: i, leftover: words.length - i, unlyriced,
};
}

/**
* 简谱文本解析。支持的写法（界面 placeholder 同步说明）：
* - 头部可写 `1=C`、`1=Bb`、`♩=72` / `tempo=72` / `BPM 72`；
* - 音符 1-7、休止 0，前缀 #/♯ 升、b/♭ 降；
* - 后缀 `'` 高八度（可叠）、`,` 低八度（可叠）；
* - 时值：默认 1 拍；`_` 每加一个减半（5_ 八分、5__ 十六分），
* `.` 附点 ×1.5，独立 `-` 延音一拍（可连写 `5 - -` 或 `5--`）；
* - 小节线 `|`、反复记号、空格、换行忽略；连写 `1235` 也认。
* 解析不出任何音符时抛人话错误，说明缺什么，不猜旋律。
*/
export function parseJianpu(
text: string,
opts: { key?: string; tempo?: number; title?: string} = {},
): Score {
let body = text?? '';
let key = opts.key?? 'C';
let tempo = opts.tempo?? 80;
const keyMatch = body.match(/1\s*=\s*([A-G](?:#|b)?)/);
if (keyMatch && JIANPU_KEYS[keyMatch[1]]!== undefined) {
key = keyMatch[1];
body = body.replace(keyMatch[0], ' ');
}
const tempoMatch = body.match(/(?:♩|tempo|bpm)\s*[=:]?\s*(\d{2,3})/i);
if (tempoMatch) {
tempo = Math.min(240, Math.max(30, Number(tempoMatch[1])));
body = body.replace(tempoMatch[0], ' ');
}
const tonic = JIANPU_KEYS[key]?? 60;
const raw: { midi: number | null; startBeat: number; beats: number;
lyric: string}[] = [];
let beat = 0;
let i = 0;
const chars = [...body];
while (i < chars.length) {
const ch = chars[i];
if (/[\s|‖:：/\\()（）[\]]/.test(ch)) { i++; continue;}
if (ch === '-' || ch === '—') {
// 延音：延长上一个音符一拍；没有上一个音符则当休止一拍
const last = raw[raw.length - 1];
if (last) last.beats += 1;
else raw.push({ midi: null, startBeat: beat, beats: 1, lyric: ''});
beat += 1;
i++;
continue;
}
let accidental = 0;
if (ch === '#' || ch === '♯') { accidental = 1; i++;}
else if (ch === 'b' || ch === '♭') { accidental = -1; i++;}
const degCh = chars[i];
if (degCh === undefined ||!/[0-7]/.test(degCh)) {
// 认不出的字符跳过（歌词/注释混排时不整谱报错），
// 但若全谱无音符会在下面明说
i++;
continue;
}
i++;
const degree = Number(degCh);
let octave = 0;
let halves = 0;
let dotted = false;
while (i < chars.length) {
const m = chars[i];
if (m === "'" || m === '′' || m === '’') { octave++; i++;}
else if (m === ',') { octave--; i++;}
else if (m === '_') { halves++; i++;}
else if (m === '.' &&!dotted) { dotted = true; i++;}
else break;
}
let beats = Math.pow(0.5, halves);
if (dotted) beats *= 1.5;
const midi = degree === 0
? null
: tonic + DEGREE_SEMITONES[degree] + accidental + octave * 12;
raw.push({ midi, startBeat: beat, beats, lyric: ''});
beat += beats;
}
const pitched = raw.filter((x) => x.midi!== null);
if (!pitched.length) {
throw new Error(
'简谱里没解析出音符：请粘贴 1-7 数字简谱（如「1=C ♩=72 | 5 3 2 1 -」），'
+ '或改导入 MIDI 文件。没有乐谱时不会凭歌名猜旋律假唱。');
}
if (raw.length > 4000) {
throw new Error(`简谱音符太多（${raw.length} 个，上限 4000），请只贴要唱的段落`);
}
return finishScore(opts.title?.trim() || '简谱', tempo, 'jianpu', raw);
}

// ---------- MIDI 解析（SMF format 0/1，PPQ 分辨率） ----------

interface RawMidiNote {
midi: number; startTick: number; endTick: number; lyric: string;
}

export function parseMidi(
data: ArrayBuffer, opts: { trackIndex?: number; title?: string} = {},
): MidiParseResult {
const bytes = new Uint8Array(data);
const u32 = (o: number) => ((bytes[o] << 24) | (bytes[o + 1] << 16)
| (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
const u16 = (o: number) => (bytes[o] << 8) | bytes[o + 1];
const tag = (o: number) => String.fromCharCode(
bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
if (bytes.length < 14 || tag(0)!== 'MThd') {
throw new Error('这不是 MIDI 文件（文件头不是 MThd）：请导入.mid/.midi 乐谱文件');
}
const headerLen = u32(4);
const format = u16(8);
const trackCount = u16(10);
const division = u16(12);
if (format === 2) {
throw new Error('MIDI format 2（多段独立序列）不支持，请在编曲软件里另存为 format 0/1');
}
if (division & 0x8000) {
throw new Error('这个 MIDI 用 SMPTE 时间码分辨率，暂不支持，请另存为 PPQ（ticks/拍）分辨率');
}
const ppq = division || 480;
let offset = 8 + headerLen;
const tempoEvents: { tick: number; usPerBeat: number}[] = [];
const tracks: { name: string; notes: RawMidiNote[]}[] = [];

for (let t = 0; t < trackCount && offset + 8 <= bytes.length; t++) {
if (tag(offset)!== 'MTrk') {
// 跳过未知 chunk
offset += 8 + u32(offset + 4);
t--;
continue;
}
const len = u32(offset + 4);
const end = Math.min(bytes.length, offset + 8 + len);
let p = offset + 8;
let tick = 0;
let running = 0;
let name = '';
const notes: RawMidiNote[] = [];
const open = new Map<string, { tick: number; lyric: string}[]>();
const lyrics: { tick: number; text: string}[] = [];
const readVlq = (): number => {
let v = 0;
for (let k = 0; k < 5 && p < end; k++) {
const b = bytes[p++];
v = (v << 7) | (b & 0x7f);
if (!(b & 0x80)) break;
}
return v;
};
const decodeText = (start: number, n: number): string => {
const slice = bytes.subarray(start, start + n);
try {
return new TextDecoder('utf-8').decode(slice).replace(/\0/g, '').trim();
} catch {
return [...slice].map((b) => String.fromCharCode(b)).join('').trim();
}
};
while (p < end) {
tick += readVlq();
if (p >= end) break;
let status = bytes[p];
if (status & 0x80) { p++; running = status;} else status = running;
if (status === 0xff) {
const type = bytes[p++];
const n = readVlq();
if (type === 0x51 && n === 3) {
tempoEvents.push({
tick,
usPerBeat: (bytes[p] << 16) | (bytes[p + 1] << 8) | bytes[p + 2],
});
} else if (type === 0x03 &&!name) {
name = decodeText(p, n);
} else if (type === 0x05) {
const text = decodeText(p, n);
if (text) lyrics.push({ tick, text});
}
p += n;
running = 0;
} else if (status === 0xf0 || status === 0xf7) {
const n = readVlq();
p += n;
running = 0;
} else {
const kind = status & 0xf0;
const channel = status & 0x0f;
const d1 = bytes[p++];
const d2 = (kind === 0xc0 || kind === 0xd0)? 0: bytes[p++];
if (channel === 9) continue; // 鼓轨不算旋律
if (kind === 0x90 && d2 > 0) {
const k = `${channel}:${d1}`;
const lyric = lyrics.find((l) => Math.abs(l.tick - tick) <= ppq / 4)?.text?? '';
(open.get(k)?? open.set(k, []).get(k)!).push({ tick, lyric});
} else if (kind === 0x80 || (kind === 0x90 && d2 === 0)) {
const k = `${channel}:${d1}`;
const stack = open.get(k);
const started = stack?.shift();
if (started && tick > started.tick) {
notes.push({
midi: d1, startTick: started.tick, endTick: tick,
lyric: started.lyric,
});
}
}
}
}
// 未关音符按最后一拍收尾，不丢
for (const [k, stack] of open) {
const midi = Number(k.split(':')[1]);
for (const started of stack) {
notes.push({
midi, startTick: started.tick,
endTick: Math.max(tick, started.tick + ppq / 2),
lyric: started.lyric,
});
}
}
// 歌词事件补对：按 tick 最近的音符（事件可能在音符之后出现）
for (const l of lyrics) {
let best: RawMidiNote | null = null;
let bestDist = Infinity;
for (const note of notes) {
const dist = Math.abs(note.startTick - l.tick);
if (dist < bestDist) { bestDist = dist; best = note;}
}
if (best && bestDist <= ppq / 2 &&!best.lyric) best.lyric = l.text;
}
notes.sort((a, b) => a.startTick - b.startTick || a.midi - b.midi);
tracks.push({ name, notes});
offset = end;
}

const infos: MidiTrackInfo[] = tracks.map((tr, index) => ({
index,
name: tr.name || `轨道 ${index + 1}`,
noteCount: tr.notes.length,
lyricCount: tr.notes.filter((x) => x.lyric).length,
}));
const withNotes = infos.filter((x) => x.noteCount > 0);
if (!withNotes.length) {
throw new Error('这个 MIDI 里没有任何音符（可能只有鼓轨/空轨），换一份带主旋律的 MIDI');
}
let chosen = opts.trackIndex;
if (chosen === undefined ||!tracks[chosen]?.notes.length) {
const vocalNamed = withNotes.find((x) =>
/vocal|melody|lead|sing|主旋律|旋律|歌|人声/i.test(x.name));
// 主旋律通常单音线：按「非和弦音符数」挑，歌词多的优先
const soloScore = (idx: number) => {
const ns = tracks[idx].notes;
const starts = new Map<number, number>();
for (const x of ns) starts.set(x.startTick, (starts.get(x.startTick)?? 0) + 1);
const solo = ns.filter((x) => starts.get(x.startTick) === 1).length;
return solo + infos[idx].lyricCount * 4;
};
chosen = vocalNamed?.index
?? withNotes.reduce((a, b) => (soloScore(b.index) > soloScore(a.index)? b: a)).index;
}

tempoEvents.sort((a, b) => a.tick - b.tick);
if (!tempoEvents.length || tempoEvents[0].tick > 0) {
tempoEvents.unshift({ tick: 0, usPerBeat: 500000}); // 默认 120 BPM
}
const tickToSec = (tick: number): number => {
let sec = 0;
for (let k = 0; k < tempoEvents.length; k++) {
const cur = tempoEvents[k];
const nextTick = tempoEvents[k + 1]?.tick?? Infinity;
const span = Math.min(tick, nextTick) - cur.tick;
if (span <= 0) break;
sec += (span / ppq) * (cur.usPerBeat / 1e6);
if (tick <= nextTick) break;
}
return sec;
};
const firstTempo = Math.round(60e6 / tempoEvents[0].usPerBeat);
const raw = tracks[chosen].notes.slice(0, 8000).map((x) => ({
midi: x.midi,
startBeat: x.startTick / ppq,
beats: Math.max(0.05, (x.endTick - x.startTick) / ppq),
startSec: tickToSec(x.startTick),
durSec: Math.max(0.05, tickToSec(x.endTick) - tickToSec(x.startTick)),
lyric: x.lyric,
}));
const score = finishScore(
opts.title?.trim() || tracks[chosen].name || 'MIDI 乐谱',
firstTempo, 'midi', raw);
return { score, tracks: infos, trackIndex: chosen};
}

/** 缺什么明说：给界面状态行用，逐项列缺口，不含糊 */
export function scoreGaps(score: Score | null, svsConfigured: boolean): string[] {
if (!score) {
return ['缺乐谱：粘贴简谱或导入 MIDI 后才能按原调唱；没有乐谱不会凭歌名猜旋律'];
}
const gaps: string[] = [];
const pitched = score.notes.filter((x) => x.midi!== null);
const lyriced = pitched.filter((x) => x.lyric && x.lyric!== '-');
if (!lyriced.length) {
gaps.push('缺歌词：现在只能按谱哼唱；把歌词贴进来会对到每个音符上');
} else if (lyriced.length < pitched.length) {
gaps.push(`歌词只对上 ${lyriced.length}/${pitched.length} 个音符，其余音符只能哼`);
}
if (!svsConfigured) {
gaps.push('缺真歌声合成引擎：本机只能按谱合成哼唱音色（非真人演唱、无歌词发音）；'
+ '配自部署 SVS 引擎，或导出 MIDI 到 OpenUtau+DiffSinger 声库渲染真歌声');
}
return gaps;
}

export function scoreSummary(score: Score): string {
const pitched = score.notes.filter((x) => x.midi!== null);
const lyriced = pitched.filter((x) => x.lyric && x.lyric!== '-').length;
const lo = Math.min(...pitched.map((x) => x.midi as number));
const hi = Math.max(...pitched.map((x) => x.midi as number));
const name = (m: number) => `${['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'][m % 12]}${Math.floor(m / 12) - 1}`;
return `${score.title}：${pitched.length} 个音符，音域 ${name(lo)}–${name(hi)}，`
+ `速度 ♩=${score.tempo}，时长约 ${score.durationSec.toFixed(1)} 秒，`
+ `已对歌词 ${lyriced} 个音`;
}

// ---------- 按谱哼唱合成（诚实降级，非真人） ----------

export type HumTimbre = 'bright' | 'warm' | 'soft' | 'pure';
export const HUM_TIMBRES: { id: HumTimbre; label: string}[] = [
{ id: 'bright', label: '清亮合成音（女声感·非真人）'},
{ id: 'warm', label: '温暖合成音（男声感·非真人）'},
{ id: 'soft', label: '柔和合成音（童声感·非真人）'},
{ id: 'pure', label: '纯音（校音用）'},
];

const TIMBRE_FORMANTS: Record<HumTimbre, { formants: [number, number][]; breath: number}> = {
// 共振峰近似「啊/哼」元音，只求听感像哼唱，不冒充人声
bright: { formants: [[900, 1], [1400, 0.6], [2600, 0.3]], breath: 0.012},
warm: { formants: [[650, 1], [1100, 0.55], [2400, 0.22]], breath: 0.008},
soft: { formants: [[1000, 1], [1800, 0.5], [3200, 0.25]], breath: 0.015},
pure: { formants: [[0, 1]], breath: 0},
};

/**
* 按谱渲染哼唱 WAV（16-bit PCM 单声道）。音高/节奏严格按谱，
* 带颤音与滑音衔接；无歌词发音——这是降级，调用方必须标注。
*/
export function renderHumWav(
score: Score, timbre: HumTimbre = 'bright', sampleRate = 22050,
): Blob {
const totalSec = Math.min(score.durationSec + 0.4, 600);
const total = Math.ceil(totalSec * sampleRate);
const pcm = new Float32Array(total);
const { formants, breath} = TIMBRE_FORMANTS[timbre];
const pitched = score.notes.filter((x) => x.midi!== null);
let seed = 1234567;
const noise = () => {
seed = (seed * 1103515245 + 12345) & 0x7fffffff;
return seed / 0x40000000 - 1;
};
pitched.forEach((note, idx) => {
const f0 = 440 * Math.pow(2, ((note.midi as number) - 69) / 12);
const prev = pitched[idx - 1];
const prevF0 = prev && Math.abs(note.startSec - (prev.startSec + prev.durSec)) < 0.05
? 440 * Math.pow(2, ((prev.midi as number) - 69) / 12)
: f0;
const start = Math.floor(note.startSec * sampleRate);
const dur = Math.max(1, Math.floor(note.durSec * sampleRate));
// 谐波幅度按共振峰整形
const harmonics: { mult: number; amp: number}[] = [];
for (let h = 1; h <= 24; h++) {
const f = f0 * h;
if (f > sampleRate / 2 - 200) break;
let amp = 1 / h;
if (formants[0][0] > 0) {
let shape = 0.08;
for (const [fc, w] of formants) {
const d = Math.log2(f / fc);
shape += w * Math.exp(-d * d * 6);
}
amp *= shape;
}
harmonics.push({ mult: h, amp});
}
const norm = harmonics.reduce((a, x) => a + x.amp, 0) || 1;
let phase = 0;
for (let n = 0; n < dur; n++) {
const pos = start + n;
if (pos >= total) break;
const t = n / sampleRate;
const glide = Math.min(1, t / 0.06);
const baseF = prevF0 + (f0 - prevF0) * glide;
const vibrato = 1 + 0.006 * Math.sin(2 * Math.PI * 5.2 * t)
* Math.min(1, Math.max(0, (t - 0.15) / 0.25));
phase += (2 * Math.PI * baseF * vibrato) / sampleRate;
const attack = Math.min(1, t / 0.03);
const remain = note.durSec - t;
const release = Math.min(1, Math.max(0, remain / 0.06));
const env = Math.min(attack, release) * 0.72;
let v = 0;
for (const h of harmonics) v += h.amp * Math.sin(phase * h.mult);
v = (v / norm) * env + noise() * breath * env;
pcm[pos] += v;
}
});
// 限幅防爆音
let peak = 0;
for (const v of pcm) peak = Math.max(peak, Math.abs(v));
const gain = peak > 0.95? 0.95 / peak: 1;
const buffer = new ArrayBuffer(44 + total * 2);
const view = new DataView(buffer);
const writeTag = (o: number, s: string) => {
for (let k = 0; k < s.length; k++) view.setUint8(o + k, s.charCodeAt(k));
};
writeTag(0, 'RIFF'); view.setUint32(4, 36 + total * 2, true);
writeTag(8, 'WAVE'); writeTag(12, 'fmt ');
view.setUint32(16, 16, true); view.setUint16(20, 1, true);
view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true);
view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true);
view.setUint16(34, 16, true); writeTag(36, 'data');
view.setUint32(40, total * 2, true);
for (let n = 0; n < total; n++) {
const v = Math.max(-1, Math.min(1, pcm[n] * gain));
view.setInt16(44 + n * 2, Math.round(v * 32767), true);
}
return new Blob([buffer], { type: 'audio/wav'});
}

// ---------- 导出带歌词 MIDI（给 OpenUtau/DiffSinger、SoulX-Singer） ----------

export function exportMidi(score: Score): Blob {
const ppq = 480;
const events: { tick: number; order: number; bytes: number[]}[] = [];
const vlq = (v: number): number[] => {
const out = [v & 0x7f];
v >>= 7;
while (v > 0) { out.unshift((v & 0x7f) | 0x80); v >>= 7;}
return out;
};
const textEvent = (type: number, text: string): number[] => {
const encoded = [...new TextEncoder().encode(text)];
return [0xff, type,...vlq(encoded.length),...encoded];
};
const usPerBeat = Math.round(60e6 / score.tempo);
events.push({
tick: 0, order: 0,
bytes: [0xff, 0x51, 3, (usPerBeat >> 16) & 0xff,
(usPerBeat >> 8) & 0xff, usPerBeat & 0xff],
});
events.push({ tick: 0, order: 1, bytes: textEvent(0x03, score.title || 'MemChain')});
for (const note of score.notes) {
if (note.midi === null) continue;
const startTick = Math.round(note.startBeat * ppq);
const endTick = Math.max(startTick + 24,
Math.round((note.startBeat + note.beats) * ppq));
if (note.lyric && note.lyric!== '-') {
events.push({ tick: startTick, order: 2, bytes: textEvent(0x05, note.lyric)});
}
events.push({ tick: startTick, order: 3, bytes: [0x90, note.midi, 96]});
events.push({ tick: endTick, order: 1, bytes: [0x80, note.midi, 0]});
}
events.sort((a, b) => a.tick - b.tick || a.order - b.order);
const track: number[] = [];
let lastTick = 0;
for (const ev of events) {
track.push(...vlq(Math.max(0, ev.tick - lastTick)),...ev.bytes);
lastTick = ev.tick;
}
track.push(0, 0xff, 0x2f, 0);
const header = [
0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1,
(ppq >> 8) & 0xff, ppq & 0xff,
0x4d, 0x54, 0x72, 0x6b,
(track.length >> 24) & 0xff, (track.length >> 16) & 0xff,
(track.length >> 8) & 0xff, track.length & 0xff,
];
return new Blob([new Uint8Array([...header,...track])],
{ type: 'audio/midi'});
}

// ---------- 真 SVS 引擎配置位（自部署，协议明示） ----------

export interface SvsCustom {
endpoint: string; model: string; voice: string; apiKey: string;
}
const SVS_KEY = 'memchain-svs-custom-v1';
export function loadSvsCustom(): SvsCustom {
try {
const v = JSON.parse(localStorage.getItem(SVS_KEY) || '{}');
return {
endpoint: String(v.endpoint?? ''), model: String(v.model?? ''),
voice: String(v.voice?? ''), apiKey: String(v.apiKey?? ''),
};
} catch { return { endpoint: '', model: '', voice: '', apiKey: ''};}
}
export function saveSvsCustom(v: SvsCustom): void {
try { localStorage.setItem(SVS_KEY, JSON.stringify(v));} catch { /* 存不下则不保留 */}
}
export function svsConfigured(v: SvsCustom = loadSvsCustom()): boolean {
return!!v.endpoint.trim();
}

function svsGap(v: SvsCustom): string | null {
if (!v.endpoint.trim()) {
return '还没配真歌声合成引擎：填自部署 SVS 服务地址后才能真唱；'
+ '不填就只有按谱哼唱降级（非真人），或导出 MIDI 到 OpenUtau 渲染';
}
if (!/^https?:\/\/[^\s/]+/.test(v.endpoint.trim())) {
return 'SVS 引擎地址格式不对：填完整的 http(s) 地址';
}
return null;
}

/**
* 调自部署 SVS 引擎真唱。协议（界面同步明示，服务端按此实现，
* 如把 SoulX-Singer / DiffSinger 推理包一层 HTTP）：
* POST {endpoint}，JSON {model, voice, tempo, notes:[{midi,
* startSec, durationSec, lyric}]}，带 Bearer 密钥（填了才带）；
* 返回音频二进制，或 JSON {audioBase64} / {url}。
* 没配/连不上/返回不对都抛人话错误，绝不拿哼唱冒充真唱成功。
*/
export async function synthesizeWithSvsEngine(
score: Score, cfg: SvsCustom = loadSvsCustom(),
): Promise<Blob> {
const gap = svsGap(cfg);
if (gap) throw new Error(gap);
const pitched = score.notes.filter((x) => x.midi!== null);
if (!pitched.length) throw new Error('乐谱里没有音符，先导入简谱或 MIDI');
let resp: Response;
try {
resp = await fetch(cfg.endpoint.trim(), {
method: 'POST',
headers: {
'content-type': 'application/json',
...(cfg.apiKey? { authorization: `Bearer ${cfg.apiKey}`}: {}),
},
body: JSON.stringify({
model: cfg.model.trim() || undefined,
voice: cfg.voice.trim() || undefined,
tempo: score.tempo,
notes: pitched.map((x) => ({
midi: x.midi, startSec: x.startSec,
durationSec: x.durSec, lyric: x.lyric || '啊',
})),
}),
});
} catch (e) {
throw new Error(`SVS 引擎连不上（${e instanceof Error? e.message: String(e)}）：`
+ '确认自部署服务已启动、地址可达；没连通前只能按谱哼唱降级');
}
if (!resp.ok) {
const text = (await resp.text().catch(() => '')).slice(0, 200);
throw new Error(`SVS 引擎返回 ${resp.status}${text? `：${text}`: ''}，`
+ '检查模型/音色名与密钥；这次没有生成真歌声');
}
const ctype = resp.headers.get('content-type')?? '';
if (ctype.includes('application/json')) {
const d = await resp.json().catch(() => null) as
{ audioBase64?: string; url?: string; hint?: string} | null;
if (d?.audioBase64) {
const bin = atob(d.audioBase64);
const bytes = new Uint8Array(bin.length);
for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
return new Blob([bytes], { type: 'audio/wav'});
}
if (d?.url) {
const audioResp = await fetch(d.url);
if (!audioResp.ok) throw new Error(`SVS 引擎给的音频地址下载失败（${audioResp.status}）`);
return audioResp.blob();
}
throw new Error(`SVS 引擎返回了 JSON 但没有音频${d?.hint? `：${d.hint}`: ''}，`
+ '服务端需返回音频二进制或 {audioBase64}/{url}');
}
const blob = await resp.blob();
if (!blob.size) throw new Error('SVS 引擎返回了空音频，这次没有生成真歌声');
return blob;
}

/** 测试 SVS 连接：真发一个单音最小合成请求（界面明示），成功报字节数与耗时 */
export async function testSvsEngine(
cfg: SvsCustom = loadSvsCustom(),
): Promise<{ bytes: number; latencyMs: number}> {
const gap = svsGap(cfg);
if (gap) throw new Error(gap);
const probe = finishScore('连接测试', 80, 'jianpu', [
{ midi: 60, startBeat: 0, beats: 1, lyric: '啊'},
]);
const t0 = Date.now();
const blob = await synthesizeWithSvsEngine(probe, cfg);
return { bytes: blob.size, latencyMs: Date.now() - t0};
}
