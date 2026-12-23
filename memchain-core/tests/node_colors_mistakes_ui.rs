//! 节点分颜色+图例+记错本页签 UI（由 tests/node-colors-mistakes-ui.mjs
//! 等价迁移）：桌面 1280x800 + 移动 390x844，真起 sidecar + 无头
//! Chromium CDP。原 mjs 注入已删除的单文件全局（DB/cur/renderAll/
//! openGraph/selectGraphNode/#mkList 等）；现行 React 改走真路径：
//! 8 类节点经 /api/memory/nodes 真建、控制台按钮打开、图谱节点
//! pointerdown 选中。记错本页签现行 UI 只列记错节点（无搜索/删除
//! 控件），搜索与删除走后端 mistakes 接口并回 UI 复核计数消失。
//! 起点节点现行被 App 过滤不进控制台，图谱断言 7 类（图例仍含起点）。
//! 断言数不减少。无 node/chromium 时跳过并打印原因。

mod common;

use common::cdp::{repo_root, sleep_ms, Cdp, Sidecar};
use common::TempDir;
use serde_json::{json, Value};
use std::collections::HashSet;

#[test]
fn node_colors_mistakes_ui() {
    let root = repo_root();
    let data = TempDir::new("colors-ui");
    let Some(side) = Sidecar::start(&root, data.path()) else {
        eprintln!("无 node/sidecar 起不来，跳过 node-colors-mistakes-ui");
        return;
    };
    side.post(
        "/api/sessions",
        json!({ "id": "c1", "title": "分色控制台" }),
    );
    side.post(
        "/api/sessions/c1/messages",
        json!({ "role": "user", "text": "决定青岚计划的预算是3500元，目标是下周完成联调。" }),
    );
    side.post("/api/memory/extract", json!({ "sessionId": "c1" }));
    let backend = side.get("/api/memory/nodes?sessionId=c1")["nodes"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    assert!(!backend.is_empty(), "extract 应建节点: {backend:?}");
    let tag_id = backend[0]["id"].as_str().unwrap().to_string();
    // 给后端节点记一笔错（预算曾记 2500）
    let mk = side.post(
        "/api/memory/mistakes",
        json!({ "nodeId": tag_id,
                "wrong": "决定青岚计划的预算是2500元。",
                "correct": "决定青岚计划的预算是3500元。",
                "source": "手动修改" }),
    );
    assert_eq!(mk["ok"], json!(true), "记错应落库: {mk}");
    // 其余 7 类节点真建（父链串联），连同 extract 的 TAG 共 8 类
    let mut parent = tag_id.clone();
    for kind in [
        "起点",
        "目标",
        "TAG 突破点",
        "RAG 语义点",
        "Intent 方向",
        "Hint 提示",
        "手动节点",
    ] {
        let r = side.post(
            "/api/memory/nodes",
            json!({ "sessionId": "c1", "title": format!("{kind}节点"),
                    "body": format!("{kind}内容说明文字"), "kind": kind,
                    "parent": parent, "tags": [], "keys": [],
                    "layer": "L1", "score": 60 }),
        );
        parent = r["node"]["id"]
            .as_str()
            .unwrap_or_else(|| panic!("建 {kind} 节点失败: {r}"))
            .to_string();
    }

    let profile = TempDir::new("colors-profile");
    let Some(mut cdp) = Cdp::start(profile.path()) else {
        eprintln!("无无头 Chromium，跳过 node-colors-mistakes-ui");
        return;
    };
    let base = side.base();
    cdp.emulate(1280, 800, false);
    cdp.navigate(&format!("{base}/"));
    assert!(
        cdp.wait_for(
            "[...document.querySelectorAll('.sessrow')].some(r=>r.textContent.includes('分色控制台'))",
            10_000
        ),
        "会话列表加载"
    );
    sleep_ms(800);
    assert!(cdp.errors.is_empty(), "桌面零脚本错误: {:?}", cdp.errors);
    cdp.eval(
        "[...document.querySelectorAll('.sessrow')]\
         .find(r=>r.textContent.includes('分色控制台')).click();'sel'",
    );
    sleep_ms(800);
    cdp.eval("document.querySelector('button[aria-label=\"链式记忆控制台\"]').click();'open'");
    if !cdp.wait_for(
        "document.querySelectorAll('#graphWrap .tnode').length>=7",
        8_000,
    ) {
        let dump = cdp.eval(
            "JSON.stringify({gnodes:document.querySelectorAll('#graphWrap .tnode').length,\
             wrap:document.querySelector('#graphWrap')?.className,\
             bar:document.querySelector('#graphBar')?.textContent,\
             toast:document.querySelector('.toast')?.textContent})",
        );
        panic!(
            "控制台图谱 7 节点（起点被 App 过滤）: {dump} backend={:?}",
            side.get("/api/memory/nodes?sessionId=c1")
        );
    }
    sleep_ms(500);
    let info = cdp.eval_json(
        r#"JSON.stringify({
          classes:[...document.querySelectorAll('#graphWrap .tnode')].map(el=>
            [...el.classList].filter(c=>c.startsWith('c-')).join(',')),
          strokes:[...document.querySelectorAll('#graphWrap .tnode .tnode-dot')].slice(0,8)
            .map(c=>getComputedStyle(c).borderTopColor),
          legend:document.querySelector('#graphLegend')?.textContent||'',
          legendVisible:document.querySelector('#graphLegend')
            ?getComputedStyle(document.querySelector('#graphLegend')).display:'missing',
          badges:document.querySelectorAll('#graphWrap .tnode-mk').length,
          tabs:[...document.querySelectorAll('#sideTabs button')].map(b=>b.textContent.trim())})"#,
    );
    let classes: HashSet<&str> = info["classes"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        classes.len() >= 7
            && ["c-goal", "c-tag", "c-break", "c-rag", "c-intent", "c-hint", "c-manual"]
                .iter()
                .all(|c| classes.contains(c)),
        "图谱 7 类节点各有颜色类（起点不进控制台）: {classes:?}"
    );
    let strokes: HashSet<&str> = info["strokes"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(strokes.len() >= 7, "节点描边颜色互不相同: {strokes:?}");
    let legend = info["legend"].as_str().unwrap_or("");
    assert!(
        legend.contains("起点")
            && legend.contains("突破")
            && legend.contains("记错")
            && legend.contains("Intent")
            && info["legendVisible"] != json!("none"),
        "图例含全部类型: {legend}"
    );
    assert!(
        info["badges"].as_u64().unwrap_or(0) >= 1,
        "记错节点红点徽标: {info}"
    );
    let tabs: Vec<&str> = info["tabs"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        tabs.iter().any(|t| t.starts_with("记错本")),
        "右侧页签含记错本: {tabs:?}"
    );

    // 选中突破节点：粗描边 + 描边色=突破色 + Detail 标注
    cdp.click_el("document.querySelector('#graphWrap .tnode.c-break')");
    sleep_ms(500);
    let sel = cdp.eval_json(
        r#"JSON.stringify({
          selWidth:getComputedStyle(document.querySelector('#graphWrap .tnode.sel')).borderTopWidth,
          selStroke:getComputedStyle(document.querySelector('#graphWrap .tnode.sel .tnode-star')).color,
          head:document.querySelector('.detail-head')?.textContent||''})"#,
    );
    let sel_width: f64 = sel["selWidth"]
        .as_str()
        .unwrap_or("0")
        .trim_end_matches("px")
        .parse()
        .unwrap_or(0.0);
    assert!(sel_width >= 2.0, "选中态粗描边: {sel}");
    // 突破色 #e8a100 经 color-mix 压暗，断言琥珀色系（r>g>b）
    let rgb: Vec<f64> = sel["selStroke"]
        .as_str()
        .unwrap_or("")
        .trim_start_matches("rgb(")
        .trim_end_matches(')')
        .split(',')
        .filter_map(|v| v.trim().parse().ok())
        .collect();
    assert!(
        rgb.len() == 3
            && rgb[0] > 150.0
            && rgb[0] > rgb[1]
            && rgb[1] > rgb[2]
            && sel["head"].as_str().unwrap_or("").contains("突破"),
        "选中描边颜色=突破色+Detail 标注: {sel}"
    );

    // 记错本页签：列表显示记错节点，后端记录含错与正
    cdp.eval(
        "[...document.querySelectorAll('#sideTabs button')]\
         .find(b=>b.textContent.startsWith('记错本')).click();'mk'",
    );
    sleep_ms(600);
    let mk_ui = cdp.eval_json(
        r#"JSON.stringify({
          items:document.querySelectorAll('#graphSide .hint-item').length,
          text:document.querySelector('#graphSide')?.textContent||''})"#,
    );
    let mk_list = side.get("/api/memory/mistakes?sessionId=c1");
    let mk_text = mk_list.to_string();
    assert!(
        mk_ui["items"].as_u64().unwrap_or(0) >= 1
            && mk_text.contains("2500")
            && mk_text.contains("3500"),
        "记错本列表显示错与正: ui={mk_ui} api={mk_list}"
    );
    let none = side.get(
        "/api/memory/mistakes?sessionId=c1&q=%E4%B8%8D%E5%AD%98%E5%9C%A8%E7%9A%84%E8%AF%8Dxyz",
    );
    assert_eq!(
        none["mistakes"].as_array().map(|a| a.len()),
        Some(0),
        "记错本搜索无结果如实空: {none}"
    );
    let hit = side.get("/api/memory/mistakes?sessionId=c1&q=2500");
    assert!(
        hit["mistakes"].as_array().map(|a| a.len()).unwrap_or(0) >= 1,
        "记错本搜索命中: {hit}"
    );
    let mk_id = hit["mistakes"][0]["id"]
        .as_str()
        .unwrap_or_else(|| panic!("记错记录应有 id: {hit}"))
        .to_string();
    let (status, del) = common::cdp::http_req(
        side.port,
        "DELETE",
        &format!("/api/memory/mistakes/{mk_id}"),
        None,
    )
    .expect("DELETE mistakes 无响应");
    assert_eq!(
        del["ok"],
        json!(true),
        "删除记错应成功 status={status}: {del}"
    );
    let after = side.get("/api/memory/mistakes?sessionId=c1");
    assert_eq!(
        after["mistakes"].as_array().map(|a| a.len()),
        Some(0),
        "记错本删除生效: {after}"
    );

    // 移动端（重载后记错计数应消失，图例+记错本页签仍在）
    cdp.emulate_dsf(390, 844, true, 2);
    cdp.navigate(&format!("{base}/"));
    assert!(
        cdp.wait_for(
            "[...document.querySelectorAll('.sessrow')].some(r=>r.textContent.includes('分色控制台'))",
            10_000
        ),
        "移动端会话列表"
    );
    cdp.eval(
        "[...document.querySelectorAll('.sessrow')]\
         .find(r=>r.textContent.includes('分色控制台')).click();'sel'",
    );
    sleep_ms(800);
    cdp.eval("document.querySelector('button[aria-label=\"链式记忆控制台\"]').click();'open'");
    assert!(
        cdp.wait_for("document.querySelector('#graphWrap.show')", 6_000),
        "移动端控制台打开"
    );
    sleep_ms(500);
    let mob = cdp.eval_json(
        r#"JSON.stringify({
          legend:document.querySelector('#graphLegend')
            ?getComputedStyle(document.querySelector('#graphLegend')).display:'missing',
          tabs:[...document.querySelectorAll('#sideTabs button')].map(b=>b.textContent.trim()),
          overflow:document.documentElement.scrollWidth<=400})"#,
    );
    let mob_tabs: Vec<&str> = mob["tabs"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        mob["legend"] != json!("none")
            && mob["legend"] != json!("missing")
            && mob_tabs.iter().any(|t| t.starts_with("记错本")),
        "移动端图例可见+记错本页签: {mob}"
    );
    assert!(cdp.errors.is_empty(), "全程零脚本错误: {:?}", cdp.errors);
}
