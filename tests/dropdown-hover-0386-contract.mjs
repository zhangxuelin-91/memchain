import fs from 'node:fs';
const read=(p)=>fs.readFileSync(p,'utf8');
let f=0,n=0;const check=(name,ok)=>{n++;if(!ok){f++;console.log('FAIL',name)}};
const css=read('app/src/styles/glass.css'), cc=read('app/src/components/ChainConsole.tsx'),
  mc=read('app/src/components/McSelect.tsx');
check('语义框下拉ink字色压过提交钮白字',
  css.includes('.graph-composer .mc-select{color:var(--ink)'));
check('语义框下拉悬停不变白字',
  css.includes('.graph-composer .mc-select:hover:not(:disabled)') &&
  css.includes('background:var(--glass-strong);color:var(--ink)}'));
check('选项悬停灰底黑字',
  css.includes('.mc-opt:hover:not(:disabled),.mc-opt.active') &&
  css.includes('var(--ink) 12%'));
check('选中项悬停保持黑底白字',
  css.includes('.mc-opt.sel:hover:not(:disabled),.mc-opt.sel.active') &&
  css.includes('background:var(--ink);color:var(--on-accent)}'));
check('本地规则不再生成已不可用重复项',
  cc.includes("modelId !== '__local__' && !models.some"));
check('McSelect同value去重防双黑打勾',
  mc.includes('findIndex((x) => x.value === o.value) === i') &&
  mc.includes('{opts.map((o, i) => ('));
const vers=['package.json','app/package.json','src-tauri/tauri.conf.json']
  .map((p)=>JSON.parse(read(p)).version);
check('版本号五处统一',vers.every(v=>v===vers[0]) &&
  read('src-tauri/Cargo.toml').includes('version = "'+vers[0]+'"') &&
  read('sidecar/server.mjs').includes("const VERSION = '"+vers[0]+"'"));
check('SLC条液态玻璃镜面+凹槽轨道+三段光泽',
  css.includes('.ctxbar{position:relative;overflow:hidden') &&
  css.includes('saturate(1.9) brightness(1.04)') &&
  css.includes('.ctxbar .track{height:10px') &&
  css.includes('.ctxbar .track .l1{background:linear-gradient') &&
  css.includes('.plug-slc-bar{height:10px'));
check('右栏页签液态玻璃选中黑液面',
  css.includes('#rightTabs{position:relative;overflow:hidden') &&
  css.includes('#rightTabs button.sel{color:var(--on-accent)') &&
  css.includes('#rightTabs button:hover:not(.sel)'));
check('右栏滚动渐隐且内边距等高不吃标题',
  css.includes('.right-scroll,.right-page{') &&
  css.includes('mask-image:linear-gradient(to bottom,transparent 0,#000 22px') &&
  css.includes('.right-scroll{padding-top:22px;padding-bottom:24px}') &&
  css.includes('.right-page-flex{padding-top:0;padding-bottom:0'));
const sb=read('app/src/components/Sidebar.tsx');
check('左侧deco切换过渡动画',
  css.includes('html.rail-anim main{transition:grid-template-columns') &&
  css.includes('@keyframes rail-pop') && css.includes('@keyframes rail-ind') &&
  css.includes('@keyframes left-panel-in') &&
  css.includes('prefers-reduced-motion') &&
  sb.includes("root.classList.add('rail-anim')") &&
  sb.includes('applyPanel(panelOpen, false)'));
check('deco纯图标竖栏无标签选中浅灰圆',
  css.includes('.rail-btn .rail-label{display:none}') &&
  css.includes('.rail-btn{width:44px;height:44px;border-radius:50%') &&
  css.includes('.rail-btn.active{background:color-mix(in srgb,var(--ink) 9%') &&
  css.includes('.rail-divider{flex:none;width:28px') &&
  sb.includes('className="rail-divider"'));
console.log(`dropdown-hover-0386 ${n-f}/${n}`);process.exit(f?1:0);
