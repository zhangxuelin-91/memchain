// MemChain TAG+RAG 可靠性实测 harness（隔离 sidecar，真实 API）
// 用法：MEMCHAIN_DATA_DIR=/tmp/mc-test-b MEMCHAIN_PORT=17892 node sidecar/server.mjs
//       node tests/reliability-tag-rag.mjs [boundary|doubled|causal|temporal|scope|all]
// 注意：每阶段会清空目标 sidecar 的全部会话，只能对隔离实例跑，禁止对正式 17890 跑。
import { writeFileSync } from 'node:fs';
const BASE = process.env.MC_BASE || 'http://127.0.0.1:17892';
if (/:17890\b/.test(BASE)) { console.error('拒绝：不能对正式 sidecar(17890)跑会清库的可靠性 harness'); process.exit(2); }
const phase = process.argv[2] || 'all';
const checks = [];
function check(name, pass, detail = '') {
  checks.push({ name, pass: !!pass, detail: String(detail).slice(0, 600) });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + String(detail).slice(0, 220) : ''}`);
}
async function api(path, opts) {
  const r = await fetch(BASE + path, opts);
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch { j = { raw: t }; }
  return { status: r.status, ...j };
}
const post = (p, d) => api(p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' }, body: JSON.stringify(d) });
const putState = (sessions, shareGroups = []) => api('/api/state', {
  method: 'PUT', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
  body: JSON.stringify({ state: { sessions, shareGroups } }) });
async function search(q, { sessionId, limit = 8, mode } = {}) {
  const u = `/api/memory/search?q=${encodeURIComponent(q)}&limit=${limit}` +
    (sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : '') + (mode ? `&mode=${mode}` : '');
  const r = await api(u);
  return r.results || [];
}
async function cleanup() {
  const s = await api('/api/sessions');
  for (const x of s.sessions || []) await api('/api/sessions/' + encodeURIComponent(x.id), {method:'DELETE',headers:{'x-memchain-client':'1'}});
  const g = await api('/api/share/groups');
  for (const x of g.groups || []) await api('/api/share/' + encodeURIComponent(x.id), {method:'DELETE',headers:{'x-memchain-client':'1'}});
  await putState([], []);
}
const node = (id, body, extra = {}) => ({ id, title: body.slice(0, 24), body,
  kind: 'RAG 语义点', tags: [], keys: [], layer: 'L1', parent: null,
  created: Date.now(), ...extra });
const sess = (id, nodes, extra = {}) => ({ id, title: id, parent: null,
  created: Date.now() - 86400000, updated: Date.now(), messages: [], nodes, ...extra });

// ---------------- 5) 边界 ----------------
async function boundary() {
  await cleanup();
  let r = await search('青岚计划的预算');
  check('空库检索返回空', r.length === 0, `results=${r.length}`);
  r = await search('');
  check('空查询返回空', r.length === 0, `results=${r.length}`);
  const noq = await api('/api/memory/search');
  check('缺 q 参数不报错且空', noq.ok && (noq.results || []).length === 0, JSON.stringify(noq).slice(0, 120));
  const ex0 = await post('/api/memory/extract', { sessionId: 'no-such-session' });
  check('不存在会话 extract 不崩', ex0.status < 500, `status=${ex0.status} created=${ex0.created}`);
  const exMissing = await post('/api/memory/extract', {});
  check('extract 缺 sessionId 返回 400', exMissing.status === 400, `status=${exMissing.status}`);

  // 单条
  await putState([sess('b-single', [node('only-1', '青岚计划的预算是三千五百元，团队周会上确认。', { kind: 'TAG 关键点' })])]);
  r = await search('青岚计划的经费额度');
  check('单条库精确命中 Top1', r[0]?.id === 'only-1', `top=${r[0]?.id} rank=${r[0]?.rank}`);
  r = await search('量子色动力学格点规范场计算方法');
  check('单条库无关查询不误召回', r.length === 0,
    `results=${r.length} top=${r[0]?.id} rank=${r[0]?.rank} vec=${r[0]?.vec}`);
  r = await search('！！！???。。。');
  check('纯标点查询返回空', r.length === 0, `results=${r.length} topRank=${r[0]?.rank}`);
  r = await search('青岚计划预算', { limit: 0 });
  check('limit=0 返回空', r.length === 0, `results=${r.length}`);
  r = await search('青岚计划预算', { limit: -3 });
  check('limit 负数钳制为0(不返回全库)', r.length === 0, `results=${r.length}`);
  const big = await search('青岚计划预算' + '无关填充词'.repeat(800));
  check('超长查询(>4000字)不崩且命中', big[0]?.id === 'only-1', `top=${big[0]?.id} n=${big.length}`);

  // 重复节点：同正文 5 份 + 1 条相关异文
  const dupBody = '雾桥项目的负责人是陈晓峰，已经确认并同步给全员。';
  await putState([sess('b-dup', [
    ...[0, 1, 2, 3, 4].map(i => node('dup-' + i, dupBody, { created: Date.now() - i * 1000 })),
    node('dup-other', '雾桥项目的会议地点是三号楼报告厅，负责人另行通知。'),
  ])]);
  r = await search('雾桥项目的主理人是谁', { limit: 5 });
  const dupInTop5 = r.filter(x => x.body === dupBody).length;
  check('重复节点不挤占 Top5(去重)', dupInTop5 <= 1, `dupInTop5=${dupInTop5} ids=${r.map(x => x.id)}`);

  // extract 重复消息：同一会话两条相同消息 + 重复 extract
  await cleanup();
  await post('/api/sessions', { id: 'b-ex', title: '提炼边界' });
  await putState([{ ...sess('b-ex', []), messages: [] }]);
  const txt = '决定把发布日期定在下周三，目标是完成全部联调，计划已经确认';
  await post('/api/sessions/b-ex/messages', { role: 'user', text: txt });
  await post('/api/sessions/b-ex/messages', { role: 'user', text: txt });
  await post('/api/sessions/b-ex/messages', { role: 'user', text: '短' });
  const e1 = await post('/api/memory/extract', { sessionId: 'b-ex' });
  const e2 = await post('/api/memory/extract', { sessionId: 'b-ex' });
  const nodes = (await api('/api/memory/nodes?sessionId=b-ex')).nodes || [];
  check('extract 同文消息只建 1 节点', nodes.filter(n => n.body === txt).length === 1,
    `e1.created=${e1.created} nodes=${nodes.length} sameBody=${nodes.filter(n => n.body === txt).length}`);
  check('重复 extract 不新增', e2.created === 0, `e2.created=${e2.created}`);
  check('过短消息(<8字)不建节点', !nodes.some(n => n.body === '短'), `bodies=${nodes.map(n => n.body)}`);
  // 同 node id 换会话再 PUT（状态镜像搬移）：应跟随新会话，旧会话不可见
  await cleanup();
  await putState([sess('mv-a', [node('mv-1', '海棠工程的预算是搬移前一千元，标记搬移。')]), sess('mv-b', [])]);
  await putState([sess('mv-a', []), sess('mv-b', [node('mv-1', '海棠工程的预算是搬移后二千元，标记搬移。')])]);
  r = await search('海棠工程的预算搬移', { sessionId: 'mv-b', limit: 5 });
  const inB = r.some(x => x.id === 'mv-1' && x.body.includes('搬移后'));
  r = await search('海棠工程的预算搬移', { sessionId: 'mv-a', limit: 5 });
  check('同node id搬移后跟随新会话', inB && !r.some(x => x.id === 'mv-1'), `inB=${inB} aIds=${r.map(x=>x.id)}`);
}

// ---------------- 2) 干扰翻倍（难版同生成器，3→6 干扰/事实） ----------------
async function doubled() {
  await cleanup();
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
  for (const D of (process.env.MC_D ? [+process.env.MC_D] : [6, 12])) {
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
      queries.push({ q: `${entity}的${attr.syn}定下来了吗`, expect: 'fact-' + i, type: '关键词' });
      queries.push({ q: `之前定的${attr.syn}是${val.slice(0, 2)}开头的那个项目叫什么`, expect: 'fact-' + i, type: '改写' });
    }
    const per = Math.ceil(nodes.length / 10), sessions = [];
    for (let s = 0; s < 10; s++) {
      const slice = nodes.slice(s * per, s * per + per);
      sessions.push(sess('dbl-s' + s, slice.map((n, j) => node(n.id, n.body,
        { kind: n.kind, score: n.score, layer: j < 4 ? 'L1' : j < 12 ? 'L2' : 'L3',
          parent: j ? slice[j - 1].id : null, created: Date.now() - (per - j) * 3600000 }))));
    }
    await putState(sessions);
    const rows = [];
    for (const qq of queries) {
      const t0 = performance.now();
      const r = await search(qq.q, { limit: 5 });
      rows.push({ ...qq, rank: (r.map(x => x.id).indexOf(qq.expect) + 1) || null,
        top1: r[0]?.id, ms: performance.now() - t0 });
    }
    const agg = sub => ({ acc1: sub.filter(x => x.rank === 1).length / sub.length,
      recall5: sub.filter(x => x.rank && x.rank <= 5).length / sub.length });
    const all = agg(rows), kw = agg(rows.filter(x => x.type === '关键词')), rw = agg(rows.filter(x => x.type === '改写'));
    const ms = rows.map(x => x.ms).sort((a, b) => a - b);
    const label = D === 6 ? '干扰翻倍(6/事实,350节点)' : '干扰四倍(12/事实,650节点)';
    console.log(`DATA ${label} Acc@1=${(all.acc1*100).toFixed(1)}% Recall@5=${(all.recall5*100).toFixed(1)}% ` +
      `关键词Acc@1=${(kw.acc1*100).toFixed(1)}% 改写Acc@1=${(rw.acc1*100).toFixed(1)}% ` +
      `avgMs=${(rows.reduce((a,x)=>a+x.ms,0)/rows.length).toFixed(1)} p95Ms=${ms[94].toFixed(1)}`);
    check(`${label} Recall@5>=95%`, all.recall5 >= 0.95, `recall5=${all.recall5} misses=${rows.filter(x=>!x.rank).map(x=>x.q)}`);
    check(`${label} Acc@1>=85%`, all.acc1 >= 0.85, `acc1=${all.acc1}`);
    await cleanup();
  }
}

// ---------------- 3) 长链因果 ----------------
async function causal() {
  await cleanup();
  const N = 12; // 0..11，11 跳
  // D1 词面因果链：每环提及前后环
  const lex = [];
  for (let i = 0; i < N; i++) lex.push(node('lex-' + i,
    `因果链第${i}环：事件${i}号发生，${i ? `因为事件${i - 1}号触发，` : '这是源头起点，'}` +
    `${i < N - 1 ? `所以导致事件${i + 1}号。` : '这是最终结果。'}专属标记链环${i}号。`,
    { kind: 'TAG 关键点', parent: i ? 'lex-' + (i - 1) : null, created: Date.now() - (N - i) * 3600000 }));
  // D2 纯指针链：正文互不共享内容词，只靠 parent 指针（+100 噪声节点）
  const TOK = ['甲子','乙丑','丙寅','丁卯','戊辰','己巳','庚午','辛未','壬申','癸酉','甲戌','乙亥'];
  const ptr = TOK.map((t, i) => node('ptr-' + i,
    `节点代号${t}记录了状态数值${(i + 1) * 7}，校验码${t}尾。`,
    { kind: 'TAG 关键点', parent: i ? 'ptr-' + (i - 1) : null, created: Date.now() - (N - i) * 3600000 }));
  const noise = Array.from({ length: 100 }, (_, i) => node('noise-' + i,
    `日常记录${i}：今天讨论了排班和采购事项，编号${i}，后续跟进确认。`,
    { created: Date.now() - i * 60000 }));
  await putState([sess('c-lex', lex), sess('c-ptr', [...ptr, ...noise])]);

  let r = await search('事件11号的根本原因是什么，源头在哪一环', { sessionId: 'c-lex', limit: 12 });
  let ids = r.map(x => x.id);
  console.log('DATA 词面链 根因查询 ids=', ids.join(','));
  check('词面因果链:根因查询召回源头 lex-0', ids.includes('lex-0'), `ids=${ids}`);
  check('词面因果链:根因查询 Top12 覆盖>=10环', ids.filter(x => x.startsWith('lex-')).length >= 10,
    `covered=${ids.filter(x => x.startsWith('lex-')).length}/12`);
  r = await search('事件0号最终导致了什么结果', { sessionId: 'c-lex', limit: 12 });
  ids = r.map(x => x.id);
  check('词面因果链:后果查询召回末端 lex-11', ids.includes('lex-11'), `ids=${ids}`);

  r = await search('乙亥的根本原因源头链条', { sessionId: 'c-ptr', limit: 12 });
  ids = r.map(x => x.id);
  const anc = ids.filter(x => x.startsWith('ptr-'));
  console.log('DATA 指针链 末端查询 ids=', ids.join(','), 'ranks=', r.map(x => x.rank).join(','));
  check('指针因果链:末端命中 Top1', ids[0] === 'ptr-11', `top=${ids[0]}`);
  check('指针因果链:11跳祖先全召回(Top12)', anc.length === 12, `ancestors=${anc.length}/12 ids=${ids}`);
  check('指针因果链:祖先按链序排列', JSON.stringify(anc) ===
    JSON.stringify(['ptr-11','ptr-10','ptr-9','ptr-8','ptr-7','ptr-6','ptr-5','ptr-4','ptr-3','ptr-2','ptr-1','ptr-0']),
    `anc=${anc}`);
  // 中段查询：祖先+后代
  r = await search('己巳的根本原因源头', { sessionId: 'c-ptr', limit: 12 });
  ids = r.map(x => x.id);
  check('指针因果链:中段查询召回全部祖先(ptr-0..4)', ['ptr-0','ptr-1','ptr-2','ptr-3','ptr-4'].every(x => ids.includes(x)),
    `ids=${ids}`);
  r = await search('甲子的最终后果链条', { sessionId: 'c-ptr', limit: 12 });
  ids = r.map(x => x.id);
  check('指针因果链:源头查询召回全部后代(ptr-1..11)', ids[0] === 'ptr-0' &&
    ['ptr-1','ptr-5','ptr-11'].every(x => ids.includes(x)), `ids=${ids}`);
  // parent 成环不挂死
  await putState([sess('c-cycle', [
    node('cy-1', '环路节点甲标记青龙，状态记录。', { parent: 'cy-2' }),
    node('cy-2', '环路节点乙标记白虎，状态记录。', { parent: 'cy-1' }),
  ])]);
  r = await search('青龙的根本原因源头链条', { sessionId: 'c-cycle', limit: 8 });
  check('因果链:parent成环不挂死', r.length >= 1 && r.length <= 2, `ids=${r.map(x=>x.id)}`);
  // 非因果普通查询不应被链扩张污染：噪声查询 top 应是噪声
  r = await search('日常记录排班采购事项编号42', { sessionId: 'c-ptr', limit: 5 });
  check('普通查询不被因果扩张污染', r[0]?.id === 'noise-42', `top=${r[0]?.id} ids=${r.map(x=>x.id)}`);
}

// ---------------- 4) 时序冲突 ----------------
async function temporal() {
  await cleanup();
  const ENTS = ['青岚计划','雾桥项目','星野方案','澜江工程','枫屿课题','云杉行动','沧海系统','白鹭平台','金穗工坊','松涛联盟',
    '竹影计划','梅岭项目','荷塘方案','雪原工程','晨光课题','晚霞行动','清泉系统','碧空平台','丹枫工坊','银杏联盟'];
  const now = Date.now();
  const nodes = [];
  ENTS.forEach((e, i) => {
    // 旧版：TAG、长文、关键词重复（更易被词面打分抬高）；新版：RAG、短文
    nodes.push(node('old-' + i,
      `${e}的预算是${1000 + i * 100}元。${e}预算在周会上反复确认，预算安排已经记录，${e}后续围绕预算展开。`,
      { kind: 'TAG 关键点', layer: 'L3', created: now - 30 * 86400000 }));
    nodes.push(node('new-' + i, `${e}的预算改为${2000 + i * 100}元，以此为准。`,
      { kind: 'RAG 语义点', layer: 'L1', created: now - 86400000 }));
  });
  // 插入顺序打乱：新版先入（PUT 顺序与 created 相反一半）
  await putState([sess('t-main', [...nodes].reverse())]);
  let newTop = 0, oldInTop5 = 0; const fails = [];
  for (let i = 0; i < ENTS.length; i++) {
    const r = await search(`${ENTS[i]}的预算现在是多少`, { sessionId: 't-main', limit: 5 });
    if (r[0]?.id === 'new-' + i) newTop++; else fails.push(`${ENTS[i]} top=${r[0]?.id}(${r[0]?.rank}) newRank=${r.findIndex(x=>x.id==='new-'+i)+1}`);
    if (r.some(x => x.id === 'old-' + i)) oldInTop5++;
  }
  console.log(`DATA 时序冲突 最新版Top1=${newTop}/20 旧版仍在Top5=${oldInTop5}/20`);
  check('时序冲突:查最新版 Top1 全对(20/20)', newTop === 20, fails.join(' | '));
  // 无时序词的普通问法也应优先最新（当前事实）
  let plainTop = 0;
  for (let i = 0; i < ENTS.length; i++) {
    const r = await search(`${ENTS[i]}的经费额度定下来了吗`, { sessionId: 't-main', limit: 5 });
    if (r[0]?.id === 'new-' + i) plainTop++;
  }
  console.log(`DATA 时序冲突 普通问法最新版Top1=${plainTop}/20`);
  check('时序冲突:普通问法优先最新版>=18/20', plainTop >= 18, `plainTop=${plainTop}`);
  // 历史问法应能找到旧版
  let histTop = 0;
  for (let i = 0; i < ENTS.length; i++) {
    const r = await search(`${ENTS[i]}原来的预算最初是多少`, { sessionId: 't-main', limit: 5 });
    if (r[0]?.id === 'old-' + i) histTop++;
  }
  console.log(`DATA 时序冲突 历史问法旧版Top1=${histTop}/20`);
  check('时序冲突:历史问法旧版 Top1>=18/20', histTop >= 18, `histTop=${histTop}`);

  // extract 路径：同会话先旧后新消息
  await cleanup();
  await post('/api/sessions', { id: 't-ex', title: '时序提炼' });
  await putState([sess('t-ex', [])]);
  await post('/api/sessions/t-ex/messages', { role: 'user', text: '决定紫藤计划的负责人是王小明，目标已经确认，计划记录在案' });
  await post('/api/memory/extract', { sessionId: 't-ex' });
  await new Promise(r2 => setTimeout(r2, 1100));
  await post('/api/sessions/t-ex/messages', { role: 'user', text: '更新决定：紫藤计划的负责人改为李小红，以最新为准' });
  await post('/api/memory/extract', { sessionId: 't-ex' });
  const r = await search('紫藤计划的主理人现在是谁', { sessionId: 't-ex', limit: 5 });
  check('时序冲突(extract路径):最新负责人 Top1', (r[0]?.body || '').includes('李小红'),
    `top=${r[0]?.body} rank=${r[0]?.rank} second=${r[1]?.body} rank2=${r[1]?.rank}`);
  // 三版链：v1→v2→v3，查最新=v3，查最初=v1
  await cleanup();
  const t0 = Date.now();
  await putState([sess('t-3v', [
    node('v3', '梧桐联盟的截止日期改为寒假前，以此为准。', { created: t0 - 86400000 }),
    node('v1', '梧桐联盟的截止日期是下周五。梧桐联盟截止日期在周会上反复确认，截止日期安排记录在案，后续围绕截止日期展开。',
      { kind: 'TAG 关键点', created: t0 - 60 * 86400000 }),
    node('v2', '梧桐联盟的截止日期改为月底前。', { created: t0 - 30 * 86400000 }),
  ])]);
  let r3 = await search('梧桐联盟的完成期限现在是什么时候', { sessionId: 't-3v', limit: 5 });
  check('时序三版:最新=v3 Top1', r3[0]?.id === 'v3', `ids=${r3.map(x=>x.id)} ranks=${r3.map(x=>x.rank)}`);
  r3 = await search('梧桐联盟的完成期限最初定的是什么时候', { sessionId: 't-3v', limit: 5 });
  check('时序三版:最初=v1 Top1', r3[0]?.id === 'v1', `ids=${r3.map(x=>x.id)} ranks=${r3.map(x=>x.rank)}`);
}

// ---------------- 6) 作用域隔离 ----------------
async function scope() {
  await cleanup();
  // 两无关会话同关键词
  await putState([
    sess('iso-a', [node('a-1', '紫藤萝计划的预算是甲组专属三千元，标记甲一。', { kind: 'TAG 关键点' })]),
    sess('iso-b', [node('b-1', '紫藤萝计划的预算是乙组专属九千元，标记乙一。', { kind: 'TAG 关键点' })]),
  ]);
  let r = await search('紫藤萝计划的预算', { sessionId: 'iso-a', limit: 8 });
  check('隔离:会话A只见A', r.length > 0 && r.every(x => x.session_id === 'iso-a'), `ids=${r.map(x=>x.id)}`);
  r = await search('紫藤萝计划的预算', { sessionId: 'iso-b', limit: 8 });
  check('隔离:会话B只见B', r.length > 0 && r.every(x => x.session_id === 'iso-b'), `ids=${r.map(x=>x.id)}`);
  r = await search('紫藤萝计划的预算', { sessionId: '不存在的会话xyz', limit: 8 });
  check('隔离:未知sessionId不泄漏全局', r.length === 0, `results=${r.length} ids=${r.map(x=>x.id)}`);

  // 父/子/孙（真实 API：sessions+messages+extract，状态镜像带 parent）
  await cleanup();
  for (const [id, parent] of [['p1', null], ['c1', 'p1'], ['g1', 'c1']])
    await post('/api/sessions', { id, title: id, parent });
  await putState([
    { ...sess('p1', []), parent: null }, { ...sess('c1', []), parent: 'p1' }, { ...sess('g1', []), parent: 'c1' },
  ]);
  await post('/api/sessions/p1/messages', { role: 'user', text: '决定海棠工程的预算是父级专属一千元，目标确认记录' });
  await post('/api/sessions/c1/messages', { role: 'user', text: '决定海棠工程的地点是子级专属二号楼，目标确认记录' });
  await post('/api/sessions/g1/messages', { role: 'user', text: '决定海棠工程的负责人是孙级专属赵六，目标确认记录' });
  for (const id of ['p1', 'c1', 'g1']) await post('/api/memory/extract', { sessionId: id });
  const bodies = rs => rs.map(x => x.body).join(' || ');
  r = await search('海棠工程的预算地点负责人', { sessionId: 'g1', limit: 8 });
  check('继承:孙见父+子+孙', /父级专属/.test(bodies(r)) && /子级专属/.test(bodies(r)) && /孙级专属/.test(bodies(r)), bodies(r));
  r = await search('海棠工程的预算地点负责人', { sessionId: 'c1', limit: 8 });
  check('继承:子见父+子不见孙', /父级专属/.test(bodies(r)) && /子级专属/.test(bodies(r)) && !/孙级专属/.test(bodies(r)), bodies(r));
  r = await search('海棠工程的预算地点负责人', { sessionId: 'p1', limit: 8 });
  check('继承:父不见子孙', /父级专属/.test(bodies(r)) && !/子级专属/.test(bodies(r)) && !/孙级专属/.test(bodies(r)), bodies(r));
  // DB 里有、前端状态镜像里没有的会话（状态被别的会话覆盖后）
  await post('/api/sessions', { id: 'db-only', title: '仅DB会话' });
  await post('/api/sessions/db-only/messages', { role: 'user', text: '决定海棠工程的里程碑是仅库专属演示日，目标确认' });
  await post('/api/memory/extract', { sessionId: 'db-only' });
  r = await search('海棠工程的里程碑', { sessionId: 'db-only', limit: 8 });
  check('隔离:仅DB会话只见自己(不泄漏)', r.length > 0 && r.every(x => x.session_id === 'db-only'),
    `ids=${r.map(x=>x.id+'@'+x.session_id)}`);

  // 共享组：只走 /api/share/organize（不写前端状态 shareGroups）
  await cleanup();
  for (const id of ['sh-1', 'sh-2', 'out-1']) await post('/api/sessions', { id, title: id });
  await putState([sess('sh-1', []), sess('sh-2', []), sess('out-1', [])]); // shareGroups=[]
  await post('/api/sessions/sh-1/messages', { role: 'user', text: '决定梧桐联盟的预算是共享甲专属五千元，目标确认' });
  await post('/api/sessions/sh-2/messages', { role: 'user', text: '决定梧桐联盟的地点是共享乙专属图书馆，目标确认' });
  await post('/api/sessions/out-1/messages', { role: 'user', text: '决定梧桐联盟的负责人是组外专属钱七，目标确认' });
  const org = await post('/api/share/organize', { sessionIds: ['sh-1', 'sh-2'], name: '测试共享组' });
  check('共享:organize 建组成功', org.ok && org.group?.members?.length === 2, JSON.stringify(org.group || org));
  await post('/api/memory/extract', { sessionId: 'out-1' });
  r = await search('梧桐联盟的预算地点', { sessionId: 'sh-1', limit: 8 });
  check('共享:组内互见(organize建组)', /共享甲专属/.test(bodies(r)) && /共享乙专属/.test(bodies(r)), bodies(r));
  check('共享:组内不见组外', !/组外专属/.test(bodies(r)), bodies(r));
  r = await search('梧桐联盟的预算地点负责人', { sessionId: 'out-1', limit: 8 });
  check('共享:组外不见组内', /组外专属/.test(bodies(r)) && !/共享甲专属/.test(bodies(r)) && !/共享乙专属/.test(bodies(r)), bodies(r));
  // 解散共享组后互不可见
  const groups = (await api('/api/share/groups')).groups || [];
  for (const g of groups) await api('/api/share/' + encodeURIComponent(g.id), {method:'DELETE',headers:{'x-memchain-client':'1'}});
  r = await search('梧桐联盟的地点', { sessionId: 'sh-1', limit: 8 });
  check('共享:解散后组内互不可见', !/共享乙专属/.test(bodies(r)), bodies(r));
  // 前端状态 shareGroups 路径（既有流程）仍应工作
  await putState([sess('sh-1', []), sess('sh-2', []), sess('out-1', [])],
    [{ id: 'fe-g1', members: ['sh-1', 'sh-2'] }]);
  r = await search('梧桐联盟的预算地点', { sessionId: 'sh-2', limit: 8 });
  check('共享:前端状态shareGroups仍互见', /共享甲专属/.test(bodies(r)) && /共享乙专属/.test(bodies(r)), bodies(r));
}

const phases = { boundary, doubled, causal, temporal, scope };
if (phase === 'all') { for (const f of Object.values(phases)) await f(); }
else await phases[phase]();
const pass = checks.filter(c => c.pass).length;
console.log(`\nSUMMARY phase=${phase} pass=${pass}/${checks.length} fail=${checks.length - pass}`);
writeFileSync(`/tmp/mc-rel-${phase}.json`, JSON.stringify({ phase, at: new Date().toISOString(), checks }, null, 1));
process.exit(checks.some(c => !c.pass) ? 1 : 0);
