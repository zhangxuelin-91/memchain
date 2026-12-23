//! v46：语义框在记忆页底部 / 语音按钮降级 / 提示词优化
//! mock+本地（由 tests/ui-v46.mjs 等价迁移）。
//! HTTP 段直译（health 版本改读 package.json，原写死 0.3.11
//! 已过期）；UI 段原驱动单文件 DOM（#page-memory/#gcModel/
//! #gcInput/openGraph/#memBody），现行 React 等价：右栏记忆页
//! #tabMemory 底部 .graph-composer（模型 select+指令 input）、
//! 控制台 Detail 语义框、优化走 #optBtn/#optNoteText/#optUndo、
//! 语音无麦克风降级文案为「当前环境拿不到麦克风」。语义修改
//! 金额按轮次递增（后端真落库，桌面 2000→3000、移动 3000→4000）。
//! 无 node/chromium 时跳过并打印原因。

mod common;

use common::cdp::{repo_root, sleep_ms, Cdp, Sidecar, SET_VAL};
use common::{HttpResponse, MockHttp, TempDir};
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn ui_v46_prompt_optimize_and_semantic_box() {
    let root = repo_root();
    // mock 模型：两次调用（草稿+Self-Refine）返回结构化
    let calls = std::sync::Arc::new(AtomicUsize::new(0));
    let calls2 = calls.clone();
    let mock = MockHttp::start(move |_req| {
        let n = calls2.fetch_add(1, Ordering::SeqCst) + 1;
        let content = if n == 1 {
            "【目标】写请假条\n【背景】结合对话上下文\n【约束】300字以内；不要套话\n【输出格式】可直接提交的正文"
        } else {
            "【目标】写一封可直接提交的请假条\n【背景】请假原因结合对话上下文，没有的信息不要编造\n【约束】300字以内；不要套话\n【输出格式】正文一段，含落款"
        };
        HttpResponse::json(json!({
            "choices": [{ "message": { "content": content } }],
            "usage": { "total_tokens": 10 }
        }))
    });

    let data = TempDir::new("v46-data");
    let Some(side) = Sidecar::start(&root, data.path()) else {
        eprintln!("无 node/sidecar 起不来，跳过 ui-v46");
        return;
    };
    let pkg: Value =
        serde_json::from_str(&std::fs::read_to_string(root.join("package.json")).unwrap()).unwrap();
    let health = side.get("/api/health");
    assert_eq!(
        health["version"], pkg["version"],
        "sidecar health 当前版: {health}"
    );
    // 本地规则优化
    let d = side.post(
        "/api/prompt/optimize",
        json!({ "text": "帮我写个请假条，不要太长，300字以内，不要套话" }),
    );
    let opt = d["optimized"].as_str().unwrap_or("");
    assert!(
        d["ok"] == json!(true)
            && d["engine"] == json!("local-rules")
            && opt.contains("【目标】")
            && opt.contains("【背景】")
            && opt.contains("【约束】")
            && opt.contains("300字")
            && opt.contains("不要套话"),
        "本地优化结构四槽: {d}"
    );
    assert!(
        d["note"].as_str().unwrap_or("").contains("本地规则"),
        "本地优化如实标注: {d}"
    );
    // 注册 mock 提供商后模型优化
    side.post(
        "/api/providers",
        json!({ "id": "mock", "name": "mock", "baseUrl": format!("{}/v1", mock.base),
                "models": ["mock-1"], "apiKey": "test-key", "custom": true }),
    );
    let d = side.post(
        "/api/prompt/optimize",
        json!({ "text": "帮我写个请假条，300字以内", "slot": "mock / mock-1" }),
    );
    assert!(
        d["ok"] == json!(true)
            && d["engine"] == json!("model")
            && d["optimized"].as_str().unwrap_or("").contains("可直接提交"),
        "模型优化 engine=model: {d}"
    );
    assert_eq!(calls.load(Ordering::SeqCst), 2, "Self-Refine 两次调用");
    let d = side.post("/api/prompt/optimize", json!({ "text": "  " }));
    assert!(
        d["ok"] != json!(true) && d["hint"].as_str().unwrap_or("").contains('先'),
        "空输入平实提示: {d}"
    );

    // 无头 UI 种子：会话 + 1 条消息 + 预算节点（真落库）
    side.post("/api/sessions", json!({ "id": "s1", "title": "测试对话" }));
    side.post(
        "/api/sessions/s1/messages",
        json!({ "role": "user", "text": "预算定为2000元" }),
    );
    let node = side.post(
        "/api/memory/nodes",
        json!({ "sessionId": "s1", "title": "预算", "body": "预算2000元",
                "kind": "TAG 关键点", "tags": [], "keys": [],
                "layer": "L1", "score": 80 }),
    );
    let node_id = node["node"]["id"].as_str().unwrap().to_string();

    let profile = TempDir::new("v46-profile");
    let Some(mut cdp) = Cdp::start(profile.path()) else {
        eprintln!("无无头 Chromium，跳过 ui-v46 UI 段");
        return;
    };
    let base = side.base();
    for (name, w, h, mobile, from, to) in [
        ("桌面", 1280, 800, false, "2000", "3000"),
        ("移动", 390, 844, true, "3000", "4000"),
    ] {
        cdp.emulate(w, h, mobile);
        cdp.navigate(&format!("{base}/"));
        assert!(
            cdp.wait_for(
                "[...document.querySelectorAll('.sessrow')].some(r=>r.textContent.includes('测试对话'))",
                10_000
            ),
            "{name} 会话列表加载"
        );
        if mobile {
            // 小屏左栏抽屉：先开抽屉再选会话；右栏记忆页经 memBtn 打开
            cdp.eval("document.querySelector('#menuBtn').click();'menu'");
            sleep_ms(400);
        }
        cdp.eval(
            "[...document.querySelectorAll('.sessrow')]\
             .find(r=>r.textContent.includes('测试对话')).click();'sel'",
        );
        sleep_ms(900);
        if mobile {
            cdp.eval("document.querySelector('#memBtn')?.click();'mem'");
            sleep_ms(500);
        }
        let info = cdp.eval_json(
            r#"JSON.stringify((function(){
              const page=document.querySelector('#tabMemory');
              const bar=page?page.querySelector('.graph-composer'):null;
              const voice=document.querySelector('#voiceBtn'),
                opt=document.querySelector('#optBtn'),
                send=document.querySelector('#sendBtn');
              const order=send?[...send.parentElement.children].map(x=>x.id):[];
              return {barInMemory:!!bar,
                barIsLast:!!(bar&&page&&bar===page.lastElementChild),
                hasModel:!!(bar&&bar.querySelector('select')),
                hasGcInput:!!(bar&&bar.querySelector('input')),
                voice:!!voice,opt:!!opt,
                orderOk:order.indexOf('optBtn')<order.indexOf('voiceBtn')
                  &&order.indexOf('voiceBtn')===order.indexOf('sendBtn')-1,
                sr:!!(window.SpeechRecognition||window.webkitSpeechRecognition)};
            })())"#,
        );
        assert!(
            info["barInMemory"] == json!(true)
                && info["barIsLast"] == json!(true)
                && info["hasModel"] == json!(true)
                && info["hasGcInput"] == json!(true),
            "{name} 语义框在记忆页底部: {info}"
        );
        assert!(
            info["voice"] == json!(true)
                && info["opt"] == json!(true)
                && info["orderOk"] == json!(true),
            "{name} 语音+优化按钮在发送旁: {info}"
        );
        // 语音降级：无 SR 时点击出平实提示；有 SR 时不真录音只查存在
        if info["sr"] != json!(true) {
            let toast = cdp.eval(
                "(async()=>{document.querySelector('#voiceBtn').click();\
                 await new Promise(r=>setTimeout(r,500));\
                 return document.querySelector('.toast')?.textContent||''})()",
            );
            let toast = toast.as_str().unwrap_or("");
            assert!(
                toast.contains("拿不到麦克风") || toast.contains("不支持语音识别"),
                "{name} 语音不支持平实提示: {toast}"
            );
        } else {
            assert_eq!(info["sr"], json!(true), "{name} 语音识别 API 存在");
        }
        // 优化流程（本地规则，无选中模型）：填入→点优化→结构化+标注+未发送+可还原
        if mobile {
            // 关右抽屉回对话区
            cdp.eval("document.querySelector('.drawer-mask')?.click();'close'");
            sleep_ms(400);
        }
        let opt_res = cdp.eval_json(&format!(
            r#"(async()=>{{
              const inp=document.querySelector('#input');
              ({SET_VAL})(inp,'帮我做个复习计划，不要太累，每天2小时');
              document.querySelector('#optBtn').click();
              await new Promise(r=>setTimeout(r,1500));
              const after=inp.value;
              const note=document.querySelector('#optNoteText')?.textContent||'';
              const msgs=document.querySelectorAll('#thread .msg').length;
              document.querySelector('#optUndo')?.click();
              await new Promise(r=>setTimeout(r,300));
              return JSON.stringify({{after,note,msgs,restored:inp.value}});
            }})()"#
        ));
        let after = opt_res["after"].as_str().unwrap_or("");
        assert!(
            after.contains("【目标】")
                && after.contains("【约束】")
                && after.contains("2小时")
                && opt_res["msgs"].as_u64().unwrap_or(99) == 1,
            "{name} 优化结构化填入不发送: {opt_res}"
        );
        assert!(
            opt_res["note"].as_str().unwrap_or("").contains("本地规则")
                && opt_res["restored"] == json!("帮我做个复习计划，不要太累，每天2小时"),
            "{name} 优化标注+还原: {opt_res}"
        );
        // 控制台打开：Detail 页语义框可见
        cdp.eval("document.querySelector('button[aria-label=\"链式记忆控制台\"]').click();'open'");
        assert!(
            cdp.wait_for("document.querySelector('#graphWrap.show')", 6_000),
            "{name} 控制台打开"
        );
        sleep_ms(600);
        let gc_vis = cdp.eval(
            "(()=>{const bar=document.querySelector('#graphWrap .graph-composer');\
             if(!bar)return false;const r=bar.getBoundingClientRect();\
             return r.width>0&&r.height>0&&getComputedStyle(bar).display!=='none'})()",
        );
        assert_eq!(gc_vis, json!(true), "{name} 控制台记忆页语义框可见");
        // 语义修改在新位置仍可用（本地规则，真落库）
        cdp.click_el("document.querySelector('#graphWrap .tnode')");
        sleep_ms(400);
        cdp.eval(&format!(
            "const box=document.querySelector('#graphWrap .graph-composer');\
             ({SET_VAL})(box.querySelector('select'),'');\
             ({SET_VAL})(box.querySelector('input'),'把{from}元改成{to}元');\
             [...box.querySelectorAll('button')]\
               .find(b=>b.textContent.includes('语义修改')).click();'gc'"
        ));
        let mut body = String::new();
        for _ in 0..25 {
            let nodes = side.get("/api/memory/nodes?sessionId=s1");
            body = nodes["nodes"]
                .as_array()
                .and_then(|ns| ns.iter().find(|n| n["id"] == json!(node_id)).cloned())
                .and_then(|n| n["body"].as_str().map(str::to_string))
                .unwrap_or_default();
            if body.contains(to) {
                break;
            }
            sleep_ms(200);
        }
        assert!(body.contains(to), "{name} 记忆页语义修改可用: {body}");
        cdp.eval(
            "[...document.querySelectorAll('#graphBar button')]\
             .find(b=>b.textContent.includes('返回对话')).click();'back'",
        );
        sleep_ms(300);
    }
    // 语音不支持降级：删 SR + mediaDevices 后重载点击
    cdp.emulate(1280, 800, false);
    cdp.add_script(
        "delete window.SpeechRecognition;delete window.webkitSpeechRecognition;\
         Object.defineProperty(window,'SpeechRecognition',{value:undefined});\
         Object.defineProperty(window,'webkitSpeechRecognition',{value:undefined});\
         Object.defineProperty(navigator,'mediaDevices',{value:undefined,configurable:true})",
    );
    cdp.navigate(&format!("{base}/"));
    assert!(
        cdp.wait_for("document.querySelector('#voiceBtn')", 10_000),
        "重载后语音钮出现"
    );
    sleep_ms(1200);
    let deg = cdp.eval(
        "(async()=>{document.querySelector('#voiceBtn').click();\
         await new Promise(r=>setTimeout(r,500));\
         return document.querySelector('.toast')?.textContent||''})()",
    );
    let deg = deg.as_str().unwrap_or("");
    assert!(
        deg.contains("拿不到麦克风") || deg.contains("不支持语音识别"),
        "语音不支持平实提示: {deg}"
    );
    assert!(cdp.errors.is_empty(), "零脚本错误: {:?}", cdp.errors);
}
