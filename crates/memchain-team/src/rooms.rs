//! 团队房间注册表（sidecar `teamRooms` Map 的逐字口径版）。
//!
//! 与本 crate 的 [`crate::Room`] 状态机分工不同：`Room` 是更严的
//! 队长权威模型（队长必为成员、push/pull 验成员、保留事件类型），
//! 而 sidecar 现行 HTTP 路由的实际口径是：
//! - `create` 只建空房，队长**不在**成员表里，建房不产生事件；
//! - `join` 把 memberId 加进成员集合（重复 join 不重复入表），
//!   事件 `{seq,type:"join",memberId,at}`，**不裁剪**事件流；
//! - `push` 不验成员、type 原样记（缺省由调用方填 "message"），
//!   事件带 memberId/payload（缺席与显式 null 可区分），
//!   push 后事件流裁到最近 [`crate::MAX_EVENTS`] 条；
//! - `pull` 不带 memberId，任何人凭邀请码可拉：返回 seq、成员、
//!   `seq > since` 的事件（since 为 NaN 时一件不回，JS 口径）、
//!   状态镜像由调用方从 kv 补（不在房间里）。
//!
//! core 长驻进程迁移 team 路由时必须保持上述口径，前端/成员机
//! 行为才不变，所以这里单独落一份与 sidecar 一致的注册表；
//! `Room` 状态机保留给后续收紧权限时用。事件的 type/memberId/
//! payload 以不透明 JSON 文本存（调用方序列化/反序列化），
//! 本模块不解析 JSON。

use std::collections::{BTreeMap, VecDeque};

use crate::collab::{is_valid_member_id, MAX_TEAM_MEMBERS};
use crate::{normalize_room_code, CodeRng, TeamError, TeamResult, MAX_EVENTS};

/// 一条房间事件（sidecar `{seq,type,memberId,payload,at}`）。
/// `kind_json`/`member_id_json`/`payload_json` 是 JSON 文本；
/// `None` 表示该键缺席（join 事件无 payload、push 未带
/// memberId 时无 memberId），`Some("null")` 是显式 null。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamEvent {
    pub seq: u64,
    /// 幂等去重键（push 时由调用方给；join 事件为 None）。
    pub dedup_key: Option<String>,
    pub kind_json: String,
    pub member_id_json: Option<String>,
    pub payload_json: Option<String>,
    pub at: i64,
}

/// 一个房间（sidecar `{created,members:Set,seq,events:[]}`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamRoom {
    pub created: i64,
    /// 成员 id，加入顺序、去重（JS Set 语义）。
    pub members: Vec<String>,
    /// 成员令牌哈希（memberId -> sha256 hex；明文只在 join 时回一次）。
    pub token_hashes: BTreeMap<String, String>,
    /// 被队长踢出的 memberId 黑名单（同 id 不得凭邀请码重入）。
    pub banned: Vec<String>,
    /// 退出墓碑（memberId -> 退出时令牌哈希，哈希可空）：
    /// 队员 leave 后在途长轮询/心跳的自动补 join 命中墓碑
    /// 回 team_left，不把人拉回房间占席位；用户手动 join
    /// 带 explicitJoin 才清墓碑重入（0.4.19）。
    pub departed: Vec<(String, String)>,
    /// 改名前的旧房间码（规范形）与别名失效时刻（Unix 毫秒，
    /// 改名后 [`ROOM_CODE_ALIAS_MS`] 内）：别名期内成员凭旧码
    /// join/push/pull 仍 resolve 到本房，pull 响应带当前码
    /// 供成员更新；过期后旧码与错码无异。没改过名两项为空/0。
    /// 随房间全状态落盘，队长重启后别名窗口不丢。
    pub prev_code: Option<String>,
    pub prev_until: i64,
    pub seq: u64,
    pub events: Vec<TeamEvent>,
}

/// join 结果（sidecar 返回 `{memberId,members,seq}` 的后两项，
/// memberId 由调用方原样回）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamJoinOutcome {
    pub members: Vec<String>,
    pub seq: u64,
    /// 已在房内重复 join（不重复入表、不再记 join 事件）。
    pub reconnected: bool,
}

/// pull 结果（sidecar `{seq,members,events}`；state 镜像归调用方）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamPullOutcome {
    pub seq: u64,
    pub members: Vec<String>,
    pub events: Vec<TeamEvent>,
    /// since 早于保留窗口（事件已被裁剪补不全）或 since 超过
    /// 房间 seq（队长重启/房间重建，序号已重置）：客户端须
    /// 以 since=0 全量重同步，不能把空增量当已最新。
    pub truncated: bool,
}

/// 房间注册表：邀请码 → 房间。进程内状态，队长侧由 core 把
/// snapshot 落 kv、重启后 restore 回来（成员/事件/seq 不丢）。
#[derive(Debug, Default)]
pub struct TeamRooms {
    rooms: BTreeMap<String, TeamRoom>,
    /// 远程 push 限流滑动窗（key=code/member/kind -> 近
    /// 60 秒 push 时刻）。只在内存：重启清零无妨，限流是
    /// 防刷爆窗口不是审计账。落盘 snapshot 不带它。
    push_times: BTreeMap<String, VecDeque<i64>>,
}

/// 子任务保留上限（结构事件洪泛防护，0.4.17）：队员刷
/// subtask 是结构事件、trim 最后才淘汰，不设上限能把
/// 队长 task/transfer 挤出 1000 条窗口。每父任务/每创建者
/// 只留最新若干条，超限最旧子任务先剪（其 task-status
/// 随之无对象，与窗口裁剪同口径）。前端 merge 同数值。
pub const MAX_SUBTASKS_PER_PARENT: usize = 40;
pub const MAX_SUBTASKS_PER_MEMBER: usize = 80;

/// 改名后旧房间码别名保留时长：10 分钟。成员长轮询/心跳
/// 周期远小于此，窗口内凭旧码同步会拿到新码并更新；
/// 过期后旧码失效，防旧码被别人建房复用时串房。
pub const ROOM_CODE_ALIAS_MS: i64 = 10 * 60 * 1000;

/// 带限流的 push 结果：房不存在 / 被限流 / 已入列（seq,
/// deduped）。core 据此回 404 / 429 / ok，不把限流冒充
/// 房间不存在触发错码计数。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TeamPushResult {
    NoRoom,
    RateLimited,
    Pushed(u64, bool),
}

impl TeamRooms {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn room_count(&self) -> usize {
        self.rooms.len()
    }

    pub fn contains(&self, code: &str) -> bool {
        self.rooms.contains_key(code)
    }

    /// 某成员是否已加入该房间（远程 push 权限判定用，
    /// 见 collab::authorize_push）。
    pub fn is_member(&self, code: &str, member_id: &str) -> bool {
        self.rooms
            .get(code)
            .map(|r| r.members.iter().any(|m| m == member_id))
            .unwrap_or(false)
    }

    /// 某房间当前成员数（房不存在为 0；加入上限判定用）。
    pub fn member_count(&self, code: &str) -> usize {
        self.rooms.get(code).map(|r| r.members.len()).unwrap_or(0)
    }

    /// 撤销一个房间（队长退出/建新房淘汰旧房）：整房删除，
    /// 成员再凭旧邀请码 join/pull 只会得到房间不存在，
    /// 不再留永不删除的旧房把全量落盘越撑越大（0.4.12）。
    pub fn remove_room(&mut self, code: &str) -> bool {
        self.rooms.remove(code).is_some()
    }

    /// 只保留当前房、淘汰其余全部旧房，回淘汰数。keep
    /// 不在册时不动任何房间（转让迁移/指针损坏时误传
    /// 旧码不能把真房全删）。
    pub fn retain_room(&mut self, keep: &str) -> usize {
        // keep 可能是改名前的旧码（team-room 指针还没同步
        // 到新码就重启）：按 prev_code 别名认房，不误删真房。
        // 这里不查别名过期——保留判定宁可留房，过期别名
        // 本就 resolve 不到、不会串房。
        let keep = if self.rooms.contains_key(keep) {
            keep.to_string()
        } else {
            match self
                .rooms
                .iter()
                .find(|(_, r)| r.prev_code.as_deref() == Some(keep))
            {
                Some((code, _)) => code.clone(),
                None => return 0,
            }
        };
        let before = self.rooms.len();
        self.rooms.retain(|code, _| code == &keep);
        before - self.rooms.len()
    }

    /// 把成员带来的房间码 resolve 成当前码：先规范化
    /// （大小写/空白不敏感），命中现房回现码；命中某房
    /// 未过期的改名别名（prev_code 且 now < prev_until）
    /// 回该房当前码；都不命中回 None（错码/别名已过期）。
    /// join/push/pull 入口统一先 resolve，后续成员/令牌/
    /// 事件操作全用当前码，旧码只作过渡门牌。
    pub fn resolve_code(&self, code: &str, now: i64) -> Option<String> {
        let code = normalize_room_code(code)?;
        if self.rooms.contains_key(&code) {
            return Some(code);
        }
        self.rooms
            .iter()
            .find(|(_, r)| {
                r.prev_code.as_deref() == Some(code.as_str()) && now < r.prev_until
            })
            .map(|(cur, _)| cur.clone())
    }

    /// 房间码是否被占用：现房码或某房未过期改名别名都算
    /// 占用（别名期内别人拿旧码建房会与过渡中的成员串房）。
    /// `except` 是改名时自己的当前码（改回自己的旧别名、
    /// 或新码等于现码都不算被别人占用）。
    pub fn is_code_taken(&self, code: &str, now: i64, except: Option<&str>) -> bool {
        let Some(code) = normalize_room_code(code) else {
            return false;
        };
        self.rooms.iter().any(|(cur, r)| {
            Some(cur.as_str()) != except
                && (cur == &code
                    || (r.prev_code.as_deref() == Some(code.as_str())
                        && now < r.prev_until))
        })
    }

    pub fn remove_member(&mut self, code: &str, member_id: &str) -> bool {
        // 与归约层同口径 trim 后认人（kick/leave payload 的
        // memberId 带首尾空白时，视图已移出/拉黑，注册表
        // 原样存 " m1 " 会让被踢者仍在名单、黑名单查不到、
        // 落盘恢复时整条黑名单还被 is_valid_member_id 丢掉）
        let member_id = member_id.trim();
        if member_id.is_empty() {
            return false;
        }
        if let Some(r) = self.rooms.get_mut(code) {
            let before = r.members.len();
            r.members.retain(|m| m != member_id);
            // 移出名单同时撤销令牌：只删名单留哈希时，同 id
            // 重新加入会撞上旧哈希（明文早已丢弃）被判冒充、
            // 永久锁死；调用方再 clear_token 是幂等兜底。
            r.token_hashes.remove(member_id);
            return r.members.len() != before;
        }
        false
    }
    /// 退出墓碑命中判定：memberId 在墓碑且令牌口径对得上
    /// （存档哈希为空、或呈现哈希与存档相等、或没呈现
    /// 哈希的旧客户端按 id 命中）。呈现了不同哈希的是
    /// 换机/重装的新身份，不是 leave 前在途的那台机器，
    /// 不挡（手动 join 本来也只凭邀请码，墓碑防的是
    /// 自动补 join 复活，不是身份认证）。
    pub fn is_departed(
        &self,
        code: &str,
        member_id: &str,
        presented_hash: Option<&str>,
    ) -> bool {
        let member_id = member_id.trim();
        if member_id.is_empty() {
            return false;
        }
        let Some(room) = self.rooms.get(code) else { return false };
        if room.members.iter().any(|m| m == member_id) {
            return false;
        }
        room.departed.iter().any(|(id, hash)| {
            id == member_id
                && (hash.is_empty()
                    || match presented_hash.filter(|h| !h.is_empty()) {
                        Some(h) => constant_time_eq(hash.as_bytes(), h.as_bytes()),
                        None => true,
                    })
        })
    }
    /// 记退出墓碑（leave/kick 副作用）：先摘同 id 旧墓碑
    /// 再追加，上限 64 条防反复进出撑爆落盘（最旧先淘汰，
    /// 淘汰的只是防复活窗口过期，不影响名单/黑名单）。
    fn mark_departed(room: &mut TeamRoom, member_id: &str, token_hash: String) {
        room.departed.retain(|(id, _)| id != member_id);
        room.departed.push((member_id.to_string(), token_hash));
        if room.departed.len() > 64 {
            let excess = room.departed.len() - 64;
            room.departed.drain(..excess);
        }
    }
    /// 成员主动退出：移出名单、撤销令牌并记墓碑（令牌
    /// 哈希在撤销前取走，自动补 join 靠它认在途机器）。
    pub fn leave_member(&mut self, code: &str, member_id: &str) -> bool {
        let member_id = member_id.trim();
        if member_id.is_empty() {
            return false;
        }
        if let Some(r) = self.rooms.get_mut(code) {
            let hash = r.token_hashes.remove(member_id).unwrap_or_default();
            let before = r.members.len();
            r.members.retain(|m| m != member_id);
            Self::mark_departed(r, member_id, hash);
            return r.members.len() != before;
        }
        false
    }
    /// 清退出墓碑（用户手动 explicitJoin 成功重入时）。
    pub fn clear_departed(&mut self, code: &str, member_id: &str) -> bool {
        let member_id = member_id.trim();
        if let Some(r) = self.rooms.get_mut(code) {
            let before = r.departed.len();
            r.departed.retain(|(id, _)| id != member_id);
            return r.departed.len() != before;
        }
        false
    }
    pub fn is_banned(&self, code: &str, member_id: &str) -> bool {
        let member_id = member_id.trim();
        !member_id.is_empty()
            && self.rooms.get(code).map(|r| r.banned.iter().any(|m| m == member_id)).unwrap_or(false)
    }
    pub fn token_hash(&self, code: &str, member_id: &str) -> Option<String> {
        self.rooms.get(code).and_then(|r| r.token_hashes.get(member_id).cloned())
    }
    pub fn set_token_hash(&mut self, code: &str, member_id: &str, hash: String) {
        if let Some(r) = self.rooms.get_mut(code) {
            // 只给在册成员存非空哈希：给不在册 id 预置哈希
            // 时，该 id 日后加入会被旧哈希挡住（明文从未
            // 发出）永久锁死；空哈希同理（join 迁移只认
            // 无哈希，空串会被判令牌不对）。
            if hash.is_empty() || !r.members.iter().any(|m| m == member_id) {
                return;
            }
            r.token_hashes.insert(member_id.to_string(), hash);
        }
    }
    /// 远程成员鉴权：必须在名单内、未被踢、令牌哈希一致。
    /// 旧房间无哈希时返回 false，由 join 迁移发令牌后再验。
    pub fn authorize_member(&self, code: &str, member_id: &str, presented_hash: &str) -> bool {
        if presented_hash.is_empty() || self.is_banned(code, member_id) { return false; }
        if !self.is_member(code, member_id) {
            return false;
        }
        match self.token_hash(code, member_id) {
            Some(stored) => constant_time_eq(stored.as_bytes(), presented_hash.as_bytes()),
            None => false,
        }
    }
    /// 踢人：移出名单、撤销令牌并拉黑同 memberId，防自动重入。
    pub fn ban_member(&mut self, code: &str, member_id: &str) -> bool {
        let member_id = member_id.trim();
        if member_id.is_empty() {
            return false;
        }
        if let Some(r) = self.rooms.get_mut(code) {
            let before = r.members.len();
            r.members.retain(|m| m != member_id);
            let hash = r.token_hashes.remove(member_id).unwrap_or_default();
            if !r.banned.iter().any(|m| m == member_id) {
                r.banned.push(member_id.to_string());
            }
            // 同步记墓碑：unban 只摘黑名单，在途心跳的自动
            // 补 join 仍被墓碑挡住，必须手动 join 才重入
            Self::mark_departed(r, member_id, hash);
            return r.members.len() != before;
        }
        false
    }
    /// 解除移出（队长 unban）：只摘黑名单，不自动拉回
    /// 名单、不恢复旧令牌（kick 时已撤销）——对方凭邀请
    /// 码重新 join，自生成令牌哈希新签。回是否真的摘了。
    pub fn unban_member(&mut self, code: &str, member_id: &str) -> bool {
        let member_id = member_id.trim();
        if member_id.is_empty() {
            return false;
        }
        if let Some(r) = self.rooms.get_mut(code) {
            let before = r.banned.len();
            r.banned.retain(|m| m != member_id);
            return r.banned.len() != before;
        }
        false
    }
    /// 当前黑名单（pull 下发给队长界面做 unban 入口；
    /// 事件窗口裁剪后 kick 事件可能已不在日志里）。
    pub fn banned_members(&self, code: &str) -> Vec<String> {
        self.rooms.get(code).map(|r| r.banned.clone()).unwrap_or_default()
    }
    pub fn clear_token(&mut self, code: &str, member_id: &str) {
        if let Some(r) = self.rooms.get_mut(code) { r.token_hashes.remove(member_id.trim()); }
    }
    pub fn is_dissolved(&self, code: &str) -> bool {
        let Some(r) = self.rooms.get(code) else { return false };
        for ev in r.events.iter().rev() {
            if ev.member_id_json.as_deref() != Some("\"captain\"") { continue; }
            if ev.kind_json == "\"dissolve\"" { return true; }
            if ev.kind_json == "\"reopen\"" { return false; }
        }
        false
    }
    /// 借用遍历全部房间（persist 直拼序列化用：不克隆
    /// MB 级事件 payload，调用方持锁拼完字符串再落盘）。
    pub fn iter_rooms(&self) -> std::collections::btree_map::Iter<'_, String, TeamRoom> {
        self.rooms.iter()
    }

    /// 全部房间快照（队长重启持久化：调用方序列化落 kv）。
    pub fn snapshot(&self) -> Vec<(String, TeamRoom)> {
        self.rooms
            .iter()
            .map(|(code, room)| (code.clone(), room.clone()))
            .collect()
    }

    /// push 前房间快照（落盘失败回滚用，0.4.17）：克隆
    /// 整房（成员/令牌/黑名单/seq/事件），persist 失败时
    /// restore_room_checkpoint 原样放回，事件与 kick/leave/
    /// unban 副作用一起撤销，不留「内存已生效、重启消失」
    /// 的半截状态。房不存在回 None。
    pub fn room_checkpoint(&self, code: &str) -> Option<TeamRoom> {
        self.rooms.get(code).cloned()
    }

    /// 回滚到 push 前快照：prev 为 None 表示 push 前无此房
    /// （队长 leave 删房后回滚即把房放回，prev 有值；prev
    /// 无值时删掉期间出现的同码房）。不走 restore 清洗：
    /// 快照本就是注册表内的合法状态，原样恢复才等价。
    pub fn restore_room_checkpoint(&mut self, code: &str, prev: Option<TeamRoom>) {
        match prev {
            Some(room) => {
                self.rooms.insert(code.to_string(), room);
            }
            None => {
                self.rooms.remove(code);
            }
        }
    }

    /// 恢复一个持久化房间；同码已在内存时不覆盖（内存更新）。
    /// 回 true 表示真的恢复了。恢复时顺手剪掉已被新镜像取代
    /// 的旧快照事件（旧版落盘可能堆了多份 MB 级镜像）。
    pub fn restore(&mut self, code: String, mut room: TeamRoom) -> bool {
        if self.rooms.contains_key(&code) {
            return false;
        }
        // 持久化状态清洗（旧版落盘/损坏数据不能把房间带进
        // 锁死状态）：名单去重并剔除空 id、队长标识与已被
        // 踢者（占五排名额又进不来）；令牌哈希只保留在册
        // 成员的非空值（空/幽灵哈希会让该 id 加入即被判
        // 冒充、永久锁死）；事件按 seq 排序去重、seq 抬到
        // 不小于最大事件 seq（否则下条 push 撞已有 seq，
        // 归约按 seq 去重会吞事件）；事件流裁回窗口上限。
        let mut banned: Vec<String> = Vec::new();
        for id in room.banned.drain(..) {
            if is_valid_member_id(&id) && !banned.contains(&id) {
                banned.push(id);
            }
        }
        room.banned = banned;
        let mut members: Vec<String> = Vec::new();
        for id in room.members.drain(..) {
            if !is_valid_member_id(&id)
                || room.banned.contains(&id)
                || members.contains(&id)
            {
                continue;
            }
            members.push(id);
        }
        room.members = members;
        // 墓碑清洗：id 合法、不在名单/黑名单（在册者墓碑
        // 是脏数据，留着会在他下次 leave 前误挡补 join）、
        // 同 id 只留最后一条，上限同 mark_departed
        let mut departed: Vec<(String, String)> = Vec::new();
        for (id, hash) in room.departed.drain(..) {
            // 黑名单者的墓碑保留：unban 后自动补 join 仍挡
            if !is_valid_member_id(&id) || room.members.contains(&id) {
                continue;
            }
            departed.retain(|(x, _)| x != &id);
            departed.push((id, hash));
        }
        if departed.len() > 64 {
            let excess = departed.len() - 64;
            departed.drain(..excess);
        }
        room.departed = departed;
        room.token_hashes
            .retain(|id, hash| !hash.is_empty() && room.members.contains(id));
        // 改名别名清洗：别名须是规范形、不能等于本房现码、
        // 不能撞已在册房间的现码/别名（撞了 resolve 会串房，
        // 宁可丢别名让旧码失效）；prev_until 非正即无别名。
        room.prev_code = room
            .prev_code
            .as_deref()
            .and_then(normalize_room_code)
            .filter(|prev| {
                prev != &code
                    && room.prev_until > 0
                    && !self.rooms.iter().any(|(cur, r)| {
                        cur == prev || r.prev_code.as_deref() == Some(prev.as_str())
                    })
            });
        if room.prev_code.is_none() {
            room.prev_until = 0;
        }
        room.events.sort_by_key(|e| e.seq);
        room.events.dedup_by_key(|e| e.seq);
        if let Some(max_seq) = room.events.last().map(|e| e.seq) {
            room.seq = room.seq.max(max_seq);
        }
        prune_superseded_snapshots(&mut room.events);
        trim_events(&mut room.events);
        self.rooms.insert(code, room);
        true
    }

    /// 建房并生成不撞码的邀请码（种子由调用方以系统随机注入）。
    /// sidecar 撞码会复用旧房，这里换码新建——响应形态不变，
    /// 且不会把新队长塞进别人的旧房间。房间为空房（队长不在
    /// 成员表），与 sidecar 一致。
    fn empty_room(now: i64) -> TeamRoom {
        TeamRoom {
            created: now,
            members: Vec::new(),
            token_hashes: BTreeMap::new(),
            banned: Vec::new(),
            departed: Vec::new(),
            prev_code: None,
            prev_until: 0,
            seq: 0,
            events: Vec::new(),
        }
    }

    pub fn create(&mut self, seed: u64, now: i64) -> String {
        let mut rng = CodeRng::new(seed);
        loop {
            let code = rng.next_code();
            // 随机码也不撞未过期改名别名，防过渡成员串进新房
            if !self.is_code_taken(&code, now, None) {
                self.rooms.insert(code.clone(), Self::empty_room(now));
                return code;
            }
        }
    }

    /// 以队长自定义房间码建房：先规范化（非法回
    /// InvalidCode），已被现房/未过期别名占用回 CodeTaken；
    /// 成功回规范形码。占用判定与插入同在注册表内完成，
    /// 调用方持锁调用即无竞态。
    pub fn create_with_code(&mut self, desired: &str, now: i64) -> TeamResult<String> {
        let code = normalize_room_code(desired).ok_or(TeamError::InvalidCode)?;
        if self.is_code_taken(&code, now, None) {
            return Err(TeamError::CodeTaken);
        }
        self.rooms.insert(code.clone(), Self::empty_room(now));
        Ok(code)
    }

    /// 队长改房间码：`code` 可为现码或未过期旧别名（改名
    /// 响应丢失后带旧码重试仍找得到房），`new_code` 先
    /// 规范化。新码等于现码是幂等成功（不刷别名、不记
    /// 事件由调用方据返回值判断）；新码被别的房/别名占用
    /// 回 CodeTaken，现房不存在回 RoomNotFound。改名后旧
    /// 现码成为别名保留 [`ROOM_CODE_ALIAS_MS`]，成员/令牌/
    /// 事件/seq 原样随房迁移，只换注册表键。
    pub fn rename_room(
        &mut self,
        code: &str,
        new_code: &str,
        now: i64,
    ) -> TeamResult<String> {
        let new_code =
            normalize_room_code(new_code).ok_or(TeamError::InvalidCode)?;
        let current = self
            .resolve_code(code, now)
            .ok_or(TeamError::RoomNotFound)?;
        if new_code == current {
            return Ok(current);
        }
        if self.is_code_taken(&new_code, now, Some(&current)) {
            return Err(TeamError::CodeTaken);
        }
        let mut room = self.rooms.remove(&current).expect("resolved above");
        room.prev_code = Some(current);
        room.prev_until = now + ROOM_CODE_ALIAS_MS;
        self.rooms.insert(new_code.clone(), room);
        Ok(new_code)
    }

    /// 凭邀请码加入：房不存在返回 None（sidecar 404
    /// 「邀请码不对或队长未建房」）。member_id 原样入表
    /// （调用方已处理缺省生成），重复加入不重复入表；
    /// join 事件照记且不裁剪事件流（sidecar 口径）。
    pub fn join(&mut self, code: &str, member_id: &str, now: i64) -> Option<TeamJoinOutcome> {
        // 标识守卫在注册表层兜底（core 路由已 trim/生成/
        // 拒队长标识，这里防其它调用方直连）：空/带首尾
        // 空白的 id 进名单后与 push 的 memberId 对不上、
        // 鉴权永远失败还占名额；队长标识进名单会冒出第二
        // 个队长污染归约；超长/控制字符 id 撑爆落盘与键拼接
        // （is_valid_member_id 同口径）。
        if !is_valid_member_id(member_id) {
            return None;
        }
        if self.is_banned(code, member_id) { return None; }
        let room = self.rooms.get_mut(code)?;
        // 五排上限兜底（core 已先行给出满员提示）：新成员
        // 超过队长+4 拒绝，已在册重连不受影响。
        if !room.members.iter().any(|m| m == member_id)
            && room.members.len() >= MAX_TEAM_MEMBERS
        {
            return None;
        }
        // 重复 join（mirror 每次同步都会先 join）幂等：不重复
        // 入表、不再刷 join 事件、不抬 seq——否则事件流被 join
        // 灌满、真快照被裁剪掉，成员永远拉不到镜像。
        if room.members.iter().any(|m| m == member_id) {
            return Some(TeamJoinOutcome {
                members: room.members.clone(),
                seq: room.seq,
                reconnected: true,
            });
        }
        room.members.push(member_id.to_string());
        room.seq += 1;
        let seq = room.seq;
        room.events.push(TeamEvent {
            seq,
            dedup_key: None,
            kind_json: "\"join\"".to_string(),
            member_id_json: Some(json_string(member_id)),
            payload_json: None,
            at: now,
        });
        // join 本身不裁窗口（sidecar 口径），但结构事件剪枝
        // 要跑：join/leave 反复进出不剪会以结构事件身份把
        // task 挤出窗口（0.4.17，见 prune_superseded_snapshots）。
        prune_superseded_snapshots(&mut room.events);
        Some(TeamJoinOutcome {
            members: room.members.clone(),
            seq,
            reconnected: false,
        })
    }

    /// 成员消息回推：房不存在返回 None（sidecar 404「房间不存在」）。
    /// 不验成员、type/memberId/payload 原样记 JSON 文本；
    /// push 后事件流裁到最近 MAX_EVENTS 条。返回事件 seq。
    pub fn push(
        &mut self,
        code: &str,
        kind_json: String,
        member_id_json: Option<String>,
        payload_json: Option<String>,
        now: i64,
    ) -> Option<u64> {
        self.push_dedup(
            code,
            kind_json,
            member_id_json,
            payload_json,
            now,
            None,
            None,
        )
        .map(|(seq, _)| seq)
    }

    /// 带幂等键的 push：同键事件已在保留窗口内时直接回原 seq
    /// （deduped=true），不重复记事件。`window_ms` 给定时只在
    /// 窗口内去重（任务双击防重、过后同名任务可再发）；None
    /// 为窗口内永久去重（显式幂等键/相同快照重发）。
    pub fn push_dedup(
        &mut self,
        code: &str,
        kind_json: String,
        member_id_json: Option<String>,
        payload_json: Option<String>,
        now: i64,
        dedup_key: Option<String>,
        window_ms: Option<i64>,
    ) -> Option<(u64, bool)> {
        match self.push_dedup_limited(
            code,
            kind_json,
            member_id_json,
            payload_json,
            now,
            dedup_key,
            window_ms,
            None,
        ) {
            TeamPushResult::Pushed(seq, deduped) => Some((seq, deduped)),
            _ => None,
        }
    }

    /// 带远程限流的 push：`max_per_minute` 给定时按
    /// (房间, 成员, 类型) 滑动窗限速，超限回 RateLimited
    /// 不入列。去重命中不计入限流（网络重试不该被限流
    /// 挡住对账）。本地队长 push 传 None 不限（转让重放
    /// 本来就是突发批量）。成员机刷 chat/profile 灌爆
    /// 1000 条窗口时，结构事件另有 trim_events 保留兜底。
    #[allow(clippy::too_many_arguments)]
    pub fn push_dedup_limited(
        &mut self,
        code: &str,
        kind_json: String,
        member_id_json: Option<String>,
        payload_json: Option<String>,
        now: i64,
        dedup_key: Option<String>,
        window_ms: Option<i64>,
        max_per_minute: Option<usize>,
    ) -> TeamPushResult {
        // 空幂等键按无键处理：否则所有空键 push 互相去重、
        // 后到的聊天/任务被静默吞掉只回旧 seq。
        let dedup_key = dedup_key.filter(|k| !k.trim().is_empty());
        let Some(room) = self.rooms.get_mut(code) else {
            return TeamPushResult::NoRoom;
        };
        if let Some(key) = &dedup_key {
            if let Some(ev) = room.events.iter().rev().find(|e| {
                e.dedup_key.as_deref() == Some(key.as_str())
                    && window_ms.map_or(true, |w| now - e.at <= w)
            }) {
                // 快照去重失效：同内容快照在成员退出/重入后
                // 重发必须重新入列——leave 已把归约里的
                // member-snapshot 删掉，去重吞掉重发的话队长
                // 永远看不到他工作区（内容不变就永远不恢复）。
                // kick/dissolve/reopen 同理让旧快照失效。
                let snapshot_kind = kind_json == "\"snapshot\""
                    || kind_json == "\"member-snapshot\"";
                let stale = snapshot_kind
                    && room.events.iter().any(|e| {
                        e.seq > ev.seq
                            && (matches!(
                                e.kind_json.as_str(),
                                "\"kick\"" | "\"dissolve\"" | "\"reopen\""
                            ) || (matches!(
                                e.kind_json.as_str(),
                                "\"join\"" | "\"leave\""
                            ) && e.member_id_json == member_id_json))
                    });
                if !stale {
                    return TeamPushResult::Pushed(ev.seq, true);
                }
            }
        }
        if let Some(max) = max_per_minute {
            let key = format!(
                "{code}\0{}\0{kind_json}",
                member_id_json.as_deref().unwrap_or("")
            );
            // 键数封顶：伪造 memberId 刷键不能把限流表撑爆
            if self.push_times.len() > 512 {
                self.push_times.retain(|_, times| {
                    times.back().map(|t| now - t < 60_000).unwrap_or(false)
                });
            }
            let times = self.push_times.entry(key).or_default();
            while times
                .front()
                .map(|t| now - t >= 60_000)
                .unwrap_or(false)
            {
                times.pop_front();
            }
            if times.len() >= max {
                return TeamPushResult::RateLimited;
            }
            times.push_back(now);
        }
        let room = self.rooms.get_mut(code).expect("room checked above");
        room.seq += 1;
        let seq = room.seq;
        room.events.push(TeamEvent {
            seq,
            dedup_key,
            kind_json,
            member_id_json,
            payload_json,
            at: now,
        });
        // 新镜像取代同成员旧镜像：旧快照事件立刻剪掉。否则
        // 每次发布都往日志堆一份 MB 级快照，1000 条窗口被
        // 镜像占满后聊天/任务被裁剪丢失，每次 push 全量落盘
        // 也随镜像份数膨胀。剪枝留 seq 空洞无妨：归约按 seq
        // 排序、增量合并按 seq 去重都不要求连续。
        prune_superseded_snapshots(&mut room.events);
        trim_events(&mut room.events);
        TeamPushResult::Pushed(seq, false)
    }

    /// 拉取增量：房不存在返回 None（sidecar 404「房间不存在」）。
    /// `since` 按 JS `e.seq > since` 比较：NaN 时一件不回，
    /// 负数/小数原样生效。
    pub fn pull(&self, code: &str, since: f64) -> Option<TeamPullOutcome> {
        let room = self.rooms.get(code)?;
        let earliest = room.events.first().map(|e| e.seq);
        // 负 since 等价于从头拉（seq 从 1 起），事件完整
        // 时不能误报 truncated 触发无谓全量重同步。
        let floor = since.max(0.0);
        let truncated = since.is_finite()
            && (since > room.seq as f64
                || earliest.map_or(room.seq > 0 && floor < room.seq as f64, |first| {
                    floor + 1.0 < first as f64
                }));
        Some(TeamPullOutcome {
            seq: room.seq,
            members: room.members.clone(),
            events: room
                .events
                .iter()
                .filter(|e| (e.seq as f64) > since)
                .cloned()
                .collect(),
            truncated,
        })
    }
}

/// 常数时间字节比较（令牌哈希校验）：普通 == 首字节不同
/// 即返回，局域网内可按响应时延逐字节试探存储哈希前缀；
/// 长度不同也走完较长一遍，不泄露长度差的位置。
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let mut diff = (a.len() ^ b.len()) as u32;
    for i in 0..a.len().max(b.len()) {
        let x = a.get(i).copied().unwrap_or(0);
        let y = b.get(i).copied().unwrap_or(0);
        diff |= u32::from(x ^ y);
    }
    diff == 0
}

/// 剪掉已被取代的镜像/心跳/结构事件（0.4.17 结构洪泛
/// 防护，前端 mergeTeamEvents 同口径同数值）：
/// - `snapshot`/`member-snapshot`/`profile`/`ready` 每人最新
///   （原口径，见下解散冻结例外）；
/// - `join`/`leave` 每人只留最新 join、最新 leave 与
///   最早一条 join（leave 去重键不随重入被剪）：
///   反复进出刷结构事件挤 task。最早 join 保 isKnownMember
///   在其后认领/改派时序里认人，最新一条定最终在册/退出
///   与 departed 墓碑（最新是 leave 时墓碑在、profile 心跳
///   置零语义在；最新是 join 时已重入、旧墓碑本就被 join
///   清除）。解散期 leave 同样只认最新，与全量归约的最终
///   名单/墓碑一致；
/// - `announce` 只留队长最新一条（覆盖写），另保留解散前
///   最新一条（解散期 announce 被冻结忽略，只留全局最新
///   会把冻结公告换掉，同 profile 冻结口径）；非队长
///   announce 归约本就忽略，直接剪；
/// - `dissolve`/`reopen` 只留队长最新一对（各最新一条）：
///   最终解散态由两者相对序定，dissolve 清 ready/转让的
///   副作用由最新 dissolve 或其后 reopen 覆盖；非队长
///   dissolve/reopen 归约忽略，直接剪；
/// - `subtask` 每父任务 [`MAX_SUBTASKS_PER_PARENT`] 条、
///   每创建者 [`MAX_SUBTASKS_PER_MEMBER`] 条，只留最新。
/// 例外：解散前每人最新 profile 额外保留（解散期心跳只
/// 更新 at、昵称冻结在解散前那份，只留全局最新会把冻结
/// 昵称换成解散期改的名；前端 merge 同口径）。接管/改派
/// 前每人最新 profile 同样额外保留：归约同意门控按事件
/// 时点前的心跳判在线，只留全局最新时历史拒绝会因心跳
/// 被剪翻案（在线未同意的接管事后生效）。
fn prune_superseded_snapshots(events: &mut Vec<TeamEvent>) {
    let mut keep_before_dissolve: Vec<usize> = Vec::new();
    {
        // 只认最新 dissolve 前的冻结份：每轮 dissolve 都
        // 留一份时 announce+dissolve+reopen 循环照样洪泛
        let last_dissolve = events.iter().rposition(|ev| {
            ev.kind_json == "\"dissolve\""
                && ev.member_id_json.as_deref() == Some("\"captain\"")
        });
        if let Some(last_dissolve) = last_dissolve {
            let mut latest_profile: Vec<(Option<&str>, usize)> = Vec::new();
            let mut latest_announce: Option<usize> = None;
            for (i, ev) in events.iter().enumerate().take(last_dissolve) {
                match ev.kind_json.as_str() {
                    "\"profile\"" => {
                        let key = ev.member_id_json.as_deref();
                        if let Some(slot) =
                            latest_profile.iter_mut().find(|(k, _)| *k == key)
                        {
                            slot.1 = i;
                        } else {
                            latest_profile.push((key, i));
                        }
                    }
                    "\"announce\""
                        if ev.member_id_json.as_deref()
                            == Some("\"captain\"") =>
                    {
                        latest_announce = Some(i);
                    }
                    _ => {}
                }
            }
            for (_, idx) in &latest_profile {
                keep_before_dissolve.push(*idx);
            }
            if let Some(idx) = latest_announce {
                keep_before_dissolve.push(idx);
            }
        }
    }
    // 接管/改派前每人最新 profile（同意门控时序锚点，
    // 前端 merge keepBeforeTakeover 同口径）
    let mut keep_before_takeover: Vec<usize> = Vec::new();
    {
        let mut latest_profile: Vec<(Option<&str>, usize)> = Vec::new();
        for (i, ev) in events.iter().enumerate() {
            match ev.kind_json.as_str() {
                "\"profile\"" => {
                    let key = ev.member_id_json.as_deref();
                    if let Some(slot) =
                        latest_profile.iter_mut().find(|(k, _)| *k == key)
                    {
                        slot.1 = i;
                    } else {
                        latest_profile.push((key, i));
                    }
                }
                "\"takeover\"" | "\"reassign\""
                    if ev.member_id_json.as_deref()
                        == Some("\"captain\"") =>
                {
                    for (_, idx) in &latest_profile {
                        if !keep_before_takeover.contains(idx) {
                            keep_before_takeover.push(*idx);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    // 每人最早 join：认人时序锚点（见函数头）
    let mut first_join: Vec<usize> = Vec::new();
    {
        let mut seen_join: Vec<Option<&str>> = Vec::new();
        for (i, ev) in events.iter().enumerate() {
            if ev.kind_json == "\"join\""
                && !seen_join.contains(&ev.member_id_json.as_deref())
            {
                seen_join.push(ev.member_id_json.as_deref());
                first_join.push(i);
            }
        }
    }
    // 从新到旧扫：每种键首见即最新，保留；其余同键旧事件
    // 删除。非受剪事件全保留。
    let mut seen: Vec<(&str, Option<&str>)> = Vec::new();
    let mut skill_scope_seen: Vec<String> = Vec::new();
    let mut subtask_by_parent: Vec<(String, usize)> = Vec::new();
    let mut subtask_by_member: Vec<(Option<&str>, usize)> = Vec::new();
    let mut keep = vec![true; events.len()];
    for (i, ev) in events.iter().enumerate().rev() {
        let kind = ev.kind_json.as_str();
        let member = ev.member_id_json.as_deref();
        match kind {
            "\"snapshot\"" | "\"member-snapshot\"" | "\"profile\""
            | "\"ready\"" => {
                let key = (kind, member);
                if seen.contains(&key)
                    && !keep_before_dissolve.contains(&i)
                    && !keep_before_takeover.contains(&i)
                {
                    keep[i] = false;
                } else {
                    seen.push(key);
                }
            }
            "\"join\"" | "\"leave\"" => {
                // 最新 join 与最新 leave 分开留：只留合并最新
                // 时 leave 后重入会把 leave 事件剪掉，其
                // clientEventId 去重键随之消失，旧 leave
                // 网络重试被当新事件再踢人（dedup 副作用
                // 防护失效）。每人至多最早 join+最新 join+
                // 最新 leave，仍有界。
                let key = (kind, member);
                if seen.contains(&key) && !first_join.contains(&i) {
                    keep[i] = false;
                } else {
                    seen.push(key);
                }
            }
            "\"announce\"" => {
                if member != Some("\"captain\"") {
                    keep[i] = false;
                } else {
                    let key = (kind, member);
                    if seen.contains(&key)
                        && !keep_before_dissolve.contains(&i)
                    {
                        keep[i] = false;
                    } else {
                        seen.push(key);
                    }
                }
            }
            "\"dissolve\"" | "\"reopen\"" => {
                if member != Some("\"captain\"") {
                    keep[i] = false;
                } else {
                    let key = (kind, member);
                    if seen.contains(&key) {
                        keep[i] = false;
                    } else {
                        seen.push(key);
                    }
                }
            }
            "\"skill-scope\"" | "\"model-assign\"" => {
                // 队长给每名队员定的 Skill/MCP 作用域/指定
                // 模型：每
                // 目标成员只留最新一条（前端 merge 同口径），
                // 反复改作用域不灌窗口；非队长发的归约忽略，
                // 直接剪。目标取 payload.memberId（trim 口径
                // 同归约 pstr）。
                if member != Some("\"captain\"") {
                    keep[i] = false;
                } else {
                    let target = ev
                        .payload_json
                        .as_deref()
                        .and_then(|raw| {
                            serde_json::from_str::<serde_json::Value>(raw).ok()
                        })
                        .and_then(|v| {
                            v.get("memberId")
                                .and_then(|x| x.as_str())
                                .map(|x| x.trim().to_string())
                        })
                        .unwrap_or_default();
                    let seen_key = format!("{kind}:{target}");
                    if skill_scope_seen.contains(&seen_key) {
                        keep[i] = false;
                    } else {
                        skill_scope_seen.push(seen_key);
                    }
                }
            }
            "\"room-code\"" => {
                // 改名事件只留队长最新一条：成员增量拉到它即
                // 知当前码，旧改名事件留着只占窗口；非队长
                // room-code 是伪造（远程已被 CAPTAIN_KINDS
                // 拒、本地重放也只认队长），直接剪。
                if member != Some("\"captain\"") {
                    keep[i] = false;
                } else {
                    let key = (kind, member);
                    if seen.contains(&key) {
                        keep[i] = false;
                    } else {
                        seen.push(key);
                    }
                }
            }
            "\"super-request\"" | "\"super-response\""
            | "\"super-revoke\"" => {
                // 超级申请事件每申请每类只留最新（撤销按模型
                // 分开留），与前端 merge 同口径，防申请/回执
                // 灌窗口；落账去重在 sidecar
                let (request_id, model_slot) = ev
                    .payload_json
                    .as_deref()
                    .and_then(|raw| {
                        serde_json::from_str::<serde_json::Value>(raw).ok()
                    })
                    .map(|v| {
                        (
                            v.get("requestId")
                                .and_then(|x| x.as_str())
                                .map(|x| x.trim().to_string())
                                .unwrap_or_default(),
                            v.get("modelSlot")
                                .and_then(|x| x.as_str())
                                .map(|x| x.trim().to_string())
                                .unwrap_or_default(),
                        )
                    })
                    .unwrap_or_default();
                let seen_key = if kind == "\"super-revoke\"" {
                    format!("{kind}:{request_id}:{model_slot}")
                } else {
                    format!("{kind}:{request_id}")
                };
                if skill_scope_seen.contains(&seen_key) {
                    keep[i] = false;
                } else {
                    skill_scope_seen.push(seen_key);
                }
            }
            "\"subtask\"" => {
                let parent = ev
                    .payload_json
                    .as_deref()
                    .and_then(|raw| {
                        serde_json::from_str::<serde_json::Value>(raw).ok()
                    })
                    .and_then(|v| {
                        v.get("parentTaskId")
                            .and_then(|x| x.as_str())
                            .map(|x| x.trim().to_string())
                    })
                    .unwrap_or_default();
                let by_parent = subtask_by_parent
                    .iter()
                    .find(|(k, _)| *k == parent)
                    .map(|(_, n)| *n)
                    .unwrap_or(0);
                let by_member = subtask_by_member
                    .iter()
                    .find(|(k, _)| *k == member)
                    .map(|(_, n)| *n)
                    .unwrap_or(0);
                if by_parent >= MAX_SUBTASKS_PER_PARENT
                    || by_member >= MAX_SUBTASKS_PER_MEMBER
                {
                    keep[i] = false;
                } else {
                    match subtask_by_parent.iter_mut().find(|(k, _)| *k == parent)
                    {
                        Some(slot) => slot.1 += 1,
                        None => subtask_by_parent.push((parent, 1)),
                    }
                    match subtask_by_member.iter_mut().find(|(k, _)| *k == member)
                    {
                        Some(slot) => slot.1 += 1,
                        None => subtask_by_member.push((member, 1)),
                    }
                }
            }
            _ => {}
        }
    }
    let mut idx = 0;
    events.retain(|_| {
        let k = keep[idx];
        idx += 1;
        k
    });
}

/// 事件窗口裁剪：结构事件（任务/转让/踢人/解散等）优先
/// 保留，先淘汰最旧的聊天、再 ready、再镜像/心跳，最后
/// 才动结构事件。旧口径从最旧一刀切：成员刷 1000 条聊天
/// 就能把任务分派/转让指名挤出窗口，新加入/重连的成员
/// 拉到的是没有任务的房间。
fn trim_events(events: &mut Vec<TeamEvent>) {
    fn droppable_rank(kind: &str) -> u8 {
        match kind {
            "\"chat\"" | "\"message\"" => 0,
            "\"ready\"" => 1,
            "\"profile\"" | "\"snapshot\"" | "\"member-snapshot\"" => 2,
            _ => 3,
        }
    }
    while events.len() > MAX_EVENTS {
        let mut drop_at = 0usize;
        let mut best_rank = u8::MAX;
        for (i, ev) in events.iter().enumerate() {
            let rank = droppable_rank(&ev.kind_json);
            if rank < best_rank {
                best_rank = rank;
                drop_at = i;
                if rank == 0 {
                    break;
                }
            }
        }
        events.remove(drop_at);
    }
}

/// 最小 JSON 字符串编码（join 事件的 memberId 用；中文原样 UTF-8，
/// 与 core 响应编码口径一致）。
fn json_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::is_valid_code;

    #[test]
    fn create_empty_room_captain_not_member() {
        let mut rooms = TeamRooms::new();
        let code = rooms.create(42, 1_000);
        assert!(is_valid_code(&code));
        let out = rooms.pull(&code, 0.0).unwrap();
        assert_eq!(out.seq, 0);
        assert!(out.members.is_empty(), "队长不在成员表（sidecar 口径）");
        assert!(out.events.is_empty());
        // 同种子再建不撞码
        let code2 = rooms.create(42, 2_000);
        assert_ne!(code, code2);
        assert_eq!(rooms.room_count(), 2);
    }

    #[test]
    fn retain_room_evicts_old_rooms_only() {
        let mut rooms = TeamRooms::new();
        let old1 = rooms.create(41, 1_000);
        let old2 = rooms.create(42, 1_100);
        let cur = rooms.create(43, 1_200);
        rooms.join(&cur, "m1", 1_300).unwrap();
        // keep 不在册：不误删任何房间（转让迁移误传旧码兜底）
        assert_eq!(rooms.retain_room("000000"), 0);
        assert_eq!(rooms.room_count(), 3);
        assert_eq!(rooms.retain_room(&cur), 2);
        assert_eq!(rooms.room_count(), 1);
        assert!(rooms.pull(&old1, 0.0).is_none());
        assert!(rooms.pull(&old2, 0.0).is_none());
        assert_eq!(rooms.pull(&cur, 0.0).unwrap().members, vec!["m1".to_string()]);
        // 队长退出撤销当前房
        assert!(rooms.remove_room(&cur));
        assert!(!rooms.remove_room(&cur));
        assert_eq!(rooms.room_count(), 0);
    }

    #[test]
    fn join_dedup_members_and_event_shape() {
        let mut rooms = TeamRooms::new();
        let code = rooms.create(7, 1_000);
        let out = rooms.join(&code, "m1", 1_100).unwrap();
        assert_eq!(out.members, vec!["m1".to_string()]);
        assert_eq!(out.seq, 1);
        let out = rooms.join(&code, "m2", 1_200).unwrap();
        assert_eq!(out.members, vec!["m1".to_string(), "m2".to_string()]);
        // 重复 join 幂等：成员不重复、不刷事件、seq 不抬
        let out = rooms.join(&code, "m1", 1_300).unwrap();
        assert_eq!(out.members.len(), 2);
        assert_eq!(out.seq, 2);
        assert!(out.reconnected);
        let pulled = rooms.pull(&code, 0.0).unwrap();
        assert_eq!(pulled.events.len(), 2);
        let ev = &pulled.events[0];
        assert_eq!(ev.kind_json, "\"join\"");
        assert_eq!(ev.member_id_json.as_deref(), Some("\"m1\""));
        assert_eq!(ev.payload_json, None, "join 事件无 payload 键");
        assert_eq!(ev.at, 1_100);
        // 房不存在
        assert!(rooms.join("000000", "m1", 0).is_none());
    }

    #[test]
    fn push_pull_since_and_trim() {
        let mut rooms = TeamRooms::new();
        let code = rooms.create(9, 1_000);
        rooms.join(&code, "m1", 1_000).unwrap();
        let seq = rooms
            .push(
                &code,
                "\"message\"".into(),
                Some("\"m1\"".into()),
                Some("{\"text\":\"你好\"}".into()),
                1_100,
            )
            .unwrap();
        assert_eq!(seq, 2);
        // 未带 memberId/payload 与显式 null 可区分
        rooms
            .push(&code, "\"ping\"".into(), None, Some("null".into()), 1_200)
            .unwrap();
        let out = rooms.pull(&code, 1.0).unwrap();
        assert_eq!(out.seq, 3);
        assert_eq!(out.events.len(), 2);
        assert_eq!(out.events[1].member_id_json, None);
        assert_eq!(out.events[1].payload_json.as_deref(), Some("null"));
        // since NaN 一件不回（JS e.seq > NaN 恒 false），seq/members 照回
        let out = rooms.pull(&code, f64::NAN).unwrap();
        assert!(out.events.is_empty());
        assert_eq!(out.seq, 3);
        assert_eq!(out.members, vec!["m1".to_string()]);
        // since 小数/负数原样比较
        assert_eq!(rooms.pull(&code, 2.5).unwrap().events.len(), 1);
        assert_eq!(rooms.pull(&code, -1.0).unwrap().events.len(), 3);
        // 房不存在
        assert!(rooms
            .push("000000", "\"x\"".into(), None, None, 0)
            .is_none());
        assert!(rooms.pull("000000", 0.0).is_none());

        // push 裁剪到 MAX_EVENTS；join 不裁剪（sidecar 口径）
        for i in 0..MAX_EVENTS {
            rooms
                .push(&code, "\"m\"".into(), None, None, 2_000 + i as i64)
                .unwrap();
        }
        let out = rooms.pull(&code, 0.0).unwrap();
        assert_eq!(out.events.len(), MAX_EVENTS);
        rooms.join(&code, "m2", 9_999).unwrap();
        let out = rooms.pull(&code, 0.0).unwrap();
        assert_eq!(out.events.len(), MAX_EVENTS + 1, "join 后不裁剪");
        // since 早于保留窗口 / 超过房间 seq（重置）都标 truncated
        assert!(rooms.pull(&code, 0.0).unwrap().truncated);
        assert!(rooms.pull(&code, 999_999.0).unwrap().truncated);
        // push 幂等键：同键回原 seq 不重复记；窗口外同键可再发
        let (seq1, dup1) = rooms
            .push_dedup(
                &code,
                "\"task\"".into(),
                None,
                None,
                20_000,
                Some("task:captain:整理".into()),
                Some(10_000),
            )
            .unwrap();
        let (seq2, dup2) = rooms
            .push_dedup(
                &code,
                "\"task\"".into(),
                None,
                None,
                25_000,
                Some("task:captain:整理".into()),
                Some(10_000),
            )
            .unwrap();
        assert!(!dup1 && dup2 && seq1 == seq2);
        let (seq3, dup3) = rooms
            .push_dedup(
                &code,
                "\"task\"".into(),
                None,
                None,
                40_000,
                Some("task:captain:整理".into()),
                Some(10_000),
            )
            .unwrap();
        assert!(!dup3 && seq3 > seq1);
    }

    #[test]
    fn member_token_and_kick_blacklist() {
        let mut rooms = TeamRooms::new();
        let code = rooms.create(21, 1_000);
        rooms.join(&code, "m1", 1_100).unwrap();
        rooms.set_token_hash(&code, "m1", "hash-a".into());
        assert!(rooms.authorize_member(&code, "m1", "hash-a"));
        assert!(!rooms.authorize_member(&code, "m1", "hash-b"), "冒充令牌拒");
        assert!(!rooms.authorize_member(&code, "m2", "hash-a"), "借令牌冒名拒");
        assert!(rooms.ban_member(&code, "m1"));
        assert!(!rooms.is_member(&code, "m1"));
        assert!(rooms.is_banned(&code, "m1"));
        assert!(rooms.join(&code, "m1", 1_200).is_none(), "被踢不得自动重入");
        assert!(!rooms.authorize_member(&code, "m1", "hash-a"), "踢后令牌失效");
        assert_eq!(rooms.banned_members(&code), vec!["m1".to_string()]);
        // 队长 unban 后可凭邀请码重入，旧令牌不恢复
        assert!(rooms.unban_member(&code, "m1"));
        assert!(!rooms.unban_member(&code, "m1"), "重复 unban 无操作");
        assert!(!rooms.is_banned(&code, "m1"));
        assert!(rooms.banned_members(&code).is_empty());
        assert!(rooms.join(&code, "m1", 1_300).is_some(), "unban 后可重入");
        assert!(rooms.token_hash(&code, "m1").is_none(), "旧令牌不恢复");
        assert!(!rooms.unban_member("000000", "m1"), "房不存在 unban 无操作");
    }

    #[test]
    fn join_guards_cap_and_token_lockout() {
        let mut rooms = TeamRooms::new();
        let code = rooms.create(31, 1_000);
        // 空/带空白/队长标识/控制字符不进名单
        for bad in ["", " ", " m1", "m1 ", "captain", "m1\u{0}", "m1\n", "m1\u{7f}"] {
            assert!(rooms.join(&code, bad, 1_100).is_none(), "{bad:?}");
        }
        // 超长 memberId 拒（MB 级 id 撑爆名单与全量落盘）
        let long_id = "m".repeat(crate::collab::MAX_MEMBER_ID_CHARS + 1);
        assert!(rooms.join(&code, &long_id, 1_100).is_none());
        assert_eq!(rooms.member_count(&code), 0);
        // 五排上限：4 名队员满员后新人拒、已在册重连放行
        for i in 1..=MAX_TEAM_MEMBERS {
            assert!(rooms.join(&code, &format!("m{i}"), 1_100).is_some());
        }
        assert!(rooms.join(&code, "m5", 1_200).is_none(), "满员拒新人");
        assert!(rooms.join(&code, "m1", 1_200).unwrap().reconnected);
        // 给不在册 id 预置哈希/空哈希不落存，防加入即锁死
        rooms.set_token_hash(&code, "ghost", "hash-x".into());
        assert!(rooms.token_hash(&code, "ghost").is_none());
        rooms.set_token_hash(&code, "m1", String::new());
        assert!(rooms.token_hash(&code, "m1").is_none());
        // 移出名单同时撤销令牌，同 id 可重新加入发新令牌
        rooms.set_token_hash(&code, "m1", "hash-a".into());
        assert!(rooms.authorize_member(&code, "m1", "hash-a"));
        assert!(rooms.remove_member(&code, "m1"));
        assert!(rooms.token_hash(&code, "m1").is_none());
        assert!(rooms.join(&code, "m1", 1_300).is_some());
        // 空幂等键不互相吞事件；负 since 不误报 truncated
        let (s1, d1) = rooms
            .push_dedup(&code, "\"chat\"".into(), None, None, 2_000, Some(String::new()), None)
            .unwrap();
        let (s2, d2) = rooms
            .push_dedup(&code, "\"chat\"".into(), None, None, 2_100, Some("  ".into()), None)
            .unwrap();
        assert!(!d1 && !d2 && s2 > s1);
        assert!(!rooms.pull(&code, -1.0).unwrap().truncated);
    }

    #[test]
    fn restore_sanitizes_persisted_room() {
        let mut rooms = TeamRooms::new();
        let ev = |seq: u64, kind: &str| TeamEvent {
            seq,
            dedup_key: None,
            kind_json: format!("\"{kind}\""),
            member_id_json: Some("\"m1\"".into()),
            payload_json: None,
            at: seq as i64,
        };
        let mut token_hashes = BTreeMap::new();
        token_hashes.insert("m1".to_string(), "hash-a".to_string());
        token_hashes.insert("m2".to_string(), String::new()); // 空哈希锁死源
        token_hashes.insert("ghost".to_string(), "hash-g".to_string());
        token_hashes.insert("bad".to_string(), "hash-b".to_string());
        let room = TeamRoom {
            created: 0,
            // 重复/队长/被踢/空 id 混在名单里
            members: vec![
                "m1".into(), "m1".into(), "captain".into(), "bad".into(), "".into(), "m2".into(),
            ],
            token_hashes,
            banned: vec!["bad".into(), "bad".into()],
            departed: vec![("m1".into(), "hash-a".into()), ("gone".into(), "hash-g".into())],
            prev_code: None,
            prev_until: 0,
            seq: 2, // 小于最大事件 seq（落盘截断）
            events: vec![ev(5, "chat"), ev(3, "join"), ev(5, "chat")],
        };
        assert!(rooms.restore("123456".into(), room));
        let out = rooms.pull("123456", 0.0).unwrap();
        assert_eq!(out.members, vec!["m1".to_string(), "m2".to_string()]);
        assert_eq!(out.seq, 5, "seq 抬到最大事件 seq 防撞号");
        assert_eq!(
            out.events.iter().map(|e| e.seq).collect::<Vec<_>>(),
            vec![3, 5],
            "事件排序去重"
        );
        assert!(rooms.authorize_member("123456", "m1", "hash-a"));
        assert!(rooms.token_hash("123456", "m2").is_none(), "空哈希剔除可迁移发令牌");
        assert!(rooms.token_hash("123456", "ghost").is_none());
        assert!(rooms.is_banned("123456", "bad"));
        assert!(!rooms.is_member("123456", "bad"), "被踢者不占名额");
        // 下条 push seq 不撞已有事件
        let seq = rooms.push("123456", "\"chat\"".into(), None, None, 9).unwrap();
        assert_eq!(seq, 6);
    }

    #[test]
    fn profile_heartbeats_pruned_task_chat_kept() {
        let mut rooms = TeamRooms::new();
        let code = rooms.create(12, 1_000);
        rooms.join(&code, "m1", 1_000).unwrap();
        for i in 0..50 {
            rooms.push(&code, "\"profile\"".into(), Some("\"m1\"".into()),
                Some(format!("{{\"at\":{i}}}")), 1_000 + i).unwrap();
        }
        rooms.push(&code, "\"task\"".into(), Some("\"captain\"".into()),
            Some("{\"title\":\"活\" }".into()), 2_000).unwrap();
        let out = rooms.pull(&code, 0.0).unwrap();
        assert_eq!(out.events.iter().filter(|e| e.kind_json == "\"profile\"").count(), 1,
            "心跳每人只留最新，不灌满窗口挤掉任务");
        assert!(out.events.iter().any(|e| e.kind_json == "\"task\""));
    }

    #[test]
    fn superseded_snapshots_pruned_chat_kept() {
        let mut rooms = TeamRooms::new();
        let code = rooms.create(11, 1_000);
        rooms.join(&code, "m1", 1_000).unwrap();
        let push = |rooms: &mut TeamRooms, kind: &str, member: &str, payload: &str, at: i64| {
            rooms
                .push(
                    &code,
                    format!("\"{kind}\""),
                    Some(format!("\"{member}\"")),
                    Some(payload.to_string()),
                    at,
                )
                .unwrap()
        };
        push(&mut rooms, "snapshot", "captain", "{\"v\":1}", 1_100);
        push(&mut rooms, "chat", "m1", "{\"text\":\"hi\"}", 1_200);
        push(&mut rooms, "member-snapshot", "m1", "{\"v\":1}", 1_300);
        // 新镜像取代旧镜像：旧份剪掉，聊天与 seq 不受影响
        let seq = push(&mut rooms, "snapshot", "captain", "{\"v\":2}", 1_400);
        push(&mut rooms, "member-snapshot", "m1", "{\"v\":2}", 1_500);
        // 另一名队员的镜像互不取代
        rooms.join(&code, "m2", 1_600).unwrap();
        push(&mut rooms, "member-snapshot", "m2", "{\"v\":1}", 1_700);
        let out = rooms.pull(&code, 0.0).unwrap();
        let kinds: Vec<&str> = out.events.iter().map(|e| e.kind_json.as_str()).collect();
        assert_eq!(
            kinds,
            [
                "\"join\"",
                "\"chat\"",
                "\"snapshot\"",
                "\"member-snapshot\"",
                "\"join\"",
                "\"member-snapshot\""
            ],
            "每人只留最新镜像，聊天保留"
        );
        assert_eq!(
            out.events[2].payload_json.as_deref(),
            Some("{\"v\":2}"),
            "保留的是新镜像"
        );
        assert_eq!(out.seq, seq + 3, "seq 单调不因剪枝回退");
        // 增量拉取跨 seq 空洞仍完整（since 在被剪事件之前）
        let inc = rooms.pull(&code, 2.0).unwrap();
        assert!(inc.events.iter().any(|e| e.kind_json == "\"chat\""));
        assert!(!inc.truncated);
        // 恢复旧落盘（多份镜像）同样剪枝
        let mut restored = TeamRooms::new();
        let room = TeamRoom {
            created: 0,
            members: vec!["m1".into()],
            token_hashes: BTreeMap::new(),
            banned: Vec::new(),
            departed: Vec::new(),
            prev_code: None,
            prev_until: 0,
            seq: 3,
            events: vec![
                TeamEvent {
                    seq: 1,
                    dedup_key: None,
                    kind_json: "\"snapshot\"".into(),
                    member_id_json: Some("\"captain\"".into()),
                    payload_json: Some("{\"v\":1}".into()),
                    at: 1,
                },
                TeamEvent {
                    seq: 2,
                    dedup_key: None,
                    kind_json: "\"snapshot\"".into(),
                    member_id_json: Some("\"captain\"".into()),
                    payload_json: Some("{\"v\":2}".into()),
                    at: 2,
                },
            ],
        };
        assert!(restored.restore(code.clone(), room));
        assert_eq!(restored.pull(&code, 0.0).unwrap().events.len(), 1);
    }

    #[test]
    fn structural_events_survive_chat_flood_and_rate_limit() {
        let mut rooms = TeamRooms::new();
        let code = rooms.create(77, 1_000);
        rooms.join(&code, "m1", 1_000).unwrap();
        rooms.push(&code, "\"task\"".into(), Some("\"captain\"".into()),
            Some("{\"taskId\":\"t1\"}".into()), 1_100).unwrap();
        rooms.push(&code, "\"transfer\"".into(), Some("\"captain\"".into()),
            Some("{\"toMemberId\":\"m1\"}".into()), 1_200).unwrap();
        for i in 0..(MAX_EVENTS + 50) {
            rooms.push(&code, "\"chat\"".into(), Some("\"m1\"".into()),
                Some(format!("{{\"text\":\"{i}\"}}")), 2_000 + i as i64).unwrap();
        }
        let out = rooms.pull(&code, 0.0).unwrap();
        assert_eq!(out.events.len(), MAX_EVENTS);
        assert!(out.events.iter().any(|e| e.kind_json == "\"task\""),
            "聊天刷爆不挤掉任务");
        assert!(out.events.iter().any(|e| e.kind_json == "\"transfer\""),
            "聊天刷爆不挤掉转让指名");
        // 限流：同成员同类型超每分钟上限回 RateLimited，
        // 去重命中不计入、窗口过后恢复
        let mut rooms2 = TeamRooms::new();
        let code2 = rooms2.create(78, 1_000);
        rooms2.join(&code2, "m1", 1_000).unwrap();
        for i in 0..3 {
            let r = rooms2.push_dedup_limited(&code2, "\"chat\"".into(),
                Some("\"m1\"".into()), Some("{}".into()), 2_000 + i,
                Some(format!("c{i}")), None, Some(3));
            assert!(matches!(r, TeamPushResult::Pushed(_, false)));
        }
        let r = rooms2.push_dedup_limited(&code2, "\"chat\"".into(),
            Some("\"m1\"".into()), Some("{}".into()), 2_100,
            Some("c0".into()), None, Some(3));
        assert!(matches!(r, TeamPushResult::Pushed(_, true)), "去重命中不限流");
        let r = rooms2.push_dedup_limited(&code2, "\"chat\"".into(),
            Some("\"m1\"".into()), Some("{}".into()), 2_200,
            Some("c9".into()), None, Some(3));
        assert_eq!(r, TeamPushResult::RateLimited);
        let r = rooms2.push_dedup_limited(&code2, "\"chat\"".into(),
            Some("\"m1\"".into()), Some("{}".into()), 2_200 + 60_000,
            Some("c9".into()), None, Some(3));
        assert!(matches!(r, TeamPushResult::Pushed(_, false)), "窗口过后恢复");
    }

    #[test]
    fn snapshot_dedup_expires_after_leave_rejoin() {
        let mut rooms = TeamRooms::new();
        let code = rooms.create(79, 1_000);
        rooms.join(&code, "m1", 1_000).unwrap();
        let snap = "{\"snapshot\":{\"kind\":\"snapshot\",\"sessions\":[]}}";
        let (seq1, dup1) = rooms.push_dedup(&code,
            "\"member-snapshot\"".into(), Some("\"m1\"".into()),
            Some(snap.into()), 1_100, Some("snapshot:m1:abc".into()), None).unwrap();
        assert!(!dup1);
        // 同内容重发去重
        let (seq2, dup2) = rooms.push_dedup(&code,
            "\"member-snapshot\"".into(), Some("\"m1\"".into()),
            Some(snap.into()), 1_200, Some("snapshot:m1:abc".into()), None).unwrap();
        assert!(dup2 && seq2 == seq1);
        // 退出重入后同内容必须重新入列（leave 已删归约镜像）
        rooms.push(&code, "\"leave\"".into(), Some("\"m1\"".into()),
            Some("{}".into()), 1_300).unwrap();
        rooms.remove_member(&code, "m1");
        rooms.join(&code, "m1", 1_400).unwrap();
        let (seq3, dup3) = rooms.push_dedup(&code,
            "\"member-snapshot\"".into(), Some("\"m1\"".into()),
            Some(snap.into()), 1_500, Some("snapshot:m1:abc".into()), None).unwrap();
        assert!(!dup3 && seq3 > seq1, "重入后同内容快照不被去重吞");
    }

    #[test]
    fn ban_unban_remove_trim_member_id_like_reducer() {
        // kick payload memberId 带首尾空白时归约层按 trim
        // 认人（视图 banned=[m1]），注册表若原样存 " m1 "：
        // 名单没移出、is_banned(m1)=false 被踢者照常在房/
        // 重入，落盘恢复时 is_valid_member_id 还会把这条
        // 黑名单整条丢掉。注册表须同口径 trim。
        let mut rooms = TeamRooms::new();
        let code = rooms.create(81, 1_000);
        rooms.join(&code, "m1", 1_100).unwrap();
        rooms.set_token_hash(&code, "m1", "hash-a".into());
        assert!(rooms.ban_member(&code, " m1 "));
        assert!(!rooms.is_member(&code, "m1"), "带空白 kick 也要移出名单");
        assert!(rooms.is_banned(&code, "m1"));
        assert_eq!(rooms.banned_members(&code), vec!["m1".to_string()]);
        assert!(rooms.join(&code, "m1", 1_200).is_none(), "被踢不得重入");
        assert!(rooms.unban_member(&code, " m1 "), "带空白 unban 同口径");
        assert!(!rooms.is_banned(&code, "m1"));
        // leave 副作用 remove_member 同理
        rooms.join(&code, "m1", 1_300).unwrap();
        assert!(rooms.remove_member(&code, " m1 "));
        assert!(!rooms.is_member(&code, "m1"));
    }

    #[test]
    fn ready_events_pruned_to_latest_per_member() {
        // ready 只认每人最新（归约覆盖写、dissolve 清空）：
        // 不剪时成员刷 ready（远程限流 30/分）把 1000 条
        // 窗口灌满、客户端 merge 侧更无限堆积每轮全量归约。
        let mut rooms = TeamRooms::new();
        let code = rooms.create(82, 1_000);
        rooms.join(&code, "m1", 1_000).unwrap();
        for i in 0..50 {
            rooms.push(&code, "\"ready\"".into(), Some("\"m1\"".into()),
                Some(format!("{{\"ready\":{}}}", i % 2 == 0)), 1_000 + i).unwrap();
        }
        rooms.push(&code, "\"chat\"".into(), Some("\"m1\"".into()),
            Some("{\"text\":\"hi\"}".into()), 2_000).unwrap();
        let out = rooms.pull(&code, 0.0).unwrap();
        assert_eq!(
            out.events.iter().filter(|e| e.kind_json == "\"ready\"").count(), 1,
            "ready 每人只留最新"
        );
        assert!(out.events.iter().any(|e| e.kind_json == "\"chat\""));
    }

    #[test]
    fn profile_before_dissolve_kept_by_prune() {
        let mut rooms = TeamRooms::new();
        let code = rooms.create(80, 1_000);
        rooms.join(&code, "m1", 1_000).unwrap();
        rooms.push(&code, "\"profile\"".into(), Some("\"m1\"".into()),
            Some("{\"name\":\"原名\"}".into()), 1_100).unwrap();
        rooms.push(&code, "\"dissolve\"".into(), Some("\"captain\"".into()),
            None, 1_200).unwrap();
        rooms.push(&code, "\"profile\"".into(), Some("\"m1\"".into()),
            Some("{\"name\":\"改名\"}".into()), 1_300).unwrap();
        let out = rooms.pull(&code, 0.0).unwrap();
        let profiles: Vec<_> = out.events.iter()
            .filter(|e| e.kind_json == "\"profile\"").collect();
        assert_eq!(profiles.len(), 2, "解散前 profile 与最新心跳都保留");
    }

    #[test]
    fn structural_flood_pruned_task_survives() {
        // join/leave/announce/dissolve/reopen/subtask 洪泛
        // 不挤 task（0.4.17）：每人 join/leave 只留最新+
        // 最早 join、announce 最新、dissolve/reopen 最新对、
        // subtask 每父/每人上限
        let mut rooms = TeamRooms::new();
        let code = rooms.create(91, 1_000);
        rooms.join(&code, "m1", 1_000).unwrap();
        rooms.push(&code, "\"task\"".into(), Some("\"captain\"".into()),
            Some("{\"taskId\":\"t1\",\"title\":\"活\",\"assignee\":\"m1\"}".into()), 1_100).unwrap();
        for i in 0..300 {
            rooms.push(&code, "\"leave\"".into(), Some("\"m1\"".into()),
                Some("{}".into()), 2_000 + i).unwrap();
            rooms.remove_member(&code, "m1");
            rooms.join(&code, "m1", 3_000 + i).unwrap();
        }
        for i in 0..100 {
            rooms.push(&code, "\"announce\"".into(), Some("\"captain\"".into()),
                Some(format!("{{\"text\":\"公告{i}\"}}")), 4_000 + i).unwrap();
            rooms.push(&code, "\"dissolve\"".into(), Some("\"captain\"".into()),
                None, 5_000 + i).unwrap();
            rooms.push(&code, "\"reopen\"".into(), Some("\"captain\"".into()),
                None, 6_000 + i).unwrap();
        }
        for i in 0..200 {
            rooms.push(&code, "\"subtask\"".into(), Some("\"m1\"".into()),
                Some(format!(
                    "{{\"subId\":\"s{i}\",\"parentTaskId\":\"t1\",\"title\":\"子{i}\"}}")),
                7_000 + i).unwrap();
        }
        let out = rooms.pull(&code, 0.0).unwrap();
        let count = |kind: &str| out.events.iter()
            .filter(|e| e.kind_json == format!("\"{kind}\"")).count();
        assert!(out.events.iter().any(|e| e.kind_json == "\"task\""),
            "结构洪泛不挤任务");
        assert_eq!(count("join"), 2, "最早 join + 最新 join");
        assert_eq!(count("leave"), 1, "最新 leave 保留去重键");
        assert_eq!(count("announce"), 1, "公告只留最新");
        assert_eq!(count("dissolve"), 1);
        assert_eq!(count("reopen"), 1);
        assert_eq!(count("subtask"), MAX_SUBTASKS_PER_PARENT,
            "subtask 每父上限");
        assert!(out.events.len() < 60, "事件窗不被结构洪泛占满: {}", out.events.len());
        // 最终 leave 保留墓碑：退出后最新 join/leave 是 leave
        rooms.push(&code, "\"leave\"".into(), Some("\"m1\"".into()),
            Some("{}".into()), 9_000).unwrap();
        rooms.remove_member(&code, "m1");
        let out = rooms.pull(&code, 0.0).unwrap();
        let kinds: Vec<&str> = out.events.iter()
            .filter(|e| matches!(e.kind_json.as_str(), "\"join\"" | "\"leave\""))
            .map(|e| e.kind_json.as_str()).collect();
        assert_eq!(kinds, ["\"join\"", "\"join\"", "\"leave\""],
            "最早/最新 join + 最新 leave 墓碑");
        assert!(out.members.is_empty());
    }

    #[test]
    fn room_checkpoint_rollback_restores_side_effects() {
        // push 落盘失败回滚口径：事件+kick/leave 副作用
        // 一起撤销（0.4.17）
        let mut rooms = TeamRooms::new();
        let code = rooms.create(92, 1_000);
        rooms.join(&code, "m1", 1_100).unwrap();
        rooms.set_token_hash(&code, "m1", "hash-a".into());
        let prev = rooms.room_checkpoint(&code);
        rooms.push(&code, "\"kick\"".into(), Some("\"captain\"".into()),
            Some("{\"memberId\":\"m1\"}".into()), 1_200).unwrap();
        rooms.ban_member(&code, "m1");
        assert!(rooms.is_banned(&code, "m1"));
        rooms.restore_room_checkpoint(&code, prev);
        assert!(rooms.is_member(&code, "m1"), "回滚恢复成员");
        assert!(!rooms.is_banned(&code, "m1"), "回滚撤销黑名单");
        assert!(rooms.authorize_member(&code, "m1", "hash-a"),
            "回滚恢复令牌哈希");
        let out = rooms.pull(&code, 0.0).unwrap();
        assert_eq!(out.seq, 1, "回滚 seq 与事件");
        assert_eq!(out.events.len(), 1);
        // 队长 leave 删房后回滚把房放回
        let prev = rooms.room_checkpoint(&code);
        rooms.remove_room(&code);
        assert!(!rooms.contains(&code));
        rooms.restore_room_checkpoint(&code, prev);
        assert!(rooms.contains(&code));
        assert!(rooms.room_checkpoint("000000").is_none());
    }

    #[test]
    fn leave_tombstone_blocks_auto_rejoin_until_explicit() {
        // 队员 leave 后在途长轮询/心跳自动补 join 命中
        // 墓碑（同令牌哈希）被挡；换哈希的新身份不挡；
        // 手动 explicitJoin 清墓碑后可重入（0.4.19）
        let mut rooms = TeamRooms::new();
        let code = rooms.create(93, 1_000);
        rooms.join(&code, "m1", 1_100).unwrap();
        rooms.set_token_hash(&code, "m1", "hash-a".into());
        assert!(rooms.leave_member(&code, "m1"));
        assert!(!rooms.is_member(&code, "m1"));
        assert!(rooms.token_hash(&code, "m1").is_none(), "令牌撤销");
        assert!(rooms.is_departed(&code, "m1", Some("hash-a")),
            "同哈希自动补 join 命中墓碑");
        assert!(rooms.is_departed(&code, "m1", None),
            "旧客户端无哈希按 id 命中");
        assert!(!rooms.is_departed(&code, "m1", Some("hash-new")),
            "换机新哈希不挡");
        assert!(!rooms.is_departed(&code, "m2", Some("hash-a")));
        assert!(rooms.clear_departed(&code, "m1"), "手动 join 清墓碑");
        assert!(!rooms.is_departed(&code, "m1", Some("hash-a")));
        rooms.join(&code, "m1", 1_200).unwrap();
        assert!(rooms.is_member(&code, "m1"));
        // kick 同步记墓碑：unban 后自动补 join 仍挡
        rooms.set_token_hash(&code, "m1", "hash-b".into());
        assert!(rooms.ban_member(&code, "m1"));
        assert!(rooms.unban_member(&code, "m1"));
        assert!(rooms.is_departed(&code, "m1", Some("hash-b")),
            "unban 不清墓碑，须手动重入");
    }

    #[test]
    fn custom_code_create_and_rename_alias() {
        let mut rooms = TeamRooms::new();
        // 自定义码建房：规范化大写；非法/占用明确区分
        let code = rooms.create_with_code(" team-2026 ", 1_000).unwrap();
        assert_eq!(code, "TEAM-2026");
        assert_eq!(
            rooms.create_with_code("TEAM-2026", 1_100),
            Err(crate::TeamError::CodeTaken)
        );
        assert_eq!(
            rooms.create_with_code("-bad", 1_100),
            Err(crate::TeamError::InvalidCode)
        );
        assert_eq!(
            rooms.create_with_code("abc", 1_100),
            Err(crate::TeamError::InvalidCode)
        );
        rooms.join(&code, "m1", 1_200).unwrap();
        rooms.set_token_hash(&code, "m1", "hash-a".into());

        // 改名：成员/令牌/seq 随房迁移，旧码别名 10 分钟
        let new = rooms.rename_room("team-2026", "room-2", 2_000).unwrap();
        assert_eq!(new, "ROOM-2");
        assert!(!rooms.contains("TEAM-2026"));
        assert!(rooms.contains("ROOM-2"));
        assert!(rooms.is_member("ROOM-2", "m1"));
        assert!(rooms.authorize_member("ROOM-2", "m1", "hash-a"));
        // 别名期内旧码（任意大小写）resolve 到新房
        assert_eq!(
            rooms.resolve_code("team-2026", 2_000).as_deref(),
            Some("ROOM-2")
        );
        assert_eq!(
            rooms.resolve_code("TEAM-2026", 2_000 + ROOM_CODE_ALIAS_MS - 1).as_deref(),
            Some("ROOM-2")
        );
        // 别名过期（now == prev_until 起失效）：旧码与错码无异
        assert_eq!(rooms.resolve_code("TEAM-2026", 2_000 + ROOM_CODE_ALIAS_MS), None);
        assert_eq!(rooms.resolve_code("TEAM-2026", 2_000 + ROOM_CODE_ALIAS_MS + 1), None);
        // 现码始终 resolve 自己；错码/非法码 None
        assert_eq!(rooms.resolve_code("room-2", 9_999_999).as_deref(), Some("ROOM-2"));
        assert_eq!(rooms.resolve_code("NOPE-1", 2_000), None);
        assert_eq!(rooms.resolve_code("-bad", 2_000), None);
        // 别名期内旧码被占用：别人不能拿它建房、别的房不能改成它
        assert!(rooms.is_code_taken("TEAM-2026", 3_000, None));
        assert_eq!(
            rooms.create_with_code("TEAM-2026", 3_000),
            Err(crate::TeamError::CodeTaken)
        );
        let other = rooms.create_with_code("OTHER-1", 3_000).unwrap();
        assert_eq!(
            rooms.rename_room(&other, "TEAM-2026", 3_000),
            Err(crate::TeamError::CodeTaken)
        );
        assert_eq!(
            rooms.rename_room(&other, "ROOM-2", 3_000),
            Err(crate::TeamError::CodeTaken)
        );
        // 别名过期后旧码可被新房复用
        assert!(!rooms.is_code_taken(
            "TEAM-2026",
            2_000 + ROOM_CODE_ALIAS_MS,
            None
        ));
        // 改名幂等：新码等于现码成功且不刷别名；带旧别名重试
        // 改到同一新码同样成功（响应丢失重试口径）
        assert_eq!(rooms.rename_room("ROOM-2", "room-2", 4_000).unwrap(), "ROOM-2");
        assert_eq!(
            rooms.rename_room("TEAM-2026", "ROOM-2", 4_000).unwrap(),
            "ROOM-2"
        );
        assert_eq!(
            rooms.resolve_code("TEAM-2026", 4_000).as_deref(),
            Some("ROOM-2"),
            "幂等改名不刷掉原别名"
        );
        // 改回自己的旧别名允许，别名随之换成中间码
        assert_eq!(
            rooms.rename_room("ROOM-2", "TEAM-2026", 5_000).unwrap(),
            "TEAM-2026"
        );
        assert_eq!(
            rooms.resolve_code("ROOM-2", 5_000).as_deref(),
            Some("TEAM-2026")
        );
        // 现房不存在/新码非法
        assert_eq!(
            rooms.rename_room("GHOST-1", "NEW-1", 5_000),
            Err(crate::TeamError::RoomNotFound)
        );
        assert_eq!(
            rooms.rename_room("TEAM-2026", "x", 5_000),
            Err(crate::TeamError::InvalidCode)
        );
        // retain_room 认旧别名指针，不误删改名后的真房
        assert_eq!(rooms.retain_room("ROOM-2"), 1, "淘汰 OTHER-1");
        assert!(rooms.contains("TEAM-2026"));
        assert_eq!(rooms.room_count(), 1);
    }

    #[test]
    fn room_code_events_pruned_to_latest_captain() {
        let mut rooms = TeamRooms::new();
        let code = rooms.create_with_code("ROOM-1", 1_000).unwrap();
        rooms.join(&code, "m1", 1_100).unwrap();
        for (i, c) in ["ROOM-2", "ROOM-3"].iter().enumerate() {
            rooms
                .push(
                    &code,
                    "\"room-code\"".into(),
                    Some("\"captain\"".into()),
                    Some(format!("{{\"code\":\"{c}\"}}")),
                    1_200 + i as i64,
                )
                .unwrap();
        }
        // 非队长伪造 room-code 直接剪
        rooms
            .push(
                &code,
                "\"room-code\"".into(),
                Some("\"m1\"".into()),
                Some("{\"code\":\"EVIL-1\"}".into()),
                1_400,
            )
            .unwrap();
        let out = rooms.pull(&code, 0.0).unwrap();
        let codes: Vec<_> = out
            .events
            .iter()
            .filter(|e| e.kind_json == "\"room-code\"")
            .collect();
        assert_eq!(codes.len(), 1, "只留队长最新改名事件");
        assert_eq!(codes[0].payload_json.as_deref(), Some("{\"code\":\"ROOM-3\"}"));
        // skill-scope 每目标只留队长最新一条，非队长剪掉
        for (member, payload) in [
            ("captain", "{\"memberId\":\"m1\",\"skills\":[\"a\"]}"),
            ("captain", "{\"memberId\":\"m1\",\"skills\":[\"b\"]}"),
            ("captain", "{\"memberId\":\"m2\",\"skills\":[\"c\"]}"),
            ("m1", "{\"memberId\":\"m1\",\"skills\":[\"evil\"]}"),
        ] {
            rooms
                .push(
                    &code,
                    "\"skill-scope\"".into(),
                    Some(format!("\"{member}\"")),
                    Some(payload.into()),
                    1_500,
                )
                .unwrap();
        }
        let out = rooms.pull(&code, 0.0).unwrap();
        let scopes: Vec<_> = out
            .events
            .iter()
            .filter(|e| e.kind_json == "\"skill-scope\"")
            .filter_map(|e| e.payload_json.as_deref())
            .collect();
        assert_eq!(
            scopes,
            [
                "{\"memberId\":\"m1\",\"skills\":[\"b\"]}",
                "{\"memberId\":\"m2\",\"skills\":[\"c\"]}"
            ],
            "每目标最新作用域保留，旧份与伪造剪掉"
        );
        // model-assign 同口径：每目标只留队长最新一条
        for (member, payload) in [
            ("captain", "{\"memberId\":\"m1\",\"model\":\"a / x\"}"),
            ("captain", "{\"memberId\":\"m1\",\"model\":\"b / y\"}"),
            ("m1", "{\"memberId\":\"m1\",\"model\":\"evil / z\"}"),
        ] {
            rooms
                .push(
                    &code,
                    "\"model-assign\"".into(),
                    Some(format!("\"{member}\"")),
                    Some(payload.into()),
                    1_600,
                )
                .unwrap();
        }
        let out = rooms.pull(&code, 0.0).unwrap();
        let assigns: Vec<_> = out
            .events
            .iter()
            .filter(|e| e.kind_json == "\"model-assign\"")
            .filter_map(|e| e.payload_json.as_deref())
            .collect();
        assert_eq!(
            assigns,
            ["{\"memberId\":\"m1\",\"model\":\"b / y\"}"],
            "每目标最新指定模型保留，旧份与伪造剪掉"
        );
    }
}
