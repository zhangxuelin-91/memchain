// 0.4.64 契约：白闪杂质修复/左侧光束右→左/Ctrl选字/取消家族/知识库扩容
import { readFileSync, existsSync } from 'node:fs';
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0; let fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; } else { fail += 1; console.error('FAIL', name); }
};
const app = read('app/src/App.tsx');
const chat = read('app/src/components/ChatView.tsx');
const glass = read('app/src/styles/glass.css');
const chatCss = read('app/src/styles/chat.css');

// 白闪：几何未变不写样式、首次落位无 transition、观察者收窄
ok('光束几何缓存防重写', app.includes('beam.dataset.key === key'));
ok('首次落位关 transition', app.includes("beam.style.transition = 'none'"));
ok('观察者只认按钮选中变化', app.includes("t.tagName === 'BUTTON'"));
// 杂质：nav-beam 去 mask/filter 三叠
const beamCss = glass.slice(glass.indexOf('.nav-beam{'),
  glass.indexOf('/* 未选中导航项灰色'));
ok('光束无 mask 杂边', !beamCss.includes('mask-image'));
ok('光束无 drop-shadow 重绘', !beamCss.includes('drop-shadow'));
// 左侧光束右→左，横排保持向下
ok('rail 光束 beam-left 类', app.includes("'nav-beam beam-left'"));
ok('beam-left 光锥向左张开', glass.includes('.nav-beam.beam-left{')
  && glass.includes('clip-path:polygon(calc(100% - 6px) 33%'));
ok('beam-left 亮条在右缘竖排', glass.includes('.nav-beam.beam-left::before')
  && glass.includes('right:9px;top:33%'));
ok('横排光锥仍向下', glass.includes('clip-path:polygon(33% 6px,67% 6px,94% 100%,6% 100%)'));
// Ctrl 拖动选字
ok('Ctrl 按下让位选字', chat.includes('if (e.ctrlKey || e.metaKey) {')
  && chat.includes('按住 Ctrl'));
ok('拖中按 Ctrl 取消引用拖', (chat.match(/e\.ctrlKey \|\| e\.metaKey/g) || []).length >= 2);
ok('横拖引用保留', chat.includes('Math.abs(dx) >= 56'));
ok('气泡提示含 Ctrl 选字', chat.includes('按住 Ctrl 拖动选字复制'));
// 家族取消
ok('FamilyDock 组件已删', !existsSync(new URL('../app/src/components/FamilyDock.tsx', import.meta.url)));
ok('App 无家族入口', !app.includes('FamilyDock'));
ok('家族样式已删', !chatCss.includes('.family-'));
// 知识库扩容
const pack = JSON.parse(read('update/knowledge-pack.json'));
ok('在线包条目扩容', pack.entries.length >= 224);
const domains = new Set(pack.entries.map((e) => e.domain));
ok('在线包 16 领域', domains.size === 16);
ok('在线包条目实质', pack.entries.every((e) => e.body.length >= 100 && e.steps && e.keywords));
const titles = pack.entries.map((e) => e.title);
ok('在线包标题不重复', new Set(titles).size === titles.length);
ok('静态扩充包 F 存在', existsSync(new URL('../crates/memchain-knowledge/src/entries_f.rs', import.meta.url)));
const composer = read('app/src/components/Composer.tsx');
const composerCss = read('app/src/styles/composer.css');
ok('昼色光束暖阳金(0.4.67 Avery 改令)', glass.includes('html:not([data-theme="dark"]) .nav-beam{')
  && glass.includes('rgba(255,186,84,.50)'));
ok('夜色光束白光保留', glass.includes('html[data-theme="dark"] .nav-beam{'));
ok('昼色吸附冰蓝', glass.includes('rgba(160,205,255,.55)'));
ok('推理五档', ['minimal','low','medium','high','xhigh'].every((x)=>composer.includes(`id: '${x}'`)));
ok('滑杆五列标签', composerCss.includes('grid-template-columns:repeat(5,1fr)'));
ok('滑杆无斜纹杂质', !composerCss.slice(composerCss.indexOf('.effort-wrap'),composerCss.indexOf('.mp-multi')).includes('repeating-linear'));
console.log(`beam-ctrl-knowledge-0464: ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
