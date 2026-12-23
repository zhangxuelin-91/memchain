//! 前端 UI 组回归（由 tests/frontend-ui-bugs.mjs 等价迁移）：
//! 小屏抽屉/模型菜单定位/发送保留/折叠同步/作用域只缩不扩/
//! TAG 编号一致/绿点黑白。构建产物输出临时目录（不动
//! frontend-dist 发布包），mock API + 无头 Chromium CDP 真点。
//! MC_DIST 指定已有构建产物、MC_SKIP_BUILD 跳过构建（同原 mjs）；
//! 无 node_modules/vite 或无 chromium 时跳过并打印原因。

mod common;

use common::cdp::{repo_root, sleep_ms, Cdp};
use common::TempDir;
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

// ---- mock API + 静态托管（原 mjs 的 http.createServer 等价） ----

struct MockState {
    sessions: Vec<Value>,
    fail_next_post: bool,
    child_seq: u64,
}

fn start_mock(dist: PathBuf) -> u16 {
    let state = Arc::new(Mutex::new(MockState {
        sessions: vec![
            json!({ "id": "p1", "title": "父对话", "parent": null, "created": 1, "updated": 3 }),
            json!({ "id": "c1", "title": "子对话甲", "parent": "p1", "created": 2, "updated": 2 }),
            json!({ "id": "o1", "title": "其它对话", "parent": null, "created": 3, "updated": 1 }),
        ],
        fail_next_post: false,
        child_seq: 0,
    }));
    // 数组序故意与树序不同：树序 n1=TAG#1 n2=TAG#2 n3=TAG#3
    let nodes = json!([
        { "id": "n2", "title": "子节点", "body": "b2", "kind": "TAG 关键点",
          "parent": "n1", "layer": "L1", "score": 60 },
        { "id": "n1", "title": "根节点", "body": "b1", "kind": "TAG 关键点",
          "parent": null, "layer": "L1", "score": 70 },
        { "id": "n3", "title": "记错节点", "body": "纠正后", "kind": "记错（已纠正）",
          "parent": null, "layer": "L2", "score": 50 },
    ]);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let state = state.clone();
            let nodes = nodes.clone();
            let dist = dist.clone();
            std::thread::spawn(move || {
                let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(15)));
                let mut raw = Vec::new();
                let mut chunk = [0u8; 8192];
                let (head, body) = loop {
                    let text = String::from_utf8_lossy(&raw).to_string();
                    if let Some((h, b)) = text.split_once("\r\n\r\n") {
                        let len: usize = h
                            .to_lowercase()
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length:"))
                            .and_then(|v| v.trim().parse().ok())
                            .unwrap_or(0);
                        if b.len() >= len {
                            break (h.to_string(), b[..len].to_string());
                        }
                    }
                    match stream.read(&mut chunk) {
                        Ok(0) | Err(_) => return,
                        Ok(n) => raw.extend_from_slice(&chunk[..n]),
                    }
                };
                let mut parts = head.split_whitespace();
                let method = parts.next().unwrap_or("").to_string();
                let path = parts
                    .next()
                    .unwrap_or("/")
                    .split('?')
                    .next()
                    .unwrap_or("/")
                    .to_string();
                let (status, ctype, payload) = route(&state, &nodes, &dist, &method, &path, &body);
                let resp = format!(
                    "HTTP/1.1 {status} X\r\ncontent-type: {ctype}\r\n\
                     content-length: {}\r\nconnection: close\r\n\r\n",
                    payload.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.write_all(&payload);
            });
        }
    });
    port
}

fn j(code: u16, v: Value) -> (u16, &'static str, Vec<u8>) {
    (code, "application/json", v.to_string().into_bytes())
}

fn route(
    state: &Arc<Mutex<MockState>>,
    nodes: &Value,
    dist: &Path,
    method: &str,
    p: &str,
    body: &str,
) -> (u16, &'static str, Vec<u8>) {
    if p == "/__fail" {
        state.lock().unwrap().fail_next_post = true;
        return j(200, json!({ "ok": true }));
    }
    if p.starts_with("/api/") {
        let mut st = state.lock().unwrap();
        return match (method, p) {
            (_, "/api/health") => j(
                200,
                json!({ "ok": true, "version": "test", "core": true, "workspace": "/tmp" }),
            ),
            ("GET", "/api/sessions") => j(200, json!({ "sessions": st.sessions })),
            ("POST", "/api/sessions") => {
                let d: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                st.child_seq += 1;
                let s = json!({
                    "id": format!("new{}", st.child_seq),
                    "title": d["title"].as_str().unwrap_or("新对话"),
                    "parent": d["parent"].clone(),
                    "created": 9, "updated": 9,
                });
                st.sessions.insert(0, s.clone());
                j(200, json!({ "session": s }))
            }
            _ if p.starts_with("/api/sessions/") && p.ends_with("/messages") => {
                if method == "GET" {
                    j(200, json!({ "messages": [] }))
                } else if st.fail_next_post {
                    st.fail_next_post = false;
                    j(500, json!({ "ok": false, "hint": "落库失败（测试注入）" }))
                } else {
                    j(200, json!({ "ok": true }))
                }
            }
            _ if p.starts_with("/api/sessions/") => j(200, json!({ "ok": true })),
            (_, "/api/providers") => j(
                200,
                json!({ "providers": [{ "id": "prov", "name": "测试商",
                    "models": ["model-a-very-long-name", "model-b"], "key_tail": "1234" }] }),
            ),
            (_, "/api/perm") => j(200, json!({ "mode": "workspace" })),
            (_, "/api/memory/nodes") => j(200, json!({ "nodes": nodes })),
            (_, "/api/memory/mistakes") => j(200, json!({ "mistakes": [{ "node_id": "n3" }] })),
            (_, "/api/memory/extract") => j(200, json!({ "ok": true, "created": 0 })),
            (_, "/api/memory/slc") => j(200, json!({ "layers": [], "budgetTokens": 1000000 })),
            (_, "/api/share/groups") => j(200, json!({ "groups": [] })),
            (_, "/api/mcp/servers") => j(
                200,
                json!({ "servers": [
                    { "name": "alpha", "command": "a", "args": [] },
                    { "name": "beta", "command": "b", "args": [] },
                ] }),
            ),
            (_, "/api/skills/detect") => j(200, json!({ "skills": [] })),
            (_, "/api/update/status") => j(200, json!({ "ok": true })),
            _ => j(200, json!({ "ok": true })),
        };
    }
    let fp = dist.join(if p == "/" { "index.html" } else { &p[1..] });
    if fp.is_file() {
        let ctype = match fp.extension().and_then(|e| e.to_str()) {
            Some("html") => "text/html",
            Some("js") => "text/javascript",
            Some("css") => "text/css",
            Some("svg") => "image/svg+xml",
            Some("png") => "image/png",
            _ => "application/octet-stream",
        };
        return (200, ctype, std::fs::read(&fp).unwrap_or_default());
    }
    (404, "text/plain", b"nf".to_vec())
}

#[test]
fn frontend_ui_bugs() {
    let root = repo_root();
    // 静态口径：绿状态点清掉，节点功能色保留
    let css: String = ["layout", "settings", "console"]
        .iter()
        .map(|f| {
            std::fs::read_to_string(root.join(format!("app/src/styles/{f}.css")))
                .unwrap_or_default()
        })
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        !css.contains("#28c840") && !css.contains("#22c55e") && css.contains(".mc-dot.max"),
        "窗口绿点/绿状态点已黑白化"
    );
    assert!(
        css.contains(".gnode.c-hint{color:#2ea44f}"),
        "节点 Hint 功能绿保留"
    );

    // 构建产物到临时目录（MC_DIST/MC_SKIP_BUILD 同原 mjs）
    let dist_tmp = TempDir::new("frontend-ui-dist");
    let dist = match std::env::var("MC_DIST") {
        Ok(d) => PathBuf::from(d),
        Err(_) => dist_tmp.path().join("dist"),
    };
    if std::env::var("MC_SKIP_BUILD").is_err() {
        if !root.join("app/node_modules/.bin/vite").exists() {
            eprintln!("无 app/node_modules/vite，跳过 frontend-ui-bugs");
            return;
        }
        let out = Command::new("npx")
            .args([
                "vite",
                "build",
                "--outDir",
                dist.to_str().unwrap(),
                "--emptyOutDir",
            ])
            .current_dir(root.join("app"))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .expect("跑 vite build");
        assert!(
            out.status.success(),
            "vite build 应成功: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    let port = start_mock(dist);
    let base = format!("http://127.0.0.1:{port}");

    let profile = TempDir::new("frontend-ui-profile");
    let Some(mut cdp) = Cdp::start(profile.path()) else {
        eprintln!("无无头 Chromium，跳过 frontend-ui-bugs");
        return;
    };
    let set_viewport = |cdp: &mut Cdp, w: u32, h: u32| cdp.emulate(w, h, w < 720);
    set_viewport(&mut cdp, 1280, 800);
    cdp.navigate(&format!("{base}/"));
    assert!(
        cdp.wait_for("document.querySelectorAll('.sessrow').length>=3", 6_000),
        "桌面加载会话列表"
    );
    // 预置作用域后刷新（父 alpha，子 alpha）
    cdp.eval(
        "localStorage.setItem('memchain-scopes', JSON.stringify({\
           p1:{mcp:['alpha'],skills:[]}, c1:{mcp:['alpha'],skills:[]}})); location.reload()",
    );
    assert!(
        cdp.wait_for("document.querySelectorAll('.sessrow').length>=3", 6_000),
        "刷新后会话列表"
    );
    sleep_ms(400);

    // 折叠同步：折叠父 -> 子隐藏；右键新建子对话 -> 自动展开可见
    cdp.eval("document.querySelector('.sessrow .fold-btn').click()");
    sleep_ms(200);
    assert_eq!(
        cdp.eval(
            "![...document.querySelectorAll('.sessrow b')]\
             .some(b=>b.textContent.includes('子对话甲'))"
        ),
        json!(true),
        "折叠父对话隐藏子对话"
    );
    cdp.eval(
        "(()=>{const r=[...document.querySelectorAll('.sessrow')]\
         .find(x=>x.textContent.includes('父对话'));\
         r.dispatchEvent(new MouseEvent('contextmenu',\
           {bubbles:true,clientX:120,clientY:200}))})()",
    );
    assert!(
        cdp.wait_for("document.querySelector('.ctxmenu.show')", 6_000),
        "右键菜单"
    );
    cdp.eval(
        "[...document.querySelectorAll('.ctxmenu button')]\
         .find(b=>b.textContent.includes('新建子对话')).click()",
    );
    assert!(
        cdp.wait_for(
            "[...document.querySelectorAll('.sessrow b')]\
             .some(b=>b.textContent.includes('子对话甲'))",
            6_000
        ),
        "新建子对话自动展开父链（折叠同步）"
    );
    // 回到父对话（节点/作用域都在它身上）
    cdp.eval(
        "[...document.querySelectorAll('.sessrow')]\
         .find(x=>x.textContent.includes('父对话')).click()",
    );
    sleep_ms(500);

    // 模型菜单定位 + 外部关闭 + resize 重定位
    cdp.eval("document.querySelector('#modelBtn').click()");
    sleep_ms(250);
    let pop1 = cdp.eval(
        "(()=>{const r=document.querySelector('.model-pop').getBoundingClientRect();\
         return {l:r.left,t:r.top,r:r.right,b:r.bottom,w:innerWidth,h:innerHeight}})()",
    );
    assert!(
        pop1["l"].as_f64().unwrap_or(-1.0) >= 0.0
            && pop1["t"].as_f64().unwrap_or(-1.0) >= 0.0
            && pop1["r"].as_f64().unwrap_or(9999.0) <= pop1["w"].as_f64().unwrap_or(0.0)
            && pop1["b"].as_f64().unwrap_or(9999.0) <= pop1["h"].as_f64().unwrap_or(0.0),
        "模型菜单在视口内: {pop1}"
    );
    set_viewport(&mut cdp, 390, 844);
    sleep_ms(350);
    let pop2 = cdp.eval(
        "(()=>{const el=document.querySelector('.model-pop');\
         if(!el)return null;const r=el.getBoundingClientRect();\
         return {l:r.left,r:r.right,b:r.bottom,w:innerWidth,h:innerHeight}})()",
    );
    assert!(
        pop2.is_null()
            || (pop2["l"].as_f64().unwrap_or(-1.0) >= 0.0
                && pop2["r"].as_f64().unwrap_or(9999.0) <= pop2["w"].as_f64().unwrap_or(0.0)
                && pop2["b"].as_f64().unwrap_or(9999.0) <= pop2["h"].as_f64().unwrap_or(0.0)),
        "resize 后模型菜单重定位/关闭不溢出: {pop2}"
    );
    cdp.eval(
        "document.querySelector('header')\
         .dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))",
    );
    sleep_ms(200);
    assert_eq!(
        cdp.eval("!document.querySelector('.model-pop')"),
        json!(true),
        "点外部关闭模型菜单"
    );
    set_viewport(&mut cdp, 1280, 800);
    sleep_ms(300);
    cdp.eval("document.querySelector('#permMenuBtn').click()");
    sleep_ms(250);
    let perm = cdp.eval(
        "(()=>{const r=document.querySelector('.perm-menu').getBoundingClientRect();\
         return {l:r.left,r:r.right,b:r.bottom,w:innerWidth,h:innerHeight}})()",
    );
    assert!(
        perm["l"].as_f64().unwrap_or(-1.0) >= 0.0
            && perm["r"].as_f64().unwrap_or(9999.0) <= perm["w"].as_f64().unwrap_or(0.0)
            && perm["b"].as_f64().unwrap_or(9999.0) <= perm["h"].as_f64().unwrap_or(0.0),
        "权限菜单在视口内: {perm}"
    );
    cdp.eval(
        "document.dispatchEvent(new KeyboardEvent('keydown',\
         {key:'Escape',bubbles:true}))",
    );
    sleep_ms(150);
    assert_eq!(
        cdp.eval("!document.querySelector('.perm-menu')"),
        json!(true),
        "Esc 关闭权限菜单"
    );

    // 发送保留：附件 + 落库失败不丢，成功才清
    let attach = dist_tmp.path().join("attach-test.txt");
    std::fs::write(&attach, "附件内容").unwrap();
    let doc = cdp.call("DOM.getDocument", json!({}));
    let file_node = cdp.call(
        "DOM.querySelector",
        json!({ "nodeId": doc["root"]["nodeId"], "selector": "input[type=file]" }),
    );
    cdp.call(
        "DOM.setFileInputFiles",
        json!({ "nodeId": file_node["nodeId"],
                "files": [attach.to_string_lossy().to_string()] }),
    );
    assert!(
        cdp.wait_for("document.querySelector('.attach-chip')", 6_000),
        "附件 chip 出现"
    );
    cdp.eval(
        "(()=>{const ta=document.querySelector('#input');\
         const set=Object.getOwnPropertyDescriptor(\
           HTMLTextAreaElement.prototype,'value').set;\
         set.call(ta,'保留测试消息');\
         ta.dispatchEvent(new Event('input',{bubbles:true}))})()",
    );
    let _ = common::cdp::http_req(port, "GET", "/__fail", None);
    cdp.eval("document.querySelector('#sendBtn').click()");
    sleep_ms(900);
    let kept = cdp.eval(
        "({text:document.querySelector('#input').value,\
          chip:!!document.querySelector('.attach-chip')})",
    );
    assert!(
        kept["text"] == json!("保留测试消息") && kept["chip"] == json!(true),
        "落库失败保留输入与附件: {kept}"
    );
    cdp.eval("document.querySelector('#sendBtn').click()");
    sleep_ms(1200);
    let cleared = cdp.eval(
        "({text:document.querySelector('#input').value,\
          chip:!!document.querySelector('.attach-chip')})",
    );
    assert!(
        cleared["text"] == json!("") && cleared["chip"] == json!(false),
        "发送成功才清输入与附件: {cleared}"
    );

    // 作用域：右栏开关真生效 + 父缩小级联子
    assert_eq!(
        cdp.eval("!!document.querySelector('#right .scope .switch')"),
        json!(true),
        "右栏作用域开关存在"
    );
    cdp.eval("document.querySelector('#right .scope .switch').click()");
    sleep_ms(300);
    let scopes1 = cdp.eval("JSON.parse(localStorage.getItem('memchain-scopes'))");
    assert!(
        scopes1["p1"]["mcp"].as_array().map(|a| a.len()) == Some(0)
            && scopes1["c1"]["mcp"].as_array().map(|a| a.len()) == Some(0),
        "右栏关作用域持久化且级联子对话: {scopes1}"
    );
    // 子对话作用域面板：父上限为空，beta 禁用
    cdp.eval(
        "(()=>{const r=[...document.querySelectorAll('.sessrow')]\
         .find(x=>x.textContent.includes('子对话甲'));\
         r.dispatchEvent(new MouseEvent('contextmenu',\
           {bubbles:true,clientX:120,clientY:240}))})()",
    );
    assert!(
        cdp.wait_for("document.querySelector('.ctxmenu.show')", 6_000),
        "右键菜单（子）"
    );
    cdp.eval(
        "[...document.querySelectorAll('.ctxmenu button')]\
         .find(b=>b.textContent.includes('MCP 作用域')).click()",
    );
    assert!(
        cdp.wait_for("document.querySelector('.scope-search')", 6_000),
        "作用域面板"
    );
    sleep_ms(600);
    let beta_disabled = cdp.eval(
        "(()=>{const row=[...document.querySelectorAll('.v39-row')]\
         .find(x=>x.textContent.includes('beta'));\
         return row?row.querySelector('.switch').disabled:null})()",
    );
    assert_eq!(beta_disabled, json!(true), "子对话超出父上限的开关禁用");
    cdp.eval(
        "[...document.querySelectorAll('.mc-btns button')]\
         .find(b=>b.textContent.includes('完成')).click()",
    );
    sleep_ms(200);

    // 控制台 TAG 编号一致 + 点节点同步页签 + 记错本页签
    cdp.eval(
        "[...document.querySelectorAll('.sessrow')]\
         .find(x=>x.textContent.includes('父对话')).click()",
    );
    sleep_ms(500);
    cdp.eval("document.querySelector('[aria-label=\"链式记忆控制台\"]').click()");
    assert!(
        cdp.wait_for("document.querySelector('#graphWrap.show')", 6_000),
        "控制台打开"
    );
    sleep_ms(400);
    cdp.eval(
        "[...document.querySelectorAll('#sideTabs button')]\
         .find(b=>b.textContent.startsWith('Log')).click()",
    );
    sleep_ms(200);
    let log_text = cdp.eval("document.querySelector('#graphSide').textContent");
    let log_text = log_text.as_str().unwrap_or("");
    assert!(
        log_text.contains("TAG#1") && log_text.contains("TAG#3") && !log_text.contains("TAG#0"),
        "Log 编号 1 基且与树序一致（无 TAG#0）: {log_text}"
    );
    cdp.eval(
        "[...document.querySelectorAll('.log-item')]\
         .find(x=>x.textContent.includes('记错节点')).click()",
    );
    sleep_ms(250);
    let detail1 = cdp.eval(
        "({badge:document.querySelector('.id-badge')?.textContent,\
          tab:[...document.querySelectorAll('#sideTabs button.on')][0]?.textContent})",
    );
    assert!(
        detail1["badge"] == json!("TAG#3") && detail1["tab"] == json!("Detail"),
        "点 Log 节点同步 Detail 且编号 TAG#3: {detail1}"
    );
    cdp.eval(
        "[...document.querySelectorAll('#sideTabs button')]\
         .find(b=>b.textContent.startsWith('记错本')).click()",
    );
    sleep_ms(200);
    let mk_text = cdp.eval("document.querySelector('#graphSide').textContent");
    assert!(
        mk_text.as_str().unwrap_or("").contains("TAG#3 · 记错节点"),
        "记错本页签显示原编号 TAG#3（筛选不重排）: {mk_text}"
    );
    cdp.eval(
        "[...document.querySelectorAll('#graphSide .hint-item')]\
         .find(x=>x.textContent.includes('记错节点')).click()",
    );
    sleep_ms(200);
    assert_eq!(
        cdp.eval("document.querySelector('.id-badge')?.textContent==='TAG#3'"),
        json!(true),
        "点记错本节点同步 Detail"
    );
    cdp.eval(
        "[...document.querySelectorAll('#graphBar .chip-btn')]\
         .find(b=>b.textContent.includes('纵横表')).click()",
    );
    sleep_ms(250);
    let table_text = cdp.eval("document.querySelector('#tableBody')?.textContent||''");
    let table_text = table_text.as_str().unwrap_or("");
    assert!(
        table_text.contains("TAG#1")
            && table_text.contains("TAG#3")
            && !table_text.contains("TAG#0"),
        "纵横表编号与树序一致: {table_text}"
    );
    cdp.eval("document.querySelector('#tableMask').click()");
    sleep_ms(150);
    cdp.eval(
        "[...document.querySelectorAll('#graphBar .chip-btn')]\
         .find(b=>b.textContent.includes('返回对话')).click()",
    );
    sleep_ms(200);

    // 最大化点黑白（浏览器里圆点隐藏，查计算色）
    let max_bg =
        cdp.eval("getComputedStyle(document.querySelector('.mc-dot.max')).backgroundColor");
    assert_eq!(max_bg, json!("rgb(16, 16, 19)"), "最大化点为黑（非绿）");

    // ---- 小屏抽屉 ----
    set_viewport(&mut cdp, 390, 844);
    sleep_ms(400);
    assert_eq!(
        cdp.eval(
            "getComputedStyle(document.querySelector('#left')).display==='none'\
             &&getComputedStyle(document.querySelector('#menuBtn')).display!=='none'"
        ),
        json!(true),
        "小屏左栏默认收起、菜单钮可见"
    );
    cdp.eval("document.querySelector('#menuBtn').click()");
    sleep_ms(300);
    let drawer_l = cdp.eval(
        "(()=>{const r=document.querySelector('#left').getBoundingClientRect();\
         return {l:r.left,r:r.right,mask:!!document.querySelector('.drawer-mask')}})()",
    );
    assert!(
        drawer_l["l"].as_f64().unwrap_or(-1.0) >= 0.0
            && drawer_l["r"].as_f64().unwrap_or(9999.0) <= 390.0
            && drawer_l["mask"] == json!(true),
        "左抽屉打开+遮罩: {drawer_l}"
    );
    cdp.eval("document.querySelector('.drawer-mask').click()");
    sleep_ms(250);
    assert_eq!(
        cdp.eval("getComputedStyle(document.querySelector('#left')).display==='none'"),
        json!(true),
        "点遮罩关左抽屉"
    );
    cdp.eval("document.querySelector('#menuBtn').click()");
    sleep_ms(250);
    cdp.eval(
        "[...document.querySelectorAll('.sessrow')]\
         .find(x=>x.textContent.includes('其它对话')).click()",
    );
    sleep_ms(300);
    assert_eq!(
        cdp.eval("getComputedStyle(document.querySelector('#left')).display==='none'"),
        json!(true),
        "抽屉里选会话自动关闭"
    );
    cdp.eval("document.querySelector('#memBtn').click()");
    sleep_ms(300);
    let drawer_r = cdp.eval(
        "(()=>{const el=document.querySelector('#right');\
         const r=el.getBoundingClientRect();\
         return {disp:getComputedStyle(el).display,l:r.left,r:r.right}})()",
    );
    assert!(
        drawer_r["disp"] != json!("none")
            && drawer_r["l"].as_f64().unwrap_or(-1.0) >= 0.0
            && drawer_r["r"].as_f64().unwrap_or(9999.0) <= 390.0,
        "右抽屉打开且在视口内: {drawer_r}"
    );
    cdp.eval("document.querySelector('.drawer-mask').click()");
    sleep_ms(250);
    assert_eq!(
        cdp.eval("getComputedStyle(document.querySelector('#right')).display==='none'"),
        json!(true),
        "点遮罩关右抽屉"
    );
    // 设置小屏
    cdp.eval("document.querySelector('#menuBtn').click()");
    sleep_ms(250);
    cdp.eval("document.querySelector('#left .ub-btn').click()");
    assert!(
        cdp.wait_for("document.querySelector('#setMask .modal')", 6_000),
        "设置弹窗"
    );
    sleep_ms(300);
    let set_rect = cdp.eval(
        "(()=>{const r=document.querySelector('#setMask .modal')\
         .getBoundingClientRect();\
         return {l:r.left,r:r.right,t:r.top,b:r.bottom}})()",
    );
    assert!(
        set_rect["l"].as_f64().unwrap_or(-1.0) >= 0.0
            && set_rect["r"].as_f64().unwrap_or(9999.0) <= 390.0
            && set_rect["t"].as_f64().unwrap_or(-1.0) >= 0.0
            && set_rect["b"].as_f64().unwrap_or(9999.0) <= 844.0,
        "设置弹窗小屏在视口内: {set_rect}"
    );
    cdp.eval("document.querySelector('#setMask .set-close').click()");
    sleep_ms(200);
    // 控制台小屏返回
    cdp.eval("document.querySelector('[aria-label=\"链式记忆控制台\"]').click()");
    assert!(
        cdp.wait_for("document.querySelector('#graphWrap.show')", 6_000),
        "控制台小屏打开"
    );
    sleep_ms(300);
    let back_visible = cdp.eval(
        "(()=>{const b=[...document.querySelectorAll('#graphBar .chip-btn')]\
         .find(x=>x.textContent.includes('返回对话'));\
         const r=b.getBoundingClientRect();\
         return r.width>0&&r.left>=0&&r.right<=390})()",
    );
    assert_eq!(back_visible, json!(true), "控制台小屏返回钮可见");
    cdp.eval(
        "[...document.querySelectorAll('#graphBar .chip-btn')]\
         .find(b=>b.textContent.includes('返回对话')).click()",
    );
    sleep_ms(200);
    assert_eq!(
        cdp.eval("!document.querySelector('#graphWrap.show')"),
        json!(true),
        "控制台小屏可返回关闭"
    );
}
