//! 团队层纯逻辑：局域网同步邀请码 + 房间状态机。
//! 队长机建房、成员凭邀请码加入的 HTTP 同步仍在 sidecar；本 crate
//! 把其口径抽成纯逻辑（零依赖、时间/种子注入、可测）：
//! - 房间码：随机生成仍是 6 位数字（100000..=999999），队长也可
//!   自定义 4-12 位字母/数字/连字符（规范形转大写，见
//!   [`normalize_room_code`]）；只是局域网房间门牌，不是密码学凭据；
//! - 队长权威：状态镜像只有队长能推（`push_state`），成员拉取
//!   （`pull`，since 增量事件 + 最新状态），成员消息回推队长落库
//!   （`push`）；事件 seq 单调递增、保留最近 [`MAX_EVENTS`] 条
//!   （sidecar push 时 splice 到 1000 的口径，join/leave 同样裁剪）；
//! - 版本向量记录每个成员已见/已产生的最高 seq，用于断线重连
//!   判定（增量补齐 / 需全量重同步 / 已最新）与成员落后量。
//! 生成用可注入种子的 SplitMix64：生产环境由调用方以系统随机/
//! 时间种子注入，测试可复现。比 sidecar 更严一档：push/pull 要求
//! 已加入成员、保留事件类型（join/leave/close/state）不许成员伪造。
//!
//! core 长驻进程承接 sidecar 现行 team 路由时用 [`rooms`] 的
//! [`TeamRooms`]（与 sidecar `teamRooms` Map 逐字口径：队长不在
//! 成员表、push/pull 不验成员）；上方更严的 [`Room`] 状态机
//! 保留给后续收紧权限时切换。
//!
//! 局域网好友自动发现（UDP 广播信标）在 [`discover`]：core
//! 启动后周期广播、监听收集 peer，`team.discover` op 回列表。

pub mod collab;
pub mod discover;
pub mod invite;
pub mod lan;
pub mod presence;
pub mod remote;
pub mod rooms;
pub mod super_lane;
pub mod token;

pub use discover::{
    directed_broadcast, discovery, hostname_placeholder, sanitize_name, sanitize_version,
    stable_id, Beacon, DiscoveryConfig, DiscoverySnapshot, Peer, PeerTable, BEACON_INTERVAL_MS,
    DISCOVERY_PORT, MAX_PEERS, MAX_PEERS_PER_ADDRESS, PEER_EVICT_PROTECT_MS, PEER_TTL_MS,
};
pub use invite::{
    is_lan_url, outbox_backoff_ms, validate_invite, InviteInbox, InviteOutbox, InviteReceipt,
    OutboxInvite, TeamInvite, INVITE_RATE_MAX, INVITE_RATE_WINDOW_MS, INVITE_TTL_MS, MAX_INVITES,
    MAX_INVITES_PER_IP, OUTBOX_MAX, OUTBOX_MAX_ATTEMPTS,
};
pub use presence::{
    presence_verdict, PresenceSignals, PresenceState, PresenceVerdict, ACK_FRESH_MS,
    BEACON_FRESH_MS, HTTP_FRESH_MS, OFFLINE_GRACE_MS, PROFILE_FRESH_MS,
};
pub use lan::{
    is_private_ipv4, is_virtual_adapter_name, normalize_captain_url, rank_lan_addresses,
    LanAddress, LanInterfaceAddr, DEFAULT_CAPTAIN_PORT,
};
pub use remote::RemoteError;
pub use token::{
    pbkdf2_sha256_hex, sha256_hex, token_rotation_proof,
    verify_token_rotation_proof,
};
pub use rooms::{
    TeamEvent, TeamJoinOutcome, TeamPullOutcome, TeamPushResult, TeamRoom, TeamRooms,
    MAX_SUBTASKS_PER_MEMBER, MAX_SUBTASKS_PER_PARENT, ROOM_CODE_ALIAS_MS,
};

/// 邀请码数值范围（sidecar `randomInt(100000, 1000000)`）。
pub const CODE_MIN: u32 = 100_000;
pub const CODE_MAX: u32 = 999_999;

/// SplitMix64 伪随机发生器（种子注入，确定性可测）。
#[derive(Debug, Clone)]
pub struct CodeRng {
    state: u64,
}

impl CodeRng {
    pub fn new(seed: u64) -> Self {
        CodeRng { state: seed }
    }

    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// 生成一个邀请码（6 位数字字符串，首位非零）。
    pub fn next_code(&mut self) -> String {
        let span = (CODE_MAX - CODE_MIN + 1) as u64;
        // 拒绝采样去模偏差（span 不整除 2^64 时高段丢弃）
        let limit = u64::MAX - (u64::MAX % span);
        let mut x = self.next_u64();
        while x >= limit {
            x = self.next_u64();
        }
        format!("{}", CODE_MIN + (x % span) as u32)
    }
}

/// 一次性生成邀请码（种子由调用方提供，如系统时间纳秒异或进程随机）。
pub fn generate_code(seed: u64) -> String {
    CodeRng::new(seed).next_code()
}

/// 自定义房间码长度范围（字符数；只认 ASCII，字节数同字符数）。
pub const ROOM_CODE_MIN_LEN: usize = 4;
pub const ROOM_CODE_MAX_LEN: usize = 12;

/// 规范化房间码：去首尾空白、转大写后须为 4-12 位字母/
/// 数字/连字符，且首尾不能是连字符（中间连字符可连续）。
/// 旧随机 6 位数字码天然合法（含首位 0 的自定义数字码）。
/// 不合法回 None，调用方给人话提示；所有入口（建房/加入/
/// 推送/拉取/直邀/转让）先过这里再查房，大小写不敏感。
pub fn normalize_room_code(input: &str) -> Option<String> {
    let code = input.trim().to_ascii_uppercase();
    if !(ROOM_CODE_MIN_LEN..=ROOM_CODE_MAX_LEN).contains(&code.len())
        || code.starts_with('-')
        || code.ends_with('-')
        || !code
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return None;
    }
    Some(code)
}

/// 房间码格式校验（规范形口径）：已是规范形（大写、无首尾
/// 空白）且合自定义规则才算合法。用户原始输入先走
/// [`normalize_room_code`]，这里不吞空白/小写——注册表键、
/// 落盘与信标 hash 都只认规范形，避免同码两形分叉成两间房。
pub fn is_valid_code(code: &str) -> bool {
    normalize_room_code(code).as_deref() == Some(code)
}

/// 规范化成员输入的房间码（[`normalize_room_code`] 别名，
/// 旧调用口径保留）。
pub fn normalize_code(input: &str) -> Option<String> {
    normalize_room_code(input)
}

/// 房间码指纹慢哈希轮数（第3轮）：裸 sha256 指纹对
/// 6 位数字码等于明文——局域网抓到信标后 90 万次哈希
/// 秒破。PBKDF2 5 万轮把离线全空间成本抬到约 450 亿
/// 轮 HMAC；合法找房只算一次（队长侧按码缓存、队员
/// 前端 deriveBits 约几十毫秒）。
pub const ROOM_CODE_HASH_ITERATIONS: u32 = 50_000;
/// 房间码指纹（找房间用）：PBKDF2-HMAC-SHA256(规范形码,
/// salt="memchain-room-find-v2", 5 万轮) 前 8 字节 hex。
/// 队长信标只广播这个指纹，找房者本地算同式比对，不
/// 广播房间码原文。输入先 normalize，大小写/首尾空白
/// 不影响结果；不合法输入按 trim+大写原文哈希（调用方
/// 应只对合法码用，这里不 panic 也不回空串冒充无房）。
/// 旧版裸 sha256 指纹与新版不互认：跨版本按码查找不到
/// 时手动填地址+码加入不受影响（界面版本提示覆盖）。
pub fn room_code_hash(code: &str) -> String {
    let normalized = normalize_room_code(code)
        .unwrap_or_else(|| code.trim().to_ascii_uppercase());
    pbkdf2_sha256_hex(
        normalized.as_bytes(),
        b"memchain-room-find-v2",
        ROOM_CODE_HASH_ITERATIONS,
        8,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn generated_codes_always_valid_and_varied() {
        let mut rng = CodeRng::new(0x1234_5678_9abc_def0);
        let mut seen = HashSet::new();
        for _ in 0..1000 {
            let code = rng.next_code();
            assert!(is_valid_code(&code), "code={code}");
            seen.insert(code);
        }
        // 1000 次生成应高度分散（生日碰撞少量可接受）
        assert!(seen.len() > 990, "distinct={}", seen.len());
        // 同种子可复现（测试/排障口径）
        assert_eq!(generate_code(42), generate_code(42));
        assert_ne!(generate_code(42), generate_code(43));
    }

    #[test]
    fn code_validation_contract() {
        // 旧随机 6 位数字仍合法，自定义码放宽到 4-12 位
        assert!(is_valid_code("100000"));
        assert!(is_valid_code("999999"));
        assert!(is_valid_code("483920"));
        assert!(is_valid_code("099999")); // 自定义数字码首位可为 0
        assert!(is_valid_code("12345"));
        assert!(is_valid_code("1234567"));
        assert!(is_valid_code("TEAM-2026"));
        assert!(is_valid_code("ABCD"));
        assert!(is_valid_code("A--B")); // 中间连字符可连续
        assert!(is_valid_code("ABCDEFGHIJKL")); // 12 位上限
        // 规范形口径：小写/首尾空白不是规范形，先 normalize
        assert!(!is_valid_code("12a456"));
        assert!(!is_valid_code("team-2026"));
        assert!(!is_valid_code(" ABCD "));
        // 长度/字符/首尾连字符不合法
        assert!(!is_valid_code("ABC"));
        assert!(!is_valid_code("ABCDEFGHIJKLM")); // 13 位
        assert!(!is_valid_code("-ABCD"));
        assert!(!is_valid_code("ABCD-"));
        assert!(!is_valid_code("AB CD"));
        assert!(!is_valid_code("AB_CD"));
        assert!(!is_valid_code("房间码ABCD"));
        assert!(!is_valid_code(""));
        assert_eq!(normalize_code(" 483920 ").as_deref(), Some("483920"));
        assert_eq!(normalize_room_code(" team-2026 ").as_deref(), Some("TEAM-2026"));
        assert_eq!(normalize_room_code("abc"), None);
        assert_eq!(normalize_room_code("-abcd"), None);
        assert_eq!(normalize_room_code("abcd-"), None);
        assert_eq!(normalize_room_code("ab cd"), None);
    }

    #[test]
    fn room_code_hash_contract() {
        // PBKDF2 慢哈希前 16 位 hex（与前端 deriveBits 同式）
        let h = room_code_hash("TEAM-2026");
        assert_eq!(h.len(), 16);
        assert!(h.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()));
        assert_eq!(h, pbkdf2_sha256_hex(
            b"TEAM-2026", b"memchain-room-find-v2",
            ROOM_CODE_HASH_ITERATIONS, 8));
        // 不是裸 sha256：6 位码指纹不能离线秒破
        assert_ne!(h, sha256_hex(b"TEAM-2026")[..16]);
        assert_ne!(room_code_hash("483920"), sha256_hex(b"483920")[..16]);
        // 输入先 normalize：大小写/首尾空白同指纹
        assert_eq!(room_code_hash(" team-2026 "), h);
        assert_ne!(room_code_hash("TEAM-2027"), h);
    }
}

// ================= 房间状态机 =================

use std::collections::BTreeMap;
use std::fmt;

/// 房间事件保留上限（sidecar：`events.length > 1000` 时裁掉最旧的）。
pub const MAX_EVENTS: usize = 1000;
/// 成员在线判定默认阈值：距 last_seen 超过此毫秒数视为掉线
/// （sidecar 无心跳口径，Rust 侧先行；调用方可传自己的阈值）。
pub const DEFAULT_STALE_MS: u64 = 30_000;
/// 成员 push 不得伪造的保留事件类型（由状态机自身产生）。
pub const RESERVED_KINDS: [&str; 4] = ["join", "leave", "close", "state"];

/// 房间内角色：队长（建房者，状态权威）/ 成员。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
    Captain,
    Member,
}

/// 房间成员（sidecar members 是 id 集合；这里带角色与心跳时间）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Member {
    pub id: String,
    pub role: Role,
    pub joined_at: u64,
    pub last_seen: u64,
}

/// 成员列表视图（带按阈值算出的在线标记）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemberView {
    pub id: String,
    pub role: Role,
    pub joined_at: u64,
    pub last_seen: u64,
    pub online: bool,
}

/// 房间事件（sidecar `{seq,type,memberId,payload,at}` 口径）。
/// payload 为不透明文本（调用方放 JSON），状态事件不带 payload
/// （状态本体走 pull 的 state 字段，与 sidecar 一致）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RoomEvent {
    pub seq: u64,
    pub kind: String,
    pub member_id: String,
    pub payload: Option<String>,
    pub at: u64,
}

/// 团队层错误；文案尽量与 sidecar hint 一致。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TeamError {
    /// join 时房间不存在（sidecar 404「邀请码不对或队长未建房」）。
    BadCode,
    /// push/pull 时房间不存在（sidecar 404「房间不存在」）。
    RoomNotFound,
    /// 房间码格式不对（非 4-12 位字母/数字/连字符）。
    InvalidCode,
    /// 指定邀请码建房时码已被占用。
    CodeTaken,
    /// 房间已关闭（队长离开/主动关房），不再接受加入与推送。
    RoomClosed,
    /// 操作者不是房间成员。
    NotMember,
    /// 操作者不是队长（推状态/关房只有队长能做）。
    NotCaptain,
    /// memberId 为空（sidecar 缺省生成 uid，Rust 侧由调用方生成后传入）。
    EmptyMemberId,
    /// 成员试图伪造保留事件类型。
    ReservedKind(String),
}

impl fmt::Display for TeamError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TeamError::BadCode => write!(f, "邀请码不对或队长未建房"),
            TeamError::RoomNotFound => write!(f, "房间不存在"),
            TeamError::InvalidCode => {
                write!(f, "房间码格式不对（4-12 位字母、数字或连字符，首尾不能是连字符）")
            }
            TeamError::CodeTaken => write!(f, "邀请码已被占用"),
            TeamError::RoomClosed => write!(f, "房间已关闭"),
            TeamError::NotMember => write!(f, "不是房间成员，请先凭邀请码加入"),
            TeamError::NotCaptain => write!(f, "只有队长能做这个操作"),
            TeamError::EmptyMemberId => write!(f, "缺 memberId"),
            TeamError::ReservedKind(k) => write!(f, "事件类型 {k} 为系统保留，不能伪造"),
        }
    }
}
impl std::error::Error for TeamError {}

pub type TeamResult<T> = Result<T, TeamError>;

/// 版本向量：成员 id → 该成员已见/已产生的最高房间 seq。
/// push 时记到事件 seq，ack 时记到确认 seq；据此判定谁落后多少、
/// 重连要增量补齐还是全量重同步。merge 取逐项最大值（单调不回退）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct VersionVector {
    entries: BTreeMap<String, u64>,
}

/// 两个版本向量的关系（self 相对 other）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VvRelation {
    Equal,
    /// self 全面 ≥ other 且至少一项严格大于（self 更新）。
    Ahead,
    /// self 全面 ≤ other 且至少一项严格小于（self 更旧）。
    Behind,
    /// 互有大小（分叉，需合并/以队长权威为准）。
    Concurrent,
}

impl VersionVector {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn from_entries(entries: impl IntoIterator<Item = (String, u64)>) -> Self {
        let mut vv = VersionVector::new();
        for (id, seq) in entries {
            vv.observe(&id, seq);
        }
        vv
    }

    /// 某成员已见的最高 seq（无记录为 0）。
    pub fn get(&self, member_id: &str) -> u64 {
        self.entries.get(member_id).copied().unwrap_or(0)
    }

    /// 记录成员已见 seq（只进不退），返回记录后的值。
    pub fn observe(&mut self, member_id: &str, seq: u64) -> u64 {
        let e = self.entries.entry(member_id.to_string()).or_insert(0);
        *e = (*e).max(seq);
        *e
    }

    /// 合并另一个向量（逐项取 max），返回是否有变化。
    pub fn merge(&mut self, other: &VersionVector) -> bool {
        let mut changed = false;
        for (id, &seq) in &other.entries {
            if seq > self.get(id) {
                self.entries.insert(id.clone(), seq);
                changed = true;
            }
        }
        changed
    }

    pub fn relation(&self, other: &VersionVector) -> VvRelation {
        let (mut gt, mut lt) = (false, false);
        for id in self.entries.keys().chain(other.entries.keys()) {
            match self.get(id).cmp(&other.get(id)) {
                std::cmp::Ordering::Greater => gt = true,
                std::cmp::Ordering::Less => lt = true,
                std::cmp::Ordering::Equal => {}
            }
        }
        match (gt, lt) {
            (false, false) => VvRelation::Equal,
            (true, false) => VvRelation::Ahead,
            (false, true) => VvRelation::Behind,
            (true, true) => VvRelation::Concurrent,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// 全部条目（按成员 id 排序，可直接序列化下发）。
    pub fn entries(&self) -> Vec<(String, u64)> {
        self.entries.iter().map(|(k, &v)| (k.clone(), v)).collect()
    }
}

/// join 结果（sidecar 返回 `{memberId,members,seq}`，另加 reconnected
/// 区分首加入与断线重连——重连不重复进成员表，只刷新 last_seen）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JoinOutcome {
    pub member_id: String,
    pub reconnected: bool,
    /// 成员 id 列表（加入顺序，队长在最前）。
    pub members: Vec<String>,
    pub seq: u64,
}

/// pull 结果（sidecar 返回 `{seq,members,events,state}`，另带状态版本
/// 与版本向量；truncated=true 表示 since 之前的事件已被裁剪，
/// 调用方应以 state 全量重同步而不是只补事件）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullOutcome {
    pub seq: u64,
    pub members: Vec<String>,
    pub events: Vec<RoomEvent>,
    /// 队长权威状态镜像（不透明文本，调用方放 JSON；未推过为 None）。
    pub state: Option<String>,
    pub state_version: u64,
    pub version_vector: VersionVector,
    pub truncated: bool,
    pub closed: bool,
}

/// 队长推状态结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StatePushOutcome {
    pub seq: u64,
    pub state_version: u64,
}

/// 断线重连判定：成员带着自己最后见到的 seq 回来，该怎么补。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReconnectVerdict {
    /// 已是最新，无需补。
    UpToDate { seq: u64 },
    /// 事件还在保留窗口内，pull(since=last_seq) 增量补齐即可。
    Incremental { missed: u64, seq: u64 },
    /// 需全量重同步：错过的事件已被裁剪，或成员 seq 比队长还大
    /// （队长重启/换了新房，旧 seq 不可信）。
    FullResync { seq: u64, reason: ResyncReason },
    /// 房间不存在（队长未建房/已解散）。
    RoomGone,
    /// 房间已关闭。
    Closed,
    /// 不是成员，需重新凭邀请码加入。
    NotMember,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResyncReason {
    EventsTrimmed,
    AheadOfCaptain,
}

/// 一个团队房间（队长机上的权威状态机）。
#[derive(Debug, Clone)]
pub struct Room {
    code: String,
    captain_id: String,
    created_at: u64,
    closed: bool,
    members: BTreeMap<String, Member>,
    seq: u64,
    events: Vec<RoomEvent>,
    state: Option<String>,
    state_version: u64,
    vv: VersionVector,
}

impl Room {
    /// 建房：队长自动成为首个成员。code 须为合法邀请码，
    /// captain_id 非空。建房本身不产生事件（sidecar create 只建空房，
    /// 首个 join 事件 seq=1）。
    pub fn new(code: &str, captain_id: &str, now: u64) -> TeamResult<Room> {
        if !is_valid_code(code) {
            return Err(TeamError::InvalidCode);
        }
        if captain_id.trim().is_empty() {
            return Err(TeamError::EmptyMemberId);
        }
        let mut members = BTreeMap::new();
        members.insert(
            captain_id.to_string(),
            Member {
                id: captain_id.to_string(),
                role: Role::Captain,
                joined_at: now,
                last_seen: now,
            },
        );
        Ok(Room {
            code: code.to_string(),
            captain_id: captain_id.to_string(),
            created_at: now,
            closed: false,
            members,
            seq: 0,
            events: Vec::new(),
            state: None,
            state_version: 0,
            vv: VersionVector::new(),
        })
    }

    pub fn code(&self) -> &str {
        &self.code
    }
    pub fn captain_id(&self) -> &str {
        &self.captain_id
    }
    pub fn created_at(&self) -> u64 {
        self.created_at
    }
    pub fn is_closed(&self) -> bool {
        self.closed
    }
    pub fn seq(&self) -> u64 {
        self.seq
    }
    pub fn state_version(&self) -> u64 {
        self.state_version
    }
    pub fn version_vector(&self) -> &VersionVector {
        &self.vv
    }
    pub fn contains(&self, member_id: &str) -> bool {
        self.members.contains_key(member_id)
    }
    pub fn member_count(&self) -> usize {
        self.members.len()
    }

    /// 成员 id 列表（加入顺序，队长最前；同刻按 id 排序保证确定性）。
    pub fn member_ids(&self) -> Vec<String> {
        let mut ms: Vec<&Member> = self.members.values().collect();
        ms.sort_by(|a, b| {
            (a.role != Role::Captain, a.joined_at, &a.id).cmp(&(
                b.role != Role::Captain,
                b.joined_at,
                &b.id,
            ))
        });
        ms.into_iter().map(|m| m.id.clone()).collect()
    }

    /// 成员列表（含在线标记：now-last_seen <= stale_ms 为在线）。
    pub fn members(&self, now: u64, stale_ms: u64) -> Vec<MemberView> {
        self.member_ids()
            .into_iter()
            .map(|id| {
                let m = &self.members[&id];
                MemberView {
                    online: now.saturating_sub(m.last_seen) <= stale_ms,
                    id: m.id.clone(),
                    role: m.role,
                    joined_at: m.joined_at,
                    last_seen: m.last_seen,
                }
            })
            .collect()
    }

    /// 已掉线（超过阈值没心跳）的成员 id（队长也算，队长掉线即房间不可达）。
    pub fn stale_members(&self, now: u64, stale_ms: u64) -> Vec<String> {
        self.members(now, stale_ms)
            .into_iter()
            .filter(|m| !m.online)
            .map(|m| m.id)
            .collect()
    }

    fn append_event(
        &mut self,
        kind: &str,
        member_id: &str,
        payload: Option<String>,
        now: u64,
    ) -> u64 {
        self.seq += 1;
        let seq = self.seq;
        self.events.push(RoomEvent {
            seq,
            kind: kind.to_string(),
            member_id: member_id.to_string(),
            payload,
            at: now,
        });
        if self.events.len() > MAX_EVENTS {
            let drop = self.events.len() - MAX_EVENTS;
            self.events.drain(..drop);
        }
        self.vv.observe(member_id, seq);
        seq
    }

    fn require_open(&self) -> TeamResult<()> {
        if self.closed {
            Err(TeamError::RoomClosed)
        } else {
            Ok(())
        }
    }

    fn require_member(&self, member_id: &str) -> TeamResult<()> {
        if self.contains(member_id) {
            Ok(())
        } else {
            Err(TeamError::NotMember)
        }
    }

    /// 凭邀请码加入（码的核对在 Registry 层按 code 找房，这里是房内
    /// 状态迁移）。已在房内再 join = 断线重连：不重复入表、刷新
    /// last_seen，事件仍记 join（sidecar 口径），outcome 标 reconnected。
    pub fn join(&mut self, member_id: &str, now: u64) -> TeamResult<JoinOutcome> {
        self.require_open()?;
        if member_id.trim().is_empty() {
            return Err(TeamError::EmptyMemberId);
        }
        let reconnected = if let Some(m) = self.members.get_mut(member_id) {
            m.last_seen = m.last_seen.max(now);
            true
        } else {
            self.members.insert(
                member_id.to_string(),
                Member {
                    id: member_id.to_string(),
                    role: Role::Member,
                    joined_at: now,
                    last_seen: now,
                },
            );
            false
        };
        let seq = self.append_event("join", member_id, None, now);
        Ok(JoinOutcome {
            member_id: member_id.to_string(),
            reconnected,
            members: self.member_ids(),
            seq,
        })
    }

    /// 离开：普通成员移除并记 leave 事件；队长离开 = 关房
    /// （成员表保留供最后一次 pull，之后 join/push 全拒）。
    pub fn leave(&mut self, member_id: &str, now: u64) -> TeamResult<u64> {
        self.require_member(member_id)?;
        if member_id == self.captain_id {
            return self.close(member_id, now);
        }
        self.members.remove(member_id);
        Ok(self.append_event("leave", member_id, None, now))
    }

    /// 队长关房。
    pub fn close(&mut self, captain_id: &str, now: u64) -> TeamResult<u64> {
        if captain_id != self.captain_id {
            return Err(TeamError::NotCaptain);
        }
        if self.closed {
            return Ok(self.seq); // 重复关房幂等
        }
        self.closed = true;
        Ok(self.append_event("close", captain_id, None, now))
    }

    /// 心跳：刷新 last_seen（pull/push/join 也会刷新）。
    pub fn heartbeat(&mut self, member_id: &str, now: u64) -> TeamResult<()> {
        match self.members.get_mut(member_id) {
            Some(m) => {
                // 单调不回退：时钟回拨时旧心跳覆盖会让在线
                // 成员被误判掉线（在线标识闪烁/误接管）。
                m.last_seen = m.last_seen.max(now);
                Ok(())
            }
            None => Err(TeamError::NotMember),
        }
    }

    /// 成员消息回推（sidecar push：type 缺省 message）。保留类型拒绝，
    /// 防成员伪造 join/state 污染权威流。
    pub fn push(
        &mut self,
        member_id: &str,
        kind: &str,
        payload: Option<String>,
        now: u64,
    ) -> TeamResult<u64> {
        self.require_open()?;
        self.require_member(member_id)?;
        let kind = if kind.trim().is_empty() {
            "message"
        } else {
            kind.trim()
        };
        if RESERVED_KINDS.contains(&kind) {
            return Err(TeamError::ReservedKind(kind.to_string()));
        }
        self.heartbeat(member_id, now)?;
        Ok(self.append_event(kind, member_id, payload, now))
    }

    /// 队长权威状态推送：只有队长能推，state_version 递增，
    /// 事件流记一条 state（本体经 pull 下发）。成员推状态直接拒——
    /// 成员侧状态以队长镜像为准（sidecar sync-from 覆盖本地口径）。
    pub fn push_state(
        &mut self,
        captain_id: &str,
        state: String,
        now: u64,
    ) -> TeamResult<StatePushOutcome> {
        self.require_open()?;
        if captain_id != self.captain_id {
            return Err(TeamError::NotCaptain);
        }
        self.state = Some(state);
        self.state_version += 1;
        let state_version = self.state_version;
        self.heartbeat(captain_id, now)?;
        let seq = self.append_event("state", captain_id, None, now);
        Ok(StatePushOutcome { seq, state_version })
    }

    /// 成员拉取：since 之后的增量事件 + 队长最新状态。
    /// since 早于保留窗口时 truncated=true（事件补不全，须全量重同步）。
    /// 关房后仍可 pull（拿最终状态），closed 标记随结果下发。
    pub fn pull(&mut self, member_id: &str, since: u64, now: u64) -> TeamResult<PullOutcome> {
        self.require_member(member_id)?;
        self.heartbeat(member_id, now)?;
        let earliest = self.events.first().map(|e| e.seq);
        // since 超过房间 seq（队长重启/换房序号重置）同样
        // 标 truncated：原实现只查窗口下界，重置后 pull
        // 回空增量+truncated=false，成员把空增量当已最新、
        // 永远停在旧状态（rooms::pull 已修同款，这里补齐）。
        let truncated = since > self.seq
            || match earliest {
                Some(first) => since + 1 < first,
                None => since < self.seq,
            };
        Ok(PullOutcome {
            seq: self.seq,
            members: self.member_ids(),
            events: self
                .events
                .iter()
                .filter(|e| e.seq > since)
                .cloned()
                .collect(),
            state: self.state.clone(),
            state_version: self.state_version,
            version_vector: self.vv.clone(),
            truncated,
            closed: self.closed,
        })
    }

    /// 成员确认已同步到 seq（更新版本向量；超过房间 seq 的确认钳到
    /// 房间 seq，防成员虚报进度）。
    pub fn ack(&mut self, member_id: &str, seq: u64) -> TeamResult<u64> {
        self.require_member(member_id)?;
        Ok(self.vv.observe(member_id, seq.min(self.seq)))
    }

    /// 各成员落后房间 seq 的量（队长除外；0 = 已跟上），落后多者在前。
    pub fn lagging_members(&self) -> Vec<(String, u64)> {
        let mut out: Vec<(String, u64)> = self
            .members
            .keys()
            .filter(|id| id.as_str() != self.captain_id)
            .map(|id| (id.clone(), self.seq.saturating_sub(self.vv.get(id))))
            .collect();
        out.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        out
    }

    /// 断线重连判定（房内版；房间不存在的情形见 Registry 版）。
    pub fn assess_reconnect(&self, member_id: &str, last_seq: u64) -> ReconnectVerdict {
        if self.closed {
            return ReconnectVerdict::Closed;
        }
        if !self.contains(member_id) {
            return ReconnectVerdict::NotMember;
        }
        if last_seq > self.seq {
            return ReconnectVerdict::FullResync {
                seq: self.seq,
                reason: ResyncReason::AheadOfCaptain,
            };
        }
        if last_seq == self.seq {
            return ReconnectVerdict::UpToDate { seq: self.seq };
        }
        let earliest = self.events.first().map(|e| e.seq).unwrap_or(self.seq + 1);
        if last_seq + 1 < earliest {
            ReconnectVerdict::FullResync {
                seq: self.seq,
                reason: ResyncReason::EventsTrimmed,
            }
        } else {
            ReconnectVerdict::Incremental {
                missed: self.seq - last_seq,
                seq: self.seq,
            }
        }
    }
}

/// 房间注册表（sidecar 模块级 `teamRooms` Map 的纯逻辑版）：
/// 按邀请码找房，建房时生成不撞码的邀请码。
#[derive(Debug, Clone, Default)]
pub struct RoomRegistry {
    rooms: BTreeMap<String, Room>,
}

impl RoomRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn room_count(&self) -> usize {
        self.rooms.len()
    }

    /// 全部邀请码（排序，确定性）。
    pub fn codes(&self) -> Vec<String> {
        self.rooms.keys().cloned().collect()
    }

    pub fn room(&self, code: &str) -> Option<&Room> {
        // 自定义码大小写不敏感：先规范化再查（旧 6 位数字不受影响）
        let key = normalize_room_code(code)?;
        self.rooms.get(&key)
    }

    pub fn room_mut(&mut self, code: &str) -> Option<&mut Room> {
        let key = normalize_room_code(code)?;
        self.rooms.get_mut(&key)
    }

    /// 建房并生成邀请码（种子注入；撞码自动换下一个，sidecar 未做
    /// 去重、撞码会复用旧房，这里更严：新房必是新码）。
    /// 返回邀请码，调用方按 sidecar 口径落 kv `team-room` 并提示成员。
    pub fn create_room(&mut self, captain_id: &str, seed: u64, now: u64) -> TeamResult<String> {
        let mut rng = CodeRng::new(seed);
        loop {
            let code = rng.next_code();
            if !self.rooms.contains_key(&code) {
                let room = Room::new(&code, captain_id, now)?;
                self.rooms.insert(code.clone(), room);
                return Ok(code);
            }
        }
    }

    /// 以指定邀请码建房（恢复/测试用）；码非法或已被占用则拒。
    pub fn create_room_with_code(
        &mut self,
        code: &str,
        captain_id: &str,
        now: u64,
    ) -> TeamResult<()> {
        let code = normalize_code(code).ok_or(TeamError::InvalidCode)?;
        if self.rooms.contains_key(&code) {
            return Err(TeamError::CodeTaken);
        }
        let room = Room::new(&code, captain_id, now)?;
        self.rooms.insert(code, room);
        Ok(())
    }

    /// 凭邀请码加入（sidecar join：房不存在 404「邀请码不对或队长未建房」）。
    pub fn join(&mut self, code: &str, member_id: &str, now: u64) -> TeamResult<JoinOutcome> {
        let key = normalize_room_code(code).ok_or(TeamError::BadCode)?;
        let room = self.rooms.get_mut(&key).ok_or(TeamError::BadCode)?;
        room.join(member_id, now)
    }

    /// 成员消息回推（sidecar push：房不存在 404「房间不存在」）。
    pub fn push(
        &mut self,
        code: &str,
        member_id: &str,
        kind: &str,
        payload: Option<String>,
        now: u64,
    ) -> TeamResult<u64> {
        let key = normalize_room_code(code).ok_or(TeamError::RoomNotFound)?;
        let room = self
            .rooms
            .get_mut(&key)
            .ok_or(TeamError::RoomNotFound)?;
        room.push(member_id, kind, payload, now)
    }

    /// 队长推权威状态。
    pub fn push_state(
        &mut self,
        code: &str,
        captain_id: &str,
        state: String,
        now: u64,
    ) -> TeamResult<StatePushOutcome> {
        let key = normalize_room_code(code).ok_or(TeamError::RoomNotFound)?;
        let room = self
            .rooms
            .get_mut(&key)
            .ok_or(TeamError::RoomNotFound)?;
        room.push_state(captain_id, state, now)
    }

    /// 成员拉取增量 + 队长状态（sidecar pull）。
    pub fn pull(
        &mut self,
        code: &str,
        member_id: &str,
        since: u64,
        now: u64,
    ) -> TeamResult<PullOutcome> {
        let key = normalize_room_code(code).ok_or(TeamError::RoomNotFound)?;
        let room = self
            .rooms
            .get_mut(&key)
            .ok_or(TeamError::RoomNotFound)?;
        room.pull(member_id, since, now)
    }

    /// 断线重连判定（含房间不存在 → RoomGone，成员应重新找队长要码）。
    pub fn assess_reconnect(&self, code: &str, member_id: &str, last_seq: u64) -> ReconnectVerdict {
        match self.room(code) {
            None => ReconnectVerdict::RoomGone,
            Some(room) => room.assess_reconnect(member_id, last_seq),
        }
    }

    /// 解散房间（仅队长）；返回是否真删掉。关房不清表、解散才清。
    pub fn dissolve(&mut self, code: &str, captain_id: &str) -> TeamResult<bool> {
        match self.room(code) {
            None => Err(TeamError::RoomNotFound),
            Some(room) if room.captain_id() != captain_id => Err(TeamError::NotCaptain),
            Some(room) => {
                let key = room.code().to_string();
                Ok(self.rooms.remove(&key).is_some())
            }
        }
    }
}

#[cfg(test)]
mod room_tests {
    use super::*;

    fn registry_with_room() -> (RoomRegistry, String) {
        let mut reg = RoomRegistry::new();
        let code = reg.create_room("cap", 42, 1_000).unwrap();
        (reg, code)
    }

    #[test]
    fn create_join_members_and_reconnect() {
        let (mut reg, code) = registry_with_room();
        assert!(is_valid_code(&code));
        // 码不对 / 队长未建房：sidecar 同款文案
        let err = reg.join("000000", "m1", 1_100).unwrap_err();
        assert_eq!(err.to_string(), "邀请码不对或队长未建房");
        let j1 = reg.join(&code, "m1", 1_100).unwrap();
        assert!(!j1.reconnected);
        assert_eq!(j1.members, vec!["cap", "m1"]); // 队长在最前
        assert_eq!(j1.seq, 1); // 首个 join 事件 seq=1
        reg.join(&code, "m2", 1_200).unwrap();
        // 断线重连：不重复入表、标 reconnected
        let j2 = reg.join(&code, "m1", 5_000).unwrap();
        assert!(j2.reconnected);
        assert_eq!(j2.members.len(), 3);
        let room = reg.room(&code).unwrap();
        assert_eq!(room.member_count(), 3);
        // 在线判定：m1 刚重连在线，m2 超过阈值掉线
        let views = room.members(5_000, DEFAULT_STALE_MS);
        assert!(views.iter().find(|v| v.id == "m1").unwrap().online);
        assert_eq!(
            room.stale_members(34_000, DEFAULT_STALE_MS),
            vec!["cap", "m2"]
        );
        // 空 memberId 拒（uid 由调用方生成）
        assert_eq!(reg.join(&code, " ", 5_100), Err(TeamError::EmptyMemberId));
    }

    #[test]
    fn captain_authoritative_state_push_pull() {
        let (mut reg, code) = registry_with_room();
        reg.join(&code, "m1", 1_100).unwrap();
        // 成员推状态被拒：状态以队长为准
        assert_eq!(
            reg.push_state(&code, "m1", "{}".into(), 1_200),
            Err(TeamError::NotCaptain)
        );
        let out = reg
            .push_state(&code, "cap", "{\"v\":1}".into(), 1_300)
            .unwrap();
        assert_eq!(out.state_version, 1);
        reg.push(&code, "m1", "", Some("hi".into()), 1_400).unwrap(); // 缺省 message
                                                                      // 成员增量拉取：since 之后的事件 + 队长状态 + 版本向量
        let pull = reg.pull(&code, "m1", 1, 1_500).unwrap();
        assert_eq!(pull.state.as_deref(), Some("{\"v\":1}"));
        assert_eq!(pull.state_version, 1);
        assert_eq!(pull.members, vec!["cap", "m1"]);
        assert_eq!(
            pull.events
                .iter()
                .map(|e| e.kind.as_str())
                .collect::<Vec<_>>(),
            vec!["state", "message"]
        );
        assert!(!pull.truncated && !pull.closed);
        assert_eq!(pull.version_vector.get("cap"), out.seq);
        // 非成员拉取/推送被拒；保留类型不许伪造
        assert_eq!(
            reg.pull(&code, "outsider", 0, 1_600),
            Err(TeamError::NotMember)
        );
        assert_eq!(
            reg.push(&code, "m1", "state", None, 1_600),
            Err(TeamError::ReservedKind("state".into()))
        );
        assert_eq!(
            reg.push("999999", "m1", "message", None, 1_600),
            Err(TeamError::RoomNotFound)
        );
    }

    #[test]
    fn leave_close_and_dissolve() {
        let (mut reg, code) = registry_with_room();
        reg.join(&code, "m1", 1_100).unwrap();
        reg.join(&code, "m2", 1_200).unwrap();
        let room = reg.room_mut(&code).unwrap();
        room.leave("m2", 1_300).unwrap();
        assert_eq!(room.member_ids(), vec!["cap", "m1"]);
        // 成员不能关房；队长关房后 join/push 拒、pull 仍可拿最终状态
        assert_eq!(room.close("m1", 1_400), Err(TeamError::NotCaptain));
        room.close("cap", 1_500).unwrap();
        assert_eq!(room.join("m3", 1_600), Err(TeamError::RoomClosed));
        assert_eq!(
            room.push("m1", "message", None, 1_600),
            Err(TeamError::RoomClosed)
        );
        assert!(room.pull("m1", 0, 1_700).unwrap().closed);
        // 重复关房幂等；解散只有队长能做
        assert!(room.close("cap", 1_800).is_ok());
        assert_eq!(reg.dissolve(&code, "m1"), Err(TeamError::NotCaptain));
        assert!(reg.dissolve(&code, "cap").unwrap());
        assert_eq!(reg.room_count(), 0);
    }

    #[test]
    fn reconnect_verdicts_and_trimming() {
        let (mut reg, code) = registry_with_room();
        reg.join(&code, "m1", 1_100).unwrap();
        reg.push_state(&code, "cap", "s1".into(), 1_200).unwrap();
        let seq = reg.room(&code).unwrap().seq();
        assert_eq!(
            reg.assess_reconnect(&code, "m1", seq),
            ReconnectVerdict::UpToDate { seq }
        );
        assert_eq!(
            reg.assess_reconnect(&code, "m1", seq - 1),
            ReconnectVerdict::Incremental { missed: 1, seq }
        );
        // 成员 seq 比队长大（队长重启换房）：全量重同步
        assert_eq!(
            reg.assess_reconnect(&code, "m1", seq + 9),
            ReconnectVerdict::FullResync {
                seq,
                reason: ResyncReason::AheadOfCaptain
            }
        );
        assert_eq!(
            reg.assess_reconnect(&code, "ghost", 0),
            ReconnectVerdict::NotMember
        );
        assert_eq!(
            reg.assess_reconnect("000000", "m1", 0),
            ReconnectVerdict::RoomGone
        );
        // 事件裁剪到 MAX_EVENTS 后，太旧的 since 必须全量重同步
        let room = reg.room_mut(&code).unwrap();
        for i in 0..(MAX_EVENTS + 5) {
            room.push("m1", "message", Some(i.to_string()), 2_000 + i as u64)
                .unwrap();
        }
        assert!(matches!(
            room.assess_reconnect("m1", 1),
            ReconnectVerdict::FullResync {
                reason: ResyncReason::EventsTrimmed,
                ..
            }
        ));
        let pull = room.pull("m1", 1, 9_999).unwrap();
        assert!(pull.truncated);
        assert_eq!(pull.events.len(), MAX_EVENTS);
        // since 超过房间 seq（序号重置）：空增量必须标
        // truncated，不能让成员误以为已最新
        let seq_now = room.seq();
        let pull = room.pull("m1", seq_now + 100, 9_999).unwrap();
        assert!(pull.events.is_empty() && pull.truncated);
        // 心跳时钟回拨不把在线成员打成掉线
        room.heartbeat("m1", 50_000).unwrap();
        room.heartbeat("m1", 40_000).unwrap();
        assert!(
            room.members(50_000, DEFAULT_STALE_MS)
                .iter()
                .find(|v| v.id == "m1")
                .unwrap()
                .online
        );
    }

    #[test]
    fn version_vector_merge_relation_and_lag() {
        let mut a = VersionVector::from_entries([("m1".into(), 3), ("m2".into(), 1)]);
        let b = VersionVector::from_entries([("m1".into(), 2), ("m2".into(), 5)]);
        assert_eq!(a.relation(&b), VvRelation::Concurrent);
        assert!(a.merge(&b));
        assert_eq!(a.entries(), vec![("m1".into(), 3), ("m2".into(), 5)]);
        assert!(!a.merge(&b)); // 再合并无变化（单调）
        assert_eq!(a.relation(&b), VvRelation::Ahead);
        assert_eq!(b.relation(&a), VvRelation::Behind);
        assert_eq!(a.relation(&a.clone()), VvRelation::Equal);
        a.observe("m1", 2); // 只进不退
        assert_eq!(a.get("m1"), 3);

        // ack + 落后量：虚报进度钳到房间 seq
        let (mut reg, code) = registry_with_room();
        reg.join(&code, "m1", 1_100).unwrap();
        reg.join(&code, "m2", 1_200).unwrap();
        reg.push_state(&code, "cap", "s".into(), 1_300).unwrap();
        let room = reg.room_mut(&code).unwrap();
        let seq = room.seq();
        assert_eq!(room.ack("m1", seq + 100).unwrap(), seq);
        assert_eq!(
            room.lagging_members(),
            vec![("m2".into(), seq - 2), ("m1".into(), 0)]
        );
        assert_eq!(room.ack("ghost", 1), Err(TeamError::NotMember));
    }

    #[test]
    fn create_room_codes_never_collide() {
        let mut reg = RoomRegistry::new();
        let mut codes = std::collections::HashSet::new();
        for i in 0..50u64 {
            // 同种子反复建房也不能撞码（自动换下一个）
            let code = reg.create_room("cap", 7, 1_000 + i).unwrap();
            assert!(codes.insert(code));
        }
        assert_eq!(reg.room_count(), 50);
        let taken = reg.codes()[0].clone();
        assert_eq!(
            reg.create_room_with_code(&taken, "cap", 2_000),
            Err(TeamError::CodeTaken)
        );
        assert_eq!(
            reg.create_room_with_code("abc", "cap", 2_000),
            Err(TeamError::InvalidCode)
        );
        assert!(reg.create_room_with_code(" 654321 ", "cap", 2_000).is_ok());
    }
}

pub use super_lane::{aggregate, takeover_allowed, AggregateVerdict, LaneMeter, LeaseBook, LeaseState, ModelLease};
