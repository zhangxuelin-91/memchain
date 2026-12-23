//! 原生 SMTP 发信客户端（口径对齐 sidecar `smtpSend`/`sendMailRaw`，
//! 无 lettre 等重依赖）：隐式 TLS（465，`ssl=true` 默认）/ 明文（25）/
//! STARTTLS（587，`starttls=true` 时，sidecar 没有、这里补齐）。
//! TLS 用 rustls + webpki-roots，与模型 HTTP 客户端同一套根证书。
//!
//! 密钥（SMTP 授权码）只由调用方传入、只进 AUTH LOGIN 的 base64 行，
//! 不落盘、不进 Debug/错误文本。对话逻辑与传输分离
//! （[`smtp_dialogue`] 吃任意 Read+Write），mock 服务器可测全流程。

use std::fmt;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::Duration;

use crate::b64;

pub const SMTP_TIMEOUT: Duration = Duration::from_secs(20);

/// 发信配置。`host`/`port` 缺省口径与 sidecar 一致
/// （smtp.qq.com:465 SSL，调用方预填）；`from` 为空时用 `user`。
#[derive(Clone)]
pub struct SmtpConfig {
    pub host: String,
    pub port: u16,
    /// 隐式 TLS（连上即 TLS，465 口径）。与 `starttls` 二选一。
    pub ssl: bool,
    /// 明文连上后 EHLO → STARTTLS 升级再 EHLO（587 口径）。
    pub starttls: bool,
    pub user: String,
    pub pass: String,
    pub from: String,
    pub timeout: Duration,
}

impl SmtpConfig {
    pub fn new(user: impl Into<String>, pass: impl Into<String>) -> Self {
        Self {
            host: "smtp.qq.com".to_string(),
            port: 465,
            ssl: true,
            starttls: false,
            user: user.into(),
            pass: pass.into(),
            from: String::new(),
            timeout: SMTP_TIMEOUT,
        }
    }

    pub fn from_addr(&self) -> &str {
        if self.from.is_empty() {
            &self.user
        } else {
            &self.from
        }
    }

    /// 配置校验：未填 user/pass 按 sidecar `mail_not_configured`
    /// （503）；地址含空白/尖括号/换行直接拒（防 SMTP 头注入）。
    pub fn validate(&self) -> Result<(), MailError> {
        if self.user.trim().is_empty() || self.pass.is_empty() {
            return Err(MailError {
                status: 503,
                reason: "mail_not_configured".to_string(),
                message:
                    "发信通道未配置：服务器已预填，只需到设置 → 账号填发信邮箱和授权码保存一次"
                        .to_string(),
            });
        }
        if self.host.trim().is_empty() {
            return Err(MailError::config("SMTP 服务器地址不能为空"));
        }
        check_addr("发信邮箱", &self.user)?;
        check_addr("发件地址", self.from_addr())?;
        Ok(())
    }
}

impl fmt::Debug for SmtpConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SmtpConfig")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("ssl", &self.ssl)
            .field("starttls", &self.starttls)
            .field("user", &self.user)
            .field("pass", &"…（已设置）")
            .field("from", &self.from)
            .finish()
    }
}

/// 一封待发邮件（纯文本，sidecar 口径）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailMessage {
    pub to: String,
    pub subject: String,
    pub text: String,
}

/// 发信失败。`message` 保持 sidecar 形态（`smtp <服务器末行>` 或
/// 传输原因），`hint()` 给 UI 的平实文案（535/授权码单独点明）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MailError {
    pub status: u16,
    pub reason: String,
    pub message: String,
}

impl MailError {
    fn config(message: impl Into<String>) -> Self {
        Self {
            status: 400,
            reason: "mail_config".to_string(),
            message: message.into(),
        }
    }
    fn smtp(last_line: &str) -> Self {
        Self {
            status: 502,
            reason: "smtp_error".to_string(),
            message: format!("smtp {}", last_line.trim()),
        }
    }
    fn transport(message: impl Into<String>) -> Self {
        Self {
            status: 502,
            reason: "smtp_error".to_string(),
            message: message.into(),
        }
    }

    /// UI hint（sidecar /api/mail/test 与 send-code 的映射口径）。
    pub fn hint(&self) -> String {
        if self.reason == "mail_not_configured" || self.status == 400 {
            return self.message.clone();
        }
        let m = self.message.to_lowercase();
        if m.contains("535") || m.contains("auth") {
            "发信失败：授权码不对或已失效，去 QQ 邮箱重新生成授权码再填".to_string()
        } else if m.contains("timeout") || m.contains("超时") {
            "发信失败：连接 SMTP 服务器超时，检查网络后重试".to_string()
        } else {
            format!(
                "发信失败：{}。检查授权码是否正确、SMTP 是否已开启",
                self.message
            )
        }
    }
}

impl fmt::Display for MailError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for MailError {}

fn check_addr(what: &str, addr: &str) -> Result<(), MailError> {
    if addr.is_empty()
        || addr
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '<' | '>' | '"' | ','))
        || !addr.contains('@')
    {
        return Err(MailError::config(format!("{what}不合法：{addr}")));
    }
    Ok(())
}

/// 组 DATA 正文（纯函数）：头 + 空行 + 正文，CRLF 归一化 +
/// dot-stuffing（行首 `.` 加倍），sidecar 原实现没做 dot-stuffing，
/// 正文含单独一行 `.` 会被服务器提前截断，这里补齐。
/// 主题走 RFC 2047 B 编码（sidecar 口径），中文不乱码。
pub fn build_message(from: &str, msg: &MailMessage) -> String {
    let mut out = format!(
        "From: 忆链 MemChain <{from}>\r\nTo: <{}>\r\nSubject: =?UTF-8?B?{}?=\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n",
        msg.to,
        b64::encode(msg.subject.as_bytes())
    );
    let normalized = msg.text.replace("\r\n", "\n").replace('\r', "\n");
    for line in normalized.split('\n') {
        if line.starts_with('.') {
            out.push('.');
        }
        out.push_str(line);
        out.push_str("\r\n");
    }
    out
}

/// 读一条 SMTP 应答（多行 `250-...` 直到 `250 ` 末行），
/// 返回 (状态码, 末行原文)。EOF/格式不对按传输错误。
fn read_reply<R: BufRead>(reader: &mut R) -> Result<(u16, String), MailError> {
    loop {
        let mut line = String::new();
        let n = reader.read_line(&mut line).map_err(|e| {
            if e.kind() == io::ErrorKind::WouldBlock || e.kind() == io::ErrorKind::TimedOut {
                MailError::transport("smtp timeout")
            } else {
                MailError::transport(format!("smtp 读取失败：{e}"))
            }
        })?;
        if n == 0 {
            return Err(MailError::transport("smtp 连接被服务器关闭"));
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        let code: u16 = trimmed
            .get(..3)
            .and_then(|s| s.parse().ok())
            .ok_or_else(|| MailError::transport(format!("smtp 应答不合法：{trimmed}")))?;
        match trimmed.as_bytes().get(3) {
            Some(b'-') => continue, // 多行应答的中间行
            _ => return Ok((code, trimmed.to_string())),
        }
    }
}

fn expect<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    cmd: Option<&str>,
    want: &[u16],
) -> Result<(u16, String), MailError> {
    if let Some(cmd) = cmd {
        writer
            .write_all(cmd.as_bytes())
            .and_then(|_| writer.write_all(b"\r\n"))
            .and_then(|_| writer.flush())
            .map_err(|e| MailError::transport(format!("smtp 发送失败：{e}")))?;
    }
    let (code, last) = read_reply(reader)?;
    if want.contains(&code) {
        Ok((code, last))
    } else {
        Err(MailError::smtp(&last))
    }
}

/// 读写同体适配：TLS 流（StreamOwned）不可克隆，读缓冲与写句柄
/// 共享同一对象（单线程对话，RefCell 足够）。
struct Half<'a, S>(&'a std::cell::RefCell<&'a mut S>);
impl<S: Read> Read for Half<'_, S> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        self.0.borrow_mut().read(buf)
    }
}
impl<S: Write> Write for Half<'_, S> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.borrow_mut().write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.borrow_mut().flush()
    }
}

/// SMTP 对话主体（已连通、如需 TLS 已升级的流上跑）：
/// 问候 → EHLO → AUTH LOGIN → MAIL/RCPT/DATA → QUIT。
/// DATA 被接受后即视为已发，QUIT 应答异常不翻案。
pub fn smtp_dialogue<S: Read + Write>(
    stream: &mut S,
    cfg: &SmtpConfig,
    msg: &MailMessage,
) -> Result<(), MailError> {
    cfg.validate()?;
    check_addr("收件邮箱", &msg.to)?;
    let cell = std::cell::RefCell::new(stream);
    let mut reader = BufReader::new(Half(&cell));
    let mut writer = Half(&cell);
    expect(&mut reader, &mut writer, None, &[220])?;
    expect(
        &mut reader,
        &mut writer,
        Some("EHLO memchain.local"),
        &[250],
    )?;
    auth_and_send(&mut reader, &mut writer, cfg, msg)
}

fn auth_and_send<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    cfg: &SmtpConfig,
    msg: &MailMessage,
) -> Result<(), MailError> {
    expect(reader, writer, Some("AUTH LOGIN"), &[334])?;
    expect(
        reader,
        writer,
        Some(&b64::encode(cfg.user.as_bytes())),
        &[334],
    )?;
    expect(
        reader,
        writer,
        Some(&b64::encode(cfg.pass.as_bytes())),
        &[235],
    )?;
    expect(
        reader,
        writer,
        Some(&format!("MAIL FROM:<{}>", cfg.from_addr())),
        &[250],
    )?;
    expect(
        reader,
        writer,
        Some(&format!("RCPT TO:<{}>", msg.to)),
        &[250, 251],
    )?;
    expect(reader, writer, Some("DATA"), &[354])?;
    let body = build_message(cfg.from_addr(), msg);
    writer
        .write_all(body.as_bytes())
        .and_then(|_| writer.write_all(b".\r\n"))
        .and_then(|_| writer.flush())
        .map_err(|e| MailError::transport(format!("smtp 发送失败：{e}")))?;
    let (code, last) = read_reply(reader)?;
    if code != 250 {
        return Err(MailError::smtp(&last));
    }
    // 已被服务器接受；QUIT 只是礼貌收尾，失败不翻案
    let _ = writer.write_all(b"QUIT\r\n");
    let _ = writer.flush();
    let _ = read_reply(reader);
    Ok(())
}

fn tls_config() -> Result<Arc<rustls::ClientConfig>, MailError> {
    let roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    // ring provider 与 reqwest rustls-tls（__rustls-ring）同口径；
    // 上游因无后量子算法标 deprecated，本项目 HTTP 侧同样在用它
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| MailError::transport(format!("smtp TLS 初始化失败：{e}")))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(Arc::new(config))
}

fn tls_wrap(
    tcp: TcpStream,
    host: &str,
) -> Result<rustls::StreamOwned<rustls::ClientConnection, TcpStream>, MailError> {
    let server_name = rustls::pki_types::ServerName::try_from(host.to_string())
        .map_err(|_| MailError::config(format!("SMTP 服务器地址不合法：{host}")))?;
    let conn = rustls::ClientConnection::new(tls_config()?, server_name)
        .map_err(|e| MailError::transport(format!("smtp TLS 初始化失败：{e}")))?;
    Ok(rustls::StreamOwned::new(conn, tcp))
}

fn connect_tcp(cfg: &SmtpConfig) -> Result<TcpStream, MailError> {
    let addrs: Vec<_> = (cfg.host.as_str(), cfg.port)
        .to_socket_addrs()
        .map_err(|e| MailError::transport(format!("smtp 服务器地址解析失败：{e}")))?
        .collect();
    if addrs.is_empty() {
        return Err(MailError::transport("smtp 服务器地址解析为空"));
    }
    let mut last_err: Option<io::Error> = None;
    for addr in addrs {
        match TcpStream::connect_timeout(&addr, cfg.timeout) {
            Ok(stream) => {
                let _ = stream.set_read_timeout(Some(cfg.timeout));
                let _ = stream.set_write_timeout(Some(cfg.timeout));
                return Ok(stream);
            }
            Err(e) => last_err = Some(e),
        }
    }
    let e = last_err.unwrap();
    if e.kind() == io::ErrorKind::TimedOut {
        Err(MailError::transport("smtp timeout"))
    } else {
        Err(MailError::transport(format!("smtp 连接失败：{e}")))
    }
}

/// 真发一封（阻塞，调用方放阻塞线程）：按 ssl/starttls 选传输，
/// 密钥只进 AUTH 行，不落盘。
pub fn send_mail(cfg: &SmtpConfig, msg: &MailMessage) -> Result<(), MailError> {
    cfg.validate()?;
    check_addr("收件邮箱", &msg.to)?;
    let tcp = connect_tcp(cfg)?;
    if cfg.ssl {
        let mut tls = tls_wrap(tcp, &cfg.host)?;
        smtp_dialogue(&mut tls, cfg, msg)
    } else if cfg.starttls {
        // 明文问候 + EHLO → STARTTLS → TLS 升级 → 重新 EHLO（RFC 3207）
        let mut plain = tcp;
        {
            let cell = std::cell::RefCell::new(&mut plain);
            let mut reader = BufReader::new(Half(&cell));
            let mut writer = Half(&cell);
            expect(&mut reader, &mut writer, None, &[220])?;
            expect(
                &mut reader,
                &mut writer,
                Some("EHLO memchain.local"),
                &[250],
            )?;
            expect(&mut reader, &mut writer, Some("STARTTLS"), &[220])?;
            // BufReader 里不能残留预读字节（服务器此时不应再说话）；
            // 有残留说明协议错位，宁可报错不带病升级
            if !reader.buffer().is_empty() {
                return Err(MailError::transport("smtp STARTTLS 前收到多余数据"));
            }
        }
        let mut tls = tls_wrap(plain, &cfg.host)?;
        // TLS 后须重新 EHLO，但不再有 220 问候：手工先 EHLO 再续 AUTH
        {
            let cell = std::cell::RefCell::new(&mut tls);
            let mut reader = BufReader::new(Half(&cell));
            let mut writer = Half(&cell);
            expect(
                &mut reader,
                &mut writer,
                Some("EHLO memchain.local"),
                &[250],
            )?;
            if !reader.buffer().is_empty() {
                return Err(MailError::transport("smtp STARTTLS 后收到多余数据"));
            }
            return auth_and_send(&mut reader, &mut writer, cfg, msg);
        }
    } else {
        let mut plain = tcp;
        smtp_dialogue(&mut plain, cfg, msg)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    /// 一次性 mock SMTP 服务器（明文）：按脚本逐行应答并记录收到的行，
    /// DATA 段收至单独一行 `.`。`script` 为 (期望命令前缀, 应答) 序列，
    /// 问候先行发出。返回 (port, 记录句柄)。
    fn mock_smtp(
        greeting: &'static str,
        replies: Vec<(&'static str, &'static str)>,
    ) -> (u16, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut writer = stream;
            let mut seen: Vec<String> = Vec::new();
            writer.write_all(greeting.as_bytes()).unwrap();
            let mut idx = 0;
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    break;
                }
                let line = line.trim_end_matches(['\r', '\n']).to_string();
                seen.push(line.clone());
                if idx < replies.len() && line.starts_with(replies[idx].0) {
                    writer.write_all(replies[idx].1.as_bytes()).unwrap();
                    idx += 1;
                    if line == "DATA" {
                        // 收正文至单独一行 .
                        loop {
                            let mut body = String::new();
                            if reader.read_line(&mut body).unwrap_or(0) == 0 {
                                break;
                            }
                            let body = body.trim_end_matches(['\r', '\n']).to_string();
                            seen.push(body.clone());
                            if body == "." {
                                break;
                            }
                        }
                        writer.write_all(b"250 OK queued\r\n").unwrap();
                    }
                }
                if line == "QUIT" {
                    writer.write_all(b"221 Bye\r\n").unwrap();
                    break;
                }
            }
            seen
        });
        (port, handle)
    }

    fn plain_cfg(port: u16) -> SmtpConfig {
        SmtpConfig {
            host: "127.0.0.1".into(),
            port,
            ssl: false,
            starttls: false,
            user: "sender@qq.com".into(),
            pass: "auth-code-xyz".into(),
            from: String::new(),
            timeout: Duration::from_secs(5),
        }
    }

    fn msg() -> MailMessage {
        MailMessage {
            to: "rcpt@example.com".into(),
            subject: "忆链 MemChain 注册验证码".into(),
            text: "你的验证码是 123456，5 分钟内有效。\n.\n如非本人操作请忽略。".into(),
        }
    }

    #[test]
    fn send_mail_plain_dialogue_and_dot_stuffing() {
        let (port, handle) = mock_smtp(
            "220 mock ESMTP\r\n",
            vec![
                ("EHLO", "250-mock\r\n250 AUTH LOGIN\r\n"), // 多行应答
                ("AUTH LOGIN", "334 VXNlcm5hbWU6\r\n"),
                // user/pass 的 base64 行不以固定前缀匹配，脚本按顺序推进：
                // 这里用空前缀兜底（starts_with("") 恒真）
                ("", "334 UGFzc3dvcmQ6\r\n"),
                ("", "235 Authentication successful\r\n"),
                ("MAIL FROM:", "250 OK\r\n"),
                ("RCPT TO:", "250 OK\r\n"),
                ("DATA", "354 End data with <CR><LF>.<CR><LF>\r\n"),
            ],
        );
        send_mail(&plain_cfg(port), &msg()).unwrap();
        let seen = handle.join().unwrap();
        assert_eq!(seen[0], "EHLO memchain.local");
        assert_eq!(seen[1], "AUTH LOGIN");
        assert_eq!(seen[2], b64::encode(b"sender@qq.com"));
        assert_eq!(seen[3], b64::encode(b"auth-code-xyz"));
        assert_eq!(seen[4], "MAIL FROM:<sender@qq.com>");
        assert_eq!(seen[5], "RCPT TO:<rcpt@example.com>");
        assert_eq!(seen[6], "DATA");
        // 正文：主题 B 编码、单独一行 . 被 dot-stuff 成 ..、末尾 . 结束
        assert!(seen.iter().any(|l| l.starts_with("Subject: =?UTF-8?B?")));
        assert!(seen.iter().any(|l| l == ".."), "dot-stuffing: {seen:?}");
        assert_eq!(seen.last().unwrap(), "QUIT");
    }

    #[test]
    fn auth_failure_535_hint_and_no_secret_leak() {
        let (port, handle) = mock_smtp(
            "220 mock\r\n",
            vec![
                ("EHLO", "250 mock\r\n"),
                ("AUTH LOGIN", "334 VXNlcm5hbWU6\r\n"),
                ("", "334 UGFzc3dvcmQ6\r\n"),
                ("", "535 Error: authentication failed\r\n"),
            ],
        );
        let e = send_mail(&plain_cfg(port), &msg()).unwrap_err();
        assert_eq!(e.status, 502);
        assert_eq!(e.reason, "smtp_error");
        assert!(e.message.contains("535"), "{e}");
        assert!(e.hint().contains("授权码不对"), "{}", e.hint());
        assert!(!format!("{e:?}").contains("auth-code-xyz"));
        assert!(!format!("{:?}", plain_cfg(port)).contains("auth-code-xyz"));
        let _ = handle.join();
    }

    #[test]
    fn config_validation_matches_sidecar() {
        // 未填 user/pass → mail_not_configured 503（sidecar 口径）
        let e = send_mail(&SmtpConfig::new("", ""), &msg()).unwrap_err();
        assert_eq!((e.status, e.reason.as_str()), (503, "mail_not_configured"));
        // 头注入地址直接拒，不连网
        let mut cfg = plain_cfg(1);
        cfg.user = "a@qq.com\r\nRCPT TO:<x@y.z>".into();
        assert_eq!(send_mail(&cfg, &msg()).unwrap_err().status, 400);
        let mut bad = msg();
        bad.to = "not-an-email".into();
        assert_eq!(send_mail(&plain_cfg(1), &bad).unwrap_err().status, 400);
    }

    #[test]
    fn build_message_shape() {
        let body = build_message("sender@qq.com", &msg());
        assert!(body.starts_with("From: 忆链 MemChain <sender@qq.com>\r\n"));
        assert!(body.contains("To: <rcpt@example.com>\r\n"));
        assert!(body.contains("Content-Type: text/plain; charset=utf-8\r\n\r\n"));
        assert!(body.contains("\r\n..\r\n"), "dot-stuffing: {body:?}");
        assert!(body.ends_with("\r\n"));
    }

    #[test]
    fn implicit_tls_against_plain_server_fails_cleanly() {
        // ssl=true 打明文 mock：TLS 握手失败应快速报错而非挂死/假成功
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            if let Ok((mut s, _)) = listener.accept() {
                let _ = s.write_all(b"220 plain mock\r\n");
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf);
            }
        });
        let mut cfg = plain_cfg(port);
        cfg.ssl = true;
        cfg.timeout = Duration::from_secs(5);
        let e = send_mail(&cfg, &msg()).unwrap_err();
        assert_eq!(e.status, 502);
        let _ = server.join();
    }
}
