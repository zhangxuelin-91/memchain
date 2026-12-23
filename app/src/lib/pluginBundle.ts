// DSH bundle 浏览器侧校验：与 Rust memchain-plugin::bundle 同口径
// （manifest dsh.bundle + cordis.patch.yml + bundle 入口齐备才登记）。
// 本地目录/离线包在界面里先真校验、沙箱真加载，再登记安装；
// bundle 文件落盘归 core op plugins.importLocal/importTarball
// （sidecar 路由接上后界面改走落盘路径，校验口径不变）。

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
    manifest = JSON.parse(manifestText) as Record<string, unknown>;
  } catch {
    throw new Error('package.json 不是合法 JSON');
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
  const bundleKey = bundleRel.replace(/^\.\//, '');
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
    hasClient: entryOf(dsh.client) !== null,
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
  const stream = file.stream().pipeThrough(new DecompressionStream('gzip'));
  const buf = new Uint8Array(await new Response(stream).arrayBuffer());
  if (buf.length > MAX_UNPACKED_BYTES) {
    throw new Error(`tarball 解压后过大（上限 ${MAX_UNPACKED_BYTES >> 20}MB，疑似压缩炸弹）`);
  }
  const text = (bytes: Uint8Array) => {
    const end = bytes.indexOf(0);
    return new TextDecoder().decode(end >= 0 ? bytes.subarray(0, end) : bytes);
  };
  const octal = (bytes: Uint8Array) => {
    const s = text(bytes).trim();
    return s ? parseInt(s, 8) : 0;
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
    // 只解码校验需要的文本（manifest/patch/bundle 等），其余占位计数
    out.set(rel, /\.(json|ya?ml|m?js|cjs|ts|md|txt)$/i.test(rel)
      ? new TextDecoder().decode(body)
      : '');
  }
  return out;
}
