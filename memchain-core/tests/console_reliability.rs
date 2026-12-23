//! 链式控制台可靠性（由 tests/console-reliability.mjs 等价迁移）：
//! 节点总结覆盖率/突破识别/重复率 + 语义修改（mock 模型/本地规则）。
//! 原 JS 经隔离 sidecar + mock OpenAI 兼容服务；业务逻辑全在
//! Rust core，这里直调对应 op，mock 模型为本地 TcpListener。

mod common;

use common::{Core, Ctx, HttpResponse, MockHttp, TempDir};
use serde_json::{json, Value};

/// mock 模型：从语义修改 prompt 里抽当前节点内容与修改指令，
/// 按「把X改成Y」「补充：…」生成新正文（与原 JS mock 同口径）。
fn mock_semantic_edit(req_body: &Value) -> HttpResponse {
    let user = req_body["messages"]
        .as_array()
        .and_then(|ms| ms.last())
        .and_then(|m| m["content"].as_str())
        .unwrap_or_default();
    let after = |marker: &str| -> &str {
        user.split(marker)
            .nth(1)
            .unwrap_or_default()
            .split('\n')
            .next()
            .unwrap_or_default()
    };
    let body = after("当前节点内容：");
    let ins = after("修改指令：");
    let mut out = body.to_string();
    if let Some(rest) = ins.strip_prefix('把') {
        if let Some((from, tail)) = rest.split_once("改成") {
            let to = tail.split('。').next().unwrap_or_default();
            out = out.replace(from.trim(), to.trim());
        }
    }
    for marker in ["补充", "加上"] {
        if let Some(pos) = ins.find(marker) {
            let add = ins[pos + marker.len()..].trim_start_matches([':', '：', ' ']);
            if !add.is_empty() {
                if !out.ends_with('。') {
                    out.push('。');
                }
                out.push_str(add);
                out.push('。');
            }
            break;
        }
    }
    HttpResponse::json(json!({ "choices": [{ "message": { "content":
        json!({ "title": out.chars().take(24).collect::<String>(), "body": out,
                "tags": ["语义修改"], "breakthrough": ins.contains("突破") }).to_string() } }] }))
}

#[test]
fn console_extract_coverage_and_semantic_edit() {
    let mock = MockHttp::start(|req| mock_semantic_edit(&req.json()));
    let tmp = TempDir::new("console-reliability");
    let mut core = Core::spawn(tmp.path(), Ctx::Sidecar);

    // 数据集：关键事实(多句,关键信息在后句) / 突破 / 重复 / 闲聊
    struct Fact {
        text: String,
        keys: Vec<String>,
    }
    let mut facts: Vec<Fact> = (0..20).map(|i| Fact {
        text: format!("先聊聊背景情况说明一下。决定项目{i}的预算是{}元，负责人是成员{i}号。后续按计划推进即可。", 1000 + i * 100),
        keys: vec![format!("项目{i}"), format!("{}元", 1000 + i * 100), format!("成员{i}号")],
    }).collect();
    for i in 0..10 {
        facts.push(Fact {
            text: format!(
                "排查了很久没有头绪。终于找到根因，模块{i}的瓶颈是缓存未失效，修复后验证通过。"
            ),
            keys: vec![format!("模块{i}"), "缓存未失效".into()],
        });
    }
    let dup = Fact {
        text: "决定例会时间改为每周三下午三点，地点在二号楼会议室，全员必须参加。".into(),
        keys: vec!["每周三".into(), "二号楼".into()],
    };
    core.op_body("sessions.create", json!({ "id": "rel", "title": "可靠性" }));
    let mut msgs: Vec<(&str, &str)> = facts.iter().map(|f| ("user", f.text.as_str())).collect();
    msgs.push(("user", &dup.text));
    msgs.push(("assistant", &dup.text));
    msgs.push(("user", &dup.text));
    msgs.push(("user", "好的"));
    msgs.push(("assistant", "收到"));
    msgs.push(("user", "嗯"));
    let msg_count = msgs.len();
    for (role, text) in &msgs {
        core.call(json!({ "op": "messages.post", "sessionId": "rel",
            "body": { "role": role, "text": text } }));
    }
    core.op_body("memory.extractSession", json!({ "sessionId": "rel" }));
    let r = core.call(json!({ "op": "nodes.list", "sessionId": "rel" }));
    let nodes = r.body["nodes"].as_array().cloned().unwrap_or_default();
    let all_body = nodes
        .iter()
        .map(|n| n["body"].as_str().unwrap_or_default())
        .collect::<Vec<_>>()
        .join("\n");
    let all_facts: Vec<&Fact> = facts.iter().chain([&dup]).collect();
    let key_total: usize = all_facts.iter().map(|f| f.keys.len()).sum();
    let key_hit: usize = all_facts
        .iter()
        .map(|f| {
            f.keys
                .iter()
                .filter(|k| all_body.contains(k.as_str()))
                .count()
        })
        .sum();
    let coverage = key_hit as f64 / key_total as f64;
    let break_nodes: Vec<&Value> = nodes
        .iter()
        .filter(|n| n["kind"].as_str().unwrap_or_default().contains("突破"))
        .collect();
    let break_recall = break_nodes.len() as f64 / 10.0;
    let dup_count = nodes
        .iter()
        .filter(|n| n["body"].as_str().unwrap_or_default().contains("每周三"))
        .count();
    eprintln!("METRIC coverage={:.1}% ({key_hit}/{key_total}) breakthroughRecall={:.0}% ({}/10) dupNodes={dup_count} nodes={}/{msg_count}msgs",
        coverage * 100.0, break_recall * 100.0, break_nodes.len(), nodes.len());
    assert!(coverage >= 0.95, "关键信息覆盖率>=95%: {coverage}");
    assert!(break_recall >= 0.9, "突破识别率>=90%: {break_recall}");
    assert_eq!(dup_count, 1, "重复节点只建1个");
    assert!(nodes.len() <= 31, "闲聊不建节点: nodes={}", nodes.len());
    assert!(
        nodes.windows(2).all(|w| w[1]["parent"] == w[0]["id"]),
        "因果链串联(parent链)"
    );
    assert!(
        break_nodes.iter().all(|n| {
            // nodes.list 的 tags 为 JSON 字符串（与原 JS JSON.parse 同口径）
            let tags: Value =
                serde_json::from_str(n["tags"].as_str().unwrap_or("[]")).unwrap_or(Value::Null);
            tags.as_array()
                .is_some_and(|t| t.iter().any(|x| x == "突破"))
        }),
        "突破节点带突破标签"
    );

    // 语义修改：本地规则
    let target = nodes
        .iter()
        .find(|n| n["body"].as_str().unwrap_or_default().contains("1000元"))
        .expect("找到 1000元 节点")
        .clone();
    let search = |core: &mut Core, q: &str| -> Vec<Value> {
        core.call(json!({ "op": "memory.searchSession", "q": q, "sessionId": "rel" }))
            .body["results"]
            .as_array()
            .cloned()
            .unwrap_or_default()
    };
    let r = core.op_body(
        "memory.semanticEdit",
        json!({
        "nodeId": target["id"], "instruction": "把1000元改成3000元" }),
    );
    assert!(
        r.ok()
            && r.body["engine"] == "local-rules"
            && r.body["node"]["body"]
                .as_str()
                .unwrap_or_default()
                .contains("3000元"),
        "本地规则语义修改: {}",
        r.body
    );
    let s = search(&mut core, "项目0预算3000元");
    assert!(
        s.iter()
            .any(|x| x["body"].as_str().unwrap_or_default().contains("3000元")),
        "修改后检索命中新内容"
    );
    // 语义修改：mock 大模型
    core.op_body(
        "providers.upsert",
        json!({ "id": "mock",
        "baseUrl": format!("{}/v1", mock.base), "models": ["mock-1"],
        "apiKey": "test-key", "custom": true }),
    );
    let r = core.op_body(
        "memory.semanticEdit",
        json!({
        "nodeId": target["id"], "slot": "mock / mock-1",
        "instruction": "把3000元改成4500元，补充：已验证通过" }),
    );
    assert!(
        r.ok()
            && r.body["engine"] == "model"
            && r.body["node"]["body"]
                .as_str()
                .unwrap_or_default()
                .contains("4500元")
            && r.body["node"]["body"]
                .as_str()
                .unwrap_or_default()
                .contains("已验证通过"),
        "大模型语义修改(mock): {}",
        r.body
    );
    let s = search(&mut core, "4500元验证通过");
    assert!(
        s.iter()
            .any(|x| x["body"].as_str().unwrap_or_default().contains("4500元")),
        "模型修改后检索同步"
    );
    let r = core.op_body(
        "memory.semanticEdit",
        json!({
        "nodeId": target["id"], "instruction": "随便说点什么" }),
    );
    assert!(
        !r.ok() && r.hint().contains("本地规则"),
        "听不懂如实报错不假装: {}",
        r.hint()
    );
}
