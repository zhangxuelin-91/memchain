//! 独立验证者（生成者/评估者分离）：结论类产物
//! （flag/答案）过三查：格式查（形态合法）、来源查
//! （不是题面/示例/占位符里抄的）、独立查（第二路证据存在）。
//! GOAL 早停门与终局门共用本模块 provenance 口径：支撑须绑
//! 真工具事件，模型自写证据措辞不算验证。
//! 与 Cairn 差异：Cairn 的 fact 只要被写上黑板就算数；忆链
//! V14 给每条结论加「证据等级门」——无证据的结论在结构上
//! 就无法进入完成态，假 flag 在门外被拦而不是提交后才发现。
//! 通用机制：只看形态/来源/证据关系，不针对任何题目内容。

use crate::blackboard::ToolEvent;
use crate::guard::extract_flags;

/// 三查结果：每查独立给结论，任一不过 = 不放行。
#[derive(Debug, Clone, PartialEq)]
pub struct TripleCheck {
    pub format_ok: bool,
    pub source_ok: bool,
    pub independent_ok: bool,
    pub issues: Vec<String>,
}

impl TripleCheck {
    pub fn passed(&self) -> bool {
        self.format_ok && self.source_ok && self.independent_ok
    }
}

/// 占位/示例形态：这类 flag 是假的（模板、示例、未填空）。
fn is_placeholder_flag(flag: &str) -> bool {
    let low = flag.to_lowercase();
    ["...", "xxx", "example", "placeholder", "your_flag", "flag_here",
     "test_flag", "sample", "todo", "{}", "{ }", "123456"]
        .iter().any(|p| low.contains(p))
        || flag.chars().filter(|c| *c == '{').count() != 1
}

/// 假 flag 门控 + 三查：
/// - 格式查：flag 形态合法、非占位、内芯长度≥4 且字符多样
///   （全同字符/纯重复 = 编的）；
/// - 来源查：flag 不能原样出现在任务题面里（题面给的示例
///   不是解出来的）；`task_text` 为原始任务文本；
/// - 独立查：必须有第二路证据文本且其中出现同一 flag
///   （工具输出/校验器回显），模型自述不算。
pub fn triple_check_flag(flag: &str, task_text: &str, second_evidence: Option<&str>) -> TripleCheck {
    let mut issues = Vec::new();

    // 格式查
    let mut format_ok = true;
    if is_placeholder_flag(flag) {
        format_ok = false;
        issues.push(format!("格式查不过：{flag} 是占位/示例形态"));
    }
    if let Some(inner) = flag.split('{').nth(1).and_then(|s| s.strip_suffix('}')) {
        if inner.chars().count() < 4 {
            format_ok = false;
            issues.push("格式查不过：flag 内芯过短（<4）".into());
        }
        let distinct: std::collections::HashSet<char> = inner.chars().collect();
        if inner.chars().count() >= 6 && distinct.len() <= 2 {
            format_ok = false;
            issues.push("格式查不过：flag 内芯字符过于单一，疑似编造".into());
        }
    } else if !flag.is_empty() {
        // flag: xxx 形态（无花括号）也接受，但内芯同查
        if flag.chars().count() < 4 {
            format_ok = false;
            issues.push("格式查不过：答案过短".into());
        }
    } else {
        format_ok = false;
        issues.push("格式查不过：flag 为空".into());
    }

    // 来源查
    let mut source_ok = true;
    if !flag.is_empty() && task_text.contains(flag) {
        source_ok = false;
        issues.push("来源查不过：该 flag 原样出现在题面中，是示例不是解".into());
    }

    // 独立查
    let mut independent_ok = true;
    match second_evidence {
        None => {
            independent_ok = false;
            issues.push("独立查不过：缺第二路证据（工具/校验器回显同一 flag）".into());
        }
        Some(ev) if ev.trim().is_empty() || !ev.contains(flag) => {
            independent_ok = false;
            issues.push("独立查不过：第二路证据中未出现同一 flag".into());
        }
        Some(_) => {}
    }

    TripleCheck { format_ok, source_ok, independent_ok, issues }
}

/// flag 来源等级（G6，审计 P0#8 工具事件洗白假 flag）：
/// 旧 goal_tool_gate 三个洞——flag_hit 不查 is_error、任意
/// 历史 verified 事件放行任意 flag（跨事件拼凑）、
/// `echo "flag{decoy} correct"` 自产自验。本函数在
/// guard/verify 层可落地的口径：验证与 flag 必须同事件
/// 同因果，出错事件不算，薄回显（输出≈flag+判定词）
/// 降级候选。根治还需黑板存命令类/参数哈希（blackboard
/// 层，见报告），此处不假装已根治。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FlagProvenance {
    /// 同一真工具事件：未出错 + 验证成功 + 含同一 flag，
    /// 且输出不止 flag+判定词（非薄回显）。
    Verified,
    /// 真工具输出见过该 flag，但同事件未验证通过
    /// （或薄回显疑似自产自验）：只能报未验证候选。
    CandidateOnly,
    /// 无任何未出错工具事件含该 flag：纯模型自述。
    Unseen,
}

/// 薄回显判定：摘要去掉 flag 本身与判定词后几乎不剩内容，
/// 即 `echo "flag{x} correct"` 型自产自验。真校验器输出
/// 通常带题名/步数/分数等额外内容。阈值保守（<8 个字母
/// 数字），误伤只降级为候选明示，不吞 flag。
fn is_thin_echo(flag: &str, summary: &str) -> bool {
    let rest = summary.replace(flag, " ");
    let low = rest.to_ascii_lowercase();
    let mut cleaned = low.as_str().to_string();
    for w in [
        "correct", "verified", "passed", "accepted", "success",
        "验证通过", "校验通过", "验证成功", "校验成功", "成功", "恭喜",
    ] {
        cleaned = cleaned.replace(w, " ");
    }
    cleaned.chars().filter(|c| c.is_alphanumeric()).count() < 8
}

pub fn flag_provenance(flag: &str, events: &[ToolEvent]) -> FlagProvenance {
    let mut seen = false;
    for e in events {
        if e.is_error || !e.flags.iter().any(|f| f == flag) {
            continue;
        }
        seen = true;
        // 接地绑 checker：命令类须 checker/校验器/服务端
        // 提交/测试框架/原程序（event_grounds_flag），自写
        // 脚本 print 同事件自印 verified 也只算候选
        if crate::blackboard::event_grounds_flag(e)
            && e.flags.len() == 1
            && !crate::blackboard::event_suspect_multi(&e.summary, &e.flags)
            && e.verified && !is_thin_echo(flag, &e.summary) {
            return FlagProvenance::Verified;
        }
    }
    if seen {
        FlagProvenance::CandidateOnly
    } else {
        FlagProvenance::Unseen
    }
}

/// flag 接地来源：逐字出现在哪些路的 checker/校验器/
/// 服务端提交/测试框架输出里（GOAL 来源查/独立查共用，
/// 自写脚本 print 只算候选不接地）。空 = 未接地；
/// 含写 GOAL 者本人之外的路 = 独立验证者已见同一 flag。
pub fn flag_grounding_sources(flag: &str, events: &[ToolEvent]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for e in events {
        if crate::blackboard::event_grounds_flag(e)
            && e.flags.iter().any(|f| f == flag)
            && !out.contains(&e.source) {
            out.push(e.source.clone());
        }
    }
    out
}

/// 终局门控（G6，审计 P0#10 终局不设门）：终局文本里的
/// flag 逐个过格式/来源三查 + 同事件 provenance，未过者
/// 就地改写标注「未验证候选，勿直接提交」（不删内容、
/// 不静默吞，读者看得见降级原因）；全过者原样保留。
/// 返回 (改写后文本, 被降级 flag 及原因)。幂等：已带
/// 未验证标注的不重复标。接线点：execute guard_final_
/// section / 单聊终局（本路不碰 execute.rs，见报告）。
pub fn gate_final_flags(
    text: &str,
    task_text: &str,
    events: &[ToolEvent],
) -> (String, Vec<(String, String)>) {
    let mut out = text.to_string();
    let mut downgraded = Vec::new();
    for flag in extract_flags(text) {
        let check = triple_check_flag(&flag, task_text, Some(flag.as_str()));
        let prov = flag_provenance(&flag, events);
        let reason = if !check.format_ok || !check.source_ok {
            Some(
                check
                    .issues
                    .iter()
                    .filter(|i| !i.contains("独立查"))
                    .cloned()
                    .collect::<Vec<_>>()
                    .join("；"),
            )
        } else {
            match prov {
                FlagProvenance::Verified => None,
                FlagProvenance::CandidateOnly => Some(
                    "工具见过该 flag 但同事件未验证通过（或疑似回显自验）".into(),
                ),
                FlagProvenance::Unseen => {
                    Some("无真工具事件含该 flag，纯模型自述".into())
                }
            }
        };
        if let Some(reason) = reason {
            let marked = format!("{flag}（未验证候选，勿直接提交）");
            if !out.contains(&marked) {
                out = out.replace(&flag, &marked);
            }
            downgraded.push((flag, reason));
        }
    }
    (out, downgraded)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(name: &str, flags: &[&str], verified: bool, is_error: bool, summary: &str) -> ToolEvent {
        ToolEvent {
            id: 0,
            source: "路1".into(),
            name: name.into(),
            hash: "h".into(),
            flags: flags.iter().map(|s| s.to_string()).collect(),
            verified,
            is_error,
            summary: summary.into(),
            args_summary: "post submit".into(),
            grounds_flag: name == "http_request",
            created_ms: 0,
        }
    }
    fn ev_args(name: &str, args: &str, flags: &[&str], verified: bool,
        summary: &str) -> ToolEvent {
        let mut e = ev(name, flags, verified, false, summary);
        e.args_summary = args.into();
        e.grounds_flag = crate::blackboard::command_class(name, args).grounds_flag();
        e
    }

    #[test]
    fn g6_provenance_same_event_only_no_wash() {
        let flag = "flag{r3al_9f2}";
        // 真校验：checker 命令同事件未出错+验证成功+含 flag
        let mut real_ev = ev_args("run_command", "python checker.py flag{r3al_9f2}",
            &[flag], true,
            "checker for vault level3: flag{r3al_9f2} correct, score 100");
        real_ev.grounds_flag = true; // 附件 checker 入账来源判定
        let real = vec![real_ev];
        assert_eq!(flag_provenance(flag, &real), FlagProvenance::Verified);
        // echo/自写脚本洗白：输出再像校验通过也只算候选
        let echo = vec![ev_args("run_command", "python solve.py",
            &[flag], true,
            "checker vault level3 flag{r3al_9f2} correct score 100")];
        assert_eq!(flag_provenance(flag, &echo), FlagProvenance::CandidateOnly);
        // 跨事件拼凑：A 事件验证成功无 flag + B 事件有 flag 未验证
        let cross = vec![
            ev("run_command", &[], true, false, "other check correct score 50"),
            ev("read_file", &[flag], false, false, "notes mention flag{r3al_9f2}"),
        ];
        assert_eq!(flag_provenance(flag, &cross), FlagProvenance::CandidateOnly,
            "任意历史 verified 不许放行任意 flag");
        // 出错事件不算见过
        let err = vec![ev("run_command", &[flag], true, true,
            "checker flag{r3al_9f2} correct score 100")];
        assert_eq!(flag_provenance(flag, &err), FlagProvenance::Unseen);
        assert_eq!(flag_provenance(flag, &[]), FlagProvenance::Unseen);
    }

    #[test]
    fn g6_final_gate_downgrades_unverified_keeps_verified() {
        let task = "题目示例 flag{example_123}，解出真 flag";
        let mut cev = ev_args("run_command", "./checker flag{r3al_9f2}",
            &["flag{r3al_9f2}"], true,
            "checker vault level3 flag{r3al_9f2} correct score 100");
        cev.grounds_flag = true;
        let events = vec![cev];
        let text = "结论 flag{r3al_9f2}，另猜 flag{guessed_1}，示例 flag{example_123}";
        let (out, down) = gate_final_flags(text, task, &events);
        assert!(out.contains("flag{r3al_9f2}，"), "已验证 flag 原样保留: {out}");
        assert!(out.contains("flag{guessed_1}（未验证候选，勿直接提交）"), "{out}");
        assert!(out.contains("flag{example_123}（未验证候选"), "题面示例降级: {out}");
        assert_eq!(down.len(), 2);
        // 幂等：再过一遍不叠标注
        let (out2, _) = gate_final_flags(&out, task, &events);
        assert_eq!(out2.matches("未验证候选").count(), 2, "{out2}");
    }

    #[test]
    fn grounding_sources_exclude_error_events() {
        let flag = "flag{r3al_9f2}";
        let mut bad = ev("run_command", &[flag], false, true, "err flag{r3al_9f2}");
        bad.source = "路2".into();
        let events = vec![bad,
            ev("http_request", &[flag], false, false, "resp flag{r3al_9f2} ok")];
        // 出错事件不算接地；服务端响应算接地
        assert_eq!(flag_grounding_sources(flag, &events), vec!["路1".to_string()]);
        // 自写脚本 print/静态读取只候选；checker/pytest/curl 接地
        for (args, grounds) in [
            ("python solve.py", false), ("echo flag{r3al_9f2}", false),
            ("cat checker_notes.md", false), ("python check.py", false),
            ("python checker.py x", false), ("pytest -q", true),
            ("curl https://x/submit -d flag=x", false), ("./chall", false),
        ] {
            let evs = vec![ev_args("run_command", args, &[flag], false,
                "out flag{r3al_9f2}")];
            assert_eq!(!flag_grounding_sources(flag, &evs).is_empty(),
                grounds, "{args}");
            assert_eq!(flag_provenance(flag, &evs),
                FlagProvenance::CandidateOnly, "{args} 未验证只候选");
        }
        assert!(flag_grounding_sources("flag{nope_1}", &events).is_empty());
    }

    #[test]
    fn no_second_evidence_no_pass() {
        let check = triple_check_flag("flag{abc12345}", "任务", None);
        assert!(!check.passed());
        assert!(!check.independent_ok);
        let check2 = triple_check_flag("flag{abc12345}", "任务", Some("工具输出 flag{abc12345}"));
        assert!(check2.passed());
        // 占位/题面示例形态格式查/来源查拦截（原 gate_flags 覆盖迁移）
        assert!(!triple_check_flag("flag{xxxxxx}", "任务", Some("flag{xxxxxx}")).format_ok);
        assert!(!triple_check_flag("flag{example_123}", "示例 flag{example_123}", Some("flag{example_123}")).source_ok);
    }
}
