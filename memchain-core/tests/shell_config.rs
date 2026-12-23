//! 忆链 MemChain 壳配置校验（本机无 Windows/GTK 时的静态验证层）。
//! 由 src-tauri/tests/shell-config-check.mjs 等价迁移：src-tauri
//! 不在 workspace 且依赖 GTK/WebView2，测试放 memchain-core
//! （workspace 内、无 GTK 依赖）读 src-tauri 配置文件断言，
//! `cargo test -p memchain-core --test shell_config` 本机可跑。
//! 覆盖：窗口圆点/八向缩放/拖拽的 capability 授权完整性、
//! 远程源、tauri.conf 窗口属性、单实例/托盘/看门狗/残留清理
//! 的壳代码不变量、NSIS hooks。真机行为（圆点点击、缩放手感、
//! 托盘、安装覆盖）仍须 Windows/CI 验证，本测试不冒充真机结论。
//!
//! 与原 mjs 的差异（React 默认界面后原脚本已失效：读不存在的
//! frontend/index.html 直接 ENOENT、frontendDist 断言停在旧值）：
//! 主界面断言对象换为现状真源——frontendDist=../frontend-dist、
//! 资源含 frontend-dist/ 与 frontend/loading.html、窗口命令与
//! 圆点/缩放方向扫 app/src/lib/window.ts、
//! app/src/components/TrafficLights.tsx、app/src/App.tsx 加
//! frontend/loading.html；React 圆点顺序为黄/黑（max，原绿点
//! 黑白化）/红，启动页仍黄绿红。其余断言逐项同原 mjs。

use serde_json::Value;
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

fn read(rel: &str) -> String {
    let path = repo_root().join(rel);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("读 {} 失败：{e}", path.display()))
}

fn read_json(rel: &str) -> Value {
    serde_json::from_str(&read(rel)).unwrap_or_else(|e| panic!("解析 {rel} 失败：{e}"))
}

/// 扫 `prefix<标识符>` 形态的全部标识符（原 mjs 正则
/// `plugin:window|([a-z_]+)` / `data-win="([a-z_]+)"` /
/// `winAct('([a-z_]+)'` 的等价手工扫描，不引 regex 依赖）。
fn scan_idents(text: &str, prefix: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(i) = rest.find(prefix) {
        let tail = &rest[i + prefix.len()..];
        let ident: String = tail
            .chars()
            .take_while(|c| c.is_ascii_lowercase() || *c == '_')
            .collect();
        if !ident.is_empty() {
            out.push(ident);
        }
        rest = tail;
    }
    out
}

/// 扫 `mc-dot <颜色>` 的出现顺序（原 mjs
/// /mc-dot (yellow|green|red)/g，React 版绿点改名 max 一并认）。
fn dot_order(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(i) = rest.find("mc-dot ") {
        let tail = &rest[i + "mc-dot ".len()..];
        let color: String = tail
            .chars()
            .take_while(|c| c.is_ascii_lowercase())
            .collect();
        if ["yellow", "green", "red", "max"].contains(&color.as_str()) {
            out.push(color);
        }
        rest = tail;
    }
    out
}

#[test]
fn window_config_and_resources() {
    let conf = read_json("src-tauri/tauri.conf.json");
    let shell_dir = repo_root().join("src-tauri");

    // 窗口配置：无边框 + 圆点/缩放所需能力显式开启
    let win = conf["app"]["windows"]
        .as_array()
        .expect("app.windows 应为数组")
        .iter()
        .find(|w| w["label"] == "main")
        .expect("主窗口 label=main 应存在");
    assert_eq!(
        win["decorations"],
        Value::Bool(false),
        "decorations=false（自绘黄绿红圆点）"
    );
    for k in [
        "resizable",
        "maximizable",
        "minimizable",
        "closable",
        "focus",
        "center",
        "shadow",
    ] {
        assert_eq!(win[k], Value::Bool(true), "窗口 {k}=true");
    }
    assert_eq!(win["url"], "loading.html", "启动页 url=loading.html");
    assert!(
        win["minWidth"].as_f64().unwrap_or(0.0) >= 800.0
            && win["minHeight"].as_f64().unwrap_or(0.0) >= 500.0,
        "minWidth/minHeight 已设"
    );
    assert_eq!(
        conf["app"]["withGlobalTauri"],
        Value::Bool(true),
        "withGlobalTauri=true（前端 __TAURI__）"
    );
    assert_eq!(
        conf["build"]["frontendDist"], "../frontend-dist",
        "frontendDist 指向 ../frontend-dist（React 构建产物）"
    );

    // 资源完整性：打包清单与源文件对应
    let res = conf["bundle"]["resources"]
        .as_object()
        .expect("bundle.resources 应为对象");
    for key in [
        "../frontend-dist/",
        "../frontend/loading.html",
        "../sidecar/server.mjs",
        "../sidecar/package.json",
    ] {
        assert!(res.contains_key(key), "资源清单含 {key}");
        assert!(shell_dir.join(key).exists(), "资源源文件存在 {key}");
    }
    // frontendDist 目录里须真有入口与启动页（空目录打包必白屏）
    for name in ["index.html", "loading.html"] {
        assert!(
            shell_dir.join("../frontend-dist").join(name).exists(),
            "frontend-dist/{name} 存在"
        );
    }
    assert_eq!(res["node/node.exe"], "node/node.exe", "资源含内置 node.exe");
    assert!(
        res.values().any(|v| v == "core/memchain-core.exe"),
        "资源含 Rust 核心 exe"
    );
    let hooks = conf["bundle"]["windows"]["nsis"]["installerHooks"]
        .as_str()
        .expect("NSIS installerHooks 应为字符串");
    assert!(shell_dir.join(hooks).exists(), "NSIS hooks 路径存在");
}

#[test]
fn capabilities_and_frontend_window_commands() {
    let cap = read_json("src-tauri/capabilities/default.json");
    assert_eq!(
        cap["windows"],
        serde_json::json!(["main"]),
        "capability 只作用于 main 窗口"
    );
    assert_eq!(
        cap["remote"]["urls"],
        serde_json::json!(["http://127.0.0.1:17890/*"]),
        "远程源精确为 http://127.0.0.1:17890/*"
    );
    let perms: BTreeSet<&str> = cap["permissions"]
        .as_array()
        .expect("permissions 应为数组")
        .iter()
        .filter_map(|p| p.as_str())
        .collect();
    for p in [
        "core:default",
        "core:window:allow-close",                 // 红：关闭
        "core:window:allow-minimize",              // 黄：最小化
        "core:window:allow-toggle-maximize",       // 绿：最大化/还原
        "core:window:allow-start-dragging",        // 顶栏拖拽
        "core:window:allow-start-resize-dragging", // 八向缩放
    ] {
        assert!(perms.contains(p), "权限 {p}");
    }
    // 顶栏双击前端自有 toggle_maximize 与拖拽脚本
    // internal_toggle_maximize 双放行会互相抵消，壳侧必须 deny
    // 后者（deny 优先于 core:default 的 allow）
    assert!(
        perms.contains("core:window:deny-internal-toggle-maximize"),
        "deny-internal-toggle-maximize（防双击双重 toggle）"
    );
    assert!(
        !perms
            .iter()
            .any(|p| p.contains("allow-all") || p.ends_with(":all") || p.contains('*')),
        "无过宽权限（allow-all/default 之外无通配）"
    );

    // 前端实际 invoke 的窗口命令必须全部有对应权限。扫描对象为
    // 现状真源：启动页（data-win + plugin:window| 拼接）与 React
    // 窗口层（window.ts 的 plugin:window| 字面量、TrafficLights
    // 的 winAct 动作、App 顶栏拖拽区）。
    let loading = read("frontend/loading.html");
    let window_ts = read("app/src/lib/window.ts");
    let traffic = read("app/src/components/TrafficLights.tsx");
    let app_tsx = read("app/src/App.tsx");
    let mut used: BTreeSet<String> = BTreeSet::new();
    for text in [&loading, &window_ts] {
        used.extend(scan_idents(text, "plugin:window|"));
    }
    used.extend(scan_idents(&loading, "data-win=\""));
    used.extend(scan_idents(&traffic, "winAct('"));
    if loading.contains("data-tauri-drag-region") || app_tsx.contains("data-tauri-drag-region") {
        used.insert("start_dragging".to_string());
    }
    assert!(
        used.len() >= 4,
        "前端确有窗口命令调用（扫描非空）：{used:?}"
    );
    let cmd_to_perm = [
        ("close", "core:window:allow-close"),
        ("minimize", "core:window:allow-minimize"),
        ("toggle_maximize", "core:window:allow-toggle-maximize"),
        (
            "start_resize_dragging",
            "core:window:allow-start-resize-dragging",
        ),
        ("start_dragging", "core:window:allow-start-dragging"),
    ];
    for cmd in &used {
        let perm = cmd_to_perm
            .iter()
            .find(|(c, _)| c == cmd)
            .map(|(_, p)| *p)
            .unwrap_or_else(|| panic!("前端命令 {cmd} 未映射权限"));
        assert!(perms.contains(perm), "前端命令 {cmd} 有权限 {perm}");
    }

    // 圆点顺序与动作：启动页黄最小化、绿最大化、红关闭；
    // React 主界面黄/黑（max）/红（绿点黑白化，动作不变）
    assert_eq!(
        dot_order(&loading)[..3],
        ["yellow", "green", "red"],
        "loading 圆点顺序黄绿红"
    );
    assert_eq!(
        dot_order(&traffic)[..3],
        ["yellow", "max", "red"],
        "index（React TrafficLights）圆点顺序黄黑红"
    );
    // 八向缩放方向齐全且为 Tauri ResizeDirection 枚举名
    for d in [
        "North",
        "South",
        "West",
        "East",
        "NorthWest",
        "NorthEast",
        "SouthWest",
        "SouthEast",
    ] {
        assert!(app_tsx.contains(&format!("'{d}'")), "缩放方向 {d}");
    }
}

#[test]
fn shell_code_invariants() {
    let main = read("src-tauri/src/main.rs");
    let pos = |needle: &str| {
        main.find(needle)
            .unwrap_or_else(|| panic!("壳代码应含 {needle}"))
    };
    assert!(
        pos("tauri_plugin_single_instance::init") < pos(".manage("),
        "单实例插件最先注册"
    );
    // show_main_window 先 unminimize 再 show 再 set_focus
    let show_fn = &main[pos("fn show_main_window")..];
    let order: Vec<usize> = ["unminimize()", "show()", "set_focus()"]
        .iter()
        .map(|n| {
            show_fn
                .find(n)
                .unwrap_or_else(|| panic!("show_main_window 应含 {n}"))
        })
        .collect();
    assert!(
        order[0] < order[1] && order[1] < order[2],
        "show_main_window 先 unminimize"
    );
    assert!(
        main.contains("TrayIconEvent::Click") && main.contains("TrayIconEvent::DoubleClick"),
        "托盘左键/双击恢复窗口"
    );
    assert!(
        main.contains("系统托盘创建失败（不影响主窗口）"),
        "托盘创建失败只降级不拖垮启动"
    );
    assert!(
        main.contains("WindowEvent::Destroyed"),
        "关窗与 Destroyed 都杀 sidecar"
    );
    assert!(main.contains("\"/T\""), "kill 进程树（taskkill /T）");
    assert!(
        main.contains("stale_sidecar_pid") && main.contains("\"\\\"app\\\":\\\"memchain\\\"\""),
        "残留清理只杀自报 memchain 的 pid"
    );
    assert!(
        main.contains("health_matches") && main.contains("instance_token()"),
        "health 校验实例令牌"
    );
    assert!(
        main.contains("WATCHDOG_FAIL_LIMIT: u32 = 3") && main.contains("watchdog_should_restart"),
        "看门狗失败上限为 3 且子进程退出立即拉起"
    );
    assert!(
        main.matches("shutting_down()").count() >= 8,
        "监管/看门狗全程查 shutting_down（关窗后不复活）"
    );
    assert!(
        main.contains("on_page_load") && main.contains("LAST_STATUS"),
        "启动页状态加载完成重发（on_page_load）"
    );
    assert!(main.contains("retry_allowed_url"), "retry_start 来源校验");
    assert!(
        main.contains("clamp_window_size") && main.contains("work_area"),
        "窗口适配小屏工作区"
    );
    assert!(
        main.contains("const PORT: u16 = 17890"),
        "端口常量 17890 与 capability 一致"
    );
    assert!(main.contains("rotate_log"), "启动日志轮转");
}

#[test]
fn nsis_hooks() {
    let hooks = read("src-tauri/windows/hooks.nsh");
    assert!(hooks.contains("NSIS_HOOK_PREINSTALL"), "安装前 hook");
    assert!(hooks.contains("NSIS_HOOK_PREUNINSTALL"), "卸载前 hook");
    assert!(
        hooks.contains("'$INSTDIR\\' + [char]92") || hooks.contains("'$INSTDIR' + [char]92"),
        "只杀 $INSTDIR\\ 下进程（尾随分隔符防同前缀误杀）"
    );
    assert!(hooks.contains("Start-Sleep"), "杀后轮询等待退出");
}
