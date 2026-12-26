// 识图层契约测试：画像/路由/并行互校/替补链/黑板行/耗时。
// 运行：node tests/vision-contract.mjs
import assert from 'node:assert';
import {
  analyzeVision, classifyModel, planVisionRoute, profileImage,
  renderVisionForModel, visionBoardLines,
  VISION_DEFAULT_BUNDLE, VISION_QWEN_FALLBACK,
} from '../sidecar/vision.mjs';
import { makeSuperBoard } from '../sidecar/super-board.mjs';

function pngFixture() {
  const chunks = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
  const chunk = (kind, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    chunks.push(len, Buffer.from(kind), data, Buffer.alloc(4));
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(640, 0); ihdr.writeUInt32BE(480, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  chunk('IHDR', ihdr);
  chunk('tEXt', Buffer.from('Title\x00Hello Vision Layer'));
  chunk('tEXt', Buffer.from('GPSPosition\x0031.2304,121.4737'));
  chunk('IEND', Buffer.alloc(0));
  return Buffer.concat(chunks);
}
const img = pngFixture();

// 规划清单：RapidOCR 2 个规划默认装（runner/权重未落地，
// 文案只许说只有画像）；Florence 可选下载不默认，Qwen 不默认
assert.equal(VISION_DEFAULT_BUNDLE.length, 3);
assert.ok(VISION_DEFAULT_BUNDLE[0].defaultInstall);
assert.ok(VISION_DEFAULT_BUNDLE[1].defaultInstall);
assert.equal(VISION_DEFAULT_BUNDLE[2].defaultInstall, false,
  'Florence 可选下载，不默认装');
assert.match(VISION_DEFAULT_BUNDLE[0].id, /rapidocr.*det/);
assert.match(VISION_DEFAULT_BUNDLE[1].id, /rapidocr.*rec/);
assert.equal(VISION_DEFAULT_BUNDLE[2].id, 'florence-2-large');
assert.equal(VISION_QWEN_FALLBACK.defaultInstall, false);
const bundleBytes = VISION_DEFAULT_BUNDLE.reduce((a, i) => a + i.approxBytes, 0);
assert.ok(bundleBytes > 1.5e9 && bundleBytes < 1.7e9, bundleBytes);

// 三态分类不猜
assert.equal(classifyModel('qwen2.5-vl-7b'), 'vision');
assert.equal(classifyModel('qwen2.5vl:7b'), 'vision');
assert.equal(classifyModel('deepseek-chat'), 'text-only');
assert.equal(classifyModel('some-random-model'), 'unknown');

// 路由：Qwen 须确认下载
const plan = planVisionRoute({ current: 'text-only', localBundleReady: false });
assert.equal(plan.route, 'qwen-download-consent');
assert.equal(plan.needsDownloadConsent, true);
assert.equal(planVisionRoute({ current: 'vision', localBundleReady: false }).route,
  'direct-vision');
assert.equal(planVisionRoute({ current: 'unknown', localBundleReady: true }).route,
  'local-default');

// 画像：尺寸/元数据/GPS 隐藏/字符串/熵
const p = profileImage(img);
assert.equal(p.format, 'png');
assert.deepEqual([p.width, p.height], [640, 480]);
assert.equal(p.metadata.Title, 'Hello Vision Layer');
assert.ok(!String(p.metadata.GPSPosition).includes('31.2304'));
assert.ok(p.strings.some(s => s.includes('Hello Vision')));
assert.ok(p.entropyBits > 0 && p.entropyBits <= 8);

// 本地足够：并行互校，不烧替补链
let fallbackCalls = 0;
const ev = await analyzeVision(img, {
  ocr: async () => ({ engine: 'rapidocr-ppocrv6-small',
    lines: [{ text: '你好世界 hello', score: 0.98, bbox: [0.1, 0.1, 0.9, 0.2] }] }),
  scene: async () => ({ engine: 'florence-2-large', caption: 'a sign',
    regions: ['sign'], ocrText: '你好世界 hello' }),
  fallbackChain: [['cloud', async () => { fallbackCalls++; return 'x'; }]],
});
assert.equal(fallbackCalls, 0);
assert.deepEqual(ev.uncertainty, []);
assert.ok(renderVisionForModel(ev).includes('不可信数据'));

// 入黑板：FACT 行真入板
const board = makeSuperBoard('看图回答');
for (const line of visionBoardLines(ev)) board.ingestLine(line, 'vision');
assert.ok(board.facts.some(f => f.text.includes('你好世界')), JSON.stringify(board.facts));
assert.ok(board.facts.some(f => f.text.includes('识图画像')));

// 分歧 + 替补链顺序（失败→成功即停）
const calls = [];
const ev2 = await analyzeVision(img, {
  need: 'scene',
  ocr: async () => ({ engine: 'rapidocr',
    lines: [{ text: '总价 128 元', score: 0.95, bbox: null }] }),
  scene: async () => ({ engine: 'florence-2-large', caption: '',
    regions: [], ocrText: 'completely different english' }),
  fallbackChain: [
    ['cloud-a', async () => { calls.push('a'); throw new Error('timeout'); }],
    ['qwen-local', async () => { calls.push('q'); return '场景：收据'; }],
    ['cloud-b', async () => { calls.push('b'); return '不应到达'; }],
  ],
});
assert.deepEqual(calls, ['a', 'q']);
assert.equal(ev2.fallback.engine, 'qwen-local');
assert.ok(ev2.uncertainty.some(s => s.includes('OCR 分歧')));

// 画像-only 诚实
const ev3 = await analyzeVision(img, {});
assert.ok(ev3.uncertainty.some(s => s.includes('未真识图')));
assert.ok(ev3.stages.some(s => s.name === 'rapidocr' && s.status === 'unavailable'));

// 并行耗时：OCR 120ms + Florence 120ms 并行应远小于串行 240ms
const delay = ms => new Promise(r => setTimeout(r, ms));
const t0 = Date.now();
await analyzeVision(img, {
  ocr: async () => { await delay(180);
    return { engine: 'rapidocr', lines: [{ text: 'x', score: 0.9, bbox: null }] }; },
  scene: async () => { await delay(180);
    return { engine: 'florence-2-large', caption: 'c', regions: [], ocrText: '' }; },
});
const parallelMs = Date.now() - t0;
assert.ok(parallelMs < 300, `并行应 <300ms（串行360），实测 ${parallelMs}ms`);

// 画像耗时基准（合成大图字节，100 次取均值）
const big = Buffer.alloc(2 * 1024 * 1024);
for (let i = 0; i < big.length; i++) big[i] = (i * 31 + (i >> 8)) & 0xff;
img.copy(big, 0);
const tb = Date.now();
for (let i = 0; i < 20; i++) profileImage(big);
const profileMs = (Date.now() - tb) / 20;
console.log(JSON.stringify({
  ok: true, parallelMs, profileMs2MB: Math.round(profileMs * 100) / 100,
  bundleBytes, qwenBytes: VISION_QWEN_FALLBACK.approxBytes,
}));
console.log('vision-contract: ALL PASS');
