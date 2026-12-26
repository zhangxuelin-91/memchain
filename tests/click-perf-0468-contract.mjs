// 0.4.68 插件/团队页鼠标卡死修复契约
import { readFileSync } from 'node:fs';
const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(root + p, 'utf8');
const app = read('app/src/App.tsx');
const team = read('app/src/components/TeamPanel.tsx');
const css = read('app/src/styles/glass.css');
const chain = read('app/src/components/ChainConsole.tsx');
let pass = 0, fail = 0;
const t = (name, ok) => { ok ? pass++ : fail++; console.log((ok ? 'ok ' : 'FAIL ') + name); };

t('磁吸跟随期挂 mag-live', app.includes("classList.add('mag-live')"));
t('离开摘 mag-live 弹簧回弹', app.includes("classList.remove('mag-live')"));
t('mag-live 关全部 transition+合成层', /\.mag-live\{transition:none!important;will-change:transform\}/.test(css));
t('磁吸值未变不写样式', app.includes('if (key === lastKey) return;'));
t('大卡只柔光不位移', app.includes('const big = r.width > 420'));
t('观察者不全树 querySelector', !app.includes("t.querySelector?.(NAV)"));
t('观察者只看新增节点', app.includes('for (const n of m.addedNodes)'));
t('ResizeObserver 只观察导航容器不观察 body',
  app.includes('new ResizeObserver(queue)') && !app.includes('observe(document.body)'));
t('团队名单未变不 setPeers', team.includes('peersSigRef'));
t('隐藏页不跳时钟', team.includes("panel !== 'team'"));
t('插件行卡去逐行 blur', css.includes('.plug-page-wrap .plug-row')
  && css.includes('backdrop-filter:none!important'));
t('团队行卡去逐行 blur', css.includes('.team-page-wrap .team-slot'));
t('离屏模块 content-visibility', css.includes('content-visibility:auto'));
t('光束层不挡点击', /\.nav-beam\{[^}]*pointer-events:none/.test(css));
t('大元素光晕静态居中不逐帧重绘', app.includes('const gx = big ? 50'));
t('同 target 不重跑 closest', app.includes('e.target === lastTarget'));
t('rect 缓存不逐帧量布局', app.includes('now - rectAt > 200'));
t('滚动复位光晕', app.includes("addEventListener('scroll', drop"));
t('液态玻璃 backdrop 保留', (css.match(/backdrop-filter:blur/g) || []).length > 50);
t('控制台 token 实时汇总挂顶栏', chain.includes('console-token-sum')
  && chain.includes('laneRateSnapshot()') && chain.includes('p.open !== false && <ConsoleTokenSummary'));
console.log(`${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
