// 忆链 MemChain 桌面壳：窗口 + 托盘 + sidecar 监管。界面在软件窗口内运行，不经浏览器。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Manager, WindowEvent};

const PORT: u16 = 17890;

struct Sidecar(Mutex<Option<Child>>);

fn wait_health() -> bool {
    for _ in 0..75 {
        if let Ok(mut s) = TcpStream::connect(("127.0.0.1", PORT)) {
            let _ = s.set_read_timeout(Some(Duration::from_millis(500)));
            let _ = s.write_all(b"GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n");
            let mut buf = String::new();
            if s.read_to_string(&mut buf).is_ok() && buf.contains("200") {
                return true;
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    false
}

fn spawn_sidecar(app: &tauri::AppHandle) -> Option<Child> {
    let res: PathBuf = app.path().resource_dir().ok()?;
    let server = res.join("sidecar").join("server.mjs");
    let data_dir = app.path().app_data_dir().ok()?;
    let bundled_node = res
        .join("node")
        .join(if cfg!(windows) { "node.exe" } else { "node" });
    let node: PathBuf = if bundled_node.exists() {
        bundled_node
    } else {
        PathBuf::from("node") // 回退系统 Node（开发环境）
    };
    Command::new(node)
        .arg(&server)
        .env("MEMCHAIN_PORT", PORT.to_string())
        .env("MEMCHAIN_DATA_DIR", data_dir.join("data"))
        .env("MEMCHAIN_WORKSPACE", data_dir.join("workspace"))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()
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

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .manage(Sidecar(Mutex::new(None)))
        .setup(|app| {
            let handle = app.handle().clone();
            if let Some(child) = spawn_sidecar(&handle) {
                if let Ok(mut guard) = handle.state::<Sidecar>().0.lock() {
                    *guard = Some(child);
                }
            }
            let _ = wait_health();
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
