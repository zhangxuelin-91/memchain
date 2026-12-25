// 设置→通用「原调唱歌」区（分片 B）：简谱粘贴/MIDI 导入真解析、
// 歌词对音、音色选择、按谱哼唱播放/下载（诚实标注非真人）、
// 导出带歌词 MIDI 给 OpenUtau+DiffSinger、自部署 SVS 引擎配置位
// + 真测试连接。无乐谱明说缺什么，绝不凭歌名猜旋律假唱。
import { useEffect, useRef, useState } from 'react';
import { useAppStore } from '../store/useAppStore';
import { downloadBlob, errText } from '../lib/ui';
import McSelect from './McSelect';
import {
  HUM_TIMBRES, JIANPU_KEYS, applyLyrics, exportMidi, loadSvsCustom,
  parseJianpu, parseMidi, renderHumWav, saveSvsCustom, scoreGaps,
  scoreSummary, svsConfigured, synthesizeWithSvsEngine, testSvsEngine,
  type HumTimbre, type MidiParseResult, type Score,
} from '../lib/sing';


export default function SingSettings() {
  const s = useAppStore();
  const [jianpu, setJianpu] = useState('');
  const [key, setKey] = useState('C');
  const [tempo, setTempo] = useState(80);
  const [lyrics, setLyrics] = useState('');
  const [score, setScore] = useState<Score | null>(null);
  const [midi, setMidi] = useState<MidiParseResult | null>(null);
  const [midiBytes, setMidiBytes] = useState<ArrayBuffer | null>(null);
  const [midiName, setMidiName] = useState('');
  const [timbre, setTimbre] = useState<HumTimbre>('bright');
  const [status, setStatus] = useState<string | null>(null);
  const [statusBad, setStatusBad] = useState(false);
  const [busy, setBusy] = useState<'hum' | 'svs' | 'test' | null>(null);
  const [svs, setSvs] = useState(loadSvsCustom);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [audioLabel, setAudioLabel] = useState('');
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => () => {
    if (audioUrl) URL.revokeObjectURL(audioUrl);
  }, [audioUrl]);

  const say = (text: string, bad = false) => {
    setStatus(text);
    setStatusBad(bad);
  };
  const patchSvs = (patch: Partial<typeof svs>) => {
    const next = { ...svs, ...patch };
    setSvs(next);
    saveSvsCustom(next);
  };

  /** 歌词对音并回报对上/剩余/未对数，不静默截断 */
  const withLyrics = (base: Score): Score => {
    if (!lyrics.trim()) return base;
    const r = applyLyrics(base, lyrics);
    const notes: string[] = [`歌词已对上 ${r.used} 个音`];
    if (r.leftover > 0) notes.push(`多出 ${r.leftover} 个字没音可对（已忽略）`);
    if (r.unlyriced > 0) notes.push(`还有 ${r.unlyriced} 个音没歌词（只能哼）`);
    say(`${scoreSummary(r.score)}。${notes.join('；')}。`);
    return r.score;
  };

  const importJianpu = () => {
    try {
      const parsed = parseJianpu(jianpu, { key, tempo });
      setMidi(null); setMidiBytes(null); setMidiName('');
      const final = withLyrics(parsed);
      setScore(final);
      if (!lyrics.trim()) {
        say(`${scoreSummary(final)}。还没贴歌词：现在只能按谱哼唱，贴歌词后重新点「解析简谱」会对音。`);
      }
    } catch (e) {
      setScore(null);
      say(errText(e), true);
    }
  };

  const importMidiFile = async (file: File) => {
    try {
      const bytes = await file.arrayBuffer();
      const parsed = parseMidi(bytes, {
        title: file.name.replace(/\.(mid|midi)$/i, ''),
      });
      setMidiBytes(bytes);
      setMidiName(file.name);
      setMidi(parsed);
      const final = withLyrics(parsed.score);
      setScore(final);
      if (!lyrics.trim()) {
        say(`${scoreSummary(final)}（已自动选主旋律轨「${parsed.tracks[parsed.trackIndex].name}」，`
          + '选错了在下方换轨）。没贴歌词且 MIDI 自带歌词不足时只能哼唱。');
      }
    } catch (e) {
      setScore(null); setMidi(null); setMidiBytes(null);
      say(errText(e), true);
    }
  };

  const switchTrack = (index: number) => {
    if (!midiBytes) return;
    try {
      const parsed = parseMidi(midiBytes, {
        trackIndex: index,
        title: midiName.replace(/\.(mid|midi)$/i, ''),
      });
      setMidi(parsed);
      const final = withLyrics(parsed.score);
      setScore(final);
      if (!lyrics.trim()) say(scoreSummary(final));
    } catch (e) {
      say(errText(e), true);
    }
  };

  const playBlob = (blob: Blob, label: string) => {
    const url = URL.createObjectURL(blob);
    setAudioUrl((old) => {
      if (old) URL.revokeObjectURL(old);
      return url;
    });
    setAudioLabel(label);
    requestAnimationFrame(() => {
      audioRef.current?.play().catch(() => {
        say('音频已生成，点下方播放器播放', false);
      });
    });
  };

  const needScore = (): Score | null => {
    if (score) return score;
    say('还没有乐谱：先粘贴简谱点「解析简谱」，或导入 MIDI 文件。'
      + '没有乐谱不会凭歌名猜旋律假唱。', true);
    return null;
  };

  const hum = () => {
    const sc = needScore();
    if (!sc || busy) return;
    setBusy('hum');
    try {
      const blob = renderHumWav(sc, timbre);
      playBlob(blob, '按谱哼唱（合成音色·非真人演唱·无歌词发音）');
      say(`已按谱合成哼唱：音高节奏严格按乐谱，但这是合成音色、没有歌词发音，`
        + '不是真人演唱。想要真歌声：配下方 SVS 引擎，或导出 MIDI 到 OpenUtau 渲染。');
    } catch (e) {
      say(`哼唱合成失败：${errText(e)}`, true);
    } finally {
      setBusy(null);
    }
  };

  const downloadHum = () => {
    const sc = needScore();
    if (!sc) return;
    downloadBlob(renderHumWav(sc, timbre),
      `${sc.title}-按谱哼唱-非真人.wav`);
    s.showNotice('已下载按谱哼唱 WAV（合成音色，非真人演唱）');
  };

  const singReal = async () => {
    const sc = needScore();
    if (!sc || busy) return;
    setBusy('svs');
    say('正在调 SVS 引擎真唱…');
    try {
      const blob = await synthesizeWithSvsEngine(sc, svs);
      playBlob(blob, `SVS 引擎真唱（${svs.model.trim() || '自部署引擎'}）`);
      say(`SVS 引擎已返回歌声（${Math.round(blob.size / 1024)} KB），点播放器听。`);
    } catch (e) {
      say(errText(e), true);
    } finally {
      setBusy(null);
    }
  };

  const testSvs = async () => {
    if (busy) return;
    setBusy('test');
    say('正在测试 SVS 引擎（真发一个单音最小合成请求）…');
    try {
      const r = await testSvsEngine(svs);
      say(`SVS 引擎连通：返回 ${Math.round(r.bytes / 1024)} KB 音频，耗时 ${r.latencyMs}ms。`);
    } catch (e) {
      say(errText(e), true);
    } finally {
      setBusy(null);
    }
  };

  const gaps = scoreGaps(score, svsConfigured(svs));

  return (
    <>
      <div className="set-group">原调唱歌（按乐谱）</div>
      <p className="mp-intro" style={{ lineHeight: 1.75 }}>
        原调演唱必须有乐谱驱动：粘贴简谱或导入 MIDI，音高节奏严格按谱。
        没有乐谱时不会凭歌名猜旋律假唱冒充。真歌声需要歌声合成（SVS）引擎——
        查证结论：OpenUtau+DiffSinger 声库、SoulX-Singer 都是本地部署形态，
        没有可直接填密钥调用的现成云 SVS；所以这里给自部署引擎配置位，
        没配引擎时按谱合成哼唱诚实降级（合成音色、非真人、无歌词发音），
        也可导出带歌词 MIDI 到 OpenUtau 选声库渲染真歌声。
      </p>
      <div className="sing-grid">
        <div className="mp-field">
          <label>简谱（1-7 数字谱，可带 1=C ♩=72 头；5_ 八分、5. 附点、5 - 延音、5' 高八度、5, 低八度、0 休止）</label>
          <textarea rows={4} value={jianpu} aria-label="简谱"
            placeholder={'1=C ♩=72\n| 5 3 2 1 - | 2 3 5 - - |'}
            onChange={(e) => setJianpu(e.target.value)} />
        </div>
        <div className="mp-field">
          <label>歌词（中文逐字对音，英文按词；对不上会明说多/缺几个）</label>
          <textarea rows={4} value={lyrics} aria-label="歌词"
            placeholder="把要唱的歌词贴这里，与简谱/MIDI 音符逐个对齐"
            onChange={(e) => setLyrics(e.target.value)} />
        </div>
      </div>
      <div className="sing-row">
        <label>调号
          <McSelect aria-label="简谱调号" value={key} onChange={setKey}
            options={Object.keys(JIANPU_KEYS).map((k) => ({
              value: k, label: `1=${k}`,
            }))} />
        </label>
        <label>速度 ♩=
          <input type="number" min={30} max={240} value={tempo}
            aria-label="简谱速度"
            onChange={(e) => setTempo(
              Math.min(240, Math.max(30, Number(e.target.value) || 80)))} />
        </label>
        <button className="btn btn-line" onClick={importJianpu}>解析简谱</button>
        <button className="btn btn-line"
          onClick={() => fileRef.current?.click()}>导入 MIDI 文件</button>
        <input ref={fileRef} type="file" accept=".mid,.midi,audio/midi"
          aria-label="MIDI 文件" style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void importMidiFile(f);
          }} />
      </div>
      {midi && midi.tracks.filter((t) => t.noteCount > 0).length > 1 && (
        <div className="sing-row">
          <label>主旋律轨
            <McSelect aria-label="MIDI 主旋律轨"
              value={String(midi.trackIndex)}
              onChange={(v) => switchTrack(Number(v))}
              options={midi.tracks.filter((t) => t.noteCount > 0).map((t) => ({
                value: String(t.index),
                label: `${t.name}（${t.noteCount} 音${t.lyricCount ? ` · ${t.lyricCount} 歌词` : ''}）`,
              }))} />
          </label>
          <span className="mp-state">自动选轨选错时在这里换，换完重新对歌词</span>
        </div>
      )}
      {score && (
        <p className="mp-state" style={{ lineHeight: 1.7 }}>{scoreSummary(score)}</p>
      )}
      {gaps.map((g) => (
        <p key={g} className="mp-state" style={{ lineHeight: 1.7 }}>缺口：{g}</p>
      ))}
      <div className="sing-row">
        <label>哼唱音色
          <McSelect aria-label="哼唱音色" value={timbre}
            onChange={(v) => setTimbre(v as HumTimbre)}
            options={HUM_TIMBRES.map((t) => ({ value: t.id, label: t.label }))} />
        </label>
        <button className="btn btn-black" disabled={busy !== null}
          onClick={hum}>{busy === 'hum' ? '合成中…' : '按谱哼唱播放'}</button>
        <button className="btn btn-line" disabled={!score}
          onClick={downloadHum}>下载哼唱 WAV</button>
        <button className="btn btn-line" disabled={!score}
          onClick={() => {
            if (!score) return;
            downloadBlob(exportMidi(score), `${score.title}-带歌词.mid`);
            s.showNotice('已导出带歌词 MIDI：导入 OpenUtau 选 DiffSinger 声库即可渲染真歌声');
          }}>导出带歌词 MIDI</button>
      </div>
      {audioUrl && (
        <div className="sing-audio">
          <span className="mp-state">{audioLabel}</span>
          <audio ref={audioRef} controls src={audioUrl} />
        </div>
      )}
      <div className="set-row">
        <div className="info"><b>真歌声合成引擎（SVS，自部署）</b>
          <p>把 SoulX-Singer / DiffSinger 推理包一层 HTTP 后填地址：
            POST JSON {'{model, voice, tempo, notes:[{midi, startSec, durationSec, lyric}]}'}，
            返回音频二进制或 {'{audioBase64}'} / {'{url}'}。密钥只存本机，
            不进代码、公开仓与配置导出。没配时上方只有哼唱降级，不冒充真唱。</p></div>
      </div>
      <div className="tts-custom">
        <input placeholder="SVS 引擎地址，如 http://127.0.0.1:7860/sing"
          aria-label="SVS 引擎地址" value={svs.endpoint}
          onChange={(e) => patchSvs({ endpoint: e.target.value })} />
        <input placeholder="模型名（引擎的 model 参数，可留空）"
          aria-label="SVS 模型" value={svs.model}
          onChange={(e) => patchSvs({ model: e.target.value })} />
        <input placeholder="音色/声库名（引擎的 voice 参数，可留空）"
          aria-label="SVS 音色" value={svs.voice}
          onChange={(e) => patchSvs({ voice: e.target.value })} />
        <input type="password" placeholder="密钥（只存本机，可留空）"
          aria-label="SVS 引擎密钥" value={svs.apiKey} autoComplete="off"
          onChange={(e) => patchSvs({ apiKey: e.target.value })} />
      </div>
      <div className="sing-row">
        <button className="btn btn-line" disabled={busy !== null}
          onClick={() => void testSvs()}>
          {busy === 'test' ? '测试中…' : '测试 SVS 连接（真发单音）'}</button>
        <button className="btn btn-black" disabled={busy !== null || !score}
          onClick={() => void singReal()}>
          {busy === 'svs' ? '真唱合成中…' : '用 SVS 引擎真唱'}</button>
      </div>
      {status && (
        <p className={statusBad ? 'form-err' : 'mp-state'}
          role={statusBad ? 'alert' : undefined}
          style={{ lineHeight: 1.7 }}>{status}</p>
      )}
    </>
  );
}
