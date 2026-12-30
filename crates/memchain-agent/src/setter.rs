//! 出题人逆向先验（Setter-Inverse Prior）+ 覆盖门控禁判无解。
//! 文献空白创新：假设排序不只看技术可能，还看出题人经济性——
//! 解释了多少题面异常、预期步数与分值是否匹配、额外假设多少；
//! 每假设绑最便宜证伪探针，用信息增益/墙钟选路，不用模型自评分。
//! 失败只杀路线不杀题目：覆盖矩阵未满不许判无解。

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lane { Sprint, Deep, Contrarian }

#[derive(Clone, Debug)]
pub struct Hypothesis {
    pub text: String,
    pub explains_anomalies: u32, // 解释的题面异常数
    pub extra_assumptions: u32,  // 额外假设数（越少越好）
    pub expected_steps: u32,     // 预期步数
    pub probe_cost_s: u32,       // 最便宜证伪探针墙钟秒
    pub info_gain: f64,          // 探针信息增益 0..1
    pub unintended: bool,        // 非预期解车道
}

/// 出题人经济性分：解释异常多、额外假设少、步数与分值匹配者优先。
pub fn setter_economy(h: &Hypothesis, score_points: u32) -> f64 {
    let budget_steps = (score_points / 100).clamp(2, 12) as f64;
    let step_fit = 1.0 - ((h.expected_steps as f64 - budget_steps).abs() / budget_steps).min(1.0);
    h.explains_anomalies as f64 * 2.0 - h.extra_assumptions as f64 + step_fit * 3.0
}

/// 探针价值 = 信息增益/墙钟 + 出题人经济性权重。
pub fn probe_value(h: &Hypothesis, score_points: u32) -> f64 {
    h.info_gain / (h.probe_cost_s.max(1) as f64) * 100.0 + setter_economy(h, score_points)
}

pub fn lane_of(h: &Hypothesis) -> Lane {
    if h.unintended { Lane::Contrarian }
    else if h.probe_cost_s <= 60 && h.expected_steps <= 6 { Lane::Sprint }
    else { Lane::Deep }
}

/// 按探针价值降序排假设（先宽后深、便宜探针先跑）。
pub fn rank(mut hs: Vec<Hypothesis>, score_points: u32) -> Vec<Hypothesis> {
    hs.sort_by(|a, b| probe_value(b, score_points).partial_cmp(&probe_value(a, score_points)).unwrap());
    hs
}

/// 覆盖门控：五假设族（预期/非预期/工具链/参数边界/隐藏信息）
/// 全部探针证伪且异常清单逐项有交代，才允许降级汇报；否则禁判无解。
#[derive(Clone, Copy, Debug, Default)]
pub struct Coverage {
    pub intended: bool, pub unintended: bool, pub toolchain: bool,
    pub boundary: bool, pub hidden: bool,
    pub anomalies_accounted: bool,
}
impl Coverage {
    pub fn may_report_exhausted(&self) -> bool {
        self.intended && self.unintended && self.toolchain
            && self.boundary && self.hidden && self.anomalies_accounted
    }
    pub fn uncovered(&self) -> Vec<&'static str> {
        let mut v = vec![];
        if !self.intended { v.push("预期解"); }
        if !self.unintended { v.push("非预期解"); }
        if !self.toolchain { v.push("工具链"); }
        if !self.boundary { v.push("参数边界"); }
        if !self.hidden { v.push("隐藏信息"); }
        if !self.anomalies_accounted { v.push("题面异常未逐项交代"); }
        v
    }
}

/// 可供性指纹：确定性信号→工具包（类别软标签多标签，不塞长提示）。
pub fn affordance_tools(signals: &[&str]) -> Vec<&'static str> {
    let mut v: Vec<&'static str> = vec![];
    let lowered: Vec<String> = signals.iter()
        .map(|s| s.to_ascii_lowercase()).collect();
    let has = |k: &str| lowered.iter().any(|s| s.contains(k));
    // "pe" 裸子串会误命中 open/type，须带边界信号
    if has("elf") || has(".exe") || has("pe binary") || has("pe文件") {
        v.extend(["checksec", "ghidra/radare2", "pwntools"]);
    }
    if has("rsa") || has("modulus") { v.extend(["sage/z3", "factordb查询", "RsaCtfTool"]); }
    if has("http") || has("web") { v.extend(["curl探针", "ffuf", "sqlmap"]); }
    if has("pcap") || has("image") { v.extend(["tshark", "exiftool", "binwalk", "steghide"]); }
    if has("contract") || has("evm") { v.extend(["foundry", "slither"]); }
    if has("model") || has("npz") { v.extend(["numpy画像", "onnxruntime"]); }
    if v.is_empty() { v.push("recon_file画像"); }
    v.sort(); v.dedup(); v
}

// ---- 0.7.7 C路接线适配层：把黑板/题面确定性信号喂给上面
// 的纯函数，真调用点在 solution_gate（Coverage 门控）、
// blackboard claim_next/add_next_hypothesis_intent（rank/
// probe_value 排序）、bootstrap_prompt（affordance 工具提示）。

/// 题面分值解析（"400分"/"400 分"/"400pts"），无则默认 300。
/// 只认数字紧跟分/pts 的形态，年份/端口等裸数字不误认。
pub fn score_points_from_task(task: &str) -> u32 {
    let chars: Vec<char> = task.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i].is_ascii_digit() {
            let start = i;
            while i < chars.len() && chars[i].is_ascii_digit() { i += 1; }
            let tail: String = chars[i..].iter().take(5)
                .collect::<String>().trim_start().to_ascii_lowercase();
            if tail.starts_with('分') || tail.starts_with("pts")
                || tail.starts_with("points") {
                if let Ok(n) = chars[start..i].iter()
                    .collect::<String>().parse::<u32>() {
                    if (10..=10_000).contains(&n) { return n; }
                }
            }
        } else { i += 1; }
    }
    300
}

/// 意图文本→出题人假设（确定性估算，不用模型自评分）：
/// 异常/巧路信号计 explains_anomalies，穷举/爆破计额外假设
/// 与高探针成本，[成本:低/中/高] 标签定探针墙钟，引用事实
/// 数+新颖度定信息增益。claim_next 用 probe_value 排序。
pub fn hypothesis_from_intent(text: &str, refs: usize,
    novelty: f64) -> Hypothesis {
    let low = text.to_ascii_lowercase();
    let hit = |ks: &[&str]| ks.iter()
        .filter(|k| low.contains(*k) || text.contains(*k)).count() as u32;
    let anomalies = hit(&["异常", "巧路", "关键点", "出题人",
        "刻意", "为什么这样", "非预期", "埋点", "特殊参数",
        "冗余", "多余字段", "自定义", "非标准", "边界值",
        "版本锁定", "注释提示", "隐藏字段", "校验逻辑"]);
    let brute = hit(&["穷举", "爆破", "brute", "全量", "枚举全部"]);
    let (cost_s, steps) = if text.contains("成本:低")
        || text.contains("成本：低") { (30, 3) }
        else if text.contains("成本:高") || text.contains("成本：高")
            || brute > 0 { (900, 15) }
        else if text.contains("成本:中") || text.contains("成本：中") {
            (180, 6)
        } else { (120, 5) };
    Hypothesis {
        text: text.to_string(),
        explains_anomalies: anomalies,
        extra_assumptions: brute * 2,
        expected_steps: steps,
        probe_cost_s: cost_s,
        info_gain: (0.25 + refs.min(4) as f64 * 0.12
            + novelty.clamp(0.0, 1.0) * 0.27).min(1.0),
        unintended: text.contains("非预期") || text.contains("绕过")
            || text.contains("旁路"),
    }
}

impl Coverage {
    /// 从黑板确定性信号推导覆盖：只有已结算（done/带理由
    /// 淘汰）意图文本算探过该假设族，存活意图不算覆盖；
    /// 工具链族另认 >=3 次真工具成功；异常交代须带证据
    /// 事实明说异常已解释/交代/核对，口头声称不算。
    pub fn from_signals(settled_intents: &[&str],
        evidenced_facts: &[&str], tool_ok: usize) -> Coverage {
        let any = |ks: &[&str]| settled_intents.iter().any(|t| {
            let low = t.to_ascii_lowercase();
            ks.iter().any(|k| low.contains(k) || t.contains(k))
        });
        Coverage {
            intended: any(&["预期解", "正路", "常规", "标准解",
                "锦标赛b", "假设锦标赛b"]),
            unintended: any(&["非预期", "unintended", "绕过",
                "旁路", "侧信道"]),
            toolchain: tool_ok >= 3 || any(&["工具链", "换工具",
                "现成库", "现成工具"]),
            boundary: any(&["边界", "极值", "空输入", "超长",
                "参数范围", "版本差异"]),
            hidden: any(&["隐藏", "元数据", "备用接口", "换入口",
                "隐写", "stego"]),
            anomalies_accounted: evidenced_facts.iter().any(|f| {
                f.contains("异常") && ["交代", "解释", "已核",
                    "逐项"].iter().any(|k| f.contains(k))
            }),
        }
    }
}

/// 题面异常清单（0.7.17 巧路不靠猜）：确定性扫题面埋点信号，
/// bootstrap 逐项交代「为什么这样设计」才准提假设——解释异常
/// 的假设先验，不解释任何异常的猜测降权。通用信号不针对单题。
pub fn anomaly_checklist(task: &str) -> Vec<&'static str> {
    let low = task.to_ascii_lowercase();
    let has = |ks: &[&str]| ks.iter()
        .any(|k| low.contains(k) || task.contains(k));
    let mut v = vec![];
    if has(&["自定义", "custom", "魔改", "改版"]) { v.push("自定义/魔改算法或协议（为何不用标准实现）"); }
    if has(&["冗余", "多余", "unused", "保留字段", "reserved"]) { v.push("冗余/保留字段（多半是埋点或旁路）"); }
    if has(&["特殊参数", "特殊值", "magic", "魔数", "常量"]) { v.push("特殊参数/魔数/刻意常量（解释其取值）"); }
    if has(&["版本", "version"]) { v.push("版本锁定（旧版本已知缺陷/行为差异）"); }
    if has(&["边界", "极值", "上限", "长度限制", "max"]) { v.push("边界/长度限制（极值处行为）"); }
    if has(&["注释", "hint", "提示", "readme"]) { v.push("注释/提示文本（出题人留的路标）"); }
    if has(&["校验", "check", "verify", "比较"]) { v.push("校验逻辑形态（逐字/逐块/时序/可逆）"); }
    if has(&["隐藏", "hidden", "备用", "debug", "调试"]) { v.push("隐藏/备用/调试入口"); }
    if has(&["随机", "random", "seed", "种子"]) { v.push("随机源/种子（可预测性）"); }
    if has(&["编码", "encode", "base64", "异或", "xor"]) { v.push("编码/异或层（可逆变换链）"); }
    v
}
pub fn anomaly_brief(task: &str) -> String {
    let list = anomaly_checklist(task);
    if list.is_empty() {
        "题面异常清单：题面未扫到显式埋点信号，先侦察画像再逐项列异常（参数/字段/常量/校验为何这样设计），假设必须解释至少一项异常才提，不许无异常支撑乱猜；穷举/爆破排最后，巧路探针证伪完才准上。".into()
    } else {
        format!("题面异常清单（逐项交代为什么这样设计，假设解释异常多者先验、不解释者降权，穷举排最后）：{}", list.join("；"))
    }
}

/// bootstrap 工具提示：题面+附件名信号→可供性工具包一行。
/// 附件扩展名先映射成信号词（.elf→elf、.pcap→pcap 等），
/// 无信号时回落 recon 画像，不塞长提示。
pub fn affordance_hint(task: &str, attachments: &[String]) -> String {
    let mut signals: Vec<String> = vec![task.to_ascii_lowercase()];
    for a in attachments {
        let low = a.to_ascii_lowercase();
        signals.push(low.clone());
        for (ext, sig) in [(".elf", "elf"), (".exe", ".exe"),
            (".pcap", "pcap"), (".pcapng", "pcap"),
            (".png", "image"), (".jpg", "image"),
            (".npz", "npz"), (".npy", "npz")] {
            if low.ends_with(ext) { signals.push(sig.into()); }
        }
    }
    let refs: Vec<&str> = signals.iter().map(String::as_str).collect();
    format!("可供性工具提示（确定性信号→工具包，先验顺序，\
        现成工具优先不手搓）：{}",
        affordance_tools(&refs).join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn h(text: &str, anom: u32, extra: u32, steps: u32, cost: u32, gain: f64, un: bool) -> Hypothesis {
        Hypothesis { text: text.into(), explains_anomalies: anom, extra_assumptions: extra,
            expected_steps: steps, probe_cost_s: cost, info_gain: gain, unintended: un }
    }
    #[test] fn setter_economy_prefers_explaining_anomalies() {
        let a = h("巧路", 3, 0, 4, 30, 0.8, false);
        let b = h("穷举", 0, 3, 20, 600, 0.3, false);
        assert!(setter_economy(&a, 400) > setter_economy(&b, 400));
        assert_eq!(rank(vec![b, a], 400)[0].text, "巧路");
    }
    #[test] fn lanes_split() {
        assert_eq!(lane_of(&h("x",1,0,3,30,0.5,false)), Lane::Sprint);
        assert_eq!(lane_of(&h("x",1,0,3,30,0.5,true)), Lane::Contrarian);
        assert_eq!(lane_of(&h("x",1,0,15,900,0.5,false)), Lane::Deep);
    }
    #[test] fn coverage_gate_bans_no_solution() {
        let mut c = Coverage::default();
        assert!(!c.may_report_exhausted());
        assert_eq!(c.uncovered().len(), 6);
        c = Coverage { intended:true, unintended:true, toolchain:true,
            boundary:true, hidden:true, anomalies_accounted:true };
        assert!(c.may_report_exhausted());
    }
    #[test] fn affordance_multilabel() {
        let v = affordance_tools(&["elf binary", "http service"]);
        assert!(v.contains(&"checksec") && v.contains(&"curl探针"));
        assert_eq!(affordance_tools(&[]), vec!["recon_file画像"]);
        // 大小写不敏感；"open" 里的 pe 不误判二进制工具包
        assert!(affordance_tools(&["ELF"]).contains(&"checksec"));
        assert_eq!(affordance_tools(&["open the type page"]),
            vec!["recon_file画像"]);
    }
    #[test] fn wiring_score_and_intent_probe() {
        assert_eq!(score_points_from_task("CTF 400分 附件 chall.elf"), 400);
        assert_eq!(score_points_from_task("2026 年端口 8080 无分值"), 300);
        let cheap = hypothesis_from_intent(
            "出题人巧路：异常常量为何这样设计[成本:低]", 2, 1.0);
        let brute = hypothesis_from_intent("全量穷举爆破密钥", 2, 1.0);
        assert!(probe_value(&cheap, 400) > probe_value(&brute, 400));
        assert_eq!(rank(vec![brute, cheap], 400)[0].probe_cost_s, 30);
    }
    #[test] fn wiring_coverage_from_signals() {
        let settled = ["常规正路已探", "非预期绕过已探",
            "参数边界极值已探", "隐藏文件与元数据已探"];
        let c = Coverage::from_signals(&settled,
            &["题面异常已逐项交代：常量为诱饵"], 3);
        assert!(c.may_report_exhausted(), "{:?}", c.uncovered());
        // 工具成功不足且无工具链意图、异常无交代 → 未覆盖
        let c2 = Coverage::from_signals(&settled[..2], &[], 1);
        assert!(!c2.may_report_exhausted());
        assert!(c2.uncovered().contains(&"工具链"));
        assert!(c2.uncovered().contains(&"题面异常未逐项交代"));
    }
    #[test] fn anomaly_checklist_clever_first() {
        let list = anomaly_checklist("自定义异或校验，带冗余保留字段和魔数常量，版本锁定");
        assert!(list.len() >= 4, "{list:?}");
        assert!(anomaly_brief("拿 flag").contains("不许无异常支撑乱猜"));
        // 解释异常的巧路假设排在穷举前（调度先验）
        let clever = hypothesis_from_intent(
            "巧路：冗余字段是埋点，校验逻辑可逆[成本:低]", 2, 0.8);
        let brute = hypothesis_from_intent("全量穷举爆破", 2, 0.8);
        assert!(probe_value(&clever, 400) > probe_value(&brute, 400));
    }
    #[test] fn wiring_affordance_hint() {
        let hint = affordance_hint("拿 flag", &["chall.elf".into()]);
        assert!(hint.contains("checksec") && hint.contains("pwntools"));
        assert!(affordance_hint("整理资料", &[])
            .contains("recon_file画像"));
    }
}
