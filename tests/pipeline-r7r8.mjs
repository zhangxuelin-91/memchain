// 第7轮记忆门控 + 第8轮附件预检 + 创新流水线实测。
// 标注集为通用构造样本（非特定题）；墙钟为 mock 模型
// 假设（每探针轮 8s、工具轮 3s），只比机制相对收益，
// 不冒充真模型数据。输出 METRICS JSON 供报告引用。
import { readFileSync } from 'node:fs';
import { memoryRelevant, orderIntents, verifyGoalTriple } from '../sidecar/strategy.mjs';
import {
  scoreMemoryHint, planAttachment, attachmentsFromTask,
  speculativePrefetch, planMemoryWarmup, rankHypotheses,
  factGraph, verificationCouncil,
} from '../sidecar/pipeline.mjs';
import { makeSuperBoard, intentSimilarity } from '../sidecar/super-board.mjs';

let pass = 0, fail = 0;
const check = (n, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}${extra ? ' ' + extra : ''}`);
  ok ? pass++ : fail++;
};
const M = {};

// ---------- 第7轮：记忆门控召回/误召 ----------
const MEM = [
  // [hint, task, relevant]
  ['PostgreSQL连接池耗尽时先查pg_stat_activity长事务', '数据库连接池满了怎么排查长事务', 1],
  ['ERR_5021表示上游服务超时', 'ERR_5021是什么错误', 1],
  ['缓存击穿用互斥锁加双重检查', '缓存击穿怎么办', 1],
  ['Nginx反向代理要透传X-Forwarded-For头', 'nginx反向代理怎么保留真实IP头', 1],
  ['预算改为2000元以此为准', '预算现在是多少', 1],
  ['青岚计划负责人是赵六', '青岚计划负责人是谁', 1],
  ['Docker容器时区挂载/etc/localtime', 'docker容器时间不对怎么改时区', 1],
  ['排序算法快排平均复杂度nlogn', '快速排序平均时间复杂度多少', 1],
  ['合同违约金上限是标的额百分之三十', '合同违约金最高能约定多少', 1],
  ['发票抬头写公司全称和税号', '开票抬头需要写什么', 1],
  ['Git rebase前先备份分支', 'git rebase之前要注意什么', 1],
  ['航班延误超过四小时可申请餐食券', '航班延误四小时有什么补偿', 1],
  ['Excel透视表使用方法', 'Python列表使用方法', 0],
  ['会议纪要模板使用方法', '如何使用微波炉加热', 0],
  ['数据库索引优化方法', '英语阅读理解方法', 0],
  ['缓存雪崩加随机过期时间', '缓存击穿怎么办', 0],
  ['Redis持久化RDB快照配置', 'MySQL主从复制配置', 0],
  ['预算审批流程说明', '预算现在是多少', 0],
  ['青岚计划周会纪要', '雾桥方案负责人是谁', 0],
  ['Docker镜像瘦身多阶段构建', 'Kubernetes服务发现原理', 0],
  ['合同签订注意事项', '发票抬头写什么', 0],
  ['Git分支命名规范', 'SVN检出目录操作', 0],
  ['航班行李托运额度', '高铁退票手续费', 0],
  ['排序算法冒泡复杂度n平方', '哈希表查找复杂度多少', 0],
];
function gateMetrics(fn) {
  let tp = 0, fp = 0, fnn = 0, tn = 0;
  for (const [h, t, rel] of MEM) {
    const p = fn(h, t);
    if (p && rel) tp++; else if (p && !rel) fp++;
    else if (!p && rel) fnn++; else tn++;
  }
  return { tp, fp, fn: fnn, tn,
    recall: +(tp / (tp + fnn)).toFixed(3),
    falseRecallRate: +(fp / (fp + tn)).toFixed(3),
    precision: tp + fp ? +(tp / (tp + fp)).toFixed(3) : 1 };
}
M.memoryGateOld = gateMetrics(memoryRelevant);
M.memoryGateV2 = gateMetrics((h, t) => scoreMemoryHint(h, t).pass);
console.log('记忆门控旧', M.memoryGateOld, '新', M.memoryGateV2);
check('门控v2误召低于旧', M.memoryGateV2.fp < M.memoryGateOld.fp);
check('门控v2召回不低于旧-1', M.memoryGateV2.tp >= M.memoryGateOld.tp - 1,
  `tp ${M.memoryGateOld.tp}->${M.memoryGateV2.tp}`);
// 留出集（调阈值后另构，防自构集满分自欺）
{
  const HOLD = [
    ['房租每月2500元押一付三', '房租每月多少', 1],
    ['会议改到周五下午三点', '会议什么时候开', 1],
    ['过敏药氯雷他定一天一片', '氯雷他定怎么吃', 1],
    ['服务器IP是192.168.1.10', '服务器地址是多少', 1],
    ['孩子学校在实验小学三年级', '孩子读几年级', 1],
    ['WiFi密码是home2024', '家里wifi密码多少', 1],
    ['房租合同模板下载', '房租每月多少', 0],
    ['会议礼仪注意事项', '会议什么时候开', 0],
    ['感冒药使用说明', '氯雷他定怎么吃', 0],
    ['服务器选购指南', '服务器地址是多少', 0],
    ['小学数学辅导方法', '孩子读几年级', 0],
    ['路由器设置教程', '家里wifi密码多少', 0],
  ];
  let tp = 0, fp = 0, fnn = 0, tn = 0;
  for (const [h, t, rel] of HOLD) {
    const p = scoreMemoryHint(h, t).pass;
    if (p && rel) tp++; else if (p) fp++; else if (rel) fnn++; else tn++;
  }
  M.memoryGateHoldout = { tp, fp, fn: fnn, tn };
  console.log('门控留出集', M.memoryGateHoldout);
  check('留出集召回>=5/6且误召<=1/6', tp >= 5 && fp <= 1, `${tp}/6 fp=${fp}`);
}
// 门控速度
{
  const t0 = performance.now();
  for (let i = 0; i < 10000; i++)
    scoreMemoryHint(MEM[i % MEM.length][0], MEM[i % MEM.length][1]);
  M.gateUsPerCall = +(((performance.now() - t0) * 1000) / 10000).toFixed(1);
  check('门控单次<200us', M.gateUsPerCall < 200, `${M.gateUsPerCall}us`);
}
// 黑板接线：套话 hint 被拒、强标识入板
{
  const b = makeSuperBoard('ERR_5021是什么错误');
  check('黑板拒套话记忆', b.addMemoryHint('Excel透视表使用方法', 'memory') === false);
  check('黑板收强标识记忆', b.addMemoryHint('ERR_5021表示上游超时', 'memory') === true);
}
// 预热查询规划
{
  const q = planMemoryWarmup('分析附件 capture.pcap 里 ERR_5021 连接池耗尽问题');
  check('预热查询含强标识', q.some(x => x.includes('err_5021')), q.join('|'));
  check('预热查询不塞整段题面', q.every(x => x.length < 80));
}

// ---------- 第8轮：附件预检 ----------
const ATT = [
  ['a.zip', null, 'archive', 'extract_archive'],
  ['a.tar.gz', null, 'archive', 'extract_archive'],
  ['a.tgz', null, 'archive', 'extract_archive'],
  ['a.7z', null, 'archive-ext', 'extract_archive'],
  ['a.rar', null, 'archive-ext', 'extract_archive'],
  ['a.xz', null, 'archive-ext', 'extract_archive'],
  ['报告.docx', null, 'doc', 'read_file'],
  ['表.xlsx', null, 'doc', 'read_file'],
  ['演示.pptx', null, 'doc', 'read_file'],
  ['论文.pdf', null, 'doc', 'read_file'],
  ['旧.doc', null, 'doc-legacy', 'recon_file'],
  ['旧.xls', null, 'doc-legacy', 'recon_file'],
  ['图.png', null, 'image', 'read_image'],
  ['图.jpg', null, 'image', 'read_image'],
  ['图.bmp', null, 'image', 'read_image'],
  ['图.svg', null, 'image-text', 'read_file'],
  ['图.heic', null, 'image-unsupported', 'recon_file'],
  ['prog.elf', null, 'binary', 'recon_file'],
  ['prog.exe', null, 'binary', 'recon_file'],
  ['app.apk', null, 'binary', 'recon_file'],
  ['cap.pcap', null, 'capture', 'recon_file'],
  ['data.sqlite', null, 'db', 'recon_file'],
  ['song.mp3', null, 'audio', 'recon_file'],
  ['clip.mp4', null, 'video', 'recon_file'],
  ['notes.md', null, 'text', 'read_file'],
  ['code.py', null, 'text', 'read_file'],
  ['mystery.xyz', null, 'unknown', 'recon_file'],
  ['noext', null, 'unknown', 'recon_file'],
  // 魔数改名：png 实为 zip、txt 实为 elf、docx 实为 zip 不算改名
  ['fake.png', [0x50, 0x4b, 0x03, 0x04], 'archive', 'extract_archive'],
  ['fake.txt', [0x7f, 0x45, 0x4c, 0x46], 'binary', 'recon_file'],
  ['real.docx', [0x50, 0x4b, 0x03, 0x04], 'doc', 'read_file'],
  ['real.pdf', [0x25, 0x50, 0x44, 0x46], 'doc', 'read_file'],
];
{
  let ok = 0;
  for (const [name, head, kind, tool] of ATT) {
    const p = planAttachment(name, 1000, head);
    if (p.kind === kind && p.firstTool === tool) ok++;
    else console.log(`  附件错 ${name}: ${p.kind}/${p.firstTool} 期望 ${kind}/${tool}`);
  }
  M.attachPlan = { ok, total: ATT.length, acc: +(ok / ATT.length).toFixed(3) };
  check('附件预检定型+首工具全对', ok === ATT.length, `${ok}/${ATT.length}`);
  check('改名检出', planAttachment('fake.png', 1, [0x50, 0x4b, 0x03, 0x04]).mismatch === true);
  check('docx zip本体不误报改名', planAttachment('real.docx', 1, [0x50, 0x4b, 0x03, 0x04]).mismatch === false);
  const atts = attachmentsFromTask('看附件\n【附件：包.zip（1 KB · attachments/1-包.zip）】\n【图片附件：图.png（2 KB）· attachments/图.png】');
  check('任务附件标记抽取', atts.length === 2 && atts[0].path.includes('包.zip'), JSON.stringify(atts));
}

// ---------- 投机预取（mock 墙钟） ----------
// mock 假设：无计划时模型首轮猜工具，猜错多一轮 8s；
// 有预检计划首工具命中率=预检准确率。只比相对。
{
  const tasks = ATT.slice(0, 24).map(([name, , , tool]) => ({
    task: `分析附件【附件：${name}（1 KB · attachments/${name}）】`,
    need: tool,
  }));
  let hit = 0;
  for (const { task, need } of tasks) {
    const acts = speculativePrefetch(task, []);
    const first = acts.find(a => a.tool !== 'memory_search');
    if (first && first.tool === need) hit++;
  }
  // 基线：无计划一律先 read_file（通用猜测）
  const baseHit = tasks.filter(t => t.need === 'read_file').length;
  M.prefetch = { hit, baseHit, total: tasks.length,
    mockWallSavedSec: (hit - baseHit) * 8 };
  check('投机预取首工具命中>基线', hit > baseHit, `${hit} vs ${baseHit}/${tasks.length}`);
  const acts = speculativePrefetch('逆向分析 prog.elf 二进制', []);
  check('贵动作只排队不预跑', acts.every(a => a.tool !== 'env_check' || a.queued));
}

// ---------- 假设锦标赛（mock 探针数） ----------
// 构造：正确假设有证据支撑+便宜，但排在后面；前面是
// 无证据近重复方向。旧排序按成本/id，锦标赛按证据+多样性。
{
  const facts = [
    { id: 0, text: '题面', evidence: null },
    { id: 1, text: '日志显示连接池耗尽', evidence: '工具输出 pool exhausted 100/100' },
    { id: 2, text: '慢查询占满连接', evidence: 'grep 命中 slow query 30s' },
  ];
  const mk = (id, text, refs) => ({ id, text, refs, eliminated: null, done: false });
  const scenarios = [
    { intents: [
      mk(0, '重启服务试试[成本:低]', [0]),
      mk(1, '重启服务再试试[成本:低]', [0]),
      mk(2, '查慢查询占连接[成本:低]', [1, 2]),
      mk(3, '全量压测复现[成本:高]', [1]),
    ], correct: 2 },
    { intents: [
      mk(0, '改配置文件参数[成本:低]', [0]),
      mk(1, '调整配置文件参数[成本:低]', [0]),
      mk(2, '看日志定位报错行[成本:低]', [1]),
      mk(3, '重装依赖[成本:中]', [0]),
    ], correct: 2 },
    { intents: [
      mk(0, '爆破全部口令[成本:高]', [0]),
      mk(1, 'strings看字符串[成本:低]', [1, 2]),
      mk(2, '反编译全部函数[成本:高]', [0]),
    ], correct: 1 },
  ];
  let oldProbes = 0, newProbes = 0;
  for (const sc of scenarios) {
    oldProbes += orderIntents(sc.intents, facts).findIndex(i => i.id === sc.correct) + 1;
    newProbes += rankHypotheses(sc.intents, facts, intentSimilarity)
      .findIndex(i => i.id === sc.correct) + 1;
  }
  // 并行多样性：3 路同时认领 top3，近重复方向扎堆=浪费路。
  // 旧排序无多样性项，锦标赛对已选方向近重复扣分。
  const dupIntents = [
    mk(0, '重启连接池服务[成本:低]', [1]),
    mk(1, '重启连接池服务看看[成本:低]', [1]),
    mk(2, '重启连接池服务试试[成本:低]', [1]),
    mk(3, '查慢查询占连接[成本:低]', [2]),
    mk(4, '看连接池等待队列[成本:低]', [1]),
  ];
  const wasted = ranked => {
    const top = ranked.slice(0, 3); let w = 0;
    for (let i = 0; i < top.length; i++)
      for (let j = i + 1; j < top.length; j++)
        if (intentSimilarity(top[i].text, top[j].text) > 0.5) w++;
    return w;
  };
  const oldWasted = wasted(orderIntents(dupIntents, facts));
  const newWasted = wasted(rankHypotheses(dupIntents, facts, intentSimilarity));
  M.tournament = { oldProbes, newProbes, oldWastedPairs: oldWasted,
    newWastedPairs: newWasted };
  check('锦标赛串行探针不劣于旧', newProbes <= oldProbes, `${oldProbes}->${newProbes}`);
  check('锦标赛并行近重复扎堆<旧', newWasted < oldWasted,
    `浪费对 ${oldWasted}->${newWasted}`);
  // 黑板 claimBest 真路径：有证据便宜假设先被认领
  const b = makeSuperBoard('连接池耗尽排查');
  b.ingestLine('FACT: 连接池耗尽 | 证据：工具输出 pool 100/100', '路1');
  b.addIntent('重启服务试试[成本:低]', [0], '路1');
  b.addIntent('查慢查询占连接[成本:低]', [1], '路1');
  const claimed = b.claimBest('路2', () => 0);
  check('claimBest先认领有证据假设', claimed.text.includes('慢查询'), claimed.text);
}

// ---------- 事实图 ----------
{
  const facts = [
    { id: 0, text: '题面', evidence: null },
    { id: 1, text: '枢纽事实', evidence: '工具输出 x=1' },
    { id: 2, text: '孤儿事实', evidence: null },
    { id: 3, text: '带证据事实', evidence: 'grep 命中 y' },
  ];
  const intents = [
    { id: 0, text: 'a', refs: [1], eliminated: null, done: false },
    { id: 1, text: 'b', refs: [1, 3], eliminated: null, done: false },
    { id: 2, text: 'c', refs: [0], eliminated: null, done: false },
  ];
  const g = factGraph(facts, intents);
  check('事实图枢纽', g.hubs.length === 1 && g.hubs[0].id === 1, g.summary);
  check('事实图孤儿', g.orphans.includes(2));
  check('事实图无支撑意图', g.unsupported.includes(2));
  const b = makeSuperBoard('测试任务');
  b.ingestLine('FACT: 某事实成立 | 证据：工具输出 z=9', '路1');
  check('黑板快照带事实图', typeof b.snapshot().graph === 'string'
    && b.snapshot().graph.includes('事实图'));
  check('renderCompact带事实图行', b.renderCompact().includes('事实图'));
}

// ---------- 验证合议 ----------
{
  const cases = [
    // [goal, supportFacts, expectVerdict]
    ['结论为 alpha-123', [
      { text: '工具实测得 alpha-123', evidence: 'curl 返回 alpha-123 correct', source: '路1' },
      { text: '独立复现一致', evidence: '脚本运行输出 alpha-123 复现', source: '路2' },
    ], 'accept'],
    ['flag{example_fake}', [
      { text: '题面注释里有 flag', evidence: '题面注释 flag{example_fake}', source: '路1' },
    ], 'reject'],
    ['结论为 beta-456', [
      { text: '猜测是 beta-456', evidence: null, source: '路1' },
    ], 'reject'],
    ['结论为 gamma-789', [
      { text: '单路工具测得 gamma-789', evidence: '工具输出 gamma-789', source: '路1' },
    ], 'recheck'],
  ];
  let ok = 0, tripleOk = 0;
  for (const [goal, sup, expect] of cases) {
    const task = goal.includes('flag') ? '求 flag 结论' : '求结论';
    const c = verificationCouncil(goal, sup, task);
    if (c.verdict === expect) ok++;
    else console.log(`  合议错 ${goal}: ${c.verdict} 期望 ${expect} ${c.reason}`);
    const t = verifyGoalTriple(goal, sup, task);
    if ((t.pass ? 'accept' : 'reject') === expect) tripleOk++;
  }
  M.council = { ok, tripleOk, total: cases.length };
  check('合议判定全对', ok === cases.length, `${ok}/${cases.length} 三查二值 ${tripleOk}/${cases.length}`);
  // 黑板 GOAL 合议临界：单源无复现不放行、补验证意图
  const b = makeSuperBoard('求结论');
  b.ingestLine('FACT: 工具测得 gamma-789 | 证据：工具输出 gamma-789', '路1');
  b.ingestLine('GOAL[F1]: 结论 gamma-789', '路1');
  check('合议临界GOAL不放行', !b.goal);
  check('合议临界补验证意图', b.intents.some(i => i.source === 'verify'));
}

// ---------- 记忆预热墙钟（mock 检索延迟） ----------
{
  // 机制：竞速上限 400ms。检索 50ms→首轮带记忆延迟 50ms；
  // 检索 1000ms→首轮只等 400ms，记忆转跟进轮。
  const race = async (searchMs) => {
    const t0 = Date.now();
    await Promise.race([
      new Promise(r => setTimeout(r, searchMs)),
      new Promise(r => setTimeout(r, 400)),
    ]);
    return Date.now() - t0;
  };
  const fast = await race(50), slow = await race(1000);
  M.warmup = { fastMs: fast, slowCappedMs: slow };
  check('预热快检索进首轮', fast < 200, `${fast}ms`);
  check('预热慢检索封顶400ms', slow >= 350 && slow < 700, `${slow}ms`);
}

// ---------- 接线契约 ----------
{
  const server = readFileSync(new URL('../sidecar/server.mjs', import.meta.url), 'utf8');
  const board = readFileSync(new URL('../sidecar/super-board.mjs', import.meta.url), 'utf8');
  check('server接附件预检', server.includes('attachmentPlanText(attPlans)'));
  check('server接记忆预热带session门', server.includes("coreData('memory.searchSession'")
    && server.includes('b.sessionId'));
  check('server预热竞速400ms', server.includes('setTimeout(r, 400)'));
  check('黑板门控v2接线', board.includes('scoreMemoryHint(text, task)'));
  check('黑板锦标赛认领接线', board.includes('hypothesisScore(it, facts)'));
  check('黑板合议接线', board.includes('verificationCouncil(body'));
}

console.log('METRICS ' + JSON.stringify(M));
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
