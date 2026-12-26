// 界面死胡同修复契约（修复员B，基于 0.5.3 d2c5555）
// 1 抽屉头/页签可见 2 失败反馈 toast 3 镜像/上帝视角展开+复制
// 4 完成回对话真切换 5 团队聊天正文可拖选
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
const team = read('app/src/components/TeamPanel.tsx');
const panels = read('app/src/styles/panels.css');
const consoleCss = read('app/src/styles/console.css');
let pass = 0, fail = 0;
const t = (n, ok) => { ok ? pass++ : fail++; console.log((ok ? 'ok ' : 'FAIL ') + n); };
// 1. 抽屉头/页签不再被 display:none 隐藏，原 flex 规则在
t('抽屉头无 display:none 覆盖',
  !panels.includes('.team-drawer-head{display:none'));
t('抽屉页签无 display:none 覆盖',
  !panels.includes('.team-drawer-tabs{display:none'));
t('抽屉头原 flex 规则在',
  panels.includes('.team-drawer-head{display:flex'));
t('抽屉页签原 flex 规则在',
  panels.includes('.team-drawer-tabs{display:flex'));
t('抽屉页签含资料/镜像入口',
  team.includes("['profile', '我的资料']")
  && team.includes("['mirror', '镜像']"));
// 2. setError 双写 toast，失败不只写被遮罩盖住的页尾
t('setError 同步弹 toast',
  team.includes('const setError = (msg: string | null)')
  && team.includes('if (msg) s.showNotice(msg);'));
t('分派/转让/超级申请失败走 setError',
  team.includes('分派失败：') && team.includes('转让没发出去：')
  && team.includes('超级智能体申请没发出去：'));
// 3. 镜像/上帝视角展开+复制，无裸截断
t('MirrorMsgText 组件在', team.includes('function MirrorMsgText'));
t('展开全文按钮', team.includes('展开全文（${text.length} 字）'));
t('复制全文按钮', team.includes('已复制这条消息全文'));
t('镜像用 600 预览组件', team.includes('limit={600}'));
t('上帝视角用 1200 预览组件', team.includes('limit={1200}'));
t('无裸 slice 截断渲染',
  !team.includes('m.text.slice(0, 600)')
  && !team.includes('m.text.slice(0, 1200)'));
// 4. 完成，回对话真切对话
t('完成回对话切 panel+session',
  team.includes('const targetId = superPanel.sessionId;')
  && team.includes('void s.selectSession(targetId);'));
// 5. 三类消息正文可拖选（只放正文，不放整个 UI）
for (const sel of ['.team-chat-msg p', '.mirror-msg p', '.team-god-msg p']) {
  t(`${sel} 可选`, consoleCss.includes(`:root:root body ${sel},`));
}
t('无原生 alert', !/(^|[^.\w])alert\(/.test(team));
console.log(`${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
