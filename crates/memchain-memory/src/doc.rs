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
    /// 问句/草案/假设/暂定等未确认表述中的属性-值对：
    /// 不许时序取代已确认值（检索层据此定胜者）。
    pub tentative: bool,
    /// 硬未确认（问句/假设）：定版断言也不豁免；软未确认
    /// （草案/暂定）被定版/以此为准/已确认豁免。
    pub hard_tentative: bool,
    /// 本对所在子句带更新表述（改为/以此为准…）：同毫秒
    /// 胜负只认本子句标记，不认整节点其它子句的标记
    /// （负责人改为X 不许劫持同节点预算的胜负，审计 0.4.18）。
    pub update_marker: bool,
    /// 本对所在子句（或紧邻纯断言子句）带定版/确认断言：
    /// 只豁免本对的软 tentative，不豁免其它子句的草案对。
    pub finalized: bool,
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
        for sep in ["确认了", "决定把", "记录了", "确认", "决定", "记录", "同步", "宣布"] {
            if starts_with(&chars, i, sep) {
                hit = Some(sep.chars().count());
                break;
            }
        }
        match hit {
            Some(n) => {
                // 分隔词在段尾（青岚计划确认）时其后无主体，
                // 不切，保留原段
                if chars.len() - (i + n) >= 2 {
                    seg_start = i + n;
                }
                i += n;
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
            // 草案/假设语境前缀不是主体的一部分：
            // 草案里青岚计划/如果青岚计划 与青岚计划同主体分组
            "他们说", "他说", "她说", "据说", "听说",
            "草案里", "草稿里", "草案中", "草稿中", "备选里", "暂定",
            "拟定", "如果", "假如", "要是", "假设", "万一", "初步",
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
    // 主体全串保留（分组键靠全串哈希区分，展示截断在别处）：
    // 旧版截尾 12 字，长主体只差头部时撞组互相取代。
    if js_len(&s) > 48 {
        let all: Vec<char> = s.chars().collect();
        s = all[all.len().saturating_sub(48)..].iter().collect();
    }
    s
}

/// 子句段清洗：取最后一个子句再 clean_subject。
fn clean_subject_segment(seg: &str) -> String {
    let last = seg
        .split(|c: char| {
            is_js_space(c) || matches!(c, '，' | ',' | '。' | '；' | '、' | '！' | '？' | '：' | ':')
        })
        .last()
        .unwrap_or("");
    clean_subject(last)
}

/// 属性原始串内含「主体<的>属性」时主体就取该的之前
/// （命中位置就近绑定：两主体同属性时第二处不再错绑第一主体）。
/// 主体候选实为前一事实子句（会议地点定在报告厅/预算定为
/// 三千元）：定在/定为类子句不作下一属性主体，拒绝后走
/// 实体就近绑定真主体（审计 0.4.18）。
fn is_clause_subject(s: &str) -> bool {
    [
        "定在", "定为", "设在", "安排在", "位于", "改为", "改成", "更新为",
        "调整为", "恢复为", "换成", "暂定为", "草案定为",
    ]
    .iter()
    .any(|v| s.contains(v))
}

fn subject_from_attr_raw(raw: &str) -> String {
    match raw.rfind('的') {
        Some(at) if at > 0 => {
            let subject = clean_subject_segment(&raw[..at]);
            if js_len(&subject) >= 2 && !is_clause_subject(&subject) {
                subject
            } else {
                String::new()
            }
        }
        _ => String::new(),
    }
}

/// 按命中位置就近绑定主体：只看属性命中结束位置（字符下标
/// `limit`）之前的「X的<属性>」「X，<属性>」「关于X，」
/// 「记录：X，」「X这边，」，取离命中最近的一处。旧版全文
/// find 首处，两主体同属性时第二主体的值错绑第一主体，
/// 时序分组把两个主体的值当同一事实的新旧版互相取代。
fn subject_of_at(body: &str, attr: &str, limit: usize) -> String {
    let chars: Vec<char> = body.chars().collect();
    let limit = limit.min(chars.len());
    // 1) 的<属性> / ，<属性>：属性命中本身的紧邻前置主体优先
    let mut best: Option<(usize, String)> = None;
    for needle in [format!("的{attr}"), format!("，{attr}"), format!(",{attr}")] {
        let nlen = needle.chars().count();
        for (byte_at, _) in body.match_indices(&needle) {
            let from = body[..byte_at].chars().count();
            if from + nlen > limit {
                break;
            }
            {
                let subject = clean_subject_segment(&body[..byte_at]);
                let valid = if is_clause_subject(&subject) {
                    false
                } else if needle.starts_with('的') {
                    !subject.is_empty()
                } else {
                    // 逗号主体须像专名：2-12 字且不含动词/虚词尾巴；
                    // 含的/是/数字的是前一子句的事实残段（预算是
                    // 3000元，负责人是…），不是主体——认了会把第二
                    // 对绑到 Franken 主体、时序组对不上永不取代。
                    // 拒绝后走实体兜底就近绑定真主体。
                    (2..=24).contains(&js_len(&subject))
                        && !subject.contains(['的', '是'])
                        && !subject.chars().any(|c| c.is_ascii_digit())
                        && ![
                            "确认", "记录", "决定", "已经", "团队", "大家", "我们", "后续",
                            "然后", "负责人", "主理人", "今天", "明天", "昨天", "本周",
                            "下周", "刚才", "现在", "目前", "刚刚", "周会", "会议上",
                        ]
                        .iter()
                        .any(|v| subject.contains(v))
                };
                if valid && best.as_ref().map_or(true, |(at, _)| from >= *at) {
                    best = Some((from, subject));
                }
            }
        }
    }
    if let Some((_, subject)) = best {
        return subject;
    }
    // 2) 关于X， / 记录：X， / X这边，：取 limit 前最近一处
    let not_delim = |c: char| !is_js_space(c) && !matches!(c, '，' | '。' | '；' | '、');
    let mut best2: Option<(usize, String)> = None;
    let consider = |at: usize, subject: String, best2: &mut Option<(usize, String)>| {
        if js_len(&subject) >= 2 && best2.as_ref().map_or(true, |(b, _)| at >= *b) {
            *best2 = Some((at, subject));
        }
    };
    let mut i = 0;
    while i < limit {
        if starts_with(&chars, i, "关于") {
            let cap_start = i + 2;
            for cap_len in (2..=24usize).rev() {
                let cap_end = cap_start + cap_len;
                if cap_end >= chars.len() || cap_end > limit {
                    continue;
                }
                if chars[cap_start..cap_end].iter().all(|&c| not_delim(c))
                    && matches!(chars[cap_end], '，' | ',')
                {
                    let subject =
                        clean_subject(&chars[cap_start..cap_end].iter().collect::<String>());
                    consider(i, subject, &mut best2);
                    break;
                }
            }
        }
        i += 1;
    }
    if starts_with(&chars, 0, "记录") && chars.get(2).map_or(false, |c| matches!(c, '：' | ':'))
    {
        for cap_len in (2..=24usize).rev() {
            let cap_end = 3 + cap_len;
            if cap_end < chars.len()
                && cap_end <= limit
                && chars[3..cap_end].iter().all(|&c| not_delim(c))
                && matches!(chars[cap_end], '，' | ',')
            {
                let subject = clean_subject(&chars[3..cap_end].iter().collect::<String>());
                consider(0, subject, &mut best2);
                break;
            }
        }
    }
    for cap_len in (2..=24usize).rev() {
        let cap_end = cap_len;
        if cap_end + 2 < chars.len()
            && cap_end + 2 <= limit
            && chars[..cap_end].iter().all(|&c| not_delim(c))
            && starts_with(&chars, cap_end, "这边")
            && matches!(chars[cap_end + 2], '，' | ',')
        {
            let subject = clean_subject(&chars[..cap_end].iter().collect::<String>());
            consider(0, subject, &mut best2);
            break;
        }
    }
    if let Some((_, subject)) = best2 {
        return subject;
    }
    // 槽位句式兜底（青岚计划会议地点定在…/会议不在…在…）：
    // 命中前最近出现的实体专名即主体（就近绑定）
    let before: String = chars[..limit].iter().collect();
    let entities: Vec<String> = crate::extract::entity_keys(&before)
        .into_iter()
        .filter(|e| js_len(e) >= 2)
        .collect();
    // 项目类专名优先于人名：属性主体是项目/组织，人名多是前一
    // 对的值（负责人是李娜。预算是3000元→预算主体不许绑李娜，
    // 否则与青岚计划|预算组对不上、取代失效）。无项目类时
    // 才就近取任意实体。
    let project_like: Vec<&String> = entities
        .iter()
        .filter(|e| {
            ["计划", "项目", "系统", "平台", "工程", "课题", "方案", "行动"]
                .iter()
                .any(|suf| e.ends_with(suf))
        })
        .collect();
    let pool: Vec<&String> = if project_like.is_empty() {
        entities.iter().collect()
    } else {
        project_like
    };
    if let Some(e) = pool
        .into_iter()
        // 同位置优先长实体：青岚计划胜过词干变体青岚
        .max_by_key(|e| (before.rfind(e.as_str()).unwrap_or(0), js_len(e)))
    {
        return e.clone();
    }
    // 主体在值之后（预算改为2000元，青岚计划以此为准）：
    // 全文只有一个项目类专名时才绑定，人名不作主体兜底
    let project_like: Vec<String> = crate::extract::entity_keys(body)
        .into_iter()
        .filter(|e| {
            ["计划", "项目", "系统", "平台", "工程", "课题", "方案"]
                .iter()
                .any(|s| e.ends_with(s))
        })
        .collect();
    if project_like.len() == 1 {
        return project_like.into_iter().next().unwrap();
    }
    String::new()
}

/// 子句级标记判定（审计 0.4.18）：tentative/update/finalized
/// 只认本对所在子句（逗号/句号等分隔），不认整节点其它子句
/// ——负责人改为X 不劫持预算胜负、负责人已经确认 不豁免草案
/// 预算、草案子句不污染同句负责人对。紧邻的纯断言子句
/// （以此为准/已经确认/最新决定…，无属性主体）绑回本对；
/// 前置语境子句（草案里/如果按草案）与后置纯未确认子句
/// （待确认）绑 tentative。返回 (tentative, hard, update, finalized)：
/// hard=问句/假设（定版不豁免），软 tentative 被本对 finalized 豁免。
pub(crate) fn pair_flags_at(body: &str, pos_chars: usize) -> (bool, bool, bool, bool) {
    let chars: Vec<char> = body.chars().collect();
    if chars.is_empty() {
        return (false, false, false, false);
    }
    let pos = pos_chars.min(chars.len() - 1);
    let is_delim = |c: char| {
        matches!(c, '，' | ',' | '。' | '；' | ';' | '、' | '！' | '？' | '!' | '?' | '\n')
    };
    let mut start = pos;
    while start > 0 && !is_delim(chars[start - 1]) {
        start -= 1;
    }
    let mut end = pos;
    while end < chars.len() && !is_delim(chars[end]) {
        end += 1;
    }
    let clause: String = chars[start..end].iter().collect();
    // 紧邻子句（前/后各一段）
    let prev_clause: String = if start >= 2 {
        let mut ps = start - 1;
        while ps > 0 && !is_delim(chars[ps - 1]) {
            ps -= 1;
        }
        chars[ps..start - 1].iter().collect()
    } else {
        String::new()
    };
    let next_clause: String = if end < chars.len() {
        let mut ne = end + 1;
        while ne < chars.len() && !is_delim(chars[ne]) {
            ne += 1;
        }
        chars[end + 1..ne].iter().collect()
    } else {
        String::new()
    };
    const ASSERTION_MARKERS: &[&str] = &[
        "以此为准", "最新决定", "最终决定", "已经确认", "正式确认", "确认通过",
        "已确认", "正式确定", "已经确定", "已定版", "定版", "拍板", "重新定", "改定",
    ];
    // 纯断言子句：去掉断言标记后只剩虚词（负责人已经确认
    // 剩负责人，不是纯断言，不绑回上一对）
    let pure_assertion = |seg: &str| -> bool {
        if seg.is_empty() || js_len(seg) > 14 {
            return false;
        }
        let mut rest = seg.to_string();
        let mut hit = false;
        for m in ASSERTION_MARKERS {
            if rest.contains(m) {
                hit = true;
                rest = rest.replace(m, "");
            }
        }
        hit && rest
            .chars()
            .all(|c| "就这么了的吧啊嗯好行按此执行".contains(c))
            && crate::has_final_assertion(seg)
    };
    let adjacent_assertion = pure_assertion(&prev_clause) || pure_assertion(&next_clause);
    let finalized = crate::has_final_assertion(&clause) || adjacent_assertion;
    let update = crate::has_update_marker(&clause) || adjacent_assertion;
    let question = (end < chars.len() && matches!(chars[end], '？' | '?'))
        || ["吗", "是不是", "是否", "有没有", "能不能", "要不要", "会不会"]
            .iter()
            .any(|w| clause.contains(w));
    const HYPO: &[&str] = &["如果", "假如", "要是", "万一", "假设", "假使", "倘若", "拟如果"];
    const DRAFT: &[&str] = &[
        "草案", "草稿", "备选", "暂定", "拟定", "待确认", "未确认", "还没确认",
        "尚未确认", "初步方案", "意向方案", "待定",
    ];
    let has_assignment = |seg: &str| {
        seg.contains('是')
            || crate::UPDATE_VERBS.iter().any(|v| seg.contains(v))
            || seg.contains("定为")
            || seg.contains("定在")
    };
    // 前置语境子句：草案里/如果按草案（无赋值）绑本对
    let prev_context = js_len(&prev_clause) <= 12
        && !has_assignment(&prev_clause)
        && (HYPO.iter().any(|w| prev_clause.contains(w))
            || DRAFT.iter().any(|w| prev_clause.contains(w)));
    let hypothetical = HYPO.iter().any(|w| clause.contains(w))
        || (prev_context && HYPO.iter().any(|w| prev_clause.contains(w)));
    if question || hypothetical {
        return (true, true, update, finalized);
    }
    // 后置纯未确认子句：待确认/尚未确认（去标记只剩虚词）
    let next_tentative = {
        let mut rest = next_clause.clone();
        let mut hit = false;
        for m in DRAFT {
            if rest.contains(m) {
                hit = true;
                rest = rest.replace(m, "");
            }
        }
        hit && js_len(&next_clause) <= 10
            && rest.chars().all(|c| "了的吧啊嗯".contains(c))
    };
    let draft = DRAFT.iter().any(|w| clause.contains(w)) || prev_context || next_tentative;
    (draft && !finalized, false, update, finalized)
}


/// 中文数字串转数值（一千/三千五百/一万五/二点五/十五）。
fn parse_zh_number(s: &str) -> Option<f64> {
    let digit = |c: char| -> Option<f64> {
        Some(match c {
            '零' => 0.0, '一' => 1.0, '二' | '两' => 2.0, '三' => 3.0,
            '四' => 4.0, '五' => 5.0, '六' => 6.0, '七' => 7.0,
            '八' => 8.0, '九' => 9.0,
            _ => return None,
        })
    };
    let small_unit = |c: char| -> Option<f64> {
        Some(match c { '十' => 10.0, '百' => 100.0, '千' => 1000.0, _ => return None })
    };
    let chars: Vec<char> = s.chars().collect();
    if chars.is_empty() {
        return None;
    }
    // 小数部分：点后逐位
    let (int_part, frac_part) = match chars.iter().position(|&c| c == '点') {
        Some(at) => (&chars[..at], Some(&chars[at + 1..])),
        None => (&chars[..], None),
    };
    let mut total = 0.0f64; // 万/亿以上累计
    let mut section = 0.0f64; // 当前万以下段
    let mut pending: Option<f64> = None; // 待配单位的数字
    let mut last_unit = 0.0f64;
    let mut seen = false;
    for &c in int_part {
        if let Some(d) = digit(c) {
            if pending.is_some() && pending != Some(0.0) {
                return None; // 三五 这种并列数字不是数值
            }
            pending = Some(d);
            seen = true;
        } else if let Some(u) = small_unit(c) {
            let d = pending.take().unwrap_or(1.0); // 十五的十
            section += d * u;
            last_unit = u;
            seen = true;
        } else if c == '万' || c == '亿' {
            let big = if c == '万' { 1e4 } else { 1e8 };
            let base = section + pending.take().unwrap_or(0.0);
            total += if base == 0.0 { big } else { base * big };
            section = 0.0;
            last_unit = big;
            seen = true;
        } else {
            return None;
        }
    }
    if let Some(d) = pending {
        // 末尾裸数字：三千五=3500、一万五=15000（省下一级单位），
        // 无前置单位时就是个位
        section += if last_unit >= 100.0 { d * (last_unit / 10.0) } else { d };
    }
    let mut value = total + section;
    if let Some(frac) = frac_part {
        if frac.is_empty() {
            return None;
        }
        // 二点五万/一点二亿：小数后带大单位，整体乘
        let (frac_digits, big_mult) = match frac.last() {
            Some('万') => (&frac[..frac.len() - 1], 1e4),
            Some('亿') => (&frac[..frac.len() - 1], 1e8),
            Some('千') => (&frac[..frac.len() - 1], 1e3),
            _ => (frac, 1.0),
        };
        if frac_digits.is_empty() {
            return None;
        }
        let mut place = 0.1;
        for &c in frac_digits {
            value += digit(c)? * place;
            place /= 10.0;
        }
        value *= big_mult;
    }
    if seen { Some(value) } else { None }
}

/// 属性值规范化（同值判定用，不改正文）：「1000元用于采购」
/// 与「1000元」、「一千元」与「1000元」、「1千元」「1000块」
/// 是同一值，不许时序取代/互判冲突。只剥用途尾巴与数值
/// 写法差异，实体/地点等非数值值原样（仅剥尾随虚词）。
pub(crate) fn canon_value(raw: &str) -> String {
    let mut v = raw.trim().to_string();
    // 全角数字/逗号归一
    v = v.chars().map(|c| match c {
        '０'..='９' => char::from_u32(c as u32 - '０' as u32 + '0' as u32).unwrap(),
        '，' => ',',
        _ => c,
    }).collect();
    let mut currency_prefix = false;
    for pre in ["人民币", "￥", "¥"] {
        if let Some(rest) = v.strip_prefix(pre) {
            v = rest.to_string();
            currency_prefix = true;
        }
    }
    // 用途/说明尾巴不是值本身
    for marker in ["用于", "用来", "作为", "专门用", "主要用", "供"] {
        if let Some(at) = v.find(marker) {
            if at > 0 {
                v.truncate(at);
            }
        }
    }
    if let Some(at) = v.find(['（', '(']) {
        if at > 0 {
            v.truncate(at);
        }
    }
    let v = v.trim_end_matches(['的', '了', '整', '。', '，', ',']).trim();
    // 数值前缀复合段 + 单位余部：2万5千/2万5/1.2万/二点五万
    // 与 25000 同值；￥3500 无单位补元与 3500元 同值。
    let chars: Vec<char> = v.chars().collect();
    let mag = |c: char| -> Option<f64> {
        match c {
            '十' => Some(10.0), '百' => Some(100.0), '千' => Some(1000.0),
            '万' => Some(1e4), '亿' => Some(1e8),
            _ => None,
        }
    };
    let mut num: Option<f64> = None;
    let mut num_end = 0usize;
    {
        let mut i = 0usize;
        let mut total = 0.0f64;
        let mut segments = 0usize;
        let mut last_mag = 0.0f64;
        loop {
            // 一段数值：阿拉伯（含千分位/小数）或中文数字串
            let seg_start = i;
            let seg_val: Option<f64> = if chars.get(i).map_or(false, |c| c.is_ascii_digit()) {
                let mut j = i;
                while j < chars.len()
                    && (chars[j].is_ascii_digit() || chars[j] == ',' || chars[j] == '.')
                {
                    j += 1;
                }
                // 尾随小数点不是数值的一部分（3.号楼）
                while j > i && chars[j - 1] == '.' {
                    j -= 1;
                }
                let text: String = chars[i..j].iter().collect::<String>().replace(',', "");
                match text.parse::<f64>() {
                    Ok(n) => {
                        i = j;
                        Some(n)
                    }
                    Err(_) => None,
                }
            } else {
                const ZH: &str = "零一二三四五六七八九十百千万亿两点";
                let mut j = i;
                while j < chars.len() && ZH.contains(chars[j]) {
                    j += 1;
                }
                if j > i {
                    // 中文串自带量级（三千五百/二点五万）整段解析；
                    // 后跟阿拉伯段时（2万5千的5千走阿拉伯段）
                    match parse_zh_number(&chars[i..j].iter().collect::<String>()) {
                        Some(n) => {
                            i = j;
                            Some(n)
                        }
                        None => None,
                    }
                } else {
                    None
                }
            };
            let Some(seg) = seg_val else { break };
            // 阿拉伯段后带量级字（2万/5千）；中文段量级已在串内
            let seg_is_arabic = chars[seg_start].is_ascii_digit();
            let mut seg_total = seg;
            let mut seg_mag = 0.0f64;
            if seg_is_arabic {
                if let Some(m) = chars.get(i).and_then(|&c| mag(c)) {
                    seg_total = seg * m;
                    seg_mag = m;
                    i += 1;
                }
            }
            if segments > 0 && seg_mag == 0.0 && last_mag >= 100.0 && seg < 10.0 {
                // 2万5：末尾裸数字省下一级单位（=5千）
                seg_total = seg * (last_mag / 10.0);
            }
            total += seg_total;
            segments += 1;
            if seg_mag > 0.0 {
                last_mag = seg_mag;
            }
            num_end = i;
            // 下一段必须紧跟数值且带量级（2万5千）或裸尾数（2万5），
            // 否则停（2026年12月不吞、3500元停）
            let next_is_num = chars.get(i).map_or(false, |c| c.is_ascii_digit());
            if !next_is_num {
                break;
            }
            // 预看下一段后是否带量级/是末尾裸数
            let mut j = i;
            while j < chars.len() && (chars[j].is_ascii_digit() || chars[j] == '.') {
                j += 1;
            }
            let next_has_mag = chars.get(j).map_or(false, |&c| mag(c).is_some());
            let next_bare_tail = last_mag >= 100.0
                && chars[j..].iter().all(|&c| !"零一二三四五六七八九".contains(c)
                    && !c.is_ascii_digit());
            if !next_has_mag && !next_bare_tail {
                break;
            }
        }
        if segments > 0 {
            num = Some(total);
        }
    }
    match num {
        Some(n) => {
            let mut unit: String = chars[num_end..].iter().collect();
            unit = unit.trim_end_matches(['的', '了', '整']).to_string();
            // 同属性内计量单位异写/省略同值：￥3500/3500元/2万5
            // （省略元）/80人/80 都是同一值，单位不参与同值判定
            if ["块", "块钱", "元钱", "元", "人", "个"].contains(&unit.as_str())
                || (unit.is_empty() && currency_prefix)
            {
                unit = String::new();
            }
            let num_text = if n == n.trunc() && n.abs() < 1e15 {
                format!("{}", n as i64)
            } else {
                format!("{n}")
            };
            format!("{num_text}{unit}")
        }
        None => v.to_string(),
    }
}

/// 属性名粘连的未确认词（预算暂定为→预算暂、预算草案定为
/// →预算草案、暂定预算）：剥离后才进同一冲突组，未确认
/// 语义由 tentative 标记承载（审计 0.4.18）。
const ATTR_TENTATIVE_WORDS: &[&str] = &["暂定", "草案", "草稿", "拟定", "待定", "暂"];

fn attr_has_tentative_word(raw: &str) -> bool {
    let last = raw.split('的').last().unwrap_or(raw);
    ATTR_TENTATIVE_WORDS
        .iter()
        .any(|w| last.ends_with(w) || last.starts_with(w))
        && js_len(last) > 2
}

fn clean_attr(a: &str) -> String {
    let mut last = a.split('的').last().unwrap_or(a).to_string();
    loop {
        let mut stripped = false;
        for suf in ["方面", "最终", "明确", "定"]
            .iter()
            .chain(ATTR_TENTATIVE_WORDS.iter())
        {
            if let Some(rest) = last.strip_suffix(suf) {
                if js_len(rest) >= 2 {
                    last = rest.to_string();
                    stripped = true;
                    break;
                }
            }
        }
        if !stripped {
            for pre in ATTR_TENTATIVE_WORDS {
                if let Some(rest) = last.strip_prefix(pre) {
                    if js_len(rest) >= 2 {
                        last = rest.to_string();
                        stripped = true;
                        break;
                    }
                }
            }
        }
        if !stripped {
            return last;
        }
    }
}

/// 「不是X，是Y / 不是X而是Y」折叠为「是Y」（X 限同句短段）。
/// 无后半现值的纯否定（负责人不是陈晓峰。）原样保留，
/// 由 extract_pairs 的否定守卫跳过，不建现值对。
fn collapse_negated_assign(body: &str) -> String {
    let chars: Vec<char> = body.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        if starts_with(&chars, i, "不是") && !(i > 0 && chars[i - 1] == '是') {
            // 在同句 24 字内找「，是 / ,是 / 而是」
            let mut jump = None;
            let limit = (i + 26).min(chars.len());
            let mut j = i + 2;
            while j < limit {
                if matches!(chars[j], '。' | '；' | '？' | '！' | ';' | '?' | '!') {
                    break;
                }
                if (chars[j] == '，' || chars[j] == ',')
                    && chars.get(j + 1) == Some(&'是')
                    && j > i + 2
                {
                    jump = Some(j + 2);
                    break;
                }
                if starts_with(&chars, j, "而是") && j > i + 2 {
                    jump = Some(j + 2);
                    break;
                }
                j += 1;
            }
            if let Some(to) = jump {
                out.push('是');
                i = to;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// 赋值表述归一（只用于结构抽取，不改正文）：核定为/敲定/定的是/明确
/// 下来就是…与「是」等价，否则这类句式没有属性-值对。
fn normalize_assign(body: &str) -> String {
    // 更正句式「预算不是3000元，是5000元」「负责人不是陈晓峰而是
    // 李娜」：旧值是否定提及、现值在后半。只抽前半会把旧值当
    // 现值对（attr 还被「不」污染成「负责人不」），现值无对、
    // 时序取代永不触发。归一为「预算是5000元」再抽对（正文不动）。
    let body = collapse_negated_assign(body);
    let body = body.as_str();
    const ALTS: &[&str] = &[
        "明确下来，就是",
        "明确下来就是",
        "核定为",
        "敲定为",
        "确定为",
        "明确为",
        "重新定为",
        "再次定为",
        "定版为",
        "定版成",
        "正式定为",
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
        // 无「的」句式且主体已就近绑定（青岚计划会议时间改到…）：
        // attr 带主体前缀时剥掉，剩下的才是属性（会议时间），
        // 否则 cohort 属性键与「青岚计划的会议时间是…」对不上
        if let Some(rest) = attr.strip_prefix(&subject) {
            if js_len(rest) >= 2 {
                return (rest.to_string(), subject);
            }
        }
        return (attr, subject);
    }
    // 复合属性优先于同义词成员：青岚计划会议时间拆成
    // 青岚计划+会议时间，不许拆成 青岚计划会议+时间 拆组
    const COMPOUND_ATTRS: &[&str] = &[
        "会议时间", "开会时间", "截止日期", "截止时间", "会议地点", "开会地点",
        "目标人数", "招募规模", "核心技术", "风险等级", "验收标准", "合作单位",
        "开始时间", "结束时间", "出发时间", "到达时间", "报名时间", "考试时间",
        "活动时间", "集合时间", "完成期限", "经费额度",
    ];
    let mut best: Option<&str> = None;
    for member in COMPOUND_ATTRS.iter().copied()
        .chain(SYN_GROUPS.iter().flat_map(|g| g.iter()).copied())
    {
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
    // attr 本身是已知复合属性（截止日期/会议时间）不拆：
    // 拆出「日期+截止」「时间+会议」会让 cohort 属性键对不上
    if crate::query::in_syn_table(&attr) {
        return (attr, subject);
    }
    if let Some(member) = best {
        let prefix = &attr[..attr.len() - member.len()];
        let subject = clean_subject(prefix);
        if js_len(&subject) >= 2
            && ![
                "项目", "计划", "方案", "工程", "课题", "行动", "系统", "平台",
                "会议", "截止", "集合", "活动", "考试", "课程", "报名", "出发",
                "到达", "开始", "结束", "验收", "联调", "交付", "上线", "开会",
            ]
            .contains(&subject.as_str())
        {
            return (member.to_string(), subject);
        }
    }
    (attr, subject)
}


/// 已知属性词（值边界判定）：无标点多事实「负责人是李娜预算是
/// 3000元」值吞后事实，遇已知属性+系词边界截断并续抽。
const KNOWN_ATTRS: &[&str] = &[
    "截止日期", "截止时间", "会议地点", "会议时间", "开会地点", "开会时间",
    "目标人数", "招募规模", "核心技术", "风险等级", "验收标准", "合作单位",
    "负责人", "主理人", "牵头人", "预算", "经费", "费用", "价格", "地点",
    "地址", "位置", "时间", "日期", "人数", "规模", "名额", "电话", "邮箱",
    "账号", "名称", "名字", "版本", "目标", "里程碑", "过敏原", "血型",
    "生日", "期限", "额度",
];

/// 值扫描终点：标点/上限之外，遇「已知属性+系词/冒号」边界
/// 截断（值至少保留 1 字），后续扫描从边界续抽下一事实。
fn value_end_at(chars: &[char], val_start: usize) -> usize {
    let mut end = val_start;
    while end < chars.len() && end - val_start < 24 && is_value_char(chars[end]) {
        if end > val_start {
            let boundary = KNOWN_ATTRS.iter().any(|attr| {
                starts_with(chars, end, attr) && {
                    let after = end + attr.chars().count();
                    starts_with(chars, after, "是")
                        || starts_with(chars, after, "为")
                        || starts_with(chars, after, "：")
                        || starts_with(chars, after, ":")
                        || crate::UPDATE_VERBS.iter().any(|v| starts_with(chars, after, v))
                }
            });
            if boundary {
                break;
            }
        }
        end += 1;
    }
    end
}

/// 共同负责人多值拆分：负责人是李娜和王强 -> 两对；
/// 拆不出两个真名时返回 None 按单值处理。
fn split_co_leads(value: &str) -> Option<Vec<String>> {
    if !value.contains(['和', '与', '、', '及']) {
        return None;
    }
    let mut names = Vec::new();
    for part in value.split(['和', '与', '、', '及']) {
        let part = part
            .trim_end_matches("共同负责")
            .trim_end_matches("共同担任")
            .trim_end_matches("共同牵头")
            .trim_end_matches("共同主持")
            .trim_end_matches("负责")
            .trim_end_matches("担任");
        match crate::text::clean_person_name(part) {
            Some(name) if part == name => names.push(name),
            _ => return None,
        }
    }
    if names.len() >= 2 { Some(names) } else { None }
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
        for attr_len in 2..=20usize.min(run) {
            let verb_at = i + attr_len;
            let verb_len = crate::UPDATE_VERBS
                .iter()
                .copied()
                .chain(["是"])
                .find(|v| starts_with(&chars, verb_at, v))
                .map(|v| v.chars().count());
            if let Some(vl) = verb_len {
                let val_start = verb_at + vl;
                let val_end = value_end_at(&chars, val_start);
                if val_end > val_start {
                    let raw_attr: String = chars[i..verb_at].iter().collect();
                    if raw_attr.ends_with('不') {
                        // 纯否定提及（负责人不是陈晓峰）：旧值不建
                        // 现值对，否则 attr 被污染且旧值冒充现值入组
                        matched_end = Some(val_end);
                        break;
                    }
                    let attr = clean_attr(&raw_attr);
                    let subject = {
                        let s = subject_from_attr_raw(&raw_attr);
                        if s.is_empty() { subject_of_at(&norm, &attr, verb_at) } else { s }
                    };
                    let (attr, subject) = split_subject_attr(attr, subject);
                    let value: String = chars[val_start..val_end].iter().collect();
                    let (tentative, hard_tentative, update_marker, finalized) = pair_flags_at(&norm, i);
                    let tentative = tentative
                        || (attr_has_tentative_word(&raw_attr) && !finalized);
                    let values = if ["负责人", "主理人", "牵头人"].contains(&attr.as_str()) {
                        split_co_leads(&value).unwrap_or_else(|| vec![value])
                    } else {
                        vec![value]
                    };
                    for value in values {
                        pairs.push(AttrValue {
                            subject: subject.clone(),
                            attr: attr.clone(),
                            value,
                            tentative,
                            hard_tentative,
                            update_marker,
                            finalized,
                        });
                    }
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
                let val_end = value_end_at(&chars, val_start);
                if val_end > val_start {
                    let raw_attr: String = chars[i..colon_at].iter().collect();
                    let attr = clean_attr(&raw_attr);
                    let subject = {
                        let s = subject_from_attr_raw(&raw_attr);
                        if s.is_empty() { subject_of_at(body, &attr, colon_at) } else { s }
                    };
                    let (attr, subject) = split_subject_attr(attr, subject);
                    let value: String = chars[val_start..val_end].iter().collect();
                    let (tentative, hard_tentative, update_marker, finalized) = pair_flags_at(body, i);
                    let tentative = tentative
                        || (attr_has_tentative_word(&raw_attr) && !finalized);
                    let values = if ["负责人", "主理人", "牵头人"].contains(&attr.as_str()) {
                        split_co_leads(&value).unwrap_or_else(|| vec![value])
                    } else {
                        vec![value]
                    };
                    for value in values {
                        pairs.push(AttrValue {
                            subject: subject.clone(),
                            attr: attr.clone(),
                            value,
                            tentative,
                            hard_tentative,
                            update_marker,
                            finalized,
                        });
                    }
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
    // 人名清洗与 extract 实体键共用 text::clean_person_name
    // （老师尾巴/4 字名/动词尾巴同一口径）
    let clean_person = crate::text::clean_person_name;
    let push_pair = |pairs: &mut Vec<AttrValue>, attr: &str, value: String, byte_at: usize| {
        if value.is_empty() {
            return;
        }
        let pos = body[..byte_at.min(body.len())].chars().count();
        let subject = subject_of_at(body, attr, pos + attr.chars().count());
        let (tentative, hard_tentative, update_marker, finalized) = pair_flags_at(body, pos);
        if !pairs.iter().any(|p| {
            p.attr == attr && p.value == value && p.subject == subject
                && p.tentative == tentative
        }) {
            pairs.push(AttrValue {
                subject,
                attr: attr.to_string(),
                value,
                tentative,
                hard_tentative,
                update_marker,
                finalized,
            });
        }
    };
    for attr in ["负责人", "主理人", "牵头人"] {
        for (at, _) in body.match_indices(attr) {
            let after = &body[at + attr.len()..];
            let after = [
                "改由", "改为", "改成", "换成", "更新为", "改回", "换回", "调回", "恢复为", "由",
                "是", "为", "：", ":",
            ]
                .iter()
                .find_map(|p| after.strip_prefix(p))
                .unwrap_or(after);
            if let Some(name) = clean_person(after) {
                push_pair(&mut pairs, attr, name, at);
            }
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
            if before.contains('由') {
                if let Some(name) = crate::text::person_from_before(&before) {
                    push_pair(&mut pairs, "负责人", name, at);
                }
            }
        }
    }
    for (at, _) in body.match_indices("担任负责人") {
        let before: String = body[..at]
            .chars()
            .rev()
            .take_while(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
            .take(8)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        if let Some(name) = crate::text::person_from_before(&before) {
            push_pair(&mut pairs, "负责人", name, at);
        }
    }
    // 共同负责多值：由李娜和王强共同负责 / 李娜与王强共同担任
    for verb in ["共同负责", "共同担任", "共同牵头", "共同主持"] {
        for (at, _) in body.match_indices(verb) {
            let before = &body[..at];
            let seg_start = before
                .rfind(['。', '；', '，', ',', '、', '：', ':'])
                .map(|p| p + before[p..].chars().next().unwrap().len_utf8())
                .unwrap_or(0);
            let seg = &before[seg_start..];
            let seg = seg.rsplit('由').next().unwrap_or(seg);
            if let Some(names) = split_co_leads(seg.trim()) {
                for name in names {
                    push_pair(&mut pairs, "负责人", name, at);
                }
            }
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
        for (at, _) in body.match_indices(marker) {
            let after = &body[at + marker.len()..];
            // 会议/活动/考试只认「定在」类（会议是周五不是地点）
            let prefixes: &[&str] = if ["会议", "活动", "考试"].contains(&marker) {
                &["暂定在", "拟定在", "定在", "设在", "安排在", "位于", "改在", "改到", "换成", "改回", "换回", "调回", "恢复到"]
            } else {
                &["暂定在", "拟定在", "定在", "设在", "安排在", "位于", "改在", "改到", "换成", "改为", "定为", "改回", "换回", "调回", "恢复到", "恢复为", "是", "为", "：", ":"]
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
                    push_pair(&mut pairs, attr, value, at);
                }
            }
        }
    }
    // 不在X在Y / 不在X而在Y / 改在Y：地点更正的现值槽位，
    // 否则更正节点没有地点对，旧地点永不被时序取代
    for (at, _) in body.match_indices("不在") {
        let after = &body[at + "不在".len()..];
        for sep in ["而在", "，在", ",在"] {
            if let Some(sat) = after.find(sep) {
                if sat > 0 && sat <= 24 {
                    let val: String = after[sat + sep.len()..]
                        .chars()
                        .take_while(|c| is_value_char(*c))
                        .take(16)
                        .collect();
                    if js_len(&val) >= 2 {
                        push_pair(&mut pairs, "地点", val, at);
                    }
                }
                break;
            }
        }
    }
    for (at, _) in body.match_indices("改在") {
        let val: String = body[at + "改在".len()..]
            .chars()
            .take_while(|c| is_value_char(*c))
            .take(16)
            .collect();
        if js_len(&val) >= 2 {
            push_pair(&mut pairs, "地点", val, at);
        }
    }
    pairs
}

/// 属性-值对内容缓存：SLC/intent 全库失效判定逐节点抽对，
/// 正文不变不重抽（与 doc_entry_cached 同口径，上限整清）。
pub(crate) fn extract_pairs_cached(body: &str) -> Vec<AttrValue> {
    use std::sync::{Mutex, OnceLock};
    static CACHE: OnceLock<Mutex<HashMap<String, Vec<AttrValue>>>> = OnceLock::new();
    const CAP: usize = 8192;
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(map) = cache.lock() {
        if let Some(hit) = map.get(body) {
            return hit.clone();
        }
    }
    let pairs = extract_pairs(body);
    if let Ok(mut map) = cache.lock() {
        if map.len() >= CAP {
            map.clear();
        }
        map.insert(body.to_string(), pairs.clone());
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
