//! fact-intent 三层视图 + 摘要优先注入打包 + 图邻居召回强化回归。
//!
//! 邻居召回口径：共享意图键 >=2 且至少 1 个实质键才召回（只共享
//! 决定/计划/预算等泛化键不召回）；邻居分封顶 0.5 倍锚点、不反超
//! 锚点；多锚点命中同一邻居取最高分。

use memchain_memory::{
    node_layers, pack_injection, search_memory, LayerDepth, Node, SearchOptions,
};

fn fact(id: &str, body: &str, created: i64) -> Node {
    let mut n = Node::new(id, body);
    n.title = body.chars().take(24).collect();
    n.created = created;
    n
}

#[test]
fn graph_neighbor_recall_rate_and_no_generic_false_recall() {
    // 20 个项目：锚点（可被词面查到）+ 邻居（词面与查询零重合，
    // 只靠意图边）+ 干扰（与锚点只共享决定/计划两个泛化键）
    let names = [
        "青岚", "雾桥", "星野", "澜江", "枫屿", "云杉", "沧海", "白鹭", "金穗", "松涛", "竹影",
        "梅岭", "荷塘", "雪原", "晨光", "晚霞", "清泉", "碧空", "丹枫", "银杏",
    ];
    let mut nodes: Vec<Node> = Vec::new();
    for (i, name) in names.iter().enumerate() {
        let mut anchor = fact(
            &format!("anchor-{i}"),
            &format!(
                "{name}计划的预算是{}元，负责人推进并确认记录。",
                3000 + i * 100
            ),
            3000 + i as i64,
        );
        anchor.tags = format!("[\"决定\",\"计划\",\"甲{i}线\"]");
        anchor.sem_keys = format!("[\"财务{i}组\",\"联调{i}窗\"]");
        let mut neighbor = fact(
            &format!("neighbor-{i}"),
            &format!("供应商交付排期代号{i}与验收节点已经排定，下周联调确认无误。"),
            2000 + i as i64,
        );
        neighbor.tags = anchor.tags.clone();
        neighbor.sem_keys = anchor.sem_keys.clone();
        let mut distractor = fact(
            &format!("dist-{i}"),
            &format!("日常排班记录代号{i}，采购事项后续跟进确认处理。"),
            1000 + i as i64,
        );
        distractor.tags = "[\"决定\",\"计划\"]".into();
        distractor.sem_keys = "[\"预算\",\"负责人\"]".into();
        nodes.extend([anchor, neighbor, distractor]);
    }

    let (mut anchor_top1, mut neighbor_recall, mut false_neighbor) = (0, 0, 0);
    for (i, name) in names.iter().enumerate() {
        let hits = search_memory(
            &format!("{name}计划预算多少"),
            8.0,
            &nodes,
            &[],
            &SearchOptions::default(),
        );
        if hits.first().map(|h| h.node.id.as_str()) == Some(format!("anchor-{i}").as_str()) {
            anchor_top1 += 1;
        }
        if hits
            .iter()
            .any(|h| h.node.id == format!("neighbor-{i}") && h.vec_src == "graph-neighbor")
        {
            neighbor_recall += 1;
        }
        false_neighbor += hits
            .iter()
            .filter(|h| h.vec_src == "graph-neighbor" && h.node.id != format!("neighbor-{i}"))
            .count();
    }
    let total = names.len() as f64;
    println!(
        "graph-neighbor: anchor Acc@1={:.1}% neighbor Recall={:.1}% false-neighbor={}",
        anchor_top1 as f64 / total * 100.0,
        neighbor_recall as f64 / total * 100.0,
        false_neighbor
    );
    assert!(
        anchor_top1 as f64 / total >= 0.95,
        "anchor_top1={anchor_top1}"
    );
    assert!(
        neighbor_recall as f64 / total >= 0.95,
        "neighbor_recall={neighbor_recall}"
    );
    assert_eq!(false_neighbor, 0, "只共享泛化键的节点不许被邻居召回");
}

#[test]
fn graph_neighbor_rank_capped_below_anchor() {
    // 共享 8 个键：旧口径 0.32*8/2=1.28 倍锚点会反超锚点，现封顶 0.5
    let keys = "[\"甲线\",\"乙组\",\"丙窗\",\"丁队\",\"戊班\",\"己室\",\"庚号\",\"辛列\"]";
    let mut anchor = fact("a", "青岚计划预算三千五百元已经确认，负责人推进。", 3000);
    anchor.tags = keys.into();
    let mut neighbor = fact("nb", "供应商交付排期与验收节点已经排定，下周联调。", 2000);
    neighbor.tags = keys.into();
    let hits = search_memory(
        "青岚计划预算多少",
        5.0,
        &[anchor, neighbor],
        &[],
        &SearchOptions::default(),
    );
    assert_eq!(hits[0].node.id, "a", "hits={hits:?}");
    let nb = hits.iter().find(|h| h.node.id == "nb").expect("邻居应召回");
    assert_eq!(nb.vec_src, "graph-neighbor");
    assert!(
        nb.rank <= hits[0].rank * 0.5 + 0.001,
        "邻居分封顶 0.5 倍锚点：nb={} anchor={}",
        nb.rank,
        hits[0].rank
    );
}

#[test]
fn graph_neighbor_multi_anchor_takes_max() {
    // 邻居与强锚点共享 2 键、与次锚点共享 6 键：取最高分，
    // 不许只记先遇到的强锚点衰减分（0.32 倍）
    let mut a1 = fact("a1", "青岚计划预算三千五百元，青岚计划预算确认推进。", 3000);
    a1.tags = "[\"甲线\",\"乙组\"]".into();
    let mut a2 = fact("a2", "青岚计划预算三千五百元已经确认记录在案。", 2900);
    a2.tags = "[\"丙窗\",\"丁队\",\"戊班\",\"己室\",\"庚号\",\"辛列\"]".into();
    let mut nb = fact("nb", "供应商交付排期与验收节点已经排定，下周联调。", 2000);
    nb.tags = "[\"甲线\",\"乙组\",\"丙窗\",\"丁队\",\"戊班\",\"己室\",\"庚号\",\"辛列\"]".into();
    let hits = search_memory(
        "青岚计划预算多少",
        5.0,
        &[a1, a2, nb],
        &[],
        &SearchOptions::default(),
    );
    let a1_rank = hits.iter().find(|h| h.node.id == "a1").unwrap().rank;
    let nb = hits.iter().find(|h| h.node.id == "nb").expect("邻居应召回");
    assert_eq!(nb.vec_src, "graph-neighbor", "hits={hits:?}");
    assert!(
        nb.rank > a1_rank * 0.32 + 0.001,
        "应取次锚点 0.5 倍而非强锚点 0.32 倍：nb={} a1={a1_rank} hits={hits:?}",
        nb.rank
    );
}

#[test]
fn search_then_pack_summary_first_evidence_on_demand() {
    // 端到端：检索命中 -> 三层视图 -> 预算打包。
    // 长证据锚点 + 图邻居：小预算全摘要层，大预算锚点展开证据、
    // 邻居永远只给摘要层（联想上下文不占证据预算）。
    let long_body = "决定青岚计划的预算定为三千五百元，负责人是陈晓峰，截止日期是下周五。\
        团队在周会上确认了这项安排并记录在案，后续工作围绕预算展开推进，采购清单需要逐项核对。\
        验收标准定为双人复核通过，风险等级中等偏高，合作单位是市图书馆，里程碑为原型演示。\
        会议地点定在三号楼报告厅，目标人数四十五人，核心技术采用分层缓存与链式索引。\
        后续每两周同步一次进度，联调环境提前一周冻结版本，演示材料由负责人统一汇总审核。";
    let mut anchor = fact("a", long_body, 3000);
    anchor.title = "青岚计划预算决定".into();
    anchor.kind = "TAG 关键点".into();
    anchor.score = 70.0;
    anchor.tags = "[\"甲线\",\"财务组\"]".into();
    let mut neighbor = fact("nb", long_body, 2000);
    neighbor.title = "供应商排期".into();
    neighbor.body = "供应商交付排期与验收节点已经排定，下周联调确认无误，材料提前送达现场。".into();
    neighbor.tags = "[\"甲线\",\"财务组\"]".into();

    let view = node_layers(&anchor);
    assert_eq!(view.evidence, long_body, "证据层逐字不可变");
    assert!(view.summary.chars().count() < view.evidence.chars().count());
    assert_eq!(view.intent_keys, vec!["甲线", "财务组"]);

    let hits = search_memory(
        "青岚计划预算多少",
        5.0,
        &[anchor, neighbor],
        &[],
        &SearchOptions::default(),
    );
    assert!(hits
        .iter()
        .any(|h| h.node.id == "nb" && h.vec_src == "graph-neighbor"));

    // 小预算：只够摘要层，两条都在、都不展开、不超预算
    let packed = pack_injection(&hits, 220);
    assert!(packed.used_chars <= 220, "{packed:?}");
    assert_eq!(packed.items.len(), 2, "{packed:?}");
    assert!(packed.items.iter().all(|i| i.depth == LayerDepth::Summary));
    assert!(packed.render().contains("预算定为三千五百元"));

    // 大预算：锚点展开证据全文，邻居仍摘要层
    let packed = pack_injection(&hits, 5000);
    let a = packed.items.iter().find(|i| i.id == "a").unwrap();
    assert_eq!(a.depth, LayerDepth::Evidence);
    assert!(a.text.contains("合作单位是市图书馆"), "{}", a.text);
    let nb = packed.items.iter().find(|i| i.id == "nb").unwrap();
    assert_eq!(nb.depth, LayerDepth::Summary);
    assert_eq!(packed.used_chars, packed.render().chars().count());
}
