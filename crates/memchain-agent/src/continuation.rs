//! 长推理自适应续跑（0.6.4）：取消固定轮数/时长硬停，
//! 改为「有进展就续跑、无进展才收尾」。
//!
//! 旧口径的硬停点：单聊工具环 30 轮强制收尾、商讨 20 轮/
//! 记录 12 万字触顶停、商讨到设定时长即停——长题正跑出
//! 新事实时被一刀切，短题原地打转却跑满额度。
//!
//! 新口径：
//! - 工具环按窗口检查点评估（首窗 30 轮，续跑窗逐步放大
//!   到 60 轮封顶的是窗长、不是总轮数）：窗内有新的唯一
//!   工具结果/成功调用即自适应续跑下一窗，无总轮数上限；
//!   连续两窗零进展才收尾（明示无进展，不是触顶）。
//! - 商讨时长是软检查点：到时若最近发言仍有新颖度（新
//!   词占比达标）且未收敛，按设定时长的 1/4 自适应延长
//!   （60s~1800s/次，可多次）；新颖度连续低迷的路自行
//!   停发言（停滞收尾），不靠轮数上限救场。
//! - 商讨记录超阈值不再停：就地压缩（头+尾+省略明示）
//!   后继续，上下文有界、推理不断。
//! 停止只认三条件：用户停止、真验证达成（GOAL 早停）、
//! 资源预算耗尽（用户 token 预算 + 系统单任务工具调用
//! 软上限 240，见 TOOL_CALL_SOFT_CAP）；未突破/零进展
//! 只触发恢复阶梯，阶梯在工具总量有界内轮换，触顶明示
//! 缺口收尾、不假终局（不报达成也不判无解）。

use std::collections::HashSet;

/// 工具环首窗轮数（与旧 30 轮同起点，只是从硬停改检查点）。
pub const TOOL_WINDOW_FIRST: usize = 30;
/// 续跑窗长封顶（封顶的是单窗，不是总轮数）。
pub const TOOL_WINDOW_MAX: usize = 60;
/// 零关键点窗数达到此值即触发恢复阶梯（0.7.15 前置：
/// 首窗零关键点就换打法，不等第二窗/终局汇总才换）。
pub const TOOL_STALL_WINDOWS: usize = 1;
/// 卡住恢复阶梯（每轮换一种打法，轮完循环升级）：
/// 未突破不是终局——停止只认三条件：用户停止、真验证
/// 达成、用户设定的资源预算耗尽（预算在调用层记账）。
/// 阶梯本身不设轮数上限，防同一种换法反复空转。
pub fn recovery_directive(pivot_round: usize) -> &'static str {
    match pivot_round.saturating_sub(1) % 5 {
        0 => "换表征：同一问题换数据表示/编码/视角重述（字节↔结构↔约束↔图），在新表征上找旧表征看不见的异常，做最小探针",
        1 => "换工具/入口：禁用当前工具组合与入口，换现成专用工具/数据源/接口复核，缺工具自动部署，先探活校验通路",
        2 => "换分解：把目标拆成可独立验证的子目标/检查点，逐个对证，卡在哪步只攻哪步，不整题硬啃",
        3 => "对立路：假设当前主假设的对立面成立，专找能推翻主路的反证探针；对立路与主路证据对账，输者淘汰",
        _ => "假设账本清账+旧文档隔离：未验假设逐条给证伪探针并回写成立/证伪；旧 WP/交付/裁定文档只作候选线索隔离，结论只认本轮真工具验证；复核题面前提有无误读",
    }
}
/// 系统提示帽：每路每轮全部 system 块合计 ≤4000 字
/// （Skill 正文入帽、超限截断并注明；user/任务/工具结果
/// 不在此帽内，另有各自预算）。与 sidecar/super-board.mjs
/// SYSTEM_PROMPT_CAP_CHARS 同值同义。
pub const SYSTEM_PROMPT_CAP_CHARS: usize = 4000;
/// 单任务工具调用软上限（全路合计、只计真执行，被拦/
/// 去重不计）：80% 先注入收敛提示，触顶停工具环明示
/// 缺口进无工具汇总，不假终局；未突破恢复阶梯在总量
/// 有界内仍可轮换。与 sidecar TOOL_CALL_SOFT_CAP 同值。
pub const TOOL_CALL_SOFT_CAP: usize = 240;
/// 工具预算收敛提示线（软上限 80%）。
pub const TOOL_CALL_WARN_AT: usize = 192;
/// 批量探针纪律（注入工具系统提示，入系统帽）：独立
/// 只读探针一轮发齐真并行，写/命令串行保序。
pub const BATCH_PROBE_DIRECTIVE: &str = "【批量探针】相互独立的只读探针（read_file/list_dir/recon_file/read_image/env_check 无 need/http GET）一轮发齐多个 tool_calls，不要逐个等结果，系统真并行执行；write_file/run_command/env_install/extract_archive/有副作用或依赖前一步结果的调用串行保序，不要同批乱发。";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SystemCapReport {
    pub original_chars: usize,
    pub system_chars: usize,
    pub truncated_blocks: usize,
}

fn system_block_priority(text: &str) -> u8 {
    // P0 身份/工具/当轮指令（枢纽，截了整轮失控）；
    // P1 用户显式启用的 Skill 与交付/方法规格；
    // P2 记忆/知识/前沿等可降级注入。
    const P0: &[&str] = &["【运行时身份", "【本机工具", "【工具预算",
        "【未突破自动续跑", "【换思路", "【死循环", "【逐步对证·系统",
        "【续跑检查点", "【主路纠偏", "【批量探针"];
    const P1: &[&str] = &["【Skill", "以下是本会话作用域", "【文件交付",
        "【多询问", "【CTF 方法论", "【复现", "方法论骨架", "黑板协议"];
    if P0.iter().any(|m| text.contains(m)) { 0 }
    else if P1.iter().any(|m| text.contains(m)) { 1 } else { 2 }
}

fn truncate_head_tail(text: &str, grant: usize, cap: usize) -> String {
    let total = text.chars().count();
    if total <= grant { return text.to_string(); }
    let note = format!(
        "\n…（系统提示帽 {cap} 字：本块原 {total} 字已截断，保留头尾；Skill/注入正文入帽）…\n");
    let note_len = note.chars().count();
    if grant <= note_len + 20 {
        return text.chars().take(grant).collect();
    }
    let keep = grant - note_len;
    let head_n = keep * 7 / 10;
    let tail_n = keep - head_n;
    let head: String = text.chars().take(head_n).collect();
    let tail: String = text.chars().skip(total - tail_n).collect();
    format!("{head}{note}{tail}")
}

/// 系统块总帽仲裁：合计 ≤cap 才原样返回；超限按
/// P0>P1>P2 分配，层内按原长比例分（每块至少留头），
/// 截断块带注明、被挤没的低优先级块清空（调用方丢弃
/// 空 system）。返回块与入参同序同数，system_chars
/// 为截后合计（诊断/日志记此值）。
pub fn cap_system_blocks(blocks: &[String], cap: usize)
    -> (Vec<String>, SystemCapReport)
{
    let lens: Vec<usize> = blocks.iter().map(|b| b.chars().count()).collect();
    let original: usize = lens.iter().sum();
    if original <= cap {
        return (blocks.to_vec(), SystemCapReport {
            original_chars: original, system_chars: original,
            truncated_blocks: 0 });
    }
    let mut grants = vec![0usize; blocks.len()];
    let mut remaining = cap;
    for tier in 0..=2u8 {
        if remaining == 0 { break; }
        let idx: Vec<usize> = (0..blocks.len())
            .filter(|&i| system_block_priority(&blocks[i]) == tier)
            .collect();
        let tier_total: usize = idx.iter().map(|&i| lens[i]).sum();
        if tier_total == 0 { continue; }
        if tier_total <= remaining {
            for &i in &idx { grants[i] = lens[i]; }
            remaining -= tier_total;
        } else {
            // 层内比例分；余数按原序补，合计不超 remaining
            let mut given = 0usize;
            for &i in &idx {
                grants[i] = remaining * lens[i] / tier_total;
                given += grants[i];
            }
            let mut left = remaining - given;
            for &i in &idx {
                if left == 0 { break; }
                let add = left.min(lens[i] - grants[i]);
                grants[i] += add;
                left -= add;
            }
            remaining = 0;
        }
    }
    let mut truncated = 0usize;
    let out: Vec<String> = blocks.iter().enumerate().map(|(i, b)| {
        if grants[i] >= lens[i] { return b.clone(); }
        truncated += 1;
        if grants[i] == 0 { return String::new(); }
        truncate_head_tail(b, grants[i], cap)
    }).collect();
    let system_chars: usize = out.iter().map(|b| b.chars().count()).sum();
    debug_assert!(system_chars <= cap);
    (out, SystemCapReport { original_chars: original,
        system_chars, truncated_blocks: truncated })
}

/// 只读工具判定（真并行资格）：无副作用才并行；写/
/// 命令/部署/解压/MCP 未知工具一律串行保序。
/// env_check 带 need 会自动部署、http 非 GET/带 body
/// 有副作用，都不算只读。
pub fn is_readonly_tool(name: &str, args_json: &str) -> bool {
    match name {
        "list_dir" | "read_file" | "recon_file" | "read_image" => true,
        "env_check" => {
            // need 非空数组 = 缺失自动部署（写副作用）
            let a = args_json.replace([' ', '\t', '\n'], "");
            !a.contains("\"need\":[\"")
        }
        "http_request" => {
            let a = args_json.to_ascii_lowercase();
            let method_ok = !a.contains("\"method\"")
                || a.contains("\"method\":\"get\"")
                || a.contains("\"method\": \"get\"")
                || a.contains("\"method\":\"head\"")
                || a.contains("\"method\": \"head\"");
            let body_ok = !a.contains("\"body\"")
                || a.contains("\"body\":\"\"")
                || a.contains("\"body\": \"\"");
            method_ok && body_ok
        }
        _ => false,
    }
}

/// 工具预算状态：Ok / Warn（≥80% 收敛提示）/ Exhausted。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolBudgetState { Ok, Warn, Exhausted }

pub fn tool_budget_state(used: usize) -> ToolBudgetState {
    if used >= TOOL_CALL_SOFT_CAP { ToolBudgetState::Exhausted }
    else if used >= TOOL_CALL_WARN_AT { ToolBudgetState::Warn }
    else { ToolBudgetState::Ok }
}

/// 触顶缺口指令：明示缺口、不假终局（未真验证不报
/// 达成、未穷尽不判无解），只用已有证据汇总。
pub fn tool_budget_gap_directive(used: usize) -> String {
    format!("【工具预算缺口】单任务工具调用已达软上限 {used}/{TOOL_CALL_SOFT_CAP}（全路合计、总量有界），停止工具环，不再调用工具。基于已有工具证据汇总：已真验证的写清证据，未突破/未验证的明示缺口与下一步入口；禁止把未验证写成已达成，禁止判无解。用户发继续或调大预算可再跑新一轮。")
}

/// 80% 收敛提示：阶梯仍可换打法，但优先验证与收尾。
pub fn tool_budget_warn_directive(used: usize) -> String {
    format!("【工具预算】已用 {used}/{TOOL_CALL_SOFT_CAP} 次工具调用（单任务总量有界）：收敛打法——独立只读探针一轮发齐、优先跑能定案的校验/复现、已有结论先落盘汇总；未突破仍可按恢复阶梯换打法，但不要再开无证据新方向。")
}

/// 同内容不同路径 write 哈希账本（接已试账本同层：
/// 跨轮/跨路共享，首写路径为准）。实质内容（≥80 字）
/// 换路径重写拦截——复用已有文件，不要换皮重发同一
/// 脚本/报告烧 token；同路径重写、短模板/空文件放行。
#[derive(Debug, Default, Clone)]
pub struct WriteContentLedger {
    by_hash: std::collections::HashMap<u64, String>,
    pub blocked: usize,
}

pub fn content_hash(text: &str) -> u64 {
    // FNV-1a64，与 JS toolOutputHash 同算法跨端可对账
    let mut h: u64 = 0xcbf29ce484222325;
    for b in text.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn normalize_write_path(path: &str) -> String {
    let p = path.trim().replace('\\', "/");
    p.strip_prefix("./").unwrap_or(&p).to_string()
}

impl WriteContentLedger {
    pub fn new() -> Self { Self::default() }
    /// 执行前检查：Some(拦截消息)=不执行，消息作工具
    /// 结果回注。pending 为同批先行写（hash→路径），
    /// 同批换路径重发同样拦。
    pub fn check(&mut self, path: &str, content: &str,
        pending: &std::collections::HashMap<u64, String>)
        -> Option<String>
    {
        if content.chars().count() < 80 { return None; }
        let hash = content_hash(content);
        let norm = normalize_write_path(path);
        let first = self.by_hash.get(&hash).or_else(|| pending.get(&hash))?;
        if normalize_write_path(first) == norm { return None; }
        self.blocked += 1;
        Some(format!(
            "【同内容写拦截】与已写文件「{first}」内容哈希相同（#{hash:016x}，第 {} 次拦截），换路径「{path}」重写未执行。直接复用已有文件推进（读/跑它），不要换文件名重发同一内容；内容确有实质差异时改出差异再写，确需第二份副本时在正文说明理由并用 run_command 复制。", self.blocked))
    }
    /// 写成功后记账（首写路径为准，后写同内容不覆盖）。
    pub fn record(&mut self, path: &str, content: &str) {
        if content.chars().count() < 80 { return; }
        self.by_hash.entry(content_hash(content))
            .or_insert_with(|| normalize_write_path(path));
    }
    pub fn len(&self) -> usize { self.by_hash.len() }
    pub fn is_empty(&self) -> bool { self.by_hash.is_empty() }
}

/// 商讨新颖度达标线：发言中新词占比 >= 此值算仍有进展。
pub const DISCUSS_NOVELTY_MIN: f64 = 0.12;
/// 商讨单路连续低新颖度轮数达到此值，该路停滞收尾。
pub const DISCUSS_STALL_ROUNDS: usize = 3;
/// 商讨记录压缩触发字符数（旧硬停线，现为压缩线）。
pub const DISCUSS_COMPACT_CHARS: usize = 120_000;
/// 压缩后保留字符数（头 1 万 + 尾 5 万）。
pub const DISCUSS_COMPACT_KEEP: usize = 60_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContinueDecision {
    /// 自适应续跑：下一窗轮数与已续跑次数（第几次续跑）。
    Extend { window: usize, extensions: usize },
    /// 零突破换思路（0.7.2 不停不停）：连续零进展窗后不
    /// 收尾，注入换思路方向继续跑；pivot_round 第几轮换路。
    Pivot { pivot_round: usize, stall_windows: usize },
}

/// 单聊工具环续跑策略：逐轮记录进展信号，窗末裁决。
#[derive(Debug, Clone)]
pub struct ToolContinuation {
    window: usize,
    rounds_in_window: usize,
    window_new_results: usize,
    window_successes: usize,
    stall_windows: usize,
    pivot_rounds: usize,
    window_keypoints: usize,
    extensions: usize,
    total_rounds: usize,
}

impl Default for ToolContinuation {
    fn default() -> Self { Self::new() }
}

impl ToolContinuation {
    pub fn new() -> Self {
        Self {
            window: TOOL_WINDOW_FIRST,
            rounds_in_window: 0,
            window_new_results: 0,
            window_successes: 0,
            stall_windows: 0,
            pivot_rounds: 0,
            window_keypoints: 0,
            extensions: 0,
            total_rounds: 0,
        }
    }

    /// 自定义首窗（如多智能体路首窗 12 轮）；续跑窗放大
    /// 规则不变，总轮数无上限。
    pub fn with_first_window(first: usize) -> Self {
        Self { window: first.max(1), ..Self::new() }
    }

    pub fn total_rounds(&self) -> usize { self.total_rounds }
    pub fn extensions(&self) -> usize { self.extensions }

    /// 记录一轮工具执行：`new_unique_results` 本轮新出现的
    /// 唯一工具结果数（去重后），`successes` 成功调用数。
    /// 返回 Some(裁决) 表示本轮正好是窗末检查点。
    pub fn record_round(
        &mut self,
        new_unique_results: usize,
        successes: usize,
    ) -> Option<ContinueDecision> {
        self.record_round_ex(new_unique_results, successes, 0)
    }

    /// 带关键点信号的记录（D6 进展换货币）：keypoints=
    /// 本轮新关键点数（已验证事实/flag 候选/假设证伪）。
    /// 窗内有关键点才算真进展；只有工具新输出无关键点
    /// 连续两窗触发换思路，不再无限续跑死路。
    pub fn record_round_ex(
        &mut self,
        new_unique_results: usize,
        successes: usize,
        keypoints: usize,
    ) -> Option<ContinueDecision> {
        self.total_rounds += 1;
        self.rounds_in_window += 1;
        self.window_new_results += new_unique_results;
        self.window_successes += successes;
        self.window_keypoints += keypoints;
        if self.rounds_in_window < self.window {
            return None;
        }
        // 窗末检查点：有新唯一结果即进展（成功但全是重复
        // 结果不算——原地打转的典型形态）。
        // 真进展=有关键点，或新结果足够密（探索期侦察）；
        // 稀疏新输出（每轮换个脚本跑出新报错）不算进展。
        let progressed = self.window_keypoints > 0
            || self.window_new_results * 3 >= self.window;
        self.rounds_in_window = 0;
        self.window_new_results = 0;
        self.window_successes = 0;
        self.window_keypoints = 0;
        if progressed {
            self.stall_windows = 0;
            self.pivot_rounds = 0;
            self.extensions += 1;
            // 窗长自适应放大：30 → 45 → 60 → 60…（长题
            // 检查点越来越稀，不频繁打断；总轮数无上限）
            self.window = (self.window + 15).min(TOOL_WINDOW_MAX);
            Some(ContinueDecision::Extend {
                window: self.window,
                extensions: self.extensions,
            })
        } else {
            self.stall_windows += 1;
            if self.stall_windows >= TOOL_STALL_WINDOWS {
                // 未突破永不终局：按恢复阶梯换打法继续，
                // 轮数不封顶（停止只认用户停/真验证/预算）
                self.pivot_rounds += 1;
                self.stall_windows = 0;
                self.window = TOOL_WINDOW_FIRST;
                self.extensions += 1;
                Some(ContinueDecision::Pivot {
                    pivot_round: self.pivot_rounds,
                    stall_windows: TOOL_STALL_WINDOWS,
                })
            } else {
                // 首个零进展窗不硬停：给一窗换思路，窗长
                // 收回首窗，尽快复检是否真停滞。
                self.window = TOOL_WINDOW_FIRST;
                self.extensions += 1;
                Some(ContinueDecision::Extend {
                    window: self.window,
                    extensions: self.extensions,
                })
            }
        }
    }
}

/// 文本分词（新颖度口径）：ASCII 词小写 + CJK 单字，
/// 长度 >=2 的 ASCII 词与全部 CJK 字计入。
fn tokens(text: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut word = String::new();
    let flush = |w: &mut String, out: &mut HashSet<String>| {
        if w.chars().count() >= 2 {
            out.insert(std::mem::take(w));
        } else {
            w.clear();
        }
    };
    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            word.push(ch.to_ascii_lowercase());
        } else {
            flush(&mut word, &mut out);
            if ('\u{4e00}'..='\u{9fff}').contains(&ch) {
                out.insert(ch.to_string());
            }
        }
    }
    flush(&mut word, &mut out);
    out
}

/// 新颖度：`text` 的词中未在 `seen` 出现过的占比（0..=1）。
/// 空文本为 0。调用方把 text 的词并入 seen 后再算下一条。
pub fn novelty_ratio(text: &str, seen: &HashSet<String>) -> f64 {
    let toks = tokens(text);
    if toks.is_empty() { return 0.0; }
    let fresh = toks.iter().filter(|t| !seen.contains(*t)).count();
    fresh as f64 / toks.len() as f64
}

/// 把文本词并入已见集（与 [`novelty_ratio`] 配对）。
pub fn absorb_tokens(text: &str, seen: &mut HashSet<String>) {
    seen.extend(tokens(text));
}

/// 商讨软时长续跑裁决：到检查点时最近新颖度达标才延长。
/// 返回延长秒数（设定时长的 1/4，钳 60..=1800）；None=停。
/// `duration_secs=0`（用户明确不要商讨时长）不延长。
pub fn discuss_extension_secs(duration_secs: u64, recent_novelty: f64) -> Option<u64> {
    if duration_secs == 0 || recent_novelty < DISCUSS_NOVELTY_MIN {
        return None;
    }
    Some((duration_secs / 4).clamp(60, 1800))
}

/// 商讨记录就地压缩：超触发线时保留头 1 万 + 尾 5 万字，
/// 中段省略明示。未超线原样返回（changed=false）。
pub fn compact_transcript(transcript: &str) -> (String, bool) {
    let n = transcript.chars().count();
    if n <= DISCUSS_COMPACT_CHARS {
        return (transcript.to_string(), false);
    }
    let head_n = 10_000usize;
    let tail_n = DISCUSS_COMPACT_KEEP - head_n;
    let head: String = transcript.chars().take(head_n).collect();
    let tail: String = transcript.chars().skip(n - tail_n).collect();
    (
        format!(
            "{head}\n…（商讨记录自适应压缩：中段 {} 字省略，结论与新事实在尾部，继续商讨不断）…\n{tail}",
            n - DISCUSS_COMPACT_KEEP
        ),
        true,
    )
}

/// 重复失败检测（BoxPwnr 式，D6/O4）：同签名命令/脚本
/// 失败 >=3 次拦截提示换路，不许原地反复写同骨架脚本。
#[derive(Debug, Default, Clone)]
pub struct RepeatFailureTracker {
    counts: std::collections::HashMap<String, usize>,
    warned: std::collections::HashSet<String>,
}

impl RepeatFailureTracker {
    pub fn new() -> Self { Self::default() }
    /// 记录一次工具调用结果；失败签名累计到 3 返回换路
    /// 提示（每签名只提示一次），成功清零该签名。
    pub fn record(&mut self, signature: &str, is_error: bool) -> Option<String> {
        let sig = normalize_signature(signature);
        if sig.is_empty() { return None; }
        if !is_error {
            self.counts.remove(&sig);
            return None;
        }
        let n = {
            let e = self.counts.entry(sig.clone()).or_insert(0);
            *e += 1;
            *e
        };
        if n >= 3 && self.warned.insert(sig.clone()) {
            Some(format!(
                "【重复失败拦截】同一做法已失败 {n} 次（{sig}）：停这条路，换假设/换工具/换入口，先做能区分成败的最小探针，不许再写同骨架脚本重试；题有解，是这条路不对。"
            ))
        } else {
            None
        }
    }
}

/// 签名归一：去数字/路径/空白差异，同骨架脚本同签名。
pub fn normalize_signature(s: &str) -> String {
    let mut out = String::new();
    let mut last_space = true;
    for ch in s.chars() {
        if ch.is_ascii_digit() {
            continue;
        }
        if ch.is_whitespace() {
            if !last_space { out.push(' '); }
            last_space = true;
        } else {
            out.push(ch.to_ascii_lowercase());
            last_space = false;
        }
        if out.chars().count() >= 120 { break; }
    }
    out.trim().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run_window(p: &mut ToolContinuation, rounds: usize, new_per_round: usize)
        -> Option<ContinueDecision>
    {
        let mut last = None;
        for _ in 0..rounds {
            if let Some(d) = p.record_round(new_per_round, 1) { last = Some(d); }
        }
        last
    }

    #[test]
    fn tool_loop_extends_while_progressing_no_total_cap() {
        let mut p = ToolContinuation::new();
        // 首窗 30 轮有进展 → 续跑 45；再 45 → 60；再 60 → 60…
        assert_eq!(run_window(&mut p, 30, 1),
            Some(ContinueDecision::Extend { window: 45, extensions: 1 }));
        assert_eq!(run_window(&mut p, 45, 1),
            Some(ContinueDecision::Extend { window: 60, extensions: 2 }));
        for i in 0..10 {
            assert_eq!(run_window(&mut p, 60, 1),
                Some(ContinueDecision::Extend { window: 60, extensions: 3 + i }));
        }
        assert!(p.total_rounds() > 600, "总轮数无硬上限: {}", p.total_rounds());
    }

    #[test]
    fn tool_loop_never_wraps_up_unbroken_pivots_forever() {
        let mut p = ToolContinuation::new();
        // 0.7.15 阶梯前置：首窗零关键点即换打法，不等终局
        assert!(matches!(run_window(&mut p, 30, 0),
            Some(ContinueDecision::Pivot { pivot_round: 1, .. })));
        // 换思路多轮仍零关键点也不终局：阶梯轮换续跑
        let mut pivots = 0;
        for _ in 0..20 {
            if let Some(ContinueDecision::Pivot { pivot_round, .. }) =
                run_window(&mut p, 30, 0) {
                pivots += 1;
                assert!(pivot_round >= 2);
            }
        }
        assert!(pivots >= 5, "未突破须持续换打法续跑: {pivots}");
        let ladder: Vec<_> = (1..=5).map(recovery_directive).collect();
        assert!(ladder[0].contains("换表征") && ladder[1].contains("换工具")
            && ladder[2].contains("换分解") && ladder[3].contains("对立路")
            && ladder[4].contains("清账"));
        assert_eq!(recovery_directive(6), recovery_directive(1),
            "阶梯轮完循环，不停");
    }

    #[test]
    fn tool_loop_progress_resets_stall() {
        let mut p = ToolContinuation::new();
        run_window(&mut p, 30, 0);
        // 换打法窗有进展 → 停滞清零续跑；再零关键点再换阶梯
        assert!(matches!(run_window(&mut p, 30, 2),
            Some(ContinueDecision::Extend { .. })));
        assert!(matches!(run_window(&mut p, 45, 0),
            Some(ContinueDecision::Pivot { .. })));
    }

    #[test]
    fn novelty_and_extension() {
        let mut seen = HashSet::new();
        let first = "端口 8080 发现 jwt 签名可伪造";
        assert!(novelty_ratio(first, &seen) > 0.9);
        absorb_tokens(first, &mut seen);
        // 复读同一句：新颖度 0，不延长
        assert_eq!(novelty_ratio(first, &seen), 0.0);
        assert_eq!(discuss_extension_secs(1800, 0.0), None);
        // 新事实：达标延长设定时长 1/4
        let fresh = "新发现 redis 未授权与备份文件泄露";
        let nov = novelty_ratio(fresh, &seen);
        assert!(nov >= DISCUSS_NOVELTY_MIN, "novelty={nov}");
        assert_eq!(discuss_extension_secs(1800, nov), Some(450));
        assert_eq!(discuss_extension_secs(120, nov), Some(60));
        assert_eq!(discuss_extension_secs(0, nov), None);
    }

    #[test]
    fn transcript_compacts_instead_of_stopping() {
        let small = "短记录".repeat(100);
        let (out, changed) = compact_transcript(&small);
        assert!(!changed && out == small);
        let big = format!("HEAD{}TAIL", "中".repeat(200_000));
        let (out, changed) = compact_transcript(&big);
        assert!(changed);
        assert!(out.starts_with("HEAD"));
        assert!(out.ends_with("TAIL"));
        assert!(out.contains("自适应压缩"));
        assert!(out.chars().count() < DISCUSS_COMPACT_KEEP + 100);
    }
    #[test]
    fn system_cap_4000_skill_in_cap_priority() {
        // 身份+工具 P0 全留，Skill P1 截断注明，记忆 P2 挤压
        let blocks = vec![
            "【运行时身份】".to_string() + &"身".repeat(200),
            "【本机工具】".to_string() + &"工".repeat(900),
            "【Skill：x】".to_string() + &"技".repeat(6000),
            "记忆".repeat(2000),
        ];
        let (out, rep) = cap_system_blocks(&blocks, SYSTEM_PROMPT_CAP_CHARS);
        assert!(rep.system_chars <= 4000, "{}", rep.system_chars);
        assert_eq!(out[0].chars().count(), 207);
        assert_eq!(out[1].chars().count(), 906);
        assert!(out[2].contains("系统提示帽 4000"), "Skill 截断须注明");
        assert!(rep.truncated_blocks >= 1);
        // 未超限原样
        let small = vec!["短".to_string()];
        let (out, rep) = cap_system_blocks(&small, 4000);
        assert_eq!(out, small);
        assert_eq!(rep.system_chars, 1);
        // 单块超限头尾保留
        let big = vec![format!("HEAD{}TAIL", "中".repeat(9000))];
        let (out, rep) = cap_system_blocks(&big, 4000);
        assert!(rep.system_chars <= 4000);
        assert!(out[0].starts_with("HEAD") && out[0].ends_with("TAIL"));
    }

    #[test]
    fn tool_budget_bounded_gap_not_fake_final() {
        assert_eq!(tool_budget_state(0), ToolBudgetState::Ok);
        assert_eq!(tool_budget_state(191), ToolBudgetState::Ok);
        assert_eq!(tool_budget_state(192), ToolBudgetState::Warn);
        assert_eq!(tool_budget_state(240), ToolBudgetState::Exhausted);
        let gap = tool_budget_gap_directive(240);
        assert!(gap.contains("240/240") && gap.contains("缺口")
            && gap.contains("禁止判无解") && gap.contains("未验证"));
        assert!(tool_budget_warn_directive(200).contains("200/240"));
        assert!(BATCH_PROBE_DIRECTIVE.contains("一轮发齐")
            && BATCH_PROBE_DIRECTIVE.contains("串行保序"));
    }

    #[test]
    fn readonly_parallel_eligibility() {
        assert!(is_readonly_tool("read_file", "{}"));
        assert!(is_readonly_tool("recon_file", "{}"));
        assert!(is_readonly_tool("env_check", "{}"));
        assert!(!is_readonly_tool("env_check", "{\"need\":[\"nmap\"]}"));
        assert!(is_readonly_tool("http_request", "{\"url\":\"https://x\"}"));
        assert!(is_readonly_tool("http_request",
            "{\"url\":\"https://x\",\"method\":\"GET\"}"));
        assert!(!is_readonly_tool("http_request",
            "{\"url\":\"https://x\",\"method\":\"POST\",\"body\":\"a\"}"));
        for w in ["write_file", "run_command", "env_install",
                  "extract_archive", "mcp_unknown"] {
            assert!(!is_readonly_tool(w, "{}"), "{w} 须串行");
        }
    }

    #[test]
    fn write_ledger_blocks_same_content_other_path() {
        let mut led = WriteContentLedger::new();
        let body = "print('solve')\n".repeat(10);
        let pending = std::collections::HashMap::new();
        assert!(led.check("a/solve.py", &body, &pending).is_none());
        led.record("a/solve.py", &body);
        // 同路径重写放行（改文件正常路），换路径拦截
        assert!(led.check("a/solve.py", &body, &pending).is_none());
        assert!(led.check("./a\\solve.py", &body, &pending).is_none());
        let block = led.check("b/solve2.py", &body, &pending)
            .expect("同内容不同路径须拦截");
        assert!(block.contains("同内容写拦截") && block.contains("a/solve.py"));
        // 同批 pending 也拦；短内容不拦
        let mut pend = std::collections::HashMap::new();
        pend.insert(content_hash(&body), "x.py".to_string());
        let mut led2 = WriteContentLedger::new();
        assert!(led2.check("y.py", &body, &pend).is_some());
        assert!(led.check("b/empty.py", "", &pending).is_none());
        assert!(led.check("b/t.py", "x=1", &pending).is_none());
    }

}
