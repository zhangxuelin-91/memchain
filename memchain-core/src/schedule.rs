//! 自动化任务调度纯逻辑：自由文本规则解析 + 下次/上次触发时刻计算。
//!
//! 规则是右栏任务页的自由文本（如「每天 9:00」「每周一 9:00」），
//! 这里认的形态（认不出返回 None，调用方明说规则没识别、不假装会触发）：
//! - `每天/每日/天天 HH:MM`、`每晚`（缺省 21:00）、`每早`（缺省 8:00）、
//!   裸 `HH:MM`（按每天）；时刻也认 `9点`、`9点半`、`9点30分`，
//!   带 `上午/早上/凌晨/中午/下午/晚上` 前缀自动换算 24 小时；
//! - `每周一 HH:MM`（可连写多天如 `每周一三五`）、`每周末`、
//!   `工作日`（周一至周五）、`周末`；
//! - `每月15号 HH:MM`（31 号在小月钳到月末，提醒不丢）；
//! - `每年3月5日 HH:MM` / `3月5日 HH:MM`（2月29日平年钳到 28 日）；
//! - `2026-12-25 9:00` 一次性；
//! - `每30分钟` / `每2小时` / `每3天` 间隔（锚点=上次触发或创建时间）。
//!
//! 时刻计算全用「本地朴素毫秒」：UTC 毫秒 + 时区偏移（分钟，由
//! sidecar 按本机时区注入）平移后做日历数学，结果再平移回 UTC。
//! 零依赖，手写公历换算（Hinnant days-from-civil）。

const DAY_MS: i64 = 86_400_000;

/// 解析后的触发规则。`days` 下标 0=周一 … 6=周日。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Rule {
    Daily {
        hour: u32,
        minute: u32,
    },
    Weekly {
        days: [bool; 7],
        hour: u32,
        minute: u32,
    },
    Monthly {
        day: u32,
        hour: u32,
        minute: u32,
    },
    Yearly {
        month: u32,
        day: u32,
        hour: u32,
        minute: u32,
    },
    /// 一次性：本地朴素毫秒（未平移时区）。
    Once {
        at_local_ms: i64,
    },
    Interval {
        ms: i64,
    },
}

/// 中文小数字（规则里「每两小时」「九点」用），认一..十与两。
fn cn_num(c: char) -> Option<i64> {
    Some(match c {
        '一' => 1,
        '二' | '两' => 2,
        '三' => 3,
        '四' => 4,
        '五' => 5,
        '六' => 6,
        '七' => 7,
        '八' => 8,
        '九' => 9,
        '十' => 10,
        _ => return None,
    })
}

/// 从 chars[i] 起读一个数（阿拉伯数字串或单个中文数字），回 (值, 下一下标)。
fn read_num(chars: &[char], i: usize) -> Option<(i64, usize)> {
    if i >= chars.len() {
        return None;
    }
    if chars[i].is_ascii_digit() {
        let mut v: i64 = 0;
        let mut j = i;
        while j < chars.len() && chars[j].is_ascii_digit() {
            v = v
                .checked_mul(10)?
                .checked_add(chars[j] as i64 - '0' as i64)?;
            j += 1;
        }
        return Some((v, j));
    }
    cn_num(chars[i]).map(|v| (v, i + 1))
}

fn starts_with(chars: &[char], i: usize, pat: &str) -> bool {
    let p: Vec<char> = pat.chars().collect();
    i + p.len() <= chars.len() && chars[i..i + p.len()] == p[..]
}

fn find_pat(chars: &[char], pat: &str) -> Option<usize> {
    (0..chars.len()).find(|&i| starts_with(chars, i, pat))
}

/// 提取时刻（时, 分）：认 HH:MM / H点[半|MM分]，上午下午前缀换算。
fn parse_time(chars: &[char]) -> Option<(u32, u32)> {
    let pm = ["下午", "晚上", "夜里", "傍晚"]
        .iter()
        .any(|p| find_pat(chars, p).is_some());
    let noon = find_pat(chars, "中午").is_some();
    let adjust = |h: i64| -> Option<u32> {
        let h = if pm && h < 12 {
            h + 12
        } else if noon && h < 12 {
            h + 12
        } else {
            h
        };
        if (0..24).contains(&h) {
            Some(h as u32)
        } else {
            None
        }
    };
    for i in 0..chars.len() {
        if !chars[i].is_ascii_digit() && cn_num(chars[i]).is_none() {
            continue;
        }
        let Some((h, j)) = read_num(chars, i) else {
            continue;
        };
        // HH:MM（冒号须紧跟数字，避免把日期段误读）
        if j < chars.len() && (chars[j] == ':' || chars[j] == '：') {
            if let Some((m, _)) = read_num(chars, j + 1) {
                if chars.get(j + 1).is_some_and(|c| c.is_ascii_digit()) && m < 60 {
                    if let Some(hh) = adjust(h) {
                        return Some((hh, m as u32));
                    }
                }
            }
            continue;
        }
        // H点 / H点半 / H点MM分
        if j < chars.len() && chars[j] == '点' {
            if chars.get(j + 1) == Some(&'半') {
                if let Some(hh) = adjust(h) {
                    return Some((hh, 30));
                }
            } else if let Some((m, _)) = read_num(chars, j + 1) {
                if m < 60 {
                    if let Some(hh) = adjust(h) {
                        return Some((hh, m as u32));
                    }
                }
            } else if let Some(hh) = adjust(h) {
                return Some((hh, 0));
            }
        }
    }
    None
}

/// 解析自由文本规则；认不出回 None。
pub fn parse_rule(text: &str) -> Option<Rule> {
    let chars: Vec<char> = text.trim().chars().collect();
    if chars.is_empty() {
        return None;
    }
    // 间隔：每N分钟/小时/天（N 可省=1）。先于每天/每周判，
    // 「每2天」不是每天；「每天」后跟的不是数字不会误入。
    if let Some(i) = find_pat(&chars, "每") {
        let (n, j) = read_num(&chars, i + 1).unwrap_or((1, i + 1));
        if n > 0 {
            let unit = if starts_with(&chars, j, "分钟") {
                Some(60_000i64)
            } else if starts_with(&chars, j, "小时") {
                Some(3_600_000)
            } else if starts_with(&chars, j, "天") && read_num(&chars, i + 1).is_some() {
                Some(DAY_MS)
            } else {
                None
            };
            if let Some(u) = unit {
                return n.checked_mul(u).map(|ms| Rule::Interval { ms });
            }
        }
    }
    let time = parse_time(&chars);
    // 一次性日期 YYYY-MM-DD / YYYY/MM/DD
    for i in 0..chars.len() {
        if !chars[i].is_ascii_digit() {
            continue;
        }
        let Some((y, j)) = read_num(&chars, i) else {
            continue;
        };
        if !(1970..=9999).contains(&y) || j - i != 4 {
            continue;
        }
        let sep = chars.get(j).copied();
        if sep != Some('-') && sep != Some('/') {
            continue;
        }
        let Some((mo, k)) = read_num(&chars, j + 1) else {
            continue;
        };
        if chars.get(k).copied() != sep {
            continue;
        }
        let Some((d, _)) = read_num(&chars, k + 1) else {
            continue;
        };
        if !(1..=12).contains(&mo) || !(1..=31).contains(&d) {
            return None;
        }
        let (h, mi) = time.unwrap_or((9, 0));
        let days = days_from_civil(y, mo as u32, d as u32);
        return Some(Rule::Once {
            at_local_ms: days * DAY_MS + (h as i64 * 60 + mi as i64) * 60_000,
        });
    }
    // 每月D号/日
    if let Some(i) = find_pat(&chars, "每月") {
        let (d, _) = read_num(&chars, i + 2)?;
        if !(1..=31).contains(&d) {
            return None;
        }
        let (h, mi) = time?;
        return Some(Rule::Monthly {
            day: d as u32,
            hour: h,
            minute: mi,
        });
    }
    // M月D日/号（可带每年）→ 每年
    for i in 0..chars.len() {
        let Some((mo, j)) = read_num(&chars, i) else {
            continue;
        };
        if chars.get(j) != Some(&'月') || !(1..=12).contains(&mo) {
            continue;
        }
        let Some((d, k)) = read_num(&chars, j + 1) else {
            continue;
        };
        if !matches!(chars.get(k), Some('日') | Some('号')) || !(1..=31).contains(&d) {
            continue;
        }
        let (h, mi) = time?;
        return Some(Rule::Yearly {
            month: mo as u32,
            day: d as u32,
            hour: h,
            minute: mi,
        });
    }
    // 每周X… / 工作日 / 周末
    let mut days = [false; 7];
    let mut weekly = false;
    if let Some(i) = find_pat(&chars, "每周") {
        weekly = true;
        let mut j = i + 2;
        // 「每周末」= 周六周日
        if chars.get(j) == Some(&'末') {
            days[5] = true;
            days[6] = true;
            j += 1;
        }
        while j < chars.len() {
            let d = match chars[j] {
                '一' => Some(0),
                '二' => Some(1),
                '三' => Some(2),
                '四' => Some(3),
                '五' => Some(4),
                '六' => Some(5),
                '日' | '天' => Some(6),
                '、' | '，' | ',' | '和' | '及' => None,
                _ => break,
            };
            if let Some(d) = d {
                days[d] = true;
            }
            j += 1;
        }
    }
    if find_pat(&chars, "工作日").is_some() {
        weekly = true;
        days = [true, true, true, true, true, false, false];
    } else if find_pat(&chars, "周末").is_some() && !weekly {
        weekly = true;
        days = [false, false, false, false, false, true, true];
    }
    if weekly {
        if !days.iter().any(|d| *d) {
            return None; // 「每周」没说哪天
        }
        let (h, mi) = time?;
        return Some(Rule::Weekly {
            days,
            hour: h,
            minute: mi,
        });
    }
    // 每天类 / 裸时刻
    let daily_kw = ["每天", "每日", "天天", "每晚", "每早", "每晨"]
        .iter()
        .find(|p| find_pat(&chars, p).is_some());
    if let Some(kw) = daily_kw {
        let (h, mi) = match time {
            Some(t) => t,
            None if *kw == "每晚" => (21, 0),
            None if *kw == "每早" || *kw == "每晨" => (8, 0),
            None => return None,
        };
        return Some(Rule::Daily {
            hour: h,
            minute: mi,
        });
    }
    time.map(|(h, mi)| Rule::Daily {
        hour: h,
        minute: mi,
    })
}

// ---------- 公历换算 ----------

/// days-from-civil（Hinnant）：1970-01-01 = 0。
fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = ((m + 9) % 12) as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// civil-from-days：回 (年, 月, 日)。
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn days_in_month(y: i64, m: u32) -> u32 {
    let (ny, nm) = if m == 12 { (y + 1, 1) } else { (y, m + 1) };
    (days_from_civil(ny, nm, 1) - days_from_civil(y, m, 1)) as u32
}

/// 某本地日（天数）+ 时分 → 本地朴素毫秒。
fn slot_local(days: i64, hour: u32, minute: u32) -> i64 {
    days * DAY_MS + (hour as i64 * 60 + minute as i64) * 60_000
}

/// 周几：0=周一 … 6=周日（1970-01-01 是周四）。
fn weekday_mon0(days: i64) -> usize {
    (days + 3).rem_euclid(7) as usize
}

/// 严格晚于 `after_utc_ms` 的下一次触发（UTC 毫秒）；一次性已过回 None。
/// `anchor_utc_ms` 只给间隔规则用（上次触发/创建时间）。
pub fn next_after(
    rule: &Rule,
    after_utc_ms: i64,
    offset_min: i64,
    anchor_utc_ms: i64,
) -> Option<i64> {
    let off = offset_min * 60_000;
    let after = after_utc_ms + off; // 本地朴素
    let local = match rule {
        Rule::Daily { hour, minute } => {
            let today = after.div_euclid(DAY_MS);
            let c = slot_local(today, *hour, *minute);
            if c > after {
                c
            } else {
                c + DAY_MS
            }
        }
        Rule::Weekly { days, hour, minute } => {
            let today = after.div_euclid(DAY_MS);
            (0..8)
                .map(|k| today + k)
                .filter(|d| days[weekday_mon0(*d)])
                .map(|d| slot_local(d, *hour, *minute))
                .find(|c| *c > after)?
        }
        Rule::Monthly { day, hour, minute } => {
            let (y, m, _) = civil_from_days(after.div_euclid(DAY_MS));
            let mut found = None;
            for k in 0..14 {
                let total = (m as i64 - 1) + k;
                let (yy, mm) = (y + total.div_euclid(12), (total.rem_euclid(12) + 1) as u32);
                let dd = (*day).min(days_in_month(yy, mm));
                let c = slot_local(days_from_civil(yy, mm, dd), *hour, *minute);
                if c > after {
                    found = Some(c);
                    break;
                }
            }
            found?
        }
        Rule::Yearly {
            month,
            day,
            hour,
            minute,
        } => {
            let (y, _, _) = civil_from_days(after.div_euclid(DAY_MS));
            let mut found = None;
            for yy in y..y + 3 {
                let dd = (*day).min(days_in_month(yy, *month));
                let c = slot_local(days_from_civil(yy, *month, dd), *hour, *minute);
                if c > after {
                    found = Some(c);
                    break;
                }
            }
            found?
        }
        Rule::Once { at_local_ms } => {
            if *at_local_ms > after {
                *at_local_ms
            } else {
                return None;
            }
        }
        Rule::Interval { ms } => {
            if *ms <= 0 {
                return None;
            }
            // 间隔与时区无关，直接在 UTC 上算
            let k = if after_utc_ms < anchor_utc_ms {
                1
            } else {
                (after_utc_ms - anchor_utc_ms) / ms + 1
            };
            return anchor_utc_ms.checked_add(k.checked_mul(*ms)?);
        }
    };
    Some(local - off)
}

/// 不晚于 `now_utc_ms` 的最近一次计划触发（UTC 毫秒）；还没到过回 None。
pub fn latest_at_or_before(
    rule: &Rule,
    now_utc_ms: i64,
    offset_min: i64,
    anchor_utc_ms: i64,
) -> Option<i64> {
    // next_after(now) 的前一格即最近一次：对周期规则用「下一次减周期」
    // 不通用（月/年长短不一），改从 now 往回找：等价于
    // next_after 的逆运算逐形态写。
    let off = offset_min * 60_000;
    let now = now_utc_ms + off;
    let local = match rule {
        Rule::Daily { hour, minute } => {
            let today = now.div_euclid(DAY_MS);
            let c = slot_local(today, *hour, *minute);
            if c <= now {
                c
            } else {
                c - DAY_MS
            }
        }
        Rule::Weekly { days, hour, minute } => {
            let today = now.div_euclid(DAY_MS);
            (0..8)
                .map(|k| today - k)
                .filter(|d| days[weekday_mon0(*d)])
                .map(|d| slot_local(d, *hour, *minute))
                .find(|c| *c <= now)?
        }
        Rule::Monthly { day, hour, minute } => {
            let (y, m, _) = civil_from_days(now.div_euclid(DAY_MS));
            let mut found = None;
            for k in 0..14 {
                let total = (m as i64 - 1) - k;
                let (yy, mm) = (y + total.div_euclid(12), (total.rem_euclid(12) + 1) as u32);
                let dd = (*day).min(days_in_month(yy, mm));
                let c = slot_local(days_from_civil(yy, mm, dd), *hour, *minute);
                if c <= now {
                    found = Some(c);
                    break;
                }
            }
            found?
        }
        Rule::Yearly {
            month,
            day,
            hour,
            minute,
        } => {
            let (y, _, _) = civil_from_days(now.div_euclid(DAY_MS));
            let mut found = None;
            for yy in (y - 2..=y).rev() {
                let dd = (*day).min(days_in_month(yy, *month));
                let c = slot_local(days_from_civil(yy, *month, dd), *hour, *minute);
                if c <= now {
                    found = Some(c);
                    break;
                }
            }
            found?
        }
        Rule::Once { at_local_ms } => {
            if *at_local_ms <= now {
                *at_local_ms
            } else {
                return None;
            }
        }
        Rule::Interval { ms } => {
            if *ms <= 0 || now_utc_ms < anchor_utc_ms + ms {
                return None;
            }
            return Some(anchor_utc_ms + (now_utc_ms - anchor_utc_ms) / ms * ms);
        }
    };
    Some(local - off)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 本地朴素毫秒（UTC+8 场景下把墙上时间直接写进来再减偏移）。
    fn local_ms(y: i64, mo: u32, d: u32, h: u32, mi: u32) -> i64 {
        slot_local(days_from_civil(y, mo, d), h, mi)
    }
    const CST: i64 = 480; // UTC+8 分钟
    /// 墙上时间 → UTC 毫秒（CST）。
    fn utc(y: i64, mo: u32, d: u32, h: u32, mi: u32) -> i64 {
        local_ms(y, mo, d, h, mi) - CST * 60_000
    }

    #[test]
    fn civil_roundtrip_and_weekday() {
        for (y, m, d) in [(1970, 1, 1), (2026, 12, 23), (2024, 2, 29), (2000, 3, 1)] {
            assert_eq!(civil_from_days(days_from_civil(y, m, d)), (y, m, d));
        }
        // 2026-12-23 是周三（Mon0=2）
        assert_eq!(weekday_mon0(days_from_civil(2026, 12, 23)), 2);
        assert_eq!(days_in_month(2026, 2), 28);
        assert_eq!(days_in_month(2024, 2), 29);
    }

    #[test]
    fn parse_forms() {
        assert_eq!(
            parse_rule("每天 9:00"),
            Some(Rule::Daily { hour: 9, minute: 0 })
        );
        assert_eq!(
            parse_rule("每天晚上九点半"),
            Some(Rule::Daily {
                hour: 21,
                minute: 30
            })
        );
        assert_eq!(
            parse_rule("每晚"),
            Some(Rule::Daily {
                hour: 21,
                minute: 0
            })
        );
        assert_eq!(
            parse_rule("9:30"),
            Some(Rule::Daily {
                hour: 9,
                minute: 30
            })
        );
        let mut days = [false; 7];
        days[0] = true;
        assert_eq!(
            parse_rule("每周一 9:00"),
            Some(Rule::Weekly {
                days,
                hour: 9,
                minute: 0
            })
        );
        days[2] = true;
        days[4] = true;
        assert_eq!(
            parse_rule("每周一三五 18:00"),
            Some(Rule::Weekly {
                days,
                hour: 18,
                minute: 0
            })
        );
        assert_eq!(
            parse_rule("工作日 8:30"),
            Some(Rule::Weekly {
                days: [true, true, true, true, true, false, false],
                hour: 8,
                minute: 30
            })
        );
        assert_eq!(
            parse_rule("每月15号 10:00"),
            Some(Rule::Monthly {
                day: 15,
                hour: 10,
                minute: 0
            })
        );
        assert_eq!(
            parse_rule("3月5日 9:00"),
            Some(Rule::Yearly {
                month: 3,
                day: 5,
                hour: 9,
                minute: 0
            })
        );
        assert_eq!(
            parse_rule("每30分钟"),
            Some(Rule::Interval { ms: 1_800_000 })
        );
        assert_eq!(
            parse_rule("每两小时"),
            Some(Rule::Interval { ms: 7_200_000 })
        );
        assert!(matches!(
            parse_rule("2026-12-25 9:00"),
            Some(Rule::Once { .. })
        ));
        // 认不出：不假装
        assert_eq!(parse_rule("有空的时候"), None);
        assert_eq!(parse_rule("每周 9:00"), None);
        assert_eq!(parse_rule("每天"), None);
        assert_eq!(parse_rule(""), None);
    }

    #[test]
    fn next_and_latest_daily_weekly() {
        let daily9 = parse_rule("每天 9:00").unwrap();
        // 2026-12-23 08:00 CST → 今天 9:00；10:00 → 明天 9:00
        assert_eq!(
            next_after(&daily9, utc(2026, 12, 23, 8, 0), CST, 0),
            Some(utc(2026, 12, 23, 9, 0))
        );
        assert_eq!(
            next_after(&daily9, utc(2026, 12, 23, 10, 0), CST, 0),
            Some(utc(2026, 12, 24, 9, 0))
        );
        assert_eq!(
            latest_at_or_before(&daily9, utc(2026, 12, 23, 10, 0), CST, 0),
            Some(utc(2026, 12, 23, 9, 0))
        );
        assert_eq!(
            latest_at_or_before(&daily9, utc(2026, 12, 23, 8, 0), CST, 0),
            Some(utc(2026, 12, 22, 9, 0))
        );
        // 每周一 9:00：2026-12-23 周三 → 下周一 12-28；最近一次 12-21
        let mon9 = parse_rule("每周一 9:00").unwrap();
        assert_eq!(
            next_after(&mon9, utc(2026, 12, 23, 10, 0), CST, 0),
            Some(utc(2026, 12, 28, 9, 0))
        );
        assert_eq!(
            latest_at_or_before(&mon9, utc(2026, 12, 23, 10, 0), CST, 0),
            Some(utc(2026, 12, 21, 9, 0))
        );
    }

    #[test]
    fn monthly_clamp_interval_once() {
        let m31 = parse_rule("每月31号 9:00").unwrap();
        // 2026-02 只有 28 天 → 2-28 触发
        assert_eq!(
            next_after(&m31, utc(2026, 2, 1, 0, 0), CST, 0),
            Some(utc(2026, 2, 28, 9, 0))
        );
        let iv = parse_rule("每30分钟").unwrap();
        let anchor = utc(2026, 12, 23, 9, 0);
        assert_eq!(
            next_after(&iv, anchor + 10 * 60_000, CST, anchor),
            Some(anchor + 30 * 60_000)
        );
        assert_eq!(
            latest_at_or_before(&iv, anchor + 10 * 60_000, CST, anchor),
            None
        );
        assert_eq!(
            latest_at_or_before(&iv, anchor + 65 * 60_000, CST, anchor),
            Some(anchor + 60 * 60_000)
        );
        let once = parse_rule("2026-12-25 9:00").unwrap();
        assert_eq!(
            next_after(&once, utc(2026, 12, 23, 0, 0), CST, 0),
            Some(utc(2026, 12, 25, 9, 0))
        );
        assert_eq!(next_after(&once, utc(2026, 12, 26, 0, 0), CST, 0), None);
        assert_eq!(
            latest_at_or_before(&once, utc(2026, 12, 26, 0, 0), CST, 0),
            Some(utc(2026, 12, 25, 9, 0))
        );
    }
}
