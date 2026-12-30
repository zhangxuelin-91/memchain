//! 聪明护栏（防笨/防漏/防马虎 + 阶梯速度）：结构化检查，
//! 不堆提示词。依据（见报告引用）：Self-Refine/Reflexion/
//! CRITIC——自我批评须具体（清单/外部工具反馈），空泛自查
//! 无效甚至变差；外部反馈胜过自评；一两轮封顶、首轮拿
//! 大头收益；清单显著提升诊断（RefineBench 类证据）；
//! Reflexion 失败写短教训进记忆再重试、换假设不恋战。
//!
//! 六件套：
//! 1. [`Preflight`] 解题前考虑清单（题型/附件/工具链/验证
//! 方式/flag 形态），seed 成黑板首批 fact，缺项明示；
//! 清单 fact 本身不是结论证据（黑板 fact_supports_goal
//! 排除 guard 来源且要求带证据）。
//! 2. [`Hypothesis`] 多假设带证据等级 + 边界条件枚举
//! （空/极值/编码/权限/版本），未验清单可见
//! （黑板 render/render_compact 展示）。
//! 3. [`verify_claim`] 关键结论双路复核（CRITIC 式）：
//! 须有带证据 fact 支撑 + 与提出者不同来源的外部证据
//! （工具/校验器/另一路实测），无外部证据只算「未确认」，
//! 自评不算确认。
//! 4. [`check_output`] 输出完整性：flag 多形态提取、文件
//! 清单对账、参数完整、结论引用支撑。
//! 5. [`FailureLedger`] Reflexion 短教训写黑板，同一失败
//! 签名重复即拦截、强制换假设（不恋战）。
//! 6. [`classify_tier`]/[`TierPlan`] 阶梯速度：简单快答
//! 1 路/中等 3 路/难题全路，档内并行+早停+精修轮封顶
//! （≤2，首轮为主），简单题不为护栏多烧路数。

use crate::blackboard::Blackboard;

// ---------- 6. 阶梯速度：分档 ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tier {
/// 简单：短问答/单步操作，1 路快答，不开多路不精修。
Simple,
/// 中等：多步但边界清楚，3 路并行 + 1 轮清单精修。
Medium,
/// 难题：CTF/逆向/排查/多附件，全路 + 双路复核 +
/// 至多 2 轮精修（首轮拿 80-90% 收益，封顶防烧钱）。
Hard,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TierPlan {
pub tier: Tier,
/// 并行路数上限（实际取 min(可用槽位, 本值)；Hard=0 表全路）。
pub max_lanes: usize,
/// 清单式精修轮上限（Self-Refine 证据：一两轮封顶）。
pub refine_rounds: usize,
/// 是否要求关键结论双路复核（外部证据）。
pub dual_verify: bool,
/// 至少枚举几个假设（防只想一条路就钻牛角尖）。
pub min_hypotheses: usize,
/// 一路命中目标其余早停（档内速度）。
pub early_stop: bool,
}

impl Tier {
pub fn plan(self) -> TierPlan {
match self {
Tier::Simple => TierPlan {
tier: self, max_lanes: 1, refine_rounds: 0,
dual_verify: false, min_hypotheses: 1, early_stop: true,
},
Tier::Medium => TierPlan {
tier: self, max_lanes: 3, refine_rounds: 1,
dual_verify: true, min_hypotheses: 2, early_stop: true,
},
Tier::Hard => TierPlan {
tier: self, max_lanes: 0, refine_rounds: 2,
dual_verify: true, min_hypotheses: 3, early_stop: true,
},
}
}
pub fn as_str(self) -> &'static str {
match self { Tier::Simple => "简单", Tier::Medium => "中等", Tier::Hard => "难题"}
}
}

const HARD_KW: &[&str] = &[
"ctf", "flag", "逆向", "pwn", "crypto", "密码学", "解密", "破解",
"漏洞", "exploit", "反编译", "脱壳", "注入", "提权", "取证",
"证明", "排查", "根因", "竞态", "死锁", "内存泄漏",
];
const MEDIUM_KW: &[&str] = &[
"分析", "实现", "重构", "迁移", "对比", "方案", "附件", "解压",
"脚本", "接口", "数据库", "部署", "测试", "修复", "优化",
];

/// 确定性分档（不靠模型自评难度）：长度/附件数/关键词计分。
/// 简单题必须真快：短、无附件、无硬关键词 → Simple。
pub fn classify_tier(task: &str, attachment_count: usize) -> Tier {
let lower = task.to_ascii_lowercase();
let chars = task.chars().count();
let hard_hits = HARD_KW.iter().filter(|k| lower.contains(*k)).count();
let med_hits = MEDIUM_KW.iter().filter(|k| lower.contains(*k)).count();
let mut score: i32 = 0;
if chars > 120 { score += 1;}
if chars > 600 { score += 1;}
if chars > 2000 { score += 1;}
score += attachment_count.min(3) as i32;
score += (hard_hits.min(2) * 2) as i32;
score += med_hits.min(2) as i32;
if task.contains('\n') && chars > 200 { score += 1;}
if score >= 4 { Tier::Hard}
else if score >= 2 { Tier::Medium}
else { Tier::Simple}
}

// ---------- 1. 解题前考虑清单 ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Preflight {
pub task_type: String,
pub attachments: Vec<String>,
pub toolchain: Vec<String>,
/// 验证方式（外部反馈来源）；None = 缺项，必须明示。
pub verify_method: Option<String>,
/// flag/目标形态（如 `flag{...}`）；非夺旗题为 None 且不算缺项。
pub flag_shape: Option<String>,
/// 缺项清单（明示，不静默当没事）。
pub missing: Vec<String>,
pub tier: Tier,
}

/// 从任务文本提取疑似附件文件名（带常见扩展名或路径的词）。
pub fn extract_attachments(task: &str) -> Vec<String> {
const EXT: &[&str] = &[
".zip", ".tar", ".gz", ".7z", ".rar", ".py", ".c", ".cpp", ".rs",
".js", ".ts", ".java", ".class", ".jar", ".elf", ".exe", ".dll",
".so", ".bin", ".pcap", ".png", ".jpg", ".pdf", ".docx", ".xlsx",
".txt", ".json", ".db", ".sqlite", ".apk", ".wasm",
];
let mut out: Vec<String> = Vec::new();
for tok in task.split(|c: char| c.is_whitespace() || "，。；：、（）\"'<>".contains(c)) {
let t = tok.trim_matches(|c| matches!(c, '`' | ',' | ';' | ':' | ')' | '('));
let low = t.to_ascii_lowercase();
if t.len() > 3 && EXT.iter().any(|e| low.ends_with(e)) &&!out.iter().any(|x| x == t) {
out.push(t.to_string());
}
}
out
}

fn infer_type(lower: &str, attachments: &[String]) -> &'static str {
let has = |ks: &[&str]| ks.iter().any(|k| lower.contains(k));
if has(&["pwn", "溢出", "rop", "堆"]) { "PWN"}
else if has(&["crypto", "密码", "rsa", "aes", "解密", "密文"]) { "Crypto"}
else if has(&["逆向", "反编译", "脱壳", "ida", "ghidra"]) { "Reverse"}
else if has(&["注入", "xss", "ssrf", "web", "网站", "接口"]) { "Web"}
else if has(&["取证", "pcap", "流量", "内存镜像"]) { "Forensics"}
else if has(&["flag", "ctf"]) { "CTF-未分类"}
else if!attachments.is_empty() { "附件分析"}
else if has(&["代码", "实现", "修复", "重构", "bug"]) { "编程"}
else { "通用问答/任务"}
}

fn infer_toolchain(task_type: &str, attachments: &[String]) -> Vec<String> {
let mut tools: Vec<&str> = match task_type {
"PWN" => vec!["file/checksec", "ghidra/ida", "gdb/pwndbg", "pwntools"],
"Crypto" => vec!["python", "sage/z3", "openssl"],
"Reverse" => vec!["file/strings", "ghidra/ida", "动态调试"],
"Web" => vec!["curl/浏览器", "代理抓包", "服务端校验"],
"Forensics" => vec!["file/strings", "wireshark/tshark", "binwalk"],
"附件分析" => vec!["file", "解压清单(unzip -l 等)", "strings/grep"],
"编程" => vec!["编译/测试命令", "grep 定位"],
_ => vec!["直接作答", "必要时查证"],
};
// 附件扩展名补工具（防漏看嵌套层）
let joined = attachments.join(" ").to_ascii_lowercase();
if joined.contains(".zip") || joined.contains(".7z") || joined.contains(".rar") {
tools.push("先列压缩包清单再解压");
}
if joined.contains(".pcap") { tools.push("tshark 统计会话");}
tools.iter().map(|s| s.to_string()).collect()
}

/// 建清单：能推断的填实，推断不出的进 missing 明示，
/// 绝不编造附件/验证方式充数。
pub fn build_preflight(task: &str, known_attachments: &[String]) -> Preflight {
let lower = task.to_ascii_lowercase();
let mut attachments = known_attachments.to_vec();
for a in extract_attachments(task) {
if!attachments.contains(&a) { attachments.push(a);}
}
let task_type = infer_type(&lower, &attachments).to_string();
let toolchain = infer_toolchain(&task_type, &attachments);
let wants_flag = lower.contains("flag") || lower.contains("ctf")
|| matches!(task_type.as_str(), "PWN" | "Crypto" | "Reverse" | "Web" | "Forensics");
// flag 形态：题面写了 xxx{...} 就记下前缀，没写明示缺项
let flag_shape = if wants_flag {
extract_flag_shapes(task).into_iter().next()
} else { None};
let verify_method = if wants_flag {
Some("远端/本地校验器提交验证（correct 才算拿到）".to_string())
} else if task_type == "编程" {
Some("跑测试/编译命令看退出码与输出".to_string())
} else if task_type == "附件分析" {
Some("工具实测输出（清单/数值）回读对账".to_string())
} else { None};
let mut missing = Vec::new();
if wants_flag && attachments.is_empty()
&&!lower.contains("http") &&!lower.contains("端口") &&!lower.contains("nc ") {
missing.push("附件/靶机入口未明示（无附件名、无 URL/端口）：先确认入口再动手".to_string());
}
if wants_flag && flag_shape.is_none() {
missing.push("flag 形态未明示（前缀未知）：拿到疑似串先按多形态提取、校验后再报".to_string());
}
if verify_method.is_none() && classify_tier(task, attachments.len())!= Tier::Simple {
missing.push("验证方式未定：结论须有外部证据（工具/测试/校验器），自评不算".to_string());
}
let tier = classify_tier(task, attachments.len());
Preflight { task_type, attachments, toolchain, verify_method, flag_shape, missing, tier}
}

impl Preflight {
/// 五项清单行（恒 5 行，缺项写「缺：…」明示）。
pub fn checklist_lines(&self) -> Vec<String> {
vec![
format!("清单·题型：{}（档位：{}）", self.task_type, self.tier.as_str()),
if self.attachments.is_empty() {
"清单·附件：无（若实际有附件未列入，先补清单再解）".to_string()
} else {
format!("清单·附件（{}）：{}", self.attachments.len(), self.attachments.join("、"))
},
format!("清单·工具链：{}", self.toolchain.join(" / ")),
match &self.verify_method {
Some(v) => format!("清单·验证方式：{v}"),
None => "清单·验证方式：缺（结论须补外部证据，自评不算确认）".to_string(),
},
match &self.flag_shape {
Some(f) => format!("清单·flag形态：{f}"),
None if self.missing.iter().any(|m| m.contains("flag 形态")) =>
"清单·flag形态：缺（前缀未知，多形态提取+校验）".to_string(),
None => "清单·flag形态：不适用（非夺旗题）".to_string(),
},
]
}
/// seed 成黑板首批 fact（source=guard-checklist，非结论
/// 证据，GOAL 引用它不算支撑）；缺项另写一条明示 fact。
/// 返回 seed 的 fact id 列表。
pub fn seed_board(&self, board: &mut Blackboard) -> Vec<usize> {
let mut ids = Vec::new();
for line in self.checklist_lines() {
// G7：种子 fact 证据留空——带 evidence 会被各处
// evidence.is_some() 口径当关键点/支撑灌水（审计 P1）
ids.push(board.add_fact_evidence(&line, "guard-checklist", None));
}
if!self.missing.is_empty() {
ids.push(board.add_fact_evidence(
&format!("清单·缺项明示：{}", self.missing.join("；")),
"guard-checklist", None));
}
board.log_trace("guard", "preflight",
&format!("{}档 题型={} 缺项={}", self.tier.as_str(), self.task_type, self.missing.len()), 0);
ids
}
pub fn render(&self) -> String {
let mut s = String::from("【解题前考虑清单】\n");
for l in self.checklist_lines() { s.push_str(&l); s.push('\n');}
for m in &self.missing { s.push_str(&format!("缺项：{m}\n"));}
s
}
}

// ---------- 2. 假设枚举防漏 ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum EvidenceLevel {
/// 无证据，纯猜测。
None = 0,
/// 间接线索（题面/注释，未实测）。
Weak = 1,
/// 工具实测一条证据。
Medium = 2,
/// 外部校验通过（校验器/测试/复现）。
Strong = 3,
}
impl EvidenceLevel {
pub fn parse(s: &str) -> Self {
match s.trim() {
"强" | "strong" | "Strong" | "3" => Self::Strong,
"中" | "medium" | "Medium" | "2" => Self::Medium,
"弱" | "weak" | "Weak" | "1" => Self::Weak,
_ => Self::None,
}
}
pub fn as_str(self) -> &'static str {
match self { Self::Strong => "强", Self::Medium => "中", Self::Weak => "弱", Self::None => "无"}
}
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hypothesis {
pub id: usize,
pub text: String,
pub level: EvidenceLevel,
pub boundaries: Vec<String>,
pub verified: bool,
pub refuted: bool,
pub source: String,
}

/// 边界条件枚举（防马虎漏边）：通用五类 + 题型特有。
pub fn boundary_cases(task_type: &str) -> Vec<String> {
let mut v: Vec<&str> = vec![
"空输入/空文件", "极值（0/负数/最大值/超长）", "编码（UTF-8/GBK/base64/hex/大小写）",
"权限（只读/无执行位/需登录）", "版本（工具/库/协议版本差异）",
];
match task_type {
"PWN" => v.extend(["ASLR/PIE/canary 开关", "libc 版本与 one-gadget 约束"]),
"Crypto" => v.extend(["填充/模式（ECB/CBC/CTR）", "小因子/共模/低指数等弱参数"]),
"Web" => v.extend(["未登录 vs 已登录", "过滤绕过（双写/大小写/编码叠加）"]),
"Reverse" => v.extend(["反调试/花指令", "诱饵常量与假 flag"]),
"编程" => v.extend(["并发/重复调用", "异常路径与资源释放"]),
_ => {}
}
v.iter().map(|s| s.to_string()).collect()
}

/// 解析模型产出中的假设行：
/// `HYPOTHESIS[中]: …` / `假设[弱]: …` / `HYPOTHESIS: …`（无等级=无证据）。
pub fn parse_hypotheses(text: &str, source: &str, task_type: &str, start_id: usize) -> Vec<Hypothesis> {
let mut out = Vec::new();
for line in text.lines() {
let l = line.trim().trim_start_matches(['-', '*', ' ']);
let rest = ["HYPOTHESIS", "假设"].iter().find_map(|p| {
l.get(..p.len()).filter(|h| h.eq_ignore_ascii_case(p)).map(|_| &l[p.len()..])
});
let Some(rest) = rest else { continue};
let rest = rest.trim();
let (level, body) = if let Some(r) = rest.strip_prefix('[') {
match r.find(']') {
Some(end) => (EvidenceLevel::parse(&r[..end]),
r[end + 1..].trim_start_matches([':', '：', ' ']).trim()),
None => (EvidenceLevel::None, rest),
}
} else {
(EvidenceLevel::None, rest.trim_start_matches([':', '：', ' ']).trim())
};
if body.is_empty() { continue;}
out.push(Hypothesis {
id: start_id + out.len(), text: body.to_string(), level,
boundaries: boundary_cases(task_type),
// G6：HYPOTHESIS[强] 是模型自报等级，不自证已验证
// （审计 P1）；verified 只由工具/校验事件回写
verified: false, refuted: false,
source: source.to_string(),
});
}
out
}

/// 未验假设清单（可见，不许假装都想过了）：未验证未证伪者。
pub fn unverified<'a>(hs: &'a [Hypothesis]) -> Vec<&'a Hypothesis> {
hs.iter().filter(|h|!h.verified &&!h.refuted).collect()
}

/// 假设数是否达档位下限（防只一条路）；返回缺口说明。
pub fn hypothesis_gap(hs: &[Hypothesis], plan: &TierPlan) -> Option<String> {
let alive = hs.iter().filter(|h|!h.refuted).count();
if alive < plan.min_hypotheses {
Some(format!("假设枚举不足：{}档至少 {} 个存活假设，现 {} 个——先补枚举再深挖",
plan.tier.as_str(), plan.min_hypotheses, alive))
} else { None}
}

// ---------- 3. 关键结论双路复核（CRITIC） ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
/// 带证据 fact 支撑 + 不同来源外部证据，双路齐。
Confirmed,
/// 缺外部证据/只有自评：不算确认，明示缺什么。
Unverified(String),
/// 支撑被证伪/纠错。
Refuted(String),
}

/// 双路复核：`refs` 为结论引用的 fact id；`external` 为
/// 外部证据（工具输出关键行/校验器结果/另一路实测），
/// `external_source` 必须与结论提出者不同（自评不算第二路）。
pub fn verify_claim(
board: &Blackboard, claim_source: &str, refs: &[usize],
external: Option<(&str, &str)>, // (source, evidence)
) -> Verdict {
if refs.is_empty() {
return Verdict::Unverified("结论无 fact 引用：无支撑不算确认".into());
}
let mut supported = false;
for &r in refs {
if board.refuted.contains(&r) || board.corrected.contains_key(&r) {
return Verdict::Refuted(format!("支撑 F{r} 已被证伪/纠错"));
}
if let Some(f) = board.facts.get(r) {
if r!= 0 && f.evidence.is_some() &&!f.source.starts_with("guard-") {
supported = true;
}
}
}
if!supported {
return Verdict::Unverified(
"支撑 fact 无工具证据（或只是清单/题面）：补实测证据再确认".into());
}
match external {
None => Verdict::Unverified(
"缺第二路外部证据（工具/校验器/另一路实测）：自评不算确认".into()),
Some((_src, ev)) if ev.trim().is_empty() =>
Verdict::Unverified("外部证据为空：不算确认".into()),
Some((src, _)) if src == claim_source =>
Verdict::Unverified(format!(
"外部证据与结论同源（{src}）：须换一路/工具复核，自评不算第二路")),
Some(_) => Verdict::Confirmed,
}
}

/// 精修预算：一两轮封顶（首轮拿 80-90% 收益，之后边际
/// 递减甚至变差）；无具体清单问题时不精修（空泛自查无效）。
#[derive(Debug, Clone, Copy)]
pub struct RefineBudget { pub max_rounds: usize, pub used: usize}
impl RefineBudget {
pub fn for_tier(tier: Tier) -> Self {
RefineBudget { max_rounds: tier.plan().refine_rounds, used: 0}
}
/// 有具体问题（清单未过项）且未触顶才精修一轮。
pub fn should_refine(&mut self, concrete_issues: &[String]) -> bool {
if concrete_issues.is_empty() || self.used >= self.max_rounds { return false;}
self.used += 1;
true
}
}

// ---------- 4. 输出完整性检查 ----------

/// flag 多形态提取（手写扫描，无正则依赖）：
/// `xxx{...}`（前缀字母数字下划线）、`flag: xxx`/`flag=xxx`。

/// 模板占位符不是 flag（0.7.14 日志实锤：源码/格式化串里的
/// version{meth}、6x{1..128}、SOLVE_{sat}、_TIME_{dt:.2f}
/// 被当已验证 flag 早停 16 次）。通用判据：内文含范围/格式
/// 规格（.. 或 :.）一律拒；前缀须 flag-like（含 flag/ctf 或
/// 全大写数字），或内文足够长（>=8）才认自定义前缀。
pub fn plausible_flag(prefix: &str, inner: &str) -> bool {
if inner.is_empty() || inner.chars().count() > 200
|| inner.contains(char::is_whitespace)
|| inner.contains("..") || inner.contains(":.")
|| inner.chars().any(|c| ",…*?<>[]|{}".contains(c))
|| ["xxx","todo","placeholder","your_flag","flag_here"]
.iter().any(|p| inner.to_ascii_lowercase().contains(p))
{ return false; }
let low = prefix.to_ascii_lowercase();
low.contains("flag") || low.contains("ctf")
|| (prefix.len() >= 3 && prefix.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()))
|| inner.chars().count() >= 8
}

pub fn extract_flags(text: &str) -> Vec<String> {
let mut out: Vec<String> = Vec::new();
let bytes: Vec<char> = text.chars().collect();
let mut i = 0;
while i < bytes.len() {
if bytes[i] == '{' {
// 向前回溯前缀
let mut j = i;
while j > 0 && (bytes[j - 1].is_ascii_alphanumeric() || bytes[j - 1] == '_') { j -= 1;}
if i - j >= 2 {
if let Some(end) = bytes[i..].iter().position(|c| *c == '}') {
let inner: String = bytes[i + 1..i + end].iter().collect();
let prefix: String = bytes[j..i].iter().collect();
if plausible_flag(&prefix, &inner) {
let flag: String = bytes[j..=i + end].iter().collect();
if!out.contains(&flag) { out.push(flag);}
}
i += end;
}
}
}
i += 1;
}
// flag: xxx / flag=xxx 形态
for line in text.lines() {
let low = line.to_ascii_lowercase();
for sep in ["flag:", "flag：", "flag="] {
if let Some(p) = low.find(sep) {
let v = line[p + sep.len()..].trim()
.split_whitespace().next().unwrap_or("")
.trim_matches(|c| matches!(c, '`' | '"' | '\'' | '。' | '，'));
if v.len() >= 4 && plausible_flag("flag", v) &&!out.iter().any(|x| x == v) {
out.push(v.to_string());
}
}
}
}
out
}

/// 题面里出现的 flag 形态模板，如 `flag{...}` → `flag{...}`。
pub fn extract_flag_shapes(task: &str) -> Vec<String> {
// 形态模板与候选分开：flag{...} 是形态不是候选，
// extract_flags 占位门拒它是对的；此处只认 flag-like/
// 全大写前缀的 {...} 模板，不把 version{meth} 当形态。
let mut out: Vec<String> = Vec::new();
let bytes: Vec<char> = task.chars().collect();
for i in 0..bytes.len() {
if bytes[i] != '{' { continue; }
let mut j = i;
while j > 0 && (bytes[j-1].is_ascii_alphanumeric() || bytes[j-1] == '_') { j -= 1; }
if i - j < 2 { continue; }
let prefix: String = bytes[j..i].iter().collect();
let low = prefix.to_ascii_lowercase();
let shape_like = low.contains("flag") || low.contains("ctf")
|| (prefix.len() >= 3 && prefix.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit()));
if shape_like {
let v = format!("{prefix}{{...}}");
if !out.contains(&v) { out.push(v); }
}
}
out
}

#[derive(Debug, Clone, Default)]
pub struct OutputSpec {
/// 期望交付/提及的文件清单（对账：少一个都报）。
pub expected_files: Vec<String>,
/// 必填参数名（输出须出现 `名=值`/`名：值` 且值非空）。
pub required_params: Vec<String>,
/// 是否要求结论带 [F编号] 引用支撑。
pub require_citation: bool,
/// 是否期望出现 flag（夺旗题）。
pub expect_flag: bool,
}

/// 完整性检查：返回具体问题清单（空=过）。问题必须具体
/// 可修（RefineBench：具体清单才有效，空泛「再检查一下」无效）。
pub fn check_output(text: &str, spec: &OutputSpec, board: Option<&Blackboard>) -> Vec<String> {
let mut issues = Vec::new();
if text.trim().is_empty() {
issues.push("输出为空".to_string());
return issues;
}
if spec.expect_flag && extract_flags(text).is_empty() {
issues.push("期望 flag 但输出无任何 flag 形态（xxx{...}/flag:…）：未拿到或漏报".to_string());
}
for f in &spec.expected_files {
if!text.contains(f.as_str()) {
issues.push(format!("文件清单对账缺失：输出未提及 {f}"));
}
}
for p in &spec.required_params {
let found = [format!("{p}="), format!("{p}:"), format!("{p}：")]
.iter().any(|pat| match text.find(pat.as_str()) {
Some(i) => {
let v = text[i + pat.len()..].trim_start();
!v.is_empty() &&!v.starts_with(['\n', '，', '。', ';', '；'])
}
None => false,
});
if!found {
issues.push(format!("参数不完整：缺 {p} 的非空值"));
}
}
if spec.require_citation {
// 结论行（GOAL/结论：）须带 [F编号] 且指向带证据 fact
for line in text.lines() {
let l = line.trim();
let is_conclusion = l.to_ascii_uppercase().starts_with("GOAL")
|| l.starts_with("结论：") || l.starts_with("结论:");
if!is_conclusion { continue;}
let refs = parse_fact_refs(l);
if refs.is_empty() {
issues.push(format!("结论无引用支撑（须 [F编号]）：{}", truncate(l, 60)));
} else if let Some(b) = board {
let ok = refs.iter().any(|r| b.facts.get(*r)
.map_or(false, |f| *r!= 0 && f.evidence.is_some()
&&!f.source.starts_with("guard-")));
if!ok {
issues.push(format!("结论引用无证据 fact（清单/题面不算支撑）：{}", truncate(l, 60)));
}
}
}
}
issues
}

pub fn parse_fact_refs(s: &str) -> Vec<usize> {
let mut out = Vec::new();
let chars: Vec<char> = s.chars().collect();
let mut i = 0;
while i + 1 < chars.len() {
if chars[i] == 'F' && chars[i + 1].is_ascii_digit() {
let mut j = i + 1;
let mut n = String::new();
while j < chars.len() && chars[j].is_ascii_digit() { n.push(chars[j]); j += 1;}
if let Ok(v) = n.parse() { out.push(v);}
i = j;
} else { i += 1;}
}
out
}

fn truncate(s: &str, n: usize) -> String {
if s.chars().count() <= n { s.to_string()}
else { format!("{}…", s.chars().take(n).collect::<String>())}
}

// ---------- 5. 失败复盘换假设（Reflexion） ----------

/// 失败签名：归一化（小写、去数字/标点/空白）后同因同签，
/// 防换个说法重复撞同一堵墙。
pub fn failure_signature(hypothesis: &str, error: &str) -> String {
let norm = |s: &str| s.to_ascii_lowercase().chars()
.filter(|c| c.is_alphanumeric() &&!c.is_ascii_digit())
.collect::<String>();
format!("{}|{}", truncate(&norm(hypothesis), 40), truncate(&norm(error), 40))
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct FailureLedger {
/// (签名, 次数, 短教训)
pub entries: Vec<(String, usize, String)>,
}

/// 同一签名失败达到此数即拦截（不恋战，强制换假设）。
pub const MAX_SAME_FAILURE: usize = 2;

impl FailureLedger {
/// 记一次失败：写短教训进黑板（guard-lesson，非结论
/// 证据），返回 (该签名累计次数, 是否应换假设)。
pub fn record(&mut self, board: &mut Blackboard, hypothesis: &str, error: &str) -> (usize, bool) {
let sig = failure_signature(hypothesis, error);
let lesson = format!("教训：假设「{}」失败（{}），勿重复此路",
truncate(hypothesis.trim(), 50), truncate(error.trim(), 50));
let count = match self.entries.iter_mut().find(|e| e.0 == sig) {
Some(e) => { e.1 += 1; e.1}
None => { self.entries.push((sig, 1, lesson.clone())); 1}
};
// G7：教训不是突破，证据留空不灌关键点计数
board.add_fact_evidence(&lesson, "guard-lesson", None);
board.log_trace("guard", "reflexion",
&format!("{lesson}（同签第 {count} 次）"), 0);
(count, count >= MAX_SAME_FAILURE)
}
/// 是否拦截该假设的再次尝试（已达上限）。
pub fn should_block(&self, hypothesis: &str, error: &str) -> bool {
let sig = failure_signature(hypothesis, error);
self.entries.iter().any(|e| e.0 == sig && e.1 >= MAX_SAME_FAILURE)
}
/// 下一个该试的假设：未验、未证伪、且不在失败账本里
/// 达上限者，按证据等级高→低。
pub fn next_hypothesis<'a>(&self, hs: &'a [Hypothesis]) -> Option<&'a Hypothesis> {
hs.iter()
.filter(|h|!h.verified &&!h.refuted)
.filter(|h|!self.entries.iter().any(|e| e.1 >= MAX_SAME_FAILURE
&& e.0.starts_with(&failure_signature(&h.text, ""))))
.max_by_key(|h| h.level)
}
}

// ---------- 7. 突破判定（G7） ----------

/// 种子/教训/自述 fact 不算关键突破（诊断 20261229：382
/// facts 里 guard-lesson 教训、guard-checklist 清单被当
/// 关键突破红光；审计 P1 种子灌水/播报自述当事实）。
/// 突破 = 非种子来源 + 非教训/清单/假设行 + 带具体实测
/// 证据。来源名单与诊断实测 source 口径一致（origin/
/// triage/recon/reason/guard-*/user-wp/memory/observer），
/// 新种子来源加名单一处即可，判定函数单源。
pub fn fact_counts_as_breakthrough(source: &str, text: &str, evidence: Option<&str>) -> bool {
let src = source.trim();
if src.is_empty() || src.starts_with("guard-") || src.starts_with("seed")
|| matches!(src, "origin" | "triage" | "recon" | "reason" | "guard"
| "user-wp" | "memory" | "observer" | "step-gate" | "system") {
return false;
}
let t = text.trim();
if t.starts_with("教训：") || t.starts_with("教训:") || t.starts_with("清单·")
|| t.starts_with("清单：") || t.starts_with("清单:")
|| t.to_ascii_uppercase().starts_with("HYPOTHESIS") || t.starts_with("假设") {
return false;
}
// 证据须具体实测：占位/待返回/非结论/自述口吻不算
let Some(ev) = evidence.map(str::trim).filter(|e| e.chars().count() >= 4) else {
return false;
};
if ["非结论证据", "待工具返回", "待验证", "我觉得", "应该是", "可能", "题面"]
.iter().any(|k| ev.contains(k)) {
return false;
}
ev.chars().any(|c| c.is_ascii_digit() || "=:{}._-/".contains(c))
|| ["correct", "验证", "校验", "输出", "返回", "命中", "一致"]
.iter().any(|k| ev.to_ascii_lowercase().contains(k))
}

/// 黑板突破计数：存活（未证伪/未纠错）且过突破判定的
/// fact 数。剪枝/播报/红光共用此口径，证伪即撤下。
pub fn count_breakthroughs(board: &Blackboard) -> usize {
board.facts.iter()
.filter(|f| f.id != 0
&& !board.refuted.contains(&f.id)
&& !board.corrected.contains_key(&f.id)
&& fact_counts_as_breakthrough(&f.source, &f.text, f.evidence.as_deref()))
.count()
}

#[cfg(test)]
mod tests {
use super::*;

#[test]
fn tier_simple_fast_hard_full() {
assert_eq!(classify_tier("今天星期几", 0), Tier::Simple);
assert_eq!(classify_tier("把附件解压并分析里面的脚本接口", 1), Tier::Medium);
assert_eq!(classify_tier("CTF pwn 题，附件 chall，拿 flag", 1), Tier::Hard);
assert_eq!(Tier::Simple.plan().max_lanes, 1);
assert_eq!(Tier::Simple.plan().refine_rounds, 0);
assert_eq!(Tier::Medium.plan().max_lanes, 3);
assert!(Tier::Hard.plan().refine_rounds <= 2, "精修封顶两轮");
}

#[test]
fn preflight_checklist_missing_explicit_and_seeded() {
let pf = build_preflight("解 CTF 拿 flag，附件 chall.zip，形态 flag{...}", &[]);
assert_eq!(pf.attachments, vec!["chall.zip"]);
assert_eq!(pf.flag_shape.as_deref(), Some("flag{...}"));
assert!(pf.verify_method.is_some());
let mut b = Blackboard::new("解 CTF 拿 flag，附件 chall.zip，形态 flag{...}");
let ids = pf.seed_board(&mut b);
assert_eq!(ids.len(), 5, "五项清单恒 seed");
assert!(b.render().contains("清单·题型"));
// 清单 fact 不是结论证据：GOAL 引它被拒
b.ingest(&format!("GOAL[F{}]: flag{{fake}}", ids[0]), "路1");
assert!(b.goal.is_none(), "引清单 fact 的 GOAL 必须被拒");
// 缺项明示：无附件无入口无形态
let pf2 = build_preflight("CTF 拿 flag", &[]);
assert!(pf2.missing.iter().any(|m| m.contains("入口")));
assert!(pf2.missing.iter().any(|m| m.contains("flag 形态")));
assert!(pf2.render().contains("缺项"));
}

#[test]
fn hypotheses_levels_boundaries_unverified_visible() {
let hs = parse_hypotheses(
"HYPOTHESIS[中]: 变换是异或\n假设[弱]: 常量表是诱饵\nHYPOTHESIS: 纯猜一条",
"路1", "Reverse", 0);
assert_eq!(hs.len(), 3);
assert_eq!(hs[0].level, EvidenceLevel::Medium);
assert!(hs[0].boundaries.iter().any(|b| b.contains("编码")));
assert!(hs[0].boundaries.iter().any(|b| b.contains("诱饵")));
assert_eq!(unverified(&hs).len(), 3);
assert!(hypothesis_gap(&hs[..1], &Tier::Hard.plan()).is_some());
assert!(hypothesis_gap(&hs, &Tier::Hard.plan()).is_none());
}

#[test]
fn dual_verify_no_external_no_confirm() {
let mut b = Blackboard::new("任务");
b.ingest("FACT: 变换异或 0x3c | 证据：本地往返一致\nFACT: 我觉得是对的", "路1");
// 无证据 fact 支撑 → 未确认
assert!(matches!(verify_claim(&b, "路1", &[2], Some(("工具", "correct"))),
Verdict::Unverified(_)));
// 有证据但无第二路 → 未确认
assert!(matches!(verify_claim(&b, "路1", &[1], None), Verdict::Unverified(_)));
// 同源自评不算第二路
assert!(matches!(verify_claim(&b, "路1", &[1], Some(("路1", "我复查了"))),
Verdict::Unverified(_)));
// 异源外部证据 → 确认
assert_eq!(verify_claim(&b, "路1", &[1], Some(("校验器", "correct"))),
Verdict::Confirmed);
// 支撑被证伪 → Refuted
b.refute_fact(1, "远端不通过", "路2");
assert!(matches!(verify_claim(&b, "路1", &[1], Some(("校验器", "x"))),
Verdict::Refuted(_)));
}

#[test]
fn output_completeness_flags_files_params_citation() {
assert_eq!(extract_flags("拿到 flag{abc_123} 和 CTF{xyz}，另 flag: plain-value"),
vec!["flag{abc_123}", "CTF{xyz}", "plain-value"]);
assert!(extract_flags("version{meth} 6x{1..128} SOLVE_{sat} _TIME_{dt:.2f} NSSCTF{}").is_empty());
assert_eq!(extract_flags("NSSCTF{real_value_1}"), vec!["NSSCTF{real_value_1}"]);
let mut b = Blackboard::new("任务");
b.ingest("FACT: 已校验 | 证据：correct", "路1");
let spec = OutputSpec {
expected_files: vec!["solve.py".into(), "flag.txt".into()],
required_params: vec!["port".into()],
require_citation: true, expect_flag: true,
};
let bad = check_output("结论：搞定了，文件 solve.py", &spec, Some(&b));
assert!(bad.iter().any(|i| i.contains("flag")), "{bad:?}");
assert!(bad.iter().any(|i| i.contains("flag.txt")), "{bad:?}");
assert!(bad.iter().any(|i| i.contains("port")), "{bad:?}");
assert!(bad.iter().any(|i| i.contains("无引用")), "{bad:?}");
let good = check_output(
"GOAL[F1]: flag{ok}\n文件 solve.py、flag.txt，port=18080", &spec, Some(&b));
assert!(good.is_empty(), "{good:?}");
}

#[test]
fn reflexion_lesson_and_repeat_block() {
let mut b = Blackboard::new("任务");
let mut ledger = FailureLedger::default();
let (c1, block1) = ledger.record(&mut b, "异或 0x5a 直接解", "校验不通过 123");
assert_eq!((c1, block1), (1, false));
// 换数字/标点同签名：第二次拦截
let (c2, block2) = ledger.record(&mut b, "异或0x5a直接解!", "校验不通过 999");
assert_eq!((c2, block2), (2, true), "重复失败必须拦截不恋战");
assert!(ledger.should_block("异或 0x5a 直接解", "校验不通过"));
assert!(b.render().contains("教训："), "短教训写黑板");
// 换假设：下一个未验且不在黑名单
let hs = parse_hypotheses(
"HYPOTHESIS[中]: 异或 0x5a 直接解\nHYPOTHESIS[弱]: 先逆序再异或",
"路1", "Crypto", 0);
assert_eq!(ledger.next_hypothesis(&hs).unwrap().text, "先逆序再异或");
}

#[test]
fn g7_lesson_seed_selfreport_not_breakthrough() {
// 诊断实况：guard-lesson/guard-checklist/triage 种子不算突破
assert!(!fact_counts_as_breakthrough("guard-lesson",
"教训：假设「换入口」失败，勿重复此路", Some("Reflexion 失败复盘，非结论证据")));
assert!(!fact_counts_as_breakthrough("guard-checklist",
"清单·题型：PWN（档位：难题）", Some("preflight 结构化清单，非结论证据")));
assert!(!fact_counts_as_breakthrough("triage", "分诊：Reverse 题", Some("题面关键词 3 处")));
assert!(!fact_counts_as_breakthrough("origin", "题面全文", Some("flag{...}")));
// 模型把教训抄成自己 fact 也不算（文本口径兜底）
assert!(!fact_counts_as_breakthrough("副智能体 1",
"教训：此路失败勿重复", Some("工具输出 404")));
// 自述/占位证据不算
assert!(!fact_counts_as_breakthrough("副智能体 1", "开始执行 I4 盘点附件", Some("待工具返回")));
assert!(!fact_counts_as_breakthrough("副智能体 1", "我觉得变换是异或", None));
assert!(!fact_counts_as_breakthrough("副智能体 1", "假设[强]：密钥在 .rodata", Some("strings 输出 0x4020")));
// 真实测 fact 算突破
assert!(fact_counts_as_breakthrough("副智能体 2",
"SO 0x15000 区字符串清单已出", Some("strings 输出 42 条，偏移 0x15000")));
assert!(fact_counts_as_breakthrough("主智能体",
"校验器回显 correct", Some("run_command 输出 correct score=100")));
// 黑板计数：种子+教训+真 fact 混合，证伪撤下
let mut b = Blackboard::new("CTF 拿 flag，附件 chall.zip");
let pf = build_preflight("CTF 拿 flag，附件 chall.zip", &[]);
pf.seed_board(&mut b);
let mut ledger = FailureLedger::default();
ledger.record(&mut b, "异或直解", "校验不通过");
assert_eq!(count_breakthroughs(&b), 0, "开局种子+教训突破数必须为 0");
b.ingest("FACT: 变换异或 0x3c | 证据：本地往返一致，输出 flag 候选 1 个", "路1");
assert_eq!(count_breakthroughs(&b), 1);
let fid = b.facts.len() - 1;
b.refute_fact(fid, "远端不通过", "路2");
assert_eq!(count_breakthroughs(&b), 0, "证伪后突破撤下不留红光");
// 种子/教训 fact 证据留空（不被 evidence.is_some() 灌水）
assert!(b.facts.iter().filter(|f| f.source.starts_with("guard-"))
.all(|f| f.evidence.is_none()));
}

#[test]
fn g6_strong_hypothesis_not_self_verified() {
let hs = parse_hypotheses("HYPOTHESIS[强]: 我确信是异或", "路1", "Reverse", 0);
assert_eq!(hs[0].level, EvidenceLevel::Strong);
assert!(!hs[0].verified, "自报强不等于已验证");
assert_eq!(unverified(&hs).len(), 1);
}

#[test]
fn refine_budget_caps_and_needs_concrete_issues() {
let mut rb = RefineBudget::for_tier(Tier::Hard);
assert!(!rb.should_refine(&[]), "无具体问题不空泛精修");
assert!(rb.should_refine(&["缺 flag.txt".into()]));
assert!(rb.should_refine(&["缺 port".into()]));
assert!(!rb.should_refine(&["还有".into()]), "两轮封顶");
assert!(!RefineBudget::for_tier(Tier::Simple).should_refine(&["x".into()]));
}
}
