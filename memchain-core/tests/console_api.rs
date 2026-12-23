//! 链式控制台 API 等价迁移（原 tests/console-api-check.mjs）：
//! extract 建节点与消息对应、parent 链、标签/语义键、编辑后
//! 检索立即同步、PATCH/DELETE 节点、图谱链式召回、semantic-edit。
//! 业务全在 Rust core，直调 op；HTTP 路由映射由 full-check /
//! react-gaps-contract 的 JS 测试继续覆盖。

mod common;

use common::{now_ms, Core, Ctx, TempDir};
use serde_json::{json, Value};

fn nodes(core: &mut Core, sid: &str) -> Vec<Value> {
    let r = core.call(json!({ "op": "nodes.list", "sessionId": sid }));
    r.expect_ok()["nodes"].as_array().cloned().unwrap_or_default()
}

fn search(core: &mut Core, q: &str, sid: &str) -> Vec<Value> {
    let r = core.call(json!({
        "op": "memory.searchSession", "q": q, "limit": "8", "sessionId": sid
    }));
    r.expect_ok()["results"].as_array().cloned().unwrap_or_default()
}

fn put_state(core: &mut Core, sessions: Value) {
    core.op_body(
        "state.put",
        json!({ "state": { "sessions": sessions, "shareGroups": [] } }),
    )
    .expect_ok();
}

fn parse_arr(v: &Value) -> Vec<Value> {
    v.as_str()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default()
}

#[test]
fn console_extract_edit_delete_and_chain_recall() {
    let tmp = TempDir::new("console-api");
    let mut core = Core::spawn(tmp.path(), Ctx::Sidecar);

    // 1) extract 节点与对话关键点对应（短消息跳过）
    core.op_body(
        "sessions.create",
        json!({ "id": "c1", "title": "控制台核查" }),
    )
    .expect_ok();
    put_state(
        &mut core,
        json!([{ "id": "c1", "title": "控制台核查", "parent": null,
                 "created": now_ms(), "updated": now_ms(),
                 "messages": [], "nodes": [] }]),
    );
    let msgs = [
        ("user", "决定青岚计划的预算是三千五百元，目标是下周完成联调，计划已经确认"),
        ("assistant", "好的，青岚计划预算三千五百元已记录，联调目标后续跟进确认"),
        ("user", "另外负责人定为陈晓峰，会议地点在三号楼报告厅，记得同步全员"),
        ("user", "短"),
    ];
    for (role, text) in msgs {
        core.call(json!({ "op": "messages.post", "sessionId": "c1",
                          "body": { "role": role, "text": text } }))
            .expect_ok();
    }
    let ex = core.op_body("memory.extractSession", json!({ "sessionId": "c1" }));
    assert_eq!(ex.expect_ok()["created"], 3, "extract 建节点数=3");
    let nodes1 = nodes(&mut core, "c1");
    assert_eq!(nodes1.len(), 3);
    for (_, text) in &msgs[..3] {
        assert!(nodes1.iter().any(|n| n["body"] == *text), "节点正文与消息对应");
    }
    for n in &nodes1 {
        assert!(
            n["body"].as_str().unwrap().starts_with(n["title"].as_str().unwrap()),
            "标题为正文前缀"
        );
        assert!(!parse_arr(&n["tags"]).is_empty(), "标签非空");
        assert!(!parse_arr(&n["sem_keys"]).is_empty(), "语义键非空");
        assert!(["TAG", "RAG"].iter().any(|k| n["kind"].as_str().unwrap().contains(k)));
        assert!(["L1", "L2", "L3"].contains(&n["layer"].as_str().unwrap()));
        assert!(n["score"].as_f64().unwrap() > 0.0);
    }
    assert!(nodes1[0]["parent"].is_null());
    assert_eq!(nodes1[1]["parent"], nodes1[0]["id"]);
    assert_eq!(nodes1[2]["parent"], nodes1[1]["id"]);
    let r = search(&mut core, "青岚计划的经费额度", "c1");
    assert!(r[0]["body"].as_str().unwrap().contains("三千五百"));

    // 2) 控制台编辑节点经 state PUT 后检索立即同步
    let st = core.op("state.get");
    let mut sessions = st.expect_ok()["state"]["sessions"].clone();
    let sess = sessions
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|s| s["id"] == "c1")
        .unwrap();
    sess["nodes"] = Value::Array(
        nodes1
            .iter()
            .map(|n| {
                json!({ "id": n["id"], "title": n["title"], "body": n["body"],
                        "kind": n["kind"], "tags": parse_arr(&n["tags"]),
                        "keys": parse_arr(&n["sem_keys"]), "score": n["score"],
                        "layer": n["layer"], "parent": n["parent"],
                        "created": n["created"] })
            })
            .collect(),
    );
    put_state(&mut core, sessions.clone());
    let target_id = nodes1[0]["id"].as_str().unwrap().to_string();
    let sess = sessions
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|s| s["id"] == "c1")
        .unwrap();
    let target = &mut sess["nodes"][0];
    target["title"] = json!("紫藤工程预算定版");
    target["body"] = json!("决定紫藤工程的预算是九千九百元，目标是月底完成验收，计划已经确认");
    target["tags"] = json!(["紫藤工程", "预算定版"]);
    put_state(&mut core, sessions.clone());

    let nodes2 = nodes(&mut core, "c1");
    let edited = nodes2.iter().find(|n| n["id"] == target_id).unwrap();
    assert_eq!(edited["title"], "紫藤工程预算定版");
    assert!(parse_arr(&edited["tags"]).iter().any(|t| t == "预算定版"));
    let r = search(&mut core, "紫藤工程的经费额度", "c1");
    assert_eq!(r[0]["id"], target_id);
    assert!(r[0]["body"].as_str().unwrap().contains("九千九百"));
    let r = search(&mut core, "青岚计划的经费额度", "c1");
    assert_ne!(r[0]["id"], target_id, "旧实体查询不再以该节点为 Top1");
    assert!(!r
        .iter()
        .any(|x| x["id"] == target_id && x["body"].as_str().unwrap().contains("三千五百")));
    let r = search(&mut core, "预算定版", "c1");
    assert!(r.iter().any(|x| x["id"] == target_id), "按新标签可检索");

    // 3) nodes.patch 直接编辑后检索同步
    let patch = core.call(json!({ "op": "nodes.patch", "id": target_id,
        "body": { "title": "海棠工程预算",
                  "body": "决定海棠工程的预算是七千七百元，计划确认记录",
                  "tags": ["海棠工程"] } }));
    assert_eq!(patch.status, 200);
    patch.expect_ok();
    let r = search(&mut core, "海棠工程的经费额度", "c1");
    assert_eq!(r[0]["id"], target_id);
    assert!(r[0]["body"].as_str().unwrap().contains("七千七百"));

    // 4) 删除节点（前端移除 + state 同步 + nodes.delete）后检索不再返回
    let st = core.op("state.get");
    let mut sessions = st.expect_ok()["state"]["sessions"].clone();
    let sess = sessions
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|s| s["id"] == "c1")
        .unwrap();
    let kept: Vec<Value> = sess["nodes"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|n| n["id"] != target_id)
        .map(|n| {
            let mut n = n.clone();
            if n["parent"] == target_id {
                n["parent"] = Value::Null;
            }
            n
        })
        .collect();
    sess["nodes"] = Value::Array(kept);
    put_state(&mut core, sessions);
    let del = core.call(json!({ "op": "nodes.delete", "id": target_id }));
    assert_eq!(del.status, 200);
    del.expect_ok();
    let r = search(&mut core, "海棠工程的经费额度", "c1");
    assert!(!r.iter().any(|x| x["id"] == target_id));
    assert!(!nodes(&mut core, "c1").iter().any(|n| n["id"] == target_id));

    // 5) 图谱 parent 链与链式检索一致
    let chain: Vec<Value> = (0..4)
        .map(|i| {
            json!({ "id": format!("g-{i}"), "title": format!("链环{i}"),
                    "body": format!("节点代号链环{i}记录状态数值{}，校验码环{i}尾。", i * 7),
                    "kind": "TAG 关键点", "tags": [], "keys": [], "score": 70,
                    "layer": "L1",
                    "parent": if i > 0 { json!(format!("g-{}", i - 1)) } else { Value::Null },
                    "created": now_ms() - (4 - i as i64) * 3_600_000 })
        })
        .collect();
    put_state(
        &mut core,
        json!([{ "id": "g1", "title": "图谱", "parent": null,
                 "created": now_ms(), "updated": now_ms(),
                 "messages": [], "nodes": chain }]),
    );
    let g_nodes = nodes(&mut core, "g1");
    assert_eq!(g_nodes.len(), 4);
    let r = search(&mut core, "链环3的根本原因源头", "g1");
    let ids: Vec<&str> = r.iter().map(|x| x["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["g-3", "g-2", "g-1", "g-0"], "链式检索全链召回逆序");
    for x in &r {
        let g = g_nodes.iter().find(|n| n["id"] == x["id"]).unwrap();
        assert_eq!(g["parent"], x["parent"], "检索 parent 与图谱一致");
    }
    for n in &g_nodes {
        assert!(
            n["parent"].is_null() || g_nodes.iter().any(|m| m["id"] == n["parent"]),
            "parent 链无断链"
        );
    }

    // 6) semantic-edit 本地规则冒烟
    let sem = core.op_body(
        "memory.semanticEdit",
        json!({ "nodeId": "g-0", "instruction": "补充：路由冒烟标记" }),
    );
    assert_eq!(sem.status, 200);
    assert_eq!(sem.expect_ok()["engine"], "local-rules");
}
