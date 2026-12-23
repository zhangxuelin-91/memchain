//! v47：发信通道预填（只填邮箱+授权码）/ 保存重启持久化 /
//! 注册页未配置引导（由 tests/ui-v47.mjs 等价迁移）。
//! HTTP 段直译（同端口同数据目录真重启 sidecar）；UI 段原驱动
//! 单文件 DOM（mcAuth/#authGoMail/#mailCard/#mailUser 等），
//! 现行 React 等价：设置 → 账号 → 注册页签，未配置引导文案
//! 「发信通道还没配（见下方）」+ 同页发信卡（.provider-card，
//! 只有发信邮箱+授权码两框，hint 含 smtp.qq.com:465 SSL
//! 服务器已预填），UI 保存后已配置且授权码框清空。
//! 无 node/chromium 时跳过并打印原因。

mod common;

use common::cdp::{free_port, repo_root, sleep_ms, Cdp, Sidecar, SET_VAL};
use common::TempDir;
use serde_json::{json, Value};

#[test]
fn ui_v47_mail_prefill_and_register_guide() {
    let root = repo_root();
    let pkg: Value =
        serde_json::from_str(&std::fs::read_to_string(root.join("package.json")).unwrap()).unwrap();
    let port = free_port();
    let data = TempDir::new("v47-data");
    let Some(mut side) = Sidecar::start_on(&root, data.path(), port) else {
        eprintln!("无 node/sidecar 起不来，跳过 ui-v47");
        return;
    };
    let health = side.get("/api/health");
    assert_eq!(
        health["version"], pkg["version"],
        "sidecar health 当前版: {health}"
    );
    assert_eq!(health["mail"], json!(false), "未配置 mail=false: {health}");
    let d = side.get("/api/mail/config");
    assert!(
        d["host"] == json!("smtp.qq.com")
            && d["port"] == json!(465)
            && d["ssl"] == json!(true)
            && d["configured"] != json!(true),
        "GET 预填 smtp.qq.com:465 SSL: {d}"
    );
    let d = side.post("/api/auth/send-code", json!({ "email": "a@example.com" }));
    let hint = d["hint"].as_str().unwrap_or("");
    assert!(
        d["reason"] == json!("mail_not_configured")
            && hint.contains("预填")
            && (hint.contains("填一次") || hint.contains("只需")),
        "未配置发码平实引导: {d}"
    );
    // 只送邮箱+授权码（假凭据，仅本机临时目录）
    let d = side.post(
        "/api/mail/config",
        json!({ "user": "sender@example.com", "pass": "fake-test-code" }),
    );
    assert!(
        d["ok"] == json!(true)
            && d["host"] == json!("smtp.qq.com")
            && d["port"] == json!(465)
            && d["ssl"] == json!(true),
        "只填两项保存成功+预填回显: {d}"
    );
    let d = side.get("/api/mail/config");
    assert!(
        d["configured"] == json!(true)
            && d["user"] == json!("sender@example.com")
            && !d.to_string().contains("fake-test-code"),
        "GET 已配置且不回显授权码: {d}"
    );
    // 重启持久化（同端口同数据目录）
    side.kill();
    sleep_ms(600);
    let Some(mut side) = Sidecar::start_on(&root, data.path(), port) else {
        panic!("sidecar 重启失败");
    };
    let h2 = side.get("/api/health");
    let d = side.get("/api/mail/config");
    assert!(
        h2["mail"] == json!(true)
            && d["configured"] == json!(true)
            && d["user"] == json!("sender@example.com"),
        "重启后配置仍在: {d}"
    );

    // UI 引导：每轮换新数据目录恢复未配置
    let profile = TempDir::new("v47-profile");
    let Some(mut cdp) = Cdp::start(profile.path()) else {
        eprintln!("无无头 Chromium，跳过 ui-v47 UI 段");
        return;
    };
    let base = side.base();
    let mut fresh_dirs = Vec::new();
    for (name, w, h, mobile) in [("桌面", 1280, 800, false), ("移动", 390, 844, true)] {
        side.kill();
        sleep_ms(600);
        let fresh = TempDir::new("v47-ui-data");
        side = Sidecar::start_on(&root, fresh.path(), port).expect("sidecar 重起（UI 轮）");
        fresh_dirs.push(fresh);
        cdp.emulate(w, h, mobile);
        cdp.navigate(&format!("{base}/"));
        assert!(
            cdp.wait_for("document.querySelector('#newBtn')", 10_000),
            "{name} 界面加载"
        );
        sleep_ms(900);
        if mobile {
            cdp.eval("document.querySelector('#menuBtn').click();'menu'");
            sleep_ms(400);
        }
        cdp.eval("document.querySelector('button[aria-label=\"设置\"]').click();'set'");
        assert!(
            cdp.wait_for(
                "document.querySelector('#setNav [data-sec=\"account\"]')",
                6_000
            ),
            "{name} 设置弹窗打开"
        );
        cdp.eval("document.querySelector('#setNav [data-sec=\"account\"]').click();'acct'");
        sleep_ms(700);
        // 注册页签
        cdp.eval(
            "[...document.querySelectorAll('#setMain .mp-seg button')]\
             .find(b=>b.textContent.trim()==='注册')?.click();'reg'",
        );
        sleep_ms(700);
        let reg = cdp.eval_json(
            r#"JSON.stringify((function(){
              const main=document.querySelector('#setMain');
              const card=[...main.querySelectorAll('.provider-card')]
                .find(c=>c.textContent.includes('发信邮箱'));
              return {guide:main.textContent.includes('发信通道还没配'),
                note:main.textContent.includes('先配好发信'),
                setOpen:!!document.querySelector('#setMask .modal'),
                card:!!card,
                inputs:card?[...card.querySelectorAll('input')].map(i=>i.placeholder):[],
                hint:card?card.textContent:''};
            })())"#,
        );
        assert!(
            reg["guide"] == json!(true) && reg["note"] == json!(true),
            "{name} 注册页未配置出引导: {reg}"
        );
        assert!(
            reg["setOpen"] == json!(true) && reg["card"] == json!(true),
            "{name} 设置账号页发信卡同页可见: {reg}"
        );
        assert_eq!(
            reg["inputs"],
            json!(["发验证码用的邮箱", "邮箱 SMTP 授权码"]),
            "{name} 发信卡只有邮箱+授权码两框: {reg}"
        );
        let hint = reg["hint"].as_str().unwrap_or("");
        assert!(
            hint.contains("smtp.qq.com:465") && hint.contains("SSL") && hint.contains("预填"),
            "{name} 一句话说明预填: {hint}"
        );
        // UI 保存（假凭据）
        cdp.eval(&format!(
            "const card=[...document.querySelectorAll('#setMain .provider-card')]\
               .find(c=>c.textContent.includes('发信邮箱'));\
             const inputs=card.querySelectorAll('input');\
             ({SET_VAL})(inputs[0],'ui@example.com');\
             ({SET_VAL})(inputs[1],'fake-ui-code');\
             [...card.querySelectorAll('button')]\
               .find(b=>b.textContent.includes('保存发信配置')).click();'save'"
        ));
        assert!(
            cdp.wait_for(
                "[...document.querySelectorAll('#setMain .provider-card')]\
                 .some(c=>c.textContent.includes('发信邮箱')&&c.textContent.includes('已配置'))",
                6_000
            ),
            "{name} UI 保存后已配置"
        );
        let saved = cdp.eval_json(
            r#"JSON.stringify((function(){
              const card=[...document.querySelectorAll('#setMain .provider-card')]
                .find(c=>c.textContent.includes('发信邮箱'));
              return {state:card.textContent.includes('已配置'),
                passCleared:card.querySelectorAll('input')[1].value===''};
            })())"#,
        );
        assert!(
            saved["state"] == json!(true) && saved["passCleared"] == json!(true),
            "{name} UI 两框保存成功: {saved}"
        );
        // 关设置，避免下一轮遮罩残留
        cdp.eval("document.querySelector('#setMask .set-close')?.click();'close'");
        sleep_ms(300);
    }
    assert!(cdp.errors.is_empty(), "零脚本错误: {:?}", cdp.errors);
}
