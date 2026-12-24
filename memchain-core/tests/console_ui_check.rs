//! 控制台核查（由 tests/console-ui-check.mjs 等价迁移）：extract
//! 节点后端同步进图谱 / SVG 节点与连线数 / Detail 编辑保存检索
//! 立即同步 / 界面删除 / 无模型会话提炼记忆点并可检索。
//! 原 mjs 驱动已删除的单文件全局（DB/renderAll/openGraph/
//! selectGraphNode/#gsTitle 等），现行 React 界面改走真控件：
//! 会话行选中 → 顶栏链式记忆控制台 → 图谱节点 pointerdown →
//! Detail 表单 → 保存改动/删除确认；无模型会话提炼走现行
//! /compact 斜杠命令（打开控制台不再自动提炼）。tags 在 React
//! Detail 只读展示（无编辑框），原「tags 同步」断言改为回填
//! 展示与后端一致 + 编辑保存不丢 tags。断言数不减少。
//! 无 node/chromium 时跳过并打印原因。

mod common;

use common::cdp::{repo_root, sleep_ms, Cdp, Sidecar, SET_VAL};
use common::TempDir;
use serde_json::{json, Value};
use std::collections::HashSet;

fn nodes_of(side: &Sidecar, sid: &str) -> Vec<Value> {
    side.get(&format!("/api/memory/nodes?sessionId={sid}"))["nodes"]
        .as_array()
        .cloned()
        .unwrap_or_default()
}

#[test]
fn console_ui_check() {
    let root = repo_root();
    let data = TempDir::new("console-ui");
    let Some(side) = Sidecar::start(&root, data.path()) else {
        eprintln!("无 node/sidecar 起不来，跳过 console-ui-check");
        return;
    };
    // 种子：会话 + 消息 + extract 节点（前端状态无节点，图谱须后端同步）
    side.post(
        "/api/sessions",
        json!({ "id": "ui1", "title": "控制台核查会话" }),
    );
    for t in [
        "决定青岚计划的预算是三千五百元，目标是下周完成联调，计划已经确认",
        "另外负责人定为陈晓峰，会议地点在三号楼报告厅，记得同步全员",
    ] {
        side.post(
            "/api/sessions/ui1/messages",
            json!({ "role": "user", "text": t }),
        );
    }
    let ex = side.post("/api/memory/extract", json!({ "sessionId": "ui1" }));
    assert!(
        ex["created"].as_u64().unwrap_or(0) >= 1,
        "seed extract 应建节点: {ex}"
    );
    let backend = nodes_of(&side, "ui1");
    assert!(!backend.is_empty(), "后端应有 extract 节点");
    let target_id = backend[0]["id"].as_str().unwrap().to_string();
    let target_tags: Vec<String> = backend[0]["tags"]
        .as_array()
        .map(|ts| {
            ts.iter()
                .filter_map(|t| t.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();

    let profile = TempDir::new("console-ui-profile");
    let Some(mut cdp) = Cdp::start(profile.path()) else {
        eprintln!("无无头 Chromium，跳过 console-ui-check");
        return;
    };
    let base = side.base();
    cdp.emulate(1280, 800, false);
    cdp.navigate(&format!("{base}/"));
    // 左侧默认折叠：先点对话气泡展开列表
    cdp.wait_for(
        "!!document.querySelector('button[aria-label=\"对话列表\"]')",
        10_000,
    );
    cdp.eval("document.querySelector('button[aria-label=\"对话列表\"]').click();'open-list'");
    assert!(
        cdp.wait_for(
            "[...document.querySelectorAll('.sessrow')].some(r=>r.textContent.includes('控制台核查会话'))",
            10_000
        ),
        "会话列表加载"
    );
    sleep_ms(800);
    assert!(
        cdp.errors.is_empty(),
        "前端加载零脚本错误: {:?}",
        cdp.errors
    );

    cdp.eval(
        "[...document.querySelectorAll('.sessrow')]\
         .find(r=>r.textContent.includes('控制台核查会话')).click();'sel'",
    );
    sleep_ms(800);
    cdp.eval("document.querySelector('button[aria-label=\"链式记忆控制台\"]').click();'open'");
    assert!(
        cdp.wait_for("document.querySelector('#graphWrap.show')", 6_000),
        "控制台入口打开图谱"
    );
    assert!(
        cdp.wait_for(
            &format!(
                "document.querySelectorAll('#graphWrap .tnode').length>={}",
                backend.len()
            ),
            6_000
        ),
        "图谱节点渲染"
    );
    sleep_ms(400);
    let graph = cdp.eval_json(
        r#"JSON.stringify({
          svgNodes:document.querySelectorAll('#graphWrap .tnode').length,
          svgEdges:document.querySelectorAll('#graphWrap .gedge').length,
          titles:[...document.querySelectorAll('#graphWrap .tnode')].map(t=>t.title)})"#,
    );
    let svg_titles: HashSet<&str> = graph["titles"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        backend
            .iter()
            .all(|n| svg_titles.contains(n["title"].as_str().unwrap_or(""))),
        "图谱节点含 extract 节点(后端同步): backend={} titles={svg_titles:?}",
        backend.len()
    );
    assert_eq!(
        graph["svgNodes"].as_u64().unwrap_or(0) as usize,
        backend.len(),
        "SVG 节点数与会话节点一致: {graph}"
    );
    let ids: HashSet<&str> = backend.iter().filter_map(|n| n["id"].as_str()).collect();
    let parent_links = backend
        .iter()
        .filter(|n| {
            n["parent"]
                .as_str()
                .map(|p| ids.contains(p))
                .unwrap_or(false)
        })
        .count();
    assert_eq!(
        graph["svgEdges"].as_u64().unwrap_or(0) as usize,
        parent_links,
        "SVG 连线数与 parent 链一致: {graph}"
    );

    // 选中预算节点（图谱序与后端序一致取首个），Detail 回填核查
    cdp.click_el("[...document.querySelectorAll('#graphWrap .tnode')].find(el=>el.title.includes('三千五百'))");
    sleep_ms(400);
    let form = cdp.eval_json(
        r#"JSON.stringify({
          t:document.querySelector('.detail-card .node-edit input')?.value||'',
          b:document.querySelector('.detail-card textarea')?.value||'',
          card:document.querySelector('.detail-card')?.textContent||''})"#,
    );
    assert!(
        form["b"].as_str().unwrap_or("").contains("三千五百")
            && !form["t"].as_str().unwrap_or("").is_empty()
            && target_tags
                .iter()
                .all(|t| form["card"].as_str().unwrap_or("").contains(t.as_str())),
        "编辑表单回填节点 title/body/tags: {form} tags={target_tags:?}"
    );

    // 界面编辑保存 -> 检索立即同步（不等任何状态防抖）
    cdp.eval(&format!(
        "({SET_VAL})(document.querySelector('.detail-card .node-edit input'),'紫藤工程预算定版');\
         ({SET_VAL})(document.querySelector('.detail-card textarea'),\
           '决定紫藤工程的预算是九千九百元，目标是月底完成验收，计划已经确认');\
         [...document.querySelectorAll('.detail-card button')]\
           .find(b=>b.textContent.trim().startsWith('保存')).click();'saved'"
    ));
    sleep_ms(600);
    let r = side.get(
        "/api/memory/search?q=%E7%B4%AB%E8%97%A4%E5%B7%A5%E7%A8%8B%E7%9A%84%E7%BB%8F%E8%B4%B9%E9%A2%9D%E5%BA%A6&sessionId=ui1&limit=5",
    );
    let top = &r["results"][0];
    assert!(
        top["id"] == json!(target_id) && top["body"].as_str().unwrap_or("").contains("九千九百"),
        "界面编辑保存后检索立即同步(PATCH): {r}"
    );
    let bn2 = nodes_of(&side, "ui1")
        .into_iter()
        .find(|n| n["id"] == json!(target_id))
        .unwrap_or(Value::Null);
    let bn2_tags: Vec<&str> = bn2["tags"]
        .as_array()
        .map(|ts| ts.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    assert!(
        bn2["title"] == json!("紫藤工程预算定版")
            && target_tags.iter().all(|t| bn2_tags.contains(&t.as_str())),
        "界面编辑 title 同步后端且 tags 不丢: {bn2}"
    );

    // 界面删除（删除 → 确认删除）后检索不再返回、图谱节点减少
    cdp.eval(
        "[...document.querySelectorAll('.detail-card button')]\
         .find(b=>b.textContent.trim()==='删除').click();'del1'",
    );
    sleep_ms(300);
    cdp.eval(
        "[...document.querySelectorAll('.detail-card button')]\
         .find(b=>b.textContent.includes('确认删除')).click();'del2'",
    );
    sleep_ms(700);
    let r = side.get(
        "/api/memory/search?q=%E7%B4%AB%E8%97%A4%E5%B7%A5%E7%A8%8B%E7%9A%84%E7%BB%8F%E8%B4%B9%E9%A2%9D%E5%BA%A6&sessionId=ui1&limit=5",
    );
    assert!(
        !r["results"]
            .as_array()
            .map(|rs| rs.iter().any(|x| x["id"] == json!(target_id)))
            .unwrap_or(true),
        "界面删除后检索不再返回: {r}"
    );
    let after_backend = nodes_of(&side, "ui1").len();
    let svg_after = cdp
        .eval("document.querySelectorAll('#graphWrap .tnode').length")
        .as_u64()
        .unwrap_or(999) as usize;
    assert_eq!(
        svg_after, after_backend,
        "界面删除后图谱节点减少且与后端一致 svg={svg_after} backend={after_backend}"
    );

    // 无模型会话：消息已落库、无 extract 节点，/compact 提炼生成记忆点
    side.post(
        "/api/sessions",
        json!({ "id": "ui2", "title": "无模型会话" }),
    );
    side.post(
        "/api/sessions/ui2/messages",
        json!({ "role": "user",
                "text": "决定海棠工程的预算是七千七百元，目标是月底验收，计划确认" }),
    );
    assert!(nodes_of(&side, "ui2").is_empty(), "ui2 提炼前无节点");
    cdp.eval(
        "[...document.querySelectorAll('#graphBar button')]\
         .find(b=>b.textContent.includes('返回对话')).click();'back'",
    );
    sleep_ms(400);
    // 会话列表可能需刷新才有 ui2（API 建的）
    cdp.navigate(&format!("{base}/"));
    cdp.wait_for(
        "!!document.querySelector('button[aria-label=\"对话列表\"]')",
        10_000,
    );
    cdp.eval("document.querySelector('button[aria-label=\"对话列表\"]').click();'open-list2'");
    assert!(
        cdp.wait_for(
            "[...document.querySelectorAll('.sessrow')].some(r=>r.textContent.includes('无模型会话'))",
            10_000
        ),
        "ui2 会话出现"
    );
    cdp.eval(
        "[...document.querySelectorAll('.sessrow')]\
         .find(r=>r.textContent.includes('无模型会话')).click();'sel2'",
    );
    sleep_ms(800);
    cdp.eval(&format!(
        "({SET_VAL})(document.querySelector('#input'),'/compact');'slash'"
    ));
    assert!(
        cdp.wait_for("document.querySelector('#slashMenu button')", 4_000),
        "斜杠菜单出现"
    );
    cdp.eval(
        "[...document.querySelectorAll('#slashMenu button')]\
         .find(b=>b.textContent.includes('/compact'))\
         .dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));'compact'",
    );
    // 提炼落库后打开控制台看记忆点
    let mut ui2_nodes = Vec::new();
    for _ in 0..25 {
        ui2_nodes = nodes_of(&side, "ui2");
        if !ui2_nodes.is_empty() {
            break;
        }
        sleep_ms(200);
    }
    assert!(
        ui2_nodes
            .iter()
            .any(|n| n["body"].as_str().unwrap_or("").contains("七千七百")),
        "无模型会话提炼生成记忆点: {ui2_nodes:?}"
    );
    let ui2_ids: Vec<String> = ui2_nodes
        .iter()
        .filter_map(|n| n["id"].as_str().map(str::to_string))
        .collect();
    cdp.eval("document.querySelector('button[aria-label=\"链式记忆控制台\"]').click();'open2'");
    assert!(
        cdp.wait_for(
            &format!(
                "document.querySelectorAll('#graphWrap .tnode').length>={}",
                ui2_nodes.len()
            ),
            6_000
        ),
        "ui2 控制台图谱出现记忆点"
    );
    // 再次提炼不重复建、id 稳定（原 mp-会话-序号确定性 id 的现行等价）
    let again = side.post("/api/memory/extract", json!({ "sessionId": "ui2" }));
    let ui2_after: Vec<String> = nodes_of(&side, "ui2")
        .iter()
        .filter_map(|n| n["id"].as_str().map(str::to_string))
        .collect();
    assert!(
        again["created"].as_u64().unwrap_or(99) == 0 && ui2_after == ui2_ids,
        "记忆点 id 稳定、重复提炼不重复建: again={again} ids={ui2_after:?}"
    );
    let r = side.get(
        "/api/memory/search?q=%E6%B5%B7%E6%A3%A0%E5%B7%A5%E7%A8%8B%E7%9A%84%E7%BB%8F%E8%B4%B9%E9%A2%9D%E5%BA%A6&sessionId=ui2&limit=5",
    );
    assert!(
        r["results"]
            .as_array()
            .map(|rs| rs
                .iter()
                .any(|x| x["body"].as_str().unwrap_or("").contains("七千七百")))
            .unwrap_or(false),
        "前端记忆点同步后可检索到值: {r}"
    );
    assert!(cdp.errors.is_empty(), "全程零脚本错误: {:?}", cdp.errors);
}
