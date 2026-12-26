// 急修四项契约：①任意文件附件（zip/7z/rar/tar/gz/Office/PDF/
// 音频/exe/elf 都收、落盘路径进消息、extract_archive 工具）
// ②窗口任意空白拖动 ③多智能体分工并行执行（主模型与对话
// 一致不可单独切换）④接管请求-同意握手。纯逻辑真跑编译后
// 的 compose/teamCollab，其余源码口径断言。
import { rmSync, symlinkSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};
const src = (rel) => readFileSync(`${ROOT}/${rel}`, 'utf8');

try {
  const outDir = '/tmp/mc-urgent4/compiled';
  rmSync(outDir, { recursive: true, force: true });
  execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
    'src/lib/compose.ts', 'src/lib/types.ts', 'src/lib/teamCollab.ts',
    '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
    '--esModuleInterop', '--skipLibCheck', '--moduleResolution', 'node',
  ], { cwd: `${ROOT}/app`, stdio: 'pipe' });
  symlinkSync(`${ROOT}/app/node_modules`, `${outDir}/node_modules`, 'dir');
  const require2 = createRequire(`${ROOT}/app/package.json`);
  const compose = require2(`${outDir}/compose.js`);
  const team = require2(`${outDir}/teamCollab.js`);

  // ① 任意文件都收（无类型白名单）
  const kinds = {};
  for (const name of ['a.zip', 'a.7z', 'a.rar', 'a.tar', 'a.tar.gz',
    'a.docx', 'a.pptx', 'a.xlsx', 'a.pdf', 'a.mp3', 'a.wav',
    'a.exe', 'a.elf', 'a.bin', 'a.apk']) {
    kinds[name] = compose.attachmentKind(
      new File(['x'], name, { type: 'application/octet-stream' }));
  }
  check('任意文件附件 kind=file 不拦截',
    Object.values(kinds).every((k) => k === 'file'),
    JSON.stringify(kinds));
  check('文本/图片仍走原 kind',
    compose.attachmentKind(new File(['x'], 'a.txt')) === 'text'
    && compose.attachmentKind(
      new File(['x'], 'a.png', { type: 'image/png' })) === 'image');

  // readAttachment：zip 与无扩展名 elf（二进制嗅探）都读成 file
  globalThis.FileReader = class {
    readAsDataURL(file) {
      file.arrayBuffer().then((buf) => {
        this.result = 'data:application/octet-stream;base64,'
          + Buffer.from(buf).toString('base64');
        this.onload?.();
      });
    }
  };
  const zipAtt = await compose.readAttachment(
    new File([new Uint8Array([0x50, 0x4b, 3, 4, 0, 1])], '题目.zip'));
  check('zip 附件读入 file+base64',
    zipAtt.kind === 'file' && zipAtt.dataUrl.includes('base64'));
  const elfAtt = await compose.readAttachment(new File(
    [new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0, 2])], 'challenge'));
  check('无扩展名 elf 二进制嗅探落 file 不拒绝', elfAtt.kind === 'file');
  const bigImg = await compose.readAttachment(new File(
    [new Uint8Array(4_100_000)], '大图.png', { type: 'image/png' }));
  check('超 4MB 图片改落盘 file 不拒绝', bigImg.kind === 'file');

  const stored = compose.composeStoredText('解这个包', [
    { ...zipAtt, savedPath: 'attachments/123-题目.zip' },
  ], []);
  check('文件附件落库带工作区路径+解压指引',
    stored.includes('attachments/123-题目.zip')
    && stored.includes('extract_archive'));
  const split = compose.splitMessageBlocks(stored);
  check('文件附件块展示折叠', split.folds.length === 1);
  const unsaved = compose.composeStoredText('解这个包', [zipAtt], []);
  check('没落盘如实明说不假装能读', unsaved.includes('没能存进工作区'));

  const composer = src('app/src/components/Composer.tsx');
  check('文件选择无 accept 白名单', !composer.includes('accept='));
  check('拖放+粘贴文件入口在',
    composer.includes('onDrop') && composer.includes('clipboardData.files'));
  const routes = src('memchain-core/src/routes.rs');
  check('extract_archive 内置工具+20MB 落盘上限',
    routes.includes('"extract_archive"')
    && routes.includes('20_000_000'));
  check('env_check 领域清单+专用工具优先',
    routes.includes('Pwn/二进制') && routes.includes('Forensics/Misc')
    && routes.includes('优先用专用工具，不要手搓'));

  // ② 任意空白拖动
  const win = src('app/src/lib/window.ts');
  const app = src('app/src/App.tsx');
  check('空白拖动全局安装+阈值+交互排除',
    win.includes('installBlankWindowDrag')
    && win.includes('start_dragging')
    && win.includes('NO_DRAG_SELECTOR')
    && app.includes('installBlankWindowDrag(s.showNotice)'));

  // ③ 多智能体执行模式 + 主模型一致
  const exec = src('crates/memchain-agent/src/execute.rs');
  check('execute 模式三路并行+auto 默认执行',
    exec.includes('MultiMode::Execute')
    && exec.includes('并行执行')
    && exec.includes('"execute"'));
  check('多智能体 caller 带工具环',
    routes.includes('MultiToolCaller')
    && routes.includes('chat_complete_with_tools'));
  const store = src('app/src/store/useAppStore.ts');
  const panel = src('app/src/components/MultiPanel.tsx');
  check('主模型与对话一致不可单独切换+提醒',
    store.includes('主智能体模型与对话主模型一致')
    && store.includes('不可单独切换')
    && panel.includes('不可单独切换'));

  // ④ 接管握手归约（真跑）
  const ev = (seq, type, memberId, payload) => (
    { seq, type, memberId, payload, at: seq * 10 });
  const base = [
    ev(1, 'join', 'm1', {}), ev(2, 'join', 'm2', {}),
    ev(3, 'task', 'captain', { taskId: 't1', title: '活', assignee: 'm1' }),
  ];
  let st = team.reduceTeamEvents([...base,
    ev(4, 'takeover-request', 'captain',
      { requestId: 'r1', toMemberId: 'm1', taskIds: ['t1'], taskTitles: ['活'] }),
    ev(5, 'takeover-response', 'm2', { requestId: 'r1', accept: true }),
  ]);
  check('冒名回执不生效仍 pending',
    st.takeoverRequests.r1.status === 'pending');
  st = team.reduceTeamEvents([...base,
    ev(4, 'takeover-request', 'captain',
      { requestId: 'r1', toMemberId: 'm1', taskIds: ['t1'] }),
    ev(5, 'takeover-response', 'm1', { requestId: 'r1', accept: true }),
    ev(6, 'takeover-response', 'm1', { requestId: 'r1', accept: false }),
  ]);
  check('本人同意定局不翻案', st.takeoverRequests.r1.status === 'accepted');
  st = team.reduceTeamEvents([...base,
    ev(4, 'takeover-request', 'm2',
      { requestId: 'r0', toMemberId: 'm1', taskIds: ['t1'] }),
    ev(5, 'takeover-request', 'captain',
      { requestId: 'r2', toMemberId: 'm1', taskIds: ['t1'] }),
    ev(6, 'takeover-response', 'm1', { requestId: 'r2', accept: false }),
  ]);
  check('队员伪造请求无效+拒绝定局',
    !st.takeoverRequests.r0
    && st.takeoverRequests.r2.status === 'refused');
  const teamPanel = src('app/src/components/TeamPanel.tsx');
  check('对方弹窗同意/拒绝+队长同意后执行',
    teamPanel.includes('队长请求接管你的任务')
    && teamPanel.includes('同意接管')
    && teamPanel.includes("pushEvent('takeover-request'")
    && teamPanel.includes("pushEvent('takeover-response'"));
  const collab = src('crates/memchain-team/src/collab.rs');
  check('Rust 权限矩阵含握手事件',
    collab.includes('"takeover-response"')
    && collab.includes('"takeover-request"'));
} catch (e) {
  check('契约测试执行', false, e.stack || String(e));
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
