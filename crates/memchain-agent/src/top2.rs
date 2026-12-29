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
            x.source == "observer" && x.text.starts_with(&tag)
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
    /// 0.7.5-B M2 置信度 0-100：被证伪事实 90、带证据淘汰 75、
    /// 普通淘汰 55。≥70 才进全局待确认（避开提示），其余仅本会话。
    pub confidence_pct: u8,
    /// 0.7.5-B M2 过期天数：过期后不再注入避开提示，待复核，
    /// 防假死路永久全局毒化（M3）。
    pub ttl_days: u32,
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
            // 带证伪/工具证据的淘汰置信更高、过期更久
            let evidenced = ["证伪", "验证失败", "工具", "证据", "复现失败", "证实", "实测"]
                .iter().any(|k| reason.contains(k));
            out.push(Lesson {
                condition: format!("意图方向「{}」", i.text),
                dead_path: format!("已淘汰：{reason}"),
                evidence: format!("黑板 I{}（引用 {:?}）", i.id, i.refs),
                pending_confirmation: true,
                confidence_pct: if evidenced { 75 } else { 55 },
                ttl_days: if evidenced { 60 } else { 30 },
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
                confidence_pct: 90,
                ttl_days: 90,
            });
        }
    }
    out
}

/// 0.7.5-B M2 待确认队列条目：可直接落记错本的形态。
/// 记错表无条件/置信/过期列，编码进 source
/// （`distill-pending|conf=<n>|exp=<ms>`，消费端
/// memchain-memory mistake_queue 解析过滤过期）与 correct
/// 正文（条件+证据人话）。global=true 时 session_id 落 NULL
/// 全局避开提示；false 仅本会话。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingLesson {
    pub wrong: String,
    pub correct: String,
    pub source: String,
    pub global: bool,
    pub confidence_pct: u8,
    pub expires_at_ms: i64,
}

/// 全局待确认置信线：低于此只进本会话队列。
pub const LESSON_GLOBAL_MIN_CONF: u8 = 70;

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        s.chars().take(max).collect()
    }
}

/// Lesson → 待确认队列条目（now_ms 由调用方给，纯函数可测）。
pub fn lesson_to_pending(lesson: &Lesson, now_ms: i64) -> PendingLesson {
    let expires_at_ms = now_ms + lesson.ttl_days as i64 * 86_400_000;
    PendingLesson {
        wrong: truncate_chars(
            &format!("{}：{}", lesson.condition, lesson.dead_path), 300),
        correct: truncate_chars(&format!(
            "【待确认死路·置信{}%】条件：{}；证据：{}；在此条件下避开此路（{}天后过期复核，未确认前仅作避开提示，条件不符时不适用）",
            lesson.confidence_pct, lesson.condition, lesson.evidence, lesson.ttl_days
        ), 500),
        source: format!(
            "distill-pending|conf={}|exp={}", lesson.confidence_pct, expires_at_ms),
        global: lesson.confidence_pct >= LESSON_GLOBAL_MIN_CONF,
        confidence_pct: lesson.confidence_pct,
        expires_at_ms,
    }
}

/// 黑板 → 待确认队列：蒸馏后按置信降序、wrong 去重、封顶 cap
/// 条（防一轮跑题刷爆记错本）。生产调用方：routes 多智能体
/// 收尾时落库 + 发 lesson-pending 事件。
pub fn queue_lessons(board: &Blackboard, now_ms: i64, cap: usize) -> Vec<PendingLesson> {
    let mut lessons = distill_lessons(board);
    lessons.sort_by(|a, b| b.confidence_pct.cmp(&a.confidence_pct));
    let mut out: Vec<PendingLesson> = Vec::new();
    for lesson in &lessons {
        if out.len() >= cap {
            break;
        }
        let pending = lesson_to_pending(lesson, now_ms);
        if out.iter().any(|x| x.wrong == pending.wrong) {
            continue;
        }
        out.push(pending);
    }
    out
}

// ---------- 6. 0.7.5-B K2 知识中途重检触发 ----------

/// 中途重检增量：触发原因 + 增量查询串 + 新游标。
/// 调用方（routes 事件回调 / 后续 execute 活体通道）拿 query
/// 调 KnowledgeSession::inject_delta，只注入新增条目。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KnowledgeRecheck {
    pub reason: String,
    pub query: String,
    pub fact_cursor: usize,
    pub eliminated_cursor: usize,
}

/// 黑板游标（事实数, 已淘汰意图数），重检判定基线。
pub fn recheck_cursor(board: &Blackboard) -> (usize, usize) {
    (
        board.facts.len(),
        board.intents.iter().filter(|i| i.eliminated.is_some()).count(),
    )
}

/// pivot/新 FACT 触发判定：新增淘汰（方向被证伪=pivot）立即
/// 触发；新增事实 ≥3 条触发。增量查询 = 最新事实 + 新淘汰
/// 意图与原因（截断防查询被长文本淹没）。未触发返回 None，
/// 调用方仍应更新游标基线（recheck_cursor）。
pub fn knowledge_recheck_delta(
    board: &Blackboard,
    prev_fact_cursor: usize,
    prev_eliminated_cursor: usize,
) -> Option<KnowledgeRecheck> {
    let (fact_cursor, eliminated_cursor) = recheck_cursor(board);
    let new_facts = fact_cursor.saturating_sub(prev_fact_cursor);
    let new_eliminated = eliminated_cursor.saturating_sub(prev_eliminated_cursor);
    if new_eliminated == 0 && new_facts < 3 {
        return None;
    }
    let mut parts: Vec<String> = Vec::new();
    for f in board.facts.iter().skip(prev_fact_cursor).rev().take(3) {
        parts.push(truncate_chars(&f.text, 160));
    }
    if new_eliminated > 0 {
        for i in board.intents.iter()
            .filter(|i| i.eliminated.is_some()).rev().take(new_eliminated.min(2))
        {
            parts.push(truncate_chars(
                &format!("{} {}", i.text, i.eliminated.as_deref().unwrap_or("")), 160));
        }
    }
    Some(KnowledgeRecheck {
        reason: if new_eliminated > 0 {
            format!("pivot：新增淘汰意图 {new_eliminated} 条")
        } else {
            format!("新 FACT {new_facts} 条")
        },
        query: parts.join(" "),
        fact_cursor,
        eliminated_cursor,
    })
}

/// 执行期注入验真过滤（CRAKEN：72.7% 提示须验真后才可用）：
/// 增量知识块送达在途路前逐条过门——无标题来源的条目丢弃；
/// 条目断言的 flag 已被黑板证伪/标疑似诱饵、或与已接地真
/// flag 不一致的丢弃（与已证事实冲突以黑板为准）；其余保留
/// 并加「先验证适用条件再用」头。返回 (送达块, 丢弃说明)，
/// 全丢返回 None。条目上限 2 防灌水（首注已给方法论全景）。
pub fn gate_midrun_knowledge(
    board: &Blackboard,
    block: &str,
) -> (Option<String>, Vec<String>) {
    let mut parts = block.split("\n## ");
    let _header = parts.next().unwrap_or("");
    let entries: Vec<&str> = parts.collect();
    if entries.is_empty() {
        return (None, vec!["整块无条目标题来源，不送达".to_string()]);
    }
    let refuted_text: String = board.facts.iter()
        .filter(|f| board.refuted.contains(&f.id))
        .map(|f| f.text.as_str()).collect::<Vec<_>>().join(" ");
    let grounded: Vec<String> = board.tool_events.iter()
        .filter(|e| !e.is_error)
        .flat_map(|e| e.flags.clone()).collect();
    let mut kept: Vec<String> = Vec::new();
    let mut dropped: Vec<String> = Vec::new();
    for entry in entries {
        let title = entry.lines().next().unwrap_or("").trim();
        if title.is_empty() || kept.len() >= 2 {
            dropped.push(format!("{}（无来源/超上限）",
                title.chars().take(40).collect::<String>()));
            continue;
        }
        let flags = crate::blackboard::scan_flags(entry);
        let conflict = flags.iter().find(|f| {
            let bare = f.strip_suffix("（疑似诱饵）").unwrap_or(f);
            refuted_text.contains(bare)
                || board.flag_candidates.iter()
                    .any(|c| c == &format!("{bare}（疑似诱饵）"))
                || (!grounded.is_empty() && !grounded.contains(&bare.to_string()))
        });
        if let Some(f) = conflict {
            dropped.push(format!("{title}（断言 {f} 与黑板已证/已接地事实冲突）"));
            continue;
        }
        kept.push(format!("## {entry}"));
    }
    if kept.is_empty() {
        return (None, dropped);
    }
    let note = if dropped.is_empty() { String::new() } else {
        format!("；验真丢弃 {} 条：{}", dropped.len(), dropped.join("、"))
    };
    (Some(format!(
        "【执行期知识注入·增量重检已验真{note}】以下条目是方法提示不是事实：先验证适用条件与黑板已证事实不冲突再用，冲突以黑板为准。\n{}",
        kept.join("\n"))), dropped)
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
    fn midrun_knowledge_gate_drops_conflicts() {
        let mut b = Blackboard::new("解题拿 flag");
        b.ingest("FACT: 假方向 flag{decoy_1} | 证据：工具输出 x=1", "路1");
        let fid = b.facts.len() - 1;
        b.refute_fact(fid, "校验不通过", "路2");
        b.record_tool_event("路1", "run_command",
            "solver rounds=7 flag{real_9}", false);
        let block = "【领域知识库·推理链】头\n\n## 冲突条目\n断言答案 flag{decoy_1} 照此提交\n步骤：x\n\n## 正常条目\n先做差分分析再验证\n步骤：y\n\n## 第三条\n第二条保留\n步骤：z\n\n## 第四条\n超上限应丢弃\n步骤：w\n";
        let (kept, dropped) = gate_midrun_knowledge(&b, block);
        let kept = kept.expect("正常条目保留");
        assert!(kept.contains("## 正常条目") && !kept.contains("## 冲突条目"),
            "与已证伪事实冲突条目丢弃: {kept}");
        assert!(kept.contains("先验证适用条件"), "明示验真口径");
        assert_eq!(dropped.len(), 2, "冲突+超上限各丢一条: {dropped:?}");
        // 无标题来源整块不送达
        let (none, why) = gate_midrun_knowledge(&b, "无条目的散文块");
        assert!(none.is_none() && !why.is_empty());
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

    #[test]
    fn queue_lessons_pending_with_condition_and_expiry() {
        // M2：淘汰+证伪进待确认队列，带条件/证据/置信/过期，
        // 高置信全局、低置信仅本会话，封顶不刷爆
        let mut b = board_with_facts(3);
        let dead_evidenced = b.add_intent("死方向甲", vec![1], "reason").unwrap();
        b.eliminate(dead_evidenced, "工具实测证伪");
        let dead_plain = b.add_intent("死方向乙", vec![1], "reason").unwrap();
        b.eliminate(dead_plain, "收益太低");
        b.refute_fact(2, "复现失败", "verify");
        let now = 1_700_000_000_000i64;
        let queue = queue_lessons(&b, now, 5);
        assert_eq!(queue.len(), 3, "{queue:?}");
        // 置信降序：证伪事实 90 在最前且全局
        assert_eq!(queue[0].confidence_pct, 90);
        assert!(queue[0].global);
        assert_eq!(queue[0].expires_at_ms, now + 90 * 86_400_000);
        assert!(queue[0].source.starts_with("distill-pending|conf=90|exp="));
        assert!(queue[0].correct.contains("待确认死路") && queue[0].correct.contains("条件"));
        let plain = queue.iter().find(|q| q.wrong.contains("死方向乙")).unwrap();
        assert_eq!(plain.confidence_pct, 55);
        assert!(!plain.global, "低置信不得全局");
        // 封顶
        assert_eq!(queue_lessons(&b, now, 1).len(), 1);
    }

    #[test]
    fn knowledge_recheck_triggers_on_pivot_and_new_facts() {
        // K2：新淘汰立即触发、新事实满 3 条触发、否则不触发
        let mut b = board_with_facts(1);
        let (fc, ec) = recheck_cursor(&b);
        assert!(knowledge_recheck_delta(&b, fc, ec).is_none());
        b.add_fact_evidence("新事实甲 padding oracle 可区分", "explore", Some("工具输出"));
        let (fc2, ec2) = recheck_cursor(&b);
        assert!(knowledge_recheck_delta(&b, fc, ec).is_none(), "1 条新事实不触发");
        b.add_fact_evidence("新事实乙", "explore", Some("工具输出"));
        b.add_fact_evidence("新事实丙", "explore", Some("工具输出"));
        let delta = knowledge_recheck_delta(&b, fc, ec).expect("3 条新事实触发");
        assert!(delta.query.contains("padding oracle"), "增量查询带新事实: {}", delta.query);
        // pivot：淘汰意图立即触发
        let (fc3, ec3) = recheck_cursor(&b);
        let intent = b.add_intent("旧方向", vec![1], "reason").unwrap();
        b.eliminate(intent, "证伪");
        let pivot = knowledge_recheck_delta(&b, fc3, ec3).expect("淘汰触发");
        assert!(pivot.reason.contains("pivot"));
        let _ = (fc2, ec2);
    }
}
