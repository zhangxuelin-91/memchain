//! 账号层纯逻辑：邮箱校验、密码哈希、邮箱验证码、登录 token。
//!
//! 口径与 sidecar（`sidecar/server.mjs`）现行实现逐条对齐，迁移到
//! Rust 时已有账号/验证码/token 行为不变：
//!
//! - 邮箱：`EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/`，入库/查表前
//!   统一小写（`email.toLowerCase()`），不 trim。
//! - 密码：注册要求长度 ≥ 6（JS `password.length`，即 UTF-16 码元数）；
//!   存储为 `scryptSync(password, salt, 32)` 的 hex，salt 是
//!   `randomBytes(8).toString('hex')` 的 16 位 hex **字符串**（scrypt
//!   的 salt 输入是该字符串的 UTF-8 字节，不是 hex 解码后的 8 字节）。
//!   Node `scryptSync` 默认参数 N=16384、r=8、p=1。详见
//!   [`password`] 模块的兼容说明。
//! - 验证码：6 位数字（`randomInt(100000, 1000000)`），只存
//!   `sha256(code)` hex，5 分钟过期，60 秒重发冷却，尝试次数
//!   `tries > 5` 作废，校验成功即删除（一次性）。失败 reason/hint
//!   文案与 sidecar `verifyCodeDetailed` 一致。见 [`code`]。
//! - token：`randomBytes(24).toString('hex')`（48 位小写 hex），
//!   服务端只存 `sha256(token)` hex → 邮箱的映射，进程内有效、
//!   无过期时间（重启需重新登录，本地应用可接受）。见 [`token`]。
//!
//! 随机数默认由调用方注入（纯逻辑可测）；core 长驻进程的注入点
//! 是 [`random`] 模块（OS 熵源：Unix `/dev/urandom`、Windows
//! `BCryptGenRandom`，无额外依赖）。SMTP 发信、HTTP 路由仍在
//! 调用方；账号落库走 memchain-storage 的 accounts 表。

pub mod code;
pub mod email;
pub mod password;
pub mod random;
pub mod token;

pub use code::{CodeError, CodeStore, VerifyOutcome};
pub use email::{is_valid_email, normalize_email, validate_password};
pub use password::{hash_password, new_salt, verify_password};
pub use random::{fill_random, random_u32, random_u64};
pub use token::{is_valid_token_format, token_from_random_bytes, token_hash, TokenStore};

use sha2::{Digest, Sha256};

/// sha256 hex（小写），等价 sidecar `sha(t)`：
/// `createHash('sha256').update(t).digest('hex')`，字符串按 UTF-8。
pub fn sha256_hex(data: &[u8]) -> String {
    let digest = Sha256::digest(data);
    to_hex(&digest)
}

/// 字节 → 小写 hex（等价 Node `Buffer.toString('hex')`）。
pub fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// 常量时间相等比较（等价 sidecar 登录校验用的 `timingSafeEqual`）。
/// 长度不同直接返回 false——Node 的 `timingSafeEqual` 在长度不同时
/// 抛错，sidecar 靠存储哈希恒为 64 位 hex 避开；这里改为安全返回，
/// 对合法数据行为一致。
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_hex_known_vectors() {
        // 空串与 "abc" 的标准 sha256
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        // 与 sidecar sha('123456') 一致（Node 实测向量）
        assert_eq!(
            sha256_hex(b"123456"),
            "8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92"
        );
    }

    #[test]
    fn hex_and_constant_time_eq() {
        assert_eq!(to_hex(&[0x00, 0x0f, 0xa5, 0xff]), "000fa5ff");
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"abcd"));
        assert!(constant_time_eq(b"", b""));
    }
}
