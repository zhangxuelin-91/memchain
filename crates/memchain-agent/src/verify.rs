//! V14 精准：清单状态机 + 三查 + 假 flag 门控。
//! 创新点：把「模型说完成了」换成「清单逐项有证据才算完成」——
//! 每项必须经历 待办→已做(附证据)→已复核(第二路确认) 三态，
//! 跳态/无证据/同源复核一律打回并给具体缺口；结论类产物
//! （flag/答案/文件）过三查：格式查（形态合法）、来源查
//! （不是题面/示例/占位符里抄的）、独立查（第二路证据存在）。
//! 与 Cairn 差异：Cairn 的 fact 只要被写上黑板就算数；忆链
//! V14 给每条结论加「证据等级门」——无证据的结论在结构上
//! 就无法进入完成态，假 flag 在门外被拦而不是提交后才发现。
//! 通用机制：只看形态/来源/证据关系，不针对任何题目内容。

use crate::blackboard::ToolEvent;
use crate::guard::extract_flags;

/// 清单项状态（三态，禁止跳态）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ItemState {
    Todo,
    /// 已做，附证据文本（工具输出/文件路径/实测结果）。
    Done,
    /// 已复核：第二路独立确认过。
    Verified,
}

#[derive(Debug, Clone)]
pub struct ChecklistItem {
    pub title: String,
    pub state: ItemState,
    pub evidence: String,
    pub verified_by: String,
}

/// 任务清单：完成 = 全部 Verified；任何一项停在 Todo/Done
/// 都给出具体缺口清单（模型照着补，不空泛重试）。
#[derive(Debug, Clone, Default)]
pub struct Checklist {
    pub items: Vec<ChecklistItem>,
}

impl Checklist {
    pub fn new(titles: &[&str]) -> Self {
        Checklist {
            items: titles.iter().map(|t| ChecklistItem {
                title: t.to_string(),
                state: ItemState::Todo,
                evidence: String::new(),
                verified_by: String::new(),
            }).collect(),
        }
    }

    /// 标记已做：证据必填（空证据 = 没做，打回）。
    pub fn mark_done(&mut self, idx: usize, evidence: &str) -> Result<(), String> {
        let item = self.items.get_mut(idx).ok_or("清单下标越界")?;
        if evidence.trim().is_empty() {
            return Err(format!("「{}」无证据不能标已做：附工具输出/实测结果", item.title));
        }
        item.state = ItemState::Done;
        item.evidence = evidence.to_string();
        Ok(())
    }

    /// 复核：必须先 Done，且复核者不能是证据本身（同源不算
    /// 第二路——自己验自己等于没验）。
    pub fn verify(&mut self, idx: usize, verifier: &str, note: &str) -> Result<(), String> {
        let item = self.items.get_mut(idx).ok_or("清单下标越界")?;
        if item.state == ItemState::Todo {
            return Err(format!("「{}」还没做就复核：先做并附证据", item.title));
        }
        if verifier.trim().is_empty() || note.trim().is_empty() {
            return Err(format!("「{}」复核须写明复核者与复核结论", item.title));
        }
        if item.evidence.contains(verifier) && verifier.len() > 3 {
            return Err(format!("「{}」复核者与证据同源：换一路/工具复核", item.title));
        }
        item.state = ItemState::Verified;
        item.verified_by = verifier.to_string();
        Ok(())
    }

    pub fn is_complete(&self) -> bool {
        !self.items.is_empty() && self.items.iter().all(|i| i.state == ItemState::Verified)
    }

    /// 缺口清单：具体到每一项缺什么（空 = 真完成）。
    pub fn gaps(&self) -> Vec<String> {
        self.items.iter().filter_map(|i| match i.state {
            ItemState::Todo => Some(format!("未做：{}", i.title)),
            ItemState::Done => Some(format!("已做未复核：{}（需第二路确认）", i.title)),
            ItemState::Verified => None,
        }).collect()
    }
}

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

/// 从模型输出提取候选 flag 并逐个过三查，只放行全过的；
/// 被拦的连同原因返回（控制台可见，不静默吞）。
pub fn gate_flags(
    output: &str,
    task_text: &str,
    second_evidence: Option<&str>,
) -> (Vec<String>, Vec<(String, Vec<String>)>) {
    let mut passed = Vec::new();
    let mut blocked = Vec::new();
    for flag in extract_flags(output) {
        let check = triple_check_flag(&flag, task_text, second_evidence);
        if check.passed() {
            passed.push(flag);
        } else {
            blocked.push((flag, check.issues));
        }
    }
    (passed, blocked)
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
        if e.verified && !is_thin_echo(flag, &e.summary) {
            return FlagProvenance::Verified;
        }
    }
    if seen {
        FlagProvenance::CandidateOnly
    } else {
        FlagProvenance::Unseen
    }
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

    #[test]
    fn checklist_three_states_no_skip() {
        let mut c = Checklist::new(&["侦察", "求解", "复核交付"]);
        assert!(!c.is_complete());
        assert_eq!(c.gaps().len(), 3);
        assert!(c.mark_done(0, "").is_err(), "无证据打回");
        assert!(c.verify(0, "工具", "ok").is_err(), "没做不能复核");
        c.mark_done(0, "recon 输出: 3 个文件").unwrap();
        assert!(c.gaps()[0].contains("未做") || c.gaps().iter().any(|g| g.contains("已做未复核")));
        c.verify(0, "second-lane", "独立重跑一致").unwrap();
        c.mark_done(1, "solver 输出结果 X").unwrap();
        c.verify(1, "checker", "校验通过").unwrap();
        c.mark_done(2, "交付文件已生成").unwrap();
        c.verify(2, "human-review", "已确认").unwrap();
        assert!(c.is_complete());
        assert!(c.gaps().is_empty());
    }

    /// 同题对照：基线「提取到 flag 就报」会放行 3 个假 flag；
    /// V14 三查只放行真 flag（有第二路证据的那个）。
    #[test]
    fn fake_flags_blocked_real_passes() {
        let task = "题目示例格式 flag{example_123}，请解出真 flag";
        let output = "我猜 flag{example_123}，或者 flag{xxxxxx}，最终 flag{r3al_s0lved_9f2}";
        // 基线：extract_flags 全放行
        let baseline = extract_flags(output);
        assert_eq!(baseline.len(), 3);
        let evidence = "checker 回显: flag{r3al_s0lved_9f2} correct";
        let (passed, blocked) = gate_flags(output, task, Some(evidence));
        assert_eq!(passed, vec!["flag{r3al_s0lved_9f2}".to_string()]);
        assert_eq!(blocked.len(), 2);
        assert!(blocked.iter().all(|(_, why)| !why.is_empty()));
    }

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
            created_ms: 0,
        }
    }

    #[test]
    fn g6_provenance_same_event_only_no_wash() {
        let flag = "flag{r3al_9f2}";
        // 真校验：同事件未出错+验证成功+含 flag+输出有料
        let real = vec![ev("run_command", &[flag], true, false,
            "checker for vault level3: flag{r3al_9f2} correct, score 100")];
        assert_eq!(flag_provenance(flag, &real), FlagProvenance::Verified);
        // echo 洗白：输出≈flag+correct 薄回显，降级候选
        let echo = vec![ev("run_command", &[flag], true, false,
            "flag{r3al_9f2} correct")];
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
        let events = vec![ev("run_command", &["flag{r3al_9f2}"], true, false,
            "checker vault level3 flag{r3al_9f2} correct score 100")];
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
    fn no_second_evidence_no_pass() {
        let check = triple_check_flag("flag{abc12345}", "任务", None);
        assert!(!check.passed());
        assert!(!check.independent_ok);
        let check2 = triple_check_flag("flag{abc12345}", "任务", Some("工具输出 flag{abc12345}"));
        assert!(check2.passed());
    }
}
