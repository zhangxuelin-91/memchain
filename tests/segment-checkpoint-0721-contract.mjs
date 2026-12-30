// 0.7.21 片段级检查点契约：每段落盘 goal/已证/死路/活意图/
// 下一步，停止/取消/崩溃/续聊从最新片段恢复禁整轮重开清点，
// continuation 本地 token 单调不回退、本地 token 预算不重置。
// 版本不升（基线 0.7.21），本契约只验片段机制接线与行为。
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import {
  makeSuperBoard, buildSegmentCheckpoint, segmentSignature,
  renderSegmentCheckpoint, isContinuationTask, resumeTokenAllowed,
} from '../sidecar/super-board.mjs';
let n = 0; const ok = (c, m) => { assert(c, m); n++; };
const read = p => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

// --- JS 黑板真行为：片段抽取/序号/token/预算/签名 ---
const board = makeSuperBoard('折潮 EBBTIDE 类型 CRYPTO 解出 flag');
board.ingest('FACT: 入口参数 len=750 已证 | 证据：run_command 输出 len=750', '副智能体 1');
board.ingest('INTENT[F1]: 运行 LLL 格基约化扫描', '副智能体 1');
board.ingest('INTENT[F1]: 换表征最小探针', '副智能体 2');
board.ingest('ELIMINATE I1: LLL 参数扫描无命中已证伪', '主智能体');
const seg1 = buildSegmentCheckpoint(board.snapshot(), null, 'segment', 5000);
ok(seg1.segmentSeq === 1, 'seg seq 1');
ok(seg1.goal && seg1.goal !== 'null', 'goal non-null');
ok(seg1.provenFacts.some(f => f.includes('len=750')), 'proven in segment');
ok(seg1.deadRoutes.some(d => d.includes('LLL')), 'dead in segment');
ok(seg1.liveIntents.length >= 1 && seg1.liveIntents.length <= 6, 'live <=6');
ok(seg1.nextAction.includes('换表征'), 'unique next action');
ok(/^mc-cont-1-[0-9a-f]{16}$/.test(seg1.continuationToken), 'local token shape');
ok(seg1.lastSummary.includes('片段#1检查点'), 'segment summary auto');
const sig1 = segmentSignature(seg1);
// 同板重抽签名不变（认领/心跳不刷段）
ok(segmentSignature(buildSegmentCheckpoint(board.snapshot(), seg1)) === sig1,
  'same board same signature');
// 停止段：序号+1、预算传 0 不回退、token 变化
const seg2 = buildSegmentCheckpoint(board.snapshot(), seg1, 'stop-cancel', 0);
ok(seg2.segmentSeq === 2 && seg2.budgetUsed === 5000, 'seq+budget monotonic');
ok(seg2.continuationToken !== seg1.continuationToken, 'token rotates per segment');
// token 裁决：当前/旧放行前进，未来/畸形拒绝
ok(resumeTokenAllowed(seg2, ''), 'no token legacy ok');
ok(resumeTokenAllowed(seg2, seg2.continuationToken), 'current token ok');
ok(resumeTokenAllowed(seg2, seg1.continuationToken), 'stale token forward-only');
ok(!resumeTokenAllowed(seg2, 'mc-cont-99-0123456789abcdef'), 'future token rejected');
ok(!resumeTokenAllowed(seg2, 'garbage'), 'malformed token rejected');
ok(isContinuationTask('继续') && !isContinuationTask('新题：附件 chall.zip 类型 CRYPTO 给出完整推导与 flag 验证过程不要省略中间步骤'),
  'continuation detection mirror');
// 恢复入板：已证/死路/活意图/下一步齐，重复恢复幂等
const fresh = makeSuperBoard('继续');
ok(fresh.restoreCheckpoint(seg2) === true, 'restore once');
ok(fresh.restoreCheckpoint(seg2) === false, 'restore idempotent same token');
const snap = fresh.snapshot();
ok(snap.facts.some(f => f.text.includes('已证（快照引用')), 'proven restored');
ok(snap.facts.some(f => f.text.includes('死路（快照账本')), 'dead restored');
ok(snap.intents.some(i => !i.done && !i.eliminated
  && i.text.includes('换表征')), 'next intent restored live');
ok(renderSegmentCheckpoint(seg2).includes('禁止整轮重开'), 'render forbids restart');
// 恢复板重建片段不冲空账（引用行过滤后继承 prev）
const seg3 = buildSegmentCheckpoint(snap, seg2, 'segment', 0);
ok(seg3.provenFacts.length >= 1 && seg3.deadRoutes.length >= 1,
  'restored board checkpoint keeps proven/dead');

// --- 权重审计 P0 相关：防刷排序/门控/预算含输入 ---
{
  const b2 = makeSuperBoard('毒样本题 CRYPTO');
  b2.ingest('FACT: 自报突破验证通过已解决 | 证据：尚未验证通过，根因还没找到', '副智能体 1');
  b2.ingest('FACT: 参数 len=750 实测 | 证据：run_command 输出 len=750', '副智能体 2');
  // 双成本标签+重复引用刷分意图 vs 正常廉价探针
  b2.ingest('INTENT[F2,F2,F2,F2]: 穷举爆破全空间 [成本:低][成本:高]', '副智能体 1');
  b2.ingest('INTENT[F2]: 最小探针复核参数 [成本:低]', '副智能体 2');
  const cp = buildSegmentCheckpoint(b2.snapshot(), null, 'segment', 100);
  ok(cp.provenFacts[0].includes('len=750'),
    'tool-grounded proven outranks negated self-report');
  ok(cp.nextAction.includes('最小探针'),
    'double-cost + dup-refs poison intent not next action');
}
const routesSrc = read('memchain-core/src/routes.rs');
const serverSrc = read('sidecar/server.mjs');
const boardSrc = read('crates/memchain-agent/src/blackboard.rs');
ok(routesSrc.includes('search_gated_report') && serverSrc.includes('gated: true'),
  'super knowledge gated (audit P0-1)');
ok(serverSrc.includes('门控 0 条通过'), 'gated zero explicit no inject');
ok(serverSrc.includes('预算含输入+输出') && serverSrc.includes('promptEst'),
  'token budget includes input (audit P0-4)');
ok(boardSrc.includes('双成本标签按高算') && boardSrc.includes('引用去重封顶 3'),
  'intent value anti-poison refs/cost');

// --- Rust resume/blackboard 接线 ---
const resume = read('crates/memchain-agent/src/resume.rs');
const boardRs = read('crates/memchain-agent/src/blackboard.rs');
const routes = read('memchain-core/src/routes.rs');
const server = read('sidecar/server.mjs');
ok(resume.includes('checkpoint_from_board'), 'rust checkpoint fn');
ok(resume.includes('continuation_token_for') && resume.includes('mc-cont-'),
  'rust local token');
ok(resume.includes('board_segment_signature'), 'rust segment signature');
ok(resume.includes('resume_token_allowed'), 'rust token gate');
ok(resume.includes('本地 token 已用预算跨段') || resume.includes('跨段/跨续聊单调不重置'),
  'rust budget monotonic');
ok(resume.includes('禁止整轮重开'), 'rust render forbids restart');
ok(boardRs.includes('resume_token') && boardRs.includes('重复恢复跳过'),
  'blackboard restore idempotent');
// routes：多智能体每段落盘 + 单聊每工具轮落盘 + 终局续号
ok(routes.includes('每段落盘（0.7.21）'), 'multi segment persist');
ok(routes.includes('每段落盘（0.7.21 单聊）'), 'single segment persist');
ok(routes.includes('"stop-or-error"') && routes.includes('"round-end"'),
  'final segment reasons');
ok(routes.includes('continuationToken'), 'token in events/request');
ok(routes.includes('freshStart'), 'fresh start bypass explicit');
// sidecar：组队路本地文件片段 + 停止落段 + 自动续跑带 token
ok(server.includes('resume-checkpoints.json'), 'sidecar checkpoint file');
ok(server.includes('persistSegment') && server.includes("'stop-cancel'"),
  'sidecar stop segment');
ok(server.includes('restoreCheckpoint(segRestore)'), 'sidecar restore wired');
ok(server.includes('lastContinuationToken'), 'auto-continue carries token');
ok(!server.includes('组队路无快照'), 'team-super no longer snapshot-less');
// 不升版本：根 package.json 仍为基线版（与六处一致契约另测）
const version = JSON.parse(read('package.json')).version;
ok(version === '0.7.21', `version unchanged baseline (${version})`);
console.log(`segment-checkpoint-0721 ${n}/${n} PASS`);
