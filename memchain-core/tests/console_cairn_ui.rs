//! 石堆式链式控制台 UI（由 tests/console-cairn-ui.mjs 等价迁移）：
//! 顶栏记忆按钮打开控制台 / Detail·Hints·记错本·Log 页签 / 单击
//! 图谱节点 Detail 随变 / Detail 编辑保存同步后端 / 底部语义修改
//! （本地规则如实标注）/ 突破★。桌面 1280x800 + 移动 390x844，
//! 真起 sidecar + 无头 Chromium CDP 真点，只驱动真实用户控件。
//! 与原 mjs 差异（现行 UI 已变、断言意图不变）：页签多出记错本
//! （原断言三页签精确相等改为四页签）、Detail 保存钮文案
//! 「保存改动（未保存）」（原精确匹配「保存」）；端口动态分配。
//! 无 node/chromium 时跳过并打印原因。

mod common;

use common::cdp::{repo_root, sleep_ms, Cdp, Sidecar, SET_VAL};
use common::TempDir;
use serde_json::{json, Value};

#[test]
fn console_cairn_ui() {
    let root = repo_root();
    let data = TempDir::new("cairn-ui");
    let Some(side) = Sidecar::start(&root, data.path()) else {
        eprintln!("无 node/sidecar 起不来，跳过 console-cairn-ui");
        return;
    };
    // 种子：会话 + 3 条消息 extract 建节点 + mock 提供商入库
    side.post(
        "/api/sessions",
        json!({ "id": "c1", "title": "石堆控制台" }),
    );
    for (role, text) in [
        (
            "user",
            "决定青岚计划的预算是3500元，目标是下周完成联调，计划已经确认。",
        ),
        (
            "assistant",
            "排查很久没有头绪。终于找到根因，瓶颈是缓存未失效，修复后验证通过。",
        ),
        (
            "user",
            "另外负责人定为陈晓峰，会议地点在三号楼报告厅，记得同步全员。",
        ),
    ] {
        side.post(
            "/api/sessions/c1/messages",
            json!({ "role": role, "text": text }),
        );
    }
    side.post("/api/memory/extract", json!({ "sessionId": "c1" }));
    side.post(
        "/api/providers",
        json!({ "id": "mock", "name": "Mock", "baseUrl": "http://127.0.0.1:9/v1",
                "models": ["mock-1"], "apiKey": "test-key", "custom": true }),
    );
    let backend = side.get("/api/memory/nodes?sessionId=c1")["nodes"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    assert_eq!(backend.len(), 3, "后端 extract 建 3 节点: {backend:?}");
    let id0 = backend[0]["id"].as_str().unwrap().to_string();

    let profile = TempDir::new("cairn-profile");
    let Some(mut cdp) = Cdp::start(profile.path()) else {
        eprintln!("无无头 Chromium，跳过 console-cairn-ui");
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
            "document.body&&document.body.textContent.includes('石堆控制台')",
            10_000
        ),
        "等待出现：会话列表加载"
    );
    assert!(cdp.errors.is_empty(), "桌面零脚本错误: {:?}", cdp.errors);

    // 顶栏「记忆」按钮打开全屏链式控制台
    cdp.eval("document.querySelector('button[aria-label=\"链式记忆控制台\"]').click();'open'");
    assert!(
        cdp.wait_for(
            "document.querySelector('#graphWrap')&&document.querySelectorAll('#graphWrap .tnode').length>=3",
            10_000
        ),
        "等待出现：控制台图谱"
    );
    sleep_ms(400);
    let info = cdp.eval_json(
        r#"JSON.stringify({
          tabs:[...document.querySelectorAll('#sideTabs button')].map(b=>b.textContent.trim()),
          breakNodes:document.querySelectorAll('#graphWrap .tnode.c-break').length,
          stars:document.querySelectorAll('#graphWrap .tnode-star').length,
          gnodes:document.querySelectorAll('#graphWrap .tnode').length,
          composer:!!document.querySelector('#graphWrap .graph-composer'),
          modelOpts:[],
          actions:[...document.querySelectorAll('#graphBar button')].map(b=>b.textContent.trim())})"#,
    );
    let tabs: Vec<&str> = info["tabs"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        tabs.len() == 5
            && tabs[0] == "详情"
            && tabs[1] == "过程播报"
            && tabs[2].starts_with("提示")
            && tabs[3].starts_with("记错本")
            && tabs[4] == "日志",
        "控制台页签 详情/过程播报/提示/记错本/日志: {tabs:?}"
    );
    let actions: Vec<&str> = info["actions"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        actions.join(" ").contains("Intent")
            && actions.contains(&"Hint")
            && actions.contains(&"Complete"),
        "石堆操作 Intent/Hint/Complete: {actions:?}"
    );
    assert!(
        info["breakNodes"].as_u64().unwrap_or(0) >= 1 && info["stars"].as_u64().unwrap_or(0) >= 1,
        "突破节点★突出: {info}"
    );
    // 模型选择是自绘 McSelect（0.3.81 起无原生 select）：
    // 点开下拉读 .mc-opt 文案，mock 模型须在列（意图不变）
    cdp.eval(
        "document.querySelector('#graphWrap .graph-composer .mc-select').click();'open-model'",
    );
    assert!(
        cdp.wait_for("document.querySelectorAll('.mc-opt').length>=2", 5_000),
        "等待出现：模型下拉选项"
    );
    let model_opts = cdp.eval_json(
        "JSON.stringify([...document.querySelectorAll('.mc-opt')].map(o=>o.textContent.trim()))",
    );
    let model_opts: Vec<&str> = model_opts
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        info["composer"] == json!(true)
            && model_opts.iter().any(|o| o.contains("mock-1")),
        "底部模型选择+语义修改框: {model_opts:?}"
    );
    cdp.eval("document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));'esc-model'");
    cdp.wait_for("document.querySelectorAll('.mc-opt').length===0", 5_000);

    // 单击图谱节点 -> Detail 随变（树形 DOM 序≠后端序，按标题定位）
    let click_node = |cdp: &mut Cdp, i: usize| {
        let kw = ["3500", "缓存", "陈晓峰"][i];
        // 节点卡 tabIndex=0：聚焦+Enter 是真实键盘选中路径
        // （画布坐标点击在入场适配动画中坐标漂移、点不中）
        cdp.eval(&format!(
            "(()=>{{const e=[...document.querySelectorAll('#graphWrap .tnode')]\
             .find(el=>el.title.includes('{kw}'));e.focus();\
             e.dispatchEvent(new KeyboardEvent('keydown',\
             {{key:'Enter',bubbles:true}}));return 'sel'}})()"
        ));
        sleep_ms(400);
    };
    let detail = |cdp: &mut Cdp| {
        cdp.eval_json(
            r#"JSON.stringify({
              body:document.querySelector('.detail-card textarea')?.value||'',
              head:document.querySelector('.detail-head')?.textContent||''})"#,
        )
    };
    click_node(&mut cdp, 0);
    cdp.wait_for(
        "(document.querySelector('.detail-card textarea')?.value||'').includes('3500')",
        5_000,
    );
    let mem = detail(&mut cdp);
    assert!(
        mem["body"].as_str().unwrap_or("").contains("3500"),
        "单击节点 Detail 显示该节点: {mem}"
    );
    click_node(&mut cdp, 1);
    let mem = detail(&mut cdp);
    assert!(
        mem["body"].as_str().unwrap_or("").contains("缓存未失效")
            && mem["head"].as_str().unwrap_or("").contains("突破"),
        "单击另一节点 Detail 随变+突破标注: {mem}"
    );

    // Detail 编辑保存 -> 同步后端
    click_node(&mut cdp, 0);
    cdp.eval(&format!(
        "({SET_VAL})(document.querySelector('.detail-card textarea'),\
         '决定青岚计划的预算是4200元，目标是下周完成联调。');\
         [...document.querySelectorAll('.detail-card button')]\
           .find(b=>b.textContent.trim().startsWith('保存')).click();'save'"
    ));
    sleep_ms(800);
    let node0 = |side: &Sidecar| {
        side.get("/api/memory/nodes?sessionId=c1")["nodes"]
            .as_array()
            .and_then(|ns| ns.iter().find(|n| n["id"] == json!(id0)).cloned())
            .unwrap_or(Value::Null)
    };
    let bn = node0(&side);
    assert!(
        bn["body"].as_str().unwrap_or("").contains("4200"),
        "Detail 改记忆同步后端: {bn}"
    );

    // 底部语义修改（本地规则档：自绘下拉选「本地规则」）
    cdp.eval(
        "document.querySelector('#graphWrap .graph-composer .mc-select').click();'open-model2'",
    );
    cdp.wait_for("document.querySelectorAll('.mc-opt').length>=2", 5_000);
    cdp.eval(
        "[...document.querySelectorAll('.mc-opt')].find(o=>o.textContent.includes('本地规则')).click();'local'",
    );
    cdp.eval(&format!(
        "const box=document.querySelector('#graphWrap .graph-composer');\
         ({SET_VAL})(box.querySelector('input'),'把4200元改成5000元');'fill'"
    ));
    sleep_ms(200);
    cdp.eval(
        "[...document.querySelectorAll('#graphWrap .graph-composer button')]\
         .find(b=>b.textContent.includes('语义修改')).click();'gc'",
    );
    sleep_ms(1000);
    let bn = node0(&side);
    // toast 是队列：先前的「节点已保存」可能挡在前面，点掉待看逐条找
    let mut note = String::new();
    for _ in 0..20 {
        note = cdp
            .eval("document.querySelector('.toast')?.textContent||''")
            .as_str()
            .unwrap_or("")
            .to_string();
        if note.contains("本地规则") {
            break;
        }
        if note.contains("待看") {
            cdp.eval("document.querySelector('.toast')?.click();'next'");
        }
        sleep_ms(300);
    }
    assert!(
        bn["body"].as_str().unwrap_or("").contains("5000") && note.contains("本地规则"),
        "底部语义修改+如实标注本地规则: {note} | {bn}"
    );
    let sr = side.get("/api/memory/search?q=%E9%9D%92%E5%B2%9A%E8%AE%A1%E5%88%92%E9%A2%84%E7%AE%975000&sessionId=c1");
    assert!(
        sr["results"]
            .as_array()
            .map(|rs| rs
                .iter()
                .any(|x| x["body"].as_str().unwrap_or("").contains("5000")))
            .unwrap_or(false),
        "语义修改后检索命中新内容: {sr}"
    );

    // 移动端
    cdp.emulate_dsf(390, 844, true, 2);
    sleep_ms(600);
    // 视口切换后控制台可能收起：点记忆页签重新打开再量
    cdp.eval("document.querySelector('[data-tab=\"memory\"]')?.click();'mem-tab'");
    cdp.wait_for(
        "[...document.querySelectorAll('.graph-composer')].some(e=>e.getBoundingClientRect().width>0)",
        5_000,
    );
    let mob = cdp.eval_json(
        r#"JSON.stringify({composer:[...document.querySelectorAll('.graph-composer')].some(e=>e.getBoundingClientRect().width>0),
          cw:Math.max(0,...[...document.querySelectorAll('.graph-composer')].map(e=>e.getBoundingClientRect().width)),
          vw:innerWidth,memTab:!!document.querySelector('[data-tab="memory"]'),
          graph:!!document.querySelector('#graphWrap'),})"#,
    );
    assert!(
        mob["graph"] == json!(true)
            && mob["composer"] == json!(true)
            && mob["memTab"] == json!(true)
            && mob["cw"].as_f64().unwrap_or(0.0) > 0.0
            && mob["cw"].as_f64().unwrap_or(9999.0) <= mob["vw"].as_f64().unwrap_or(0.0),
        "移动端控制台+底部框可用不溢出: {mob}"
    );
    assert!(cdp.errors.is_empty(), "全程零脚本错误: {:?}", cdp.errors);
}
