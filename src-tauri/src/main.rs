// 忆链 MemChain 桌面壳：窗口 + 托盘 + sidecar 监管。界面在软件窗口内运行，不经浏览器。
// 启动流程（0.3.6 修复 \\?\ 扩展路径致 Node EISDIR；0.3.5 修复白屏）：窗口先开本地启动页，sidecar 在后台线程异步启动，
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
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::webview::PageLoadEvent;
use tauri::{LogicalSize, Manager, WindowEvent};

const PORT: u16 = 17890;
// sidecar 先监听、journal 恢复期间 health 回 starting，壳等
// 恢复完成才导航；恢复预算 120s，壳等待须盖住正常恢复，
// 不能 25s 就杀树重试让恢复永远完不成
const HEALTH_WAIT: Duration = Duration::from_secs(90);
const MAX_ATTEMPTS: u32 = 3;

struct Sidecar(Mutex<Option<Child>>);
static SUPERVISING: AtomicBool = AtomicBool::new(false);
static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);
/// 最近一次启动页状态：eval 可能赶在 loading.html 脚本就绪前发出而丢失，
/// 页面加载完成时靠它重发（尤其是资源缺失类快速失败的错误+重试按钮）。
static LAST_STATUS: Mutex<Option<(String, bool)>> = Mutex::new(None);
/// 看门狗判定无响应的连续失败次数（每 3 秒一轮）：忙碌中的 sidecar
/// 偶发 health 超时不误杀；子进程已退出则不等次数、立即拉起。
// 6 轮×3s：sidecar health 已是缓存快答，连续 ~18s 无应答
// 才判真死；旧 3 轮在 core 长任务堵 health 时误杀整树，
// Rust 记忆引擎断连、更新 tick 一并被杀（0.4.27 实机）
const WATCHDOG_FAIL_LIMIT: u32 = 6;
/// 启动日志轮转阈值，避免 sidecar 输出无限追加。
const LOG_ROTATE_BYTES: u64 = 2 * 1024 * 1024;

fn shutting_down() -> bool {
    SHUTTING_DOWN.load(Ordering::SeqCst)
}
/// 本次壳实例令牌：health 必须回显它，防止把旧残留进程/别的服务误认成自己的 sidecar。
fn instance_token() -> &'static str {
    static TOKEN: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    TOKEN.get_or_init(|| {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        format!("mc-{}-{ts}", std::process::id())
    })
}

/// 剥离 Windows 扩展路径前缀（dunce 化）。
/// Tauri resource_dir() 在 Windows 可能返回 `\\?\F:\...`，Node 24 对该形式
/// 入口脚本做 realpathSync 时会误解析盘符报 EISDIR lstat 'F:' 并退出。
/// 传给子进程（node/server/core/data/workspace）与写日志的路径一律先剥离：
/// `\\?\C:\...` -> `C:\...`，`\\?\UNC\server\share\...` -> `\\server\share\...`。
fn dunce_path(path: PathBuf) -> PathBuf {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest.to_string())
    } else {
        path
    }
}

fn log_path(app: &tauri::AppHandle) -> PathBuf {
    dunce_path(
        app.path()
            .app_data_dir()
            .map(|d| d.join("logs").join("startup.log"))
            .unwrap_or_else(|_| PathBuf::from("memchain-startup.log")),
    )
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

fn should_rotate_log(size: u64) -> bool {
    size >= LOG_ROTATE_BYTES
}

/// 壳启动时轮转过大的启动日志（只保留一份 .1），sidecar 尚未启动、无句柄冲突。
fn rotate_log(app: &tauri::AppHandle) {
    let path = log_path(app);
    if let Ok(meta) = std::fs::metadata(&path) {
        if should_rotate_log(meta.len()) {
            let _ = std::fs::rename(&path, path.with_extension("log.1"));
        }
    }
}

/// 把状态 eval 到启动页（不写日志；页面未就绪时靠 LAST_STATUS 在加载完成后重发）。
fn eval_status(app: &tauri::AppHandle, msg: &str, is_error: bool) {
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

/// 把状态显示到启动页（窗口已开，主线程不阻塞）。
fn show_status(app: &tauri::AppHandle, msg: &str, is_error: bool) {
    if let Ok(mut last) = LAST_STATUS.lock() {
        *last = Some((msg.to_string(), is_error));
    }
    log_line(app, msg);
    eval_status(app, msg, is_error);
}

/// 显示并聚焦主窗口（托盘/单实例共用）：最小化状态必须先 unminimize，
/// 只 show+focus 在 Windows 上可能仍停留在任务栏不还原。
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// 窗口尺寸适配工作区：初始 1440×900 在 1366×768 等小屏上会溢出，
/// 右上角圆点落到屏幕外。超过工作区 96% 时等比内收（不低于最小尺寸）。
fn clamp_window_size(
    cur: (f64, f64),
    work_area: (f64, f64),
    min: (f64, f64),
) -> Option<(f64, f64)> {
    let max = (work_area.0 * 0.96, work_area.1 * 0.96);
    if cur.0 <= max.0 && cur.1 <= max.1 {
        return None;
    }
    Some((cur.0.min(max.0).max(min.0), cur.1.min(max.1).max(min.1)))
}

fn fit_window_to_monitor(app: &tauri::AppHandle) {
    let Some(w) = app.get_webview_window("main") else {
        return;
    };
    let monitor = w
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| w.primary_monitor().ok().flatten());
    if let (Some(m), Ok(outer)) = (monitor, w.outer_size()) {
        let scale = m.scale_factor().max(0.1);
        let work = m.work_area().size;
        let cur = (outer.width as f64 / scale, outer.height as f64 / scale);
        let area = (work.width as f64 / scale, work.height as f64 / scale);
        if let Some((width, height)) = clamp_window_size(cur, area, (960.0, 640.0)) {
            let _ = w.set_size(LogicalSize::new(width, height));
        }
    }
    let _ = w.center();
}

fn health_body() -> Option<String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], PORT));
    let mut s = TcpStream::connect_timeout(&addr, Duration::from_millis(300)).ok()?;
    let _ = s.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = s.set_write_timeout(Some(Duration::from_millis(1500)));
    s.write_all(b"GET /api/health HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n")
        .ok()?;
    let mut buf = String::new();
    s.read_to_string(&mut buf).ok()?;
    Some(buf)
}

/// health 响应是否确属本次壳的 sidecar：状态行须为 200（不能只在正文里
/// 出现 " 200"），且回显本次实例令牌。
fn health_matches(body: &str, token: &str) -> bool {
    let status_line = body.lines().next().unwrap_or("");
    status_line.starts_with("HTTP/")
        && status_line.contains(" 200")
        && body.contains("\"app\":\"memchain\"")
        && !body.contains("\"starting\":true")
        && body.contains(token)
}

fn health_ok() -> bool {
    health_body()
        .map(|b| health_matches(&b, instance_token()))
        .unwrap_or(false)
}

/// 从 health 响应解析 pid（sidecar 自报 process.pid）。
fn parse_health_pid(body: &str) -> Option<u32> {
    let idx = body.find("\"pid\":")?;
    let rest = &body[idx + 6..];
    let digits: String = rest
        .chars()
        .skip_while(|c| !c.is_ascii_digit())
        .take_while(|c| c.is_ascii_digit())
        .collect();
    digits.parse().ok().filter(|&pid| pid > 0)
}

/// 端口上是旧忆链 sidecar 残留时返回其 pid：health 自报 app=memchain、
/// 实例令牌不是本次壳的、pid 不是壳自身。别的服务占端口绝不误杀。
fn stale_sidecar_pid(body: &str, own_token: &str, own_pid: u32) -> Option<u32> {
    let status_line = body.lines().next().unwrap_or("");
    if !status_line.starts_with("HTTP/")
        || !status_line.contains(" 200")
        || !body.contains("\"ok\":true")
        || !body.contains("\"app\":\"memchain\"")
    {
        return None;
    }
    if body.contains(own_token) {
        return None;
    }
    parse_health_pid(body).filter(|&pid| pid != own_pid)
}

fn kill_pid(pid: u32) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .creation_flags(CREATE_NO_WINDOW)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// 启动前自清理：端口被旧忆链 sidecar 残留占用时自动结束它，等端口释放。
/// 2026-12-22 实机：装新版后旧 node 残留占 17890，新 sidecar exit 4 起不来。
fn cleanup_stale_sidecar(app: &tauri::AppHandle) {
    if !port_occupied() || health_ok() {
        return;
    }
    let Some(body) = health_body() else {
        log_line(
            app,
            &format!("端口 {PORT} 被占用但 health 无应答（非忆链服务或已卡死），不自动结束"),
        );
        return;
    };
    let Some(pid) = stale_sidecar_pid(&body, instance_token(), std::process::id()) else {
        log_line(
            app,
            &format!("端口 {PORT} 被占用但不是忆链残留，不自动结束"),
        );
        return;
    };
    show_status(
        app,
        &format!("发现旧的忆链进程残留（pid {pid}）占用端口，正在自动清理…"),
        false,
    );
    kill_pid(pid);
    let deadline = Instant::now() + Duration::from_secs(3);
    while Instant::now() < deadline && port_occupied() {
        std::thread::sleep(Duration::from_millis(200));
    }
    if port_occupied() {
        // TERM/taskkill 没清掉再强杀一次（unix）
        #[cfg(not(windows))]
        {
            let _ = Command::new("kill")
                .args(["-KILL", &pid.to_string()])
                .status();
            std::thread::sleep(Duration::from_millis(500));
        }
        log_line(app, &format!("旧残留 pid {pid} 清理后端口仍被占用"));
    } else {
        log_line(app, &format!("旧残留 pid {pid} 已清理，端口 {PORT} 已释放"));
    }
}

/// 端口上是否有任何 HTTP 服务在应答（用于诊断旧进程残留占端口）。
fn port_occupied() -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], PORT));
    TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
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
    // resource_dir/app_data_dir 可能带 \\?\ 前缀，派生路径前先 dunce 化，
    // 保证 node/server/core/data/workspace 全部是普通路径。
    let res: PathBuf = dunce_path(
        app.path()
            .resource_dir()
            .map_err(|e| format!("找不到软件资源目录：{e}"))?,
    );
    let data_root = dunce_path(
        app.path()
            .app_data_dir()
            .map_err(|e| format!("找不到数据目录：{e}"))?,
    );
    // 数据目录预创建，避免 sidecar 因目录不存在起不来
    for sub in ["data", "workspace", "logs"] {
        std::fs::create_dir_all(data_root.join(sub))
            .map_err(|e| format!("无法创建数据目录 {}：{e}", data_root.join(sub).display()))?;
    }
    // 资源完整性校验（打包清单运行时兜底）：缺文件直接平实报错
    // 点名缺哪个，不白屏、不降级假装能用。清单须与 tauri.conf.json
    // bundle.resources 一致（CI 有打包清单断言防两边漂移）：
    // 终版审计曾报安装包漏打包 sidecar 模块，只查 server.mjs 查不出
    // 其 import 的模块缺失，node 会在启动时才崩。core 缺失同理：
    // 此前只记日志说「走降级路径」，实际业务全走 core、没有降级，
    // 界面能开但建房/对话全失败，比直接报错更误导。
    let frontend = res.join("frontend-dist").join("index.html");
    let server = res.join("sidecar").join("server.mjs");
    for (name, p) in [("界面文件", &frontend), ("本地服务", &server)] {
        if !p.exists() {
            return Err(format!(
                "软件文件不完整：缺{name}（{}）。请重新安装忆链。",
                p.display()
            ));
        }
    }
    if cfg!(windows) {
        // 仅打包版（Windows）硬校验；开发环境资源目录布局不同不拦
        let mut missing: Vec<String> = Vec::new();
        for module in [
            "super-board.mjs",
            "strategy.mjs",
            "efficiency.mjs",
            "failover.mjs",
            "narration.mjs",
            "innovation.mjs",
            "pipeline.mjs",
            "vision.mjs",
            "solution-gate.mjs",
            "keypoints.mjs",
            "package.json",
        ] {
            if !res.join("sidecar").join(module).exists() {
                missing.push(format!("sidecar/{module}"));
            }
        }
        if !res.join("core").join("memchain-core.exe").exists() {
            missing.push("core/memchain-core.exe".to_string());
        }
        if !missing.is_empty() {
            return Err(format!(
                "软件文件不完整：安装包缺 {}。请重新下载并重装最新版忆链安装包（覆盖安装，数据保留）。",
                missing.join("、")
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
                "警告：Rust 核心不存在（{}），开发环境业务接口将报核心未就绪",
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
        .env("MEMCHAIN_INSTANCE", instance_token())
        .env("MEMCHAIN_SUPERVISED", "1")
        // 壳版本真值：大改重装判定用（热更新抬 codeVersion 也掩盖不了）
        .env("MEMCHAIN_SHELL_VERSION", env!("CARGO_PKG_VERSION"))
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_err));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        // 独立进程组，kill_sidecar 才能整组结束（见 kill_tree）
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    if server.to_string_lossy().len() > 240 {
        log_line(
            app,
            "警告：安装路径很长（>240 字符），可能触发 Windows 长路径限制，建议装到较短路径。",
        );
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
    cmd.spawn().map_err(|e| format!("本地服务启动失败：{e}。内置运行时可能被杀毒软件拦截，请把忆链加入信任后重试，或重新安装忆链。"))
}

/// 结束进程树：sidecar 还拉着常驻 Rust 核心/用户命令子进程，只杀 node
/// 会留孤儿。Windows 用 taskkill /T；unix 靠 spawn 时的独立进程组整组 TERM。
fn kill_tree(pid: u32) {
    #[cfg(windows)]
    kill_pid(pid);
    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &format!("-{pid}")])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

fn kill_sidecar(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<Sidecar>() {
        if let Ok(mut guard) = state.0.lock() {
            if let Some(mut child) = guard.take() {
                // 已退出的子进程 pid 可能已被系统回收复用，不再按 pid 杀树
                if matches!(child.try_wait(), Ok(None)) {
                    kill_tree(child.id());
                }
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

/// 看门狗是否该重启 sidecar：子进程已退出立即拉起（热更新 exit 75 不等），
/// 只是 health 无响应则连续失败达上限才动手，避免忙碌时误杀。
fn watchdog_should_restart(consecutive_fails: u32, child_exited: bool) -> bool {
    child_exited || consecutive_fails >= WATCHDOG_FAIL_LIMIT
}

/// 后台监管：异步启动 + health 轮询（带超时）+ 有限重试；成功导航，失败窗口内报错。
/// 全程检查 shutting_down：启动/重启途中关窗或托盘退出后绝不再拉起 sidecar，
/// 否则壳退出后会留占端口的孤儿进程。
fn supervise(app: tauri::AppHandle) {
    if SUPERVISING.swap(true, Ordering::SeqCst) {
        return; // 已有监管线程在跑
    }
    std::thread::spawn(move || {
        let mut last_err = String::new();
        for attempt in 1..=MAX_ATTEMPTS {
            if shutting_down() {
                break;
            }
            if health_ok() {
                break; // 服务已在跑（重试场景）
            }
            last_err.clear();
            show_status(
                &app,
                &format!("正在启动本地服务…（第 {attempt}/{MAX_ATTEMPTS} 次）"),
                false,
            );
            kill_sidecar(&app);
            cleanup_stale_sidecar(&app);
            if shutting_down() {
                break;
            }
            match spawn_sidecar(&app) {
                Ok(child) => {
                    if let Ok(mut guard) = app.state::<Sidecar>().0.lock() {
                        *guard = Some(child);
                    }
                    if shutting_down() {
                        kill_sidecar(&app);
                        break;
                    }
                }
                Err(e) => {
                    // 不直接放弃：杀毒软件短暂锁 node.exe、日志被占用等
                    // 瞬时失败重试可恢复；资源真缺失时 3 次后照样报错。
                    last_err = e;
                    log_line(&app, &format!("第 {attempt} 次启动未成功：{last_err}"));
                    if attempt < MAX_ATTEMPTS {
                        std::thread::sleep(Duration::from_millis(800));
                    }
                    continue;
                }
            }
            let deadline = Instant::now() + HEALTH_WAIT;
            let mut ok = false;
            while Instant::now() < deadline {
                if shutting_down() {
                    break;
                }
                if health_ok() {
                    ok = true;
                    break;
                }
                if let Some(exited) = child_exited(&app) {
                    last_err = if port_occupied() {
                        format!("{exited}，且端口 {PORT} 被占用：旧残留自动清理未成功，请关掉所有忆链窗口后重新打开。")
                    } else {
                        format!("{exited}。请看启动日志里本地服务的报错。")
                    };
                    break;
                }
                std::thread::sleep(Duration::from_millis(250));
            }
            if ok {
                last_err.clear();
                break;
            }
            if shutting_down() {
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
        if shutting_down() {
            kill_sidecar(&app);
            SUPERVISING.store(false, Ordering::SeqCst);
            return;
        }
        if health_ok() {
            show_status(&app, "本地服务已就绪，正在打开忆链…", false);
            if let Some(w) = app.get_webview_window("main") {
                if let Ok(url) = format!("http://127.0.0.1:{PORT}/").parse() {
                    let _ = w.navigate(url);
                }
            }
            // 看门狗：运行中 sidecar 崩溃/热更新退出（exit 75）自动拉起，恢复后刷新页面
            let mut fails = 0u32;
            loop {
                std::thread::sleep(Duration::from_secs(3));
                if shutting_down() {
                    break; // 关窗/退出后看门狗不再复活 sidecar
                }
                if health_ok() {
                    fails = 0;
                    continue;
                }
                fails += 1;
                if !watchdog_should_restart(fails, child_exited(&app).is_some()) {
                    continue;
                }
                log_line(&app, "看门狗：本地服务无响应，尝试自动重启…");
                kill_sidecar(&app);
                cleanup_stale_sidecar(&app);
                let mut recovered = false;
                for _ in 0..MAX_ATTEMPTS {
                    if shutting_down() {
                        break;
                    }
                    match spawn_sidecar(&app) {
                        Ok(child) => {
                            if let Ok(mut guard) = app.state::<Sidecar>().0.lock() {
                                *guard = Some(child);
                            }
                            if shutting_down() {
                                kill_sidecar(&app);
                                break;
                            }
                        }
                        Err(e) => {
                            log_line(&app, &format!("看门狗重启失败：{e}"));
                            break;
                        }
                    }
                    let deadline = Instant::now() + HEALTH_WAIT;
                    while Instant::now() < deadline {
                        if shutting_down() {
                            break;
                        }
                        if health_ok() {
                            recovered = true;
                            break;
                        }
                        if child_exited(&app).is_some() {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(250));
                    }
                    if recovered || shutting_down() {
                        break;
                    }
                    kill_sidecar(&app);
                    std::thread::sleep(Duration::from_millis(800));
                }
                if shutting_down() {
                    kill_sidecar(&app);
                    break;
                }
                if recovered {
                    log_line(&app, "看门狗：本地服务已自动恢复，刷新界面");
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.eval("location.reload()");
                    }
                    fails = 0;
                } else {
                    fails = 0;
                    log_line(&app, "看门狗：自动重启未成功，15 秒后继续尝试");
                    std::thread::sleep(Duration::from_secs(15));
                }
            }
            SUPERVISING.store(false, Ordering::SeqCst);
        } else {
            SUPERVISING.store(false, Ordering::SeqCst);
            show_status(
                &app,
                &format!("忆链没能启动起来：{last_err} 点下面「重试启动」再试一次，还不行把这个画面截图发给维护者。"),
                true,
            );
        }
    });
}

/// retry_start 只允许本地启动页（tauri origin）与本地服务页调用：
/// 自定义命令默认不受 capability ACL 约束，窗口若被导航到外部站点，
/// 外部页面不应能触发本地服务重启。
fn retry_allowed_url(url: &str) -> bool {
    url.starts_with("tauri://")
        || url.starts_with("http://tauri.localhost/")
        || url.starts_with("https://tauri.localhost/")
        || url == format!("http://127.0.0.1:{PORT}")
        || url.starts_with(&format!("http://127.0.0.1:{PORT}/"))
}

#[tauri::command]
fn retry_start(app: tauri::AppHandle, window: tauri::WebviewWindow) {
    let allowed = window
        .url()
        .map(|u| retry_allowed_url(u.as_str()))
        .unwrap_or(false);
    if allowed {
        supervise(app);
    } else {
        log_line(&app, "已拒绝非本地页面调用 retry_start");
    }
}

/// 系统托盘：左键/双击恢复窗口，右键菜单显示/退出。
/// 托盘建不起来只记日志降级，绝不拖垮整个软件启动。
fn setup_tray(app: &tauri::App) {
    let build = |app: &tauri::App| -> tauri::Result<()> {
        let show = MenuItem::with_id(app, "show", "显示忆链", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
        let menu = Menu::with_items(app, &[&show, &quit])?;
        let mut builder = TrayIconBuilder::new()
            .menu(&menu)
            .tooltip("忆链 MemChain")
            .on_menu_event(|app, event| match event.id.as_ref() {
                "show" => show_main_window(app),
                "quit" => {
                    SHUTTING_DOWN.store(true, Ordering::SeqCst);
                    kill_sidecar(app);
                    app.exit(0);
                }
                _ => {}
            })
            .on_tray_icon_event(|tray, event| match event {
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
                | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                } => show_main_window(tray.app_handle()),
                _ => {}
            });
        if let Some(icon) = app.default_window_icon().cloned() {
            builder = builder.icon(icon);
        }
        builder.build(app)?;
        Ok(())
    };
    if let Err(e) = build(app) {
        log_line(
            app.handle(),
            &format!("系统托盘创建失败（不影响主窗口）：{e}"),
        );
    }
}

fn main() {
    tauri::Builder::default()
        // 单实例插件必须最先注册：第二次启动只唤起已有窗口（含最小化还原）
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .manage(Sidecar(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![retry_start])
        // 启动页加载完成后重发最近状态，补上 eval 赶在脚本就绪前丢失的那次
        .on_page_load(|webview, payload| {
            if payload.event() == PageLoadEvent::Finished
                && payload.url().path().ends_with("/loading.html")
            {
                if let Ok(last) = LAST_STATUS.lock() {
                    if let Some((msg, is_error)) = last.as_ref() {
                        eval_status(webview.app_handle(), msg, *is_error);
                    }
                }
            }
        })
        .setup(|app| {
            // 窗口先开本地启动页（tauri.conf.json url=loading.html），主线程不等待服务
            rotate_log(app.handle());
            fit_window_to_monitor(app.handle());
            log_line(
                app.handle(),
                "忆链壳启动，窗口先开启动页，sidecar 后台异步启动",
            );
            supervise(app.handle().clone());
            setup_tray(app);
            Ok(())
        })
        .on_window_event(|window, event| {
            if matches!(
                event,
                WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
            ) {
                SHUTTING_DOWN.store(true, Ordering::SeqCst);
                kill_sidecar(window.app_handle());
            }
        })
        .run(tauri::generate_context!())
        .expect("忆链 MemChain 启动失败");
}

#[cfg(test)]
mod tests {
    use super::{
        clamp_window_size, dunce_path, health_matches, parse_health_pid, retry_allowed_url,
        should_rotate_log, stale_sidecar_pid, watchdog_should_restart, LOG_ROTATE_BYTES,
    };
    use std::path::PathBuf;

    #[test]
    fn strips_extended_drive_prefix() {
        assert_eq!(
            dunce_path(PathBuf::from(
                r"\\?\F:\Users\Administrator\AppData\Local\忆链 MemChain\sidecar\server.mjs"
            )),
            PathBuf::from(r"F:\Users\Administrator\AppData\Local\忆链 MemChain\sidecar\server.mjs")
        );
    }

    #[test]
    fn strips_extended_unc_prefix() {
        assert_eq!(
            dunce_path(PathBuf::from(r"\\?\UNC\server\share\memchain\node.exe")),
            PathBuf::from(r"\\server\share\memchain\node.exe")
        );
    }

    #[test]
    fn detects_stale_sidecar_pid() {
        let body = "HTTP/1.1 200 OK\r\n\r\n{\"ok\":true,\"app\":\"memchain\",\"pid\":12345,\"instance\":\"mc-old\"}";
        assert_eq!(parse_health_pid(body), Some(12345));
        assert_eq!(stale_sidecar_pid(body, "mc-new", 999), Some(12345));
        // 本次实例不杀
        assert_eq!(stale_sidecar_pid(body, "mc-old", 999), None);
        // 壳自身 pid 不杀
        assert_eq!(stale_sidecar_pid(body, "mc-new", 12345), None);
        // 别的服务占端口不误杀
        let other = "HTTP/1.1 200 OK\r\n\r\n{\"app\":\"other\",\"pid\":777}";
        assert_eq!(stale_sidecar_pid(other, "mc-new", 999), None);
    }

    #[test]
    fn leaves_plain_paths_unchanged() {
        assert_eq!(
            dunce_path(PathBuf::from(r"C:\Users\A\AppData\Roaming\cn.memchain.app")),
            PathBuf::from(r"C:\Users\A\AppData\Roaming\cn.memchain.app")
        );
        assert_eq!(
            dunce_path(PathBuf::from("/home/user/memchain")),
            PathBuf::from("/home/user/memchain")
        );
    }
    #[test]
    fn health_requires_status_line_and_own_token() {
        let ok = "HTTP/1.1 200 OK\r\n\r\n{\"ok\":true,\"app\":\"memchain\",\"instance\":\"mc-1\"}";
        assert!(health_matches(ok, "mc-1"));
        assert!(!health_matches(ok, "mc-2"));
        // 正文里出现 " 200" 不能冒充状态行
        let fake =
            "HTTP/1.1 500 Err\r\n\r\n{\"app\":\"memchain\",\"instance\":\"mc-1\",\"x\":\" 200\"}";
        assert!(!health_matches(fake, "mc-1"));
    }

    #[test]
    fn stale_requires_ok_true() {
        let body =
            "HTTP/1.1 200 OK\r\n\r\n{\"app\":\"memchain\",\"pid\":4242,\"instance\":\"mc-old\"}";
        assert_eq!(stale_sidecar_pid(body, "mc-new", 999), None);
    }

    #[test]
    fn clamps_window_to_small_work_area() {
        // 1366×768 屏（工作区约 1366×728）：1440×900 必须内收，圆点不落屏外
        let got = clamp_window_size((1440.0, 900.0), (1366.0, 728.0), (960.0, 640.0)).unwrap();
        assert!(got.0 <= 1366.0 * 0.96 && got.1 <= 728.0 * 0.96);
        assert!(got.0 >= 960.0 && got.1 >= 640.0);
        // 大屏不改
        assert_eq!(
            clamp_window_size((1440.0, 900.0), (2560.0, 1400.0), (960.0, 640.0)),
            None
        );
    }

    #[test]
    fn watchdog_restart_decision() {
        assert!(watchdog_should_restart(0, true)); // 子进程已退出立即拉起
        assert!(!watchdog_should_restart(1, false));
        assert!(!watchdog_should_restart(5, false)); // 未达 6 轮上限不误杀
        assert!(watchdog_should_restart(6, false));
    }

    #[test]
    fn retry_only_from_local_pages() {
        assert!(retry_allowed_url("http://tauri.localhost/loading.html"));
        assert!(retry_allowed_url("tauri://localhost/loading.html"));
        assert!(retry_allowed_url("http://127.0.0.1:17890/"));
        assert!(!retry_allowed_url("https://example.com/"));
        assert!(!retry_allowed_url("http://127.0.0.1:9999/"));
        assert!(!retry_allowed_url("http://127.0.0.1:17890.evil.com/"));
    }

    #[test]
    fn log_rotation_threshold() {
        assert!(!should_rotate_log(LOG_ROTATE_BYTES - 1));
        assert!(should_rotate_log(LOG_ROTATE_BYTES));
    }
}
