// 忆链 MemChain 桌面壳：窗口 + 托盘 + sidecar 监管。界面在软件窗口内运行，不经浏览器。
// 启动流程（0.3.5 修复白屏）：窗口先开本地启动页，sidecar 在后台线程异步启动，
// 主线程绝不等待；health 带超时轮询，成功后导航到本地服务，失败在窗口内平实报错+重试。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Manager, WindowEvent};

const PORT: u16 = 17890;
const HEALTH_WAIT: Duration = Duration::from_secs(25);
const MAX_ATTEMPTS: u32 = 3;

struct Sidecar(Mutex<Option<Child>>);
static SUPERVISING: AtomicBool = AtomicBool::new(false);

fn log_path(app: &tauri::AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .map(|d| d.join("logs").join("startup.log"))
        .unwrap_or_else(|_| PathBuf::from("memchain-startup.log"))
}

fn log_line(app: &tauri::AppHandle, msg: &str) {
    let path = log_path(app);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(f, "[{ts}] {msg}");
    }
}

/// 把状态显示到启动页（窗口已开，主线程不阻塞）。
fn show_status(app: &tauri::AppHandle, msg: &str, is_error: bool) {
    log_line(app, msg);
    if let Some(w) = app.get_webview_window("main") {
        let js = format!(
            "window.__mcStatus && window.__mcStatus({}, {}, {});",
            serde_json::to_string(msg).unwrap_or_else(|_| "\"\"".into()),
            is_error,
            serde_json::to_string(&log_path(app).to_string_lossy().to_string())
                .unwrap_or_else(|_| "\"\"".into()),
        );
        let _ = w.eval(&js);
    }
}

fn health_ok() -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], PORT));
    if let Ok(mut s) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) {
        let _ = s.set_read_timeout(Some(Duration::from_millis(600)));
        let _ = s.set_write_timeout(Some(Duration::from_millis(600)));
        if s.write_all(b"GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
            .is_ok()
        {
            let mut buf = String::new();
            if s.read_to_string(&mut buf).is_ok() {
                return buf.contains(" 200") && buf.contains("memchain");
            }
        }
    }
    false
}

fn child_exited(app: &tauri::AppHandle) -> Option<String> {
    let state = app.try_state::<Sidecar>()?;
    let mut guard = state.0.lock().ok()?;
    let child = guard.as_mut()?;
    match child.try_wait() {
        Ok(Some(status)) => Some(format!("本地服务进程已退出（{status}）")),
        _ => None,
    }
}

fn spawn_sidecar(app: &tauri::AppHandle) -> Result<Child, String> {
    let res: PathBuf = app
        .path()
        .resource_dir()
        .map_err(|e| format!("找不到软件资源目录：{e}"))?;
    let data_root = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("找不到数据目录：{e}"))?;
    // 数据目录预创建，避免 sidecar 因目录不存在起不来
    for sub in ["data", "workspace", "logs"] {
        std::fs::create_dir_all(data_root.join(sub))
            .map_err(|e| format!("无法创建数据目录 {}：{e}", data_root.join(sub).display()))?;
    }
    // 资源完整性校验：缺文件直接平实报错，不白屏
    let frontend = res.join("frontend").join("index.html");
    let server = res.join("sidecar").join("server.mjs");
    for (name, p) in [("界面文件", &frontend), ("本地服务", &server)] {
        if !p.exists() {
            return Err(format!(
                "软件文件不完整：缺{name}（{}）。请重新安装忆链。",
                p.display()
            ));
        }
    }
    let bundled_node = res
        .join("node")
        .join(if cfg!(windows) { "node.exe" } else { "node" });
    let node: PathBuf = if bundled_node.exists() {
        bundled_node
    } else if cfg!(windows) {
        return Err(format!(
            "软件文件不完整：缺内置运行时（{}）。请重新安装忆链。",
            bundled_node.display()
        ));
    } else {
        PathBuf::from("node") // 开发环境回退系统 Node
    };
    let core = res.join("core").join(if cfg!(windows) {
        "memchain-core.exe"
    } else {
        "memchain-core"
    });
    if !core.exists() {
        log_line(
            app,
            &format!(
                "警告：Rust 核心不存在（{}），文件/执行将走降级路径",
                core.display()
            ),
        );
    }
    // sidecar 输出进启动日志，不再吞错误
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path(app))
        .map_err(|e| format!("无法打开启动日志：{e}"))?;
    let log_err = log_file
        .try_clone()
        .map_err(|e| format!("无法打开启动日志：{e}"))?;

    let mut cmd = Command::new(&node);
    cmd.arg(&server)
        .env("MEMCHAIN_PORT", PORT.to_string())
        .env("MEMCHAIN_DATA_DIR", data_root.join("data"))
        .env("MEMCHAIN_WORKSPACE", data_root.join("workspace"))
        .env("MEMCHAIN_CORE_BIN", &core)
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_err));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    log_line(
        app,
        &format!(
            "启动 sidecar：node={} server={} data={}",
            node.display(),
            server.display(),
            data_root.display()
        ),
    );
    cmd.spawn()
        .map_err(|e| format!("本地服务启动失败：{e}。请看启动日志，或重新安装忆链。"))
}

fn kill_sidecar(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<Sidecar>() {
        if let Ok(mut guard) = state.0.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

/// 后台监管：异步启动 + health 轮询（带超时）+ 有限重试；成功导航，失败窗口内报错。
fn supervise(app: tauri::AppHandle) {
    if SUPERVISING.swap(true, Ordering::SeqCst) {
        return; // 已有监管线程在跑
    }
    std::thread::spawn(move || {
        let mut last_err = String::new();
        for attempt in 1..=MAX_ATTEMPTS {
            if health_ok() {
                break; // 服务已在跑（重试场景）
            }
            show_status(
                &app,
                &format!("正在启动本地服务…（第 {attempt}/{MAX_ATTEMPTS} 次）"),
                false,
            );
            kill_sidecar(&app);
            match spawn_sidecar(&app) {
                Ok(child) => {
                    if let Ok(mut guard) = app.state::<Sidecar>().0.lock() {
                        *guard = Some(child);
                    }
                }
                Err(e) => {
                    last_err = e;
                    break; // 资源缺失类错误重试无用，直接报错
                }
            }
            let deadline = Instant::now() + HEALTH_WAIT;
            let mut ok = false;
            while Instant::now() < deadline {
                if health_ok() {
                    ok = true;
                    break;
                }
                if let Some(exited) = child_exited(&app) {
                    last_err = format!("{exited}。请看启动日志里本地服务的报错。");
                    break;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            if ok {
                last_err.clear();
                break;
            }
            if last_err.is_empty() {
                last_err = format!(
                    "本地服务 {} 秒内没有响应（端口 {PORT} 可能被占用）。",
                    HEALTH_WAIT.as_secs()
                );
            }
            log_line(&app, &format!("第 {attempt} 次启动未成功：{last_err}"));
            if attempt < MAX_ATTEMPTS {
                std::thread::sleep(Duration::from_millis(800));
            }
        }
        SUPERVISING.store(false, Ordering::SeqCst);
        if health_ok() {
            show_status(&app, "本地服务已就绪，正在打开忆链…", false);
            if let Some(w) = app.get_webview_window("main") {
                if let Ok(url) = format!("http://127.0.0.1:{PORT}/").parse() {
                    let _ = w.navigate(url);
                }
            }
        } else {
            show_status(
                &app,
                &format!("忆链没能启动起来：{last_err} 点下面「重试启动」再试一次，还不行把这个画面截图发给维护者。"),
                true,
            );
        }
    });
}

#[tauri::command]
fn retry_start(app: tauri::AppHandle) {
    supervise(app);
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .manage(Sidecar(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![retry_start])
        .setup(|app| {
            // 窗口先开本地启动页（tauri.conf.json url=loading.html），主线程不等待服务
            log_line(
                app.handle(),
                "忆链壳启动，窗口先开启动页，sidecar 后台异步启动",
            );
            supervise(app.handle().clone());
            // 系统托盘：显示 / 退出
            let show = MenuItem::with_id(app, "show", "显示忆链", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().cloned().expect("icon"))
                .menu(&menu)
                .tooltip("忆链 MemChain")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    "quit" => {
                        kill_sidecar(app);
                        app.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { .. } = event {
                kill_sidecar(window.app_handle());
            }
        })
        .run(tauri::generate_context!())
        .expect("忆链 MemChain 启动失败");
}
