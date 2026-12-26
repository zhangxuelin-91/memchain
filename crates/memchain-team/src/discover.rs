//! 局域网好友自动发现：UDP 广播信标（mDNS/桌面局域网发现的
//! 常见做法的最小版，不引入完整 mDNS 协议栈）。
//!
//! 每个 core 进程启动后周期（[`BEACON_INTERVAL_MS`]）向
//! `255.255.255.255:`[`DISCOVERY_PORT`] 广播一条 JSON 信标
//! `{app:"memchain",id,name,port,version}`，同时在同一端口
//! 监听收集同局域网其它忆链的信标，[`PEER_TTL_MS`] 没再听到
//! 即过期移除。`port` 是 sidecar HTTP 监听端口（成员凭邀请码
//! join/pull/push 的入口），peer 的 `address` 取 UDP 包的源 IP
//! 而不是信标自报字段——自报地址可伪造且多网卡时经常是错的
//! 那块网卡，源 IP 才是对方广播实际走的那条路。
//!
//! 信标只带发现必需的几项：昵称（请求参数/环境变量给的显示
//! 名，取不到用主机名占位）、HTTP 端口、版本与一个不含原始
//! 信息的稳定 id（主机名/端口/数据目录的哈希，见
//! [`stable_id`]）；本机是队长且有房间时另带房间码指纹
//! `roomHash`（规范形房间码 sha256 前 16 位，见
//! [`crate::room_code_hash`]），找房间者本地算同式比对定位
//! 队长机，不广播房间码原文。不带账号、邮箱、文件路径等
//! 任何敏感信息。发现结果只是「附近有谁」的提示，真正加入房间
//! 仍须凭邀请码走 team join，信标本身不构成任何凭据，伪造
//! 信标最多让列表里多一个假名字，进不了房间。
//!
//! 多进程口径：sidecar 会拉起多个 core 通道进程（main/aux/
//! teamRoom…），它们都广播同一条信标（id 由机器+实例确定性
//! 导出，见 [`stable_id`]，同机多进程 id 一致）、都监听同一
//! 端口（SO_REUSEADDR 复用绑定），peer 表按 id 去重，所以
//! 对端只看到一个好友、本机任一通道的 `team.discover` 都能
//! 回完整列表，不需要指定某个通道独占发现状态。自己广播的
//! 回声按 id 过滤，不把自己列进好友。
//!
//! 多网卡：全局广播只走默认路由那块网卡。sidecar 在
//! `team.discover` 请求里带本机网卡清单时，core 顺带算出每块
//! 私有网卡的子网定向广播地址，之后信标同时发往这些地址，
//! WiFi+有线双网卡时两个网段的队友都能收到。

use std::collections::HashMap;
use std::net::{Ipv4Addr, UdpSocket};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::is_private_ipv4;

/// 发现信标固定 UDP 端口（与 sidecar HTTP 17890 同尾号好记；
/// 47890 不在常见服务占用之列）。
pub const DISCOVERY_PORT: u16 = 47890;
/// 组播组（第3轮）：广播在部分校园网/AP 上被过滤、且
/// 同机回环单播只投递给一个监听者；组播信标与广播
/// 并行发送，任一通路到达即可发现。加入失败不影响
/// 广播通路（best-effort）。
pub const DISCOVERY_MULTICAST: Ipv4Addr = Ipv4Addr::new(239, 255, 77, 77);
/// 信标广播周期：3s 一条，好友上线最迟约 3s 被看见，
/// 局域网流量可忽略（每条约百字节）。
pub const BEACON_INTERVAL_MS: u64 = 3_000;
/// peer 过期阈值：15s（约连丢 5 条信标）没再听到视为离线
/// 移除。边界口径：age == TTL 仍保留，age > TTL 过期。
pub const PEER_TTL_MS: u64 = 15_000;
/// peer 表上限：防局域网里有人狂发伪造 id 信标撑爆内存。
pub const MAX_PEERS: usize = 128;
/// 同一来源 IP 的 peer 上限（0.4.17 防洪泛）：一台机器
/// 正常 1-2 个实例（多 core 通道同 id 去重），8 已宽裕；
/// 单 IP 伪造上百 id 时只占自己 8 格，挤不掉真好友。
pub const MAX_PEERS_PER_ADDRESS: usize = 8;
/// 满表淘汰的最近保护窗：最近 9 秒（约 3 条信标）听到
/// 过的条目不淘汰——洪泛新 id 不能把刚刷新过的真好友
/// 挤掉；全表都新鲜时新 id 直接拒绝，等旧条目过期。
pub const PEER_EVICT_PROTECT_MS: u64 = 9_000;
/// 信标报文上限：正常信标百字节级，超限直接丢弃不解析。
pub const MAX_BEACON_BYTES: usize = 1024;
/// 昵称展示上限（字符数），超长截断防列表被撑坏。
pub const MAX_NAME_CHARS: usize = 32;

/// 一条发现信标（广播报文的逻辑形）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Beacon {
    /// 稳定 id（[`stable_id`] 的 32 位 hex；解码时只认
    /// `[A-Za-z0-9_-]{1,64}`，防畸形 id 进表）。
    pub id: String,
    /// 显示昵称（已清洗，见 [`sanitize_name`]）。
    pub name: String,
    /// sidecar HTTP 端口（join 入口），1..=65535。
    pub port: u16,
    /// 软件版本（可为空串：壳未注入版本时先空着，
    /// `team.discover` 带 codeVersion 后补上）。
    pub version: String,
    /// 房间码指纹（[`crate::room_code_hash`] 的 16 位 hex）：
    /// 本机有队长房间时才带，无房/旧版信标为 None（解码
    /// 兼容缺字段，找房间时无指纹的 peer 不参与匹配）。
    pub room_hash: Option<String>,
}

/// roomHash 形状校验：恰 16 位小写 hex（room_code_hash
/// 输出形）。信标自报字段只认这个形状，畸形按无指纹处理
/// 不整包丢弃（昵称/地址仍可用于好友发现）。
fn sanitize_room_hash(raw: Option<&str>) -> Option<String> {
    raw.filter(|h| {
        h.len() == 16
            && h.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
    .map(str::to_string)
}

impl Beacon {
    /// 构造并清洗：id 非法或端口为 0 返回 None；昵称清洗后
    /// 为空回退主机名占位（信标总得有个能显示的名字）。
    pub fn new(id: &str, name: &str, port: u16, version: &str) -> Option<Beacon> {
        if !is_valid_id(id) || port == 0 {
            return None;
        }
        Some(Beacon {
            id: id.to_string(),
            name: sanitize_name(name).unwrap_or_else(hostname_placeholder),
            port,
            version: sanitize_version(version),
            room_hash: None,
        })
    }

    /// 带上房间码指纹（形状不对按无指纹，不广播畸形值）。
    pub fn with_room_hash(mut self, room_hash: Option<String>) -> Beacon {
        self.room_hash = sanitize_room_hash(room_hash.as_deref());
        self
    }

    /// 编码为广播报文（单行 JSON，字段序固定便于抓包核对）。
    pub fn encode(&self) -> Vec<u8> {
        let mut obj = serde_json::json!({
            "app": "memchain",
            "id": self.id,
            "name": self.name,
            "port": self.port,
            "version": self.version,
        });
        // 无房不带 roomHash 键：旧版解码忽略未知字段，
        // 新版无房信标与旧版逐字一致
        if let Some(hash) = &self.room_hash {
            obj["roomHash"] = serde_json::Value::String(hash.clone());
        }
        obj.to_string().into_bytes()
    }

    /// 解码广播报文：超限/非 UTF-8/非 JSON 对象/app 不是
    /// memchain/id 非法/端口越界一律 None（局域网里什么包都
    /// 可能飘过，丢弃即可，不报错不记日志）。未知额外字段
    /// 忽略（新版信标加字段时旧版仍能发现它），但不透传。
    pub fn decode(bytes: &[u8]) -> Option<Beacon> {
        if bytes.is_empty() || bytes.len() > MAX_BEACON_BYTES {
            return None;
        }
        let v: serde_json::Value = serde_json::from_slice(bytes).ok()?;
        let obj = v.as_object()?;
        if obj.get("app")?.as_str()? != "memchain" {
            return None;
        }
        let id = obj.get("id")?.as_str()?;
        if !is_valid_id(id) {
            return None;
        }
        let port = obj.get("port")?.as_u64()?;
        if !(1..=65535).contains(&port) {
            return None;
        }
        // 昵称缺失/非字符串/清洗后为空：用占位名仍收录，
        // 对方在列表里至少有个可点的条目（地址端口才是关键）
        let name = obj
            .get("name")
            .and_then(|n| n.as_str())
            .and_then(sanitize_name)
            .unwrap_or_else(|| "忆链用户".to_string());
        let version = match obj.get("version") {
            None => String::new(),
            Some(v) => sanitize_version(v.as_str()?),
        };
        // roomHash 可选（旧信标无此字段）：缺失/非字符串/
        // 形状不对都按无指纹收录，不整包丢弃
        let room_hash = sanitize_room_hash(
            obj.get("roomHash").and_then(|v| v.as_str()),
        );
        Some(Beacon {
            id: id.to_string(),
            name,
            port: port as u16,
            version,
            room_hash,
        })
    }
}

fn is_valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// 昵称清洗：去首尾空白、剥控制字符（含换行，防列表注入
/// 假行）、按字符截断到 [`MAX_NAME_CHARS`]。清洗后为空
/// 返回 None，由调用方决定回退占位还是忽略本次更新。
pub fn sanitize_name(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_NAME_CHARS)
        .collect();
    let cleaned = cleaned.trim().to_string();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

/// 版本串清洗：只留版本常见字符、截断 32 字符，其余剥掉
/// （信标里的 version 是对方自报的展示串，不进任何判定）。
pub fn sanitize_version(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+'))
        .take(32)
        .collect()
}

/// 主机名占位昵称：Windows 读 COMPUTERNAME、Unix 读
/// HOSTNAME 环境变量或 /etc/hostname，都取不到回「忆链用户」。
/// 这是昵称未设置时的占位（与 mDNS 广播主机名同口径），
/// 用户在界面设了昵称后信标改带昵称、不再带主机名。
pub fn hostname_placeholder() -> String {
    for key in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(v) = std::env::var(key) {
            if let Some(name) = sanitize_name(&v) {
                return name;
            }
        }
    }
    if let Ok(v) = std::fs::read_to_string("/etc/hostname") {
        if let Some(name) = sanitize_name(&v) {
            return name;
        }
    }
    "忆链用户".to_string()
}

/// 稳定 id：主机名+HTTP 端口+数据目录的 128 位哈希 hex。
/// 同机同实例的多个 core 通道进程导出同一 id（对端去重成
/// 一个好友）；同机装两个实例（端口/数据目录不同）id 不同，
/// 列表里是两个条目，符合实际。只广播哈希结果，主机名与
/// 路径原文不进信标（数据目录含用户名路径，更不能带原文）。
pub fn stable_id(hostname: &str, port: u16, data_dir: &str) -> String {
    // 规范化后再哈希：同机多通道进程拿到的主机名大小写、
    // 数据目录斜杠方向/尾斜杠可能不一致，不规范化会导出
    // 不同 id——对端看到两个好友、本机把自己的另一通道
    // 回声当好友列出来。主机名大小写不敏感；路径只统一
    // 斜杠不改大小写（Linux 路径大小写敏感）。
    let hostname = hostname.trim().to_ascii_lowercase();
    let data_dir = data_dir.trim().replace('\\', "/");
    let data_dir = data_dir.trim_end_matches('/');
    let seed = format!("memchain-discovery\0{hostname}\0{port}\0{data_dir}");
    let mut out = String::with_capacity(32);
    // 两路不同种子的 FNV-1a + SplitMix64 终混，拼 128 位；
    // 这里要的是稳定去重标识不是密码学强度，信标本就公开。
    for basis in [0xcbf2_9ce4_8422_2325u64, 0x8422_2325_cbf2_9ce4] {
        let mut h = basis;
        for b in seed.bytes() {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
        h ^= h >> 30;
        h = h.wrapping_mul(0xbf58_476d_1ce4_e5b9);
        h ^= h >> 27;
        h = h.wrapping_mul(0x94d0_49bb_1331_11eb);
        h ^= h >> 31;
        out.push_str(&format!("{h:016x}"));
    }
    out
}

/// 子网定向广播地址：`ip | ~netmask`。网卡清单来自 sidecar
/// （Node os.networkInterfaces 的 address+netmask）；只认
/// RFC1918 私有地址与合法掩码（连续 1 后连续 0、非 /32），
/// 其余 None——定向广播只为覆盖多网卡的私有网段。
pub fn directed_broadcast(address: &str, netmask: &str) -> Option<Ipv4Addr> {
    if !is_private_ipv4(address) {
        return None;
    }
    let ip: Ipv4Addr = address.parse().ok()?;
    let mask: Ipv4Addr = netmask.parse().ok()?;
    let m = u32::from(mask);
    // 掩码合法性：取反后须为 2^k-1 形（连续低位 1），且不能
    // 是 /32（无广播）或 /0（等于全局广播，已单独发送）
    let inv = !m;
    if inv == 0 || m == 0 || inv & inv.wrapping_add(1) != 0 {
        return None;
    }
    Some(Ipv4Addr::from(u32::from(ip) | inv))
}

/// 一个已发现的局域网好友（peer 表条目 / discover 响应形）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Peer {
    pub id: String,
    pub name: String,
    /// 信标源 IP（对方广播走的那块网卡地址）。
    pub address: String,
    /// 对方 sidecar HTTP 端口。
    pub port: u16,
    pub version: String,
    /// 对方房间码指纹（信标 roomHash；无房/旧版为 None）。
    /// 找房间时与本地算的 room_code_hash(输入码) 比对。
    pub room_hash: Option<String>,
    /// 最近一次听到信标的时刻（Unix 毫秒）。
    pub last_seen_ms: u64,
}

/// peer 表纯逻辑：收录/去重/过期/上限，时间注入可测。
/// 去重两层：同 id 更新同一条（昵称/地址/端口/版本以最新
/// 信标为准，DHCP 换 IP 后自动跟随）；同 (address,port) 来
/// 了不同 id（对方重装/换实例）替换旧条，不留双份。
#[derive(Debug, Default)]
pub struct PeerTable {
    peers: HashMap<String, Peer>,
}

impl PeerTable {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.peers.len()
    }

    pub fn is_empty(&self) -> bool {
        self.peers.is_empty()
    }

    /// 移除过期条目（age > [`PEER_TTL_MS`]），返回移除数。
    pub fn prune(&mut self, now_ms: u64) -> usize {
        let before = self.peers.len();
        self.peers
            .retain(|_, p| now_ms.saturating_sub(p.last_seen_ms) <= PEER_TTL_MS);
        before - self.peers.len()
    }

    /// 收录一条信标。自己的回声（id == self_id）不收；
    /// 返回是否收录（新增或更新都算 true）。
    pub fn observe(&mut self, beacon: &Beacon, address: &str, now_ms: u64, self_id: &str) -> bool {
        if beacon.id == self_id {
            return false;
        }
        // 只收局域网来源（私有段+回环同机双实例）：监听
        // 线程已过滤，表层再兜底防其它调用方把公网地址
        // 灌进好友列表、邀请点向公网。
        let loopback = address
            .parse::<std::net::Ipv4Addr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false);
        if !is_private_ipv4(address) && !loopback {
            return false;
        }
        self.prune(now_ms);
        // last_seen 单调不回退：系统时钟回拨（NTP 校时）时
        // 新信标的 now 比旧 last_seen 还小，原样覆盖会让
        // 还活着的好友提前过期消失。
        let now_ms = self
            .peers
            .get(&beacon.id)
            .map(|p| p.last_seen_ms.max(now_ms))
            .unwrap_or(now_ms);
        // 同地址同端口的旧 id 让位（对方换了实例/重装）
        self.peers
            .retain(|id, p| id == &beacon.id || p.address != address || p.port != beacon.port);
        // 地址不回退到回环（第3轮）：同机双实例同时收到
        // 对方局域网广播（真地址）与回环信标（127.0.0.1），
        // 后到回环把地址覆盖成 127 后，邀请地址抄给手机/
        // 队友必连不上。已有私有地址时回环信标只刷新
        // 昵称/指纹/时刻，不改地址。
        let address = match self.peers.get(&beacon.id) {
            Some(old) if loopback && is_private_ipv4(&old.address) => {
                old.address.clone()
            }
            _ => address.to_string(),
        };
        let address = address.as_str();
        if !self.peers.contains_key(&beacon.id) {
            // 按源 IP 限新 id（0.4.17）：单机洪泛伪造 id
            // 只占自己名额；已在表条目刷新不受限。
            let same_address = self
                .peers
                .values()
                .filter(|p| p.address == address)
                .count();
            if same_address >= MAX_PEERS_PER_ADDRESS {
                return false;
            }
            if self.peers.len() >= MAX_PEERS {
                // 满表只淘汰保护窗外最久没听到的（同刻按
                // id 定序）；全表新鲜时拒绝新 id，不挤真好友
                let oldest = self
                    .peers
                    .values()
                    .filter(|p| {
                        now_ms.saturating_sub(p.last_seen_ms)
                            > PEER_EVICT_PROTECT_MS
                    })
                    .min_by(|a, b| {
                        (a.last_seen_ms, &a.id).cmp(&(b.last_seen_ms, &b.id))
                    })
                    .map(|p| p.id.clone());
                match oldest {
                    Some(oldest) => {
                        self.peers.remove(&oldest);
                    }
                    None => return false,
                }
            }
        }
        self.peers.insert(
            beacon.id.clone(),
            Peer {
                id: beacon.id.clone(),
                name: beacon.name.clone(),
                address: address.to_string(),
                port: beacon.port,
                version: beacon.version.clone(),
                room_hash: beacon.room_hash.clone(),
                last_seen_ms: now_ms,
            },
        );
        true
    }

    /// 当前好友快照：先清过期，再按昵称（不分大小写）→
    /// 地址→端口→id 排序，列表顺序稳定不跳动。
    pub fn snapshot(&mut self, now_ms: u64) -> Vec<Peer> {
        self.prune(now_ms);
        let mut out: Vec<Peer> = self.peers.values().cloned().collect();
        out.sort_by(|a, b| {
            (a.name.to_lowercase(), &a.address, a.port, &a.id).cmp(&(
                b.name.to_lowercase(),
                &b.address,
                b.port,
                &b.id,
            ))
        });
        out
    }
}

/// 发现服务启动配置（core 路由层从环境/请求组装）。
#[derive(Debug, Clone)]
pub struct DiscoveryConfig {
    pub id: String,
    pub name: String,
    pub port: u16,
    pub version: String,
}

/// `team.discover` 响应所需的全部真值。
#[derive(Debug, Clone)]
pub struct DiscoverySnapshot {
    pub peers: Vec<Peer>,
    pub self_id: String,
    /// 本机局域网地址（sidecar 网卡清单排序第一名；还没拿到
    /// 清单时用 UDP 路由探测的私有地址兜底；都没有为空串，
    /// 不编造——界面可再走 team.lanAddress 拿完整清单）。
    pub self_address: String,
    pub self_port: u16,
    /// 非空表示发现不可用的人话原因（被环境关掉/端口被占），
    /// 正常为空串。peers 为空 + hint 为空 = 附近暂无好友。
    pub hint: String,
}

#[derive(Default)]
struct Inner {
    config: Option<DiscoveryConfig>,
    /// 本机当前房间码指纹（team.discover 时按 kv team-room
    /// 设置/清除，广播信标带上；无房为 None 不带 roomHash）
    room_hash: Option<String>,
    table: PeerTable,
    directed: Vec<Ipv4Addr>,
    self_address: String,
    hint: String,
    started: bool,
    disabled: bool,
    /// 立即广播请求（discover 被调用/房间指纹变化时置位，
    /// 主循环下一拍即发，不等 3 秒周期——找房延迟大头）
    announce_now: bool,
    /// 信标连续发送失败计数（防火墙/网络限制时 send_to
    /// 直接报错；全目标失败才累计，任一成功清零）
    send_failures: u32,
}

/// 进程级发现服务：广播+监听后台线程 + peer 表。
/// core 是多通道多进程，每个进程各一份、广播同一信标、
/// 各自收表（见模块头多进程口径），任一进程可回 discover。
pub struct DiscoveryService {
    inner: Arc<Mutex<Inner>>,
}

/// 进程级单例。
pub fn discovery() -> &'static DiscoveryService {
    static SERVICE: OnceLock<DiscoveryService> = OnceLock::new();
    SERVICE.get_or_init(|| DiscoveryService {
        inner: Arc::new(Mutex::new(Inner::default())),
    })
}

impl DiscoveryService {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 标记禁用（环境变量关掉）：不广播不监听，snapshot
    /// 如实带 hint。禁用后 start/update 不再拉起线程。
    pub fn mark_disabled(&self, hint: &str) {
        let mut inner = self.lock();
        inner.disabled = true;
        inner.hint = hint.to_string();
        // 已启动后再禁用也要真停：清好友表，广播/监听循环
        // 每轮查 disabled 跳过收发（见 run_loop），否则
        // 界面说已关闭、信标还在往局域网广播昵称与端口。
        inner.table = PeerTable::new();
    }

    pub fn is_disabled(&self) -> bool {
        self.lock().disabled
    }

    pub fn is_started(&self) -> bool {
        self.lock().started
    }

    /// 启动广播+监听线程（幂等：重复调用只更新配置不重拉
    /// 线程）。首条信标立即发出，好友不用等一个周期。
    pub fn start(&self, config: DiscoveryConfig) {
        let spawn = {
            let mut inner = self.lock();
            if inner.disabled {
                return;
            }
            // 重复 start 以最新配置为准（与函数注释口径一致）：
            // 原实现已有配置时直接丢弃新配置，首次以占位
            // 端口/昵称启动后，后续带真实端口的 start 不
            // 生效，信标一直广播错端口、好友点了连不上。
            inner.config = Some(config);
            if inner.started {
                false
            } else {
                inner.started = true;
                true
            }
        };
        if spawn {
            let inner = Arc::clone(&self.inner);
            std::thread::Builder::new()
                .name("memchain-discovery".to_string())
                .spawn(move || run_loop(inner))
                .ok();
        }
    }

    /// 请求参数带来的身份更新：昵称/版本/HTTP 端口以最新
    /// 一次为准（界面改昵称后下一次 discover 即生效于后续
    /// 信标）；directed/self_address 来自 sidecar 网卡清单，
    /// 传空表示本次没带清单、保留旧值。
    pub fn update(
        &self,
        name: Option<String>,
        version: Option<String>,
        port: Option<u16>,
        directed: Vec<Ipv4Addr>,
        self_address: Option<String>,
    ) {
        let mut inner = self.lock();
        if let Some(cfg) = inner.config.as_mut() {
            if let Some(name) = name.and_then(|n| sanitize_name(&n)) {
                cfg.name = name;
            }
            if let Some(version) = version {
                let version = sanitize_version(&version);
                if !version.is_empty() {
                    cfg.version = version;
                }
            }
            if let Some(port) = port.filter(|p| *p != 0) {
                cfg.port = port;
            }
        }
        if !directed.is_empty() {
            let mut dedup: Vec<Ipv4Addr> = Vec::new();
            for addr in directed {
                if addr != Ipv4Addr::BROADCAST && !dedup.contains(&addr) {
                    dedup.push(addr);
                }
            }
            dedup.truncate(8);
            inner.directed = dedup;
        }
        if let Some(addr) = self_address.filter(|a| is_private_ipv4(a)) {
            inner.self_address = addr;
        }
    }

    /// 设置/清除本机房间码指纹：core 在 team.discover 时
    /// 从 kv team-room 读当前码算 hash 传入，无房传 None
    /// 清掉（解散/退出后信标不再宣称有房）。形状不对按
    /// 清除处理，不广播畸形指纹。多 core 通道进程各一份
    /// 服务，discover 请求所在进程设置即可（其信标带指纹，
    /// 对端 peer 表按 id 去重以最新信标为准）。
    pub fn set_room_hash(&self, room_hash: Option<String>) {
        let mut inner = self.lock();
        let next = sanitize_room_hash(room_hash.as_deref());
        if inner.room_hash != next {
            inner.room_hash = next;
            // 开房/改码/解散后立刻广播新指纹，队员按码
            // 查找不用等下一个 3 秒周期
            inner.announce_now = true;
        }
    }

    /// 请求主循环立即广播一条信标（discover 接口被调用
    /// 时：对方正在找人，本机马上自报家门）。
    pub fn announce_now(&self) {
        self.lock().announce_now = true;
    }

    /// 当前快照（清过期后回好友列表 + 本机信息）。
    pub fn snapshot(&self, now_ms: u64) -> DiscoverySnapshot {
        let mut inner = self.lock();
        let peers = inner.table.snapshot(now_ms);
        let (self_id, self_port) = match &inner.config {
            Some(cfg) => (cfg.id.clone(), cfg.port),
            None => (String::new(), 0),
        };
        let self_address = if !inner.self_address.is_empty() {
            inner.self_address.clone()
        } else {
            probe_local_address().unwrap_or_default()
        };
        DiscoverySnapshot {
            peers,
            self_id,
            self_address,
            self_port,
            hint: inner.hint.clone(),
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// UDP 路由探测本机出口地址：connect 不发包，只让内核选
/// 路由网卡。只认 RFC1918 私有地址（VPN 全隧道时出口是
/// 虚拟地址、队友连不上，宁可回空串等网卡清单真值）。
fn probe_local_address() -> Option<String> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket.connect((Ipv4Addr::BROADCAST, DISCOVERY_PORT)).ok()?;
    let addr = socket.local_addr().ok()?.ip().to_string();
    if is_private_ipv4(&addr) {
        Some(addr)
    } else {
        None
    }
}

/// 复用绑定发现端口：多 core 通道进程同机共存、广播包每
/// 个监听者都收到（UDP SO_REUSEADDR 口径）。Windows 同样
/// 靠 SO_REUSEADDR；macOS/BSD 另需 SO_REUSEPORT。
fn bind_discovery_socket() -> std::io::Result<UdpSocket> {
    let socket = socket2::Socket::new(
        socket2::Domain::IPV4,
        socket2::Type::DGRAM,
        Some(socket2::Protocol::UDP),
    )?;
    socket.set_reuse_address(true)?;
    #[cfg(any(
        target_os = "macos",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd"
    ))]
    socket.set_reuse_port(true)?;
    socket.set_broadcast(true)?;
    // 组播 best-effort：加入失败（网卡不支持/策略禁止）
    // 不拖垮广播发现
    let _ = socket.join_multicast_v4(&DISCOVERY_MULTICAST, &Ipv4Addr::UNSPECIFIED);
    let _ = socket.set_multicast_loop_v4(true);
    socket.bind(&socket2::SockAddr::from(std::net::SocketAddrV4::new(
        Ipv4Addr::UNSPECIFIED,
        DISCOVERY_PORT,
    )))?;
    let socket: UdpSocket = socket.into();
    socket.set_read_timeout(Some(Duration::from_millis(400)))?;
    Ok(socket)
}

fn set_hint(inner: &Arc<Mutex<Inner>>, hint: &str) {
    let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
    if !guard.disabled {
        guard.hint = hint.to_string();
    }
}

/// 广播+监听主循环：绑定失败（端口被非忆链程序占）每 5s
/// 重试并在 snapshot 里如实带 hint，不拖垮 core 主流程；
/// 运行中 socket 出错则重绑。线程随进程退出而亡，无需停机
/// 协议（core 进程本身就是长驻到 sidecar 关停为止）。
fn run_loop(inner: Arc<Mutex<Inner>>) {
    loop {
        let socket = match bind_discovery_socket() {
            Ok(s) => {
                set_hint(&inner, "");
                s
            }
            Err(_) => {
                set_hint(
                    &inner,
                    "局域网好友发现暂不可用（发现端口被占用），仍可手动填队长地址加入",
                );
                std::thread::sleep(Duration::from_secs(5));
                continue;
            }
        };
        // 首条立即发，之后每 BEACON_INTERVAL_MS 一条；
        // 启动突发 3 条（0/0.4/1.2s）抗丢包，刚开软件
        // 的队友不用等满一个周期才被看见
        let mut last_beacon = Instant::now() - Duration::from_millis(BEACON_INTERVAL_MS);
        let mut burst_left = 2u32;
        let mut buf = [0u8; 2048];
        loop {
            // 运行中被禁用：停广播停收录（socket 保持绑定，
            // 进程内无重新启用口径；禁用是环境级开关）。
            if inner.lock().unwrap_or_else(|e| e.into_inner()).disabled {
                std::thread::sleep(Duration::from_millis(400));
                continue;
            }
            let announce = {
                let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                let a = guard.announce_now;
                guard.announce_now = false;
                a
            };
            // announce 限频：discover 轮询 3 秒一轮正好与
            // 信标周期同频；手动狂点刷新也不能把信标刷成
            // 洪泛，距上条不足 800ms 的立即广播请求忽略
            if (announce
                && last_beacon.elapsed() >= Duration::from_millis(800))
                || last_beacon.elapsed() >= Duration::from_millis(BEACON_INTERVAL_MS)
            {
                last_beacon = if burst_left > 0 {
                    burst_left -= 1;
                    // 突发期把下条提前到 400ms 后
                    Instant::now()
                        - Duration::from_millis(BEACON_INTERVAL_MS - 400)
                } else {
                    Instant::now()
                };
                let (beacon, directed) = {
                    let guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                    let beacon = guard
                        .config
                        .as_ref()
                        .and_then(|cfg| Beacon::new(&cfg.id, &cfg.name, cfg.port, &cfg.version))
                        .map(|b| b.with_room_hash(guard.room_hash.clone()));
                    (beacon, guard.directed.clone())
                };
                if let Some(beacon) = beacon {
                    let payload = beacon.encode();
                    let mut sent_any = socket
                        .send_to(&payload, (Ipv4Addr::BROADCAST, DISCOVERY_PORT))
                        .is_ok();
                    sent_any |= socket
                        .send_to(&payload, (DISCOVERY_MULTICAST, DISCOVERY_PORT))
                        .is_ok();
                    for addr in directed {
                        sent_any |= socket
                            .send_to(&payload, (addr, DISCOVERY_PORT))
                            .is_ok();
                    }
                    // 发送失败如实进 hint（第3轮）：旧版
                    // send_to 错误全吞，防火墙挡住时界面只
                    // 说「附近暂无好友」，用户无从排查。
                    {
                        let mut guard =
                            inner.lock().unwrap_or_else(|e| e.into_inner());
                        if sent_any {
                            if guard.send_failures >= 3
                                && guard.hint.contains("信标发不出去")
                            {
                                guard.hint = String::new();
                            }
                            guard.send_failures = 0;
                        } else {
                            guard.send_failures =
                                guard.send_failures.saturating_add(1);
                            if guard.send_failures >= 3 && !guard.disabled {
                                guard.hint = "局域网发现信标发不出去（可能被防火墙或网络限制挡住）：Windows 弹窗时选「允许访问」并勾专用网络；仍不行就手动填队长地址加入".to_string();
                            }
                        }
                    }
                    // 同机回环一份：同一台电脑开两个忆链实例
                    // （双账号/联调）时广播源地址可能是虚拟网卡
                    // 非私有段被收录口径拒掉，回环信标让同机
                    // 实例也能互发现（自家信标按 id 过滤，不
                    // 会把自己列成好友；对局域网其他机器无影响）
                    let _ = socket.send_to(
                        &payload,
                        (Ipv4Addr::LOCALHOST, DISCOVERY_PORT),
                    );
                }
            }
            match socket.recv_from(&mut buf) {
                Ok((len, src)) => {
                    let Some(beacon) = Beacon::decode(&buf[..len]) else {
                        continue;
                    };
                    let address = src.ip().to_string();
                    // 只收局域网来源：私有段 + 回环（同机双实例
                    // 调试）；公网源地址的包不进表，防伪造灌入
                    if !is_private_ipv4(&address) && !src.ip().is_loopback() {
                        continue;
                    }
                    let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                    let self_id = guard
                        .config
                        .as_ref()
                        .map(|c| c.id.clone())
                        .unwrap_or_default();
                    guard.table.observe(&beacon, &address, now_ms(), &self_id);
                }
                Err(e)
                    if e.kind() == std::io::ErrorKind::WouldBlock
                        || e.kind() == std::io::ErrorKind::TimedOut =>
                {
                    // 读超时是常态节拍，回到循环顶发信标
                }
                Err(_) => break, // socket 坏了，外层重绑
            }
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn beacon(id: &str, name: &str, port: u16) -> Beacon {
        Beacon::new(id, name, port, "0.4.2").unwrap()
    }

    #[test]
    fn beacon_codec_roundtrip_and_shape() {
        let b = beacon("abc123", "雪梨的电脑", 17890);
        let bytes = b.encode();
        // 报文形状逐字段：app/name/port/version/id，无多余敏感字段
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["app"], "memchain");
        assert_eq!(v["id"], "abc123");
        assert_eq!(v["name"], "雪梨的电脑");
        assert_eq!(v["port"], 17890);
        assert_eq!(v["version"], "0.4.2");
        assert_eq!(v.as_object().unwrap().len(), 5);
        assert_eq!(Beacon::decode(&bytes), Some(b));
        // 带房间码指纹：多 roomHash 一键，解码原样回来；
        // 形状不对的指纹不广播（按无指纹编码）
        let hash = crate::room_code_hash("TEAM-2026");
        let b2 = beacon("abc123", "雪梨的电脑", 17890)
            .with_room_hash(Some(hash.clone()));
        let v2: serde_json::Value =
            serde_json::from_slice(&b2.encode()).unwrap();
        assert_eq!(v2["roomHash"], hash);
        assert_eq!(v2.as_object().unwrap().len(), 6);
        assert_eq!(Beacon::decode(&b2.encode()), Some(b2));
        let bad = beacon("abc123", "x", 17890)
            .with_room_hash(Some("not-a-hash".into()));
        assert_eq!(bad.room_hash, None);
        assert!(!String::from_utf8(bad.encode()).unwrap().contains("roomHash"));
    }

    #[test]
    fn beacon_room_hash_compat_and_peer_table() {
        // 旧信标无 roomHash：照常收录，指纹 None
        let old = br#"{"app":"memchain","id":"a1","name":"x","port":17890,"version":"0.4.20"}"#;
        assert_eq!(Beacon::decode(old).unwrap().room_hash, None);
        // 畸形 roomHash（非字符串/形状不对）：不整包丢弃，按无指纹
        for raw in [
            &br#"{"app":"memchain","id":"a1","name":"x","port":17890,"roomHash":3}"#[..],
            br#"{"app":"memchain","id":"a1","name":"x","port":17890,"roomHash":"XYZ"}"#,
            br#"{"app":"memchain","id":"a1","name":"x","port":17890,"roomHash":"ABCDEF0123456789"}"#,
        ] {
            let decoded = Beacon::decode(raw).unwrap();
            assert_eq!(decoded.room_hash, None, "{:?}", String::from_utf8_lossy(raw));
        }
        // peer 表带指纹且随最新信标更新（改名/解散后指纹跟随）
        let mut table = PeerTable::new();
        let hash = crate::room_code_hash("TEAM-2026");
        let b = beacon("p1", "队长", 17890).with_room_hash(Some(hash.clone()));
        assert!(table.observe(&b, "192.168.1.6", 1_000, "self1"));
        assert_eq!(table.snapshot(1_000)[0].room_hash.as_deref(), Some(hash.as_str()));
        assert!(table.observe(&beacon("p1", "队长", 17890), "192.168.1.6", 4_000, "self1"));
        assert_eq!(table.snapshot(4_000)[0].room_hash, None, "无房信标清指纹");
        // set_room_hash 形状把关
        let service = DiscoveryService {
            inner: Arc::new(Mutex::new(Inner::default())),
        };
        service.set_room_hash(Some(hash.clone()));
        assert_eq!(service.lock().room_hash.as_deref(), Some(hash.as_str()));
        service.set_room_hash(Some("bogus".into()));
        assert_eq!(service.lock().room_hash, None);
        service.set_room_hash(Some(hash));
        service.set_room_hash(None);
        assert_eq!(service.lock().room_hash, None);
    }

    #[test]
    fn beacon_decode_rejects_garbage_and_foreign() {
        for bad in [
            &b""[..],
            b"not json",
            b"[1,2]",
            // app 不是 memchain（局域网里别的软件的广播）
            br#"{"app":"other","id":"a1","name":"x","port":17890}"#,
            // 缺 id / id 含非法字符 / id 过长
            br#"{"app":"memchain","name":"x","port":17890}"#,
            br#"{"app":"memchain","id":"a b!","name":"x","port":17890}"#,
            // 端口 0 / 越界 / 非整数 / 字符串
            br#"{"app":"memchain","id":"a1","name":"x","port":0}"#,
            br#"{"app":"memchain","id":"a1","name":"x","port":65536}"#,
            br#"{"app":"memchain","id":"a1","name":"x","port":17890.5}"#,
            br#"{"app":"memchain","id":"a1","name":"x","port":"17890"}"#,
            // version 类型不对
            br#"{"app":"memchain","id":"a1","name":"x","port":17890,"version":3}"#,
        ] {
            assert_eq!(
                Beacon::decode(bad),
                None,
                "{:?}",
                String::from_utf8_lossy(bad)
            );
        }
        // 超限报文不解析
        let big = vec![b'x'; MAX_BEACON_BYTES + 1];
        assert_eq!(Beacon::decode(&big), None);
        // 未知额外字段忽略但不透传（新版加字段旧版仍可发现）
        let future =
            br#"{"app":"memchain","id":"a1","name":"x","port":17890,"version":"9.9","extra":{"k":1}}"#;
        let decoded = Beacon::decode(future).unwrap();
        assert_eq!(decoded.version, "9.9");
        assert!(!String::from_utf8(decoded.encode())
            .unwrap()
            .contains("extra"));
        // 昵称缺失/为空仍收录，占位名
        let noname = br#"{"app":"memchain","id":"a1","port":17890}"#;
        assert_eq!(Beacon::decode(noname).unwrap().name, "忆链用户");
    }

    #[test]
    fn name_and_version_sanitizing() {
        assert_eq!(
            sanitize_name("  雪梨\n的电脑  ").as_deref(),
            Some("雪梨的电脑")
        );
        assert_eq!(sanitize_name(""), None);
        assert_eq!(sanitize_name("   \n\t "), None);
        let long = "好".repeat(50);
        assert_eq!(
            sanitize_name(&long).unwrap().chars().count(),
            MAX_NAME_CHARS
        );
        assert_eq!(sanitize_version(" 0.4.2-beta+1 "), "0.4.2-beta+1");
        assert_eq!(sanitize_version("0.4.2<script>"), "0.4.2script");
        assert_eq!(sanitize_version(""), "");
        // Beacon::new 非法 id/端口拒，空昵称回退占位（非空）
        assert!(Beacon::new("bad id", "x", 17890, "").is_none());
        assert!(Beacon::new("ok1", "x", 0, "").is_none());
        assert!(!Beacon::new("ok1", "", 17890, "").unwrap().name.is_empty());
    }

    #[test]
    fn stable_id_deterministic_and_instance_scoped() {
        let a = stable_id("DESKTOP-ABC", 17890, "C:/Users/x/AppData/data");
        assert_eq!(
            a,
            stable_id("DESKTOP-ABC", 17890, "C:/Users/x/AppData/data")
        );
        assert_eq!(a.len(), 32);
        assert!(a.bytes().all(|b| b.is_ascii_hexdigit()));
        // 同机另一实例（端口或数据目录不同）id 不同
        assert_ne!(
            a,
            stable_id("DESKTOP-ABC", 18090, "C:/Users/x/AppData/data")
        );
        assert_ne!(
            a,
            stable_id("DESKTOP-ABC", 17890, "C:/Users/y/AppData/data")
        );
        assert_ne!(a, stable_id("OTHER-PC", 17890, "C:/Users/x/AppData/data"));
        // id 本身不含主机名/路径原文
        assert!(!a.contains("DESKTOP"));
    }

    #[test]
    fn directed_broadcast_math() {
        assert_eq!(
            directed_broadcast("192.168.1.5", "255.255.255.0"),
            Some(Ipv4Addr::new(192, 168, 1, 255))
        );
        assert_eq!(
            directed_broadcast("172.20.10.3", "255.255.255.240"),
            Some(Ipv4Addr::new(172, 20, 10, 15))
        );
        assert_eq!(
            directed_broadcast("10.1.2.3", "255.0.0.0"),
            Some(Ipv4Addr::new(10, 255, 255, 255))
        );
        // 非私有 / 坏掩码 / /32 / /0 一律 None
        assert_eq!(directed_broadcast("8.8.8.8", "255.255.255.0"), None);
        assert_eq!(directed_broadcast("192.168.1.5", "255.255.0.255"), None);
        assert_eq!(directed_broadcast("192.168.1.5", "255.255.255.255"), None);
        assert_eq!(directed_broadcast("192.168.1.5", "0.0.0.0"), None);
        assert_eq!(directed_broadcast("192.168.1.5", "abc"), None);
    }

    #[test]
    fn peer_table_dedupe_update_and_self_filter() {
        let mut table = PeerTable::new();
        // 自己的回声不收
        assert!(!table.observe(&beacon("self1", "我", 17890), "192.168.1.5", 1_000, "self1"));
        assert!(table.is_empty());
        // 同 id 重复信标只更新一条（改名+换 IP 跟随最新）
        assert!(table.observe(&beacon("p1", "小明", 17890), "192.168.1.6", 1_000, "self1"));
        assert!(table.observe(
            &beacon("p1", "小明新名", 17890),
            "192.168.1.9",
            4_000,
            "self1"
        ));
        assert_eq!(table.len(), 1);
        let snap = table.snapshot(4_000);
        assert_eq!(snap[0].name, "小明新名");
        assert_eq!(snap[0].address, "192.168.1.9");
        assert_eq!(snap[0].last_seen_ms, 4_000);
        // 同地址同端口换 id（对方重装）：旧条被替换不留双份
        assert!(table.observe(&beacon("p2", "小明", 17890), "192.168.1.9", 7_000, "self1"));
        assert_eq!(table.len(), 1);
        assert_eq!(table.snapshot(7_000)[0].id, "p2");
        // 同机第二实例（同地址不同端口）是另一个条目
        assert!(table.observe(
            &beacon("p3", "小明二号", 18090),
            "192.168.1.9",
            7_000,
            "self1"
        ));
        assert_eq!(table.len(), 2);
    }

    #[test]
    fn peer_table_rejects_public_and_clock_rollback() {
        let mut table = PeerTable::new();
        // 公网/畸形来源不进好友表；回环（同机双实例）放行
        assert!(!table.observe(&beacon("p1", "x", 17890), "8.8.8.8", 1_000, "self1"));
        assert!(!table.observe(&beacon("p1", "x", 17890), "not-an-ip", 1_000, "self1"));
        assert!(table.observe(&beacon("p1", "x", 17890), "127.0.0.1", 10_000, "self1"));
        // 时钟回拨后新信标不把 last_seen 拉回去提前过期
        assert!(table.observe(&beacon("p1", "x", 17890), "127.0.0.1", 5_000, "self1"));
        assert_eq!(table.snapshot(5_000)[0].last_seen_ms, 10_000);
        // stable_id 规范化：主机名大小写/路径斜杠差异同 id
        assert_eq!(
            stable_id("DESKTOP-ABC", 17890, "C:\\Users\\x\\data\\"),
            stable_id("desktop-abc ", 17890, "C:/Users/x/data")
        );
    }

    #[test]
    fn discovery_start_updates_config_and_disable_clears_peers() {
        // 预置 started 避免测试真拉线程绑 UDP 端口，只验
        // 配置更新/禁用清表的逻辑口径
        let service = DiscoveryService {
            inner: Arc::new(Mutex::new(Inner {
                started: true,
                ..Inner::default()
            })),
        };
        service.start(DiscoveryConfig {
            id: "self1".into(),
            name: "占位".into(),
            port: 1,
            version: String::new(),
        });
        service.start(DiscoveryConfig {
            id: "self1".into(),
            name: "真昵称".into(),
            port: 17890,
            version: "0.4.6".into(),
        });
        assert_eq!(service.snapshot(0).self_port, 17890, "重复 start 更新配置");
        {
            let mut inner = service.lock();
            inner
                .table
                .observe(&beacon("p1", "小明", 17890), "192.168.1.6", 1_000, "self1");
        }
        assert_eq!(service.snapshot(1_000).peers.len(), 1);
        service.mark_disabled("已关闭");
        let snap = service.snapshot(1_000);
        assert!(snap.peers.is_empty(), "禁用后好友表清空");
        assert_eq!(snap.hint, "已关闭");
    }

    #[test]
    fn peer_table_expiry_boundary() {
        let mut table = PeerTable::new();
        table.observe(&beacon("p1", "小明", 17890), "192.168.1.6", 10_000, "self1");
        table.observe(&beacon("p2", "小红", 17890), "192.168.1.7", 20_000, "self1");
        // age == 15s 仍保留，age > 15s 过期
        assert_eq!(table.snapshot(25_000).len(), 2);
        let snap = table.snapshot(25_001);
        assert_eq!(snap.len(), 1);
        assert_eq!(snap[0].id, "p2");
        // 全部过期后为空，prune 计数准确
        assert_eq!(table.prune(100_000), 1);
        assert!(table.is_empty());
        // 过期后重新听到信标可再入表
        table.observe(
            &beacon("p1", "小明", 17890),
            "192.168.1.6",
            100_000,
            "self1",
        );
        assert_eq!(table.snapshot(100_000).len(), 1);
    }

    #[test]
    fn peer_table_cap_evicts_oldest_and_sort_stable() {
        let mut table = PeerTable::new();
        for i in 0..MAX_PEERS {
            let id = format!("p{i:03}");
            table.observe(
                &beacon(&id, &format!("好友{i:03}"), 17890),
                &format!("192.168.1.{}", i % 250 + 2),
                1_000 + i as u64,
                "self1",
            );
        }
        assert_eq!(table.len(), MAX_PEERS);
        // 新好友进表挤掉最久没听到的 p000，真好友刷新后不被挤
        table.observe(
            &beacon("p001", "好友001", 17890),
            "192.168.1.3",
            12_000,
            "self1",
        );
        table.observe(
            &beacon("new1", "新好友", 17890),
            "192.168.1.200",
            12_000,
            "self1",
        );
        assert_eq!(table.len(), MAX_PEERS);
        let snap = table.snapshot(12_000);
        assert!(snap.iter().any(|p| p.id == "new1"));
        assert!(snap.iter().any(|p| p.id == "p001"));
        assert!(!snap.iter().any(|p| p.id == "p000"));
        // 排序：昵称序稳定（同输入同输出）
        let names: Vec<&str> = snap.iter().map(|p| p.name.as_str()).collect();
        let mut sorted = names.clone();
        sorted.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
        assert_eq!(names, sorted);
    }

    #[test]
    fn peer_flood_from_one_ip_cannot_evict_fresh_friend() {
        // 单 IP 伪造 id 洪泛：每 IP 上限封顶，真好友不被挤
        let mut table = PeerTable::new();
        assert!(table.observe(&beacon("friend1", "真好友", 17890),
            "192.168.1.6", 10_000, "self1"));
        for i in 0..200 {
            table.observe(&beacon(&format!("fake{i}"), "伪造", 20_000 + i as u16),
                "192.168.1.99", 10_000, "self1");
        }
        let snap = table.snapshot(10_000);
        assert!(snap.iter().any(|p| p.id == "friend1"), "真好友不被洪泛挤掉");
        assert_eq!(snap.iter().filter(|p| p.address == "192.168.1.99").count(),
            MAX_PEERS_PER_ADDRESS, "单 IP 名额封顶");
        // 满表且全新鲜：新 id 拒绝，不淘汰最近条目
        let mut full = PeerTable::new();
        for i in 0..MAX_PEERS {
            full.observe(&beacon(&format!("p{i:03}"), "好友", 17890),
                &format!("192.168.{}.{}", i / 250, i % 250 + 2), 10_000, "self1");
        }
        assert_eq!(full.len(), MAX_PEERS);
        assert!(!full.observe(&beacon("newbie", "新人", 17890),
            "192.168.9.9", 11_000, "self1"),
            "全表新鲜时不淘汰最近条目给新 id");
        assert_eq!(full.len(), MAX_PEERS);
        // 保护窗过后最旧可淘汰、新人可入
        assert!(full.observe(&beacon("newbie", "新人", 17890),
            "192.168.9.9", 10_000 + PEER_EVICT_PROTECT_MS + 1, "self1"));
    }

    #[test]
    fn peer_address_not_downgraded_to_loopback() {
        // 同机双实例：先收到局域网广播（真地址），后到
        // 回环信标只刷新时刻不把地址改成 127.0.0.1
        let mut table = PeerTable::new();
        assert!(table.observe(&beacon("p1", "队长", 17890),
            "192.168.1.5", 1_000, "self1"));
        assert!(table.observe(&beacon("p1", "队长", 17890),
            "127.0.0.1", 2_000, "self1"));
        let snap = table.snapshot(2_000);
        assert_eq!(snap[0].address, "192.168.1.5");
        assert_eq!(snap[0].last_seen_ms, 2_000);
        // 只有回环时照常收录（同机联调）
        let mut t2 = PeerTable::new();
        assert!(t2.observe(&beacon("p2", "x", 18090), "127.0.0.1", 1_000, "s"));
        assert_eq!(t2.snapshot(1_000)[0].address, "127.0.0.1");
        // announce_now / 指纹变化置立即广播标记
        let service = DiscoveryService {
            inner: Arc::new(Mutex::new(Inner::default())),
        };
        service.announce_now();
        assert!(service.lock().announce_now);
        service.lock().announce_now = false;
        service.set_room_hash(Some(crate::room_code_hash("371524")));
        assert!(service.lock().announce_now, "指纹变化立即广播");
    }

    #[test]
    fn dual_peer_discovery_protocol_simulation() {
        // 双机发现协议模拟（未真双机）：队长/队员各一份
        // PeerTable，信标经 encode->decode 真报文往返互收，
        // 含房间码指纹匹配、自己回声过滤、离线过期消失、
        // 回归刷新。真广播投递需两台电脑同 WiFi 实测；
        // 沙箱禁 UDP 广播时 e2e 发现段如实 SKIP。
        let cap_id = stable_id("cap-pc", 17890, "/data/cap");
        let mem_id = stable_id("mem-pc", 17890, "/data/mem");
        assert_ne!(cap_id, mem_id);
        let room_hash = crate::room_code_hash("371524");
        let cap_beacon = Beacon::new(&cap_id, "队长机", 17890, "0.4.62")
            .unwrap()
            .with_room_hash(Some(room_hash.clone()));
        let mem_beacon = Beacon::new(&mem_id, "队员机", 17890, "0.4.62").unwrap();
        let mut cap_table = PeerTable::new();
        let mut mem_table = PeerTable::new();
        // 互收对方信标（报文往返，不直传结构体）
        let wire = Beacon::decode(&cap_beacon.encode()).unwrap();
        assert!(mem_table.observe(&wire, "192.168.1.5", 10_000, &mem_id));
        let wire = Beacon::decode(&mem_beacon.encode()).unwrap();
        assert!(cap_table.observe(&wire, "192.168.1.6", 10_000, &cap_id));
        // 自己回声不收
        assert!(!cap_table.observe(&cap_beacon, "192.168.1.5", 10_000, &cap_id));
        // 队员按房间码指纹找到队长（findAndJoin 同口径）
        let found = mem_table
            .snapshot(10_000)
            .into_iter()
            .find(|p| p.room_hash.as_deref() == Some(room_hash.as_str()))
            .expect("按指纹找到队长");
        assert_eq!(found.address, "192.168.1.5");
        assert_eq!(found.port, 17890);
        assert_eq!(cap_table.snapshot(10_000)[0].name, "队员机");
        // 队员离线：TTL 过后队长表里消失（灰点/接管判定依据）
        assert!(cap_table.snapshot(10_000 + PEER_TTL_MS + 1).is_empty());
        // 队员回归：新信标重新收录
        assert!(cap_table.observe(&mem_beacon, "192.168.1.6", 30_000, &cap_id));
        assert_eq!(cap_table.snapshot(30_000).len(), 1);
        // 队长解散房间：信标不再带指纹，队员按码找不到
        let cap_no_room = Beacon::new(&cap_id, "队长机", 17890, "0.4.62").unwrap();
        let wire = Beacon::decode(&cap_no_room.encode()).unwrap();
        assert!(mem_table.observe(&wire, "192.168.1.5", 31_000, &mem_id));
        assert!(mem_table
            .snapshot(31_000)
            .iter()
            .all(|p| p.room_hash.is_none()));
    }
}
