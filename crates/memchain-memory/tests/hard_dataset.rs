//! 难版式数据集集成测试：与 memchain-core/tests/reliability_tag_rag.rs 的 doubled
//! 阶段同生成器（50 事实 × 6 干扰 = 350 节点，关键词问法 + 反查改写
//! 问法各 50 题），断言 Rust 引擎 Acc@1 / Recall@5 不低于 JS 现行门槛
//! （Acc@1 >= 85%，Recall@5 >= 95%）。

use memchain_memory::{search_memory, Node, SearchOptions};

#[test]
fn hard_dataset_doubled() {
    let a = [
        "青岚", "雾桥", "星野", "澜江", "枫屿", "云杉", "沧海", "白鹭", "金穗", "松涛", "竹影",
        "梅岭", "荷塘", "雪原", "晨光", "晚霞", "清泉", "碧空", "丹枫", "银杏", "玉兰", "海棠",
        "紫藤", "梧桐", "芦苇",
    ];
    let b = [
        "计划", "项目", "方案", "工程", "课题", "行动", "系统", "平台", "工坊", "联盟",
    ];
    let attrs: [(&str, &str, &str); 10] = [
        ("预算", "经费额度", "元"),
        ("截止日期", "完成期限", ""),
        ("负责人", "主理人", ""),
        ("会议地点", "开会场所", ""),
        ("目标人数", "招募规模", "人"),
        ("核心技术", "关键技术路线", ""),
        ("风险等级", "风险评级", ""),
        ("验收标准", "交付门槛", ""),
        ("合作单位", "协作机构", ""),
        ("里程碑", "阶段节点", ""),
    ];
    let vals = [
        "三千五百",
        "下周五",
        "陈晓峰",
        "三号楼报告厅",
        "四十五",
        "分层缓存",
        "中等偏高",
        "双人复核通过",
        "市图书馆",
        "原型演示",
        "八千二百",
        "月底前",
        "刘思远",
        "创新中心二楼",
        "六十",
        "链式索引",
        "低风险",
        "实测数据达标",
        "青年志愿者协会",
        "内部试运行",
        "一万二千",
        "寒假前",
        "赵一诺",
        "实验楼四层",
        "三十",
        "本地向量召回",
        "需要跟踪",
        "用户反馈满意",
        "校企合作部",
        "公开答辩",
        "五千六百",
        "开学第一周",
        "周子航",
        "图书馆研讨室",
        "八十",
        "因果指针预取",
        "可控",
        "性能指标合格",
        "社区服务中心",
        "版本冻结",
        "九千四百",
        "清明假期后",
        "吴佳怡",
        "体育馆会议室",
        "二十五",
        "摘要压缩",
        "较高",
        "安全审查通过",
        "科技创新协会",
        "正式上线",
    ];
    let ctx = [
        "团队在周会上确认了这项安排并记录在案",
        "这是上次讨论后形成的结论，后续按此执行",
        "相关细节已经同步给所有成员知悉",
        "该决定经过两轮评审后最终确定",
        "记录中特别标注了这一条，需要重点跟进",
    ];
    let d = 6usize;
    let mut nodes: Vec<Node> = Vec::new();
    let mut queries: Vec<(String, String)> = Vec::new();
    for i in 0..50usize {
        let entity = format!(
            "{}{}{}",
            a[i % 25],
            b[(i / 25) * 5 + (i % 5)],
            if i >= 25 { "二期" } else { "" }
        );
        let (k, syn, unit) = attrs[i % 10];
        let val = vals[i];
        let body = format!(
            "{entity}的{k}是{val}{unit}。{}，{entity}后续工作围绕{k}展开。",
            ctx[i % 5]
        );
        let mut n = Node::new(&format!("fact-{i}"), &body);
        n.title = body.chars().take(24).collect();
        n.kind = if i % 2 == 1 {
            "TAG 关键点"
        } else {
            "RAG 语义点"
        }
        .to_string();
        n.score = (60 + (i % 40)) as f64;
        nodes.push(n);
        for dd in 0..d {
            let de = format!(
                "{}{}备选{}",
                a[(i + 7 + dd * 5) % 25],
                b[(i + dd * 3) % 10],
                dd
            );
            let dv = vals[(i + 13 + dd * 17) % 50];
            let body = format!(
                "{de}的{k}是{dv}{unit}。{}，{de}后续工作围绕{k}展开。",
                ctx[(i + dd) % 5]
            );
            let mut n = Node::new(&format!("dist-{i}-{dd}"), &body);
            n.title = body.chars().take(24).collect();
            n.kind = if dd % 2 == 1 {
                "TAG 关键点"
            } else {
                "RAG 语义点"
            }
            .to_string();
            n.score = (40 + ((i + dd) % 50)) as f64;
            nodes.push(n);
        }
        queries.push((format!("{entity}的{syn}定下来了吗"), format!("fact-{i}")));
        let val_head: String = val.chars().take(2).collect();
        queries.push((
            format!("之前定的{syn}是{val_head}开头的那个项目叫什么"),
            format!("fact-{i}"),
        ));
    }
    // 与 JS harness 相同的落库形态：10 个会话切片，parent 串链、created 递增。
    // Rust 引擎无状态，这里按全局检索传全部节点（JS harness 也是全局查），
    // 节点顺序按 created DESC（corpusOf 的 SQL 顺序）传入。
    let per = nodes.len().div_ceil(10);
    for (idx, n) in nodes.iter_mut().enumerate() {
        let j = idx % per;
        n.layer = if j < 4 {
            "L1"
        } else if j < 12 {
            "L2"
        } else {
            "L3"
        }
        .to_string();
        n.created = 1_700_000_000_000 + (idx as i64) * 1000;
    }
    let ids: Vec<String> = nodes.iter().map(|n| n.id.clone()).collect();
    for idx in 0..nodes.len() {
        if idx % per != 0 {
            nodes[idx].parent = Some(ids[idx - 1].clone());
        }
    }
    nodes.sort_by(|x, y| y.created.cmp(&x.created));

    let opts = SearchOptions::default();
    let (mut acc1, mut recall5) = (0usize, 0usize);
    let mut misses: Vec<String> = Vec::new();
    for (q, expect) in &queries {
        let hits = search_memory(q, 5.0, &nodes, &[], &opts);
        let rank = hits
            .iter()
            .position(|h| &h.node.id == expect)
            .map(|p| p + 1);
        if rank == Some(1) {
            acc1 += 1;
        }
        if rank.is_some() {
            recall5 += 1;
        } else {
            misses.push(format!("{q} -> top={:?}", hits.first().map(|h| &h.node.id)));
        }
    }
    let total = queries.len() as f64;
    println!(
        "hard doubled: Acc@1={:.1}% Recall@5={:.1}% misses={misses:?}",
        acc1 as f64 / total * 100.0,
        recall5 as f64 / total * 100.0
    );
    assert!(
        recall5 as f64 / total >= 0.95,
        "Recall@5 {} < 95%, misses={misses:?}",
        recall5 as f64 / total
    );
    assert!(
        acc1 as f64 / total >= 0.85,
        "Acc@1 {} < 85%",
        acc1 as f64 / total
    );
}
