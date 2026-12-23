//! 数据路由迁 Rust core 回归（由 tests/rust-data-routes.mjs 等价
//! 迁移）：会话/消息/节点/记错本/提供商/插件/状态镜像/SLC 回收
//! 的业务逻辑全在 Rust core，原 JS 经 sidecar HTTP 转发断言的
//! 契约这里直调对应 op（app.health/sessions.*/messages.*/nodes.*
//! /memory.extractSession/memory.searchSession/mistakes.*/
//! providers.*/plugins.*/state.*/memory.rebalance），payload 形状
//! 与 sidecar 路由表转发口径一致（param+body 等）。
//!
//! 两处 sidecar 薄层加工不在 core 断言范围：health 响应里的
//! core:true/workspace/pid 由 sidecar 补（这里断言 core 回的
//! ok/app）；旧 core 未知 op → 503 core_outdated 的映射也在
//! sidecar（这里断言其前提：未知 op 明确回 ok:false +「未知 op」
//! 错误串，不假装成功）。

mod common;

use common::{Core, Ctx, TempDir};
use serde_json::{json, Value};

fn find_by_id<'a>(items: &'a [Value], id: &str) -> Option<&'a Value> {
    items.iter().find(|x| x["id"].as_str() == Some(id))
}

fn as_array(v: &Value) -> Vec<Value> {
    v.as_array().cloned().unwrap_or_default()
}

fn contains(v: &Value, needle: &str) -> bool {
    v.as_str().unwrap_or_default().contains(needle)
}

#[test]
fn data_routes_contract() {
    let tmp = TempDir::new("data-routes");
    let mut core = Core::spawn(tmp.path(), Ctx::Sidecar);

    // health core 就绪（core:true 为 sidecar 补，见文件头）
    let r = core.call(json!({ "op": "app.health", "instance": "" }));
    assert!(
        r.ok() && r.body["app"] == "memchain",
        "health core 就绪: status={} body={}",
        r.status,
        r.body
    );

    // 会话 CRUD
    let r = core.op_body(
        "sessions.create",
        json!({ "id": "s1", "title": "青岚计划", "pinned": true }),
    );
    let s = &r.body["session"];
    assert!(
        r.ok()
            && s["id"] == "s1"
            && s["pinned"] == 1
            && s["archived"] == 0
            && s["parent"].is_null(),
        "建会话回构造对象 pinned=1: {s}"
    );
    let r = core.op_body("sessions.create", json!({}));
    let s = &r.body["session"];
    assert!(
        r.ok() && s["id"].as_str().unwrap_or_default().starts_with("s-") && s["title"] == "新对话",
        "建会话缺省 id/title: {s}"
    );
    let r = core.call(json!({ "op": "sessions.patch", "id": "s1",
        "body": { "pinned": false, "goal": "下周联调", "workPath": "/tmp/w" } }));
    assert!(r.ok(), "PATCH 会话: {}", r.body);
    let r = core.op("sessions.list");
    let sessions = as_array(&r.body["sessions"]);
    let s1 = find_by_id(&sessions, "s1").expect("会话列表含 s1");
    assert!(
        s1["pinned"] == 0
            && s1["goal"] == "下周联调"
            && s1["work_path"] == "/tmp/w"
            && s1["created"].is_number(),
        "会话列表字段契约: {s1}"
    );

    // 消息
    let r = core.call(json!({ "op": "messages.post", "sessionId": "s1",
        "body": { "text": "" } }));
    assert!(
        r.status == 400 && r.hint() == "消息不能为空",
        "空消息 400: status={} body={}",
        r.status,
        r.body
    );
    core.call(json!({ "op": "messages.post", "sessionId": "s1",
        "body": { "role": "user",
            "text": "决定青岚计划的预算是三千五百元，目标是下周完成联调，计划已经确认" } }));
    core.call(json!({ "op": "messages.post", "sessionId": "s1",
        "body": { "role": "assistant", "text": "好的，预算三千五百元已记录，负责人是陈晓峰" } }));
    let r = core.call(json!({ "op": "messages.list", "sessionId": "s1" }));
    let messages = as_array(&r.body["messages"]);
    assert!(
        messages.len() == 2
            && messages[0]["role"] == "user"
            && messages[0].get("id").is_none()
            && contains(&messages[1]["text"], "陈晓峰"),
        "消息列表四字段按序: {messages:?}"
    );

    // 节点：extract 建节点 → list/patch/delete
    let r = core.op_body("memory.extractSession", json!({ "sessionId": "s1" }));
    assert!(
        r.ok() && r.body["created"].as_i64().unwrap_or(0) >= 1,
        "extract 建节点: created={}",
        r.body["created"]
    );
    let r = core.call(json!({ "op": "nodes.list", "sessionId": "s1" }));
    let nodes = as_array(&r.body["nodes"]);
    let node = nodes
        .iter()
        .find(|n| contains(&n["body"], "三千五百"))
        .expect("节点列表含预算节点")
        .clone();
    assert!(
        node.get("sem_keys").is_some()
            && node.get("layer").is_some()
            && node.get("score").is_some(),
        "节点列表全字段: {node}"
    );
    let node_id = node["id"].clone();
    let new_body = node["body"]
        .as_str()
        .unwrap_or_default()
        .replace("三千五百", "四千");
    let r = core.call(json!({ "op": "nodes.patch", "id": node_id,
        "body": { "body": new_body, "tags": "预算,#定版", "score": 88.6 } }));
    let tags: Value =
        serde_json::from_str(r.body["node"]["tags"].as_str().unwrap_or("[]")).unwrap_or_default();
    assert!(
        r.ok()
            && contains(&r.body["node"]["body"], "四千")
            && as_array(&tags).iter().any(|t| t == "定版")
            && r.body["node"]["score"] == 89
            && contains(&r.body["mistake"]["wrong"], "三千五百"),
        "节点 PATCH 合并+记错: mistake={}",
        r.body["mistake"]
    );
    let r = core.call(json!({ "op": "nodes.patch", "id": "nope",
        "body": { "title": "x" } }));
    assert!(
        r.status == 404 && r.hint().contains("节点不存在"),
        "节点不存在 404: status={} hint={}",
        r.status,
        r.hint()
    );
    // 编辑后检索立即同步（bumpNodes 缓存失效）
    let r = core.call(json!({ "op": "memory.searchSession",
        "q": "青岚计划的预算", "sessionId": "s1" }));
    let results = as_array(&r.body["results"]);
    assert!(
        results
            .first()
            .is_some_and(|x| contains(&x["body"], "四千")),
        "编辑后检索命中新内容: {:?}",
        results.first().map(|x| &x["body"])
    );

    // 记错本
    let r = core.call(json!({ "op": "mistakes.list", "q": "", "sessionId": "s1" }));
    let mistakes = as_array(&r.body["mistakes"]);
    assert!(
        r.body["total"].as_i64().unwrap_or(0) >= 1
            && mistakes
                .first()
                .is_some_and(|m| m["sessionTitle"] == "青岚计划"),
        "记错本列表带 sessionTitle: {:?}",
        mistakes.first()
    );
    let r = core.op_body(
        "mistakes.create",
        json!({ "nodeId": node_id, "wrong": "负责人是李四", "correct": "负责人是陈晓峰" }),
    );
    assert!(
        r.ok()
            && r.body["mistake"]["id"]
                .as_str()
                .unwrap_or_default()
                .starts_with("mk-"),
        "记错 create: {}",
        r.body
    );
    let mk_id = r.body["mistake"]["id"].clone();
    let r = core.op_body(
        "mistakes.create",
        json!({ "nodeId": node_id, "wrong": "负责人是李四", "correct": "负责人是陈晓峰" }),
    );
    assert!(
        r.ok() && r.body["duplicate"] == true,
        "记错去重 duplicate: {}",
        r.body
    );
    let r = core.call(json!({ "op": "mistakes.delete", "id": mk_id }));
    assert!(r.ok() && r.body["deleted"] == 1, "记错 delete: {}", r.body);
    let r = core.call(json!({ "op": "nodes.delete", "id": node_id }));
    assert!(r.ok() && r.body["deleted"] == 1, "节点 delete: {}", r.body);

    // 提供商：密钥只进凭据文件，core 只见尾号
    let r = core.op_body(
        "providers.upsert",
        json!({ "id": "deepseek", "name": "DeepSeek",
            "baseUrl": "https://api.deepseek.com/v1",
            "models": ["deepseek-chat"], "apiKey": "sk-test-wxyz" }),
    );
    assert!(
        r.ok() && r.body["keyStored"] == true,
        "提供商保存 keyStored: {}",
        r.body
    );
    let r = core.op("providers.list");
    let providers = as_array(&r.body["providers"]);
    let prov = find_by_id(&providers, "deepseek").expect("提供商列表含 deepseek");
    assert!(
        prov["key_tail"] == "…wxyz" && prov["custom"] == 0 && prov.get("updated").is_none(),
        "提供商列表尾号契约: {prov}"
    );
    let cred_path = tmp.join("credentials.json");
    let creds: Value =
        serde_json::from_str(&std::fs::read_to_string(&cred_path).expect("读凭据文件")).unwrap();
    assert_eq!(creds["deepseek"], "sk-test-wxyz", "真实密钥在凭据文件");
    let r = core.op_body("providers.upsert", json!({ "models": [] }));
    assert!(
        r.status == 400 && r.hint().contains("缺提供商 ID"),
        "提供商缺 id 400: status={} hint={}",
        r.status,
        r.hint()
    );
    let r = core.call(json!({ "op": "providers.delete", "id": "deepseek" }));
    let creds2: Value =
        serde_json::from_str(&std::fs::read_to_string(&cred_path).expect("读凭据文件")).unwrap();
    assert!(
        r.ok() && creds2.get("deepseek").is_none(),
        "提供商删除连带清凭据: {}",
        r.body
    );

    // 插件
    let r = core.op_body(
        "plugins.create",
        json!({ "name": "plain", "manifest": { "name": "plain", "version": "1.0" } }),
    );
    assert!(
        r.status == 400 && r.hint().contains("dsh.bundle"),
        "无 bundle 插件拒绝: status={} hint={}",
        r.status,
        r.hint()
    );
    let r = core.op_body(
        "plugins.create",
        json!({ "manifest": { "name": "dshp", "version": "2.0",
            "dsh": { "bundle": "index.js" } } }),
    );
    assert!(
        r.ok() && r.body["name"] == "dshp",
        "DSH 插件入库: {}",
        r.body
    );
    let r = core.op("plugins.list");
    let plugins = as_array(&r.body["plugins"]);
    assert!(
        plugins.len() == 1 && plugins[0]["enabled"] == 1 && plugins[0].get("manifest").is_none(),
        "插件列表契约: {plugins:?}"
    );
    let r = core.call(json!({ "op": "plugins.delete", "name": "dshp" }));
    assert!(r.ok(), "插件 delete: {}", r.body);

    // 状态镜像
    let r = core.op("state.get");
    assert!(
        r.ok() && r.body["state"].is_null(),
        "state 初始 null: {}",
        r.body
    );
    let r = core.op_body(
        "state.put",
        json!({ "state": { "sessions": [
            { "id": "st1", "title": "镜像会话", "created": 5000, "updated": 6000,
              "messages": [{ "role": "user", "text": "镜像第一句" }],
              "nodes": [{ "id": "sn1", "title": "镜像节点",
                  "body": "镜像节点正文内容足够长", "tags": ["甲"],
                  "score": 70, "layer": "L2", "created": 5500 }] },
        ], "shareGroups": [] } }),
    );
    assert!(
        r.ok() && r.body["sessions"] == 1,
        "state PUT 拆表: {}",
        r.body
    );
    let r = core.op("state.get");
    assert_eq!(
        r.body["state"]["sessions"][0]["id"], "st1",
        "state GET 读回镜像: {}",
        r.body
    );
    let r = core.call(json!({ "op": "messages.list", "sessionId": "st1" }));
    let messages = as_array(&r.body["messages"]);
    assert!(
        messages.len() == 1 && messages[0]["created"] == 5000,
        "镜像消息落表: {messages:?}"
    );
    let r = core.op_body("state.put", json!({}));
    assert!(
        r.status == 400 && r.hint().contains("缺 state"),
        "state 缺失 400: status={} hint={}",
        r.status,
        r.hint()
    );

    // SLC 回收
    let r = core.op_body("memory.rebalance", json!({ "budgetTokens": 1 }));
    assert!(
        r.ok()
            && r.body["satisfied"] == false
            && r.body["total"].as_i64().unwrap_or(0) >= 1
            && r.body["tokensAfter"].as_f64().unwrap_or(f64::MAX)
                <= r.body["tokensBefore"].as_f64().unwrap_or(0.0),
        "rebalance 极小预算如实报: total={} moved={}",
        r.body["total"],
        r.body["moved"]
    );
    let r = core.op_body("memory.rebalance", json!({}));
    assert!(
        r.ok() && r.body["satisfied"] == true && r.body["budgetTokens"] == 1000000,
        "rebalance 默认预算达标: {}",
        r.body
    );

    // 删会话级联
    let r = core.call(json!({ "op": "sessions.delete", "id": "s1" }));
    assert!(r.ok(), "删会话: {}", r.body);
    let r = core.call(json!({ "op": "messages.list", "sessionId": "s1" }));
    assert!(
        as_array(&r.body["messages"]).is_empty(),
        "删会话级联消息: {}",
        r.body
    );
}

#[test]
fn unknown_op_is_explicit_error() {
    // 旧 core 场景的前提：不认识的 op 明确回「未知 op」错误，
    // sidecar 据此映射 503 core_outdated（热更新只换 sidecar 的
    // 错配场景），不假装成功。503 映射本身在 sidecar 薄层。
    let tmp = TempDir::new("data-routes-unknown-op");
    let mut core = Core::spawn(tmp.path(), Ctx::Sidecar);

    let r = core.op("sessions.list");
    assert!(r.ok(), "已知 op 正常: {}", r.body);
    let r = core.op("sessions.list.v999");
    assert!(
        !r.ok() && contains(&r.body["error"], "未知 op"),
        "未知 op 明确报错: status={} body={}",
        r.status,
        r.body
    );
}
