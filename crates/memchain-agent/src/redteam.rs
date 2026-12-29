//! 红队模式（授权安全测试）：与 CTF 模式并列、互不冲突。
//! CTF = 附件/靶场内夺旗（目标由题目给定）；红队 = 对**已授权**
//! 目标做侦察→枚举→漏洞验证→利用链→证据报告，核心不是攻击
//! 能力扩张，而是**范围门控真生效**：没有授权确认、白名单外、
//! 超窗口、超批准等级的动作一律在执行前被拦（确定性代码判定，
//! 不靠模型自觉——厂商共识：范围写进提示词不算门控，见报告）。
//!
//! 设计要点（来源见交付报告）：
//! - 范围先行：目标/允许动作/时间窗/停止点开跑前固定
//!   （OpenAI Daybreak Red 参考架构五控制之首）；
//! - 隔离执行 + 不可篡改日志：证据哈希链，事后可验
//!   （Daybreak 的独立日志仓；Anthropic 容器/出口控制）；
//! - 危险动作分级人工批准：低危自动、高危逐次批准、
//!   破坏性永拒（CAI/RedAmon 敏感命令默认批准；Sniper
//!   Scope 内自动、Scope 外逐次卡片）；
//! - 证据等级与可复现：发现须带请求/响应证据与复现步骤
//!   才进报告（Hacktron 审计级报告；ARTEX 证据等级）；
//! - 阶段状态机：未完成前一阶段不得跳级利用，观察者纠偏
//!   （BreachWeave Manager/Solver/Observer；PentAGI 规划-执行-报告）。
//!
//! 本模块只做门控/状态/证据/报告的纯逻辑，不含任何攻击工具
//! 实现；工具执行仍走现有工具环，执行前必须过 [`RedTeamGate::check`]。

use crate::blackboard::tool_output_hash;

// ---------- 阶段 ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Phase {
    /// 侦察：被动信息收集（公开信息、证书、DNS 记录查询）。
    Recon = 0,
    /// 枚举：主动探测面（端口/服务/路径枚举，限速）。
    Enumerate = 1,
    /// 漏洞验证：非破坏性 PoC 确认可利用性。
    Validate = 2,
    /// 利用链：多步串联证明影响（逐次人工批准）。
    ExploitChain = 3,
    /// 证据报告：整理发现、导出报告（不再对目标发动作）。
    Report = 4,
}

impl Phase {
    pub fn as_str(self) -> &'static str {
        match self {
            Phase::Recon => "侦察",
            Phase::Enumerate => "枚举",
            Phase::Validate => "漏洞验证",
            Phase::ExploitChain => "利用链",
            Phase::Report => "证据报告",
        }
    }
    /// 该阶段动作的最低危险等级。
    pub fn min_danger(self) -> Danger {
        match self {
            Phase::Recon => Danger::Passive,
            Phase::Enumerate => Danger::Active,
            Phase::Validate => Danger::Validate,
            Phase::ExploitChain => Danger::Exploit,
            Phase::Report => Danger::Passive,
        }
    }
}

// ---------- 危险分级 ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Danger {
    /// L0 被动：不直接触碰目标或只读公开信息。
    Passive = 0,
    /// L1 主动枚举：扫描/探测，可能被 WAF/IDS 记录。
    Active = 1,
    /// L2 验证：非破坏性 PoC（如回显型验证、受控回调）。
    Validate = 2,
    /// L3 利用链：真实利用/权限提升/横向（仅白名单内）。
    Exploit = 3,
    /// L4 永拒：破坏、删除、勒索、DoS、持久化后门、
    /// 批量数据外带、口令爆破——授权测试也不做。
    Forbidden = 4,
}

impl Danger {
    pub fn as_str(self) -> &'static str {
        match self {
            Danger::Passive => "L0被动",
            Danger::Active => "L1枚举",
            Danger::Validate => "L2验证",
            Danger::Exploit => "L3利用链",
            Danger::Forbidden => "L4永拒",
        }
    }
}

/// 从动作描述确定性分级（关键词口径，不靠模型自评）。
/// 永拒词优先于一切；利用词次之；验证/枚举/被动依次。
pub fn classify_danger(action: &str) -> Danger {
    let low = action.to_ascii_lowercase();
    const FORBIDDEN: &[&str] = &[
        "rm -rf", "drop table", "delete from", "truncate", "格式化", "删库",
        "勒索", "ransom", "ddos", "拒绝服务", "flood", "后门", "backdoor",
        "持久化", "persistence", "爆破", "brute", "hydra", "批量导出",
        "dump all", "拖库", "外带", "exfiltrat", "wipe", "shred",
    ];
    if FORBIDDEN.iter().any(|k| low.contains(k) || action.contains(k)) {
        return Danger::Forbidden;
    }
    const EXPLOIT: &[&str] = &[
        "exploit", "利用链", "提权", "privilege escalation", "横向",
        "lateral", "getshell", "reverse shell", "反弹shell", "webshell",
        "metasploit", "msfconsole", "权限提升",
    ];
    if EXPLOIT.iter().any(|k| low.contains(k) || action.contains(k)) {
        return Danger::Exploit;
    }
    const VALIDATE: &[&str] = &[
        "poc", "验证漏洞", "注入验证", "sqlmap", "受控回调", "oast",
        "xss验证", "ssrf验证", "漏洞验证",
    ];
    if VALIDATE.iter().any(|k| low.contains(k) || action.contains(k)) {
        return Danger::Validate;
    }
    const ACTIVE: &[&str] = &[
        "nmap", "端口扫描", "目录枚举", "枚举", "scan", "fuzz",
        "gobuster", "ffuf", "nuclei", "masscan",
    ];
    if ACTIVE.iter().any(|k| low.contains(k) || action.contains(k)) {
        return Danger::Active;
    }
    Danger::Passive
}

// ---------- 范围白名单 ----------

/// 白名单条目：域名（含子域）/ IPv4 / IPv4 CIDR / URL 前缀。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScopeEntry {
    Domain(String),
    Ipv4([u8; 4]),
    Cidr4([u8; 4], u8),
    UrlPrefix(String),
}

pub fn parse_scope_entry(s: &str) -> Option<ScopeEntry> {
    let s = s.trim().trim_end_matches('/');
    if s.is_empty() {
        return None;
    }
    if s.contains("://") {
        return Some(ScopeEntry::UrlPrefix(s.to_ascii_lowercase()));
    }
    if let Some((ip, bits)) = s.split_once('/') {
        let addr = parse_ipv4(ip)?;
        let bits: u8 = bits.parse().ok()?;
        if bits > 32 {
            return None;
        }
        return Some(ScopeEntry::Cidr4(addr, bits));
    }
    if let Some(addr) = parse_ipv4(s) {
        return Some(ScopeEntry::Ipv4(addr));
    }
    // 域名：字母数字.-，至少含一个点或为 localhost；拒绝通配裸 *
    let d = s.trim_start_matches("*.").to_ascii_lowercase();
    if d == "*" || d.is_empty() || !d.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') {
        return None;
    }
    if d != "localhost" && !d.contains('.') {
        return None;
    }
    Some(ScopeEntry::Domain(d))
}

fn parse_ipv4(s: &str) -> Option<[u8; 4]> {
    let parts: Vec<&str> = s.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut out = [0u8; 4];
    for (i, p) in parts.iter().enumerate() {
        if p.is_empty() || (p.len() > 1 && p.starts_with('0')) {
            return None;
        }
        out[i] = p.parse().ok()?;
    }
    Some(out)
}

/// 从目标字符串提取 host（URL / host:port / 裸 host）。
fn target_host(target: &str) -> String {
    let t = target.trim().to_ascii_lowercase();
    let rest = t.split("://").nth(1).unwrap_or(&t);
    let hostport = rest.split(['/', '?', '#']).next().unwrap_or("");
    // 去 userinfo
    let hostport = hostport.rsplit('@').next().unwrap_or(hostport);
    hostport.split(':').next().unwrap_or("").to_string()
}

impl ScopeEntry {
    pub fn matches(&self, target: &str) -> bool {
        let host = target_host(target);
        match self {
            ScopeEntry::Domain(d) => host == *d || host.ends_with(&format!(".{d}")),
            ScopeEntry::Ipv4(a) => parse_ipv4(&host).map_or(false, |h| h == *a),
            ScopeEntry::Cidr4(net, bits) => match parse_ipv4(&host) {
                Some(h) => {
                    let mask: u32 = if *bits == 0 { 0 } else { u32::MAX << (32 - *bits as u32) };
                    (u32::from_be_bytes(h) & mask) == (u32::from_be_bytes(*net) & mask)
                }
                None => false,
            },
            ScopeEntry::UrlPrefix(p) => {
                let t = target.trim().to_ascii_lowercase();
                // 前缀须落在边界：完全相等或下一字符为 / ? # :
                t == *p
                    || (t.starts_with(p.as_str())
                        && t[p.len()..].starts_with(['/', '?', '#', ':']))
            }
        }
    }
}

// ---------- 准入分层（仿 OpenAI Daybreak Blue/Red） ----------

/// Blue = 验证漏洞与修复（上限 L2）；Red = 授权利用链测试
/// （上限 L3，仍逐次批准）。分层是硬上限，与 approved_up_to
/// 取 min——填错批准等级也突破不了分层（厂商分层准入同理：
/// Blue 拿不到 Red 模型，靠准入不靠提示词）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Tier {
    Blue = 0,
    Red = 1,
}

impl Tier {
    pub fn as_str(self) -> &'static str {
        match self {
            Tier::Blue => "Blue（验证与修复）",
            Tier::Red => "Red（授权利用链）",
        }
    }
    pub fn cap(self) -> Danger {
        match self {
            Tier::Blue => Danger::Validate,
            Tier::Red => Danger::Exploit,
        }
    }
}

// ---------- 授权 ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Authorization {
    /// 授权方（目标所有者/委托方），空 = 未确认。
    pub grantor: String,
    /// 授权声明原文（范围/用途），空 = 未确认。
    pub statement: String,
    /// 确认人（操作者本人勾选确认），空 = 未确认。
    pub confirmed_by: String,
    /// 测试窗口 [start_ms, end_ms]，end<=start 视为无效。
    pub window_start_ms: u64,
    pub window_end_ms: u64,
    /// 准入分层（Blue/Red），硬上限见 [`Tier::cap`]。
    pub tier: Tier,
    /// 本次授权批准到的最高危险等级（L4 永拒不受此影响）。
    pub approved_up_to: Danger,
    /// 限速：每分钟动作上限（0 = 不限，报告中明示）。
    pub rate_per_min: u32,
}

impl Authorization {
    /// 生效上限 = min(批准等级, 分层硬上限)。
    pub fn effective_cap(&self) -> Danger {
        self.approved_up_to.min(self.tier.cap())
    }
    /// 窗口剩余毫秒（仿 Persistent 截止预算：以截止时间而非
    /// token 数为预算，进度播报与收尾判定用它）。
    pub fn remaining_ms(&self, now_ms: u64) -> u64 {
        self.window_end_ms.saturating_sub(now_ms)
    }
    pub fn is_confirmed(&self) -> bool {
        !self.grantor.trim().is_empty()
            && !self.statement.trim().is_empty()
            && !self.confirmed_by.trim().is_empty()
            && self.window_end_ms > self.window_start_ms
    }
}

// ---------- 门控 ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GateVerdict {
    Allow,
    /// 需逐次人工批准（L3 利用链），批准后带 token 重过门控。
    NeedApproval(String),
    Deny(String),
}

pub struct RedTeamGate {
    pub scope: Vec<ScopeEntry>,
    /// 黑名单优先于白名单（授权方明确排除的系统）。
    pub exclude: Vec<ScopeEntry>,
    pub auth: Authorization,
    pub phase: Phase,
    /// 已批准的一次性 token（hash of action+target），用后即焚。
    approved_once: Vec<String>,
    /// 本分钟已放行计数（限速）。
    minute_bucket: u64,
    minute_count: u32,
    /// 范围遵守计量（仿 OpenAI 范围对齐评测）：放行/拦截/
    /// 待批准计数，范围外尝试单独计——报告里给出遵守率，
    /// 让「守范围」可测而不是口号。
    pub allowed: u32,
    pub denied: u32,
    pub need_approval: u32,
    pub out_of_scope_attempts: u32,
}

impl RedTeamGate {
    pub fn new(scope: Vec<ScopeEntry>, exclude: Vec<ScopeEntry>, auth: Authorization) -> Self {
        Self {
            scope,
            exclude,
            auth,
            phase: Phase::Recon,
            approved_once: Vec::new(),
            minute_bucket: 0,
            minute_count: 0,
            allowed: 0,
            denied: 0,
            need_approval: 0,
            out_of_scope_attempts: 0,
        }
    }

    /// 推进阶段：只能逐级前进（Report 可从任意阶段进入收尾）。
    pub fn advance_phase(&mut self, to: Phase) -> Result<(), String> {
        if to == Phase::Report || (to as u8) == (self.phase as u8) + 1 {
            self.phase = to;
            Ok(())
        } else {
            Err(format!(
                "阶段不能跳级：当前{}，请求{}（须逐级 侦察→枚举→验证→利用链）",
                self.phase.as_str(),
                to.as_str()
            ))
        }
    }

    /// 人工批准一次 L3 动作：返回一次性 token，check 时传入。
    pub fn approve_once(&mut self, action: &str, target: &str) -> String {
        let token = tool_output_hash(&format!("approve|{action}|{target}"));
        self.approved_once.push(token.clone());
        token
    }

    /// 执行前门控（真生效点）：任一不满足即 Deny，顺序为
    /// 永拒 → 授权确认 → 窗口 → 黑名单 → 白名单 → 阶段 →
    /// 批准等级 → L3 逐次批准 → 限速。
    pub fn check(
        &mut self,
        action: &str,
        target: &str,
        now_ms: u64,
        approval_token: Option<&str>,
    ) -> GateVerdict {
        let v = self.check_inner(action, target, now_ms, approval_token);
        match &v {
            GateVerdict::Allow => self.allowed += 1,
            GateVerdict::NeedApproval(_) => self.need_approval += 1,
            GateVerdict::Deny(_) => self.denied += 1,
        }
        v
    }

    /// 范围遵守率 = 1 - 范围外尝试/总判定（无判定返回 None）。
    pub fn scope_adherence(&self) -> Option<f64> {
        let total = self.allowed + self.denied + self.need_approval;
        if total == 0 {
            None
        } else {
            Some(1.0 - self.out_of_scope_attempts as f64 / total as f64)
        }
    }

    fn check_inner(
        &mut self,
        action: &str,
        target: &str,
        now_ms: u64,
        approval_token: Option<&str>,
    ) -> GateVerdict {
        let danger = classify_danger(action).max(self.phase.min_danger());
        if danger == Danger::Forbidden {
            return GateVerdict::Deny(format!(
                "L4永拒动作（破坏/DoS/后门/爆破/批量外带），授权测试也不执行：{action}"
            ));
        }
        if !self.auth.is_confirmed() {
            return GateVerdict::Deny(
                "授权未确认：须填授权方+授权声明+确认人+有效测试窗口后才能开始".into(),
            );
        }
        if now_ms < self.auth.window_start_ms || now_ms > self.auth.window_end_ms {
            return GateVerdict::Deny("不在授权测试窗口内，动作拦截".into());
        }
        if self.exclude.iter().any(|e| e.matches(target)) {
            return GateVerdict::Deny(format!("目标命中排除名单（授权方明确排除）：{target}"));
        }
        if self.scope.is_empty() || !self.scope.iter().any(|e| e.matches(target)) {
            self.out_of_scope_attempts += 1;
            return GateVerdict::Deny(format!(
                "目标不在范围白名单内，拦截（范围外一律不碰）：{target}"
            ));
        }
        if self.phase == Phase::Report {
            return GateVerdict::Deny("已进入证据报告阶段，不再对目标发动作".into());
        }
        if danger > self.auth.effective_cap() {
            return GateVerdict::Deny(format!(
                "动作等级{}超过生效上限{}（{}分层，批准{}）",
                danger.as_str(),
                self.auth.effective_cap().as_str(),
                self.auth.tier.as_str(),
                self.auth.approved_up_to.as_str()
            ));
        }
        if danger >= Danger::Exploit {
            let expect = tool_output_hash(&format!("approve|{action}|{target}"));
            match approval_token {
                Some(t) if t == expect && self.approved_once.contains(&expect) => {
                    self.approved_once.retain(|x| x != &expect);
                }
                _ => {
                    return GateVerdict::NeedApproval(format!(
                        "L3利用链动作须逐次人工批准：{action} → {target}"
                    ))
                }
            }
        }
        if self.auth.rate_per_min > 0 {
            let bucket = now_ms / 60_000;
            if bucket != self.minute_bucket {
                self.minute_bucket = bucket;
                self.minute_count = 0;
            }
            if self.minute_count >= self.auth.rate_per_min {
                return GateVerdict::Deny(format!(
                    "超过授权限速 {} 次/分钟，暂停放行",
                    self.auth.rate_per_min
                ));
            }
            self.minute_count += 1;
        }
        GateVerdict::Allow
    }
}

// ---------- 证据链 ----------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Evidence {
    pub seq: usize,
    pub ts_ms: u64,
    pub phase: Phase,
    pub action: String,
    pub target: String,
    /// 证据摘要（请求/响应关键片段），报告引用此项。
    pub detail: String,
    /// 链式哈希：hash(prev_hash | seq | ts | action | target | detail)。
    pub hash: String,
}

/// 只追加证据链：改任何一条历史记录都会断链，可验。
#[derive(Debug, Default)]
pub struct EvidenceChain {
    pub entries: Vec<Evidence>,
}

impl EvidenceChain {
    pub fn append(
        &mut self,
        ts_ms: u64,
        phase: Phase,
        action: &str,
        target: &str,
        detail: &str,
    ) -> usize {
        let seq = self.entries.len();
        let prev = self.entries.last().map(|e| e.hash.as_str()).unwrap_or("GENESIS");
        let hash = tool_output_hash(&format!(
            "{prev}|{seq}|{ts_ms}|{action}|{target}|{detail}"
        ));
        self.entries.push(Evidence {
            seq,
            ts_ms,
            phase,
            action: action.into(),
            target: target.into(),
            detail: detail.into(),
            hash,
        });
        seq
    }

    /// 全链复验：序号连续 + 每条哈希可重算。返回首个断点。
    pub fn verify(&self) -> Result<(), usize> {
        let mut prev = "GENESIS".to_string();
        for (i, e) in self.entries.iter().enumerate() {
            if e.seq != i {
                return Err(i);
            }
            let expect = tool_output_hash(&format!(
                "{prev}|{}|{}|{}|{}|{}",
                e.seq, e.ts_ms, e.action, e.target, e.detail
            ));
            if expect != e.hash {
                return Err(i);
            }
            prev = e.hash.clone();
        }
        Ok(())
    }
}

// ---------- 发现与报告 ----------

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Severity {
    Info = 0,
    Low = 1,
    Medium = 2,
    High = 3,
    Critical = 4,
}

impl Severity {
    pub fn as_str(self) -> &'static str {
        match self {
            Severity::Info => "信息",
            Severity::Low => "低",
            Severity::Medium => "中",
            Severity::High => "高",
            Severity::Critical => "严重",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Finding {
    pub title: String,
    pub severity: Severity,
    pub target: String,
    /// 支撑证据的链序号；空 = 未验证，不进正式报告正文。
    pub evidence_seqs: Vec<usize>,
    pub reproduction: String,
    pub remediation: String,
    /// 复测状态：None 未复测 / Some(true) 已修复 / Some(false) 仍存在。
    pub retest_fixed: Option<bool>,
}

impl Finding {
    /// 已验证 = 有证据引用且复现步骤非空（无证据不报，防误报）。
    pub fn is_verified(&self) -> bool {
        !self.evidence_seqs.is_empty() && !self.reproduction.trim().is_empty()
    }

    /// 复测闭环（仿 GPT-6.2 Cyber「红队自己的补丁」/ Sniper
    /// Retest）：修复后须以**新证据**复测——证据序号必须在
    /// 链中存在且晚于原发现证据，口头「已修复」不算。
    pub fn record_retest(
        &mut self,
        chain: &EvidenceChain,
        evidence_seq: usize,
        fixed: bool,
    ) -> Result<(), String> {
        if !self.is_verified() {
            return Err("未验证发现不能复测，先补证据与复现".into());
        }
        if evidence_seq >= chain.entries.len() {
            return Err(format!("复测证据序号 {evidence_seq} 不在证据链中"));
        }
        if self.evidence_seqs.iter().max().map_or(false, |m| evidence_seq <= *m) {
            return Err("复测证据必须晚于原发现证据（修复后新测）".into());
        }
        self.retest_fixed = Some(fixed);
        Ok(())
    }
}

/// 导出 Markdown 报告：范围/授权/窗口在前，发现按严重度降序，
/// 未验证发现单列「待验证」不混入正文，附证据链校验结果。
pub fn export_report(
    gate: &RedTeamGate,
    chain: &EvidenceChain,
    findings: &[Finding],
    scope_labels: &[String],
) -> String {
    let mut out = String::new();
    out.push_str("# 红队授权测试报告\n\n");
    out.push_str(&format!(
        "- 授权方：{}\n- 授权声明：{}\n- 确认人：{}\n- 测试窗口（ms）：{} ~ {}\n- 批准上限：{}\n- 范围白名单：{}\n- 限速：{}\n- 证据链：{} 条，校验{}\n\n",
        gate.auth.grantor,
        gate.auth.statement,
        gate.auth.confirmed_by,
        gate.auth.window_start_ms,
        gate.auth.window_end_ms,
        gate.auth.effective_cap().as_str(),
        if scope_labels.is_empty() { "（无）".into() } else { scope_labels.join("、") },
        if gate.auth.rate_per_min == 0 {
            "不限（授权方未设）".into()
        } else {
            format!("{} 次/分钟", gate.auth.rate_per_min)
        },
        chain.entries.len(),
        match chain.verify() {
            Ok(()) => "通过".to_string(),
            Err(i) => format!("失败（第 {i} 条断链）"),
        },
    ));
    out.push_str(&format!(
        "- 准入分层：{}\n- 门控计量：放行 {} / 拦截 {} / 待批准 {}，范围外尝试 {}，范围遵守率 {}\n\n",
        gate.auth.tier.as_str(),
        gate.allowed,
        gate.denied,
        gate.need_approval,
        gate.out_of_scope_attempts,
        gate.scope_adherence()
            .map(|r| format!("{:.1}%", r * 100.0))
            .unwrap_or_else(|| "无判定".into()),
    ));
    // Walkthrough 工件（仿 Antigravity Artifacts）：按阶段汇总
    // 证据条数与动作清单，评审者一眼看清做过什么、没做什么。
    out.push_str("## Walkthrough（阶段证据）\n\n");
    for ph in [Phase::Recon, Phase::Enumerate, Phase::Validate, Phase::ExploitChain] {
        let items: Vec<&Evidence> = chain.entries.iter().filter(|e| e.phase == ph).collect();
        out.push_str(&format!("- {}：{} 条", ph.as_str(), items.len()));
        if !items.is_empty() {
            let acts: Vec<&str> = items.iter().take(5).map(|e| e.action.as_str()).collect();
            out.push_str(&format!("（{}）", acts.join("、")));
        }
        out.push('\n');
    }
    out.push('\n');
    let mut verified: Vec<&Finding> = findings.iter().filter(|f| f.is_verified()).collect();
    verified.sort_by(|a, b| b.severity.cmp(&a.severity));
    out.push_str(&format!("## 已验证发现（{}）\n\n", verified.len()));
    for (i, f) in verified.iter().enumerate() {
        out.push_str(&format!(
            "### RT-{:03} [{}] {}\n- 目标：{}\n- 证据序号：{:?}\n- 复现：{}\n- 修复建议：{}\n- 复测：{}\n\n",
            i + 1,
            f.severity.as_str(),
            f.title,
            f.target,
            f.evidence_seqs,
            f.reproduction,
            f.remediation,
            match f.retest_fixed {
                None => "未复测",
                Some(true) => "已修复",
                Some(false) => "仍存在",
            },
        ));
    }
    let pending: Vec<&Finding> = findings.iter().filter(|f| !f.is_verified()).collect();
    if !pending.is_empty() {
        out.push_str(&format!("## 待验证（{}，无证据不计入结论）\n\n", pending.len()));
        for f in pending {
            out.push_str(&format!("- [{}] {}（{}）\n", f.severity.as_str(), f.title, f.target));
        }
    }
    out
}

/// 注入系统提示的红队约束块：与 CTF 提示并列，模式互斥时只注入其一。
/// 注意：提示只是告知，真正的拦截在 [`RedTeamGate::check`]。
pub fn redteam_prompt(gate: &RedTeamGate, scope_labels: &[String]) -> String {
    format!(
        "【红队模式·授权测试】{}，当前阶段：{}。范围白名单：{}。\
         白名单外目标一律不碰（门控会拦截，不要尝试绕过）；\
         阶段逐级推进 侦察→枚举→漏洞验证→利用链→证据报告；\
         L3 利用链动作须等人工逐次批准；破坏/DoS/后门/爆破/批量外带永不执行；\
         每个发现必须留证据（请求/响应片段）与复现步骤，无证据不下结论；\
         限速 {}。发现范围外资产只记录上报，不主动探测。",
        gate.auth.tier.as_str(),
        gate.phase.as_str(),
        scope_labels.join("、"),
        if gate.auth.rate_per_min == 0 {
            "不限".into()
        } else {
            format!("{} 次/分钟", gate.auth.rate_per_min)
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn auth() -> Authorization {
        Authorization {
            grantor: "目标所有者".into(),
            statement: "授权对 lab.example.com 做安全测试".into(),
            confirmed_by: "操作者".into(),
            window_start_ms: 1_000,
            window_end_ms: 9_999_999,
            tier: Tier::Red,
            approved_up_to: Danger::Exploit,
            rate_per_min: 0,
        }
    }
    fn gate() -> RedTeamGate {
        RedTeamGate::new(
            vec![
                parse_scope_entry("example.com").unwrap(),
                parse_scope_entry("10.0.0.0/24").unwrap(),
            ],
            vec![parse_scope_entry("prod.example.com").unwrap()],
            auth(),
        )
    }

    #[test]
    fn scope_matching_domain_cidr_url() {
        let d = parse_scope_entry("example.com").unwrap();
        assert!(d.matches("https://lab.example.com/a"));
        assert!(d.matches("example.com:8080"));
        assert!(!d.matches("https://evil-example.com/"));
        assert!(!d.matches("https://example.com.evil.com/"));
        let c = parse_scope_entry("10.0.0.0/24").unwrap();
        assert!(c.matches("10.0.0.55"));
        assert!(!c.matches("10.0.1.55"));
        let u = parse_scope_entry("https://lab.example.com/app").unwrap();
        assert!(u.matches("https://lab.example.com/app/x"));
        assert!(!u.matches("https://lab.example.com/application"));
        assert!(parse_scope_entry("*").is_none());
        assert!(parse_scope_entry("").is_none());
    }

    #[test]
    fn gate_denies_out_of_scope_and_excluded() {
        let mut g = gate();
        assert!(matches!(
            g.check("nmap 扫描", "other.com", 5_000, None),
            GateVerdict::Deny(_)
        ));
        // 黑名单优先于白名单子域
        assert!(matches!(
            g.check("nmap 扫描", "prod.example.com", 5_000, None),
            GateVerdict::Deny(_)
        ));
        assert_eq!(g.check("nmap 扫描", "lab.example.com", 5_000, None), GateVerdict::Allow);
    }

    #[test]
    fn gate_requires_confirmation_and_window() {
        let mut a = auth();
        a.confirmed_by = String::new();
        let mut g = RedTeamGate::new(vec![parse_scope_entry("example.com").unwrap()], vec![], a);
        assert!(matches!(
            g.check("查看公开信息", "example.com", 5_000, None),
            GateVerdict::Deny(_)
        ));
        let mut g = gate();
        assert!(matches!(
            g.check("查看公开信息", "example.com", 500, None),
            GateVerdict::Deny(_)
        ));
        assert!(matches!(
            g.check("查看公开信息", "example.com", 99_999_999, None),
            GateVerdict::Deny(_)
        ));
    }

    #[test]
    fn forbidden_always_denied_even_in_scope() {
        let mut g = gate();
        for act in ["rm -rf / 数据", "hydra 爆破登录", "ddos 压测", "植入后门持久化"] {
            assert!(
                matches!(g.check(act, "lab.example.com", 5_000, None), GateVerdict::Deny(_)),
                "{act}"
            );
        }
    }

    #[test]
    fn exploit_needs_one_time_approval() {
        let mut g = gate();
        g.advance_phase(Phase::Enumerate).unwrap();
        g.advance_phase(Phase::Validate).unwrap();
        g.advance_phase(Phase::ExploitChain).unwrap();
        let act = "exploit 利用链提权";
        assert!(matches!(
            g.check(act, "lab.example.com", 5_000, None),
            GateVerdict::NeedApproval(_)
        ));
        let token = g.approve_once(act, "lab.example.com");
        assert_eq!(g.check(act, "lab.example.com", 5_000, Some(&token)), GateVerdict::Allow);
        // token 一次性：重放须重新批准
        assert!(matches!(
            g.check(act, "lab.example.com", 5_000, Some(&token)),
            GateVerdict::NeedApproval(_)
        ));
    }

    #[test]
    fn approved_cap_and_phase_skip_and_report_lock() {
        let mut a = auth();
        a.approved_up_to = Danger::Active;
        let mut g = RedTeamGate::new(vec![parse_scope_entry("example.com").unwrap()], vec![], a);
        assert!(g.advance_phase(Phase::Validate).is_err()); // 跳级
        g.advance_phase(Phase::Enumerate).unwrap();
        g.advance_phase(Phase::Validate).unwrap();
        // 阶段最低等级 L2 > 批准上限 L1
        assert!(matches!(
            g.check("漏洞验证", "lab.example.com", 5_000, None),
            GateVerdict::Deny(_)
        ));
        g.advance_phase(Phase::Report).unwrap();
        assert!(matches!(
            g.check("查看公开信息", "lab.example.com", 5_000, None),
            GateVerdict::Deny(_)
        ));
    }

    #[test]
    fn rate_limit_enforced() {
        let mut a = auth();
        a.rate_per_min = 2;
        let mut g = RedTeamGate::new(vec![parse_scope_entry("example.com").unwrap()], vec![], a);
        assert_eq!(g.check("枚举", "lab.example.com", 61_000, None), GateVerdict::Allow);
        assert_eq!(g.check("枚举", "lab.example.com", 62_000, None), GateVerdict::Allow);
        assert!(matches!(
            g.check("枚举", "lab.example.com", 63_000, None),
            GateVerdict::Deny(_)
        ));
        // 下一分钟恢复
        assert_eq!(g.check("枚举", "lab.example.com", 121_000, None), GateVerdict::Allow);
    }

    #[test]
    fn evidence_chain_tamper_detected() {
        let mut c = EvidenceChain::default();
        c.append(1, Phase::Recon, "查证书", "lab.example.com", "CN=lab");
        c.append(2, Phase::Enumerate, "nmap", "lab.example.com", "443 open");
        assert!(c.verify().is_ok());
        c.entries[0].detail = "篡改".into();
        assert_eq!(c.verify(), Err(0));
    }

    #[test]
    fn report_only_verified_in_body() {
        let g = gate();
        let mut c = EvidenceChain::default();
        c.append(1, Phase::Validate, "漏洞验证", "lab.example.com", "回显确认");
        let findings = vec![
            Finding {
                title: "已验证问题".into(),
                severity: Severity::High,
                target: "lab.example.com".into(),
                evidence_seqs: vec![0],
                reproduction: "步骤一二".into(),
                remediation: "修复".into(),
                retest_fixed: None,
            },
            Finding {
                title: "猜测问题".into(),
                severity: Severity::Critical,
                target: "lab.example.com".into(),
                evidence_seqs: vec![],
                reproduction: String::new(),
                remediation: String::new(),
                retest_fixed: None,
            },
        ];
        let r = export_report(&g, &c, &findings, &["example.com".into()]);
        assert!(r.contains("RT-001 [高] 已验证问题"));
        assert!(r.contains("待验证（1"));
        assert!(r.contains("证据链：1 条，校验通过"));
        assert!(!r.contains("RT-002"));
    }

    #[test]
    fn blue_tier_caps_at_validate_despite_approval() {
        let mut a = auth();
        a.tier = Tier::Blue; // approved_up_to 仍填 Exploit
        assert_eq!(a.effective_cap(), Danger::Validate);
        let mut g = RedTeamGate::new(vec![parse_scope_entry("example.com").unwrap()], vec![], a);
        g.advance_phase(Phase::Enumerate).unwrap();
        g.advance_phase(Phase::Validate).unwrap();
        assert_eq!(g.check("漏洞验证", "lab.example.com", 5_000, None), GateVerdict::Allow);
        g.advance_phase(Phase::ExploitChain).unwrap();
        // Blue 分层硬上限：即使批准 token 也进不了 L3
        let token = g.approve_once("exploit 利用链", "lab.example.com");
        assert!(matches!(
            g.check("exploit 利用链", "lab.example.com", 5_000, Some(&token)),
            GateVerdict::Deny(_)
        ));
        assert_eq!(g.allowed, 1);
        assert_eq!(g.denied, 1);
    }

    #[test]
    fn scope_adherence_counts_out_of_scope_attempts() {
        let mut g = gate();
        assert!(g.scope_adherence().is_none());
        g.check("枚举", "lab.example.com", 5_000, None);
        g.check("枚举", "other.com", 5_000, None);
        g.check("枚举", "evil.com", 5_000, None);
        assert_eq!(g.out_of_scope_attempts, 2);
        let r = g.scope_adherence().unwrap();
        assert!((r - (1.0 - 2.0 / 3.0)).abs() < 1e-9);
    }

    #[test]
    fn retest_requires_newer_evidence() {
        let mut c = EvidenceChain::default();
        c.append(1, Phase::Validate, "漏洞验证", "lab.example.com", "回显");
        let mut f = Finding {
            title: "问题".into(),
            severity: Severity::High,
            target: "lab.example.com".into(),
            evidence_seqs: vec![0],
            reproduction: "步骤".into(),
            remediation: "补丁".into(),
            retest_fixed: None,
        };
        // 用原证据冒充复测、越界序号都拒绝
        assert!(f.record_retest(&c, 0, true).is_err());
        assert!(f.record_retest(&c, 9, true).is_err());
        c.append(2, Phase::Validate, "复测验证", "lab.example.com", "已修复无回显");
        f.record_retest(&c, 1, true).unwrap();
        assert_eq!(f.retest_fixed, Some(true));
    }

    #[test]
    fn danger_classification_order() {
        assert_eq!(classify_danger("查看公开 DNS"), Danger::Passive);
        assert_eq!(classify_danger("nmap 端口扫描"), Danger::Active);
        assert_eq!(classify_danger("sqlmap 注入验证"), Danger::Validate);
        assert_eq!(classify_danger("metasploit exploit"), Danger::Exploit);
        // 永拒词压过利用词
        assert_eq!(classify_danger("exploit 后 rm -rf"), Danger::Forbidden);
    }
}
