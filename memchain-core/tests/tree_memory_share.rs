//! 父子孙对话记忆共享契约测试：
//! - 子/孙自动继承祖先记忆（检索沿祖先链召回）；
//! - 父默认汇总子孙关键记忆（TAG/高分），普通 RAG 片段不下行，
//!   开关 share.descendantSummary 可关可开；
//! - share.organize treeRootId 一键整棵树共享（core 算子树），
//!   之后新建的子孙自动加入，share.delete 取消后回落默认规则；
//! - 兄弟/树外对话隔离不击穿。

mod common;

use common::{Core, Ctx, TempDir};
use serde_json::{json, Value};

struct H {
    _tmp: TempDir,
    core: Core,
}

impl H {
    fn new() -> Self {
        let tmp = TempDir::new("tree-share");
        let core = Core::spawn(tmp.path(), Ctx::Sidecar);
        H { _tmp: tmp, core }
    }
    fn session(&mut self, id: &str, parent: Option<&str>) {
        let r = self.core.op_body(
            "sessions.create",
            json!({ "id": id, "title": id, "parent": parent }),
        );
        r.expect_ok();
    }
    fn node(&mut self, session: &str, kind: &str, score: i64, body: &str) {
        let r = self.core.op_body(
            "nodes.create",
            json!({
                "sessionId": session, "title": body, "body": body,
                "kind": kind, "score": score, "layer": "L1",
            }),
        );
        r.expect_ok();
    }
    fn search_bodies(&mut self, q: &str, session: &str) -> String {
        let r = self.core.call(json!({
            "op": "memory.searchSession", "q": q,
            "sessionId": session, "limit": "20",
        }));
        r.body["results"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .map(|x| x["body"].as_str().unwrap_or_default().to_string())
            .collect::<Vec<_>>()
            .join(" || ")
    }
}

#[test]
fn tree_memory_sharing_contract() {
    let mut h = H::new();
    // p ─┬─ c ── g
    //    └─ s        other（树外）
    h.session("p", None);
    h.session("c", Some("p"));
    h.session("g", Some("c"));
    h.session("s", Some("p"));
    h.session("other", None);
    let q = "青岚工程预算地点负责人里程碑";
    h.node(
        "p",
        "TAG 关键点",
        80,
        "青岚工程的预算是父级专属一千元，团队确认记录在案。",
    );
    h.node(
        "c",
        "TAG 关键点",
        80,
        "青岚工程的地点是子级专属二号楼，团队确认记录在案。",
    );
    h.node(
        "g",
        "TAG 关键点",
        80,
        "青岚工程的负责人是孙级专属赵六，团队确认记录在案。",
    );
    // 孙的普通片段：不该下行汇总到父/祖父
    h.node(
        "g",
        "RAG 语义点",
        30,
        "青岚工程的里程碑是孙级片段演示日，随手记的备忘。",
    );
    h.node(
        "s",
        "TAG 关键点",
        80,
        "青岚工程的预算复核是兄弟专属王五，团队确认记录在案。",
    );
    h.node(
        "other",
        "TAG 关键点",
        80,
        "青岚工程的预算是树外专属钱七，团队确认记录在案。",
    );

    // 1) 孙向上继承：见祖父+父+自己，不见兄弟分支/树外
    let b = h.search_bodies(q, "g");
    assert!(
        b.contains("父级专属") && b.contains("子级专属") && b.contains("孙级专属"),
        "孙继承祖先: {b}"
    );
    assert!(
        !b.contains("兄弟专属") && !b.contains("树外专属"),
        "孙不见兄弟/树外: {b}"
    );

    // 2) 父默认汇总子孙关键点：p 见 c/g/s 关键点，不见孙的普通片段/树外
    let b = h.search_bodies(q, "p");
    assert!(
        b.contains("子级专属") && b.contains("孙级专属") && b.contains("兄弟专属"),
        "父汇总子孙关键点: {b}"
    );
    assert!(
        !b.contains("孙级片段") && !b.contains("树外专属"),
        "普通片段不下行、树外隔离: {b}"
    );
    // c 见父（继承）+ 孙关键点，不见兄弟 s
    let b = h.search_bodies(q, "c");
    assert!(
        b.contains("父级专属") && b.contains("孙级专属") && !b.contains("兄弟专属"),
        "子见父与孙关键点、不见兄弟: {b}"
    );

    // 3) 关掉 p 的子孙汇总：p 只见自己；c 的继承不受影响
    let r = h.core.op_body(
        "share.descendantSummary",
        json!({ "sessionId": "p", "enabled": false }),
    );
    r.expect_ok();
    assert_eq!(r.body["descendantSummaryOff"], json!(["p"]));
    let b = h.search_bodies(q, "p");
    assert!(
        b.contains("父级专属") && !b.contains("子级专属") && !b.contains("孙级专属"),
        "关汇总后父只见自己: {b}"
    );
    let b = h.search_bodies(q, "c");
    assert!(b.contains("父级专属"), "关下行不影响向上继承: {b}");
    // share.groups 带回开关名单（前端左栏/菜单同源）
    let r = h.core.op("share.groups");
    assert_eq!(r.body["descendantSummaryOff"], json!(["p"]));
    // 重新打开
    h.core
        .op_body(
            "share.descendantSummary",
            json!({ "sessionId": "p", "enabled": true }),
        )
        .expect_ok();
    let b = h.search_bodies(q, "p");
    assert!(b.contains("孙级专属"), "重开汇总后父再见孙关键点: {b}");

    // 4) 一键整棵树共享：只给根 id，core 算子树 p/c/g/s
    let r = h.core.op_body(
        "share.organize",
        json!({ "treeRootId": "p", "name": "整棵树共享 · p" }),
    );
    r.expect_ok();
    let group: Value = r.body["group"].clone();
    assert_eq!(group["kind"], json!("tree"));
    assert_eq!(group["rootId"], json!("p"));
    let mut members: Vec<&str> = group["members"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    members.sort();
    assert_eq!(members, vec!["c", "g", "p", "s"], "整棵树成员: {group}");
    // 兄弟全量互见、孙的普通片段也全量可见（不再只是关键点）
    let b = h.search_bodies(q, "s");
    assert!(
        b.contains("子级专属") && b.contains("孙级片段"),
        "整棵树共享后兄弟全量互见: {b}"
    );
    let b = h.search_bodies(q, "other");
    assert!(
        b.contains("树外专属") && !b.contains("父级专属"),
        "树外仍隔离: {b}"
    );

    // 5) 共享后新建的孙对话自动加入（不在建组快照里）
    h.session("g2", Some("s"));
    h.node(
        "g2",
        "RAG 语义点",
        30,
        "青岚工程的里程碑是后建孙级李四，团队确认记录在案。",
    );
    let b = h.search_bodies(q, "c");
    assert!(b.contains("后建孙级"), "后建子孙自动加入整棵树共享: {b}");
    let b = h.search_bodies(q, "g2");
    assert!(
        b.contains("子级专属") && b.contains("孙级片段"),
        "后建子孙全量见整棵树: {b}"
    );

    // 6) 取消整棵树共享：回落默认（继承+关键点汇总），兄弟再隔离
    let gid = group["id"].as_str().unwrap().to_string();
    h.core
        .call(json!({ "op": "share.delete", "id": gid }))
        .expect_ok();
    let b = h.search_bodies(q, "s");
    assert!(
        !b.contains("子级专属") && b.contains("父级专属"),
        "取消后兄弟隔离、继承保留: {b}"
    );
    let b = h.search_bodies(q, "p");
    assert!(
        b.contains("孙级专属") && !b.contains("孙级片段"),
        "取消后父只汇总关键点: {b}"
    );

    // 7) 无子对话整棵树共享如实报错
    let r = h
        .core
        .op_body("share.organize", json!({ "treeRootId": "other" }));
    assert!(
        !r.ok() && r.hint().contains("还没有子对话"),
        "无子对话报错: {}",
        r.body
    );
}
