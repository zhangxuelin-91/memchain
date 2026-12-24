//! 分词 / 本地向量 / 节点总结：对应 sidecar 的 tokenize、embedLocal、
//! cosine、splitSentences、sentenceScore、summarizeNode、normText、nearDup。

use std::collections::HashSet;

use crate::{contains_any, is_js_space, js_len, js_trim};

/// 停用词单字集（与 JS `STOP` 逐字一致）。
pub(crate) const STOP: &str =
    "的了是在和与或就都也把被让给对从到为以于而之其这那我你他她它们个们吗呢吧啊呀哦嗯";

fn is_cjk(c: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&c)
}

/// 分词：小写后 `[a-z0-9_]+` 词与单个汉字（去停用词），再补汉字二元组
/// 提高召回（二元组取自原文全部汉字拼接，跨标点，含停用字）。
pub fn tokenize(t: &str) -> Vec<String> {
    let lower = t.to_lowercase();
    let chars: Vec<char> = lower.chars().collect();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' {
            let start = i;
            while i < chars.len()
                && (chars[i].is_ascii_lowercase() || chars[i].is_ascii_digit() || chars[i] == '_')
            {
                i += 1;
            }
            out.push(chars[start..i].iter().collect());
        } else if is_cjk(c) {
            if !STOP.contains(c) {
                out.push(c.to_string());
            }
            i += 1;
        } else {
            i += 1;
        }
    }
    let zh: Vec<char> = t.chars().filter(|&c| is_cjk(c)).collect();
    for w in zh.windows(2) {
        out.push(w.iter().collect());
    }
    out
}

/// 本地哈希向量 embedding（字符 2/3-gram → dim 维，FNV-1a 哈希带符号
/// 累加后归一化）。按 UTF-16 码元切 gram，与 JS `charCodeAt` 口径逐位
/// 一致（含增补平面字符）。
pub fn embed_local(text: &str, dim: usize) -> Vec<f64> {
    if dim == 0 {
        return Vec::new();
    }
    let mut v = vec![0f64; dim];
    let t: String = text
        .to_lowercase()
        .chars()
        .filter(|&c| !is_js_space(c))
        .collect();
    let units: Vec<u16> = t.encode_utf16().collect();
    for n in 2..=3usize {
        if units.len() < n {
            continue;
        }
        for g in units.windows(n) {
            let mut h: u32 = 2166136261;
            for &u in g {
                h ^= u as u32;
                h = h.wrapping_mul(16777619);
            }
            v[(h as usize) % dim] += if (h >> 8) & 1 == 1 { 1.0 } else { -1.0 };
        }
    }
    let norm = v.iter().map(|x| x * x).sum::<f64>().sqrt();
    let norm = if norm == 0.0 { 1.0 } else { norm };
    v.iter().map(|x| x / norm).collect()
}

/// 余弦相似（向量已归一化时即点积；长度不一致取较短）。
pub fn cosine(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b.iter()).map(|(x, y)| x * y).sum()
}

/// 突破信号词（JS `BREAK_SIGNALS`）。
const BREAK_SIGNALS: &[&str] = &[
    "突破",
    "首次",
    "终于",
    "根因",
    "关键结论",
    "验证通过",
    "已解决",
    "解决了",
    "打通",
    "跑通",
    "定版",
    "拍板",
    "决定改为",
    "推翻",
    "纠正",
    "发现原来",
    "原来是",
    "瓶颈",
    "上限突破",
];

pub(crate) fn has_break_signal(text: &str) -> bool {
    contains_any(text, BREAK_SIGNALS)
}

/// 闲聊短句（JS `CHATTER`）：整句只是应答词时不建记忆节点。
pub fn is_chatter(text: &str) -> bool {
    let t = text
        .trim_end_matches(|c: char| matches!(c, '。' | '！' | '!' | '~' | '～') || is_js_space(c));
    matches!(
        t,
        "好的"
            | "好"
            | "嗯"
            | "哦"
            | "知道了"
            | "收到"
            | "谢谢"
            | "哈哈"
            | "是的"
            | "对"
            | "行"
            | "可以"
            | "没问题"
    )
}

/// 切句：句末标点（。！？!?；;）后断开并吞掉其后空白，或换行断开；
/// 每句 trim 后长度（JS length）>= 4 才保留。
pub fn split_sentences(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut pieces: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if matches!(c, '。' | '！' | '？' | '!' | '?' | '；' | ';') {
            cur.push(c);
            pieces.push(std::mem::take(&mut cur));
            i += 1;
            // JS 分隔符 `(?<=[。！？!?；;])\s*`：标点后空白全吞
            while i < chars.len() && is_js_space(chars[i]) {
                i += 1;
            }
        } else if c == '\n' {
            pieces.push(std::mem::take(&mut cur));
            while i < chars.len() && chars[i] == '\n' {
                i += 1;
            }
        } else {
            cur.push(c);
            i += 1;
        }
    }
    if !cur.is_empty() {
        pieces.push(cur);
    }
    pieces
        .iter()
        .map(|p| js_trim(p).to_string())
        .filter(|p| js_len(p) >= 4)
        .collect()
}

const SENTENCE_KEYWORDS: &[&str] = &[
    "决定", "确定", "目标", "重要", "关键", "必须", "不要", "方案", "结论", "问题", "修复", "完成",
    "失败", "成功", "记住", "规则", "阈值", "上限", "选择", "放弃", "改为", "新增", "删除", "因为",
    "所以", "导致", "需要", "成本", "风险", "原因", "影响", "区别", "优点", "缺点", "步骤",
    "方法", "原理", "权衡", "下一步", "待办", "还没", "记得", "截止", "待确认",
    "待提交", "待验收", "未完成",
];

/// `[A-Za-z][A-Za-z0-9_+-]{2,}` 是否出现。
fn has_latin_word(p: &str) -> bool {
    let chars: Vec<char> = p.chars().collect();
    for i in 0..chars.len() {
        if chars[i].is_ascii_alphabetic() {
            let mut j = i + 1;
            while j < chars.len()
                && (chars[j].is_ascii_alphanumeric() || matches!(chars[j], '_' | '+' | '-'))
            {
                j += 1;
            }
            if j - i - 1 >= 2 {
                return true;
            }
        }
    }
    false
}

/// 更正句：更正/纠正/改为/不是…是…/以此为准/作废原…。
/// 总结必留最高优先（审计 0.4.12：更正句曾被关键词句挤出
/// Top3，旧值反而被沉淀）。
pub(crate) fn is_correction_sentence(p: &str) -> bool {
    // 不在X在Y / 不在X而在Y：地点更正强信号（旧版只认不是…是…，
    // 这类更正句被总结/残差丢掉，旧地点反而沉淀）
    if let Some(at) = p.find("不在") {
        let after = &p[at + "不在".len()..];
        if after.contains("而在") || after.contains("，在") || after.contains(",在") {
            return true;
        }
    }
    if contains_any(p, &["不采用", "未采用", "不使用", "不选用", "放弃采用", "否决原", "改用"]) {
        return true;
    }
    if contains_any(p, crate::UPDATE_MARKERS)
        || contains_any(
            p,
            &["更正", "纠正", "不是", "并非", "原定", "旧版作废", "作废",
              "取消原", "推翻"],
        )
    {
        // 「不是」须是「不是X，是Y」式纠正，普通否定句不算
        if p.contains("不是") || p.contains("并非") {
            let neg_at = p.find("不是").or_else(|| p.find("并非")).unwrap();
            let after = &p[neg_at..];
            if !(after.contains('，') && after.contains('是'))
                && !after.contains("而是")
                && !contains_any(p, crate::UPDATE_MARKERS)
                && !contains_any(p, &["更正", "纠正"])
            {
                // 只有弱标记时再看其它强标记
                return contains_any(p, crate::UPDATE_MARKERS)
                    || contains_any(
                        p,
                        &["更正", "纠正", "作废", "推翻", "原定", "取消原"],
                    );
            }
        }
        return true;
    }
    false
}

fn sentence_score(p: &str, role: &str) -> i64 {
    let mut sc = 0;
    if is_correction_sentence(p) {
        sc += 100; // 更正句最高优先，必留
    }
    if contains_any(p, SENTENCE_KEYWORDS) {
        sc += 4;
    }
    if crate::priority::has_strong_signal(p) {
        sc += 3;
    }
    // 属性-值句（X的预算是…/会议时间是下午三点）是事实载体，
    // 总结排序不许被关键词句挤掉
    if crate::doc::extract_pairs(p).iter().any(|pair| !pair.tentative) {
        sc += 3;
    }
    if p.ends_with('？') || p.ends_with('?') {
        sc -= 4; // 纯提问不是事实，总结里让位给结论句
    }
    if has_break_signal(p) {
        sc += 7;
    }
    if p.chars().any(|c| c.is_ascii_digit()) {
        sc += 2;
    }
    if has_latin_word(p) {
        sc += 1;
    }
    let len = js_len(p);
    if (10..=120).contains(&len) {
        sc += 2;
    }
    if role == "user" {
        sc += 1;
    }
    sc
}

/// 节点总结结果（JS `summarizeNode` 返回值）。
#[derive(Debug, Clone, PartialEq)]
pub struct Summary {
    pub title: String,
    pub body: String,
    pub breakthrough: bool,
    pub score: i64,
}

/// 同消息里被更正句否定的旧句：不是X是Y 时含 X 不含 Y 的句、
/// 或同属性旧值句（预算是1000 vs 预算改为2000）。总结剔除，
/// 不让旧值与更正同进一个节点互相打架。
fn negated_old_sentence(p: &str, corrections: &[String]) -> bool {
    if is_correction_sentence(p) {
        return false;
    }
    let p_pairs = crate::doc::extract_pairs(p);
    for c in corrections {
        // 不是X，是Y / 并非X，而是Y
        for neg in ["不是", "并非"] {
            if let Some(at) = c.find(neg) {
                let after = &c[at + neg.len()..];
                if let Some(comma) = after.find(['，', ',']) {
                    let x = after[..comma].trim();
                    let y_part = &after[comma..];
                    let y = y_part
                        .trim_start_matches(['，', ','])
                        .trim_start_matches("而是")
                        .trim_start_matches('是')
                        .trim_end_matches(['。', '！', '；']);
                    if js_len(x) >= 2 && p.contains(x) && (y.is_empty() || !p.contains(y)) {
                        return true;
                    }
                }
            }
        }
        // 同属性旧值：更正句属性-值对与本句同属性不同值
        for cp in crate::doc::extract_pairs(c) {
            if p_pairs.iter().any(|pp| {
                crate::query::canon_attr_group(&pp.attr) == crate::query::canon_attr_group(&cp.attr)
                    && (pp.subject == cp.subject || pp.subject.is_empty() || cp.subject.is_empty())
                    && crate::doc::canon_value(&pp.value)
                        != crate::doc::canon_value(&cp.value)
                    && !pp.value.starts_with(&cp.value)
                    && !cp.value.starts_with(&pp.value)
            }) {
                return true;
            }
        }
    }
    false
}

/// 有信息量的句子：剔废话/纯提问句，更正句在场时剔被否定旧句。
/// 提炼残差拆分与总结共用同一口径，残差不复活被否定旧句。
pub(crate) fn informative_sentences(text: &str) -> Vec<String> {
    let mut parts: Vec<String> = split_sentences(text)
        .into_iter()
        .filter(|p| !crate::priority::is_filler_sentence(p))
        .collect();
    let corrections: Vec<String> = parts
        .iter()
        .filter(|p| is_correction_sentence(p))
        .cloned()
        .collect();
    if !corrections.is_empty() {
        parts.retain(|p| !negated_old_sentence(p, &corrections));
    }
    // 单消息同属性后值取代前值（平述无更正动词也算）：
    // 前句全部属性对都被后句同主体同属性异值取代时剔前句，
    // 不让旧值与现值同进一个节点、标题还挂旧值。
    let pairs_of: Vec<Vec<crate::doc::AttrValue>> =
        parts.iter().map(|p| crate::doc::extract_pairs(p)).collect();
    let mut drop = vec![false; parts.len()];
    for i in 0..parts.len() {
        let mine: Vec<&crate::doc::AttrValue> =
            pairs_of[i].iter().filter(|p| !p.tentative).collect();
        if mine.is_empty() {
            continue;
        }
        let all_superseded = mine.iter().all(|p| {
            (i + 1..parts.len()).any(|j| {
                pairs_of[j].iter().any(|q| {
                    !q.tentative
                        && crate::query::canon_attr_group(&q.attr)
                            == crate::query::canon_attr_group(&p.attr)
                        && (q.subject == p.subject
                            || q.subject.is_empty()
                            || p.subject.is_empty())
                        && crate::doc::canon_value(&q.value)
                            != crate::doc::canon_value(&p.value)
                })
            })
        });
        // 共同负责人多值同句不互杀：后句须在不同句
        if all_superseded {
            drop[i] = true;
        }
    }
    parts
        .into_iter()
        .enumerate()
        .filter(|(i, _)| !drop[*i])
        .map(|(_, p)| p)
        .collect()
}

/// 总结：保留得分最高的至多 3 句（更正句必留、可超 3 句），
/// 突破句必留信号；无完整句子时整段作正文。
pub fn summarize_node(text: &str, role: &str) -> Summary {
    // 先过滤废话句（应答/寒暄/套话/纯提问），只总结有信息量的句子；
    // 全是废话时低分返回，提炼门据此不建节点。
    let parts: Vec<String> = informative_sentences(text);
    if parts.is_empty() {
        return Summary {
            title: text.chars().take(24).collect(),
            body: text.chars().take(120).collect(),
            breakthrough: false,
            score: 10,
        };
    }
    let mut ranked: Vec<(usize, i64)> = parts
        .iter()
        .enumerate()
        .map(|(i, p)| (i, sentence_score(p, role)))
        .collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    // 更正句必留（至多 3 条更正），其余按分补到总 3 句
    let corr_idx: Vec<usize> = parts
        .iter()
        .enumerate()
        .filter(|(_, p)| is_correction_sentence(p))
        .map(|(i, _)| i)
        .take(3)
        .collect();
    let total_keep = 3usize.max(corr_idx.len());
    let mut keep: Vec<(usize, i64)> = Vec::new();
    for x in &ranked {
        if keep.len() >= total_keep {
            break;
        }
        if x.1 > 0 || corr_idx.contains(&x.0) {
            keep.push(*x);
        }
    }
    for &i in &corr_idx {
        if !keep.iter().any(|x| x.0 == i) {
            keep.push((i, sentence_score(&parts[i], role)));
        }
    }
    let mut chosen = if keep.is_empty() {
        vec![ranked[0]]
    } else {
        keep
    };
    // 正文组装更正句在前（封顶截断不许把更正截掉），其余原文序
    chosen.sort_by_key(|x| (!is_correction_sentence(&parts[x.0]), x.0));
    let best = ranked[0];
    let breakthrough = parts.iter().any(|p| has_break_signal(p));
    // 长度只给少量分：长篇废话不能靠字数混进高优先级；
    // 更正句的 +100 只定保留序，计分封顶
    let score = 20.0
        + (js_len(text) as f64 / 8.0).min(15.0)
        + (best.1.min(20) * 3) as f64
        + if breakthrough { 18.0 } else { 0.0 }
        + if role == "user" { 5.0 } else { 0.0 };
    // 正文封顶约 320 字：记忆是提炼不是原文，单句超长也截断
    let mut body = String::new();
    for x in &chosen {
        let piece = &parts[x.0];
        if body.chars().count() + piece.chars().count() > 320 {
            let room = 320usize.saturating_sub(body.chars().count());
            if room > 20 {
                body.extend(piece.chars().take(room));
                body.push('…');
            }
            break;
        }
        body.push_str(piece);
    }
    Summary {
        title: parts[best.0].chars().take(30).collect(),
        body,
        breakthrough,
        score: score.min(100.0).round() as i64,
    }
}

/// 归一化文本：小写并去掉空白与常见标点（去重/记错比对用）。
pub fn norm_text(t: &str) -> String {
    t.to_lowercase()
        .chars()
        .filter(|&c| {
            !is_js_space(c)
                && !matches!(
                    c,
                    '，' | '。'
                        | '！'
                        | '？'
                        | '；'
                        | '：'
                        | '、'
                        | ','
                        | '.'
                        | '!'
                        | '?'
                        | ';'
                        | ':'
                        | '\''
                        | '"'
                        | '“'
                        | '”'
                        | '‘'
                        | '’'
                        | '「'
                        | '」'
                        | '『'
                        | '』'
                        | '('
                        | ')'
                        | '（'
                        | '）'
                )
        })
        .collect()
}

/// 文中数字串（`\d+(?:\.\d+)?`）排序后拼接，近重复判定用。
pub(crate) fn numbers_key(t: &str) -> String {
    let chars: Vec<char> = t.chars().collect();
    let mut nums: Vec<String> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i].is_ascii_digit() {
            let start = i;
            while i < chars.len() && chars[i].is_ascii_digit() {
                i += 1;
            }
            if i + 1 < chars.len() && chars[i] == '.' && chars[i + 1].is_ascii_digit() {
                i += 1;
                while i < chars.len() && chars[i].is_ascii_digit() {
                    i += 1;
                }
            }
            nums.push(chars[start..i].iter().collect());
        } else {
            i += 1;
        }
    }
    nums.sort();
    nums.join(",")
}

/// 中文数字/日期/否定等「值槽位」多重集：长模板只改一个值时
/// 分词重合率仍 >0.9，靠它判定不同事实（预算三千五→二千、
/// 下周五→下下周五、要→不要），否则更新被提炼去重吞掉、
/// 检索永远只有旧版（审计实测 extract 建 0 节点）。
fn value_slots_key(t: &str) -> String {
    const ZH_NUM: &str = "零一二三四五六七八九十百千万亿两点";
    const DATE_WORDS: &[&str] = &[
        "下下周",
        "下周",
        "本周",
        "上周",
        "明天",
        "后天",
        "昨天",
        "今天",
        "月底",
        "月初",
        "年底",
        "年初",
        "周一",
        "周二",
        "周三",
        "周四",
        "周五",
        "周六",
        "周日",
        "星期一",
        "星期二",
        "星期三",
        "星期四",
        "星期五",
        "星期六",
        "星期日",
    ];
    const NEG_WORDS: &[&str] = &["不要", "不能", "禁止", "取消", "没有", "不许", "拒绝", "不采用", "未采用", "不在", "不是", "未完成", "没完成", "否决"];
    let mut slots: Vec<String> = Vec::new();
    // 中文数字连续串（至少两字，或带量级字；单个「一/十」太常见不计）
    let chars: Vec<char> = t.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if ZH_NUM.contains(chars[i]) {
            let start = i;
            while i < chars.len() && ZH_NUM.contains(chars[i]) {
                i += 1;
            }
            if i - start >= 2 {
                slots.push(chars[start..i].iter().collect());
            }
        } else {
            i += 1;
        }
    }
    for w in DATE_WORDS.iter().chain(NEG_WORDS.iter()) {
        // 长词优先计数后抹掉，避免「下下周」同时计出「下周」
        let mut rest = t.to_string();
        let mut count = 0;
        while let Some(at) = rest.find(w) {
            count += 1;
            rest.replace_range(at..at + w.len(), " ");
        }
        for _ in 0..count {
            slots.push(w.to_string());
        }
        // 日期/否定词的抹除只在本词内防重复计数，跨词不共享 rest：
        // 「下下周」计 1 次下下周 + 1 次下周，两边同口径仍可比。
    }
    // 人/地点实体槽位（负责人陈晓峰→刘思远、地点定在报告厅→
    // 图书馆）：长模板只换实体时词面重合仍 >0.9，槽位不同
    // 即不同事实（审计 0.4.12 近重复吞变更）
    for p in crate::doc::extract_pairs(t) {
        if ["负责人", "主理人", "牵头人", "地点", "会议地点"].contains(&p.attr.as_str()) {
            slots.push(format!("{}={}", p.attr, p.value));
        }
    }
    slots.sort();
    slots.join(",")
}

/// 属性-值对是否冲突：同主体（或主体皆空）同归一属性、值不同
/// = 同一事实的新旧版（负责人陈晓峰→刘思远），绝不去重。
fn attr_value_conflict(a: &str, b: &str) -> bool {
    let pa = crate::doc::extract_pairs(a);
    let pb = crate::doc::extract_pairs(b);
    pa.iter().any(|x| {
        pb.iter().any(|y| {
            crate::query::canon_attr_group(&x.attr) == crate::query::canon_attr_group(&y.attr)
                && (x.subject == y.subject || x.subject.is_empty() || y.subject.is_empty())
                && crate::doc::canon_value(&x.value) != crate::doc::canon_value(&y.value)
                // 值互为前缀多半是抽取长度差异（陈晓峰 vs 陈晓峰后续），不算冲突
                && !x.value.starts_with(&y.value)
                && !y.value.starts_with(&x.value)
        })
    })
}

/// 极性签名：否定标记+其后对象（不采用旧方案/不在报告厅/
/// 未完成/没有过敏）。长模板只翻极性时词面重合仍 >0.9，
/// 签名不同即不同事实，绝不去重（审计：更正句被近重复吞）。
fn polarity_key(t: &str) -> String {
    const NEG: &[&str] = &[
        "不采用", "未采用", "不使用", "不选用", "不在", "不是", "并非",
        "不要", "不能", "不用", "不许", "不得", "没有", "禁止", "拒绝",
        "取消", "否决", "未完成", "没完成", "未", "没", "无", "别", "不",
    ];
    const IDIOM: &[&str] = &[
        "不仅", "不但", "不管", "不论", "不止", "不妨", "不然", "不错",
        "不禁", "不由", "不免", "不料", "没问题", "没关系", "无论",
        "无疑", "别说", "别看", "未来", "未必", "未免", "无线", "无聊",
        "无所谓", "无奈", "别人", "别墅", "不过", "不愧", "不时",
    ];
    let mut sig: Vec<String> = Vec::new();
    let mut rest = t.to_string();
    for marker in NEG {
        // 长标记优先抹除，避免不在同时计出未/没等短标记
        while let Some(at) = rest.find(marker) {
            let after = &rest[at + marker.len()..];
            let obj: String = after
                .chars()
                .take_while(|c| {
                    (('\u{4e00}'..='\u{9fff}').contains(c) || c.is_ascii_alphanumeric())
                        && !"的了是为在和与或就都也把被让给对从到，。；、".contains(*c)
                })
                .take(4)
                .collect();
            let entry = format!("{marker}{obj}");
            // 单字标记无对象（区别的别）不计极性
            if !(marker.chars().count() == 1 && obj.is_empty())
                && !IDIOM.iter().any(|w| entry.starts_with(w))
            {
                sig.push(entry);
            }
            rest.replace_range(at..at + marker.len(), " ");
        }
    }
    sig.sort();
    sig.join(",")
}

/// 复姓前缀：4 字名（欧阳晓峰）靠它与「3 字名+动词尾」区分。
pub(crate) fn has_compound_surname(s: &str) -> bool {
    const COMPOUND: &[&str] = &[
        "欧阳", "司马", "上官", "诸葛", "东方", "皇甫", "尉迟", "公孙", "慕容",
        "令狐", "夏侯", "宇文", "长孙", "司徒", "鲜于", "司空", "端木", "巫马",
        "公西", "漆雕", "乐正", "公良", "拓拔", "夹谷", "宰父", "谷梁", "段干",
        "百里", "东郭", "南门", "呼延", "归海", "羊舌", "微生", "梁丘", "左丘",
        "东门", "西门", "南宫", "北堂", "第五", "太史", "公冶", "申屠", "淳于",
    ];
    COMPOUND.iter().any(|c| s.starts_with(c))
}

/// 人名清洗（doc 槽位与 extract 实体键共用同一口径）：
/// 剥老师/同学等称呼尾巴、切动词尾巴、认 4 字名；
/// 动词打头/泛称（团队/成员…）不是人名返回 None。
pub(crate) fn clean_person_name(raw: &str) -> Option<String> {
    const VERB_HEAD: &[&str] = &[
        "推进", "确认", "负责", "担任", "牵头", "主持", "统一", "汇总", "审核",
        "已经", "正在", "需要", "可以", "应该", "必须", "主要", "具体", "相关",
        "全面", "整体", "共同", "分别", "各自", "按原", "按计", "记录", "整理",
        "安排", "部署", "落实", "执行", "跟进", "对接", "协调", "汇报", "介绍",
        "取消", "停止", "暂停", "改为", "改成", "改到", "调到", "换成", "不是", "改由",
        "尚未", "还没", "暂定", "待定", "另行", "重新", "再次", "正式", "大家",
        "我们", "他们", "自己", "项目", "计划", "团队", "部门", "成员", "老师",
        "学生", "工作", "任务", "指导", "任课", "各位", "所有", "全体",
    ];
    const CUT_WORDS: &[&str] = &[
        "负责", "担任", "牵头", "主持", "推进", "确认", "后续", "已经", "正在",
        "需要", "可以", "应该", "必须", "主要", "具体", "相关", "全面", "整体",
        "共同", "分别", "各自", "记录", "整理", "安排", "部署", "落实", "执行",
        "跟进", "对接", "协调", "汇报", "取消", "停止", "暂停", "不是", "尚未",
        "还没", "暂定", "待定", "项目", "计划", "团队", "部门", "成员", "工作",
        "任务", "预算", "经费", "费用", "地点", "时间", "日期", "人数", "规模",
        "电话", "邮箱", "价格", "截止", "会议",
    ];
    let mut name: String = raw
        .chars()
        .take_while(|c| is_cjk(*c) && !"和与及的了是为在把被让给对从到".contains(*c))
        .take(8)
        .collect();
    if VERB_HEAD.iter().any(|v| name.starts_with(v)) {
        return None;
    }
    // 动词尾巴在名后出现即切（陈晓峰推进/欧阳晓峰后续）
    let mut cut = name.chars().count();
    for w in CUT_WORDS {
        if let Some(at) = name.find(w) {
            let pos = name[..at].chars().count();
            if pos >= 2 && pos < cut {
                cut = pos;
            }
        }
    }
    name = name.chars().take(cut).collect();
    // 称呼尾巴不是名字的一部分（张林老师→张林、陈晓峰同学→陈晓峰）；
    // 剥完只剩 1 字（张老师）保留原称呼，不造单字人名
    for tail in ["老师", "同学", "先生", "女士", "教授", "主任", "校长", "院长", "书记"] {
        if let Some(stripped) = name.strip_suffix(tail) {
            if js_len(stripped) >= 2 {
                name = stripped.to_string();
            }
            break;
        }
    }
    for tail in ["负", "推"] {
        if name.ends_with(tail) && js_len(&name) > js_len(tail) + 1 {
            name = name[..name.len() - tail.len()].to_string();
            break;
        }
    }
    if js_len(&name) > 4 {
        name = name.chars().take(4).collect();
    }
    const NOT_PERSON_TAIL: &[&str] = &[
        "成员", "团队", "部门", "小组", "公司", "学校", "学院", "项目", "计划",
        "系统", "平台", "工程", "课题", "方案",
    ];
    if (2..=4).contains(&js_len(&name))
        && !NOT_PERSON_TAIL.iter().any(|t| name.ends_with(t))
    {
        Some(name)
    } else {
        None
    }
}

/// 动词前的人名段（「由X负责」「X负责」「X担任负责人」共用）：
/// 段可带由/称呼尾巴/前缀词，4 字名（复姓）不截成 3 字。
pub(crate) fn person_from_before(segment: &str) -> Option<String> {
    let seg: String = segment.chars().filter(|c| is_cjk(*c)).collect();
    if let Some(pos) = seg.rfind('由') {
        return clean_person_name(&seg[pos + '由'.len_utf8()..]);
    }
    // 称呼尾巴先剥再判长（陈晓峰老师负责→陈晓峰）
    let core = ["老师", "同学", "先生", "女士", "教授"]
        .iter()
        .find_map(|t| seg.strip_suffix(t))
        .unwrap_or(&seg);
    let n = core.chars().count();
    if n <= 4 {
        return clean_person_name(core);
    }
    let last4: String = core.chars().skip(n - 4).collect();
    if has_compound_surname(&last4) {
        return clean_person_name(&last4);
    }
    let last3: String = core.chars().skip(n - 3).collect();
    clean_person_name(&last3)
}

/// 近重复判定：数字/金额/中文数值/日期/否定/属性值不同 = 不同
/// 事实，绝不去重；否则分词集合（长度 > 1）重合率 >= 0.9
/// 视为近重复。
pub fn near_dup(a: &str, b: &str) -> bool {
    let set_a: HashSet<String> = tokenize(a).into_iter().filter(|t| js_len(t) > 1).collect();
    let set_b: HashSet<String> = tokenize(b).into_iter().filter(|t| js_len(t) > 1).collect();
    if set_a.is_empty() || set_b.is_empty() {
        return norm_text(a) == norm_text(b);
    }
    let inter = set_a.iter().filter(|t| set_b.contains(*t)).count();
    let (min_len, max_len) = (set_a.len().min(set_b.len()), set_a.len().max(set_b.len()));
    let containment = inter as f64 / min_len as f64;
    let jaccard = inter as f64 / (set_a.len() + set_b.len() - inter) as f64;
    let len_ratio = min_len as f64 / max_len as f64;
    // 子集吞新增守卫：短文是长文子集（containment 高）但长文
    // 带新增事实时 Jaccard/长度比明显低，不是近重复
    if containment >= 0.9 && jaccard >= 0.72 && len_ratio >= 0.78 {
        // 高重合才查值槽位/属性值冲突（提炼时逐条比对，省无谓抽取）：
        // 值不同是更新不是重复，绝不去重；实体集不同（换人/
        // 换项目/换地点专名）同样不是近重复
        let ent_a: HashSet<String> = crate::extract::entity_keys(a).into_iter().collect();
        let ent_b: HashSet<String> = crate::extract::entity_keys(b).into_iter().collect();
        // 新增属性事实（子集+地点句）不是近重复：属性集不同即新事实
        let attrs_of = |t: &str| -> HashSet<String> {
            crate::doc::extract_pairs(t)
                .iter()
                .map(|p| crate::query::canon_attr_group(&p.attr).to_string())
                .collect()
        };
        let (attrs_a, attrs_b) = (attrs_of(a), attrs_of(b));
        // 新增强信号句（子集+地点句）不是近重复
        let extra_fact_sentence = |long: &str, short: &str| {
            let short_norm = norm_text(short);
            let short_toks: HashSet<String> = tokenize(short)
                .into_iter()
                .filter(|t| js_len(t) > 1)
                .collect();
            split_sentences(long).iter().any(|sent| {
                if short_norm.contains(&norm_text(sent)) {
                    return false;
                }
                // 与原文高度重合的改述句（+记一下）不是新增事实；
                // 低重合的强信号句（地点报告厅）才是
                let sent_toks: HashSet<String> = tokenize(sent)
                    .into_iter()
                    .filter(|t| js_len(t) > 1)
                    .collect();
                let overlap = if sent_toks.is_empty() {
                    1.0
                } else {
                    sent_toks.intersection(&short_toks).count() as f64
                        / sent_toks.len() as f64
                };
                overlap < 0.6
                    && (crate::priority::has_strong_signal(sent)
                        || !crate::doc::extract_pairs(sent).is_empty())
            })
        };
        numbers_key(a) == numbers_key(b)
            && polarity_key(a) == polarity_key(b)
            && value_slots_key(a) == value_slots_key(b)
            && !attr_value_conflict(a, b)
            && attrs_a == attrs_b
            && ent_a == ent_b
            && !extra_fact_sentence(a, b)
            && !extra_fact_sentence(b, a)
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokenize_zh_bigrams_and_stopwords() {
        let toks = tokenize("青岚计划的预算是3500元");
        assert!(toks.contains(&"青岚".to_string()));
        assert!(toks.contains(&"预算".to_string()));
        assert!(toks.contains(&"3500".to_string()));
        // 停用单字不入单字词，但二元组跨标点/停用字照常生成（JS 口径）
        assert!(!toks.contains(&"的".to_string()));
        assert!(toks.contains(&"划的".to_string()));
        assert_eq!(tokenize("Hello World_1"), vec!["hello", "world_1"]);
    }

    #[test]
    fn embed_local_normalized_and_deterministic() {
        let a = embed_local("青岚计划的预算是三千五百元", 256);
        let b = embed_local("青岚计划的预算是三千五百元", 256);
        assert_eq!(a.len(), 256);
        assert_eq!(a, b);
        let norm: f64 = a.iter().map(|x| x * x).sum::<f64>().sqrt();
        assert!((norm - 1.0).abs() < 1e-9);
        let same = cosine(&a, &embed_local("青岚计划预算三千五百", 256));
        let diff = cosine(&a, &embed_local("量子色动力学格点计算", 256));
        assert!(same > diff, "same={same} diff={diff}");
        assert!(embed_local("x", 0).is_empty());
    }

    #[test]
    fn summarize_keeps_key_sentences_and_breakthrough() {
        let s = summarize_node(
            "今天天气不错大家聊聊。决定把青岚计划的预算定为三千五百元，负责人是陈晓峰。根因终于找到，验证通过已解决。随便说说而已啦。",
            "user",
        );
        assert!(s.body.contains("预算定为三千五百元"), "body={}", s.body);
        assert!(s.breakthrough);
        assert!(s.score > 50, "score={}", s.score);
        let empty = summarize_node("短", "user");
        assert_eq!(empty.score, 10, "短句/废话低分，提炼门过滤");
        assert_eq!(empty.body, "短");
    }

    #[test]
    fn near_dup_numbers_must_match() {
        assert!(near_dup(
            "青岚计划的预算是三千五百元已经确认",
            "青岚计划的预算是三千五百元已经确认"
        ));
        // 数字不同绝不去重（模板相近的预算节点不能误杀）
        assert!(!near_dup(
            "青岚计划的预算是3500元已经确认记录在案",
            "青岚计划的预算是8200元已经确认记录在案"
        ));
        assert!(!near_dup("青岚计划预算确认", "雾桥项目地点报告厅"));
    }

    #[test]
    fn chatter_and_norm() {
        assert!(is_chatter("好的。"));
        assert!(is_chatter("谢谢！"));
        assert!(!is_chatter("好的，预算是三千"));
        assert_eq!(norm_text("青岚 计划，预算：3500元。"), "青岚计划预算3500元");
    }
}
