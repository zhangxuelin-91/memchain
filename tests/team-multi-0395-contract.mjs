import {readFileSync} from 'node:fs';
const read=(p)=>readFileSync(p,'utf8');
let pass=0,fail=0;const check=(n,c)=>{c?pass++:fail++;console.log((c?'PASS ':'FAIL ')+n)};
const app=read('app/src/App.tsx'),team=read('app/src/components/TeamPanel.tsx'),plug=read('app/src/components/PluginsPanel.tsx'),
  multi=read('app/src/components/MultiPanel.tsx'),css=read('app/src/styles/glass.css');
// 多智能体弹窗动画：phase 状态机开合，不再 hidden 硬切
check('弹窗phase状态机',app.includes("useState<'closed' | 'enter' | 'open' | 'closing'>"));
check('关闭先退场再卸载',app.includes("setTimeout(() => setMultiPhase('closed'), 280)"));
check('弹窗不再hidden硬切',!app.includes(' hidden={s.panel !== \'multi\'}'));
check('遮罩淡入淡出',css.includes('.multi-mask.phase-enter{opacity:0}')
  &&css.includes('.multi-mask.phase-closing{opacity:0;pointer-events:none}'));
check('卡片弹簧升起',css.includes('transform .38s cubic-bezier(.22,1.25,.36,1)')
  &&css.includes('translateY(26px) scale(.965)'));
check('关闭退场动画',css.includes('.multi-mask.phase-closing .multi-modal'));
check('减少动态关闭动画',css.includes('.multi-mask,.multi-modal,.multi-node'));
// 多智能体面板正式化
check('主副节点图',multi.includes('multi-flow')&&multi.includes('multi-node main'));
check('配置摘要条',multi.includes('multi-summary')&&multi.includes('已配置 {configured}/3'));
check('智能体卡片徽章',multi.includes('multi-agent-badge')&&multi.includes('已配置'));
check('时长预设',multi.includes('multi-presets')&&multi.includes('[5, 15, 30, 60]'));
// 团队正式化
check('页头眉题',team.includes('TEAM COLLABORATION')&&css.includes('.team-eyebrow'));
check('房内状态指标条',team.includes('team-stats')&&team.includes('在房成员')
  &&team.includes('任务完成'));
check('大厅说明条',team.includes('team-stats lobby')&&team.includes('各用模型'));
check('准备进度条',team.includes('team-ready-progress')
  &&css.includes('.team-ready-progress i'));
check('在线状态点',team.includes('team-presence')&&css.includes('.team-presence i.on'));
check('任务状态徽章',team.includes('team-task-status st-')
  &&css.includes('.team-task-status.st-doing'));
check('模块标题正式化',css.includes('.team-mod-t::before')
  &&css.includes('.team-mod::before'));
check('聊天气泡左右分',css.includes('.team-chat-msg.mine'));
check('协作流程时间线',css.includes('.team-flow::before'));
check('房间码徽章',css.includes('.team-room-code{flex:none;padding:9px 16px;border-radius:99px;'));
check('插件一级导航四区',plug.includes('plug-nav')&&plug.includes("'builtin', '内置功能'")&&plug.includes("'plugins', '外部插件'"));
check('插件一次看一区',plug.includes("hidden={tab !== 'builtin'}")&&plug.includes("hidden={tab === 'builtin'}"));
check('插件工具栏同行',plug.includes('plug-toolbar')&&plug.includes('plug-search'));
check('Profile沉底高级区',plug.includes('plug-advanced')&&plug.indexOf('plug-advanced')>plug.indexOf('除内置外还没有已安装插件'));
check('插件导航样式',css.includes('.plug-nav button.on'));
const icons=read('app/src/components/icons.tsx');
check('气泡图标重绘对称',icons.includes('M20 4.5H4a1.5 1.5')&&icons.includes('cx="16" cy="10.5"'));
check('气泡图标不变形',css.includes('.rail-btn svg{flex:none;aspect-ratio:1}'));
check('SLC右栏气泡毛玻璃',css.includes('.ctxbar,#right,#rightTabs,.msg .body')
  &&css.includes('blur(30px) saturate(1.9)')&&css.includes('.msg.user .body'));
check('控制台卡片语义框毛玻璃',css.includes('#graphSide .detail-card')
  &&css.includes('#graphSide .log-item')&&css.includes('.graph-composer{background:var(--frost-strong)'));
const types=read('app/src/lib/types.ts');
check('控制台节点颜色鲜艳',read('app/src/styles/tokens.css').includes('--kind-origin:#0e9f8a')
  &&read('app/src/styles/console.css').includes('var(--kind-origin) 42%'));
const vers=['package.json','app/package.json','src-tauri/tauri.conf.json'].map(p=>JSON.parse(read(p)).version);
check('版本号五处统一',vers.every(v=>v===vers[0])
  &&read('src-tauri/Cargo.toml').includes('version = "'+vers[0]+'"')
  &&read('sidecar/server.mjs').includes("const VERSION = '"+vers[0]+"'"));
console.log(`${pass}/${pass+fail}`);process.exit(fail?1:0);
