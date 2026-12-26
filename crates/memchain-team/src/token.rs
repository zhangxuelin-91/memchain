//! 成员令牌轮换证明（队长换 IP，0.4.17）：
//!
//! 成员令牌本机按 captainUrl+邀请码+memberId 分格存
//! （防同码假房收割明文跨房冒充），队长换 IP 后新格
//! 没令牌、自生成新令牌的哈希与队长机存档旧哈希对不上，
//! 旧口径只能换 memberId 或队长移出重邀。
//!
//! 轮换协议（挑战-应答，旧哈希本身不作凭据）：
//! 1. 成员以新令牌哈希 join，队长机发现已在册且哈希
//!    不对，回 team_token_invalid + 一次性 rotationNonce；
//! 2. 成员机按邀请码+memberId 索引找到旧令牌，算
//!    proof = sha256(旧哈希 | nonce | code | memberId |
//!    新哈希)，带 proof+nonce 重新 join（不送旧明文、
//!    不送旧哈希原文）；
//! 3. 队长机以存档旧哈希同式验 proof，通过才把存档
//!    哈希轮换为新哈希。nonce 一次性+短过期，proof 绑定
//!    nonce 与新哈希：假队长机收到的 proof 换不了别的
//!    新令牌、重放不了（nonce 已烧），旧哈希泄露也不能
//!    直接轮换（还须队长机现发 nonce 且 proof 绑定目标
//!    新哈希，冒充者拿到 proof 只能完成成员本人这次
//!    轮换、拿不到新令牌明文）。

/// SHA-256（FIPS 180-4）纯实现：team crate 不引加密
/// 依赖，只为轮换 proof 与旧令牌哈希计算；core 侧
/// memchain-update::sha256_hex 同算法，测试向量对齐。
pub fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b,
        0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
        0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7,
        0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
        0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152,
        0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
        0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
        0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
        0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
        0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
        0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f,
        0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18)
                ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19)
                ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
            (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11)
                ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13)
                ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, v) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(v);
        }
    }
    let mut out = [0u8; 32];
    for (i, v) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

pub fn sha256_hex(data: &[u8]) -> String {
    sha256_bytes(data).iter().map(|b| format!("{b:02x}")).collect()
}

fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&sha256_bytes(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner: Vec<u8> = block.iter().map(|b| b ^ 0x36).collect();
    inner.extend_from_slice(msg);
    let inner_hash = sha256_bytes(&inner);
    let mut outer: Vec<u8> = block.iter().map(|b| b ^ 0x5c).collect();
    outer.extend_from_slice(&inner_hash);
    sha256_bytes(&outer)
}

/// PBKDF2-HMAC-SHA256（RFC 2898），只取首块 32 字节内。
/// 房间码指纹用它做慢哈希：6 位数字码裸 sha256 指纹被
/// 局域网抓包后可离线秒破全空间（90 万次哈希），慢哈希
/// 把离线猜测成本抬到每码 5 万轮 HMAC；合法找房只算
/// 一次（前端 crypto.subtle deriveBits 同口径）。
pub fn pbkdf2_sha256_hex(
    password: &[u8],
    salt: &[u8],
    iterations: u32,
    out_len: usize,
) -> String {
    let mut msg = salt.to_vec();
    msg.extend_from_slice(&1u32.to_be_bytes());
    let mut u = hmac_sha256(password, &msg);
    let mut t = u;
    for _ in 1..iterations.max(1) {
        u = hmac_sha256(password, &u);
        for i in 0..32 {
            t[i] ^= u[i];
        }
    }
    t[..out_len.min(32)]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// 轮换 proof：旧哈希作秘密、绑定 nonce/房间/成员/新哈希。
/// 成员机以 sha256(旧令牌) 为旧哈希入参，队长机以存档
/// 哈希入参，两边同式。
pub fn token_rotation_proof(
    old_hash_hex: &str,
    nonce: &str,
    code: &str,
    member_id: &str,
    new_hash_hex: &str,
) -> String {
    sha256_hex(
        format!(
            "memchain-token-rotation\0{old_hash_hex}\0{nonce}\0{code}\0{member_id}\0{new_hash_hex}"
        )
        .as_bytes(),
    )
}

/// 常数时间验 proof（防按响应时延逐字节试探）。
pub fn verify_token_rotation_proof(
    stored_hash_hex: &str,
    nonce: &str,
    code: &str,
    member_id: &str,
    new_hash_hex: &str,
    proof: &str,
) -> bool {
    if stored_hash_hex.is_empty()
        || nonce.is_empty()
        || new_hash_hex.is_empty()
        || new_hash_hex == stored_hash_hex
    {
        return false;
    }
    let expected =
        token_rotation_proof(stored_hash_hex, nonce, code, member_id, new_hash_hex);
    let (a, b) = (expected.as_bytes(), proof.as_bytes());
    let mut diff = (a.len() ^ b.len()) as u32;
    for i in 0..a.len().max(b.len()) {
        diff |= u32::from(a.get(i).copied().unwrap_or(0)
            ^ b.get(i).copied().unwrap_or(0));
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_known_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(&vec![b'a'; 1_000_000]),
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
        );
    }

    #[test]
    fn pbkdf2_known_vectors() {
        assert_eq!(pbkdf2_sha256_hex(b"password", b"salt", 1, 32),
            "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b");
        assert_eq!(pbkdf2_sha256_hex(b"password", b"salt", 4096, 32),
            "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a");
        assert_eq!(pbkdf2_sha256_hex(b"password", b"salt", 4096, 8).len(), 16);
    }

    #[test]
    fn rotation_proof_binds_nonce_and_new_hash() {
        let old = sha256_hex(b"old-token");
        let new = sha256_hex(b"new-token");
        let proof = token_rotation_proof(&old, "nonce-1", "123456", "m1", &new);
        assert!(verify_token_rotation_proof(
            &old, "nonce-1", "123456", "m1", &new, &proof));
        // 换 nonce/新哈希/房间/成员任一，旧 proof 都不能重放
        let evil = sha256_hex(b"evil-token");
        assert!(!verify_token_rotation_proof(
            &old, "nonce-2", "123456", "m1", &new, &proof));
        assert!(!verify_token_rotation_proof(
            &old, "nonce-1", "123456", "m1", &evil, &proof),
            "proof 不能拿去轮换成冒充者的令牌");
        assert!(!verify_token_rotation_proof(
            &old, "nonce-1", "654321", "m1", &new, &proof));
        assert!(!verify_token_rotation_proof(
            &old, "nonce-1", "123456", "m2", &new, &proof));
        // 无证明/空/新旧相同一律拒（已有哈希不接受无证明替换）
        assert!(!verify_token_rotation_proof(
            &old, "nonce-1", "123456", "m1", &new, ""));
        assert!(!verify_token_rotation_proof(
            &old, "", "123456", "m1", &new, &proof));
        assert!(!verify_token_rotation_proof(
            &old, "nonce-1", "123456", "m1", &old, &proof));
        // 旧哈希原文不是 proof（泄露哈希不能直接轮换）
        assert!(!verify_token_rotation_proof(
            &old, "nonce-1", "123456", "m1", &new, &old));
    }
}
