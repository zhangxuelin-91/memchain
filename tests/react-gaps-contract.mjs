// React 前端补缺口契约测试（纯逻辑保留段）：compose 拼装/@引用/
// 折叠 + Markdown 安全渲染。原 sidecar HTTP 段（双 sidecar：附件
// 落盘/回退截断/图谱建节点/右栏文件与任务/插件市场启停/团队
// 镜像代理，共 28 项）已等价迁移到 memchain-core/tests/
// contracts.rs（真起双 sidecar、真 HTTP），此处删除避免双份维护。
// 本段被测对象是 app/src/lib/compose.ts 与 markdown.tsx 本身，
// 用 app 的 tsc 编译后真跑、不复制实现；Rust 复刻只能测副本、
// 嵌 JS harness 是换皮注水，故保留 JS（理由详见 contracts.rs 头）。
import { rmSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const ROOT = process.env.HOME + '/workspace/agent-memory-app/memchain';
let pass = 0, fail = 0, skip = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  :: ' + detail : ''}`);
  ok ? pass++ : fail++;
};

try {
  // --- 纯逻辑：compose 拼装/@匹配/折叠 + Markdown 安全渲染 ---
  const outDir = '/tmp/mc-react-gaps/compiled';
  rmSync(outDir, { recursive: true, force: true });
  execFileSync(`${ROOT}/app/node_modules/.bin/tsc`, [
    'src/lib/compose.ts', 'src/lib/types.ts', 'src/lib/markdown.tsx',
    '--outDir', outDir, '--module', 'commonjs', '--target', 'es2022',
    '--jsx', 'react-jsx', '--esModuleInterop', '--skipLibCheck',
    '--moduleResolution', 'node',
  ], { cwd: `${ROOT}/app`, stdio: 'pipe' });
  symlinkSync(`${ROOT}/app/node_modules`, `${outDir}/node_modules`, 'dir');
  const require2 = createRequire(`${ROOT}/app/package.json`);
  const compose = require2(`${outDir}/compose.js`);
  const stored = compose.composeStoredText('看附件 @会话：缺口 契约 会话', [
    { id: 'a1', name: 'a.txt', size: 10, kind: 'text', content: '正文```x' },
    { id: 'a2', name: 'p.png', size: 2048, kind: 'image', dataUrl: 'data:image/png;base64,AA' },
  ], [{ title: '会话《缺口 契约 会话》最近 2 条', content: '我：第一问' }]);
  check('落库拼装含附件/图片标记/引用块',
    stored.includes('【附件：a.txt') && stored.includes('````')
    && stored.includes('【图片附件：p.png') && stored.includes('【引用：会话《'));
  const split = compose.splitMessageBlocks(stored);
  check('展示折叠拆分 head+folds', split.head.startsWith('看附件')
    && split.folds.length === 2, `folds=${split.folds.length}`);
  const found = compose.findMentions('引用 @会话：缺口 契约 会话 和 @记忆：预算', [
    { kind: 'session', label: '缺口', ref: 's0' },
    { kind: 'session', label: '缺口 契约 会话', ref: 's1' },
    { kind: 'node', label: '预算', ref: 'n1' },
  ]);
  check('@匹配最长标签优先且全命中',
    found.length === 2 && found.some((f) => f.ref === 's1')
    && found.some((f) => f.ref === 'n1'), JSON.stringify(found.map((f) => f.ref)));

  const React = require2('react');
  const { renderToStaticMarkup } = require2('react-dom/server');
  const { Markdown } = require2(`${outDir}/markdown.js`);
  const html = renderToStaticMarkup(React.createElement(Markdown, {
    text: [
      '# 标题', '', '**粗** 与 `code` 与 [链](https://example.com)',
      '[坏链](javascript:alert(1)) <script>alert(2)</script>',
      '', '- 甲', '- 乙', '  - 乙子', '', '1. 一', '2. 二', '',
      '| 列A | 列B |', '|---|---|', '| 1 | 2 |', '',
      '```js', 'const x = "<b>";', '```', '', '> 引用行',
    ].join('\n'),
  }));
  check('Markdown 标题/粗体/代码/链接渲染',
    html.includes('<h3') && html.includes('<strong>粗</strong>')
    && html.includes('<code>code</code>')
    && html.includes('href="https://example.com"'));
  check('Markdown 列表/表格/代码块/引用渲染',
    html.includes('<ul>') && html.includes('<ol')
    && html.includes('<table') && html.includes('md-code')
    && html.includes('<blockquote'));
  check('Markdown XSS 不放行（script 转义、javascript: 链接降级）',
    !html.includes('<script>') && html.includes('&lt;script&gt;')
    && !html.includes('href="javascript:'));
  const streamHtml = renderToStaticMarkup(React.createElement(Markdown, {
    text: '```py\nprint(1)',
  }));
  check('流式未闭合代码块仍渲染为代码', streamHtml.includes('md-code')
    && streamHtml.includes('print(1)'));
} catch (e) {
  check('契约测试异常', false, e.stack || String(e));
}
console.log(`\nreact-gaps-contract: ${pass} pass, ${fail} fail, ${skip} skip`);
process.exit(fail ? 1 : 0);
