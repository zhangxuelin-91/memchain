// 0.4.60 契约：选区工具条/气泡拖引用/家族小列表/朗读/token 用量
import { readFileSync } from 'node:fs';
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
let pass = 0; let fail = 0;
const ok = (name, cond) => {
  if (cond) { pass += 1; } else { fail += 1; console.error('FAIL', name); }
};
const chat = read('app/src/components/ChatView.tsx');
const app = read('app/src/App.tsx');
const composer = read('app/src/components/Composer.tsx');
const sidebar = read('app/src/components/Sidebar.tsx');
const tts = read('app/src/lib/tts.ts');
const api = read('app/src/lib/api.ts');
const store = read('app/src/store/useAppStore.ts');
const sidecar = read('sidecar/server.mjs');
const routes = read('memchain-core/src/routes.rs');
const family = read('app/src/components/FamilyDock.tsx');
const voiceSet = read('app/src/components/VoiceSettings.tsx')
  + read('app/src/components/SingSettings.tsx');

ok('选区工具条五选项', ['引用', '复制', '朗读', '解释', '存记忆']
  .every((x) => chat.includes(`>${x}</button>`)));
ok('选区定位钳制不出界', chat.includes('innerWidth - 308'));
ok('气泡横拖阈值防误触', chat.includes('Math.abs(dx) >= 56')
  && chat.includes('Math.abs(dx) < 14'));
ok('拖引用不抢选字', chat.includes("getSelection()?.toString().trim()"));
ok('引用进输入框引用区', composer.includes('quote-bar')
  && app.includes('【引用：'));
ok('引用随消息落库模型可见', app.includes('s.sendMessage(full, attachments)'));
ok('选对话列表收回', sidebar.includes('applyPanel(false)'));
ok('新建按钮移出滚动区', sidebar.includes('new-btn-wrap')
  && sidebar.indexOf('new-btn-wrap') < sidebar.indexOf('className="scroll"'));
ok('家族只含父子孙', family.includes('familyOf')
  && family.includes('root.parent'));
ok('家族悬浮不占中间', read('app/src/styles/chat.css')
  .includes('.family-dock{position:absolute'));
ok('朗读系统兜底', tts.includes('speechSynthesis')
  && tts.includes('voiceschanged'));
ok('自定义引擎失败回退明说', tts.includes('已改用系统语音朗读'));
ok('密钥不进配置导出', !app.includes('ttsCustom')
  && tts.includes('memchain-tts-custom-v1'));
ok('右上朗读开关', app.includes('read-toggle')
  && app.includes('禁止朗读'));
ok('设置选语音角色+试听', voiceSet.includes('语音角色')
  && voiceSet.includes('试听'));
ok('唱歌原调边界明说', voiceSet.includes('不会')
  && voiceSet.includes('假唱冒充'));
ok('自动朗读', app.includes('autoReadReply'));
ok('token 实时估算', store.includes('estimateTokens(full)'));
ok('usage 真值解析', api.includes('parseUsage') && api.includes('onUsage'));
ok('sidecar usage 透传', sidecar.includes("ev.event === 'usage'"));
ok('core 请求 include_usage', routes.includes('include_usage: true'));
ok('气泡显示用量估算标注', chat.includes('msg-usage')
  && chat.includes('估算'));
console.log(`quote-voice-token-0460: ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
