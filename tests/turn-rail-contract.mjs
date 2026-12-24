// 0.3.62 契约：刻度滚动条（短横线一道一轮、当前加长变黑）+
// 鼠标移上展开对话目录（提问列表、当前加粗、点击跳转落点闪烁）。
import { readFileSync } from 'node:fs';
const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
const read = (p) => readFileSync(`${ROOT}/${p}`, 'utf8');
let pass = 0, fail = 0;
const check = (name, ok) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`); ok ? pass++ : fail++; };
const chat = read('app/src/components/ChatView.tsx');
const css = read('app/src/styles/chat.css');
const base = read('app/src/styles/base.css');

check('刻度轨组件在对话流', chat.includes('turn-rail') && chat.includes('stream-wrap'));
check('一道=一轮用户提问', chat.includes("messages[i].role === 'user'"));
check('目录文案去附件标记', chat.includes('turnLabel') && chat.includes('（图片 / 附件）'));
check('鼠标移上展开/移开收起', chat.includes('onMouseEnter={() => setRailOpen(true)}')
  && chat.includes('onMouseLeave={() => setRailOpen(false)}'));
check('键盘聚焦也展开', chat.includes('onFocus={() => setRailOpen(true)}'));
check('当前轮随滚动同步', chat.includes('syncActiveTurn') && chat.includes('clientHeight * 0.4'));
check('点击跳转+落点闪烁', chat.includes('jumpToTurn') && chat.includes("classList.add('flash')"));
check('跳更早轮次先扩窗', chat.includes('setShowCount(messages.length - index)'));
check('消息带定位锚点', chat.includes('data-msg-index={i}'));
check('展开时当前条滚进面板', chat.includes("querySelector('.turn-item.active')"));
check('刻度短横线样式', css.includes('.turn-tick{width:11px;height:2px'));
check('当前刻度加长变黑', css.includes('.turn-tick.active{width:17px;background:var(--ink)}'));
check('目录面板圆角磨砂', css.includes('.turn-panel{') && css.includes('backdrop-filter:blur(18px)')
  && css.includes('border-radius:16px'));
check('目录条右侧刻度+当前加粗', css.includes('.turn-item-tick{')
  && css.includes('.turn-item.active{color:var(--ink);font-weight:700}'));
check('条目单行省略号', css.includes('.turn-item-text{flex:1;min-width:0;white-space:nowrap'));
check('展开动画', css.includes('.turn-rail.open .turn-panel{opacity:1'));
check('对话流原生滚动条隐藏', base.includes('#stream::-webkit-scrollbar{width:0;height:0}'));
check('其余区域滚动条保留', base.includes('::-webkit-scrollbar{width:12px'));
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
