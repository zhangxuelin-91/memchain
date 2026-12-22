// 忆链记忆检索与 SLC 基准：构造数据集 → 100 次查询 → 指标 JSON/CSV
// 数据集：20 主题 × 12 条 = 240 条消息，分布父/子/孙/共享组/干扰会话，含因果与时序表述
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os'; import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url));
const port = 17893, base = `http://127.0.0.1:${port}`;
const dataDir = mkdtempSync(join(tmpdir(), 'mc-bench-'));
const srv = spawn('node', [join(here, '../sidecar/server.mjs')],
  { env: { ...process.env, MEMCHAIN_PORT: port, MEMCHAIN_DATA_DIR: dataDir }, stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function api(p, opt) { const r = await fetch(base + p, opt); return r.json(); }
const post = (p, d) => api(p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' }, body: JSON.stringify(d) });
for (let i = 0; i < 50; i++) { try { if ((await api('/api/health')).ok) break; } catch {} await sleep(100); }

const TOPICS = [
 ['打包安装包','NSIS 安装程序','双击安装','因为要交付所以决定用 NSIS 打包安装包'],
 ['记忆缓存','SLC 三级缓存','热数据放内存','决定 SLC 分三级因为热数据要快'],
 ['向量检索','语义召回','近义表达也能找到','结论是语义召回补关键词的漏'],
 ['团队同步','局域网组队','队长权威镜像','计划局域网组队队长权威成员镜像'],
 ['插件加载','DSH 插件','bundle 校验','重要插件必须校验 bundle 才能加载'],
 ['邮箱验证码','SMTP 发信','注册验证','决定注册用邮箱验证码 SMTP 发信'],
 ['多智能体','商讨裁决','主副分工','方案是主智能体裁决副智能体商讨'],
 ['权限沙箱','完全权限','风险确认','重要完全权限必须风险确认'],
 ['热更新','自动更新','不用重新打包','结论热更新免去重新打包'],
 ['文件预览','选文件查看','返回按钮','决定预览选文件直接查看可返回'],
 ['技能导入','Skill 检测','最多二十五','计划 Skill 自动检测最多显示二十五'],
 ['模型接入','第三方模型','换模型不换记忆','目标第三方模型接入换模型不换记忆'],
 ['上下文压缩','降级回收','先清语义片段','决定降级先清语义片段再压摘要'],
 ['因果链','TAG 标签','父子孙共享','重要 TAG 因果链父子孙共享记忆'],
 ['流式输出','逐字显示','首字要快','方案流式输出逐字显示首字快'],
 ['离线运行','本地模型','断网兜底','计划本地模型离线运行断网兜底'],
 ['答辩演示','创新点','数据表格','目标答辩演示创新点用数据表格'],
 ['界面风格','黑白三栏','左中右布局','决定界面黑白三栏左中右布局'],
 ['快捷键','多选对话','Ctrl 加 G','重要快捷键多选对话 Ctrl 加 G 共享'],
 ['成本控制','预算熔断','token 上限','结论成本控制预算熔断设 token 上限'],
];
const sessions = [
 { id: 's-parent', title: '父对话', parent: null },
 { id: 's-child', title: '子对话', parent: 's-parent' },
 { id: 's-grand', title: '孙对话', parent: 's-child' },
 { id: 's-share1', title: '共享甲', parent: null },
 { id: 's-share2', title: '共享乙', parent: null },
 { id: 's-noise', title: '干扰对话', parent: null },
];
for (const s of sessions) await post('/api/sessions', s);
// 前端状态镜像（父子关系+共享组供 memoryScopeOf 使用）
await api('/api/state', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-memchain-client': '1' },
  body: JSON.stringify({ state: { sessions, shareGroups: [{ id: 'g1', members: ['s-share1', 's-share2'] }] } }) });
let msgCount = 0;
for (let ti = 0; ti < TOPICS.length; ti++) {
  const [name, kw, syn, causal] = TOPICS[ti];
  for (let k = 0; k < 12; k++) {
    const sid = sessions[(ti + k) % 5].id; // 前 5 个会话轮转，干扰会话单独
    const variants = [
      `关于${name}，${causal}，第${k + 1}次讨论记录。`,
      `${kw}这件事记住：${name}已经确认，细节编号${ti * 100 + k}。`,
      `刚才那个说法对应的是${name}，不要搞混，细节待确认。`,
      `先做${name}的准备，然后再推进${kw}，顺序不能反。`,
    ];
    await post(`/api/sessions/${sid}/messages`, { role: k % 2 ? 'assistant' : 'user', text: variants[k % 4] });
    msgCount++;
  }
}
// 干扰项：词面相近但主题不同
for (let i = 0; i < 40; i++)
  await post('/api/sessions/s-noise/messages', { role: 'user',
    text: `闲聊记录${i}：提到${TOPICS[i % 20][1]}和${TOPICS[(i + 7) % 20][0]}只是路过闲聊，并非结论，今天吃饭散步。` });
for (const s of sessions) await post('/api/memory/extract', { sessionId: s.id });
const allNodes = (await api('/api/memory/nodes')).nodes;
console.log('messages', msgCount + 40, 'nodes', allNodes.length);

// 100 次查询：20 主题 × 5 种问法
const queries = [];
for (const [name, kw, syn, causal] of TOPICS) {
  queries.push({ q: name, topic: name, kind: '精确' });
  queries.push({ q: kw, topic: name, kind: '关键词' });
  queries.push({ q: syn, topic: name, kind: '近义' });
  queries.push({ q: causal.slice(0, 14), topic: name, kind: '因果' });
  queries.push({ q: name + '顺序先做什么', topic: name, kind: '时序' });
}
async function runMode(mode, sessionId) {
  const rows = []; let top1 = 0, top5 = 0, relRet = 0, ret = 0, relTotal = 0;
  const lat = [];
  for (const { q, topic, kind } of queries) {
    const relevant = allNodes.filter(n => n.body.includes(topic)).length;
    const t0 = performance.now();
    const r = await api(`/api/memory/search?q=${encodeURIComponent(q)}&limit=8&mode=${mode}` +
      (sessionId ? `&sessionId=${sessionId}` : ''));
    const ms = performance.now() - t0; lat.push(ms);
    const hits = r.results || [];
    const rel = hits.filter(h => h.body.includes(topic)).length;
    if (hits[0]?.body.includes(topic)) top1++;
    if (hits.slice(0, 5).some(h => h.body.includes(topic))) top5++;
    relRet += rel; ret += hits.length; relTotal += Math.min(relevant, 8);
    rows.push({ q, topic, kind, mode, ms: +ms.toFixed(2), hits: hits.length, relevant: rel,
      top1: hits[0]?.body.includes(topic) ? 1 : 0,
      layers: hits.map(h => h.layer).join('/') });
  }
  lat.sort((a, b) => a - b);
  return { mode, queries: queries.length,
    top1Rate: +(top1 / queries.length).toFixed(3), top5Rate: +(top5 / queries.length).toFixed(3),
    precision: +(relRet / Math.max(ret, 1)).toFixed(3), recallAt8: +(relRet / Math.max(relTotal, 1)).toFixed(3),
    avgMs: +(lat.reduce((a, b) => a + b, 0) / lat.length).toFixed(2),
    p95Ms: +lat[Math.floor(lat.length * 0.95)].toFixed(2), rows };
}
const hybrid = await runMode('hybrid');
const bm25 = await runMode('bm25');
const scoped = await runMode('hybrid', 's-grand');
const slc = await api('/api/memory/slc');
// 降级回收正确性
const reb = await post('/api/memory/slc/rebalance', { budgetNodes: 120 });
const slcAfter = await api('/api/memory/slc');
// token 节省：注入 Top8 vs 全量
const corpusChars = allNodes.reduce((a, n) => a + n.body.length, 0);
const injectChars = hybrid.rows.reduce((a, r) => a + r.hits * 40, 0) / hybrid.rows.length;
const result = { dataset: { topics: 20, messages: msgCount + 40, nodes: allNodes.length,
    sessions: '父/子/孙+共享组2+干扰1', queries: 100 },
  hybrid: { ...hybrid, rows: undefined }, bm25: { ...bm25, rows: undefined },
  scopedGrand: { ...scoped, rows: undefined },
  slc, rebalance: reb, slcAfter,
  tokenSaving: { corpusChars, avgInjectChars: Math.round(injectChars),
    savingPct: +(100 * (1 - injectChars / corpusChars)).toFixed(1) },
  rows: hybrid.rows };
writeFileSync(join(here, 'bench-result.json'), JSON.stringify(result, null, 2));
const csv = ['query,topic,kind,ms,hits,relevant,top1,layers',
  ...hybrid.rows.map(r => [r.q, r.topic, r.kind, r.ms, r.hits, r.relevant, r.top1, r.layers].join(','))].join('\n');
writeFileSync(join(here, 'bench-100.csv'), csv);
console.log(JSON.stringify({ ...result, rows: undefined }, null, 2));
srv.kill();
