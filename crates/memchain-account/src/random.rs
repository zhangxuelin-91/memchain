//! 系统随机字节（等价 sidecar `randomBytes` / `randomInt` 的熵源）。
//!
//! 账号层纯逻辑（验证码数值、salt、token）都由调用方注入随机，
//! 本模块是 core 长驻进程的注入点：Unix 读 `/dev/urandom`，
//! Windows 调 `BCryptGenRandom`（系统首选 RNG），不引入额外依赖。
//! 两条 OS 路径都失败时退化为时间+进程号+计数器的 sha256 展开
//! （只保证不重复、不保证不可预测），并以返回值 `false` 明示
//! 调用方这次不是 OS 随机——验证码/token 在正常系统上永远走
//! OS 路径，退化路径仅作兜底不崩。

use std::sync::atomic::{AtomicU64, Ordering};

use crate::sha256_hex;

/// 用 OS 随机填充 `buf`；返回 true 表示来自 OS 熵源，
/// false 表示走了退化兜底（见模块头）。
pub fn fill_random(buf: &mut [u8]) -> bool {
    if buf.is_empty() {
        return true;
    }
    if imp::fill(buf) {
        return true;
    }
    fill_fallback(buf);
    false
}

/// 随机 u32（验证码数值生成的注入源，配合
/// [`crate::code::generate_code_value`] 拒绝采样）。
pub fn random_u32() -> u32 {
    let mut b = [0u8; 4];
    fill_random(&mut b);
    u32::from_le_bytes(b)
}

/// 随机 u64（团队邀请码种子等注入源）。
pub fn random_u64() -> u64 {
    let mut b = [0u8; 8];
    fill_random(&mut b);
    u64::from_le_bytes(b)
}

/// 退化兜底：时间纳秒 + 进程号 + 单调计数器 + 块序号做 sha256
/// 展开。同一进程内每次调用计数器递增，保证输出不重复。
fn fill_fallback(buf: &mut [u8]) {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mut offset = 0;
    let mut block: u64 = 0;
    while offset < buf.len() {
        let seed = format!(
            "memchain-fallback-random:{}:{}:{}:{}",
            nanos,
            std::process::id(),
            n,
            block
        );
        let hex = sha256_hex(seed.as_bytes());
        let bytes = hex.as_bytes();
        let take = (buf.len() - offset).min(bytes.len());
        buf[offset..offset + take].copy_from_slice(&bytes[..take]);
        offset += take;
        block += 1;
    }
}

#[cfg(unix)]
mod imp {
    use std::io::Read;

    pub fn fill(buf: &mut [u8]) -> bool {
        match std::fs::File::open("/dev/urandom") {
            Ok(mut f) => f.read_exact(buf).is_ok(),
            Err(_) => false,
        }
    }
}

#[cfg(windows)]
mod imp {
    use std::ffi::c_void;

    // BCryptGenRandom：dwFlags 传 BCRYPT_USE_SYSTEM_PREFERRED_RNG
    // (0x2) 时 hAlgorithm 必须为 NULL，系统自选 RNG 算法。
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }

    pub fn fill(buf: &mut [u8]) -> bool {
        // cb_buffer 是 u32；本层调用都是小缓冲（≤32 字节），
        // 超长时分块填，避免截断长度。
        for chunk in buf.chunks_mut(u32::MAX as usize) {
            let status = unsafe {
                BCryptGenRandom(
                    std::ptr::null_mut(),
                    chunk.as_mut_ptr(),
                    chunk.len() as u32,
                    0x0000_0002,
                )
            };
            if status != 0 {
                return false;
            }
        }
        true
    }
}

#[cfg(not(any(unix, windows)))]
mod imp {
    pub fn fill(_buf: &mut [u8]) -> bool {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fill_random_os_source_and_varied() {
        let mut a = [0u8; 32];
        let mut b = [0u8; 32];
        // 本机（Unix/Windows）应走 OS 熵源
        assert!(fill_random(&mut a), "应为 OS 随机");
        assert!(fill_random(&mut b));
        assert_ne!(a, [0u8; 32]);
        assert_ne!(a, b, "两次填充不应相同");
        assert!(fill_random(&mut []));
    }

    #[test]
    fn random_numbers_varied() {
        let xs: Vec<u32> = (0..16).map(|_| random_u32()).collect();
        assert!(xs.iter().any(|&x| x != xs[0]), "u32 应有变化：{xs:?}");
        let ys: Vec<u64> = (0..16).map(|_| random_u64()).collect();
        assert!(ys.iter().any(|&y| y != ys[0]), "u64 应有变化：{ys:?}");
    }

    #[test]
    fn fallback_fills_and_differs() {
        let mut a = [0u8; 40];
        let mut b = [0u8; 40];
        fill_fallback(&mut a);
        fill_fallback(&mut b);
        assert_ne!(a, [0u8; 40]);
        assert_ne!(a, b, "计数器保证兜底输出不重复");
    }
}
