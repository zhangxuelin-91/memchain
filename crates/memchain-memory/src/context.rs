//! 上下文打包：窗口压力大时按优先级丢弃/压缩早期对话，提高利用率。
//!
//! 口径：预算内原样保留（保真）；超预算时最近对话原文保留，早期
//! 对话只留提炼摘要（废话/低价值直接丢弃），仍超则先丢最旧摘要。
//! 最后一条（当前问题）永不压缩。原文始终留在对话记录里，这里
//! 动的只是发给模型的窗口形态。

use crate::priority::{has_strong_signal, is_filler_sentence};
use crate::text::{split_sentences, summarize_node};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryTurn {
    pub role: String,
    pub text: String,
}

fn chars(s: &str) -> usize {
    s.chars().count()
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
    // 早期区：只留提炼摘要，废话/低价值丢弃
    let mut early: Vec<HistoryTurn> = Vec::new();
    for t in &turns[..recent_from] {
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
        early.push(HistoryTurn {
            role: t.role.clone(),
            text: format!("（早期摘要）{body}"),
        });
    }
    // 仍超预算：先丢最旧摘要，再截断次新原文为摘要
    let mut recent: Vec<HistoryTurn> = turns[recent_from..].to_vec();
    let total_now = |e: &[HistoryTurn], r: &[HistoryTurn]| -> usize {
        e.iter().chain(r.iter()).map(|t| chars(&t.text)).sum()
    };
    while total_now(&early, &recent) > budget_chars && !early.is_empty() {
        early.remove(0);
    }
    while total_now(&early, &recent) > budget_chars && recent.len() > 1 {
        // 最旧的原文压成摘要；压完还超就整条丢弃（最后一条不动）
        let t = recent.remove(0);
        let sum = summarize_node(&t.text, &t.role);
        if sum.score >= 42 || sum.breakthrough || has_strong_signal(&t.text) {
            let body: String = sum.body.chars().take(180).collect();
            early.push(HistoryTurn {
                role: t.role,
                text: format!("（早期摘要）{body}"),
            });
        }
    }
    early.extend(recent);
    early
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
