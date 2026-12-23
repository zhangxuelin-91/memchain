//! 登录 token 生成与校验（sidecar 口径）。
//!
//! sidecar 注册/登录成功后：
//! ```js
//! const token = randomBytes(24).toString('hex');  // 48 位小写 hex
//! tokens.set(sha(token), em);                      // 只存哈希 → 邮箱
//! ```
//! token 明文只回给客户端一次；服务端映射在进程内、无过期时间
//! （注释原文：「进程内；重启需重新登录，本地应用可接受」）。
//! 本模块保持同一口径：不加过期、不落盘；撤销（登出）是新增的
//! 显式操作，sidecar 目前没有登出接口，调用方不用则行为不变。

use std::collections::HashMap;

use crate::email::normalize_email;
use crate::{sha256_hex, to_hex};

/// token 原始随机字节数，sidecar `randomBytes(24)`。
pub const TOKEN_BYTES: usize = 24;
/// token 字符串长度（hex 后 48 位）。
pub const TOKEN_HEX_LEN: usize = TOKEN_BYTES * 2;

/// 由调用方注入的 24 字节系统随机生成 token（48 位小写 hex），
/// 等价 sidecar `randomBytes(24).toString('hex')`。
pub fn token_from_random_bytes(random_bytes: &[u8; TOKEN_BYTES]) -> String {
    to_hex(random_bytes)
}

/// token 格式校验：恰 48 位小写 hex。sidecar 查找时不做格式
/// 校验（任何字符串都 sha 后查表，查不到即未登录）；本函数供
/// 调用方在入口快速拒绝明显伪造的 token，不改变合法 token 行为。
pub fn is_valid_token_format(token: &str) -> bool {
    token.len() == TOKEN_HEX_LEN
        && token
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// token 的存储哈希：`sha256(token)` hex（sidecar `tokens` 的 key）。
pub fn token_hash(token: &str) -> String {
    sha256_hex(token.as_bytes())
}

/// token 存储（进程内，等价 sidecar `tokens` Map：哈希 → 小写邮箱）。
#[derive(Debug, Default)]
pub struct TokenStore {
    by_hash: HashMap<String, String>,
}

impl TokenStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// 登记新 token（注册/登录成功时），邮箱规范化为小写存储。
    /// 同一 token 重复登记覆盖旧映射（随机碰撞概率可忽略，
    /// 与 sidecar `Map.set` 语义一致）。
    pub fn issue(&mut self, token: &str, email: &str) {
        self.by_hash
            .insert(token_hash(token), normalize_email(email));
    }

    /// 校验 token 并返回所属邮箱（小写）；未知 token 返回 None。
    /// 与 sidecar 一致不做格式预检：任意字符串哈希后查表。
    pub fn lookup(&self, token: &str) -> Option<&str> {
        self.by_hash.get(&token_hash(token)).map(|s| s.as_str())
    }

    /// 撤销单个 token（登出）。返回是否确实存在过。
    pub fn revoke(&mut self, token: &str) -> bool {
        self.by_hash.remove(&token_hash(token)).is_some()
    }

    /// 撤销某邮箱的全部 token（改密码/封号时用）。返回撤销个数。
    pub fn revoke_email(&mut self, email: &str) -> usize {
        let key = normalize_email(email);
        let before = self.by_hash.len();
        self.by_hash.retain(|_, em| em != &key);
        before - self.by_hash.len()
    }

    /// 当前有效 token 数（诊断/测试用）。
    pub fn len(&self) -> usize {
        self.by_hash.len()
    }

    pub fn is_empty(&self) -> bool {
        self.by_hash.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_format_and_generation() {
        let token = token_from_random_bytes(&[0xab; TOKEN_BYTES]);
        assert_eq!(token, "ab".repeat(24));
        assert_eq!(token.len(), TOKEN_HEX_LEN);
        assert!(is_valid_token_format(&token));
        assert!(is_valid_token_format(&"0123456789abcdef".repeat(3)));
        // 大写、短、长、非 hex 都不是 sidecar 生成的格式
        assert!(!is_valid_token_format(&"AB".repeat(24)));
        assert!(!is_valid_token_format("abcd"));
        assert!(!is_valid_token_format(&"a".repeat(49)));
        assert!(!is_valid_token_format(&"g".repeat(48)));
        assert!(!is_valid_token_format(""));
    }

    #[test]
    fn token_hash_is_sha256_hex() {
        // sha256('123456') 的 Node 实测向量，验证哈希口径
        assert_eq!(
            token_hash("123456"),
            "8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92"
        );
    }

    #[test]
    fn issue_lookup_revoke() {
        let mut store = TokenStore::new();
        let t1 = token_from_random_bytes(&[1u8; TOKEN_BYTES]);
        let t2 = token_from_random_bytes(&[2u8; TOKEN_BYTES]);
        let t3 = token_from_random_bytes(&[3u8; TOKEN_BYTES]);
        store.issue(&t1, "User@Example.com");
        store.issue(&t2, "user@example.com");
        store.issue(&t3, "other@example.com");
        assert_eq!(store.len(), 3);
        // 邮箱存小写
        assert_eq!(store.lookup(&t1), Some("user@example.com"));
        assert_eq!(store.lookup(&t3), Some("other@example.com"));
        // 未知/伪造 token 查不到
        assert_eq!(store.lookup(&"f".repeat(48)), None);
        assert_eq!(store.lookup("not-a-token"), None);
        assert_eq!(store.lookup(""), None);
        // 撤销单个
        assert!(store.revoke(&t1));
        assert!(!store.revoke(&t1));
        assert_eq!(store.lookup(&t1), None);
        assert_eq!(store.lookup(&t2), Some("user@example.com"));
        // 按邮箱全撤销
        assert_eq!(store.revoke_email("USER@example.com"), 1);
        assert_eq!(store.lookup(&t2), None);
        assert_eq!(store.len(), 1);
    }
}
