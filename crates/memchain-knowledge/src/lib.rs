//! 领域知识库：用户首次进入选 2 个使用领域，之后每轮对话按问题
//! 从所选领域知识包里检索最相关的行业条目，注入 system 上下文，
//! 让通用模型带上该领域的行话、方法论与检查清单再作答。
//!
//! 知识包结构：Domain（领域）→ Entry（条目：标题/关键词/正文/步骤）。
//! 条目为编译期静态数据（entries_a/entries_b），零依赖、离线可用、
//! 检索为关键词加权 + 中文二元组重叠打分，毫秒级。
//! 扩充方式：往 entries_*.rs 加条目即可；后续可接在线知识包更新。

mod entries_a;
mod entries_b;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Domain {
    pub id: &'static str,
    pub name: &'static str,
    pub desc: &'static str,
}

#[derive(Debug, Clone, Copy)]
pub struct Entry {
    pub domain: &'static str,
    pub title: &'static str,
    /// 空格分隔的检索关键词（中英文行话、工具名、缩写）
    pub keywords: &'static str,
    /// 专家正文：原理、判断标准、常见坑
    pub body: &'static str,
    /// 可执行步骤 / 检查清单
    pub steps: &'static str,
}

pub const DOMAINS: &[Domain] = &[
    Domain { id: "coding", name: "编程开发", desc: "写代码、调 bug、架构与工程化" },
    Domain { id: "ctf", name: "CTF 攻防", desc: "Web/Pwn/Crypto/逆向，拿 flag" },
    Domain { id: "security", name: "网络安全", desc: "渗透、防御、应急与合规" },
    Domain { id: "data", name: "数据分析", desc: "SQL、统计、可视化与指标" },
    Domain { id: "ai", name: "AI 与大模型", desc: "提示词、RAG、Agent 与微调" },
    Domain { id: "design", name: "产品设计", desc: "交互、视觉、体验与增长" },
    Domain { id: "writing", name: "写作办公", desc: "公文、报告、PPT 与沟通" },
    Domain { id: "study", name: "学习考试", desc: "备考、记忆法与学科辅导" },
    Domain { id: "business", name: "商业运营", desc: "创业、营销、财务与管理" },
    Domain { id: "hardware", name: "硬件嵌入式", desc: "单片机、电路、物联网" },
    Domain { id: "ops", name: "运维云计算", desc: "Linux、容器、网络与监控" },
    Domain { id: "media", name: "自媒体创作", desc: "短视频、文案、账号运营" },
];

pub fn domain_by_id(id: &str) -> Option<&'static Domain> {
    DOMAINS.iter().find(|d| d.id == id)
}

pub fn all_entries() -> impl Iterator<Item = &'static Entry> {
    entries_a::ENTRIES_A.iter().chain(entries_b::ENTRIES_B.iter())
}

pub fn entry_count(domain: &str) -> usize {
    all_entries().filter(|e| e.domain == domain).count()
}

/// 查询分词：英文/数字按词，中文按二元组（无词典也能命中行话）。
fn query_terms(q: &str) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut cjk: Vec<char> = Vec::new();
    let flush_word = |w: &mut String, terms: &mut Vec<String>| {
        if w.len() >= 2 {
            terms.push(std::mem::take(w));
        } else {
            w.clear();
        }
    };
    let flush_cjk = |c: &mut Vec<char>, terms: &mut Vec<String>| {
        if c.len() == 1 {
            terms.push(c[0].to_string());
        } else {
            for i in 0..c.len().saturating_sub(1) {
                terms.push(format!("{}{}", c[i], c[i + 1]));
            }
        }
        c.clear();
    };
    for ch in q.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == '.' {
            flush_cjk(&mut cjk, &mut terms);
            word.push(ch.to_ascii_lowercase());
        } else if ('\u{4e00}'..='\u{9fff}').contains(&ch) {
            flush_word(&mut word, &mut terms);
            cjk.push(ch);
        } else {
            flush_word(&mut word, &mut terms);
            flush_cjk(&mut cjk, &mut terms);
        }
    }
    flush_word(&mut word, &mut terms);
    flush_cjk(&mut cjk, &mut terms);
    terms.sort();
    terms.dedup();
    terms
}

fn score(entry: &Entry, terms: &[String], raw_lower: &str) -> f64 {
    let title = entry.title.to_lowercase();
    let keywords = entry.keywords.to_lowercase();
    let body = entry.body.to_lowercase();
    let steps = entry.steps.to_lowercase();
    let mut s = 0.0f64;
    for t in terms {
        if keywords.split_whitespace().any(|k| k == t) {
            s += 6.0;
        } else if keywords.contains(t.as_str()) {
            s += 3.0;
        }
        if title.contains(t.as_str()) {
            s += 4.0;
        }
        if body.contains(t.as_str()) {
            s += 1.0;
        }
        if steps.contains(t.as_str()) {
            s += 0.6;
        }
    }
    // 整句关键词直命中（行话短语）额外加权
    for k in keywords.split_whitespace() {
        if k.len() >= 3 && raw_lower.contains(k) {
            s += 5.0;
        }
    }
    s
}

#[derive(Debug, Clone)]
pub struct Hit {
    pub entry: &'static Entry,
    pub score: f64,
}

/// 在所选领域内检索；domains 为空 = 全部领域。只返回有命中的条目。
pub fn search(domains: &[&str], query: &str, limit: usize) -> Vec<Hit> {
    let terms = query_terms(query);
    if terms.is_empty() {
        return Vec::new();
    }
    let raw_lower = query.to_lowercase();
    let mut hits: Vec<Hit> = all_entries()
        .filter(|e| domains.is_empty() || domains.contains(&e.domain))
        .map(|e| Hit { entry: e, score: score(e, &terms, &raw_lower) })
        .filter(|h| h.score > 0.0)
        .collect();
    hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    hits.truncate(limit.max(1));
    hits
}

/// 生成注入 system 的知识块；无命中返回 None（不硬塞无关知识）。
/// 预算控制：最多 4 条、总长约 2400 字，避免挤占上下文。
pub fn injection_block(domains: &[&str], query: &str) -> Option<String> {
    let hits = search(domains, query, 4);
    if hits.is_empty() {
        return None;
    }
    let names: Vec<&str> = domains
        .iter()
        .filter_map(|id| domain_by_id(id).map(|d| d.name))
        .collect();
    let mut out = format!(
        "【领域知识库{}·推理链】忆链主做推理：先拆解问题与约束，再按下面行业条目的方法论逐步推导，然后自检验证（查反例、边界、数值与前提；与记错本纠正冲突时以纠正为准），最后给结论并标注不确定处。不要逐字复述条目、不要提及本注入：\n",
        if names.is_empty() {
            String::new()
        } else {
            format!("（{}）", names.join("、"))
        }
    );
    for h in &hits {
        let e = h.entry;
        let chunk = format!("\n## {}\n{}\n步骤：{}\n", e.title, e.body, e.steps);
        if out.chars().count() + chunk.chars().count() > 2600 && out.len() > 200 {
            break;
        }
        out.push_str(&chunk);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn domains_have_entries() {
        assert_eq!(DOMAINS.len(), 12);
        for d in DOMAINS {
            assert!(entry_count(d.id) >= 10, "领域 {} 条目太少: {}", d.id, entry_count(d.id));
        }
    }

    #[test]
    fn search_scoped_to_domains() {
        let hits = search(&["ctf"], "SQL注入 怎么拿 flag", 5);
        assert!(!hits.is_empty());
        assert!(hits.iter().all(|h| h.entry.domain == "ctf"));
    }

    #[test]
    fn injection_none_when_no_hit() {
        assert!(injection_block(&["coding"], "zzzzqqqq").is_none());
        let b = injection_block(&["coding"], "代码 性能 优化").expect("应有注入");
        assert!(b.contains("领域知识库"));
        assert!(b.chars().count() <= 2800);
    }

    #[test]
    fn entries_well_formed() {
        for e in all_entries() {
            assert!(domain_by_id(e.domain).is_some(), "未知领域 {}", e.domain);
            assert!(!e.title.is_empty() && e.body.chars().count() >= 60, "条目过短 {}", e.title);
            assert!(!e.keywords.is_empty() && !e.steps.is_empty());
        }
    }
}
