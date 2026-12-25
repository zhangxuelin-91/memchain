//! 查询理解：对应 sidecar 的 SYN_GROUPS / parseQuery。
//! 同义词扩展 + 问句套话剥离 + 值约束抽取，正则以等价手写扫描实现
//! （含 JS 正则的左most/惰性/回溯顺序）。

use std::collections::{HashMap, HashSet};

use crate::text::tokenize;
use crate::{contains_any, is_js_space, js_len};

/// 通用同义说法词表：查询出现任一成员时扩展同组其余成员（权重低于原词），
/// 让「经费额度」能命中写「预算」的记忆、「主理人」能命中「负责人」。
pub const SYN_GROUPS: &[&[&str]] = &[
    &[
        "预算",
        "经费",
        "经费额度",
        "费用",
        "额度",
        "开销",
        "要花多少钱",
        "花多少钱",
        "多少钱",
        "要花多少",
    ],
    &[
        "截止日期",
        "完成期限",
        "期限",
        "截止时间",
        "到期日",
        "截止",
        "最晚什么时候交",
        "最晚",
        "交期",
        "什么时候交",
    ],
    &[
        "负责人",
        "主理人",
        "牵头人",
        "负责",
        "谁牵头",
        "牵头",
        "谁负责",
    ],
    &[
        "地点",
        "会议地点",
        "开会场所",
        "会议场所",
        "开会地点",
        "地址",
        "位置",
        "场所",
        "在哪儿办",
        "在哪儿",
        "在哪",
        "哪里办",
    ],
    &[
        "目标人数",
        "招募规模",
        "人数",
        "规模",
        "名额",
        "招多少人",
        "多少人",
        "招人",
    ],
    &[
        "核心技术",
        "关键技术",
        "技术路线",
        "关键技术路线",
        "核心方案",
        "靠什么技术",
        "什么技术",
    ],
    &["风险等级", "风险评级", "风险级别"],
    &["验收标准", "交付门槛", "验收门槛", "交付标准", "验收"],
    &[
        "合作单位",
        "协作机构",
        "合作机构",
        "协作单位",
        "合作方",
        "跟谁一起做",
        "一起做",
        "跟谁合作",
    ],
    &["里程碑", "阶段节点", "关键节点", "时间节点", "阶段目标"],
    &["价格", "价钱", "售价", "多少钱"],
    &["时间", "日期", "时候"],
    &["名字", "名称", "叫法"],
    &["电话", "手机号", "联系方式", "号码"],
    &["邮箱", "邮件地址", "电子邮箱"],
    &["密码", "口令"],
    &["账号", "账户"],
    &["文件", "文档"],
    &["图片", "照片"],
    &["视频", "录像"],
    &["歌曲", "音乐"],
    &["课程", "科目"],
    &["考试", "测验"],
    &["目标", "目的"],
    &["原因", "理由"],
    &["方法", "办法", "方式"],
    &["结果", "成果", "成效"],
    &["优点", "优势"],
    &["缺点", "劣势"],
    &["开始", "启动"],
    &["结束", "完成"],
    &["重要", "关键", "核心"],
    &["喜欢", "偏好", "爱好"],
    &["生日", "出生日期"],
    &["决定", "定下来", "确定"],
];

/// 属性归一：同义组首成员为 canonical（JS `SYN_CANON`，先到先得）。
pub fn canon_attr(a: &str) -> &str {
    for g in SYN_GROUPS {
        if g.contains(&a) {
            return g[0];
        }
    }
    a
}

/// 分组窄归一（时序冲突组/记错槽位用）：只合并真同义属性。
/// 查询扩展仍走 SYN_GROUPS 宽表召回，但分组用宽表会把
/// 人数/规模、时间/日期、预算/费用等异属性并成一组互相
/// 取代（审计 0.4.17）；会议时间/开会时间同组不拆。
pub(crate) fn canon_attr_group(a: &str) -> &str {
    // 属性名粘连未确认词的防线（预算暂/预算草案/暂定预算）：
    // doc 层已剥离，这里再剥一层保证冲突组不拆（审计 0.4.18）
    let mut a = a;
    loop {
        let mut stripped = false;
        for w in ["暂定", "草案", "草稿", "拟定", "待定", "暂"] {
            if let Some(rest) = a.strip_suffix(w).or_else(|| a.strip_prefix(w)) {
                if js_len(rest) >= 2 {
                    a = rest;
                    stripped = true;
                    break;
                }
            }
        }
        if !stripped {
            break;
        }
    }
    match a {
        "经费" | "经费额度" => "预算",
        "主理人" | "牵头人" => "负责人",
        "截止时间" | "完成期限" | "期限" | "到期日" | "交期" | "截止" => "截止日期",
        "会议地点" | "开会地点" | "会议场所" | "开会场所" | "场所" => "地点",
        "会议时间" | "开会时间" => "会议时间",
        "招募规模" => "目标人数",
        "关键技术" | "技术路线" | "关键技术路线" => "核心技术",
        "风险评级" | "风险级别" => "风险等级",
        "交付门槛" | "验收门槛" | "交付标准" => "验收标准",
        "协作机构" | "合作机构" | "协作单位" | "合作方" => "合作单位",
        "价钱" | "售价" => "价格",
        "手机号" => "电话",
        "邮件地址" | "电子邮箱" => "邮箱",
        "出生日期" => "生日",
        _ => a,
    }
}

/// a 是否在同义词表中（JS `SYN_CANON.has(a)`）。
pub(crate) fn in_syn_table(a: &str) -> bool {
    SYN_GROUPS.iter().any(|g| g.contains(&a))
}

/// 非正式记录标记：主体带备选/草案/副本/临时/旧版等标记的是备选或草稿
/// 记录，查询未明说时不应压过正式主体的同属性同值记录。
pub(crate) const DRAFT_MARKERS: &[&str] = &[
    "备选", "草案", "草稿", "副本", "临时", "旧版", "废弃", "作废", "示例", "样例",
];

/// 子主体后缀（下级单位，查询未明说时明显让位于主体本身）。
pub(crate) const SUBUNIT_SUFFIXES: &[&str] = &["分部", "分会", "支部", "二组", "三组"];
/// 期次后缀（正式后续期次，只轻微让位）。
pub(crate) const PHASE_SUFFIXES: &[&str] = &["二期", "三期", "四期"];

pub(crate) fn has_draft_marker(s: &str) -> bool {
    contains_any(s, DRAFT_MARKERS)
}
pub(crate) fn has_subunit_suffix(s: &str) -> bool {
    SUBUNIT_SUFFIXES.iter().any(|x| s.ends_with(x))
}
pub(crate) fn has_phase_suffix(s: &str) -> bool {
    PHASE_SUFFIXES.iter().any(|x| s.ends_with(x))
}

/// 问句套话：不携带检索内容，剥离后避免「之前/那个/叫什么」等词给
/// 无关节点加分（长词优先，顺序与 JS 一致）。
const QUERY_BOILERPLATE: &[&str] = &[
    "之前定的",
    "定下来了吗",
    "定下来",
    "定的是",
    "还记得",
    "记得吗",
    "叫什么",
    "是什么",
    "有哪些",
    "请问",
    "帮我查一下",
    "帮我查",
    "查一下",
    "找一下",
    "搜一下",
    "之前",
    "那个",
    "这个",
    "定的",
    "开头",
    "打头",
    "结尾",
    "什么时候",
    "为什么",
    "怎么",
    "哪里",
    "多少",
    "谁",
    "吗",
    "呢",
];

/// 值约束：「是X开头/以X开头」「是X结尾」「包含X」——用户明说的约束。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Constraints {
    pub prefix: Option<String>,
    pub suffix: Option<String>,
    pub contains: Option<String>,
}

/// 查询理解结果（JS `parseQuery` 返回值；weighted/phrases 保序）。
#[derive(Debug, Clone, PartialEq)]
pub struct ParsedQuery {
    pub raw: String,
    pub clean: String,
    /// 加权词项：原词 1.0，同义词扩展 0.55（插入序与 JS Map 一致）。
    pub weighted: Vec<(String, f64)>,
    /// 查询涉及的属性/概念说法（含同义成员），供结构加权。
    pub phrases: Vec<String>,
    /// 内容块：按虚词/标点切分，供精确子串加权。
    pub chunks: Vec<String>,
    pub cons: Constraints,
}

/// 约束捕获的分隔符类 `[^\s，。；、！？?]` 的反面。
fn is_cons_delim(c: char) -> bool {
    is_js_space(c) || matches!(c, '，' | '。' | '；' | '、' | '！' | '？' | '?')
}

/// `chars[pos..]` 是否以 `word` 开头。
fn starts_with_at(chars: &[char], pos: usize, word: &str) -> bool {
    // 逐字比对不分配（同 doc::starts_with，热路径禁 collect）
    let mut i = pos;
    for wc in word.chars() {
        if chars.get(i) != Some(&wc) {
            return false;
        }
        i += 1;
    }
    true
}

/// JS 正则 `(?:以|是|为|叫|名为|叫做|：|:|「|“)([^\s，。；、！？?]{1,16}?)<tail>`
/// 的等价扫描：左most 起点、分支序、惰性捕获长 1..=16。
fn match_value_constraint(raw: &str, tail: &str) -> Option<String> {
    const ALTS: &[&str] = &["以", "是", "为", "叫", "名为", "叫做", "：", ":", "「", "“"];
    let chars: Vec<char> = raw.chars().collect();
    for start in 0..chars.len() {
        for alt in ALTS {
            if !starts_with_at(&chars, start, alt) {
                continue;
            }
            let cap_start = start + alt.chars().count();
            for cap_len in 1..=16usize {
                let cap_end = cap_start + cap_len;
                if cap_end > chars.len() {
                    break;
                }
                if is_cons_delim(chars[cap_end - 1]) {
                    break; // 更长捕获必含分隔符
                }
                if starts_with_at(&chars, cap_end, tail) {
                    return Some(chars[cap_start..cap_end].iter().collect());
                }
            }
        }
    }
    None
}

/// JS 正则 `([^\s，。；、！？?]{2,16}?)打头` 的等价扫描。
fn match_datou(raw: &str) -> Option<String> {
    let chars: Vec<char> = raw.chars().collect();
    for start in 0..chars.len() {
        for cap_len in 2..=16usize {
            let cap_end = start + cap_len;
            if cap_end > chars.len() {
                break;
            }
            if is_cons_delim(chars[cap_end - 1]) {
                break;
            }
            if starts_with_at(&chars, cap_end, "打头") {
                return Some(chars[start..cap_end].iter().collect());
            }
        }
    }
    None
}

/// JS 正则 `包含「?([^，。；、！？?」]{1,12})」?` 的等价扫描（捕获贪婪）。
fn match_contains(raw: &str) -> Option<String> {
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if starts_with_at(&chars, i, "包含") {
            let mut cap_start = i + 2;
            if cap_start < chars.len() && chars[cap_start] == '「' {
                cap_start += 1;
            }
            let mut cap_end = cap_start;
            while cap_end < chars.len()
                && cap_end - cap_start < 12
                && !matches!(
                    chars[cap_end],
                    '，' | '。' | '；' | '、' | '！' | '？' | '?' | '」'
                )
            {
                cap_end += 1;
            }
            if cap_end > cap_start {
                return Some(chars[cap_start..cap_end].iter().collect());
            }
        }
        i += 1;
    }
    None
}

/// 指示词+泛称名词（那个项目/这个东西）是回指不是内容，整体剥离为单个空格。
fn strip_demonstrative_generic(s: &str) -> String {
    const HEADS: &[&str] = &["那个", "这个", "哪一个", "哪种"];
    const TAILS: &[&str] = &[
        "项目", "东西", "事情", "事", "人", "地方", "文件", "方案", "计划", "活动", "课程", "会议",
    ];
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let mut matched = 0usize;
        'outer: for h in HEADS {
            if starts_with_at(&chars, i, h) {
                for t in TAILS {
                    if starts_with_at(&chars, i + h.chars().count(), t) {
                        matched = h.chars().count() + t.chars().count();
                        break 'outer;
                    }
                }
            }
        }
        if matched > 0 {
            out.push(' ');
            i += matched;
        } else {
            out.push(chars[i]);
            i += 1;
        }
    }
    out
}

/// 因果意图词（JS parseQuery 内的 causalIntent 判定）。
const CAUSAL_INTENT_WORDS: &[&str] = &[
    "根本原因",
    "源头",
    "起因",
    "上游",
    "下游",
    "后果",
    "链条",
    "全链",
    "链路",
    "因果链",
    "最终导致",
    "导致了什么",
];

/// 查询理解：值约束抽取 + 套话剥离 + 同义词扩展 + 内容块切分。
pub fn parse_query(q: &str) -> ParsedQuery {
    let raw = q.to_string();
    let mut cons = Constraints::default();
    if let Some(pre) = match_value_constraint(&raw, "开头").or_else(|| match_datou(&raw)) {
        let stripped = ["之前定的", "定的", "那个", "这个"]
            .iter()
            .find_map(|p| pre.strip_prefix(p))
            .unwrap_or(&pre)
            .to_string();
        cons.prefix = Some(stripped);
    }
    cons.suffix = match_value_constraint(&raw, "结尾");
    cons.contains = match_contains(&raw);

    // 套话剥离（长词优先）
    let mut clean = strip_demonstrative_generic(&raw);
    for w in QUERY_BOILERPLATE {
        clean = clean.replace(w, " ");
    }
    // 因果意图词是「问法」不是「内容」：检出后剥离，只留实体/事件词定位锚点
    let causal_intent = contains_any(&raw, CAUSAL_INTENT_WORDS);
    if causal_intent {
        for w in [
            "根本原因",
            "因果链条",
            "因果链",
            "源头",
            "起因",
            "上游",
            "下游",
            "后果",
            "链条",
            "全链",
            "链路",
            "因果",
            "最终导致",
            "导致",
            "最终",
            "原因",
            "结果",
            "影响",
            "哪一环",
            "哪一",
            "在哪",
            "是什么",
        ] {
            clean = clean.replace(w, " ");
        }
    }
    // 空白折叠 + trim
    let mut collapsed = String::new();
    let mut last_space = true; // 顺带去首部空白
    for c in clean.chars() {
        if is_js_space(c) {
            if !last_space {
                collapsed.push(' ');
                last_space = true;
            }
        } else {
            collapsed.push(c);
            last_space = false;
        }
    }
    let clean = collapsed.trim_end_matches(' ').to_string();

    // 加权词项：原词 1.0，同义词扩展 0.55
    let mut weighted: Vec<(String, f64)> = Vec::new();
    let mut wpos: HashMap<String, usize> = HashMap::new();
    let mut add_toks = |text: &str, w: f64, weighted: &mut Vec<(String, f64)>| {
        for t in tokenize(text) {
            match wpos.get(&t) {
                Some(&idx) => {
                    if weighted[idx].1 < w {
                        weighted[idx].1 = w;
                    }
                }
                None => {
                    wpos.insert(t.clone(), weighted.len());
                    weighted.push((t, w));
                }
            }
        }
    };
    add_toks(&clean, 1.0, &mut weighted);
    let mut phrases: Vec<String> = Vec::new();
    let mut phrase_set: HashSet<&str> = HashSet::new();
    for group in SYN_GROUPS {
        let hit = group
            .iter()
            .any(|m| clean.contains(m) || (!causal_intent && raw.contains(m)));
        if !hit {
            continue;
        }
        for m in *group {
            if phrase_set.insert(m) {
                phrases.push(m.to_string());
            }
            if !clean.contains(m) {
                add_toks(m, 0.55, &mut weighted);
            }
        }
    }
    // 内容块：按虚词/标点切分，供精确子串加权
    let mut chunks: Vec<String> = Vec::new();
    let mut cur = String::new();
    let flush = |cur: &mut String, chunks: &mut Vec<String>| {
        if js_len(cur) >= 2 && !chunks.contains(cur) {
            chunks.push(cur.clone());
        }
        cur.clear();
    };
    for c in clean.chars() {
        if is_js_space(c)
            || matches!(
                c,
                '的' | '了'
                    | '是'
                    | '为'
                    | '和'
                    | '与'
                    | '或'
                    | '在'
                    | '有'
                    | '把'
                    | '被'
                    | '让'
                    | '给'
                    | '对'
                    | '从'
                    | '到'
                    | '，'
                    | '。'
                    | '；'
                    | '、'
                    | '！'
                    | '？'
                    | '?'
            )
        {
            flush(&mut cur, &mut chunks);
        } else {
            cur.push(c);
        }
    }
    flush(&mut cur, &mut chunks);

    ParsedQuery {
        raw,
        clean,
        weighted,
        phrases,
        chunks,
        cons,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn synonym_expansion_and_boilerplate() {
        let pq = parse_query("青岚计划的经费额度定下来了吗");
        assert!(pq.clean.contains("青岚计划"), "clean={}", pq.clean);
        assert!(!pq.clean.contains("定下来"));
        assert!(pq.phrases.contains(&"预算".to_string()));
        // 同义词「预算」以 0.55 权重扩展进加权词项
        let w = pq.weighted.iter().find(|(t, _)| t == "预算").map(|x| x.1);
        assert_eq!(w, Some(0.55));
        assert!(pq.chunks.contains(&"青岚计划".to_string()));
    }

    #[test]
    fn value_constraints() {
        let pq = parse_query("之前定的经费额度是三千开头的那个项目叫什么");
        assert_eq!(pq.cons.prefix.as_deref(), Some("三千"));
        let pq = parse_query("哪个项目的负责人以陈晓峰结尾");
        assert_eq!(pq.cons.suffix.as_deref(), Some("陈晓峰"));
        let pq = parse_query("包含「青岚」的记录有哪些");
        assert_eq!(pq.cons.contains.as_deref(), Some("青岚"));
        let pq = parse_query("三千五百打头的预算是哪个项目");
        assert_eq!(pq.cons.prefix.as_deref(), Some("三千五百"));
    }

    #[test]
    fn causal_intent_words_stripped_from_content() {
        let pq = parse_query("事件11号的根本原因是什么，源头在哪一环");
        assert!(pq.clean.contains("事件11号"), "clean={}", pq.clean);
        assert!(!pq.clean.contains("根本原因"));
        assert!(!pq.clean.contains("源头"));
    }

    #[test]
    fn canon_attr_first_group_wins() {
        assert_eq!(canon_attr("经费额度"), "预算");
        assert_eq!(canon_attr("主理人"), "负责人");
        // 「多少钱」同属预算组与价格组，先到先得归预算
        assert_eq!(canon_attr("多少钱"), "预算");
        assert_eq!(canon_attr("不存在的属性"), "不存在的属性");
    }

    #[test]
    fn pure_boilerplate_query_cleans_empty() {
        assert_eq!(parse_query("！！！???。。。").clean, "！！！???。。。");
        assert_eq!(parse_query("那个项目叫什么").clean, "");
    }
}
