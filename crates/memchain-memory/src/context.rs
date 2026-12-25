//! 上下文打包：窗口压力大时按优先级丢弃/压缩早期对话，提高利用率。
//!
//! 口径：预算内原样保留（保真）；超预算时最近对话原文保留，早期
//! 对话只留提炼摘要（废话/低价值直接丢弃），仍超则先丢最旧摘要。
//! 最后一条（当前问题）永不压缩。原文始终留在对话记录里，这里
//! 动的只是发给模型的窗口形态。

use crate::priority::{has_strong_signal, is_filler_sentence};
use crate::extract::entity_keys;
use crate::text::{split_sentences, summarize_node};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryTurn {
    pub role: String,
    pub text: String,
}

fn chars(s: &str) -> usize {
    s.chars().count()
}

/// 续聊/指代查询判定：那个/它/刚才/继续…，或短省略问句
/// （预算呢？负责人是谁？）本身不带主体，单独检索召不回。
pub fn is_continuation_query(query: &str) -> bool {
    let q = query.trim();
    if q.is_empty() {
        return false;
    }
    const MARKERS: &[&str] = &[
        "那个", "这个", "刚才", "上面", "前面", "之前说的", "上次说的",
        "继续", "接着", "然后呢", "它", "他", "她", "该项目", "该计划",
        "怎么样了", "进展呢", "后来呢",
    ];
    if MARKERS.iter().any(|m| q.contains(m)) {
        return true;
    }
    // 短省略问句：无实体专名、带疑问尾巴（预算呢/地点在哪）
    let chars = q.chars().count();
    chars <= 12
        && entity_keys(q).is_empty()
        && (q.ends_with('呢') || q.ends_with('吗') || q.ends_with('？')
            || q.ends_with('?') || q.contains("是谁") || q.contains("在哪")
            || q.contains("多少") || q.contains("什么时候"))
}

/// 续聊指代查询扩展：把最近轮次的锚点（实体专名优先，
/// 无实体时最近一条用户句）拼进检索查询，"那个预算呢"
/// 才能召回青岚计划的预算节点。非续聊查询原样返回，
/// 查询已带实体时不重复拼。
pub fn expand_continuation_query(query: &str, recent: &[HistoryTurn]) -> String {
    let q = query.trim();
    if q.is_empty() || recent.is_empty() || !is_continuation_query(q) {
        return query.to_string();
    }
    if !entity_keys(q).is_empty() {
        return query.to_string();
    }
    // 锚点实体：最近轮次优先，至多 3 个
    let mut anchors: Vec<String> = Vec::new();
    for turn in recent.iter().rev().take(6) {
        for e in entity_keys(&turn.text) {
            if !anchors.contains(&e) && !q.contains(&e) {
                anchors.push(e);
            }
        }
        if anchors.len() >= 3 {
            break;
        }
    }
    anchors.truncate(3);
    if !anchors.is_empty() {
        return format!("{} {}", anchors.join(" "), q);
    }
    // 无实体锚点：拼最近一条有信息量的用户句（截断防噪声）
    for turn in recent.iter().rev().take(6) {
        if turn.role != "user" {
            continue;
        }
        let text = turn.text.trim();
        if text.is_empty() || text == q {
            continue;
        }
        let anchor: String = split_sentences(text)
            .into_iter()
            .filter(|sent| !is_filler_sentence(sent))
            .last()
            .unwrap_or_else(|| text.chars().take(60).collect())
            .chars()
            .take(60)
            .collect();
        if !anchor.is_empty() {
            return format!("{anchor} {q}");
        }
    }
    query.to_string()
}

/// 把历史对话打包进 `budget_chars` 字预算（约等于 token 上限口径）。
pub fn pack_history(turns: &[HistoryTurn], budget_chars: usize) -> Vec<HistoryTurn> {
    let total: usize = turns.iter().map(|t| chars(&t.text)).sum();
    if total <= budget_chars || turns.len() <= 1 {
        return turns.to_vec();
    }
    let last = turns.len() - 1;
    // 最近原文区：从末尾往前占预算 60%（至少保留最后一条全文）
    let recent_budget = budget_chars * 3 / 5;
    let mut recent_from = last;
    let mut used = chars(&turns[last].text);
    while recent_from > 0 {
        let prev = chars(&turns[recent_from - 1].text);
        if used + prev > recent_budget && recent_from < last {
            break;
        }
        // 紧邻上一条哪怕超一点也保留，避免问答断裂（但不能无限撑）
        if used + prev > budget_chars {
            break;
        }
        used += prev;
        recent_from -= 1;
        if used >= recent_budget {
            break;
        }
    }
    // 早期区：只留提炼摘要，废话/低价值丢弃。
    // 优先级标记：P0 决定（定版/拍板/必须/不要/纠正/突破）
    // 压力下不先丢，丢弃顺序低优先在前、同级最旧在前。
    let is_p0 = |text: &str| {
        crate::contains_any(
            text,
            &["决定", "定版", "拍板", "以此为准", "必须", "不要", "不能",
              "禁止", "规则", "纠正", "更正", "突破", "根因", "记住"],
        )
    };
    let mut early: Vec<(bool, usize, HistoryTurn)> = Vec::new();
    for (seq, t) in turns[..recent_from].iter().enumerate() {
        if split_sentences(&t.text)
            .iter()
            .all(|s| is_filler_sentence(s))
        {
            continue;
        }
        let sum = summarize_node(&t.text, &t.role);
        if sum.score < 42 && !sum.breakthrough && !has_strong_signal(&t.text) {
            continue;
        }
        let body: String = sum.body.chars().take(180).collect();
        early.push((
            is_p0(&t.text) || sum.breakthrough,
            seq,
            HistoryTurn {
                role: t.role.clone(),
                text: format!("（早期摘要）{body}"),
            },
        ));
    }
    // 仍超预算：先丢低优先最旧摘要（P0 最后），再压缩原文
    let mut recent: Vec<HistoryTurn> = turns[recent_from..].to_vec();
    let total_now = |e: &[(bool, usize, HistoryTurn)], r: &[HistoryTurn]| -> usize {
        e.iter().map(|(_, _, t)| chars(&t.text)).sum::<usize>()
            + r.iter().map(|t| chars(&t.text)).sum::<usize>()
    };
    while total_now(&early, &recent) > budget_chars && early.iter().any(|(p0, _, _)| !p0) {
        let victim = early
            .iter()
            .enumerate()
            .filter(|(_, (p0, _, _))| !p0)
            .min_by_key(|(_, (_, seq, _))| *seq)
            .map(|(i, _)| i)
            .unwrap();
        early.remove(victim);
    }
    while total_now(&early, &recent) > budget_chars && recent.len() > 1 {
        // 最旧的原文压成摘要；压完还超就整条丢弃（最后一条不动）
        let t = recent.remove(0);
        let sum = summarize_node(&t.text, &t.role);
        if sum.score >= 42 || sum.breakthrough || has_strong_signal(&t.text) {
            let body: String = sum.body.chars().take(180).collect();
            let seq = early.iter().map(|(_, s, _)| *s).max().unwrap_or(0) + 1;
            early.push((
                is_p0(&t.text) || sum.breakthrough,
                seq,
                HistoryTurn {
                    role: t.role,
                    text: format!("（早期摘要）{body}"),
                },
            ));
        }
        // 压缩出的低优先摘要同样先丢，P0 不先丢
        while total_now(&early, &recent) > budget_chars
            && early.iter().any(|(p0, _, _)| !p0)
        {
            let victim = early
                .iter()
                .enumerate()
                .filter(|(_, (p0, _, _))| !p0)
                .min_by_key(|(_, (_, seq, _))| *seq)
                .map(|(i, _)| i)
                .unwrap();
            early.remove(victim);
        }
    }
    // 只剩 P0 仍超：先截断 P0 摘要保决定句，不整条丢
    while total_now(&early, &recent) > budget_chars {
        let Some((idx, _)) = early
            .iter()
            .enumerate()
            .max_by_key(|(_, (_, _, t))| chars(&t.text))
        else {
            break;
        };
        let cur = chars(&early[idx].2.text);
        if cur <= 48 {
            break;
        }
        let over = total_now(&early, &recent) - budget_chars;
        let keep = cur.saturating_sub(over).max(48);
        early[idx].2.text = early[idx].2.text.chars().take(keep).collect();
        if keep >= cur {
            break;
        }
    }
    early.sort_by_key(|(_, seq, _)| *seq);
    let mut out: Vec<HistoryTurn> = early.into_iter().map(|(_, _, t)| t).collect();
    out.extend(recent);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(role: &str, text: String) -> HistoryTurn {
        HistoryTurn { role: role.into(), text }
    }

    #[test]
    fn under_budget_keeps_original() {
        let turns = vec![turn("user", "你好".into()), turn("assistant", "好的".into())];
        assert_eq!(pack_history(&turns, 1000), turns);
    }

    #[test]
    fn over_budget_drops_filler_and_summarizes_early() {
        let mut turns = vec![
            turn("user", "哈哈好的谢谢啦。".into()),
            turn("user", format!("决定预算定为三千五百元，负责人陈晓峰，下周五截止。{}", "细节说明。".repeat(200))),
            turn("assistant", "随便聊聊天气不错。".repeat(100)),
        ];
        for i in 0..6 {
            turns.push(turn(if i % 2 == 0 { "user" } else { "assistant" },
                format!("最近对话第{i}条{}", "内容".repeat(100))));
        }
        turns.push(turn("user", "当前问题：预算是多少？".into()));
        let packed = pack_history(&turns, 2000);
        let total: usize = packed.iter().map(|t| t.text.chars().count()).sum();
        assert!(total <= 2000, "total={total} packed={packed:?}");
        assert_eq!(packed.last().unwrap().text, "当前问题：预算是多少？");
        assert!(packed.iter().any(|t| t.text.contains("预算定为三千五百元")),
            "早期关键事实应以摘要保留：{packed:?}");
        assert!(!packed.iter().any(|t| t.text.contains("哈哈好的")),
            "废话应丢弃：{packed:?}");
    }

    #[test]
    fn last_turn_never_compressed() {
        let big = "问".repeat(5000);
        let turns = vec![turn("user", "旧".repeat(5000)), turn("user", big.clone())];
        let packed = pack_history(&turns, 1000);
        assert_eq!(packed.last().unwrap().text, big);
    }
}

/// 引用块解析（引用篮/选区引用协议）：`【引用：来源】\n正文`
/// 逐块拆出，块外文本为用户提问。`【引用：用途说明】` 是
/// 拼装说明不是引用内容，跳过。无引用块时 ask=原文。
pub fn split_quote_blocks(text: &str) -> (String, Vec<String>) {
    let mut ask_parts: Vec<String> = Vec::new();
    let mut quotes: Vec<String> = Vec::new();
    let mut rest = text;
    loop {
        let Some(start) = rest.find("【引用：") else {
            ask_parts.push(rest.to_string());
            break;
        };
        ask_parts.push(rest[..start].to_string());
        let after = &rest[start + "【引用：".len()..];
        let Some(head_end) = after.find('】') else {
            ask_parts.push(rest[start..].to_string());
            break;
        };
        let head = &after[..head_end];
        let body_start = head_end + '】'.len_utf8();
        let body_and_rest = &after[body_start..];
        // 块正文到下一个引用/附件块或文末
        let next = ["\n【引用：", "\n【附件："]
            .iter()
            .filter_map(|m| body_and_rest.find(m))
            .min()
            .unwrap_or(body_and_rest.len());
        let body = body_and_rest[..next].trim();
        if head.trim() != "用途说明" && !body.is_empty() {
            quotes.push(body.to_string());
        }
        rest = &body_and_rest[next..];
        if rest.is_empty() {
            break;
        }
    }
    let ask = ask_parts.join("\n").trim().to_string();
    (if ask.is_empty() { text.trim().to_string() } else { ask }, quotes)
}

/// 引用定向检索 query：提问全文在前（主权重），引用文本
/// 单独截断参与（每条 ≤400 字、总 ≤1200 字），长引用不
/// 淹没提问；无引用时原样返回。返回 (query, 引用条数)。
pub fn quote_aware_query(content: &str) -> (String, usize) {
    let (ask, quotes) = split_quote_blocks(content);
    if quotes.is_empty() {
        return (content.to_string(), 0);
    }
    let ask_q: String = ask.chars().take(800).collect();
    let mut budget = 1200usize;
    let mut parts: Vec<String> = vec![ask_q];
    for q in &quotes {
        if budget == 0 {
            break;
        }
        let take = budget.min(400);
        let piece: String = q.chars().take(take).collect();
        budget -= piece.chars().count();
        parts.push(piece);
    }
    (parts.join("\n"), quotes.len())
}

/// 命中是否与引用相关：标题+正文与引用文本共享 ≥3 个
/// 不同中文二元组（或共享实体专名），注入时标注用。
pub fn quote_related(title: &str, body: &str, quotes: &[String]) -> bool {
    if quotes.is_empty() {
        return false;
    }
    let bigrams = |t: &str| -> std::collections::HashSet<String> {
        let zh: Vec<char> = t
            .chars()
            .filter(|c| ('\u{4e00}'..='\u{9fff}').contains(c))
            .collect();
        zh.windows(2).map(|w| w.iter().collect()).collect()
    };
    let hit = bigrams(&format!("{title}{body}"));
    quotes.iter().any(|q| {
        let qb = bigrams(q);
        qb.iter().filter(|b| hit.contains(*b)).count() >= 3
            || entity_keys(q)
                .iter()
                .any(|e| title.contains(e.as_str()) || body.contains(e.as_str()))
    })
}
