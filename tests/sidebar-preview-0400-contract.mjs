// 0.4.1：折叠固定设置上方/无重复设置登录/左栏磨砂透滚动/开屏即启动页/
// AI询问多选+自定义/交付全面预览(APK目录/控制/实时)/组队分工看板
import { readFileSync } from 'node:fs';
const read=(p)=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
let pass=0,fail=0;const ok=(n,c)=>{c?pass++:fail++;console.log((c?'PASS ':'FAIL ')+n)};
const sb=read('app/src/components/Sidebar.tsx');
ok('折叠按钮在设置之前且紧邻上方',sb.indexOf('rail-fold')<sb.indexOf('title="设置"')&&sb.indexOf('rail-fold')>sb.indexOf('rail-spacer'));
ok('展开面板无 userbar 重复设置/登录',!sb.includes('userbar'));
const css=read('app/src/styles/glass.css');
ok('左栏磨砂在deco本身无垫层',css.includes('#left{background:transparent!important')&&css.includes('.left-panel::before,.left-panel::after{content:none!important')&&css.includes('blur(36px)'));
const load=read('frontend/loading.html');
ok('启动页是开屏动画无配置文件文字',load.includes('orbit')&&!load.includes('加载配置文件')&&!load.includes('正在启动本地服务'));
ok('app/public 启动页同步',read('app/public/loading.html')===load);
const chat=read('app/src/components/ChatView.tsx');
ok('询问多选+自定义+答后锁定',chat.includes('ask-custom')&&chat.includes('answered')&&chat.includes('aria-pressed'));
const del=read('app/src/components/Deliverables.tsx');
ok('APK/压缩包目录预览',del.includes('parseZip')&&del.includes('AndroidManifest')&&del.includes('classes.dex'));
ok('预览控制缩放/全屏/下载',del.includes('pv-ctl')&&del.includes('setZoom')&&del.includes('setFull'));
ok('实时观看AI修改轮询',del.includes('实时观看 AI 修改')&&del.includes('2000'));
ok('办公文档预览保留',del.includes('omni-doc-viewer'));
const team=read('app/src/components/TeamPanel.tsx');
ok('组队协作表格',team.includes('team-info-table')&&!team.includes('分工看板'));
ok('版本格式',/^\d+\.\d+\.\d+$/.test(JSON.parse(read('app/package.json')).version));
console.log(`${pass}/${pass+fail}`);process.exit(fail?1:0);
