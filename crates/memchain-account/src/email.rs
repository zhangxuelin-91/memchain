//! 邮箱格式校验与规范化、注册密码长度校验（sidecar 口径）。

/// JS 正则 `\s` 的字符集（ECMAScript WhiteSpace + LineTerminator），
/// 与 Rust `char::is_whitespace` 有细微差别（如 U+FEFF 在 JS 算
/// 空白、U+0085 在 JS 不算），按 JS 口径逐个列出保证等价。
fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{000b}' | '\u{000c}' | '\r' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// 邮箱格式校验，等价 sidecar `EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/`。
///
/// 推导后的等价条件：全串无 JS 空白；恰一个 `@`（三段都不许含 `@`）；
/// `@` 前非空；`@` 后存在一个既不在首位也不在末位的 `.`
/// （域名段 `[^\s@]+\.[^\s@]+` 中点号前后都至少一个字符，
/// 且前后段本身可以含点号，如 `a@.b.c`、`a@b..c` 在 JS 下都合法）。
/// 不 trim、不做大小写处理，调用方按 sidecar 顺序先校验再小写
/// （注册路径是先小写再校验，结果等价）。
pub fn is_valid_email(email: &str) -> bool {
    if email.chars().any(is_js_whitespace) {
        return false;
    }
    let mut parts = email.split('@');
    let local = match parts.next() {
        Some(s) if !s.is_empty() => s,
        _ => return false,
    };
    let _ = local;
    let domain = match parts.next() {
        Some(s) => s,
        None => return false,
    };
    if parts.next().is_some() {
        return false; // 第二个 @
    }
    // 域名中存在位置 1..=len-2 的 '.'（按字节找即可，'.' 是 ASCII，
    // 多字节字符的字节不会等于 0x2e）
    let bytes = domain.as_bytes();
    if bytes.len() < 3 {
        return false;
    }
    bytes[1..bytes.len() - 1].contains(&b'.')
}

/// 邮箱规范化：小写（等价 JS `email.toLowerCase()`；Rust
/// `to_lowercase` 同为 Unicode 默认大小写映射）。不 trim，
/// 与 sidecar 一致——带空格的邮箱在校验阶段就会被拒。
pub fn normalize_email(email: &str) -> String {
    email.to_lowercase()
}

/// 注册密码长度校验：sidecar `!password || password.length < 6` 拒绝。
/// JS `length` 是 UTF-16 码元数（星平面字符算 2），这里按同一口径
/// 计数，避免迁移后同一密码一处过、一处不过。
pub fn validate_password(password: &str) -> bool {
    password.encode_utf16().count() >= 6
}

/// 注册密码最短长度（UTF-16 码元数）。
pub const PASSWORD_MIN_LEN: usize = 6;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_emails() {
        for e in [
            "a@b.c",
            "user.name+tag@example.com",
            "USER@EXAMPLE.COM",
            "用户@qq.com",
            "a@.b.c", // JS 正则下合法：域名段首段可含点
            "a@b..c", // 同上
            "a@..c",  // 首段=".", 点, "c"
            "a@b.c.d",
        ] {
            assert!(is_valid_email(e), "{e} 应合法");
        }
    }

    #[test]
    fn invalid_emails() {
        for e in [
            "",
            "plainaddress",
            "a@b",    // 域名无点
            "a@.c",   // 点在域名首位且无第二个点
            "a@b.",   // 点在域名末位
            "@b.c",   // 本地段为空
            "a@@b.c", // 两个 @
            "a@b@c.d",
            "a b@c.d", // 空白
            "a@b .c",
            " a@b.c",
            "a@b.c ",
            "a\t@b.c",
            "a\u{00a0}@b.c", // JS \s 含 NBSP
            "a\u{feff}@b.c", // JS \s 含 BOM/ZWNBSP
            "a@",
            "@",
        ] {
            assert!(!is_valid_email(e), "{e:?} 应不合法");
        }
        // U+0085（NEL）在 JS \s 之外，正则下合法（与 Rust is_whitespace 不同）
        assert!(is_valid_email("a\u{0085}@b.c"));
    }

    #[test]
    fn normalize_lowercases_without_trim() {
        assert_eq!(normalize_email("User@Example.COM"), "user@example.com");
        assert_eq!(normalize_email(" A@B.C "), " a@b.c ");
    }

    #[test]
    fn password_min_length_utf16() {
        assert!(!validate_password(""));
        assert!(!validate_password("12345"));
        assert!(validate_password("123456"));
        assert!(validate_password("密码密码密码")); // 6 个 BMP 字符
        assert!(!validate_password("密码密码密")); // 5
                                                   // 星平面字符 UTF-16 算 2：3 个 emoji = 6 码元，JS 下通过
        assert!(validate_password("😀😀😀"));
        assert!(!validate_password("😀😀"));
    }
}
