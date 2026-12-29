// 本对话交付产物（0.7.7 收敛）：默认只显最终产物。来源：
// 宿主交付标记（显式最终，豁免中间判定）、助手消息里提到的
// 最终文件路径、工作区扫描到的最终文件。中间报告/求解脚本/
// 日志/草稿只进工作区、不出产物卡；同名多版本只留最新一份。
import type { Session } from './types';

export interface Deliverable {
  /** 打开/读取用的路径（相对工作区或绝对） */
  path: string;
  name: string;
  /** 说明行：来自哪个对话 / 本对话期间产生 */
  desc: string;
  size?: number;
  mtime?: number;
}

// 扩展名真源（0.4.13 统一）：提取（EXT）、工作区扫描过滤与
// Deliverables 预览路由共用下面这组分类表——能提取出卡的必须
// 有路由（预览或元信息卡），有路由的必须能被提取，不再各写一份
// 漂移（旧版 epub 被提取却走压缩包目录、doc/ppt 提取了却死路）。
// tar.gz 是双扩展名，须排在 gz 前面先匹配。
export const TEXT_EXTS = ['txt', 'log', 'json', 'jsonl', 'geojson', 'xml', 'yaml', 'yml',
  'toml', 'ini', 'cfg', 'conf', 'env', 'css', 'scss', 'less', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rs',
  'go', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'kt', 'swift', 'dart', 'lua', 'ps1', 'bat', 'cmd',
  'sh', 'bash', 'zsh', 'sql', 'vue', 'php', 'rb', 'pl', 'r', 'tex', 'diff', 'patch', 'ipynb',
  'mdown', 'mkd', 'srt', 'vtt', 'ass'];
export const IMG_EXTS = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp',
  'svg', 'ico', 'avif', 'jfif'];
// omni-doc-viewer 客户端渲染：pdf/docx/xlsx/xls/xlsm/ods/pptx/
// csv/tsv/md/rtf/tif/tiff/epub（epub 走文档阅读，不再当压缩包
// 列目录；tif 浏览器 <img> 解不了，走 doc 的 TIFF 引擎）。
export const DOC_EXTS = ['pdf', 'docx', 'xlsx', 'xls', 'xlsm', 'xlsb', 'xltx', 'xltm', 'ods', 'fods',
  'pptx', 'csv', 'tsv', 'md', 'markdown', 'rtf', 'tif', 'tiff', 'epub'];
export const VIDEO_EXTS = ['mp4', 'webm', 'mov', 'm4v', 'mkv', 'ogv', '3gp', 'mpg', 'mpeg'];
export const AUDIO_EXTS = ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus'];
export const FRAME_EXTS = ['html', 'htm'];
// ZIP 家族中央目录预览（APK 本质 zip）
export const ARCHIVE_EXTS = ['apk', 'zip', 'jar', 'war', 'ear', 'ipa',
  'aab', 'xapk', 'cbz'];
// 软件内看不了原文但必须出元信息卡（类型/大小/路径/下载/复制），
// 不许点开只弹一句通知的死路：安装包、非 zip 压缩包、旧版
// Office 二进制（doc/ppt omni 明确不支持）。
export const META_EXTS = ['exe', 'msi', 'rar', '7z', 'gz', 'tgz', 'tar', 'bz2', 'xz', 'zst',
  'tar.gz', 'tar.bz2', 'tar.xz', 'doc', 'ppt', 'dmg', 'iso', 'img', 'psd', 'ai', 'sketch',
  'stl', 'obj', 'glb', 'gltf', 'fbx', 'blend', 'mobi', 'azw3', 'ttf', 'otf', 'woff', 'woff2',
  'sqlite', 'db', 'parquet', 'arrow', 'npy', 'npz', 'pkl', 'onnx', 'pt', 'pth', 'bin', 'dat',
  'deb', 'rpm', 'appimage',
  // 浏览器/omni 实际解不了的类型降元信息卡（0.4.17 审计）：
  // 旧版路由进 img/video/audio/doc 后只剩破图/黑屏/引擎报错的
  // 死预览。仍在 ALL_EXTS 里，提取照常出卡、下载/复制可用。
  'odt', 'odp', 'heic', 'heif', 'ppm', 'pgm',
  'avi', 'wmv', 'flv', 'wma', 'mid', 'midi'];
export const ALL_EXTS = [...META_EXTS, ...ARCHIVE_EXTS, ...DOC_EXTS,
  ...IMG_EXTS, ...VIDEO_EXTS, ...AUDIO_EXTS, ...FRAME_EXTS, ...TEXT_EXTS];
const EXT = ALL_EXTS.map((e) => e.replace(/\./g, '\\.')).join('|');

// 无扩展名白名单：README/LICENSE/Makefile 等约定俗成的交付文件
// 按文本预览。大小写敏感认（README/LICENSE 全大写、Makefile/
// Dockerfile 首字母大写），正文里小写 license/readme 是普通
// 单词不误报；LICENSE-MIT 一类后缀变体也认。
export const NO_EXT_NAMES = ['README', 'LICENSE', 'LICENCE',
  'CHANGELOG', 'COPYING', 'NOTICE', 'AUTHORS', 'CONTRIBUTORS',
  'Makefile', 'Dockerfile', 'Gemfile', 'Rakefile', 'Procfile',
  'TODO', 'INSTALL', 'NEWS', '.gitignore', '.dockerignore', '.env'];
export function isNoExtDeliverable(name: string): boolean {
  const base = fileNameOf(name);
  return NO_EXT_NAMES.includes(base)
    || /^LICEN[CS]E-[\w.-]+$/.test(base)
    // .env.local/.env.production 是完整文件名（0.4.19）：
    // 旧版被截成 out/.env 出错卡，全名认、按文本预览。
    || /^\.env(?:\.[\w-]+)+$/.test(base);
}

// 路径段字符（0.4.17）：Unicode 字母/组合记号/数字类，韩文、
// 重音字母（café）、日文假名不再截断；补 @（icon@2x.png）、
// &（R&D报告.pdf）、—（报告—终版.pdf）、·（报告·终版.pdf），
// 及 ()+#[] 与全角括号。含 SEG 的正则必须带 u 标志。
const SEG = String.raw`[\p{L}\p{M}\p{N}_.+\-#()\[\]（）【】@&—·]`;
// 扩展名收尾断言（0.4.19）：旧版只靠 \b，a.pdf.bak 截成
// a.pdf、out/.env.local 截成 out/.env 出错文件卡。扩展名后
// 紧跟词字符/连字符、或 .词（下一段后缀）都不算收尾；
// 句末句号 a.pdf.（点后无词）仍认。report.pdf.exe 靠 SEG*
// 贪婪吃到 report.pdf 再匹配 .exe，不回退成 report.pdf。
const EXT_END = String.raw`(?![\w-])(?!\.[\w-])`;
const PATH_RE = new RegExp(
  String.raw`(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\.{1,2}[\\/]|${SEG}+[\\/])`
  + String.raw`(?:${SEG}+[\\/])*${SEG}*\.(?:${EXT})${EXT_END}`
  + String.raw`|${SEG}*\.(?:${EXT})${EXT_END}`,
  'giu',
);
// 带空格路径（裸写无引号）：目录锚定的尽量整段认
// （out/我的 报告 终版.pdf）；裸文件名带空格只认含汉字或
// 数字字母混排的（报告 8A.pdf），英文散文「the report.pdf」
// 不把 the 吞进文件名，退回裸扫 report.pdf。
// SPACE_CHUNK 限长 128（0.4.19）：旧版无上限，长 token
// （base64/压缩代码）上每起点整段回溯二次复杂度冻数秒。
const SPACE_CHUNK = String.raw`[^\s\\/，。；：、"'` + '`' + String.raw`<>|]{1,128}`;
const SPACE_PATH_RE = new RegExp(
  String.raw`(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\.{1,2}[\\/]|${SEG}+[\\/])`
  + String.raw`(?:${SPACE_CHUNK}[\\/])*${SPACE_CHUNK}`
  + String.raw`(?: +${SPACE_CHUNK}){1,3}\.(?:${EXT})${EXT_END}`
  + String.raw`|${SPACE_CHUNK}(?: +${SPACE_CHUNK}){1,3}\.(?:${EXT})${EXT_END}`,
  'giu',
);
const NO_EXT_RE = new RegExp(
  String.raw`(?<![\p{L}\p{M}\p{N}_-])`
  + String.raw`(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\.{1,2}[\\/]|${SEG}+[\\/])?`
  // .env.local 全名优先于 .env（0.4.19），不截断
  + String.raw`(?:\.env(?:\.[\w-]+)+`
  + String.raw`|${NO_EXT_NAMES.map((n) => n.replace(/\./g, '\\.')).join('|')}`
  + String.raw`|LICEN[CS]E-[\w.-]+)(?![\w-])(?!\.[\w])`,
  'gu',
);

export function fileNameOf(path: string): string {
  const clean = path.replace(/[）)】」』，。；：、\s]+$/, '');
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

/** file:// 归一：file:///C:/a.pdf → C:/a.pdf（旧版剥掉 file://
 * 留下 /C:/a.pdf，Windows 下读不到）；file://host/share/a.pdf
 * → //host/share/a.pdf（UNC）；file://localhost/C:/a → C:/a。 */
function normalizeFileUrl(p: string): string {
  if (!/^file:/i.test(p)) return p;
  let rest = p.slice(5);
  if (/^\/\/localhost\//i.test(rest)) rest = rest.slice(12);
  else if (rest.startsWith('///')) rest = rest.slice(2);
  if (/^\/[A-Za-z]:/.test(rest)) rest = rest.slice(1);
  return rest;
}

/** 路径 canonical 去重键：斜杠/大小写/./../重复分隔符/盘符
 * 形式统一，`./out/a.pdf`、`out//a.pdf`、`out/x/../a.pdf`、
 * `C:\\ws\\a.pdf` 与 `c:/ws/a.pdf` 算同一文件。仅作去重键，
 * 不改展示/读取用的原路径。相对路径的 leading .. 保留。 */
export function canonicalPathKey(path: string): string {
  let p = normalizeFileUrl(path.trim().replace(/\\/g, '/')
    .replace(/^sandbox:\/\//i, ''));
  if (/%[0-9A-Fa-f]{2}/.test(p)) {
    try { p = decodeURIComponent(p); } catch { /* 保留原文 */ }
  }
  let prefix = '';
  if (/^[A-Za-z]:/.test(p)) { prefix = `${p[0].toLowerCase()}:`; p = p.slice(2); }
  else if (p.startsWith('//')) { prefix = '//'; p = p.replace(/^\/+/, ''); }
  else if (p.startsWith('/')) { prefix = '/'; p = p.replace(/^\/+/, ''); }
  else if (p.startsWith('~/')) { prefix = '~/'; p = p.slice(2); }
  const segs: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (segs.length && segs[segs.length - 1] !== '..') segs.pop();
      else if (!prefix) segs.push('..');
      continue;
    }
    segs.push(seg);
  }
  return (prefix + segs.join('/')).toLowerCase();
}


/** 中间文件判定（0.7.7，与 deliverFile.ts 同口径，两处自包含
 * 不互相 import 以免契约直引 .ts 时解析链变长）：求解/爆破/
 * 探测脚本、日志、草稿、阶段/分析报告、轨迹与推理记录、
 * 临时/备份文件。flag/WP/终版/定稿命名视为最终产物不误杀；
 * 宿主交付标记点名的文件在 deliverablesOf 里另行豁免（用户
 * 明说要脚本时单交付照常出卡）。 */
const FINAL_NAME_RE = /(^|[-_\s])(wp|writeup|flag)([-_\s.]|$)|终版|定稿|最终|交付版/i;
const INTERMEDIATE_NAME_RE = new RegExp(
  '中间|过程文件|阶段报告|分析报告|侦察报告|探索报告|草稿|调试|日志|轨迹'
  + '|推理记录|临时文件|model[-_ ]?reasoning|reasoning[-_ ]?log'
  + '|(^|[-_\s.])(solve|solver|exploit|exp|poc|brute|crack|probe|scan'
  + '|dump|extract|debug|trace|draft|scratch|wip|checkpoint|tmp|temp'
  + '|output|stdout|stderr)([-_\s.]|$)|(^|[-_])test[-_]|[-_]test\.'
  + '|\.(log|tmp|temp|bak|orig|swp|pyc)$', 'i');
export function isIntermediateDeliverable(
  pathOrName: string, desc = '',
): boolean {
  const path = pathOrName.replace(/\\/g, '/');
  const name = fileNameOf(path);
  if (/(^|\/)\.memchain-intermediate(\/|$)/.test(path)) return true;
  if (FINAL_NAME_RE.test(name) && !/\.(log|tmp|bak)$/i.test(name)) {
    return false;
  }
  if (INTERMEDIATE_NAME_RE.test(name)) return true;
  return /中间文件|过程文件|求解脚本|调试日志/.test(desc);
}

/** 同一产物的多版本收敛：报告-v1/报告-终版/WP-x(1) 只留
 * mtime 最新一份（无 mtime 时留后出现的一份）；不同产物
 * 不合并。输入顺序保留。 */
function versionStem(name: string): string {
  let stem = name.replace(/\.[^.]+$/, '').toLowerCase()
    .replace(/^(旧版|新版|old|new)[-_\s]+/i, '').replace(/\s+/g, '');
  for (;;) {
    const next = stem.replace(
      /[-_\s（(]*(?:v\d+(?:\.\d+)?|final|终版|定稿|最终版|最新版|副本|copy|\d{8}|\d{4}[-_]\d{2}[-_]\d{2})[）)]?$|[-_\s]*[（(]\d+[）)]$/i,
      '');
    if (next === stem || next.length < 2) return stem;
    stem = next;
  }
}
export function convergeDeliverables(
  list: Deliverable[],
): Deliverable[] {
  const best = new Map<string, number>();
  list.forEach((d, i) => {
    const ext = (d.name.match(/\.([^.]+)$/)?.[1] ?? '').toLowerCase();
    const key = `${versionStem(d.name)}.${ext}`;
    const prev = best.get(key);
    const finalNamed = (n: string) => /终版|定稿|最终|final/i.test(n);
    if (prev == null || (d.mtime ?? 0) > (list[prev].mtime ?? 0)
      || ((d.mtime ?? 0) === (list[prev].mtime ?? 0)
        && (finalNamed(d.name) || !finalNamed(list[prev].name)))) {
      best.set(key, i);
    }
  });
  const keep = new Set(best.values());
  return list.filter((_d, i) => keep.has(i));
}

/** 工作区扫描的扩展名过滤：只收能交付/预览的类型，
 * .tmp/.lock 等过程文件不冒充交付卡；无扩展名只收白名单。 */
export function hasDeliverableExt(name: string): boolean {
  return new RegExp(String.raw`\.(?:${EXT})$`, 'i').test(name)
    || isNoExtDeliverable(name);
}

/** 当前对话 + 全部子孙对话 id（BFS，环安全） */
export function subtreeIds(sessions: Session[], rootId: string | null): string[] {
  if (!rootId) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const queue = [rootId];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    for (const x of sessions) if (x.parent === id) queue.push(x.id);
  }
  return out;
}

const BRACKET_PAIRS: [string, string][] = [
  ['(', ')'], ['[', ']'], ['（', '）'], ['【', '】'],
];
function cleanPath(raw: string): string {
  let p = raw.trim().replace(/^[`"'「『]+/, '');
  // 前导括号只在无配对右括号时剥（正文「(见 a.pdf)」的左括号
  // 不是文件名的一部分）；「【报告】.pdf」配对完整则保留原名。
  for (const [open, close] of BRACKET_PAIRS) {
    if (p.startsWith(open) && !p.includes(close)) p = p.slice(open.length);
  }
  p = p.replace(/[`"'」』，。；：、]+$/, '');
  // 尾随右括号只剥不配对的（正文收尾括号），
  // 「报告(1).pdf」的配对括号在扩展名前不受影响。
  for (;;) {
    const pair = BRACKET_PAIRS.find(([, close]) => p.endsWith(close));
    if (!pair) break;
    const opens = p.split(pair[0]).length - 1;
    const closes = p.split(pair[1]).length - 1;
    if (closes <= opens) break;
    p = p.slice(0, -pair[1].length)
      .replace(/[`"'」』，。；：、]+$/, '');
  }
  p = normalizeFileUrl(p.replace(/^sandbox:\/\//, ''));
  // URL 编码路径（%E6%8A%A5%E5%91%8A%208A.pdf）先解码再去重，
  // 与未编码的同一文件只出一张卡；坏编码原样保留不抛错。
  if (/%[0-9A-Fa-f]{2}/.test(p)) {
    try { p = decodeURIComponent(p); } catch { /* 保留原文 */ }
  }
  return p;
}

/** 从一段助手文本里提取文件路径（去重、过滤网址与版本号误报） */
export function extractPaths(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const seenNames = new Set<string>();
  const push = (raw: string) => {
    let p = cleanPath(raw).replace(/^[和与及、]\s+/, '');
    // 无空格路径剥连词前缀（和报告.pdf 多半是「和」+报告.pdf）；
    // 带空格的多半是真文件名（和风 报告.pdf），不剥首字。
    if (!p.includes(' ')) {
      p = p.replace(/^[和与及、]+(?=[\w\u4e00-\u9fff])/, '');
    }
    // 全路径去重；裸文件名与已见同名文件视为同一交付（不重复出卡），
    // 同名不同目录的全路径都保留
    if (!p || seen.has(canonicalPathKey(p))) return;
    if (!/[\\/]/.test(p)) {
      const n = fileNameOf(p).toLowerCase();
      // 裸名与已见同名、或是已见空格文件名的尾巴（报告 8A.pdf
      // 裸扫截出的 8A.pdf）都视为同一交付
      if (seenNames.has(n)
        || [...seenNames].some((x) => x.endsWith(` ${n}`))) return;
    }
    if (/^https?:\/\//i.test(p) || p.includes('://')) return;
    if (!hasDeliverableExt(fileNameOf(p))) return;
    // 纯文件名要有像文件名的样子，挡掉 1.2.3.json 之类版本号误报
    const name = fileNameOf(p);
    if (/^[\d.]+$/.test(name.replace(/\.[^.]+$/, ''))) return;
    // 裸扩展名（.pdf）不是文件名，白名单点文件除外
    if (name.startsWith('.') && !isNoExtDeliverable(name)) return;
    seen.add(canonicalPathKey(p));
    seenNames.add(name.toLowerCase());
    out.push(p);
  };
  // 先提取带明确边界的路径并把原文片段遮掉，再扫裸路径：
  // 否则「[报告](报告%208A.pdf)」解码出真卡后，裸扫还会从
  // %20 后面截出「8A.pdf」假卡；尖括号/引号空格路径同理。
  // 超长 SEG 连段先遮（0.4.19 切窗）：base64/hex/压缩代码
  // 一类无分隔长 token 不是路径段（真实段 ≤255 字节），
  // 不遮则 PATH_RE 在其上逐起点回溯二次复杂度冻数秒。
  // 中文正文有标点断段、空格路径有空格断段，都不受影响。
  let rest = text.replace(
    /[\p{L}\p{M}\p{N}_.+\-#()\[\]（）【】@&—·]{1025,}/gu,
    (w) => ' '.repeat(w.length));
  const mask = (
    re: RegExp, take: (m: RegExpMatchArray) => string,
    valid?: (candidate: string) => boolean,
  ) => {
    rest = rest.replace(re, (whole, ...args) => {
      const m = [whole, ...args.slice(0, -2)] as unknown as RegExpMatchArray;
      const candidate = take(m);
      // 校验不过的候选不遮罩，留给后面的裸扫截真文件名
      if (valid && !valid(candidate)) return whole;
      push(candidate);
      return ' '.repeat(whole.length);
    });
  };
  // Markdown 链接：<空格路径> / "空格路径" / '空格路径' /
  // 裸目标（可带 "标题"）；目标先解码再去重（cleanPath 内）。
  // 各 mask 量词限长（0.4.19）：无上限时超长行上回溯二次
  // 复杂度；真实链接/路径远在限内。扩展名收尾同 EXT_END，
  // a.pdf.bak 不截成 a.pdf。
  mask(
    /\[[^\]]{0,256}\]\(\s*(?:<([^>]{0,1024})>|"([^"]{0,1024})"|'([^']{0,1024})'|([^\s)]{1,1024})(?:\s+"[^"]{0,256}")?)\s*\)/g,
    (m) => m[1] ?? m[2] ?? m[3] ?? m[4] ?? '',
  );
  // sandbox:// / file:// 显式本地链接：空格路径也整段认到扩展名
  // 为止（file:///C:/My Docs/报告(1).pdf），句读标点截断防吞正文
  mask(
    new RegExp(
      String.raw`(?:sandbox|file):\/\/[^\n，。；：、]{0,1024}?\.(?:${EXT})${EXT_END}`,
      'gi'),
    (m) => m[0],
  );
  mask(/(?:sandbox|file):\/\/[^\s]{1,2048}/gi, (m) => m[0]);
  // 引号/反引号包住的空格路径（裸扫会截成尾巴假卡）
  mask(new RegExp(
    String.raw`[\`"']([^\`"'\n]{0,512}\s[^\`"'\n]{0,512}\.(?:${EXT})${EXT_END})[\`"']`,
    'gi'),
    (m) => m[1]);
  // URL 编码的裸路径 token：整体解码提取，不让裸扫截片段
  mask(/[^\s`"'<>()[\],，。；：、]{0,512}%[0-9A-Fa-f]{2}[^\s`"'<>()[\],，。；：、]{0,512}/g, (m) => m[0]);
  // 网址整体遮掉：example.com/a.pdf 不是本机交付文件
  rest = rest.replace(/https?:\/\/[^\s)\]]+/gi,
    (w) => ' '.repeat(w.length));
  // 盘符/UNC/~/ 锚定的空格路径整段认到扩展名
  // （C:\My Docs\报告.pdf），句读标点截断防吞正文
  mask(new RegExp(
    String.raw`(?:[A-Za-z]:[\\/]|\\\\|~[\\/])[^\n，。；：、]{0,1024}?\.(?:${EXT})${EXT_END}`,
    'gi'), (m) => m[0]);
  // 裸写空格路径：目录锚定整认；裸名须含汉字或数字字母混排块，
  // 英文散文不吞词。候选可能连吞一串空格分隔的文件
  // （交付 a.ods b.rtf），按「块以扩展名收尾」切段逐个提取，
  // 每段再剥散文首块（交付/做好了/和 等正文词不是文件名）。
  const PROSE_HEAD = new Set(['交付', '做好', '完成', '生成', '更新',
    '导出', '保存', '创建', '修改', '打开', '查看', '检查', '发送',
    '上传', '下载', '这是', '那是', '文件', '路径', '位于', '放在',
    '输出', '产出', '本地', '这里', '那里', '附件', '另见', '详见',
    '重复', '再次', '另外', '还有', '子交付', '主交付', '本次', '这次',
    '上述', '以下', '如下', '其中', '分别', '包含', '包括',
    '参见', '版本', '已生成', '已完成', '见']);
  const extTail = new RegExp(String.raw`\.(?:${EXT})$`, 'i');
  rest = rest.replace(SPACE_PATH_RE, (whole) => {
    const segments: string[][] = [];
    let cur: string[] = [];
    for (const chunk of whole.split(/ +/)) {
      cur.push(chunk);
      if (extTail.test(chunk)) { segments.push(cur); cur = []; }
    }
    if (cur.length) segments.push(cur);
    for (const seg of segments) {
      if (seg.some((c) => /[\\/]/.test(c))) {
        push(seg.join(' '));
        continue;
      }
      const chunks = [...seg];
      while (chunks.length > 1
        && (PROSE_HEAD.has(chunks[0])
          || /^[了的是在与和及或、]$/.test(chunks[0])
          || (chunks.length > 2
            && /[了的是在把被给到为与和及或也都就还又已将请见]$/
              .test(chunks[0])))) {
        chunks.shift();
      }
      if (chunks.length === 1) { push(chunks[0]); continue; }
      // 「配置 .env」：点文件白名单是完整文件名，前面的空格
      // 分隔块是正文不是文件名的一部分，不吞。
      if (isNoExtDeliverable(chunks[chunks.length - 1])) {
        push(chunks[chunks.length - 1]);
        continue;
      }
      const plausible = chunks.some((c) => /[\u4e00-\u9fff]/.test(c)
        || (/\d/.test(c) && /[A-Za-z]/.test(c)));
      push(plausible ? chunks.join(' ') : chunks[chunks.length - 1]);
    }
    return ' '.repeat(whole.length);
  });
  // 无扩展名白名单（README/Makefile 等，可带目录）
  mask(NO_EXT_RE, (m) => m[0]);
  for (const m of rest.matchAll(PATH_RE)) push(m[0]);
  return out;
}

/** 逐消息提取缓存（0.4.19 P0）：旧版每渲染对全历史每条
 * 消息重跑 extractPaths，三处 hook（底部条/右栏/插件页
 * 保活）各一份，长对话流式每 chunk 冻。WeakMap 按消息
 * 对象缓存：历史消息对象引用稳定全命中；流式尾条每 chunk
 * 是新对象（store map 替换）自然失效只重扫尾条；同对象
 * text 被改也靠 text 比对失效。返回数组只读，勿改。 */
const extractCache = new WeakMap<object, { text: string; paths: string[] }>();
export function extractPathsOfMessage(m: { text: string }): string[] {
  const hit = extractCache.get(m);
  if (hit && hit.text === m.text) return hit.paths;
  const paths = extractPaths(m.text);
  extractCache.set(m, { text: m.text, paths });
  return paths;
}

/** 当前对话 + 全部子孙对话的交付文件（助手消息来源）。
 * 去重按 canonical 全路径；裸文件名只在已有同名全路径卡时
 * 才视为同一交付（两遍扫，顺序无关），同名不同目录都保留。 */
export function deliverablesOf(
  sessions: Session[], rootId: string | null,
): Deliverable[] {
  if (!rootId) return [];
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const collected: Deliverable[] = [];
  const have = new Set<string>();
  for (const id of subtreeIds(sessions, rootId)) {
    const s = byId.get(id);
    if (!s) continue;
    for (const m of s.messages) {
      if (m.role !== 'assistant') continue;
      // 宿主交付标记 = 显式最终产物：哪怕叫 solve.py（用户
      // 明说要脚本）也出卡；标记外的提及走中间判定过滤。
      const marked = new Set<string>();
      for (const mm of m.text.matchAll(
        /\[\[交付文件\|([^|\]]*)\|([^|\]]*)\|([^\]]*)\]\]/g)) {
        try {
          const path = decodeURIComponent(mm[3]);
          const key = canonicalPathKey(path);
          marked.add(key);
          if (have.has(key)) continue;
          have.add(key);
          collected.push({
            path, name: decodeURIComponent(mm[1]) || fileNameOf(path),
            desc: decodeURIComponent(mm[2]) || '最终交付文件',
            mtime: m.created,
          });
        } catch { /* 坏标记不渲染 */ }
      }
      for (const p of extractPathsOfMessage(m)) {
        const key = canonicalPathKey(p);
        if (have.has(key)) continue;
        // 中间报告/脚本/日志在正文里被提到也不出卡（不刷屏）
        if (!marked.has(key) && isIntermediateDeliverable(p)) continue;
        have.add(key);
        collected.push({
          path: p,
          name: fileNameOf(p),
          desc: s.id === rootId
            ? '本对话交付的文件'
            : `子对话「${s.title}」交付的文件`,
          mtime: m.created,
        });
      }
    }
  }
  const fullNames = new Set(collected
    .filter((d) => /[\\/]/.test(d.path))
    .map((d) => d.name.toLowerCase()));
  // 裸卡名是已见全路径文件名的空格尾巴（「重复 校园通.apk」
  // 启发式吞了正文词）也视为同一交付，不重复出卡
  return convergeDeliverables(collected.filter((d) => /[\\/]/.test(d.path)
    || (!fullNames.has(d.name.toLowerCase())
      && ![...fullNames].some((n) => d.name.toLowerCase().endsWith(` ${n}`)))));
}

/** 并入工作区扫描结果（本对话期间产生），新的在前。
 * 去重只认 canonical 全路径相同，或相对路径（带目录）是扫描
 * 全路径的后缀——裸文件名同名不再一刀切误杀：扫描同名只有
 * 一个时并入消息卡（补全真实路径/大小，保留交付说明）；
 * 多个同名在不同目录时全部保留、撤下无目录信息的裸名卡，
 * 用户看到的是真实存在的几份而不是被遮住一份。
 * 相对路径同理保全（0.4.13）：out/a.pdf 若同时后缀命中
 * /ws/out/a.pdf 与 /other/out/a.pdf 两份扫描结果，分不清
 * 交付的是哪份，撤下含糊的相对卡、两份真实路径都保留，
 * 不再先到先得把第二份吞掉。 */
export function mergeDeliverables(
  base: Deliverable[], extraIn: Deliverable[],
): Deliverable[] {
  // 工作区扫描只并入最终产物：求解脚本/日志/中间报告留在
  // 工作区，不冒充交付卡。base 含标记豁免项，不在此过滤。
  const extra = extraIn.filter(
    (d) => !isIntermediateDeliverable(d.path, d.desc));
  const isBare = (d: Deliverable) => !/[\\/]/.test(d.path);
  const isAbsolute = (d: Deliverable) =>
    /^([A-Za-z]:[\\/]|\\\\|\/|~[\\/])/.test(d.path);
  const suffixMatch = (rel: Deliverable, full: Deliverable) => {
    const kr = canonicalPathKey(rel.path);
    const kf = canonicalPathKey(full.path);
    return kr !== kf && kf.endsWith(`/${kr}`) ? kr.length : 0;
  };
  const absorb = (hit: Deliverable, d: Deliverable) => {
    // 同一文件：补扫描到的真实路径/大小/时间，说明保留消息侧
    if (!isAbsolute(hit) && isAbsolute(d)) hit.path = d.path;
    hit.size = hit.size ?? d.size;
    hit.mtime = Math.max(hit.mtime ?? 0, d.mtime ?? 0) || undefined;
  };
  let kept = base.map((d) => ({ ...d }));
  const pending: Deliverable[] = [];
  // 第一遍：canonical 全等先并（绝对路径同文件无歧义）
  for (const d of extra) {
    const hit = kept.find(
      (b) => canonicalPathKey(b.path) === canonicalPathKey(d.path));
    if (hit) absorb(hit, d);
    else pending.push(d);
  }
  // 含糊卡撤下保全：裸名多同名、相对路径多后缀候选
  const ambiguous = new Set<Deliverable>();
  for (const b of kept) {
    if (isBare(b)) {
      const cands = pending.filter(
        (d) => d.name.toLowerCase() === b.name.toLowerCase());
      if (cands.length > 1) ambiguous.add(b);
    } else if (!isAbsolute(b)) {
      const cands = new Set(pending
        .filter((d) => suffixMatch(b, d) > 0)
        .map((d) => canonicalPathKey(d.path)));
      if (cands.size > 1) ambiguous.add(b);
    }
  }
  kept = kept.filter((d) => !ambiguous.has(d));
  for (const d of pending) {
    // 后缀命中取最长（最具体）的相对卡：x/out/a.pdf 与
    // out/a.pdf 同时命中 /ws/x/out/a.pdf 时并入前者，
    // 后者是另一份相对引用，不被顺带吞掉。
    let hit: Deliverable | undefined;
    let best = 0;
    for (const b of kept) {
      if (isBare(b)) continue;
      const len = suffixMatch(b, d);
      if (len > best) { best = len; hit = b; }
    }
    if (hit) { absorb(hit, d); continue; }
    if (!isBare(d)) {
      const bare = kept.find((b) => isBare(b)
        && b.name.toLowerCase() === d.name.toLowerCase());
      if (bare) {
        // 唯一同名：裸名卡升级为真实路径卡，不重复出两张
        absorb(bare, d);
        continue;
      }
    } else if (kept.some(
      (b) => b.name.toLowerCase() === d.name.toLowerCase())) {
      continue; // 扫描裸名与已有卡同名，信息更少，丢弃
    }
    kept.push({ ...d });
  }
  return convergeDeliverables(
    kept.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0)));
}
