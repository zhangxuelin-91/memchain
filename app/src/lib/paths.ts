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
