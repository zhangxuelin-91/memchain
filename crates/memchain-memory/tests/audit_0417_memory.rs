//! 0.4.17 记忆审计回归（探针确证缺陷）：主体过合并、无标点多事实、
//! 草案标题定版、同时序、墓碑/近重复、注入针救援、intent 误关误并误开，
//! 及属性窄归一/同值异写/历史问法/实体键配额/图邻居/注入排序/frontier/context。

use memchain_memory::*;
use std::collections::HashSet;

fn fact(id: &str, body: &str, created: i64) -> Node {
    let mut n = Node::new(id, body);
    n.session_id = "s1".into();
    n.kind = "TAG 关键点".into();
    n.score = 80.0;
    n.created = created;
    n
}
fn search(q: &str, nodes: &[Node]) -> Vec<SearchHit> {
    search_memory(q, 8.0, nodes, &[], &SearchOptions::default())
}
fn pairs(body: &str) -> Vec<AttrValue> {
    doc_entry(&fact("x", body, 1000)).pairs
}

// 1 主体归一过合并
#[test]
fn subject_category_not_overmerged() {
    // 青岚系统与青岚计划是不同主体，不许同组取代
    let nodes = vec![
        fact("sys", "青岚系统的预算是2000元，记录在案。", 1000),
        fact("plan", "青岚计划的预算是3000元，记录在案。", 2000),
    ];
    let hits = search("青岚系统预算是多少", &nodes);
    assert_eq!(hits[0].node.id, "sys", "{hits:?}");
    assert_ne!(hits[0].temporal.as_deref(), Some("superseded"));
    // 同类别名仍合并：青岚项目新版取代青岚计划旧版
    let nodes = vec![
        fact("old", "青岚计划的预算是2000元，记录在案。", 1000),
        fact("new", "青岚项目的预算改为3000元，以此为准。", 2000),
    ];
    let hits = search("青岚计划预算是多少", &nodes);
    assert_eq!(hits[0].node.id, "new", "{hits:?}");
    let old = hits.iter().find(|h| h.node.id == "old").unwrap();
    assert_eq!(old.temporal.as_deref(), Some("superseded"));
}

#[test]
fn long_subjects_sharing_tail_not_merged() {
    // 长主体只差头部、尾部 12 字相同：截断撞组会互相取代
    let a = "华东智能制造协同创新中心青岚计划";
    let b = "华南智能制造协同创新中心青岚计划";
    let nodes = vec![
        fact("a", &format!("{a}的预算是2000元，记录在案。"), 1000),
        fact("b", &format!("{b}的预算是3000元，记录在案。"), 2000),
    ];
    let hits = search(&format!("{a}预算是多少"), &nodes);
    assert_eq!(hits[0].node.id, "a", "{hits:?}");
    assert_ne!(hits[0].temporal.as_deref(), Some("superseded"), "{hits:?}");
}

// 2 无标点多事实
#[test]
fn unpunctuated_multi_fact_values_not_swallowed() {
    let ps = pairs("青岚计划负责人是李娜预算是3000元地点是三号楼报告厅");
    assert!(
        ps.iter().any(|p| p.attr == "负责人" && p.value == "李娜" && p.subject == "青岚计划"),
        "{ps:?}"
    );
    assert!(
        ps.iter().any(|p| p.attr == "预算" && p.value.starts_with("3000")),
        "{ps:?}"
    );
    assert!(
        ps.iter().any(|p| (p.attr == "地点" || p.attr == "会议地点") && p.value.contains("三号楼")),
        "{ps:?}"
    );
}

#[test]
fn co_leads_extract_multiple_values() {
    for body in [
        "青岚计划由李娜和王强共同负责，预算确认。",
        "青岚计划负责人是李娜和王强，预算确认。",
        "青岚计划由李娜与王强共同担任负责人，预算确认。",
    ] {
        let ps = pairs(body);
        let leads: Vec<&str> = ps
            .iter()
            .filter(|p| p.attr == "负责人")
            .map(|p| p.value.as_str())
            .collect();
        assert!(leads.contains(&"李娜") && leads.contains(&"王强"), "{body} -> {ps:?}");
    }
    // 共同负责人节点不被自己另一值标 superseded
    let nodes = vec![fact("co", "青岚计划由李娜和王强共同负责，记录在案。", 1000)];
    let hits = search("青岚计划负责人是谁", &nodes);
    assert_ne!(hits[0].temporal.as_deref(), Some("superseded"), "{hits:?}");
}

// 3 草案标题定版
#[test]
fn draft_title_finalized_update_wins() {
    let mut old = fact("old", "青岚计划的预算是2000元，记录在案。", 1000);
    old.title = "青岚计划预算".into();
    let mut new = fact("new", "青岚计划的预算定版为3000元，以此为准。", 2000);
    new.title = "青岚计划草案".into();
    let hits = search("青岚计划预算是多少", &[old, new]);
    assert_eq!(hits[0].node.id, "new", "{hits:?}");
    assert_eq!(hits[0].temporal.as_deref(), Some("latest"));
}

// 4 同时序 / 更新动词 / 单消息后值
#[test]
fn same_ms_plain_update_uses_input_order() {
    let nodes = vec![
        fact("old", "青岚计划的预算是2000元，记录在案。", 1000),
        fact("new", "青岚计划的预算是3000元，记录在案。", 1000),
    ];
    let hits = search("青岚计划预算是多少", &nodes);
    assert_eq!(hits[0].node.id, "new", "{hits:?}");
    assert_eq!(hits[0].temporal.as_deref(), Some("latest"));
    let old = hits.iter().find(|h| h.node.id == "old").unwrap();
    assert_eq!(old.temporal.as_deref(), Some("superseded"));
}

#[test]
fn restore_verb_forms_are_update_markers() {
    for body in [
        "青岚计划的预算涨回3000元。",
        "青岚计划的预算定回3000元。",
        "青岚计划的负责人切回李娜。",
        "青岚计划的预算恢复至3000元。",
        "青岚计划的预算降至2000元。",
    ] {
        let ps = pairs(body);
        assert!(
            ps.iter().any(|p| ["预算", "负责人"].contains(&p.attr.as_str())
                && (p.value.starts_with("3000") || p.value.starts_with("2000") || p.value == "李娜")),
            "{body} -> {ps:?}"
        );
        // 同毫秒：带更新动词者胜出，哪怕传入在前
        let old_body = if body.contains("负责人") {
            "青岚计划的负责人是王强，记录在案。"
        } else {
            "青岚计划的预算是9999元，记录在案。"
        };
        let q = if body.contains("负责人") { "青岚计划负责人是谁" } else { "青岚计划预算是多少" };
        let nodes = vec![fact("new", body, 1000), fact("old", old_body, 1000)];
        let hits = search(q, &nodes);
        assert_eq!(hits[0].node.id, "new", "{body} {hits:?}");
    }
}

#[test]
fn single_message_later_value_supersedes_earlier_in_extract() {
    let msgs = vec![ExtractMessage {
        role: "user".into(),
        text: "青岚计划的预算是2000元。青岚计划的预算是3000元，已经确认记录在案。".into(),
        created: 1000,
    }];
    let nodes = extract_nodes(&msgs, &[], 999);
    assert!(!nodes.is_empty(), "{nodes:?}");
    let all: String = nodes.iter().map(|n| format!("{}|{}", n.title, n.body)).collect();
    assert!(all.contains("3000"), "{nodes:?}");
    assert!(!all.contains("2000"), "前值应被剔除/标记，不与现值并列：{nodes:?}");
}

// 5 墓碑 / near_dup 子集
#[test]
fn tombstone_one_sentence_keeps_rest_of_message() {
    let dead = "青岚计划的预算是2000元。";
    let suppressed: HashSet<String> = [tombstone_hash(dead)].into_iter().collect();
    let msgs = vec![ExtractMessage {
        role: "user".into(),
        text: format!("{dead}雾桥项目的会议地点定在图书馆，负责人是王强，已经确认。"),
        created: 1000,
    }];
    let nodes = extract_nodes_suppressed(&msgs, &[], 999, &suppressed, &[]);
    assert!(
        nodes.iter().any(|n| n.body.contains("图书馆")),
        "墓碑句不许杀全消息：{nodes:?}"
    );
    assert!(nodes.iter().all(|n| !n.body.contains("2000")), "{nodes:?}");
}

#[test]
fn near_dup_subset_with_new_fact_not_duplicate() {
    let b = "青岚计划的预算定为三千五百元，负责人是陈晓峰，已经确认记录在案，团队周会上同步了安排并记录，后续工作围绕预算展开推进，采购清单逐项核对。地点报告厅。";
    let a = "青岚计划的预算定为三千五百元，负责人是陈晓峰，已经确认记录在案，团队周会上同步了安排并记录，后续工作围绕预算展开推进，采购清单逐项核对。";
    assert!(!near_dup(a, b), "子集+新增事实不是近重复");
    assert!(near_dup(a, a));
}

// 6 注入针救援
#[test]
fn injection_rescues_each_missing_needle_sentence() {
    // 摘要含青岚计划但答案句（预算）被挤掉：逐针救援/展开
    let body = "决定青岚计划负责人是陈晓峰，团队在周会上确认了这项安排并记录在案，后续工作围绕负责人展开推进，采购清单需要逐项核对供应商报价。        决定青岚计划会议地点定在三号楼报告厅，团队确认了这项安排并记录在案，演示材料由负责人统一汇总审核，联调环境提前一周冻结版本。        决定青岚计划截止日期是下周五，团队确认了这项安排并记录在案，验收标准定为双人复核通过，风险等级中等偏高需要持续跟踪处理。        青岚计划的预算是三千五百元。";
    let mut n = fact("a", body, 1000);
    n.title = "青岚计划推进".into();
    let hits = search("青岚计划预算是多少", &[n]);
    let packed = pack_injection_for_query(&hits, 185, "青岚计划预算是多少");
    assert!(
        packed.render().contains("三千五百元"),
        "答案句不许丢：{}",
        packed.render()
    );
}

// 7 intent
fn intent_node(id: &str, title: &str, body: &str, created: i64) -> Node {
    let mut n = fact(id, body, created);
    n.title = title.into();
    n
}

#[test]
fn intent_close_respects_object_words() {
    // 联调接口完成不许关联调数据意图
    let open = intent_node("o", "下一步联调数据", "下一步完成青岚计划联调数据任务，负责人陈晓峰。", 100);
    let done = intent_node("d", "联调接口完成", "青岚计划联调接口任务已完成，验收通过。", 200);
    let frontier = intent_frontier(&[open, done], 5);
    assert_eq!(frontier.len(), 1, "{frontier:?}");
    assert_eq!(frontier[0].id, "o");
}

#[test]
fn intent_close_respects_full_entity_name() {
    // 青岚系统完成不许关青岚计划意图（词干相同、类别不同）
    let open = intent_node("o", "下一步联调", "下一步完成青岚计划联调任务，负责人陈晓峰。", 100);
    let done = intent_node("d", "联调完成", "青岚系统联调任务已完成，验收通过。", 200);
    let frontier = intent_frontier(&[open, done], 5);
    assert_eq!(frontier.len(), 1, "{frontier:?}");
}

#[test]
fn intent_title_dedup_checks_entity() {
    let a = intent_node("a", "下一步联调", "下一步完成青岚计划联调任务。", 100);
    let b = intent_node("b", "下一步联调", "下一步完成雾桥项目联调任务。", 200);
    let frontier = intent_frontier(&[a, b], 5);
    assert_eq!(frontier.len(), 2, "同标题不同实体不许误并：{frontier:?}");
}

#[test]
fn intent_open_question_hypothesis_guard() {
    for body in [
        "下一步要不要完成青岚计划联调？",
        "如果下一步完成青岚计划联调，会有什么影响？",
        "青岚计划是公司重点项目，预算已经确认。",
        "青岚计划目标是八十人，记录在案。",
    ] {
        let n = intent_node("x", "记录", body, 100);
        assert_ne!(intent_state_of(&n), Some(IntentState::Open), "{body}");
    }
    // 陈述式下一步仍 Open
    let n = intent_node("y", "下一步联调", "下一步完成青岚计划联调任务。搞定了吗？", 100);
    assert_eq!(intent_state_of(&n), Some(IntentState::Open));
}

// 8 属性窄归一
#[test]
fn attr_grouping_narrow_but_query_expands() {
    // 人数与规模异属性：规模更新不取代人数
    let nodes = vec![
        fact("people", "青岚计划的人数是80人，记录在案。", 1000),
        fact("scale", "青岚计划的规模改为大型，记录在案。", 2000),
    ];
    let hits = search("青岚计划人数是多少", &nodes);
    assert_eq!(hits[0].node.id, "people", "{hits:?}");
    assert_ne!(hits[0].temporal.as_deref(), Some("superseded"));
    // 预算与费用异属性
    let nodes = vec![
        fact("budget", "青岚计划的预算是3000元，记录在案。", 1000),
        fact("cost", "青岚计划的费用是2500元，记录在案。", 2000),
    ];
    let hits = search("青岚计划预算是多少", &nodes);
    assert_eq!(hits[0].node.id, "budget", "{hits:?}");
    assert_ne!(hits[0].temporal.as_deref(), Some("superseded"));
    // 时间与日期异属性
    let nodes = vec![
        fact("time", "青岚计划的时间是下午三点，记录在案。", 1000),
        fact("date", "青岚计划的日期是下周五，记录在案。", 2000),
    ];
    let hits = search("青岚计划时间是几点", &nodes);
    assert_eq!(hits[0].node.id, "time", "{hits:?}");
    assert_ne!(hits[0].temporal.as_deref(), Some("superseded"));
    // 会议时间不拆组：无的句式与的句式同组取代
    let nodes = vec![
        fact("old", "青岚计划的会议时间是下午两点，记录在案。", 1000),
        fact("new", "青岚计划会议时间改到下午三点，记录在案。", 2000),
    ];
    let hits = search("青岚计划会议时间是几点", &nodes);
    assert_eq!(hits[0].node.id, "new", "{hits:?}");
    let old = hits.iter().find(|h| h.node.id == "old").unwrap();
    assert_eq!(old.temporal.as_deref(), Some("superseded"), "{hits:?}");
}

// 9 同值异写
#[test]
fn same_value_different_writings_not_conflict() {
    for (a, b) in [
        ("青岚计划的预算是￥3500，记录在案。", "青岚计划的预算是3500元，记录在案。"),
        ("青岚计划的预算是二点五万元，记录在案。", "青岚计划的预算是25000元，记录在案。"),
        ("青岚计划的预算是2万5千元，记录在案。", "青岚计划的预算是25000元，记录在案。"),
        ("青岚计划的预算是2万5，记录在案。", "青岚计划的预算是25000元，记录在案。"),
    ] {
        let nodes = vec![fact("a", a, 1000), fact("b", b, 2000)];
        let hits = search("青岚计划预算是多少", &nodes);
        assert!(
            hits.iter().all(|h| h.temporal.as_deref() != Some("superseded")),
            "{a} vs {b}: {hits:?}"
        );
    }
}

// 10 历史问法
#[test]
fn historical_query_forms() {
    let nodes = vec![
        fact("old", "青岚计划的预算是2000元，记录在案，青岚计划预算反复确认。", 1000),
        fact("new", "青岚计划的预算改为3000元，以此为准。", 2000),
    ];
    for q in [
        "青岚计划预算上一版是多少",
        "青岚计划预算改之前是多少",
        "青岚计划上次的预算是多少",
    ] {
        let hits = search(q, &nodes);
        assert_eq!(hits[0].node.id, "old", "q={q} {hits:?}");
    }
}

// 13 实体键配额 / 版本碎键
#[test]
fn sem_keys_bucket_keeps_person_and_attr_no_version_fragment() {
    let keys = extract_sem_keys(
        "青岚计划、雾桥项目、星野工程、澜江课题、云帆系统、沧海平台联合推进，负责人是陈晓峰，预算三千五百元，版本 v0.4.16 已经发布确认。",
    );
    assert!(keys.contains(&"陈晓峰".to_string()), "人名键保住：{keys:?}");
    assert!(keys.contains(&"预算".to_string()), "属性键保住：{keys:?}");
    assert!(
        !keys.iter().any(|k| k == "v0" || k == "V0"),
        "版本号碎键不许入：{keys:?}"
    );
    assert!(keys.len() <= 8, "{keys:?}");
}

// 14 图邻居变体双计 / 弱邻居配额
#[test]
fn graph_neighbor_variant_keys_not_double_counted() {
    let mut a = fact("a", "青岚计划预算三千五百元已经确认，负责人推进。", 3000);
    a.tags = "[\"青岚计划\",\"青岚\",\"财务线\"]".into();
    let mut nb = fact("nb", "供应商交付排期与验收节点已经排定，下周联调。", 2000);
    nb.tags = "[\"青岚计划\",\"青岚\",\"财务线\"]".into();
    let hits = search("预算多少", &[a, nb]);
    let nb_hit = hits.iter().find(|h| h.node.id == "nb").expect("邻居应召回");
    assert_eq!(nb_hit.vec_src, "graph-neighbor", "{hits:?}");
    assert!(
        !(nb_hit.shared_keys.contains(&"青岚计划".to_string())
            && nb_hit.shared_keys.contains(&"青岚".to_string())),
        "变体双计：{:?}",
        nb_hit.shared_keys
    );
}

// 15 注入 bucket rank 先于 priority / 纠正标注截断
#[test]
fn injection_bucket_rank_before_priority() {
    // 同 bucket（都命中针）内高 rank P3 先于低 rank P0 占摘要预算
    let long = "青岚计划预算安排已经确认，采购清单逐项核对供应商报价与交付排期，演示材料统一汇总审核，联调环境提前冻结，预算执行按月公示留痕。";
    let mut hi = fact("hi", long, 1000);
    hi.kind = "RAG 语义点".into();
    hi.score = 30.0;
    hi.title = "高相关".into();
    let mut lo = fact("lo", long, 1000);
    lo.kind = "TAG 突破点".into();
    lo.score = 95.0;
    lo.title = "低相关突破".into();
    let mk = |n: Node, rank: f64| SearchHit {
        node: n,
        rank,
        bm25: rank,
        vec: 0.0,
        vec_src: "local".into(),
        temporal: None,
        superseded_facts: Vec::new(),
        chain_hop: None,
        correction: None,
        mistake_blocked: None,
        anchor_id: None,
        shared_keys: Vec::new(),
    };
    let hits = vec![mk(lo, 1.0), mk(hi, 10.0)];
    // 预算只够一条摘要+一条标题
    let packed = pack_injection_for_query(&hits, 120, "青岚计划预算");
    let hi_item = packed.items.iter().find(|i| i.id == "hi").expect("hi 入选");
    assert_eq!(hi_item.depth, LayerDepth::Summary, "{packed:?}");
}

#[test]
fn injection_correction_annotation_truncated_not_dropped() {
    let mut n = fact("a", "青岚计划预算安排已经确认记录在案，后续推进。", 1000);
    n.title = "青岚计划预算".into();
    let hit = SearchHit {
        node: n,
        rank: 10.0,
        bm25: 10.0,
        vec: 0.0,
        vec_src: "local".into(),
        temporal: None,
        superseded_facts: Vec::new(),
        chain_hop: None,
        correction: Some(Correction {
            wrong: "预算2000元".into(),
            correct: format!("青岚计划的预算是3000元，{}", "详细说明".repeat(60)),
            source: None,
        }),
        mistake_blocked: None,
        anchor_id: None,
        shared_keys: Vec::new(),
    };
    let packed = pack_injection(&[hit], 90);
    assert_eq!(packed.items.len(), 1, "纠正条不许整条丢：{packed:?}");
    assert!(packed.render().contains("纠正"), "{}", packed.render());
    assert!(packed.used_chars <= 90);
}

// 17 frontier 截止紧迫 + render 预算贪心
#[test]
fn frontier_deadline_urgency_first() {
    let later = intent_node("later", "下一步验收", "下一步完成青岚计划验收任务，下周截止。", 300);
    let urgent = intent_node("urgent", "下一步联调", "下一步完成雾桥项目联调任务，今天截止。", 100);
    let frontier = intent_frontier(&[later, urgent], 5);
    assert_eq!(frontier[0].id, "urgent", "{frontier:?}");
}

#[test]
fn frontier_render_budget_greedy_skips_oversize() {
    // 前排长标题装不下时，后排短条仍应进预算
    let mut nodes = Vec::new();
    for i in 0..5 {
        nodes.push(intent_node(
            &format!("long{i}"),
            &format!("下一步完成第{i}项非常非常长的联调验收排期材料汇总审核任务安排"),
            &format!("下一步完成青岚计划第{i}项联调任务，负责人确认。"),
            500 - i as i64,
        ));
    }
    nodes.push(intent_node("short", "下一步交表", "下一步完成雾桥项目交表任务。", 100));
    let text = render_intent_frontier(&nodes, 60);
    assert!(text.contains("交表"), "预算贪心应跳过超长条：{text}");
    assert!(text.chars().count() <= 60, "{text}");
}

// 18 context 早期 P0 决定不先丢
#[test]
fn pack_history_keeps_early_p0_decision() {
    let mut turns = vec![HistoryTurn {
        role: "user".into(),
        text: "决定：青岚计划预算定版为三千五百元，以此为准，不要再改。".into(),
    }];
    for i in 0..8 {
        turns.push(HistoryTurn {
            role: if i % 2 == 0 { "user".into() } else { "assistant".into() },
            text: format!("讨论第{i}个普通话题，{}", "细节内容说明补充。".repeat(30)),
        });
    }
    turns.push(HistoryTurn {
        role: "user".into(),
        text: "当前问题：预算是多少？".into(),
    });
    let packed = pack_history(&turns, 420);
    assert!(
        packed.iter().any(|t| t.text.contains("定版为三千五百元")),
        "早期 P0 决定不许先丢：{packed:?}"
    );
    assert_eq!(packed.last().unwrap().text, "当前问题：预算是多少？");
}

