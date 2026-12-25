// 0.4.44 iOS 26 Liquid Glass 分层契约（Avery：红色光影不好看，
// 全面分析不协调处）。Apple HIG：玻璃只属导航/控制浮层，
// 内容层标准材质，永不玻璃叠玻璃，tint 克制单色。
import { readFileSync } from 'node:fs';
const glass = readFileSync(new URL('../app/src/styles/glass.css', import.meta.url), 'utf8');
const panels = readFileSync(new URL('../app/src/styles/panels.css', import.meta.url), 'utf8');
const splash = readFileSync(new URL('../app/src/styles/splash.css', import.meta.url), 'utf8');
const app = readFileSync(new URL('../app/src/App.tsx', import.meta.url), 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : (fail++, console.log('FAIL', name)); };

// 红色/珊瑚光影全清（语义危险红 #c62f3b 不在此列）
for (const [name, src] of [['glass', glass], ['panels', panels], ['splash', splash]]) {
  ok(`${name} 无珊瑚聚光`, !src.includes('232,127,109') && !src.includes('240,151,138'));
  ok(`${name} 无珊瑚色值`, !/#e87f6d|#f0978a|#f6a894/i.test(src));
}
ok('环境光场无紫绿彩虹', !glass.includes('124,92,214') && !glass.includes('38,160,140'));
ok('假折射噪声滤镜已删', !glass.includes('mc-lens') && !app.includes('feTurbulence'));
// 内容层标准材质：无 backdrop、无发光
ok('内容层规则存在', glass.includes("Don't use Liquid Glass in the content"));
const contentBlock = glass.slice(glass.lastIndexOf('内容层标准材质'), glass.indexOf('浅色浮层'));
ok('内容卡片在内容层名单', contentBlock.includes('.team-slot') && contentBlock.includes('.msg .body') && contentBlock.includes('.set-row'));
ok('内容层无 backdrop', contentBlock.includes('backdrop-filter:none!important'));
ok('内容层无投影发光', contentBlock.includes('box-shadow:none!important'));
// 强玻璃只给浮层，中性镜面 + saturate(1.8)
ok('强玻璃中性镜面', glass.includes('rgba(255,255,255,.10),transparent 68%'));
ok('强玻璃 saturate 1.8', glass.includes('blur(20px) saturate(1.8)'));
// 弱玻璃结构面无外投影
const weakBlock = glass.slice(glass.lastIndexOf('弱玻璃：贴边结构面'), glass.lastIndexOf('内容层标准材质'));
ok('弱玻璃含侧栏顶栏', weakBlock.includes('.left-panel') && weakBlock.includes('header'));
ok('弱玻璃无大投影', !weakBlock.includes('44px') && !weakBlock.includes('56px'));
// 指针高光只挂功能层
ok('聚光委托不含内容卡', !app.includes("'.team-mod") && !app.includes('.msg .body,') && app.includes("'.ctxmenu"));
// tint 单色系：暗色 pop 为 iOS 系统蓝
ok('暗色 tint 系统蓝', glass.includes('--pop:#0a84ff'));
console.log(`ios26-liquid-glass-0444: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
