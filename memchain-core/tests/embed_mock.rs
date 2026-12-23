//! 真 embedding 接口验证（由 tests/embed-mock-test.mjs 等价
//! 迁移，本地 mock，无真实密钥）：
//! 1) 配置 MEMCHAIN_EMBEDDING_PROVIDER/MODEL + 提供商后，检索
//!    走 OpenAI 兼容 /embeddings，结果 vecSrc 由 local 变
//!    remote，mock 收到正确的 model/input/Authorization。
//! 2) 提供商未添加时降级本地并在 embedHint 平实说明；
//! 3) 未配置时纯本地、无报错提示。
//! 原 JS 经隔离 sidecar HTTP 打路由（providers/state/search），
//! 业务逻辑全在 Rust core，这里直调对应 op（providers.upsert /
//! state.put / memory.searchSession），embedding 配置经
//! spawn_env 传 env，mock embeddings 用 common MockHttp。
//! 与原 JS 的一处口径差：core 同步真调 /embeddings（原 sidecar
//! 首查后台填充、二查才 remote），故首查即可 remote；断言仍按
//! 原样查二查 vecSrc=remote，首查只断言有结果且命中不阻塞。

mod common;

use common::{now_ms, Core, Ctx, HttpResponse, MockHttp, TempDir};
use serde_json::{json, Value};

/// mock /embeddings：字符桶哈希向量，形状与 OpenAI 兼容接口
/// 一致（原 JS charCodeAt % 32；此处 Unicode 码点 % 32，
/// 本用例文本均为 BMP 字符，两者一致）。
fn mock_embeddings() -> MockHttp {
    MockHttp::start(|req| {
        let body = req.json();
        let data: Vec<Value> = body["input"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .enumerate()
            .map(|(index, text)| {
                let mut v = vec![0u64; 32];
                for ch in text.as_str().unwrap_or_default().chars() {
                    v[(ch as u32 % 32) as usize] += 1;
                }
                json!({ "index": index, "embedding": v })
            })
            .collect();
        HttpResponse::json(json!({ "data": data }))
    })
}

/// 灌两条节点（原 JS seed：PUT /api/state 全量状态镜像）。
fn seed(core: &mut Core) {
    let now = now_ms();
    let nodes = json!([
        { "id": "n1", "title": "青岚计划预算",
          "body": "青岚计划的预算是三千五百元。团队确认后记录在案。",
          "kind": "TAG 关键点", "tags": [], "keys": [], "layer": "L1",
          "parent": null, "created": now },
        { "id": "n2", "title": "雾桥项目负责人",
          "body": "雾桥项目的负责人是陈晓峰。后续工作围绕负责人展开。",
          "kind": "RAG 语义点", "tags": [], "keys": [], "layer": "L1",
          "parent": null, "created": now },
    ]);
    let r = core.op_body(
        "state.put",
        json!({ "state": { "sessions": [{
            "id": "s1", "title": "测试", "created": now, "updated": now,
            "messages": [], "nodes": nodes }] } }),
    );
    r.expect_ok();
}

/// 全局检索（原 JS GET /api/memory/search?q&limit=5，不带
/// sessionId；limit 以字符串转发，与 sidecar query 口径一致）。
fn search(core: &mut Core, q: &str) -> Vec<Value> {
    let r = core.call(json!({ "op": "memory.searchSession", "q": q, "limit": "5" }));
    r.body["results"].as_array().cloned().unwrap_or_default()
}

fn ids(results: &[Value]) -> Vec<&str> {
    results
        .iter()
        .map(|x| x["id"].as_str().unwrap_or_default())
        .collect()
}

// 场景 1：配置齐全 → 真向量
#[test]
fn embed_remote_vectors_via_mock_provider() {
    let mock = mock_embeddings();
    let tmp = TempDir::new("embed-remote");
    let mut core = Core::spawn_env(
        tmp.path(),
        Ctx::Sidecar,
        &[
            ("MEMCHAIN_EMBEDDING_PROVIDER", "mock"),
            ("MEMCHAIN_EMBEDDING_MODEL", "mock-embed"),
        ],
    );
    let r = core.op_body(
        "providers.upsert",
        json!({ "id": "mock", "name": "Mock",
            "baseUrl": format!("{}/v1", mock.base),
            "models": ["mock-embed"], "apiKey": "test-key-123" }),
    );
    r.expect_ok();
    seed(&mut core);

    let first = search(&mut core, "青岚计划的经费额度");
    assert!(
        !first.is_empty() && first[0]["id"] == "n1",
        "首查有结果且不阻塞: {:?}",
        ids(&first)
    );
    let second = search(&mut core, "青岚计划的经费额度");
    assert_eq!(
        second.first().map(|x| &x["vecSrc"]),
        Some(&json!("remote")),
        "二查 vecSrc=remote: {:?}",
        second.first()
    );

    let calls = mock.take_requests();
    assert!(
        !calls.is_empty() && calls.iter().all(|c| c.path == "/v1/embeddings"),
        "mock 收到 /v1/embeddings: {:?}",
        calls.iter().map(|c| &c.path).collect::<Vec<_>>()
    );
    assert!(
        calls.iter().all(|c| {
            c.json()["model"] == "mock-embed"
                && c.header("authorization") == Some("Bearer test-key-123")
        }),
        "mock 收到 model 与 Bearer 密钥: {:?}",
        calls
            .iter()
            .map(|c| (c.json()["model"].clone(), c.header("authorization")))
            .collect::<Vec<_>>()
    );
    let batch_sizes: Vec<usize> = calls
        .iter()
        .map(|c| c.json()["input"].as_array().map_or(0, |a| a.len()))
        .collect();
    assert!(
        batch_sizes.iter().any(|&n| n >= 3),
        "mock 收到批量 input（查询+节点）: {batch_sizes:?}"
    );
}

// 场景 2：配置了但提供商没添加 → 降级本地 + 平实提示，不假装通
#[test]
fn embed_provider_not_added_degrades_to_local_with_hint() {
    let tmp = TempDir::new("embed-degraded");
    let mut core = Core::spawn_env(
        tmp.path(),
        Ctx::Sidecar,
        &[
            ("MEMCHAIN_EMBEDDING_PROVIDER", "nope"),
            ("MEMCHAIN_EMBEDDING_MODEL", "mock-embed"),
        ],
    );
    seed(&mut core);
    search(&mut core, "青岚计划的经费额度");
    let degraded = search(&mut core, "青岚计划的经费额度");
    assert_eq!(
        degraded.first().map(|x| &x["vecSrc"]),
        Some(&json!("local")),
        "提供商未添加时 vecSrc=local: {:?}",
        degraded.first()
    );
    let hint = degraded
        .first()
        .and_then(|x| x["embedHint"].as_str())
        .unwrap_or_default();
    assert!(
        hint.contains("未配置") || hint.contains("降级"),
        "embedHint 平实说明降级: {hint}"
    );
}

// 场景 3：未配置 embedding → 纯本地，无报错提示
#[test]
fn embed_unconfigured_stays_local_without_hint() {
    let tmp = TempDir::new("embed-local");
    let mut core = Core::spawn(tmp.path(), Ctx::Sidecar);
    seed(&mut core);
    let local = search(&mut core, "之前定的经费额度是三千开头的那个项目叫什么");
    assert!(
        local.first().map(|x| &x["vecSrc"]) == Some(&json!("local"))
            && local.first().map(|x| &x["id"]) == Some(&json!("n1")),
        "未配置时 vecSrc=local 且反查命中: {:?}",
        local
            .iter()
            .map(|x| (x["id"].clone(), x["vecSrc"].clone()))
            .collect::<Vec<_>>()
    );
    assert!(
        local
            .first()
            .map(|x| x["embedHint"].is_null())
            .unwrap_or(true),
        "未配置时无 embedHint: {:?}",
        local.first()
    );
}
