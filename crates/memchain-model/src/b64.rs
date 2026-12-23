//! 最小 base64 编解码（标准字母表）：SMTP AUTH/主题编码与
//! voice.transcribe 的 audioBase64 解码共用，避免为十几行逻辑加依赖。
//! 解码容忍空白与缺失的尾部填充（前端 FileReader/Buffer 产物形态不一）。

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0] as u32,
            *chunk.get(1).unwrap_or(&0) as u32,
            *chunk.get(2).unwrap_or(&0) as u32,
        ];
        let n = (b[0] << 16) | (b[1] << 8) | b[2];
        out.push(ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(ALPHABET[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

fn value(c: u8) -> Option<u32> {
    match c {
        b'A'..=b'Z' => Some((c - b'A') as u32),
        b'a'..=b'z' => Some((c - b'a' + 26) as u32),
        b'0'..=b'9' => Some((c - b'0' + 52) as u32),
        b'+' | b'-' => Some(62),
        b'/' | b'_' => Some(63),
        _ => None,
    }
}

/// 解码；非法字符/长度（mod 4 == 1）返回 Err(平实原因)。
/// 同时接受 URL-safe 字母表（-/_），容忍空白与缺填充。
pub fn decode(text: &str) -> Result<Vec<u8>, String> {
    let mut vals: Vec<u32> = Vec::with_capacity(text.len() * 3 / 4 + 3);
    for c in text.bytes() {
        match c {
            b' ' | b'\t' | b'\r' | b'\n' | b'=' => {}
            _ => match value(c) {
                Some(v) => vals.push(v),
                None => return Err("base64 数据里有非法字符".to_string()),
            },
        }
    }
    if vals.len() % 4 == 1 {
        return Err("base64 数据长度不对".to_string());
    }
    let mut out = Vec::with_capacity(vals.len() * 3 / 4 + 3);
    for chunk in vals.chunks(4) {
        let mut n: u32 = 0;
        for (i, v) in chunk.iter().enumerate() {
            n |= v << (18 - 6 * i);
        }
        out.push((n >> 16) as u8);
        if chunk.len() > 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(n as u8);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_padding() {
        for (raw, enc) in [
            (&b""[..], ""),
            (b"f", "Zg=="),
            (b"fo", "Zm8="),
            (b"foo", "Zm9v"),
            ("忆链".as_bytes(), "5b+G6ZO+"),
        ] {
            assert_eq!(encode(raw), enc);
            assert_eq!(decode(enc).unwrap(), raw);
        }
        // 缺填充 / 空白 / URL-safe 都收
        assert_eq!(decode("Zg").unwrap(), b"f");
        assert_eq!(decode(" Zm9v\n").unwrap(), b"foo");
        assert_eq!(decode("5b-G6ZO-").unwrap(), "忆链".as_bytes());
        assert!(decode("Z").is_err());
        assert!(decode("Zm9v!").is_err());
    }
}
