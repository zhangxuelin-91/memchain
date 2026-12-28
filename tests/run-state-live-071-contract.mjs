// 0.7.1-B 契约：新建对话即时响应 / 每行运行标识+三音 /
// 右侧 deco 真实时。runState 真跑（node 类型剥离直引 TS），
// 其余核对接线源码，不冒充真机验证。
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
const store = read('app/src/store/useAppStore.ts');
const sidebar = read('app/src/components/Sidebar.tsx');
const app = read('app/src/App.tsx');
const right = read('app/src/components/RightPanel.tsx');
const panes = read('app/src/components/RightPanes.tsx');
const plugins = read('app/src/components/PluginsPanel.tsx');
const notify = read('app/src/lib/notify.ts');
const sidecar = read('sidecar/server.mjs');
const types = read('app/src/lib/types.ts');
let pass = 0, fail = 0;
const t = (name, ok) => { ok ? pass++ : fail++; console.log((ok ? 'ok ' : 'FAIL ') + name); };

const { hasAskBlock, endMarkOf, RUN_MARK_LABEL } =
  await import('../app/src/lib/runState.ts');
const ask = '需要你定一下\n```ask\n{"questions":[{"q":"选哪个？","options":["A","B"]}]}\n```';
t('真ask块判提问', hasAskBlock(ask) === true);
t('普通回复不判提问', hasAskBlock('完成了，选 A 就行') === false);
t('坏JSON ask不判提问', hasAskBlock('```ask\n{坏的}\n```') === false);
t('单选项不判提问', hasAskBlock(
  '```ask\n{"questions":[{"q":"选？","options":["A"]}]}\n```') === false);
t('外层围栏内ask示例不判提问', hasAskBlock(
  '````markdown\n```ask\n{"questions":[{"q":"选？","options":["A","B"]}]}\n```\n````') === false);
t('单行ask块判提问', hasAskBlock(
  '```ask {"questions":[{"q":"选？","options":["A","B"]}]}```') === true);
t('结束判定:停止优先', endMarkOf({ stopped: true, reply: ask }) === 'stopped');
t('结束判定:提问', endMarkOf({ stopped: false, reply: ask }) === 'asking');
t('结束判定:完成', endMarkOf({ stopped: false, reply: '好了' }) === 'done');
t('结束判定:失败不标', endMarkOf({ stopped: false, reply: '调用失败：x' }) === null);
t('结束判定:空不标', endMarkOf({ stopped: false, reply: '  ' }) === null);
t('三标记文案齐', RUN_MARK_LABEL.done === '已完成'
  && RUN_MARK_LABEL.stopped === '已停止'
  && RUN_MARK_LABEL.asking === '等你回答');

// 1) 新建即时：乐观临时会话当帧切、后台换真 id、发送等真 id
t('乐观新建临时会话', store.includes('PENDING_SESSION_PREFIX')
  && store.includes('optimisticCreate'));
t('新建不再await接口才切', store.includes('await optimisticCreate(null)'));
t('子对话也乐观新建', store.includes('const created = optimisticCreate(parentId)'));
t('发送等临时会话换真id', store.includes('pendingSessions.get(targetId)?.promise')
  && store.includes('const targetId = st.activeId'));
t('删临时会话取消不留幽灵', store.includes('pending.cancelled = true'));
t('新建失败撤临时切回原对话', store.includes('新建对话失败')
  && store.includes('prevActive'));
t('sessions.create走read通道不排main长op',
  sidecar.includes("'sessions.create', 'body', { channel: 'read' }"));
t('插件页不再整store订阅', !plugins.includes('useAppStore()')
  && plugins.includes('useShallow'));
t('右栏文件/轨迹不再整store订阅', !panes.includes('useAppStore()')
  && panes.includes("st.rightTab === 'trajectory'"));

// 2) 每行运行标识 + 三音
t('App传全部运行id与标记', app.includes('generatingIds={s.generatingIds}')
  && app.includes('runMarks={s.runMarks}'));
t('侧栏每行运行标识', sidebar.includes('generatingIds.includes(s.id)')
  && sidebar.includes('run-badge running'));
t('侧栏完成/停止/提问标记', sidebar.includes('RUN_MARK_LABEL[runMarks[s.id]]'));
t('点开对话清标记', store.includes('clearRunMark(id)'));
t('发新一轮清标记', store.includes('clearRunMark(sess?.id ?? null)'));
t('完成/提问结束标记接线', store.includes('endMarkOf({ stopped: false, reply })')
  && store.includes('markRunEnd(sid, mark)'));
t('停止标记接线', store.includes("markRunEnd(sid, 'stopped')"));
t('三音可区分', notify.includes("done: [") && notify.includes('asking: [')
  && notify.includes('stopped: [') && notify.includes('1046')
  && notify.includes('440'));
t('提示音设置可关默认开', types.includes('notifyDone: true')
  && app.includes("s.setPref('notifyDone'"));
t('提问音受总开关管', store.includes('if (!get().prefs.notifyDone) return;')
  && store.includes("chime('asking')"));

// 3) 右侧 deco 真实时
t('右栏4秒真轮询', right.includes('refreshRightLive')
  && right.includes('}, 4000)'));
t('右栏显示真更新时间', right.includes('更新于')
  && right.includes('liveAt'));
t('右栏拉失败明说', right.includes('刚拉失败') && right.includes('stale'));
t('store刷新拉节点+SLC真值', store.includes('refreshRightLive: async ()')
  && store.includes('api.listNodes(sid), api.getSlc()'));
t('签名不变不setState', store.includes('nodesSig(curReal) !== nodesSig(real)'));
t('页面隐藏停拉回来补拉', right.includes('visibilitychange')
  && right.includes("document.visibilityState !== 'visible'"));

console.log(`run-state-live-071 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
