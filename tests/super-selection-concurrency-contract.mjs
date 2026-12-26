// 超级智能体勾选 + 真并发 + 0.5.1-0.5.3 复核补修契约
import { readFileSync } from 'node:fs';
const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); ok ? pass++ : fail++;
};
const store = read('app/src/store/useAppStore.ts');
const team = read('app/src/components/TeamPanel.tsx');
const side = read('sidecar/server.mjs');
const api = read('app/src/lib/api.ts');
const app = read('app/src/App.tsx');
const composer = read('app/src/components/Composer.tsx');

// 超级勾选：按对话记录、发送只用勾选路、可取消到空
check('勾选按对话持久化', store.includes("superSelection: 'memchain-super-selection'")
  && store.includes('toggleSuperSlot') && store.includes('dropSuperSlot'));
check('无记录默认全勾/有记录只用勾选',
  store.includes('if (!picked) return [...acceptedSlots];')
  && store.includes('acceptedSlots.filter((slot) => picked.includes(slot))'));
check('发送只用勾选队友路',
  store.includes('const pickedSupers = get().multi.enabled')
  && store.includes('? selectedSuperSlots(')
  && store.includes('const multiSlots = [...ownSlots, ...pickedSupers];')
  && !store.includes("x.providerId === 'team-super' && x.sessionId === sid).map"));
check('面板勾选钮可取消', team.includes('super-check')
  && team.includes('aria-pressed={picked}')
  && team.includes('s.toggleSuperSlot('));
check('没组队提示+跳转团队页', team.includes('还没组队')
  && team.includes('去团队协作建房/加入')
  && team.includes("s.setPanel('team')"));
check('无队员提示+跳转邀请', team.includes('房间里还没有其他队员')
  && team.includes('去团队页邀请队员'));
check('每路进度队友名+模型名', side.includes('function superLaneLabel(slot)')
  && side.includes('`${who} · ${hit.model}`')
  && side.includes('agent: label')
  && side.includes('agent: i < settled.length ? `路${i + 1} ${labels[i]}`')); // 第5轮汇总瘦身后标签在 summaryPrompt 步名
check('步骤标签带队友模型', side.includes('agent: `路${i + 1} ${labels[i]}`'));

// 真并发：chat 池 + 超级本机路走池 + 中转走池
check('chat 通道池三路', side.includes("const CHAT_POOL = ['chat0', 'chat1', 'chat2']")
  && side.includes('function pickChatChannel()'));
check('对话生成走池不排 main',
  (side.match(/pickChatChannel\(\)/g) || []).length >= 4
  && !side.includes("'main', { idleMs: 180000"));
check('超级各路 Promise.allSettled 同发',
  side.includes('await Promise.allSettled(')
  && side.includes('slots.map((slot, i)'));
check('多智能体执行在 Store 锁外',
  read('memchain-core/src/routes.rs').includes('let prep = with_store_result(req')
  && read('memchain-core/src/routes.rs').includes('execute_multi_with_events'));

// 热更新不打断：服务端延迟重启 + 前端关框
check('热更新生成中延迟重启', side.includes('let pendingRestart = false')
  && side.includes('trackResponseGeneration(res)')
  && side.includes('延迟重启不打断'));
check('热更新忙时进度框可关', app.includes('setApplyBusy(false);\n            setConfirm(null);')
  || app.includes('setApplyBusy(false);\n                        setConfirm(null);'));

// 双击去重：multi 指纹在本路由 + 新对话占位 + Composer ref
check('multi 指纹去重在本 SSE 路由',
  side.includes('const fp = multiFingerprint(mb);')
  && side.includes("reason: 'multi_duplicate'")
  && side.includes('sessionId: String(b.sessionId'));
check('multi 动态超时不固定35分',
  side.includes('mins * 60000 + 300000'));
check('新对话双击占位守卫', store.includes("st.busyIds.includes('__new__')"));
check('Composer 同步 sending ref', composer.includes('sendingRef.current = true'));
check('409 hint 透传前端', api.includes('multi_duplicate') === false
  && api.includes('409 去重等 JSON 错误带 hint'));

// 超级撤销真生效：路由表 + 通知对方 + 成员侧入口
check('撤销路由在 RELAY_PATHS', side.includes("'/api/team/super-agent-revoke',"));
check('撤销通知对方且验令牌哈希',
  side.includes("'/api/team/super-agent-revoke-notice'")
  && side.includes('g.tokenHash === hash'));
check('成员侧可撤销授权', team.includes('撤销授权')
  && team.includes('revokeSuper'));
check('撤销后摘勾选', team.includes('s.dropSuperSlot('));

// 停止尾段 + 模型注入不被刷新抹掉
check('停止尾段只落一次', store.includes('rec.tail')
  && store.includes('genRecT.tail = true'));
check('刷新保留超级模型',
  (store.match(/m\.providerId === 'team-super'/g) || []).length >= 2);
check('超级模型全字段同步',
  team.includes('JSON.stringify(curSuper) !== JSON.stringify(superModels)'));
check('无原生 alert 新增', !team.includes('window.alert')
  && !store.includes('window.alert'));
check('新样式无 !important',
  !read('app/src/styles/panels.css').split('.super-empty')[1]
    .split('}')[0].includes('!important'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
