// MemChain 记忆检索 100 题难版基准：隔离 sidecar + 合成带标准答案数据集
// 每条事实 2 问（关键词问法 / 反查改写问法）x 50 事实 = 100 查询；hybrid 与 bm25 基线同题对照
// 用法：先起隔离 sidecar（MEMCHAIN_PORT=17898 MEMCHAIN_DATA_DIR=$(mktemp -d) node sidecar/server.mjs），
// 再 node tests/bench-hard.mjs [--summary]；MEMCHAIN_BENCH_BASE 可改地址。默认输出 JSON，
// --summary 只打分问法对比表。数据集与 2026-12-21 难版一致，勿改题面以便纵向对比。
const BASE = process.env.MEMCHAIN_BENCH_BASE || 'http://127.0.0.1:17898';
const A = ['青岚','雾桥','星野','澜江','枫屿','云杉','沧海','白鹭','金穗','松涛','竹影','梅岭','荷塘','雪原','晨光','晚霞','清泉','碧空','丹枫','银杏','玉兰','海棠','紫藤','梧桐','芦苇'];
const B = ['计划','项目','方案','工程','课题','行动','系统','平台','工坊','联盟'];
const ATTRS = [
  {k:'预算', syn:'经费额度', unit:'元'}, {k:'截止日期', syn:'完成期限', unit:''},
  {k:'负责人', syn:'主理人', unit:''}, {k:'会议地点', syn:'开会场所', unit:''},
  {k:'目标人数', syn:'招募规模', unit:'人'}, {k:'核心技术', syn:'关键技术路线', unit:''},
  {k:'风险等级', syn:'风险评级', unit:''}, {k:'验收标准', syn:'交付门槛', unit:''},
  {k:'合作单位', syn:'协作机构', unit:''}, {k:'里程碑', syn:'阶段节点', unit:''},
];
const VALS = ['三千五百','下周五','陈晓峰','三号楼报告厅','四十五','分层缓存','中等偏高','双人复核通过','市图书馆','原型演示','八千二百','月底前','刘思远','创新中心二楼','六十','链式索引','低风险','实测数据达标','青年志愿者协会','内部试运行','一万二千','寒假前','赵一诺','实验楼四层','三十','本地向量召回','需要跟踪','用户反馈满意','校企合作部','公开答辩','五千六百','开学第一周','周子航','图书馆研讨室','八十','因果指针预取','可控','性能指标合格','社区服务中心','版本冻结','九千四百','清明假期后','吴佳怡','体育馆会议室','二十五','摘要压缩','较高','安全审查通过','科技创新协会','正式上线'];
const CTX = ['团队在周会上确认了这项安排并记录在案','这是上次讨论后形成的结论，后续按此执行','相关细节已经同步给所有成员知悉','该决定经过两轮评审后最终确定','记录中特别标注了这一条，需要重点跟进'];

const facts = [], nodes = [], queries = [];
let nid = 0;
for (let i = 0; i < 50; i++) {
  const entity = A[i % 25] + B[Math.floor(i / 25) * 5 + (i % 5)] + (i >= 25 ? '二期' : '');
  const attr = ATTRS[i % 10], val = VALS[i];
  const body = `${entity}的${attr.k}是${val}${attr.unit}。${CTX[i % 5]}，${entity}后续工作围绕${attr.k}展开。`;
  const id = 'fact-' + i;
  facts.push({id, entity, attr: attr.k, val});
  nodes.push({id, body, kind: i % 2 ? 'TAG 关键点' : 'RAG 语义点', score: 60 + (i % 40)});
  // 3 条干扰：同属性同语境、不同实体不同值
  for (let d = 0; d < 3; d++) {
    const de = A[(i + 7 + d * 5) % 25] + B[(i + d * 3) % 10] + '备选' + d;
    const dv = VALS[(i + 13 + d * 17) % 50];
    nodes.push({id: `dist-${i}-${d}`, body: `${de}的${attr.k}是${dv}${attr.unit}。${CTX[(i + d) % 5]}，${de}后续工作围绕${attr.k}展开。`,
      kind: d % 2 ? 'RAG 语义点' : 'TAG 关键点', score: 40 + ((i + d) % 50)});
  }
  queries.push({q: `${entity}的${attr.syn}定下来了吗`, expect: id, type: '关键词问法'});
  queries.push({q: `之前定的${attr.syn}是${val.slice(0,2)}开头的那个项目叫什么`, expect: id, type: '改写问法'});
}
// 分 10 个会话、父链相连、SLC 分层按新旧
const sessions = [];
for (let s = 0; s < 10; s++) {
  const slice = nodes.slice(s * 20, s * 20 + 20);
  sessions.push({id: 'bench-s' + s, title: '基准会话' + s, created: Date.now() - 86400000, updated: Date.now(),
    messages: [], nodes: slice.map((n, j) => ({...n, title: n.body.slice(0, 24), tags: [], keys: [],
      layer: j < 4 ? 'L1' : j < 12 ? 'L2' : 'L3', parent: j ? slice[j - 1].id : null,
      created: Date.now() - (20 - j) * 3600000}))});
}
async function call(path, opts) { const r = await fetch(BASE + path, opts); return r.json(); }
const health = await call('/api/health');
const put = await call('/api/state', {method: 'PUT', headers: {'content-type': 'application/json', 'x-memchain-client': '1'},
  body: JSON.stringify({state: {sessions}})});
// 提炼功能单独验：新会话消息 -> extract
await call('/api/state', {method: 'PUT', headers: {'content-type': 'application/json', 'x-memchain-client': '1'},
  body: JSON.stringify({state: {sessions: [...sessions, {id: 'bench-extract', title: '提炼测试', created: Date.now(), updated: Date.now(),
    messages: [{role: 'user', text: '决定把发布日期定在下周三，目标是完成全部联调，计划已经确认'}, {role: 'assistant', text: '好的，已记录发布计划和联调目标，后续跟进'}], nodes: []}]}})});
const extract = await call('/api/memory/extract', {method: 'POST', headers: {'content-type': 'application/json', 'x-memchain-client': '1'},
  body: JSON.stringify({sessionId: 'bench-extract'})});

async function run(mode) {
  const rows = [];
  for (const [idx, qq] of queries.entries()) {
    const t0 = performance.now();
    const r = await call(`/api/memory/search?q=${encodeURIComponent(qq.q)}&limit=5&mode=${mode}`);
    const ms = performance.now() - t0;
    const ids = (r.results || []).map(x => x.id);
    const rank = ids.indexOf(qq.expect) + 1;
    rows.push({idx: idx + 1, type: qq.type, q: qq.q, expect: qq.expect, rank: rank || null,
      top1: ids[0] || null, ms: +ms.toFixed(2),
      layers: (r.results || []).map(x => x.layer),
      injectedChars: (r.results || []).reduce((a, x) => a + (x.body || '').length, 0)});
  }
  return rows;
}
const hybrid = await run('hybrid');
const slcAfterHybrid = await call('/api/memory/slc');
const bm25 = await run('bm25');
const hybridRepeat = await run('hybrid'); // 第二遍看 SLC 预取命中
const slcFinal = await call('/api/memory/slc');
const rebalance = await call('/api/memory/slc/rebalance', {method: 'POST', headers: {'content-type': 'application/json', 'x-memchain-client': '1'}, body: JSON.stringify({budgetNodes: 100})});
const slcAfterRebalance = await call('/api/memory/slc');

function agg(rows) {
  const n = rows.length, ms = rows.map(r => r.ms).sort((a, b) => a - b);
  const byType = {};
  for (const t of ['关键词问法', '改写问法']) {
    const sub = rows.filter(r => r.type === t);
    byType[t] = {n: sub.length, recall5: sub.filter(r => r.rank && r.rank <= 5).length / sub.length,
      acc1: sub.filter(r => r.rank === 1).length / sub.length};
  }
  return {n, recall5: rows.filter(r => r.rank && r.rank <= 5).length / n,
    acc1: rows.filter(r => r.rank === 1).length / n,
    mrr: rows.reduce((a, r) => a + (r.rank ? 1 / r.rank : 0), 0) / n,
    avgMs: rows.reduce((a, r) => a + r.ms, 0) / n,
    p50Ms: ms[Math.floor(n * 0.5)], p95Ms: ms[Math.floor(n * 0.95)], maxMs: ms[n - 1],
    avgInjectedChars: rows.reduce((a, r) => a + r.injectedChars, 0) / n, byType,
    misses: rows.filter(r => !r.rank).map(r => ({q: r.q, expect: r.expect, top1: r.top1}))};
}
const fullChars = nodes.reduce((a, n) => a + n.body.length, 0);
const out = {generatedAt: new Date().toISOString(), health, put, extractCreated: extract.created,
  corpus: {facts: 50, distractors: 150, nodes: nodes.length, sessions: 10, fullChars},
  hybrid: agg(hybrid), bm25: agg(bm25), hybridRepeat: agg(hybridRepeat),
  slcAfterHybrid, slcFinal, rebalance, slcAfterRebalance, rows: hybrid, bm25Rows: bm25};
if (process.argv.includes('--summary')) {
  const pct = x => (x * 100).toFixed(1) + '%';
  console.log('模式        Acc@1   Recall@5  MRR    均延迟   P95     关键词Acc@1  反查Acc@1');
  for (const [name, a] of [['hybrid', out.hybrid], ['bm25', out.bm25], ['hybrid二遍', out.hybridRepeat]])
    console.log(name.padEnd(12) + [pct(a.acc1), pct(a.recall5), a.mrr.toFixed(3),
      a.avgMs.toFixed(1) + 'ms', a.p95Ms.toFixed(1) + 'ms',
      pct(a.byType['关键词问法'].acc1), pct(a.byType['改写问法'].acc1)]
      .map(s => s.padEnd(9)).join(''));
  const miss = out.hybrid.misses;
  console.log('hybrid 未进前5:', miss.length, miss.map(m => m.q).join(' | ') || '无');
} else console.log(JSON.stringify(out, null, 1));
