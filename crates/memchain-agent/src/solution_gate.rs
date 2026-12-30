//! 结论证据门控 + 提速文献机制（2026-12-28 Avery：明明
//! 有解却说没有解、思路不明确；文献
//! 忆链CTF解题提速文献-20261228）。通用机制不针对特定题，
//! 与 sidecar/solution-gate.mjs 同口径：
//! - 禁止无证据判无解：否定结论须穷尽方向清单+工具证据，
//!   否则改报未突破并换思路；
//! - 站出题人角度找关键点巧路、假设锦标赛小步验证、
//!   零突破换思路扩路；
//! - 侦察画像先行、Observer 纠偏、工具输出摘要先行。

use crate::blackboard::{Fact, Intent, ToolEvent};
use crate::setter::Coverage;
use std::collections::BTreeSet;

const NO_SOLUTION_PHRASES: &[&str] = &[
    "无解", "没有解", "没有解法", "没有方法", "没有办法",
    "没有flag", "没有答案", "不存在解", "不存在解法",
    "不存在方法", "不存在办法", "不存在flag", "不存在答案",
    "不可解", "无法解出", "无法破解", "无法求解", "无法完成",
    "不能解出", "不可能解出", "不可能完成",
    // 0.7.2 扩充：口语化放弃/停滞措辞同样拦（方向级
    // 「放弃该方向」由方向豁免放行）
    "解不出来", "做不出来", "搞不定", "没法解", "没办法解",
    "无法继续", "没法继续", "只能放弃", "建议放弃", "放弃吧",
    "到此为止", "只能这样了", "求不出来", "拿不到flag",
    "得不到flag", "无法得出", "无从下手", "束手无策",
    "no solution", "cannot solve", "can't solve", "give up",
    "unsolvable", "impossible to solve", "there is no solution",
    "there is no flag", "there is no answer",
];
const NEGATED: &[&str] = &[
    "不是无解", "并非无解", "不等于无解", "不能断定无解",
    "不能判定无解", "不能说无解", "不能认为无解", "没证据",
    "未突破不等于", "not unsolvable", "isn't unsolvable",
];

/// 逐句识别整体判无解断言；否定之否定、示例假设句、
/// 方向级排除（此路走不通）不算。
pub fn detect_no_solution_claim(text: &str) -> Option<String> {
    for seg in text.split(['。', '；', ';', '！', '!', '\n']) {
        let s = seg.trim();
        if s.is_empty() { continue; }
        let low = s.to_ascii_lowercase();
        if NEGATED.iter().any(|p| low.contains(p)) { continue; }
        if ["示例", "例子", "例如", "假设", "如果", "假如", "example"]
            .iter().any(|p| low.contains(p))
            && !["结论", "因此", "所以", "最终"].iter().any(|p| s.contains(p)) {
            continue;
        }
        if ["此路", "该方向", "这个方向", "该假设", "此假设", "这条路", "该入口",
            "放弃该", "放弃这条", "放弃此"]
            .iter().any(|p| s.contains(p))
            && !["此题", "这道题", "整体", "全部", "所有方向", "题目本身"]
                .iter().any(|p| s.contains(p)) {
            continue;
        }
        for p in NO_SOLUTION_PHRASES {
            if low.contains(p) { return Some((*p).to_string()); }
        }
    }
    None
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NoSolutionAssessment {
    pub allowed: bool,
    pub missing: Vec<String>,
    pub checklist: Vec<String>,
}

/// 0.7.7 C路：setter Coverage 接入——从黑板推导五假设族
/// 覆盖（已结算意图+带证据事实+真工具成功），覆盖矩阵
/// 未满禁判无解，失败只杀路线不杀题目。
pub fn coverage_from_board(
    facts: &[Fact], intents: &[Intent], tool_events: &[ToolEvent],
    refuted: &BTreeSet<usize>,
) -> Coverage {
    let settled: Vec<&str> = intents.iter()
        .filter(|i| i.done || i.eliminated.is_some())
        .map(|i| i.text.as_str()).collect();
    let evidenced: Vec<&str> = facts.iter()
        .filter(|f| f.id != 0 && f.evidence.is_some()
            && !refuted.contains(&f.id))
        .map(|f| f.text.as_str()).collect();
    let tool_ok = tool_events.iter().filter(|e| !e.is_error).count();
    Coverage::from_signals(&settled, &evidenced, tool_ok)
}

/// 穷尽证据评估：方向>=3 全有结局、带证据事实>=3、
/// 真工具成功>=3、带理由淘汰>=1、setter 五假设族覆盖
/// 全满，五项全齐才许否定结论。
pub fn assess_no_solution_evidence(
    facts: &[Fact], intents: &[Intent], tool_events: &[ToolEvent],
    refuted: &BTreeSet<usize>,
) -> NoSolutionAssessment {
    let evidenced = facts.iter()
        .filter(|f| f.id != 0 && f.evidence.is_some()
            && !refuted.contains(&f.id)).count();
    let settled = intents.iter()
        .filter(|i| i.done || i.eliminated.is_some()).count();
    let alive = intents.len() - settled;
    let elim_reason = intents.iter().filter(|i| i.eliminated
        .as_ref().is_some_and(|r| r.chars().count() >= 4)).count();
    let tool_ok = tool_events.iter().filter(|e| !e.is_error).count();
    let coverage = coverage_from_board(
        facts, intents, tool_events, refuted);
    let uncovered = coverage.uncovered();
    let checks = [
        (intents.len() >= 3 && alive == 0,
         format!("方向清单 {settled}/{} 已有结局{}", intents.len(),
            if alive > 0 {
                format!("，仍有 {alive} 条存活方向未试完")
            } else { String::new() })),
        (evidenced >= 3, format!("带证据事实 {evidenced} 条（须>=3）")),
        (tool_ok >= 3, format!("真工具成功事件 {tool_ok} 次（须>=3）")),
        (elim_reason >= 1,
         format!("带理由淘汰/证伪方向 {elim_reason} 条（须>=1）")),
        (coverage.may_report_exhausted(),
         if uncovered.is_empty() {
             "setter覆盖矩阵五假设族全满、异常已逐项交代".to_string()
         } else {
             format!("setter覆盖未满（未覆盖：{}），禁判无解先补探",
                 uncovered.join("/"))
         }),
    ];
    let missing: Vec<String> = checks.iter()
        .filter(|(ok, _)| !ok).map(|(_, d)| d.clone()).collect();
    NoSolutionAssessment {
        allowed: missing.is_empty(),
        checklist: checks.iter().map(|(_, d)| d.clone()).collect(),
        missing,
    }
}

/// 题面异常清单（探路）：附件/数值/约束词确定性抽取，
/// 复用 extract_attachments 不另造轮子。每项问出题人
/// 为什么这样设计，解释不了的就是探路方向。
pub fn anomalies_brief(task: &str) -> String {
    let atts = extract_attachments(task);
    let mut nums: Vec<String> = Vec::new();
    let mut cur = String::new();
    for c in task.chars().chain(std::iter::once(' ')) {
        if c.is_ascii_digit() { cur.push(c); } else {
            if cur.len() >= 2 && !nums.contains(&cur) && nums.len() < 8 {
                nums.push(cur.clone());
            }
            cur.clear();
        }
    }
    let cons: Vec<&str> = ["只能","不得","禁止","最多","至少","恰好",
        "唯一","限制","次数"].iter()
        .filter(|c| task.contains(**c)).copied().collect();
    let mut parts = Vec::new();
    if !atts.is_empty() { parts.push(format!("附件[{}]", atts.join(","))); }
    if !nums.is_empty() { parts.push(format!("数值[{}]", nums.join(","))); }
    if !cons.is_empty() { parts.push(format!("约束[{}]", cons.join(","))); }
    if parts.is_empty() { "无显式异常，靠附件画像/运行观察找".into() }
    else { parts.join(" ") }
}

/// 零突破/假设失败后四路（多智能体异构并行）：重新找
/// 线索→出题人二创逆推→创新组合旧线索→多路竞速新假设。
/// 新方向必须对齐之前线索：解释旧事实、不撞已证伪、
/// 交代未解异常，对不上先最小探针不许深挖。
pub fn pivot_intents(facts: &[Fact]) -> Vec<(String, Vec<usize>)> {
    let ref_id = facts.iter().rev()
        .find(|f| f.id != 0 && f.evidence.is_some())
        .map(|f| f.id).unwrap_or(0);
    let brief = facts.first()
        .map(|f| anomalies_brief(&f.text)).unwrap_or_default();
    [
        format!("重新找线索·重读题面附件[成本:低][方法:重读异常]：假设失败就放弃该路，重新仔细分析题面+附件，异常清单（{brief}）逐项复查哪项还没被解释、哪个给定被漏看；新线索与之前带证据事实对得上才深挖"),
        "重新找线索·出题人二创逆推[成本:低][方法:出题人逆推]：想出题人怎么出这题——往年题二改改了哪、完全创新新在哪、巧路为什么埋在这个给定/命名/数值上；据此提新假设带证伪条件，最小探针区分成败，失败即放弃换路".into(),
        "创新出路·组合旧线索[成本:中][方法:创新组合]：已证事实重新组合/换表示/换入口工具找没试过的出路；逐条对齐旧线索（解释旧事实、不撞已证伪、交代未解异常），对齐表入板后再深挖，对不上先补探针".into(),
        "创新出路·多路竞速新假设[成本:低][方法:假设竞速]：基于重新找到的线索列至少 3 条互斥新假设，多智能体异构并行各做最小探针，输者淘汰赢者深挖；不重复已淘汰方向同一做法，不判无解".into(),
    ].into_iter().map(|t| (t, vec![ref_id])).collect()
}

/// 结论门控：判无解且证据不齐改写未突破；证据齐附清单。
pub fn guard_conclusion(
    text: &str, facts: &[Fact], intents: &[Intent],
    tool_events: &[ToolEvent], refuted: &BTreeSet<usize>,
) -> (String, bool) {
    if detect_no_solution_claim(text).is_none() {
        return (text.to_string(), false);
    }
    let a = assess_no_solution_evidence(facts, intents, tool_events, refuted);
    if a.allowed {
        return (format!("{text}\n\n【否定结论证据清单（已穷尽）】\n{}",
            a.checklist.iter().map(|c| format!("- {c}"))
                .collect::<Vec<_>>().join("\n")), false);
    }
    let mut rewritten = text.to_string();
    for p in NO_SOLUTION_PHRASES {
        rewritten = rewritten.replace(p, "未突破");
    }
    let next = pivot_intents(facts).iter().enumerate()
        .map(|(i, (t, _))| format!("{}. {}", i + 1,
            t.split("[成本:").next().unwrap_or(t)))
        .collect::<Vec<_>>().join("\n");
    (format!("【结论门控】证据不足，不下否定结论：当前只能报\
        「未突破」，继续换思路推进。\n缺的证据：{}。\n\
        下一步换思路方向：\n{next}\n\n{rewritten}",
        a.missing.join("；")), true)
}

pub fn should_pivot(goal: bool, claimable: usize,
    evidenced_rounds: &[usize], pivot_rounds: usize) -> bool {
    if goal || pivot_rounds >= 2 { return false; }
    if claimable == 0 { return true; }
    let n = evidenced_rounds.len();
    n >= 2 && evidenced_rounds[n - 1] <= evidenced_rounds[n - 2]
}

/// 步骤验证门控（0.7.7 C路追加：逐步执行验证、每步工具
/// 实测对证、推导不跳步、卡步定位）。确定性检查推导链：
/// 含推导断言（因此/得出/结论…）或跳步措辞（显然/易得/
/// 跳过…）的步骤必须带实测对证标记（证据/工具输出/实测/
/// 复现/校验…），否则定位为卡步，先补该步验证再往下推。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepGate {
    pub ok: bool,
    /// 首个卡步下标（0 起），ok 时 None
    pub stuck_step: Option<usize>,
    pub issues: Vec<String>,
}

pub fn step_verification_gate(steps: &[&str]) -> StepGate {
    const DERIVE: &[&str] = &["因此", "所以", "得出", "推导",
        "结论", "可得", "解得", "故而"];
    const SKIP: &[&str] = &["显然", "易得", "跳过", "省略",
        "不难看出", "直接可得"];
    const EVIDENCE: &[&str] = &["证据", "工具", "实测", "验证",
        "复现", "输出", "返回", "命中", "校验", "运行结果",
        "grep", "curl"];
    let mut issues = Vec::new();
    let mut stuck_step = None;
    for (i, s) in steps.iter().enumerate() {
        let t = s.trim();
        let issue = if t.is_empty() {
            Some(format!("第{}步为空步，无内容无验证", i + 1))
        } else if SKIP.iter().any(|k| t.contains(k))
            && !EVIDENCE.iter().any(|k| t.contains(k)) {
            Some(format!("第{}步跳步推导（显然/易得/跳过）\
                无工具实测对证，先补该步验证", i + 1))
        } else if DERIVE.iter().any(|k| t.contains(k))
            && !EVIDENCE.iter().any(|k| t.contains(k)) {
            Some(format!("第{}步推导断言无实测对证，\
                先真调工具验证该步再往下推", i + 1))
        } else { None };
        if let Some(msg) = issue {
            if stuck_step.is_none() { stuck_step = Some(i); }
            issues.push(msg);
        }
    }
    StepGate { ok: issues.is_empty(), stuck_step, issues }
}

/// 黑板版：F1 起事实按入板顺序即推导链，带 evidence 字段
/// 的事实自带对证标记；被证伪事实不入链。
pub fn step_gate_from_board(
    facts: &[Fact], refuted: &BTreeSet<usize>) -> StepGate {
    let owned: Vec<String> = facts.iter()
        .filter(|f| f.id != 0 && !refuted.contains(&f.id))
        .map(|f| if f.evidence.is_some() {
            format!("{}（证据：{}）", f.text,
                f.evidence.as_deref().unwrap_or(""))
        } else { f.text.clone() }).collect();
    let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
    step_verification_gate(&refs)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconProfile {
    pub category: String,
    pub difficulty: String,
    pub route: String,
    pub text: String,
}

const CATEGORIES: &[(&str, &[&str], &str)] = &[
    ("crypto", &["rsa", "aes", "des", "ecc", "加密", "解密", "密文",
        "密钥", "哈希", "hash", "md5", "sha", "z3", "同余", "异或", "xor"],
     "sage/z3/pycryptodome，先查参数弱点与已知攻击"),
    ("pwn", &["pwn", "溢出", "overflow", "rop", "shellcode", "libc",
        "格式化字符串", "checksec", "canary"],
     "checksec/pwntools/gdb，先看保护位与可控输入"),
    ("reverse", &["逆向", "反编译", "ida", "ghidra", "脱壳", "混淆",
        "apk", "elf", "汇编"],
     "ghidra/radare2/strings，先定位校验逻辑与关键常量"),
    ("web", &["web", "sql注入", "xss", "ssrf", "http", "cookie",
        "session", "jwt", "注入点"],
     "curl/浏览器，先摸入口、参数与回显"),
    ("forensics", &["取证", "流量", "pcap", "内存镜像", "隐写",
        "stego", "压缩包"],
     "binwalk/exiftool/strings/wireshark，先看元数据与隐藏层"),
    ("misc", &["misc", "签到", "二维码", "qr", "摩斯", "brainfuck"],
     "先识别编码/格式链，CyberChef 类工具逐层剥"),
];

/// G1：从题面提取附件文件名（真附件清单，替代传空数组）。
pub fn extract_attachments(task: &str) -> Vec<String> {
    const EXTS: &[&str] = &["zip","tar","gz","7z","rar","elf","exe","dll","so",
        "apk","py","sage","pcap","pcapng","png","jpg","jpeg","gif","wav","mp3",
        "bin","dat","txt","json","npz","npy","pdf","docx","xlsx","mem","img"];
    let mut out: Vec<String> = Vec::new();
    for tok in task.split(|c: char| c.is_whitespace()
        || "，。；：、()（）[]【】<>《》\"'`".contains(c)) {
        let t = tok.trim_matches(|c| ".,;:!?".contains(c));
        if let Some((name, ext)) = t.rsplit_once('.') {
            if !name.is_empty() && EXTS.contains(&ext.to_ascii_lowercase().as_str())
                && !out.iter().any(|x| x == t) {
                out.push(t.to_string());
            }
        }
    }
    out
}

/// G1：附件扩展名定型优先于题面关键词（题面含 http 不再误判 web）。
fn category_by_attachment(attachments: &[String]) -> Option<(&'static str,&'static str)> {
    for a in attachments {
        let low = a.to_ascii_lowercase();
        let hit = if [".pcap",".pcapng",".mem",".img"].iter().any(|e| low.ends_with(e)) {
            Some(("forensics","wireshark/binwalk/strings，先看流量与隐藏层"))
        } else if [".elf",".exe",".dll",".so",".apk"].iter().any(|e| low.ends_with(e)) {
            Some(("reverse","ghidra/radare2/checksec，先定位校验与保护位"))
        } else if [".sage",".npz",".npy"].iter().any(|e| low.ends_with(e)) {
            Some(("crypto","sage/z3/pycryptodome，先查参数弱点"))
        } else if [".png",".jpg",".jpeg",".gif",".wav",".mp3"].iter().any(|e| low.ends_with(e)) {
            Some(("forensics","exiftool/binwalk/strings，先查隐写与元数据"))
        } else { None };
        if hit.is_some() { return hit; }
    }
    None
}

/// 侦察画像先行：类别/难度/路由/工具链/子目标确定性定型。
pub fn recon_profile(task: &str, attachments: &[String]) -> ReconProfile {
    let low = task.to_ascii_lowercase();
    let hits: Vec<_> = CATEGORIES.iter()
        .filter(|(_, sigs, _)| sigs.iter().any(|s| low.contains(s)))
        .collect();
    let (category, toolchain) = category_by_attachment(attachments)
        .or_else(|| hits.first().map(|(c, _, t)| (*c, *t)))
        .unwrap_or(("general", "先读题面与附件画像，再选现成工具，不手搓"));
    let remote = ["nc ", "远程", "服务器", "端口", "http://", "https://"]
        .iter().any(|s| low.contains(s));
    // 单个压缩包不直接判难题（P2-1）；附件多/题面长才 hard
    let difficulty = if attachments.len() >= 4 || task.chars().count() > 3000 {
        "hard"
    } else if hits.len() >= 2 || remote || !attachments.is_empty() {
        "medium"
    } else { "easy" };
    let route = match difficulty {
        "easy" => "单路直解，命中不开多路",
        "medium" => "三路异构并行（路线不同非复制）",
        _ => "三路起步，零突破勾队友扩路",
    };
    let text = format!(
        "侦察画像：类别={category}，难度={difficulty}，路由={route}，\
         工具链={toolchain}{}；子目标：侦察定型→定位关键点→\
         原语/探针验证→完整利用/求解→原程序或远程验证结论；\
         探路先仔细分析题面+附件，异常清单 {}，每项问出题人\
         为什么这样设计再定从哪走",
        if remote { "，有远程入口" } else { "" },
        anomalies_brief(task));
    ReconProfile { category: category.into(),
        difficulty: difficulty.into(), route: route.into(), text }
}

/// 假设锦标赛开局三路（关键点巧路/常规正路/换入口）。
pub fn tournament_intents(category: &str, fact_ref: usize)
    -> Vec<(String, Vec<usize>)> {
    [
        format!("探路分析[成本:低][方法:探路先行]：先仔细分析题面+附件画像再定从哪走，异常清单逐项交代（{category} 题每个给定/异常/命名/数值是出题人埋的巧路、二创改动还是干扰项），据此排路线先后并写证伪条件；假设最小探针区分成败，失败放弃换路，多路异构并行"),
        "假设锦标赛B[成本:中]：常规正路按子目标推进（侦察定型→定位→探针验证→求解；证伪条件：探针结果与正路预期矛盾）".into(),
        "假设锦标赛C[成本:低]：换入口/数据源/工具复核（查隐藏文件/元数据/备用接口/现成库；证伪条件：入口清单穷尽无新信息）".into(),
    ].into_iter().map(|t| (t, vec![fact_ref])).collect()
}

/// Observer 纠偏：停滞/重复/证伪过高/空转才写 Hint。
pub fn observer_hints(facts: &[Fact], intents: &[Intent],
    rounds_no_new_fact: usize, total_rounds: usize,
    tool_rounds: usize) -> Vec<String> {
    let mut hints = Vec::new();
    let alive: Vec<_> = intents.iter()
        .filter(|i| !i.done && i.eliminated.is_none()).collect();
    let elim = intents.iter().filter(|i| i.eliminated.is_some()).count();
    if rounds_no_new_fact >= 2 {
        hints.push(format!("Observer纠偏：已 {rounds_no_new_fact} 轮无新带证据事实，强制换假设/换工具，不许同路死等，更不许无证据判无解"));
    }
    if intents.len() >= 4 && elim * 5 > intents.len() * 3 && alive.is_empty() {
        hints.push("Observer纠偏：方向证伪率过高且无存活意图，复核前提是否误读题面/数据，补新假设再推进".into());
    }
    let mut seen: Vec<String> = Vec::new();
    let mut dup = 0;
    for i in &alive {
        let k: String = i.text.chars()
            .filter(|c| !"，。；：、 ".contains(*c)).take(40).collect();
        if seen.contains(&k) { dup += 1; } else { seen.push(k); }
    }
    if dup > 0 {
        hints.push(format!("Observer纠偏：{dup} 条存活意图近重复，合并后把算力让给互斥新方向"));
    }
    if total_rounds >= 2 && tool_rounds == 0
        && !facts.iter().any(|f| f.id > 0 && f.evidence.is_some()) {
        hints.push("Observer纠偏：多轮无工具证据空转，先真调工具拿第一条带证据事实，不许自编观察".into());
    }
    hints
}

/// 工具输出摘要先行（确定性）：去噪→关键行→首尾→硬预算，
/// 丢弃行数明示+全文哈希。回 (摘要, 丢弃行数)。
pub fn summarize_tool_output(text: &str, budget_chars: usize)
    -> (String, usize) {
    let lines: Vec<&str> = text.lines().collect();
    if text.chars().count() <= budget_chars {
        return (text.to_string(), 0);
    }
    let mut counts: Vec<(&str, usize)> = Vec::new();
    let mut denoised: Vec<&str> = Vec::new();
    for l in &lines {
        let k = l.trim();
        let n = match counts.iter_mut().find(|(x, _)| *x == k) {
            Some(slot) => { slot.1 += 1; slot.1 }
            None => { counts.push((k, 1)); 1 }
        };
        if !k.is_empty() && n > 2 { continue; }
        denoised.push(l);
    }
    let key_re = ["flag{", "error", "fail", "exception", "traceback",
        "offset", "address", "key", "secret", "success", "found",
        "result", "结论", "命中", "失败", "错误"];
    let mut picked: Vec<&str> = Vec::new();
    for l in denoised.iter().take(12) {
        if !picked.contains(l) { picked.push(l); }
    }
    for l in denoised.iter()
        .filter(|l| {
            let low = l.to_ascii_lowercase();
            key_re.iter().any(|k| low.contains(k))
        }).take(40) {
        if !picked.contains(l) { picked.push(l); }
    }
    for l in denoised.iter().rev().take(12).collect::<Vec<_>>()
        .into_iter().rev() {
        if !picked.contains(l) { picked.push(l); }
    }
    let dropped = lines.len().saturating_sub(picked.len());
    let note = format!("\n[工具输出已确定性摘要：原文 {} 行/{} 字，保留关键行 {} 行，丢弃 {dropped} 行，全文哈希 {}，需要原文按哈希/文件指针增量看]",
        lines.len(), text.chars().count(), picked.len(),
        crate::blackboard::tool_output_hash(text));
    let mut out = picked.join("\n");
    let note_len = note.chars().count();
    if out.chars().count() + note_len > budget_chars {
        out = out.chars().take(budget_chars.saturating_sub(note_len))
            .collect();
    }
    (format!("{out}{note}"), dropped)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fact(id: usize, ev: bool) -> Fact {
        Fact { id, text: format!("f{id}"), source: "t".into(), created_ms: 0,
            evidence: ev.then(|| "工具输出".into()) }
    }
    fn intent(id: usize, done: bool, elim: Option<&str>) -> Intent {
        Intent { id, text: format!("方向{id}"), refs: vec![0],
            source: "t".into(), eliminated: elim.map(str::to_string),
            claimed_by: None, heartbeat_ms: 0, claimed_at_ms: 0, done,
            done_by: None, fails: 0, depends_on: None,
            context: String::new(), unfinished: 0 }
    }
    #[test]
    fn gate_blocks_fake_no_solution_and_pivots() {
        assert!(detect_no_solution_claim("结论：此题无解").is_some());
        assert!(detect_no_solution_claim("不是无解，还没试完").is_none());
        assert!(detect_no_solution_claim("此路无解，换方向").is_none());
        let facts = vec![fact(0, false), fact(1, true)];
        let (out, hit) = guard_conclusion("此题无解，放弃",
            &facts, &[], &[], &BTreeSet::new());
        assert!(hit && out.contains("未突破") && !out.contains("无解，放弃"));
        assert!(should_pivot(false, 0, &[1, 1], 0));
        assert!(!should_pivot(true, 0, &[1, 1], 0));
    }
    fn tools_ok(n: usize) -> Vec<ToolEvent> {
        (0..n).map(|i| ToolEvent {
            id: i, source: "t".into(), name: "x".into(),
            hash: "h".into(), flags: vec![], verified: false,
            is_error: false, summary: String::new(),
            args_summary: String::new(), grounds_flag: false, created_ms: 0 })
            .collect()
    }
    #[test]
    fn gate_allows_exhausted_negative() {
        let mut facts: Vec<_> = (0..5).map(|i| fact(i, i > 0)).collect();
        facts[1].text = "题面异常已逐项交代：常量为诱饵".into();
        // 五假设族全覆盖的已结算意图（setter Coverage 门控）
        let mut intents = vec![intent(0, true, None),
            intent(1, false, Some("探针证伪该方向")),
            intent(2, true, None), intent(3, true, None)];
        intents[0].text = "常规正路预期解已探".into();
        intents[1].text = "非预期绕过已探".into();
        intents[2].text = "参数边界极值已探".into();
        intents[3].text = "隐藏文件与元数据换入口已探".into();
        let a = assess_no_solution_evidence(
            &facts, &intents, &tools_ok(3), &BTreeSet::new());
        assert!(a.allowed, "{:?}", a.missing);
        assert!(coverage_from_board(
            &facts, &intents, &tools_ok(3), &BTreeSet::new())
            .may_report_exhausted());
    }
    #[test]
    fn gate_coverage_uncovered_bans_no_solution() {
        // 旧四项全齐但覆盖未满（无非预期/边界/隐藏、异常
        // 未交代）：仍禁判无解，missing 点名未覆盖族
        let facts: Vec<_> = (0..5).map(|i| fact(i, i > 0)).collect();
        let intents = vec![intent(0, true, None),
            intent(1, false, Some("探针证伪该方向")),
            intent(2, true, None)];
        let a = assess_no_solution_evidence(
            &facts, &intents, &tools_ok(3), &BTreeSet::new());
        assert!(!a.allowed);
        assert!(a.missing.iter().any(|m| m.contains("setter覆盖未满")
            && m.contains("非预期解")), "{:?}", a.missing);
        let (out, hit) = guard_conclusion("此题无解",
            &facts, &intents, &tools_ok(3), &BTreeSet::new());
        assert!(hit && out.contains("未突破"));
    }
    #[test]
    fn step_gate_locates_skipped_unverified_step() {
        // 逐步对证全齐 → 放行
        let ok = step_verification_gate(&[
            "读入口函数，证据：grep 命中 def transform",
            "因此变换为异或，工具输出验证 roundtrip 通过"]);
        assert!(ok.ok && ok.stuck_step.is_none());
        // 第2步跳步无对证 → 卡步定位到下标1
        let bad = step_verification_gate(&[
            "读入口函数，证据：grep 命中 def transform",
            "显然密钥就是常量表，因此直接解密",
            "得出 flag，证据：运行结果校验通过"]);
        assert!(!bad.ok && bad.stuck_step == Some(1));
        assert!(bad.issues[0].contains("第2步"));
        // 黑板版：evidence 字段自带对证，无证据推导断言卡步
        let mut facts = vec![fact(0, false), fact(1, true),
            fact(2, false)];
        facts[1].text = "入口已定位".into();
        facts[2].text = "因此密钥已确定".into();
        let g = step_gate_from_board(&facts, &BTreeSet::new());
        assert_eq!(g.stuck_step, Some(1));
    }
    #[test]
    fn g1_attachments_and_ext_category() {
        let atts = extract_attachments("题面 http://x 附件 chall.elf 与 data.pcap");
        assert_eq!(atts, vec!["chall.elf", "data.pcap"]);
        // 扩展名定型优先：含 http 也不误判 web
        assert_eq!(recon_profile("http 入口", &atts).category, "reverse");
        assert_eq!(recon_profile("RSA", &["a.zip".into()]).difficulty, "medium");
    }
    #[test]
    fn recon_tournament_observer_summary() {
        let p = recon_profile("RSA 加密求 flag", &[]);
        assert_eq!(p.category, "crypto");
        assert_eq!(tournament_intents(&p.category, 1).len(), 3);
        assert!(tournament_intents(&p.category, 1)[0].0.contains("探路分析"));
        let brief = anomalies_brief("附件 ebbtide.zip 模数 10007 只能查 30 次");
        assert!(brief.contains("ebbtide.zip") && brief.contains("10007")
            && brief.contains("只能"), "{brief}");
        let mut fs = vec![fact(0, false), fact(1, true)];
        fs[0].text = "题面 ebbtide.zip 10007".into();
        let piv = pivot_intents(&fs);
        assert_eq!(piv.len(), 4);
        assert!(piv[0].0.contains("重新仔细分析") && piv[0].0.contains("10007"));
        assert!(piv[1].0.contains("二改") && piv[2].0.contains("对齐旧线索")
            && piv[3].0.contains("多智能体"));
        let hints = observer_hints(&[fact(0, false)], &[], 2, 3, 0);
        assert!(hints.len() >= 2);
        let long = (0..300).map(|i| format!("noise line {i}"))
            .chain(["flag{keep_me}".into()])
            .collect::<Vec<_>>().join("\n");
        let (sum, dropped) = summarize_tool_output(&long, 800);
        assert!(sum.contains("flag{keep_me}") && dropped > 0);
        assert!(sum.chars().count() <= 800);
    }
}
