//! 验证码注册全链（由 tests/auth-code-register.mjs 等价迁移）：
//! mock SMTP（明文本地，std TcpListener）发码 → 错码拒绝 →
//! 对码注册 → 登录；未配发信时注册/发码必须拒绝并引导配置，
//! 不降级绕过。原 JS 经隔离 sidecar HTTP 打路由；业务逻辑全在
//! Rust core，这里直调对应 op（app.health / auth.register /
//! auth.sendCode / mail.test / auth.login），发信配置经
//! spawn_env 传 MEMCHAIN_SMTP_*（假授权码只走环境变量，
//! 不落盘不进仓），两阶段共用同一数据目录、重起 core 进程
//! （与原 JS 同 DATA 重起 sidecar 一致）。

mod common;

use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use common::{Core, Ctx, TempDir};
use serde_json::{json, Value};

/// mock SMTP：AUTH LOGIN 明文，捕获 DATA 正文（原 JS net 服务
/// 同口径）。邮件在回 250 前入列，core 返回时断言即可见。
struct MockSmtp {
    port: u16,
    mails: Arc<Mutex<Vec<String>>>,
}

impl MockSmtp {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let mails: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let captured = mails.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { continue };
                let captured = captured.clone();
                std::thread::spawn(move || handle_smtp_conn(stream, captured));
            }
        });
        MockSmtp { port, mails }
    }

    fn mail_count(&self) -> usize {
        self.mails.lock().unwrap().len()
    }

    fn last_mail(&self) -> String {
        self.mails
            .lock()
            .unwrap()
            .last()
            .cloned()
            .unwrap_or_default()
    }
}

fn handle_smtp_conn(mut stream: TcpStream, mails: Arc<Mutex<Vec<String>>>) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut reply = |text: &str| {
        let _ = stream.write_all(text.as_bytes());
        let _ = stream.flush();
    };
    reply("220 mock ESMTP\r\n");
    // AUTH LOGIN 两步：0=未开始 1=已回 Username 挑战 2=已回
    // Password 挑战（下一步任意行按授权码行回 235）
    let mut auth_step = 0;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        let cmd = line
            .split_whitespace()
            .next()
            .unwrap_or("")
            .to_ascii_uppercase();
        match cmd.as_str() {
            "EHLO" | "HELO" => reply("250 mock\r\n"),
            "AUTH" => {
                auth_step = 1;
                reply("334 VXNlcm5hbWU6\r\n");
            }
            "MAIL" | "RCPT" => reply("250 OK\r\n"),
            "DATA" => {
                reply("354 End with . on its own line\r\n");
                let mut data = String::new();
                loop {
                    let mut row = String::new();
                    if reader.read_line(&mut row).unwrap_or(0) == 0 {
                        return;
                    }
                    if row.trim_end_matches(['\r', '\n']) == "." {
                        break;
                    }
                    data.push_str(&row);
                }
                mails.lock().unwrap().push(data);
                reply("250 OK queued\r\n");
            }
            "QUIT" => {
                reply("221 Bye\r\n");
                return;
            }
            _ if auth_step == 1 => {
                auth_step = 2;
                reply("334 UGFzc3dvcmQ6\r\n");
            }
            _ => reply("235 Authentication successful\r\n"),
        }
    }
}

/// 邮件正文里的 6 位验证码（原 JS /验证码是 (\d{6})/ 同口径）。
fn extract_code(mail: &str) -> Option<String> {
    let rest = mail.split("验证码是 ").nth(1)?;
    let code: String = rest.chars().take(6).collect();
    (code.len() == 6 && code.bytes().all(|b| b.is_ascii_digit())).then_some(code)
}

fn reason(body: &Value) -> &str {
    body["reason"].as_str().unwrap_or_default()
}

#[test]
fn auth_code_register_full_chain() {
    let smtp = MockSmtp::start();
    let tmp = TempDir::new("auth-code");

    // 1) 未配发信：注册与发码都拒绝，引导去设置 → 账号
    let mut core = Core::spawn(tmp.path(), Ctx::Sidecar);
    let h = core.op("app.health");
    assert_eq!(
        h.body["mail"],
        json!(false),
        "未配发信 health.mail=false: {}",
        h.body
    );
    let r = core.op_body(
        "auth.register",
        json!({ "email": "a@test.cn", "password": "secret1", "code": "123456" }),
    );
    assert!(
        r.status == 503 && reason(&r.body) == "mail_not_configured",
        "未配发信注册拒绝 503: status={} body={}",
        r.status,
        r.body
    );
    assert!(
        r.hint().contains("设置 → 账号") && r.hint().contains("授权码"),
        "拒绝提示引导设置→账号填邮箱+授权码: {}",
        r.hint()
    );
    let r = core.op_body("auth.sendCode", json!({ "email": "a@test.cn" }));
    assert!(
        r.status == 503 && reason(&r.body) == "mail_not_configured",
        "未配发信发码拒绝 503: status={} body={}",
        r.status,
        r.body
    );
    drop(core);

    // 2) 配 mock SMTP（假授权码，只走环境变量，不落盘不进仓）
    let smtp_port = smtp.port.to_string();
    let mut core = Core::spawn_env(
        tmp.path(),
        Ctx::Sidecar,
        &[
            ("MEMCHAIN_SMTP_HOST", "127.0.0.1"),
            ("MEMCHAIN_SMTP_PORT", &smtp_port),
            ("MEMCHAIN_SMTP_SSL", "0"),
            ("MEMCHAIN_SMTP_USER", "sender@test.cn"),
            ("MEMCHAIN_SMTP_PASS", "mock-auth-code"),
        ],
    );
    let h = core.op("app.health");
    assert_eq!(
        h.body["mail"],
        json!(true),
        "配发信 health.mail=true: {}",
        h.body
    );

    let r = core.op_body("mail.test", json!({ "to": "a@test.cn" }));
    assert!(r.ok(), "测试邮件可发: status={} body={}", r.status, r.body);

    let r = core.op_body(
        "auth.register",
        json!({ "email": "a@test.cn", "password": "secret1" }),
    );
    assert!(
        r.status == 400 && reason(&r.body) == "code_required",
        "不填验证码注册拒绝: status={} body={}",
        r.status,
        r.body
    );

    let before = smtp.mail_count();
    let r = core.op_body("auth.sendCode", json!({ "email": "a@test.cn" }));
    assert!(
        r.ok() && r.body["expiresIn"] == 300 && r.body["cooldown"] == 60,
        "发码成功 5 分钟/60 秒冷却标注: status={} body={}",
        r.status,
        r.body
    );
    assert_eq!(smtp.mail_count(), before + 1, "mock SMTP 真收到验证码邮件");
    let code = extract_code(&smtp.last_mail()).expect("邮件正文含 6 位验证码");

    let r = core.op_body("auth.sendCode", json!({ "email": "a@test.cn" }));
    assert!(
        r.status == 429 && reason(&r.body) == "code_cooldown",
        "60 秒内重发冷却 429: status={} body={}",
        r.status,
        r.body
    );

    let wrong = if code == "000000" { "111111" } else { "000000" };
    let r = core.op_body(
        "auth.register",
        json!({ "email": "a@test.cn", "password": "secret1", "code": wrong }),
    );
    assert!(
        r.status == 400 && reason(&r.body) == "code_wrong",
        "错码注册拒绝: status={} body={}",
        r.status,
        r.body
    );

    let r = core.op_body(
        "auth.register",
        json!({ "email": "a@test.cn", "password": "secret1", "code": code }),
    );
    assert!(
        r.ok()
            && r.body["codeVerified"] == json!(true)
            && r.body["token"].as_str().is_some_and(|t| !t.is_empty()),
        "对码注册成功 codeVerified: status={} body={}",
        r.status,
        r.body
    );

    let r = core.op_body(
        "auth.register",
        json!({ "email": "a@test.cn", "password": "secret1", "code": code }),
    );
    assert_eq!(r.status, 409, "重复注册 409: body={}", r.body);

    let r = core.op_body(
        "auth.login",
        json!({ "email": "a@test.cn", "password": "wrong-pass" }),
    );
    assert_eq!(r.status, 401, "错密码登录 401: body={}", r.body);
    let r = core.op_body(
        "auth.login",
        json!({ "email": "a@test.cn", "password": "secret1" }),
    );
    assert!(
        r.ok() && r.body["token"].as_str().is_some_and(|t| !t.is_empty()),
        "登录成功: status={} body={}",
        r.status,
        r.body
    );
}
