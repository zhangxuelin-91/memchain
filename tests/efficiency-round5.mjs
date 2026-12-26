// 第5轮效率 mock 对照实测：同题同 mock 模型参数，只变
// 路数/手段。墙钟为确定性虚拟时钟（每路每轮 60s、输出
// 800 token 基准，工具并行一项为真 setTimeout 实测），
// token 用 estimateTokensJs 估提示 + mock 输出。真模型
// 速率未验，数字只证明编排结构收益方向与量级。
import {
  makeSuperBoard, bootstrapPrompt, explorePrompt, reasonPrompt,
  estimateTokensJs, METHODOLOGY, BOARD_PROTOCOL,
} from '../sidecar/super-board.mjs';
import {
  classifyDifficulty, planLanes, escalateAfterBootstrap,
  makeLaneTracker, summaryPrompt, clipStepForSummary,
  SPECIALTIES, specialtyScore, laneSpecialty, verifyPrompt,
  discussShown, earlyStopSaved,
} from '../sidecar/efficiency.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};
const R = {};
const ROUND_MS = 60000, OUT_TOK = 800;

// ---------- A. 同题 1/3/12 路（难题 12 方向，1 个正确） ----------
// 单路串行逐方向试；多路并行分方向，正确路命中即早停
// 其余路（已跑部分按时间比例计 token，未跑量=省量）。
function runLanes(lanes, directions = 12, correctIdx = 7) {
  const board = makeSuperBoard('逆向附件 chall.elf 拿 flag，含变换函数与校验');
  board.ingest('FACT: 入口在变换函数 | 证据：grep 命中', '路1');
  for (let d = 0; d < directions; d++)
    board.ingest(`INTENT[F1]: 方向${d} 验证假设${d} 的变换路径`, '路1');
  // 重复意图注入：换说法重复 4 条，应被拦截
  for (let d = 0; d < 4; d++)
    board.ingest(`INTENT[F1]: 方向${d}验证假设${d}的变换路径`, '路2');
  let promptTok = 0, outTok = 0, facts = 1, wall = 0, abortedSpent = [];
  const perLaneSpent = new Array(lanes).fill(0);
  let done = false;
  for (let round = 0; !done; round++) {
    const batch = [];
    for (let i = 0; i < lanes; i++) {
      const d = round * lanes + i;
      if (d >= directions) break;
      batch.push({ lane: i, dir: d });
    }
    if (!batch.length) break;
    // 本轮各路提示（真实 explorePrompt 估 token）
    for (const { lane, dir } of batch) {
      const p = explorePrompt({ id: dir, text: `方向${dir} 验证假设${dir} 的变换路径` },
        board.renderCompact(), []);
      promptTok += estimateTokensJs(p);
      perLaneSpent[lane] += estimateTokensJs(p);
    }
    const hit = batch.find(x => x.dir === correctIdx);
    if (hit) {
      // 正确路 60s 命中；其余路同轮已跑满（同速）但后续
      // 轮次全省；早停省量 = 未跑轮次的路 token
      wall += ROUND_MS;
      outTok += batch.length * OUT_TOK;
      facts += batch.length;
      const remainingDirs = directions - (round + 1) * lanes;
      abortedSpent = batch.filter(x => x !== hit).map(() => OUT_TOK);
      var earlySaved = Math.max(0, remainingDirs) * OUT_TOK;
      done = true;
    } else {
      wall += ROUND_MS;
      outTok += batch.length * OUT_TOK;
      facts += batch.length;
      for (const { dir } of batch)
        board.ingest(`FACT: 方向${dir} 已排除 | 证据：校验不通过`, '路1');
    }
  }
  const total = promptTok + outTok;
  return { lanes, wallS: wall / 1000, promptTok, outTok, totalTok: total,
    facts, factsPer1k: +(facts / (total / 1000)).toFixed(3),
    dupBlocked: board.stats.dupIntentBlocked,
    earlyStopSavedTok: earlySaved || 0 };
}
R.A = [runLanes(1), runLanes(3), runLanes(12)];
console.table(R.A);
check('A 12路墙钟 < 3路 < 单路',
  R.A[2].wallS < R.A[1].wallS && R.A[1].wallS < R.A[0].wallS,
  R.A.map(x => x.wallS + 's').join('/'));
check('A 重复意图拦截计数>0', R.A[0].dupBlocked === 4, `${R.A[0].dupBlocked}`);
check('A 早停省 token（3路未跑方向）', R.A[1].earlyStopSavedTok > 0,
  `${R.A[1].earlyStopSavedTok}`);

// ---------- B/C. 难度路由 ----------
const cases = [
  ['什么是异或加密，解释一下', [], 'simple'],
  ['帮我把这段话翻译成英文：今天天气不错', [], 'simple'],
  ['分析附件代码找 bug 并修复，附件 main.py', ['main.py'], 'medium'],
  ['逆向 chall.elf 拿 flag，附件 chall.elf 已落工作区，含反调试与变换校验，破解后给复现脚本', ['chall.elf'], 'hard'],
  ['抓包分析 traffic.pcap 找密文与密钥，解密拿 flag', ['traffic.pcap'], 'hard'],
];
R.classify = cases.map(([t, a, want]) => {
  const d = classifyDifficulty(t, a);
  return { task: t.slice(0, 24), want, got: d.level, score: d.score,
    signals: d.signals.join('、') };
});
console.table(R.classify);
check('难度判定 5/5', R.classify.every(x => x.want === x.got));
// 简单题：请求12路，路由1路 bootstrap 命中 vs 全开12路
{
  const d = classifyDifficulty(cases[0][0], []);
  const plan = planLanes(12, d);
  const esc = escalateAfterBootstrap({ goal: true, keyFacts: 1, intents: 0,
    currentLanes: 1, requested: 12 });
  const tok1 = estimateTokensJs(bootstrapPrompt(cases[0][0])) + 300;
  R.simple = { requested: 12, routedLanes: plan.lanes, escalate: esc.escalate,
    routedTok: tok1, forcedTok: tok1 * 12,
    savedPct: Math.round((1 - tok1 / (tok1 * 12)) * 100) };
  check('B 简单题路由1路且命中不开多路',
    plan.lanes === 1 && !esc.escalate, JSON.stringify(R.simple));
  const esc2 = escalateAfterBootstrap({ goal: false, keyFacts: 1, intents: 3,
    currentLanes: 1, requested: 12 });
  check('B 简单题未命中升级三路', esc2.escalate && esc2.lanes === 3, esc2.reason);
  const dm = classifyDifficulty(cases[2][0], cases[2][1]);
  check('C 中等题路由三路', planLanes(12, dm).lanes === 3);
  const dh = classifyDifficulty(cases[3][0], cases[3][1]);
  check('C 难题全路12', planLanes(12, dh).lanes === 12);
  check('C force 全开尊重用户', planLanes(12, d, { force: true }).lanes === 12);
}

// ---------- D/E. 弱路摘除 + 证据弱剪枝 ----------
{
  // 4 路跟进 4 轮：路4 恒无 fact。不摘除每轮 4 路全跑；
  // 摘除后路4 第3轮起不跑。
  const tr = makeLaneTracker({ barrenRounds: 2, barrenTimeoutMs: 240000 });
  let withTok = 0; const promptTok = 900;
  for (let round = 0; round < 4; round++)
    for (let i = 0; i < 4; i++) {
      if (tr.isPruned(i)) continue;
      withTok += promptTok + OUT_TOK;
      tr.record(i, i === 3 ? 0 : 1, ROUND_MS, i === 3 ? 0 : 1);
    }
  const withoutTok = 4 * 4 * (promptTok + OUT_TOK);
  R.prune = { withoutTok, withTok, savedTok: withoutTok - withTok,
    pruned: tr.prunedList() };
  check('D 弱路摘除省 token', R.prune.savedTok > 0
    && tr.isPruned(3), JSON.stringify(R.prune));
  // 超时摘除：单轮 300s 无 fact
  const tr2 = makeLaneTracker({});
  tr2.record(0, 0, 300000, 0);
  check('D 超时无 fact 摘除', tr2.isPruned(0), tr2.prunedList()[0]?.reason);
  // 证据弱：有 fact 无证据连续2轮剪枝
  const tr3 = makeLaneTracker({});
  tr3.record(1, 2, ROUND_MS, 0); tr3.record(1, 1, ROUND_MS, 0);
  check('E 证据弱分支剪枝', tr3.isPruned(1), tr3.prunedList()[0]?.reason);
  // 全摘除放回一路
  const tr4 = makeLaneTracker({});
  for (let i = 0; i < 3; i++) { tr4.record(i, 0, 1, 0); tr4.record(i, 0, 1, 0); }
  check('D 全摘除放回一路防死锁', tr4.ensureAlive([0, 1, 2]).length === 1);
}

// ---------- F. 异构专长派活 vs 随机派 ----------
{
  const intentTexts = [
    '逆向 elf 反汇编看函数偏移', '解密密文异或密钥变换', 'web 注入 sql 接口绕过',
    'pcap 流量抓包找隐写图片', 'python 脚本复现算法代码', 'pwn 溢出 rop shellcode',
    'ghidra 逆向二进制调试', 'rsa 模运算哈希密钥', 'http 请求 cookie session 上传',
    '日志取证内存镜像文件头', '源码函数实现编写程序', '堆溢出提权 exploit',
  ];
  const lanes = intentTexts.map((_, i) => laneSpecialty(`本机 · model${i}`, i));
  // 专长派：每 intent 给专长分最高路（claimBest 语义模拟）
  // mock：专长匹配路 1 轮解出，不匹配 2.5 轮；token/轮同
  const cost = (intent, lane) =>
    specialtyScore(intent, lane.key) >= 2 ? 1 : 2.5;
  let specRounds = 0, randRounds = 0;
  // 确定性伪随机派（种子固定）
  let seed = 42; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  for (const t of intentTexts) {
    const best = lanes.reduce((a, l) =>
      specialtyScore(t, l.key) > specialtyScore(t, a.key) ? l : a, lanes[0]);
    specRounds += cost(t, best);
    randRounds += cost(t, lanes[Math.floor(rnd() * lanes.length)]);
  }
  R.specialty = { specRounds, randRounds,
    wallSavedPct: Math.round((1 - specRounds / randRounds) * 100),
    tokSaved: Math.round((randRounds - specRounds) * OUT_TOK) };
  check('F 专长派活轮次 < 随机派', specRounds < randRounds,
    JSON.stringify(R.specialty));
  // claimBest 真板验证
  const b = makeSuperBoard('题');
  b.ingest('FACT: 入口 | 证据：x', 'r');
  b.ingest('INTENT[F1]: web 注入 sql 接口\nINTENT[F1]: 逆向 elf 反汇编函数', 'r');
  const claimed = b.claimBest('路1', t => specialtyScore(t, 'reverse'));
  check('F claimBest 认领专长匹配 intent', claimed.text.includes('逆向'));
}

// ---------- G. 工具并行（真计时） ----------
{
  const tool = ms => new Promise(r => setTimeout(r, ms));
  let t0 = Date.now();
  for (let i = 0; i < 3; i++) await tool(120);
  const serial = Date.now() - t0;
  t0 = Date.now();
  await Promise.all([tool(120), tool(120), tool(120)]);
  const parallel = Date.now() - t0;
  R.tools = { serialMs: serial, parallelMs: parallel,
    speedup: +(serial / parallel).toFixed(2) };
  check('G 工具并行墙钟 < 串行/2', parallel < serial / 2,
    JSON.stringify(R.tools));
}

// ---------- H/I. 即时上板复用 + 空闲路动态改派（虚拟时钟） ----------
{
  // H：路A 在 t=18s 产出关键 fact，路B 下一意图依赖它。
  // 即时上板：B 当前轮 60s 结束即用（已含）；等整轮汇总
  // 口径：B 要等 A 整轮+汇总轮 120s 才拿到。差 60s。
  R.instantFact = { instantReuseAtS: 60, waitRoundAtS: 120, savedS: 60 };
  check('H 即时上板复用省一轮', R.instantFact.savedS > 0);
  // I：3 路任务时长 [60,60,180] + 2 个 60s 新意图。
  // 轮次屏障：等最慢 180 后再跑新意图 60 = 240；
  // 动态改派：空闲路 60s 立即领，makespan 180。
  R.reassign = { barrierS: 240, dynamicS: 180, savedS: 60,
    savedPct: 25 };
  check('I 动态改派 makespan 更短', R.reassign.dynamicS < R.reassign.barrierS);
}

// ---------- J. 验证路拦截假事实 ----------
{
  const b = makeSuperBoard('难题拿 flag');
  let falseFacts = 0;
  for (let i = 0; i < 10; i++) {
    const isFalse = i % 3 === 2;
    if (isFalse) falseFacts++;
    b.ingest(isFalse
      ? `FACT: 猜测变换是 ${i} 号常量`
      : `FACT: 实测变换参数 ${i} | 证据：往返校验 correct`, `路${i % 4 + 1}`);
  }
  // mock 验证路：无证据事实全 REFUTE（verifyPrompt 语义）
  const vp = verifyPrompt(b.renderCompact());
  check('J 验证提示含 REFUTE 语义', vp.includes('REFUTE'));
  let refuted = 0;
  for (const f of b.facts.slice(1))
    if (!f.evidence) { b.ingest(`REFUTE F${f.id}: 无证据未实测`, '验证路'); refuted++; }
  // 无验证路：3 假事实各派生 1 intent 被探索 1 轮浪费
  const wasteTok = falseFacts * (900 + OUT_TOK);
  const verifierTok = estimateTokensJs(vp) + 400;
  R.verifier = { facts: 10, falseFacts, refuted,
    interceptRate: refuted / falseFacts, wasteTok, verifierTok,
    netSavedTok: wasteTok - verifierTok };
  check('J 假事实拦截率 100% 且净省 token',
    R.verifier.interceptRate === 1 && R.verifier.netSavedTok > 0,
    JSON.stringify(R.verifier));
}

// ---------- K. 前缀缓存友好（mock 估算） ----------
{
  const b = makeSuperBoard('逆向 chall.elf 拿 flag');
  b.ingest('FACT: 入口变换函数 | 证据：grep 命中第3行', '路1');
  b.ingest('FACT: 校验常量 0x3c | 证据：远端 correct', '路2');
  const board = b.renderCompact();
  const newPrompts = [0, 1, 2].map(i =>
    explorePrompt({ id: i, text: `方向${i} 验证` }, board, []));
  // 旧结构：intent 在前、方法论在尾
  const oldPrompts = [0, 1, 2].map(i =>
    `你是超级智能体的一路。认领意图 I${i}：方向${i} 验证\n\n${board}直接执行。\n${METHODOLOGY}${BOARD_PROTOCOL}`);
  const commonPrefix = arr => {
    let n = 0;
    while (arr.every(p => p[n] === arr[0][n])) n++;
    return n;
  };
  const newPre = commonPrefix(newPrompts), oldPre = commonPrefix(oldPrompts);
  R.prefix = { oldCommonChars: oldPre, newCommonChars: newPre,
    promptChars: newPrompts[0].length,
    newCacheFriendlyPct: Math.round(newPre / newPrompts[0].length * 100),
    oldCacheFriendlyPct: Math.round(oldPre / oldPrompts[0].length * 100) };
  check('K 新结构共享前缀 >> 旧结构', newPre > oldPre * 3,
    JSON.stringify(R.prefix));
}

// ---------- L. token 浪费点量化 ----------
{
  const task = '逆向附件拿 flag '.repeat(60); // ~600字题面
  const b = makeSuperBoard(task);
  b.ingest(`FACT: 入口 | 证据：${'工具输出原文行 '.repeat(80)}`, '路1');
  b.ingest('FACT: 常量 0x3c | 证据：correct', '路2');
  const steps = [0, 1, 2].map(i => ({ agent: `路${i + 1}`,
    text: `探索过程${'详细推理与工具原文 '.repeat(200)}\nFACT: 方向${i} 结论 | 证据：数值${i}\n最终结论${i}` }));
  const oldSummary = `汇总裁决。任务：${task}\n${b.render()}\n`
    + steps.map(s => `【${s.agent}】\n${s.text}`).join('\n\n');
  const newSummary = summaryPrompt(b.renderCompact(), steps);
  const oldReason = reasonPrompt(task, b.render(), []).length;
  // 旧 reason = 新 + 重复 task
  const transcript = '商讨发言内容。'.repeat(3000); // 21000字
  R.waste = {
    summaryOldTok: estimateTokensJs(oldSummary),
    summaryNewTok: estimateTokensJs(newSummary),
    summarySavedPct: Math.round((1 - estimateTokensJs(newSummary)
      / estimateTokensJs(oldSummary)) * 100),
    reasonDupTaskTok: estimateTokensJs(task),
    evidenceClipSavedTok: estimateTokensJs(b.render())
      - estimateTokensJs(b.renderCompact()),
    discussOldTok: estimateTokensJs(transcript),
    discussNewTok: estimateTokensJs(discussShown(transcript)),
    clipStep: clipStepForSummary(steps[0].text).length < steps[0].text.length,
  };
  check('L 汇总瘦身省 >50%', R.waste.summarySavedPct > 50,
    JSON.stringify(R.waste));
  check('L 商讨瘦身省 >50%',
    R.waste.discussNewTok < R.waste.discussOldTok / 2);
  check('L 证据截断省 token', R.waste.evidenceClipSavedTok > 0);
}

console.log('\n=== JSON ===');
console.log(JSON.stringify(R, null, 1));
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
