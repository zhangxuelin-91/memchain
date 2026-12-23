//! MemChain TAG+RAG 可靠性实测（由 tests/reliability-tag-rag.mjs
//! 等价迁移）：边界 / 干扰翻倍 / 长链因果 / 时序冲突 / 作用域隔离
//! 五阶段。原 JS 经隔离 sidecar HTTP 打真实 API；业务逻辑全在
//! Rust core，这里直调对应 op（state.put / memory.searchSession /
//! memory.extractSession / sessions.* / messages.post / nodes.list /
//! share.*），每阶段独立临时数据目录，不再需要先起 sidecar、
//! 也不怕误打正式实例清库。

mod common;

use common::{now_ms, Core, Ctx, Resp, TempDir};
use serde_json::{json, Value};

fn node(id: &str, body: &str, extra: Value) -> Value {
    let title: String = body.chars().take(24).collect();
    let mut n = json!({
        "id": id, "title": title, "body": body, "kind": "RAG 语义点",
        "tags": [], "keys": [], "layer": "L1", "parent": null,
        "created": now_ms(),
    });
    merge(&mut n, extra);
    n
}

fn sess(id: &str, nodes: Vec<Value>, extra: Value) -> Value {
    let mut s = json!({
        "id": id, "title": id, "parent": null,
        "created": now_ms() - 86_400_000, "updated": now_ms(),
        "messages": [], "nodes": nodes,
    });
    merge(&mut s, extra);
    s
}

fn merge(dst: &mut Value, extra: Value) {
    if let (Value::Object(d), Value::Object(e)) = (dst, extra) {
        for (k, v) in e {
            d.insert(k, v);
        }
    }
}

struct Harness {
    _tmp: TempDir,
    core: Core,
}

impl Harness {
    fn new(tag: &str) -> Self {
        let tmp = TempDir::new(tag);
        let core = Core::spawn(tmp.path(), Ctx::Sidecar);
        Harness { _tmp: tmp, core }
    }
    fn put_state(&mut self, sessions: Vec<Value>, share_groups: Vec<Value>) -> Resp {
        self.core.op_body(
            "state.put",
            json!({ "state": {
            "sessions": sessions, "shareGroups": share_groups } }),
        )
    }
    fn search(&mut self, q: &str, session_id: Option<&str>, limit: i64) -> Vec<Value> {
        // sidecar 把 query 里的 limit 原样以字符串转发，照此口径
        let mut req = json!({ "op": "memory.searchSession", "q": q, "limit": limit.to_string() });
        if let Some(sid) = session_id {
            req["sessionId"] = json!(sid);
        }
        let r = self.core.call(req);
        r.body["results"].as_array().cloned().unwrap_or_default()
    }
    fn cleanup(&mut self) {
        let r = self.core.op("sessions.list");
        for s in r.body["sessions"].as_array().cloned().unwrap_or_default() {
            self.core
                .call(json!({ "op": "sessions.delete", "id": s["id"] }));
        }
        let r = self.core.op("share.groups");
        for g in r.body["groups"].as_array().cloned().unwrap_or_default() {
            self.core
                .call(json!({ "op": "share.delete", "id": g["id"] }));
        }
        self.put_state(vec![], vec![]);
    }
    fn extract(&mut self, session_id: &str) -> Resp {
        self.core
            .op_body("memory.extractSession", json!({ "sessionId": session_id }))
    }
    fn create_session(&mut self, body: Value) {
        self.core.op_body("sessions.create", body);
    }
    fn post_message(&mut self, session_id: &str, text: &str) {
        self.core
            .call(json!({ "op": "messages.post", "sessionId": session_id,
            "body": { "role": "user", "text": text } }));
    }
}

fn ids(results: &[Value]) -> Vec<String> {
    results
        .iter()
        .map(|r| r["id"].as_str().unwrap_or_default().to_string())
        .collect()
}

// ---------------- 5) 边界 ----------------
#[test]
fn boundary() {
    let mut h = Harness::new("rel-boundary");
    h.cleanup();
    assert!(
        h.search("青岚计划的预算", None, 8).is_empty(),
        "空库检索返回空"
    );
    assert!(h.search("", None, 8).is_empty(), "空查询返回空");
    // 缺 q 参数：sidecar 以 q='' 转发
    let noq = h
        .core
        .call(json!({ "op": "memory.searchSession", "q": "" }));
    assert!(
        noq.ok() && noq.body["results"].as_array().unwrap().is_empty(),
        "缺 q 参数不报错且空: {}",
        noq.body
    );
    let ex0 = h.extract("no-such-session");
    assert!(
        ex0.status < 500,
        "不存在会话 extract 不崩: status={} created={}",
        ex0.status,
        ex0.body["created"]
    );
    let ex_missing = h.core.op_body("memory.extractSession", json!({}));
    assert_eq!(ex_missing.status, 400, "extract 缺 sessionId 返回 400");

    // 单条
    h.put_state(
        vec![sess(
            "b-single",
            vec![node(
                "only-1",
                "青岚计划的预算是三千五百元，团队周会上确认。",
                json!({ "kind": "TAG 关键点" }),
            )],
            json!({}),
        )],
        vec![],
    );
    let r = h.search("青岚计划的经费额度", None, 8);
    assert_eq!(
        r.first().map(|x| &x["id"]),
        Some(&json!("only-1")),
        "单条库精确命中 Top1: {r:?}"
    );
    let r = h.search("量子色动力学格点规范场计算方法", None, 8);
    assert!(r.is_empty(), "单条库无关查询不误召回: {r:?}");
    assert!(
        h.search("！！！???。。。", None, 8).is_empty(),
        "纯标点查询返回空"
    );
    assert!(
        h.search("青岚计划预算", None, 0).is_empty(),
        "limit=0 返回空"
    );
    assert!(
        h.search("青岚计划预算", None, -3).is_empty(),
        "limit 负数钳制为0(不返回全库)"
    );
    let big_q = format!("青岚计划预算{}", "无关填充词".repeat(800));
    let r = h.search(&big_q, None, 8);
    assert_eq!(
        r.first().map(|x| &x["id"]),
        Some(&json!("only-1")),
        "超长查询(>4000字)不崩且命中"
    );

    // 重复节点：同正文 5 份 + 1 条相关异文
    let dup_body = "雾桥项目的负责人是陈晓峰，已经确认并同步给全员。";
    let mut nodes: Vec<Value> = (0..5)
        .map(|i| {
            node(
                &format!("dup-{i}"),
                dup_body,
                json!({ "created": now_ms() - i * 1000 }),
            )
        })
        .collect();
    nodes.push(node(
        "dup-other",
        "雾桥项目的会议地点是三号楼报告厅，负责人另行通知。",
        json!({}),
    ));
    h.put_state(vec![sess("b-dup", nodes, json!({}))], vec![]);
    let r = h.search("雾桥项目的主理人是谁", None, 5);
    let dup_in_top5 = r.iter().filter(|x| x["body"] == dup_body).count();
    assert!(
        dup_in_top5 <= 1,
        "重复节点不挤占 Top5(去重): dupInTop5={dup_in_top5} ids={:?}",
        ids(&r)
    );

    // extract 重复消息：同一会话两条相同消息 + 重复 extract
    h.cleanup();
    h.create_session(json!({ "id": "b-ex", "title": "提炼边界" }));
    h.put_state(vec![sess("b-ex", vec![], json!({}))], vec![]);
    let txt = "决定把发布日期定在下周三，目标是完成全部联调，计划已经确认";
    h.post_message("b-ex", txt);
    h.post_message("b-ex", txt);
    h.post_message("b-ex", "短");
    let e1 = h.extract("b-ex");
    let e2 = h.extract("b-ex");
    let r = h
        .core
        .call(json!({ "op": "nodes.list", "sessionId": "b-ex" }));
    let nodes = r.body["nodes"].as_array().cloned().unwrap_or_default();
    assert_eq!(
        nodes.iter().filter(|n| n["body"] == txt).count(),
        1,
        "extract 同文消息只建 1 节点: e1.created={} nodes={}",
        e1.body["created"],
        nodes.len()
    );
    assert_eq!(e2.body["created"], 0, "重复 extract 不新增");
    assert!(
        !nodes.iter().any(|n| n["body"] == "短"),
        "过短消息(<8字)不建节点"
    );

    // 同 node id 换会话再 PUT（状态镜像搬移）：应跟随新会话，旧会话不可见
    h.cleanup();
    h.put_state(
        vec![
            sess(
                "mv-a",
                vec![node(
                    "mv-1",
                    "海棠工程的预算是搬移前一千元，标记搬移。",
                    json!({}),
                )],
                json!({}),
            ),
            sess("mv-b", vec![], json!({})),
        ],
        vec![],
    );
    h.put_state(
        vec![
            sess("mv-a", vec![], json!({})),
            sess(
                "mv-b",
                vec![node(
                    "mv-1",
                    "海棠工程的预算是搬移后二千元，标记搬移。",
                    json!({}),
                )],
                json!({}),
            ),
        ],
        vec![],
    );
    let r = h.search("海棠工程的预算搬移", Some("mv-b"), 5);
    let in_b = r
        .iter()
        .any(|x| x["id"] == "mv-1" && x["body"].as_str().unwrap_or_default().contains("搬移后"));
    let r = h.search("海棠工程的预算搬移", Some("mv-a"), 5);
    assert!(
        in_b && !r.iter().any(|x| x["id"] == "mv-1"),
        "同node id搬移后跟随新会话: inB={in_b} aIds={:?}",
        ids(&r)
    );
}

// ---------------- 2) 干扰翻倍（难版同生成器，3→6 干扰/事实） ----------------
#[test]
fn doubled() {
    let mut h = Harness::new("rel-doubled");
    const A: [&str; 25] = [
        "青岚", "雾桥", "星野", "澜江", "枫屿", "云杉", "沧海", "白鹭", "金穗", "松涛", "竹影",
        "梅岭", "荷塘", "雪原", "晨光", "晚霞", "清泉", "碧空", "丹枫", "银杏", "玉兰", "海棠",
        "紫藤", "梧桐", "芦苇",
    ];
    const B: [&str; 10] = [
        "计划", "项目", "方案", "工程", "课题", "行动", "系统", "平台", "工坊", "联盟",
    ];
    // (属性, 同义问法, 单位)
    const ATTRS: [(&str, &str, &str); 10] = [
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
    const VALS: [&str; 50] = [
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
    const CTX: [&str; 5] = [
        "团队在周会上确认了这项安排并记录在案",
        "这是上次讨论后形成的结论，后续按此执行",
        "相关细节已经同步给所有成员知悉",
        "该决定经过两轮评审后最终确定",
        "记录中特别标注了这一条，需要重点跟进",
    ];

    for d_count in [6usize, 12] {
        h.cleanup();
        // (id, kind, score, body)
        let mut nodes: Vec<(String, &str, i64, String)> = Vec::new();
        let mut queries: Vec<(String, String, &str)> = Vec::new(); // (q, expect, type)
        for i in 0..50usize {
            let entity = format!(
                "{}{}{}",
                A[i % 25],
                B[(i / 25) * 5 + (i % 5)],
                if i >= 25 { "二期" } else { "" }
            );
            let (k, syn, unit) = ATTRS[i % 10];
            let val = VALS[i];
            nodes.push((
                format!("fact-{i}"),
                if i % 2 == 1 {
                    "TAG 关键点"
                } else {
                    "RAG 语义点"
                },
                60 + (i % 40) as i64,
                format!(
                    "{entity}的{k}是{val}{unit}。{}，{entity}后续工作围绕{k}展开。",
                    CTX[i % 5]
                ),
            ));
            for d in 0..d_count {
                let de = format!("{}{}备选{d}", A[(i + 7 + d * 5) % 25], B[(i + d * 3) % 10]);
                let dv = VALS[(i + 13 + d * 17) % 50];
                nodes.push((
                    format!("dist-{i}-{d}"),
                    if d % 2 == 1 {
                        "RAG 语义点"
                    } else {
                        "TAG 关键点"
                    },
                    40 + ((i + d) % 50) as i64,
                    format!(
                        "{de}的{k}是{dv}{unit}。{}，{de}后续工作围绕{k}展开。",
                        CTX[(i + d) % 5]
                    ),
                ));
            }
            queries.push((
                format!("{entity}的{syn}定下来了吗"),
                format!("fact-{i}"),
                "关键词",
            ));
            let val_head: String = val.chars().take(2).collect();
            queries.push((
                format!("之前定的{syn}是{val_head}开头的那个项目叫什么"),
                format!("fact-{i}"),
                "改写",
            ));
        }
        let per = nodes.len().div_ceil(10);
        let mut sessions = Vec::new();
        for s in 0..10 {
            let slice = &nodes[s * per..((s + 1) * per).min(nodes.len())];
            let sess_nodes: Vec<Value> = slice
                .iter()
                .enumerate()
                .map(|(j, (id, kind, score, body))| {
                    node(
                        id,
                        body,
                        json!({
                            "kind": kind, "score": score,
                            "layer": if j < 4 { "L1" } else if j < 12 { "L2" } else { "L3" },
                            "parent": if j > 0 { json!(slice[j - 1].0) } else { Value::Null },
                            "created": now_ms() - (per - j) as i64 * 3_600_000,
                        }),
                    )
                })
                .collect();
            sessions.push(sess(&format!("dbl-s{s}"), sess_nodes, json!({})));
        }
        h.put_state(sessions, vec![]);

        // (rank, type, ms)
        let mut rows: Vec<(Option<usize>, &str, f64)> = Vec::new();
        for (q, expect, ty) in &queries {
            let t0 = std::time::Instant::now();
            let r = h.search(q, None, 5);
            let ms = t0.elapsed().as_secs_f64() * 1000.0;
            let rank = ids(&r).iter().position(|x| x == expect).map(|p| p + 1);
            rows.push((rank, ty, ms));
        }
        let agg = |sub: &[(Option<usize>, &str, f64)]| {
            let acc1 = sub.iter().filter(|x| x.0 == Some(1)).count() as f64 / sub.len() as f64;
            let recall5 = sub.iter().filter(|x| x.0.is_some_and(|r| r <= 5)).count() as f64
                / sub.len() as f64;
            (acc1, recall5)
        };
        let (acc1, recall5) = agg(&rows);
        let kw: Vec<_> = rows.iter().filter(|x| x.1 == "关键词").cloned().collect();
        let rw: Vec<_> = rows.iter().filter(|x| x.1 == "改写").cloned().collect();
        let mut ms: Vec<f64> = rows.iter().map(|x| x.2).collect();
        ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let label = if d_count == 6 {
            "干扰翻倍(6/事实,350节点)"
        } else {
            "干扰四倍(12/事实,650节点)"
        };
        eprintln!("DATA {label} Acc@1={:.1}% Recall@5={:.1}% 关键词Acc@1={:.1}% 改写Acc@1={:.1}% avgMs={:.1} p95Ms={:.1}",
            acc1 * 100.0, recall5 * 100.0, agg(&kw).0 * 100.0, agg(&rw).0 * 100.0,
            ms.iter().sum::<f64>() / ms.len() as f64, ms[94]);
        assert!(recall5 >= 0.95, "{label} Recall@5>=95%: recall5={recall5}");
        assert!(acc1 >= 0.85, "{label} Acc@1>=85%: acc1={acc1}");
    }
}

// ---------------- 3) 长链因果 ----------------
#[test]
fn causal() {
    let mut h = Harness::new("rel-causal");
    h.cleanup();
    const N: usize = 12; // 0..11，11 跳
                         // D1 词面因果链：每环提及前后环
    let lex: Vec<Value> = (0..N)
        .map(|i| {
            let body = format!(
                "因果链第{i}环：事件{i}号发生，{}{}专属标记链环{i}号。",
                if i > 0 {
                    format!("因为事件{}号触发，", i - 1)
                } else {
                    "这是源头起点，".into()
                },
                if i < N - 1 {
                    format!("所以导致事件{}号。", i + 1)
                } else {
                    "这是最终结果。".into()
                }
            );
            node(
                &format!("lex-{i}"),
                &body,
                json!({
            "kind": "TAG 关键点",
            "parent": if i > 0 { json!(format!("lex-{}", i - 1)) } else { Value::Null },
            "created": now_ms() - (N - i) as i64 * 3_600_000 }),
            )
        })
        .collect();
    // D2 纯指针链：正文互不共享内容词，只靠 parent 指针（+100 噪声节点）
    const TOK: [&str; 12] = [
        "甲子", "乙丑", "丙寅", "丁卯", "戊辰", "己巳", "庚午", "辛未", "壬申", "癸酉", "甲戌",
        "乙亥",
    ];
    let mut ptr: Vec<Value> = TOK
        .iter()
        .enumerate()
        .map(|(i, t)| {
            node(
                &format!("ptr-{i}"),
                &format!("节点代号{t}记录了状态数值{}，校验码{t}尾。", (i + 1) * 7),
                json!({ "kind": "TAG 关键点",
                "parent": if i > 0 { json!(format!("ptr-{}", i - 1)) } else { Value::Null },
                "created": now_ms() - (N - i) as i64 * 3_600_000 }),
            )
        })
        .collect();
    for i in 0..100 {
        ptr.push(node(
            &format!("noise-{i}"),
            &format!("日常记录{i}：今天讨论了排班和采购事项，编号{i}，后续跟进确认。"),
            json!({ "created": now_ms() - i * 60_000 }),
        ));
    }
    h.put_state(
        vec![sess("c-lex", lex, json!({})), sess("c-ptr", ptr, json!({}))],
        vec![],
    );

    let r = h.search("事件11号的根本原因是什么，源头在哪一环", Some("c-lex"), 12);
    let got = ids(&r);
    assert!(
        got.contains(&"lex-0".to_string()),
        "词面因果链:根因查询召回源头 lex-0: {got:?}"
    );
    assert!(
        got.iter().filter(|x| x.starts_with("lex-")).count() >= 10,
        "词面因果链:根因查询 Top12 覆盖>=10环: {got:?}"
    );
    let r = h.search("事件0号最终导致了什么结果", Some("c-lex"), 12);
    assert!(
        ids(&r).contains(&"lex-11".to_string()),
        "词面因果链:后果查询召回末端 lex-11: {:?}",
        ids(&r)
    );

    let r = h.search("乙亥的根本原因源头链条", Some("c-ptr"), 12);
    let got = ids(&r);
    let anc: Vec<String> = got
        .iter()
        .filter(|x| x.starts_with("ptr-"))
        .cloned()
        .collect();
    assert_eq!(
        got.first().map(String::as_str),
        Some("ptr-11"),
        "指针因果链:末端命中 Top1: {got:?}"
    );
    assert_eq!(anc.len(), 12, "指针因果链:11跳祖先全召回(Top12): {got:?}");
    let expect: Vec<String> = (0..12).rev().map(|i| format!("ptr-{i}")).collect();
    assert_eq!(anc, expect, "指针因果链:祖先按链序排列");
    // 中段查询：祖先+后代
    let r = h.search("己巳的根本原因源头", Some("c-ptr"), 12);
    let got = ids(&r);
    assert!(
        ["ptr-0", "ptr-1", "ptr-2", "ptr-3", "ptr-4"]
            .iter()
            .all(|x| got.contains(&x.to_string())),
        "指针因果链:中段查询召回全部祖先(ptr-0..4): {got:?}"
    );
    let r = h.search("甲子的最终后果链条", Some("c-ptr"), 12);
    let got = ids(&r);
    assert!(
        got.first().map(String::as_str) == Some("ptr-0")
            && ["ptr-1", "ptr-5", "ptr-11"]
                .iter()
                .all(|x| got.contains(&x.to_string())),
        "指针因果链:源头查询召回全部后代(ptr-1..11): {got:?}"
    );
    // parent 成环不挂死
    h.put_state(
        vec![sess(
            "c-cycle",
            vec![
                node(
                    "cy-1",
                    "环路节点甲标记青龙，状态记录。",
                    json!({ "parent": "cy-2" }),
                ),
                node(
                    "cy-2",
                    "环路节点乙标记白虎，状态记录。",
                    json!({ "parent": "cy-1" }),
                ),
            ],
            json!({}),
        )],
        vec![],
    );
    let r = h.search("青龙的根本原因源头链条", Some("c-cycle"), 8);
    assert!(
        (1..=2).contains(&r.len()),
        "因果链:parent成环不挂死: {:?}",
        ids(&r)
    );
    // 非因果普通查询不应被链扩张污染：噪声查询 top 应是噪声
    // （c-cycle 的 putState 已覆盖状态镜像，先恢复 c-ptr 数据再查，
    //   与原 JS 顺序一致时 c-ptr 节点仍在库中——状态镜像只增不删
    //   会话外节点，故直接查）
    let r = h.search("日常记录排班采购事项编号42", Some("c-ptr"), 5);
    assert_eq!(
        r.first().map(|x| &x["id"]),
        Some(&json!("noise-42")),
        "普通查询不被因果扩张污染: {:?}",
        ids(&r)
    );
}

// ---------------- 4) 时序冲突 ----------------
#[test]
fn temporal() {
    let mut h = Harness::new("rel-temporal");
    h.cleanup();
    const ENTS: [&str; 20] = [
        "青岚计划",
        "雾桥项目",
        "星野方案",
        "澜江工程",
        "枫屿课题",
        "云杉行动",
        "沧海系统",
        "白鹭平台",
        "金穗工坊",
        "松涛联盟",
        "竹影计划",
        "梅岭项目",
        "荷塘方案",
        "雪原工程",
        "晨光课题",
        "晚霞行动",
        "清泉系统",
        "碧空平台",
        "丹枫工坊",
        "银杏联盟",
    ];
    let now = now_ms();
    let mut nodes = Vec::new();
    for (i, e) in ENTS.iter().enumerate() {
        // 旧版：TAG、长文、关键词重复（更易被词面打分抬高）；新版：RAG、短文
        nodes.push(node(
            &format!("old-{i}"),
            &format!(
                "{e}的预算是{}元。{e}预算在周会上反复确认，预算安排已经记录，{e}后续围绕预算展开。",
                1000 + i * 100
            ),
            json!({ "kind": "TAG 关键点", "layer": "L3", "created": now - 30 * 86_400_000 }),
        ));
        nodes.push(node(
            &format!("new-{i}"),
            &format!("{e}的预算改为{}元，以此为准。", 2000 + i * 100),
            json!({ "kind": "RAG 语义点", "layer": "L1", "created": now - 86_400_000 }),
        ));
    }
    // 插入顺序打乱：新版先入（PUT 顺序与 created 相反一半）
    nodes.reverse();
    h.put_state(vec![sess("t-main", nodes, json!({}))], vec![]);

    let mut new_top = 0;
    let mut fails = Vec::new();
    for (i, e) in ENTS.iter().enumerate() {
        let r = h.search(&format!("{e}的预算现在是多少"), Some("t-main"), 5);
        if r.first().map(|x| &x["id"]) == Some(&json!(format!("new-{i}"))) {
            new_top += 1;
        } else {
            fails.push(format!("{e} top={:?}", r.first().map(|x| &x["id"])));
        }
    }
    eprintln!("DATA 时序冲突 最新版Top1={new_top}/20");
    assert_eq!(
        new_top,
        20,
        "时序冲突:查最新版 Top1 全对(20/20): {}",
        fails.join(" | ")
    );
    // 无时序词的普通问法也应优先最新（当前事实）
    let mut plain_top = 0;
    for (i, e) in ENTS.iter().enumerate() {
        let r = h.search(&format!("{e}的经费额度定下来了吗"), Some("t-main"), 5);
        if r.first().map(|x| &x["id"]) == Some(&json!(format!("new-{i}"))) {
            plain_top += 1;
        }
    }
    eprintln!("DATA 时序冲突 普通问法最新版Top1={plain_top}/20");
    assert!(
        plain_top >= 18,
        "时序冲突:普通问法优先最新版>=18/20: plainTop={plain_top}"
    );
    // 历史问法应能找到旧版
    let mut hist_top = 0;
    for (i, e) in ENTS.iter().enumerate() {
        let r = h.search(&format!("{e}原来的预算最初是多少"), Some("t-main"), 5);
        if r.first().map(|x| &x["id"]) == Some(&json!(format!("old-{i}"))) {
            hist_top += 1;
        }
    }
    eprintln!("DATA 时序冲突 历史问法旧版Top1={hist_top}/20");
    assert!(
        hist_top >= 18,
        "时序冲突:历史问法旧版 Top1>=18/20: histTop={hist_top}"
    );

    // extract 路径：同会话先旧后新消息
    h.cleanup();
    h.create_session(json!({ "id": "t-ex", "title": "时序提炼" }));
    h.put_state(vec![sess("t-ex", vec![], json!({}))], vec![]);
    h.post_message(
        "t-ex",
        "决定紫藤计划的负责人是王小明，目标已经确认，计划记录在案",
    );
    h.extract("t-ex");
    std::thread::sleep(std::time::Duration::from_millis(1100));
    h.post_message("t-ex", "更新决定：紫藤计划的负责人改为李小红，以最新为准");
    h.extract("t-ex");
    let r = h.search("紫藤计划的主理人现在是谁", Some("t-ex"), 5);
    assert!(
        r.first()
            .and_then(|x| x["body"].as_str())
            .unwrap_or_default()
            .contains("李小红"),
        "时序冲突(extract路径):最新负责人 Top1: {r:?}"
    );
    // 三版链：v1→v2→v3，查最新=v3，查最初=v1
    h.cleanup();
    let t0 = now_ms();
    h.put_state(vec![sess("t-3v", vec![
        node("v3", "梧桐联盟的截止日期改为寒假前，以此为准。", json!({ "created": t0 - 86_400_000 })),
        node("v1", "梧桐联盟的截止日期是下周五。梧桐联盟截止日期在周会上反复确认，截止日期安排记录在案，后续围绕截止日期展开。",
            json!({ "kind": "TAG 关键点", "created": t0 - 60 * 86_400_000 })),
        node("v2", "梧桐联盟的截止日期改为月底前。", json!({ "created": t0 - 30 * 86_400_000 })),
    ], json!({}))], vec![]);
    let r = h.search("梧桐联盟的完成期限现在是什么时候", Some("t-3v"), 5);
    assert_eq!(
        r.first().map(|x| &x["id"]),
        Some(&json!("v3")),
        "时序三版:最新=v3 Top1: {:?}",
        ids(&r)
    );
    let r = h.search("梧桐联盟的完成期限最初定的是什么时候", Some("t-3v"), 5);
    assert_eq!(
        r.first().map(|x| &x["id"]),
        Some(&json!("v1")),
        "时序三版:最初=v1 Top1: {:?}",
        ids(&r)
    );
}

// ---------------- 6) 作用域隔离 ----------------
#[test]
fn scope() {
    let mut h = Harness::new("rel-scope");
    h.cleanup();
    // 两无关会话同关键词
    h.put_state(
        vec![
            sess(
                "iso-a",
                vec![node(
                    "a-1",
                    "紫藤萝计划的预算是甲组专属三千元，标记甲一。",
                    json!({ "kind": "TAG 关键点" }),
                )],
                json!({}),
            ),
            sess(
                "iso-b",
                vec![node(
                    "b-1",
                    "紫藤萝计划的预算是乙组专属九千元，标记乙一。",
                    json!({ "kind": "TAG 关键点" }),
                )],
                json!({}),
            ),
        ],
        vec![],
    );
    let r = h.search("紫藤萝计划的预算", Some("iso-a"), 8);
    assert!(
        !r.is_empty() && r.iter().all(|x| x["session_id"] == "iso-a"),
        "隔离:会话A只见A: {:?}",
        ids(&r)
    );
    let r = h.search("紫藤萝计划的预算", Some("iso-b"), 8);
    assert!(
        !r.is_empty() && r.iter().all(|x| x["session_id"] == "iso-b"),
        "隔离:会话B只见B: {:?}",
        ids(&r)
    );
    let r = h.search("紫藤萝计划的预算", Some("不存在的会话xyz"), 8);
    assert!(r.is_empty(), "隔离:未知sessionId不泄漏全局: {:?}", ids(&r));

    // 父/子/孙（真实 API：sessions+messages+extract，状态镜像带 parent）
    h.cleanup();
    for (id, parent) in [
        ("p1", Value::Null),
        ("c1", json!("p1")),
        ("g1", json!("c1")),
    ] {
        h.create_session(json!({ "id": id, "title": id, "parent": parent }));
    }
    h.put_state(
        vec![
            sess("p1", vec![], json!({ "parent": null })),
            sess("c1", vec![], json!({ "parent": "p1" })),
            sess("g1", vec![], json!({ "parent": "c1" })),
        ],
        vec![],
    );
    h.post_message("p1", "决定海棠工程的预算是父级专属一千元，目标确认记录");
    h.post_message("c1", "决定海棠工程的地点是子级专属二号楼，目标确认记录");
    h.post_message("g1", "决定海棠工程的负责人是孙级专属赵六，目标确认记录");
    for id in ["p1", "c1", "g1"] {
        h.extract(id);
    }
    let bodies = |rs: &[Value]| {
        rs.iter()
            .map(|x| x["body"].as_str().unwrap_or_default())
            .collect::<Vec<_>>()
            .join(" || ")
    };
    let r = h.search("海棠工程的预算地点负责人", Some("g1"), 8);
    let b = bodies(&r);
    assert!(
        b.contains("父级专属") && b.contains("子级专属") && b.contains("孙级专属"),
        "继承:孙见父+子+孙: {b}"
    );
    // 这三条提炼节点是普通 RAG 片段（非 TAG/高分关键点）：
    // 子孙关键记忆下行汇总只带关键点，普通片段不下行
    // （关键点汇总+开关+整棵树共享见 tree_memory_share 契约测试）
    let r = h.search("海棠工程的预算地点负责人", Some("c1"), 8);
    let b = bodies(&r);
    assert!(
        b.contains("父级专属") && b.contains("子级专属") && !b.contains("孙级专属"),
        "继承:子见父+子，孙的普通片段不下行: {b}"
    );
    let r = h.search("海棠工程的预算地点负责人", Some("p1"), 8);
    let b = bodies(&r);
    assert!(
        b.contains("父级专属") && !b.contains("子级专属") && !b.contains("孙级专属"),
        "汇总:父不见子孙普通片段: {b}"
    );
    // DB 里有、前端状态镜像里没有的会话（状态被别的会话覆盖后）
    h.create_session(json!({ "id": "db-only", "title": "仅DB会话" }));
    h.post_message("db-only", "决定海棠工程的里程碑是仅库专属演示日，目标确认");
    h.extract("db-only");
    let r = h.search("海棠工程的里程碑", Some("db-only"), 8);
    assert!(
        !r.is_empty() && r.iter().all(|x| x["session_id"] == "db-only"),
        "隔离:仅DB会话只见自己(不泄漏): {:?}",
        ids(&r)
    );

    // 共享组：只走 share.organize（不写前端状态 shareGroups）
    h.cleanup();
    for id in ["sh-1", "sh-2", "out-1"] {
        h.create_session(json!({ "id": id, "title": id }));
    }
    h.put_state(
        vec![
            sess("sh-1", vec![], json!({})),
            sess("sh-2", vec![], json!({})),
            sess("out-1", vec![], json!({})),
        ],
        vec![],
    ); // shareGroups=[]
    h.post_message("sh-1", "决定梧桐联盟的预算是共享甲专属五千元，目标确认");
    h.post_message("sh-2", "决定梧桐联盟的地点是共享乙专属图书馆，目标确认");
    h.post_message("out-1", "决定梧桐联盟的负责人是组外专属钱七，目标确认");
    let org = h.core.op_body(
        "share.organize",
        json!({ "sessionIds": ["sh-1", "sh-2"], "name": "测试共享组" }),
    );
    assert!(
        org.ok() && org.body["group"]["members"].as_array().map(|m| m.len()) == Some(2),
        "共享:organize 建组成功: {}",
        org.body
    );
    h.extract("out-1");
    let r = h.search("梧桐联盟的预算地点", Some("sh-1"), 8);
    let b = bodies(&r);
    assert!(
        b.contains("共享甲专属") && b.contains("共享乙专属"),
        "共享:组内互见(organize建组): {b}"
    );
    assert!(!b.contains("组外专属"), "共享:组内不见组外: {b}");
    let r = h.search("梧桐联盟的预算地点负责人", Some("out-1"), 8);
    let b = bodies(&r);
    assert!(
        b.contains("组外专属") && !b.contains("共享甲专属") && !b.contains("共享乙专属"),
        "共享:组外不见组内: {b}"
    );
    // 解散共享组后互不可见
    let r = h.core.op("share.groups");
    for g in r.body["groups"].as_array().cloned().unwrap_or_default() {
        h.core.call(json!({ "op": "share.delete", "id": g["id"] }));
    }
    let r = h.search("梧桐联盟的地点", Some("sh-1"), 8);
    assert!(
        !bodies(&r).contains("共享乙专属"),
        "共享:解散后组内互不可见: {}",
        bodies(&r)
    );
    // 前端状态 shareGroups 路径（既有流程）仍应工作
    h.put_state(
        vec![
            sess("sh-1", vec![], json!({})),
            sess("sh-2", vec![], json!({})),
            sess("out-1", vec![], json!({})),
        ],
        vec![json!({ "id": "fe-g1", "members": ["sh-1", "sh-2"] })],
    );
    let r = h.search("梧桐联盟的预算地点", Some("sh-2"), 8);
    let b = bodies(&r);
    assert!(
        b.contains("共享甲专属") && b.contains("共享乙专属"),
        "共享:前端状态shareGroups仍互见: {b}"
    );
}
