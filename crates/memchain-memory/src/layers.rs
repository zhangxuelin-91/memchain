//! fact-intent 分层图的三层视图与注入打包（参照 nvwabase 女娲底座）。
//!
//! 口径：
//! - fact 不可变：节点正文是事实证据（evidence），生成视图/打包注入
//!   都不改写它，证据层逐字保留原文；title/summary 是派生层，
//!   summary 只取原文中的关键句（废话句剔除），不新造事实。
//! - intent 边连接：tags/sem_keys 是意图键，节点靠共享意图键连成图
//!   （检索的图邻居召回走这条边，见 search.rs）；视图把意图键一并
//!   带出，调用方能解释「为什么这条和那条关联」。
//! - prompt 只注入摘要层：[`pack_injection`] 先给每条命中
//!   title+summary（广度优先，P0/P1 先占预算、P2/P3 压力下先丢，
//!   与 SLC 优先级口径一致），剩余预算才按需把高相关命中的证据层
//!   展开；图邻居/已被取代/被记错本拦截的命中永不展开证据。

use std::collections::HashSet;

use crate::js_trim;
use crate::priority::{priority_of, Priority};
use crate::query::SYN_GROUPS;
use crate::search::{Node, SearchHit};
use crate::text::{split_sentences, summarize_node};

/// 标题层封顶字数（与 summarize_node 的标题口径一致）。
pub const TITLE_MAX_CHARS: usize = 30;
/// 摘要层封顶字数：注入 prompt 的是这一层，必须明显短于证据层。
pub const SUMMARY_MAX_CHARS: usize = 160;
/// 证据比摘要至少多出这么多字，展开才有信息增量（否则摘要已够）。
const EVIDENCE_GAIN_MIN_CHARS: usize = 40;

fn chars(s: &str) -> usize {
    s.chars().count()
}

/// 节点的三层视图：title（索引层）/ summary（注入层）/
/// evidence（事实层，原文逐字）+ intent 意图键 + SLC 优先级。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NodeLayers {
    pub id: String,
    pub title: String,
    pub summary: String,
    pub evidence: String,
    pub intent_keys: Vec<String>,
    pub priority: Priority,
}

/// 解析 tags/sem_keys 的 JSON 数组字符串为键列表。
/// 容错口径：标准 JSON 字符串数组（含 \" \\ \uXXXX 转义）逐字解析；
/// 非 JSON 的遗留形态（逗号分隔）退化为按逗号切分。空键丢弃，
/// 大小写不敏感去重、保留首次出现形态与顺序。
pub fn parse_key_list(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut push = |k: String, out: &mut Vec<String>| {
        let k = js_trim(&k).to_string();
        if !k.is_empty() && seen.insert(k.to_lowercase()) {
            out.push(k);
        }
    };
    let cs: Vec<char> = raw.chars().collect();
    let mut i = 0;
    let mut saw_quote = false;
    while i < cs.len() {
        if cs[i] != '"' {
            i += 1;
            continue;
        }
        saw_quote = true;
        i += 1;
        let mut s = String::new();
        while i < cs.len() && cs[i] != '"' {
            if cs[i] == '\\' && i + 1 < cs.len() {
                i += 1;
                match cs[i] {
                    'n' => s.push('\n'),
                    't' => s.push('\t'),
                    'r' => s.push('\r'),
                    'b' => s.push('\u{0008}'),
                    'f' => s.push('\u{000C}'),
                    'u' if i + 4 < cs.len() => {
                        let hex: String = cs[i + 1..=i + 4].iter().collect();
                        match u32::from_str_radix(&hex, 16).ok().and_then(char::from_u32) {
                            Some(c) => {
                                s.push(c);
                                i += 4;
                            }
                            None => s.push('u'),
                        }
                    }
                    other => s.push(other), // \" \\ \/ 等：取字面字符
                }
                i += 1;
            } else {
                s.push(cs[i]);
                i += 1;
            }
        }
        i += 1; // 跳过收尾引号（或越界自然结束）
        push(s, &mut out);
    }
    if !saw_quote {
        for part in raw.trim_matches(|c| c == '[' || c == ']').split(',') {
            push(part.trim_matches('"').to_string(), &mut out);
        }
    }
    out
}

/// 节点的意图键（tags ∪ sem_keys，去重保序）：fact-intent 图的边标签。
pub fn intent_keys_of(node: &Node) -> Vec<String> {
    let mut keys = parse_key_list(&node.tags);
    let seen: HashSet<String> = keys.iter().map(|k| k.to_lowercase()).collect();
    for k in parse_key_list(&node.sem_keys) {
        if !seen.contains(&k.to_lowercase()) {
            keys.push(k);
        }
    }
    keys
}

/// 泛化意图键：决策词/突破标记/属性同义词（预算/负责人…）。
/// 只共享泛化键说明「都是同类事」，不说明「是同一件事」，
/// 图邻居召回要求共享键里至少一个是实质键（实体/项目/专名）。
pub fn is_generic_intent_key(key: &str) -> bool {
    const GENERIC: &[&str] = &[
        "突破", "决定", "目标", "重要", "记住", "方案", "结论", "问题", "修复", "完成", "计划",
        "项目", "关键", "记录", "安排", "确认",
    ];
    GENERIC.contains(&key) || SYN_GROUPS.iter().any(|g| g.contains(&key))
}

fn cap_chars(s: &str, max: usize) -> String {
    if chars(s) <= max {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max).collect();
        out.push('…');
        out
    }
}

/// 摘要层：提炼关键句后封顶。超封顶时按整句取舍（不把句子拦腰
/// 截断成假事实），丢句以 … 标明还有证据层可展开；单句本身
/// 超封顶才硬截并加 …。
fn summary_layer(body: &str) -> String {
    let candidate = summarize_node(body, "").body;
    if chars(&candidate) <= SUMMARY_MAX_CHARS {
        return candidate;
    }
    let sentences = split_sentences(&candidate);
    let mut out = String::new();
    for s in &sentences {
        if chars(&out) + chars(s) > SUMMARY_MAX_CHARS {
            break;
        }
        out.push_str(s);
    }
    if out.is_empty() {
        // 首句就超封顶（或无完整句）：硬截，… 标明非全文
        return cap_chars(js_trim(&candidate), SUMMARY_MAX_CHARS);
    }
    if chars(&out) < chars(&candidate) {
        out.push('…');
    }
    out
}

/// 生成节点三层视图。evidence 逐字等于 node.body（fact 不可变），
/// title 优先用节点已有标题（封顶），缺失时从正文提炼。
pub fn node_layers(node: &Node) -> NodeLayers {
    let evidence = node.body.clone();
    let body_trim = js_trim(&evidence);
    // 标题挂旧值守卫：标题属性值已被正文后句同属性异值取代时，
    // 标题换现值句，不许旧值标题进注入
    let title_stale = !js_trim(&node.title).is_empty() && {
        let title_pairs = crate::doc::extract_pairs(&node.title);
        let body_pairs = crate::doc::extract_pairs(body_trim);
        title_pairs.iter().any(|tp| {
            body_pairs.iter().any(|bp| {
                crate::query::canon_attr_group(&bp.attr)
                    == crate::query::canon_attr_group(&tp.attr)
                    && crate::doc::canon_value(&bp.value)
                        != crate::doc::canon_value(&tp.value)
            }) && !body_pairs.iter().any(|bp| {
                crate::query::canon_attr_group(&bp.attr)
                    == crate::query::canon_attr_group(&tp.attr)
                    && crate::doc::canon_value(&bp.value)
                        == crate::doc::canon_value(&tp.value)
                    && body_trim.rfind(&bp.value).unwrap_or(0)
                        > body_trim.rfind(&tp.value).unwrap_or(0)
            })
        })
    };
    let title = if !js_trim(&node.title).is_empty() && !title_stale {
        cap_chars(js_trim(&node.title), TITLE_MAX_CHARS)
    } else if !body_trim.is_empty() {
        cap_chars(&summarize_node(body_trim, "").title, TITLE_MAX_CHARS)
    } else {
        "（无标题）".to_string()
    };
    let summary = if body_trim.is_empty() {
        String::new()
    } else {
        summary_layer(body_trim)
    };
    NodeLayers {
        id: node.id.clone(),
        title,
        summary,
        evidence,
        intent_keys: intent_keys_of(node),
        priority: priority_of(&node.kind, node.score.round() as i64, &node.body),
    }
}

/// 注入深度：这条命中在 prompt 里展开到哪一层。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum LayerDepth {
    Title,
    Summary,
    Evidence,
}

impl LayerDepth {
    pub fn as_str(&self) -> &'static str {
        match self {
            LayerDepth::Title => "title",
            LayerDepth::Summary => "summary",
            LayerDepth::Evidence => "evidence",
        }
    }
}

/// 打包后的一条注入项（text 为最终进 prompt 的渲染行）。
#[derive(Debug, Clone, PartialEq)]
pub struct PackedItem {
    pub id: String,
    pub depth: LayerDepth,
    pub text: String,
    pub rank: f64,
    pub priority: Priority,
}

/// 预算打包结果：used_chars 含行间换行，恒 <= budget_chars；
/// dropped 为预算内没放进来的命中数（含重复 id）。
#[derive(Debug, Clone, PartialEq)]
pub struct PackedInjection {
    pub items: Vec<PackedItem>,
    pub used_chars: usize,
    pub budget_chars: usize,
    pub dropped: usize,
}

impl PackedInjection {
    /// 渲染为可直接拼进 prompt 的文本块（无命中时为空串）。
    pub fn render(&self) -> String {
        self.items
            .iter()
            .map(|i| i.text.as_str())
            .collect::<Vec<_>>()
            .join("\n")
    }

    pub fn expanded_count(&self) -> usize {
        self.items
            .iter()
            .filter(|i| i.depth == LayerDepth::Evidence)
            .count()
    }
}

fn render_item(hit: &SearchHit, view: &NodeLayers, depth: LayerDepth) -> String {
    render_item_capped(hit, view, depth, None)
}

/// 纠正标注可截断渲染：标注太长时截 correct 文本保条目，
/// 不许整条丢弃（纠正信息比完整措辞重要）。
fn render_item_capped(
    hit: &SearchHit,
    view: &NodeLayers,
    depth: LayerDepth,
    correct_cap: Option<usize>,
) -> String {
    let body = match depth {
        LayerDepth::Title => "",
        // L3 命中也给摘要（旧版只给标题，居首命中答案值
        // 不进注入、预算空转）；层级只影响证据展开优先级
        LayerDepth::Summary => view.summary.as_str(),
        LayerDepth::Evidence => js_trim(&view.evidence),
    };
    let mut line = if body.is_empty() {
        format!("- 【{}】", view.title)
    } else if body.starts_with(view.title.trim_end_matches('…')) {
        // 摘要/证据以标题句打头时不重复印标题
        format!("- {body}")
    } else {
        format!("- 【{}】{body}", view.title)
    };
    // 纠正/拦截/时序标注必须随注入走，否则摘要层会把旧说法喂给模型
    let cap_correct = |correct: &str| -> String {
        match correct_cap {
            Some(cap) if chars(correct) > cap => {
                let mut t: String = correct.chars().take(cap).collect();
                t.push('…');
                t
            }
            _ => correct.to_string(),
        }
    };
    if let Some(c) = &hit.correction {
        // 删句编辑 correct 为空：渲染已删除/作废，不印空纠正
        if js_trim(&c.correct).is_empty() {
            line.push_str("（纠正：旧说法已删除/作废）");
        } else {
            line.push_str(&format!("（纠正：{}）", cap_correct(&c.correct)));
        }
    } else if let Some(c) = &hit.mistake_blocked {
        if js_trim(&c.correct).is_empty() {
            line.push_str("（旧说法已删除/作废）");
        } else {
            line.push_str(&format!(
                "（旧说法已被纠正，正确为：{}）",
                cap_correct(&c.correct)
            ));
        }
    }
    if hit.temporal.as_deref() == Some("superseded") {
        line.push_str("（旧版，已被新版取代）");
    } else if !hit.superseded_facts.is_empty() {
        // 部分失效：整节点仍有现行事实，只标注失效的那几项
        line.push_str(&format!(
            "（其中{}已被新版取代）",
            hit.superseded_facts.join("、")
        ));
    }
    match hit.temporal.as_deref() {
        Some("prev") => line.push_str("（上一版）"),
        Some("oldest") => line.push_str("（最初版）"),
        _ => {}
    }
    if !hit.shared_keys.is_empty() {
        line.push_str(&format!("（关联：{}）", hit.shared_keys.join("、")));
    }
    line
}

/// 证据是否值得展开：有信息增量 + 直接相关（非图邻居联想）+
/// 不是已被取代/拦截的旧事实 + 相关度靠前或带纠正/时序标注。
fn needs_evidence(hit: &SearchHit, view: &NodeLayers, pos: usize, top_rank: f64) -> bool {
    if hit.node.layer != "L1" && pos >= 3 {
        return false; // L2/L3 居前命中可展开证据，靠后只给摘要
    }
    if hit.vec_src == "graph-neighbor" || hit.mistake_blocked.is_some() {
        return false;
    }
    if hit.temporal.as_deref() == Some("superseded") {
        return false;
    }
    if chars(js_trim(&view.evidence)) <= chars(&view.summary) + EVIDENCE_GAIN_MIN_CHARS {
        return false;
    }
    pos < 3 || hit.rank >= top_rank * 0.35 || hit.correction.is_some() || hit.temporal.is_some()
}

/// 把检索命中按字预算打包成注入块：摘要层优先、证据按需展开。
///
/// - 一阶段（广度）：按 SLC 优先级（P0→P3，同级保命中顺序）逐条
///   放 title+summary；摘要放不下退 title 层，再放不下丢弃该条
///   （继续试后面的小条，不因一条过大堵死全队）。
/// - 二阶段（深度）：剩余预算按命中顺序展开 [`needs_evidence`]
///   的证据层，只付增量字数；增量放不下的跳过试下一条。
/// - 结果恢复命中原顺序（因果链序/相关序不被优先级重排打乱），
///   used_chars 恒 <= budget_chars。hits 应为 search_memory 的
///   返回顺序；重复 id 只保留首次。
pub fn pack_injection(hits: &[SearchHit], budget_chars: usize) -> PackedInjection {
    pack_injection_for_query(hits, budget_chars, "")
}

/// 查询感知打包（审计 0.4.12）：摘要与查询无关会丢答案句——
/// 传入查询后，命中块所在句强制进摘要（挤掉无关句），
/// 摘要仍装不下命中块时强制展开证据（预算硬上限不变，
/// 图邻居/被取代/被拦截仍永不展开）。
pub fn pack_injection_for_query(
    hits: &[SearchHit],
    budget_chars: usize,
    query: &str,
) -> PackedInjection {
    let mut seen: HashSet<&str> = HashSet::new();
    let uniq: Vec<&SearchHit> = hits
        .iter()
        .filter(|h| seen.insert(h.node.id.as_str()))
        .collect();
    let mut views: Vec<NodeLayers> = uniq.iter().map(|h| node_layers(&h.node)).collect();
    // 查询针：内容块优先，属性说法兜底
    let pq = crate::query::parse_query(query);
    let mut needles: Vec<String> = pq
        .chunks
        .iter()
        .filter(|c| c.chars().count() >= 2)
        .cloned()
        .collect();
    for ph in &pq.phrases {
        // 属性说法（预算/负责人 2 字）也是针：内容块粘连
        // （青岚计划预算）不在证据里时靠属性针救援答案句
        if ph.chars().count() >= 2 && !needles.contains(ph) {
            needles.push(ph.clone());
        }
    }
    let mut query_missed: Vec<bool> = vec![false; views.len()];
    if !needles.is_empty() {
        for (i, view) in views.iter_mut().enumerate() {
            // 逐针救援：任一针在摘要里不许跳过其余针的答案句
            let missing: Vec<&String> = needles
                .iter()
                .filter(|n| {
                    view.evidence.contains(n.as_str())
                        && !view.summary.contains(n.as_str())
                })
                .collect();
            if missing.is_empty() {
                continue;
            }
            let sentences = split_sentences(&view.evidence);
            // 每根缺失针取其所在句（去重），缺失针句优先进摘要
            let mut hit_sents: Vec<&String> = Vec::new();
            for needle in &missing {
                if let Some(sent) = sentences
                    .iter()
                    .find(|sent| sent.contains(needle.as_str()))
                {
                    if !hit_sents.contains(&sent) {
                        hit_sents.push(sent);
                    }
                }
            }
            if hit_sents.is_empty() {
                // 针在证据里但切不出整句：无条件展开证据
                query_missed[i] = true;
                continue;
            }
            let mut summary = String::new();
            for sent in &hit_sents {
                if chars(&summary) + chars(sent) <= SUMMARY_MAX_CHARS {
                    summary.push_str(sent);
                }
            }
            if summary.is_empty() {
                // 命中句本身超摘要封顶：截取含针片段并强制展开
                summary = cap_chars(hit_sents[0], SUMMARY_MAX_CHARS);
                query_missed[i] = true;
            } else {
                // 仍有缺失针没进摘要（句太长装不下）：展开证据
                if missing
                    .iter()
                    .any(|n| !summary.contains(n.as_str()))
                {
                    query_missed[i] = true;
                }
                for sent in split_sentences(&view.summary.clone()) {
                    if summary.contains(&sent) {
                        continue;
                    }
                    if chars(&summary) + chars(&sent) <= SUMMARY_MAX_CHARS {
                        summary.push_str(&sent);
                    }
                }
            }
            view.summary = summary;
        }
    }

    // 一阶段顺序：相关性保底先于优先级（审计缺陷 11）——
    // 查询针命中证据/带纠正标注/最高分命中的摘要不许被无关
    // P0 挤到标题层或丢弃；同桶内再按优先级、命中顺序。
    let top_idx = (0..uniq.len()).max_by(|&a, &b| {
        uniq[a]
            .rank
            .partial_cmp(&uniq[b].rank)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| b.cmp(&a))
    });
    let bucket = |i: usize| -> usize {
        let needle_hit = !needles.is_empty()
            && needles.iter().any(|n| views[i].evidence.contains(n.as_str()));
        if needle_hit || uniq[i].correction.is_some() {
            0
        } else if !needles.is_empty() && Some(i) == top_idx {
            // 有查询时最高分命中保底；无查询保持优先级序
            1
        } else {
            2
        }
    };
    let mut order: Vec<usize> = (0..uniq.len()).collect();
    // 有查询时 bucket 内先 rank 后 priority：高相关不许被
    // 低相关高优先挤掉；无查询保持优先级序（P0 先占预算）
    let has_query = !needles.is_empty();
    order.sort_by(|&a, &b| {
        bucket(a).cmp(&bucket(b)).then_with(|| {
            if has_query {
                uniq[b]
                    .rank
                    .partial_cmp(&uniq[a].rank)
                    .unwrap_or(std::cmp::Ordering::Equal)
                    .then_with(|| {
                        views[a].priority.rank().cmp(&views[b].priority.rank())
                    })
            } else {
                views[a]
                    .priority
                    .rank()
                    .cmp(&views[b].priority.rank())
                    .then_with(|| {
                        uniq[b]
                            .rank
                            .partial_cmp(&uniq[a].rank)
                            .unwrap_or(std::cmp::Ordering::Equal)
                    })
            }
        })
        .then_with(|| a.cmp(&b))
    });

    let mut placed: Vec<Option<PackedItem>> = (0..uniq.len()).map(|_| None).collect();
    let mut used = 0usize;
    let cost = |used: usize, text: &str| used + if used > 0 { 1 } else { 0 } + chars(text);
    for &i in &order {
        for depth in [LayerDepth::Summary, LayerDepth::Title] {
            let mut text = render_item(uniq[i], &views[i], depth);
            if cost(used, &text) > budget_chars {
                // 纠正标注截断保条：剩余预算够标题+截断标注时入选
                let correct_len = uniq[i]
                    .correction
                    .as_ref()
                    .or(uniq[i].mistake_blocked.as_ref())
                    .map(|c| chars(&c.correct))
                    .unwrap_or(0);
                if correct_len > 0 {
                    let remaining = budget_chars
                        .saturating_sub(used + if used > 0 { 1 } else { 0 });
                    let overhead = chars(&text).saturating_sub(correct_len) + 1;
                    if remaining > overhead + 8 {
                        text = render_item_capped(
                            uniq[i],
                            &views[i],
                            depth,
                            Some(remaining - overhead),
                        );
                    }
                }
            }
            if cost(used, &text) <= budget_chars {
                used = cost(used, &text);
                placed[i] = Some(PackedItem {
                    id: uniq[i].node.id.clone(),
                    depth,
                    text,
                    rank: uniq[i].rank,
                    priority: views[i].priority,
                });
                break;
            }
        }
    }

    // 二阶段：剩余预算展开证据（只付增量）
    let top_rank = uniq.iter().map(|h| h.rank).fold(0.0f64, f64::max);
    for i in 0..uniq.len() {
        let item = match &placed[i] {
            Some(it) if it.depth == LayerDepth::Summary => it,
            _ => continue,
        };
        // 查询命中块不在摘要里：强制展开证据（仍守邻居/旧版禁令）
        let force = query_missed[i]
            && uniq[i].vec_src != "graph-neighbor"
            && uniq[i].mistake_blocked.is_none()
            && uniq[i].temporal.as_deref() != Some("superseded");
        if !force && !needs_evidence(uniq[i], &views[i], i, top_rank) {
            continue;
        }
        let text = render_item(uniq[i], &views[i], LayerDepth::Evidence);
        let delta = chars(&text).saturating_sub(chars(&item.text));
        if used + delta <= budget_chars {
            used += delta;
            placed[i] = Some(PackedItem {
                depth: LayerDepth::Evidence,
                text,
                ..item.clone()
            });
        }
    }

    let items: Vec<PackedItem> = placed.into_iter().flatten().collect();
    PackedInjection {
        dropped: hits.len() - items.len(),
        used_chars: used,
        budget_chars,
        items,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(id: &str, title: &str, body: &str) -> Node {
        let mut n = Node::new(id, body);
        n.title = title.to_string();
        n
    }

    fn hit(n: Node, rank: f64) -> SearchHit {
        SearchHit {
            node: n,
            rank,
            bm25: rank,
            vec: 0.0,
            vec_src: "local".to_string(),
            temporal: None,
            superseded_facts: Vec::new(),
            chain_hop: None,
            correction: None,
            mistake_blocked: None,
            anchor_id: None,
            shared_keys: Vec::new(),
        }
    }

    const LONG_BODY: &str = "决定青岚计划的预算定为三千五百元，负责人是陈晓峰，截止日期是下周五。团队在周会上确认了这项安排并记录在案，后续工作围绕预算展开推进，采购清单需要逐项核对供应商报价与交付排期。验收标准定为双人复核通过，风险等级中等偏高，合作单位是市图书馆，里程碑为原型演示。会议地点定在三号楼报告厅，目标人数四十五人，核心技术采用分层缓存与链式索引。后续每两周同步一次进度，联调环境提前一周冻结版本，演示材料由负责人统一汇总审核。预算执行情况按月公示，超支部分必须走追加审批流程并留痕备查。";

    #[test]
    fn three_layers_title_summary_evidence() {
        let n = node("n1", "青岚计划预算决定", LONG_BODY);
        let v = node_layers(&n);
        assert_eq!(v.title, "青岚计划预算决定");
        // fact 不可变：证据层逐字等于原文
        assert_eq!(v.evidence, LONG_BODY);
        // 摘要层：封顶、短于证据、保留关键事实句
        assert!(chars(&v.summary) <= SUMMARY_MAX_CHARS + 1, "{}", v.summary);
        assert!(chars(&v.summary) < chars(&v.evidence));
        assert!(v.summary.contains("预算定为三千五百元"), "{}", v.summary);
        // 摘要句来自原文（不新造事实）：去 … 后每句都是原文子串
        for s in split_sentences(v.summary.trim_end_matches('…')) {
            assert!(
                LONG_BODY.contains(s.trim_end_matches('…')),
                "摘要句非原文：{s}"
            );
        }
    }

    #[test]
    fn layers_fallbacks_empty_and_short() {
        // 无标题从正文提炼；短正文摘要即原文
        let v = node_layers(&node("a", "", "负责人是陈晓峰。"));
        assert!(v.title.contains("陈晓峰"), "{}", v.title);
        assert_eq!(v.summary, "负责人是陈晓峰。");
        assert_eq!(v.evidence, "负责人是陈晓峰。");
        // 空节点不 panic，标题占位、摘要空
        let v = node_layers(&node("b", "", ""));
        assert_eq!(v.title, "（无标题）");
        assert_eq!(v.summary, "");
        assert_eq!(v.evidence, "");
        // 超长标题封顶
        let v = node_layers(&node("c", &"题".repeat(50), "正文内容足够长的一句话。"));
        assert!(chars(&v.title) <= TITLE_MAX_CHARS + 1);
        // 单句超长：摘要硬截加 …，证据仍逐字
        let long_sentence = format!("{}。", "细节".repeat(200));
        let v = node_layers(&node("d", "长句", &long_sentence));
        assert!(
            chars(&v.summary) <= SUMMARY_MAX_CHARS + 1,
            "{}",
            chars(&v.summary)
        );
        assert_eq!(v.evidence, long_sentence);
    }

    #[test]
    fn intent_keys_parse_and_generic() {
        let mut n = node("k", "t", "正文。");
        n.tags = "[\"项目甲\", \"决定\", \"C++\"]".into();
        n.sem_keys = "[\"项目甲\",\"预算\",\"财务线\"]".into();
        assert_eq!(
            intent_keys_of(&n),
            vec!["项目甲", "决定", "C++", "预算", "财务线"]
        );
        // 转义与逗号内嵌不切碎
        assert_eq!(
            parse_key_list("[\"a,b\",\"c\\\"d\",\"\\u9879\\u76ee\"]"),
            vec!["a,b", "c\"d", "项目"]
        );
        // 遗留逗号形态与空
        assert_eq!(parse_key_list("[甲, 乙]"), vec!["甲", "乙"]);
        assert!(parse_key_list("[]").is_empty());
        assert!(is_generic_intent_key("决定") && is_generic_intent_key("预算"));
        assert!(!is_generic_intent_key("项目甲") && !is_generic_intent_key("财务线"));
    }

    #[test]
    fn pack_summary_first_then_evidence_with_leftover() {
        let hits = vec![
            hit(node("a", "甲决定", LONG_BODY), 10.0),
            hit(node("b", "乙决定", LONG_BODY), 9.0),
            hit(node("c", "丙决定", LONG_BODY), 8.0),
        ];
        // 预算恰够三条摘要（+2 个行间换行）：全摘要层、无一展开、无一丢弃
        let tight_budget: usize = hits
            .iter()
            .map(|h| chars(&render_item(h, &node_layers(&h.node), LayerDepth::Summary)))
            .sum::<usize>()
            + 2;
        let packed = pack_injection(&hits, tight_budget);
        assert!(packed.used_chars <= packed.budget_chars);
        assert_eq!(packed.items.len(), 3, "{packed:?}");
        assert!(
            packed.items.iter().all(|i| i.depth == LayerDepth::Summary),
            "{packed:?}"
        );
        // 预算充足：高相关命中展开证据，渲染含证据全文
        let packed = pack_injection(&hits, 10_000);
        assert_eq!(packed.expanded_count(), 3, "{packed:?}");
        assert!(packed.render().contains("合作单位是市图书馆"));
        assert!(packed.used_chars <= 10_000);
        assert_eq!(packed.dropped, 0);
        // used 口径 = 渲染文本字数
        assert_eq!(packed.used_chars, chars(&packed.render()));
    }

    #[test]
    fn pack_budget_hard_cap_and_priority_wins() {
        // P3 排前面、P0 排后面，预算只够一条摘要：P0 先占，P3 退标题/丢弃
        let mut p3 = node("p3", "闲谈记录", LONG_BODY);
        p3.kind = "RAG 语义点".into();
        p3.score = 30.0;
        let mut p0 = node("p0", "突破决定", LONG_BODY);
        p0.kind = "TAG 突破点".into();
        p0.score = 90.0;
        let hits = vec![hit(p3, 10.0), hit(p0, 9.0)];
        let one_summary = chars(&render_item(
            &hits[1],
            &node_layers(&hits[1].node),
            LayerDepth::Summary,
        ));
        let packed = pack_injection(&hits, one_summary);
        assert!(packed.used_chars <= one_summary);
        let p0_item = packed
            .items
            .iter()
            .find(|i| i.id == "p0")
            .expect("P0 应入选");
        assert_eq!(p0_item.depth, LayerDepth::Summary);
        assert!(packed
            .items
            .iter()
            .all(|i| i.id != "p3" || i.depth == LayerDepth::Title));
        // 极小/零预算不超支不 panic
        for budget in [0usize, 1, 5] {
            let packed = pack_injection(&hits, budget);
            assert!(packed.used_chars <= budget, "{packed:?}");
            assert_eq!(packed.dropped, 2 - packed.items.len());
        }
        // 重复 id 只注入一次
        let dup = vec![hits[0].clone(), hits[0].clone()];
        let packed = pack_injection(&dup, 10_000);
        assert_eq!(packed.items.len(), 1);
        assert_eq!(packed.dropped, 1);
    }

    #[test]
    fn pack_never_expands_neighbor_superseded_or_blocked() {
        let mut nb = hit(node("nb", "邻居", LONG_BODY), 5.0);
        nb.vec_src = "graph-neighbor".into();
        let mut old = hit(node("old", "旧版", LONG_BODY), 6.0);
        old.temporal = Some("superseded".into());
        let mut blocked = hit(node("blk", "旧说法", LONG_BODY), 7.0);
        blocked.mistake_blocked = Some(crate::search::Correction {
            wrong: "预算2000元".into(),
            correct: "预算3000元".into(),
            source: None,
        });
        let hits = vec![blocked, old, nb];
        let packed = pack_injection(&hits, 100_000);
        assert_eq!(packed.expanded_count(), 0, "{packed:?}");
        // 标注随摘要注入，旧说法不裸奔
        let text = packed.render();
        assert!(
            text.contains("旧说法已被纠正，正确为：预算3000元"),
            "{text}"
        );
        assert!(text.contains("旧版，已被新版取代"), "{text}");
    }
}
