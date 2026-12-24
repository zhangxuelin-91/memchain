//! 权限沙箱三档 + 文件读写。
//!
//! 语义与 sidecar（`sidecar/server.mjs` 的 `guardPath` / `/api/files/*`）对齐，
//! 并补上 sidecar 没有的符号链接逃逸拦截：
//!
//! | 档位 | 读/列目录 | 写文件 | 执行命令（见 `exec` 模块） |
//! |---|---|---|---|
//! | [`PermissionMode::View`] 仅可查看 | 放行（任意路径） | **拒绝** | **拒绝** |
//! | [`PermissionMode::Workspace`] 工作区内修改 | 仅 workspace 内 | 仅 workspace 内 | cwd 仅 workspace 内 |
//! | [`PermissionMode::Full`] 完全权限 | 放行 | 放行 | 放行 |
//!
//! 「workspace 内」判定是组件级前缀比较（`ws-evil` 不是 `ws` 的子目录），
//! 且先词法归一化 `.`/`..`，再把最深的已存在祖先 `canonicalize` 后复查，
//! 因此 `a/../../outside`、绝对路径、指向外部的符号链接都会被拦。
//!
//! Windows 等价形式一律视为同一路径：`canonicalize` 返回扩展路径
//! `\\?\C:\...\workspace`（UNC 为 `\\?\UNC\server\share\...`），而前端/
//! sidecar 传普通 `C:\...\workspace\文件`，裸 `Path::starts_with` 组件
//! 比较必失败、连 workspace 本身都被拒。判定前先剥 verbatim 前缀，
//! 盘符/UNC 与大小写、斜杠方向按 Windows 语义折叠比较；存入错误与
//! 返回给调用方的路径也剥前缀，不把 `\\?\` 露给用户。

use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::error::{CoreError, CoreResult};

/// 直读文件大小上限，与 sidecar 一致（2MB）。
pub const MAX_READ_BYTES: u64 = 2_000_000;

/// base64 回读上限（8MB）：预览/下载/图片附件共用。判定必须
/// 先 metadata 预检再读——旧路由先 `fs::read` 整文件后判大小，
/// 几百 MB 的文件会先整份进内存才被拒，预览与下载同死。
pub const MAX_BASE64_BYTES: u64 = 8_000_000;

/// head 读取结果：只读文件前段（大文本预览），`total` 是全长。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HeadRead {
    pub bytes: Vec<u8>,
    pub total: u64,
    pub truncated: bool,
}

/// 权限三档。字符串名与 sidecar `/api/perm` 的 `view|workspace|full` 一致。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum PermissionMode {
    /// 仅可查看：拒绝写与执行。
    View,
    /// 工作区内修改：读写与命令 cwd 限 workspace 目录内（默认档，与 sidecar 一致）。
    #[default]
    Workspace,
    /// 完全权限：放行。
    Full,
}

impl PermissionMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            PermissionMode::View => "view",
            PermissionMode::Workspace => "workspace",
            PermissionMode::Full => "full",
        }
    }

    /// 中文名，与界面权限菜单一致。
    pub fn label(&self) -> &'static str {
        match self {
            PermissionMode::View => "仅可查看",
            PermissionMode::Workspace => "工作区内修改",
            PermissionMode::Full => "完全权限",
        }
    }

    pub fn parse(s: &str) -> CoreResult<Self> {
        match s {
            "view" => Ok(PermissionMode::View),
            "workspace" => Ok(PermissionMode::Workspace),
            "full" => Ok(PermissionMode::Full),
            other => Err(CoreError::InvalidInput(format!(
                "权限档只能是 view/workspace/full，收到：{other}"
            ))),
        }
    }

    pub fn allows_write(&self) -> bool {
        !matches!(self, PermissionMode::View)
    }

    pub fn allows_exec(&self) -> bool {
        !matches!(self, PermissionMode::View)
    }
}

/// 目录列表条目（对应 sidecar `/api/files/list` 的 files 项）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileEntry {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    pub mtime_ms: i64,
}

/// 沙箱：一个权限档 + 一个 workspace 根目录。
///
/// 构造时确保 workspace 存在并 `canonicalize`（解析符号链接/相对段），
/// 之后所有 Workspace 档判定都以该规范路径为准。
#[derive(Debug, Clone)]
pub struct Sandbox {
    mode: PermissionMode,
    workspace: PathBuf,
}

impl Sandbox {
    pub fn new(mode: PermissionMode, workspace: impl AsRef<Path>) -> CoreResult<Self> {
        let workspace = workspace.as_ref();
        fs::create_dir_all(workspace)?;
        // canonicalize 在 Windows 给 \\?\ 扩展路径，剥成普通形式存：
        // 后续拼接/回显/错误信息都是用户看得懂的路径，判定另走等价比较。
        let workspace = dunce_path(&fs::canonicalize(workspace)?);
        Ok(Self { mode, workspace })
    }

    pub fn mode(&self) -> PermissionMode {
        self.mode
    }

    pub fn set_mode(&mut self, mode: PermissionMode) {
        self.mode = mode;
    }

    pub fn workspace(&self) -> &Path {
        &self.workspace
    }

    /// 把用户给的路径解析为绝对、词法归一化的路径，并按权限档把关。
    ///
    /// - 相对路径以 workspace 为基准；空路径 = workspace 本身。
    /// - `write=true` 且 View 档 → [`CoreError::PermissionDenied`]。
    /// - Workspace 档下结果不在 workspace 内 → [`CoreError::PathOutsideWorkspace`]。
    /// - View/Full 档读（及 Full 写）不限制位置，但仍返回归一化绝对路径。
    pub fn resolve(&self, path: &Path, write: bool) -> CoreResult<PathBuf> {
        if write && !self.mode.allows_write() {
            return Err(CoreError::PermissionDenied(
                "当前是「仅可查看」权限，不能写文件；到对话框权限菜单切换".to_string(),
            ));
        }
        let joined = if path.as_os_str().is_empty() {
            self.workspace.clone()
        } else if path.is_absolute() {
            path.to_path_buf()
        } else {
            self.workspace.join(path)
        };
        let normalized = normalize_lexically(&dunce_path(&joined));
        if self.mode == PermissionMode::Workspace {
            // 先查词法结果（挡 .. 穿越与绝对路径），
            // 再查符号链接解析后的真实落点（挡链接逃逸）。
            // 两查都走 verbatim/大小写/斜杠等价比较：canonicalize 的
            // \\?\ 形式与普通绝对路径是同一目录，不能误拒。
            if !starts_with_equivalent(&normalized, &self.workspace) {
                return Err(self.outside(&normalized));
            }
            let real = resolve_existing_ancestor(&normalized);
            if !starts_with_equivalent(&real, &self.workspace) {
                return Err(self.outside(&real));
            }
            // 返回真实落点（剥 verbatim 前缀）：写文件时父目录创建/落盘
            // 都以它为准，避免链接绕行，也不把 \\?\ 露给上层回显。
            return Ok(dunce_path(&real));
        }
        Ok(normalized)
    }

    fn outside(&self, path: &Path) -> CoreError {
        CoreError::PathOutsideWorkspace {
            path: dunce_path(path),
            workspace: dunce_path(&self.workspace),
        }
    }

    /// 列目录。`None`/空 = workspace 根。目录在前、名称升序。
    pub fn list_dir(&self, path: Option<&Path>) -> CoreResult<Vec<FileEntry>> {
        let dir = self.resolve(path.unwrap_or(Path::new("")), false)?;
        let mut entries = Vec::new();
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let meta = entry.metadata().ok();
            entries.push(FileEntry {
                name: entry.file_name().to_string_lossy().into_owned(),
                is_dir: meta.as_ref().map(|m| m.is_dir()).unwrap_or(false),
                size: meta.as_ref().map(|m| m.len()).unwrap_or(0),
                mtime_ms: meta.and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis() as i64).unwrap_or(0),
            });
        }
        entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
        Ok(entries)
    }

    /// 解析 + metadata 预检：不存在/是目录在此报，返回真实落点与全长。
    /// 所有整读/head 都先过这里，大小判定不靠整读后数长度。
    fn stat_file(&self, path: &Path) -> CoreResult<(PathBuf, u64)> {
        let p = self.resolve(path, false)?;
        let meta = fs::metadata(&p).map_err(|_| {
            CoreError::InvalidInput(format!("文件不存在或不是文件：{}", display_path(&p)))
        })?;
        if meta.is_dir() {
            return Err(CoreError::InvalidInput(format!(
                "文件不存在或不是文件：{}",
                display_path(&p)
            )));
        }
        Ok((p, meta.len()))
    }

    /// 只读前 `max` 字节（`take` 截断，文件再大也只进 `max` 字节）。
    /// 空文件返回空字节 + total 0，不误报不存在。
    fn read_prefix(p: &Path, max: u64) -> CoreResult<Vec<u8>> {
        use std::io::Read;
        let mut buf = Vec::with_capacity(max.min(1 << 20) as usize);
        fs::File::open(p)?.take(max).read_to_end(&mut buf)?;
        Ok(buf)
    }

    /// 读文件为字节，metadata 先判 `limit`、再限量读（读时文件
    /// 被写大也只多读 1 字节就报 TooLarge，不整份进内存）。
    pub fn read_bytes_capped(&self, path: &Path, limit: u64) -> CoreResult<Vec<u8>> {
        let (p, size) = self.stat_file(path)?;
        if size > limit {
            return Err(CoreError::TooLarge {
                path: dunce_path(&p),
                size,
                limit,
            });
        }
        let bytes = Self::read_prefix(&p, limit.saturating_add(1))?;
        if bytes.len() as u64 > limit {
            return Err(CoreError::TooLarge {
                path: dunce_path(&p),
                size: bytes.len() as u64,
                limit,
            });
        }
        Ok(bytes)
    }

    /// 读文件为字节（上限 [`MAX_READ_BYTES`]）。
    pub fn read_bytes(&self, path: &Path) -> CoreResult<Vec<u8>> {
        self.read_bytes_capped(path, MAX_READ_BYTES)
    }

    /// head 读取：大文件只回前 `max` 字节 + 全长 + 是否截断，
    /// 文本预览不再被整读上限（2MB/8MB）一刀切拒掉。
    pub fn read_head(&self, path: &Path, max: u64) -> CoreResult<HeadRead> {
        let (p, total) = self.stat_file(path)?;
        let bytes = Self::read_prefix(&p, max)?;
        let truncated = total > bytes.len() as u64;
        Ok(HeadRead { bytes, total, truncated })
    }

    /// 按偏移读一段（大 APK/ZIP 只拉尾部中央目录预览，
    /// 不整包进内存）。len 上限由调用方钳制；offset 越界回空。
    pub fn read_range(&self, path: &Path, offset: u64, len: u64) -> CoreResult<HeadRead> {
        use std::io::{Read, Seek, SeekFrom};
        let (p, total) = self.stat_file(path)?;
        if offset >= total {
            return Ok(HeadRead { bytes: Vec::new(), total, truncated: false });
        }
        let want = len.min(total - offset);
        let mut f = fs::File::open(&p)?;
        f.seek(SeekFrom::Start(offset))?;
        let mut buf = Vec::with_capacity(want.min(1 << 20) as usize);
        f.take(want).read_to_end(&mut buf)?;
        let truncated = offset + (buf.len() as u64) < total;
        Ok(HeadRead { bytes: buf, total, truncated })
    }

    /// 读文件为 UTF-8 文本。
    pub fn read_file(&self, path: &Path) -> CoreResult<String> {
        let bytes = self.read_bytes(path)?;
        String::from_utf8(bytes)
            .map_err(|e| CoreError::InvalidInput(format!("文件不是合法 UTF-8 文本：{e}")))
    }

    /// 写文件（自动建父目录），返回写入字节数。父目录同样受沙箱判定覆盖
    /// （目标路径在 workspace 内 ⇒ 其父目录也在内）。
    pub fn write_bytes(&self, path: &Path, content: &[u8]) -> CoreResult<usize> {
        let p = self.resolve(path, true)?;
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::write(&p, content)?;
        Ok(content.len())
    }

    /// 写 UTF-8 文本，返回写入字节数。
    pub fn write_file(&self, path: &Path, content: &str) -> CoreResult<usize> {
        self.write_bytes(path, content.as_bytes())
    }
}

/// 剥 Windows 扩展路径前缀：`\\?\C:\x` → `C:\x`，
/// `\\?\UNC\server\share\x` → `\\server\share\x`（正斜杠形式同理）。
/// 只认盘符/UNC 两种可安全还原的形式，`\\?\Volume{...}` 原样保留。
pub fn strip_verbatim_str(s: &str) -> String {
    let has = |pre: &str| {
        s.get(..pre.len())
            .is_some_and(|p| p.eq_ignore_ascii_case(pre))
    };
    if has(r"\\?\UNC\") {
        return format!(r"\\{}", &s[8..]);
    }
    if has("//?/UNC/") {
        return format!("//{}", &s[8..]);
    }
    for pre in [r"\\?\", "//?/"] {
        if s.starts_with(pre) {
            let rest = &s[pre.len()..];
            let mut ch = rest.chars();
            if matches!(ch.next(), Some(c) if c.is_ascii_alphabetic())
                && ch.next() == Some(':')
            {
                return rest.to_string();
            }
        }
    }
    s.to_string()
}

/// 路径的普通形式（剥 verbatim 前缀）。非 UTF-8 路径原样返回，
/// 不做 lossy 转换以免破坏真实落盘路径。
pub(crate) fn dunce_path(path: &Path) -> PathBuf {
    match path.to_str() {
        Some(s) => PathBuf::from(strip_verbatim_str(s)),
        None => path.to_path_buf(),
    }
}

/// 给用户看的路径文本：永不带 `\\?\` 前缀。
pub(crate) fn display_path(path: &Path) -> String {
    strip_verbatim_str(&path.to_string_lossy())
}

/// 词法分段：剥 verbatim、统一斜杠、消解 `.`/`..` 与重复分隔符；
/// root 区分盘符（小写 `c:`）/UNC（`//`）/POSIX（`/`）/相对（空），
/// 段保留原大小写。纯字符串实现，不依赖宿主平台的 path 语义
/// （Linux 上也能判 Windows 路径）。与 sidecar winpath 垫片同语义：
/// 垫片为旧 core（热更新换不了）保留在 sidecar，逻辑真值在此。
fn path_segments(p: &str) -> (String, Vec<String>, bool) {
    let s = strip_verbatim_str(p).replace('\\', "/");
    let bytes = s.as_bytes();
    let (root, rest, win) = if bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes.len() == 2 || bytes[2] == b'/')
    {
        (format!("{}:", (bytes[0] as char).to_ascii_lowercase()), &s[2..], true)
    } else if let Some(rest) = s.strip_prefix("//") {
        ("//".to_string(), rest, true)
    } else if let Some(rest) = s.strip_prefix('/') {
        ("/".to_string(), rest, false)
    } else {
        (String::new(), s.as_str(), false)
    };
    let mut segs: Vec<String> = Vec::new();
    for seg in rest.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                // UNC 的 server/share 两段不可被 .. 吃掉；
                // 相对路径的 .. 保留原样交上层判定
                let floor = if root == "//" { 2.min(segs.len()) } else { 0 };
                if segs.len() > floor {
                    segs.pop();
                } else if root.is_empty() {
                    segs.push("..".to_string());
                }
            }
            _ => segs.push(seg.to_string()),
        }
    }
    (root, segs, win)
}

/// 等价比较键：首段是根标记，其余段在 Windows 形式（或 Windows
/// 宿主）下大小写折叠。
fn comparable_key(path: &Path) -> Vec<String> {
    let (root, segs, win) = path_segments(&path.to_string_lossy());
    let fold = win || cfg!(windows);
    let mut key = vec![root];
    key.extend(segs.into_iter().map(|seg| {
        if fold {
            seg.to_lowercase()
        } else {
            seg
        }
    }));
    key
}

/// `p` 在 workspace 内（大小写/斜杠/verbatim 形式等价）→ 相对路径
/// （保留原大小写、正斜杠分隔），根目录本身 → `.`（不能用空串：
/// 旧调用方把空 path/cwd 当缺失回退）。相对路径与 workspace 外的
/// 绝对路径只剥 verbatim 前缀原样返回，交权限档判定，不越权放行。
pub fn relativize_to_workspace(p: &str, workspace: &str) -> String {
    if p.is_empty() {
        return p.to_string();
    }
    let (a_root, a_segs, a_win) = path_segments(p);
    let (b_root, b_segs, b_win) = path_segments(workspace);
    if a_root.is_empty() || a_root != b_root || a_segs.len() < b_segs.len() {
        return strip_verbatim_str(p);
    }
    let fold = a_win || b_win || cfg!(windows);
    for i in 0..b_segs.len() {
        let (x, y) = if fold {
            (a_segs[i].to_lowercase(), b_segs[i].to_lowercase())
        } else {
            (a_segs[i].clone(), b_segs[i].clone())
        };
        if x != y {
            return strip_verbatim_str(p);
        }
    }
    let rel = a_segs[b_segs.len()..].join("/");
    if rel.is_empty() {
        ".".to_string()
    } else {
        rel
    }
}

/// 文本中任意位置的 verbatim 前缀（错误 hint 里嵌的路径）一并剥掉，
/// 不露给用户；只认盘符/UNC 可安全还原的形式（与
/// [`strip_verbatim_str`] 同口径，UNC 标记大小写不敏感）。
pub fn scrub_verbatim_text(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while !rest.is_empty() {
        let mut replaced = false;
        for (pre, emit) in [
            (r"\\?\UNC\", r"\\"),
            ("//?/UNC/", "//"),
            (r"\\?\", ""),
            ("//?/", ""),
        ] {
            let Some(head) = rest.get(..pre.len()) else { continue };
            if !head.eq_ignore_ascii_case(pre) {
                continue;
            }
            // 盘符形式才剥：\\?\Volume{...} 等不可还原形式原样保留
            if emit.is_empty() {
                let after = &rest[pre.len()..];
                let mut ch = after.chars();
                if !(matches!(ch.next(), Some(c) if c.is_ascii_alphabetic())
                    && ch.next() == Some(':'))
                {
                    continue;
                }
            }
            out.push_str(emit);
            rest = &rest[pre.len()..];
            replaced = true;
            break;
        }
        if !replaced {
            let ch = rest.chars().next().unwrap();
            out.push(ch);
            rest = &rest[ch.len_utf8()..];
        }
    }
    out
}

/// 组件级前缀判定，verbatim/普通、大小写、斜杠方向等价
/// （`C:\ws-evil` 仍不是 `C:\ws` 的子目录）。
pub(crate) fn starts_with_equivalent(path: &Path, base: &Path) -> bool {
    let (p, b) = (comparable_key(path), comparable_key(base));
    p.len() >= b.len() && p[..b.len()] == b[..]
}

/// 词法归一化：消解 `.` 与 `..`，不访问文件系统（目标可尚不存在）。
/// 根目录之上的 `..` 直接丢弃（与 `Path::canonicalize` 的落点一致）。
/// verbatim 前缀先剥掉再分段，避免 Prefix 组件拼回怪异形式。
pub(crate) fn normalize_lexically(path: &Path) -> PathBuf {
    let dunced = dunce_path(path);
    let mut out = PathBuf::new();
    for comp in dunced.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// 把路径最深的已存在祖先 canonicalize（解析符号链接），再拼回尚不存在的尾段。
/// 目标本身存在时即其真实路径；祖先是链接时尾段跟随链接落点。
fn resolve_existing_ancestor(path: &Path) -> PathBuf {
    let mut ancestor = path;
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(real) = fs::canonicalize(ancestor) {
            let mut out = real;
            for seg in tail.iter().rev() {
                out.push(seg);
            }
            return out;
        }
        match ancestor.parent() {
            Some(parent) => {
                if let Some(name) = ancestor.file_name() {
                    tail.push(name.to_os_string());
                }
                ancestor = parent;
            }
            None => return path.to_path_buf(),
        }
    }
}

#[cfg(test)]
pub(crate) mod test_util {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    /// 零依赖临时目录，Drop 时清理。
    pub struct TempDir(pub PathBuf);

    impl TempDir {
        pub fn new(tag: &str) -> Self {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!(
                "memchain-core-test-{}-{tag}-{n}",
                std::process::id()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
        pub fn path(&self) -> &std::path::Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_util::TempDir;
    use super::*;

    fn sandbox(mode: PermissionMode, root: &TempDir) -> Sandbox {
        Sandbox::new(mode, root.path().join("workspace")).unwrap()
    }

    #[test]
    fn mode_parse_roundtrip_and_rejects_unknown() {
        for (s, m) in [
            ("view", PermissionMode::View),
            ("workspace", PermissionMode::Workspace),
            ("full", PermissionMode::Full),
        ] {
            assert_eq!(PermissionMode::parse(s).unwrap(), m);
            assert_eq!(m.as_str(), s);
        }
        assert!(PermissionMode::parse("admin").is_err());
        assert_eq!(PermissionMode::default(), PermissionMode::Workspace);
    }

    #[test]
    fn view_allows_read_but_denies_write() {
        let root = TempDir::new("view");
        let ws = sandbox(PermissionMode::Workspace, &root);
        ws.write_file(Path::new("a.txt"), "你好").unwrap();

        let view = sandbox(PermissionMode::View, &root);
        assert_eq!(view.read_file(Path::new("a.txt")).unwrap(), "你好");
        assert_eq!(view.list_dir(None).unwrap().len(), 1);
        let err = view.write_file(Path::new("b.txt"), "x").unwrap_err();
        assert!(matches!(err, CoreError::PermissionDenied(_)), "{err}");
        // 拒绝后文件确实没落盘
        assert!(!root.path().join("workspace/b.txt").exists());
    }

    #[test]
    fn workspace_allows_inside_write_read_and_nested_dirs() {
        let root = TempDir::new("ws-inside");
        let ws = sandbox(PermissionMode::Workspace, &root);
        let n = ws
            .write_file(Path::new("sub/deep/note.md"), "内容")
            .unwrap();
        assert_eq!(n, "内容".len());
        assert_eq!(ws.read_file(Path::new("sub/deep/note.md")).unwrap(), "内容");
        // 内部 .. 只要不越界就放行
        assert_eq!(
            ws.read_file(Path::new("sub/../sub/deep/note.md")).unwrap(),
            "内容"
        );
        let names: Vec<_> = ws
            .list_dir(None)
            .unwrap()
            .into_iter()
            .map(|e| e.name)
            .collect();
        assert_eq!(names, vec!["sub"]);
    }

    #[test]
    fn workspace_blocks_dotdot_traversal() {
        let root = TempDir::new("traversal");
        std::fs::write(root.path().join("secret.txt"), "机密").unwrap();
        let ws = sandbox(PermissionMode::Workspace, &root);
        for p in [
            "../secret.txt",
            "sub/../../secret.txt",
            "./../secret.txt",
            "..",
            "../workspace-evil/x.txt",
        ] {
            let err = ws.read_file(Path::new(p)).unwrap_err();
            assert!(
                matches!(err, CoreError::PathOutsideWorkspace { .. }),
                "{p} 应被拦截，实际：{err}"
            );
            let err = ws.write_file(Path::new(p), "x").unwrap_err();
            assert!(
                matches!(err, CoreError::PathOutsideWorkspace { .. }),
                "{p} 写应被拦截"
            );
        }
        // 机密文件未被改动
        assert_eq!(
            std::fs::read_to_string(root.path().join("secret.txt")).unwrap(),
            "机密"
        );
    }

    #[test]
    fn workspace_blocks_absolute_outside_and_sibling_prefix() {
        let root = TempDir::new("abs-outside");
        let ws = sandbox(PermissionMode::Workspace, &root);
        // 绝对路径指向 workspace 外
        let outside = root.path().join("outside.txt");
        let err = ws.write_file(&outside, "x").unwrap_err();
        assert!(
            matches!(err, CoreError::PathOutsideWorkspace { .. }),
            "{err}"
        );
        assert!(!outside.exists());
        // 同前缀兄弟目录 workspace-evil 不是 workspace 的子目录（组件级判定）
        let evil = root.path().join("workspace-evil/x.txt");
        let err = ws.write_file(&evil, "x").unwrap_err();
        assert!(
            matches!(err, CoreError::PathOutsideWorkspace { .. }),
            "{err}"
        );
        // 绝对路径指向 workspace 内则放行
        let inside = ws.workspace().join("abs.txt");
        ws.write_file(&inside, "ok").unwrap();
        assert_eq!(ws.read_file(&inside).unwrap(), "ok");
    }

    #[cfg(unix)]
    #[test]
    fn workspace_blocks_symlink_escape() {
        let root = TempDir::new("symlink");
        std::fs::write(root.path().join("secret.txt"), "机密").unwrap();
        let ws = sandbox(PermissionMode::Workspace, &root);
        // workspace 内的链接指向外部文件 / 外部目录
        std::os::unix::fs::symlink(
            root.path().join("secret.txt"),
            ws.workspace().join("link.txt"),
        )
        .unwrap();
        std::os::unix::fs::symlink(root.path(), ws.workspace().join("linkdir")).unwrap();

        for p in ["link.txt", "linkdir/secret.txt", "linkdir/new.txt"] {
            let err = ws.read_file(Path::new(p)).unwrap_err();
            assert!(
                matches!(err, CoreError::PathOutsideWorkspace { .. }),
                "{p} 应被链接逃逸拦截，实际：{err}"
            );
            assert!(matches!(
                ws.write_file(Path::new(p), "x").unwrap_err(),
                CoreError::PathOutsideWorkspace { .. }
            ));
        }
        assert_eq!(
            std::fs::read_to_string(root.path().join("secret.txt")).unwrap(),
            "机密"
        );
        assert!(!root.path().join("new.txt").exists());
    }

    #[test]
    fn full_allows_outside_write_and_read() {
        let root = TempDir::new("full");
        let full = sandbox(PermissionMode::Full, &root);
        let outside = root.path().join("elsewhere/deep.txt");
        full.write_file(&outside, "放行").unwrap();
        assert_eq!(full.read_file(&outside).unwrap(), "放行");
        // 相对路径 .. 在完全权限下同样放行
        full.write_file(Path::new("../rel.txt"), "r").unwrap();
        assert_eq!(
            std::fs::read_to_string(root.path().join("rel.txt")).unwrap(),
            "r"
        );
    }

    #[test]
    fn read_rejects_dir_missing_and_oversize() {
        let root = TempDir::new("read-guards");
        let ws = sandbox(PermissionMode::Workspace, &root);
        assert!(ws.read_file(Path::new("nope.txt")).is_err());
        std::fs::create_dir_all(ws.workspace().join("dir")).unwrap();
        assert!(ws.read_file(Path::new("dir")).is_err());
        let big = vec![b'x'; (MAX_READ_BYTES + 1) as usize];
        ws.write_bytes(Path::new("big.bin"), &big).unwrap();
        let err = ws.read_bytes(Path::new("big.bin")).unwrap_err();
        assert!(matches!(err, CoreError::TooLarge { .. }), "{err}");
    }

    #[test]
    fn capped_read_prechecks_and_head_truncates() {
        let root = TempDir::new("head");
        let ws = sandbox(PermissionMode::Workspace, &root);
        ws.write_bytes(Path::new("big.log"), &vec![b'x'; 10_000]).unwrap();
        // 超限整读被 metadata 预检拒（TooLarge 带真实大小）
        let err = ws.read_bytes_capped(Path::new("big.log"), 8_000).unwrap_err();
        assert!(
            matches!(err, CoreError::TooLarge { size: 10_000, limit: 8_000, .. }),
            "{err}"
        );
        // head 只回前段 + 全长 + 截断标记，不受整读上限影响
        let head = ws.read_head(Path::new("big.log"), 100).unwrap();
        assert_eq!(head.bytes.len(), 100);
        assert_eq!(head.total, 10_000);
        assert!(head.truncated);
        // head 大于全长不截断；空文件是空结果不是错误
        let head = ws.read_head(Path::new("big.log"), 20_000).unwrap();
        assert_eq!(head.bytes.len(), 10_000);
        assert!(!head.truncated);
        ws.write_bytes(Path::new("empty.txt"), b"").unwrap();
        let head = ws.read_head(Path::new("empty.txt"), 100).unwrap();
        assert!(head.bytes.is_empty() && head.total == 0 && !head.truncated);
        assert!(ws.read_bytes_capped(Path::new("empty.txt"), 8).unwrap().is_empty());
        // 不存在/目录仍报错，不与空文件混淆
        assert!(ws.read_head(Path::new("nope.txt"), 100).is_err());
    }

    #[test]
    fn strip_verbatim_drive_unc_and_plain() {
        assert_eq!(strip_verbatim_str(r"\\?\C:\Users\a\workspace"), r"C:\Users\a\workspace");
        assert_eq!(
            strip_verbatim_str(r"\\?\UNC\server\share\workspace"),
            r"\\server\share\workspace"
        );
        assert_eq!(strip_verbatim_str("//?/C:/Users/a"), "C:/Users/a");
        assert_eq!(strip_verbatim_str("//?/unc/server/share"), "//server/share");
        // 普通路径与不可安全还原的 Volume 形式原样
        assert_eq!(strip_verbatim_str(r"C:\Users\a"), r"C:\Users\a");
        assert_eq!(strip_verbatim_str("/tmp/ws"), "/tmp/ws");
        assert_eq!(strip_verbatim_str(r"\\?\Volume{abc}\x"), r"\\?\Volume{abc}\x");
        assert_eq!(strip_verbatim_str("中文路径/文件.txt"), "中文路径/文件.txt");
    }

    #[test]
    fn equivalent_prefix_verbatim_case_slash_unc() {
        let ws = Path::new(r"\\?\C:\Users\Test\AppData\Roaming\MemChain\workspace");
        // 普通绝对路径、大小写不同、正斜杠、workspace 本身都应在内
        for p in [
            r"C:\Users\Test\AppData\Roaming\MemChain\workspace",
            r"C:\Users\Test\AppData\Roaming\MemChain\workspace\a.txt",
            r"c:\users\test\appdata\roaming\memchain\workspace\sub\a.txt",
            "C:/Users/Test/AppData/Roaming/MemChain/workspace/a.txt",
            r"\\?\C:\Users\Test\AppData\Roaming\MemChain\workspace\a.txt",
            r"C:\Users\Test\AppData\Roaming\MemChain\workspace\sub\..\a.txt",
            r"C:\Users\Test\AppData\Roaming\MemChain\workspace\\.\a.txt",
        ] {
            assert!(starts_with_equivalent(Path::new(p), ws), "{p} 应在 workspace 内");
        }
        // 反过来 base 普通、path verbatim 同样成立
        assert!(starts_with_equivalent(
            Path::new(r"\\?\C:\ws\a.txt"),
            Path::new(r"C:\ws")
        ));
        // UNC verbatim 与普通形式等价
        assert!(starts_with_equivalent(
            Path::new(r"\\server\share\ws\a.txt"),
            Path::new(r"\\?\UNC\server\share\ws")
        ));
        assert!(starts_with_equivalent(
            Path::new("//SERVER/SHARE/ws/a.txt"),
            Path::new(r"\\server\share\ws")
        ));
    }

    #[test]
    fn equivalent_prefix_rejects_outside_sibling_and_escape() {
        let ws = Path::new(r"C:\Users\Test\AppData\workspace");
        for p in [
            r"C:\Users\Test\AppData\workspace-evil\a.txt", // 同前缀兄弟目录
            r"C:\Users\Test\AppData\other\a.txt",
            r"C:\Users\Test\AppData\workspace\..\secret.txt", // .. 逃逸
            r"D:\Users\Test\AppData\workspace\a.txt",          // 不同盘符
            r"\\?\C:\Users\Test\AppData\workspace2\a.txt",
            r"C:\Users\Test\AppData", // 父目录不是子目录
        ] {
            assert!(!starts_with_equivalent(Path::new(p), ws), "{p} 应在 workspace 外");
        }
        assert!(!starts_with_equivalent(
            Path::new(r"\\server\share\ws-evil\a.txt"),
            Path::new(r"\\server\share\ws")
        ));
        assert!(!starts_with_equivalent(
            Path::new(r"\\other\share\ws\a.txt"),
            Path::new(r"\\server\share\ws")
        ));
    }

    #[cfg(not(windows))]
    #[test]
    fn equivalent_prefix_posix_case_sensitive() {
        assert!(starts_with_equivalent(
            Path::new("/tmp/ws/a.txt"),
            Path::new("/tmp/ws")
        ));
        assert!(!starts_with_equivalent(
            Path::new("/tmp/WS/a.txt"),
            Path::new("/tmp/ws")
        ));
        assert!(!starts_with_equivalent(
            Path::new("/tmp/ws-evil/a.txt"),
            Path::new("/tmp/ws")
        ));
    }

    #[test]
    fn outside_error_never_shows_verbatim_prefix() {
        let root = TempDir::new("verbatim-err");
        let ws = sandbox(PermissionMode::Workspace, &root);
        let err = ws.outside(Path::new(r"\\?\C:\Users\Test\secret.txt"));
        let text = err.to_string();
        assert!(!text.contains(r"\\?\"), "错误信息不露 verbatim 前缀：{text}");
        assert!(text.contains(r"C:\Users\Test\secret.txt"), "{text}");
        assert_eq!(display_path(Path::new(r"\\?\UNC\s\share\a")), r"\\s\share\a");
    }

    // 以下两测自 tests/windows-workspace-paths.mjs 纯字符串段迁入
    // （该段已删，JS 只留假旧 core 集成 + UI 静态口径）。
    #[test]
    fn relativize_to_workspace_windows_unc_posix() {
        const WS: &str = r"C:\Users\Test\AppData\Roaming\MemChain\workspace";
        let rel = |p: &str| relativize_to_workspace(p, WS);
        assert_eq!(rel(r"C:\Users\Test\AppData\Roaming\MemChain\workspace\attachments\a.txt"), "attachments/a.txt");
        assert_eq!(rel("C:/Users/Test/AppData/Roaming/MemChain/workspace/a.txt"), "a.txt");
        assert_eq!(rel(r"\\?\C:\Users\Test\AppData\Roaming\MemChain\workspace\a.txt"), "a.txt");
        // 大小写不同转相对且保留原大小写
        assert_eq!(rel(r"c:\users\test\appdata\roaming\memchain\workspace\Sub\A.txt"), "Sub/A.txt");
        // workspace 本身转 .（不能空串，旧 core 会回退绝对路径）
        assert_eq!(rel(WS), ".");
        assert_eq!(rel(&format!(r"{WS}\")), ".");
        assert_eq!(rel("c:/users/test/appdata/roaming/memchain/workspace"), ".");
        assert_eq!(rel(&format!(r"{WS}\sub\..\a.txt")), "a.txt");
        // 同前缀兄弟目录 / workspace 外 / .. 逃逸不转相对，原样交权限判定
        assert!(rel(r"C:\Users\Test\AppData\Roaming\MemChain\workspace-evil\a.txt").starts_with("C:"));
        assert_eq!(rel(r"C:\Users\Test\Documents\a.txt"), r"C:\Users\Test\Documents\a.txt");
        assert!(rel(&format!(r"{WS}\..\secret.txt")).starts_with("C:"));
        // 相对路径原样
        assert_eq!(rel("sub/a.txt"), "sub/a.txt");
        assert_eq!(rel(r"..\secret.txt"), r"..\secret.txt");
        const UNC: &str = r"\\server\share\ws";
        assert_eq!(relativize_to_workspace(r"\\?\UNC\server\share\ws\a.txt", UNC), "a.txt");
        assert_eq!(relativize_to_workspace("//server/share/ws/a.txt", UNC), "a.txt");
        assert_eq!(relativize_to_workspace(r"\\SERVER\SHARE\ws\a.txt", UNC), "a.txt");
        assert!(relativize_to_workspace(r"\\server\other\ws\a.txt", UNC).starts_with(r"\\"));
        // POSIX 在内转相对、大小写敏感（非 Windows 宿主）
        assert_eq!(relativize_to_workspace("/tmp/ws/a.txt", "/tmp/ws"), "a.txt");
        assert_eq!(relativize_to_workspace("/tmp/ws", "/tmp/ws"), ".");
        #[cfg(not(windows))]
        assert_eq!(relativize_to_workspace("/tmp/WS/a.txt", "/tmp/ws"), "/tmp/WS/a.txt");
        // 盘符根 workspace
        assert_eq!(relativize_to_workspace(r"C:\a.txt", r"C:\"), "a.txt");
        assert_eq!(relativize_to_workspace("", WS), "");
    }

    #[test]
    fn scrub_verbatim_text_strips_embedded_prefixes() {
        assert_eq!(
            scrub_verbatim_text(r"只能访问工作区：\\?\C:\Users\Test\workspace（拒绝：\\?\UNC\s\share\a）"),
            r"只能访问工作区：C:\Users\Test\workspace（拒绝：\\s\share\a）"
        );
        assert_eq!(scrub_verbatim_text("//?/C:/x 与 //?/unc/s/share/y"), "C:/x 与 //s/share/y");
        // 不可安全还原的 Volume 形式与普通文本原样
        assert_eq!(scrub_verbatim_text(r"\\?\Volume{abc}\x"), r"\\?\Volume{abc}\x");
        assert_eq!(scrub_verbatim_text("中文路径/文件.txt"), "中文路径/文件.txt");
    }

    #[cfg(windows)]
    #[test]
    fn workspace_accepts_plain_and_verbatim_absolute_inside() {
        let root = TempDir::new("win-abs");
        let ws = sandbox(PermissionMode::Workspace, &root);
        // workspace() 已是普通形式；普通绝对与 verbatim 绝对都放行
        let plain = ws.workspace().join("plain.txt");
        assert!(!plain.to_string_lossy().starts_with(r"\\?\"));
        ws.write_file(&plain, "ok").unwrap();
        let verbatim = PathBuf::from(format!(r"\\?\{}", plain.display()));
        assert_eq!(ws.read_file(&verbatim).unwrap(), "ok");
        // workspace 本身（默认 cwd/path 形式）放行
        assert!(ws.resolve(ws.workspace(), true).is_ok());
    }
}
