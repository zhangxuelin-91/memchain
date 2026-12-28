//! 命令执行（权限档把关 + 超时 + 输出上限），语义对齐 sidecar `/api/exec`。
//!
//! 注意边界：这是 cwd 级 confinement，不是 OS 级沙箱——Workspace 档保证命令
//! 的工作目录在 workspace 内，但命令本身仍可通过绝对路径访问外部
//! （与 sidecar 现状一致）。真正的进程隔离需另接 OS 机制，不在本层假装做到。

use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::error::{CoreError, CoreResult};
use crate::sandbox::Sandbox;

/// 默认超时 30s，上限 600s（0.7.2：自动部署 apt/pip/
/// winget 常超 120s，上限放宽到 10 分钟，默认不变）。
pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(30);
pub const MAX_TIMEOUT: Duration = Duration::from_secs(600);
/// stdout/stderr 各自保留上限（字节），超出截断并标记（与 sidecar 一致）。
pub const MAX_OUTPUT_BYTES: usize = 200_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExecOutput {
    /// 退出码；被信号杀死/超时终止时为 `None`。
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    /// stdout 或 stderr 超过上限被截断。
    pub truncated: bool,
}

impl ExecOutput {
    pub fn success(&self) -> bool {
        self.code == Some(0) && !self.timed_out
    }
}


/// 0.7.3 危险/不可逆命令识别：删根目录/系统目录、格式化、
/// 关机、改注册表、磁盘工具等。view/workspace 档直接拦截
/// 并明示须切完全权限+对话确认；full 档放行但关键步骤
/// 常显。普通删工作区文件不误拦。
pub fn destructive_command(command: &str) -> bool {
    let c = command.to_lowercase();
    let pats = ["rm -rf /", "rm -rf ~", "rm -rf /*", "mkfs",
        "dd if=", "shutdown", "reboot", "diskpart", "format c:",
        "format d:", "reg delete", "bcdedit", "chmod -r 777 /",
        "chown -r", ":(){", "del /s /q c:\\", "rd /s /q c:\\",
        "remove-item -recurse -force c:\\", "cipher /w",
        "vssadmin delete", "wbadmin delete"];
    if pats.iter().any(|p| c.contains(p)) { return true; }
    // rm -rf 指向系统目录
    if c.contains("rm -rf") && ["/etc", "/usr", "/var", "/boot",
        "/sys", "/proc", "c:\\windows", "c:\\program"]
        .iter().any(|p| c.contains(p)) { return true; }
    false
}

impl Sandbox {
    /// 在沙箱权限下执行 shell 命令。
    ///
    /// - View 档直接拒绝（不 spawn 任何进程）。
    /// - Workspace 档：`cwd`（缺省 workspace 根）必须在 workspace 内。
    /// - Full 档：`cwd` 任意，缺省仍为 workspace 根。
    /// - `timeout` 缺省 30s、封顶 120s；超时杀进程并返回 `timed_out=true`。
    pub fn exec(
        &self,
        command: &str,
        cwd: Option<&Path>,
        timeout: Option<Duration>,
    ) -> CoreResult<ExecOutput> {
        if command.trim().is_empty() {
            return Err(CoreError::InvalidInput("缺 command".to_string()));
        }
        if !self.mode().allows_exec() {
            return Err(CoreError::PermissionDenied(
                "当前是「仅可查看」权限，不能执行命令".to_string(),
            ));
        }
        if destructive_command(command)
            && self.mode() != crate::sandbox::PermissionMode::Full {
            return Err(CoreError::PermissionDenied(
                "危险/不可逆命令已拦截：请先在对话里说明影响、用户确认后切「完全权限」再执行".to_string(),
            ));
        }
        // cwd 按「写」口径把关：Workspace 档限 workspace 内（含穿越/链接拦截）。
        let cwd = self.resolve(cwd.unwrap_or(Path::new("")), true)?;
        self.exec_resolved(command, &cwd, timeout)
    }

    /// 路由执行（0.7.2）：route=Wsl 且 Windows 宿主时经
    /// `wsl.exe -d <distro> --cd <cwd> -- bash -lc` 在 WSL
    /// 内跑（cwd 用 Windows 路径，wsl --cd 自动映射 /mnt）；
    /// 非 Windows 宿主 WSL 即本机 sh。权限档与 exec 同口径。
    pub fn exec_routed(
        &self,
        command: &str,
        cwd: Option<&Path>,
        timeout: Option<Duration>,
        route: crate::envdeploy::ShellRoute,
        wsl_distro: Option<&str>,
    ) -> CoreResult<ExecOutput> {
        if command.trim().is_empty() {
            return Err(CoreError::InvalidInput("缺 command".to_string()));
        }
        if !self.mode().allows_exec() {
            return Err(CoreError::PermissionDenied(
                "当前是「仅可查看」权限，不能执行命令".to_string(),
            ));
        }
        if destructive_command(command)
            && self.mode() != crate::sandbox::PermissionMode::Full {
            return Err(CoreError::PermissionDenied(
                "危险/不可逆命令已拦截：请先在对话里说明影响、用户确认后切「完全权限」再执行".to_string(),
            ));
        }
        let cwd = self.resolve(cwd.unwrap_or(Path::new("")), true)?;
        #[cfg(windows)]
        let effective = if route == crate::envdeploy::ShellRoute::Wsl {
            match wsl_distro {
                Some(d) => crate::envdeploy::wsl_wrap(
                    d,
                    Some(&cwd.to_string_lossy()),
                    command,
                ),
                None => command.to_string(),
            }
        } else {
            command.to_string()
        };
        #[cfg(not(windows))]
        let effective = {
            let _ = (route, wsl_distro);
            command.to_string()
        };
        self.exec_resolved(&effective, &cwd, timeout)
    }

    fn exec_resolved(
        &self,
        command: &str,
        cwd: &Path,
        timeout: Option<Duration>,
    ) -> CoreResult<ExecOutput> {
        let timeout = timeout.unwrap_or(DEFAULT_TIMEOUT).min(MAX_TIMEOUT);
        let mut cmd = shell_command(command);
        cmd.current_dir(&cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // unix 下自成进程组：超时可整组杀，否则 shell 的子进程攥着管道，
        // 读线程要等它自然结束才返回（sleep 10 实测卡满 10s）。
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        let mut child = cmd.spawn()?;

        // 双线程排空管道，避免子进程写满管道缓冲而死锁；只保留上限内字节。
        let out_thread = child.stdout.take().map(spawn_reader);
        let err_thread = child.stderr.take().map(spawn_reader);

        let deadline = Instant::now() + timeout;
        let mut timed_out = false;
        let status = loop {
            match child.try_wait()? {
                Some(status) => break Some(status),
                None => {
                    if Instant::now() >= deadline {
                        timed_out = true;
                        kill_tree(&mut child);
                        break child.wait().ok();
                    }
                    thread::sleep(Duration::from_millis(10));
                }
            }
        };

        let (stdout, out_trunc) = join_reader(out_thread);
        let (stderr, err_trunc) = join_reader(err_thread);
        Ok(ExecOutput {
            code: if timed_out {
                None
            } else {
                status.and_then(|s| s.code())
            },
            stdout,
            stderr: if timed_out {
                format!("{stderr}\n[超时已终止]")
            } else {
                stderr
            },
            timed_out,
            truncated: out_trunc || err_trunc,
        })
    }
}

#[cfg(windows)]
fn shell_command(command: &str) -> Command {
    let mut cmd = Command::new("cmd");
    cmd.arg("/C").arg(command);
    cmd
}

#[cfg(not(windows))]
fn shell_command(command: &str) -> Command {
    let mut cmd = Command::new("sh");
    cmd.arg("-c").arg(command);
    cmd
}

/// 超时杀整棵进程树（零依赖：借系统 kill/taskkill，失败再退回杀直系子进程）。
#[cfg(unix)]
fn kill_tree(child: &mut std::process::Child) {
    // 注意形态：util-linux kill 的 `-KILL -<pgid>` 解析有歧义、信号送不到，
    // 必须 `-s KILL -- -<pgid>`（本机实测）。
    let pgid = format!("-{}", child.id());
    let _ = Command::new("kill")
        .args(["-s", "KILL", "--", &pgid])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
}

#[cfg(windows)]
fn kill_tree(child: &mut std::process::Child) {
    let _ = Command::new("taskkill")
        .args(["/T", "/F", "/PID", &child.id().to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    let _ = child.kill();
}

/// 读到 EOF，保留前 [`MAX_OUTPUT_BYTES`] 字节，余下排空丢弃并标记截断。
fn spawn_reader<R: Read + Send + 'static>(mut pipe: R) -> thread::JoinHandle<(Vec<u8>, bool)> {
    thread::spawn(move || {
        let mut kept = Vec::new();
        let mut truncated = false;
        let mut buf = [0u8; 8192];
        loop {
            match pipe.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let room = MAX_OUTPUT_BYTES.saturating_sub(kept.len());
                    if n <= room {
                        kept.extend_from_slice(&buf[..n]);
                    } else {
                        kept.extend_from_slice(&buf[..room]);
                        truncated = true;
                    }
                }
            }
        }
        (kept, truncated)
    })
}

fn join_reader(handle: Option<thread::JoinHandle<(Vec<u8>, bool)>>) -> (String, bool) {
    match handle {
        Some(h) => match h.join() {
            Ok((bytes, truncated)) => (String::from_utf8_lossy(&bytes).into_owned(), truncated),
            Err(_) => (String::new(), false),
        },
        None => (String::new(), false),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use crate::sandbox::test_util::TempDir;
    use crate::sandbox::PermissionMode;

    use super::*;

    fn sandbox(mode: PermissionMode, root: &TempDir) -> Sandbox {
        Sandbox::new(mode, root.path().join("workspace")).unwrap()
    }

    #[cfg(windows)]
    const ECHO_HELLO: &str = "echo hello";
    #[cfg(not(windows))]
    const ECHO_HELLO: &str = "printf hello";

    #[test]
    fn view_denies_exec_without_spawning() {
        let root = TempDir::new("exec-view");
        let view = sandbox(PermissionMode::View, &root);
        // 若真 spawn 了，这条命令会在 workspace 里留文件——用它证明未执行。
        let err = view.exec("printf x > spawned.txt", None, None).unwrap_err();
        assert!(matches!(err, CoreError::PermissionDenied(_)), "{err}");
        assert!(!root.path().join("workspace/spawned.txt").exists());
    }

    #[test]
    fn workspace_exec_runs_inside_and_reports_output_and_code() {
        let root = TempDir::new("exec-ws");
        let ws = sandbox(PermissionMode::Workspace, &root);
        let out = ws.exec(ECHO_HELLO, None, None).unwrap();
        assert!(out.success(), "{out:?}");
        assert_eq!(out.stdout.trim(), "hello");
        assert!(!out.timed_out && !out.truncated);

        #[cfg(not(windows))]
        {
            let out = ws.exec("printf err >&2; exit 3", None, None).unwrap();
            assert_eq!(out.code, Some(3));
            assert_eq!(out.stderr.trim(), "err");
            assert!(!out.success());
        }
    }

    #[test]
    fn workspace_exec_blocks_cwd_outside_and_traversal() {
        let root = TempDir::new("exec-cwd");
        let ws = sandbox(PermissionMode::Workspace, &root);
        for cwd in [PathBuf::from(".."), root.path().to_path_buf()] {
            let err = ws.exec(ECHO_HELLO, Some(&cwd), None).unwrap_err();
            assert!(
                matches!(err, CoreError::PathOutsideWorkspace { .. }),
                "cwd={} 应被拦截，实际：{err}",
                cwd.display()
            );
        }
        // workspace 内子目录 cwd 放行（需先存在）
        std::fs::create_dir_all(ws.workspace().join("sub")).unwrap();
        let out = ws.exec(ECHO_HELLO, Some(Path::new("sub")), None).unwrap();
        assert!(out.success());
    }

    #[test]
    fn full_exec_allows_cwd_outside() {
        let root = TempDir::new("exec-full");
        let full = sandbox(PermissionMode::Full, &root);
        let out = full.exec(ECHO_HELLO, Some(root.path()), None).unwrap();
        assert!(out.success(), "{out:?}");
        assert_eq!(out.stdout.trim(), "hello");
    }

    #[test]
    fn exec_rejects_empty_command() {
        let root = TempDir::new("exec-empty");
        let ws = sandbox(PermissionMode::Workspace, &root);
        assert!(matches!(
            ws.exec("  ", None, None).unwrap_err(),
            CoreError::InvalidInput(_)
        ));
    }

    #[cfg(not(windows))]
    #[test]
    fn exec_timeout_kills_and_marks() {
        let root = TempDir::new("exec-timeout");
        let ws = sandbox(PermissionMode::Workspace, &root);
        let started = Instant::now();
        let out = ws
            .exec("sleep 10", None, Some(Duration::from_millis(200)))
            .unwrap();
        assert!(out.timed_out, "{out:?}");
        assert_eq!(out.code, None);
        assert!(out.stderr.contains("超时已终止"));
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "超时后应迅速返回"
        );
    }

    #[test]
    fn destructive_guard_073() {
        assert!(super::destructive_command("rm -rf /"));
        assert!(super::destructive_command("shutdown /s /t 0"));
        assert!(!super::destructive_command("rm -rf ./build"));
        assert!(!super::destructive_command("pip install requests"));
        let root = TempDir::new("exec-danger");
        let ws = sandbox(PermissionMode::Workspace, &root);
        assert!(ws.exec("rm -rf /", None, None).is_err(),
            "workspace 档危险命令须拦截");
    }

    #[cfg(not(windows))]
    #[test]
    fn exec_output_is_capped_and_marked_truncated() {
        let root = TempDir::new("exec-cap");
        let ws = sandbox(PermissionMode::Workspace, &root);
        // 输出约 300KB > 200KB 上限
        let out = ws
            .exec(
                "head -c 300000 /dev/zero | tr '\\0' 'x'",
                None,
                Some(Duration::from_secs(10)),
            )
            .unwrap();
        assert!(out.truncated, "应标记截断");
        assert_eq!(out.stdout.len(), MAX_OUTPUT_BYTES);
    }
}
