//! 文档索引项：对应 sidecar 的 docEntry（字段加权 tf + 属性-值对抽取）。
//! 与 JS 版同款内容签名缓存（doc_entry_cached，长驻 core 热查复用）。

use std::collections::HashMap;

use crate::query::SYN_GROUPS;
use crate::search::Node;
use crate::text::{embed_local, tokenize};
use crate::{is_js_space, js_len};

/// 属性-值对：「X的预算是三千五百元」→ {attr:"预算", value:"三千五百元",
/// subject:"青岚计划"}。subject 是「的<属性>」前的主体（时序冲突分组用，
/// 同主体同属性不同值 = 同一事实的新旧版本）。
#[derive(Debug, Clone, PartialEq)]
pub struct AttrValue {
    pub attr: String,
    pub value: String,
    pub subject: String,
}

/// 文档索引项。
#[derive(Debug, Clone)]
pub struct DocEntry {
    /// 混合模式字段加权 tf（正文 1.0，标签/语义键 2.0，标题 1.5）。
    pub tf: HashMap<String, f64>,
    pub len: f64,
    /// 旧版字段拼法（bm25 基线模式保持原样对照）。
    pub tf_legacy: HashMap<String, f64>,
    pub len_legacy: f64,
    pub pairs: Vec<AttrValue>,
    pub vec_local: Vec<f64>,
}

/// 解析 tags/sem_keys 的 JSON 数组字符串为字符串列表。
/// JS 口径：`[...JSON.parse(tags), ...JSON.parse(sem_keys)]`，任一解析
/// 失败或不可展开则整体为空；元素 join(' ') 时非字符串按 String() 转换。
/// 这里只支持数组形态（DB 落盘口径），元素支持字符串/数字/布尔/null。
fn parse_tag_text(tags: &str, sem_keys: &str) -> String {
    match (parse_json_array(tags), parse_json_array(sem_keys)) {
        (Some(mut a), Some(b)) => {
            a.extend(b);
            a.join(" ")
        }
        _ => String::new(),
    }
}

fn parse_json_array(s: &str) -> Option<Vec<String>> {
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0usize;
    let skip_ws = |i: &mut usize| {
        while *i < chars.len() && is_js_space(chars[*i]) {
            *i += 1;
        }
    };
    skip_ws(&mut i);
    if i >= chars.len() || chars[i] != '[' {
        // JS: JSON.parse('') 抛错；空串在调用方已以 '[]' 兜底，这里同理失败
        return None;
    }
    i += 1;
    let mut out = Vec::new();
    skip_ws(&mut i);
    if i < chars.len() && chars[i] == ']' {
        i += 1;
        skip_ws(&mut i);
        return if i == chars.len() { Some(out) } else { None };
    }
    loop {
        skip_ws(&mut i);
        if i >= chars.len() {
            return None;
        }
        match chars[i] {
            '"' => {
                i += 1;
                let mut s = String::new();
                loop {
                    if i >= chars.len() {
                        return None;
                    }
                    let c = chars[i];
                    i += 1;
                    match c {
                        '"' => break,
                        '\\' => {
                            if i >= chars.len() {
                                return None;
                            }
                            let e = chars[i];
                            i += 1;
                            match e {
                                '"' => s.push('"'),
                                '\\' => s.push('\\'),
                                '/' => s.push('/'),
                                'b' => s.push('\u{0008}'),
                                'f' => s.push('\u{000C}'),
                                'n' => s.push('\n'),
                                'r' => s.push('\r'),
                                't' => s.push('\t'),
                                'u' => {
                                    let hex = |i: &mut usize| -> Option<u32> {
                                        let mut v = 0u32;
                                        for _ in 0..4 {
                                            let d = chars.get(*i)?.to_digit(16)?;
                                            v = v * 16 + d;
                                            *i += 1;
                                        }
                                        Some(v)
                                    };
                                    let hi = hex(&mut i)?;
                                    if (0xD800..0xDC00).contains(&hi) {
                                        if chars.get(i) == Some(&'\\')
                                            && chars.get(i + 1) == Some(&'u')
                                        {
                                            i += 2;
                                            let lo = hex(&mut i)?;
                                            if !(0xDC00..0xE000).contains(&lo) {
                                                return None;
                                            }
                                            let cp =
                                                0x10000 + ((hi - 0xD800) << 10) + (lo - 0xDC00);
                                            s.push(char::from_u32(cp)?);
                                        } else {
                                            return None;
                                        }
                                    } else {
                                        s.push(char::from_u32(hi)?);
                                    }
                                }
                                _ => return None,
                            }
                        }
                        c => s.push(c),
                    }
                }
                out.push(s);
            }
            't' if starts_with(&chars, i, "true") => {
                out.push("true".to_string());
                i += 4;
            }
            'f' if starts_with(&chars, i, "false") => {
                out.push("false".to_string());
                i += 5;
            }
            'n' if starts_with(&chars, i, "null") => {
                out.push(String::new()); // JS [null].join(' ') === ''
                i += 4;
            }
            c if c == '-' || c.is_ascii_digit() => {
                let start = i;
                while i < chars.len()
                    && (chars[i].is_ascii_digit()
                        || matches!(chars[i], '.' | 'e' | 'E' | '+' | '-'))
                {
                    i += 1;
                }
                out.push(chars[start..i].iter().collect());
            }
            _ => return None,
        }
        skip_ws(&mut i);
        if i < chars.len() && chars[i] == ',' {
            i += 1;
        } else if i < chars.len() && chars[i] == ']' {
            i += 1;
            break;
        } else {
            return None;
        }
    }
    skip_ws(&mut i);
    if i == chars.len() {
        Some(out)
    } else {
        None
    }
}

fn starts_with(chars: &[char], pos: usize, word: &str) -> bool {
    // 逐字比对不分配：extract_pairs/normalize_assign 每位置每分支都调，
    // 旧版每次 collect Vec<char> 是 1200 节点检索 ~120ms 的主因。
    let mut i = pos;
    for wc in word.chars() {
        if chars.get(i) != Some(&wc) {
            return false;
        }
        i += 1;
    }
    true
}

fn clean_subject(seg: &str) -> String {
    // split(/确认了|决定把|记录了/).pop()
    let chars: Vec<char> = seg.chars().collect();
    let mut seg_start = 0usize;
    let mut i = 0usize;
    while i < chars.len() {
        let mut hit = None;
        for sep in ["确认了", "决定把", "记录了"] {
            if starts_with(&chars, i, sep) {
                hit = Some(sep.chars().count());
                break;
            }
        }
        match hit {
            Some(n) => {
                i += n;
                seg_start = i;
            }
            None => i += 1,
        }
    }
    let mut s: String = chars[seg_start..].iter().collect();
    // replace(/^(更新决定|决定|更新|最新|记录|确认|关于|把)+/, '')
    loop {
        let mut stripped = false;
        for p in [
            "更新决定",
            "决定",
            "更新",
            "最新",
            "记录",
            "确认",
            "关于",
            "把",
        ] {
            if let Some(rest) = s.strip_prefix(p) {
                s = rest.to_string();
                stripped = true;
                break;
            }
        }
        if !stripped {
            break;
        }
    }
    if let Some(rest) = s.strip_suffix("这边") {
        s = rest.to_string();
    }
    if js_len(&s) > 12 {
        let all: Vec<char> = s.chars().collect();
        s = all[all.len().saturating_sub(12)..].iter().collect();
    }
    s
}

fn subject_of(body: &str, attr: &str) -> String {
    let needle = format!("的{attr}");
    if let Some(byte_idx) = body.find(&needle) {
        let before = &body[..byte_idx];
        let last = before
            .split(|c: char| {
                is_js_space(c) || matches!(c, '，' | '。' | '；' | '、' | '！' | '？' | '：' | ':')
            })
            .last()
            .unwrap_or("");
        return clean_subject(last);
    }
    // 逗号主体句式：「青岚计划，预算是1000元」「记录一下，
    // 青岚计划，预算是…」——主体在逗号前、属性紧跟逗号后。
    // 旧版只认 X的属性/关于X，逗号主体抽不到主体，时序
    // 分组永不触发、旧版胜出（审计缺陷 5）。
    for comma_attr in [format!("，{attr}"), format!(",{attr}")] {
        if let Some(byte_idx) = body.find(&comma_attr) {
            let before = &body[..byte_idx];
            let last = before
                .split(|c: char| {
                    is_js_space(c)
                        || matches!(c, '，' | ',' | '。' | '；' | '、' | '！' | '？' | '：' | ':')
                })
                .last()
                .unwrap_or("");
            let subject = clean_subject(last);
            // 主体须像专名：2-12 字且不含动词/虚词尾巴
            if (2..=12).contains(&js_len(&subject))
                && ![
                    "确认", "记录", "决定", "已经", "团队", "大家", "我们", "后续", "然后",
                    "负责人", "主理人", "今天", "明天", "昨天", "本周", "下周", "刚才",
                    "现在", "目前", "刚刚", "周会", "会议上",
                ]
                .iter()
                .any(|v| subject.contains(v))
            {
                return subject;
            }
        }
    }
    // 无「X的<属性>」句式时的主体句式：「关于X，…」「记录：X，…」「X这边，…」
    let chars: Vec<char> = body.chars().collect();
    let not_delim = |c: char| !is_js_space(c) && !matches!(c, '，' | '。' | '；' | '、');
    // /关于([^\s，。；、]{2,12})[，,]/
    let mut i = 0;
    while i < chars.len() {
        if starts_with(&chars, i, "关于") {
            let cap_start = i + 2;
            for cap_len in (2..=12usize).rev() {
                let cap_end = cap_start + cap_len;
                if cap_end >= chars.len() {
                    continue;
                }
                if chars[cap_start..cap_end].iter().all(|&c| not_delim(c))
                    && matches!(chars[cap_end], '，' | ',')
                {
                    return clean_subject(&chars[cap_start..cap_end].iter().collect::<String>());
                }
            }
        }
        i += 1;
    }
    // /^记录[：:]([^\s，。；、]{2,12})[，,]/
    if starts_with(&chars, 0, "记录") && chars.get(2).map_or(false, |c| matches!(c, '：' | ':'))
    {
        for cap_len in (2..=12usize).rev() {
            let cap_end = 3 + cap_len;
            if cap_end < chars.len()
                && chars[3..cap_end].iter().all(|&c| not_delim(c))
                && matches!(chars[cap_end], '，' | ',')
            {
                return clean_subject(&chars[3..cap_end].iter().collect::<String>());
            }
        }
    }
    // /^([^\s，。；、]{2,12})这边[，,]/
    for cap_len in (2..=12usize).rev() {
        let cap_end = cap_len;
        if cap_end + 2 < chars.len()
            && chars[..cap_end].iter().all(|&c| not_delim(c))
            && starts_with(&chars, cap_end, "这边")
            && matches!(chars[cap_end + 2], '，' | ',')
        {
            return clean_subject(&chars[..cap_end].iter().collect::<String>());
        }
    }
    String::new()
}

fn clean_attr(a: &str) -> String {
    let last = a.split('的').last().unwrap_or(a);
    for suf in ["方面", "最终", "明确", "定"] {
        if let Some(rest) = last.strip_suffix(suf) {
            return rest.to_string();
        }
    }
    last.to_string()
}

/// 赋值表述归一（只用于结构抽取，不改正文）：核定为/敲定/定的是/明确
/// 下来就是…与「是」等价，否则这类句式没有属性-值对。
fn normalize_assign(body: &str) -> String {
    const ALTS: &[&str] = &[
        "明确下来，就是",
        "明确下来就是",
        "核定为",
        "敲定为",
        "确定为",
        "明确为",
        "定为",
        "定的是",
        "最终敲定",
        "敲定",
        "核定",
    ];
    // JS: /明确下来[，,]?就是|核定为|敲定为|确定为|明确为|定为|定的是|最终敲定|敲定|核定/g
    // 「明确下来，就是」与「明确下来就是」是同一分支的两种形态，顺序在最前。
    let chars: Vec<char> = body.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let mut hit = None;
        for alt in ALTS {
            if starts_with(&chars, i, alt) {
                hit = Some(alt.chars().count());
                break;
            }
        }
        // 明确下来, 就是（ASCII 逗号形态）
        if hit.is_none() && starts_with(&chars, i, "明确下来,就是") {
            hit = Some(7);
        }
        match hit {
            Some(n) => {
                out.push('是');
                i += n;
            }
            None => {
                out.push(chars[i]);
                i += 1;
            }
        }
    }
    out
}

fn is_value_char(c: char) -> bool {
    // [^\s，。；、！？]（注意 ASCII ? 不在排除集内，JS 口径）
    !is_js_space(c) && !matches!(c, '，' | '。' | '；' | '、' | '！' | '？')
}

/// 无「的」句式的主体-属性拆分：「青岚计划预算是1000元」抽出的
/// attr 是整串「青岚计划预算」、subject 为空，时序冲突分组永不
/// 触发，旧版靠词面压过新版（探针实测）。attr 以已知属性词
/// （同义词表成员）结尾且前缀像主体时拆开；疑问式成员
/// （多少钱/谁负责…）不是属性名，不拆；前缀只是项目/计划等
/// 通用词时不拆（分不出是哪一个项目，宁缺勿错组）。
fn split_subject_attr(attr: String, subject: String) -> (String, String) {
    if !subject.is_empty() {
        return (attr, subject);
    }
    let mut best: Option<&str> = None;
    for member in SYN_GROUPS.iter().flat_map(|g| g.iter()) {
        if js_len(member) < 2
            || member.contains("多少")
            || member.contains('谁')
            || member.contains('哪')
            || member.contains("什么")
            || !attr.ends_with(member)
            || attr.len() <= member.len()
        {
            continue;
        }
        if best.map_or(true, |b| member.len() > b.len()) {
            best = Some(member);
        }
    }
    if let Some(member) = best {
        let prefix = &attr[..attr.len() - member.len()];
        let subject = clean_subject(prefix);
        if js_len(&subject) >= 2
            && ![
                "项目", "计划", "方案", "工程", "课题", "行动", "系统", "平台",
            ]
            .contains(&subject.as_str())
        {
            return (member.to_string(), subject);
        }
    }
    (attr, subject)
}

/// 抽取属性-值对：两条 JS 正则的等价扫描。
pub(crate) fn extract_pairs(body: &str) -> Vec<AttrValue> {
    let mut pairs = Vec::new();
    // 1) /([\u4e00-\u9fffA-Za-z0-9]{2,14}?)(?:改为|改成|更新为|调整为|是)([^\s，。；、！？]{1,24})/g
    //    改为/改成是更新表述，必须认，否则新版节点没有属性-值对，
    //    检索时旧版靠词面重复永远压过新版（实测 0/20）。
    let norm = normalize_assign(body);
    let chars: Vec<char> = norm.chars().collect();
    let attr_char = |c: char| ('\u{4e00}'..='\u{9fff}').contains(&c) || c.is_ascii_alphanumeric();
    let mut i = 0;
    while i < chars.len() {
        let mut matched_end = None;
        // 属性字符连续段长度（更长的属性必含非属性字符时提前止）
        let mut run = 0;
        while i + run < chars.len() && attr_char(chars[i + run]) {
            run += 1;
        }
        for attr_len in 2..=14usize.min(run) {
            let verb_at = i + attr_len;
            let verb_len = ["改为", "改成", "更新为", "调整为", "是"]
                .iter()
                .find(|v| starts_with(&chars, verb_at, v))
                .map(|v| v.chars().count());
            if let Some(vl) = verb_len {
                let val_start = verb_at + vl;
                let mut val_end = val_start;
                while val_end < chars.len()
                    && val_end - val_start < 24
                    && is_value_char(chars[val_end])
                {
                    val_end += 1;
                }
                if val_end > val_start {
                    let attr = clean_attr(&chars[i..verb_at].iter().collect::<String>());
                    let subject = subject_of(body, &attr);
                    let (attr, subject) = split_subject_attr(attr, subject);
                    pairs.push(AttrValue {
                        subject,
                        attr,
                        value: chars[val_start..val_end].iter().collect(),
                    });
                    matched_end = Some(val_end);
                    break;
                }
                // 值为空：JS 回溯试更长属性，继续循环
            }
        }
        i = matched_end.unwrap_or(i + 1);
    }
    // 2) /([\u4e00-\u9fff]{2,10})[：:]([^\s，。；、！？]{1,24})/g（属性贪婪）
    let chars: Vec<char> = body.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let mut matched_end = None;
        let mut run = 0;
        while i + run < chars.len() && ('\u{4e00}'..='\u{9fff}').contains(&chars[i + run]) {
            run += 1;
        }
        for attr_len in (2..=10usize.min(run)).rev() {
            let colon_at = i + attr_len;
            if colon_at < chars.len() && matches!(chars[colon_at], '：' | ':') {
                let val_start = colon_at + 1;
                let mut val_end = val_start;
                while val_end < chars.len()
                    && val_end - val_start < 24
                    && is_value_char(chars[val_end])
                {
                    val_end += 1;
                }
                if val_end > val_start {
                    let attr = clean_attr(&chars[i..colon_at].iter().collect::<String>());
                    let subject = subject_of(body, &attr);
                    let (attr, subject) = split_subject_attr(attr, subject);
                    pairs.push(AttrValue {
                        subject,
                        attr,
                        value: chars[val_start..val_end].iter().collect(),
                    });
                    matched_end = Some(val_end);
                    break;
                }
            }
        }
        i = matched_end.unwrap_or(i + 1);
    }
    // 3) 无系词的实体槽位（审计 0.4.12）：「负责人陈晓峰」
    // 「会议地点定在报告厅」没有是/冒号，上面两条抽不到，
    // 近重复去重与记错本都认不出负责人/地点变更，更新被吞。
    // 定向认人/地点槽位，值清洗掉动词尾巴，宁缺勿错组。
    fn clean_person(raw: &str) -> Option<String> {
        const VERB_HEAD: &[&str] = &[
            "推进", "确认", "负责", "担任", "牵头", "主持", "统一", "汇总", "审核",
            "已经", "正在", "需要", "可以", "应该", "必须", "主要", "具体", "相关",
            "全面", "整体", "共同", "分别", "各自", "按原", "按计", "记录", "整理",
            "安排", "部署", "落实", "执行", "跟进", "对接", "协调", "汇报", "介绍",
            "取消", "停止", "暂停", "改为", "改成", "不是", "尚未", "还没", "暂定",
            "待定", "另行", "重新", "再次", "正式", "大家", "我们", "他们", "自己",
            "项目", "计划", "团队", "部门", "成员", "老师", "学生", "工作", "任务",
        ];
        let mut name: String = raw
            .chars()
            .take_while(|c| ('\u{4e00}'..='\u{9fff}').contains(c) && !"和与及的了是为在把被让给对从到".contains(*c))
            .take(4)
            .collect();
        if VERB_HEAD.iter().any(|v| name.starts_with(v)) {
            return None;
        }
        for tail in ["负责", "担任", "牵头", "主持", "推进", "确认", "负", "推"] {
            if name.ends_with(tail) && js_len(&name) > js_len(tail) + 1 {
                name = name[..name.len() - tail.len()].to_string();
                break;
            }
        }
        if (2..=4).contains(&js_len(&name)) {
            Some(name)
        } else {
            None
        }
    }
    let push_pair = |pairs: &mut Vec<AttrValue>, attr: &str, value: String| {
        if value.is_empty() {
            return;
        }
        let subject = subject_of(body, attr);
        if !pairs
            .iter()
            .any(|p| p.attr == attr && p.value == value && p.subject == subject)
        {
            pairs.push(AttrValue {
                subject,
                attr: attr.to_string(),
                value,
            });
        }
    };
    for attr in ["负责人", "主理人", "牵头人"] {
        let mut rest = body;
        while let Some(at) = rest.find(attr) {
            let after = &rest[at + attr.len()..];
            let after = ["改为", "改成", "更新为", "是", "为", "：", ":"]
                .iter()
                .find_map(|p| after.strip_prefix(p))
                .unwrap_or(after);
            if let Some(name) = clean_person(after) {
                push_pair(&mut pairs, attr, name);
            }
            rest = &rest[at + attr.len()..];
        }
    }
    // 「由X负责/担任/牵头」与「X担任负责人」
    for verb in ["负责", "担任", "牵头", "主持"] {
        for (at, _) in body.match_indices(verb) {
            let before: String = body[..at]
                .chars()
                .rev()
                .take_while(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
                .take(6)
                .collect::<String>()
                .chars()
                .rev()
                .collect();
            if let Some(pos) = before.rfind('由') {
                if let Some(name) = clean_person(&before[pos + '由'.len_utf8()..]) {
                    if js_len(&name) <= 3 {
                        push_pair(&mut pairs, "负责人", name);
                    }
                }
            }
        }
    }
    for (at, _) in body.match_indices("担任负责人") {
        let before: String = body[..at]
            .chars()
            .rev()
            .take_while(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
            .take(3)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        if let Some(name) = clean_person(&before) {
            push_pair(&mut pairs, "负责人", name);
        }
    }
    // 地点槽位：会议地点定在X / 地点设在X / 会议安排在X
    for (marker, attr) in [
        ("会议地点", "会议地点"),
        ("开会地点", "会议地点"),
        ("会议场所", "会议地点"),
        ("地点", "地点"),
        ("地址", "地点"),
        ("场所", "地点"),
        ("会议", "地点"),
        ("活动", "地点"),
        ("考试", "地点"),
    ] {
        let mut rest = body;
        while let Some(at) = rest.find(marker) {
            let after = &rest[at + marker.len()..];
            // 会议/活动/考试只认「定在」类（会议是周五不是地点）
            let prefixes: &[&str] = if ["会议", "活动", "考试"].contains(&marker) {
                &["定在", "设在", "安排在", "位于", "改在"]
            } else {
                &["定在", "设在", "安排在", "位于", "改在", "改为", "定为", "是", "为", "：", ":"]
            };
            if let Some(val) = prefixes.iter().find_map(|p| after.strip_prefix(p)) {
                let mut value: String = val
                    .chars()
                    .take_while(|c| is_value_char(*c))
                    .take(16)
                    .collect();
                for tail in ["举行", "召开", "进行", "开始", "举办", "的", "了"] {
                    if let Some(pos) = value.find(tail) {
                        if pos > 0 {
                            value.truncate(pos);
                            break;
                        }
                    }
                }
                if js_len(&value) >= 2 {
                    push_pair(&mut pairs, attr, value);
                }
            }
            rest = &rest[at + marker.len()..];
        }
    }
    pairs
}

/// 建文档索引项（JS `docEntry` 本体；检索热路径走 doc_entry_cached）。
pub fn doc_entry(n: &Node) -> DocEntry {
    let legacy_text = format!("{} {} {} {}", n.title, n.body, n.tags, n.sem_keys);
    let legacy_toks = tokenize(&legacy_text);
    let mut tf_legacy: HashMap<String, f64> = HashMap::new();
    for t in &legacy_toks {
        *tf_legacy.entry(t.clone()).or_insert(0.0) += 1.0;
    }
    // 混合模式字段权重：正文 1.0，人工标签/语义键 2.0，标题非正文前缀时 1.5
    let mut tf: HashMap<String, f64> = HashMap::new();
    let mut len = 0.0f64;
    let add_field = |text: &str, w: f64, tf: &mut HashMap<String, f64>, len: &mut f64| {
        for t in tokenize(text) {
            *tf.entry(t).or_insert(0.0) += w;
            *len += w;
        }
    };
    add_field(&n.body, 1.0, &mut tf, &mut len);
    let tags = if n.tags.is_empty() { "[]" } else { &n.tags };
    let sem_keys = if n.sem_keys.is_empty() {
        "[]"
    } else {
        &n.sem_keys
    };
    let tag_text = parse_tag_text(tags, sem_keys);
    if !tag_text.is_empty() {
        add_field(&tag_text, 2.0, &mut tf, &mut len);
    }
    if !n.title.is_empty() && !n.body.starts_with(&n.title) {
        add_field(&n.title, 1.5, &mut tf, &mut len);
    }
    DocEntry {
        tf,
        len: if len == 0.0 { 1.0 } else { len },
        tf_legacy,
        len_legacy: if legacy_toks.is_empty() {
            1.0
        } else {
            legacy_toks.len() as f64
        },
        pairs: extract_pairs(&n.body),
        vec_local: embed_local(&format!("{}{}", n.title, n.body), 256),
    }
}

/// 内容签名缓存（JS 版 docEntry 同款）：core 是长驻进程，每次检索
/// 重建全部节点的 tf/属性对/向量是延迟主因（1200 节点实测重建
/// ~34ms、整查 ~48ms）。签名 = 参与索引的四字段原文，内容变了
/// 签名必变，不会吃到旧索引；上限防长驻进程无限涨，满了整清重建。
pub fn doc_entry_cached(n: &Node) -> std::sync::Arc<DocEntry> {
    use std::collections::HashMap as Map;
    use std::sync::{Arc, Mutex, OnceLock};
    static CACHE: OnceLock<Mutex<Map<String, Arc<DocEntry>>>> = OnceLock::new();
    const CAP: usize = 8192;
    let sig = format!(
        "{}\u{1}{}\u{1}{}\u{1}{}",
        n.title, n.body, n.tags, n.sem_keys
    );
    let cache = CACHE.get_or_init(|| Mutex::new(Map::new()));
    if let Ok(map) = cache.lock() {
        if let Some(hit) = map.get(&sig) {
            return Arc::clone(hit);
        }
    }
    let entry = Arc::new(doc_entry(n));
    if let Ok(mut map) = cache.lock() {
        if map.len() >= CAP {
            map.clear();
        }
        map.insert(sig, Arc::clone(&entry));
    }
    entry
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(body: &str) -> Node {
        Node {
            body: body.to_string(),
            ..Node::default()
        }
    }

    #[test]
    fn pairs_subject_attr_value() {
        let e = doc_entry(&node("青岚计划的预算是三千五百元，团队周会上确认。"));
        assert!(
            e.pairs
                .iter()
                .any(|p| p.attr == "预算" && p.value == "三千五百元" && p.subject == "青岚计划"),
            "pairs={:?}",
            e.pairs
        );
    }

    #[test]
    fn pairs_update_and_assign_variants() {
        // 改为/核定为/定的是都必须认出属性-值对（时序新版靠它）
        for body in [
            "青岚计划的预算改为二千元，以此为准。",
            "青岚计划的预算核定为二千元。",
            "青岚计划的预算定的是二千元。",
            "青岚计划的预算明确下来就是二千元。",
        ] {
            let e = doc_entry(&node(body));
            assert!(
                e.pairs
                    .iter()
                    .any(|p| p.attr == "预算" && p.value.starts_with("二千")),
                "body={body} pairs={:?}",
                e.pairs
            );
        }
        let e = doc_entry(&node("负责人：陈晓峰，已经确认。"));
        assert!(
            e.pairs
                .iter()
                .any(|p| p.attr == "负责人" && p.value == "陈晓峰"),
            "pairs={:?}",
            e.pairs
        );
    }

    #[test]
    fn field_weights_and_tag_parse() {
        let mut n = node("青岚计划预算确认");
        n.title = "标题词".to_string();
        n.tags = "[\"预算\"]".to_string();
        n.sem_keys = "[\"青岚\"]".to_string();
        let e = doc_entry(&n);
        // 标签/语义键权重 2.0 叠加在正文之上
        assert!(e.tf.get("预算").copied().unwrap_or(0.0) >= 3.0);
        assert!(e.tf.get("标题").copied().unwrap_or(0.0) >= 1.5);
        // 坏 JSON 标签不崩、按空处理
        n.tags = "not-json".to_string();
        let e2 = doc_entry(&n);
        assert!(e2.len > 0.0);
    }

    #[test]
    fn cached_entry_reuses_same_content_and_never_stale() {
        let mut n = node("缓存签名测试甲的预算是1111元，确认记录。");
        n.title = "缓存签名测试甲".to_string();
        let a = doc_entry_cached(&n);
        let b = doc_entry_cached(&n);
        assert!(std::sync::Arc::ptr_eq(&a, &b), "同内容应复用同一索引");
        // 改了正文签名必变：新索引必须反映新值，不能吃旧缓存
        n.body = "缓存签名测试甲的预算是2222元，确认记录。".to_string();
        let c = doc_entry_cached(&n);
        assert!(!std::sync::Arc::ptr_eq(&a, &c));
        assert!(c.pairs.iter().any(|p| p.value.starts_with("2222")));
        assert!(!c.pairs.iter().any(|p| p.value.starts_with("1111")));
    }
}
