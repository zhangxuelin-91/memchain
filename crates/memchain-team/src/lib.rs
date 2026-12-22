//! 团队层纯逻辑（第一阶段）：局域网同步邀请码。
//! 队长机建房、成员凭邀请码加入的 HTTP 同步仍在 sidecar；本 crate
//! 把邀请码口径（6 位数字，100000..=999999）抽成纯函数。
//! 生成用可注入种子的 SplitMix64（零依赖）：生产环境由调用方以
//! 系统随机/时间种子注入，测试可复现。邀请码只是局域网房间门牌，
//! 不是密码学凭据（与 sidecar randomInt 口径一致）。

/// 邀请码数值范围（sidecar `randomInt(100000, 1000000)`）。
pub const CODE_MIN: u32 = 100_000;
pub const CODE_MAX: u32 = 999_999;

/// SplitMix64 伪随机发生器（种子注入，确定性可测）。
#[derive(Debug, Clone)]
pub struct CodeRng {
    state: u64,
}

impl CodeRng {
    pub fn new(seed: u64) -> Self {
        CodeRng { state: seed }
    }

    fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// 生成一个邀请码（6 位数字字符串，首位非零）。
    pub fn next_code(&mut self) -> String {
        let span = (CODE_MAX - CODE_MIN + 1) as u64;
        // 拒绝采样去模偏差（span 不整除 2^64 时高段丢弃）
        let limit = u64::MAX - (u64::MAX % span);
        let mut x = self.next_u64();
        while x >= limit {
            x = self.next_u64();
        }
        format!("{}", CODE_MIN + (x % span) as u32)
    }
}

/// 一次性生成邀请码（种子由调用方提供，如系统时间纳秒异或进程随机）。
pub fn generate_code(seed: u64) -> String {
    CodeRng::new(seed).next_code()
}

/// 邀请码格式校验：恰 6 位 ASCII 数字且数值在 100000..=999999
/// （首位不能为 0）。成员输入先 trim 再校验由调用方决定；
/// 这里严格匹配，不吞空白。
pub fn is_valid_code(code: &str) -> bool {
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    match code.parse::<u32>() {
        Ok(v) => (CODE_MIN..=CODE_MAX).contains(&v),
        Err(_) => false,
    }
}

/// 规范化成员输入的邀请码：去首尾空白后校验，通过返回规范形。
pub fn normalize_code(input: &str) -> Option<String> {
    let code = input.trim();
    if is_valid_code(code) {
        Some(code.to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn generated_codes_always_valid_and_varied() {
        let mut rng = CodeRng::new(0x1234_5678_9abc_def0);
        let mut seen = HashSet::new();
        for _ in 0..1000 {
            let code = rng.next_code();
            assert!(is_valid_code(&code), "code={code}");
            seen.insert(code);
        }
        // 1000 次生成应高度分散（生日碰撞少量可接受）
        assert!(seen.len() > 990, "distinct={}", seen.len());
        // 同种子可复现（测试/排障口径）
        assert_eq!(generate_code(42), generate_code(42));
        assert_ne!(generate_code(42), generate_code(43));
    }

    #[test]
    fn code_validation_contract() {
        assert!(is_valid_code("100000"));
        assert!(is_valid_code("999999"));
        assert!(is_valid_code("483920"));
        assert!(!is_valid_code("099999")); // 首位零不在生成范围内
        assert!(!is_valid_code("12345"));
        assert!(!is_valid_code("1234567"));
        assert!(!is_valid_code("12a456"));
        assert!(!is_valid_code(""));
        assert_eq!(normalize_code(" 483920 ").as_deref(), Some("483920"));
        assert_eq!(normalize_code("48392"), None);
    }
}
