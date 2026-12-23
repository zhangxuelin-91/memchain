//! v51：语音录音态波形（由 tests/ui-v51.mjs 等价迁移，mock
//! getUserMedia/SpeechRecognition/AudioContext）：点麦克风→其它
//! 控件消失+波形+方形停止钮+计时；停止→文字填入保留原有；
//! 错误→恢复+人话提示。桌面+移动双尺寸，另含新建对话右键菜单。
//! React 适配：输入框走原生 setter+input 事件（受控控件）、
//! 右键菜单选择器 .ctxmenu.show（原 #ctxMenu）、头像菜单进设置
//! 后真点关闭钮（原摘 .mask.show 类）；识别错误现行在停止后
//! 才出人话提示（录音不自动中断），错误段多点一次停止。
//! 无 node/chromium 跳过。

mod common;

use common::cdp::{repo_root, sleep_ms, Cdp, Sidecar, SET_VAL};
use common::TempDir;
use serde_json::json;

const MOCK: &str = r#"
window.__srMode='ok';
class MockSR{
  start(){window.__sr=this;
    if(window.__srMode==='error')setTimeout(()=>this.onerror&&this.onerror({error:'network'}),60);}
  stop(){setTimeout(()=>this.onend&&this.onend(),30)}
  emit(text,isFinal){this.onresult&&this.onresult({results:[{isFinal,0:{transcript:text}}]})}
}
window.SpeechRecognition=MockSR;window.webkitSpeechRecognition=MockSR;
Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{
  getUserMedia:async()=>({getTracks:()=>[({stop(){window.__trackStopped=true}})]})}});
window.AudioContext=class{
  createAnalyser(){return{fftSize:2048,getByteTimeDomainData(d){
    for(let i=0;i<d.length;i++)d[i]=128+Math.round(60*Math.sin(i/18));}}}
  createMediaStreamSource(){return{connect(){}}}
  close(){return Promise.resolve()}
};
"#;

fn run_case(cdp: &mut Cdp, base: &str, label: &str) {
    cdp.navigate(&format!("{base}/"));
    assert!(
        cdp.wait_for("document.querySelector('#voiceBtn')", 10_000),
        "{label} 界面加载"
    );
    sleep_ms(1500);
    let r = cdp.eval_json(&format!(
        r#"(async()=>{{
          const q=s=>document.querySelector(s),
            disp=s=>{{const e=q(s);return e?getComputedStyle(e).display:'missing'}};
          const input=q('#input');
          ({SET_VAL})(input,'原有文字');
          q('#voiceBtn').click();
          await new Promise(r=>setTimeout(r,700));
          const during={{
            recording:q('.composer').classList.contains('recording'),
            wave:disp('#voiceWave'),canvasW:q('#voiceWave canvas')?.clientWidth||0,
            canvasPx:q('#voiceWave canvas')?.width||0,
            rollback:disp('#rollbackBtn'),attach:disp('#attachBtn'),
            perm:disp('#permMenuBtn'),opt:disp('#optBtn'),
            model:disp('#modelBtn'),send:disp('#sendBtn'),
            stopSquare:!!q('#voiceBtn.rec svg rect'),
            time:q('.vw-time')?.textContent,
            trackStopped:!!window.__trackStopped}};
          window.__sr.emit('你好',false);
          await new Promise(r=>setTimeout(r,150));
          during.interimInput=input.value;
          during.interimText=q('.vw-text')?.textContent;
          window.__sr.emit('你好世界',true);
          await new Promise(r=>setTimeout(r,150));
          q('#voiceBtn').click();
          await new Promise(r=>setTimeout(r,600));
          const after={{recording:q('.composer').classList.contains('recording'),
            wave:disp('#voiceWave'),rollback:disp('#rollbackBtn'),
            send:disp('#sendBtn'),input:input.value,
            trackStopped:!!window.__trackStopped,micBack:!q('#voiceBtn.rec')}};
          // 错误路径：识别服务连不上 → 恢复界面 + 人话提示
          window.__srMode='error';window.__trackStopped=false;
          q('#voiceBtn').click();
          await new Promise(r=>setTimeout(r,500));
          q('#voiceBtn').click();
          await new Promise(r=>setTimeout(r,900));
          const err={{recording:q('.composer').classList.contains('recording'),
            toast:document.body.innerText.includes('语音识别服务连不上'),
            input:input.value}};
          return JSON.stringify({{during,after,err}});
        }})()"#
    ));
    let d = &r["during"];
    assert!(
        d["recording"] == json!(true)
            && d["wave"] == json!("flex")
            && d["canvasW"].as_f64().unwrap_or(0.0) > 50.0,
        "{label} 录音态开启+波形显示: {d}"
    );
    assert!(
        d["canvasPx"].as_f64().unwrap_or(0.0) > 50.0,
        "{label} 波形canvas有绘制尺寸: {d}"
    );
    assert!(
        ["rollback", "attach", "perm", "opt", "model", "send"]
            .iter()
            .all(|k| d[*k] == json!("none")),
        "{label} 回退/附件/权限/优化/模型/发送消失: {d}"
    );
    let time = d["time"].as_str().unwrap_or("");
    assert!(
        d["stopSquare"] == json!(true) && time.starts_with("0:0"),
        "{label} 方形停止钮+计时: {d}"
    );
    assert!(
        d["interimText"] == json!("你好")
            && d["interimInput"].as_str().unwrap_or("").contains("你好"),
        "{label} interim实时显示: {d}"
    );
    let after = &r["after"];
    assert!(
        after["recording"] == json!(false)
            && (after["wave"] == json!("none") || after["wave"] == json!("missing"))
            && after["rollback"] != json!("none")
            && after["send"] != json!("none")
            && after["input"] == json!("原有文字 你好世界")
            && after["micBack"] == json!(true),
        "{label} 停止填字保留原有+控件恢复: {after}"
    );
    assert_eq!(
        after["trackStopped"],
        json!(true),
        "{label} 停止释放麦克风轨道"
    );
    let err = &r["err"];
    assert!(
        err["recording"] == json!(false)
            && err["toast"] == json!(true)
            && err["input"] == json!("原有文字 你好世界"),
        "{label} 识别错误恢复+人话提示: {err}"
    );
}

#[test]
fn ui_v51_voice_recording() {
    let root = repo_root();
    let data = TempDir::new("v51-data");
    let Some(side) = Sidecar::start(&root, data.path()) else {
        eprintln!("无 node/sidecar 起不来，跳过 ui-v51");
        return;
    };
    let profile = TempDir::new("v51-profile");
    let Some(mut cdp) = Cdp::start(profile.path()) else {
        eprintln!("无无头 Chromium，跳过 ui-v51");
        return;
    };
    let base = side.base();
    cdp.add_script(MOCK);
    cdp.emulate(1280, 800, false);
    run_case(&mut cdp, &base, "桌面1280");

    // 右键菜单：新建对话后右键（先走一遍头像菜单→设置，复现 ctxMenu 被移除）
    cdp.navigate(&format!("{base}/"));
    assert!(
        cdp.wait_for("document.querySelector('#newBtn')", 10_000),
        "界面加载（右键段）"
    );
    sleep_ms(1200);
    let ctx = cdp.eval_json(
        r#"(async()=>{
          const q=s=>document.querySelector(s);
          q('[aria-label="账号菜单"]')?.click();
          await new Promise(r=>setTimeout(r,400));
          [...document.querySelectorAll('.ava-menu button')]
            .find(b=>b.textContent.trim()==='设置')?.click();
          await new Promise(r=>setTimeout(r,700));
          q('#setMask .set-close')?.click();
          await new Promise(r=>setTimeout(r,400));
          q('#newBtn').click();
          await new Promise(r=>setTimeout(r,700));
          const row=q('#sessList .sessrow');
          const rect=row.getBoundingClientRect();
          row.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,
            clientX:rect.left+40,clientY:rect.top+10}));
          await new Promise(r=>setTimeout(r,400));
          const menu=q('.ctxmenu.show');
          const shown=!!menu&&getComputedStyle(menu).display!=='none';
          const items=menu?[...menu.querySelectorAll('button')].map(b=>b.textContent.trim()):[];
          let pinWorked=false;
          if(shown){const pin=[...menu.querySelectorAll('button')]
            .find(b=>b.textContent.includes('置顶'));
            if(pin){pin.click();await new Promise(r=>setTimeout(r,500));
              pinWorked=!!q('#sessList .pin');}}
          return JSON.stringify({hasRow:!!row,menuInDom:!!menu,shown,
            items:items.slice(0,4),pinWorked});
        })()"#,
    );
    assert!(
        ctx["hasRow"] == json!(true)
            && ctx["menuInDom"] == json!(true)
            && ctx["shown"] == json!(true),
        "新建对话右键菜单出现: {ctx}"
    );
    assert_eq!(ctx["pinWorked"], json!(true), "右键菜单项可点(置顶): {ctx}");

    cdp.emulate_dsf(390, 844, true, 2);
    run_case(&mut cdp, &base, "移动390");
    assert!(cdp.errors.is_empty(), "零脚本错误: {:?}", cdp.errors);
}
