//! 局域网队长地址纯逻辑：本机网卡地址分类排序 + 成员填写的
//! 队长机地址规范化。真值在本模块，core op `team.lanAddress`
//! 调用分类排序；前端 `api.ts` 的 `normalizeCaptainUrl` 是同规则
//! 镜像（前端够不到 Rust，改规则两处同步）。sidecar 只读网卡
//! 喂 core，旧 core 无此 op 时本地最小兜底（不排序）。
//!
//! 分类口径：只认 RFC1918 私有 IPv4（192.168/16、172.16/12、
//! 10/8）；回环（127/8）、链路本地（169.254/16）、CGNAT
//! （100.64/10，如 Tailscale）、公网地址与 IPv6 一律不算局域网
//! 队长地址——成员连的是同一 WiFi 下的队长机，混进这些只会
//! 让成员填错连不上。虚拟网卡（VMware/WSL/Hyper-V/Docker/VPN
//! 等）地址成员的电脑路由不到，降权排在物理网卡之后但不删：
//! 队长只剩虚拟网卡时仍如实列出并标注，由界面提示优先用
//! WLAN/以太网那个。

/// sidecar 默认端口（壳固定 17890）：成员只填 IP 没填端口时补它。
pub const DEFAULT_CAPTAIN_PORT: u16 = 17890;

/// 一条网卡地址记录，字段对齐 Node `os.networkInterfaces()` 的
/// 条目（sidecar 原样喂进来，分类只看这四项）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LanInterfaceAddr {
    pub name: String,
    pub address: String,
    /// Node 口径 "IPv4"/"IPv6"（老版本数字 4/6 也认）。
    pub family: String,
    pub internal: bool,
}

/// 排序后的一个可用队长地址（界面展示/复制用）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LanAddress {
    pub name: String,
    pub address: String,
    /// `http://<address>:<实际端口>`，成员原样填入即可。
    pub url: String,
    /// 虚拟网卡地址（成员多半连不上，界面标注备选）。
    pub virtual_adapter: bool,
}

/// 严格点分四段解析：四段纯数字、无前导零、每段 0..=255。
/// Node 给的地址本就是规范形，严格解析只为把畸形输入挡在
/// 分类之外（"192.168.1"、"192.168.01.5" 这类不猜）。
fn parse_ipv4(s: &str) -> Option<[u8; 4]> {
    let mut out = [0u8; 4];
    let mut parts = s.split('.');
    for slot in out.iter_mut() {
        let part = parts.next()?;
        if part.is_empty()
            || part.len() > 3
            || !part.bytes().all(|b| b.is_ascii_digit())
            || (part.len() > 1 && part.starts_with('0'))
        {
            return None;
        }
        *slot = part.parse().ok()?;
    }
    if parts.next().is_some() {
        return None;
    }
    Some(out)
}

/// RFC1918 私有 IPv4 判定（回环/链路本地/CGNAT/公网全 false）。
pub fn is_private_ipv4(address: &str) -> bool {
    match parse_ipv4(address) {
        Some([10, ..]) => true,
        Some([172, b, ..]) => (16..=31).contains(&b),
        Some([192, 168, ..]) => true,
        _ => false,
    }
}

/// 排序用网段档位：家用/校园 WiFi 多为 192.168 先行，其次
/// 172.16/12（手机热点、企业网），10/8 最后。非私有回 None。
fn range_rank(octets: [u8; 4]) -> Option<u8> {
    match octets {
        [192, 168, ..] => Some(0),
        [172, b, ..] if (16..=31).contains(&b) => Some(1),
        [10, ..] => Some(2),
        _ => None,
    }
}

/// 虚拟网卡名判定（降权不删除）：成员的电脑路由不到队长机
/// 虚拟网卡的网段（VMware NAT、WSL、Docker、VPN 隧道等），
/// 这类地址排到物理网卡之后。长关键词子串匹配，短词
/// （tun/tap/vpn/meta）按分词等值匹配防误伤物理网卡名。
pub fn is_virtual_adapter_name(name: &str) -> bool {
    let lower = name.to_lowercase();
    const CONTAINS: &[&str] = &[
        "vmware",
        "virtualbox",
        "vbox",
        "hyper-v",
        "vethernet",
        "veth",
        "docker",
        "wsl",
        "virtual",
        "loopback",
        "tailscale",
        "zerotier",
        "hamachi",
        "parallels",
        "qemu",
        "kvm",
        "vmnet",
        "bluetooth",
        "蓝牙",
        "虚拟",
        "clash",
        "mihomo",
        "sing-box",
        "wireguard",
        "openvpn",
        "anyconnect",
        "globalprotect",
        "forticlient",
        "host-only",
        "host only",
        "网桥",
    ];
    if CONTAINS.iter().any(|k| lower.contains(k)) {
        return true;
    }
    const TOKENS: &[&str] = &["tun", "tap", "vpn", "meta", "utun", "ppp", "wg"];
    lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|t| TOKENS.contains(&t))
}

/// 物理网卡名加分档：WLAN/Wi-Fi/以太网/本地连接这类明确是
/// 真网卡的名字排在同档未知名字之前。
fn physical_name_rank(name: &str) -> u8 {
    let lower = name.to_lowercase();
    const PHYSICAL: &[&str] = &[
        "wlan",
        "wi-fi",
        "wifi",
        "ethernet",
        "以太网",
        "本地连接",
        "无线",
    ];
    if PHYSICAL.iter().any(|k| lower.contains(k)) {
        0
    } else {
        1
    }
}

/// 网卡地址清单 → 可发给成员的队长地址（已排序、去重）。
/// 排序键：物理网卡在前 → 网段档位 → 真网卡名 → 网卡名 →
/// IP 数值（全序确定，sidecar 镜像同键同序）。同一 IP 多块
/// 网卡重复出现只留排序最靠前那条（名字最可信）。
pub fn rank_lan_addresses(entries: &[LanInterfaceAddr], port: u16) -> Vec<LanAddress> {
    // 端口 0 拼出的 url 成员必然连不上：调用方没拿到实际
    // 监听端口时回退默认端口，与 normalize 口径一致。
    let port = if port == 0 { DEFAULT_CAPTAIN_PORT } else { port };
    let mut ranked: Vec<((u8, u8, u8, String, u32), LanAddress)> = Vec::new();
    for e in entries {
        if e.internal || !(e.family == "IPv4" || e.family == "4") {
            continue;
        }
        let Some(octets) = parse_ipv4(&e.address) else {
            continue;
        };
        let Some(rank) = range_rank(octets) else {
            continue;
        };
        let virtual_adapter = is_virtual_adapter_name(&e.name);
        let key = (
            u8::from(virtual_adapter),
            rank,
            physical_name_rank(&e.name),
            e.name.to_lowercase(),
            u32::from_be_bytes(octets),
        );
        ranked.push((
            key,
            LanAddress {
                name: e.name.clone(),
                address: e.address.clone(),
                url: format!("http://{}:{}", e.address, port),
                virtual_adapter,
            },
        ));
    }
    ranked.sort_by(|a, b| a.0.cmp(&b.0));
    let mut out: Vec<LanAddress> = Vec::new();
    for (_, addr) in ranked {
        if !out.iter().any(|a: &LanAddress| a.address == addr.address) {
            out.push(addr);
        }
    }
    out
}

/// 成员填写的队长机地址规范化（原 TeamPanel join 内联逻辑
/// 迁入并收紧，前端 `normalizeCaptainUrl` 同规则镜像）：
/// - 只填 `192.168.1.5:17890` 自动补 `http://`；只填 IP 没
///   端口补默认端口 17890（https 没端口不补，走 443 代理口径）；
/// - 尾斜杠与路径/查询一律剥到 origin（粘了完整链接也能连，
///   旧逻辑保留路径会拼出 `/path/api/team/...` 必连不上）；
/// - scheme 只认 http/https（大小写不敏感，输出小写），
///   带账号密码（`user:pass@`）、含空白、端口越界、主机
///   含非法字符一律 None，由界面人话提示重填。
pub fn normalize_captain_url(input: &str) -> Option<String> {
    let s = input.trim();
    if s.is_empty() || s.chars().any(char::is_whitespace) {
        return None;
    }
    let (scheme, rest) = match s.split_once("://") {
        Some((sch, rest)) => {
            let sch = sch.to_ascii_lowercase();
            if sch != "http" && sch != "https" {
                return None;
            }
            (sch, rest)
        }
        None => ("http".to_string(), s),
    };
    let authority = rest
        .split(['/', '?', '#'])
        .next()
        .filter(|a| !a.is_empty())?;
    if authority.contains('@') {
        return None;
    }
    let (host, port_str) = if let Some(after_bracket) = authority.strip_prefix('[') {
        let (inside, tail) = after_bracket.split_once(']')?;
        if inside.is_empty()
            || !inside
                .chars()
                .all(|c| c.is_ascii_hexdigit() || c == ':' || c == '.')
        {
            return None;
        }
        let port = match tail.strip_prefix(':') {
            Some(p) => Some(p),
            None if tail.is_empty() => None,
            None => return None,
        };
        (format!("[{}]", inside.to_ascii_lowercase()), port)
    } else {
        let mut split = authority.splitn(2, ':');
        let host = split.next().unwrap_or("");
        let port = split.next();
        if port.is_some_and(|p| p.contains(':')) {
            return None; // 裸 IPv6 没方括号，端口无从分辨
        }
        if host.is_empty()
            || !host
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'))
        {
            return None;
        }
        // 主机名标签校验：空标签（".."、".pc"、"pc."）、
        // 标签首尾连字符都是填错的地址，放行只会让成员
        // 拿着连不上的地址反复重试；纯数字+点的主机按
        // IPv4 严格解析（"999.1.1.1"、"192.168.1" 不是
        // 合法队长地址，不猜 inet_aton 的宽松口径）。
        let host = host.trim_end_matches('.');
        if host.is_empty()
            || host
                .split('.')
                .any(|label| label.is_empty() || label.starts_with('-') || label.ends_with('-'))
        {
            return None;
        }
        if host.bytes().all(|b| b.is_ascii_digit() || b == b'.')
            && parse_ipv4(host).is_none()
        {
            return None;
        }
        (host.to_ascii_lowercase(), port)
    };
    let port: Option<u16> = match port_str {
        None | Some("") => None,
        Some(p) => {
            if !p.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let v: u32 = p.parse().ok()?;
            if !(1..=65535).contains(&v) {
                return None;
            }
            Some(v as u16)
        }
    };
    let port = match (port, scheme.as_str()) {
        (Some(p), _) => Some(p),
        (None, "http") => Some(DEFAULT_CAPTAIN_PORT),
        (None, _) => None,
    };
    Some(match port {
        Some(p) => format!("{scheme}://{host}:{p}"),
        None => format!("{scheme}://{host}"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(name: &str, address: &str) -> LanInterfaceAddr {
        LanInterfaceAddr {
            name: name.to_string(),
            address: address.to_string(),
            family: "IPv4".to_string(),
            internal: false,
        }
    }

    #[test]
    fn private_ipv4_ranges_only() {
        for ok in [
            "192.168.1.5",
            "192.168.0.1",
            "10.0.0.8",
            "10.255.255.1",
            "172.16.0.2",
            "172.20.10.1",
            "172.31.255.254",
        ] {
            assert!(is_private_ipv4(ok), "{ok}");
        }
        for no in [
            "127.0.0.1",   // 回环
            "169.254.1.2", // 链路本地
            "100.64.0.1",  // CGNAT/Tailscale
            "172.15.0.1",  // 172 段下界外
            "172.32.0.1",  // 172 段上界外
            "8.8.8.8",     // 公网
            "198.19.0.2",  // 基准测试段
            "192.169.1.1",
            "0.0.0.0",
            "255.255.255.255",
            "192.168.1",
            "192.168.01.5",
            "192.168.1.256",
            "192.168.1.5.6",
            "abc",
            "",
            "::1",
            "fe80::1",
        ] {
            assert!(!is_private_ipv4(no), "{no}");
        }
    }

    #[test]
    fn rank_physical_first_virtual_demoted() {
        let entries = vec![
            entry("VMware Network Adapter VMnet8", "192.168.80.1"),
            entry("vEthernet (WSL)", "172.28.0.1"),
            entry("WLAN", "192.168.1.5"),
            entry("以太网", "10.1.2.3"),
            entry("Loopback Pseudo-Interface 1", "127.0.0.1"),
            entry("WLAN", "fe80::1"),
            LanInterfaceAddr {
                family: "IPv6".to_string(),
                ..entry("WLAN", "192.168.1.99")
            },
            LanInterfaceAddr {
                internal: true,
                ..entry("lo", "192.168.9.9")
            },
        ];
        let ranked = rank_lan_addresses(&entries, 17890);
        let urls: Vec<&str> = ranked.iter().map(|a| a.url.as_str()).collect();
        assert_eq!(
            urls,
            [
                "http://192.168.1.5:17890",  // 物理 WLAN 192.168 最先
                "http://10.1.2.3:17890",     // 物理以太网 10 段
                "http://192.168.80.1:17890", // 虚拟降权，192 段在前
                "http://172.28.0.1:17890",   // 虚拟 WSL
            ]
        );
        assert!(!ranked[0].virtual_adapter && ranked[2].virtual_adapter);
        assert_eq!(ranked[0].name, "WLAN");
    }

    #[test]
    fn rank_dedupes_and_uses_actual_port() {
        let entries = vec![
            entry("VMware Network Adapter VMnet1", "192.168.1.5"),
            entry("WLAN", "192.168.1.5"),
            entry("WLAN 2", "192.168.1.6"),
        ];
        let ranked = rank_lan_addresses(&entries, 18090);
        assert_eq!(ranked.len(), 2);
        // 同 IP 留物理网卡那条，端口用实际监听端口不是写死 17890
        assert_eq!(ranked[0].name, "WLAN");
        assert_eq!(ranked[0].url, "http://192.168.1.5:18090");
        assert!(rank_lan_addresses(&[], 17890).is_empty());
        // 端口 0 回退默认端口，不拼连不上的 :0
        assert_eq!(
            rank_lan_addresses(&entries, 0)[0].url,
            "http://192.168.1.5:17890"
        );
    }

    #[test]
    fn virtual_name_detection() {
        for v in [
            "VMware Network Adapter VMnet8",
            "VirtualBox Host-Only Network",
            "vEthernet (Default Switch)",
            "DockerNAT",
            "Meta",
            "Clash TUN",
            "Tailscale",
            "蓝牙网络连接",
            "以太网 2 (Hyper-V)",
        ] {
            assert!(is_virtual_adapter_name(v), "{v}");
        }
        for p in ["WLAN", "以太网", "Wi-Fi", "Ethernet", "本地连接", "en0"] {
            assert!(!is_virtual_adapter_name(p), "{p}");
        }
    }

    #[test]
    fn normalize_captain_url_contract() {
        let cases: &[(&str, Option<&str>)] = &[
            ("192.168.1.5:17890", Some("http://192.168.1.5:17890")),
            ("http://192.168.1.5:17890", Some("http://192.168.1.5:17890")),
            (
                "http://192.168.1.5:17890/",
                Some("http://192.168.1.5:17890"),
            ),
            // 粘了完整链接剥到 origin，不拼出坏路径
            (
                "http://192.168.1.5:17890/api/team/pull?code=123456",
                Some("http://192.168.1.5:17890"),
            ),
            // 只填 IP 补默认端口；https 不补
            ("192.168.1.5", Some("http://192.168.1.5:17890")),
            (
                "https://captain.example.com",
                Some("https://captain.example.com"),
            ),
            ("HTTPS://Captain-PC:8443/", Some("https://captain-pc:8443")),
            ("localhost:17890", Some("http://localhost:17890")),
            ("  10.0.0.8:17890  ", Some("http://10.0.0.8:17890")),
            ("[::1]:17890", Some("http://[::1]:17890")),
            ("", None),
            ("   ", None),
            ("192.168.1.5 :17890", None),      // 中间空白
            ("ftp://192.168.1.5:17890", None), // 非 http(s)
            ("http://user:pass@192.168.1.5:17890", None),
            ("192.168.1.5:99999", None), // 端口越界
            ("192.168.1.5:0", None),
            ("192.168.1.5:abc", None),
            ("http://:17890", None), // 没主机
            ("::1", None),           // 裸 IPv6 无方括号
            ("999.168.1.5:17890", None), // 数字主机不是合法 IPv4
            ("192.168.1:17890", None),   // 三段数字不猜
            ("..:17890", None),          // 空标签
            (".captain-pc:17890", None),
            ("-captain-:17890", None), // 标签首尾连字符
            (
                "captain-pc.:17890",
                Some("http://captain-pc:17890"), // FQDN 尾点规范化
            ),
        ];
        for (input, want) in cases {
            assert_eq!(
                normalize_captain_url(input).as_deref(),
                *want,
                "input={input:?}"
            );
        }
    }
}
