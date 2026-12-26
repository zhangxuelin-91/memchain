// 0.5.3 停止立即中断 + 交付条收起/关闭契约
import { readFileSync } from 'node:fs';
const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); ok ? pass++ : fail++; };
const store = read('app/src/store/useAppStore.ts');
const api = read('app/src/lib/api.ts');
const side = read('sidecar/server.mjs');
const strip = read('app/src/components/Deliverables.tsx');
check('停止同步清 busy/generating 不等落库提炼',
  store.includes("showNotice('已停止生成，已收到的部分已保留')")
  && store.includes('void api.postMessage(sid, \'assistant\', stoppedText, stoppedMeta)')
  && store.includes('if (abort.signal.aborted) return;')
  && store.includes('genRecT.tail = true'));
check('旧轮 finally 不清新轮 busy（所有权）',
  store.includes('generatingSids.get(busyKey) === abort')
  && store.includes('ownsBusy || !chatAborts.has(busyKey)'));
check('迟到 delta/trace 回调被 aborted 拦',
  (store.match(/if \(abort\.signal\.aborted\) return;/g) || []).length >= 4);
check('读流与停止信号赛跑（chat+multi）',
  api.includes('async function readWithAbort')
  && (api.match(/readWithAbort\(reader, args\.signal\)/g) || []).length === 2);
check('sidecar 客户端断开杀 core 进程树（工具一并停）',
  side.includes('function killCoreTree(c)')
  && side.includes("spawn('taskkill', ['/T', '/F', '/PID'")
  && (side.match(/signal: clientCtl\.signal/g) || []).length >= 3);
check('超级智能体各路带停止信号',
  side.includes('superMultiCompute(mb, ev => sse({ memchain_event: ev }), clientCtl.signal)')
  && side.includes('AbortSignal.any([signal, AbortSignal.timeout(180000)])'));
check('交付条可收起/关闭且新文件再出现',
  strip.includes('deliver-strip-close') && strip.includes('aria-expanded={!collapsed}')
  && strip.includes('dismissed === `${sid}\\u0000${signature}`'));
check('右栏文件未被关闭逻辑触碰',
  !read('app/src/components/RightPanes.tsx').includes('dismissed'));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
