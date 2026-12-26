//! 团队局域网队长地址 · 真 sidecar 段（由
//! tests/team-lan-address.mjs 的 C 段等价迁移，3 项 + 局域网
//! 门禁 5 项条件断言，逐项一致不弱化）：lan-address 形状/
//! 实际端口/查不到 ipconfig 指引，非本机请求门禁（只放行
//! team join/pull/push，其余 403；非回环 TCP 不可达时如实 SKIP
//! 打印，同原 JS 分支）。
//!
//! 无法等价迁移、保留 JS 的部分（如实说明，不弱化不断言）：
//! tests/team-lan-address.mjs 的 A 段（sidecar [lan] 纯逻辑
//! 镜像 6 项：rankLanAddresses/isVirtualAdapterName/
//! isLoopbackRemote/isLanAllowedRequest）与 B 段（app
//! api.ts normalizeCaptainUrl 镜像同表 + teamLanAddress
//! 客户端契约 + 坏队长地址本机拦截，共 3 项）被测对象就是
//! sidecar JS 镜像与前端 TS 本身：原 JS 抽 [lan] 段真跑、
//! 用 app 的 tsc 编译 api.ts 后打桩 fetch 真跑。Rust 里测
//! memchain-team lan 原版或复刻一份测的都是副本、不是镜像
//! 本身（镜像漂移正是这批断言要抓的），把 JS harness 嵌进
//! Rust 字符串则是换皮 JS、属注水。故 A/B 段保留在原 JS
//! 文件，C 段已从 JS 删除（由本文件覆盖，避免双份维护）。
//!
//! 差异仅 hermetic 化（断言面不变，同 sidecar_http.rs /
//! contracts.rs 先例）：sidecar 拷进临时沙盒作 appRoot
//! （原直跑仓库 sidecar/server.mjs，数据/工作区本就是临时
//! 目录）；health.core 用本次 cargo 构建的 core 二进制
//! （MEMCHAIN_CORE_BIN）；子进程 env_clear 只留 PATH/HOME
//! 等必需项（防宿主 MEMCHAIN_* 污染）；本机非回环 IPv4 用
//! UDP socket connect（不发包）取主地址，代替 Node
//! networkInterfaces 首个非 internal IPv4（std 无网卡枚举
//! API；门禁断言只依赖 remoteAddress 非回环，口径不变，
//! 无路由/回环时走同一 SKIP 分支）。端口原 JS 已是动态
//! 分配，保持。无 node 的机器上跳过并打印原因（sidecar
//! 本体是 Node 程序）。

mod common;

use common::TempDir;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

fn node_available() -> bool {
    Command::new("node")
        .arg("--version")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

struct Resp {
    status: u16,
    body: String,
}

impl Resp {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }
}

/// 最小 HTTP/1.1 客户端：Connection: close 读到 EOF，支持
/// content-length 与 chunked（按字节解 chunk）。连接与读
/// 超时同原 JS 的 AbortSignal.timeout 口径，超时/连不上回
/// None（原 JS fetch 抛错分支）。
fn http(
    host: IpAddr,
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&str>,
    timeout: Duration,
) -> Option<Resp> {
    let mut stream = TcpStream::connect_timeout(&SocketAddr::new(host, port), timeout).ok()?;
    stream.set_read_timeout(Some(timeout)).ok()?;
    let mut req =
        format!("{method} {path} HTTP/1.1\r\nhost: {host}:{port}\r\nconnection: close\r\n");
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if let Some(body) = body {
        req.push_str(&format!("content-length: {}\r\n", body.len()));
    }
    req.push_str("\r\n");
    if let Some(body) = body {
        req.push_str(body);
    }
    stream.write_all(req.as_bytes()).ok()?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).ok()?;
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&raw[..split]).to_string();
    let mut body = raw[split + 4..].to_vec();
    let mut lines = head.lines();
    let status: u16 = lines.next()?.split_whitespace().nth(1)?.parse().ok()?;
    let chunked = lines
        .any(|l| l.to_ascii_lowercase().starts_with("transfer-encoding:") && l.contains("chunked"));
    if chunked {
        let mut decoded = Vec::new();
        let mut rest: &[u8] = &body;
        loop {
            let eol = rest.windows(2).position(|w| w == b"\r\n")?;
            let size =
                usize::from_str_radix(std::str::from_utf8(&rest[..eol]).ok()?.trim(), 16).ok()?;
            if size == 0 {
                break;
            }
            decoded.extend_from_slice(rest.get(eol + 2..eol + 2 + size)?);
            rest = rest.get(eol + 2 + size + 2..)?;
        }
        body = decoded;
    }
    Some(Resp {
        status,
        body: String::from_utf8_lossy(&body).to_string(),
    })
}

struct Sidecar {
    child: Child,
}

impl Sidecar {
    /// sidecar 拷进 root/app 作沙盒 appRoot，data/ws 临时目录，
    /// 关更新定时器（同原 JS MEMCHAIN_DISABLE_UPDATE=1）。
    fn start(root: &Path, port: u16) -> Sidecar {
        let repo = repo_root();
        let app = root.join("app");
        std::fs::create_dir_all(app.join("sidecar")).unwrap();
        // sidecar 是多文件模块（server.mjs import
        // ./super-board.mjs）：只拷 server.mjs 时 node
        // 启动即 ERR_MODULE_NOT_FOUND，lan-address 永远
        // 连不上（第3轮实测）。同目录 .mjs 全拷。
        for entry in std::fs::read_dir(repo.join("sidecar")).unwrap() {
            let entry = entry.unwrap();
            let name = entry.file_name();
            if name.to_string_lossy().ends_with(".mjs") {
                std::fs::copy(entry.path(), app.join("sidecar").join(&name))
                    .unwrap();
            }
        }
        let mut cmd = Command::new("node");
        cmd.arg(app.join("sidecar/server.mjs"))
            .current_dir(&app)
            // 环境隔离：不继承宿主 MEMCHAIN_*，只留必需项
            .env_clear()
            .env("MEMCHAIN_PORT", port.to_string())
            .env("MEMCHAIN_DATA_DIR", root.join("data"))
            .env("MEMCHAIN_WORKSPACE", root.join("ws"))
            .env("MEMCHAIN_DISABLE_UPDATE", "1")
            .env("MEMCHAIN_CORE_BIN", env!("CARGO_BIN_EXE_memchain-core"))
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        for k in [
            "PATH",
            "HOME",
            "TMPDIR",
            "TEMP",
            "TMP",
            "SystemRoot",
            "USERPROFILE",
        ] {
            if let Ok(v) = std::env::var(k) {
                cmd.env(k, v);
            }
        }
        let child = cmd.spawn().expect("起 sidecar 子进程");
        Sidecar { child }
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// 原 JS privateRe 的等价判定：http://私有 IPv4:端口，
/// 私有段 192.168/16、10/8、172.16/12。
fn is_private_ipv4_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("http://") else {
        return false;
    };
    let Some((ip, port)) = rest.rsplit_once(':') else {
        return false;
    };
    if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let Ok(ip) = ip.parse::<Ipv4Addr>() else {
        return false;
    };
    let o = ip.octets();
    (o[0] == 192 && o[1] == 168) || o[0] == 10 || (o[0] == 172 && (16..=31).contains(&o[1]))
}

/// 本机非回环 IPv4：UDP connect 不发包、只让内核选源地址。
/// 无默认路由或选出回环/未指定地址时回 None（走 SKIP 分支）。
fn lan_ip() -> Option<IpAddr> {
    let sock = UdpSocket::bind("0.0.0.0:0").ok()?;
    sock.connect("8.8.8.8:80").ok()?;
    let ip = sock.local_addr().ok()?.ip();
    if ip.is_loopback() || ip.is_unspecified() {
        None
    } else {
        Some(ip)
    }
}

#[test]
fn team_lan_address_and_gate() {
    if !node_available() {
        eprintln!("跳过 team_lan_address_and_gate：未找到 node");
        return;
    }
    let root = TempDir::new("team-lan");
    let port = free_port();
    let _srv = Sidecar::start(root.path(), port);
    let loopback = IpAddr::V4(Ipv4Addr::LOCALHOST);

    // 本机可达：原 JS 80 次 × 150ms 轮询、单次 2s 超时
    let mut info = Value::Null;
    for _ in 0..80 {
        if let Some(r) = http(
            loopback,
            port,
            "GET",
            "/api/team/lan-address",
            &[],
            None,
            Duration::from_secs(2),
        ) {
            if (200..300).contains(&r.status) {
                info = r.json();
                break;
            }
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    assert!(
        info["ok"] == Value::Bool(true),
        "GET /api/team/lan-address 本机可达 :: {info}"
    );

    let urls: Vec<&str> = info["urls"]
        .as_array()
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let addresses = info["addresses"].as_array().cloned().unwrap_or_default();
    assert!(
        info["port"].as_u64() == Some(port as u64)
            && urls
                .iter()
                .all(|u| is_private_ipv4_url(u) && u.ends_with(&format!(":{port}")))
            && addresses
                .iter()
                .all(|a| a["url"].as_str().is_some_and(|u| urls.contains(&u))),
        "urls 全是私有 IPv4 且带实际端口 :: {info}"
    );
    let hint = info["hint"].as_str().unwrap_or("");
    assert!(
        if !urls.is_empty() {
            hint.is_empty()
        } else {
            hint.contains("ipconfig") && hint.contains(&port.to_string())
        },
        "查不到时 hint 给 ipconfig 指引（有地址时 hint 为空） :: {hint}"
    );

    // 非本机视角：用本机非回环 IPv4 连自己，remoteAddress 非回环。
    // 某些沙箱 VM 拦截非回环 TCP（连本机 LAN IP 也被策略挡），
    // 那时门禁集成测如实 SKIP，纯逻辑判定已在保留的 JS A 段验过。
    let lan = lan_ip();
    let lan_reachable = lan.is_some_and(|ip| {
        http(
            ip,
            port,
            "GET",
            "/api/health",
            &[],
            None,
            Duration::from_secs(5),
        )
        .is_some()
    });
    if !lan_reachable {
        eprintln!(
            "SKIP  非回环 TCP 不可达（沙箱策略/无 LAN IP），局域网门禁集成测跳过（纯逻辑已验）"
        );
        return;
    }
    let lan = lan.unwrap();
    let t5 = Duration::from_secs(5);

    let health = http(lan, port, "GET", "/api/health", &[], None, t5).expect("health 应有响应");
    let health_body = health.json();
    assert!(
        health.status == 403 && health_body["reason"] == "lan_forbidden",
        "局域网请求 health 被门禁 403 :: status={} {health_body}",
        health.status
    );
    let sessions =
        http(lan, port, "GET", "/api/sessions", &[], None, t5).expect("sessions 应有响应");
    assert_eq!(
        sessions.status, 403,
        "局域网请求 sessions 被门禁 403 :: status={}",
        sessions.status
    );
    let lan_addr = http(lan, port, "GET", "/api/team/lan-address", &[], None, t5)
        .expect("lan-address 应有响应");
    assert_eq!(
        lan_addr.status, 403,
        "局域网请求 lan-address 被门禁 403 :: status={}",
        lan_addr.status
    );
    let pull = http(
        lan,
        port,
        "GET",
        "/api/team/pull?code=000000&since=0",
        &[],
        None,
        t5,
    )
    .expect("team pull 应有响应");
    let pull_body = pull.json();
    assert!(
        pull_body["reason"] != "lan_forbidden",
        "局域网 team pull 放行到 core（邀请码把关，非门禁 403） :: status={} {pull_body}",
        pull.status
    );
    let join_body = json!({ "code": "000000", "memberId": "lan-test" }).to_string();
    let join = http(
        lan,
        port,
        "POST",
        "/api/team/join",
        &[
            ("content-type", "application/json"),
            ("x-memchain-client", "1"),
        ],
        Some(&join_body),
        t5,
    )
    .expect("team join 应有响应");
    let join_resp = join.json();
    assert!(
        join_resp["reason"] != "lan_forbidden",
        "局域网 team join 放行到 core（邀请码把关，非门禁 403） :: status={} {join_resp}",
        join.status
    );
}
