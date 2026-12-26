// 修复C 回归：注入总预算仲裁 + 知识库去重/队友同等摘要 +
// 降级多信号防误触发 + 切替补剪枝宽限。纯函数+源码契约，
// 不烧模型。运行：node tests/fixc-budget-downgrade.mjs
import { readFileSync } from 'node:fs';
import {
  arbitrateInjection, knowledgeSummaryBlock, assessDowngrade,
  makeLaneTracker, INJECTION_TOTAL_CAP, DOWNGRADE_OPTIONS,
} from '../sidecar/efficiency.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};

// 1) 总预算：规格1000+记忆3200+前沿800+知识3600=8600>7000
{
  const r = arbitrateInjection([
    { name: '规格', priority: 1, text: 's'.repeat(1000) },
    { name: '记忆', priority: 2, text: 'm'.repeat(3200) },
    { name: '意图前沿', priority: 3, text: 'f'.repeat(800) },
    { name: '知识库', priority: 4, text: 'k'.repeat(3600) },
  ]);
  check('总账封顶7000', r.totalChars <= 7000, `total=${r.totalChars}`);
  check('只截最低优先级知识库', r.blocks[1].text.length === 3200
    && r.blocks[2].text.length === 800
    && r.blocks[3].text.includes('知识库已截断 1600 字'));
  check('截断明示', r.note.includes('总上限 7000') && r.note.includes('知识库截断'));
  const under = arbitrateInjection([{ name: '记忆', priority: 2, text: '短' }]);
  check('未超限不截不报', under.cuts.length === 0 && under.note === '');
  const extreme = arbitrateInjection([
    { name: '规格', priority: 1, text: 's'.repeat(500) },
    { name: '知识库', priority: 4, text: 'k'.repeat(5000) },
  ], 1000);
  check('极端超限规格保底总账成立', extreme.totalChars <= 1000
    && extreme.blocks[0].text.length === 500);
}

// 2) 知识库摘要 top3 + 封顶 + 全路同等文案
{
  const hits = Array.from({ length: 6 }, (_, i) => ({
    title: `条目${i}`, body: '方'.repeat(500), steps: '步'.repeat(300),
  }));
  const b = knowledgeSummaryBlock(hits, 1200);
  check('摘要封顶1200', b.length <= 1200, `len=${b.length}`);
  check('摘要只 top3', b.includes('条目2') && !b.includes('条目3'));
  check('摘要明示全路同等+不重复注入',
    b.includes('全路同等注入一次') && b.includes('不重复注入'));
  check('无命中不硬塞', knowledgeSummaryBlock([]) === '');
}

// 3) 降级多信号：全满足才提议，有新事实绝不提议
{
  const base = { roundsSinceNewFact: 3, newFactsInWindow: 0,
    dupBlocked: 2, refuted: 1, eliminated: 0, breakthroughPct: 10 };
  check('三信号全满足才提议', assessDowngrade(base).propose === true);
  check('有新事实绝不提议',
    assessDowngrade({ ...base, newFactsInWindow: 1 }).propose === false);
  check('零突破不足不提议',
    assessDowngrade({ ...base, roundsSinceNewFact: 2 }).propose === false);
  check('无重复不提议',
    assessDowngrade({ ...base, dupBlocked: 0, repeatRatio: 0 }).propose === false);
  check('无跑偏不提议',
    assessDowngrade({ ...base, refuted: 0, eliminated: 0 }).propose === false);
  check('突破度高不提议',
    assessDowngrade({ ...base, breakthroughPct: 80 }).propose === false);
  const r = assessDowngrade(base);
  check('四选项齐全', r.options.length === 4
    && r.options.map(o => o.label).join('/')
      === '继续全力赌一把/降路省钱/换思路/停下');
  check('默认继续', r.defaultChoice === 'continue');
  check('带突破度与原因', r.breakthroughPct === 10 && r.reasons.length >= 3);
  check('选项常量同源', DOWNGRADE_OPTIONS.length === 4);
}

// 4) 剪枝：刚切替补清零 barren + 1 轮宽限
{
  const tr = makeLaneTracker({ barrenRounds: 2 });
  tr.record(0, 0, 1000); // barren=1
  tr.noteFailover(0); // 切替补清零+宽限
  let s = tr.record(0, 0, 1000); // 宽限轮不剪
  check('切替补后宽限轮不剪', !s.pruned && s.barren === 1, `barren=${s.barren}`);
  s = tr.record(0, 0, 1000); // barren=2 恢复剪枝
  check('宽限后恢复剪枝', s.pruned === true);
  const tr2 = makeLaneTracker({ barrenRounds: 2 });
  tr2.record(1, 0, 1000);
  check('未切替补照常累计', tr2.record(1, 0, 1000).pruned === true);
  const tr3 = makeLaneTracker({ barrenRounds: 2 });
  tr3.record(2, 0, 1000); tr3.record(2, 0, 1000); // 已剪
  tr3.noteFailover(2);
  check('已剪路切替补放回', !tr3.isPruned(2));
}

// 5) 源码契约：JS/Rust 常量同值、超级路去重、弹窗通道
{
  const routes = readFileSync(new URL('../memchain-core/src/routes.rs', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../sidecar/server.mjs', import.meta.url), 'utf8');
  const knowledge = readFileSync(new URL('../crates/memchain-knowledge/src/lib.rs', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../app/src/App.tsx', import.meta.url), 'utf8');
  check('Rust 总上限与 JS 同值 7000',
    routes.includes(`INJECTION_TOTAL_CAP: usize = ${INJECTION_TOTAL_CAP}`));
  check('知识库 top3/2400', knowledge.includes('injection_block_capped(domains, query, 2400, 3)'));
  check('超级路摘要注入后本机路不再带 domains',
    server.includes('!b.kbSummaryInjected'));
  check('降级提议事件+decide 接口',
    server.includes("kind: 'downgrade-proposal'")
    && server.includes('/api/multi/downgrade-decide'));
  check('无UI/超时默认继续', server.includes("resolveChoice('continue')"));
  check('前端四选项弹窗', app.includes('downgradeProposal')
    && app.includes('decideDowngrade'));
  check('切替补清 barren 接线', server.includes('laneTracker.noteFailover(i)'));
}

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
