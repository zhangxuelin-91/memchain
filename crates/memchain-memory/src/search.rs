//! 混合检索 + 记错本：对应 sidecar 的 corpusOf / searchMemory /
//! applyMistakes / mistakeSignals。打分分量与权重逐项对齐 JS：
//! BM25（字段加权）+ 精确子串 + 值约束 + 实体-属性结构 + 本地向量 +
//! TAG 温和加成 + 草案/子主体/期次让位 + 时序取代 + 因果链扩张，
//! 最后记错本拦截/纠正优先。

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use crate::doc::{doc_entry_cached, AttrValue, DocEntry};
use crate::query::{
    canon_attr_group, has_draft_marker, has_phase_suffix, has_subunit_suffix,
    in_syn_table, parse_query,
};
use crate::text::{cosine, embed_local, norm_text, tokenize};
use crate::{contains_any, is_js_space, js_len, round3};

/// 记忆节点（与 sidecar DB `nodes` 行 / JS 对象契约一致：
/// tags/sem_keys 是 JSON 数组字符串，parent 可空，created 为毫秒时间戳）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Node {
    pub id: String,
    pub session_id: String,
    pub title: String,
    pub body: String,
    pub kind: String,
    pub tags: String,
    pub sem_keys: String,
    pub score: f64,
    pub layer: String,
    pub parent: Option<String>,
    pub created: i64,
}

impl Node {
    pub fn new(id: &str, body: &str) -> Self {
        Node {
            id: id.to_string(),
            body: body.to_string(),
            kind: "RAG 语义点".to_string(),
            tags: "[]".to_string(),
            sem_keys: "[]".to_string(),
            layer: "L1".to_string(),
            ..Node::default()
        }
    }
}

/// 记错本条目（与 DB `mistakes` 行一致）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Mistake {
    pub id: String,
    pub node_id: Option<String>,
    pub session_id: Option<String>,
    pub wrong: String,
    pub correct: String,
    pub source: String,
    pub created: i64,
}

/// 纠正/拦截标注（JS `correction` / `mistakeBlocked`；
/// mistakeBlocked 无 source，序列化时省略）。
#[derive(Debug, Clone, PartialEq)]
pub struct Correction {
    pub wrong: String,
    pub correct: String,
    pub source: Option<String>,
}

/// 检索命中（JS 返回对象 = 节点字段展开 + rank/bm25/vec/vecSrc
/// 及可选 temporal/chainHop/correction/mistakeBlocked）。
#[derive(Debug, Clone, PartialEq)]
pub struct SearchHit {
    pub node: Node,
    pub rank: f64,
    pub bm25: f64,
    pub vec: f64,
    pub vec_src: String,
    pub temporal: Option<String>,
    /// 本节点已失效的事实属性（事实级失效，审计 0.4.18）：
    /// 多事实节点任一事实落败只列该属性，整节点 temporal
    /// 仍可为 None/latest；全部事实失效才 temporal=superseded。
    /// 渲染为「其中X已被新版取代」。
    pub superseded_facts: Vec<String>,
    pub chain_hop: Option<i64>,
    pub correction: Option<Correction>,
    pub mistake_blocked: Option<Correction>,
    /// 图邻居召回的锚点节点 id（解释为什么关联；直接命中为空）
    pub anchor_id: Option<String>,
    /// 与锚点共享的意图键（图邻居解释链；直接命中为空）
    pub shared_keys: Vec<String>,
}

impl SearchHit {
    fn bare(node: Node, rank: f64, bm25: f64, vec: f64, vec_src: &str) -> Self {
        SearchHit {
            node,
            rank,
            bm25,
            vec,
            vec_src: vec_src.to_string(),
            temporal: None,
            superseded_facts: Vec::new(),
            chain_hop: None,
            correction: None,
            mistake_blocked: None,
            anchor_id: None,
            shared_keys: Vec::new(),
        }
    }
}

/// 检索模式：hybrid 混合打分；bm25 纯 BM25 基线（旧版分词与打分对照）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchMode {
    Hybrid,
    Bm25,
}

impl SearchMode {
    /// JS 口径：只有字面 "bm25" 是基线模式，其余一律 hybrid。
    pub fn parse(s: &str) -> Self {
        if s == "bm25" {
            SearchMode::Bm25
        } else {
            SearchMode::Hybrid
        }
    }
}

/// 检索选项。boosts/prefetch_ids 是 JS 进程内 SLC 状态的显式传入：
/// boosts 为 nodeId → 当前加成乘子（hybrid 打分末尾乘入，bm25 模式只看
/// 是否在 boosts/prefetch 中，命中乘 1.15，与 JS 一致）。
/// 远程 embedding 向量（调用方调厂商 /embeddings 后注入；
/// 向量须已 L2 归一化，cosine 按点积算）。有远程向量时
/// hybrid 向量融合改用它、命中 vec_src="remote"，缺失的
/// 节点逐个回落本地哈希向量。
#[derive(Debug, Clone, Default)]
pub struct RemoteVectors {
    pub query: Vec<f64>,
    pub nodes: HashMap<String, Vec<f64>>,
}

#[derive(Debug, Clone, Default)]
pub struct SearchOptions {
    pub mode: SearchMode,
    /// 记错本作用域过滤（None = 全局；节点本身应由调用方先按作用域筛好）。
    pub session_ids: Option<HashSet<String>>,
    pub boosts: HashMap<String, f64>,
    pub prefetch_ids: HashSet<String>,
    /// 远程 embedding 向量（None = 纯本地哈希向量）。
    pub remote: Option<RemoteVectors>,
}

impl Default for SearchMode {
    fn default() -> Self {
        SearchMode::Hybrid
    }
}

/// JS limit 口径：非有限数 → 8，否则钳制 0..=200 并向下取整。
pub fn clamp_limit(limit: f64) -> usize {
    if limit.is_finite() {
        limit.floor().clamp(0.0, 200.0) as usize
    } else {
        8
    }
}

#[derive(Clone)]
struct CohortItem {
    id: String,
    /// 规范化后的值（canon_value）：同值异写不算冲突。
    value: String,
    created: i64,
    /// 问句/草案/假设/暂定等未确认表述：不许取代已确认值。
    tentative: bool,
    /// 硬未确认（问句/假设）：不是事实，不计入事实级失效账。
    hard_tentative: bool,
    /// 正文带更新表述（改为/以此为准…）：同毫秒批量提炼时
    /// created 分不出新旧，更新版靠它胜出。
    update_marker: bool,
    /// 传入序（节点序*1000+句内对序）：同毫秒平述更新无
    /// 更新标记时靠传入序/句序定新旧，后者胜出。
    seq: usize,
}

/// 主体类别：同类别名才合并（青岚计划/青岚项目同组），
/// 跨类别不合并（青岚系统/青岚计划是不同主体，旧版剥后缀
/// 全归词干同组互相取代，审计 0.4.17）。
fn subject_class(subject: &str) -> Option<(&'static str, &str)> {
    for (class, suffixes) in [
        ("项", &["计划", "项目", "工程", "课题", "行动"][..]),
        ("系", &["系统", "平台"][..]),
        ("案", &["方案"][..]),
    ] {
        for suf in suffixes {
            if let Some(stem) = subject.strip_suffix(suf) {
                if js_len(stem) >= 2 {
                    return Some((class, stem));
                }
            }
        }
    }
    None
}

/// 主体词干（查询匹配/展示用，可截断；分组键不用它）。
fn subject_stem(subject: &str) -> &str {
    match subject_class(subject.trim()) {
        Some((_, stem)) => stem,
        None => subject.trim(),
    }
}

/// 主体分组键：类别 + 词干展示 + 全串哈希。长主体只差头部
/// 时哈希不同不撞组；同类别名（计划/项目）词干同则同键——
/// 哈希取词干而非全串，否则别名不合并。无类别主体用全串。
fn subject_group_key(subject: &str) -> String {
    let s = subject.trim();
    let (class, stem) = match subject_class(s) {
        Some((c, stem)) => (c, stem),
        None => ("", s),
    };
    let mut h: u64 = 0xcbf29ce484222325;
    for b in stem.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    let display: String = stem.chars().take(12).collect();
    format!("{class}:{display}#{h:016x}")
}

/// 两主体是否可为同一主体：分组键同，或一方是裸词干
/// （青岚 vs 青岚计划）；跨类别全称（青岚系统 vs 青岚计划）否。
fn subjects_compatible(a: &str, b: &str) -> bool {
    if subject_group_key(a) == subject_group_key(b) {
        return true;
    }
    let (ca, cb) = (subject_class(a.trim()), subject_class(b.trim()));
    match (ca, cb) {
        (None, Some((_, stem))) => a.trim() == stem,
        (Some((_, stem)), None) => b.trim() == stem,
        _ => false,
    }
}

struct Corpus {
    entries: Vec<Arc<DocEntry>>,
    df: HashMap<String, usize>,
    df_legacy: HashMap<String, usize>,
    avg_len: f64,
    avg_len_legacy: f64,
    /// 时序冲突分组：subject|attr -> 同一事实的新旧版本列表。
    cohorts: HashMap<String, Vec<CohortItem>>,
    /// 裸词干 -> 类别分组键集（裸主体归组解析，build/查共用）。
    stem_groups: HashMap<String, HashSet<String>>,
    /// 节点 -> 事实键集（subject|attr，硬未确认对不计）：
    /// 事实级失效判定（全部失效才整节点 superseded）。
    node_fact_keys: HashMap<String, Vec<String>>,
    by_id: HashMap<String, usize>,
    children_of: HashMap<String, Vec<String>>,
}

/// 查询是否提到该主体：全称命中，或裸词干命中；词干后带
/// 异类别后缀（问青岚系统）不算提到青岚计划。
fn query_mentions_subject(clean: &str, subject: &str) -> bool {
    if clean.contains(subject) {
        return true;
    }
    let stem = subject_stem(subject);
    if js_len(stem) < 2 || !clean.contains(stem) {
        return false;
    }
    let my_class = subject_class(subject.trim()).map(|(c, _)| c);
    for (at, _) in clean.match_indices(stem) {
        let after = &clean[at + stem.len()..];
        let mut matched_class = None;
        for suf in ["计划", "项目", "工程", "课题", "行动", "系统", "平台", "方案"] {
            if after.starts_with(suf) {
                matched_class = subject_class(&format!("{stem}{suf}")).map(|(c, _)| c);
                break;
            }
        }
        match (my_class, matched_class) {
            (_, None) => return true,          // 裸词干提及
            (None, Some(_)) => return true,    // 主体本身裸词干
            (Some(a), Some(b)) if a == b => return true,
            _ => {}
        }
    }
    false
}

fn resolve_subject_key_with(
    subject: &str,
    groups_by_stem: &HashMap<String, HashSet<String>>,
) -> String {
    if subject_class(subject.trim()).is_none() {
        if let Some(groups) = groups_by_stem.get(subject.trim()) {
            if groups.len() == 1 {
                return groups.iter().next().unwrap().clone();
            }
        }
    }
    subject_group_key(subject)
}

#[derive(Default)]
struct CohortData {
    cohorts: HashMap<String, Vec<CohortItem>>,
    stem_groups: HashMap<String, HashSet<String>>,
    node_fact_keys: HashMap<String, Vec<String>>,
}

/// 时序冲突分组构建（检索与 SLC/intent 失效判定共用同一口径）：
/// 无主体对该属性语料单主体时归入该主体组、多主体自成一组；
/// 裸词干主体同词干单类别组时并入、多类别自成一组不猜。
fn build_cohorts(nodes: &[&Node], pairs_list: &[&[AttrValue]]) -> CohortData {
    let mut cohorts: HashMap<String, Vec<CohortItem>> = HashMap::new();
    let mut subjectless: HashMap<String, Vec<CohortItem>> = HashMap::new();
    let mut subjects_by_attr: HashMap<String, HashSet<String>> = HashMap::new();
    let mut groups_by_stem: HashMap<String, HashSet<String>> = HashMap::new();
    let mut node_fact_keys: HashMap<String, Vec<String>> = HashMap::new();
    let push_fact_key = |node_fact_keys: &mut HashMap<String, Vec<String>>,
                             id: &str,
                             key: &str,
                             hard: bool| {
        if hard {
            return;
        }
        let keys = node_fact_keys.entry(id.to_string()).or_default();
        if !keys.iter().any(|k| k == key) {
            keys.push(key.to_string());
        }
    };
    for pairs in pairs_list {
        for p in *pairs {
            if subject_class(p.subject.trim()).is_some() {
                groups_by_stem
                    .entry(subject_stem(&p.subject).to_string())
                    .or_default()
                    .insert(subject_group_key(&p.subject));
            }
        }
    }
    for (node_idx, (n, pairs)) in nodes.iter().zip(pairs_list.iter()).enumerate() {
        // 标题定版断言豁免全节点软 tentative；正文定版只认
        // 本对子句（p.finalized），不跨子句豁免（审计 0.4.18）
        let title_finalized = crate::has_title_final_assertion(&n.title);
        for (pair_idx, p) in pairs.iter().enumerate() {
            let finalized = p.finalized || title_finalized;
            let item = CohortItem {
                id: n.id.clone(),
                value: crate::doc::canon_value(&p.value),
                created: n.created,
                tentative: p.hard_tentative
                    || (!finalized
                        && (p.tentative
                            || has_draft_marker(&p.subject)
                            || has_draft_marker(&n.title)
                            || has_draft_marker(&n.kind))),
                hard_tentative: p.hard_tentative,
                // 更新标记绑本对子句，不认整节点其它子句
                update_marker: p.update_marker,
                seq: node_idx * 1000 + pair_idx,
            };
            if p.subject.is_empty() || js_len(&p.subject) < 2 {
                subjectless
                    .entry(canon_attr_group(&p.attr).to_string())
                    .or_default()
                    .push(item);
                continue;
            }
            // 属性按窄同义归一分组：预算/经费同组，人数/规模、
            // 时间/日期、预算/费用异属性不并组互相取代。
            let subject = resolve_subject_key_with(&p.subject, &groups_by_stem);
            subjects_by_attr
                .entry(canon_attr_group(&p.attr).to_string())
                .or_default()
                .insert(subject.clone());
            let key = format!("{}|{}", subject, canon_attr_group(&p.attr));
            push_fact_key(&mut node_fact_keys, &n.id, &key, p.hard_tentative);
            cohorts.entry(key).or_default().push(item);
        }
    }
    for (attr, items) in subjectless {
        let key = match subjects_by_attr.get(&attr) {
            Some(subjects) if subjects.len() == 1 => {
                format!("{}|{}", subjects.iter().next().unwrap(), attr)
            }
            _ => format!("|{attr}"),
        };
        for item in &items {
            push_fact_key(&mut node_fact_keys, &item.id, &key, item.hard_tentative);
        }
        cohorts.entry(key).or_default().extend(items);
    }
    // 同毫秒平述更新靠传入序/句序定新旧，冲突组不因无时间差
    // 无更新标记就整组丢弃（旧版最新版不标 latest、旧版不降权）
    cohorts.retain(|_, list| {
        let values: HashSet<&str> = list.iter().map(|x| x.value.as_str()).collect();
        values.len() >= 2
    });
    CohortData {
        cohorts,
        stem_groups: groups_by_stem,
        node_fact_keys,
    }
}

fn build_corpus(nodes: &[Node], mode: SearchMode) -> Corpus {
    let entries: Vec<Arc<DocEntry>> = nodes.iter().map(doc_entry_cached).collect();
    let mut df: HashMap<String, usize> = HashMap::new();
    let mut df_legacy: HashMap<String, usize> = HashMap::new();
    let (mut len_sum, mut len_legacy_sum) = (0.0, 0.0);
    // 只建当前模式用得上的 df：hybrid 不碰 legacy、bm25 不碰 hybrid，
    // 旧版两张表每查全建 + 每词 clone key 是热查的固定浪费。
    for e in &entries {
        let (map, keys) = match mode {
            SearchMode::Hybrid => (&mut df, &e.tf),
            SearchMode::Bm25 => (&mut df_legacy, &e.tf_legacy),
        };
        for t in keys.keys() {
            match map.get_mut(t) {
                Some(v) => *v += 1,
                None => {
                    map.insert(t.clone(), 1);
                }
            }
        }
        len_sum += e.len;
        len_legacy_sum += e.len_legacy;
    }
    let cohort_data = if mode == SearchMode::Bm25 {
        CohortData::default()
    } else {
        let refs: Vec<&Node> = nodes.iter().collect();
        let pairs_list: Vec<&[AttrValue]> =
            entries.iter().map(|e| e.pairs.as_slice()).collect();
        build_cohorts(&refs, &pairs_list)
    };
    let (cohorts, groups_by_stem, node_fact_keys) = (
        cohort_data.cohorts,
        cohort_data.stem_groups,
        cohort_data.node_fact_keys,
    );
    // by_id/children_of 只有 hybrid 因果链扩张用，bm25 跳过
    let by_id: HashMap<String, usize> = if mode == SearchMode::Bm25 {
        HashMap::new()
    } else {
        nodes
            .iter()
            .enumerate()
            .map(|(i, n)| (n.id.clone(), i))
            .collect()
    };
    let mut children_of: HashMap<String, Vec<String>> = HashMap::new();
    for n in nodes {
        if let Some(parent) = &n.parent {
            if by_id.contains_key(parent) {
                children_of
                    .entry(parent.clone())
                    .or_default()
                    .push(n.id.clone());
            }
        }
    }
    for kids in children_of.values_mut() {
        kids.sort_by_key(|id| nodes[by_id[id]].created);
    }
    Corpus {
        avg_len: if entries.is_empty() {
            1.0
        } else {
            len_sum / entries.len() as f64
        },
        avg_len_legacy: if entries.is_empty() {
            1.0
        } else {
            len_legacy_sum / entries.len() as f64
        },
        entries,
        df,
        df_legacy,
        cohorts,
        stem_groups: groups_by_stem,
        node_fact_keys,
        by_id,
        children_of,
    }
}

/// 错误说法独有信号：错误句里有、纠正句里没有的值
/// （数字/英文词为强信号，中文二元组为弱信号）。
fn mistake_signals(m: &Mistake) -> (Vec<String>, Vec<String>) {
    fn vals(t: &str) -> Vec<String> {
        // /\d+(?:\.\d+)?|[a-zA-Z][a-zA-Z0-9_+-]{1,}/g，小写
        let chars: Vec<char> = t.chars().collect();
        let mut out = Vec::new();
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            if c.is_ascii_digit() {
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
                out.push(chars[start..i].iter().collect::<String>().to_lowercase());
            } else if c.is_ascii_alphabetic() {
                let start = i;
                i += 1;
                while i < chars.len()
                    && (chars[i].is_ascii_alphanumeric() || matches!(chars[i], '_' | '+' | '-'))
                {
                    i += 1;
                }
                if i - start >= 2 {
                    out.push(chars[start..i].iter().collect::<String>().to_lowercase());
                }
                // 单字母不匹配 {1,}，JS 正则在此位置失败后前进一格；
                // 上面已吞掉后续字符类，但单字母后必是非该类字符，等价。
            } else {
                i += 1;
            }
        }
        out
    }
    let wv: HashSet<String> = vals(&m.wrong).into_iter().collect();
    let cv: HashSet<String> = vals(&m.correct).into_iter().collect();
    let mut strong: Vec<String> = wv.difference(&cv).cloned().collect();
    // 实体/人名差异也是强信号（审计 0.4.12）：负责人是李四→
    // 陈晓峰 没有数字/英文，旧版只有弱二元组且要求 >=3 个，
    // 「负责人是李四吗」永不触发纠正。属性值对与实体键双路取差。
    let correct_pairs = crate::doc::extract_pairs(&m.correct);
    for wp in crate::doc::extract_pairs(&m.wrong) {
        let same_in_correct = correct_pairs.iter().any(|cp| {
            canon_attr_group(&cp.attr) == canon_attr_group(&wp.attr)
                && crate::doc::canon_value(&cp.value) == crate::doc::canon_value(&wp.value)
        });
        if !same_in_correct && js_len(&wp.value) >= 2 && !m.correct.contains(&wp.value)
            && !strong.contains(&wp.value) {
            strong.push(wp.value);
        }
    }
    let correct_entities: HashSet<String> =
        crate::extract::entity_keys(&m.correct).into_iter().collect();
    for e in crate::extract::entity_keys(&m.wrong) {
        if !correct_entities.contains(&e) && !m.correct.contains(&e)
            && !strong.contains(&e) {
            strong.push(e);
        }
    }
    let wt: HashSet<String> = tokenize(&m.wrong)
        .into_iter()
        .filter(|t| js_len(t) > 1)
        .collect();
    let ct: HashSet<String> = tokenize(&m.correct)
        .into_iter()
        .filter(|t| js_len(t) > 1)
        .collect();
    // 弱信号剔除虚词二元组（是李/人是）与已被强信号覆盖的
    const FUNC: &str = "是的了为在和与或就都也把被让给对从到之其这那吗呢吧啊呀哦嗯个们";
    let weak: Vec<String> = wt
        .difference(&ct)
        .filter(|t| !t.chars().any(|c| FUNC.contains(c)))
        .filter(|t| !strong.iter().any(|v| v.contains(t.as_str())))
        .cloned()
        .collect();
    (strong, weak)
}

/// 独有值在文本中逐字出现且边界干净：数字值不许嵌在更长的数字里
/// （错 2000 / 对 20000 时，问「20000 吗」不算命中错误说法，
/// 含 20000 的正确节点也不许被拦截——子串匹配曾双向误伤）。
fn contains_value(haystack: &str, value: &str) -> bool {
    if value.is_empty() {
        return false;
    }
    let edge_is_value_char = |edge: char, ch: char| {
        if edge.is_ascii_digit() {
            ch.is_ascii_digit() || ch == '.'
        } else if edge.is_ascii_alphabetic() {
            ch.is_ascii_alphanumeric() || matches!(ch, '_' | '+' | '-')
        } else {
            false
        }
    };
    let first = value.chars().next().unwrap();
    let last = value.chars().last().unwrap();
    let mut from = 0usize;
    while let Some(rel) = haystack[from..].find(value) {
        let at = from + rel;
        let before_ok = haystack[..at]
            .chars()
            .last()
            .map_or(true, |c| !edge_is_value_char(first, c));
        let after_ok = haystack[at + value.len()..]
            .chars()
            .next()
            .map_or(true, |c| !edge_is_value_char(last, c));
        if before_ok && after_ok {
            return true;
        }
        from = at + haystack[at..].chars().next().map_or(1, |c| c.len_utf8());
    }
    false
}

/// 检索时应用记错本：scored 已排序未截断；返回调整后的列表。
/// 查询命中错误说法时纠正节点优先并带 correction 标注；含错误内容的
/// 节点降权拦截并带 mistakeBlocked 标注。
pub fn apply_mistakes(
    q: &str,
    scored: Vec<SearchHit>,
    nodes: &[Node],
    mistakes: &[Mistake],
    session_ids: Option<&HashSet<String>>,
) -> Vec<SearchHit> {
    apply_mistakes_inner(q, scored, nodes, mistakes, session_ids, None)
}

/// limit 版（search_memory 热路径）：拦截扫描先覆盖可能进
/// 最终 TopK 的前段（max(limit*8,128)），首窗旧说法被拦截
/// 降权后窗外节点可能升进 TopK 时补扫下一窗，直到 TopK
/// 名额已被窗内更高分节点占满（截断漏拦，审计 0.4.18）。
/// 纠正节点定位/注入仍全表按 id 查。预计算：每条记错的
/// 信号/属性对/有效主体、每窗命中的归一正文/属性对只算一遍。
fn apply_mistakes_inner(
    q: &str,
    mut scored: Vec<SearchHit>,
    nodes: &[Node],
    mistakes: &[Mistake],
    session_ids: Option<&HashSet<String>>,
    limit: Option<usize>,
) -> Vec<SearchHit> {
    let node_by_id: HashMap<&str, &Node> = nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let all: Vec<&Mistake> = mistakes
        .iter()
        .filter(|m| match session_ids {
            None => true,
            Some(scope) => match &m.session_id {
                // 无会话归属但绑了节点的记错：节点不在本次作用域语料里
                // 就不许跨会话拦截别家节点（串会话）；无节点绑定的
                // 全局手动记错才全局生效。
                None => match &m.node_id {
                    None => true,
                    Some(nid) => node_by_id.contains_key(nid.as_str()),
                },
                Some(sid) => scope.contains(sid),
            },
        })
        .collect();
    if all.is_empty() {
        return scored;
    }
    // 有效主体（审计 0.4.18）：wrong 对无主体时依次从 correct
    // 同属性对、绑定 node_id 节点、session 语料主体唯一性继承；
    // 语料多主体不可判定时 ambiguous——不跨主体拦任何一家
    // （旧版 wp 无主体时守卫放行，白鹭同值被青岚记错误拦）。
    #[derive(Clone, Default)]
    struct PairSubjects {
        subjects: Vec<String>,
        ambiguous: bool,
    }
    let dedup_subjects = |subjects: Vec<String>| -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for s in subjects {
            if js_len(&s) >= 2
                && !out.iter().any(|o| subject_group_key(o) == subject_group_key(&s))
            {
                out.push(s);
            }
        }
        out
    };
    // session 语料属性对（仅无绑定无主体记错需要时才抽，走缓存；
    // 懒构建，带主体记错的热路径不付全语料抽对成本）
    let session_pairs: std::cell::RefCell<Option<Vec<(&Node, Vec<AttrValue>)>>> =
        std::cell::RefCell::new(None);
    let resolve_subjects = |pair: &AttrValue,
                            other_pairs: &[AttrValue],
                            m: &Mistake|
     -> PairSubjects {
        if js_len(&pair.subject) >= 2 {
            return PairSubjects {
                subjects: vec![pair.subject.clone()],
                ambiguous: false,
            };
        }
        // correct/wrong 另一侧同属性对带主体
        let from_other: Vec<String> = other_pairs
            .iter()
            .filter(|p| canon_attr_group(&p.attr) == canon_attr_group(&pair.attr))
            .map(|p| p.subject.clone())
            .collect();
        let from_other = dedup_subjects(from_other);
        if !from_other.is_empty() {
            return PairSubjects {
                subjects: from_other,
                ambiguous: false,
            };
        }
        // 绑定节点继承：同属性对主体优先（值与 correct 对得上
        // 的更优先），无同属性对时取绑定节点全部主体
        if let Some(bound) = m
            .node_id
            .as_ref()
            .and_then(|nid| node_by_id.get(nid.as_str()))
        {
            let bound_pairs = crate::doc::extract_pairs_cached(&bound.body);
            let correct_values: Vec<String> = other_pairs
                .iter()
                .filter(|p| canon_attr_group(&p.attr) == canon_attr_group(&pair.attr))
                .map(|p| crate::doc::canon_value(&p.value))
                .collect();
            let same_attr: Vec<&AttrValue> = bound_pairs
                .iter()
                .filter(|p| canon_attr_group(&p.attr) == canon_attr_group(&pair.attr))
                .collect();
            let value_matched: Vec<String> = same_attr
                .iter()
                .filter(|p| {
                    correct_values.contains(&crate::doc::canon_value(&p.value))
                        || crate::doc::canon_value(&p.value)
                            == crate::doc::canon_value(&pair.value)
                })
                .map(|p| p.subject.clone())
                .collect();
            let value_matched = dedup_subjects(value_matched);
            if !value_matched.is_empty() {
                return PairSubjects {
                    subjects: value_matched,
                    ambiguous: false,
                };
            }
            let same_attr_subjects =
                dedup_subjects(same_attr.iter().map(|p| p.subject.clone()).collect());
            if !same_attr_subjects.is_empty() {
                return PairSubjects {
                    subjects: same_attr_subjects,
                    ambiguous: false,
                };
            }
            let all_subjects =
                dedup_subjects(bound_pairs.iter().map(|p| p.subject.clone()).collect());
            if !all_subjects.is_empty() {
                return PairSubjects {
                    subjects: all_subjects,
                    ambiguous: false,
                };
            }
        }
        // 无绑定：session 语料同属性主体唯一性收窄
        let in_session = |n: &Node| match &m.session_id {
            Some(sid) => &n.session_id == sid,
            None => true,
        };
        {
            let mut slot = session_pairs.borrow_mut();
            if slot.is_none() {
                *slot = Some(
                    nodes
                        .iter()
                        .map(|n| (n, crate::doc::extract_pairs_cached(&n.body)))
                        .collect(),
                );
            }
        }
        let session_pairs = session_pairs.borrow();
        let session_pairs = session_pairs.as_ref().unwrap();
        let mut subjects: Vec<String> = session_pairs
            .iter()
            .filter(|(n, _)| in_session(n))
            .flat_map(|(_, pairs)| pairs.iter())
            .filter(|p| canon_attr_group(&p.attr) == canon_attr_group(&pair.attr))
            .map(|p| p.subject.clone())
            .collect();
        if subjects.is_empty() && m.session_id.is_some() {
            // 语料节点未带 session 归属时传入集即作用域语料
            subjects = session_pairs
                .iter()
                .flat_map(|(_, pairs)| pairs.iter())
                .filter(|p| canon_attr_group(&p.attr) == canon_attr_group(&pair.attr))
                .map(|p| p.subject.clone())
                .collect();
        }
        let subjects = dedup_subjects(subjects);
        // 兼容聚类（青岚 vs 青岚计划同簇）：单簇才收窄
        let mut clusters: Vec<Vec<String>> = Vec::new();
        for s in subjects {
            match clusters
                .iter_mut()
                .find(|c| c.iter().any(|o| subjects_compatible(o, &s)))
            {
                Some(c) => c.push(s),
                None => clusters.push(vec![s]),
            }
        }
        match clusters.len() {
            0 => PairSubjects::default(),
            1 => PairSubjects {
                subjects: clusters.into_iter().next().unwrap(),
                ambiguous: false,
            },
            _ => PairSubjects {
                subjects: Vec::new(),
                ambiguous: true,
            },
        }
    };
    struct MistakePrep {
        strong: Vec<String>,
        weak: Vec<String>,
        wrong_pairs: Vec<AttrValue>,
        correct_pairs: Vec<AttrValue>,
        wrong_subjects: Vec<PairSubjects>,
        correct_subjects: Vec<PairSubjects>,
        wrong_norm: String,
        correct_norm: String,
        wrong_head: String,
        wrong_toks: Vec<String>,
    }
    let preps: Vec<MistakePrep> = all
        .iter()
        .map(|m| {
            let (strong, weak) = mistake_signals(m);
            let wrong_norm = norm_text(&m.wrong);
            let wrong_pairs = crate::doc::extract_pairs_cached(&m.wrong);
            let correct_pairs = crate::doc::extract_pairs_cached(&m.correct);
            let wrong_subjects = wrong_pairs
                .iter()
                .map(|p| resolve_subjects(p, &correct_pairs, m))
                .collect();
            let correct_subjects = correct_pairs
                .iter()
                .map(|p| resolve_subjects(p, &wrong_pairs, m))
                .collect();
            MistakePrep {
                strong,
                weak,
                wrong_pairs,
                correct_pairs,
                wrong_subjects,
                correct_subjects,
                wrong_head: wrong_norm.chars().take(24).collect(),
                wrong_norm,
                correct_norm: norm_text(&m.correct),
                wrong_toks: tokenize(&m.wrong)
                    .into_iter()
                    .filter(|t| js_len(t) > 1)
                    .collect(),
            }
        })
        .collect();
    // 记错传递闭包：1000→2000→3000 两条记错，问 1000 必须给
    // 最终值 3000，拦截标注也指向最终值，中间值节点同样拦截。
    // 连接须主体兼容（审计 0.4.18）：只比 attr+value 会把青岚
    // 链串到白鹭分支；主体不可判定（ambiguous）不连。
    let union_subjects = |sets: &[PairSubjects]| -> (Vec<String>, bool) {
        let mut subjects = Vec::new();
        let mut ambiguous = false;
        for ps in sets {
            subjects.extend(ps.subjects.iter().cloned());
            ambiguous |= ps.ambiguous;
        }
        (dedup_subjects(subjects), ambiguous)
    };
    let link_subject_ok = |from: usize, next: usize| -> bool {
        let (from_subjs, from_amb) = union_subjects(&preps[from].correct_subjects);
        let (next_subjs, next_amb) = union_subjects(&preps[next].wrong_subjects);
        if !from_subjs.is_empty() && !next_subjs.is_empty() {
            from_subjs
                .iter()
                .any(|a| next_subjs.iter().any(|b| subjects_compatible(a, b)))
        } else {
            !from_amb && !next_amb
        }
    };
    let link_strength = |from: usize, next: usize| -> u8 {
        let (from_subjs, _) = union_subjects(&preps[from].correct_subjects);
        let (next_subjs, _) = union_subjects(&preps[next].wrong_subjects);
        if !from_subjs.is_empty()
            && !next_subjs.is_empty()
            && from_subjs
                .iter()
                .any(|a| next_subjs.iter().any(|b| subjects_compatible(a, b)))
        {
            2 // 同主体明确
        } else {
            1 // 主体未知但不冲突
        }
    };
    let link = |from: usize, next: usize| -> bool {
        if !link_subject_ok(from, next) {
            return false;
        }
        let (cn, wn) = (&preps[from].correct_norm, &preps[next].wrong_norm);
        if js_len(wn) >= 4 && (cn.contains(wn.as_str()) || wn.contains(cn.as_str())) {
            return true;
        }
        if preps[next].wrong_pairs.iter().any(|wp| {
            preps[from].correct_pairs.iter().any(|c| {
                canon_attr_group(&c.attr) == canon_attr_group(&wp.attr)
                    && crate::doc::canon_value(&c.value) == crate::doc::canon_value(&wp.value)
            })
        }) {
            return true;
        }
        // 强信号全含须至少 2 个，单个数字巧合（预算2000 vs
        // 人数2000）不许误连成链
        let strong = &preps[next].strong;
        strong.len() >= 2 && strong.iter().all(|v| contains_value(cn, v))
    };
    // resolved[mi] = 链尾记错下标（最终 correct/节点/来源取它；
    // correction 与 mistake_blocked 共用同一链尾）。分支确定性
    // 选择：同主体优先 → created 最新 → id 字典序，与传入序无关。
    let resolved: Vec<usize> = (0..all.len())
        .map(|mi| {
            let mut cur = mi;
            let mut seen: HashSet<&str> = HashSet::from([all[cur].id.as_str()]);
            loop {
                let mut candidates: Vec<usize> = (0..all.len())
                    .filter(|&n| {
                        !seen.contains(all[n].id.as_str())
                            && all[n].created >= all[cur].created
                            && link(cur, n)
                    })
                    .collect();
                candidates.sort_by(|&a, &b| {
                    link_strength(cur, b)
                        .cmp(&link_strength(cur, a))
                        .then_with(|| all[b].created.cmp(&all[a].created))
                        .then_with(|| all[a].id.cmp(&all[b].id))
                });
                match candidates.first() {
                    Some(&n) => {
                        seen.insert(all[n].id.as_str());
                        cur = n;
                    }
                    None => break,
                }
            }
            cur
        })
        .collect();
    let q_norm = norm_text(q);
    let historical = is_historical_query(q);
    let query_hits_wrong: Vec<bool> = preps
        .iter()
        .map(|prep| {
            prep.strong.iter().any(|v| contains_value(&q_norm, v))
                || (!prep.weak.is_empty() && prep.weak.iter().all(|t| q.contains(t.as_str())))
        })
        .collect();
    struct HitPrep {
        body_norm: String,
        body_pairs: Vec<AttrValue>,
        bigrams: HashSet<String>,
    }
    let tok_in_body = |prep: &HitPrep, body: &str, t: &str| -> bool {
        if t.chars().count() == 2 {
            prep.bigrams.contains(t)
        } else {
            body.contains(t)
        }
    };
    let negated_in = |body: &str, v: &str| -> bool {
        !v.is_empty()
            && body.match_indices(v).any(|(at, _)| {
                body[..at].ends_with("不是") || body[..at].ends_with("并非")
            })
    };
    // 主体守卫：命中对主体与记错有效主体兼容才算错误说法；
    // ambiguous（多主体不可判定）只拦无主体命中；全无主体
    // 信息时按全局纠正处理。
    let subject_allows = |ps: &PairSubjects, bp_subject: &str| -> bool {
        if js_len(bp_subject) < 2 {
            return true;
        }
        if !ps.subjects.is_empty() {
            ps.subjects
                .iter()
                .any(|s| subjects_compatible(s, bp_subject))
        } else {
            !ps.ambiguous
        }
    };
    let mut inject: Vec<SearchHit> = Vec::new();
    // 同一节点被多条记错命中时只处理一次：拦截降权/纠正加权/
    // 注入都不叠加（两条记错曾把纠正分翻倍、拦截分压到 1.4%）。
    let mut blocked_once: HashSet<String> = HashSet::new();
    let mut corrected_once: HashSet<String> = HashSet::new();
    if !historical {
        // 拦截扫描分窗 + 补扫：窗外节点仍可能升进 TopK 时继续
        let window = limit
            .map(|k| (k.max(1) * 8).max(128))
            .unwrap_or_else(|| scored.len().max(1));
        let mut scan_start = 0usize;
        let mut scan_end = window.min(scored.len());
        loop {
            let hit_preps: Vec<HitPrep> = scored[scan_start..scan_end]
                .iter()
                .map(|x| {
                    let chars: Vec<char> = x.node.body.chars().collect();
                    HitPrep {
                        body_norm: norm_text(&x.node.body),
                        body_pairs: crate::doc::extract_pairs_cached(&x.node.body),
                        bigrams: chars
                            .windows(2)
                            .map(|w| w.iter().collect::<String>())
                            .collect(),
                    }
                })
                .collect();
            for (mi, m) in all.iter().enumerate() {
                let fin = resolved[mi];
                let (final_correct, final_node) = (&all[fin].correct, &all[fin].node_id);
                let prep = &preps[mi];
                let (strong, weak) = (&prep.strong, &prep.weak);
                let wrong_pairs = &prep.wrong_pairs;
                let correct_pairs = &preps[fin].correct_pairs;
                for (offset, x) in scored[scan_start..scan_end].iter_mut().enumerate() {
                    if Some(&x.node.id) == final_node.as_ref()
                        || blocked_once.contains(&x.node.id)
                    {
                        continue;
                    }
                    let hp = &hit_preps[offset];
                    let body = &x.node.body;
                    // 含错误判定：属性槽位同属性同旧值最准；数字/
                    // 英文独有值+词面重合次之；无槽位整句/高重合
                    // 兜底。被否定提及（不是李四）不算。
                    let pair_wrong = wrong_pairs.iter().enumerate().any(|(wi, wp)| {
                        !correct_pairs.iter().any(|cp| {
                            canon_attr_group(&cp.attr) == canon_attr_group(&wp.attr)
                                && crate::doc::canon_value(&cp.value)
                                    == crate::doc::canon_value(&wp.value)
                        }) && !negated_in(body, &wp.value)
                            && hp.body_pairs.iter().any(|bp| {
                                subject_allows(&prep.wrong_subjects[wi], &bp.subject)
                                    && canon_attr_group(&bp.attr)
                                        == canon_attr_group(&wp.attr)
                                    && (bp.value == wp.value
                                        || bp.value.starts_with(&wp.value)
                                        || crate::doc::canon_value(&bp.value)
                                            == crate::doc::canon_value(&wp.value))
                            })
                    });
                    // 主体冲突：同属性命中对全是别的主体（或记错
                    // 主体不可判定而命中带主体）时，强信号/词面
                    // 重合旁路也不许误拦——同值不同主体是两件事。
                    let subject_conflict = !pair_wrong
                        && wrong_pairs.iter().enumerate().any(|(wi, wp)| {
                            let ps = &prep.wrong_subjects[wi];
                            (ps.ambiguous || !ps.subjects.is_empty())
                                && hp.body_pairs.iter().any(|bp| {
                                    canon_attr_group(&bp.attr)
                                        == canon_attr_group(&wp.attr)
                                        && js_len(&bp.subject) >= 2
                                        && !subject_allows(ps, &bp.subject)
                                })
                                && !hp.body_pairs.iter().any(|bp| {
                                    canon_attr_group(&bp.attr)
                                        == canon_attr_group(&wp.attr)
                                        && subject_allows(ps, &bp.subject)
                                })
                        });
                    let contains_wrong = if pair_wrong {
                        true
                    } else if subject_conflict {
                        false
                    } else {
                        let strong_in_body: Vec<&String> = strong
                            .iter()
                            .filter(|v| contains_value(&hp.body_norm, v))
                            .collect();
                        let weak_all = !weak.is_empty()
                            && weak.iter().all(|t| tok_in_body(hp, body, t));
                        let ascii_candidate = strong_in_body
                            .iter()
                            .any(|v| v.is_ascii() && js_len(v) >= 3);
                        let overlap = if ascii_candidate
                            || !strong_in_body.is_empty()
                            || weak_all
                        {
                            if prep.wrong_toks.is_empty() {
                                0.0
                            } else {
                                prep.wrong_toks
                                    .iter()
                                    .filter(|t| tok_in_body(hp, body, t))
                                    .count() as f64
                                    / prep.wrong_toks.len() as f64
                            }
                        } else {
                            0.0
                        };
                        let ascii_strong_wrong = ascii_candidate && overlap >= 0.15;
                        let sentence_wrong = js_len(&prep.wrong_norm) >= 6
                            && (hp.body_norm.contains(&prep.wrong_norm)
                                || hp.body_norm.contains(&prep.wrong_head))
                            && !strong.iter().any(|v| negated_in(body, v));
                        let overlap_wrong = overlap >= 0.85
                            && (strong_in_body.iter().any(|v| !negated_in(body, v))
                                || weak_all);
                        ascii_strong_wrong || sentence_wrong || overlap_wrong
                    };
                    if contains_wrong {
                        x.rank = round3(x.rank * 0.12);
                        x.mistake_blocked = Some(Correction {
                            wrong: m.wrong.clone(),
                            correct: final_correct.clone(),
                            source: None,
                        });
                        blocked_once.insert(x.node.id.clone());
                    }
                }
            }
            if scan_end >= scored.len() {
                break;
            }
            // 补扫判据：窗内已有 limit 条分高于窗外最高分，
            // 窗外节点不可能升进 TopK，才停；否则补扫下一窗
            let topk = limit.unwrap_or(usize::MAX);
            let max_unscanned = scored[scan_end..]
                .iter()
                .map(|x| x.rank)
                .fold(f64::MIN, f64::max);
            let above = scored[..scan_end]
                .iter()
                .filter(|x| x.rank > max_unscanned)
                .count();
            if above >= topk {
                break;
            }
            scan_start = scan_end;
            scan_end = (scan_end + window).min(scored.len());
        }
        // 纠正后节点优先：已在结果中则加权标注；不在则从语料注入
        for (mi, m) in all.iter().enumerate() {
            if !query_hits_wrong[mi] {
                continue;
            }
            let fin = resolved[mi];
            let (final_correct, final_node, final_source) = (
                &all[fin].correct,
                &all[fin].node_id,
                &all[fin].source,
            );
            let corr_node_id = final_node
                .as_ref()
                .filter(|nid| node_by_id.contains_key(nid.as_str()))
                .or(m.node_id.as_ref());
            let corr_idx = corr_node_id
                .and_then(|nid| scored.iter().rposition(|x| &x.node.id == nid));
            if let Some(idx) = corr_idx {
                if corrected_once.insert(scored[idx].node.id.clone()) {
                    let corr = &mut scored[idx];
                    corr.rank = round3(corr.rank * 1.8 + 2.0);
                    corr.correction = Some(Correction {
                        wrong: m.wrong.clone(),
                        correct: final_correct.clone(),
                        source: Some(final_source.clone()),
                    });
                }
            } else if let Some(n) =
                corr_node_id.and_then(|nid| node_by_id.get(nid.as_str()))
            {
                if corrected_once.insert(n.id.clone())
                    && !inject.iter().any(|h| h.node.id == n.id)
                {
                    let mut hit = SearchHit::bare(
                        (*n).clone(),
                        scored.first().map(|x| x.rank).unwrap_or(1.0) + 2.0,
                        0.0,
                        0.0,
                        "mistake-book",
                    );
                    hit.correction = Some(Correction {
                        wrong: m.wrong.clone(),
                        correct: final_correct.clone(),
                        source: Some(final_source.clone()),
                    });
                    inject.push(hit);
                }
            }
        }
    }
    // 因果链结果的顺序是链序不是分序：记错本重排只许动非链部分，
    // 整链顺序原样保留（无关记错曾把全链打乱成锚点居中乱序）；
    // 注入的纠正节点置于最前。
    let chain_len = scored.iter().take_while(|x| x.chain_hop.is_some()).count();
    if chain_len > 0 {
        let rest = scored.split_off(chain_len);
        let mut rest = rest;
        rest.sort_by(cmp_hits);
        inject.extend(scored);
        inject.extend(rest);
        return inject;
    }
    if !inject.is_empty() {
        inject.extend(scored);
        scored = inject;
    }
    scored.sort_by(cmp_hits);
    scored
}

/// 历史意图模式（审计 0.4.18）：「上一版/上次/改之前」问的是
/// 现值前一不同值版本（Prev），「原来/最初」问最早版（Oldest）；
/// 旧版一律取最旧，上一版问法答错版本、现值还被标 superseded。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HistMode {
    Prev,
    Oldest,
}

/// 历史意图判定：否定旧版（不要原来的数/旧版作废，现在多少）
/// 不是查历史；上次说的…现在多少是续聊查现值。Prev 标记
/// （更具体）优先于 Oldest 标记；先前/此前/旧版/以前等
/// 模糊旧版说法按 Prev（紧邻的上一版）理解。
fn historical_mode(q: &str) -> Option<HistMode> {
    const PREV: &[&str] = &[
        "上一版", "前一版", "改之前", "变更之前", "修改之前", "更新之前",
        "调整之前", "上一次", "上次", "上回", "先前", "此前", "旧值",
        "旧版", "旧的", "历史", "曾经", "以前", "原先",
    ];
    const OLDEST: &[&str] = &["原来", "最初", "最早", "起初", "一开始", "初始版"];
    let marker_live = |marker: &str| -> bool {
        q.match_indices(marker).any(|(at, _)| {
            let before = &q[..at];
            let after = &q[at + marker.len()..];
            !((marker == "上次" || marker == "上回" || marker == "上一次")
                && (q.contains("现在") || q.contains("目前") || q.contains("如今")))
                && !["不要", "不是", "不用", "别用", "别看", "勿用", "非"]
                    .iter()
                    .any(|neg| before.ends_with(neg))
                && !{
                    // 标记所在小句（逗号前）里带作废/不要：
                    // 「旧版预算作废了，…」「以前的预算不要了，…」
                    let clause = after
                        .split(['，', ',', '；', ';', '。'])
                        .next()
                        .unwrap_or("");
                    clause.chars().count() <= 14
                        && ["作废", "不要", "不用", "已废", "废弃", "过时", "不算", "无效"]
                            .iter()
                            .any(|neg| clause.contains(neg))
                }
        })
    };
    if PREV.iter().any(|m| marker_live(m)) {
        Some(HistMode::Prev)
    } else if OLDEST.iter().any(|m| marker_live(m)) {
        Some(HistMode::Oldest)
    } else {
        None
    }
}

fn is_historical_query(q: &str) -> bool {
    historical_mode(q).is_some()
}

/// 胜者候选池：问句/草案/假设不时序取代已确认，有已确认值时
/// 只从已确认里选；用户明问草案时反过来只看草案。
fn cohort_pool<'a>(list: &'a [CohortItem], seek_tentative: bool) -> Vec<&'a CohortItem> {
    if seek_tentative && list.iter().any(|x| x.tentative) {
        list.iter().filter(|x| x.tentative).collect()
    } else if list.iter().any(|x| !x.tentative) {
        list.iter().filter(|x| !x.tentative).collect()
    } else {
        list.iter().collect()
    }
}

/// 时序冲突组胜者：时间优先；同刻以本对子句更新表述定新旧；
/// 同刻平述靠传入序/句序。oldest 时反过来取最早版。
fn cohort_winner<'a>(
    list: &'a [CohortItem],
    oldest: bool,
    seek_tentative: bool,
) -> Option<&'a CohortItem> {
    cohort_pool(list, seek_tentative).into_iter().reduce(|a, x| {
        // 同值重复的胜者身份按 id 定死（结果不随传入序漂移）；
        // 异值平述才靠传入序定新旧
        let seq_tie = if x.value == a.value {
            x.id < a.id
        } else if oldest {
            x.seq < a.seq
        } else {
            x.seq > a.seq
        };
        let x_wins = if oldest {
            x.created < a.created
                || (x.created == a.created && !x.update_marker && a.update_marker)
                || (x.created == a.created
                    && x.update_marker == a.update_marker
                    && seq_tie)
        } else {
            x.created > a.created
                || (x.created == a.created && x.update_marker && !a.update_marker)
                || (x.created == a.created
                    && x.update_marker == a.update_marker
                    && seq_tie)
        };
        if x_wins {
            x
        } else {
            a
        }
    })
}

/// 胜者值集（共同负责人多值同为现值）：胜者节点同刻的全部值。
fn winner_values<'a>(list: &'a [CohortItem], winner: &CohortItem) -> HashSet<&'a str> {
    list.iter()
        .filter(|x| x.id == winner.id && x.created == winner.created)
        .map(|x| x.value.as_str())
        .collect()
}

/// 历史目标版：Prev = 现值前一不同值版本中最新者（A→B→A 的
/// 上一版是 B）；Oldest = 最早版。无不同值版本时 None。
fn cohort_historical_target<'a>(
    list: &'a [CohortItem],
    mode: HistMode,
    seek_tentative: bool,
) -> Option<&'a CohortItem> {
    match mode {
        HistMode::Oldest => cohort_winner(list, true, seek_tentative),
        HistMode::Prev => {
            let current = cohort_winner(list, false, seek_tentative)?;
            let current_values = winner_values(list, current);
            let rest: Vec<CohortItem> = cohort_pool(list, seek_tentative)
                .into_iter()
                .filter(|x| !current_values.contains(x.value.as_str()))
                .cloned()
                .collect();
            if rest.is_empty() {
                return None;
            }
            // rest 是克隆集，胜者身份回映射到原 list 同 id/值/时刻项
            let picked = cohort_winner(&rest, false, false)?;
            list.iter().find(|x| {
                x.id == picked.id && x.value == picked.value && x.created == picked.created
                    && x.seq == picked.seq
            })
        }
    }
}

/// 事实级失效状态（审计 0.4.18）：失效粒度是 (node, subject|attr)
/// 事实而非整节点。多事实节点任一事实落败只进 partial 标注，
/// 全部事实失效才进 fully（整节点 superseded/邻居与 intent
/// 排除/SLC 沉底都只认 fully；存在任一现行事实对即有资格）。
#[derive(Default)]
pub(crate) struct FactStatus {
    pub fully: HashSet<String>,
    /// 节点 -> 已失效事实属性名（去重排序，渲染标注用）
    pub partial: HashMap<String, Vec<String>>,
}

fn fact_status(cohorts: &HashMap<String, Vec<CohortItem>>,
               node_fact_keys: &HashMap<String, Vec<String>>) -> FactStatus {
    // (node, fact_key) 现行 / 失效
    let mut current_facts: HashSet<(&str, &str)> = HashSet::new();
    let mut stale_facts: HashSet<(&str, &str)> = HashSet::new();
    for (key, list) in cohorts {
        if let Some(winner) = cohort_winner(list, false, false) {
            let values = winner_values(list, winner);
            for item in list {
                if item.hard_tentative {
                    continue;
                }
                if values.contains(item.value.as_str()) {
                    current_facts.insert((item.id.as_str(), key.as_str()));
                } else {
                    stale_facts.insert((item.id.as_str(), key.as_str()));
                }
            }
        }
    }
    let mut status = FactStatus::default();
    for (node_id, keys) in node_fact_keys {
        if keys.is_empty() {
            continue;
        }
        let mut stale_attrs: Vec<String> = Vec::new();
        let mut all_stale = true;
        for key in keys {
            let stale = stale_facts.contains(&(node_id.as_str(), key.as_str()));
            let current = current_facts.contains(&(node_id.as_str(), key.as_str()))
                || !stale; // 不在冲突组/同值组 = 现行事实
            if stale {
                let attr = key.rsplit('|').next().unwrap_or(key).to_string();
                if !stale_attrs.contains(&attr) {
                    stale_attrs.push(attr);
                }
            }
            if current {
                all_stale = false;
            }
        }
        if !stale_attrs.is_empty() {
            stale_attrs.sort();
            status.partial.insert(node_id.clone(), stale_attrs);
            if all_stale {
                status.fully.insert(node_id.clone());
            }
        }
    }
    status
}

/// 节点集事实级失效状态（SLC/intent 共用；pairs 走内容缓存，
/// 不建检索 df/向量）。
pub(crate) fn fact_status_of(nodes: &[&Node]) -> FactStatus {
    let pairs_owned: Vec<Vec<AttrValue>> = nodes
        .iter()
        .map(|n| crate::doc::extract_pairs_cached(&n.body))
        .collect();
    let pairs_list: Vec<&[AttrValue]> =
        pairs_owned.iter().map(|p| p.as_slice()).collect();
    let data = build_cohorts(nodes, &pairs_list);
    fact_status(&data.cohorts, &data.node_fact_keys)
}

/// 全部事实已被新版取代的节点 id 集（intent 关联事实排除用；
/// 部分失效节点有现行事实，不入集）。
pub(crate) fn superseded_node_ids(nodes: &[Node]) -> HashSet<String> {
    fact_status_of(&nodes.iter().collect::<Vec<_>>()).fully
}

/// 命中确定性排序：分高优先，同分新者优先，再同 id 字典序。
/// DB 返回序/传入序变化不许改变结果（同正文重复保留哪份、
/// TopK 截断留谁都由此定死，可靠性口径）。
fn cmp_hits(a: &SearchHit, b: &SearchHit) -> std::cmp::Ordering {
    b.rank
        .partial_cmp(&a.rank)
        .unwrap_or(std::cmp::Ordering::Equal)
        .then_with(|| b.node.created.cmp(&a.node.created))
        .then_with(|| a.node.id.cmp(&b.node.id))
}

/// 图邻居候选入集：同一邻居被多锚点/多跳命中只留最高分一份
/// （解释链随最高分走）；已在直接命中中或已被新版取代的节点
/// 不作邻居召回（旧事实不靠关联回流）。
fn offer_neighbor(
    extra: &mut Vec<SearchHit>,
    node: &Node,
    rank: f64,
    anchor_id: &str,
    shared_keys: Vec<String>,
    in_scored: &HashSet<String>,
    superseded: &HashSet<String>,
    partial_facts: &HashMap<String, Vec<String>>,
) {
    if rank <= 0.0 || in_scored.contains(&node.id) || superseded.contains(&node.id) {
        return;
    }
    let rank = round3(rank);
    match extra.iter_mut().find(|h| h.node.id == node.id) {
        Some(prev) => {
            if rank > prev.rank {
                prev.rank = rank;
                prev.anchor_id = Some(anchor_id.to_string());
                prev.shared_keys = shared_keys;
            }
        }
        None => {
            let mut hit = SearchHit::bare(node.clone(), rank, 0.0, 0.0, "graph-neighbor");
            hit.superseded_facts = partial_facts.get(&node.id).cloned().unwrap_or_default();
            hit.anchor_id = Some(anchor_id.to_string());
            hit.shared_keys = shared_keys;
            extra.push(hit);
        }
    }
}

/// 混合检索主入口（JS `searchMemory`）。nodes 应已按作用域筛好；
/// limit 为 JS 口径原始值（内部 clamp）。查询截断 8000 字防无界分词。
pub fn search_memory(
    q: &str,
    limit: f64,
    nodes: &[Node],
    mistakes: &[Mistake],
    opts: &SearchOptions,
) -> Vec<SearchHit> {
    let q: String = q.chars().take(8000).collect();
    let limit = clamp_limit(limit);
    if nodes.is_empty() || q.is_empty() || limit == 0 {
        return Vec::new();
    }
    let corpus = build_corpus(nodes, opts.mode);
    let hist_mode = historical_mode(&q);
    let historical = hist_mode.is_some();
    // 事实级失效：fully=全部事实失效（整节点 superseded/邻居
    // 与锚点排除），partial=部分事实失效（只标注失效属性，
    // 仍有现行事实可答/可作邻居）。查历史时旧版正是所求，
    // 不失效、不标注部分失效。
    let (superseded, partial_facts): (HashSet<String>, HashMap<String, Vec<String>>) =
        if opts.mode == SearchMode::Bm25 || historical {
            (HashSet::new(), HashMap::new())
        } else {
            let status = fact_status(&corpus.cohorts, &corpus.node_fact_keys);
            (status.fully, status.partial)
        };
    let n_docs = nodes.len() as f64;
    let (k1, b) = (1.5f64, 0.75f64);
    let idf_of = |df: &HashMap<String, usize>, t: &str| -> f64 {
        let d = df.get(t).copied().unwrap_or(0) as f64;
        (1.0 + (n_docs - d + 0.5) / (d + 0.5)).ln()
    };

    let mut scored: Vec<SearchHit> = if opts.mode == SearchMode::Bm25 {
        // 纯 BM25 基线：保持旧版分词与打分（含 TAG/预取乘子），作对照
        let q_toks = tokenize(&q);
        nodes
            .iter()
            .zip(corpus.entries.iter())
            .map(|(n, e)| {
                let mut s = 0.0;
                for t in &q_toks {
                    if let Some(&f) = e.tf_legacy.get(t) {
                        s += idf_of(&corpus.df_legacy, t) * (f * (k1 + 1.0))
                            / (f + k1 * (1.0 - b + b * e.len_legacy / corpus.avg_len_legacy));
                    }
                }
                let mut rank = s;
                if n.kind.starts_with("TAG") {
                    rank *= 1.3;
                }
                if (opts.prefetch_ids.contains(&n.id) || opts.boosts.contains_key(&n.id))
                    && rank > 0.0
                {
                    rank *= 1.15;
                }
                SearchHit::bare(n.clone(), round3(rank), round3(s), 0.0, "bm25")
            })
            .collect()
    } else {
        let pq = parse_query(&q);
        if pq.clean.is_empty() {
            return Vec::new(); // 纯套话查询无内容词，不靠向量噪声乱召回
        }
        // 精确子串的稀有度：内容块在多少节点里逐字出现
        let chunk_idf: Vec<f64> = pq
            .chunks
            .iter()
            .map(|c| {
                let cdf = nodes
                    .iter()
                    .filter(|n| n.body.contains(c.as_str()) || n.title.contains(c.as_str()))
                    .count();
                if cdf > 0 {
                    (1.0 + n_docs / (1.0 + cdf as f64)).ln()
                } else {
                    0.0
                }
            })
            .collect();
        let q_vec_local = embed_local(&pq.clean, 256);
        let query_canon: HashSet<&str> = pq.phrases.iter().map(|p| canon_attr_group(p)).collect();
        // 用户明问草案/假设时才让未确认值胜出；否则草案让位已确认
        let seek_tentative = contains_any(
            &q,
            &["草案", "草稿", "备选", "暂定", "假设", "如果", "拟定"],
        );
        let (prefix, suffix, contains) = (
            pq.cons.prefix.as_deref(),
            pq.cons.suffix.as_deref(),
            pq.cons.contains.as_deref(),
        );
        let mut hits: Vec<SearchHit> = nodes
            .iter()
            .zip(corpus.entries.iter())
            .map(|(n, e)| {
                let mut s = 0.0;
                for (t, w) in &pq.weighted {
                    if let Some(&f) = e.tf.get(t) {
                        s += w * idf_of(&corpus.df, t) * (f * (k1 + 1.0))
                            / (f + k1 * (1.0 - b + b * e.len / corpus.avg_len));
                    }
                }
                // 精确子串加权：查询内容块逐字出现，越稀有越值钱；边界感知
                // （嵌在更长的名字里只算半分，那是另一个主体）
                let mut exact = 0.0;
                for (ci, c) in pq.chunks.iter().enumerate() {
                    if chunk_idf[ci] == 0.0 {
                        continue;
                    }
                    let mut best = 0.0f64;
                    for text in [&n.body, &n.title] {
                        // JS indexOf 逐位推进（at+1），只在命中处判边界
                        let mut from = 0usize;
                        while best < 1.0 {
                            let at = match text[from..].find(c.as_str()) {
                                Some(rel) => from + rel,
                                None => break,
                            };
                            let boundary = |ch: Option<char>| match ch {
                                None => true,
                                Some(ch) => {
                                    is_js_space(ch)
                                        || matches!(
                                            ch,
                                            '，' | '。'
                                                | '；'
                                                | '、'
                                                | '！'
                                                | '？'
                                                | '：'
                                                | ':'
                                                | '的'
                                                | '了'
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
                                                | '·'
                                                | '-'
                                                | '—'
                                                | '('
                                                | ')'
                                                | '（'
                                                | '）'
                                                | '「'
                                                | '」'
                                                | '“'
                                                | '”'
                                        )
                                }
                            };
                            let before = text[..at].chars().last();
                            let after = text[at + c.len()..].chars().next();
                            best = best.max(if boundary(before) && boundary(after) {
                                1.0
                            } else {
                                0.45
                            });
                            // 推进一个字符（JS at+1 个码元；中文一字一码元等价）
                            from = at + text[at..].chars().next().map_or(1, |ch| ch.len_utf8());
                        }
                        if best >= 1.0 {
                            break;
                        }
                    }
                    exact += chunk_idf[ci] * (js_len(c).min(6) as f64) * 0.3 * best;
                }
                let exact = exact.min(6.0);
                // 值约束加权/惩罚：「X开头」须落在值的位置
                let mut cons_boost = 0.0;
                let mut penalty = 1.0;
                if let Some(prefix) = prefix {
                    let at_value = e.pairs.iter().any(|p| p.value.starts_with(prefix))
                        || n.body.contains(&format!("是{prefix}"))
                        || n.body.contains(&format!("为{prefix}"))
                        || n.body.contains(&format!("：{prefix}"))
                        || n.body.starts_with(prefix);
                    if at_value {
                        cons_boost += 4.0 + js_len(prefix).min(6) as f64;
                    } else if n.body.contains(prefix) || n.title.contains(prefix) {
                        cons_boost += 2.0;
                    } else {
                        penalty *= 0.3;
                    }
                }
                if let Some(suffix) = suffix {
                    if e.pairs.iter().any(|p| p.value.ends_with(suffix)) || n.body.contains(suffix)
                    {
                        cons_boost += 4.0;
                    } else {
                        penalty *= 0.3;
                    }
                }
                if let Some(contains) = contains {
                    if n.body.contains(contains) || n.title.contains(contains) {
                        cons_boost += 3.0;
                    } else {
                        penalty *= 0.4;
                    }
                }
                // 实体-属性结构加权：查询问的属性与节点属性-值对对上，
                // 且值满足约束时联合加权——反查问法靠这一条区分同属性干扰
                let mut joint = 0.0f64;
                let (mut draft_subject, mut phase_subject) = (false, false);
                let (mut subject_exact, mut subject_mismatch) = (false, false);
                let title_finalized = crate::has_title_final_assertion(&n.title);
                for p in &e.pairs {
                    // 定版豁免绑本对子句/标题，不认整节点其它子句
                    let finalized = p.finalized || title_finalized;
                    if p.tentative && !seek_tentative && !finalized {
                        draft_subject = true;
                    }
                    if !p.subject.is_empty()
                        && has_draft_marker(&p.subject)
                        && !has_draft_marker(&q)
                        && !finalized
                    {
                        draft_subject = true;
                    }
                    if !p.subject.is_empty()
                        && has_subunit_suffix(&p.subject)
                        && !has_subunit_suffix(&q)
                    {
                        draft_subject = true;
                    }
                    if !p.subject.is_empty()
                        && has_phase_suffix(&p.subject)
                        && !has_phase_suffix(&q)
                    {
                        phase_subject = true;
                    }
                    if js_len(&p.subject) >= 2 {
                        if pq.clean.contains(&p.subject) {
                            subject_exact = true;
                        } else {
                            // 查询提到的只是主体前缀：那是另一个（子）主体
                            let schars: Vec<char> = p.subject.chars().collect();
                            for k in (2..schars.len()).rev() {
                                let pre: String = schars[..k].iter().collect();
                                if pq.clean.contains(&pre) {
                                    subject_mismatch = true;
                                    break;
                                }
                            }
                        }
                    }
                    let attr_hit = query_canon.contains(canon_attr_group(&p.attr))
                        || (!in_syn_table(&p.attr)
                            && pq
                                .phrases
                                .iter()
                                .any(|ph| p.attr.contains(ph.as_str()) || ph.contains(&p.attr)));
                    if !attr_hit {
                        continue;
                    }
                    if let Some(prefix) = prefix {
                        if p.value.starts_with(prefix) {
                            joint = joint.max(8.0);
                        }
                    } else if suffix.is_none() {
                        joint = joint.max(4.0);
                    } else if let Some(suffix) = suffix {
                        if p.value.ends_with(suffix) {
                            joint = joint.max(8.0);
                        }
                    }
                }
                // 向量融合：远程 embedding 优先，本地哈希向量作弱语义补充/回落
                let (vec, vec_src) = match opts
                    .remote
                    .as_ref()
                    .and_then(|r| r.nodes.get(&n.id).map(|nv| (r, nv)))
                {
                    Some((remote, node_vec)) => {
                        (cosine(&remote.query, node_vec).max(0.0), "remote")
                    }
                    None => (cosine(&q_vec_local, &e.vec_local).max(0.0), "local"),
                };
                let mut rank =
                    (s + exact + cons_boost + joint + if subject_exact { 5.0 } else { 0.0 })
                        * penalty
                        + vec * 1.6;
                if subject_mismatch && !subject_exact {
                    rank *= 0.9;
                }
                if n.kind.starts_with("TAG") {
                    rank *= 1.05; // TAG 因果链优先（温和，不压过相关性）
                }
                // Generative Agents/Mem0 融合分（重要度部分）：
                // 提炼 score 温和叠加，幅度封顶 ±6%，不压证据。
                // 新近度在命中集上后算（见下方），不在此算。
                if rank > 0.0 {
                    let imp = (n.score.clamp(0.0, 100.0) / 100.0 - 0.5) * 0.12;
                    rank *= 1.0 + imp;
                }
                if draft_subject {
                    rank *= 0.92; // 备选/草案/下级单位主体让位于正式记录
                } else if phase_subject {
                    rank *= 0.98; // 二期等正式期次只轻微让位
                }
                if rank > 0.0 {
                    if let Some(w) = opts.boosts.get(&n.id) {
                        rank *= w; // SLC 预取加成（调用方传入当前乘子）
                    }
                }
                // 相关性门槛：无词面/结构证据时不许靠本地哈希向量噪声
                // 单独召回；但真远程 embedding 高相似是语义证据，
                // 纯改写问法（零词面重合）靠它召回，不许一并杀掉。
                // rank 只有 vec*1.6 量级，不会压过词面命中。
                let remote_semantic = vec_src == "remote" && vec >= 0.5;
                if exact == 0.0 && joint == 0.0 && cons_boost == 0.0 && s < 1.0 && !remote_semantic
                {
                    rank = 0.0;
                }
                // 时序取代（事实级）：所问事实的胜出/目标版放大；
                // 所问事实失效才整节点标 superseded，部分失效
                // 只带 superseded_facts 标注（审计 0.4.18）
                let mut target_temporal: Option<&str> = None;
                let mut queried_current = false;
                let mut queried_stale = false;
                let mut queried_latest = false;
                let mut queried_latest_demote = false;
                for p in &e.pairs {
                    let subjectless = js_len(&p.subject) < 2;
                    if !subjectless && !query_mentions_subject(&pq.clean, &p.subject) {
                        continue;
                    }
                    let attr_hit = pq.phrases.iter().any(|ph| ph == &p.attr)
                        || pq.clean.contains(&p.attr)
                        || pq
                            .phrases
                            .iter()
                            .any(|ph| p.attr.contains(ph.as_str()) || ph.contains(&p.attr));
                    if !attr_hit {
                        continue;
                    }
                    // 无主体对的冲突组：单主体时已归入主体组，
                    // 多主体时自成 |attr 组——查询明问某主体时
                    // 无主体组不许标 latest 抢答
                    let list = if subjectless {
                        let suffix = format!("|{}", canon_attr_group(&p.attr));
                        let mut keys: Vec<&String> = corpus
                            .cohorts
                            .keys()
                            .filter(|k| {
                                k.ends_with(&suffix)
                                    && corpus.cohorts[*k]
                                        .iter()
                                        .any(|item| item.id == n.id)
                            })
                            .collect();
                        keys.sort();
                        let subjectful = keys.iter().find(|k| !k.starts_with('|'));
                        match subjectful {
                            Some(k) => corpus.cohorts.get(*k),
                            None => {
                                let asks_subject = corpus.cohorts.keys().any(|k| {
                                    // 分组键 类别:词干展示#哈希|属性：
                                    // 查询提到词干展示即明问某主体
                                    let stem_disp = k
                                        .split('|')
                                        .next()
                                        .unwrap_or("")
                                        .split(':')
                                        .nth(1)
                                        .unwrap_or("")
                                        .split('#')
                                        .next()
                                        .unwrap_or("");
                                    k.ends_with(&suffix)
                                        && !k.starts_with('|')
                                        && js_len(stem_disp) >= 2
                                        && pq.clean.contains(stem_disp)
                                });
                                if asks_subject {
                                    None
                                } else {
                                    keys.first().and_then(|k| corpus.cohorts.get(*k))
                                }
                            }
                        }
                    } else {
                        let key = format!(
                            "{}|{}",
                            resolve_subject_key_with(&p.subject, &corpus.stem_groups),
                            canon_attr_group(&p.attr)
                        );
                        corpus.cohorts.get(&key)
                    };
                    let list = match list {
                        Some(l) => l,
                        None => {
                            if !subjectless {
                                queried_current = true;
                            }
                            continue;
                        }
                    };
                    let current_winner = cohort_winner(list, false, seek_tentative);
                    if let Some(current_winner) = current_winner {
                        let current_values = winner_values(list, current_winner);
                        let (target, target_label) = match hist_mode {
                            None => (Some(current_winner), "latest"),
                            Some(HistMode::Prev) => (
                                cohort_historical_target(list, HistMode::Prev, seek_tentative),
                                "prev",
                            ),
                            Some(HistMode::Oldest) => (
                                cohort_historical_target(list, HistMode::Oldest, seek_tentative),
                                "oldest",
                            ),
                        };
                        let value = crate::doc::canon_value(&p.value);
                        let target_values: HashSet<&str> = target
                            .map(|t| winner_values(list, t))
                            .unwrap_or_default();
                        if target.map_or(false, |t| t.id == n.id)
                            && target_values.contains(value.as_str())
                        {
                            target_temporal = Some(target_label);
                            queried_current = true;
                        } else if target_values.contains(value.as_str()) {
                            // 与目标版同值（重复记录）不是旧版
                            queried_current = true;
                        } else if hist_mode.is_some()
                            && current_winner.id == n.id
                            && current_values.contains(value.as_str())
                        {
                            // 历史模式现值标 latest，不标 superseded
                            queried_latest = true;
                            queried_latest_demote = target.is_some();
                        } else if current_values.contains(value.as_str()) {
                            queried_current = true;
                        } else {
                            queried_stale = true;
                        }
                    }
                }
                let mut temporal: Option<&str> = None;
                if let Some(label) = target_temporal {
                    temporal = Some(label);
                    rank *= 1.9;
                    if queried_stale {
                        rank *= 0.85; // 另一所问事实已失效，温和压低
                    }
                } else if queried_stale && !queried_current && !queried_latest {
                    temporal = Some("superseded");
                    rank *= 0.32;
                } else if queried_stale {
                    if queried_latest {
                        temporal = Some("latest");
                    }
                    rank *= 0.85;
                } else if queried_latest {
                    temporal = Some("latest");
                    if queried_latest_demote {
                        rank *= 0.55; // 查历史时现值让位于目标版
                    }
                }
                // 未问该属性但全部事实已失效：标注旧版并温和降权，
                // 摘要注入带「旧版，已被新版取代」，不裸奔污染。
                // 部分失效不整节点标注，只带失效属性并轻微降权。
                if temporal.is_none()
                    && !queried_current
                    && !queried_latest
                    && superseded.contains(&n.id)
                {
                    temporal = Some("superseded");
                    rank *= 0.55;
                } else if temporal.is_none()
                    && !queried_current
                    && partial_facts.contains_key(&n.id)
                {
                    rank *= 0.92;
                }
                let mut hit =
                    SearchHit::bare(n.clone(), round3(rank), round3(s), round3(vec), vec_src);
                hit.temporal = temporal.map(|t| t.to_string());
                hit.superseded_facts =
                    partial_facts.get(&n.id).cloned().unwrap_or_default();
                hit
            })
            .collect::<Vec<SearchHit>>();
        // 新近度（Generative Agents 指数衰减，半衰期 45 天，封顶
        // ±4%，查历史反转）：参照点取命中集最新时间而非全语料——
        // 一条未命中的远古/未来异常时间戳（团队时钟漂移）不许把
        // 全体新近度压平；同月内先后只差毫厘，跨季旧记忆让位。
        let newest_hit = hits
            .iter()
            .filter(|h| h.rank > 0.0)
            .map(|h| h.node.created)
            .max()
            .unwrap_or(0);
        for h in hits.iter_mut().filter(|h| h.rank > 0.0) {
            let age_days = (newest_hit - h.node.created).max(0) as f64 / 86_400_000.0;
            let fresh = 0.5f64.powf(age_days / 45.0);
            let rec = match hist_mode {
                Some(HistMode::Oldest) => 1.0 - fresh,
                Some(HistMode::Prev) => 0.5, // 上一版不靠新近度排序
                None => fresh,
            };
            h.rank = round3(h.rank * (1.0 + (rec - 0.5) * 0.08));
        }
        hits
    };

    // 同质语料 idf 塌陷：全员 bm25<1 被门槛清零时，
    // 按 bm25 救回真实词面命中（无关查询 bm25=0 不救）
    if scored.iter().all(|x| x.rank <= 0.0) {
        let pq = parse_query(&q);
        for x in scored.iter_mut() {
            let covered = pq.chunks.iter()
                .filter(|c| x.node.body.contains(c.as_str())).count();
            if x.bm25 >= 0.05 && !pq.chunks.is_empty()
                && covered * 2 >= pq.chunks.len() {
                x.rank = round3(x.bm25);
            }
        }
    }
    scored.retain(|x| x.rank > 0.0);
    scored.sort_by(cmp_hits);

    if opts.mode != SearchMode::Bm25 {
        // 同正文重复节点只保留最高分一份，不挤占 TopK 名额
        let mut seen_body: HashSet<String> = HashSet::new();
        scored.retain(|x| {
            let key = x
                .node
                .body
                .split(|c: char| is_js_space(c))
                .filter(|p| !p.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            seen_body.insert(key)
        });
        // MMR 多样性重排（Zep/混合检索常用）：Top1 不动，其后惩罚
        // 与已选高度重叠的近重复，避免 TopK 被同一事实的复述占满。
        if scored.len() > 2 {
            let toks = |h: &SearchHit| -> HashSet<String> {
                tokenize(&h.node.body)
                    .into_iter()
                    .filter(|x| js_len(x) > 1)
                    .collect()
            };
            // pool 截断：只对可能进 TopK 的前段做 MMR，尾部按
            // 原分序接回不丢弃。旧版对全部命中分词+逐轮全 pool
            // 与全部已选求交，4000 条同类命中实测秒级。
            let pool_cap = (limit.max(1) * 10).max(128).min(1024);
            let mut pool: Vec<SearchHit> = scored.drain(1..).collect();
            let tail: Vec<SearchHit> = if pool.len() > pool_cap {
                pool.split_off(pool_cap)
            } else {
                Vec::new()
            };
            let mut pool_toks: Vec<HashSet<String>> = pool.iter().map(&toks).collect();
            // 增量 max_sim：每条候选只与新选中的一条求交更新，
            // 不重算与全部已选的相似度
            let sim_of = |a: &HashSet<String>, b: &HashSet<String>| -> f64 {
                let (small, big) = if a.len() <= b.len() { (a, b) } else { (b, a) };
                let inter = small.iter().filter(|t| big.contains(*t)).count() as f64;
                let union = (a.len() + b.len()) as f64 - inter;
                inter / union.max(1.0)
            };
            let first_toks = toks(&scored[0]);
            let mut max_sim: Vec<f64> =
                pool_toks.iter().map(|t| sim_of(t, &first_toks)).collect();
            while !pool.is_empty() {
                let mut best_i = 0;
                let mut best_v = f64::MIN;
                for (i, h) in pool.iter().enumerate() {
                    // pool 按分降序，v<=rank：rank 已不大于当前
                    // 最优 v 时后面不可能胜出，提前止扫
                    if h.rank <= best_v {
                        break;
                    }
                    let v = h.rank * (1.0 - 0.35 * max_sim[i]);
                    if v > best_v {
                        best_v = v;
                        best_i = i;
                    }
                }
                let h = pool.remove(best_i);
                let picked_toks = pool_toks.remove(best_i);
                max_sim.remove(best_i);
                scored.push(h);
                if scored.len() >= limit.max(1) * 3 {
                    scored.extend(pool);
                    break;
                }
                for (i, t) in pool_toks.iter().enumerate() {
                    let sim = sim_of(t, &picked_toks);
                    if sim > max_sim[i] {
                        max_sim[i] = sim;
                    }
                }
            }
            scored.extend(tail);
        }
        // 图邻居召回（fact-intent 意图边，nvwabase/A-MEM/Zep 图记忆）：
        // Top3 锚点靠共享意图键（tags/sem_keys）把关联事实带回，
        // 即使词面未命中，让关联事实成组出现而非孤点。
        // 口径：共享 >=2 键且至少 1 个非枢纽实质键（只共享决定/预算
        // 这类泛化键是同类事；只共享过半节点都有的枢纽键——如全库
        // 都挂的项目名+财务线——同样只是同类事，探针实测误召回食堂
        // 菜单）；父/子链直连是强边，共享 1 个实质键即可带回（提炼
        // 顺序链上相邻且同实体=上下文延续，无实质键共享的邻时噪声
        // 不带）；二跳经一跳邻居/强关联直接命中衰减带回（预算→
        // 采购清单→供应商报价这类链式关联一跳够不着）。分数按锚点
        // 衰减且封顶 0.5 倍锚点；已被取代的旧版不作邻居、不作锚点。
        {
            use crate::layers::{intent_keys_of, is_generic_intent_key};
            let in_scored: HashSet<String> = scored.iter().map(|h| h.node.id.clone()).collect();
            // 意图键全语料只解析一遍（旧版每锚点重解析全部节点）
            let keys_all: Vec<HashSet<String>> = nodes
                .iter()
                .map(|n| {
                    intent_keys_of(n)
                        .into_iter()
                        .map(|k| k.to_lowercase())
                        .filter(|k| k.chars().count() >= 2)
                        .collect()
                })
                .collect();
            let mut key_df: HashMap<&str, usize> = HashMap::new();
            for keys in &keys_all {
                for k in keys {
                    *key_df.entry(k.as_str()).or_insert(0) += 1;
                }
            }
            let is_hub = |k: &str| {
                let df = key_df.get(k).copied().unwrap_or(0);
                df >= 9 && df * 2 > nodes.len()
            };
            // 边判定：返回 (衰减因子, 共享键解释链)
            let edge = |from: usize, to: usize| -> Option<(f64, Vec<String>)> {
                if from == to {
                    return None;
                }
                let shared: Vec<&String> = keys_all[from].intersection(&keys_all[to]).collect();
                // 变体去重：青岚计划/青岚、Tauri/tauri 是同一键，
                // 不双计因子与解释链（保留最长/全称形态）
                let variant_root = |k: &str| -> String {
                    let lower = k.to_lowercase();
                    subject_stem(&lower).to_string()
                };
                let mut by_root: HashMap<String, String> = HashMap::new();
                for k in &shared {
                    let root = variant_root(k);
                    match by_root.get(&root) {
                        Some(prev) if prev.chars().count() >= k.chars().count() => {}
                        _ => {
                            by_root.insert(root, (*k).clone());
                        }
                    }
                }
                let mut shared_keys: Vec<String> = by_root.values().cloned().collect();
                shared_keys.sort();
                let dedup_len = shared_keys.len();
                let has_substantive =
                    shared_keys.iter().any(|k| !is_generic_intent_key(k));
                let has_rare_substantive = shared_keys
                    .iter()
                    .any(|k| !is_generic_intent_key(k) && !is_hub(k));
                let to_is_parent = nodes[from].parent.as_deref() == Some(nodes[to].id.as_str());
                let to_is_child = nodes[to].parent.as_deref() == Some(nodes[from].id.as_str());
                if (to_is_parent || to_is_child) && has_substantive {
                    shared_keys.push(if to_is_parent { "父链" } else { "子链" }.to_string());
                    let factor = (0.16 * dedup_len as f64).clamp(0.30, 0.5);
                    return Some((factor, shared_keys));
                }
                if dedup_len >= 2 && has_rare_substantive {
                    let factor = (0.16 * dedup_len as f64).min(0.5);
                    return Some((factor, shared_keys));
                }
                None
            };
            // 倒排候选：只看与锚点共享意图键或父/子直连的
            // 节点。旧版每锚点/每中间点扫全语料做集合交，
            // 万级节点时一跳+二跳是十几万次交集，热查卡顿；
            // 候选集与全扫等价（edge 本就要求共享键/直连）。
            let mut by_key: HashMap<&str, Vec<usize>> = HashMap::new();
            for (i, keys) in keys_all.iter().enumerate() {
                for k in keys {
                    by_key.entry(k.as_str()).or_default().push(i);
                }
            }
            let candidates = |from: usize| -> Vec<usize> {
                let mut set: HashSet<usize> = HashSet::new();
                for k in &keys_all[from] {
                    if let Some(v) = by_key.get(k.as_str()) {
                        set.extend(v.iter().copied());
                    }
                }
                if let Some(parent) = &nodes[from].parent {
                    if let Some(&pi) = corpus.by_id.get(parent) {
                        set.insert(pi);
                    }
                }
                if let Some(kids) = corpus.children_of.get(&nodes[from].id) {
                    for kid in kids {
                        if let Some(&ki) = corpus.by_id.get(kid) {
                            set.insert(ki);
                        }
                    }
                }
                set.remove(&from);
                let mut out: Vec<usize> = set.into_iter().collect();
                out.sort_unstable();
                out
            };
            let top_rank = scored.first().map(|h| h.rank).unwrap_or(0.0);
            let anchors: Vec<(usize, f64)> = scored
                .iter()
                .take(3)
                .filter(|h| h.rank >= top_rank * 0.5 && !superseded.contains(&h.node.id))
                .filter_map(|h| corpus.by_id.get(&h.node.id).map(|&i| (i, h.rank)))
                .collect();
            let mut extra: Vec<SearchHit> = Vec::new();
            // 一跳
            for &(ai, arank) in &anchors {
                for ni in candidates(ai) {
                    if let Some((factor, shared_keys)) = edge(ai, ni) {
                        offer_neighbor(
                            &mut extra,
                            &nodes[ni],
                            arank * factor,
                            &nodes[ai].id,
                            shared_keys,
                            &in_scored,
                            &superseded,
                            &partial_facts,
                        );
                    }
                }
            }
            // 二跳中间点：一跳邻居 + 与锚点强关联的直接命中（至多 6 个，
            // 按关联基分取强者；确定性排序不依赖传入序）
            let mut mids: Vec<(usize, f64)> = extra
                .iter()
                .filter_map(|h| corpus.by_id.get(&h.node.id).map(|&i| (i, h.rank)))
                .collect();
            for h in &scored {
                if anchors.iter().any(|&(ai, _)| nodes[ai].id == h.node.id)
                    || superseded.contains(&h.node.id)
                {
                    continue;
                }
                if let Some(&hi) = corpus.by_id.get(&h.node.id) {
                    for &(ai, arank) in &anchors {
                        if let Some((factor, _)) = edge(ai, hi) {
                            mids.push((hi, arank * factor));
                        }
                    }
                }
            }
            mids.sort_by(|a, b| {
                b.1.partial_cmp(&a.1)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| nodes[a.0].id.cmp(&nodes[b.0].id))
            });
            mids.dedup_by_key(|m| m.0);
            mids.truncate(6);
            for &(mi, basis) in &mids {
                for ni in candidates(mi) {
                    if anchors.iter().any(|&(ai, _)| ai == ni) {
                        continue;
                    }
                    if let Some((factor, shared_keys)) = edge(mi, ni) {
                        offer_neighbor(
                            &mut extra,
                            &nodes[ni],
                            (basis * factor * 0.85).min(top_rank * 0.5),
                            &nodes[mi].id,
                            shared_keys,
                            &in_scored,
                            &superseded,
                            &partial_facts,
                        );
                    }
                }
            }
            extra.sort_by(cmp_hits);
            // 弱邻居配额：相对锚点太弱的邻居不保名额挤直接命中；
            // 全弱时至多 1 条，强邻居至多 limit/4（封顶 4）
            extra.retain(|h| h.rank >= top_rank * 0.08);
            let strong_neighbors =
                extra.iter().filter(|h| h.rank >= top_rank * 0.15).count();
            let quota = if strong_neighbors == 0 {
                1
            } else {
                (limit / 4).clamp(1, 4)
            };
            extra.truncate(quota);
            if !extra.is_empty() {
                // 名额保证：直接命中先截到 limit-邻居数，邻居必进
                // TopK；位置按分插入（直接命中相对序不变），高分
                // 邻居不许排在低分噪声之后
                let keep_direct = limit.max(1).saturating_sub(extra.len()).max(1);
                let tail: Vec<SearchHit> = if scored.len() > keep_direct {
                    scored.drain(keep_direct..).collect()
                } else {
                    Vec::new()
                };
                let mut merged: Vec<SearchHit> = Vec::with_capacity(scored.len() + extra.len());
                let mut extra_iter = extra.into_iter().peekable();
                for hit in scored.into_iter() {
                    while extra_iter
                        .peek()
                        .map_or(false, |e| cmp_hits(e, &hit) == std::cmp::Ordering::Less)
                    {
                        merged.push(extra_iter.next().unwrap());
                    }
                    merged.push(hit);
                }
                merged.extend(extra_iter);
                merged.extend(tail);
                scored = merged;
            }
        }
        // 长链因果扩张：沿 parent 因果指针把锚点的祖先/后代整链带回。
        // 方向由意图词判定；锚点只取 Top1（无链时依次试下一名，最多 5 名）。
        let anc_intent = contains_any(&q, &["根本原因", "源头", "起因", "上游", "为什么", "原因"]);
        let desc_intent = contains_any(&q, &["最终", "后果", "导致", "下游", "结果", "影响"]);
        let chain_intent = contains_any(&q, &["因果", "链条", "全链", "链路"]);
        if (anc_intent || desc_intent || chain_intent) && !scored.is_empty() {
            let want_anc = anc_intent || (chain_intent && !desc_intent);
            let want_desc = desc_intent || (chain_intent && !anc_intent);
            let full_order = want_anc && want_desc;
            let direct_by_id: HashMap<String, SearchHit> = scored
                .iter()
                .map(|x| (x.node.id.clone(), x.clone()))
                .collect();
            let mut ordered: Option<Vec<SearchHit>> = None;
            let mut anchor_used: Option<SearchHit> = None;
            // 逐跳共享实质键（同 graph 父子口径，审计 0.4.12）：
            // parent 是提炼顺序链，相邻无关话题不许冒充因果链
            // 整链带回。无意图键的存量/手动节点用正文语义键兜底。
            let eff_keys = |n: &Node| -> HashSet<String> {
                let keys: HashSet<String> = crate::layers::intent_keys_of(n)
                    .into_iter()
                    .map(|k| k.to_lowercase())
                    .filter(|k| k.chars().count() >= 2)
                    .collect();
                if keys.is_empty() {
                    crate::extract::extract_sem_keys(&format!("{} {}", n.title, n.body))
                        .into_iter()
                        .map(|k| k.to_lowercase())
                        .filter(|k| k.chars().count() >= 2)
                        .collect()
                } else {
                    keys
                }
            };
            let hop_ok = |a: &Node, b: &Node| -> bool {
                let (ka, kb) = (eff_keys(a), eff_keys(b));
                ka.intersection(&kb)
                    .any(|k| !crate::layers::is_generic_intent_key(k))
            };
            for anchor in scored.iter().take(5) {
                let mut ancestors: Vec<String> = Vec::new(); // 近→远
                if want_anc {
                    let mut guard: HashSet<String> = HashSet::from([anchor.node.id.clone()]);
                    let mut cur: &Node = &anchor.node;
                    while ancestors.len() < 64 {
                        let parent = match &cur.parent {
                            Some(p) if corpus.by_id.contains_key(p) && !guard.contains(p)
                                && hop_ok(cur, &nodes[corpus.by_id[p]]) => {
                                p.clone()
                            }
                            _ => break,
                        };
                        guard.insert(parent.clone());
                        ancestors.push(parent.clone());
                        cur = &nodes[corpus.by_id[&parent]];
                    }
                }
                let mut descendants: Vec<String> = Vec::new(); // BFS 近→远
                if want_desc {
                    let mut queue: VecDeque<(String, usize)> =
                        VecDeque::from([(anchor.node.id.clone(), 0)]);
                    let mut guard: HashSet<String> = HashSet::from([anchor.node.id.clone()]);
                    while let Some((id, hop)) = queue.pop_front() {
                        if descendants.len() >= 256 {
                            break;
                        }
                        if hop >= 64 {
                            continue;
                        }
                        if let Some(kids) = corpus.children_of.get(&id) {
                            for kid in kids {
                                // 逐跳实质键校验，不过跳的子链整支不带
                                if !hop_ok(&nodes[corpus.by_id[&id]], &nodes[corpus.by_id[kid]]) {
                                    continue;
                                }
                                if guard.insert(kid.clone()) {
                                    descendants.push(kid.clone());
                                    queue.push_back((kid.clone(), hop + 1));
                                }
                            }
                        }
                    }
                }
                if ancestors.is_empty() && descendants.is_empty() {
                    continue; // 无链，试下一名
                }
                let mut hop_of: HashMap<String, i64> = HashMap::from([(anchor.node.id.clone(), 0)]);
                for (i, id) in ancestors.iter().enumerate() {
                    hop_of.insert(id.clone(), -(i as i64 + 1));
                }
                for (i, id) in descendants.iter().enumerate() {
                    hop_of.entry(id.clone()).or_insert(i as i64 + 1);
                }
                let seq: Vec<String> = if full_order {
                    let mut s: Vec<String> = ancestors.iter().rev().cloned().collect();
                    s.push(anchor.node.id.clone());
                    s.extend(descendants.iter().cloned());
                    s
                } else if want_anc {
                    let mut s = vec![anchor.node.id.clone()];
                    s.extend(ancestors.iter().cloned());
                    s
                } else {
                    let mut s = vec![anchor.node.id.clone()];
                    s.extend(descendants.iter().cloned());
                    s
                };
                let mut seen: HashSet<String> = HashSet::new();
                let seq: Vec<String> = seq
                    .into_iter()
                    .filter(|id| seen.insert(id.clone()))
                    .collect();
                ordered = Some(
                    seq.iter()
                        .map(|id| {
                            let hop = hop_of.get(id).copied().unwrap_or(0);
                            let mut hit = direct_by_id.get(id).cloned().unwrap_or_else(|| {
                                SearchHit::bare(
                                    nodes[corpus.by_id[id]].clone(),
                                    0.0,
                                    0.0,
                                    0.0,
                                    "causal-chain",
                                )
                            });
                            // rank 按离锚点跳数衰减，与返回顺序一致
                            hit.chain_hop = Some(hop);
                            // 链上旧版事实标注失效（链序保留，值不裸奔）：
                            // 全失效整节点标 superseded，部分失效带属性
                            if hit.temporal.is_none() && superseded.contains(id) {
                                hit.temporal = Some("superseded".to_string());
                            }
                            if hit.superseded_facts.is_empty() {
                                hit.superseded_facts =
                                    partial_facts.get(id).cloned().unwrap_or_default();
                            }
                            hit.rank =
                                round3(anchor.rank * 0.98f64.powi(hop.unsigned_abs() as i32));
                            hit
                        })
                        .collect(),
                );
                anchor_used = Some(anchor.clone());
                break;
            }
            if let (Some(ordered), Some(anchor)) = (ordered, anchor_used) {
                if ordered.len() > 1 {
                    // 链长超过 limit 时保锚点与端点，其余按离锚点近的优先填
                    let chain_part: Vec<SearchHit> = if ordered.len() > limit {
                        let mut keep: HashSet<String> = HashSet::from([
                            anchor.node.id.clone(),
                            ordered[0].node.id.clone(),
                            ordered[ordered.len() - 1].node.id.clone(),
                        ]);
                        let mut by_near: Vec<&SearchHit> = ordered.iter().collect();
                        by_near.sort_by_key(|x| x.chain_hop.unwrap_or(0).abs());
                        for x in by_near {
                            if keep.len() >= limit {
                                break;
                            }
                            keep.insert(x.node.id.clone());
                        }
                        ordered
                            .into_iter()
                            .filter(|x| keep.contains(&x.node.id))
                            .collect()
                    } else {
                        ordered
                    };
                    let chain_ids: HashSet<String> =
                        chain_part.iter().map(|x| x.node.id.clone()).collect();
                    let rest: Vec<SearchHit> = scored
                        .into_iter()
                        .filter(|x| !chain_ids.contains(&x.node.id))
                        .collect();
                    scored = chain_part;
                    scored.extend(rest);
                }
            }
        }
        scored = apply_mistakes_inner(
            &q,
            scored,
            nodes,
            mistakes,
            opts.session_ids.as_ref(),
            Some(limit),
        );
    }
    scored.truncate(limit);
    scored
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fact(id: &str, body: &str, created: i64) -> Node {
        let mut n = Node::new(id, body);
        n.title = body.chars().take(24).collect();
        n.created = created;
        n
    }

    #[test]
    fn reverse_lookup_value_constraint() {
        // 难版式反查：给值找实体，同属性干扰 + 备选主体
        let nodes = vec![
            fact("fact", "青岚计划的预算是三千五百元。团队在周会上确认了这项安排并记录在案，青岚计划后续工作围绕预算展开。", 1000),
            fact("dist-0", "雾桥方案备选0的预算是八千二百元。团队在周会上确认了这项安排并记录在案，雾桥方案备选0后续工作围绕预算展开。", 2000),
            fact("dist-1", "星野工程备选1的预算是三千九百元。这是上次讨论后形成的结论，后续按此执行，星野工程备选1后续工作围绕预算展开。", 3000),
            fact("dist-2", "澜江课题备选2的预算是一万二千元。相关细节已经同步给所有成员知悉，澜江课题备选2后续工作围绕预算展开。", 4000),
        ];
        let hits = search_memory(
            "之前定的经费额度是三千开头的那个项目叫什么",
            5.0,
            &nodes,
            &[],
            &SearchOptions::default(),
        );
        assert_eq!(
            hits.first().map(|h| h.node.id.as_str()),
            Some("fact"),
            "hits={hits:?}"
        );
        let hits = search_memory(
            "青岚计划的经费额度定下来了吗",
            5.0,
            &nodes,
            &[],
            &SearchOptions::default(),
        );
        assert_eq!(hits.first().map(|h| h.node.id.as_str()), Some("fact"));
    }

    #[test]
    fn temporal_latest_and_historical() {
        let nodes = vec![
            fact("new", "青岚计划的预算改为2000元，以此为准。", 2000),
            fact("old", "青岚计划的预算是1000元。青岚计划预算在周会上反复确认，预算安排已经记录，青岚计划后续围绕预算展开。", 1000),
        ];
        let mut nodes = nodes;
        nodes[1].kind = "TAG 关键点".to_string();
        let hits = search_memory(
            "青岚计划的预算现在是多少",
            5.0,
            &nodes,
            &[],
            &SearchOptions::default(),
        );
        assert_eq!(hits[0].node.id, "new", "hits={hits:?}");
        assert_eq!(hits[0].temporal.as_deref(), Some("latest"));
        let hits = search_memory(
            "青岚计划原来的预算最初是多少",
            5.0,
            &nodes,
            &[],
            &SearchOptions::default(),
        );
        assert_eq!(hits[0].node.id, "old", "hits={hits:?}");
    }

    #[test]
    fn causal_chain_pointer_expansion() {
        let toks = ["甲子", "乙丑", "丙寅", "丁卯", "戊辰", "己巳"];
        let mut nodes: Vec<Node> = toks
            .iter()
            .enumerate()
            .map(|(i, t)| {
                let mut n = fact(
                    &format!("ptr-{i}"),
                    &format!("节点代号{t}记录状态数值{}，校验码{t}尾。", (i + 1) * 7),
                    (i as i64) * 1000,
                );
                n.kind = "TAG 关键点".to_string();
                if i > 0 {
                    n.parent = Some(format!("ptr-{}", i - 1));
                }
                n
            })
            .collect();
        nodes.push(fact(
            "noise",
            "日常记录：今天讨论了排班和采购事项，后续跟进确认。",
            9999,
        ));
        let hits = search_memory(
            "己巳的根本原因源头链条",
            12.0,
            &nodes,
            &[],
            &SearchOptions::default(),
        );
        let ids: Vec<&str> = hits.iter().map(|h| h.node.id.as_str()).collect();
        assert_eq!(
            ids[..6],
            ["ptr-5", "ptr-4", "ptr-3", "ptr-2", "ptr-1", "ptr-0"],
            "ids={ids:?}"
        );
        assert_eq!(hits[0].chain_hop, Some(0));
        assert_eq!(hits[5].chain_hop, Some(-5));
        // 普通查询不被因果扩张污染
        let hits = search_memory(
            "日常记录排班采购事项",
            5.0,
            &nodes,
            &[],
            &SearchOptions::default(),
        );
        assert_eq!(hits[0].node.id, "noise");
        assert!(hits[0].chain_hop.is_none());
    }

    #[test]
    fn graph_neighbor_and_mmr_recall() {
        let mut a = fact("a", "青岚计划预算三千五百元已经确认，负责人推进。", 3000);
        a.tags = "[\"项目甲\",\"财务线\"]".into();
        a.sem_keys = "[\"甲线\"]".into();
        let mut nb = fact("nb", "供应商交付排期与验收节点已经排定，下周联调。", 2000);
        nb.tags = "[\"项目甲\",\"财务线\"]".into();
        nb.sem_keys = "[\"甲线\"]".into();
        let nodes = vec![a, nb, fact("x", "今天天气晴朗适合散步运动。", 1000)];
        let hits = search_memory(
            "青岚计划预算多少",
            5.0,
            &nodes,
            &[],
            &SearchOptions::default(),
        );
        assert_eq!(hits[0].node.id, "a", "hits={hits:?}");
        assert!(
            hits.iter()
                .any(|h| h.node.id == "nb" && h.vec_src == "graph-neighbor"),
            "hits={hits:?}"
        );
    }
    #[test]
    fn mistake_book_correction_and_block() {
        let nodes = vec![
            fact(
                "corr",
                "决定青岚项目0组的预算是3000元，负责人按原计划推进，截止日期不变。",
                1000,
            ),
            fact(
                "stale",
                "备忘：青岚项目0组的预算是2000元（旧抄录），后续再核对。",
                2000,
            ),
        ];
        let mistakes = vec![Mistake {
            id: "mk-1".to_string(),
            node_id: Some("corr".to_string()),
            session_id: Some("mb".to_string()),
            wrong: "决定青岚项目0组的预算是2000元，负责人按原计划推进，截止日期不变。".to_string(),
            correct: "决定青岚项目0组的预算是3000元，负责人按原计划推进，截止日期不变。"
                .to_string(),
            source: "手动修改".to_string(),
            created: 3000,
        }];
        let hits = search_memory(
            "青岚项目0组预算是2000元吗",
            5.0,
            &nodes,
            &mistakes,
            &SearchOptions::default(),
        );
        assert_eq!(hits[0].node.id, "corr", "hits={hits:?}");
        assert!(hits[0].correction.is_some());
        let stale = hits.iter().find(|h| h.node.id == "stale");
        if let Some(stale) = stale {
            assert!(stale.mistake_blocked.is_some(), "stale={stale:?}");
        }
        // 作用域外记错不生效
        let opts = SearchOptions {
            session_ids: Some(HashSet::from(["other".to_string()])),
            ..SearchOptions::default()
        };
        let hits = search_memory("青岚项目0组预算是2000元吗", 5.0, &nodes, &mistakes, &opts);
        assert!(hits.iter().all(|h| h.correction.is_none()));
    }

    #[test]
    fn boundary_and_bm25_mode() {
        let nodes = vec![fact(
            "only",
            "青岚计划的预算是三千五百元，团队周会上确认。",
            1000,
        )];
        assert!(search_memory("", 8.0, &nodes, &[], &SearchOptions::default()).is_empty());
        assert!(
            search_memory("青岚计划预算", 0.0, &nodes, &[], &SearchOptions::default()).is_empty()
        );
        assert!(search_memory(
            "量子色动力学格点规范场计算方法",
            8.0,
            &nodes,
            &[],
            &SearchOptions::default()
        )
        .is_empty());
        assert!(search_memory(
            "！！！???。。。",
            8.0,
            &nodes,
            &[],
            &SearchOptions::default()
        )
        .is_empty());
        let opts = SearchOptions {
            mode: SearchMode::Bm25,
            ..SearchOptions::default()
        };
        let hits = search_memory("青岚计划的预算", 8.0, &nodes, &[], &opts);
        assert_eq!(hits[0].node.id, "only");
        assert_eq!(hits[0].vec_src, "bm25");
        assert_eq!(clamp_limit(f64::NAN), 8);
        assert_eq!(clamp_limit(-3.0), 0);
        assert_eq!(clamp_limit(999.0), 200);
    }
    #[test]
    fn historical_negation_after_marker_not_oldest() {
        let nodes = vec![
            fact("new", "青岚计划的预算改为2000元，以此为准。", 2000),
            fact("old", "青岚计划的预算是1000元。青岚计划预算在周会上反复确认，预算安排已经记录，青岚计划后续围绕预算展开。", 1000),
        ];
        for q in ["旧版预算作废了，青岚计划预算现在是多少",
                  "以前的预算不要了，青岚计划预算是多少"] {
            let hits = search_memory(q, 5.0, &nodes, &[], &SearchOptions::default());
            assert_eq!(hits[0].node.id, "new", "q={q} hits={hits:?}");
        }
        assert!(is_historical_query("青岚计划原来的预算是多少"));
        assert!(!is_historical_query("旧版作废，现在多少"));
    }
}
