//! TAG 因果链精简回归：6-7 轮典型对话节点数（废话/复述/长答
//! 残差不应爆炸，关键决定/更正/数字更新必须留）。
use memchain_memory::{extract_nodes, ExtractMessage};

fn msg(role: &str, text: &str, created: i64) -> ExtractMessage {
    ExtractMessage { role: role.into(), text: text.into(), created }
}

/// 7 轮典型对话：寒暄、决定、复述同决定、长答多事实、
/// 闲谈、预算更正、收尾废话。
pub fn typical_dialogue() -> Vec<ExtractMessage> {
    vec![
        msg("user", "早上好呀，今天天气不错，哈哈哈。", 1),
        msg("user", "决定了，青岚计划预算定为三千五百元，负责人是陈晓峰，下周五截止提交。", 2),
        msg("assistant", "好的，青岚计划的预算是三千五百元，负责人陈晓峰，下周五截止，我记下了。希望对你有帮助。", 3),
        msg("assistant", "青岚计划推进方案如下。第一，目标是完成记忆引擎联调，必须在下周五前验证通过。第二，负责人陈晓峰负责检索模块，预算三千五百元用于服务器。第三，地点定在报告厅，会议时间是周三下午三点。第四，不要把密钥写进仓库，这是硬规则。第五，下一步待办是提交测试报告，待验收后发布。第六，结论是采用分层记忆方案，根因已经定位并已解决。第七，安排在月底做演示，考试周暂停开发。第八，偏好是界面黑白风格，不要彩色图标。", 4),
        msg("user", "嗯嗯，刚才去食堂吃了碗面，味道还行，随便聊聊。", 5),
        msg("user", "更正一下，青岚计划预算改为四千元，不是三千五百元。", 6),
        msg("assistant", "收到，预算已改为四千元。如有问题随时问我，谢谢啦。", 7),
    ]
}

#[test]
fn typical_dialogue_node_count_slimmed() {
    let nodes = extract_nodes(&typical_dialogue(), &[], 999);
    for n in &nodes {
        eprintln!("[{}|{}] {}", n.kind, n.score, n.body);
    }
    eprintln!("typical dialogue nodes = {}", nodes.len());
    // 精简后：决定 1 + 长答总结/残差 ≤4 + 更正 1（+助理确认至多 1）
    assert!(nodes.len() <= 7, "节点仍爆炸：{} {:?}", nodes.len(), nodes);
    // 关键事实必须在
    let all: String = nodes.iter().map(|n| n.body.as_str()).collect();
    assert!(all.contains("陈晓峰"), "负责人丢失：{all}");
    assert!(all.contains("四千"), "更正后预算丢失：{all}");
    assert!(!all.contains("食堂"), "闲谈进了记忆：{all}");
    assert!(!all.contains("哈哈"), "废话进了记忆：{all}");
}

#[test]
fn quote_blocks_directed_query() {
    let content = "这个预算后来改了吗？\n\n【引用：用途说明】\n下面是我引用的内容，请结合记忆回答。\n\n【引用：青岚计划·我说的】\n青岚计划预算定为三千五百元，负责人是陈晓峰。";
    let (ask, quotes) = memchain_memory::split_quote_blocks(content);
    assert_eq!(ask, "这个预算后来改了吗？");
    assert_eq!(quotes.len(), 1);
    assert!(quotes[0].contains("三千五百"));
    let (q, n) = memchain_memory::quote_aware_query(content);
    assert_eq!(n, 1);
    assert!(q.starts_with("这个预算后来改了吗？"), "提问在前：{q}");
    assert!(q.contains("陈晓峰"));
    assert!(!q.contains("用途说明"), "说明块不进检索：{q}");
    // 长引用截断不淹没提问
    let long = format!("问题？\n\n【引用：x·忆链说的】\n{}", "长".repeat(5000));
    let (q2, _) = memchain_memory::quote_aware_query(&long);
    assert!(q2.chars().count() <= 1300, "{}", q2.chars().count());
    // 相关性标注判定
    assert!(memchain_memory::quote_related(
        "青岚计划预算", "预算三千五百元负责人陈晓峰", &quotes));
    assert!(!memchain_memory::quote_related(
        "食堂菜单", "今天有红烧肉和青菜", &quotes));
    // 无引用原样
    let (q3, n3) = memchain_memory::quote_aware_query("普通问题");
    assert_eq!((q3.as_str(), n3), ("普通问题", 0));
}
