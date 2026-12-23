//! 邮箱验证码状态机（sidecar `codes` Map + `verifyCodeDetailed` 口径）。
//!
//! sidecar 现行规则：
//! - 发码：`code = String(randomInt(100000, 1000000))`，存
//!   `{hash: sha(code), exp: now+5*60e3, tries: 0, sentAt: now}`，
//!   key 为小写邮箱；同邮箱 60 秒内重发返回 429 `code_cooldown`；
//!   发信失败时删除记录（调用方发信失败后调 [`CodeStore::remove`]）。
//!   重发覆盖旧记录，旧验证码随即作废。
//! - 验码顺序（`verifyCodeDetailed`，顺序即口径，不可调换）：
//!   1. code 为空/全空白 → `code_required`（先于记录存在性检查）；
//!   2. 无记录 → `code_missing`（没发过或已用过）；
//!   3. `exp <= now` → 删记录，`code_expired`；
//!   4. `tries += 1`，`tries > 5` → 删记录，`code_too_many`
//!      （即前 5 次尝试正常比对，第 6 次起哪怕输对也作废）；
//!   5. `sha(code.trim())` 与存的 hash 不等 → `code_wrong`
//!      （记录保留，可继续试）；
//!   6. 相等 → 删记录（一次性），成功。
//!
//! 时间由调用方以毫秒时间戳注入（等价 `Date.now()`），本模块不读时钟。

use std::collections::HashMap;

use crate::email::normalize_email;
use crate::sha256_hex;

/// 验证码有效期：5 分钟（sidecar `exp: Date.now() + 5 * 60e3`，
/// 响应 `expiresIn: 300`）。
pub const CODE_TTL_MS: i64 = 5 * 60 * 1000;
/// 重发冷却：60 秒（sidecar `Date.now() - prev.sentAt < 60e3` 拒绝，
/// 响应 `cooldown: 60`）。
pub const CODE_COOLDOWN_MS: i64 = 60 * 1000;
/// 最大尝试次数：`tries > 5` 作废，即最多 5 次正常比对。
pub const CODE_MAX_TRIES: u32 = 5;
/// 验证码数值下限（含），sidecar `randomInt(100000, 1000000)`。
pub const CODE_MIN: u32 = 100_000;
/// 验证码数值上限（含）。
pub const CODE_MAX: u32 = 999_999;

/// 用注入的随机源生成验证码数值（100000..=999999），
/// 拒绝采样去模偏差，等价 Node `randomInt(100000, 1000000)`
/// 的均匀分布。`next_u32` 应来自系统随机。
pub fn generate_code_value(mut next_u32: impl FnMut() -> u32) -> u32 {
    let span = CODE_MAX - CODE_MIN + 1; // 900_000
    let limit = u32::MAX - (u32::MAX % span);
    loop {
        let x = next_u32();
        if x < limit {
            return CODE_MIN + x % span;
        }
    }
}

/// 验证码数值 → 6 位字符串（首位非零，恒 6 位）。
pub fn format_code(value: u32) -> String {
    format!("{value:06}")
}

#[derive(Debug, Clone)]
struct CodeRecord {
    /// sha256(code 字符串) 的 hex，明文不落存。
    hash: String,
    exp_ms: i64,
    tries: u32,
    sent_at_ms: i64,
}

/// 发码失败原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CodeError {
    /// 60 秒冷却内重发（sidecar 429 `code_cooldown`）。
    Cooldown {
        /// 还需等待的毫秒数（>0，向上取整到秒由调用方决定）。
        retry_after_ms: i64,
    },
    /// 注入的验证码数值不在 100000..=999999（编程错误兜底）。
    InvalidCodeValue(u32),
}

impl CodeError {
    /// sidecar 响应 reason 字段。
    pub fn reason(&self) -> &'static str {
        match self {
            CodeError::Cooldown { .. } => "code_cooldown",
            CodeError::InvalidCodeValue(_) => "code_invalid_value",
        }
    }

    /// sidecar 响应 hint 文案（冷却文案与 sidecar 一致）。
    pub fn hint(&self) -> &'static str {
        match self {
            CodeError::Cooldown { .. } => {
                "验证码刚发过，60 秒后再重新获取，先去邮箱看看（包括垃圾箱）"
            }
            CodeError::InvalidCodeValue(_) => "验证码生成异常，请重试",
        }
    }
}

/// 验码结果，reason/hint 与 sidecar `verifyCodeDetailed` 逐字一致。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerifyOutcome {
    Ok,
    /// code 为空/全空白。
    CodeRequired,
    /// 无记录：没发过，或已成功用过（一次性删除后）。
    CodeMissing,
    /// 已过期（记录已删除）。
    CodeExpired,
    /// 尝试次数超限（记录已删除，这封作废）。
    CodeTooMany,
    /// 验证码不对（记录保留，tries 已计数）。
    CodeWrong,
}

impl VerifyOutcome {
    pub fn is_ok(&self) -> bool {
        matches!(self, VerifyOutcome::Ok)
    }

    /// sidecar 响应 reason 字段；成功时 sidecar 不带 reason，返回 None。
    pub fn reason(&self) -> Option<&'static str> {
        match self {
            VerifyOutcome::Ok => None,
            VerifyOutcome::CodeRequired => Some("code_required"),
            VerifyOutcome::CodeMissing => Some("code_missing"),
            VerifyOutcome::CodeExpired => Some("code_expired"),
            VerifyOutcome::CodeTooMany => Some("code_too_many"),
            VerifyOutcome::CodeWrong => Some("code_wrong"),
        }
    }

    /// sidecar 响应 hint 文案；成功时返回 None。
    pub fn hint(&self) -> Option<&'static str> {
        match self {
            VerifyOutcome::Ok => None,
            VerifyOutcome::CodeRequired => {
                Some("注册必须填邮箱验证码：先点「获取验证码」，把邮箱里的 6 位验证码填上")
            }
            VerifyOutcome::CodeMissing => {
                Some("还没获取验证码，或验证码已用过：点「获取验证码」重新发一封")
            }
            VerifyOutcome::CodeExpired => {
                Some("验证码已过期（5 分钟有效），点「获取验证码」重新发一封")
            }
            VerifyOutcome::CodeTooMany => {
                Some("验证码输错太多次，这封已作废，点「获取验证码」重新发一封")
            }
            VerifyOutcome::CodeWrong => {
                Some("验证码不对，再对一下邮箱里最新那封（旧验证码会作废）")
            }
        }
    }
}

/// 验证码存储（进程内，等价 sidecar `codes` Map；重启即失效，
/// 与 sidecar 行为一致）。
#[derive(Debug, Default)]
pub struct CodeStore {
    records: HashMap<String, CodeRecord>,
}

impl CodeStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// 发码登记：校验冷却后写入新记录（覆盖旧记录，旧码作废），
    /// 返回应发往邮箱的 6 位验证码明文字符串。
    /// 调用方随后发信；发信失败须调 [`CodeStore::remove`] 回滚登记
    /// （sidecar 发信失败即 `codes.delete(em)`）。
    /// 邮箱格式校验由调用方先行（sidecar 顺序：格式 → 发信配置 → 冷却）。
    pub fn issue(
        &mut self,
        email: &str,
        code_value: u32,
        now_ms: i64,
    ) -> Result<String, CodeError> {
        if !(CODE_MIN..=CODE_MAX).contains(&code_value) {
            return Err(CodeError::InvalidCodeValue(code_value));
        }
        let key = normalize_email(email);
        if let Some(prev) = self.records.get(&key) {
            let elapsed = now_ms - prev.sent_at_ms;
            if elapsed < CODE_COOLDOWN_MS {
                return Err(CodeError::Cooldown {
                    retry_after_ms: CODE_COOLDOWN_MS - elapsed,
                });
            }
        }
        let code = format_code(code_value);
        self.records.insert(
            key,
            CodeRecord {
                hash: sha256_hex(code.as_bytes()),
                exp_ms: now_ms + CODE_TTL_MS,
                tries: 0,
                sent_at_ms: now_ms,
            },
        );
        Ok(code)
    }

    /// 距可重发还剩多少毫秒（0 = 可立即发）。供调用方拼提示/倒计时。
    pub fn cooldown_remaining_ms(&self, email: &str, now_ms: i64) -> i64 {
        match self.records.get(&normalize_email(email)) {
            Some(prev) => (CODE_COOLDOWN_MS - (now_ms - prev.sent_at_ms)).max(0),
            None => 0,
        }
    }

    /// 验码，顺序与副作用严格按模块头注释的 sidecar 口径。
    /// `code` 为用户输入原文（内部 trim 后比对，与 sidecar 一致）；
    /// 邮箱只小写不 trim。
    pub fn verify(&mut self, email: &str, code: &str, now_ms: i64) -> VerifyOutcome {
        // 1. 空码先行（哪怕根本没发过码，也是 code_required）
        if code.trim().is_empty() {
            return VerifyOutcome::CodeRequired;
        }
        let key = normalize_email(email);
        // 2. 无记录
        let rec = match self.records.get_mut(&key) {
            Some(rec) => rec,
            None => return VerifyOutcome::CodeMissing,
        };
        // 3. 过期（exp <= now，与 sidecar 一致：恰到 exp 即过期）
        if rec.exp_ms <= now_ms {
            self.records.remove(&key);
            return VerifyOutcome::CodeExpired;
        }
        // 4. 尝试计数，超限作废
        rec.tries += 1;
        if rec.tries > CODE_MAX_TRIES {
            self.records.remove(&key);
            return VerifyOutcome::CodeTooMany;
        }
        // 5. 比对（trim 后 sha256 hex；sidecar 用字符串相等，
        //    哈希比对无需常量时间——比的是摘要不是秘密本身）
        if rec.hash != sha256_hex(code.trim().as_bytes()) {
            return VerifyOutcome::CodeWrong;
        }
        // 6. 成功，一次性删除
        self.records.remove(&key);
        VerifyOutcome::Ok
    }

    /// 删除某邮箱的验证码记录（发信失败回滚用）。
    pub fn remove(&mut self, email: &str) {
        self.records.remove(&normalize_email(email));
    }

    /// 当前在册记录数（诊断/测试用）。
    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_700_000_000_000;

    #[test]
    fn issue_and_verify_once() {
        let mut store = CodeStore::new();
        let code = store.issue("User@Example.com", 123456, T0).unwrap();
        assert_eq!(code, "123456");
        // 邮箱大小写不敏感（key 小写）；输入带空白 trim 后通过
        assert_eq!(
            store.verify("user@example.COM", " 123456 ", T0 + 1000),
            VerifyOutcome::Ok
        );
        // 一次性：再验同一码 → code_missing
        assert_eq!(
            store.verify("user@example.com", "123456", T0 + 2000),
            VerifyOutcome::CodeMissing
        );
        assert!(store.is_empty());
    }

    #[test]
    fn empty_code_required_before_missing() {
        let mut store = CodeStore::new();
        // 没发过码 + 空码 → code_required（sidecar 顺序）
        assert_eq!(store.verify("a@b.c", "", T0), VerifyOutcome::CodeRequired);
        assert_eq!(
            store.verify("a@b.c", "   ", T0),
            VerifyOutcome::CodeRequired
        );
        // 没发过码 + 非空 → code_missing
        assert_eq!(
            store.verify("a@b.c", "123456", T0),
            VerifyOutcome::CodeMissing
        );
    }

    #[test]
    fn expiry_boundary_and_deletion() {
        let mut store = CodeStore::new();
        store.issue("a@b.c", 654321, T0).unwrap();
        // exp 前 1ms 仍有效（输错只计数不删）
        assert_eq!(
            store.verify("a@b.c", "000000", T0 + CODE_TTL_MS - 1),
            VerifyOutcome::CodeWrong
        );
        // 恰到 exp 即过期（sidecar exp <= now），且记录删除
        assert_eq!(
            store.verify("a@b.c", "654321", T0 + CODE_TTL_MS),
            VerifyOutcome::CodeExpired
        );
        assert_eq!(
            store.verify("a@b.c", "654321", T0 + CODE_TTL_MS),
            VerifyOutcome::CodeMissing
        );
    }

    #[test]
    fn tries_limit_five_then_void() {
        let mut store = CodeStore::new();
        store.issue("a@b.c", 111111, T0).unwrap();
        // 前 5 次输错都是 code_wrong
        for i in 0..5 {
            assert_eq!(
                store.verify("a@b.c", "222222", T0 + i),
                VerifyOutcome::CodeWrong,
                "第 {} 次",
                i + 1
            );
        }
        // 第 6 次哪怕输对也作废
        assert_eq!(
            store.verify("a@b.c", "111111", T0 + 10),
            VerifyOutcome::CodeTooMany
        );
        assert_eq!(
            store.verify("a@b.c", "111111", T0 + 11),
            VerifyOutcome::CodeMissing
        );
        // 第 5 次输对则成功
        store.issue("a@b.c", 333333, T0 + CODE_COOLDOWN_MS).unwrap();
        for i in 0..4 {
            assert_eq!(
                store.verify("a@b.c", "444444", T0 + CODE_COOLDOWN_MS + i),
                VerifyOutcome::CodeWrong
            );
        }
        assert_eq!(
            store.verify("a@b.c", "333333", T0 + CODE_COOLDOWN_MS + 10),
            VerifyOutcome::Ok
        );
    }

    #[test]
    fn cooldown_and_reissue_invalidates_old() {
        let mut store = CodeStore::new();
        store.issue("a@b.c", 100001, T0).unwrap();
        // 60 秒内重发被拒，retry_after 正确
        match store.issue("a@b.c", 100002, T0 + 30_000) {
            Err(CodeError::Cooldown { retry_after_ms }) => {
                assert_eq!(retry_after_ms, 30_000)
            }
            other => panic!("应为冷却错误，得到 {other:?}"),
        }
        assert_eq!(store.cooldown_remaining_ms("a@b.c", T0 + 30_000), 30_000);
        assert_eq!(store.cooldown_remaining_ms("a@b.c", T0 + 60_000), 0);
        assert_eq!(store.cooldown_remaining_ms("nobody@b.c", T0), 0);
        // 恰满 60 秒可重发；旧码作废、新码有效
        store.issue("a@b.c", 100002, T0 + 60_000).unwrap();
        assert_eq!(
            store.verify("a@b.c", "100001", T0 + 61_000),
            VerifyOutcome::CodeWrong
        );
        assert_eq!(
            store.verify("a@b.c", "100002", T0 + 61_000),
            VerifyOutcome::Ok
        );
    }

    #[test]
    fn issue_rejects_out_of_range_and_remove_rolls_back() {
        let mut store = CodeStore::new();
        assert_eq!(
            store.issue("a@b.c", 99_999, T0),
            Err(CodeError::InvalidCodeValue(99_999))
        );
        assert_eq!(
            store.issue("a@b.c", 1_000_000, T0),
            Err(CodeError::InvalidCodeValue(1_000_000))
        );
        // 发信失败回滚：remove 后可立即重发（无冷却残留）
        store.issue("a@b.c", 123123, T0).unwrap();
        store.remove("A@B.C");
        assert!(store.issue("a@b.c", 123124, T0 + 1000).is_ok());
    }

    #[test]
    fn generate_code_value_range_and_rejection() {
        // 确定性随机源：顺序喂值，含一个应被拒绝采样的超限值
        let span = CODE_MAX - CODE_MIN + 1;
        let limit = u32::MAX - (u32::MAX % span);
        let mut seq = vec![u32::MAX, 0, span - 1, span].into_iter();
        assert_eq!(generate_code_value(|| seq.next().unwrap()), CODE_MIN);
        assert_eq!(generate_code_value(|| seq.next().unwrap()), CODE_MAX);
        assert_eq!(generate_code_value(|| seq.next().unwrap()), CODE_MIN);
        let _ = limit;
        assert_eq!(format_code(100000), "100000");
        assert_eq!(format_code(999999), "999999");
    }

    #[test]
    fn reason_and_hint_match_sidecar() {
        assert_eq!(VerifyOutcome::CodeRequired.reason(), Some("code_required"));
        assert_eq!(VerifyOutcome::CodeMissing.reason(), Some("code_missing"));
        assert_eq!(VerifyOutcome::CodeExpired.reason(), Some("code_expired"));
        assert_eq!(VerifyOutcome::CodeTooMany.reason(), Some("code_too_many"));
        assert_eq!(VerifyOutcome::CodeWrong.reason(), Some("code_wrong"));
        assert_eq!(VerifyOutcome::Ok.reason(), None);
        assert!(VerifyOutcome::CodeExpired
            .hint()
            .unwrap()
            .contains("5 分钟有效"));
    }
}
