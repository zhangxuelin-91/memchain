// 设置→通用「语音朗读」区（0.4.60）：总开关/自动朗读/语音角色/
// 语速音调/试听 + 自定义 OpenAI 兼容语音引擎配置位（密钥只存
// 本机，不进代码/公开仓/配置导出）。唱歌原调边界在此明说。
import { useEffect, useState } from 'react';
import { useAppStore } from '../store/useAppStore';
import {
  listSystemVoices, loadTtsCustom, saveTtsCustom, speakText, stopSpeaking,
  testTtsCustom, ttsCustomGap,
} from '../lib/tts';
import McSelect from './McSelect';
import { errText } from '../lib/ui';
import SingSettings from './SingSettings';

export default function VoiceSettings() {
  const s = useAppStore();
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [custom, setCustom] = useState(loadTtsCustom);
  const [ttsTest, setTtsTest] = useState<{ text: string; bad?: boolean } | null>(null);
  const [ttsBusy, setTtsBusy] = useState(false);
  useEffect(() => listSystemVoices(setVoices), []);
  const patchCustom = (patch: Partial<typeof custom>) => {
    const next = { ...custom, ...patch };
    setCustom(next);
    saveTtsCustom(next);
  };
  const test = () => {
    if (!s.prefs.readAloud) {
      s.showNotice('朗读总开关关着，先打开再试听');
      return;
    }
    void speakText('你好，我是忆链。换模型，不换记忆。', {
      voiceURI: s.prefs.ttsVoice, rate: s.prefs.ttsRate,
      pitch: s.prefs.ttsPitch,
      onError: (m) => s.showNotice(m),
    });
  };
  return (
    <>
      <div className="set-group">语音朗读</div>
      <div className="set-row">
        <div className="info"><b>朗读开关</b>
          <p>与右上方朗读按钮同一开关；关闭后不再朗读任何回复</p></div>
        <button role="switch" aria-checked={s.prefs.readAloud}
          className={`switch${s.prefs.readAloud ? ' on' : ''}`}
          aria-label="朗读开关"
          onClick={() => {
            if (s.prefs.readAloud) stopSpeaking();
            s.setPref('readAloud', !s.prefs.readAloud);
          }} />
      </div>
      <div className="set-row">
        <div className="info"><b>回复完成自动朗读</b>
          <p>类似豆包：每条回复生成完自动读出来，逐条也可点「朗读/停止」</p></div>
        <button role="switch" aria-checked={s.prefs.autoReadReply}
          className={`switch${s.prefs.autoReadReply ? ' on' : ''}`}
          aria-label="自动朗读开关"
          onClick={() => s.setPref('autoReadReply', !s.prefs.autoReadReply)} />
      </div>
      <div className="set-row">
        <div className="info"><b>语音角色（系统音色）</b>
          <p>{voices.length
            ? `本机可用 ${voices.length} 个音色，中文优先；无密钥、离线可用`
            : '没读到系统音色（WebView2 限制），朗读时会用系统默认音'}</p></div>
        <McSelect className="model-sel" aria-label="语音角色"
          value={s.prefs.ttsVoice}
          onChange={(v) => s.setPref('ttsVoice', v)}
          options={[
            { value: '', label: '系统默认中文音' },
            ...voices.slice(0, 40).map((v) => ({
              value: v.voiceURI,
              label: `${v.name}（${v.lang}）`,
            })),
          ]} />
      </div>
      <div className="set-row">
        <div className="info"><b>语速 {s.prefs.ttsRate.toFixed(2)}× · 音调 {s.prefs.ttsPitch.toFixed(2)}</b>
          <p>拖动即时保存，点试听听效果</p></div>
        <div className="tts-sliders">
          <input type="range" min={0.5} max={2} step={0.05}
            aria-label="语速" value={s.prefs.ttsRate}
            onChange={(e) => s.setPref('ttsRate', Number(e.target.value))} />
          <input type="range" min={0.5} max={2} step={0.05}
            aria-label="音调" value={s.prefs.ttsPitch}
            onChange={(e) => s.setPref('ttsPitch', Number(e.target.value))} />
          <button className="btn btn-line" onClick={test}>试听</button>
          <button className="btn btn-line" onClick={() => stopSpeaking()}>停止</button>
        </div>
      </div>
      <div className="set-row">
        <div className="info"><b>自定义语音引擎（可选）</b>
          <p>OpenAI 兼容 /audio/speech（如硅基流动 CosyVoice）：填地址+模型后
            优先用它出真音频，失败自动回退系统语音。密钥只存本机，
            不进代码、公开仓与配置导出。</p></div>
      </div>
      <div className="tts-custom">
        <input placeholder="引擎地址，如 https://api.siliconflow.cn/v1"
          aria-label="语音引擎地址" value={custom.endpoint}
          onChange={(e) => patchCustom({ endpoint: e.target.value })} />
        <input placeholder="模型名，如 FunAudioLLM/CosyVoice2-0.5B"
          aria-label="语音模型" value={custom.model}
          onChange={(e) => patchCustom({ model: e.target.value })} />
        <input placeholder="音色名（引擎的 voice 参数）"
          aria-label="语音音色" value={custom.voice}
          onChange={(e) => patchCustom({ voice: e.target.value })} />
        <input type="password" placeholder="密钥（只存本机，可留空）"
          aria-label="语音引擎密钥" value={custom.apiKey}
          autoComplete="off"
          onChange={(e) => patchCustom({ apiKey: e.target.value })} />
      </div>
      <div className="sing-row">
        <button className="btn btn-line" disabled={ttsBusy}
          onClick={() => {
            const gap = ttsCustomGap(custom);
            if (gap) { setTtsTest({ text: gap, bad: true }); return; }
            setTtsBusy(true);
            setTtsTest({ text: '正在测试语音引擎（真发一句短合成）…' });
            void testTtsCustom(custom)
              .then((r) => setTtsTest({
                text: `语音引擎连通：返回 ${Math.round(r.bytes / 1024)} KB 音频，耗时 ${r.latencyMs}ms。朗读会优先用它。`,
              }))
              .catch((e: unknown) => setTtsTest({
                text: `语音引擎没测通：${errText(e)}。朗读会回退系统语音，检查地址/模型/密钥后再测。`, bad: true,
              }))
              .finally(() => setTtsBusy(false));
          }}>{ttsBusy ? '测试中…' : '测试语音引擎连接'}</button>
        <span className="mp-state">
          {ttsTest && !ttsTest.bad ? ttsTest.text
            : '填地址+模型+密钥后点测试，真发请求验通不通；失败会明说原因并回退系统语音'}
        </span>
      </div>
      {ttsTest?.bad && <p className="form-err" role="alert">{ttsTest.text}</p>}
      <SingSettings />
    </>
  );
}
