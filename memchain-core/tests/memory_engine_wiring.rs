//! Rust 记忆引擎接线（原 tests/rust-memory-engine.mjs 业务段）：
//! 反查/时序/因果链/记错纠正/bm25/SLC 记账走 engine:'rust'，
//! CLI prompt.optimize / memory.search 直调。sidecar 专属的
//! health.core 与 core 缺失 503 留在 JS 冒烟里。

mod common;

use common::{now_ms, Core, Ctx, TempDir};
use serde_json::{json, Value};

fn node(id: &str, body: &str, kind: &str, layer: &str, parent: Value, created: i64) -> Value {
    json!({ "id": id, "title": body.chars().take(24).collect::<String>(),
            "body": body, "kind": kind, "tags": [], "keys": [],
            "layer": layer, "parent": parent, "created": created })
}

fn sess(id: &str, nodes: Vec<Value>) -> Value {
    json!({ "id": id, "title": id, "parent": null,
            "created": now_ms() - 86_400_000, "updated": now_ms(),
            "messages": [], "nodes": nodes })
}

fn search(core: &mut Core, q: &str, extra: Value) -> Value {
    let mut req = json!({ "op": "memory.searchSession", "q": q, "limit": "8" });
    for (k, v) in extra.as_object().unwrap() {
        req[k] = v.clone();
    }
    core.call(req).expect_ok().clone()
}

#[test]
fn rust_engine_wiring() {
    let tmp = TempDir::new("memory-engine-wiring");
    let mut core = Core::spawn(tmp.path(), Ctx::Sidecar);
    let now = now_ms();
    let toks = ["甲子", "乙丑", "丙寅", "丁卯", "戊辰", "己巳"];
    let chain: Vec<Value> = toks
        .iter()
        .enumerate()
        .map(|(i, t)| {
            node(
                &format!("ptr-{i}"),
                &format!("节点代号{t}记录状态数值{}，校验码{t}尾。", (i + 1) * 7),
                "TAG 关键点",
                "L1",
                if i > 0 { json!(format!("ptr-{}", i - 1)) } else { Value::Null },
                now - (6 - i as i64) * 3_600_000,
            )
        })
        .collect();
    core.op_body(
        "state.put",
        json!({ "state": { "sessions": [
            sess("main", vec![
                node("fact", "青岚计划的预算是三千五百元。团队在周会上确认了这项安排并记录在案，青岚计划后续工作围绕预算展开。", "TAG 关键点", "L1", Value::Null, now - 3000),
                node("dist", "雾桥方案备选0的预算是八千二百元。团队在周会上确认了这项安排并记录在案，雾桥方案备选0后续工作围绕预算展开。", "RAG 语义点", "L1", Value::Null, now - 2000),
                node("old", "星野方案的预算是1000元。星野方案预算在周会上反复确认，预算安排已经记录，后续围绕预算展开。", "TAG 关键点", "L3", Value::Null, now - 30 * 86_400_000),
                node("new", "星野方案的预算改为2000元，以此为准。", "RAG 语义点", "L1", Value::Null, now - 86_400_000),
                node("corr", "决定青岚项目0组的预算是3000元，负责人按原计划推进，截止日期不变。", "RAG 语义点", "L1", Value::Null, now - 1000),
                node("stale", "备忘：青岚项目0组的预算是2000元（旧抄录），后续再核对。", "RAG 语义点", "L1", Value::Null, now - 500),
            ]),
            sess("chain", chain),
        ], "shareGroups": [] } }),
    )
    .expect_ok();

    let r = search(&mut core, "之前定的经费额度是三千开头的那个项目叫什么", json!({}));
    assert_eq!(r["engine"], "rust", "反查走 Rust 引擎");
    assert_eq!(r["results"][0]["id"], "fact", "反查 Top1 为正式事实");

    let r = search(&mut core, "星野方案的预算现在是多少", json!({}));
    assert_eq!(r["results"][0]["id"], "new", "时序最新版 Top1");
    assert_eq!(r["results"][0]["temporal"], "latest");

    let r = search(&mut core, "己巳的根本原因源头链条", json!({ "sessionId": "chain" }));
    let ids: Vec<&str> = r["results"]
        .as_array()
        .unwrap()
        .iter()
        .take(6)
        .map(|x| x["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["ptr-5", "ptr-4", "ptr-3", "ptr-2", "ptr-1", "ptr-0"]);

    let mk = core.op_body(
        "mistakes.create",
        json!({ "nodeId": "corr",
                "wrong": "决定青岚项目0组的预算是2000元，负责人按原计划推进，截止日期不变。",
                "correct": "决定青岚项目0组的预算是3000元，负责人按原计划推进，截止日期不变。",
                "source": "用户否定" }),
    );
    assert!(!mk.expect_ok()["mistake"].is_null(), "记错本写入");
    let r = search(&mut core, "青岚项目0组预算是2000元吗", json!({}));
    assert_eq!(r["results"][0]["id"], "corr", "记错纠正优先");
    assert!(!r["results"][0]["correction"].is_null(), "correction 标注");
    let stale = r["results"]
        .as_array()
        .unwrap()
        .iter()
        .find(|x| x["id"] == "stale");
    assert!(
        stale.is_none() || !stale.unwrap()["mistakeBlocked"].is_null(),
        "旧错误节点被拦截标注或不居首"
    );

    let r = search(&mut core, "青岚计划的预算", json!({ "mode": "bm25" }));
    assert_eq!(r["engine"], "rust");
    assert_eq!(r["results"][0]["vecSrc"], "bm25");

    let slc = core.op("memory.slc");
    assert!(slc.expect_ok()["stats"]["queries"].as_i64().unwrap() >= 5,
            "SLC 统计随 Rust 检索记账");
}

#[test]
fn cli_prompt_optimize_and_memory_search() {
    let tmp = TempDir::new("memory-engine-cli");
    let mut core = Core::spawn(tmp.path(), Ctx::DbOnly);
    let opt = core.call(json!({ "op": "prompt.optimize",
                                "text": "帮我写一个排序函数，不要用递归" }));
    let opt = opt.expect_ok();
    assert_eq!(opt["intent"], "写代码");
    assert!(opt["optimized"].as_str().unwrap().contains("【目标】"));

    let sr = core.call(json!({
        "op": "memory.search", "query": "青岚计划的经费额度", "limit": 5,
        "nodes": [{ "id": "n1", "session_id": "s1",
                    "title": "青岚计划的预算是三千五百元",
                    "body": "青岚计划的预算是三千五百元，团队周会上确认。",
                    "kind": "TAG 关键点", "tags": "[]", "sem_keys": "[]",
                    "score": 80, "layer": "L1", "parent": null, "created": 1000 }],
        "mistakes": []
    }));
    let sr = sr.expect_ok();
    assert_eq!(sr["engine"], "rust");
    assert_eq!(sr["results"][0]["id"], "n1");
}
