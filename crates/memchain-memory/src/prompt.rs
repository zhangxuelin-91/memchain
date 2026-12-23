//! 提示词优化（本地规则）：对应 sidecar 的 analyzePrompt /
//! localOptimizePrompt。意图识别 + 槽位填充 + 结构化模板；
//! 有模型时的 Self-Refine 路径仍在 sidecar，本 crate 只做本地规则版。

use crate::contains_any;
use crate::is_js_space;
use crate::js_trim;

/// 意图表：(意图名, 判定, 默认输出要求)，顺序与 JS PROMPT_INTENTS 一致。
/// 判定以手写等价逻辑实现 JS 正则（含 `写.*X` 同行约束与 i 标志）。
struct Intent {
    name: &'static str,
    default_out: &'static str,
}

fn match_intent(t: &str) -> Intent {
    let lower = t.to_lowercase();
    // /报错|bug|修复|改一下.*代码|调试|不运行|崩溃|异常/i
    if contains_any(t, &["报错", "修复", "调试", "不运行", "崩溃", "异常"])
        || lower.contains("bug")
        || write_then(t, &["代码"], Some("改一下"))
    {
        return Intent {
            name: "改代码修错",
            default_out: "先定位根因，再给可直接替换的修改，并说明验证方法",
        };
    }
    // /写.*(代码|函数|脚本|程序|页面|接口)|实现|开发/i
    if write_then(t, &["代码", "函数", "脚本", "程序", "页面", "接口"], None)
        || contains_any(t, &["实现", "开发"])
    {
        return Intent {
            name: "写代码",
            default_out: "给出完整可运行代码，并说明用法与关键逻辑",
        };
    }
    // /翻译|译成|translate/i
    if contains_any(t, &["翻译", "译成"]) || lower.contains("translate") {
        return Intent {
            name: "翻译",
            default_out: "只输出译文，术语准确，语气与原文一致",
        };
    }
    if contains_any(t, &["总结", "概括", "提炼", "摘要", "归纳"]) {
        return Intent {
            name: "总结提炼",
            default_out: "先一句话结论，再分条列要点，不加原文没有的信息",
        };
    }
    // /写.*(文章|文案|报告|方案|总结|通知|邮件|PPT|ppt|文档|简历)/（无 i 标志）
    if write_then(
        t,
        &[
            "文章", "文案", "报告", "方案", "总结", "通知", "邮件", "PPT", "ppt", "文档", "简历",
        ],
        None,
    ) {
        return Intent {
            name: "写文档文案",
            default_out: "结构完整、条理分明，可直接使用",
        };
    }
    if contains_any(t, &["计划", "安排", "规划", "步骤", "怎么做", "方案"]) {
        return Intent {
            name: "做计划",
            default_out: "按步骤列出，每步写清做什么、产出什么",
        };
    }
    if contains_any(t, &["为什么", "是什么", "怎么理解", "解释", "区别", "原理"]) {
        return Intent {
            name: "解释答疑",
            default_out: "先给结论，再用例子解释，避免空话",
        };
    }
    if contains_any(t, &["故事", "诗", "歌词", "小说", "创意", "起名", "名字"]) {
        return Intent {
            name: "创作",
            default_out: "给出成品，并附一句创作思路",
        };
    }
    Intent {
        name: "完成任务",
        default_out: "直接给出结果，条理分明；不确定的地方明确标注",
    }
}

/// JS `写.*(A|B)` / `改一下.*代码` 等价：触发词之后同一行内出现目标词。
fn write_then(t: &str, targets: &[&str], trigger: Option<&str>) -> bool {
    let trigger = trigger.unwrap_or("写");
    let mut search_from = 0;
    while let Some(rel) = t[search_from..].find(trigger) {
        let after = search_from + rel + trigger.len();
        let line_end = t[after..].find('\n').map(|i| after + i).unwrap_or(t.len());
        let rest = &t[after..line_end];
        if targets.iter().any(|x| rest.contains(x)) {
            return true;
        }
        search_from = after;
    }
    false
}

/// 全局正则 `(?:alt1|alt2|...)([^，。；;]{1,30})` 等价扫描，
/// 返回每处捕获（trim 后），调用方加前缀。
fn capture_constraints(t: &str, alts: &[&str]) -> Vec<String> {
    let chars: Vec<char> = t.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let mut hit = None;
        for alt in alts {
            let a: Vec<char> = alt.chars().collect();
            if i + a.len() <= chars.len() && chars[i..i + a.len()] == a[..] {
                hit = Some(a.len());
                break;
            }
        }
        match hit {
            Some(alt_len) => {
                let cap_start = i + alt_len;
                let mut cap_end = cap_start;
                while cap_end < chars.len()
                    && cap_end - cap_start < 30
                    && !matches!(chars[cap_end], '，' | '。' | '；' | ';')
                {
                    cap_end += 1;
                }
                if cap_end > cap_start {
                    let cap: String = chars[cap_start..cap_end].iter().collect();
                    out.push(js_trim(&cap).to_string());
                    i = cap_end;
                } else {
                    i += 1;
                }
            }
            None => i += 1,
        }
    }
    out
}

/// 数量/规格：`/\d+(?:\.\d+)?\s*(?:字|条|个|页|分钟|小时|秒|天|%|元|M|K|行|段|点)/g`
fn capture_numbers(t: &str) -> Vec<String> {
    const UNITS: &[&str] = &[
        "字", "条", "个", "页", "分钟", "小时", "秒", "天", "%", "元", "M", "K", "行", "段", "点",
    ];
    let chars: Vec<char> = t.chars().collect();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        if !chars[i].is_ascii_digit() {
            i += 1;
            continue;
        }
        let start = i;
        let mut j = i;
        while j < chars.len() && chars[j].is_ascii_digit() {
            j += 1;
        }
        if j + 1 < chars.len() && chars[j] == '.' && chars[j + 1].is_ascii_digit() {
            j += 1;
            while j < chars.len() && chars[j].is_ascii_digit() {
                j += 1;
            }
        }
        let num_end = j;
        while j < chars.len() && is_js_space(chars[j]) {
            j += 1;
        }
        let unit = UNITS.iter().find(|u| {
            let uc: Vec<char> = u.chars().collect();
            j + uc.len() <= chars.len() && chars[j..j + uc.len()] == uc[..]
        });
        match unit {
            Some(u) => {
                let num: String = chars[start..num_end].iter().collect();
                let item = format!("{num}{u}");
                if !out.contains(&item) {
                    out.push(item);
                }
                i = j + u.chars().count();
            }
            None => i += 1,
        }
    }
    out
}

/// 提示词分析结果（JS `analyzePrompt` 返回值）。
#[derive(Debug, Clone, PartialEq)]
pub struct PromptAnalysis {
    pub intent: String,
    pub goal: String,
    pub constraints: Vec<String>,
    pub format: String,
    pub default_out: String,
}

/// 意图识别 + 槽位填充（目标/约束/格式），不编造用户没说的信息。
pub fn analyze_prompt(text: &str) -> PromptAnalysis {
    let t = js_trim(text);
    let intent = match_intent(t);
    let mut constraints: Vec<String> = Vec::new();
    for c in capture_constraints(t, &["不要", "别", "不能", "禁止", "避免"]) {
        constraints.push(format!("不要{c}"));
    }
    for c in capture_constraints(t, &["必须", "一定要", "务必", "只能"]) {
        constraints.push(format!("必须{c}"));
    }
    let nums = capture_numbers(t);
    if !nums.is_empty() {
        constraints.push(format!("数量/规格：{}", nums.join("、")));
    }
    if contains_any(t, &["中文", "汉语"]) {
        constraints.push("用中文回答".to_string());
    }
    if contains_any(t, &["英文", "英语"]) && intent.name != "翻译" {
        constraints.push("用英文回答".to_string());
    }
    let format = if t.contains("表格") {
        "用表格呈现"
    } else if contains_any(t, &["列表", "分条", "条目"]) {
        "分条列出"
    } else if t.contains("代码") && intent.name.contains("代码") {
        "代码块给出完整代码"
    } else if t.to_lowercase().contains("json") {
        "输出 JSON"
    } else if t.to_lowercase().contains("markdown") || t.to_lowercase().contains("md格式") {
        "用 Markdown 排版"
    } else {
        ""
    };
    // 目标槽：去掉口语填充词，保留原意
    let mut goal = t;
    for p in [
        "帮我",
        "麻烦",
        "请你",
        "请",
        "能不能",
        "可以帮我",
        "我想",
        "我要",
        "给我",
    ] {
        if let Some(rest) = goal.strip_prefix(p) {
            goal = rest.trim_start_matches(is_js_space);
            break;
        }
    }
    let goal = goal.trim_end_matches(['。', '！', '!', '？', '?', '~', '～']);
    let goal = js_trim(goal);
    let goal = if goal.is_empty() { t } else { goal };
    // 约束去重保序（JS [...new Set(constraints)]）
    let mut deduped: Vec<String> = Vec::new();
    for c in constraints {
        if !deduped.contains(&c) {
            deduped.push(c);
        }
    }
    PromptAnalysis {
        intent: intent.name.to_string(),
        goal: goal.to_string(),
        constraints: deduped,
        format: format.to_string(),
        default_out: intent.default_out.to_string(),
    }
}

/// 本地优化结果（JS `localOptimizePrompt` 返回值 = {optimized, ...analysis}）。
#[derive(Debug, Clone, PartialEq)]
pub struct OptimizedPrompt {
    pub optimized: String,
    pub intent: String,
    pub goal: String,
    pub constraints: Vec<String>,
    pub format: String,
    pub default_out: String,
}

fn intent_detail(intent: &str) -> &'static [&'static str] {
    match intent {
        "改代码修错" => &["先复现并定位根因，不要只改表面症状", "给出可直接替换的完整修改，标注改了哪里、为什么", "说明验证方法：改完跑什么、看到什么算修好"],
        "写代码" => &["给出完整可运行代码，不要只给片段或伪代码", "说明用法、输入输出和关键逻辑", "考虑边界情况与报错处理"],
        "翻译" => &["只输出译文，不要解释", "专有名词、数字、格式与原文保持一致"],
        "总结提炼" => &["先一句话结论，再分条列要点", "只用原文信息，不添加原文没有的结论", "保留关键数字、名称和时间"],
        "写文档文案" => &["结构完整：开头点题、中间分段、结尾收束", "语言正式自然，可直接使用，不要空话套话"],
        "做计划" => &["按先后步骤列出，每步写清做什么、产出什么", "标出优先级和容易卡住的点及应对", "最后给一个可检查的完成标准"],
        "解释答疑" => &["先给结论，再解释原理", "用一个具体例子说明，避免空话", "指出常见误解或易混点"],
        "创作" => &["直接给出成品，不要只给思路", "附一句创作思路，方便继续改"],
        _ => &["先理解需求再动手，不确定的地方明确标注、不要编造", "给出可直接使用的结果，不要只给建议框架", "如有多种做法，先给推荐方案并说明理由"],
    }
}

/// 本地规则结构化优化：目标/背景/具体要求/约束/输出格式/验收标准六段，
/// 短句也明显扩写（Avery 2026-12-23：优化要在输入框里看得见效果）。
pub fn local_optimize_prompt(text: &str) -> OptimizedPrompt {
    let a = analyze_prompt(text);
    let detail = intent_detail(&a.intent)
        .iter()
        .enumerate()
        .map(|(i, d)| format!("{}. {}", i + 1, d))
        .collect::<Vec<_>>()
        .join("\n");
    let lines = [
        format!("【目标】{}", a.goal),
        format!(
            "【背景】原始需求：「{}」。如与本对话上下文有关，请结合上文已确认的信息；没有的信息不要编造，缺关键信息时先说明假设再继续。",
            js_trim(text)
        ),
        format!("【具体要求】\n{detail}"),
        format!(
            "【约束】{}",
            if a.constraints.is_empty() {
                "无额外约束；保留原意和所有数字/名称，不添加没说过的事实".to_string()
            } else {
                a.constraints.join("；")
            }
        ),
        format!(
            "【输出格式】{}{}",
            if a.format.is_empty() {
                String::new()
            } else {
                format!("{}；", a.format)
            },
            a.default_out
        ),
        format!(
            "【验收标准】结果能直接解决「{}」，且逐条满足上面的具体要求与约束。",
            a.goal
        ),
    ];
    OptimizedPrompt {
        optimized: lines.join("\n"),
        intent: a.intent,
        goal: a.goal,
        constraints: a.constraints,
        format: a.format,
        default_out: a.default_out,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn optimize_code_request_with_constraints() {
        let r = local_optimize_prompt("帮我写一个排序函数，不要用递归，必须在50行以内，用中文注释");
        assert_eq!(r.intent, "写代码");
        assert!(r.goal.starts_with("写一个排序函数"), "goal={}", r.goal);
        assert!(
            r.constraints.iter().any(|c| c.contains("不要用递归")),
            "constraints={:?}",
            r.constraints
        );
        assert!(
            r.constraints.iter().any(|c| c.contains("50行")),
            "constraints={:?}",
            r.constraints
        );
        assert!(r.optimized.contains("【目标】"));
        assert!(r.optimized.contains("【约束】"));
        assert!(r.optimized.contains("【输出格式】"));
    }

    #[test]
    fn intent_priority_and_format() {
        assert_eq!(
            analyze_prompt("这段代码报错了帮我修复").intent,
            "改代码修错"
        );
        assert_eq!(analyze_prompt("把这段话翻译成英文").intent, "翻译");
        assert_eq!(analyze_prompt("总结一下这篇文章的要点").intent, "总结提炼");
        let a = analyze_prompt("用表格对比三种方案的区别");
        assert_eq!(a.format, "用表格呈现");
        // 翻译意图不重复加「用英文回答」约束
        let a = analyze_prompt("翻译成英文：你好世界");
        assert!(!a.constraints.iter().any(|c| c == "用英文回答"));
    }

    #[test]
    fn no_invented_constraints() {
        let r = local_optimize_prompt("写个故事");
        assert_eq!(r.intent, "创作");
        assert!(r.constraints.is_empty());
        assert!(r.optimized.contains("无额外约束"));
        assert!(r.optimized.contains("不要编造"));
    }
}
