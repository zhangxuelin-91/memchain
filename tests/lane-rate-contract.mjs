// 聚合 token 速率表契约：真跑 app/src/lib/laneRate.ts 聚合器
// （mock 多路流式帧），验证聚合=各路之和、无双计、usage
// 真值覆盖估算、1s/5s 窗口速率、迟到帧不倒退。
import { LaneRateAggregator } from '../app/src/lib/laneRate.ts';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};
const near = (a, b, eps) => Math.abs(a - b) <= eps;

// 三路 mock 流式：每 100ms 各 +10 token，共 2s → 每路 200
{
  const agg = new LaneRateAggregator();
  const t0 = 1_000_000;
  agg.reset(t0);
  for (let step = 1; step <= 20; step++) {
    for (const lane of ['路1', '路2', '路3']) {
      agg.push({ lane, model: 'm', tokens: step * 10, estimated: true, at: t0 + step * 100 });
    }
  }
  const snap = agg.snapshot(t0 + 2000);
  check('聚合 token = 各路之和', snap.totalTokens === 600
    && snap.totalTokens === snap.lanes.reduce((a, l) => a + l.tokens, 0),
    `total=${snap.totalTokens}`);
  check('每路 1s 窗口约 100 tok/s', snap.lanes.every(l => near(l.rate1s, 100, 2)),
    JSON.stringify(snap.lanes.map(l => l.rate1s)));
  check('聚合 tok/s = 各路之和 ≈300', near(snap.aggRate1s, 300, 6)
    && near(snap.aggRate1s, snap.lanes.reduce((a, l) => a + l.rate1s, 0), 1e-9),
    `agg=${snap.aggRate1s}`);
  check('5s 窗口（路龄2s）聚合 ≈300', near(snap.aggRate5s, 300, 30),
    `agg5=${snap.aggRate5s}`);
  check('估算标注', snap.estimated && snap.lanes.every(l => l.estimated));
  // 停流后速率回落（不假装还在涨）
  const later = agg.snapshot(t0 + 5000);
  check('停流 3s 后 1s 速率回落到 0', near(later.aggRate1s, 0, 1),
    `agg=${later.aggRate1s}`);
}

// usage 真值覆盖估算不双计 + 迟到估算帧不倒退
{
  const agg = new LaneRateAggregator();
  const t0 = 2_000_000;
  agg.reset(t0);
  agg.push({ lane: '路1', tokens: 80, estimated: true, at: t0 + 500 });
  agg.push({ lane: '路1', tokens: 100, estimated: false, at: t0 + 1000 });
  agg.push({ lane: '路1', tokens: 80, estimated: true, at: t0 + 1100 }); // 迟到帧
  const snap = agg.snapshot(t0 + 1200);
  check('usage 真值 100 覆盖估算 80（非 180）', snap.totalTokens === 100,
    `total=${snap.totalTokens}`);
  check('真值后不再标注估算', !snap.lanes[0].estimated);
}

// 12 路同速：聚合几百 tok/s 量级
{
  const agg = new LaneRateAggregator();
  const t0 = 3_000_000;
  agg.reset(t0);
  for (let step = 1; step <= 10; step++) {
    for (let i = 1; i <= 12; i++) {
      agg.push({ lane: `路${i}`, tokens: step * 5, estimated: true, at: t0 + step * 100 });
    }
  }
  const snap = agg.snapshot(t0 + 1000);
  check('12 路聚合 = 600 token / 约 600 tok/s',
    snap.totalTokens === 600 && near(snap.aggRate1s, 600, 30),
    `total=${snap.totalTokens} agg=${snap.aggRate1s}`);
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
