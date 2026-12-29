// 路径文本清洗（纯函数，无 React 依赖，api/store/组件共用）。

/**
 * 剥 Windows 扩展路径前缀（verbatim）：`\\?\C:\x` → `C:\x`，
 * `\\?\UNC\server\share\x` → `\\server\share\x`（正斜杠形式同理）。
 * 文本中任意位置出现的前缀都剥（报错 hint 里嵌的路径也要干净），
 * 与后端 sandbox::scrub_verbatim_text 同口径；`\\?\Volume{...}`
 * 这类无法安全还原的形式原样保留。后端已剥一层，这里是展示层
 * 兜底：旧 core/模型回显/用户粘贴的路径都不能把 `\\?\` 露给用户。
 */
export function scrubVerbatimText(text: string): string {
  if (!text || !text.includes('?')) return text;
  return text
    .replace(/\\\\\?\\UNC\\/gi, '\\\\')
    .replace(/\/\/\?\/UNC\//gi, '//')
    .replace(/\\\\\?\\(?=[A-Za-z]:)/g, '')
    .replace(/\/\/\?\/(?=[A-Za-z]:)/g, '');
}

/**
 * 复制路径规范化（0.7.13）：Windows 盘符/UNC 统一反斜杠、
 * 文件末尾不带斜杠（根 C:\ 除外）；其余统一正斜杠去尾斜杠。
 * 旧版拼接硬编码 / 与后端反斜杠混排（C:/ws/out\a.pdf），
 * 粘贴到资源管理器别扭。幂等，不动大小写/中文/空格。
 */
export function normalizeCopyPath(path: string): string {
  const p = scrubVerbatimText(path.trim());
  if (!p) return '';
  if (/^https?:\/\//i.test(p)) return p;
  if (/^[A-Za-z]:/.test(p) || p.startsWith('\\\\') || /^\/\/[^/]+\//.test(p)) {
    const unc = p.startsWith('\\\\') || /^\/\/[^/]+\//.test(p);
    let win = p.replace(/\//g, '\\').replace(/\\{2,}/g, '\\');
    if (unc) win = '\\\\' + win.replace(/^\\+/, '');
    return /^[A-Za-z]:\\$/.test(win) ? win : win.replace(/\\+$/, '');
  }
  return p.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}
