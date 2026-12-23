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

use std::collections::BTreeMap;

use crate::{CodeRng, MAX_EVENTS};

/// 一条房间事件（sidecar `{seq,type,memberId,payload,at}`）。
/// `kind_json`/`member_id_json`/`payload_json` 是 JSON 文本；
/// `None` 表示该键缺席（join 事件无 payload、push 未带
/// memberId 时无 memberId），`Some("null")` 是显式 null。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamEvent {
    pub seq: u64,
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
    pub seq: u64,
    pub events: Vec<TeamEvent>,
}

/// join 结果（sidecar 返回 `{memberId,members,seq}` 的后两项，
/// memberId 由调用方原样回）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamJoinOutcome {
    pub members: Vec<String>,
    pub seq: u64,
}

/// pull 结果（sidecar `{seq,members,events}`；state 镜像归调用方）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamPullOutcome {
    pub seq: u64,
    pub members: Vec<String>,
    pub events: Vec<TeamEvent>,
}

/// 房间注册表：邀请码 → 房间，进程内状态（core 重启即清，
/// 与 sidecar 模块级 Map 一致）。
#[derive(Debug, Default)]
pub struct TeamRooms {
    rooms: BTreeMap<String, TeamRoom>,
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

    /// 建房并生成不撞码的邀请码（种子由调用方以系统随机注入）。
    /// sidecar 撞码会复用旧房，这里换码新建——响应形态不变，
    /// 且不会把新队长塞进别人的旧房间。房间为空房（队长不在
    /// 成员表），与 sidecar 一致。
    pub fn create(&mut self, seed: u64, now: i64) -> String {
        let mut rng = CodeRng::new(seed);
        loop {
            let code = rng.next_code();
            if !self.rooms.contains_key(&code) {
                self.rooms.insert(
                    code.clone(),
                    TeamRoom {
                        created: now,
                        members: Vec::new(),
                        seq: 0,
                        events: Vec::new(),
                    },
                );
                return code;
            }
        }
    }

    /// 凭邀请码加入：房不存在返回 None（sidecar 404
    /// 「邀请码不对或队长未建房」）。member_id 原样入表
    /// （调用方已处理缺省生成），重复加入不重复入表；
    /// join 事件照记且不裁剪事件流（sidecar 口径）。
    pub fn join(&mut self, code: &str, member_id: &str, now: i64) -> Option<TeamJoinOutcome> {
        let room = self.rooms.get_mut(code)?;
        if !room.members.iter().any(|m| m == member_id) {
            room.members.push(member_id.to_string());
        }
        room.seq += 1;
        let seq = room.seq;
        room.events.push(TeamEvent {
            seq,
            kind_json: "\"join\"".to_string(),
            member_id_json: Some(json_string(member_id)),
            payload_json: None,
            at: now,
        });
        Some(TeamJoinOutcome {
            members: room.members.clone(),
            seq,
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
        let room = self.rooms.get_mut(code)?;
        room.seq += 1;
        let seq = room.seq;
        room.events.push(TeamEvent {
            seq,
            kind_json,
            member_id_json,
            payload_json,
            at: now,
        });
        if room.events.len() > MAX_EVENTS {
            let drop = room.events.len() - MAX_EVENTS;
            room.events.drain(..drop);
        }
        Some(seq)
    }

    /// 拉取增量：房不存在返回 None（sidecar 404「房间不存在」）。
    /// `since` 按 JS `e.seq > since` 比较：NaN 时一件不回，
    /// 负数/小数原样生效。
    pub fn pull(&self, code: &str, since: f64) -> Option<TeamPullOutcome> {
        let room = self.rooms.get(code)?;
        Some(TeamPullOutcome {
            seq: room.seq,
            members: room.members.clone(),
            events: room
                .events
                .iter()
                .filter(|e| (e.seq as f64) > since)
                .cloned()
                .collect(),
        })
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
    fn join_dedup_members_and_event_shape() {
        let mut rooms = TeamRooms::new();
        let code = rooms.create(7, 1_000);
        let out = rooms.join(&code, "m1", 1_100).unwrap();
        assert_eq!(out.members, vec!["m1".to_string()]);
        assert_eq!(out.seq, 1);
        let out = rooms.join(&code, "m2", 1_200).unwrap();
        assert_eq!(out.members, vec!["m1".to_string(), "m2".to_string()]);
        // 重复 join：成员不重复，事件照记 seq 递增
        let out = rooms.join(&code, "m1", 1_300).unwrap();
        assert_eq!(out.members.len(), 2);
        assert_eq!(out.seq, 3);
        let pulled = rooms.pull(&code, 0.0).unwrap();
        assert_eq!(pulled.events.len(), 3);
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
    }
}
