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
    let has = |k: &str| signals.iter().any(|s| s.contains(k));
    if has("elf") || has("pe") { v.extend(["checksec", "ghidra/radare2", "pwntools"]); }
    if has("rsa") || has("modulus") { v.extend(["sage/z3", "factordb查询", "RsaCtfTool"]); }
    if has("http") || has("web") { v.extend(["curl探针", "ffuf", "sqlmap"]); }
    if has("pcap") || has("image") { v.extend(["tshark", "exiftool", "binwalk", "steghide"]); }
    if has("contract") || has("evm") { v.extend(["foundry", "slither"]); }
    if has("model") || has("npz") { v.extend(["numpy画像", "onnxruntime"]); }
    if v.is_empty() { v.push("recon_file画像"); }
    v.sort(); v.dedup(); v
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
    }
}
