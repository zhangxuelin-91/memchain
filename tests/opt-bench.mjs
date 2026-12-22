// Unified optimization bench: hard100 (D=3), doubled (D=6), extra paraphrase subsets, causal multi-hop.
// Usage: node bench.mjs [label]   (server on 17895, data /tmp/mc-opt)
import { writeFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
const BASE = 'http://127.0.0.1:17895';
const label = process.argv[2] || 'run';
async function api(p, opts) { const r = await fetch(BASE + p, opts); return r.json(); }
const putState = sessions => api('/api/state', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
  body: JSON.stringify({ state: { sessions, shareGroups: [] } }) });
async function cleanup() {
  const s = await api('/api/sessions');
  for (const x of s.sessions || []) await fetch(BASE + '/api/sessions/' + encodeURIComponent(x.id), {method:'DELETE',headers:{'x-memchain-client':'1'}});
  await putState([]);
}
async function search(q, { sessionId, limit = 5 } = {}) {
  const t0 = performance.now();
  const r = await api(`/api/memory/search?q=${encodeURIComponent(q)}&limit=${limit}` +
    (sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ''));
  return { results: r.results || [], ms: performance.now() - t0 };
}
const node = (id, body, extra = {}) => ({ id, title: body.slice(0, 24), body, kind: 'RAG 语义点',
  tags: [], keys: [], layer: 'L1', parent: null, created: Date.now(), ...extra });
const sess = (id, nodes) => ({ id, title: id, parent: null, created: Date.now() - 86400000,
  updated: Date.now(), messages: [], nodes });

// ---- fact datasets (same generator as bench-hard / reliability doubled) ----
const A = ['青岚','雾桥','星野','澜江','枫屿','云杉','沧海','白鹭','金穗','松涛','竹影','梅岭','荷塘','雪原','晨光','晚霞','清泉','碧空','丹枫','银杏','玉兰','海棠','紫藤','梧桐','芦苇'];
const B = ['计划','项目','方案','工程','课题','行动','系统','平台','工坊','联盟'];
const ATTRS = [
  {k:'预算', syn:'经费额度', unit:'元'}, {k:'截止日期', syn:'完成期限', unit:''},
  {k:'负责人', syn:'主理人', unit:''}, {k:'会议地点', syn:'开会场所', unit:''},
  {k:'目标人数', syn:'招募规模', unit:'人'}, {k:'核心技术', syn:'关键技术路线', unit:''},
  {k:'风险等级', syn:'风险评级', unit:''}, {k:'验收标准', syn:'交付门槛', unit:''},
  {k:'合作单位', syn:'协作机构', unit:''}, {k:'里程碑', syn:'阶段节点', unit:''}];
const VALS = ['三千五百','下周五','陈晓峰','三号楼报告厅','四十五','分层缓存','中等偏高','双人复核通过','市图书馆','原型演示','八千二百','月底前','刘思远','创新中心二楼','六十','链式索引','低风险','实测数据达标','青年志愿者协会','内部试运行','一万二千','寒假前','赵一诺','实验楼四层','三十','本地向量召回','需要跟踪','用户反馈满意','校企合作部','公开答辩','五千六百','开学第一周','周子航','图书馆研讨室','八十','因果指针预取','可控','性能指标合格','社区服务中心','版本冻结','九千四百','清明假期后','吴佳怡','体育馆会议室','二十五','摘要压缩','较高','安全审查通过','科技创新协会','正式上线'];
const CTX = ['团队在周会上确认了这项安排并记录在案','这是上次讨论后形成的结论，后续按此执行','相关细节已经同步给所有成员知悉','该决定经过两轮评审后最终确定','记录中特别标注了这一条，需要重点跟进'];

function factSet(D) {
  const nodes = [], queries = [];
  for (let i = 0; i < 50; i++) {
    const entity = A[i % 25] + B[Math.floor(i / 25) * 5 + (i % 5)] + (i >= 25 ? '二期' : '');
    const attr = ATTRS[i % 10], val = VALS[i];
    nodes.push({ id: 'fact-' + i, kind: i % 2 ? 'TAG 关键点' : 'RAG 语义点', score: 60 + (i % 40),
      body: `${entity}的${attr.k}是${val}${attr.unit}。${CTX[i % 5]}，${entity}后续工作围绕${attr.k}展开。` });
    for (let d = 0; d < D; d++) {
      const de = A[(i + 7 + d * 5) % 25] + B[(i + d * 3) % 10] + '备选' + d;
      const dv = VALS[(i + 13 + d * 17) % 50];
      nodes.push({ id: `dist-${i}-${d}`, kind: d % 2 ? 'RAG 语义点' : 'TAG 关键点', score: 40 + ((i + d) % 50),
        body: `${de}的${attr.k}是${dv}${attr.unit}。${CTX[(i + d) % 5]}，${de}后续工作围绕${attr.k}展开。` });
    }
    queries.push({ q: `${entity}的${attr.syn}定下来了吗`, expect: 'fact-' + i, type: 'kw' });
    queries.push({ q: `之前定的${attr.syn}是${val.slice(0, 2)}开头的那个项目叫什么`, expect: 'fact-' + i, type: 'reverse' });
    // extra paraphrases (not in original 100): direct-syn + reverse-full-value + colloquial
    queries.push({ q: `${entity}的${attr.syn}是什么`, expect: 'fact-' + i, type: 'direct' });
    queries.push({ q: `${attr.syn}是${val}的是哪个`, expect: 'fact-' + i, type: 'revfull' });
    queries.push({ q: `帮我查一下${entity}的${attr.k}`, expect: 'fact-' + i, type: 'plain' });
  }
  const per = Math.ceil(nodes.length / 10), sessions = [];
  for (let s = 0; s < 10; s++) {
    const slice = nodes.slice(s * per, s * per + per);
    sessions.push(sess('bench-s' + s, slice.map((n, j) => node(n.id, n.body,
      { kind: n.kind, score: n.score, layer: j < 4 ? 'L1' : j < 12 ? 'L2' : 'L3',
        parent: j ? slice[j - 1].id : null, created: Date.now() - (per - j) * 3600000 }))));
  }
  return { sessions, queries, nodeCount: nodes.length };
}
function agg(rows) {
  const n = rows.length; if (!n) return null;
  const ms = rows.map(r => r.ms).sort((a, b) => a - b);
  return { n, acc1: +(rows.filter(r => r.rank === 1).length / n).toFixed(4),
    recall5: +(rows.filter(r => r.rank && r.rank <= 5).length / n).toFixed(4),
    mrr: +(rows.reduce((a, r) => a + (r.rank ? 1 / r.rank : 0), 0) / n).toFixed(4),
    avgMs: +(rows.reduce((a, r) => a + r.ms, 0) / n).toFixed(2),
    p95Ms: +ms[Math.floor(n * 0.95)].toFixed(2) };
}
async function runFacts(D) {
  await cleanup();
  const { sessions, queries, nodeCount } = factSet(D);
  await putState(sessions);
  const ordered = [...queries.filter(q=>q.type==='kw'||q.type==='reverse'),
                     ...queries.filter(q=>q.type!=='kw'&&q.type!=='reverse')];
  const rows = [];
  for (const qq of ordered) {
    const { results, ms } = await search(qq.q, { limit: 5 });
    const ids = results.map(x => x.id);
    rows.push({ ...qq, rank: (ids.indexOf(qq.expect) + 1) || null, top1: ids[0] || null,
      top: results.map(x => x.id + ':' + x.rank), ms });
  }
  const orig = rows.filter(r => r.type === 'kw' || r.type === 'reverse');
  const byType = {}; for (const t of ['kw', 'reverse', 'direct', 'revfull', 'plain'])
    byType[t] = agg(rows.filter(r => r.type === t));
  return { D, nodeCount, orig100: agg(orig), all250: agg(rows), byType,
    fails: orig.filter(r => r.rank !== 1).map(r => ({ q: r.q, type: r.type, expect: r.expect, rank: r.rank, top: r.top })) };
}

// ---- causal multi-hop: 6 chains x 8 (pointer-only bodies) + 1 lexical chain x 10 + noise ----
const TOKS = [
  ['甲子','乙丑','丙寅','丁卯','戊辰','己巳','庚午','辛未'],
  ['壬申','癸酉','甲戌','乙亥','丙子','丁丑','戊寅','己卯'],
  ['庚辰','辛巳','壬午','癸未','甲申','乙酉','丙戌','丁亥'],
  ['戊子','己丑','庚寅','辛卯','壬辰','癸巳','甲午','乙未'],
  ['丙申','丁酉','戊戌','己亥','庚子','辛丑','壬寅','癸卯'],
  ['甲辰','乙巳','丙午','丁未','戊申','己酉','庚戌','辛亥']];
async function runCausal() {
  await cleanup();
  const sessions = [], cases = [];
  TOKS.forEach((toks, c) => {
    const nodes = toks.map((t, i) => node(`ch${c}-${i}`,
      `节点代号${t}记录了状态数值${(c + 1) * 100 + i * 7}，校验码${t}尾。`,
      { kind: 'TAG 关键点', parent: i ? `ch${c}-${i - 1}` : null, created: Date.now() - (8 - i) * 3600000 }));
    sessions.push(sess('causal-' + c, nodes));
    const ids = toks.map((_, i) => `ch${c}-${i}`);
    cases.push({ name: `链${c} 问源头(末端→全祖先)`, sid: 'causal-' + c, q: `${toks[7]}的根本原因源头在哪`,
      expectSet: ids, expectOrder: [...ids].reverse(), anchor: ids[7] });
    cases.push({ name: `链${c} 问后果(源头→全后代)`, sid: 'causal-' + c, q: `${toks[0]}最终导致了什么后果`,
      expectSet: ids, expectOrder: ids, anchor: ids[0] });
    cases.push({ name: `链${c} 问中间祖先`, sid: 'causal-' + c, q: `${toks[4]}的根本原因源头`,
      expectSet: ids.slice(0, 5), expectOrder: ids.slice(0, 5).reverse(), anchor: ids[4] });
    cases.push({ name: `链${c} 问中间后果`, sid: 'causal-' + c, q: `${toks[3]}最终导致了什么结果`,
      expectSet: ids.slice(3), expectOrder: ids.slice(3), anchor: ids[3] });
    cases.push({ name: `链${c} 问全链(中间)`, sid: 'causal-' + c, q: `${toks[4]}的因果链条全链是什么`,
      expectSet: ids, expectOrder: ids, anchor: ids[4] });
  });
  // lexical chain: bodies mention prev/next event numbers
  const lex = [];
  for (let i = 0; i < 10; i++) lex.push(node('lex-' + i,
    `因果链第${i}环：事件${i}号发生，${i ? `因为事件${i - 1}号触发，` : '这是源头起点，'}` +
    `${i < 9 ? `所以导致事件${i + 1}号。` : '这是最终结果。'}专属标记链环${i}号。`,
    { kind: 'TAG 关键点', parent: i ? 'lex-' + (i - 1) : null, created: Date.now() - (10 - i) * 3600000 }));
  const noise = Array.from({ length: 60 }, (_, i) => node('noise-' + i,
    `日常记录${i}：今天讨论了排班和采购事项，编号${i}，后续跟进确认。`, { created: Date.now() - i * 60000 }));
  sessions.push(sess('causal-lex', [...lex, ...noise]));
  const lexIds = lex.map(n => n.id);
  cases.push({ name: '词面链 问源头', sid: 'causal-lex', q: '事件9号的根本原因是什么，源头在哪一环',
    expectSet: lexIds, expectOrder: [...lexIds].reverse(), anchor: 'lex-9' });
  cases.push({ name: '词面链 问后果', sid: 'causal-lex', q: '事件0号最终导致了什么结果',
    expectSet: lexIds, expectOrder: lexIds, anchor: 'lex-0' });
  cases.push({ name: '词面链 问全链(中间)', sid: 'causal-lex', q: '事件5号的因果链条全链',
    expectSet: lexIds, expectOrder: lexIds, anchor: 'lex-5' });
  await putState(sessions);
  const rows = [];
  for (const cs of cases) {
    const limit = cs.expectSet.length + 4;
    const { results, ms } = await search(cs.q, { sessionId: cs.sid, limit });
    const ids = results.map(x => x.id);
    const got = ids.filter(id => cs.expectSet.includes(id));
    const recall = got.length / cs.expectSet.length;
    // order correctness: returned chain subsequence vs expected order (restricted to got)
    const expSub = cs.expectOrder.filter(id => got.includes(id));
    const orderOk = JSON.stringify(got) === JSON.stringify(expSub);
    // pairwise order accuracy
    let pairs = 0, okPairs = 0;
    for (let i = 0; i < got.length; i++) for (let j = i + 1; j < got.length; j++) {
      pairs++; if (cs.expectOrder.indexOf(got[i]) < cs.expectOrder.indexOf(got[j])) okPairs++;
    }
    rows.push({ name: cs.name, q: cs.q, anchorTop1: ids[0] === cs.anchor, recall: +recall.toFixed(3),
      orderOk, pairAcc: pairs ? +(okPairs / pairs).toFixed(3) : 1, ms: +ms.toFixed(2),
      got, extra: ids.filter(id => !cs.expectSet.includes(id)) });
  }
  const byKind = {};
  for (const k of ['问源头', '问后果', '问中间祖先', '问中间后果', '问全链']) {
    const sub = rows.filter(r => r.name.includes(k));
    if (sub.length) byKind[k] = { n: sub.length,
      fullRecall: sub.filter(r => r.recall === 1).length + '/' + sub.length,
      avgRecall: +(sub.reduce((a, r) => a + r.recall, 0) / sub.length).toFixed(3),
      orderOk: sub.filter(r => r.orderOk).length + '/' + sub.length,
      avgPairAcc: +(sub.reduce((a, r) => a + r.pairAcc, 0) / sub.length).toFixed(3),
      anchorTop1: sub.filter(r => r.anchorTop1).length + '/' + sub.length };
  }
  return { n: rows.length,
    fullRecallRate: +(rows.filter(r => r.recall === 1).length / rows.length).toFixed(3),
    avgRecall: +(rows.reduce((a, r) => a + r.recall, 0) / rows.length).toFixed(3),
    orderOkRate: +(rows.filter(r => r.orderOk).length / rows.length).toFixed(3),
    avgPairAcc: +(rows.reduce((a, r) => a + r.pairAcc, 0) / rows.length).toFixed(3),
    anchorTop1: rows.filter(r => r.anchorTop1).length + '/' + rows.length,
    avgMs: +(rows.reduce((a, r) => a + r.ms, 0) / rows.length).toFixed(2),
    byKind, fails: rows.filter(r => r.recall < 1 || !r.orderOk || !r.anchorTop1) };
}

async function freshServer(phase) {
  const dir = `/tmp/mc-opt/data-${label}-${phase}`;
  rmSync(dir, { recursive: true, force: true });
  const child = spawn('node', ['sidecar/server.mjs'], {
    cwd: process.env.HOME + '/workspace/agent-memory-app/memchain',
    env: { ...process.env, MEMCHAIN_PORT: '17895', MEMCHAIN_DATA_DIR: dir },
    stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { const h = await api('/api/health'); if (h.ok) return child; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server not up');
}
let srv = await freshServer('hard');
const health = await api('/api/health');
const hard = await runFacts(3);
srv.kill(); await new Promise(r => setTimeout(r, 300));
srv = await freshServer('doubled');
const doubled = await runFacts(6);
srv.kill(); await new Promise(r => setTimeout(r, 300));
srv = await freshServer('causal');
const causal = await runCausal();
srv.kill();
const out = { label, at: new Date().toISOString(), health, hard, doubled, causal };
writeFileSync(`/tmp/mc-opt/bench-${label}.json`, JSON.stringify(out, null, 1));
const pct = x => (x * 100).toFixed(1) + '%';
for (const [nm, r] of [['难版100(D3)', hard], ['干扰翻倍(D6)', doubled]]) {
  console.log(`${nm} 节点${r.nodeCount} Acc@1=${pct(r.orig100.acc1)} Recall@5=${pct(r.orig100.recall5)} MRR=${r.orig100.mrr} 均延迟=${r.orig100.avgMs}ms P95=${r.orig100.p95Ms}ms`);
  console.log(`  子集Acc@1 kw=${pct(r.byType.kw.acc1)} reverse=${pct(r.byType.reverse.acc1)} direct=${pct(r.byType.direct.acc1)} revfull=${pct(r.byType.revfull.acc1)} plain=${pct(r.byType.plain.acc1)} | all250 Acc@1=${pct(r.all250.acc1)} MRR=${r.all250.mrr}`);
  console.log(`  orig fails(${r.fails.length}): ` + r.fails.map(f => `[${f.type}] ${f.q} expect=${f.expect} rank=${f.rank} top=${f.top.join(' ')}`).join('\n    '));
}
console.log(`因果多跳 n=${causal.n} 全链召回率=${pct(causal.fullRecallRate)} 平均召回=${pct(causal.avgRecall)} 顺序全对=${pct(causal.orderOkRate)} 配对顺序=${causal.avgPairAcc} 锚点Top1=${causal.anchorTop1} 均延迟=${causal.avgMs}ms`);
for (const [k, v] of Object.entries(causal.byKind)) console.log(`  ${k}: 全召回 ${v.fullRecall} 顺序全对 ${v.orderOk} 配对 ${v.avgPairAcc} 锚点 ${v.anchorTop1}`);
for (const f of causal.fails) console.log(`  CAUSAL-FAIL ${f.name} q=${f.q} recall=${f.recall} orderOk=${f.orderOk} pair=${f.pairAcc} anchorTop1=${f.anchorTop1} got=${f.got.join(',')} extra=${f.extra.join(',')}`);
