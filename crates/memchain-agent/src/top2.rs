//! 前二机制二创（2026-12-27，Avery 06:46 按第一名 BreachWeave /
//! 第二名 Sniper 二创，机制思想借鉴、不抄代码）：
//! 1. Observer 旁路纠偏（BreachWeave）：确定性事件触发、只写
//!    HINT 入黑板，不常驻烧模型、不杀路不降级（降级弹窗归用户）；
//!    与剪枝（只摘不纠）/验证合议（事后验收）分工不重叠。
//! 2. RTK 上下文三层压缩（BreachWeave RTK Rewrite）：确定性重写
//!    工具输出——L1 去噪（ANSI/重复行/空行折叠）→ L2 关键行保留
//!    （flag/错误/数值/路径）+首尾 → L3 硬预算+哈希引用。
//!    不做每轮 LLM 摘要；SLC 管跨对话，本层管任务内工具输出。
//! 3. 中间件管线契约（Sniper 8 层收敛为 4 阶段契约）：
//!    校验→修复→执行（注入）→后处理（RTK+人话错误+Retry-After
//!    单一口径）。收敛散落护栏，不建 8 层框架、不新增 sidecar。
//! 4. 画像先行（Sniper Target Profile）：recon 画像结构化钉板
//!    一次，后续路读板不重复 recon；画像过期才允许刷新。
//! 5. 经验蒸馏（Sniper 自蒸馏）：只蒸馏已证实死路（淘汰/证伪/
//!    失败账本），产出待确认纠错条目，不自动全局化（审计冻结
//!    全量全局），用户/共享组确认后才入纠错本。

use crate::blackboard::{tool_output_hash, Blackboard};

// ---------- 1. Observer 旁路纠偏 ----------

/// Observer 观测输入：执行层每轮传入的确定性计数（零模型调用）。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ObserverStats {
    /// 当前轮次（从 1 起）。
    pub round: usize,
    /// 连续无新 fact 的轮数。
    pub rounds_without_fact: usize,
    /// 连续无工具事件的轮数（纯推理空转信号）。
    pub rounds_without_tool: usize,
    /// 本轮被拦截的近重复 intent 数（累计口径由调用方差分）。
    pub dup_intents_this_round: usize,
}

/// 一条纠偏建议：触发原因 + HINT 文本。Observer 只产出建议，
/// 永不直接停路/降级/改目标——执行与降级决定权在用户与主路。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObserverHint {
    pub trigger: &'static str,
    pub text: String,
}

/// 确定性触发规则（阈值保守，防误纠偏打扰正常探索）：
/// - 停滞：≥4 轮无新 fact → 换假设/拆小意图；
/// - 空转：≥4 轮无工具事件且 ≥3 轮无新 fact → 先跑最小探针；
/// - 重复：本轮近重复 intent ≥2 → 读板上存活意图再提；
/// - 证伪堆积：被证伪 fact 占非 origin fact ≥40% 且 ≥3 条
///   → 回到画像/题面重核前提；
/// - 目标撤销过：GOAL 被证伪 ≥1 → 结论须工具事件复核。
/// 同一触发在黑板已有待吸收同源 hint 时不重复写（冷却去重
/// 由 apply_observer 依黑板状态完成）。
pub fn observe(board: &Blackboard, stats: &ObserverStats) -> Vec<ObserverHint> {
    let mut out = Vec::new();
    if board.goal.is_some() {
        return out; // 已达成：Observer 持结束判定侧不再纠偏
    }
    if stats.rounds_without_fact >= 4 {
        out.push(ObserverHint {
            trigger: "stagnation",
            text: format!(
                "Observer：已 {} 轮无新事实，当前方向可能走死——换一个假设或把意图拆小先探一步，勿在同一方向加轮次",
                stats.rounds_without_fact
            ),
        });
    }
    if stats.rounds_without_tool >= 4 && stats.rounds_without_fact >= 3 {
        out.push(ObserverHint {
            trigger: "no-tool",
            text: "Observer：连续多轮无工具事件，纯推理易幻觉——先跑最小探针（recon/读文件/命令）拿一条带证据的事实再推理"
                .to_string(),
        });
    }
    if stats.dup_intents_this_round >= 2 {
        out.push(ObserverHint {
            trigger: "dup-intent",
            text: "Observer：本轮多个意图与板上存活意图近重复被拦截——提新意图前先读存活意图，选未覆盖方向"
                .to_string(),
        });
    }
    let non_origin = board.facts.iter().filter(|f| f.id != 0).count();
    if board.refuted.len() >= 3 && non_origin > 0
        && board.refuted.len() * 5 >= non_origin * 2
    {
        out.push(ObserverHint {
            trigger: "refuted-pileup",
            text: format!(
                "Observer：{} 条事实已被证伪（占 {} 条事实四成以上），前提可能错了——回画像与题面重核基础假设，勿在错误前提上叠意图",
                board.refuted.len(), non_origin
            ),
        });
    }
    if board.goal_revoked >= 1 {
        out.push(ObserverHint {
            trigger: "goal-revoked",
            text: "Observer：目标曾被证伪撤销——再次提交结论前必须有真实工具事件复核，勿凭模型自述证据"
                .to_string(),
        });
    }
    out
}

/// 把 Observer 建议写入黑板 HINT（唯一写入口，与人工 Hint
/// 同通道）。同触发已有待吸收 hint 时跳过（冷却），返回新写条数。
pub fn apply_observer(board: &mut Blackboard, stats: &ObserverStats) -> usize {
    let hints = observe(board, stats);
    let mut written = 0;
    for h in hints {
        let tag = format!("[observer:{}]", h.trigger);
        let pending_same = board.hints.iter().any(|x| {
            x.source == "observer" && x.absorbed_by.is_none() && x.text.starts_with(&tag)
        });
        if pending_same {
            continue;
        }
        board.add_hint(&format!("{tag} {}", h.text), "observer");
        written += 1;
    }
    written
}

// ---------- 2. RTK 上下文三层压缩 ----------

/// 压缩结果：文本 + 可审计指标（关键行保留率由调用方对照）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Compressed {
    pub text: String,
    pub orig_chars: usize,
    pub out_chars: usize,
    pub key_lines_kept: usize,
    pub key_lines_total: usize,
    /// 原文哈希引用（需要全文时凭哈希查工具事件账本）。
    pub hash: String,
}

fn is_key_line(line: &str) -> bool {
    let low = line.to_ascii_lowercase();
    const KEYS: &[&str] = &[
        "flag", "error", "fail", "panic", "exception", "correct", "wrong",
        "denied", "refused", "timeout", "warning", "warn", "success",
        "verified", "accepted", "0x", "sha256", "md5", "password",
        "token", "secret", "key=", "port", "open", "closed", "found",
        "match", "hit", "offset", "address", "错误", "失败", "成功",
        "验证", "命中", "发现", "拒绝", "超时", "警告", "密钥", "端口",
    ];
    if KEYS.iter().any(|k| low.contains(k)) {
        return true;
    }
    // 含路径/赋值/长数字串的行多为关键证据
    line.contains('/') && line.chars().any(|c| c.is_ascii_digit())
        || line.contains('=') && line.chars().filter(|c| c.is_ascii_digit()).count() >= 2
        || line.chars().filter(|c| c.is_ascii_digit()).count() >= 8
}

fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for n in chars.by_ref() {
                    if ('@'..='~').contains(&n) {
                        break;
                    }
                }
                continue;
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// RTK 三层确定性压缩。budget_chars 为输出硬上限（含标记行）。
/// 保证：关键行优先保留（预算内全保留，超预算按出现序保留
/// 并明示丢弃数）；不静默丢——标记行写明原文哈希与丢弃行数。
pub fn rtk_compress(raw: &str, budget_chars: usize) -> Compressed {
    let hash = tool_output_hash(raw);
    let orig_chars = raw.chars().count();
    let budget = budget_chars.max(200);
    // L1 去噪：ANSI、重复行折叠（保留首次+计数）、连续空行折叠
    let cleaned = strip_ansi(raw);
    let mut l1: Vec<String> = Vec::new();
    let mut prev_blank = false;
    for line in cleaned.lines() {
        let line = line.trim_end();
        if line.trim().is_empty() {
            if !prev_blank && !l1.is_empty() {
                l1.push(String::new());
            }
            prev_blank = true;
            continue;
        }
        prev_blank = false;
        if let Some(last) = l1.last() {
            if last == line {
                continue; // 连续重复行折叠
            }
        }
        l1.push(line.to_string());
    }
    while l1.last().map_or(false, |l| l.is_empty()) {
        l1.pop();
    }
    let key_total = l1.iter().filter(|l| is_key_line(l)).count();
    let joined_len: usize = l1.iter().map(|l| l.chars().count() + 1).sum();
    if joined_len <= budget {
        let text = l1.join("\n");
        return Compressed {
            out_chars: text.chars().count(),
            text,
            orig_chars,
            key_lines_kept: key_total,
            key_lines_total: key_total,
            hash,
        };
    }
    // L2 关键行 + 首尾上下文；L3 硬预算
    let marker = format!("[RTK压缩 原文{orig_chars}字 哈希{hash} 全文查工具事件账本]");
    let avail = budget.saturating_sub(marker.chars().count() + 1);
    let head_n = 5usize;
    let tail_n = 5usize;
    let mut picked: Vec<(usize, &String)> = Vec::new();
    let mut used = 0usize;
    let mut key_kept = 0usize;
    // 先关键行（出现序），再首尾
    for (i, l) in l1.iter().enumerate() {
        if is_key_line(l) {
            let cost = l.chars().count() + 1;
            if used + cost <= avail {
                picked.push((i, l));
                used += cost;
                key_kept += 1;
            }
        }
    }
    for i in (0..head_n.min(l1.len()))
        .chain(l1.len().saturating_sub(tail_n)..l1.len())
    {
        if picked.iter().any(|(j, _)| *j == i) {
            continue;
        }
        let cost = l1[i].chars().count() + 1;
        if used + cost <= avail {
            picked.push((i, &l1[i]));
            used += cost;
        }
    }
    picked.sort_by_key(|(i, _)| *i);
    let dropped = l1.len() - picked.len();
    let mut text = marker;
    if dropped > 0 {
        text.push_str(&format!(" 省略{dropped}行非关键输出"));
    }
    for (_, l) in &picked {
        text.push('\n');
        text.push_str(l);
    }
    // 极端长单行兜底截断（关键行本身超预算时）
    if text.chars().count() > budget {
        text = text.chars().take(budget).collect();
    }
    Compressed {
        out_chars: text.chars().count(),
        text,
        orig_chars,
        key_lines_kept: key_kept,
        key_lines_total: key_total,
        hash,
    }
}

// ---------- 3. 中间件管线契约 ----------

/// 工具调用请求（管线输入）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCall {
    pub name: String,
    pub args: String,
}

/// 管线阶段记录（可审计：哪阶段做了什么）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StageLog {
    pub stage: &'static str,
    pub note: String,
}

/// 管线结果：成功带 RTK 压缩输出；失败带人话错误与
/// Retry-After（毫秒，单一口径复用 failover 解析）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PipelineOutcome {
    pub ok: bool,
    pub output: String,
    pub human_error: Option<String>,
    pub retry_after_ms: Option<u64>,
    pub stages: Vec<StageLog>,
}

const MAX_ARGS_CHARS: usize = 32_000;

/// 校验阶段：空名/空参/超长参直接拒（不进执行，省一轮烧）。
pub fn pipeline_validate(call: &ToolCall) -> Result<ToolCall, String> {
    if call.name.trim().is_empty() {
        return Err("工具名为空，未执行".to_string());
    }
    if call.args.trim().is_empty() {
        return Err(format!("工具 {} 参数为空，未执行——先想清要探什么再调用", call.name));
    }
    if call.args.chars().count() > MAX_ARGS_CHARS {
        return Err(format!(
            "工具 {} 参数超长（{} 字 > {}），未执行——拆小或写文件再引用路径",
            call.name,
            call.args.chars().count(),
            MAX_ARGS_CHARS
        ));
    }
    Ok(call.clone())
}

/// 修复阶段：确定性小修（去首尾空白、Windows 路径分隔符在
/// 路径类参数中不擅改——只修空白与重复斜杠于 URL 外情形
/// 保守处理：仅 trim + 折叠连续空白行）。
pub fn pipeline_repair(call: &ToolCall) -> (ToolCall, Vec<StageLog>) {
    let mut logs = Vec::new();
    let trimmed = call.args.trim().to_string();
    if trimmed != call.args {
        logs.push(StageLog {
            stage: "repair",
            note: "参数首尾空白已去除".to_string(),
        });
    }
    (
        ToolCall {
            name: call.name.trim().to_string(),
            args: trimmed,
        },
        logs,
    )
}

/// 人话错误：把常见工具/网络错误翻成下一步动作，不裸抛堆栈。
pub fn humanize_error(raw: &str) -> String {
    let low = raw.to_ascii_lowercase();
    let hint = if low.contains("permission denied") || low.contains("access is denied") {
        "权限不足：换工作区内路径或请用户提升权限档"
    } else if low.contains("no such file") || low.contains("cannot find") || low.contains("not found") {
        "文件/工具不存在：先 list/recon 确认路径，或 env_check 看工具是否已装"
    } else if low.contains("timed out") || low.contains("timeout") {
        "超时：缩小探针范围或拆步重试，勿原样重跑"
    } else if low.contains("429") || low.contains("rate limit") {
        "被限流：等 Retry-After 或切替补模型，勿连打"
    } else if low.contains("connection refused") || low.contains("econnrefused") {
        "连接被拒：确认目标服务/队友机器在线与端口"
    } else {
        "工具执行失败：读输出关键行定位，换最小探针验证"
    };
    let head: String = raw.chars().take(200).collect();
    format!("{head} —— {hint}")
}

/// 管线执行：校验→修复→执行（注入闭包）→后处理。
/// 后处理：成功输出过 RTK 压缩（budget_chars）；失败人话化
/// 并解析 Retry-After（复用 failover::parse_retry_after_ms
/// 单一口径，治审计指出的双份实现）。
pub fn run_pipeline<F>(
    call: &ToolCall,
    budget_chars: usize,
    exec: F,
) -> PipelineOutcome
where
    F: FnOnce(&ToolCall) -> Result<String, String>,
{
    let mut stages = Vec::new();
    let validated = match pipeline_validate(call) {
        Ok(c) => {
            stages.push(StageLog { stage: "validate", note: "通过".into() });
            c
        }
        Err(e) => {
            stages.push(StageLog { stage: "validate", note: e.clone() });
            return PipelineOutcome {
                ok: false,
                output: String::new(),
                human_error: Some(e),
                retry_after_ms: None,
                stages,
            };
        }
    };
    let (repaired, mut repair_logs) = pipeline_repair(&validated);
    stages.append(&mut repair_logs);
    stages.push(StageLog { stage: "execute", note: repaired.name.clone() });
    match exec(&repaired) {
        Ok(raw) => {
            let c = rtk_compress(&raw, budget_chars);
            stages.push(StageLog {
                stage: "postprocess",
                note: format!(
                    "RTK {}→{} 字，关键行 {}/{}",
                    c.orig_chars, c.out_chars, c.key_lines_kept, c.key_lines_total
                ),
            });
            PipelineOutcome {
                ok: true,
                output: c.text,
                human_error: None,
                retry_after_ms: None,
                stages,
            }
        }
        Err(raw) => {
            let retry_raw = crate::failover::parse_retry_after_ms(&raw);
            let retry = if retry_raw > 0 { Some(retry_raw) } else { None };
            stages.push(StageLog {
                stage: "postprocess",
                note: "错误人话化".into(),
            });
            PipelineOutcome {
                ok: false,
                output: String::new(),
                human_error: Some(humanize_error(&raw)),
                retry_after_ms: retry,
                stages,
            }
        }
    }
}

// ---------- 4. 画像先行（Target Profile 钉板） ----------

/// 结构化画像字段（recon_file/env_check 产物归一）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TargetProfile {
    pub kind: String,        // 文件类型/服务类型
    pub summary: String,     // 一行画像
    pub key_fields: Vec<(String, String)>,
}

pub const PROFILE_TAG: &str = "[画像]";

/// 画像钉板：以 FACT 入板（带证据要求由调用方给 evidence），
/// 已有同 kind 画像且未被证伪时不重复钉（防重复 recon 烧轮次），
/// 返回是否新钉。force=true 时刷新（目标变化）。
pub fn pin_profile(
    board: &mut Blackboard,
    profile: &TargetProfile,
    evidence: &str,
    force: bool,
) -> bool {
    let head = format!("{PROFILE_TAG}{}: {}", profile.kind, profile.summary);
    let exists = board.facts.iter().any(|f| {
        f.text.starts_with(&format!("{PROFILE_TAG}{}:", profile.kind))
            && !board.refuted.contains(&f.id)
    });
    if exists && !force {
        return false;
    }
    let fields = profile
        .key_fields
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("；");
    let text = if fields.is_empty() {
        head
    } else {
        format!("{head}（{fields}）")
    };
    board.add_fact_evidence(&text, "profile", Some(evidence));
    true
}

/// 板上是否已有可用画像（执行层据此跳过重复 recon）。
pub fn has_profile(board: &Blackboard, kind: &str) -> bool {
    board.facts.iter().any(|f| {
        f.text.starts_with(&format!("{PROFILE_TAG}{kind}:"))
            && !board.refuted.contains(&f.id)
    })
}

// ---------- 5. 经验蒸馏进纠错本（待确认） ----------

/// 一条蒸馏教训：死路条件 + 证据来源，待用户/共享组确认后
/// 才入纠错本全局（审计：冻结全量自动全局化）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Lesson {
    pub condition: String,
    pub dead_path: String,
    pub evidence: String,
    /// 恒为 true：蒸馏产物不自动生效。
    pub pending_confirmation: bool,
}

/// 只蒸馏已证实死路：被淘汰意图（带原因）、被证伪事实。
/// 未证实的猜测不蒸馏（防误杀活路）；同条件去重。
pub fn distill_lessons(board: &Blackboard) -> Vec<Lesson> {
    let mut out: Vec<Lesson> = Vec::new();
    let mut seen: Vec<String> = Vec::new();
    for i in &board.intents {
        if let Some(reason) = &i.eliminated {
            let key = format!("intent:{}", i.text);
            if seen.contains(&key) {
                continue;
            }
            seen.push(key);
            out.push(Lesson {
                condition: format!("意图方向「{}」", i.text),
                dead_path: format!("已淘汰：{reason}"),
                evidence: format!("黑板 I{}（引用 {:?}）", i.id, i.refs),
                pending_confirmation: true,
            });
        }
    }
    for f in &board.facts {
        if board.refuted.contains(&f.id) && f.id != 0 {
            let key = format!("fact:{}", f.text);
            if seen.contains(&key) {
                continue;
            }
            seen.push(key);
            out.push(Lesson {
                condition: format!("假设「{}」", f.text),
                dead_path: "已被证伪，勿再作前提".to_string(),
                evidence: format!("黑板 F{} 来源 {}", f.id, f.source),
                pending_confirmation: true,
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn board_with_facts(n: usize) -> Blackboard {
        let mut b = Blackboard::new("task");
        for i in 0..n {
            b.add_fact_evidence(
                &format!("fact{i} value={i}"),
                "explore",
                Some("工具输出 value=1"),
            );
        }
        b
    }

    #[test]
    fn observer_stagnation_and_cooldown() {
        let mut b = board_with_facts(2);
        let s = ObserverStats { round: 5, rounds_without_fact: 4, ..Default::default() };
        assert_eq!(apply_observer(&mut b, &s), 1);
        // 待吸收同触发不重复写
        assert_eq!(apply_observer(&mut b, &s), 0);
        assert!(b.hints.iter().any(|h| h.source == "observer"));
        // 正常推进不触发
        let ok = ObserverStats { round: 6, rounds_without_fact: 0, ..Default::default() };
        assert!(observe(&b, &ok).is_empty());
    }

    #[test]
    fn observer_never_fires_after_goal() {
        let mut b = board_with_facts(1);
        b.goal = Some(("explore".into(), "done".into()));
        let s = ObserverStats { rounds_without_fact: 9, rounds_without_tool: 9, ..Default::default() };
        assert!(observe(&b, &s).is_empty());
    }

    #[test]
    fn rtk_keeps_key_lines_and_budget() {
        let mut raw = String::new();
        for i in 0..500 {
            raw.push_str(&format!("noise line {i} lorem ipsum dolor sit amet\n"));
        }
        raw.push_str("error: connection refused port 8080\n");
        raw.push_str("flag candidate NSSCTF{test}\n");
        raw.push_str("sha256=abcdef0123456789\n");
        let c = rtk_compress(&raw, 1200);
        assert!(c.out_chars <= 1200, "{}", c.out_chars);
        assert!(c.text.contains("NSSCTF{test}"));
        assert!(c.text.contains("connection refused"));
        assert_eq!(c.key_lines_kept, c.key_lines_total);
        assert!(c.orig_chars > c.out_chars * 5);
    }

    #[test]
    fn rtk_small_output_untouched_but_deduped() {
        let raw = "a\n\u{1b}[31mred\u{1b}[0m\na\n\n\nb\n";
        let c = rtk_compress(raw, 4000);
        assert!(!c.text.contains('\u{1b}'));
        assert!(c.text.contains("red"));
    }

    #[test]
    fn pipeline_validate_repair_postprocess() {
        let bad = ToolCall { name: "run".into(), args: "  ".into() };
        let out = run_pipeline(&bad, 1000, |_| Ok("never".into()));
        assert!(!out.ok);
        let good = ToolCall { name: " run ".into(), args: " ls ".into() };
        let out = run_pipeline(&good, 1000, |c| {
            assert_eq!(c.name, "run");
            assert_eq!(c.args, "ls");
            Ok("file.txt found\n".repeat(200))
        });
        assert!(out.ok);
        assert!(out.output.chars().count() <= 1000);
        let err = run_pipeline(&good, 1000, |_| Err("Permission denied".into()));
        assert!(!err.ok);
        assert!(err.human_error.unwrap().contains("权限"));
    }

    #[test]
    fn profile_pin_once() {
        let mut b = Blackboard::new("task");
        let p = TargetProfile {
            kind: "elf".into(),
            summary: "x86-64 PIE, NX on, canary off".into(),
            key_fields: vec![("arch".into(), "x86-64".into())],
        };
        assert!(pin_profile(&mut b, &p, "recon_file 输出 arch=x86-64", false));
        assert!(!pin_profile(&mut b, &p, "recon_file 输出 arch=x86-64", false));
        assert!(has_profile(&b, "elf"));
        assert!(pin_profile(&mut b, &p, "recon_file 输出 arch=x86-64", true));
    }

    #[test]
    fn distill_only_proven_dead() {
        let mut b = board_with_facts(3);
        let alive = b.add_intent("活方向", vec![1], "reason").unwrap();
        let dead = b.add_intent("死方向", vec![1], "reason").unwrap();
        b.eliminate(dead, "工具证伪");
        b.refute_fact(2, "复现失败", "verify");
        let lessons = distill_lessons(&b);
        assert_eq!(lessons.len(), 2);
        assert!(lessons.iter().all(|l| l.pending_confirmation));
        assert!(!lessons.iter().any(|l| l.condition.contains("活方向")));
        let _ = alive;
    }
}
