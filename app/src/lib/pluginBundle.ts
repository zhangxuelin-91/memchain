// 插件本地目录打包：bundle 内容校验的唯一真源在 Rust
// memchain-plugin::bundle（上传后全量重验：manifest/patch/
// 入口/沙箱真加载）。前端不再镜像一套 tar/yml/manifest 预检
// 双份维护；这里只保留浏览器独有的一步——本地目录只有
// FileList 字节没有真实路径，先 packFilesToTgz 打成 .tgz
// 再上传后端落盘校验。

const MAX_UNPACKED_BYTES = 128 << 20;
const MAX_TAR_ENTRIES = 4096;

/** bundle 入口/子目录路径是否逃逸包目录（与 Rust 同口径）。 */
export function isUnsafePath(p: string): boolean {
  const t = p.trim();
  if (t.startsWith('/') || t.startsWith('\\')) return true;
  if (/^[A-Za-z]:/.test(t)) return true;
  return t.split(/[/\\]/).some((seg) => seg === '..');
}

/**
 * 把本地插件目录文件打成 .tgz（ustar + gzip），供真上传后端
 * 落盘导入——浏览器拿不到目录真实路径，后端 import-local 用
 * 不了，打包上传与离线包同一条落盘路径。路径穿越/绝对路径/
 * 重复路径直接拒；总大小与条目数有上限（与解包口径一致）。
 */
export async function packFilesToTgz(
  files: { path: string; data: Uint8Array }[],
): Promise<Uint8Array> {
  if (!files.length) throw new Error('这个文件夹是空的');
  if (files.length > MAX_TAR_ENTRIES) {
    throw new Error(`文件太多（上限 ${MAX_TAR_ENTRIES} 个），去掉 node_modules 再导入`);
  }
  const enc = new TextEncoder();
  const seen = new Set<string>();
  const blocks: Uint8Array[] = [];
  let total = 0;
  const field = (buf: Uint8Array, off: number, len: number, val: string) => {
    buf.set(enc.encode(val).subarray(0, len), off);
  };
  const octalField = (buf: Uint8Array, off: number, len: number, val: number) => {
    field(buf, off, len, val.toString(8).padStart(len - 1, '0') + '\0');
  };
  for (const f of files) {
    const path = f.path.replace(/\\/g, '/')
      .split('/').filter((seg) => seg && seg !== '.').join('/');
    if (!path || f.path.startsWith('/') || isUnsafePath(f.path)) {
      throw new Error(`文件路径不安全，已拒绝打包：${f.path}`);
    }
    if (seen.has(path)) throw new Error(`文件夹含重复路径：${path}`);
    seen.add(path);
    total += f.data.length;
    if (total > MAX_UNPACKED_BYTES) {
      throw new Error(`文件夹太大（上限 ${MAX_UNPACKED_BYTES >> 20}MB），去掉 node_modules 再导入`);
    }
    // ustar name≤100 字节，超了用 prefix(≤155)+name 拆分
    let name = path;
    let prefix = '';
    if (enc.encode(path).length > 100) {
      const cut = path.lastIndexOf('/', path.length - 2);
      if (cut <= 0) throw new Error(`文件路径太长，无法打包：${path}`);
      prefix = path.slice(0, cut);
      name = path.slice(cut + 1);
      if (enc.encode(name).length > 100 || enc.encode(prefix).length > 155) {
        throw new Error(`文件路径太长，无法打包：${path}`);
      }
    }
    const header = new Uint8Array(512);
    field(header, 0, 100, name);
    octalField(header, 100, 8, 0o644);
    octalField(header, 108, 8, 0);
    octalField(header, 116, 8, 0);
    octalField(header, 124, 12, f.data.length);
    octalField(header, 136, 12, 0);
    header.fill(0x20, 148, 156); // checksum 先填空格
    header[156] = 0x30; // typeflag '0' 普通文件
    field(header, 257, 6, 'ustar\0');
    field(header, 263, 2, '00');
    if (prefix) field(header, 345, 155, prefix);
    let sum = 0;
    for (const b of header) sum += b;
    field(header, 148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
    blocks.push(header, f.data);
    const pad = (512 - (f.data.length % 512)) % 512;
    if (pad) blocks.push(new Uint8Array(pad));
  }
  blocks.push(new Uint8Array(1024)); // tar 结束双零块
  const tar = new Uint8Array(blocks.reduce((n, b) => n + b.length, 0));
  let pos = 0;
  for (const b of blocks) { tar.set(b, pos); pos += b.length; }
  if (typeof CompressionStream === 'undefined') {
    throw new Error('当前环境不支持 gzip 压缩，无法打包本地目录');
  }
  const gz = new Blob([tar as BlobPart]).stream()
    .pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(gz).arrayBuffer());
}
