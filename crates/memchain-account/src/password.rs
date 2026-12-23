//! 密码哈希：scrypt，与 sidecar 现行存储口径完全兼容。
//!
//! ## 与 sidecar 的兼容口径（迁移时已有账号必须能继续登录）
//!
//! sidecar 注册：
//! ```js
//! const salt = randomBytes(8).toString('hex');          // 16 位小写 hex
//! db: accounts(email, pass_hash, salt, created)
//! hashPass(pass, salt) = scryptSync(pass, salt, 32).toString('hex')
//! ```
//! 登录：重算 `hashPass(password, acc.salt)` 后与 `pass_hash`
//! 做 `timingSafeEqual`（hex 字符串字节比较）。
//!
//! 兼容要点，缺一不可：
//! 1. **salt 输入是 hex 字符串本身**：`scryptSync` 收到字符串 salt
//!    时按 UTF-8 编码，即 16 个 ASCII 字节，**不是** hex 解码后的
//!    8 字节。本模块 [`hash_password`] 同样把 `salt_hex` 的字节
//!    直接喂给 scrypt。
//! 2. **参数是 Node 默认值**：N=16384、r=8、p=1（`scryptSync`
//!    未传 options 时的默认值），keylen=32，输出 64 位小写 hex。
//! 3. **密码按 UTF-8** 编码（Node 字符串入参默认 utf8）。
//!
//! 实现为标准 scrypt（RFC 7914）：PBKDF2-HMAC-SHA256 +
//! ROMix(BlockMix(Salsa20/8))，在 sha2 crate 之上自实现，
//! 已用 RFC 7914 向量与 Node `scryptSync` 实测向量双重验证
//! （见本模块测试）。将来若换参数（如加大 N），必须先在存储里
//! 加参数版本字段再迁移，不能直接改这里的常量，否则旧账号
//! 全部登不进。

use sha2::{Digest, Sha256};

use crate::{constant_time_eq, to_hex};

/// scrypt CPU/内存代价参数（Node `scryptSync` 默认值）。
pub const SCRYPT_N: u32 = 16384;
/// scrypt 块大小参数（Node 默认值）。
pub const SCRYPT_R: u32 = 8;
/// scrypt 并行参数（Node 默认值）。
pub const SCRYPT_P: u32 = 1;
/// 派生密钥长度（字节），sidecar `scryptSync(pass, salt, 32)`。
pub const KEY_LEN: usize = 32;
/// salt 原始随机字节数，sidecar `randomBytes(8)`。
pub const SALT_BYTES: usize = 8;

/// 由调用方注入的 8 字节系统随机生成 salt（16 位小写 hex），
/// 等价 sidecar `randomBytes(8).toString('hex')`。
pub fn new_salt(random_bytes: &[u8; SALT_BYTES]) -> String {
    to_hex(random_bytes)
}

/// 计算密码哈希（64 位小写 hex），等价 sidecar `hashPass`。
/// `salt_hex` 按字符串字节直接作 scrypt salt（见模块兼容说明）。
pub fn hash_password(password: &str, salt_hex: &str) -> String {
    let dk = scrypt(
        password.as_bytes(),
        salt_hex.as_bytes(),
        SCRYPT_N,
        SCRYPT_R,
        SCRYPT_P,
        KEY_LEN,
    );
    to_hex(&dk)
}

/// 校验密码：重算哈希并常量时间比较 hex 字符串，
/// 等价 sidecar 登录的 `timingSafeEqual(Buffer.from(h), Buffer.from(pass_hash))`。
/// 存储哈希长度异常时返回 false（Node 那边会抛错，见
/// [`crate::constant_time_eq`] 说明）。
pub fn verify_password(password: &str, salt_hex: &str, expected_hash_hex: &str) -> bool {
    let actual = hash_password(password, salt_hex);
    constant_time_eq(actual.as_bytes(), expected_hash_hex.as_bytes())
}

/// 通用 scrypt（RFC 7914）。参数约束：N 为大于 1 的 2 的幂，
/// r、p ≥ 1；不满足时 panic（调用方传的都是本模块常量，
/// 测试向量亦然——这是编程错误而非用户输入）。
pub fn scrypt(password: &[u8], salt: &[u8], n: u32, r: u32, p: u32, dk_len: usize) -> Vec<u8> {
    assert!(
        n > 1 && n.is_power_of_two(),
        "scrypt N 必须是大于 1 的 2 的幂"
    );
    assert!(r >= 1 && p >= 1, "scrypt r/p 必须 >= 1");
    let block_size = 128 * r as usize;
    let mut b = pbkdf2_hmac_sha256(password, salt, 1, block_size * p as usize);
    for chunk in b.chunks_exact_mut(block_size) {
        romix(chunk, n as usize, r as usize);
    }
    pbkdf2_hmac_sha256(password, &b, 1, dk_len)
}

fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut key_block = [0u8; BLOCK];
    if key.len() > BLOCK {
        key_block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(key_block.iter().map(|b| b ^ 0x36).collect::<Vec<_>>());
    inner.update(msg);
    let inner_hash = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(key_block.iter().map(|b| b ^ 0x5c).collect::<Vec<_>>());
    outer.update(inner_hash);
    outer.finalize().into()
}

fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iterations: u32, dk_len: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(dk_len);
    let mut block_index: u32 = 1;
    while out.len() < dk_len {
        let mut msg = Vec::with_capacity(salt.len() + 4);
        msg.extend_from_slice(salt);
        msg.extend_from_slice(&block_index.to_be_bytes());
        let mut u = hmac_sha256(password, &msg);
        let mut t = u;
        for _ in 1..iterations {
            u = hmac_sha256(password, &u);
            for i in 0..32 {
                t[i] ^= u[i];
            }
        }
        out.extend_from_slice(&t);
        block_index += 1;
    }
    out.truncate(dk_len);
    out
}

/// Salsa20/8 核心（RFC 7914 §3）：64 字节入、64 字节出，
/// 8 轮（4 次 double round）后与输入逐字相加。
fn salsa20_8(block: &mut [u8; 64]) {
    let mut x = [0u32; 16];
    for i in 0..16 {
        x[i] = u32::from_le_bytes([
            block[i * 4],
            block[i * 4 + 1],
            block[i * 4 + 2],
            block[i * 4 + 3],
        ]);
    }
    let orig = x;
    fn quarter(y: &mut [u32; 16], a: usize, b: usize, c: usize, d: usize) {
        y[b] ^= y[a].wrapping_add(y[d]).rotate_left(7);
        y[c] ^= y[b].wrapping_add(y[a]).rotate_left(9);
        y[d] ^= y[c].wrapping_add(y[b]).rotate_left(13);
        y[a] ^= y[d].wrapping_add(y[c]).rotate_left(18);
    }
    for _ in 0..4 {
        // column round
        quarter(&mut x, 0, 4, 8, 12);
        quarter(&mut x, 5, 9, 13, 1);
        quarter(&mut x, 10, 14, 2, 6);
        quarter(&mut x, 15, 3, 7, 11);
        // row round
        quarter(&mut x, 0, 1, 2, 3);
        quarter(&mut x, 5, 6, 7, 4);
        quarter(&mut x, 10, 11, 8, 9);
        quarter(&mut x, 15, 12, 13, 14);
    }
    for i in 0..16 {
        let v = x[i].wrapping_add(orig[i]).to_le_bytes();
        block[i * 4..i * 4 + 4].copy_from_slice(&v);
    }
}

/// BlockMix（RFC 7914 §4）：输入输出均为 128*r 字节，
/// 输出按偶数块在前、奇数块在后重排。
fn block_mix(input: &[u8], r: usize) -> Vec<u8> {
    let blocks = 2 * r;
    let mut x = [0u8; 64];
    x.copy_from_slice(&input[(blocks - 1) * 64..blocks * 64]);
    let mut y = vec![0u8; input.len()];
    for i in 0..blocks {
        for j in 0..64 {
            x[j] ^= input[i * 64 + j];
        }
        salsa20_8(&mut x);
        // Y[i] 放到输出的偶/奇分区位置
        let dest_block = if i % 2 == 0 { i / 2 } else { r + i / 2 };
        y[dest_block * 64..dest_block * 64 + 64].copy_from_slice(&x);
    }
    y
}

/// ROMix（RFC 7914 §5）：原地变换 128*r 字节块。
fn romix(block: &mut [u8], n: usize, r: usize) {
    let mut v: Vec<Vec<u8>> = Vec::with_capacity(n);
    let mut x = block.to_vec();
    for _ in 0..n {
        v.push(x.clone());
        x = block_mix(&x, r);
    }
    for _ in 0..n {
        // Integerify：最后一块前 64 位小端整数 mod N（N 为 2 的幂）
        let last = &x[x.len() - 64..x.len() - 56];
        let j = (u64::from_le_bytes(last.try_into().unwrap()) & (n as u64 - 1)) as usize;
        for i in 0..x.len() {
            x[i] ^= v[j][i];
        }
        x = block_mix(&x, r);
    }
    block.copy_from_slice(&x);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrypt_rfc7914_vector() {
        // RFC 7914 §12：scrypt("", "", N=16, r=1, p=1, 64)
        let dk = scrypt(b"", b"", 16, 1, 1, 64);
        assert_eq!(
            to_hex(&dk),
            "77d6576238657b203b19ca42c18a0497f16b4844e3074ae8dfdffa3fede21442f\
             cd0069ded0948f8326a753a0fc81f17e8d3e0fb2e0d3628cf35e20c38d18906"
                .replace(char::is_whitespace, "")
        );
    }

    #[test]
    fn hash_password_matches_node_scrypt_sync() {
        // Node 实测向量：scryptSync('password123', '0123456789abcdef', 32)
        // salt 是 hex 字符串的 UTF-8 字节（16 字节），非解码后的 8 字节。
        assert_eq!(
            hash_password("password123", "0123456789abcdef"),
            "f60e4a8d634e226cf9f4621f3508668c2ad6645e6469c6a255bb0b4010da82a1"
        );
        // Node 实测向量：scryptSync('密码test', 'aabbccddeeff0011', 32)（UTF-8 密码）
        assert_eq!(
            hash_password("密码test", "aabbccddeeff0011"),
            "dadf0e020ee80ec4c1b70f178cff90467a2c5beaed6259cdfebfe31fb915d8ee"
        );
    }

    #[test]
    fn verify_password_roundtrip() {
        let salt = new_salt(&[0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef]);
        assert_eq!(salt, "0123456789abcdef");
        let hash = hash_password("password123", &salt);
        assert_eq!(hash.len(), 64);
        assert!(verify_password("password123", &salt, &hash));
        assert!(!verify_password("password124", &salt, &hash));
        assert!(!verify_password("password123", "fedcba9876543210", &hash));
        // 存储哈希异常（长度不对/为空）安全返回 false，不 panic
        assert!(!verify_password("password123", &salt, ""));
        assert!(!verify_password("password123", &salt, "abcd"));
    }
}
