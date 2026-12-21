//! 核心层统一错误类型。

use std::fmt;
use std::io;
use std::path::PathBuf;

#[derive(Debug)]
pub enum CoreError {
    /// 当前权限档不允许该操作（如「仅可查看」写文件/执行命令）。
    PermissionDenied(String),
    /// 「工作区内修改」档下路径落在 workspace 之外（含 `..` 穿越、绝对路径、符号链接逃逸）。
    PathOutsideWorkspace { path: PathBuf, workspace: PathBuf },
    /// 入参不合法（空命令、未知权限档名、目标是目录等）。
    InvalidInput(String),
    /// 文件超过直读上限。
    TooLarge {
        path: PathBuf,
        size: u64,
        limit: u64,
    },
    /// 底层 IO 错误。
    Io(io::Error),
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CoreError::PermissionDenied(msg) => write!(f, "{msg}"),
            CoreError::PathOutsideWorkspace { path, workspace } => write!(
                f,
                "当前是「工作区内修改」权限，只能访问工作区：{}（拒绝：{}）",
                workspace.display(),
                path.display()
            ),
            CoreError::InvalidInput(msg) => write!(f, "{msg}"),
            CoreError::TooLarge { path, size, limit } => write!(
                f,
                "文件超过直读上限：{}（{size} 字节 > {limit} 字节）",
                path.display()
            ),
            CoreError::Io(e) => write!(f, "IO 错误：{e}"),
        }
    }
}

impl std::error::Error for CoreError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            CoreError::Io(e) => Some(e),
            _ => None,
        }
    }
}

impl From<io::Error> for CoreError {
    fn from(e: io::Error) -> Self {
        CoreError::Io(e)
    }
}

pub type CoreResult<T> = Result<T, CoreError>;
