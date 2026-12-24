// 连接/语音组契约测试：离线重连退避+恢复广播、SSE error 透传/断流/
// 非 JSON、插件 tgz 真上传契约+本地目录打包往返、团队/多智能体
// 在途去重、转写错误人话、compose 围栏、installer 稍后版本比较。
// 纯逻辑用 app 的 tsc 编译后真跑，不复制实现；fetch/window 打桩。
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { rmSync, symlinkSync } from 'node:fs';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (n, ok, d = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${d ? '  :: ' + d : ''}`);
  ok ? pass++ : fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const outDir = '/tmp/mc-conn-voice/compiled';
rmSync('/tmp/mc-conn-voice', { recursive: true, force: true });
execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
  'src/lib/api.ts', 'src/lib/voice.ts', 'src/lib/compose.ts',
  'src/lib/pluginBundle.ts', 'src/lib/installerUpdate.ts', 'src/lib/types.ts',
  '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
  '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
], { cwd: `${ROOT}/app`, stdio: 'pipe' });
symlinkSync(`${ROOT}/app/node_modules`, `${outDir}/node_modules`, 'dir');
const require2 = createRequire(`${ROOT}/app/package.json`);
const api = require2(`${outDir}/api.js`);
const voice = require2(`${outDir}/voice.js`);
const compose = require2(`${outDir}/compose.js`);
const bundle = require2(`${outDir}/pluginBundle.js`);
const inst = require2(`${outDir}/installerUpdate.js`);

// window 打桩（online/offline 监听 + CustomEvent 广播）
const winListeners = {};
const dispatched = [];
globalThis.window = {
  addEventListener: (t, fn) => { (winListeners[t] ??= []).push(fn); },
  dispatchEvent: (e) => { dispatched.push(e.type); return true; },
};

// ---------- 离线重连：退避探活、去重、恢复广播 ----------
{
  let probes = 0;
  const events = [];
  api.subscribeConnection((e) => events.push(e.state));
  api.startConnectionMonitor({
    initialDelayMs: 10, maxDelayMs: 40,
    probe: async () => {
      probes++;
      if (probes < 3) throw new Error('down');
      return { ok: true, version: 'test' };
    },
  });
  api.startConnectionMonitor(); // 重复启动不叠加
  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  await api.listSessions().catch(() => {});
  await api.listSessions().catch(() => {}); // 重复失败不叠加轮询
  check('断连判 offline 并广播', api.connectionState() === 'offline'
    && dispatched.includes(api.DISCONNECTED_EVENT), events.join(','));
  await sleep(300);
  check('退避探活恢复后广播 reconnected',
    api.connectionState() === 'online'
    && dispatched.includes(api.RECONNECTED_EVENT)
    && events.join(',') === 'offline,online', events.join(','));
  check('探活不叠加（失败 2 次后成功共 3 次）', probes === 3, `probes=${probes}`);
  check('退避间隔封顶', api.reconnectDelayMs(20, 1000, 30000) <= 36000
    && api.reconnectDelayMs(0, 1000, 30000) >= 800);
}

// ---------- api 错误体：非 JSON / 204 ----------
{
  globalThis.fetch = async () => new Response('<html>Bad Gateway</html>',
    { status: 502, headers: { 'content-type': 'text/html' } });
  const e = await api.listSessions().catch((x) => x);
  check('非 JSON 错误体带原文片段', e instanceof api.ApiError
    && e.status === 502 && e.message.includes('Bad Gateway'), e.message);
  globalThis.fetch = async () => new Response(null, { status: 204 });
  const ok = await api.deleteSession('x').then(() => true).catch(() => false);
  check('204 空体成功不当错误', ok);
}

// ---------- SSE 解析：error 透传 / 尾行 / 断流 / 非 JSON ----------
{
  const deltas = [];
  const p = api.createChatSseParser((d, full) => deltas.push(full));
  p.push('data: {"choices":[{"delta":{"content":"你"}}]}\n\n');
  p.push('data: {"choices":[{"delta":{"content":"好"}}]}'); // 无换行尾行
  let err = null;
  try { p.finish(); } catch (e) { err = e; }
  check('SSE 尾行不丢 + 无 DONE 判断流带 partial',
    deltas.join('|') === '你|你好' && err instanceof api.ApiError
    && err.partial === '你好' && /断开/.test(err.message), err?.message);

  const p2 = api.createChatSseParser(() => {});
  let err2 = null;
  try {
    p2.push('data: {"choices":[{"delta":{"content":"半"}}]}\n\n');
    p2.push('data: {"error":{"message":"密钥不对"}}\n\ndata: [DONE]\n\n');
  } catch (e) { err2 = e; }
  check('SSE error 事件透传 hint + partial',
    err2?.message === '密钥不对' && err2.partial === '半', err2?.message);

  const p3 = api.createChatSseParser(() => {});
  let err3 = null;
  try { p3.push('data: upstream exploded\n\n'); } catch (e) { err3 = e; }
  check('SSE 非 JSON data 不静默吞',
    /无法解析/.test(err3?.message ?? '') && err3.message.includes('upstream'),
    err3?.message);

  const parts = [];
  const p4 = api.createChatSseParser((d) => parts.push(d));
  p4.push(': heartbeat\n\nevent: message\ndata: {"choices":[{"delta":'
    + '{"content":[{"type":"text","text":"段"}]}}]}\n\ndata: [DONE]\n\n');
  check('SSE 心跳/event 行/part 数组 content', p4.finish() === '段' && p4.done);
}

// chatStream 全链：流中途 error、200 JSON 错误、读流断开
{
  const sseRes = (body) => new Response(body, {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  });
  globalThis.fetch = async () => sseRes(
    'data: {"error":{"message":"限流了"}}\n\ndata: [DONE]\n\n');
  const e = await api.chatStream({
    slot: 'a / m', sessionId: 's', messages: [], onDelta: () => {},
  }).catch((x) => x);
  check('chatStream 流中途 error 透传', e.message === '限流了', e.message);

  globalThis.fetch = async () => new Response(
    JSON.stringify({ ok: false, hint: '还没选模型' }),
    { status: 200, headers: { 'content-type': 'application/json' } });
  const e2 = await api.chatStream({
    slot: 'a / m', sessionId: 's', messages: [], onDelta: () => {},
  }).catch((x) => x);
  check('chatStream 200 JSON 错误不吞', e2.message === '还没选模型', e2.message);
}

// ---------- 插件 tgz 真上传契约 ----------
{
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({
      ok: true, name: 'demo', version: '1.0.0', source: 'tarball',
      installDir: '/tmp/plugins/demo', hasClient: true,
      tools: [{ name: 'hello', desc: '' }],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const tgz = await bundle.packFilesToTgz([
    { path: 'package.json', data: new TextEncoder().encode(JSON.stringify({
      name: 'demo', version: '1.0.0',
      dsh: { bundle: 'dist/index.js', client: 'dist/client.js' },
    })) },
    { path: 'cordis.patch.yml', data: new TextEncoder().encode('- id: demo\n') },
    { path: 'dist/index.js', data: new TextEncoder().encode('module.exports={apply(){}}') },
    { path: 'dist/client.js', data: new TextEncoder().encode('module.exports={apply(){}}') },
  ]);
  check('本地目录打包出 gzip', tgz[0] === 0x1f && tgz[1] === 0x8b);
  // 打包往返：真解包校验能认
  const files = await bundle.extractTgzTextFiles(
    new File([tgz], 'demo.tgz'));
  const insp = bundle.inspectBundleFiles(files);
  check('打包→解包→校验往返', insp.manifest.name === 'demo'
    && insp.hasClient && insp.patchEntries.length === 1);
  const r = await api.importPluginTarballBytes(tgz, 'tarball:demo.tgz');
  check('tgz 真上传 import-tarball 带 dataBase64',
    calls.length === 1 && calls[0].url === '/api/plugins/import-tarball'
    && typeof calls[0].body.dataBase64 === 'string'
    && calls[0].body.dataBase64.length > 100
    && r.name === 'demo' && r.toolCount === 1 && r.hasClient);
  const bad = await api.importPluginTarballBytes(
    new Uint8Array([1, 2, 3]), 'tarball:x.tgz').catch((x) => x);
  check('非 gzip 人话拒绝', /不是 gzip/.test(bad.message), bad.message);
  for (const [file, re] of [
    [{ name: 'x.zip', size: 10 }, /不是离线包/],
    [{ name: 'x.tgz', size: 0 }, /空文件/],
    [{ name: 'x.tgz', size: api.PLUGIN_TGZ_MAX_BYTES + 1 }, /太大/],
  ]) {
    let msg = '';
    try { api.validatePluginTarballFile(file); } catch (e) { msg = e.message; }
    check(`tgz 校验 ${file.name}/${file.size}`, re.test(msg), msg);
  }
  const traversal = await bundle.packFilesToTgz([
    { path: '../evil.js', data: new Uint8Array([1]) },
  ]).catch((x) => x);
  check('打包拒绝路径穿越', /不安全/.test(traversal.message), traversal.message);
}

// ---------- 团队/多智能体在途去重 + 重复模型 ----------
{
  let fetches = 0;
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    fetches++;
    bodies.push(JSON.parse(init.body));
    await sleep(30);
    const payload = url.includes('/api/multi')
      ? { ok: true, mode: 'discuss', steps: [], final: '结论' }
      : url.includes('/api/team/create')
        ? { ok: true, code: '123456', hint: '' }
        : { ok: true, seq: 1 };
    return new Response(JSON.stringify(payload),
      { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const [c1, c2] = await Promise.all([api.teamCreate(), api.teamCreate()]);
  check('建房双击只发一次', fetches === 1 && c1.code === c2.code);
  fetches = 0;
  await Promise.all([
    api.teamPush({ code: '123456', type: 'task', payload: { title: '活' } }),
    api.teamPush({ code: '123456', type: 'task', payload: { title: '活' } }),
  ]);
  check('分派同任务连按只推一条', fetches === 1, `fetches=${fetches}`);
  fetches = 0;
  const [m1] = await Promise.all([
    api.runMulti({ slots: ['a / m1', 'a / m1', 'b / m2', ''], task: '题', durationMin: 999 }),
    api.runMulti({ slots: ['a / m1', 'b / m2'], task: '题', durationMin: 120 }),
  ]);
  check('多智能体重复模型去重+时长夹取+在途去重',
    fetches === 1 && bodies.at(-1).slots.join() === 'a / m1,b / m2'
    && bodies.at(-1).durationMin === 120 && m1.final === '结论',
    JSON.stringify(bodies.at(-1)));
  const noModel = await api.runMulti({ slots: ['', ''], task: '题', durationMin: 30 })
    .catch((x) => x);
  check('多智能体无模型人话拒绝', /还没选模型/.test(noModel.message));
}

// ---------- 语音转写错误人话 ----------
{
  const blob = new Blob(['fake-audio'], { type: 'audio/webm' });
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  const e = await voice.transcribeAudio(blob, 'a / m', 's', 'ctx').catch((x) => x);
  check('转写断网不甩 Failed to fetch', /连不上本地服务/.test(e.message), e.message);
  globalThis.fetch = async () => new Response('oops', { status: 500 });
  const e2 = await voice.transcribeAudio(blob, 'a / m', 's', '').catch((x) => x);
  check('转写非 JSON 错误带原文', e2.message.includes('oops'), e2.message);
  globalThis.fetch = async () => new Response(JSON.stringify(
    { ok: true, text: '  ', model: 'whisper', hotwords: [], fixes: [] }),
    { status: 200, headers: { 'content-type': 'application/json' } });
  const e3 = await voice.transcribeAudio(blob, 'a / m', 's', '').catch((x) => x);
  check('转写空文本判失败可重试', /没识别出文字/.test(e3.message), e3.message);
  check('语音上限常量', voice.VOICE_MAX_SECONDS === 120
    && voice.VOICE_MAX_BYTES > 0);
  check('录音中实时转写调度（不依赖浏览器识别）',
    voice.VOICE_LIVE_INTERVAL_MS <= 1500
    && voice.shouldLiveTranscribe({ online: true, recording: true,
      busy: false, disabled: false, bytes: voice.VOICE_LIVE_MIN_BYTES,
      lastBytes: 0 })
    && !voice.shouldLiveTranscribe({ online: true, recording: true,
      busy: true, disabled: false, bytes: 99999, lastBytes: 0 })
    && !voice.shouldLiveTranscribe({ online: false, recording: true,
      busy: false, disabled: false, bytes: 99999, lastBytes: 0 })
    && !voice.shouldLiveTranscribe({ online: true, recording: true,
      busy: false, disabled: false,
      bytes: voice.VOICE_LIVE_MIN_BYTES + 100,
      lastBytes: voice.VOICE_LIVE_MIN_BYTES }));
  check('聊天模型无转写时借其他提供商 ASR',
    voice.pickTranscribeSlot([
      { id: 'deepseek / deepseek-chat', providerId: 'deepseek', model: 'deepseek-chat' },
      { id: 'groq / whisper-large-v3-turbo', providerId: 'groq', model: 'whisper-large-v3-turbo' },
    ], 'deepseek / deepseek-chat') === 'groq / whisper-large-v3-turbo'
    && voice.pickTranscribeSlot([
      { id: 'groq / llama', providerId: 'groq', model: 'llama' },
    ], 'deepseek / deepseek-chat') === 'groq / llama');
  check('实时文字短结果不覆盖已出文字',
    voice.pickLiveTranscript('已经识别出的完整一句', '已经') === '已经识别出的完整一句'
    && voice.pickLiveTranscript('已经', '已经识别出的完整一句') === '已经识别出的完整一句');
}

// ---------- compose / installer ----------
{
  const stored = compose.composeStoredText('正文\n\n【附件：我手写的】', [
    { id: 'a', name: 'a.md', size: 5, kind: 'text', content: 'x ```` y' },
  ], []);
  check('围栏长于正文最长反引号串', stored.includes('`````\nx ```` y\n`````'));
  const split = compose.splitMessageBlocks(stored);
  check('手写【附件：】不误折叠、真附件块折叠',
    split.head.includes('我手写的') && split.folds.length === 1,
    `folds=${split.folds.length}`);
  check('installer 稍后更高版本后低版本不再弹',
    !inst.shouldShowInstaller(
      { needsReinstall: true, installer: { version: '0.4.0', url: 'https://x', notes: '' } },
      '0.5.0')
    && inst.shouldShowInstaller(
      { needsReinstall: true, installer: { version: '0.6.0', url: 'https://x', notes: '' } },
      '0.5.0'));
  const bad = inst.parseInstallerStatus({
    needsReinstall: true,
    installer: { version: '9.9.9', url: 'javascript:alert(1)', notes: '' },
  });
  check('installer 非 http(s) 地址不放行', !bad.needsReinstall && !bad.installer);
}

console.log(`\nconnection-voice-contract: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
