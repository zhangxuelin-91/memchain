//! 记错本检索（由 tests/mistake-book.mjs 等价迁移）：纠正写入 /
//! 旧错误拦截 / 纠正优先 / 搜索删除 + 数据集拦截率与纠正命中率。
//! 原 JS 经隔离 sidecar HTTP；业务逻辑全在 Rust core，这里直调
//! 对应 op（sessions/messages/memory.extractSession/nodes.list/
//! nodes.patch/memory.semanticEdit/mistakes.*/memory.searchSession）。

mod common;

use common::{Core, Ctx, TempDir};
use serde_json::{json, Value};

fn nodes_of(core: &mut Core, session_id: &str) -> Vec<Value> {
    let r = core.call(json!({ "op": "nodes.list", "sessionId": session_id }));
    r.body["nodes"].as_array().cloned().unwrap_or_default()
}

fn search(core: &mut Core, q: &str, session_id: Option<&str>, limit: i64) -> Vec<Value> {
    let mut req = json!({ "op": "memory.searchSession", "q": q, "limit": limit.to_string() });
    if let Some(sid) = session_id {
        req["sessionId"] = json!(sid);
    }
    core.call(req).body["results"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

#[test]
fn mistake_book_correction_and_blocking() {
    let tmp = TempDir::new("mistake-book");
    let mut core = Core::spawn(tmp.path(), Ctx::Sidecar);

    // 数据集：20 条事实先记错值，再逐条纠正（手动修改 10 + 语义修改 5 + 否定记入 5）
    core.op_body(
        "sessions.create",
        json!({ "id": "mb", "title": "记错本测试" }),
    );
    let facts: Vec<(String, i64, i64)> = (0..20)
        .map(|i| (format!("青岚项目{i}组"), 2000 + i * 10, 3000 + i * 10))
        .collect();
    for (name, wrong, _) in &facts {
        core.call(json!({ "op": "messages.post", "sessionId": "mb",
            "body": { "role": "user",
                "text": format!("决定{name}的预算是{wrong}元，负责人按原计划推进，截止日期不变。") } }));
    }
    core.op_body("memory.extractSession", json!({ "sessionId": "mb" }));
    let nodes = nodes_of(&mut core, "mb");
    assert!(nodes.len() >= 20, "初始节点生成: nodes={}", nodes.len());
    let node_of = |name: &str| {
        nodes
            .iter()
            .find(|n| n["body"].as_str().unwrap_or_default().contains(name))
            .unwrap_or_else(|| panic!("找到节点{name}"))
            .clone()
    };

    for (i, (name, wrong, right)) in facts.iter().enumerate() {
        let n = node_of(name);
        let body = n["body"].as_str().unwrap().to_string();
        if i < 10 {
            // 手动修改纠正
            let r = core.call(json!({ "op": "nodes.patch", "id": n["id"],
                "body": { "body": body.replace(&wrong.to_string(), &right.to_string()) } }));
            if i == 0 {
                assert!(
                    !r.body["mistake"].is_null(),
                    "手动修改自动记入记错本: {}",
                    r.body
                );
            }
        } else if i < 15 {
            // 语义修改（本地规则）纠正
            let r = core.op_body(
                "memory.semanticEdit",
                json!({
                "nodeId": n["id"], "sessionId": "mb",
                "instruction": format!("把{wrong}元改成{right}元") }),
            );
            if i == 10 {
                assert!(
                    r.ok() && !r.body["mistake"].is_null(),
                    "语义修改推翻旧内容记入记错本: {}",
                    r.body
                );
            }
        } else {
            // 用户否定 + 给纠正
            let r = core.op_body(
                "mistakes.create",
                json!({
                "nodeId": n["id"], "wrong": body,
                "correct": body.replace(&wrong.to_string(), &right.to_string()),
                "source": "用户否定" }),
            );
            if i == 15 {
                assert!(
                    !r.body["mistake"].is_null(),
                    "否定记入记错本并同步节点: {}",
                    r.body
                );
            }
        }
    }
    // 纯补充不记错
    let before = core.call(json!({ "op": "mistakes.list", "q": "" })).body["total"]
        .as_i64()
        .unwrap();
    let n0 = node_of(&facts[0].0);
    core.op_body(
        "memory.semanticEdit",
        json!({
        "nodeId": n0["id"], "sessionId": "mb", "instruction": "补充：已同步给全组" }),
    );
    let after = core.call(json!({ "op": "mistakes.list", "q": "" })).body["total"]
        .as_i64()
        .unwrap();
    assert_eq!(
        after, before,
        "纯补充不误记错: before={before} after={after}"
    );
    assert_eq!(after, 20, "记错本共 20 条: total={after}");

    // 另放含旧错误值的干扰节点（别处抄错的记录），检索应拦截降权
    core.op_body(
        "sessions.create",
        json!({ "id": "mb2", "title": "抄错记录" }),
    );
    for (name, wrong, _) in &facts[..5] {
        core.call(json!({ "op": "messages.post", "sessionId": "mb2",
            "body": { "role": "assistant",
                "text": format!("备忘：{name}的预算是{wrong}元（旧抄录），后续再核对。") } }));
    }
    core.op_body("memory.extractSession", json!({ "sessionId": "mb2" }));

    // 用旧错误说法查询：纠正版应居首、旧值不出现在 Top1、带 correction 标注
    let (mut corr_top, mut annotated) = (0, 0);
    for (name, wrong, right) in &facts {
        let r = search(
            &mut core,
            &format!("{name}预算是{wrong}元吗"),
            Some("mb"),
            5,
        );
        if let Some(top) = r.first() {
            let body = top["body"].as_str().unwrap_or_default();
            if body.contains(&right.to_string()) && !body.contains(&wrong.to_string()) {
                corr_top += 1;
            }
            if !top["correction"].is_null() {
                annotated += 1;
            }
        }
    }
    assert_eq!(
        corr_top, 20,
        "纠正命中率 Top1=纠正版: corrTop={corr_top}/20"
    );
    assert!(
        annotated >= 15,
        "纠正标注 correction: annotated={annotated}/20"
    );
    // 全局查（含抄错会话）：旧错误节点不得居首
    let mut blocked = 0;
    for (name, wrong, _) in &facts[..5] {
        let r = search(&mut core, &format!("{name}预算{wrong}元"), None, 5);
        if let Some(top) = r.first() {
            if !top["body"]
                .as_str()
                .unwrap_or_default()
                .contains(&wrong.to_string())
            {
                blocked += 1;
            }
        }
    }
    assert_eq!(blocked, 5, "记错拦截率 旧错误不居首: blocked={blocked}/5");
    // 正常查纠正值仍命中
    let r = search(&mut core, &format!("{}预算多少", facts[3].0), Some("mb"), 3);
    assert!(
        r.first()
            .and_then(|x| x["body"].as_str())
            .unwrap_or_default()
            .contains(&facts[3].2.to_string()),
        "正常查询仍命中纠正版: {r:?}"
    );

    // 记错本搜索/删除
    let found = core
        .call(json!({ "op": "mistakes.list", "q": facts[7].1.to_string() }))
        .body;
    assert!(
        found["total"].as_i64().unwrap() >= 1
            && found["mistakes"][0]["wrong"]
                .as_str()
                .unwrap()
                .contains(&facts[7].1.to_string())
            && found["mistakes"][0]["correct"]
                .as_str()
                .unwrap()
                .contains(&facts[7].2.to_string()),
        "搜索记错本查到错误与纠正: total={}",
        found["total"]
    );
    let del_id = found["mistakes"][0]["id"].clone();
    let del = core.call(json!({ "op": "mistakes.delete", "id": del_id }));
    let after_del = core.call(json!({ "op": "mistakes.list", "q": "" })).body;
    assert!(
        del.body["deleted"] == 1 && after_del["total"] == 19,
        "删除记错条目: total={}",
        after_del["total"]
    );
    eprintln!("记错本: 纠正命中 {corr_top}/20 · 拦截 {blocked}/5");
}
