//! 续聊快照 + 已试账本硬拦截（0.7.16，续聊重复分析 P0）。
//!
//! 病根（2026-12-30 日志实测）：停止后说「继续」，黑板没清零
//! 但没有机器可执行的续聊入口——模型每轮读上千条事实自己
//! 重建「到哪了」，重建失败就重新清点入口、重读已证文件、
//! 死路换脚本名重试、同一探针多路重复派发。提示词喊
//! 「不要重复」拦不住换皮。
//!
//! 本模块三件硬事：
//! - 片段级检查点（0.7.21）：黑板实质变化即一段（新已证/
//!   死路/活意图/下一步变化），每段同步落盘 goal/已证/死路/
//!   活意图/唯一下一步，带单调片段序号与本地 continuation
//!   token；停止/取消/崩溃后只从最新片段恢复，禁整轮重开、
//!   禁重新清点，本地 token 已用预算跨段单调不重置。
//! - [`ResumeSnapshot`]：每段/每轮结束/崩溃/早停时由黑板确定性
//!   生成（goal 必填非 null、已证事实 TopN、死路族、活意图
//!   ≤6、唯一下一步、预算已用、已生成未交付汇总、已试账本、
//!   已对证 STEP），调用方原子落盘（kv），续聊先恢复快照
//!   再跑，禁止重新清点入口/重读已证文件（哈希变化除外）。
//! - [`TriedLedger`]：工具层 tried-set。键=工具名+规范化
//!   参数（去路径前缀/临时脚本名/长十六进制，换脚本名绕
//!   不过）；命中已试且结果证伪/无增量直接拦截并返回旧
//!   结果引用，须给出实质差异才放行；死路按族拦截，复活
//!   须满足复活条件（新数据面/新工具/差异声明）。校验类
//!   命令豁免（反复跑校验器对证是复现常态，不是死循环）。

use crate::blackboard::Blackboard;

/// 死路族识别：文本命中族关键词返回族名。族口径宁窄勿宽
/// （「格」单字不算，格基/格参数/lattice 才算），防误拦新路。
pub fn dead_family_of(text: &str) -> Option<&'static str> {
    let low = text.to_ascii_lowercase();
    const FAMILIES: &[(&str, &[&str])] = &[
        ("LLL格基约化", &["lll", "格基约化", "格基", "lattice reduction"]),
        ("BKZ", &["bkz"]),
        ("Kannan嵌入", &["kannan"]),
        ("MILP/CP-SAT编码", &["milp", "cp-sat", "cpsat", "cp_sat"]),
        ("标签枚举", &["标签枚举", "label enum", "label_enum"]),
        ("fpylll安装", &["fpylll"]),
        ("模拟退火", &["模拟退火", "anneal"]),
        ("格参数扫描", &["格参数", "缩放扫描", "scale scan"]),
        ("参数穷举扫描", &["参数扫描", "穷举扫描", "brute scan"]),
    ];
    for (family, keys) in FAMILIES {
        if keys.iter().any(|k| low.contains(k) || text.contains(k)) {
            return Some(family);
        }
    }
    None
}

/// 续聊触发判定：短续聊句（继续/继续解题/flag 不对…）。
/// 长任务带新题面不算续聊，不拿旧快照污染新题。
pub fn is_continuation_task(task: &str) -> bool {
    let t = crate::blackboard::user_task_of(task);
    let t = t.trim();
    if t.chars().count() > 60 {
        return false;
    }
    ["继续", "接着", "续跑", "续聊", "flag 不对", "flag不对",
     "不对，", "不对,", "错了", "还没解", "没解出来", "再试"]
        .iter().any(|k| t.contains(k))
}

/// 任务指纹比对硬拦（0.7.20 串题）：快照指纹须与会话
/// 最近一条实质用户任务（非短续聊句）指纹一致才可继承。
/// 快照无指纹（旧版）/指纹不一致一律拒绝继承——宁可从
/// 黑板重建，不可把他题已证事实/死路/STEP 串进本轮。
/// 无实质任务记录时（首轮即续聊句）同样拒绝：无从证明同题。
pub fn resume_fingerprint_allowed(
    snap: &ResumeSnapshot,
    latest_substantive_task: Option<&str>,
) -> bool {
    if snap.fingerprint.trim().is_empty() {
        return false;
    }
    match latest_substantive_task {
        Some(task) if !task.trim().is_empty()
            && !is_continuation_task(task) => {
            crate::blackboard::task_fingerprint(task) == snap.fingerprint
        }
        _ => false,
    }
}

/// 参数规范化：去路径前缀（只留文件名）、临时目录段
/// （_i39_work/tmp 等）、脚本名里的数字后缀、长十六进制、
/// 空白差异。换个脚本名再做同一件事 → 同键。
pub fn normalize_args(args: &str) -> String {
    let mut out = String::new();
    for tok in args.split(|c: char| c.is_whitespace() || "\"'`,;()[]{}<>|".contains(c)) {
        if tok.is_empty() {
            continue;
        }
        // 路径只留末段；临时目录段整体丢弃
        let base = tok.rsplit(['/', '\\']).next().unwrap_or(tok);
        let low = base.to_ascii_lowercase();
        if low.contains("_work") || low == "tmp" || low.starts_with("tmp_")
            || low.starts_with("_i") && low.ends_with("_work") {
            continue;
        }
        // 长十六进制（哈希/密钥材料）不进键，防同探针换数据绕过
        if low.len() >= 24 && low.chars().all(|c| c.is_ascii_hexdigit()) {
            out.push_str("<hex> ");
            continue;
        }
        // 脚本/文件名去数字：sat_solve_x4.py 与 sat_solve_x9.py 同键，
        // 但保留扩展名区分 .py/.sage
        let cleaned: String = low.chars()
            .filter(|c| !c.is_ascii_digit())
            .collect();
        out.push_str(&cleaned);
        out.push(' ');
        if out.chars().count() >= 240 {
            break;
        }
    }
    out.trim().to_string()
}

/// 一条已试记录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TriedEntry {
    pub key: String,
    pub tool: String,
    /// 旧结果摘要（拦截时返回引用，模型不用重跑就知道结果）。
    pub result: String,
    pub is_error: bool,
    /// 结果是否证伪/无增量（命中才硬拦截；有增量的成功
    /// 调用允许同参再跑拿新数据，如轮询）。
    pub no_gain: bool,
    pub family: Option<String>,
    pub count: usize,
}

fn result_no_gain(result: &str, is_error: bool) -> bool {
    if is_error {
        return true;
    }
    let low = result.to_ascii_lowercase();
    ["未命中", "无命中", "没有找到", "not found", "no solution",
     "无解", "失败", "fail", "hits=0", "hits: 0", "0 hits",
     "不一致", "不匹配", "mismatch", "未突破", "无增量"]
        .iter().any(|k| low.contains(k) || result.contains(k))
}

/// 已试账本：跨轮持久化进快照，工具执行前硬拦截。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TriedLedger {
    pub entries: Vec<TriedEntry>,
    /// 死路族（族名 → 复活条件说明）。
    pub dead_families: Vec<(String, String)>,
    /// 拦截事件计数（诊断可见：验收看拦截是否真发生）。
    pub blocked: usize,
}

impl TriedLedger {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add_dead_family(&mut self, family: &str, revive: &str) {
        if !self.dead_families.iter().any(|(f, _)| f == family) {
            self.dead_families.push((family.to_string(), revive.to_string()));
        }
    }

    /// 执行前检查：Some(拦截消息)=不执行，消息作工具结果
    /// 回注（带旧结果引用+放行条件）。校验命令豁免；
    /// 参数带实质差异声明（差异：…/新数据面/新工具）放行。
    pub fn check(&mut self, tool: &str, args: &str) -> Option<String> {
        let has_diff = ["实质差异", "差异：", "差异:", "新数据面",
            "新工具", "哈希变化", "文件已变", "revive:"]
            .iter().any(|k| args.contains(k));
        if has_diff {
            return None;
        }
        // 死路族拦截：换脚本名/换参数子集都绕不过族口径
        if let Some(family) = dead_family_of(args) {
            if let Some((_, revive)) = self.dead_families.iter()
                .find(|(f, _)| f == family) {
                self.blocked += 1;
                return Some(format!(
                    "【已试账本·死路族拦截】「{family}」已证伪入账（第 {} 次拦截），禁止换脚本名/换参数子集/换缩放无差异复活。复活条件：{revive}。满足条件时在命令/意图里写明「实质差异：<与上次的不同点>」再跑；否则换族外的新假设，先写可证伪探针。",
                    self.blocked));
            }
        }
        // 豁免只给真接地类（http_request/测试框架入口），
        // solve.py/check.py/checker.py 名字子串不豁免；
        // 死路族已在上面先拦，校验名洗不白死路
        if crate::blackboard::command_class(tool, args).grounds_flag() {
            return None;
        }
        let key = format!("{tool}|{}", normalize_args(args));
        if let Some(e) = self.entries.iter().find(|e| e.key == key && e.no_gain) {
            self.blocked += 1;
            return Some(format!(
                "【已试账本·重复拦截】同一做法已试过 {} 次且无增量（第 {} 次拦截），不重跑。旧结果：{}。与上次有实质差异（新数据面/新参数维度/新工具）时在参数里写明「实质差异：…」再跑；否则引用旧结果推进下一步，不要换脚本名重试同一件事。",
                e.count, self.blocked,
                e.result.chars().take(200).collect::<String>()));
        }
        // read_file 同路径已读成功：返回旧引用不重读全文
        if tool == "read_file" {
            if let Some(e) = self.entries.iter()
                .find(|e| e.key == key && !e.is_error) {
                self.blocked += 1;
                return Some(format!(
                    "【已试账本·已读拦截】该文件本会话已读过（第 {} 次拦截），内容未变不重读。旧结论：{}。直接引用已证事实编号推进；文件哈希已变化时在参数里写明「哈希变化」再读。",
                    self.blocked,
                    e.result.chars().take(200).collect::<String>()));
            }
        }
        None
    }

    /// 执行后记账（同键累计次数，更新最新结果）。
    pub fn record(&mut self, tool: &str, args: &str, result: &str, is_error: bool) {
        let key = format!("{tool}|{}", normalize_args(args));
        let no_gain = result_no_gain(result, is_error);
        let summary: String = result.split_whitespace()
            .collect::<Vec<_>>().join(" ").chars().take(200).collect();
        if let Some(e) = self.entries.iter_mut().find(|e| e.key == key) {
            e.count += 1;
            e.result = summary;
            e.is_error = is_error;
            e.no_gain = no_gain;
            return;
        }
        // 账本封顶防膨胀：只留最近 400 条
        if self.entries.len() >= 400 {
            self.entries.remove(0);
        }
        self.entries.push(TriedEntry {
            key,
            tool: tool.to_string(),
            result: summary,
            is_error,
            no_gain,
            family: dead_family_of(args).map(|f| f.to_string()),
            count: 1,
        });
    }
}

/// 续聊快照：停止即落盘、续聊先读。goal 必填禁止 null。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResumeSnapshot {
    pub goal: String,
    /// 已证事实（"F编号 一句话"，只留关键 TopN）。
    pub proven_facts: Vec<String>,
    /// 死路（族名+证伪证据+复活条件）。
    pub dead_routes: Vec<String>,
    /// 活意图 ≤6。
    pub live_intents: Vec<String>,
    /// 唯一下一步入口。
    pub next_action: String,
    pub budget_used: u64,
    /// 已生成未交付汇总（崩溃续发，不整轮重跑）。
    pub last_summary: String,
    pub tried: TriedLedger,
    /// 已对证 STEP 编号（跨轮保留，不再被门控推回起点）。
    pub step_verified: Vec<usize>,
    pub fingerprint: String,
    pub updated_ms: u64,
    /// 片段序号（跨停止/崩溃/续聊单调递增，旧快照为 0）。
    pub segment_seq: u64,
    /// 落盘原因：segment/round-end/stop-or-error/stop-cancel。
    pub segment_reason: String,
    /// 本地 continuation token（mc-cont-<seq>-<hash>，纯本地
    /// 派生无密钥无网络）：标识客户端离开时的片段；续聊带
    /// 旧 token 只许前进到最新片段，永不回退整轮重开。
    pub continuation_token: String,
}

/// 本地 continuation token 派生（FNV-1a64，与 sidecar
/// super-board buildSegmentCheckpoint 同串同算法可对账）。
pub fn continuation_token_for(
    fingerprint: &str, seq: u64, goal: &str, next_action: &str,
) -> String {
    let raw = format!("{fingerprint}|{seq}|{goal}|{next_action}");
    let mut h: u64 = 0xcbf29ce484222325;
    for b in raw.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("mc-cont-{seq}-{h:016x}")
}

/// 续聊 token 裁决：未带 token（旧客户端）放行用最新片段；
/// 带当前/更旧片段 token 放行且只前进到最新片段（不回退）；
/// 带未来片段或畸形 token 不放行（快照疑似丢失/串会话，
/// 调用方明示并仍用最新片段，禁整轮重开兜底）。
pub fn resume_token_allowed(
    snap: &ResumeSnapshot, presented: Option<&str>,
) -> bool {
    let Some(tok) = presented.map(str::trim).filter(|t| !t.is_empty())
    else { return true };
    if tok == snap.continuation_token { return true; }
    let Some(rest) = tok.strip_prefix("mc-cont-") else { return false };
    let Some((seq, hash)) = rest.split_once('-') else { return false };
    if hash.len() != 16 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return false;
    }
    match seq.parse::<u64>() {
        Ok(n) => n <= snap.segment_seq,
        Err(_) => false,
    }
}

/// 黑板片段签名：goal/已证/死路/活意图/下一步/STEP 实质
/// 内容哈希。认领/心跳/轨迹变化不改签名（不落盘刷段），
/// 任一实质变化必改签名（每段落盘的触发口径）。
pub fn board_segment_signature(board: &Blackboard) -> String {
    let snap = ResumeSnapshot::from_board(board, "", 0, TriedLedger::new());
    snap.segment_signature()
}

impl ResumeSnapshot {
    /// 由黑板确定性生成（不靠模型自述）。last_summary 为
    /// 本轮汇总文本（交付前先落快照，崩了续发这份）。
    pub fn from_board(
        board: &Blackboard,
        last_summary: &str,
        budget_used: u64,
        tried: TriedLedger,
    ) -> Self {
        Self::checkpoint_from_board(board, last_summary, budget_used,
            tried, None, "round-end")
    }

    /// 片段级检查点（0.7.21）：prev 为上一片段（恢复的快照
    /// 或本轮已落片段），序号在其上 +1 单调递增，本地 token
    /// 已用预算取 max 不重置；summary 为空时确定性生成片段
    /// 汇总（崩溃续发这份，不整轮重跑汇总）。
    pub fn checkpoint_from_board(
        board: &Blackboard,
        last_summary: &str,
        budget_used: u64,
        tried: TriedLedger,
        prev: Option<&ResumeSnapshot>,
        reason: &str,
    ) -> Self {
        let goal = match &board.goal {
            Some((_, text)) if !text.trim().is_empty() => text.clone(),
            _ if !board.objective.trim().is_empty() => board.objective.clone(),
            _ => "完成用户任务".to_string(),
        };
        // 已证事实：带证据、未证伪/未纠错、非 origin/分诊，
        // 按来源可信度分层取 12 条（权重审计修法1：工具接地
        // 证据 > 普通证据 > 自报突破词；「未验证通过」否定
        // 辖域不算接地，自报刷不进片段已证前排）
        fn proven_tier(f: &crate::blackboard::Fact) -> i32 {
            let ev = f.evidence.as_deref().unwrap_or("");
            let negated = ["未验证", "尚未", "还没", "未通过", "不通过",
                "未找到", "没找到"].iter().any(|k| ev.contains(k)
                    || f.text.contains(k));
            let grounded = !negated && ["run_command", "工具", "输出",
                "实测", "复现", "checker", "校验器", "curl", "http",
                "读取", "grep", "strings"].iter()
                .any(|k| ev.to_ascii_lowercase().contains(k)
                    || ev.contains(k));
            if grounded { 2 } else if negated { 0 } else { 1 }
        }
        let mut proven_ranked: Vec<(i32, usize, String)> = board.facts.iter()
            .filter(|f| f.id > 0 && f.evidence.is_some()
                && !board.refuted.contains(&f.id)
                && !board.corrected.contains_key(&f.id)
                && !["origin", "triage", "recon", "resume-snapshot"]
                    .contains(&f.source.as_str()))
            .map(|f| (proven_tier(f), f.id, format!("F{} {}",
                f.id, f.text.chars().take(160).collect::<String>())))
            .collect();
        proven_ranked.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.cmp(&a.1)));
        proven_ranked.truncate(12); // 保持可信度序：接地证据在前
        let mut proven: Vec<String> =
            proven_ranked.into_iter().map(|x| x.2).collect();
        // 死路：淘汰意图（族去重）+ 证伪事实，封顶 12
        let mut dead: Vec<String> = Vec::new();
        let mut tried = tried;
        for it in board.intents.iter().filter(|i| i.eliminated.is_some()) {
            let reason = it.eliminated.clone().unwrap_or_default();
            if let Some(family) = dead_family_of(&format!("{} {reason}", it.text)) {
                tried.add_dead_family(family,
                    "新数据面/新工具版本/与已试参数有实质差异并写明差异声明");
                let line = format!("【{family}】{}（淘汰：{}）",
                    it.text.chars().take(100).collect::<String>(),
                    reason.chars().take(80).collect::<String>());
                if !dead.iter().any(|d| d.starts_with(&format!("【{family}】"))) {
                    dead.push(line);
                }
            } else if dead.len() < 12 {
                dead.push(format!("{}（淘汰：{}）",
                    it.text.chars().take(100).collect::<String>(),
                    reason.chars().take(80).collect::<String>()));
            }
        }
        // 单聊/无 fact 黑板兜底：成功工具事件即已证片段
        // （摘要+工具名，恢复时引用不重跑）；死路补已试族
        if proven.is_empty() {
            proven = board.tool_events.iter()
                .filter(|e| !e.is_error)
                .rev().take(12).collect::<Vec<_>>().into_iter().rev()
                .map(|e| format!("T{} {} {}",
                    e.id, e.name,
                    e.summary.chars().take(140).collect::<String>()))
                .collect();
        }
        for (family, revive) in &tried.dead_families {
            let line = format!("【{family}】已试账本死路族（复活：{revive}）");
            if !dead.iter().any(|d| d.starts_with(&format!("【{family}】"))) {
                dead.push(line);
            }
        }
        dead.truncate(12);
        // 活意图按防刷价值分排序取 ≤6（唯一下一步=最高价值，
        // 不是最旧一条；双成本/重复引用刷分口径见 blackboard）
        let mut live_ranked: Vec<(i32, usize, String)> = board.intents.iter()
            .filter(|i| !i.done && i.eliminated.is_none())
            .map(|i| (
                crate::blackboard::intent_value_score(
                    &i.text, &i.source, &i.refs, board),
                i.id,
                format!("I{} {}",
                    i.id, i.text.chars().take(160).collect::<String>())))
            .collect();
        live_ranked.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        let live: Vec<String> = live_ranked.into_iter().take(6)
            .map(|x| x.2).collect();
        let next_action = live.first().cloned().unwrap_or_else(|| {
            if board.goal.is_some() {
                "目标已达成：汇总交付最终产物".to_string()
            } else if !board.tool_events.is_empty() {
                "沿上一工具结果继续推进：先引用已证片段与死路账本提出下一探针，禁止整轮重开/重新清点入口".to_string()
            } else {
                "无活意图：按恢复阶梯换表征/换工具/换分解提出新意图（先写证伪条件），禁止重新清点入口".to_string()
            }
        });
        // 恢复板护栏：快照恢复入板的已证/死路是引用行，
        // 重建片段时可能为空——空则继承 prev，绝不把更
        // 完整的上一片段冲成空账（崩溃窗口防丢进度）
        let mut proven = proven;
        let mut dead = dead;
        let mut tried = tried;
        if let Some(p) = prev {
            if proven.is_empty() { proven = p.proven_facts.clone(); }
            if dead.is_empty() { dead = p.dead_routes.clone(); }
            if tried.entries.is_empty() && !p.tried.entries.is_empty() {
                tried = p.tried.clone();
            }
        }
        let segment_seq = prev.map(|p| p.segment_seq).unwrap_or(0) + 1;
        // 本地 token 已用预算跨段/跨续聊单调不重置
        let budget_used = budget_used
            .max(prev.map(|p| p.budget_used).unwrap_or(0));
        let last_summary = if last_summary.trim().is_empty() {
            format!("片段#{segment_seq}检查点（{reason}）：已证 {} 条、死路 {} 条、活意图 {} 条；唯一下一步：{}。停止/取消/崩溃后从本片段恢复，禁整轮重开/重新清点。",
                proven.len(), dead.len(), live.len(), next_action)
        } else {
            last_summary.chars().take(6000).collect()
        };
        let continuation_token = continuation_token_for(
            &board.fingerprint, segment_seq, &goal, &next_action);
        Self {
            goal,
            proven_facts: proven,
            dead_routes: dead,
            live_intents: live,
            next_action,
            budget_used,
            last_summary,
            tried,
            step_verified: {
                let mut steps: std::collections::BTreeSet<usize> =
                    board.step_verified.iter().copied().collect();
                if let Some(p) = prev {
                    steps.extend(p.step_verified.iter().copied());
                }
                steps.into_iter().collect()
            },
            fingerprint: board.fingerprint.clone(),
            updated_ms: crate::blackboard::board_now_ms(),
            segment_seq,
            segment_reason: reason.to_string(),
            continuation_token,
        }
    }

    /// 片段实质签名（落盘去重口径，见 board_segment_signature）。
    pub fn segment_signature(&self) -> String {
        let raw = format!("{}|{}|{}|{}|{}|{:?}",
            self.goal, self.proven_facts.join("\n"),
            self.dead_routes.join("\n"), self.live_intents.join("\n"),
            self.next_action, self.step_verified);
        let mut h: u64 = 0xcbf29ce484222325;
        for b in raw.as_bytes() {
            h ^= *b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
        format!("{h:016x}")
    }

    /// 续聊注入块：置顶口径，禁止重新清点/重读已证。
    pub fn render_prompt(&self) -> String {
        let mut out = format!(
            "【续聊快照·片段检查点恢复】片段#{}（{}，continuation token {}）目标（goal 非 null）：{}\n唯一下一步入口：{}\n禁止整轮重开、禁止重新清点入口/附件/环境、禁止重读已证文件、禁止重提已淘汰意图——停止/取消/崩溃/续聊都从最新片段续，不从零重建；文件哈希变化或快照缺失才允许复核并写明。本地 token 已用约 {}（跨段累计不重置）。\n",
            self.segment_seq, self.segment_reason,
            self.continuation_token, self.goal, self.next_action,
            self.budget_used);
        if !self.proven_facts.is_empty() {
            out.push_str(&format!("已证事实（直接引用编号，不重读重摘要）：\n{}\n",
                self.proven_facts.join("\n")));
        }
        if !self.dead_routes.is_empty() {
            out.push_str(&format!("死路账本（同族无差异复活会被工具层硬拦截）：\n{}\n",
                self.dead_routes.join("\n")));
        }
        if !self.live_intents.is_empty() {
            out.push_str(&format!("活意图（≤6，只沿这些推进）：\n{}\n",
                self.live_intents.join("\n")));
        }
        if !self.step_verified.is_empty() {
            out.push_str(&format!("已对证 STEP（跨轮保留，不回起点）：{}\n",
                self.step_verified.iter()
                    .map(|n| format!("STEP[{n}]✓"))
                    .collect::<Vec<_>>().join(" ")));
        }
        if !self.last_summary.trim().is_empty() {
            out.push_str(&format!(
                "上一轮已生成汇总（崩溃续发口径：结论已在此，不要整轮重跑汇总；只从唯一下一步继续）：\n{}\n",
                self.last_summary.chars().take(2000).collect::<String>()));
        }
        out
    }

    /// 落盘文本（行格式，tab 分隔+转义，无第三方依赖）。
    pub fn to_store(&self) -> String {
        fn esc(s: &str) -> String {
            s.replace('\\', "\\\\").replace('\n', "\\n").replace('\t', "\\t")
        }
        let mut lines = vec![
            format!("v\t2"),
            format!("goal\t{}", esc(&self.goal)),
            format!("next\t{}", esc(&self.next_action)),
            format!("budget\t{}", self.budget_used),
            format!("fp\t{}", esc(&self.fingerprint)),
            format!("updated\t{}", self.updated_ms),
            format!("summary\t{}", esc(&self.last_summary)),
            format!("steps\t{}", self.step_verified.iter()
                .map(|n| n.to_string()).collect::<Vec<_>>().join(",")),
            format!("blocked\t{}", self.tried.blocked),
            format!("seg\t{}", self.segment_seq),
            format!("reason\t{}", esc(&self.segment_reason)),
            format!("token\t{}", esc(&self.continuation_token)),
        ];
        for f in &self.proven_facts { lines.push(format!("fact\t{}", esc(f))); }
        for d in &self.dead_routes { lines.push(format!("dead\t{}", esc(d))); }
        for i in &self.live_intents { lines.push(format!("live\t{}", esc(i))); }
        for (fam, revive) in &self.tried.dead_families {
            lines.push(format!("family\t{}\t{}", esc(fam), esc(revive)));
        }
        for e in &self.tried.entries {
            lines.push(format!("tried\t{}\t{}\t{}\t{}\t{}\t{}",
                esc(&e.key), esc(&e.tool), esc(&e.result),
                e.is_error as u8, e.no_gain as u8, e.count));
        }
        lines.join("\n")
    }

    pub fn from_store(text: &str) -> Option<Self> {
        fn unesc(s: &str) -> String {
            let mut out = String::new();
            let mut chars = s.chars();
            while let Some(c) = chars.next() {
                if c == '\\' {
                    match chars.next() {
                        Some('n') => out.push('\n'),
                        Some('t') => out.push('\t'),
                        Some('\\') => out.push('\\'),
                        Some(other) => { out.push('\\'); out.push(other); }
                        None => out.push('\\'),
                    }
                } else {
                    out.push(c);
                }
            }
            out
        }
        let mut snap = Self::default();
        let mut seen = false;
        for line in text.lines() {
            let mut parts = line.split('\t');
            let (Some(kind), Some(v)) = (parts.next(), parts.next()) else { continue };
            seen = true;
            match kind {
                "goal" => snap.goal = unesc(v),
                "next" => snap.next_action = unesc(v),
                "budget" => snap.budget_used = v.parse().unwrap_or(0),
                "fp" => snap.fingerprint = unesc(v),
                "updated" => snap.updated_ms = v.parse().unwrap_or(0),
                "summary" => snap.last_summary = unesc(v),
                "steps" => snap.step_verified = v.split(',')
                    .filter_map(|n| n.parse().ok()).collect(),
                "blocked" => snap.tried.blocked = v.parse().unwrap_or(0),
                "seg" => snap.segment_seq = v.parse().unwrap_or(0),
                "reason" => snap.segment_reason = unesc(v),
                "token" => snap.continuation_token = unesc(v),
                "fact" => snap.proven_facts.push(unesc(v)),
                "dead" => snap.dead_routes.push(unesc(v)),
                "live" => snap.live_intents.push(unesc(v)),
                "family" => {
                    let revive = parts.next().map(unesc).unwrap_or_default();
                    snap.tried.dead_families.push((unesc(v), revive));
                }
                "tried" => {
                    let tool = parts.next().map(unesc).unwrap_or_default();
                    let result = parts.next().map(unesc).unwrap_or_default();
                    let is_error = parts.next() == Some("1");
                    let no_gain = parts.next() == Some("1");
                    let count = parts.next()
                        .and_then(|n| n.parse().ok()).unwrap_or(1);
                    snap.tried.entries.push(TriedEntry {
                        key: unesc(v), tool, result, is_error, no_gain,
                        family: None, count,
                    });
                }
                _ => {}
            }
        }
        if seen && !snap.goal.trim().is_empty() {
            Some(snap)
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn continuation_detection() {
        assert!(is_continuation_task("继续"));
        assert!(is_continuation_task("继续解题"));
        assert!(is_continuation_task("这个 flag 不对"));
        assert!(!is_continuation_task(
            "新题：附件 chall.zip 类型 CRYPTO，给出完整推导与 flag 验证过程，不要省略中间步骤说明"));
    }

    #[test]
    fn tried_ledger_blocks_renamed_script_and_dead_family() {
        let mut led = TriedLedger::new();
        led.record("run_command",
            "python _i39_work/sat_solve_x4.py --milp",
            "HITS=0 未命中", false);
        // 换目录换脚本数字后缀同键拦截
        let block = led.check("run_command",
            "python other/sat_solve_x9.py --milp");
        assert!(block.is_some(), "换脚本名应拦截");
        assert!(block.unwrap().contains("旧结果"));
        // 实质差异放行
        assert!(led.check("run_command",
            "python sat_solve_x4.py --milp 实质差异：换新数据面").is_none());
        // 死路族：入账后同族任意脚本拦截
        led.add_dead_family("LLL格基约化", "新数据面");
        assert!(led.check("run_command", "python new_probe.py --lll")
            .unwrap().contains("死路族拦截"));
        // 校验命令豁免
        assert!(led.check("run_command", "python check.py --lll verify")
            .is_none() || crate::blackboard::is_verification_call("python check.py --lll verify"));
    }

    #[test]
    fn read_file_reread_blocked() {
        let mut led = TriedLedger::new();
        led.record("read_file", "{\"path\":\"a/b.py\"}", "def solve(): ...", false);
        assert!(led.check("read_file", "{\"path\":\"a/b.py\"}").is_some());
        assert!(led.check("read_file",
            "{\"path\":\"a/b.py\",\"note\":\"哈希变化\"}").is_none());
    }

    #[test]
    fn snapshot_roundtrip_and_goal_non_null() {
        let mut board = Blackboard::new("折潮 EBBTIDE 类型 CRYPTO 解出 flag");
        let fid = board.add_fact_evidence("aA/aB 读取结论 len=750",
            "副智能体 1", Some("run_command 输出 len=750"));
        board.add_intent("运行 LLL 格基约化扫描", vec![fid], "reason");
        let iid = board.intents.len() - 1;
        board.eliminate(iid, "LLL 参数扫描无命中已证伪");
        board.add_intent("换表征做最小探针", vec![fid], "reason");
        board.step_verified.insert(1);
        board.step_verified.insert(2);
        let snap = ResumeSnapshot::from_board(&board,
            "汇总：未突破，下一步换表征", 12345, TriedLedger::new());
        assert!(!snap.goal.trim().is_empty(), "goal 禁止 null");
        assert_eq!(snap.live_intents.len(), 1);
        assert!(snap.next_action.contains("换表征"));
        assert!(snap.tried.dead_families.iter()
            .any(|(f, _)| f == "LLL格基约化"));
        assert_eq!(snap.step_verified, vec![1, 2]);
        let restored = ResumeSnapshot::from_store(&snap.to_store()).unwrap();
        assert_eq!(restored.goal, snap.goal);
        assert_eq!(restored.next_action, snap.next_action);
        assert_eq!(restored.step_verified, vec![1, 2]);
        assert!(restored.render_prompt().contains("禁止重新清点"));
    }

    #[test]
    fn fact_near_dup_and_hint_dup_gates() {
        let mut board = Blackboard::new("折潮 EBBTIDE 类型 CRYPTO");
        let a = board.add_fact_evidence(
            "读取 authoritative.json 得到 aA/aB 长度 750 与盐值结构结论",
            "副智能体 1", Some("read_file authoritative.json len=750"));
        // 换说法重读同一结论：不新编号
        let b = board.add_fact_evidence(
            "读取 authoritative.json 得到 aA/aB 长度 750 与盐值结构结论复核",
            "副智能体 2", Some("read_file authoritative.json len=750"));
        assert_eq!(a, b, "近重复事实应复用旧编号");
        assert_eq!(board.dup_fact_blocked, 1);
        // 纠错行豁免入板
        let c = board.add_fact_evidence(
            &format!("纠错 F{a}：aA 长度实为 749"),
            "主智能体", Some("run_command 输出 749"));
        assert_ne!(c, a);
        // guard 同文 Hint 只入一次
        board.add_hint("CHECK[2] 不计：前面 STEP[1] 还没对证", "guard");
        board.add_hint("CHECK[2] 不计：前面 STEP[1] 还没对证", "guard");
        board.add_hint("CHECK[2] 不计：前面 STEP[1] 还没对证", "guard");
        assert_eq!(board.hints.iter()
            .filter(|h| h.text.contains("CHECK[2]")).count(), 1);
        assert_eq!(board.hint_dup_blocked, 2);
    }

    #[test]
    fn restore_resume_seeds_board_without_recon() {
        let mut board = Blackboard::new("折潮 EBBTIDE 类型 CRYPTO");
        let fid = board.add_fact_evidence("入口参数 len=750 已证",
            "副智能体 1", Some("run_command len=750"));
        board.add_intent("换表征最小探针", vec![fid], "reason");
        let snap = ResumeSnapshot::from_board(&board, "汇总未突破",
            999, TriedLedger::new());
        let mut fresh = Blackboard::new("继续解题");
        fresh.restore_resume(&snap);
        assert_eq!(fresh.objective, snap.goal);
        assert!(fresh.render_compact().contains("禁止重新清点"));
        assert!(fresh.intents.iter().any(|i| !i.done
            && i.eliminated.is_none()
            && i.text.contains("换表征")));
    }

    #[test]
    fn segment_checkpoint_monotonic_token_budget_and_roundtrip() {
        let mut board = Blackboard::new("折潮 EBBTIDE 类型 CRYPTO 解出 flag");
        let fid = board.add_fact_evidence("入口参数 len=750 已证",
            "副智能体 1", Some("run_command len=750"));
        board.add_intent("换表征最小探针", vec![fid], "reason");
        let sig1 = board_segment_signature(&board);
        let seg1 = ResumeSnapshot::checkpoint_from_board(
            &board, "", 5000, TriedLedger::new(), None, "segment");
        assert_eq!(seg1.segment_seq, 1);
        assert!(seg1.continuation_token.starts_with("mc-cont-1-"));
        assert!(seg1.last_summary.contains("片段#1检查点"));
        assert!(!seg1.goal.trim().is_empty() && !seg1.proven_facts.is_empty());
        assert_eq!(seg1.live_intents.len(), 1);
        // 同板签名不变（认领/心跳类变化不刷段）；新死路必变
        assert_eq!(sig1, board_segment_signature(&board));
        let iid = board.intents.len() - 1;
        board.eliminate(iid, "探针无命中已证伪");
        assert_ne!(sig1, board_segment_signature(&board));
        // 停止段：序号 +1、本地 token 预算不重置（传 0 也不回退）
        let seg2 = ResumeSnapshot::checkpoint_from_board(
            &board, "", 0, TriedLedger::new(), Some(&seg1), "stop-cancel");
        assert_eq!(seg2.segment_seq, 2);
        assert_eq!(seg2.budget_used, 5000, "本地 token 跨段不重置");
        assert_ne!(seg2.continuation_token, seg1.continuation_token);
        assert!(seg2.dead_routes.iter().any(|d| d.contains("换表征最小探针")), "死路入片段: {:?}", seg2.dead_routes);
        // token 裁决：当前/旧片段放行前进，未来/畸形不放行
        assert!(resume_token_allowed(&seg2, None));
        assert!(resume_token_allowed(&seg2, Some(&seg2.continuation_token)));
        assert!(resume_token_allowed(&seg2, Some(&seg1.continuation_token)),
            "旧 token 只前进到最新片段，不回退重开");
        assert!(!resume_token_allowed(&seg2,
            Some("mc-cont-99-0123456789abcdef")));
        assert!(!resume_token_allowed(&seg2, Some("garbage")));
        // 落盘往返 + 旧 v1 快照兼容（无 seg/token 行）
        let restored = ResumeSnapshot::from_store(&seg2.to_store()).unwrap();
        assert_eq!(restored.segment_seq, 2);
        assert_eq!(restored.segment_reason, "stop-cancel");
        assert_eq!(restored.continuation_token, seg2.continuation_token);
        assert!(restored.render_prompt().contains("禁止整轮重开"));
        let legacy = ResumeSnapshot::from_store(
            "v\t1\ngoal\t旧目标\nnext\t唯一下一步\n").unwrap();
        assert_eq!(legacy.segment_seq, 0);
        assert!(resume_token_allowed(&legacy, None));
    }

    #[test]
    fn fingerprint_mismatch_blocks_cross_topic_resume() {
        let board = Blackboard::new("ELFStudy 逆向 chall.elf 拿 flag");
        let snap = ResumeSnapshot::from_board(&board, "", 0, TriedLedger::new());
        assert!(resume_fingerprint_allowed(&snap,
            Some("ELFStudy 逆向 chall.elf 拿 flag")), "同题放行");
        assert!(!resume_fingerprint_allowed(&snap,
            Some("EBBTIDE crypto 题附件 ebb.zip")), "串题硬拦");
        assert!(!resume_fingerprint_allowed(&snap, Some("继续")),
            "只有续聊句无从证明同题");
        assert!(!resume_fingerprint_allowed(&snap, None));
        let mut old = snap.clone(); old.fingerprint.clear();
        assert!(!resume_fingerprint_allowed(&old,
            Some("ELFStudy 逆向 chall.elf 拿 flag")), "旧快照无指纹拒绝");
    }
}
