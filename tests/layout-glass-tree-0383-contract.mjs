import fs from 'node:fs';
const read=(p)=>fs.readFileSync(p,'utf8');
let f=0,n=0;const check=(name,ok)=>{n++;if(!ok){f++;console.log('FAIL',name)}};
const glass=read('app/src/styles/glass.css'),side=read('app/src/components/Sidebar.tsx'),
cc=read('app/src/components/ChainConsole.tsx'),rp=read('app/src/components/RightPanel.tsx');
check('左侧按钮带标签恢复',side.includes('rail-label')&&side.includes('>对话</span>')&&side.includes('>账号</span>'));
check('rail按钮玻璃可见',glass.includes('.rail-btn{width:52px;height:54px')&&glass.includes('background:var(--glass-chip)'));
check('轻微液态玻璃半透',glass.includes('--glass:color-mix(in srgb,var(--panel) 76%')&&glass.includes('saturate(1.75)'));
check('统计卡等高',glass.includes('.stat{min-height:74px')&&rp.includes('stat stat-layers'));
check('语义框纵向整行',glass.includes('.graph-composer .mc-select{grid-column:1/-1')&&glass.includes('.graph-composer input{grid-column:1'));
check('单链重建展示分支',cc.includes('maxKids <= 1')&&cc.includes('cc >= 2'));
check('子树跨度分层坐标',cc.includes('spanOf')&&cc.includes('父居中于子跨度'));
check('树状贝塞尔连线',cc.includes('父底边到子顶边贝塞尔'));
console.log(`layout-glass-tree-0383 ${n-f}/${n}`);process.exit(f?1:0);
