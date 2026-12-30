// 权重审计 P0 落地契约（本分片辖区：sidecar 计量/知识
// 注入记账；Rust 侧门控/包验真/会话记账由 cargo 单测锁）。
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { knowledgeSummaryBlockReport } from '../sidecar/efficiency.mjs';
import { estimateTokensJs, makeDeltaEstimator } from '../sidecar/super-board.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`ok ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${detail}`); }
};

// P0-5 逐 delta 取整虚高：1000 单字符 delta 累计差分
// 与整段估算同口径（旧口径估 1000，整段约 250）
{
  const est = makeDeltaEstimator();
  let inc = 0;
  for (let i = 0; i < 1000; i++) inc += est.push('a');
  check('单字符 delta 累计不虚高', inc === estimateTokensJs('a'.repeat(1000)),
    `inc=${inc} whole=${estimateTokensJs('a'.repeat(1000))}`);
  const est2 = makeDeltaEstimator();
  let inc2 = 0;
  for (const ch of '根因验证通过'.repeat(100)) inc2 += est2.push(ch);
  check('中文 delta 累计同口径',
    inc2 === estimateTokensJs('根因验证通过'.repeat(100)), `${inc2}`);
  const side = readFileSync(new URL('../sidecar/server.mjs',
    import.meta.url), 'utf8');
  check('server 无逐 delta 取整残留',
    !side.includes('estimateTokensJs(delta)'));
  check('server 三处累计估算接线',
    (side.match(/makeDeltaEstimator\(\)/g) || []).length >= 3);
}

// P0-4 预算含输入：检查点与事件分项
{
  const side = readFileSync(new URL('../sidecar/server.mjs',
    import.meta.url), 'utf8');
  check('预算含输入检查', side.includes('budgetTokens() >= tokenBudget')
    && side.includes('inputTokens()'));
  check('预算熔断事件输入输出分项',
    side.includes('输入约') && side.includes('输出约'));
}

// P0-1/3 知识门控+送达记账（sidecar 侧）
{
  const hits = [0, 1, 2].map(i => ({
    title: `条目${i}`, body: '方'.repeat(220), steps: '步'.repeat(160),
    score: 20 - i }));
  const rep = knowledgeSummaryBlockReport(hits, 700);
  check('摘要按条目边界装入', rep.deliveredTitles.length >= 1
    && rep.deliveredTitles.length + rep.omittedTitles.length === 3,
    JSON.stringify(rep));
  check('送达条目真在文本内',
    rep.deliveredTitles.every(t => rep.text.includes(t)));
  check('省略条目明示不冒充送达',
    rep.omittedTitles.every(t => !rep.deliveredTitles.includes(t)));
  const side = readFileSync(new URL('../sidecar/server.mjs',
    import.meta.url), 'utf8');
  check('超级路知识 gated 门控', side.includes('gated: true'));
  check('知识查询头尾各半', side.includes('task.slice(-800)'));
  check('注入事件按送达计数', side.includes('实际送达'));
  const routes = readFileSync(new URL('../memchain-core/src/routes.rs',
    import.meta.url), 'utf8');
  check('routes 门控检索+裁决回传',
    routes.includes('search_gated_report') && routes.includes('gateDecisions'));
}

// P0-2 在线包验真：版本单调+哈希对账+可信等级上屏，
// 仓库包带 sha256 且与规范哈希一致
{
  const routes = readFileSync(new URL('../memchain-core/src/routes.rs',
    import.meta.url), 'utf8');
  check('包版本降级拒绝', routes.includes('知识包版本降级已拒绝'));
  check('包哈希对账拒绝', routes.includes('sha256 对账失败'));
  check('包可信等级上屏', routes.includes('packTrust'));
  const pack = JSON.parse(readFileSync(new URL(
    '../update/knowledge-pack.json', import.meta.url), 'utf8'));
  const h = createHash('sha256');
  for (const e of pack.entries)
    for (const k of ['domain', 'title', 'keywords', 'body', 'steps']) {
      h.update(String(e[k] ?? '')); h.update(Buffer.from([0]));
    }
  check('仓库知识包 sha256 对账一致', pack.sha256 === h.digest('hex'),
    `${pack.sha256}`);
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
