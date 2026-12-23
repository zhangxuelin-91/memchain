// DSH bundle 浏览器侧校验：与 Rust memchain-plugin::bundle 同口径
// （manifest dsh.bundle + cordis.patch.yml + bundle 入口齐备才登记）。
// 本地目录/离线包在界面里先真校验（错误人话、早失败），再把
// 文件字节真上传后端落盘登记（api.importPluginTarball*，core
// plugins.importTarball）；本地目录先 packFilesToTgz 打成
// .tgz 再上传，不再只登记 manifest 留空 install_dir。

export interface GithubSpec {
  owner: string;
  repo: string;
  ref: string | null;
  subdir: string | null;
  rawUrl: string;
  source: string;
}

/** 解析 GitHub spec：github:owner/repo[#分支/tag/commit[:子目录]]，
 * 也认裸 owner/repo#ref 与 https://github.com/owner/repo(.git)#ref。 */
export function parseGithubSpec(spec: string): GithubSpec {
  const raw = spec.trim();
  if (!raw) throw new Error('先填 GitHub 仓库 owner/repo');
  const hash = raw.indexOf('#');
  const pathPart = hash >= 0 ? raw.slice(0, hash) : raw;
  const frag = hash >= 0 ? raw.slice(hash + 1) : null;
  const stripped = pathPart
    .replace(/^github:/, '')
    .replace(/^git\+https:\/\/github\.com\//, '')
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  const segs = stripped.split('/').filter(Boolean);
  if (segs.length !== 2) {
    throw new Error('GitHub 仓库格式应为 owner/repo（可带 #分支/tag/commit）');
  }
  const [owner, repo] = segs;
  const validPart = (s: string) =>
    s !== '.' && s !== '..' && /^[\w.-]+$/.test(s);
  if (!validPart(owner) || !validPart(repo)) {
    throw new Error('GitHub owner/repo 含非法字符');
  }
  let ref: string | null = null;
  let subdir: string | null = null;
  if (frag !== null) {
    const f = frag.trim();
    if (!f) throw new Error('GitHub spec 的 # 后面要填分支/tag/commit');
    if (f.startsWith('semver:')) {
      throw new Error(
        `GitHub spec 的 semver ref（${f.slice(7)}）暂不支持，请直接填分支/tag/commit`);
    }
    const colon = f.indexOf(':');
    ref = colon >= 0 ? f.slice(0, colon) : f;
    subdir = colon >= 0 ? f.slice(colon + 1).replace(/^\/+|\/+$/g, '') : null;
    if (!ref || ref.startsWith('-') || ref.includes('..')
      || !/^[\w./-]+$/.test(ref)) {
      throw new Error(`GitHub ref 不合法：${ref}`);
    }
    if (subdir !== null && (!subdir || isUnsafePath(subdir))) {
      throw new Error(`GitHub 子目录不合法：${subdir}`);
    }
  }
  const rawUrl = 'https://raw.githubusercontent.com/'
    + `${owner}/${repo}/${ref ?? 'HEAD'}/${subdir ? `${subdir}/` : ''}package.json`;
  const source = `github:${owner}/${repo}`
    + (ref ? `#${ref}${subdir ? `:${subdir}` : ''}` : '');
  return { owner, repo, ref, subdir, rawUrl, source };
}

/** bundle 入口/子目录路径是否逃逸包目录（与 Rust 同口径）。 */
export function isUnsafePath(p: string): boolean {
  const t = p.trim();
  if (t.startsWith('/') || t.startsWith('\\')) return true;
  if (/^[A-Za-z]:/.test(t)) return true;
  return t.split(/[/\\]/).some((seg) => seg === '..');
}

export interface BundleFiles {
  manifest: Record<string, unknown>;
  manifestText: string;
  bundleRel: string;
  bundleCode: string;
  patchEntries: { id?: string; name?: string; disabled: boolean }[];
  category: string;
  hasClient: boolean;
  fileCount: number;
}

function entryOf(v: unknown): string | null {
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    for (const k of ['path', 'entry', 'main', 'file']) {
      if (typeof o[k] === 'string' && (o[k] as string).trim()) {
        return (o[k] as string).trim();
      }
    }
  }
  return null;
}

/** cordis.patch.yml 子集解析（与 Rust 同口径：条目须带 id 或 name）。 */
export function parseCordisPatch(
  text: string,
): { id?: string; name?: string; disabled: boolean }[] {
  const entries: { id?: string; name?: string; disabled: boolean }[] = [];
  let cur: { id?: string; name?: string; disabled: boolean } | null = null;
  const applyKv = (
    e: { id?: string; name?: string; disabled: boolean },
    k: string, v: string,
  ) => {
    const val = v.trim().replace(/^['"]|['"]$/g, '');
    if (k === 'id' && val) e.id = val;
    if (k === 'name' && val) e.name = val;
    if (k === 'disabled') e.disabled = /^(true|yes|on|1)$/i.test(val);
  };
  for (const rawLine of text.split('\n')) {
    if (rawLine.includes('\t')) {
      throw new Error('cordis.patch.yml 含制表符缩进（YAML 不允许）');
    }
    const line = rawLine.replace(/\s+#.*$/, '').trimEnd();
    const trimmed = line.trim();
    if (!trimmed || trimmed === '---' || trimmed === '...') continue;
    if (trimmed === '-' || trimmed.startsWith('- ')) {
      cur = { disabled: false };
      entries.push(cur);
      const rest = trimmed.slice(1).trim();
      if (rest.startsWith('{') && rest.endsWith('}')) {
        for (const part of rest.slice(1, -1).split(',')) {
          const i = part.indexOf(':');
          if (i > 0) applyKv(cur, part.slice(0, i).trim(), part.slice(i + 1));
        }
      } else if (rest) {
        const i = rest.indexOf(':');
        if (i < 0) throw new Error(`cordis.patch.yml 条目不是 key: value 形态：${rest}`);
        applyKv(cur, rest.slice(0, i).trim(), rest.slice(i + 1));
      }
      continue;
    }
    if (!cur) continue; // plugins: 等包裹键
    const i = trimmed.indexOf(':');
    if (i > 0) applyKv(cur, trimmed.slice(0, i).trim(), trimmed.slice(i + 1));
  }
  if (!entries.length) {
    throw new Error('cordis.patch.yml 里没有插件条目列表（应为 - id/name 条目）');
  }
  entries.forEach((e, i) => {
    if (!e.id && !e.name) {
      throw new Error(`cordis.patch.yml 第 ${i + 1} 条插件行缺 id 和 name，无法登记`);
    }
  });
  return entries;
}

/**
 * 校验一组包内文件（相对路径 → 文本）：package.json 含
 * dsh.bundle、cordis.patch.yml 存在且可解析、bundle 入口文件
 * 在包内。全过才返回，登记前还要沙箱真加载 bundleCode。
 */
export function inspectBundleFiles(files: Map<string, string>): BundleFiles {
  const manifestText = files.get('package.json');
  if (manifestText === undefined) {
    throw new Error('插件包缺 package.json（请选择插件文件夹本身）');
  }
  let manifest: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(manifestText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('package.json 不是对象形态');
    }
    manifest = parsed as Record<string, unknown>;
  } catch (e) {
    throw new Error(e instanceof Error && e.message.includes('对象形态')
      ? e.message : 'package.json 不是合法 JSON');
  }
  const name = typeof manifest.name === 'string' ? manifest.name.trim() : '';
  if (!name) throw new Error('插件缺 name');
  const dsh = (manifest.dsh ?? {}) as Record<string, unknown>;
  const bundleRel = entryOf(dsh.bundle);
  if (!bundleRel) {
    throw new Error('package.json 里没有 dsh.bundle，不是 DSH 插件包');
  }
  if (isUnsafePath(bundleRel)) {
    throw new Error(`dsh.bundle 入口不安全：${bundleRel}（只能是插件目录内的相对路径）`);
  }
  const patchText = files.get('cordis.patch.yml') ?? files.get('cordis.patch.yaml');
  if (patchText === undefined) {
    throw new Error('插件包缺 cordis.patch.yml（DSH bundle 必须带组合层声明）');
  }
  const patchEntries = parseCordisPatch(patchText);
  const bundleKey = bundleRel.replace(/\\/g, '/')
    .split('/').filter((seg) => seg && seg !== '.').join('/');
  const bundleCode = files.get(bundleKey);
  if (bundleCode === undefined) {
    throw new Error(`插件 bundle 入口不存在：${bundleRel}`);
  }
  const category = (typeof dsh.category === 'string' && dsh.category.trim())
    || (typeof manifest.category === 'string' ? manifest.category.trim() : '');
  return {
    manifest,
    manifestText,
    bundleRel,
    bundleCode,
    patchEntries,
    category: category || '',
    hasClient: (() => {
      const c = entryOf(dsh.client);
      return c !== null && !isUnsafePath(c);
    })(),
    fileCount: files.size,
  };
}

const MAX_TGZ_BYTES = 64 << 20;
const MAX_UNPACKED_BYTES = 128 << 20;
const MAX_TAR_ENTRIES = 4096;

/**
 * 真解包 .tgz（gzip + ustar/pax/GNU 长名），与 Rust 同安全口径：
 * 拒绝绝对路径/.. 穿越/符号链接/硬链接/重复路径，体积与条目数
 * 有上限；npm pack 的 package/ 前缀自动剥掉。只回文本文件内容
 * （bundle 校验需要的），二进制文件只计数不解码。
 */
export async function extractTgzTextFiles(
  file: File,
): Promise<Map<string, string>> {
  if (file.size > MAX_TGZ_BYTES) {
    throw new Error(`tarball 过大（上限 ${MAX_TGZ_BYTES >> 20}MB）`);
  }
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前环境不支持 gzip 解压，无法校验离线包');
  }
  // 流式解压并边读边卡上限：压缩炸弹在撑爆内存前就拒掉，
  // 不等全量 arrayBuffer 落地才发现超限
  const stream = file.stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read().catch(() => {
      throw new Error('tarball 不是合法 gzip（解压失败），确认文件没损坏');
    });
    if (done) break;
    total += value.length;
    if (total > MAX_UNPACKED_BYTES) {
      await reader.cancel().catch(() => {});
      throw new Error(`tarball 解压后过大（上限 ${MAX_UNPACKED_BYTES >> 20}MB，疑似压缩炸弹）`);
    }
    parts.push(value);
  }
  const buf = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) { buf.set(part, pos); pos += part.length; }
  const text = (bytes: Uint8Array) => {
    const end = bytes.indexOf(0);
    return new TextDecoder().decode(end >= 0 ? bytes.subarray(0, end) : bytes);
  };
  const octal = (bytes: Uint8Array) => {
    const s = text(bytes).trim();
    if (!s) return 0;
    // GNU base-256 数字字段（首字节高位）parseInt 会得 NaN，
    // 旧代码让 offset 变 NaN 静默截断解包——明确报错
    if (bytes[0] & 0x80) throw new Error('tarball 含超大文件条目（base-256 尺寸），已拒绝解包');
    const v = parseInt(s, 8);
    if (!Number.isFinite(v) || v < 0) throw new Error('tarball 已损坏（tar 数字字段不合法）');
    return v;
  };
  const raw = new Map<string, Uint8Array>();
  const seen = new Set<string>();
  let offset = 0;
  let longName: string | null = null;
  let paxPath: string | null = null;
  let count = 0;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const stored = octal(header.subarray(148, 156));
    let computed = 0;
    for (let i = 0; i < 512; i++) {
      computed += i >= 148 && i < 156 ? 0x20 : header[i];
    }
    if (stored !== computed) throw new Error('tarball 已损坏（tar 头校验和不匹配）');
    const size = octal(header.subarray(124, 136));
    const typeflag = String.fromCharCode(header[156]);
    const name = text(header.subarray(0, 100));
    const prefix = text(header.subarray(345, 500));
    const fullName = prefix ? `${prefix}/${name}` : name;
    offset += 512;
    if (offset + size > buf.length) throw new Error('tarball 已截断（条目数据不完整）');
    const body = buf.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (typeflag === 'x') {
      const pax = new TextDecoder().decode(body);
      const m = /(?:^|\n)\d+ path=([^\n]*)/.exec(pax);
      paxPath = m ? m[1] : null;
      continue;
    }
    if (typeflag === 'g' || typeflag === 'K') continue;
    if (typeflag === 'L') { longName = text(body); continue; }
    if (typeflag === '1' || typeflag === '2') {
      throw new Error(
        `tarball 含${typeflag === '1' ? '硬链接' : '符号链接'}条目，已拒绝解包：${fullName}`);
    }
    if (!['0', '\0', '5'].includes(typeflag)) {
      throw new Error(`tarball 含不支持的条目类型（${typeflag}），已拒绝解包：${fullName}`);
    }
    if (++count > MAX_TAR_ENTRIES) {
      throw new Error(`tarball 条目过多（上限 ${MAX_TAR_ENTRIES}）`);
    }
    const rawPath = (paxPath ?? longName ?? fullName).replace(/\\/g, '/');
    paxPath = null;
    longName = null;
    if (rawPath.startsWith('/') || isUnsafePath(rawPath)) {
      throw new Error(`tarball 条目路径不安全，已拒绝解包：${rawPath}`);
    }
    const path = rawPath.split('/').filter((s) => s && s !== '.').join('/');
    if (!path) throw new Error(`tarball 条目路径为空：${rawPath}`);
    if (seen.has(path)) throw new Error(`tarball 含重复路径，已拒绝解包：${path}`);
    seen.add(path);
    if (typeflag !== '5') raw.set(path, body);
  }
  if (!raw.size) throw new Error('tarball 是空的');
  const stripPackage = [...seen].every(
    (p) => p === 'package' || p.startsWith('package/'));
  const out = new Map<string, string>();
  for (const [path, body] of raw) {
    const rel = stripPackage ? path.replace(/^package\//, '') : path;
    if (!rel) continue;
    // package/a 与 a 剥前缀后同名：旧代码静默覆盖，明确拒绝
    if (out.has(rel)) throw new Error(`tarball 含重复路径，已拒绝解包：${rel}`);
    // 只解码校验需要的文本（manifest/patch/bundle 等），其余占位计数
    out.set(rel, /\.(json|ya?ml|m?js|cjs|ts|md|txt)$/i.test(rel)
      ? new TextDecoder().decode(body)
      : '');
  }
  return out;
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
