//! 模型配置：测试连接 + 第三方/自定义自动拉取（由
//! tests/provider-test-fetch.mjs 等价迁移）：mock 厂商全链，
//! sidecar 真发请求验密钥/地址；成功报模型数+延迟，失败人话
//! 原因；UI（React 默认界面）设置 → 模型 → 第三方/自定义表单，
//! 填密钥防抖自动拉取勾选填入，第三方目录区也有测试/拉取按钮。
//! 端口动态分配；无 node/chromium 时跳过并打印原因。

mod common;

use common::cdp::{repo_root, sleep_ms, Cdp, Sidecar};
use common::{HttpResponse, MockHttp, TempDir};
use serde_json::{json, Value};

#[test]
fn provider_test_fetch() {
    // mock 厂商：Bearer good-key 才给模型列表，错密钥 401，未知路径 404
    let vendor = MockHttp::start(|req| {
        if !req.path.starts_with("/v1/models") {
            let mut r = HttpResponse::json(json!({ "error": "not found" }));
            r.status = 404;
            return r;
        }
        if req.header("authorization") != Some("Bearer good-key-123456") {
            let mut r = HttpResponse::json(json!({ "error": "invalid api key" }));
            r.status = 401;
            return r;
        }
        HttpResponse::json(json!({ "data": [
            { "id": "mock-chat" }, { "id": "mock-reasoner" }, { "id": "mock-vision" }
        ] }))
    });
    let vendor_base = format!("{}/v1", vendor.base);

    let root = repo_root();
    let data = TempDir::new("prov-data");
    let Some(side) = Sidecar::start(&root, data.path()) else {
        eprintln!("无 node/sidecar 起不来，跳过 provider-test-fetch");
        return;
    };
    let post = |p: &str, d: Value| side.post(p, d);

    // --- API 全链 ---
    let r = post(
        "/api/providers/test",
        json!({ "providerId": "my-relay", "baseUrl": vendor_base, "apiKey": "good-key-123456" }),
    );
    assert!(
        r["ok"] == json!(true)
            && r["modelCount"] == json!(3)
            && r["latencyMs"].is_number()
            && r["hint"].as_str().unwrap_or("").contains("连接成功"),
        "测试连接成功报模型数+延迟: {r}"
    );
    assert_eq!(
        r["models"],
        json!(["mock-chat", "mock-reasoner", "mock-vision"]),
        "测试连接带回模型列表"
    );
    let r = post(
        "/api/providers/test",
        json!({ "providerId": "my-relay", "baseUrl": vendor_base, "apiKey": "wrong-key-999999" }),
    );
    assert!(
        r["ok"] != json!(true)
            && r["reason"] == json!("upstream_401")
            && r["hint"].as_str().unwrap_or("").contains("密钥不对"),
        "密钥错人话提示: {r}"
    );
    let r = post(
        "/api/providers/test",
        json!({ "providerId": "my-relay", "baseUrl": format!("{vendor_base}/nope"),
                "apiKey": "good-key-123456" }),
    );
    assert!(
        r["ok"] != json!(true) && r["hint"].as_str().unwrap_or("").contains("地址不对"),
        "地址错人话提示: {r}"
    );
    let r = post(
        "/api/providers/test",
        json!({ "providerId": "my-relay", "baseUrl": "http://127.0.0.1:9/v1",
                "apiKey": "good-key-123456" }),
    );
    assert!(
        r["ok"] != json!(true)
            && r["reason"] == json!("network")
            && r["hint"].as_str().unwrap_or("").contains("连不上"),
        "网络不通人话提示: {r}"
    );
    let r = post(
        "/api/providers/test",
        json!({ "providerId": "my-relay", "baseUrl": vendor_base,
                "apiKey": "good-key-123456", "model": "no-such-model" }),
    );
    assert!(
        r["ok"] != json!(true)
            && r["reason"] == json!("model_not_found")
            && r["hint"].as_str().unwrap_or("").contains("没有模型")
            && r["modelCount"] == json!(3),
        "模型不存在单独提示: {r}"
    );
    let r = post(
        "/api/models/fetch",
        json!({ "providerId": "my-relay", "baseUrl": vendor_base, "apiKey": "good-key-123456" }),
    );
    assert!(
        r["ok"] == json!(true)
            && r["models"].as_array().map(|a| a.len()) == Some(3)
            && r["modelCount"] == json!(3),
        "拉取模型成功: {r}"
    );
    let r = post(
        "/api/models/fetch",
        json!({ "providerId": "my-relay", "baseUrl": vendor_base, "apiKey": "bad" }),
    );
    assert!(
        r["ok"] != json!(true) && r["hint"].as_str().unwrap_or("").contains("密钥不对"),
        "拉取密钥错人话提示: {r}"
    );
    // 第三方目录：只给 providerId+密钥（地址走内置目录解析，不验外网连通）
    let r = post(
        "/api/providers/test",
        json!({ "providerId": "deepseek", "apiKey": "good-key-123456" }),
    );
    assert!(
        r["reason"] != json!("no_base_url")
            && r["baseUrl"].as_str().unwrap_or("").contains("deepseek"),
        "第三方目录地址自动解析: {r}"
    );
    // 已存配置：保存后不带密钥测试，用凭据文件里的密钥
    let r = post(
        "/api/providers",
        json!({ "id": "my-relay", "baseUrl": vendor_base, "models": ["mock-chat"],
                "apiKey": "good-key-123456", "custom": true }),
    );
    assert!(
        r["ok"] == json!(true) && r["keyStored"] == json!(true),
        "保存提供商: {r}"
    );
    let r = post("/api/providers/test", json!({ "providerId": "my-relay" }));
    assert!(
        r["ok"] == json!(true) && r["modelCount"] == json!(3),
        "编辑已有提供商免填密钥测试连接: {r}"
    );

    // --- UI 全链（无头 Chromium，React DOM） ---
    let profile = TempDir::new("prov-profile");
    let Some(mut cdp) = Cdp::start(profile.path()) else {
        eprintln!("无无头 Chromium，跳过 provider-test-fetch UI 段");
        return;
    };
    cdp.emulate(1280, 800, false);
    cdp.navigate(&format!("{}/", side.base()));
    // React DOM 助手：按选择器/按钮文案点击、按 placeholder 填受控输入
    let click_sel = |cdp: &mut Cdp, sel: &str| {
        cdp.eval(&format!(
            "(()=>{{const e=document.querySelector({});if(!e)return false;e.click();return true}})()",
            serde_json::to_string(sel).unwrap()
        ))
    };
    let click_btn = |cdp: &mut Cdp, txt: &str| {
        cdp.eval(&format!(
            "(()=>{{const e=[...document.querySelectorAll('#setMain button')]\
             .find(b=>b.textContent.trim()==={});if(!e)return false;e.click();return true}})()",
            serde_json::to_string(txt).unwrap()
        ))
    };
    let set_ph = |cdp: &mut Cdp, ph: &str, v: &str| {
        cdp.eval(&format!(
            "(()=>{{const e=[...document.querySelectorAll('#setMain input')]\
             .find(x=>x.placeholder==={});if(!e)return false;\
             Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value')\
               .set.call(e,{});\
             e.dispatchEvent(new Event('input',{{bubbles:true}}));return true}})()",
            serde_json::to_string(ph).unwrap(),
            serde_json::to_string(v).unwrap()
        ))
    };
    assert!(
        cdp.wait_for("document.readyState==='complete'", 9_000),
        "页面加载完成"
    );
    cdp.eval(
        "window.__mc={\
           status:()=>document.querySelector('#setMain .fetch-row')?.nextElementSibling?.textContent||'',\
           models:()=>[...document.querySelectorAll('#setMain input,#setMain textarea')]\
             .find(x=>x.placeholder.startsWith('如 deepseek-chat'))?.value||'',\
           hasBtn:t=>[...document.querySelectorAll('#setMain button')]\
             .some(b=>b.textContent.trim()===t)};'ok'",
    );

    // 设置 → 模型
    assert!(
        cdp.wait_for(
            "document.querySelector('button[aria-label=\"设置\"]')",
            9_000
        ),
        "React 界面加载出设置按钮"
    );
    click_sel(&mut cdp, "button[aria-label=\"设置\"]");
    assert!(
        cdp.wait_for(
            "document.querySelector('#setNav [data-sec=\"models\"]')",
            9_000
        ),
        "设置弹窗打开"
    );
    click_sel(&mut cdp, "#setNav [data-sec=\"models\"]");
    assert!(
        cdp.wait_for(
            "window.__mc.hasBtn('＋ 第三方模型提供商')&&window.__mc.hasBtn('＋ 自定义模型 API')",
            9_000
        ),
        "模型页有第三方/自定义添加入口"
    );

    // 第三方目录区：选厂商 + 测试连接/拉取按钮都在，状态行提示自动拉取
    click_btn(&mut cdp, "＋ 第三方模型提供商");
    assert!(
        cdp.wait_for("document.querySelector('#setMain .fetch-row')", 9_000),
        "第三方表单出现"
    );
    let ui = cdp.eval_json(
        r#"JSON.stringify({
          test:window.__mc.hasBtn('测试连接'),fetch:window.__mc.hasBtn('拉取模型列表'),
          pick:[...document.querySelectorAll('#setMain select')]
            .find(s=>[...s.options].some(o=>o.value==='deepseek'))?.value||'',
          status:window.__mc.status()})"#,
    );
    assert!(
        ui["test"] == json!(true) && ui["fetch"] == json!(true) && ui["pick"] == json!("deepseek"),
        "第三方区有测试连接+拉取按钮: {ui}"
    );
    assert!(
        ui["status"]
            .as_str()
            .unwrap_or("")
            .contains("填入 API 密钥后会自动拉取模型"),
        "状态行提示填密钥自动拉取: {ui}"
    );

    // 取消后进自定义区：按 placeholder 填 ID/地址/密钥 → 防抖自动拉取
    click_btn(&mut cdp, "取消");
    assert!(
        cdp.wait_for("window.__mc.hasBtn('＋ 自定义模型 API')", 9_000),
        "回模型页"
    );
    click_btn(&mut cdp, "＋ 自定义模型 API");
    assert!(
        cdp.wait_for("document.querySelector('#setMain .fetch-row')", 9_000),
        "自定义表单出现"
    );
    let filled = [
        set_ph(&mut cdp, "my-relay", "my-relay"),
        set_ph(&mut cdp, "https://…/v1", &vendor_base),
        set_ph(&mut cdp, "输入 API 密钥", "good-key-123456"),
    ];
    assert!(
        filled.iter().all(|v| *v == json!(true)),
        "自定义表单按 placeholder 填入 ID/地址/密钥: {filled:?}"
    );
    assert!(
        cdp.wait_for("/自动拉取 3/.test(window.__mc.status())", 9_000),
        "防抖自动拉取完成"
    );
    let ui = cdp.eval_json(
        r#"JSON.stringify({
          checked:[...document.querySelectorAll('#setMain .model-check')]
            .filter(l=>l.querySelector('input[type="checkbox"]')?.checked)
            .map(l=>l.textContent.trim()),
          models:window.__mc.models(),status:window.__mc.status()})"#,
    );
    assert!(
        ui["checked"].as_array().map(|a| a.len()) == Some(3)
            && ui["models"].as_str().unwrap_or("").contains("mock-chat")
            && ui["status"].as_str().unwrap_or("").contains("自动拉取 3"),
        "填密钥自动拉取并勾选填入: {ui}"
    );
    // 取消勾选同步模型字段
    cdp.eval(
        "(()=>{const l=[...document.querySelectorAll('#setMain .model-check')]\
         .find(x=>x.textContent.trim()==='mock-vision');\
         l?.querySelector('input[type=\"checkbox\"]')?.click();return !!l})()",
    );
    sleep_ms(200);
    let models = cdp.eval("window.__mc.models()");
    let models = models.as_str().unwrap_or("");
    assert!(
        !models.contains("mock-vision") && models.contains("mock-chat"),
        "取消勾选同步模型字段: {models}"
    );
    // 测试连接按钮
    click_btn(&mut cdp, "测试连接");
    assert!(
        cdp.wait_for("/连接成功/.test(window.__mc.status())", 9_000),
        "测试连接完成"
    );
    let status = cdp.eval("window.__mc.status()");
    let status = status.as_str().unwrap_or("");
    assert!(
        status.contains("连接成功")
            && status.contains("3 个模型")
            && status.contains("延迟")
            && status.contains("ms"),
        "点测试连接报成功+模型数+延迟: {status}"
    );
    // 错密钥：自动拉取失败状态行人话提示
    set_ph(&mut cdp, "输入 API 密钥", "wrong-key-999999");
    assert!(
        cdp.wait_for("/密钥不对/.test(window.__mc.status())", 9_000),
        "错密钥状态行人话提示"
    );
    assert!(cdp.errors.is_empty(), "零脚本错误: {:?}", cdp.errors);
}
