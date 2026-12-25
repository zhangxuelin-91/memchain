//! 记忆优先级与废话过滤：右侧记忆/轨迹只沉淀关键点，不记对话原文。
//!
//! 口径（Avery 2026-12-24）：总结过滤废话、不是所有都记住、有优先级、
//! 上下文压力大时低优先级先丢弃，提高窗口利用率。
//! - P0 突破/纠正/最高分：压力再大最后动；
//! - P1 TAG 关键点（决策/目标/约束/事实值）；
//! - P2 RAG 语义点；
//! - P3 低优先：提炼门直接过滤不建节点，存量节点压力下最先降级。

use crate::{contains_any, js_len, js_trim};

/// 记忆优先级，rank 越小越重要。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Priority {
    P0,
    P1,
    P2,
    P3,
}

impl Priority {
    pub fn as_str(&self) -> &'static str {
        match self {
            Priority::P0 => "P0",
            Priority::P1 => "P1",
            Priority::P2 => "P2",
            Priority::P3 => "P3",
        }
    }
    pub fn rank(&self) -> i64 {
        match self {
            Priority::P0 => 0,
            Priority::P1 => 1,
            Priority::P2 => 2,
            Priority::P3 => 3,
        }
    }
}

/// 按 kind/score/正文定优先级（与前端 RightPanel 分布口径一致）。
pub fn priority_of(kind: &str, score: i64, text: &str) -> Priority {
    if kind.contains("突破") || score >= 80 {
        Priority::P0
    } else if kind.starts_with("TAG") || score >= 55 || has_strong_signal(text) {
        // 待办/截止/负责人等强信号短句分低但不落 P3（审计：
        // 短待办提炼后被当低优先丢弃/frontier 不注入）
        Priority::P1
    } else if score >= 40 {
        Priority::P2
    } else {
        Priority::P3
    }
}

/// 强信号：决策/约束/偏好/身份/期限/负责人/纠正/明确要求记住。
/// 命中任一即值得沉淀，哪怕句子很短（「负责人是陈晓峰」）。
const STRONG_WORDS: &[&str] = &[
    "决定", "确定", "拍板", "定版", "目标", "必须", "不要", "不能", "禁止", "只能", "规则",
    "记住", "别忘", "记得", "偏好", "喜欢", "讨厌", "习惯", "我是", "我叫", "负责人", "截止", "期限",
    "预算", "地点", "位置在", "时间是", "日期是", "结论", "方案", "根因", "已解决", "验证通过", "突破", "纠正", "推翻", "改为",
    "改成", "安排在", "考试", "会议地点", "地址是", "电话", "账号", "密码规则",
    // 待办/未完成类（审计：下一步/待办/还没/待X 短句提炼 0 节点）
    "下一步", "待办", "还没", "尚未", "未完成", "未解决", "接下来要", "后续要",
    "待确认", "待完成", "待解决", "待处理", "待提交", "待验收", "待联调",
    "待定", "待办事项", "要交", "记得带", "记得交",
    // 个人健康/身份事实（审计：过敏句残差被丢、提炼不沉淀）
    "过敏", "不耐受", "忌口", "血型", "生日", "吃不了", "不能吃",
    // 更正/否决强信号（不采用旧方案是决定，不是闲谈）
    "不采用", "未采用", "不使用", "否决", "不选用", "放弃采用",
    // 纠正形与短待办/住址（审计：明天交表/需要提交材料/住在济南
    // 这类极短句被长度门+无强信号双杀，提炼 0 节点）
    "改到", "调到", "推迟到", "提前到", "换成", "交表", "需要提交", "需要交",
    "要提交", "待交", "住在", "居住在", "现居", "家住",
];

/// 「待X」待办式：待+汉字动作（待验收/待提交/待盖章），
/// 排除待会/等待/待遇/待在/待客/招待等非待办词。
fn has_pending_pattern(text: &str) -> bool {
    const NOT_PENDING: &[&str] = &[
        "待会", "等待", "待遇", "待在", "待客", "招待", "款待", "善待", "虐待",
        "对待", "期待", "有待", "待着", "待命", "待机", "待产", "待业",
    ];
    let chars: Vec<char> = text.chars().collect();
    for i in 0..chars.len().saturating_sub(1) {
        let pair: String = chars[i..i + 2].iter().collect();
        // X待复合词（期待/招待/接待/等待…）的待不是待办式
        let prev_is_compound = i > 0 && "期招款善虐对有等接".contains(chars[i - 1]);
        if !prev_is_compound
            && chars[i] == '待'
            && ('\u{4e00}'..='\u{9fff}').contains(&chars[i + 1])
            && !NOT_PENDING.contains(&pair.as_str())
        {
            return true;
        }
    }
    false
}

const DATE_WORDS: &[&str] = &[
    "今天", "明天", "后天", "昨天", "本周", "下周", "下下周", "月底", "月初", "年底",
    "周一", "周二", "周三", "周四", "周五", "周六", "周日", "号之前", "点之前",
];

/// 数字事实：阿拉伯数字，或中文数字串（至少两字，如三千/八十）。
fn has_number_fact(text: &str) -> bool {
    if text.chars().any(|c| c.is_ascii_digit()) {
        return true;
    }
    const ZH: &str = "零一二三四五六七八九十百千万亿两";
    let mut run = 0usize;
    for c in text.chars() {
        if ZH.contains(c) {
            run += 1;
            if run >= 2 {
                return true;
            }
        } else {
            run = 0;
        }
    }
    false
}

/// 时间点强信号：下午三点/上午9点半/晚上八点一刻/15:30/三点钟。
/// 裸「一点/有点」不是时间点，须带时段前缀或点半/点钟/点X分。
fn has_time_point(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    // HH:MM
    for w in chars.windows(4) {
        if w[0].is_ascii_digit() && w[1].is_ascii_digit()
            && (w[2] == ':' || w[2] == '：') && w[3].is_ascii_digit()
        {
            return true;
        }
    }
    const ZH_NUM: &str = "零一二三四五六七八九十两";
    let is_num = |c: char| c.is_ascii_digit() || ZH_NUM.contains(c);
    for i in 0..chars.len() {
        if chars[i] != '点' || i == 0 || !is_num(chars[i - 1]) {
            continue;
        }
        // 点前数字串起点
        let mut start = i;
        while start > 0 && is_num(chars[start - 1]) {
            start -= 1;
        }
        let before: String = chars[..start].iter().collect();
        let has_period = ["上午", "下午", "晚上", "早上", "早晨", "中午", "凌晨",
            "傍晚", "夜里", "今晚", "明早", "明晚"]
            .iter().any(|w| before.ends_with(w));
        let after: String = chars[i + 1..].iter().take(3).collect();
        if has_period
            || after.starts_with('半')
            || after.starts_with("一刻")
            || after.starts_with('钟')
            || (after.chars().next().map_or(false, is_num)
                && after.contains('分'))
        {
            return true;
        }
    }
    false
}

/// 假设句：如果/假如/要是/万一…是条件推演不是已确认事实，
/// 不提炼成事实节点。带明确决定/规则标记的预案句
/// （决定：如果下雨就改期）是已定规则，不算纯假设。
pub fn is_hypothetical_sentence(s: &str) -> bool {
    let t = js_trim(s);
    if !contains_any(t, &["如果", "假如", "要是", "万一", "假设", "假使", "倘若"]) {
        return false;
    }
    !contains_any(
        t,
        &["决定", "确定", "记住", "必须", "规则", "以此为准", "定版", "拍板"],
    )
}

pub fn has_strong_signal(text: &str) -> bool {
    contains_any(text, STRONG_WORDS)
        || has_time_point(text)
        || has_pending_pattern(text)
        || (contains_any(text, DATE_WORDS) && has_number_fact(text))
        || (has_number_fact(text)
            && contains_any(text, &["元", "人", "个", "次", "天", "小时", "分钟", "版本", "%"]))
}

/// 纯提问句：命题被问（负责人是李四吗/预算多少）不是被断言，
/// 带强信号词也不沉淀为事实（审计 0.4.12）。带明确断言/指令
/// 标记（决定/改为/更正/记住/必须/不要…）的不是纯提问，
/// 「决定预算三千，可以吗」里的决定句仍是事实。
pub fn is_pure_question(s: &str) -> bool {
    let t = js_trim(s);
    let core = t.trim_end_matches(|c: char| {
        matches!(c, '。' | '！' | '!' | '？' | '?' | '~' | '～' | '…' | '.' | '，' | ',')
    });
    let interrogative = t.ends_with('？')
        || t.ends_with('?')
        || core.ends_with('吗')
        || core.ends_with('呢')
        || ["多少", "是谁", "什么", "哪里", "哪儿", "几号", "什么时候", "为什么", "怎么", "是否", "是不是", "有没有", "能不能", "可不可以"]
            .iter()
            .any(|w| core.ends_with(w) || core.contains(w) && (t.ends_with('？') || t.ends_with('?')));
    if !interrogative {
        return false;
    }
    // 断言/指令标记在场：句子主体是决定/纠正/约束，问号只是征询
    !contains_any(
        t,
        &[
            "决定", "确定", "改为", "改成", "更正", "纠正", "记住", "必须", "不要",
            "不能", "禁止", "以此为准", "定版", "拍板",
        ],
    )
}

/// 废话句：应答/寒暄/情绪/助手套话/纯提问（问题本身不是事实）。
/// 总结时先剔除，整条全是废话则不建节点。
pub fn is_filler_sentence(s: &str) -> bool {
    let t = js_trim(s);
    if t.is_empty() {
        return true;
    }
    let core = t.trim_end_matches(|c: char| {
        matches!(c, '。' | '！' | '!' | '？' | '?' | '~' | '～' | '…' | '.' | '，' | ',')
    });
    const ACK: &[&str] = &[
        "好的", "好", "嗯", "哦", "知道了", "收到", "谢谢", "感谢", "哈哈", "嘿嘿", "是的",
        "对", "行", "可以", "没问题", "不客气", "太好了", "无语", "随便", "都行", "你好",
        "早上好", "晚上好", "晚安", "在吗", "辛苦了", "明白了", "懂了", "原来如此",
    ];
    if ACK.contains(&core) {
        return true;
    }
    // 应答词打头短句（哈哈好的/谢谢啦/嗯好的）无事实即废话
    if js_len(core) <= 6 && ACK.iter().any(|a| core.starts_with(a)) && !has_strong_signal(t) {
        return true;
    }
    // 重复情绪字（哈哈哈/嗯嗯嗯/好好好）
    let chars: Vec<char> = core.chars().collect();
    if chars.len() >= 2 && chars.iter().all(|c| *c == chars[0]) {
        return true;
    }
    const META: &[&str] = &[
        "希望对你有帮助", "希望能帮到你", "如有问题", "随时问我", "随时告诉我", "我来帮你",
        "让我想想", "让我看看", "我来解释一下", "简单聊聊", "随便聊聊", "闲聊一下",
        "今天天气不错", "天气真好", "哈哈哈", "嘿嘿嘿",
    ];
    if contains_any(t, META) && !has_strong_signal(t) {
        return true;
    }
    // 导语句（方案如下。/安排如下：）本身无事实，后面的
    // 内容句才是记忆点；含数字/日期的导语不算废话。
    if (core.ends_with("如下") || core.ends_with("如下所示"))
        && !has_number_fact(t)
    {
        return true;
    }
    // 短寒暄带称呼（雪梨早上好呀）无事实信号即废话
    if js_len(t) <= 12
        && contains_any(t, &["早上好", "晚上好", "晚安", "你好", "在吗"])
        && !has_strong_signal(t)
    {
        return true;
    }
    // 假设句不沉淀成事实（如果预算改成2000…不是已确认值）
    if is_hypothetical_sentence(t) {
        return true;
    }
    // 纯提问：问句本身不沉淀（答案/决定才沉淀）；被问的命题
    // 带负责人/预算等强信号也不算断言（负责人是李四吗）
    if is_pure_question(t) {
        return true;
    }
    if (t.ends_with('？') || t.ends_with('?')) && !has_strong_signal(t) {
        return true;
    }
    false
}

/// 提炼门：这条消息值不值得建记忆节点。
/// 突破/强信号必记；高分记；其余低分闲谈不记（原文仍在对话里，
/// 只是不进记忆/轨迹，不占上下文预算）。
pub fn worth_remembering(text: &str, role: &str, score: i64, breakthrough: bool) -> bool {
    // 整条都是纯提问/假设/废话：强信号/高分也不沉淀
    // （问题与假设不是事实，强信号词在问句里不算断言）
    let sentences = crate::text::split_sentences(text);
    if !sentences.is_empty() && sentences.iter().all(|s| is_filler_sentence(s)) {
        return false;
    }
    // 强信号只看有信息量的句子：假设句里的预算/改为不许
    // 把同条的闲谈句抬进记忆
    let informative = crate::text::informative_sentences(text);
    let eff: String = if informative.is_empty() {
        text.to_string()
    } else {
        informative.concat()
    };
    if breakthrough || has_strong_signal(&eff) {
        return true;
    }
    // 精简门（2026-12-25）：42→52，无强信号的中等分闲谈/
    // 复述不建节点；强信号/突破/用户数字日期事实仍留。
    if score >= 52 {
        return true;
    }
    // 用户亲口说的带数字/日期事实，哪怕分不高也留（个人事实）
    role == "user" && score >= 46 && (has_number_fact(&eff) || contains_any(&eff, DATE_WORDS))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filler_sentences_filtered() {
        for s in [
            "好的。", "哈哈哈", "嗯嗯嗯", "雪梨早上好呀", "希望对你有帮助。",
            "如有问题随时问我。", "你觉得这个怎么样？", "今天天气不错大家聊聊。",
            "谢谢啦！", "让我想想。",
        ] {
            assert!(is_filler_sentence(s), "应判废话：{s}");
        }
        for s in [
            "决定预算定为三千元。", "负责人是陈晓峰。", "不要把密钥写进仓库。",
            "下周五截止提交。", "根因找到了，验证通过。",
        ] {
            assert!(!is_filler_sentence(s), "不应判废话：{s}");
        }
    }

    #[test]
    fn worth_gate_drops_chatter_keeps_facts() {
        assert!(!worth_remembering("今天下午随便逛了逛商场看看衣服。", "user", 35, false));
        assert!(!worth_remembering("你觉得呢？", "user", 30, false));
        assert!(worth_remembering("负责人是陈晓峰", "user", 25, false));
        assert!(worth_remembering("预算定为三千元，下周五截止。", "user", 40, false));
        assert!(worth_remembering("根因终于找到。", "assistant", 30, true));
        assert!(worth_remembering("长篇分析得出的关键结论在此。", "assistant", 60, false));
    }

    #[test]
    fn priority_tiers() {
        assert_eq!(priority_of("TAG 突破点", 50, ""), Priority::P0);
        assert_eq!(priority_of("RAG 语义点", 85, ""), Priority::P0);
        assert_eq!(priority_of("TAG 关键点", 55, ""), Priority::P1);
        assert_eq!(priority_of("RAG 语义点", 45, ""), Priority::P2);
        assert_eq!(priority_of("RAG 语义点", 30, ""), Priority::P3);
        assert!(Priority::P0.rank() < Priority::P3.rank());
    }
}
