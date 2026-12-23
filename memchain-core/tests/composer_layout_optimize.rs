//! Composer 排布 + 提示词优化现行规格（替代过期的 tests/ui-v49.mjs：
//! 它测的是已被 Avery 否掉的「优化开关自动优化 + 蓝色发送钮」）。
//! 现行：回退/附件/权限/优化/模型/语音/发送一行；语音紧挨发送左侧、
//! 线条 SVG 无 emoji；发送黑圆钮白箭头；优化是手动单击按钮（非开关、
//! 不自动），单击在输入框内优化可还原；零脚本错误。桌面+移动双尺寸。

mod common;

use common::cdp::{repo_root, sleep_ms, Cdp, Sidecar};
use common::TempDir;
use serde_json::{json, Value};

#[test]
fn composer_layout_and_manual_optimize() {
    let root = repo_root();
    let data = TempDir::new("composer");
    let Some(side) = Sidecar::start(&root, data.path()) else {
        eprintln!("无 node/sidecar 起不来，跳过");
        return;
    };
    let profile = TempDir::new("composer-profile");
    let Some(mut cdp) = Cdp::start(profile.path()) else {
        eprintln!("无无头 Chromium，跳过");
        return;
    };
    let base = side.base();
    cdp.navigate(&format!("{base}/"));
    sleep_ms(1500);
    let seed = json!({
        "sessions": [{ "id": "s1", "title": "测试对话", "parent": null,
            "pinned": false, "archived": false, "created": 1, "updated": 2,
            "goal": "", "workPath": "", "mcp": [], "skills": [],
            "messages": [{ "role": "user", "text": "预算定为2000元", "meta": "刚刚" },
                         { "role": "assistant", "text": "好的", "meta": "x" }],
            "nodes": [] }],
        "active": "s1", "theme": "light",
        "model": "DeepSeek / Deepseek-V4.1-Flash", "effort": 3,
        "providers": { "DeepSeek": { "models": ["Deepseek-V4.1-Flash"] } }
    });
    cdp.eval(&format!(
        "localStorage.setItem('memchain-v1', {})",
        serde_json::to_string(&seed.to_string()).unwrap()
    ));

    for (name, w, h, mobile) in [("桌面", 1280, 800, false), ("移动", 390, 844, true)] {
        cdp.emulate(w, h, mobile);
        cdp.navigate(&format!("{base}/"));
        sleep_ms(2600);
        let info: Value = serde_json::from_str(
            cdp.eval(
                r#"JSON.stringify((function(){
                  const R=id=>{const e=document.querySelector(id);if(!e)return null;
                    const r=e.getBoundingClientRect();
                    return{x:r.x,y:r.y,w:r.width,h:r.height,right:r.right}};
                  const send=document.querySelector('#sendBtn'),
                    voice=document.querySelector('#voiceBtn'),
                    opt=document.querySelector('#optBtn'),
                    model=document.querySelector('#modelBtn'),
                    rb=document.querySelector('#rollbackBtn');
                  const cs=send?getComputedStyle(send):null;
                  return {rb:R('#rollbackBtn'),model:R('#modelBtn'),
                    voice:R('#voiceBtn'),send:R('#sendBtn'),opt:R('#optBtn'),
                    modelText:model?model.textContent:'',
                    voiceSvg:!!(voice&&voice.querySelector('svg')),
                    voiceText:voice?voice.textContent.trim():'',
                    sendSvg:!!(send&&send.querySelector('svg')),
                    sendBg:cs?cs.backgroundColor:'',
                    sendRadius:cs?cs.borderRadius:'',
                    optIsSwitch:!!(opt&&(opt.getAttribute('role')==='switch'
                      ||opt.querySelector('input[type=checkbox]'))),
                    optText:opt?opt.textContent.trim():''};
                })())"#,
            )
            .as_str()
            .unwrap(),
        )
        .unwrap();
        let y = |k: &str| info[k]["y"].as_f64().unwrap_or(-999.0);
        assert!(
            info["rb"].is_object() && info["model"].is_object()
                && info["voice"].is_object() && info["send"].is_object(),
            "{name} 回退/模型/语音/发送都在: {info}"
        );
        // 桌面一行；移动窄屏允许换行，但语音与发送须同行相邻
        assert!(
            (y("voice") - y("send")).abs() < 12.0
                && (mobile || (y("rb") - y("send")).abs() < 12.0),
            "{name} 排布: {info}"
        );
        let gap = info["send"]["x"].as_f64().unwrap() - info["voice"]["right"].as_f64().unwrap();
        assert!((0.0..=20.0).contains(&gap), "{name} 语音紧挨发送左侧 gap={gap}");
        assert_eq!(info["voiceSvg"], json!(true), "{name} 麦克风线条 SVG");
        assert_eq!(info["voiceText"], json!(""), "{name} 语音钮无 emoji 文字");
        assert_eq!(info["sendSvg"], json!(true), "{name} 发送钮 SVG 箭头");
        assert_ne!(
            info["sendBg"],
            json!("rgb(37, 99, 235)"),
            "{name} 发送钮已黑白化非蓝色: {info}"
        );
        assert_eq!(info["optIsSwitch"], json!(false), "{name} 优化不是开关");
        assert!(
            info["optText"].as_str().unwrap_or("").contains("优化"),
            "{name} 优化按钮在: {info}"
        );
    }

    // 手动优化：输入后不自动变，单击优化才在输入框内展开，可还原
    cdp.emulate(1280, 800, false);
    cdp.navigate(&format!("{base}/"));
    sleep_ms(2600);
    let set_input = r#"(function(){
      const ta=document.querySelector('textarea');
      const setter=Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,'value').set;
      setter.call(ta,'帮我做个计划');
      ta.dispatchEvent(new Event('input',{bubbles:true}));
      return ta.value})()"#;
    assert_eq!(cdp.eval(set_input), json!("帮我做个计划"));
    sleep_ms(1200);
    assert_eq!(
        cdp.eval("document.querySelector('textarea').value"),
        json!("帮我做个计划"),
        "停顿不自动优化"
    );
    cdp.eval("document.querySelector('#optBtn').click()");
    sleep_ms(2500);
    let optimized = cdp
        .eval("document.querySelector('textarea').value")
        .as_str()
        .unwrap_or("")
        .to_string();
    assert!(
        optimized.len() > 60 && optimized.contains("帮我做个计划"),
        "单击优化在输入框内展开: {optimized}"
    );
    assert!(
        cdp.errors.is_empty(),
        "零脚本错误: {:?}",
        cdp.errors
    );
}
