//! 局域网协同事件层：队长权威星型 + 单调 seq 事件日志。
//!
//! 设计见 docs/team-collab-design.md。要点：并发对象是聊天/任务/
//! 状态这类追加或字段级更新，不是多人同改一段文本，故不用
//! CRDT/OT——队长机中心定序（seq 全序）+ 纯函数 reducer 即可
//! 收敛：同一事件集合任意到达顺序、重复到达，视图逐字一致。
//! 本模块是真值口径：push 权限矩阵（远程成员白名单/队长专属
//! 类型）与事件归约；前端 `app/src/lib/teamCollab.ts` 同口径镜像。

use std::collections::{BTreeMap, HashSet};

use serde_json::Value;

/// 队长在事件流里的固定 memberId（前端 teamPush 缺省口径）。
pub const CAPTAIN_ID: &str = "captain";
/// 聊天单条上限（字符）：防成员机误发/恶意灌爆房间日志。
pub const CHAT_MAX_CHARS: usize = 2_000;
/// 队员快照上限（序列化字节）：队长只读看队员对话用，
/// 比队长快照（8MB 前端上限）小一档，局域网传输不堵聊天。
pub const MEMBER_SNAPSHOT_MAX_BYTES: usize = 2_000_000;
/// 小事件（资料/子任务/状态/转让接任）payload 上限（序列化
/// 字节）：这些事件本体只有昵称/标题/状态几个短字段，16KB
/// 已很宽裕；不设限时成员机可灌 MB 级 profile 事件把房间
/// 日志与队长落盘撑爆，聊天/任务被裁剪丢失。
pub const SMALL_EVENT_MAX_BYTES: usize = 16_384;
/// 聊天 payload 上限（第3轮放宽到 256KB 容图片/小文件
/// 附件 base64）：正文另有 CHAT_MAX_CHARS 字数上限，附件
/// 本体另有 CHAT_ATTACHMENT_MAX_BYTES；再大就走分配对话
/// 附件/文件分享，不灌房间日志与每次全量落盘。
pub const CHAT_PAYLOAD_MAX_BYTES: usize = 262_144;
/// 聊天附件本体上限（原始字节）：图片前端先压缩到此内，
/// 文件超限明说改走任务对话附件。
pub const CHAT_ATTACHMENT_MAX_BYTES: usize = 180_000;
/// 远程（局域网成员机）可推的事件类型白名单。
pub const REMOTE_KINDS: [&str; 12] = [
    "chat",
    "profile",
    "task-status",
    "subtask",
    "member-snapshot",
    "transfer-accept",
    "ready",
    "leave",
    // 接管同意/拒绝回执：只有被请求队员本人能发（归约层
    // 按 requestId 对人，冒名回执不生效）
    "takeover-response",
    // 超级智能体进房申请全部模型（2026-12-28）：只要在
    // 同一房间就能申请队友全部模型，不用 IP 添加/先加
    // 好友。申请/密封授权回执/撤销经房间事件传输，归约层
    // 按 requestId 对人（只有被申请者回执、申请双方撤销
    // 有效），令牌只在密封回执里、明文不进房间日志。
    "super-request", "super-response", "super-revoke",
];
/// 队长专属类型：远程一律拒绝（防成员伪造分派/镜像/转让/
/// 技能作用域/改房间码）。skill-scope 是队长给对话定的
/// Skill/MCP 作用域，room-code 是改名通知（真值走
/// team.changeCode 落事件），成员伪造任一都会把全队带偏。
pub const CAPTAIN_KINDS: [&str; 14] = [
    "snapshot", "task", "transfer", "dissolve", "reopen",
    "takeover", "reassign", "kick", "unban", "announce",
    "skill-scope", "room-code", "model-assign",
    // 接管请求：队长发、对方弹窗同意/拒绝后才真接管
    "takeover-request",
];
/// profile 上报的可用模型列表上限（前端 teamCollab
/// MAX_AVAILABLE_MODELS 同数值）：profile payload 有
/// 16KB 上限，列表封顶防心跳被拒、在线点全灰。
pub const MAX_AVAILABLE_MODELS: usize = 60;
/// skill-scope / room-code 本地 payload 上限（序列化字节）：
/// 作用域本体是对话 id + skill 名单、改名通知只有新码，
/// 64KB 已很宽裕；远程已被 CAPTAIN_KINDS 拒，这里防队长
/// 本机误推 MB 级作用域灌爆房间日志与每次全量落盘。
pub const CAPTAIN_SCOPE_EVENT_MAX_BYTES: usize = 65_536;
/// 在线判定窗（毫秒）：资料心跳在此窗内算在线，与前端
/// teamCollab isOnlineAt 同数值（容忍两次心跳丢失）。
pub const ONLINE_WINDOW_MS: i64 = 35_000;
/// 接管同意过期宽限（毫秒）：请求过期后此窗内回执的同意
/// 仍可执行（与前端握手 effect 同数值），再旧须重新请求，
/// 不凭陈旧同意抢活。
pub const TAKEOVER_CONSENT_GRACE_MS: i64 = 5 * 60_000;
/// 归约层拒绝记录保留上限（条）：只留最近，防刷事件撑爆视图。
pub const MAX_TAKEOVER_REJECTIONS: usize = 50;
/// 五排上限：队长 + 最多 4 名队员。
pub const MAX_TEAM_MEMBERS: usize = 4;
/// memberId 上限（字符）：本机生成约 20 字符，128 已很宽裕；
/// 不设限时局域网任意机器可拿 MB 级 id join，把成员名单、
/// 事件 memberId 与每次全量落盘一起撑爆。
pub const MAX_MEMBER_ID_CHARS: usize = 128;

/// join 的 memberId 是否可入册：非空、无首尾空白、不是队长
/// 标识、限长且不含控制字符（控制字符进名单后会污染日志/
/// 界面渲染与 dedup 键拼接，NUL 还能让键碰撞）。内部普通
/// 空格不拒（旧 id 兼容），只挡控制类。
pub fn is_valid_member_id(id: &str) -> bool {
    !id.is_empty()
        && id.trim() == id
        && id != CAPTAIN_ID
        && id.chars().count() <= MAX_MEMBER_ID_CHARS
        && !id.chars().any(|c| c.is_control())
}

/// push 权限判定。`remote` 由队长机 sidecar 按来源 IP 注入
/// （客户端改不了）；本地 push 即队长机本机操作。
/// 返回 Err(人话原因) 时 core 以 403 回，事件不进日志。
pub fn authorize_push(
    kind: &str,
    remote: bool,
    is_member: bool,
    member_id: &str,
    payload_bytes: usize,
    text_chars: Option<usize>,
) -> Result<(), String> {
    authorize_push_ex(kind, remote, is_member, member_id,
        payload_bytes, text_chars, false)
}

/// 带聊天附件标记的 push 判定：纯图片/文件聊天正文可空，
/// 但附件必须先过 sanitize_chat_attachment 形状校验
/// （调用方算 has_attachment 时已验，畸形附件按无附件拒）。
#[allow(clippy::too_many_arguments)]
pub fn authorize_push_ex(
    kind: &str,
    remote: bool,
    is_member: bool,
    member_id: &str,
    payload_bytes: usize,
    text_chars: Option<usize>,
    has_attachment: bool,
) -> Result<(), String> {
    if remote {
        // 标识先 trim 再比队长：归约层与前端镜像都按 trim 后的
        // memberId 认人，" captain" 这类带空白的标识若在这里放行，
        // 事件进日志后会被当队长事件归约（伪造分派/转让）。
        if member_id.trim().is_empty() || member_id.trim() == CAPTAIN_ID {
            return Err("局域网推送必须带自己的成员标识".into());
        }
        if !is_member {
            return Err("你还不在这个团队里，先凭邀请码加入再发送".into());
        }
        if CAPTAIN_KINDS.contains(&kind) {
            return Err(format!("{kind} 只有队长能发"));
        }
        if !REMOTE_KINDS.contains(&kind) {
            return Err(format!("局域网不接受 {kind} 类型事件"));
        }
    }
    // 体积上限本地/远程同口径：队长本机 chat/announce/profile
    // 此前全放行，一条 MB 级公告/资料同样灌爆房间日志与每次
    // 全量落盘、挤掉任务事件（本地不验身份/白名单，转让重放
    // 以旧成员身份推的 chat/profile 照常放行，只卡体积）。
    if kind == "chat" || kind == "announce" {
        let label = if kind == "chat" { "聊天" } else { "公告" };
        match text_chars {
            Some(n) if n <= CHAT_MAX_CHARS
                && (n > 0 || !remote || (kind == "chat" && has_attachment)) => {}
            // 本地空文本不拒（转让重放旧事件不能因空公告整场
            // 接任失败），只卡体积上限；远程空聊天照旧拒，
            // 纯附件聊天（正文空+合法附件）放行。
            Some(0) | None if !remote => {}
            Some(0) | None if kind == "chat" && has_attachment => {}
            Some(0) | None => return Err(format!("{label}内容不能为空")),
            Some(_) => return Err(format!("单条{label}最长 {CHAT_MAX_CHARS} 字")),
        }
    }
    if kind == "member-snapshot" && payload_bytes > MEMBER_SNAPSHOT_MAX_BYTES {
        return Err("工作区快照太大（超过 2MB），先归档一些旧对话再发布".into());
    }
    if kind == "chat" && payload_bytes > CHAT_PAYLOAD_MAX_BYTES {
        return Err("聊天附件太大（图片/文件上限约 180KB），压缩后再发或走任务对话附件".into());
    }
    if kind == "announce" && payload_bytes > SMALL_EVENT_MAX_BYTES {
        return Err(format!("单条公告最长 {CHAT_MAX_CHARS} 字"));
    }
    // leave 本体是空对象，同样走小事件上限：漏掉它时成员机
    // 可灌 MB 级 leave payload 撑爆日志、挤掉聊天/任务事件。
    // 本地只卡 profile（审计口径），其余小事件本地是队长/
    // 重放操作不另设限。
    if (remote
        && matches!(
            kind,
            "profile" | "subtask" | "task-status" | "transfer-accept" | "ready" | "leave"
                | "takeover-response"
        )
        || kind == "profile")
        && payload_bytes > SMALL_EVENT_MAX_BYTES
    {
        return Err(format!("{kind} 事件内容太大，已拒绝"));
    }
    // skill-scope/room-code：远程已在上面按队长专属拒绝，
    // 本地队长推也要卡 64KB（同小事件防灌爆口径放宽一档，
    // 作用域名单比资料/公告长）。
    if matches!(kind, "skill-scope" | "room-code" | "model-assign" | "takeover-request"
        | "super-request" | "super-response" | "super-revoke")
        && payload_bytes > CAPTAIN_SCOPE_EVENT_MAX_BYTES
    {
        return Err(format!("{kind} 事件内容太大，已拒绝"));
    }
    Ok(())
}

/// 一条协同事件（房间日志条目，payload 已解析）。
#[derive(Debug, Clone, PartialEq)]
pub struct CollabEvent {
    pub seq: u64,
    pub kind: String,
    pub member_id: String,
    pub payload: Value,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Profile {
    pub name: String,
    /// 当前所用模型 slot「providerId / model」，空=未选。
    pub model: String,
    /// 多智能体各槽位模型（主+两副，空串=未配）。
    pub multi_models: Vec<String>,
    /// 本机可用模型 slot 列表（profile 上报，供队长为
    /// 队友选模型；旧版队员缺席为空，队长端明说不猜）。
    pub available_models: Vec<String>,
    /// 本机局域网地址（profile 自报，超级/中转申请直发；
    /// 只认私网，旧版缺席为空）
    pub lan_url: String,
    /// UDP 发现身份 id（profile 自报，旧版缺席为空）
    pub peer_id: String,
    /// 对方软件版本（profile 自报，跨版本提示用；旧版缺席为空）
    pub version: String,
    /// 正在生成（usage.busy，队长看谁在跑模型）
    pub busy: bool,
    pub at: i64,
}

/// 队伍聊天附件（第3轮）：图片/小文件 base64 随事件走，
/// 形状校验见 sanitize_chat_attachment。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatAttachment {
    pub name: String,
    /// image / file
    pub kind: String,
    pub size: usize,
    pub data_url: String,
}

/// 聊天附件清洗：kind 只认 image/file，dataUrl 必须是
/// base64 data URL（图片限常见图片 mime，防 data:text/html
/// 之类在渲染层被当页面），本体与声明 size 都封顶。
/// 不合形回 None（按无附件处理，纯附件聊天随之被拒）。
pub fn sanitize_chat_attachment(p: &Value) -> Option<ChatAttachment> {
    let a = p.get("attachment")?;
    let kind = a.get("kind")?.as_str()?.trim().to_string();
    if kind != "image" && kind != "file" {
        return None;
    }
    let data_url = a.get("dataUrl")?.as_str()?.trim().to_string();
    if data_url.len() > CHAT_ATTACHMENT_MAX_BYTES * 4 / 3 + 128 {
        return None;
    }
    let (meta, b64) = data_url.split_once(";base64,")?;
    if b64.is_empty()
        || !b64.bytes().all(|c| c.is_ascii_alphanumeric()
            || matches!(c, b'+' | b'/' | b'='))
    {
        return None;
    }
    if kind == "image"
        && !matches!(meta, "data:image/png" | "data:image/jpeg"
            | "data:image/jpg" | "data:image/gif" | "data:image/webp")
    {
        return None;
    }
    if kind == "file" && !meta.starts_with("data:") {
        return None;
    }
    let size = a.get("size").and_then(Value::as_u64).unwrap_or(0) as usize;
    if size > CHAT_ATTACHMENT_MAX_BYTES {
        return None;
    }
    let name: String = a.get("name").and_then(Value::as_str).unwrap_or("")
        .trim().chars().filter(|c| !c.is_control()).take(120).collect();
    Some(ChatAttachment {
        name: if name.is_empty() { "附件".into() } else { name },
        kind,
        size,
        data_url,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatMsg {
    pub seq: u64,
    /// 发送方生成的 clientEventId，本地回显对账/去重键。
    pub id: String,
    pub from: String,
    pub text: String,
    pub attachment: Option<ChatAttachment>,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CollabTask {
    pub id: String,
    pub title: String,
    /// 指派人 memberId，空=未指派（谁都能认领改状态）。
    pub assignee: String,
    /// todo / doing / done
    pub status: String,
    /// 子任务的父任务 id；顶层分派为空。
    pub parent_task_id: String,
    /// 队长拆分的主对话标题（顶层分派带，子任务可空）。
    pub parent_session_title: String,
    /// 队长主对话 id（队员导入镜像后据此把任务子对话挂到
    /// 导入的主对话下；跨机 id 只作镜像对账键，不当本机 id 用）。
    pub parent_session_id: String,
    /// 分派时已存在的子对话 id（队长右键分配的对话/队员子任务
    /// 本机子对话）。绑定可由事件流重建，不只靠本机 localStorage：
    /// 清缓存/换机后左栏头像与接管仍对得上同一对话。
    pub child_session_id: String,
    pub created_by: String,
    pub seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TransferAccept {
    pub from_member_id: String,
    pub captain_url: String,
    pub code: String,
    pub seq: u64,
}

/// 事件日志归约出的协同视图（成员资料/聊天/任务/镜像/转让）。
#[derive(Debug, Clone, PartialEq, Default)]
pub struct CollabState {
    pub members: Vec<String>,
    pub profiles: BTreeMap<String, Profile>,
    pub chat: Vec<ChatMsg>,
    pub tasks: BTreeMap<String, CollabTask>,
    /// 队长镜像：(seq, 发布时间, 对话数)。
    pub captain_snapshot: Option<(u64, i64, usize)>,
    /// 队员镜像：memberId -> (seq, 发布时间, 对话数)。
    pub member_snapshots: BTreeMap<String, (u64, i64, usize)>,
    /// 待接任的转让：(目标 memberId, seq)。
    pub pending_transfer: Option<(String, u64)>,
    /// 待转让时旧队长自己的 memberId（transfer payload
    /// captainMemberId；接任重放时把旧房 'captain' 归属
    ///  remap 到这个 id，空=旧队长没报，归属保留 captain）。
    pub pending_transfer_captain_id: String,
    /// 已被队长移出（kick）且未解除（unban）的 memberId：
    /// 界面据此给队长「解除移出」入口，权威名单另由
    /// rooms banned 经 pull 下发（事件窗口裁剪兜底）。
    pub banned: Vec<String>,
    /// 准备状态 memberId -> ready（游戏房间）。
    pub ready: BTreeMap<String, bool>,
    /// 房间已解散（对话变灰，上线/重开恢复）。
    pub dissolved: bool,
    /// 队长公告。
    pub announcement: String,
    /// 队长为队员指定的模型 memberId -> (model, seq)，
    /// model 空=撤销指定（model-assign 事件，每人最新胜）。
    pub model_assigns: BTreeMap<String, (String, u64)>,
    pub transfer_accept: Option<TransferAccept>,
    /// 接管握手 requestId -> 请求（队长请求、对方同意/拒绝；
    /// 前端 teamCollab 同口径镜像，同意后队长端才发 takeover）
    pub takeover_requests: BTreeMap<String, TakeoverRequest>,
    /// 归约层拒绝的接管/改派（最近若干条）：在线未同意时
    /// 事件不生效且在此明示原因，界面/队长不假报成功。
    pub takeover_rejections: Vec<TakeoverRejection>,
    /// 超级智能体房间申请 requestId -> 状态（super-request/
    /// response/revoke 归约；密封令牌不进归约视图）
    pub super_room: BTreeMap<String, SuperRoomRequest>,
    pub last_seq: u64,
}

/// 一次超级智能体房间申请（进房申请全部模型）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SuperRoomRequest {
    pub request_id: String,
    pub from_member_id: String,
    pub to_member_id: String,
    /// 申请的模型 slot 清单（空=申请全部）
    pub models: Vec<String>,
    pub session_id: String,
    /// pending / accepted / declined / revoked
    pub status: String,
    pub seq: u64,
}

/// 一次接管请求-同意握手。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TakeoverRequest {
    pub request_id: String,
    /// 被请求队员（只有他本人回执有效）
    pub to_member_id: String,
    pub task_ids: Vec<String>,
    pub task_titles: Vec<String>,
    /// pending / accepted / refused（首个有效回执定局）
    pub status: String,
    pub seq: u64,
    /// 过期时刻（队长机毫秒戳，0=不设）；过期未回执前端
    /// 不再弹窗、队长端不再执行
    pub expires_at: i64,
}

/// 一次被归约层拒绝的接管/改派（原因人话明示）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TakeoverRejection {
    pub seq: u64,
    /// takeover / reassign
    pub kind: String,
    pub task_id: String,
    /// 原指派人（被接管/被改派走任务的人）
    pub from_member_id: String,
    pub to_member_id: String,
    pub reason: String,
}

fn pstr(p: &Value, key: &str) -> String {
    p.get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn snapshot_sessions(p: &Value) -> usize {
    // member-snapshot payload 形如 {snapshot:{sessions:[...]}}
    // 或直接快照本体；两种都认，与前端镜像口径一致。
    let snap = p.get("snapshot").unwrap_or(p);
    snap.get("sessions")
        .and_then(Value::as_array)
        .map(|a| a.len())
        .unwrap_or(0)
}

/// 目标是不是房间里真实存在的人：join 名单在册，或有未被
/// leave/kick 置零的心跳资料。join 事件会被 1000 条窗口裁掉，
/// 只认名单时老成员（资料心跳每人只留最新、不会被裁）会被
/// 误判不存在、改派/转让失效；已退出/被踢者的资料 at 已置
/// 零，不会被误认还在房里。
fn is_known_member(
    st: &CollabState,
    id: &str,
    ever_profile: &HashSet<String>,
    departed: &HashSet<String>,
) -> bool {
    // 剪枝日志每人只剩最新 profile：改派/转让发生在最新
    // 心跳之前时时序上 profile 还没出现，只认当前 profiles
    // 会误判目标不存在丢事件（与前端 teamCollab 同口径）。
    // 曾经有 profile 且时序上未退出/被踢即认人；已退出者
    // 由 departed 挡住，旧指名不能凭未来心跳复活。
    st.members.iter().any(|m| m == id)
        || st.profiles.get(id).map(|p| p.at > 0).unwrap_or(false)
        || (ever_profile.contains(id) && !departed.contains(id))
}

/// profile.availableModels 清洗：trim/限长/去重/封顶
/// （前端 asNameList 同口径）。
fn parse_available_models(p: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(arr) = p.get("availableModels").and_then(Value::as_array) {
        for v in arr {
            let s: String = v
                .as_str()
                .unwrap_or("")
                .trim()
                .chars()
                .take(160)
                .collect();
            if !s.is_empty() && !out.contains(&s) {
                out.push(s);
                if out.len() >= MAX_AVAILABLE_MODELS {
                    break;
                }
            }
        }
    }
    out
}

/// profile.lanUrl 清洗（前端 sanitizeProfileLanUrl 同口径）：
/// 只认私网/回环 IPv4 http(s) 地址，公网/畸形回空。
fn parse_profile_lan_url(p: &Value) -> String {
    let raw = pstr(p, "lanUrl");
    let rest = raw.strip_prefix("http://")
        .or_else(|| raw.strip_prefix("https://"));
    let Some(rest) = rest else { return String::new() };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, pt)) => (h, pt),
        None => (authority, "17890"),
    };
    if port.parse::<u32>().map(|v| v == 0 || v > 65535).unwrap_or(true) {
        return String::new();
    }
    let parts: Vec<&str> = host.split('.').collect();
    if parts.len() != 4 { return String::new(); }
    let mut nums = [0u32; 4];
    for (i, part) in parts.iter().enumerate() {
        match part.parse::<u32>() {
            Ok(v) if v <= 255 && part.len() <= 3 => nums[i] = v,
            _ => return String::new(),
        }
    }
    let (a, b) = (nums[0], nums[1]);
    let priv_net = a == 10 || a == 127
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 169 && b == 254)
        || (a == 100 && (64..=127).contains(&b));
    if priv_net { raw } else { String::new() }
}

/// 接管/改派同意门控（归约层真值，前端 teamCollab
/// takeoverGateReason 同口径）：任务原指派人为空/队长本人/
/// 与目标相同则无人被抢，直接放行；否则须原指派人已同意
/// （accepted 请求覆盖该任务或其祖先任务——连带子任务随
/// 父任务同意一起交接，且同意未过期超宽限）或原指派人
/// 离线（无心跳/心跳置零/超出在线窗/已退出被踢）。在线
/// 未同意返回 Err(人话原因)，调用方不改指派并记录拒绝。
/// 判定只用事件时点之前的资料心跳（归约时序状态），剪枝
/// 保留接管/改派前最新心跳（rooms/前端 merge 同例外），
/// 历史拒绝不因心跳被剪而翻案。
fn takeover_gate(
    st: &CollabState,
    task: &CollabTask,
    to: &str,
    ev_at: i64,
    departed: &HashSet<String>,
) -> Result<(), String> {
    let owner = task.assignee.as_str();
    if owner.is_empty() || owner == CAPTAIN_ID || owner == to {
        return Ok(());
    }
    // 同意覆盖：请求任务清单含本任务或其任一祖先
    let consented = st.takeover_requests.values().any(|r| {
        r.status == "accepted"
            && r.to_member_id == owner
            && !(r.expires_at > 0
                && ev_at > r.expires_at + TAKEOVER_CONSENT_GRACE_MS)
            && {
                let mut cur = Some(task);
                let mut seen: HashSet<&str> = HashSet::new();
                let mut hit = false;
                while let Some(t) = cur {
                    if !seen.insert(t.id.as_str()) { break; }
                    if r.task_ids.iter().any(|id| id == &t.id) {
                        hit = true;
                        break;
                    }
                    cur = if t.parent_task_id.is_empty() {
                        None
                    } else {
                        st.tasks.get(&t.parent_task_id)
                    };
                }
                hit
            }
    });
    let heartbeat = st.profiles.get(owner).map(|p| p.at).unwrap_or(0);
    let age = ev_at - heartbeat;
    // 与前端 isOnlineAt 同口径：心跳在 ±在线窗内才算在线；
    // 已退出/被踢者即使资料残留也不算在线
    let online = !departed.contains(owner)
        && heartbeat > 0
        && age < ONLINE_WINDOW_MS
        && age > -ONLINE_WINDOW_MS;
    let (allowed, reason) = crate::super_lane::takeover_allowed(
        online, consented, age, ONLINE_WINDOW_MS);
    if allowed { Ok(()) } else { Err(reason) }
}

/// 记录一次归约层拒绝（封顶保留最近若干条）。
fn record_rejection(
    st: &mut CollabState,
    seq: u64,
    kind: &str,
    task: &CollabTask,
    to: &str,
    reason: String,
) {
    st.takeover_rejections.push(TakeoverRejection {
        seq,
        kind: kind.to_string(),
        task_id: task.id.clone(),
        from_member_id: task.assignee.clone(),
        to_member_id: to.to_string(),
        reason,
    });
    if st.takeover_rejections.len() > MAX_TAKEOVER_REJECTIONS {
        st.takeover_rejections.remove(0);
    }
}

/// 归约事件集合：先按 seq 去重排序再逐条应用，乱序/重复到达
/// 结果不变。未知类型忽略（向前兼容新事件）。
pub fn reduce_events(events: &[CollabEvent]) -> CollabState {
    let mut sorted: Vec<&CollabEvent> = events.iter().collect();
    // 同 seq 冲突（日志损坏/两机各写一份）也要确定性收敛：
    // 只按 seq 排序时 dedup 留谁取决于到达顺序，同一集合
    // 不同顺序视图分叉。次序键补 kind/member/at/payload，
    // 任意到达顺序都留同一条。
    sorted.sort_by(|a, b| {
        a.seq.cmp(&b.seq)
            .then_with(|| a.kind.cmp(&b.kind))
            .then_with(|| a.member_id.trim().cmp(b.member_id.trim()))
            .then_with(|| a.at.cmp(&b.at))
            .then_with(|| a.payload.to_string().cmp(&b.payload.to_string()))
    });
    sorted.dedup_by_key(|e| e.seq);
    let mut st = CollabState::default();
    // 聊天去重/子对话绑定集合化：旧版逐条线性扫，千条日志
    // 归约 O(n^2)，长轮询每轮全量归约时卡帧。
    let mut chat_keys: HashSet<(String, String)> = HashSet::new();
    let mut bound_children: HashSet<String> = HashSet::new();
    let ever_profile: HashSet<String> = sorted
        .iter()
        .filter(|e| e.kind == "profile" && !e.member_id.trim().is_empty())
        .map(|e| e.member_id.trim().to_string())
        .collect();
    let mut departed: HashSet<String> = HashSet::new();
    for ev in sorted {
        st.last_seq = st.last_seq.max(ev.seq);
        // 解散即冻结：除重开/退出/踢人清理外，聊天/任务/状态/
        // 准备/快照/转让一律不再改视图。profile 心跳是例外
        // 且只更新 at：core 解散后仍放行心跳（队长看谁在线
        // 决定重开），归约若把 at 也冻住，在线判定与
        // is_known_member 全按解散前时刻算、绿点全灰且与
        // core 放行口径矛盾。昵称/模型仍冻结不改。
        if st.dissolved
            && !matches!(ev.kind.as_str(), "reopen" | "leave" | "kick" | "unban")
        {
            if ev.kind == "profile" {
                let member = ev.member_id.trim();
                if !member.is_empty() {
                    departed.remove(member);
                    match st.profiles.get_mut(member) {
                        Some(profile) => profile.at = ev.at,
                        None => {
                            st.profiles.insert(
                                member.to_string(),
                                Profile {
                                    name: pstr(&ev.payload, "name"),
                                    model: pstr(&ev.payload, "model"),
                                    multi_models: Vec::new(),
                                    available_models: parse_available_models(
                                        &ev.payload,
                                    ),
                                    lan_url: parse_profile_lan_url(
                                        &ev.payload),
                                    peer_id: pstr(&ev.payload, "peerId")
                                        .chars().take(128).collect(),
                                    version: crate::sanitize_version(
                                        &pstr(&ev.payload, "version")),
                                    busy: ev.payload.get("usage")
                                        .and_then(|u| u.get("busy"))
                                        .and_then(Value::as_bool)
                                        .unwrap_or(false),
                                    at: ev.at,
                                },
                            );
                        }
                    }
                }
            }
            continue;
        }
        let p = &ev.payload;
        // memberId 按 trim 后认人（前端镜像 str(ev.memberId)
        // 同口径）：不 trim 时 " captain" 在 Rust 侧不是队长、
        // 前端侧是队长，同一日志两边视图分叉；带空白的成员
        // id 也会与名单里的干净 id 对不上、任务指派失效。
        let member = ev.member_id.trim();
        match ev.kind.as_str() {
            "join" => {
                departed.remove(member);
                if !member.is_empty() && !st.members.iter().any(|m| m == member) {
                    st.members.push(member.to_string());
                }
                // 被踢后手动凭码重进成功：黑名单同步摘除，
                // 模型列表/申请资格随 profile 心跳恢复，不被
                // 旧黑名单误挡；队长 unban 路径保留（只摘
                // 名单不自动拉回，见 unban 分支）
                if !member.is_empty() {
                    st.banned.retain(|m| m != member);
                }
            }
            "profile" => {
                if member.is_empty() {
                    continue;
                }
                departed.remove(member);
                let multi = p
                    .get("multiModels")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .map(|v| v.as_str().unwrap_or("").trim().to_string())
                            .collect()
                    })
                    .unwrap_or_default();
                // 旧版心跳不带 availableModels：保留上一份
                // 列表，不因字段缺席把队长可选模型清没
                let available = if p.get("availableModels").is_some() {
                    parse_available_models(p)
                } else {
                    st.profiles
                        .get(member)
                        .map(|old| old.available_models.clone())
                        .unwrap_or_default()
                };
                st.profiles.insert(
                    member.to_string(),
                    Profile {
                        name: pstr(p, "name"),
                        model: pstr(p, "model"),
                        multi_models: multi,
                        available_models: available,
                        lan_url: {
                            let u = parse_profile_lan_url(p);
                            if u.is_empty() {
                                st.profiles.get(member)
                                    .map(|old| old.lan_url.clone())
                                    .unwrap_or_default()
                            } else { u }
                        },
                        peer_id: {
                            let id: String = pstr(p, "peerId")
                                .chars().take(128).collect();
                            if id.is_empty() {
                                st.profiles.get(member)
                                    .map(|old| old.peer_id.clone())
                                    .unwrap_or_default()
                            } else { id }
                        },
                        version: crate::sanitize_version(&pstr(p, "version")),
                        busy: p.get("usage")
                            .and_then(|u| u.get("busy"))
                            .and_then(Value::as_bool)
                            .unwrap_or(false),
                        at: ev.at,
                    },
                );
            }
            "chat" => {
                let text = p
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                let attachment = sanitize_chat_attachment(p);
                if (text.is_empty() && attachment.is_none())
                    || member.is_empty()
                {
                    continue;
                }
                let id = {
                    let raw = pstr(p, "id");
                    if raw.is_empty() {
                        format!("seq-{}", ev.seq)
                    } else {
                        raw
                    }
                };
                // 重发对账按 (发送者, clientEventId) 去重（与
                // core 幂等键 explicit:{member}:{key} 同口径）：
                // 只按 id 时两名队员撞 id（同毫秒随机后缀相同
                // 或有人预占）后到的一条会被静默吞掉。
                if !chat_keys.insert((member.to_string(), id.clone())) {
                    continue;
                }
                st.chat.push(ChatMsg {
                    seq: ev.seq,
                    id,
                    from: member.to_string(),
                    text,
                    attachment,
                    at: ev.at,
                });
            }
            "task" | "subtask" => {
                // 只有队长能分派顶层任务；子任务队员自建（权限已在
                // push 层把关，归约层再挡伪造的队长分派）。
                if ev.kind == "task" && member != CAPTAIN_ID {
                    continue;
                }
                let title = pstr(p, "title");
                if title.is_empty() {
                    continue;
                }
                let id = {
                    let raw = if ev.kind == "task" {
                        pstr(p, "taskId")
                    } else {
                        pstr(p, "subId")
                    };
                    if raw.is_empty() {
                        format!("seq-{}", ev.seq)
                    } else {
                        raw
                    }
                };
                if st.tasks.contains_key(&id) {
                    continue; // 同 id 重发不覆盖已有状态
                }
                // 同一子对话只能绑一条任务：右键分配响应丢失后
                // 重点、或面板与右键各分一次时，第二条任务会让
                // 两名队员同时控制同一对话、左栏绑定互相覆盖。
                let child_session_id = pstr(p, "childSessionId");
                if !child_session_id.is_empty()
                    && bound_children.contains(&child_session_id)
                {
                    continue;
                }
                // 队员只能在指派给自己的父任务下建子任务，
                // 不能往队友任务下挂或凭空建顶层子任务。
                if ev.kind == "subtask" && member != CAPTAIN_ID {
                    let parent = pstr(p, "parentTaskId");
                    let owned = st.tasks.get(&parent)
                        .map(|t| t.assignee == member).unwrap_or(false);
                    if !owned { continue; }
                }
                // 子任务指派只能是创建者本人：队员在 payload 里
                // 填别人的 memberId 是冒名分派（把活推给队友/
                // 冒充队长分派），归约层一律改回创建者。队长
                // 顶层分派（task）才认 payload 的 assignee。
                let assignee = if ev.kind == "subtask" {
                    member.to_string()
                } else {
                    pstr(p, "assignee")
                };
                // 父任务不在当前视图（已被裁剪/伪造 id）时子
                // 任务升为顶层展示，不做界面上永远看不见的孤儿
                // （丢消息）；父任务正常在先时层级不变。
                let parent_task_id = {
                    let parent = pstr(p, "parentTaskId");
                    if parent.is_empty() || st.tasks.contains_key(&parent) {
                        parent
                    } else {
                        String::new()
                    }
                };
                if !child_session_id.is_empty() {
                    bound_children.insert(child_session_id.clone());
                }
                st.tasks.insert(
                    id.clone(),
                    CollabTask {
                        id,
                        title,
                        assignee,
                        status: "todo".into(),
                        parent_task_id,
                        parent_session_title: pstr(p, "parentSessionTitle"),
                        parent_session_id: pstr(p, "parentSessionId"),
                        child_session_id,
                        created_by: member.to_string(),
                        seq: ev.seq,
                    },
                );
            }
            "task-status" => {
                let status = pstr(p, "status");
                if !["todo", "doing", "done"].contains(&status.as_str()) {
                    continue;
                }
                let task_id = pstr(p, "taskId");
                // 指派人已不在房间（分派后退出/被踢，或分派
                // 时名单已过期）时任务按未指派处理可被认领，
                // 否则锁在幽灵名下谁都改不了状态、只能等队长
                // 接管。指派人只是离线但仍在册时不开放认领，
                // 防抢活；离线接管走队长 takeover/reassign。
                let claimable = st
                    .tasks
                    .get(&task_id)
                    .map(|t| {
                        t.assignee.is_empty()
                            || (t.assignee != CAPTAIN_ID && !is_known_member(&st, &t.assignee, &ever_profile, &departed))
                    })
                    .unwrap_or(false);
                let member_known = is_known_member(&st, member, &ever_profile, &departed);
                if let Some(t) = st.tasks.get_mut(&task_id) {
                    // 指派人本人或队长可改；未指派任务队员改
                    // 状态即认领（assignee 落到认领者），之后
                    // 只有认领者/队长能再改——否则未指派任务
                    // 谁都能反复翻状态、两人同时开工重复劳动。
                    if member == CAPTAIN_ID || t.assignee == member {
                        t.status = status;
                    } else if claimable && member_known {
                        t.assignee = member.to_string();
                        t.status = status;
                    }
                }
            }
            "snapshot" => {
                if member == CAPTAIN_ID {
                    st.captain_snapshot = Some((ev.seq, ev.at, snapshot_sessions(p)));
                }
            }
            "member-snapshot" => {
                if !member.is_empty() && member != CAPTAIN_ID {
                    st.member_snapshots
                        .insert(member.to_string(), (ev.seq, ev.at, snapshot_sessions(p)));
                }
            }
            "ready" => {
                if !member.is_empty() {
                    let on = p.get("ready").and_then(Value::as_bool).unwrap_or(true);
                    st.ready.insert(member.to_string(), on);
                }
            }
            "dissolve" => {
                if member == CAPTAIN_ID {
                    st.dissolved = true;
                    // 解散即全员下线准备态：不清的话重开后
                    // ready 还是解散前的旧值，游戏房间误显
                    // 全员已准备；待转让同理作废，防重开后
                    // 旧接任广播突然迁移全队。
                    st.ready.clear();
                    st.pending_transfer = None;
                    st.pending_transfer_captain_id.clear();
                    st.transfer_accept = None;
                }
            }
            "reopen" => {
                if member == CAPTAIN_ID {
                    st.dissolved = false;
                    // 重开是同一房间继续，解散前的接任广播
                    // 不许在重开后又把全队迁走。
                    st.transfer_accept = None;
                    st.pending_transfer = None;
                    st.pending_transfer_captain_id.clear();
                }
            }
            "announce" => {
                if member == CAPTAIN_ID {
                    st.announcement = pstr(p, "text");
                }
            }
            "takeover-request" => {
                // 只有队长能发请求；目标须真实成员、任务清单
                // 非空封顶；同 requestId 重发不覆盖已定局状态
                if member == CAPTAIN_ID {
                    let request_id = pstr(p, "requestId");
                    let to = pstr(p, "toMemberId");
                    let task_ids: Vec<String> = p
                        .get("taskIds")
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter_map(Value::as_str)
                                .map(|s| s.trim().to_string())
                                .filter(|s| !s.is_empty())
                                .take(50)
                                .collect()
                        })
                        .unwrap_or_default();
                    if !request_id.is_empty()
                        && to != CAPTAIN_ID
                        && is_known_member(&st, &to, &ever_profile, &departed)
                        && !task_ids.is_empty()
                        && !st.takeover_requests.contains_key(&request_id)
                    {
                        let task_titles: Vec<String> = p
                            .get("taskTitles")
                            .and_then(Value::as_array)
                            .map(|a| {
                                a.iter()
                                    .filter_map(Value::as_str)
                                    .map(|s| s.chars().take(120).collect())
                                    .take(50)
                                    .collect()
                            })
                            .unwrap_or_default();
                        st.takeover_requests.insert(
                            request_id.clone(),
                            TakeoverRequest {
                                request_id,
                                to_member_id: to,
                                task_ids,
                                task_titles,
                                status: "pending".into(),
                                seq: ev.seq,
                                expires_at: p
                                    .get("expiresAt")
                                    .and_then(Value::as_i64)
                                    .unwrap_or(0),
                            },
                        );
                    }
                }
            }
            "takeover-response" => {
                // 只有被请求队员本人回执有效，首个回执定局
                // （同意后又拒绝不翻案，队长可能已执行）
                let request_id = pstr(p, "requestId");
                if let Some(req) = st.takeover_requests.get_mut(&request_id) {
                    if req.status == "pending" && req.to_member_id == member {
                        req.status = if p
                            .get("accept")
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                        {
                            "accepted".into()
                        } else {
                            "refused".into()
                        };
                    }
                }
            }
            "takeover" => {
                // 队长接管队员任务：指派改回队长。同意门控下沉
                // 归约层：原指派人在线未同意则不生效并记录拒绝
                // 原因（UI 绕过/直推事件也不能抢活）；已同意或
                // 离线才放行。已完成任务不接管（与 reassign 同
                // 口径）：照改 assignee 会抹掉完成者归属。
                if member == CAPTAIN_ID {
                    let task_id = pstr(p, "taskId");
                    if let Some(task) = st.tasks.get(&task_id).cloned() {
                        if task.status != "done" {
                            match takeover_gate(&st, &task, CAPTAIN_ID, ev.at, &departed) {
                                Ok(()) => {
                                    if let Some(t) = st.tasks.get_mut(&task_id) {
                                        t.assignee = CAPTAIN_ID.into();
                                    }
                                }
                                Err(reason) => record_rejection(
                                    &mut st, ev.seq, "takeover", &task,
                                    CAPTAIN_ID, reason),
                            }
                        }
                    }
                }
            }
            "reassign" => {
                // 队长改派已有任务给另一队员（不新建任务、状态
                // 保留）；已完成任务不改派，目标必须是房间成员
                // 或队长本人，防改派给不存在的人任务消失。同意
                // 门控与 takeover 同口径：改派给队长本人不是
                // 旁路，原指派人在线未同意时改派给任何人都不
                // 生效并记录拒绝原因。
                if member == CAPTAIN_ID {
                    let task_id = pstr(p, "taskId");
                    let to = pstr(p, "assignee");
                    let valid = to == CAPTAIN_ID || is_known_member(&st, &to, &ever_profile, &departed);
                    if valid {
                        if let Some(task) = st.tasks.get(&task_id).cloned() {
                            if task.status != "done" {
                                match takeover_gate(&st, &task, &to, ev.at, &departed) {
                                    Ok(()) => {
                                        if let Some(t) = st.tasks.get_mut(&task_id) {
                                            t.assignee = to;
                                        }
                                    }
                                    Err(reason) => record_rejection(
                                        &mut st, ev.seq, "reassign", &task,
                                        &to, reason),
                                }
                            }
                        }
                    }
                }
            }
            "leave" => {
                if !member.is_empty() {
                    departed.insert(member.to_string());
                }
                st.members.retain(|m| m != member);
                st.ready.remove(member);
                // 资料保留昵称（聊天历史还要显示名字）但
                // 心跳置零：在线判定只看 profile.at，不置零
                // 时退出者绿点还亮 35 秒、其任务的接管按钮
                // 也被「在线」挡住。待转让目标退出同理作废，
                // 防重入后凭旧指名接任迁移全队。
                if let Some(profile) = st.profiles.get_mut(member) {
                    profile.at = 0;
                }
                if st.pending_transfer.as_ref().map(|(to, _)| to == member).unwrap_or(false) {
                    st.pending_transfer = None;
                    st.pending_transfer_captain_id.clear();
                }
                st.member_snapshots.remove(member);
            }
            "kick" => {
                if member == CAPTAIN_ID {
                    let who = pstr(p, "memberId");
                    if !who.is_empty() {
                        departed.insert(who.clone());
                    }
                    st.members.retain(|m| m != &who);
                    st.ready.remove(&who);
                    if let Some(profile) = st.profiles.get_mut(&who) {
                        profile.at = 0;
                    }
                    if st.pending_transfer.as_ref().map(|(to, _)| to == &who).unwrap_or(false) {
                        st.pending_transfer = None;
                        st.pending_transfer_captain_id.clear();
                    }
                    st.member_snapshots.remove(&who);
                    st.model_assigns.remove(&who);
                    if !who.is_empty() && !st.banned.iter().any(|m| m == &who) {
                        st.banned.push(who);
                    }
                }
            }
            "unban" => {
                // 队长解除移出：只摘黑名单不自动拉回房间，
                // 对方凭邀请码重新 join（令牌已在 kick 时
                // 撤销，重入走自生成哈希新签）。
                if member == CAPTAIN_ID {
                    let who = pstr(p, "memberId");
                    st.banned.retain(|m| m != &who);
                }
            }
            "model-assign" => {
                // 队长为队友选模型（远程已被 CAPTAIN_KINDS
                // 拒）：目标须为房里真实成员，model 空=撤销
                // 指定，每人最新胜。队员端本地有该模型才
                // 切换、没有明说（前端应用层）。
                if member == CAPTAIN_ID {
                    let who = pstr(p, "memberId");
                    if !who.is_empty()
                        && who != CAPTAIN_ID
                        && is_known_member(&st, &who, &ever_profile, &departed)
                    {
                        let model: String =
                            pstr(p, "model").chars().take(160).collect();
                        st.model_assigns.insert(who, (model, ev.seq));
                    }
                }
            }
            "super-request" => {
                // 进房申请全部模型：申请者与目标都须是房里
                // 真实成员（队长或在册/有资料队员），同 id
                // 重发不覆盖已定局（与前端 teamCollab 同口径）
                let request_id = pstr(p, "requestId");
                let to = pstr(p, "toMemberId");
                let known = |id: &str| {
                    id == CAPTAIN_ID
                        || is_known_member(&st, id, &ever_profile, &departed)
                };
                if !request_id.is_empty()
                    && !member.is_empty()
                    && member != to
                    && known(member)
                    && known(&to)
                    && !st.super_room.contains_key(&request_id)
                {
                    let models: Vec<String> = p
                        .get("models")
                        .and_then(Value::as_array)
                        .map(|a| {
                            a.iter()
                                .filter_map(Value::as_str)
                                .map(|x| x.trim().chars().take(160).collect())
                                .filter(|x: &String| !x.is_empty())
                                .take(MAX_AVAILABLE_MODELS)
                                .collect()
                        })
                        .unwrap_or_default();
                    st.super_room.insert(
                        request_id.clone(),
                        SuperRoomRequest {
                            request_id,
                            from_member_id: member.to_string(),
                            to_member_id: to,
                            models,
                            session_id: pstr(p, "sessionId"),
                            status: "pending".into(),
                            seq: ev.seq,
                        },
                    );
                }
            }
            "super-response" => {
                // 只有被申请者本人回执有效，首个回执定局
                let request_id = pstr(p, "requestId");
                if let Some(req) = st.super_room.get_mut(&request_id) {
                    if req.status == "pending" && req.to_member_id == member {
                        req.status = if p
                            .get("accept")
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                        {
                            "accepted".into()
                        } else {
                            "declined".into()
                        };
                    }
                }
            }
            "super-revoke" => {
                // 撤销只认申请双方本人发出；整队友撤销置
                // revoked，单模型撤销不改整体状态
                let request_id = pstr(p, "requestId");
                if let Some(req) = st.super_room.get_mut(&request_id) {
                    if (member == req.from_member_id
                        || member == req.to_member_id)
                        && pstr(p, "modelSlot").is_empty()
                    {
                        req.status = "revoked".into();
                    }
                }
            }
            "transfer" => {
                if member == CAPTAIN_ID {
                    let to = pstr(p, "toMemberId");
                    // 目标必须是房里真实成员：指名已退出/被踢
                    // 的人或队长自己时 pending 永远等不到接任
                    // （或队长自接自），界面一直挂着待转让。
                    if to != CAPTAIN_ID && is_known_member(&st, &to, &ever_profile, &departed) {
                        st.pending_transfer = Some((to, ev.seq));
                        // 旧队长自报 memberId 供接任重放 remap
                        // 'captain' 归属；报队长标识/空按没报。
                        let cid = pstr(p, "captainMemberId");
                        st.pending_transfer_captain_id =
                            if cid == CAPTAIN_ID { String::new() } else { cid };
                    }
                }
            }
            "transfer-accept" => {
                let from = pstr(p, "fromMemberId");
                let url = pstr(p, "captainUrl");
                // 自定义码大小写不敏感：规范化后存，全队按
                // 规范形迁移（旧 6 位数字不受影响）
                let code = crate::normalize_room_code(&pstr(p, "code"))
                    .unwrap_or_default();
                // 必须是被指名接任者本人广播新房间地址，防冒名迁移全队。
                // 地址/邀请码按加入口径校验并规范化：全队会
                // 自动切到这个地址，畸形 url（带路径/非
                // http）或非法房间码会把全队带进连不上的房间
                // 且旧房间已转让、无路可退。
                let designated = st
                    .pending_transfer
                    .as_ref()
                    .map(|(to, _)| to == member)
                    .unwrap_or(false);
                let normalized_url = crate::normalize_captain_url(&url);
                if designated
                    && from == member
                    && is_known_member(&st, member, &ever_profile, &departed)
                    && crate::is_valid_code(&code)
                {
                    if let Some(captain_url) = normalized_url {
                        st.transfer_accept = Some(TransferAccept {
                            from_member_id: from,
                            captain_url,
                            code,
                            seq: ev.seq,
                        });
                        st.pending_transfer = None;
                        st.pending_transfer_captain_id.clear();
                    }
                }
            }
            _ => {}
        }
    }
    st
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::time::Instant;

    fn ev(seq: u64, kind: &str, member: &str, payload: Value) -> CollabEvent {
        CollabEvent {
            seq,
            kind: kind.into(),
            member_id: member.into(),
            payload,
            at: seq as i64 * 10,
        }
    }

    #[test]
    fn authorize_matrix() {
        // 本地（队长机）身份/白名单不验，snapshot 等照旧放行
        assert!(authorize_push("snapshot", false, false, "captain", 9_000_000, None).is_ok());
        assert!(authorize_push("task", false, false, "captain", 30, None).is_ok());
        // 本地 chat/announce/profile 体积同远程：MB 级公告/资料
        // 同样灌爆日志，不能因队长本机就全放行
        assert!(authorize_push("chat", false, false, "captain", 30, Some(5)).is_ok());
        assert!(authorize_push(
            "chat", false, false, "captain", 30, Some(CHAT_MAX_CHARS + 1)
        ).is_err());
        assert!(authorize_push(
            "chat", false, false, "captain", CHAT_PAYLOAD_MAX_BYTES + 1, Some(5)
        ).is_err());
        assert!(authorize_push("announce", false, false, "captain", 30, Some(5)).is_ok());
        assert!(authorize_push(
            "announce", false, false, "captain", 30, Some(CHAT_MAX_CHARS + 1)
        ).is_err());
        assert!(authorize_push(
            "announce", false, false, "captain", SMALL_EVENT_MAX_BYTES + 1, Some(5)
        ).is_err());
        assert!(authorize_push(
            "profile", false, false, "captain", SMALL_EVENT_MAX_BYTES + 1, None
        ).is_err());
        assert!(authorize_push(
            "profile", false, false, "captain", SMALL_EVENT_MAX_BYTES, None
        ).is_ok());
        // memberId 校验：限长 + 控制字符 + 队长标识
        assert!(is_valid_member_id("member-abc123"));
        assert!(!is_valid_member_id(""));
        assert!(!is_valid_member_id("captain"));
        assert!(!is_valid_member_id(&"m".repeat(MAX_MEMBER_ID_CHARS + 1)));
        assert!(is_valid_member_id(&"m".repeat(MAX_MEMBER_ID_CHARS)));
        assert!(!is_valid_member_id("m1\u{0}x"));
        assert!(!is_valid_member_id("m1\nx"));
        assert!(!is_valid_member_id("m1\u{7f}x"));
        assert!(!is_valid_member_id(" m1"));
        // 远程成员白名单
        assert!(authorize_push("chat", true, true, "m1", 30, Some(5)).is_ok());
        assert!(authorize_push("subtask", true, true, "m1", 30, None).is_ok());
        assert!(authorize_push("transfer-accept", true, true, "m1", 30, None).is_ok());
        // 远程伪造队长专属/冒充队长/非成员/未知类型全拒
        assert!(authorize_push("snapshot", true, true, "m1", 30, None).is_err());
        assert!(authorize_push("task", true, true, "m1", 30, None).is_err());
        assert!(authorize_push("transfer", true, true, "m1", 30, None).is_err());
        assert!(authorize_push("reassign", true, true, "m1", 30, None).is_err());
        assert!(authorize_push("unban", true, true, "m1", 30, None).is_err());
        assert!(authorize_push("kick", true, true, "m1", 30, None).is_err());
        // skill-scope/room-code 队长专属：远程成员推一律拒，
        // 本地队长推放行但 payload 卡 64KB 防灌爆
        assert!(authorize_push("skill-scope", true, true, "m1", 30, None).is_err());
        assert!(authorize_push("room-code", true, true, "m1", 30, None).is_err());
        // model-assign 队长专属：远程拒、本地放行卡体积
        assert!(authorize_push("model-assign", true, true, "m1", 30, None).is_err());
        assert!(authorize_push("model-assign", false, false, "captain", 30, None).is_ok());
        assert!(authorize_push(
            "model-assign", false, false, "captain",
            CAPTAIN_SCOPE_EVENT_MAX_BYTES + 1, None
        ).is_err());
        assert!(authorize_push("skill-scope", false, false, "captain", 30, None).is_ok());
        assert!(authorize_push("room-code", false, false, "captain", 30, None).is_ok());
        assert!(authorize_push(
            "skill-scope", false, false, "captain",
            CAPTAIN_SCOPE_EVENT_MAX_BYTES, None
        ).is_ok());
        assert!(authorize_push(
            "skill-scope", false, false, "captain",
            CAPTAIN_SCOPE_EVENT_MAX_BYTES + 1, None
        ).is_err());
        assert!(authorize_push(
            "room-code", false, false, "captain",
            CAPTAIN_SCOPE_EVENT_MAX_BYTES + 1, None
        ).is_err());
        assert!(authorize_push("chat", true, true, "captain", 30, Some(5)).is_err());
        // 带空白的队长标识同样拒（归约按 trim 认人）
        assert!(authorize_push("chat", true, true, " captain", 30, Some(5)).is_err());
        assert!(authorize_push("task", true, true, "captain ", 30, None).is_err());
        // leave 小事件上限（此前漏在名单外可灌 MB 级 payload）
        assert!(authorize_push("leave", true, true, "m1", SMALL_EVENT_MAX_BYTES + 1, None).is_err());
        assert!(authorize_push("leave", true, true, "m1", 2, None).is_ok());
        assert!(authorize_push("chat", true, false, "ghost", 30, Some(5)).is_err());
        assert!(authorize_push("join", true, true, "m1", 30, None).is_err());
        // 大小上限
        assert!(authorize_push("chat", true, true, "m1", 30, Some(0)).is_err());
        // 纯附件聊天正文可空；超限 payload 拒
        assert!(authorize_push_ex("chat", true, true, "m1", 5000, Some(0), true).is_ok());
        assert!(authorize_push_ex("chat", true, true, "m1",
            CHAT_PAYLOAD_MAX_BYTES + 1, Some(0), true).is_err());
        assert!(authorize_push("chat", true, true, "m1", 30, Some(CHAT_MAX_CHARS + 1)).is_err());
        assert!(authorize_push(
            "member-snapshot",
            true,
            true,
            "m1",
            MEMBER_SNAPSHOT_MAX_BYTES + 1,
            None
        )
        .is_err());
        // 小事件/聊天 payload 体积上限：防 MB 级 profile 灌爆日志
        assert!(
            authorize_push("profile", true, true, "m1", SMALL_EVENT_MAX_BYTES + 1, None).is_err()
        );
        assert!(
            authorize_push("subtask", true, true, "m1", SMALL_EVENT_MAX_BYTES + 1, None).is_err()
        );
        assert!(authorize_push(
            "task-status",
            true,
            true,
            "m1",
            SMALL_EVENT_MAX_BYTES + 1,
            None
        )
        .is_err());
        assert!(authorize_push(
            "transfer-accept",
            true,
            true,
            "m1",
            SMALL_EVENT_MAX_BYTES + 1,
            None
        )
        .is_err());
        assert!(authorize_push("profile", true, true, "m1", SMALL_EVENT_MAX_BYTES, None).is_ok());
        assert!(authorize_push(
            "chat",
            true,
            true,
            "m1",
            CHAT_PAYLOAD_MAX_BYTES + 1,
            Some(5)
        )
        .is_err());
    }

    #[test]
    fn claim_unassigned_and_subtask_guards() {
        let log = vec![
            ev(1, "join", "m1", json!(null)),
            ev(2, "join", "m2", json!(null)),
            // 未指派顶层任务
            ev(
                3,
                "task",
                "captain",
                json!({"taskId":"t1","title":"认领任务","assignee":""}),
            ),
            // m1 改状态 = 认领；之后 m2 不能再翻
            ev(
                4,
                "task-status",
                "m1",
                json!({"taskId":"t1","status":"doing"}),
            ),
            ev(
                5,
                "task-status",
                "m2",
                json!({"taskId":"t1","status":"done"}),
            ),
            // 子任务冒名指派给 m2：归约改回创建者 m1
            ev(
                6,
                "subtask",
                "m1",
                json!({"subId":"s1","parentTaskId":"t1","title":"子活","assignee":"m2"}),
            ),
            // 父任务不存在的子任务：升顶层不做孤儿
            ev(
                7,
                "subtask",
                "m2",
                json!({"subId":"s2","parentTaskId":"ghost","title":"孤儿子任务"}),
            ),
            // 队长改未指派任务状态不认领（仍可被队员认领）
            ev(
                8,
                "task",
                "captain",
                json!({"taskId":"t2","title":"另一件","assignee":""}),
            ),
            ev(
                9,
                "task-status",
                "captain",
                json!({"taskId":"t2","status":"doing"}),
            ),
        ];
        let st = reduce_events(&log);
        assert_eq!(st.tasks["t1"].assignee, "m1", "改状态即认领");
        assert_eq!(st.tasks["t1"].status, "doing", "认领后他人不能翻状态");
        assert_eq!(st.tasks["s1"].assignee, "m1", "子任务指派只能是创建者");
        assert_eq!(st.tasks["s1"].parent_task_id, "t1");
        assert!(!st.tasks.contains_key("s2"), "无归属子任务丢弃");
        assert_eq!(st.tasks["t2"].assignee, "", "队长推进不认领");
        assert_eq!(st.tasks["t2"].status, "doing");
    }

    fn sample_log() -> Vec<CollabEvent> {
        vec![
            ev(1, "join", "m1", json!(null)),
            ev(2, "join", "m2", json!(null)),
            ev(
                3,
                "profile",
                "captain",
                json!({"name":"队长","model":"ds / deepseek-chat","multiModels":["ds / deepseek-chat","",""]}),
            ),
            ev(
                4,
                "profile",
                "m1",
                json!({"name":"小明","model":"kimi / k2","multiModels":["kimi / k2","ds / deepseek-chat",""]}),
            ),
            ev(
                5,
                "task",
                "captain",
                json!({"taskId":"t1","title":"查资料","assignee":"m1","parentSessionTitle":"主对话"}),
            ),
            ev(
                6,
                "task",
                "captain",
                json!({"taskId":"t2","title":"写汇总","assignee":"m2","parentSessionTitle":"主对话"}),
            ),
            ev(
                7,
                "subtask",
                "m1",
                json!({"subId":"s1","parentTaskId":"t1","title":"先查三篇"}),
            ),
            ev(8, "chat", "m1", json!({"id":"c1","text":"我开始了"})),
            ev(
                9,
                "task-status",
                "m1",
                json!({"taskId":"t1","status":"doing"}),
            ),
            // m2 改 m1 的任务状态：归约层忽略（只有指派人/队长能改）
            ev(
                10,
                "task-status",
                "m2",
                json!({"taskId":"t1","status":"done"}),
            ),
            ev(
                11,
                "task-status",
                "captain",
                json!({"taskId":"t2","status":"doing"}),
            ),
            ev(
                12,
                "member-snapshot",
                "m1",
                json!({"snapshot":{"kind":"snapshot","sessions":[{"id":"a"},{"id":"b"}]}}),
            ),
            ev(
                13,
                "snapshot",
                "captain",
                json!({"kind":"snapshot","sessions":[{"id":"x"}]}),
            ),
            ev(14, "transfer", "captain", json!({"toMemberId":"m2"})),
            // 非指名者冒名接任：忽略
            ev(
                15,
                "transfer-accept",
                "m1",
                json!({"fromMemberId":"m1","captainUrl":"http://10.0.0.9:17890","code":"111111"}),
            ),
            ev(
                16,
                "transfer-accept",
                "m2",
                json!({"fromMemberId":"m2","captainUrl":"http://192.168.1.8:17890","code":"654321"}),
            ),
        ]
    }

    #[test]
    fn reduce_full_flow() {
        let st = reduce_events(&sample_log());
        assert_eq!(st.members, vec!["m1", "m2"]);
        assert_eq!(st.profiles["m1"].model, "kimi / k2");
        assert_eq!(st.profiles["captain"].name, "队长");
        assert_eq!(st.tasks["t1"].status, "doing"); // m2 的 done 被忽略
        assert_eq!(st.tasks["t1"].assignee, "m1");
        assert_eq!(st.tasks["s1"].parent_task_id, "t1");
        assert_eq!(st.tasks["s1"].assignee, "m1"); // 子任务默认指派自己
        assert_eq!(st.tasks["t2"].status, "doing");
        assert_eq!(st.chat.len(), 1);
        assert_eq!(st.member_snapshots["m1"].2, 2);
        assert_eq!(st.captain_snapshot.unwrap().2, 1);
        assert!(st.pending_transfer.is_none());
        let acc = st.transfer_accept.unwrap();
        assert_eq!(acc.from_member_id, "m2");
        assert_eq!(acc.code, "654321");
        assert_eq!(st.last_seq, 16);
    }

    #[test]
    fn convergence_under_shuffle_and_duplicates() {
        let log = sample_log();
        let want = reduce_events(&log);
        // 确定性洗牌（SplitMix 步进）+ 每条重复一份：视图不变
        let mut shuffled = log.clone();
        let mut seed = 0x9E37_79B9u64;
        for i in (1..shuffled.len()).rev() {
            seed = seed.wrapping_add(0x9E37_79B9_7F4A_7C15);
            let j = (seed >> 33) as usize % (i + 1);
            shuffled.swap(i, j);
        }
        let mut doubled = shuffled.clone();
        doubled.extend(log.iter().cloned());
        assert_eq!(reduce_events(&shuffled), want);
        assert_eq!(reduce_events(&doubled), want);
    }

    /// 多成员同步模拟：5 名成员各带 seq 游标增量拉取，
    /// 虚拟 LAN 单程延迟按成员不同（1..9ms）；断言最终一致、
    /// 增量传输字节远小于全量重拉、归约耗时毫秒级。
    #[test]
    fn multi_member_incremental_sync_simulation() {
        // 队长日志：200 条混合事件（聊天为主，夹任务/状态/资料）
        let mut log: Vec<CollabEvent> = Vec::new();
        let mut seq = 0u64;
        let mut push = |kind: &str, member: &str, payload: Value, log: &mut Vec<CollabEvent>| {
            seq += 1;
            log.push(ev(seq, kind, member, payload));
        };
        for m in 1..=5 {
            push("join", &format!("m{m}"), json!(null), &mut log);
        }
        push(
            "task",
            "captain",
            json!({"taskId":"t1","title":"总任务","assignee":"m1"}),
            &mut log,
        );
        for i in 0..194 {
            let m = format!("m{}", i % 5 + 1);
            if i % 50 == 49 {
                push(
                    "profile",
                    &m,
                    json!({"name":m,"model":format!("p / model-{i}")}),
                    &mut log,
                );
            } else {
                push(
                    "chat",
                    &m,
                    json!({"id":format!("c{i}"),"text":format!("消息 {i} 同步测试文本")}),
                    &mut log,
                );
            }
        }
        let total = log.len() as u64;
        let full_bytes: usize = log
            .iter()
            .map(|e| e.payload.to_string().len() + e.kind.len() + 24)
            .sum();

        // 每名成员分 10 轮增量拉（游标推进），记录传输字节与
        // 虚拟到达时刻（拉取时刻 + 单程延迟）；最后一轮后视图一致。
        let delays_ms = [1u64, 3, 5, 7, 9];
        let mut views = Vec::new();
        for (idx, delay) in delays_ms.iter().enumerate() {
            let mut cursor = 0u64;
            let mut got: Vec<CollabEvent> = Vec::new();
            let mut bytes = 0usize;
            let mut virtual_now = 0u64;
            for round in 0..10 {
                // 事件随时间产生：第 round 轮时日志只长到对应比例
                let available = total * (round as u64 + 1) / 10;
                let batch: Vec<CollabEvent> = log
                    .iter()
                    .filter(|e| e.seq > cursor && e.seq <= available)
                    .cloned()
                    .collect();
                bytes += batch
                    .iter()
                    .map(|e| e.payload.to_string().len() + e.kind.len() + 24)
                    .sum::<usize>();
                if let Some(last) = batch.last() {
                    cursor = last.seq;
                }
                got.extend(batch);
                virtual_now += 100 + delay; // 轮间隔 100ms + 单程延迟
            }
            assert_eq!(cursor, total, "成员 m{} 游标应追平", idx + 1);
            // 增量总字节 ≈ 全量一份（每条只传一次），而每轮全量
            // 重拉是约 5.5 倍；这里断言增量 < 全量重拉的 1/4。
            let naive_full_reread = full_bytes * 11 / 2;
            assert!(
                bytes * 4 < naive_full_reread,
                "增量 {bytes}B 应远小于全量重拉 {naive_full_reread}B"
            );
            eprintln!(
                "sim member m{} delay={}ms incremental={}B full-reread≈{}B virtual_done={}ms",
                idx + 1,
                delay,
                bytes,
                naive_full_reread,
                virtual_now
            );
            views.push(reduce_events(&got));
        }
        for v in &views[1..] {
            assert_eq!(*v, views[0], "多成员最终视图必须一致");
        }
        assert_eq!(views[0].chat.len(), 191); // 194 条里 3 条是 profile
        assert_eq!(views[0].members.len(), 5);

        // 归约耗时：200 条事件全量归约应远低于一帧（16ms）
        let t0 = Instant::now();
        for _ in 0..100 {
            std::hint::black_box(reduce_events(&log));
        }
        let per = t0.elapsed() / 100;
        eprintln!("sim reduce 200 events avg {:?}", per);
        assert!(per.as_millis() < 16, "归约太慢: {:?}", per);
    }
    #[test]
    fn reassign_existing_task_captain_only() {
        let log = vec![
            ev(1, "join", "m1", json!(null)),
            ev(2, "join", "m2", json!(null)),
            ev(3, "task", "captain", json!({"taskId":"t1","title":"活","assignee":"m1"})),
            ev(4, "task-status", "m1", json!({"taskId":"t1","status":"doing"})),
            // 队员伪造改派：忽略
            ev(5, "reassign", "m1", json!({"taskId":"t1","assignee":"m2"})),
            // 队长改派给不存在的人：忽略
            ev(6, "reassign", "captain", json!({"taskId":"t1","assignee":"ghost"})),
            ev(7, "reassign", "captain", json!({"taskId":"t1","assignee":"m2"})),
        ];
        let st = reduce_events(&log);
        assert_eq!(st.tasks["t1"].assignee, "m2");
        assert_eq!(st.tasks["t1"].status, "doing", "改派保留状态不新建");
        // 已完成不改派
        let mut log2 = log.clone();
        log2.push(ev(8, "task-status", "m2", json!({"taskId":"t1","status":"done"})));
        log2.push(ev(9, "reassign", "captain", json!({"taskId":"t1","assignee":"m1"})));
        assert_eq!(reduce_events(&log2).tasks["t1"].assignee, "m2");
    }

    #[test]
    fn takeover_handshake_request_response() {
        // 队长请求 -> 被请求队员同意定局；冒名回执/队员伪造
        // 请求/同意后翻案都不生效
        let log = vec![
            ev(1, "join", "m1", json!(null)),
            ev(2, "join", "m2", json!(null)),
            ev(3, "task", "captain", json!({"taskId":"t1","title":"活","assignee":"m1"})),
            ev(4, "takeover-request", "m2", json!({"requestId":"r0","toMemberId":"m1","taskIds":["t1"]})),
            ev(5, "takeover-request", "captain", json!({"requestId":"r1","toMemberId":"m1","taskIds":["t1"],"taskTitles":["活"],"expiresAt":999})),
            ev(6, "takeover-response", "m2", json!({"requestId":"r1","accept":true})),
            ev(7, "takeover-response", "m1", json!({"requestId":"r1","accept":true})),
            ev(8, "takeover-response", "m1", json!({"requestId":"r1","accept":false})),
        ];
        let st = reduce_events(&log);
        assert!(!st.takeover_requests.contains_key("r0"), "队员伪造请求不生效");
        let r = &st.takeover_requests["r1"];
        assert_eq!(r.status, "accepted");
        assert_eq!(r.task_ids, vec!["t1".to_string()]);
        assert_eq!(r.expires_at, 999);
        // 拒绝路径
        let log2 = vec![
            ev(1, "join", "m1", json!(null)),
            ev(2, "takeover-request", "captain", json!({"requestId":"r2","toMemberId":"m1","taskIds":["t9"]})),
            ev(3, "takeover-response", "m1", json!({"requestId":"r2","accept":false})),
        ];
        assert_eq!(reduce_events(&log2).takeover_requests["r2"].status, "refused");
        // 权限矩阵：远程可发回执、不可发请求；本地队长可发请求
        assert!(authorize_push("takeover-response", true, true, "m1", 100, None).is_ok());
        assert!(authorize_push("takeover-request", true, true, "m1", 100, None).is_err());
        assert!(authorize_push("takeover-request", false, false, "captain", 100, None).is_ok());
    }

    fn ev_at(seq: u64, kind: &str, member: &str, payload: Value, at: i64)
        -> CollabEvent
    {
        CollabEvent { seq, kind: kind.into(), member_id: member.into(), payload, at }
    }

    /// 接管同意下沉归约层：在线未同意拒（takeover 与改派给
    /// 队长本人/第三人同口径，旁路堵死）、已同意过、离线过；
    /// 拒绝记录原因不假成功。心跳 at=100_000，事件时点按
    /// 在线窗 35s 内/外取。
    #[test]
    fn takeover_gate_consent_offline_and_captain_bypass() {
        let base = vec![
            ev_at(1, "join", "m1", json!(null), 90_000),
            ev_at(2, "join", "m2", json!(null), 90_000),
            ev_at(3, "profile", "m1", json!({"name":"小明","model":"p / m"}), 100_000),
            ev_at(4, "profile", "m2", json!({"name":"小红","model":"p / m"}), 100_000),
            ev_at(5, "task", "captain", json!({"taskId":"t1","title":"活","assignee":"m1"}), 100_000),
        ];
        // 在线未同意：takeover 拒，指派不变，拒绝原因明示
        let mut log = base.clone();
        log.push(ev_at(6, "takeover", "captain", json!({"taskId":"t1"}), 110_000));
        let st = reduce_events(&log);
        assert_eq!(st.tasks["t1"].assignee, "m1", "在线未同意不可接管");
        assert_eq!(st.takeover_rejections.len(), 1);
        assert_eq!(st.takeover_rejections[0].kind, "takeover");
        assert!(st.takeover_rejections[0].reason.contains("未同意"),
            "拒绝原因明示: {}", st.takeover_rejections[0].reason);
        // 队长自派旁路：reassign 给队长本人同样拒
        let mut log = base.clone();
        log.push(ev_at(6, "reassign", "captain",
            json!({"taskId":"t1","assignee":"captain"}), 110_000));
        let st = reduce_events(&log);
        assert_eq!(st.tasks["t1"].assignee, "m1", "reassign 给队长本人不是旁路");
        assert_eq!(st.takeover_rejections[0].kind, "reassign");
        assert_eq!(st.takeover_rejections[0].to_member_id, "captain");
        // 改派给第三人同样拒（原指派人在线未同意）
        let mut log = base.clone();
        log.push(ev_at(6, "reassign", "captain",
            json!({"taskId":"t1","assignee":"m2"}), 110_000));
        assert_eq!(reduce_events(&log).tasks["t1"].assignee, "m1",
            "在线未同意不可改派给第三人");
        // 已同意：请求+本人同意后 takeover 放行（含连带子任务
        // 随父任务同意交接）；拒绝回执不放行
        let mut log = base.clone();
        log.push(ev_at(6, "subtask", "m1",
            json!({"subId":"s1","parentTaskId":"t1","title":"子活"}), 101_000));
        log.push(ev_at(7, "takeover-request", "captain",
            json!({"requestId":"r1","toMemberId":"m1","taskIds":["t1"],"expiresAt":700_000}), 102_000));
        log.push(ev_at(8, "takeover-response", "m1",
            json!({"requestId":"r1","accept":true}), 103_000));
        log.push(ev_at(9, "takeover", "captain", json!({"taskId":"t1"}), 110_000));
        log.push(ev_at(10, "takeover", "captain", json!({"taskId":"s1"}), 110_000));
        let st = reduce_events(&log);
        assert_eq!(st.tasks["t1"].assignee, "captain", "已同意可接管");
        assert_eq!(st.tasks["s1"].assignee, "captain", "连带子任务随父同意交接");
        assert!(st.takeover_rejections.is_empty());
        let mut log = base.clone();
        log.push(ev_at(6, "takeover-request", "captain",
            json!({"requestId":"r1","toMemberId":"m1","taskIds":["t1"],"expiresAt":700_000}), 102_000));
        log.push(ev_at(7, "takeover-response", "m1",
            json!({"requestId":"r1","accept":false}), 103_000));
        log.push(ev_at(8, "takeover", "captain", json!({"taskId":"t1"}), 110_000));
        assert_eq!(reduce_events(&log).tasks["t1"].assignee, "m1",
            "已拒绝不可接管");
        // 同意过期超宽限：不凭陈旧同意接管
        let mut log = base.clone();
        log.push(ev_at(6, "takeover-request", "captain",
            json!({"requestId":"r1","toMemberId":"m1","taskIds":["t1"],"expiresAt":105_000}), 102_000));
        log.push(ev_at(7, "takeover-response", "m1",
            json!({"requestId":"r1","accept":true}), 103_000));
        log.push(ev_at(8, "profile", "m1",
            json!({"name":"小明","model":"p / m"}), 500_000));
        log.push(ev_at(9, "takeover", "captain", json!({"taskId":"t1"}), 510_000));
        assert_eq!(reduce_events(&log).tasks["t1"].assignee, "m1",
            "同意过期超宽限不可接管");
        // 离线：心跳超出在线窗，takeover 与改派给队长都放行
        let mut log = base.clone();
        log.push(ev_at(6, "takeover", "captain", json!({"taskId":"t1"}), 200_000));
        let st = reduce_events(&log);
        assert_eq!(st.tasks["t1"].assignee, "captain", "离线可接管");
        assert!(st.takeover_rejections.is_empty());
        let mut log = base.clone();
        log.push(ev_at(6, "reassign", "captain",
            json!({"taskId":"t1","assignee":"captain"}), 200_000));
        assert_eq!(reduce_events(&log).tasks["t1"].assignee, "captain",
            "离线改派给队长放行");
        // 退出即离线：leave 后心跳置零，立即放行
        let mut log = base.clone();
        log.push(ev_at(6, "leave", "m1", json!({}), 105_000));
        log.push(ev_at(7, "takeover", "captain", json!({"taskId":"t1"}), 110_000));
        assert_eq!(reduce_events(&log).tasks["t1"].assignee, "captain",
            "已退出可接管");
        // 队长自己的任务/未指派任务改派不受门控
        let mut log = base.clone();
        log.push(ev_at(6, "task", "captain",
            json!({"taskId":"t2","title":"队长活","assignee":"captain"}), 100_000));
        log.push(ev_at(7, "reassign", "captain",
            json!({"taskId":"t2","assignee":"m2"}), 110_000));
        assert_eq!(reduce_events(&log).tasks["t2"].assignee, "m2",
            "队长自己任务改派自由");
    }

    #[test]
    fn takeover_transfer_and_departure_guards() {
        let log = vec![
            ev(1, "join", "m1", json!(null)),
            ev(2, "join", "m2", json!(null)),
            ev(3, "profile", "m1", json!({"name":"小明","model":"p / m"})),
            ev(4, "ready", "m1", json!({"ready":true})),
            ev(5, "task", "captain", json!({"taskId":"t1","title":"活","assignee":"m1"})),
            ev(6, "task-status", "m1", json!({"taskId":"t1","status":"done"})),
            // 已完成任务接管：归属不被抹掉
            ev(7, "takeover", "captain", json!({"taskId":"t1"})),
            // 转让给不存在的人/队长自己：不挂 pending
            ev(8, "transfer", "captain", json!({"toMemberId":"ghost"})),
            ev(9, "transfer", "captain", json!({"toMemberId":"captain"})),
            ev(10, "transfer", "captain", json!({"toMemberId":"m1"})),
            // 接任广播地址畸形/房间码非法：不迁移全队
            ev(11, "transfer-accept", "m1", json!({"fromMemberId":"m1","captainUrl":"ftp://x","code":"654321"})),
            ev(12, "transfer-accept", "m1", json!({"fromMemberId":"m1","captainUrl":"http://192.168.1.8:17890","code":"123"})),
        ];
        let st = reduce_events(&log);
        assert_eq!(st.tasks["t1"].assignee, "m1", "已完成不接管");
        assert_eq!(st.pending_transfer, Some(("m1".into(), 10)));
        assert!(st.transfer_accept.is_none(), "畸形接任广播不生效");
        // 被指名者退出：pending 作废、资料心跳置零（立即离线）
        let mut log2 = log.clone();
        log2.push(ev(13, "leave", "m1", json!({})));
        log2.push(ev(
            14,
            "transfer-accept",
            "m1",
            json!({"fromMemberId":"m1","captainUrl":"http://192.168.1.8:17890","code":"654321"}),
        ));
        let st2 = reduce_events(&log2);
        assert!(st2.pending_transfer.is_none());
        assert!(st2.transfer_accept.is_none(), "退出后旧指名不能接任");
        assert_eq!(st2.profiles["m1"].at, 0, "退出立即离线");
        assert_eq!(st2.profiles["m1"].name, "小明", "昵称保留给聊天历史");
        assert!(!st2.ready.contains_key("m1"));
        // 解散清 ready 与 pending，重开不带旧准备态
        let mut log3 = log.clone();
        log3.push(ev(13, "dissolve", "captain", json!(null)));
        let st3 = reduce_events(&log3);
        assert!(st3.dissolved && st3.ready.is_empty() && st3.pending_transfer.is_none());
    }

    #[test]
    fn task_session_binding_rebuilt_and_duplicate_child_rejected() {
        let log = vec![
            ev(1, "join", "m1", json!(null)),
            ev(2, "join", "m2", json!(null)),
            ev(3, "task", "captain", json!({"taskId":"t1","title":"活","assignee":"m1","parentSessionId":"p1","parentSessionTitle":"主对话","childSessionId":"c1"})),
            // 同一子对话再分给另一人（响应丢失重点/面板+右键各分一次）：丢弃
            ev(4, "task", "captain", json!({"taskId":"t2","title":"活","assignee":"m2","childSessionId":"c1"})),
            // 无 childSessionId 的任务不受影响
            ev(5, "task", "captain", json!({"taskId":"t3","title":"另一件","assignee":"m2"})),
            ev(6, "subtask", "m1", json!({"subId":"s1","parentTaskId":"t1","title":"子活","childSessionId":"c2"})),
        ];
        let st = reduce_events(&log);
        assert_eq!(st.tasks.len(), 3);
        assert_eq!(st.tasks["t1"].parent_session_id, "p1");
        assert_eq!(st.tasks["t1"].child_session_id, "c1");
        assert_eq!(st.tasks["t1"].assignee, "m1", "先分派者保留控制权");
        assert_eq!(st.tasks["s1"].child_session_id, "c2");
    }

    #[test]
    #[test]
    fn chat_attachment_sanitize_and_reduce() {
        let ok = serde_json::json!({"text": "", "attachment": {
            "name": "截图.png", "kind": "image", "size": 3,
            "dataUrl": "data:image/png;base64,AQID"}});
        let a = sanitize_chat_attachment(&ok).expect("合法图片附件");
        assert_eq!(a.name, "截图.png");
        // html data URL / 非 base64 / 超限声明一律不认
        for bad in [
            serde_json::json!({"attachment": {"name": "x", "kind": "image",
                "size": 3, "dataUrl": "data:text/html;base64,PHNjcmlwdD4="}}),
            serde_json::json!({"attachment": {"name": "x", "kind": "file",
                "size": 3, "dataUrl": "https://evil.example/x"}}),
            serde_json::json!({"attachment": {"name": "x", "kind": "file",
                "size": 999_999, "dataUrl": "data:application/octet-stream;base64,AQID"}}),
        ] {
            assert!(sanitize_chat_attachment(&bad).is_none(), "{bad}");
        }
        // 纯附件聊天进归约，profile 版本/生成中进归约
        let events = vec![
            CollabEvent { seq: 1, kind: "profile".into(),
                member_id: "m1".into(), at: 10,
                payload: serde_json::json!({"name": "一", "version": "0.5.5",
                    "usage": {"busy": true}}) },
            CollabEvent { seq: 2, kind: "chat".into(),
                member_id: "m1".into(), at: 11,
                payload: serde_json::json!({"id": "c1", "text": "",
                    "attachment": {"name": "截图.png", "kind": "image",
                        "size": 3, "dataUrl": "data:image/png;base64,AQID"}}) },
        ];
        let st = reduce_events(&events);
        assert_eq!(st.chat.len(), 1);
        assert_eq!(st.chat[0].attachment.as_ref().unwrap().name, "截图.png");
        assert_eq!(st.profiles["m1"].version, "0.5.5");
        assert!(st.profiles["m1"].busy);
    }

    #[test]
    fn ghost_assignee_claimable_and_chat_dedup_per_sender() {
        let log = vec![
            ev(1, "join", "m1", json!(null)),
            ev(2, "join", "m2", json!(null)),
            // 分派给已不在房间的人：队员改状态即认领，不锁死
            ev(3, "task", "captain", json!({"taskId":"t1","title":"活","assignee":"ghost"})),
            ev(4, "task-status", "m1", json!({"taskId":"t1","status":"doing"})),
            // 分派给在册（只是离线）的 m2：m1 不能抢
            ev(5, "task", "captain", json!({"taskId":"t2","title":"活2","assignee":"m2"})),
            ev(6, "task-status", "m1", json!({"taskId":"t2","status":"doing"})),
            // 两名队员同 clientEventId：各入列一条；同人重发去重
            ev(7, "chat", "m1", json!({"id":"c1","text":"甲"})),
            ev(8, "chat", "m2", json!({"id":"c1","text":"乙"})),
            ev(9, "chat", "m1", json!({"id":"c1","text":"甲重发"})),
            // 带空白的 memberId 按 trim 认人（与前端镜像一致）
            ev(10, "chat", " m2 ", json!({"id":"c2","text":"丙"})),
        ];
        let st = reduce_events(&log);
        assert_eq!(st.tasks["t1"].assignee, "m1", "幽灵指派可认领");
        assert_eq!(st.tasks["t1"].status, "doing");
        assert_eq!(st.tasks["t2"].assignee, "m2", "在册离线者任务不被抢");
        assert_eq!(st.tasks["t2"].status, "todo");
        assert_eq!(st.chat.len(), 3);
        assert_eq!(st.chat[2].from, "m2");
    }
    #[test]
    fn dissolved_room_freezes_until_reopen_and_same_seq_deterministic() {
        let log = vec![
            ev(1, "join", "m1", json!(null)),
            ev(2, "profile", "m1", json!({"name":"小明","model":"p / m"})),
            ev(3, "task", "captain", json!({"taskId":"t1","title":"活","assignee":"m1"})),
            ev(4, "dissolve", "captain", json!(null)),
            // 解散后：聊天/状态/心跳/准备/新任务全冻结
            ev(5, "chat", "m1", json!({"id":"c1","text":"还在吗"})),
            ev(6, "task-status", "m1", json!({"taskId":"t1","status":"done"})),
            ev(7, "profile", "m1", json!({"name":"小明","model":"p / m2"})),
            ev(8, "ready", "m1", json!({"ready":true})),
            ev(9, "task", "captain", json!({"taskId":"t2","title":"新活","assignee":"m1"})),
        ];
        let st = reduce_events(&log);
        assert!(st.dissolved);
        assert!(st.chat.is_empty(), "解散后聊天不入列");
        assert_eq!(st.tasks["t1"].status, "todo", "解散后状态冻结");
        assert!(!st.tasks.contains_key("t2"));
        // 解散后心跳只更新 at（core 放行心跳、队长据此看
        // 谁在线决定重开），昵称/模型与聊天/任务仍冻结
        assert_eq!(st.profiles["m1"].at, 70, "解散后心跳更新 at");
        assert_eq!(st.profiles["m1"].model, "p / m", "解散后模型冻结不改");
        assert!(st.ready.is_empty());
        // 重开后恢复正常归约
        let mut log2 = log.clone();
        log2.push(ev(10, "reopen", "captain", json!(null)));
        log2.push(ev(11, "chat", "m1", json!({"id":"c2","text":"回来了"})));
        log2.push(ev(12, "task-status", "m1", json!({"taskId":"t1","status":"doing"})));
        let st2 = reduce_events(&log2);
        assert!(!st2.dissolved);
        assert_eq!(st2.chat.len(), 1);
        assert_eq!(st2.tasks["t1"].status, "doing");
        // 同 seq 两条冲突事件：任意顺序留同一条
        let a = ev(1, "chat", "m1", json!({"id":"c1","text":"甲"}));
        let b = ev(1, "chat", "m2", json!({"id":"c1","text":"乙"}));
        let join = ev(0, "join", "m1", json!(null));
        assert_eq!(
            reduce_events(&[join.clone(), a.clone(), b.clone()]),
            reduce_events(&[join, b, a]),
            "同 seq 冲突须确定性收敛"
        );
    }

    #[test]
    fn pruned_profile_still_known_for_reassign_and_transfer() {
        // 剪枝日志：join 已被窗口裁掉、profile 只剩最新一份
        // 且排在改派/转让之后。旧口径目标未知、事件被丢；
        // ever-profile 认人后与全量日志归约一致。
        let log = vec![
            ev(10, "task", "captain", json!({"taskId":"t1","title":"活","assignee":"m2"})),
            ev(11, "reassign", "captain", json!({"taskId":"t1","assignee":"m1"})),
            ev(12, "transfer", "captain", json!({"toMemberId":"m1","captainMemberId":"old"})),
            ev(99, "profile", "m1", json!({"name":"小明","model":"p / m"})),
            ev(100, "profile", "m2", json!({"name":"小红","model":"p / m"})),
        ];
        let st = reduce_events(&log);
        assert_eq!(st.tasks["t1"].assignee, "m1", "剪枝后改派不丢");
        assert_eq!(st.pending_transfer, Some(("m1".into(), 12)));
        // 已退出者不凭未来心跳复活：leave 后、rejoin 心跳前
        // 的转让指名仍无效
        let log2 = vec![
            ev(1, "profile", "m1", json!({"name":"小明","model":"p / m"})),
            ev(2, "leave", "m1", json!({})),
            ev(3, "transfer", "captain", json!({"toMemberId":"m1"})),
            ev(4, "profile", "m1", json!({"name":"小明","model":"p / m"})),
        ];
        assert!(reduce_events(&log2).pending_transfer.is_none(),
            "退出期间指名不生效");
    }

    #[test]
    fn kick_unban_and_transfer_captain_id() {
        let log = vec![
            ev(1, "join", "m1", json!(null)),
            ev(2, "join", "m2", json!(null)),
            ev(3, "profile", "m1", json!({"name":"小明","model":"p / m"})),
            // 队员伪造 unban/kick：忽略
            ev(4, "kick", "m2", json!({"memberId":"m1"})),
            ev(5, "kick", "captain", json!({"memberId":"m1"})),
            ev(6, "unban", "m2", json!({"memberId":"m1"})),
        ];
        let st = reduce_events(&log);
        assert_eq!(st.banned, vec!["m1".to_string()], "kick 入黑名单、伪造 unban 不摘");
        assert!(!st.members.iter().any(|m| m == "m1"));
        let mut log2 = log.clone();
        log2.push(ev(7, "unban", "captain", json!({"memberId":"m1"})));
        let st2 = reduce_events(&log2);
        assert!(st2.banned.is_empty(), "队长 unban 摘黑名单");
        assert!(!st2.members.iter().any(|m| m == "m1"), "unban 不自动拉回房间");
        // 解散后 unban 仍可清理（同 kick 口径）
        let mut log3 = log.clone();
        log3.push(ev(7, "dissolve", "captain", json!(null)));
        log3.push(ev(8, "unban", "captain", json!({"memberId":"m1"})));
        assert!(reduce_events(&log3).banned.is_empty(), "解散后可 unban");
        // transfer 带旧队长 memberId 供接任重放 remap
        let log4 = vec![
            ev(1, "join", "m2", json!(null)),
            ev(2, "transfer", "captain",
                json!({"toMemberId":"m2","captainMemberId":"member-old"})),
        ];
        let st4 = reduce_events(&log4);
        assert_eq!(st4.pending_transfer_captain_id, "member-old");
    }
    #[test]
    fn super_room_request_response_revoke_and_rejoin_unbans() {
        // 进房申请全部模型：远程三类在白名单、payload 上限
        for kind in ["super-request", "super-response", "super-revoke"] {
            assert!(authorize_push(kind, true, true, "m1", 100, None).is_ok(),
                "{kind} 远程成员可发");
            assert!(authorize_push(kind, true, true, "m1", 70_000, None).is_err(),
                "{kind} 超 64KB 拒");
        }
        let log = vec![
            ev(1, "join", "m1", json!(null)),
            ev(2, "profile", "m1", json!({"name":"小明","model":"a / m1",
                "availableModels":["a / m1","b / m2"]})),
            ev(3, "super-request", "captain",
                json!({"requestId":"r1","toMemberId":"m1",
                    "models":["a / m1","b / m2"],"sessionId":"s1"})),
            // 房外人/伪造回执不生效
            ev(4, "super-request", "outsider",
                json!({"requestId":"rX","toMemberId":"m1","models":[]})),
            ev(5, "super-response", "m2",
                json!({"requestId":"r1","accept":true})),
        ];
        let st = reduce_events(&log);
        assert_eq!(st.super_room.len(), 1, "房外申请不入归约");
        assert_eq!(st.super_room["r1"].status, "pending",
            "冒名回执不生效");
        assert_eq!(st.super_room["r1"].models.len(), 2, "全部模型清单");
        let mut log2 = log.clone();
        log2.push(ev(6, "super-response", "m1",
            json!({"requestId":"r1","accept":true})));
        log2.push(ev(7, "super-revoke", "m2",
            json!({"requestId":"r1"})));
        assert_eq!(reduce_events(&log2).super_room["r1"].status,
            "accepted", "本人同意生效、外人撤销无效");
        log2.push(ev(8, "super-revoke", "m1",
            json!({"requestId":"r1","modelSlot":"a / m1"})));
        assert_eq!(reduce_events(&log2).super_room["r1"].status,
            "accepted", "单模型撤销不改整体");
        log2.push(ev(9, "super-revoke", "captain",
            json!({"requestId":"r1"})));
        assert_eq!(reduce_events(&log2).super_room["r1"].status,
            "revoked", "整队友撤销生效");
        // 被踢后手动重进 join 摘黑名单，模型资料恢复
        let log3 = vec![
            ev(1, "join", "m1", json!(null)),
            ev(2, "kick", "captain", json!({"memberId":"m1"})),
            ev(3, "join", "m1", json!(null)),
            ev(4, "profile", "m1", json!({"name":"小明","model":"a / m1",
                "availableModels":["a / m1","b / m2"]})),
        ];
        let st3 = reduce_events(&log3);
        assert!(st3.banned.is_empty(), "重进摘黑名单");
        assert!(st3.members.iter().any(|m| m == "m1"));
        assert_eq!(st3.profiles["m1"].available_models.len(), 2,
            "重进后全部模型恢复可见");
    }
    #[test]
    fn model_assign_captain_only_and_available_models() {
        let log = vec![
            ev(1, "join", "m1", json!(null)),
            ev(2, "profile", "m1", json!({"name":"小明","model":"kimi / k2",
                "availableModels":["kimi / k2","ds / chat","kimi / k2",""]})),
            // 队员伪造 model-assign 忽略
            ev(3, "model-assign", "m1", json!({"memberId":"m1","model":"ds / chat"})),
            ev(4, "model-assign", "captain", json!({"memberId":"m1","model":"ds / chat"})),
            // 指名不存在的人忽略
            ev(5, "model-assign", "captain", json!({"memberId":"ghost","model":"x / y"})),
            // 旧版心跳不带 availableModels 不清列表
            ev(6, "profile", "m1", json!({"name":"小明","model":"ds / chat"})),
        ];
        let st = reduce_events(&log);
        assert_eq!(
            st.profiles["m1"].available_models,
            vec!["kimi / k2".to_string(), "ds / chat".to_string()]
        );
        assert_eq!(
            st.model_assigns.get("m1"),
            Some(&("ds / chat".to_string(), 4))
        );
        assert!(!st.model_assigns.contains_key("ghost"));
        // 撤销指定 + kick 清理
        let mut log2 = log.clone();
        log2.push(ev(7, "model-assign", "captain",
            json!({"memberId":"m1","model":""})));
        assert_eq!(
            reduce_events(&log2).model_assigns.get("m1"),
            Some(&(String::new(), 7))
        );
        log2.push(ev(8, "kick", "captain", json!({"memberId":"m1"})));
        assert!(!reduce_events(&log2).model_assigns.contains_key("m1"));
    }

}
