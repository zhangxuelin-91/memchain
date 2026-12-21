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
//! 「workspace 内」判定是组件级 `starts_with`（`ws-evil` 不是 `ws` 的子目录），
//! 且先词法归一化 `.`/`..`，再把最深的已存在祖先 `canonicalize` 后复查，
//! 因此 `a/../../outside`、绝对路径、指向外部的符号链接都会被拦。

use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::error::{CoreError, CoreResult};

/// 直读文件大小上限，与 sidecar 一致（2MB）。
pub const MAX_READ_BYTES: u64 = 2_000_000;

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
        let workspace = fs::canonicalize(workspace)?;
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
        let normalized = normalize_lexically(&joined);
        if self.mode == PermissionMode::Workspace {
            // 先查词法结果（挡 .. 穿越与绝对路径），
            // 再查符号链接解析后的真实落点（挡链接逃逸）。
            if !normalized.starts_with(&self.workspace) {
                return Err(self.outside(&normalized));
            }
            let real = resolve_existing_ancestor(&normalized);
            if !real.starts_with(&self.workspace) {
                return Err(self.outside(&real));
            }
            // 返回真实落点：写文件时父目录创建/落盘都以它为准，避免链接绕行。
            return Ok(real);
        }
        Ok(normalized)
    }

    fn outside(&self, path: &Path) -> CoreError {
        CoreError::PathOutsideWorkspace {
            path: path.to_path_buf(),
            workspace: self.workspace.clone(),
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
                size: meta.map(|m| m.len()).unwrap_or(0),
            });
        }
        entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
        Ok(entries)
    }

    /// 读文件为字节（上限 [`MAX_READ_BYTES`]）。
    pub fn read_bytes(&self, path: &Path) -> CoreResult<Vec<u8>> {
        let p = self.resolve(path, false)?;
        let meta = fs::metadata(&p).map_err(|_| {
            CoreError::InvalidInput(format!("文件不存在或不是文件：{}", p.display()))
        })?;
        if meta.is_dir() {
            return Err(CoreError::InvalidInput(format!(
                "文件不存在或不是文件：{}",
                p.display()
            )));
        }
        if meta.len() > MAX_READ_BYTES {
            return Err(CoreError::TooLarge {
                path: p,
                size: meta.len(),
                limit: MAX_READ_BYTES,
            });
        }
        Ok(fs::read(&p)?)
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

/// 词法归一化：消解 `.` 与 `..`，不访问文件系统（目标可尚不存在）。
/// 根目录之上的 `..` 直接丢弃（与 `Path::canonicalize` 的落点一致）。
pub(crate) fn normalize_lexically(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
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
}
