// 超级智能体真并发契约：黑板 claim 防双认领/租约释放/GOAL
// 真跑 sidecar/super-board.mjs；串行点修复做源码断言
// （流式逐块、每路独立 core 通道、chat 会话池、lane-rate）。
import { readFileSync } from 'node:fs';
import { estimateTokensJs, makeSuperBoard } from '../sidecar/super-board.mjs';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};

// 黑板认领：12 路抢 12 intent 无双认领
{
  const board = makeSuperBoard('同题');
  for (let i = 0; i < 12; i++) board.ingest(`INTENT[F0]: 方向${i}`, '主');
  const claimed = [];
  for (let w = 0; w < 12; w++) {
    const it = board.claimNext(`路${w + 1}`);
    if (it) claimed.push(it.id);
  }
  check('12 路认领互不重复', new Set(claimed).size === 12, claimed.join(','));
  check('无可认领时返回 null', board.claimNext('路13') === null);
  // 心跳续租防抢；租约过期可再认领
  const b2 = makeSuperBoard('题');
  b2.ingest('INTENT[F0]: 甲\nINTENT[F0]: 乙', '主');
  const a = b2.claimNext('路1', 50);
  check('第二路拿到不同 intent', b2.claimNext('路2', 50)?.id !== a.id);
  await new Promise(r => setTimeout(r, 70));
  check('租约过期可再认领', b2.claimNext('路3', 50)?.id === a.id);
  b2.complete(a.id, '路3');
  check('完成后不可再认领', b2.claimNext('路4', 50) === null
    || b2.claimNext('路4', 50)?.id !== a.id);
  // fact 追加下一轮可见 + GOAL 只记首个
  b2.recordToolEvent({ source: '路1', name: 'run_command', output: 'flag{real_x}' });
  b2.ingest('FACT: 入口在 chall.py | 证据：grep 命中，独立复现校验一致\nGOAL[F1]: flag{real_x}', '路1');
  b2.ingest('GOAL: flag{y}', '路2'); // 无支撑被拒，不覆盖首个
  check('GOAL 首个生效', b2.goal?.text === 'flag{real_x}');
  check('render 带新 fact 与目标', b2.render().includes('chall.py')
    && b2.render().includes('目标已达成'));
}
check('token 估算口径', estimateTokensJs('hello world') === 3
  && estimateTokensJs('中文测试') === 3 && estimateTokensJs('') === 0);

// 串行点修复源码断言
const side = readFileSync(new URL('../sidecar/server.mjs', import.meta.url), 'utf8');
check('队员路流式逐块（无整段 r.text 缓冲）',
  side.includes('r.body.getReader()') && !side.includes('const text = await r.text()'));
check('本机路每路独立 core 通道', side.includes("laneChannel(`super${laneIdx}`)"));
check('chat 按会话分通道池', side.includes("laneChannel(`chat${"));
check('首轮 bootstrap 限时等首信号后全部路并行', side.includes('bootstrapWaitMs') && side.includes('Promise.allSettled(lanePromises.map'));
check('GOAL 早停 AbortController', side.includes('stopOthers(i)')
  && side.includes('laneCtl.forEach'));
check('lane-rate 速率事件', side.includes("kind: 'lane-rate'"));
check('慢路宽限放弃明示', side.includes('stragglerGraceMs')
  && side.includes('已放弃慢路'));
check('跟进轮 claim 认领', side.includes('board.claimBest'));

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
