// 分片 B 契约：简谱/MIDI 解析、歌词对音、按谱哼唱 WAV、
// 带歌词 MIDI 导出往返、无谱/无引擎缺口明说、SVS/TTS 引擎
// 测试连接（mock fetch）、embedding 入口接线。纯逻辑编译后真跑。
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, rmSync } from 'node:fs';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`);
  ok ? pass++ : fail++;
};

const outDir = '/tmp/mc-sing-keys/compiled';
rmSync('/tmp/mc-sing-keys', { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/sing.ts', 'src/lib/tts.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
const require2 = createRequire(`${ROOT}/app/package.json`);
globalThis.localStorage = {
  _m: new Map(),
  getItem(k) { return this._m.get(k) ?? null; },
  setItem(k, v) { this._m.set(k, v); },
};
const sing = require2(`${outDir}/sing.js`);
const tts = require2(`${outDir}/tts.js`);

// ---------- 简谱解析 ----------
{
  const sc = sing.parseJianpu('1=C ♩=72 | 5 3 2 1 - | 2_ 3_ 5. 0 |');
  check('简谱音高/调号/速度', sc.tempo === 72
    && sc.notes.map((n) => n.midi).join(',') === '67,64,62,60,62,64,67,',
    sc.notes.map((n) => n.midi).join(','));
  check('简谱时值（延音/八分/附点）',
    sc.notes[3].beats === 2 && sc.notes[4].beats === 0.5
    && sc.notes[6].beats === 1.5,
    sc.notes.map((n) => n.beats).join(','));
  const sc2 = sing.parseJianpu("1=G 1 2 #4 5' 1,");
  check('简谱转调/升号/八度', sc2.notes.map((n) => n.midi).join(',')
    === '55,57,61,74,43', sc2.notes.map((n) => n.midi).join(','));
  let msg = '';
  try { sing.parseJianpu('给我唱一首歌'); } catch (e) { msg = e.message; }
  check('无谱明说不猜旋律', /没解析出音符/.test(msg) && /不会凭歌名猜/.test(msg), msg);
}

// ---------- 歌词对音 ----------
{
  const sc = sing.parseJianpu('1 2 3 5');
  const r = sing.applyLyrics(sc, '你好世界呀');
  check('歌词逐字对音+多字回报', r.used === 4 && r.leftover === 1
    && r.score.notes.map((n) => n.lyric).join('') === '你好世界');
  const r2 = sing.applyLyrics(sc, '你好');
  check('歌词不够明说未对数', r2.unlyriced === 2);
}

// ---------- MIDI 导出→解析往返 ----------
{
  const sc = sing.applyLyrics(
    sing.parseJianpu('1=C ♩=90 | 1 2 3 5 - |'), '你好世界').score;
  const blob = sing.exportMidi(sc);
  const bytes = await blob.arrayBuffer();
  const parsed = sing.parseMidi(bytes);
  check('MIDI 往返音高/速度/歌词',
    parsed.score.tempo === 90
    && parsed.score.notes.map((n) => n.midi).join(',') === '60,62,64,67'
    && parsed.score.notes.map((n) => n.lyric).join('') === '你好世界',
    JSON.stringify(parsed.score.notes.map((n) => [n.midi, n.lyric])));
  let msg = '';
  try { sing.parseMidi(new Uint8Array([1, 2, 3]).buffer); }
  catch (e) { msg = e.message; }
  check('非 MIDI 明说', /不是 MIDI/.test(msg), msg);
}

// ---------- 按谱哼唱 WAV ----------
{
  const sc = sing.parseJianpu('1=C ♩=120 | 1 - |');
  const blob = sing.renderHumWav(sc, 'bright', 22050);
  const buf = new Uint8Array(await blob.arrayBuffer());
  const tag = String.fromCharCode(...buf.slice(0, 4));
  const view = new DataView(buf.buffer);
  let peak = 0;
  for (let i = 44; i + 1 < buf.length; i += 2) {
    peak = Math.max(peak, Math.abs(view.getInt16(i, true)));
  }
  // DFT 估主频（谐波多，过零率会高估）：C4≈261.6Hz，取中段
  const samples = [];
  for (let i = 44 + Math.floor(22050 * 0.25) * 2; i < 44 + Math.floor(22050 * 0.75) * 2; i += 2) {
    samples.push(view.getInt16(i, true) / 32768);
  }
  let estHz = 0, bestMag = -1;
  for (let f = 100; f <= 600; f += 2) {
    let re = 0, im = 0;
    for (let n = 0; n < samples.length; n++) {
      const a = 2 * Math.PI * f * n / 22050;
      re += samples[n] * Math.cos(a);
      im -= samples[n] * Math.sin(a);
    }
    const mag = re * re + im * im;
    if (mag > bestMag) { bestMag = mag; estHz = f; }
  }
  check('哼唱 WAV 头/非静音/音高按谱',
    tag === 'RIFF' && peak > 3000 && Math.abs(estHz - 261.6) < 25,
    `peak=${peak} estHz=${estHz.toFixed(1)}`);
}

// ---------- 缺口明说 ----------
{
  check('无谱缺口', sing.scoreGaps(null, false)[0].includes('缺乐谱'));
  const sc = sing.parseJianpu('1 2 3');
  const gaps = sing.scoreGaps(sc, false);
  check('缺歌词+缺引擎逐项明说',
    gaps.some((g) => g.includes('缺歌词'))
    && gaps.some((g) => g.includes('缺真歌声合成引擎') && g.includes('非真人')),
    gaps.join(' | '));
}

// ---------- SVS 引擎：未配明说 / mock 连通 / 失败明说 ----------
{
  let msg = '';
  try {
    await sing.synthesizeWithSvsEngine(sing.parseJianpu('1 2 3'),
      { endpoint: '', model: '', voice: '', apiKey: '' });
  } catch (e) { msg = e.message; }
  check('SVS 未配明说不假唱', /还没配真歌声合成引擎/.test(msg), msg);

  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = { url, body: JSON.parse(init.body), auth: init.headers.authorization };
    return new Response(new Uint8Array([82, 73, 70, 70]),
      { status: 200, headers: { 'content-type': 'audio/wav' } });
  };
  const r = await sing.testSvsEngine(
    { endpoint: 'http://127.0.0.1:7860/sing', model: 'm', voice: 'v', apiKey: 'k' });
  check('SVS 测试真发单音带密钥', r.bytes === 4
    && seen.body.notes.length === 1 && seen.body.notes[0].midi === 60
    && seen.auth === 'Bearer k', JSON.stringify(seen));

  globalThis.fetch = async () => new Response('bad model', { status: 400 });
  msg = '';
  try {
    await sing.testSvsEngine(
      { endpoint: 'http://127.0.0.1:7860/sing', model: 'x', voice: '', apiKey: '' });
  } catch (e) { msg = e.message; }
  check('SVS 失败明说没生成', /返回 400/.test(msg) && /没有生成真歌声/.test(msg), msg);
}

// ---------- TTS 自定义引擎：缺口/默认音色/测试 ----------
{
  check('TTS 未配缺口明说',
    /还没配自定义语音引擎/.test(tts.ttsCustomGap(
      { endpoint: '', model: '', voice: '', apiKey: '' })));
  check('CosyVoice 默认音色带模型前缀',
    tts.ttsDefaultVoice({ endpoint: 'x', model: 'FunAudioLLM/CosyVoice2-0.5B', voice: '', apiKey: '' })
      === 'FunAudioLLM/CosyVoice2-0.5B:anna');
  let seen = null;
  globalThis.fetch = async (url, init) => {
    seen = { url, body: JSON.parse(init.body) };
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  };
  const r = await tts.testTtsCustom({
    endpoint: 'https://api.siliconflow.cn/v1',
    model: 'FunAudioLLM/CosyVoice2-0.5B', voice: '', apiKey: 'k',
  });
  check('TTS 测试真发 /audio/speech', r.bytes === 3
    && seen.url.endsWith('/audio/speech')
    && seen.body.voice.endsWith(':anna'), JSON.stringify(seen));
  globalThis.fetch = async () => new Response('unauthorized', { status: 401 });
  let msg = '';
  try {
    await tts.testTtsCustom({
      endpoint: 'https://x.example/v1', model: 'm', voice: '', apiKey: 'bad',
    });
  } catch (e) { msg = e.message; }
  check('TTS 密钥错明说', /401/.test(msg) && /密钥不对/.test(msg), msg);
}

// ---------- embedding 入口接线（静态契约） ----------
{
  const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
  const routes = read('memchain-core/src/routes.rs');
  const main = read('memchain-core/src/main.rs');
  const sidecar = read('sidecar/server.mjs');
  const api = read('app/src/lib/api.ts');
  const embUi = read('app/src/components/EmbeddingSettings.tsx');
  const singUi = read('app/src/components/SingSettings.tsx');
  check('embedding core 三 op', ['handle_embedding_config_get',
    'handle_embedding_config_post', 'handle_embedding_test']
    .every((x) => routes.includes(x))
    && routes.includes('client.embed(&model'));
  check('embedding dispatch+sidecar 路由',
    main.includes('"embedding.test" => routes::handle_embedding_test')
    && sidecar.includes("'/api/embedding/test', 'embedding.test'"));
  check('embedding 前端 API+界面',
    api.includes('/api/embedding/config') && api.includes('/api/embedding/test')
    && embUi.includes('测试 embedding') && embUi.includes('密钥能力总览'));
  check('唱歌界面入口齐全',
    ['解析简谱', '导入 MIDI 文件', '按谱哼唱播放', '导出带歌词 MIDI',
      '测试 SVS 连接', '用 SVS 引擎真唱', '非真人']
      .every((x) => singUi.includes(x)));
}

console.log(`sing-keys-contract: ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
