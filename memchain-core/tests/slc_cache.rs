//! 忆链 SLC 缓存机制实测（由 tests/slc-test.mjs 等价迁移）：
//! 分层 / 因果预取真实计数 / 降级顺序 / 注入恒定 / 1000+ 节点
//! 延迟 / 重启与事件流重建。原 JS 起隔离 sidecar + mock 模型
//! 捕获注入量；业务逻辑全在 Rust core，这里直调对应 op
//! （sessions/messages/memory.extractSession/nodes.list/
//! state.put/memory.searchSession/memory.slc/providers.upsert/
//! chat.send/memory.rebalance），mock 模型为本地 TcpListener，
//! 重启 = 同数据目录重起 core 进程（SLC 统计在进程内归零）。

mod common;

use common::{Core, Ctx, HttpResponse, MockHttp, TempDir};
use serde_json::{json, Value};
use std::collections::HashMap;

fn layer_counts(nodes: &[Value]) -> HashMap<String, usize> {
    let mut m = HashMap::new();
    for n in nodes {
        *m.entry(n["layer"].as_str().unwrap_or_default().to_string())
            .or_insert(0) += 1;
    }
    m
}

fn assert_layers(nodes: &[Value], l1: usize, l2: usize, l3: usize, label: &str) {
    let c = layer_counts(nodes);
    assert_eq!(
        (
            c.get("L1").copied().unwrap_or(0),
            c.get("L2").copied().unwrap_or(0),
            c.get("L3").copied().unwrap_or(0)
        ),
        (l1, l2, l3),
        "{label}: counts={c:?}"
    );
}

/// 状态镜像累积器（原 JS putState 维护 sessions 数组逐个 PUT）。
struct StateMirror {
    sessions: Vec<Value>,
}
impl StateMirror {
    fn put(&mut self, core: &mut Core, sess: Value) {
        let id = sess["id"].clone();
        if let Some(slot) = self.sessions.iter_mut().find(|s| s["id"] == id) {
            *slot = sess;
        } else {
            self.sessions.push(sess);
        }
        core.op_body(
            "state.put",
            json!({ "state": {
            "sessions": self.sessions, "shareGroups": [] } }),
        );
    }
}

fn search(core: &mut Core, q: &str, limit: i64, session_id: &str) -> Vec<Value> {
    let r = core.call(json!({ "op": "memory.searchSession", "q": q,
        "limit": limit.to_string(), "sessionId": session_id }));
    r.body["results"].as_array().cloned().unwrap_or_default()
}

fn nodes_of(core: &mut Core, session_id: &str) -> Vec<Value> {
    let r = core.call(json!({ "op": "nodes.list", "sessionId": session_id }));
    r.body["nodes"].as_array().cloned().unwrap_or_default()
}

#[test]
fn slc_layering_prefetch_injection_latency_restart() {
    // mock 模型：捕获 chat 请求体，SSE 回 ok
    let mock = MockHttp::start(|_req| {
        HttpResponse::sse(
            "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"}}]}\n\ndata: [DONE]\n\n",
        )
    });
    let tmp = TempDir::new("slc-main");
    let mut core = Core::spawn(tmp.path(), Ctx::Sidecar);
    let mut mirror = StateMirror { sessions: vec![] };

    // 1) L1/L2/L3 分层：新近=L1，历史增长后旧节点渐远降级
    core.op_body(
        "sessions.create",
        json!({ "id": "s-layer", "title": "layer" }),
    );
    for i in 0..20 {
        core.call(json!({ "op": "messages.post", "sessionId": "s-layer",
            "body": { "role": "user", "text": format!("决定事项编号{i} 重要方案记录内容填充文字{i}") } }));
    }
    core.op_body("memory.extractSession", json!({ "sessionId": "s-layer" }));
    let nodes = nodes_of(&mut core, "s-layer");
    assert_layers(&nodes, 4, 8, 8, "1a 20条分层 L1=4/L2=8/L3=8");
    let former_newest = nodes.last().unwrap()["id"].as_str().unwrap().to_string();
    for i in 20..40 {
        core.call(json!({ "op": "messages.post", "sessionId": "s-layer",
            "body": { "role": "user", "text": format!("决定事项编号{i} 重要方案记录内容填充文字{i}") } }));
    }
    core.op_body("memory.extractSession", json!({ "sessionId": "s-layer" }));
    let nodes = nodes_of(&mut core, "s-layer");
    assert_layers(
        &nodes,
        4,
        8,
        28,
        "1b 40条分层 L1=4/L2=8/L3=28（旧节点降级）",
    );
    assert_eq!(
        nodes
            .iter()
            .find(|n| n["id"] == former_newest.as_str())
            .unwrap()["layer"],
        "L3",
        "1b 昔日最新节点降到 L3"
    );
    assert!(
        nodes[nodes.len() - 4..].iter().all(|n| n["layer"] == "L1")
            && nodes[nodes.len() - 12..nodes.len() - 4]
                .iter()
                .all(|n| n["layer"] == "L2"),
        "1c 最新4=L1 次新8=L2: {:?}",
        nodes[nodes.len() - 12..]
            .iter()
            .map(|n| &n["layer"])
            .collect::<Vec<_>>()
    );

    // 2) 因果预取真实命中：沿 parent 链预取、消费式计数、重复查询不刷数
    let chain: Vec<Value> = ["alphaone", "bravotwo", "charliethree", "deltafour"]
        .iter()
        .enumerate()
        .map(|(i, w)| {
            json!({
            "id": format!("c{i}"), "title": w, "body": format!("因果链节点 {w} 独特内容记录"),
            "kind": "TAG 关键点", "tags": [w], "keys": [w], "score": 80, "layer": "L2",
            "parent": if i > 0 { json!(format!("c{}", i - 1)) } else { Value::Null },
            "created": 1000 + i })
        })
        .collect();
    mirror.put(
        &mut core,
        json!({ "id": "s-chain", "title": "chain", "messages": [], "nodes": chain }),
    );
    let r = search(&mut core, "alphaone", 1, "s-chain");
    let slc = core.op("memory.slc").body;
    assert!(
        r.first().map(|x| &x["id"]) == Some(&json!("c0"))
            && slc["stats"]["prefetchAdded"] == 1
            && slc["stats"]["prefetchHits"] == 0,
        "2a 查A命中A，预取子节点B（added=1,hits=0）: stats={}",
        slc["stats"]
    );
    let r = search(&mut core, "bravotwo", 1, "s-chain");
    let slc = core.op("memory.slc").body;
    assert!(
        r.first().map(|x| &x["id"]) == Some(&json!("c1"))
            && slc["stats"]["prefetchHits"] == 1
            && slc["stats"]["prefetchHitQueries"] == 1
            && slc["stats"]["prefetchAdded"] == 3
            && slc["prefetchSize"] == 2,
        "2b 查B命中预取（hits=1，消费后预取A/C）: stats={} size={}",
        slc["stats"],
        slc["prefetchSize"]
    );
    for _ in 0..3 {
        search(&mut core, "bravotwo", 1, "s-chain");
    }
    let slc = core.op("memory.slc").body;
    assert!(
        slc["stats"]["prefetchHits"] == 1 && slc["stats"]["prefetchHitQueries"] == 1,
        "2c 重复查B×3 不重复计数（hits仍=1）: stats={}",
        slc["stats"]
    );
    let r = search(&mut core, "charliethree", 1, "s-chain");
    let slc = core.op("memory.slc").body;
    assert!(
        r.first().map(|x| &x["id"]) == Some(&json!("c2"))
            && slc["stats"]["prefetchHits"] == 2
            && slc["stats"]["prefetchAdded"] == 5
            && slc["prefetchHitRate"] == 0.4,
        "2d 查C命中预取（hits=2/added=5，命中率0.4）: stats={} rate={}",
        slc["stats"],
        slc["prefetchHitRate"]
    );

    // 4) 注入恒定：历史 10/200/1200 节点，mock 捕获单次注入记忆字数
    core.op_body(
        "providers.upsert",
        json!({ "id": "mock",
        "baseUrl": format!("{}/v1", mock.base), "models": ["m"], "custom": true }),
    );
    let injected_chars = |core: &mut Core, session_id: &str, q: &str| -> usize {
        mock.clear();
        let r = core.op_body(
            "chat.send",
            json!({
            "providerId": "mock", "model": "m", "sessionId": session_id,
            "messages": [{ "role": "user", "content": q }] }),
        );
        assert!(r.ok(), "chat.send 应成功: {}", r.body);
        let reqs = mock.take_requests();
        let payload = reqs.first().map(|r| r.json()).unwrap_or(Value::Null);
        payload["messages"]
            .as_array()
            .and_then(|ms| ms.iter().find(|m| m["role"] == "system"))
            .and_then(|m| m["content"].as_str())
            // JS .length 是 UTF-16 码元数，同口径
            .map(|s| s.encode_utf16().count())
            .unwrap_or(0)
    };
    let seed_nodes = |prefix: &str, n: usize| -> Vec<Value> {
        (0..n)
            .map(|i| {
                json!({
            "id": format!("{prefix}{i}"), "title": format!("主题{}", i % 50),
            "body": format!("injectkw 主题{} 记忆节点编号{i} 预算方案结论记录细节填充", i % 50),
            "kind": if i % 3 != 0 { "RAG 语义点" } else { "TAG 关键点" },
            "tags": [format!("主题{}", i % 50)], "keys": [], "score": 50, "layer": "L2",
            "parent": if i > 0 { json!(format!("{prefix}{}", i - 1)) } else { Value::Null },
            "created": 10000 + i })
            })
            .collect()
    };
    mirror.put(
        &mut core,
        json!({ "id": "s-inj10", "title": "inj10", "messages": [],
        "nodes": seed_nodes("a", 10) }),
    );
    mirror.put(
        &mut core,
        json!({ "id": "s-inj200", "title": "inj200", "messages": [],
        "nodes": seed_nodes("b", 200) }),
    );
    let many: Vec<Value> = seed_nodes("m", 1200)
        .into_iter()
        .enumerate()
        .map(|(i, mut n)| {
            n["layer"] = json!(if i >= 1196 {
                "L1"
            } else if i >= 1188 {
                "L2"
            } else {
                "L3"
            });
            n
        })
        .collect();
    mirror.put(
        &mut core,
        json!({ "id": "s-many", "title": "many", "messages": [], "nodes": many }),
    );
    let inj10 = injected_chars(&mut core, "s-inj10", "injectkw 预算方案");
    let inj200 = injected_chars(&mut core, "s-inj200", "injectkw 预算方案");

    // 5) 1200 节点检索延迟（首查冷缓存 + 99 次热查）
    let mut lat = Vec::new();
    let mut cold = 0.0;
    for i in 0..100 {
        let t0 = std::time::Instant::now();
        search(&mut core, &format!("主题{} 预算方案", i % 50), 8, "s-many");
        let ms = t0.elapsed().as_secs_f64() * 1000.0;
        if i == 0 {
            cold = ms;
        } else {
            lat.push(ms);
        }
    }
    lat.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let mean = lat.iter().sum::<f64>() / lat.len() as f64;
    let p95 = lat[(lat.len() as f64 * 0.95) as usize];
    eprintln!("DATA 1200节点检索 cold={cold:.1}ms warmMean={mean:.2}ms P95={p95:.2}ms max={:.2}ms (n=99热查)",
        lat.last().unwrap());
    assert!(p95 < 200.0, "5 1200节点检索延迟 P95<200ms: p95={p95:.2}");

    let inj1200 = injected_chars(&mut core, "s-many", "injectkw 预算方案");
    assert!(inj1200 <= 4100 && inj1200 as f64 <= inj10 as f64 * 1.5 + 200.0,
        "4a 注入量不随历史线性增长（10/200/1200节点）: 10节点={inj10}字 200节点={inj200}字 1200节点={inj1200}字");
    let long_nodes: Vec<Value> = (0..5)
        .map(|i| {
            json!({
        "id": format!("long{i}"), "title": "longkw",
        "body": format!("longkw 编号{i} {}", "长".repeat(3000)),
        "kind": "TAG 关键点", "tags": ["longkw"], "keys": ["longkw"], "score": 90,
        "layer": "L1", "parent": null, "created": 20000 + i })
        })
        .collect();
    mirror.put(
        &mut core,
        json!({ "id": "s-long", "title": "long", "messages": [], "nodes": long_nodes.clone() }),
    );
    let inj_long = injected_chars(&mut core, "s-long", "longkw");
    let mut long_l3 = long_nodes[0].clone();
    long_l3["id"] = json!("longL3");
    long_l3["layer"] = json!("L3");
    mirror.put(
        &mut core,
        json!({ "id": "s-long3", "title": "long3", "messages": [], "nodes": [long_l3] }),
    );
    let inj_long3 = injected_chars(&mut core, "s-long3", "longkw");
    assert!(inj_long <= 4100 && inj_long3 <= 200,
        "4b 超长body按层截断（5×L1×3000字 / 1×L3×3000字）: L1组注入={inj_long}字 L3单条注入={inj_long3}字");

    // 6) 重启一致性快照
    let slc_before = core.op("memory.slc").body;
    let search_before: Vec<String> = search(&mut core, "alphaone", 3, "s-chain")
        .iter()
        .map(|x| {
            format!(
                "{}:{}",
                x["id"].as_str().unwrap_or_default(),
                x["layer"].as_str().unwrap_or_default()
            )
        })
        .collect();
    let mut layer_bodies_before: Vec<String> = nodes_of(&mut core, "s-layer")
        .iter()
        .map(|n| n["body"].as_str().unwrap_or_default().to_string())
        .collect();
    layer_bodies_before.sort();
    drop(core);

    // 重启：分层/检索一致（预取缓存清空、统计归零）
    let mut core = Core::spawn(tmp.path(), Ctx::Sidecar);
    let slc_after = core.op("memory.slc").body;
    let search_after: Vec<String> = search(&mut core, "alphaone", 3, "s-chain")
        .iter()
        .map(|x| {
            format!(
                "{}:{}",
                x["id"].as_str().unwrap_or_default(),
                x["layer"].as_str().unwrap_or_default()
            )
        })
        .collect();
    assert!(slc_after["layers"] == slc_before["layers"] && search_after == search_before
        && slc_after["prefetchSize"] == 0 && slc_after["stats"]["queries"] == 0,
        "6a 重启后分层/检索一致（预取缓存清空、统计归零）: layers={} search={search_after:?} prefetchSize={}",
        slc_after["layers"], slc_after["prefetchSize"]);
    drop(core);

    // 删节点缓存、留事件流（messages）→ 重启 extract 重建
    {
        let db = rusqlite::Connection::open(tmp.join("memchain.db")).unwrap();
        db.execute("DELETE FROM nodes WHERE session_id='s-layer'", [])
            .unwrap();
    }
    let mut core = Core::spawn(tmp.path(), Ctx::Sidecar);
    core.op_body("memory.extractSession", json!({ "sessionId": "s-layer" }));
    let nodes = nodes_of(&mut core, "s-layer");
    let mut bodies: Vec<String> = nodes
        .iter()
        .map(|n| n["body"].as_str().unwrap_or_default().to_string())
        .collect();
    bodies.sort();
    assert_eq!(nodes.len(), 40, "6b 重建节点数");
    assert_layers(&nodes, 4, 8, 28, "6b 删节点后从消息事件流重建分层");
    assert_eq!(bodies, layer_bodies_before, "6b 重建正文一致");
}

// ---------- 降级实例：3) 预算收紧顺序 ----------
#[test]
fn slc_rebalance_phase_order() {
    let tmp = TempDir::new("slc-rebalance");
    let mut core = Core::spawn(tmp.path(), Ctx::Sidecar);
    let mut reb_nodes = Vec::new();
    for i in 0..10 {
        reb_nodes.push(json!({ "id": format!("rag{i}"), "title": format!("r{i}"),
            "body": "语义片段".repeat(25), "kind": "RAG 语义点", "tags": [], "keys": [],
            "score": 30, "layer": "L2", "parent": null, "created": 4000 + i }));
    }
    for i in 0..10 {
        reb_nodes.push(
            json!({ "id": format!("tagl1-{i}"), "title": format!("u{i}"),
            "body": "关键原文".repeat(25), "kind": "TAG 关键点", "tags": [], "keys": [],
            "score": 90, "layer": "L1", "parent": null, "created": 5000 + i }),
        );
    }
    for i in 0..10 {
        reb_nodes.push(
            json!({ "id": format!("tagl2-{i}"), "title": format!("t{i}"),
            "body": "关键摘要".repeat(25), "kind": "TAG 关键点", "tags": [], "keys": [],
            "score": 90, "layer": "L2", "parent": null, "created": 6000 + i }),
        );
    }
    for i in 0..5 {
        reb_nodes.push(
            json!({ "id": format!("tagl3-{i}"), "title": format!("v{i}"),
            "body": "关键索引".repeat(25), "kind": "TAG 关键点", "tags": [], "keys": [],
            "score": 90, "layer": "L3", "parent": null, "created": 3000 + i }),
        );
    }
    let reb_state = json!({ "id": "s-reb", "title": "reb", "messages": [], "nodes": reb_nodes });
    let put_reb = |core: &mut Core| {
        core.op_body(
            "state.put",
            json!({ "state": {
            "sessions": [reb_state.clone()], "shareGroups": [] } }),
        );
    };
    let phases = |reb: &Value| -> Vec<i64> {
        reb["actions"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["phase"].as_i64().unwrap_or_default())
            .collect()
    };
    put_reb(&mut core);

    let reb = core
        .op_body("memory.rebalance", json!({ "budgetTokens": 1400 }))
        .body;
    assert!(
        reb["tokensBefore"] == 1535
            && phases(&reb) == vec![1; 8]
            && reb["moved"]["ragCleared"] == 8
            && reb["satisfied"] == true,
        "3a 预算1535→1400 只清RAG（相位1×8）: before={} after={} phases={:?} moved={}",
        reb["tokensBefore"],
        reb["tokensAfter"],
        phases(&reb),
        reb["moved"]
    );

    let reb = core
        .op_body("memory.rebalance", json!({ "budgetTokens": 1000 }))
        .body;
    let rn = nodes_of(&mut core, "s-reb");
    let tagl1: Vec<&Value> = rn
        .iter()
        .filter(|n| n["id"].as_str().unwrap().starts_with("tagl1-"))
        .collect();
    assert!(
        phases(&reb) == vec![1, 1, 2, 2, 2, 2, 2]
            && tagl1[..5].iter().all(|n| n["layer"] == "L2")
            && tagl1[5..].iter().all(|n| n["layer"] == "L1")
            && rn
                .iter()
                .filter(|n| n["id"].as_str().unwrap().starts_with("tagl2-"))
                .all(|n| n["layer"] == "L2"),
        "3b →1000 清完RAG后L1远端压L2（相位1×2+2×5，不动L2）: after={} phases={:?}",
        reb["tokensAfter"],
        phases(&reb)
    );

    let reb = core
        .op_body("memory.rebalance", json!({ "budgetTokens": 500 }))
        .body;
    assert!(
        phases(&reb) == vec![2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3] && reb["satisfied"] == true,
        "3c →500 压完L1才压L2（相位2×5+3×6）: after={} phases={:?} moved={}",
        reb["tokensAfter"],
        phases(&reb),
        reb["moved"]
    );

    let reb = core
        .op_body("memory.rebalance", json!({ "budgetTokens": 10 }))
        .body;
    let rn = nodes_of(&mut core, "s-reb");
    assert!(
        reb["satisfied"] == false && rn.len() == 35 && rn.iter().all(|n| n["layer"] == "L3"),
        "3d →10 三相位耗尽如实satisfied=false，节点不删（35个全在L3）: after={} nodes={}",
        reb["tokensAfter"],
        rn.len()
    );

    // 状态同步恢复层级后单次大收紧：相位单调
    put_reb(&mut core);
    let reb = core
        .op_body("memory.rebalance", json!({ "budgetTokens": 500 }))
        .body;
    let ph = phases(&reb);
    let expect: Vec<i64> = [vec![1; 10], vec![2; 10], vec![3; 6]].concat();
    assert!(
        ph.windows(2).all(|w| w[1] >= w[0]) && ph == expect,
        "3e 单次收紧1535→500 相位单调（1×10→2×10→3×6）: before={} after={} phases={ph:?}",
        reb["tokensBefore"],
        reb["tokensAfter"]
    );
}
