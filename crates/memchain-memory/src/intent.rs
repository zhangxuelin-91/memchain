//! fact-intent 的 intent 层：工作意图（未完成的目标/任务/下一步）
//! 与事实节点的关联边，参照 nvwabase「facts=确认观察，
//! intents=工作单元，指向目标的 intent 完成项目」。
//!
//! 口径（派生视图，不改存储、不新造事实）：
//! - intent 从已有记忆节点派生：kind 或正文带明确工作标记
//!   （目标/计划/下一步/待办/未完成…）且未带完成标记者为
//!   Open；带已完成/已解决/已交付者为 Done，不进 frontier。
//!   「未完成」优先于「完成」子串，不误判。
//! - 关联事实边：父/子因果链直连，或共享 ≥2 个意图键且
//!   至少 1 个实质键（与图邻居召回同口径，防泛化键误连）。
//! - frontier 只列 Open，按 SLC 优先级、再按新近排序；
//!   渲染进 prompt 时只给标题层+关联事实标题，证据仍走
//!   pack_injection 按需展开，不重复占预算。

use std::collections::HashSet;

use crate::js_len;
use crate::layers::{intent_keys_of, is_generic_intent_key, node_layers};
use crate::priority::{priority_of, Priority};
use crate::search::Node;
use crate::text::tokenize;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IntentState {
    Open,
    Done,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkIntent {
    pub id: String,
    pub title: String,
    pub state: IntentState,
    pub priority: Priority,
    pub created: i64,
    /// 关联事实节点 id（父/子链 + 共享意图键），至多 3 条。
    pub fact_ids: Vec<String>,
    /// 关联事实标题（渲染用，与 fact_ids 同序）。
    pub fact_titles: Vec<String>,
}

const OPEN_MARKERS: &[&str] = &[
    "下一步",
    "待办",
    "未完成",
    "还没完成",
    "待解决",
    "待处理",
    "接下来要",
    "计划是",
    "目标是",
    "任务是",
    "计划完成",
    "目标完成",
    "要做",
    "需要完成",
    "还没做",
    "还没交",
    "未解决",
    "进行中",
    "待确认",
    "待提交",
    "待验收",
    "待联调",
    "待盖章",
    "未交",
    "记得交",
    "记得带",
    "计划取消",
    "准备取消",
    // 未完成改述（审计：没完成/尚未…关不掉也进不了 frontier）
    "没完成",
    "还没做完",
    "没做完",
    "未做完",
    "尚未",
    "还没搞定",
    "未搞定",
    "还没验收",
    "还没提交",
];
const DONE_MARKERS: &[&str] = &[
    "已完成",
    "完成了",
    "已解决",
    "解决了",
    "已交付",
    "交付了",
    "验收通过",
    "通过验收",
    "已经完成",
    "做完了",
    "已关闭",
    "已上线",
    "上线了",
    // 完成改述（审计：搞定了/弄完了关不掉意图）
    "搞定了",
    "已经搞定",
    "已搞定",
    "弄完了",
    "处理完了",
    "办结",
    "已办结",
    "收尾了",
    "验收完了",
    "联调完了",
    "提交了",
    "交上去了",
    // 口语完成改述（做完啦/验收过了关不掉意图）
    "做完啦",
    "做完咯",
    "完成啦",
    "搞定啦",
    "弄完啦",
    "弄好啦",
    "处理好啦",
    "办好啦",
    "验收过了",
    "验收过啦",
    "验收完啦",
    "过了验收",
    "提交啦",
    "交付啦",
    "上线啦",
    "已经做完",
    "已做完",
    "联调完啦",
];
/// 取消改述标记（审计：取消X/不用做了/作废关不掉意图）。
const CANCEL_MARKERS: &[&str] = &[
    "已取消",
    "决定取消",
    "取消该",
    "已放弃",
    "放弃了",
    "不再做了",
    "不用做了",
    "不用再做",
    "不用再排",
    "不再推进",
    "不再需要",
    "没必要做了",
    "作废处理",
    "已作废",
    "取消了",
    // 口语取消改述（不要做了关不掉意图）
    "不要做了",
    "不要再做了",
    "不做了",
    "别做了",
    "不用做啦",
    "不要做啦",
    "先不做了",
    "不再做",
];

/// 问句/假设守卫：「要不要取消？」「如果取消会怎样」
/// 「搞定了吗」不是取消/完成断言，不许关意图。
fn is_question_or_hypothesis(text: &str) -> bool {
    let t = text.trim();
    if crate::priority::is_pure_question(t) {
        return true;
    }
    // 假设标记在断言标记之前才是假设（如果搞定了…不判 Done；
    // 已经搞定了，如果还有问题再说 仍是 Done）
    let hypo_at = ["如果", "假如", "要是", "万一", "是否", "要不要", "能不能", "会不会"]
        .iter()
        .filter_map(|w| t.find(w))
        .min();
    let Some(hypo_at) = hypo_at else { return false };
    let assert_at = ["决定", "已经", "已取消", "搞定了", "完成了", "不用做了",
        "不要做了", "做完啦", "验收过了"]
        .iter()
        .filter_map(|w| t.find(w))
        .min();
    assert_at.map_or(true, |a| hypo_at < a)
}

/// 取消断言：取消/作废/放弃且非否定（不要取消）、非问句假设、
/// 且其后没有新的下一步（取消旧方案，下一步推进新方案仍 Open）。
fn has_cancel_assertion(text: &str) -> bool {
    if is_question_or_hypothesis(text) {
        return false;
    }
    if ["不要取消", "不能取消", "别取消", "不取消", "不要作废", "不能放弃"]
        .iter()
        .any(|w| text.contains(w))
    {
        return false;
    }
    let cancel_at = CANCEL_MARKERS
        .iter()
        .filter_map(|m| text.find(m))
        .min()
        .or_else(|| {
            // 裸「取消X」：取消后接实体/动作（取消青岚计划联调）
            text.find("取消").filter(|&at| {
                let after = &text[at + "取消".len()..];
                after.chars().count() >= 2
                    && !after.starts_with('了')
            })
        })
        .or_else(|| text.find("作废"));
    let Some(at) = cancel_at else { return false };
    // 取消之后又有下一步/待办：新意图仍 Open，不整条判 Done
    let after = &text[at..];
    if ["下一步", "接下来要", "待办", "后续要"]
        .iter()
        .any(|w| after.contains(w))
    {
        return false;
    }
    // 「下一步取消旧方案」是计划中的取消动作，不是已取消断言；
    // 已取消/取消了等过去式不受此限
    let past = ["已取消", "取消了", "已作废", "放弃了", "不用做了",
        "不要做了", "不做了", "别做了", "不再做了"]
        .iter()
        .any(|w| text.contains(w));
    if !past
        && (["下一步", "接下来", "待办"]
            .iter()
            .any(|w| text[..at].contains(w))
            || ["计划", "准备", "打算"]
                .iter()
                .any(|w| text[..at].ends_with(w)))
    {
        return false;
    }
    true
}

/// 完成标记的未否定出现位置：还没验收通过/未做完啦里的
/// 完成标记被否定，不算 Done（旧版子串命中误关意图）。
fn done_marker_positions(text: &str) -> Vec<usize> {
    let mut out = Vec::new();
    for m in DONE_MARKERS {
        for (at, _) in text.match_indices(m) {
            let before: String = text[..at].chars().rev().take(5)
                .collect::<String>().chars().rev().collect();
            let negated = ["还没", "尚未", "没有", "没", "未", "不曾", "别"]
                .iter().any(|w| before.ends_with(w)
                    || before.contains(&format!("{w}能"))
                    || before.contains(&format!("{w}曾")));
            if !negated {
                out.push(at);
            }
        }
    }
    out
}
fn has_done_marker(text: &str) -> bool {
    !done_marker_positions(text).is_empty()
}

/// Open 标记命中（要做否定守卫：不要做/不用做/要不要做/
/// 不需要完成里的要做/需要完成不是未完成意图）。
fn has_open_marker(text: &str) -> bool {
    OPEN_MARKERS.iter().any(|m| {
        text.match_indices(m).any(|(at, _)| {
            if !["要做", "需要完成", "接下来要"].contains(m) {
                return true;
            }
            let before: String = text[..at].chars().rev().take(4)
                .collect::<String>().chars().rev().collect();
            !["不", "别", "没必要", "不想", "不用", "要不", "无需", "无须"]
                .iter().any(|w| before.ends_with(w))
        })
    })
}

/// 节点是否为工作意图及其状态；None=普通事实节点。
pub fn intent_state_of(node: &Node) -> Option<IntentState> {
    let text = format!("{} {} {}", node.kind, node.title, node.body);
    let kind_intent = ["intent", "意图", "目标", "任务"]
        .iter()
        .any(|m| node.kind.to_lowercase().contains(m));
    if has_cancel_assertion(&text) {
        return Some(IntentState::Done);
    }
    let open = kind_intent || has_open_marker(&text);
    if !open {
        // 已完成的工作（标题/正文带计划/任务/目标且带完成标记）
        // 识别为 Done，frontier 据此排除而非当普通事实混入；
        // 问句/假设（搞定了吗/要不要取消）不判 Done
        let work_noun = ["计划", "任务", "目标", "联调", "验收", "上线", "交付", "接口", "项目", "材料", "排期"]
            .iter()
            .any(|m| text.contains(m));
        if work_noun
            && !is_question_or_hypothesis(&text)
            && has_done_marker(&text)
        {
            return Some(IntentState::Done);
        }
        return None;
    }
    // 「未完成/还没完成」含「完成」子串，先判未完成再判完成
    // 「联调已完成，下一步验收」：完成的是上一件，下一步
    // 是新的未完成意图——只认未完成子串时整条被判 Done，
    // frontier 把下一步吞掉。下一步/接下来要/待办类标记
    // 在完成标记之后出现即仍 Open。
    let next_step_after_done = ["下一步", "接下来要", "接下来", "后续要", "然后要"]
        .iter()
        .any(|m| match (text.rfind(m), done_marker_positions(&text).into_iter().max()) {
            (Some(n), Some(d)) => n > d,
            (Some(_), None) => true,
            _ => false,
        });
    // 待X 在完成标记之后才是仍未完成（材料提交了，验收待确认）；
    // 在完成标记之前（待确认事项已完成）不推翻 Done
    let pending_after_done = ["待确认", "待提交", "待验收", "待联调", "待处理"]
        .iter()
        .any(|m| match (
            text.rfind(m),
            done_marker_positions(&text).into_iter().max(),
        ) {
            (Some(p), Some(d)) => p > d,
            (Some(_), None) => true,
            _ => false,
        });
    let unfinished = next_step_after_done
        || pending_after_done
        || text.contains("未完成")
        || text.contains("还没完成")
        || text.contains("未解决")
        || text.contains("待办")
        || text.contains("待解决")
        || text.contains("没完成")
        || text.contains("尚未")
        || text.contains("还没做完")
        || text.contains("没做完")
        || text.contains("还没搞定");
    if !unfinished
        && !is_question_or_hypothesis(&text)
        && has_done_marker(&text)
    {
        return Some(IntentState::Done);
    }
    Some(IntentState::Open)
}

fn keys_of(n: &Node) -> HashSet<String> {
    intent_keys_of(n).into_iter().map(|k| k.to_lowercase())
        .filter(|k| k.chars().count() >= 2).collect()
}
fn shared_ok(ka: &HashSet<String>, kb: &HashSet<String>) -> bool {
    let shared: Vec<&String> = ka.intersection(kb).collect();
    shared.len() >= 2 && shared.iter().any(|k| !is_generic_intent_key(k))
}
/// hub 过滤版（审计 0.4.12，同图邻居口径）：共享键里至少
/// 一个非泛化且非枢纽键——全库都挂的项目名+财务线只是同类事。
fn shared_ok_hub(
    ka: &HashSet<String>,
    kb: &HashSet<String>,
    key_df: &std::collections::HashMap<&str, usize>,
    n_nodes: usize,
) -> bool {
    let shared: Vec<&String> = ka.intersection(kb).collect();
    shared.len() >= 2
        && shared.iter().any(|k| {
            !is_generic_intent_key(k)
                && !(key_df.get(k.as_str()).copied().unwrap_or(0) >= 9
                    && key_df.get(k.as_str()).copied().unwrap_or(0) * 2 > n_nodes)
        })
}
fn substantive_shared(a: &Node, b: &Node) -> bool {
    shared_ok(&keys_of(a), &keys_of(b))
}

/// 完成节点与未完成意图是否同一件工作：共享意图键只证明同项目，
/// 同项目的另一件工作完成（联调完成）不许误关验收意图（探针
/// 实测 frontier 被清空）。须正文词面高度重合（意图词被完成
/// 节点覆盖过半）才算同一件；父/子直连在调用方单独放行。
fn same_work(open: &Node, done: &Node) -> bool {
    let toks = |n: &Node| -> HashSet<String> {
        tokenize(&format!("{} {}", n.title, n.body))
            .into_iter()
            .filter(|t| js_len(t) > 1)
            .collect()
    };
    let (a, b) = (toks(open), toks(done));
    if a.is_empty() {
        return false;
    }
    a.intersection(&b).count() as f64 / a.len() as f64 >= 0.45
}

/// 工作动作词：实体+动作同现才算同一件工作（改述关闭用）。
const ACTION_WORDS: &[&str] = &[
    "联调", "验收", "上线", "交付", "提交", "排期", "测试", "开发", "采购",
    "报名", "盖章", "交表", "材料", "预算", "接口", "部署", "迁移", "培训",
    "演示", "汇报", "评审", "签约", "付款", "发货", "安装", "调试",
];

fn actions_of(n: &Node) -> HashSet<&'static str> {
    let text = format!("{} {}", n.title, n.body);
    ACTION_WORDS.iter().copied().filter(|a| text.contains(a)).collect()
}

/// 实体+动作关闭：改述完成/取消（青岚计划联调搞定了 /
/// 取消青岚计划联调）词面重合低、键也可能不足 2 个，
/// same_work 关不掉。共享实体键（项目/人名）且共享动作词
/// 即同一件工作；同项目不同动作（联调完成≠验收）不误关。
fn entity_action_same_work(open: &Node, done: &Node) -> bool {
    let ea: HashSet<String> = crate::extract::entity_keys(&format!("{} {}", open.title, open.body))
        .into_iter().collect();
    let eb: HashSet<String> = crate::extract::entity_keys(&format!("{} {}", done.title, done.body))
        .into_iter().collect();
    if ea.intersection(&eb).next().is_none() {
        // 实体键抽不到时退到意图键实质共享
        if !substantive_shared(open, done) {
            return false;
        }
    }
    let (aa, ab) = (actions_of(open), actions_of(done));
    !aa.is_empty() && aa.intersection(&ab).next().is_some()
}

/// 从节点集合派生全部工作意图（Open+Done），关联事实边一并算好。
pub fn derive_intents(nodes: &[Node]) -> Vec<WorkIntent> {
    // 键只解析一遍 + 倒排候选（旧版每 intent 扫全节点并
    // 重解析双方键，4000 节点实测 24.7s/轮）
    let keys_all: Vec<HashSet<String>> = nodes.iter().map(keys_of).collect();
    let mut by_key: std::collections::HashMap<&str, Vec<usize>> = Default::default();
    for (i, ks) in keys_all.iter().enumerate() {
        for k in ks { by_key.entry(k.as_str()).or_default().push(i); }
    }
    let key_df: std::collections::HashMap<&str, usize> = by_key
        .iter()
        .map(|(k, v)| (*k, v.len()))
        .collect();
    // 关联事实排除已被新版取代的旧版与已完成意图（旧事实
    // 不靠 intent 边回流进 frontier 注入）
    let superseded = crate::search::superseded_node_ids(nodes);
    let mut out: Vec<WorkIntent> = Vec::new();
    for (idx, node) in nodes.iter().enumerate() {
        let Some(state) = intent_state_of(node) else { continue; };
        let priority = priority_of(&node.kind, node.score.round() as i64, &node.body);
        // 显式 Open 意图不因 P3 丢弃（短待办分低但正是 frontier
        // 要注入的未完成工作）；P3 只过滤 Done/普通低优先
        if priority == Priority::P3 && state != IntentState::Open { continue; }
        let mut cand: HashSet<usize> = HashSet::new();
        for k in &keys_all[idx] {
            if let Some(v) = by_key.get(k.as_str()) { cand.extend(v.iter().copied()); }
        }
        // 父链是提炼顺序链不是因果链：父/子直连须再共享
        // 实质键才算关联，防无关邻居污染 frontier
        let mut facts: Vec<&Node> = cand.into_iter()
            .filter(|&j| {
                j != idx
                    && shared_ok_hub(&keys_all[idx], &keys_all[j], &key_df, nodes.len())
                    && !superseded.contains(&nodes[j].id)
                    && intent_state_of(&nodes[j]) != Some(IntentState::Done)
            })
            .map(|j| &nodes[j]).collect();
        facts.sort_by(|a, b| b.created.cmp(&a.created).then_with(|| a.id.cmp(&b.id)));
        facts.truncate(3);
        out.push(WorkIntent {
            id: node.id.clone(), title: node_layers(node).title, state,
            priority, created: node.created,
            fact_ids: facts.iter().map(|f| f.id.clone()).collect(),
            fact_titles: facts.iter().map(|f| node_layers(f).title).collect(),
        });
    }
    out
}

/// 对象区分词：同实体+同动作但对象不同是两件工作
/// （联调接口 vs 联调数据、采购设备 vs 采购材料），
/// 去重签名只看实体+动作会把第二件误并掉。来源：
/// 语义键（非实体/非动作/非泛化）+ 对象名词 + 期次/组别/
/// 字母编号等区分标记。抽不到对象词时为空集（兼容旧口径）。
fn object_words(
    n: &Node,
    ents: &HashSet<String>,
    acts: &HashSet<&'static str>,
) -> (HashSet<String>, HashSet<String>) {
    const OBJECT_NOUNS: &[&str] = &[
        "设备", "材料", "接口", "数据", "文档", "报告", "清单", "合同",
        "发票", "预算表", "验收表", "联调表", "服务器", "账号", "权限",
        "页面", "功能", "模块", "数据库", "报表", "图纸", "样品", "货物",
        "订单", "客户", "供应商", "场地", "教室", "实验室", "机房", "网络",
        "系统", "平台", "网站", "小程序", "海报", "视频", "课件", "题库",
        "名单", "证书", "奖状", "横幅", "展板", "道具", "服装", "车辆",
        "住宿", "餐饮", "门票", "保险", "药品", "食材", "桌椅", "音响",
        "灯光", "投影", "电脑", "打印机", "路由器", "交换机", "传感器",
    ];
    let text = format!("{} {}", n.title, n.body);
    let mut out: HashSet<String> = HashSet::new();
    for k in keys_of(n) {
        if !is_generic_intent_key(&k)
            && !ents.iter().any(|e| e.to_lowercase() == k)
            && !acts.iter().any(|a| *a == k)
        {
            out.insert(k);
        }
    }
    for w in OBJECT_NOUNS {
        // 接口等词既是动作词表成员也是对象区分词，不排除
        if text.contains(w) {
            out.insert(w.to_string());
        }
    }
    // 期次/组别/批次/版本 + 字母数字编号是强区分标记：
    // 接口A 与接口B 共享对象词接口仍是两件工作，须单独判
    let mut marks: HashSet<String> = HashSet::new();
    let chars: Vec<char> = text.chars().collect();
    for i in 0..chars.len().saturating_sub(1) {
        let pair: String = chars[i..i + 2].iter().collect();
        if "一二三四五六七八九十甲乙丙丁".contains(chars[i])
            && "期组批版号队班".contains(chars[i + 1])
        {
            marks.insert(pair);
        }
    }
    for t in tokenize(&text) {
        if t.chars().all(|c| c.is_ascii_alphanumeric()) && !t.is_empty() {
            marks.insert(t);
        }
    }
    (out, marks)
}

/// 未完成工作前沿：Open 意图按优先级、新近排序，至多 limit 条。
pub fn intent_frontier(nodes: &[Node], limit: usize) -> Vec<WorkIntent> {
    // 跨节点关闭：更晚出现的 Done 节点与 Open 意图共享 ≥2 实质键
    // 或父子直连时，旧意图视为已关闭，不再反复注入过期任务
    // （nvwabase intent 完成由图结构编码的派生版）。
    let done_nodes: Vec<&Node> = nodes
        .iter()
        .filter(|n| intent_state_of(n) == Some(IntentState::Done))
        .collect();
    let closed = |intent: &WorkIntent| -> bool {
        let Some(src) = nodes.iter().find(|n| n.id == intent.id) else {
            return false;
        };
        done_nodes.iter().any(|d| {
            d.id != src.id
                && d.created > src.created
                && ((substantive_shared(src, d) && same_work(src, d))
                    || entity_action_same_work(src, d))
        })
    };
    let mut open: Vec<WorkIntent> = derive_intents(nodes)
        .into_iter()
        .filter(|i| i.state == IntentState::Open && !closed(i))
        .collect();
    open.sort_by(|a, b| {
        a.priority
            .rank()
            .cmp(&b.priority.rank())
            .then_with(|| b.created.cmp(&a.created))
            .then_with(|| a.id.cmp(&b.id))
    });
    // 同标题/同实体+动作的改述重复只留一条（优先级高/新者
    // 已排前），frontier 名额不被同一任务的复述占满
    let by_id: std::collections::HashMap<&str, &Node> =
        nodes.iter().map(|n| (n.id.as_str(), n)).collect();
    let mut seen_title: HashSet<String> = HashSet::new();
    let mut seen_sig: Vec<(
        HashSet<String>,
        HashSet<&'static str>,
        HashSet<String>,
        HashSet<String>,
    )> = Vec::new();
    open.retain(|i| {
        if !seen_title.insert(i.title.clone()) {
            return false;
        }
        if let Some(src) = by_id.get(i.id.as_str()) {
            let ents: HashSet<String> =
                crate::extract::entity_keys(&format!("{} {}", src.title, src.body))
                    .into_iter().collect();
            let acts = actions_of(src);
            if !ents.is_empty() && !acts.is_empty() {
                let (objs, marks) = object_words(src, &ents, &acts);
                let dup = seen_sig.iter().any(|(e, a, o, m)| {
                    e.intersection(&ents).next().is_some()
                        && a.intersection(&acts).next().is_some()
                        // 动作集须大体重合，同项目两件不同工作不误并
                        && a.intersection(&acts).count() * 2 >= a.len().min(acts.len())
                        // 对象区分：双方都有对象词且无交集 = 两件工作
                        // （联调接口 vs 联调数据），不误并
                        && (o.is_empty()
                            || objs.is_empty()
                            || o.intersection(&objs).next().is_some())
                        // 强区分标记（接口A/B、一期/二期）双方都有
                        // 且无交集时不误并，哪怕对象词相同
                        && (m.is_empty()
                            || marks.is_empty()
                            || m.intersection(&marks).next().is_some())
                });
                if dup {
                    return false;
                }
                seen_sig.push((ents, acts, objs, marks));
            }
        }
        true
    });
    open.truncate(limit);
    open
}

/// frontier 渲染为注入块（标题层）；无未完成意图时空串。
/// budget_chars 为硬上限，超预算的条目整条丢弃不截断成假事实。
pub fn render_intent_frontier(nodes: &[Node], budget_chars: usize) -> String {
    render_intent_frontier_inner(nodes, budget_chars, None)
}

/// 查询相关性门控版（审计 0.4.12）：无关问题不全量注入
/// frontier；有相关命中（意图/关联事实在命中集）或查询与
/// 意图键/标题重合才附带。纯续聊（继续/接着/下一步…）保留，
/// 不断续聊上下文。
pub fn render_intent_frontier_for_query(
    nodes: &[Node],
    budget_chars: usize,
    query: &str,
    hit_ids: &[String],
) -> String {
    render_intent_frontier_inner(nodes, budget_chars, Some((query, hit_ids)))
}

fn render_intent_frontier_inner(
    nodes: &[Node],
    budget_chars: usize,
    gate: Option<(&str, &[String])>,
) -> String {
    // 先过滤相关再截 5：旧版先截 5 条高优先再门控，相关但
    // 排位靠后的意图被无关高优先挤掉、过滤后一条不剩
    let mut frontier = intent_frontier(nodes, usize::MAX);
    if let Some((query, hit_ids)) = gate {
        let q = query.trim();
        // 续聊判定收窄：剥掉续聊词与语气词后无具体话题才算
        // 纯续聊（食堂菜单进展/这个食堂菜单怎么样了带话题，
        // 不全量注入，走相关性门控）
        let continuation = {
            const CONT: &[&str] = &[
                "怎么样了", "然后呢", "接着说", "继续说", "下一步", "继续", "接着",
                "刚才", "上面", "这个", "那个", "进展", "如何", "怎样",
            ];
            let mut rest = q.to_string();
            let mut hit = false;
            for w in CONT {
                if rest.contains(w) {
                    hit = true;
                    rest = rest.replace(w, "");
                }
            }
            hit && q.chars().count() <= 12
                && rest
                    .chars()
                    .all(|c| "了呢吗啊呀的吧事情况？?。！!，,、 ".contains(c))
        };
        if !continuation {
            let pq = crate::query::parse_query(q);
            let chunks: Vec<&String> = pq
                .chunks
                .iter()
                .filter(|c| c.chars().count() >= 2)
                .collect();
            let by_id: std::collections::HashMap<&str, &Node> =
                nodes.iter().map(|n| (n.id.as_str(), n)).collect();
            frontier.retain(|intent| {
                if hit_ids.contains(&intent.id)
                    || intent.fact_ids.iter().any(|f| hit_ids.contains(f))
                {
                    return true;
                }
                // 键重合：意图键出现在查询里，或查询块出现在
                // 意图标题/正文/关联事实标题里
                if let Some(src) = by_id.get(intent.id.as_str()) {
                    let keys = keys_of(src);
                    if keys.iter().any(|k| q.to_lowercase().contains(k)) {
                        return true;
                    }
                    if chunks.iter().any(|c| {
                        src.title.contains(c.as_str())
                            || src.body.contains(c.as_str())
                            || intent.fact_titles.iter().any(|t| t.contains(c.as_str()))
                    }) {
                        return true;
                    }
                    // 实体键出现在查询里（青岚计划验收进展如何：
                    // 整块不是正文子串，但实体+动作都在）
                    let ents = crate::extract::entity_keys(
                        &format!("{} {}", src.title, src.body),
                    );
                    if ents.iter().any(|e| q.contains(e.as_str())) {
                        return true;
                    }
                    // 二元组重合 ≥2（查询块被进展/如何等尾巴粘住时）
                    let qgrams: HashSet<String> = tokenize(q)
                        .into_iter()
                        .filter(|t| js_len(t) == 2)
                        .collect();
                    let shared = tokenize(&format!("{} {}", src.title, src.body))
                        .into_iter()
                        .filter(|t| js_len(t) == 2 && qgrams.contains(t))
                        .collect::<HashSet<_>>()
                        .len();
                    if shared >= 2 {
                        return true;
                    }
                }
                false
            });
        }
    }
    frontier.truncate(5);
    if frontier.is_empty() || budget_chars == 0 {
        return String::new();
    }
    let mut lines: Vec<String> = Vec::new();
    let mut used = 0usize;
    for intent in &frontier {
        let mut line = format!("- 【未完成·{}】{}", intent.priority.as_str(), intent.title);
        if !intent.fact_titles.is_empty() {
            line.push_str(&format!("（关联事实：{}）", intent.fact_titles.join("、")));
        }
        let cost = line.chars().count() + if lines.is_empty() { 0 } else { 1 };
        if used + cost > budget_chars {
            continue;
        }
        used += cost;
        lines.push(line);
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(id: &str, title: &str, body: &str, created: i64) -> Node {
        let mut n = Node::new(id, body);
        n.title = title.into();
        n.kind = "TAG 关键点".into();
        n.score = 70.0;
        n.created = created;
        n
    }

    #[test]
    fn open_done_and_unfinished_precedence() {
        let open = node(
            "a",
            "下一步联调",
            "下一步要完成青岚计划联调，负责人陈晓峰。",
            10,
        );
        assert_eq!(intent_state_of(&open), Some(IntentState::Open));
        let done = node("b", "联调计划", "青岚计划联调已完成并验收通过。", 20);
        assert_eq!(intent_state_of(&done), Some(IntentState::Done));
        // 未完成含「完成」子串，不能误判 Done
        let un = node("c", "任务", "青岚计划任务未完成，还差验收。", 30);
        assert_eq!(intent_state_of(&un), Some(IntentState::Open));
        let fact = node("d", "预算", "青岚计划预算定为三千五百元。", 40);
        assert_eq!(intent_state_of(&fact), None);
    }

    #[test]
    fn frontier_links_facts_and_excludes_done() {
        let mut intent = node("i1", "下一步完成联调", "下一步完成青岚计划联调任务。", 100);
        intent.tags = "[\"青岚计划\",\"财务线\"]".into();
        intent.sem_keys = "[\"联调\"]".into();
        let mut fact = node("f1", "联调环境冻结", "青岚计划联调环境提前一周冻结。", 90);
        fact.tags = "[\"青岚计划\",\"财务线\"]".into();
        fact.sem_keys = "[\"联调\"]".into();
        let done = node("i2", "旧计划", "旧计划任务已完成。", 110);
        let generic = {
            let mut g = node("g1", "预算决定", "决定预算安排并确认。", 80);
            g.tags = "[\"决定\",\"预算\"]".into();
            g
        };
        let nodes = vec![intent, fact, done.clone(), generic];
        let frontier = intent_frontier(&nodes, 5);
        assert_eq!(frontier.len(), 1, "{frontier:?}");
        assert_eq!(frontier[0].id, "i1");
        assert!(frontier[0].fact_ids.contains(&"f1".to_string()));
        assert!(
            !frontier[0].fact_ids.contains(&"g1".to_string()),
            "只共享泛化键不连边"
        );
        let text = render_intent_frontier(&nodes, 500);
        assert!(
            text.contains("未完成") && text.contains("联调环境冻结"),
            "{text}"
        );
        assert!(
            render_intent_frontier(&nodes, 5).is_empty(),
            "预算不足整条丢弃"
        );
        assert!(render_intent_frontier(&[done], 500).is_empty());
    }

    #[test]
    fn later_done_node_closes_open_intent() {
        let mut open = node("o", "下一步联调", "下一步完成青岚计划联调任务。", 100);
        open.tags = "[\"青岚计划\",\"财务线\"]".into();
        open.sem_keys = "[\"联调\"]".into();
        let mut done = node("d", "联调完成", "青岚计划联调任务已完成。", 200);
        done.tags = "[\"青岚计划\",\"财务线\"]".into();
        done.sem_keys = "[\"联调\"]".into();
        assert!(
            intent_frontier(&[open.clone(), done], 5).is_empty(),
            "后续完成节点关闭旧意图"
        );
        // 无关完成节点不误关
        let other = node("x", "别的计划", "雾桥计划任务已完成。", 200);
        assert_eq!(intent_frontier(&[open, other], 5).len(), 1);
    }

    #[test]
    fn frontier_parent_child_edge_and_priority_order() {
        let mut child_fact = node("f", "子事实", "接口返回字段已确认。", 50);
        child_fact.parent = Some("i".into());
        let mut intent = node("i", "目标验收", "目标是完成验收任务。", 60);
        intent.kind = "TAG 突破点".into();
        intent.score = 95.0;
        let later = node("j", "计划排期", "计划下周排期。", 70);
        let frontier = intent_frontier(&[child_fact, intent, later], 5);
        assert_eq!(frontier[0].id, "i", "P0 先于新近");
        // 父链是顺序链：无共享实质键的子事实不算关联
        assert!(!frontier[0].fact_ids.contains(&"f".to_string()));
    }
    #[test]
    fn done_then_next_step_stays_open() {
        let n = node("n", "联调完成下一步验收",
            "青岚计划联调已完成，下一步完成验收任务。", 10);
        assert_eq!(intent_state_of(&n), Some(IntentState::Open));
        let d = node("d", "验收计划", "下一步验收任务已完成。", 20);
        assert_eq!(intent_state_of(&d), Some(IntentState::Done),
            "完成标记在下一步之后仍是 Done");
    }
}
