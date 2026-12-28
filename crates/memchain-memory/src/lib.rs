//! 忆链 MemChain 记忆引擎（Rust 真迁移版）。
//!
//! 本 crate 是 `sidecar/server.mjs` 记忆引擎的逐函数迁移，语义与 JS
//! 现行实现对齐（打分权重、阈值、正则等价手写实现、稳定排序），零外部
//! 依赖、纯 std：
//!
//! - [`tokenize`] / [`embed_local`] / [`cosine`]：分词与本地哈希向量
//! - [`parse_query`]：查询理解（同义词组扩展 / 问句套话剥离 / 值约束抽取）
//! - [`doc_entry`]：文档索引项（字段加权 tf + 属性-值对结构抽取）
//! - [`search_memory`]：hybrid（BM25+精确子串+约束+结构+向量+TAG+草案
//!   让位+时序取代+因果链扩张）与 bm25 基线两种模式
//! - [`apply_mistakes`]：记错本拦截/纠正优先
//! - [`summarize_node`] / [`near_dup`]：节点提炼总结与近重复判定
//! - [`extract_nodes`]：会话消息提炼为记忆节点（extractNodes 纯逻辑）
//! - [`analyze_prompt`] / [`local_optimize_prompt`]：提示词优化本地规则
//! - [`node_layers`] / [`pack_injection`]：fact-intent 三层视图
//!   （title/summary/evidence，证据逐字不可变）与摘要层优先、
//!   证据按需展开的注入预算打包
//! - [`plan_budget_layers`] / [`plan_slc_demotion`] /
//!   [`assess_slc_pressure`]：SLC 预算感知分层（容量随 1M 工作
//!   预算缩放，替代固定数量 rank<4/12）、三相位降级回收与
//!   自动触发判据（audit-20261224 P1）
//!
//! 与 JS 版的差异（有意为之，调用方需知晓）：
//! - 无状态：JS 版的 SLC 预取/加成是进程内状态，这里以
//!   [`SearchOptions::boosts`] / [`SearchOptions::prefetch_ids`] 显式传入，
//!   统计计数仍归调用方（sidecar）维护。
//! - 无远程 embedding：配置了真向量提供商时由 sidecar 走 JS 路径，
//!   本 crate 只做本地哈希向量（`vec_src = "local"`）。
//! - 索引缓存：doc_entry 内容签名缓存（同 JS），长驻进程热查复用；
//!   内容变签名必变，不吃旧索引。

mod context;
mod gate;
mod mistake_queue;
mod doc;
mod extract;
mod intent;
mod layers;
mod priority;
mod prompt;
mod query;
mod search;
mod slc;
mod text;
mod tree_scope;

pub use context::{
    expand_continuation_query, is_continuation_query, pack_history, quote_aware_query,
    quote_related, split_quote_blocks, HistoryTurn,
};
pub use layers::{
    intent_keys_of, is_generic_intent_key, node_layers, pack_injection, pack_injection_for_query,
    parse_key_list,
    LayerDepth, NodeLayers, PackedInjection, PackedItem, SUMMARY_MAX_CHARS, TITLE_MAX_CHARS,
};
pub use doc::{doc_entry, AttrValue, DocEntry};
pub use intent::{
    derive_intents, intent_frontier, intent_state_of, render_intent_frontier,
    render_intent_frontier_for_query, IntentState, WorkIntent,
};
pub use extract::{
    extract_nodes, extract_nodes_suppressed, extract_sem_keys, tombstone_hash, ExtractMessage,
    ExtractedNode,
};
pub use priority::{
    has_strong_signal, is_filler_sentence, is_hypothetical_sentence, is_pure_question,
    priority_of, worth_remembering, Priority,
};
pub use prompt::{analyze_prompt, local_optimize_prompt, OptimizedPrompt, PromptAnalysis};
pub use query::{canon_attr, parse_query, Constraints, ParsedQuery, SYN_GROUPS};
pub use search::{
    apply_mistakes, clamp_limit, search_memory, Correction, Mistake, Node, RemoteVectors,
    SearchHit, SearchMode, SearchOptions,
};
pub use slc::{
    assess_slc_pressure, plan_budget_layers, plan_slc_demotion, slc_form_tokens, SlcAssignment,
    SlcBudgetConfig, SlcDemotion, SlcDemotionPlan, SlcLayer, SlcLayerPlan, SlcPressure,
    SLC_DEFAULT_BUDGET_TOKENS,
};
pub use tree_scope::{
    ancestors_of, descendants_of, is_key_node, resolve_scope, subtree_of, MemoryScope,
    ShareGroupRef,
};
pub use text::{
    cosine, embed_local, is_chatter, near_dup, norm_text, split_sentences, summarize_node,
    tokenize, Summary,
};

/// JS `String.length`（UTF-16 码元数）。打分里凡 JS 用 `.length` 的地方
/// 都走这里，保证含增补平面字符时与 JS 一致；普通中文与 char 数相同。
pub(crate) fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// JS `\s` 字符类（White_Space + U+FEFF），与 Rust `char::is_whitespace`
/// 略有差异（JS 含 U+FEFF、不含 U+0085），逐项对齐。
pub(crate) fn is_js_space(c: char) -> bool {
    matches!(
        c,
        ' ' | '\t' | '\n' | '\u{000B}' | '\u{000C}' | '\r' | '\u{00A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// JS `String.trim()` 等价（按 `\s` 字符类）。
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// 子串包含任一（JS 正则 `a|b|c` 的 `.test()` 等价，字面量分支）。
pub(crate) fn contains_any(s: &str, needles: &[&str]) -> bool {
    needles.iter().any(|n| s.contains(n))
}

/// 更新动词共用表（长词优先）：属性-值抽取的系词位、时序
/// 更新标记、更正句判定、强信号共用同一张表。旧版各处各维护
/// 一份，涨回/定回/切回/恢复至等只在一处有、别处缺，更新版
/// 抽得到对却不算更新标记（同毫秒平述被旧版压过，审计 0.4.17）。
pub(crate) const UPDATE_VERBS: &[&str] = &[
    "重新定为", "再次定为", "推迟到", "提前到", "调整到", "延期到", "改期到",
    "恢复为", "恢复到", "恢复至", "恢复成", "还原为", "还原到", "还原至",
    "更新为", "调整为", "改为", "改成", "改到", "改至", "调到", "调至",
    "换成", "换为", "涨回", "降回", "升回", "定回", "切回", "转回", "设回",
    "改回", "调回", "换回", "回到", "涨到", "降到", "升到", "涨至", "降至",
    "升至", "涨为", "降为", "升为",
];

/// 更新表述标记 = 更新动词 + 定版/以此为准类断言。
pub(crate) const UPDATE_MARKERS: &[&str] = &[
    "重新定为", "再次定为", "推迟到", "提前到", "调整到", "延期到", "改期到",
    "恢复为", "恢复到", "恢复至", "恢复成", "还原为", "还原到", "还原至",
    "更新为", "调整为", "改为", "改成", "改到", "改至", "调到", "调至",
    "换成", "换为", "涨回", "降回", "升回", "定回", "切回", "转回", "设回",
    "改回", "调回", "换回", "回到", "涨到", "降到", "升到", "涨至", "降至",
    "升至", "涨为", "降为", "升为",
    "以此为准", "最新决定", "重新定", "改定", "定版", "最终决定",
];

pub(crate) fn has_update_marker(body: &str) -> bool {
    contains_any(body, UPDATE_MARKERS)
}

/// 定版/确认断言：草案标题/草案提及被定版更新豁免，不许
/// tentative 永久压住定版版（审计 0.4.17）。
pub(crate) const FINAL_ASSERTION_MARKERS: &[&str] = &[
    "定版", "以此为准", "已确认", "已经确认", "正式确认", "确认通过", "拍板",
    "已经确定", "正式确定", "已定版", "最终决定", "最新决定", "正式发布", "核定为",
];

/// 标题定版断言：强标记（定版/以此为准/最新决定…）在标题
/// 即豁免；弱确认词（已确认）只在短标题才算——标题是正文
/// 前缀时「…负责人已经确认」不许豁免同节点草案对。
pub(crate) fn has_title_final_assertion(title: &str) -> bool {
    const STRONG: &[&str] = &[
        "定版", "以此为准", "最新决定", "最终决定", "正式发布", "核定为", "拍板",
    ];
    STRONG.iter().any(|m| title.contains(m))
        || (js_len(title) <= 12 && has_final_assertion(title))
}

pub(crate) fn has_final_assertion(text: &str) -> bool {
    // 否定守卫：尚未确认通过/未定版/还没确认不是定版断言
    FINAL_ASSERTION_MARKERS.iter().any(|marker| {
        text.match_indices(marker).any(|(at, _)| {
            let before = &text[..at];
            !["尚未", "还没", "没有", "未曾", "未", "不曾", "别"]
                .iter()
                .any(|neg| before.ends_with(neg))
        })
    })
}

/// JS `+x.toFixed(3)` 等价舍入（打分对外口径）。
pub(crate) fn round3(x: f64) -> f64 {
    (x * 1000.0).round() / 1000.0
}

pub use gate::{gate_injection_hits, gate_recall, GateConfig, GateDecision};
pub use mistake_queue::{
    is_expired_pending_source, is_pending_source, parse_pending_source, pending_source,
    PENDING_SOURCE_PREFIX,
};
