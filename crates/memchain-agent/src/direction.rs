//! 方向先行分诊（Avery 2026-12-29）：提前找到方向差别最大。
//! 已知漏洞函数/参数/类型/利用思路时，任务只剩验证想法、
//! 补全代码、调参/偏移、跑通——不许再广撒侦察与锦标赛
//! 重走一遍；完全无线索时才走题面→结构→输入点→运行观察
//! →假设→探针验证→失败换路的侦察流水线。确定性抽线索、
//! 定等级、播种意图，不用模型自评，不针对特定题。

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DirectionLevel { Known, Partial, Unknown }

#[derive(Clone, Debug, Default)]
pub struct DirectionClues {
    pub function: Option<String>,
    pub param: Option<String>,
    pub vuln_type: Option<String>,
    pub exploit_idea: Option<String>,
    pub offset_or_addr: Option<String>,
}

impl DirectionClues {
    pub fn kinds(&self) -> usize {
        [&self.function, &self.param, &self.vuln_type,
         &self.exploit_idea, &self.offset_or_addr]
            .iter().filter(|x| x.is_some()).count()
    }
    /// 显式方向话术或 ≥2 类线索=已知；1 类=部分；0 类=无线索。
    /// 单独题型词（如「pwn 题」）不算线索，防误判已知。
    pub fn level(&self, task: &str) -> DirectionLevel {
        let explicit = ["漏洞在", "漏洞大概在", "参数出问题",
            "利用思路", "利用链", "大概是", "应该是", "怀疑是",
            "已知", "线索"].iter().any(|k| task.contains(k));
        match (explicit, self.kinds()) {
            (true, n) if n >= 1 => DirectionLevel::Known,
            (_, n) if n >= 2 => DirectionLevel::Known,
            (_, 1) => DirectionLevel::Partial,
            _ => DirectionLevel::Unknown,
        }
    }
    pub fn summary(&self) -> String {
        let mut p = vec![];
        if let Some(v) = &self.function { p.push(format!("函数={v}")); }
        if let Some(v) = &self.param { p.push(format!("参数={v}")); }
        if let Some(v) = &self.vuln_type { p.push(format!("类型={v}")); }
        if let Some(v) = &self.exploit_idea { p.push(format!("思路={v}")); }
        if let Some(v) = &self.offset_or_addr { p.push(format!("锚点={v}")); }
        if p.is_empty() { "无线索".into() } else { p.join(" ") }
    }
}

const VULN_TYPES: &[&str] = &[
    "sql注入", "sql 注入", "sqli", "文件包含", "lfi", "rfi",
    "栈溢出", "堆溢出", "缓冲区溢出", "溢出", "rop", "ret2libc",
    "use-after-free", "uaf", "double free", "格式化字符串",
    "xxe", "ssrf", "ssti", "反序列化", "命令注入", "路径穿越",
    "竞态", "整数溢出", "越界读", "越界写", "oob", "类型混淆",
    "原型污染", "jwt", "伪随机", "padding oracle", "ecb",
    "cbc", "rsa", "格攻击", "侧信道", "隐写", "逻辑漏洞",
];
const IDEA_KEYS: &[&str] = &[
    "利用思路", "利用链", "gadget", "one_gadget", "shellcode",
    "绕过", "劫持", "覆盖返回地址", "泄露libc", "泄露地址",
    "堆风水", "fastbin", "tcache", "unsorted bin", "爆破canary",
    "盲注", "报错注入", "联合查询", "文件上传", "getshell",
];

fn snippet(task: &str, key: &str) -> Option<String> {
    let low = task.to_ascii_lowercase();
    let i = low.find(&key.to_ascii_lowercase())?;
    let start = task[..i].chars().count().saturating_sub(6);
    let s: String = task.chars().skip(start).take(28).collect();
    Some(s.trim().replace('\n', " "))
}
fn first_snippet(task: &str, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| snippet(task, k))
}
fn function_clue(task: &str) -> Option<String> {
    for tok in task.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
        if tok.starts_with("sub_") && tok.len() > 6 { return Some(tok.into()); }
        if tok.starts_with("vuln") { return Some(tok.into()); }
    }
    if task.contains("函数") { return snippet(task, "函数"); }
    for tok in task.split_whitespace() {
        if tok.contains('_') && tok.contains('(') {
            let name: String = tok.chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            if name.len() >= 4 { return Some(name); }
        }
    }
    None
}
fn param_clue(task: &str) -> Option<String> {
    if let Some(i) = task.find('?') {
        let tail: String = task[i + 1..].chars().take(24).collect();
        if tail.contains('=') {
            let name: String = tail.chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            if !name.is_empty() { return Some(format!("?{name}=")); }
        }
    }
    for key in ["参数", "字段", "输入点"] {
        if task.contains(key) { return snippet(task, key); }
    }
    None
}
fn anchor_clue(task: &str) -> Option<String> {
    let low = task.to_ascii_lowercase();
    if let Some(i) = low.find("0x") {
        return Some(task[i..].chars().take(14).collect::<String>().trim().into());
    }
    for key in ["偏移", "offset", "canary", "基址", "padding"] {
        if low.contains(key) { return snippet(task, key); }
    }
    None
}

pub fn extract_clues(task: &str) -> DirectionClues {
    DirectionClues {
        function: function_clue(task),
        param: param_clue(task),
        vuln_type: first_snippet(task, VULN_TYPES),
        exploit_idea: first_snippet(task, IDEA_KEYS),
        offset_or_addr: anchor_clue(task),
    }
}

/// 按等级播种意图：Known 只验证补全调参跑通；Partial 定向
/// 探针补缺口；Unknown 侦察流水线（前四步可并行）。
pub fn direction_intents(level: DirectionLevel,
    clues: &DirectionClues) -> Vec<String> {
    let s = clues.summary();
    match level {
        DirectionLevel::Known => vec![
            format!("验证已知方向最小探针：{s}——只验想法对不对，一次运行/请求区分成败，证伪即报差在哪不扩大侦察[成本:低][方法:方向验证]"),
            format!("补全利用代码：沿 {s} 写完整 exp/脚本，现成库优先，缺的数值实测补不猜[成本:中][方法:补全利用]"),
            "调参/偏移对齐：探针观测与预期逐项对差（偏移/地址/参数/版本），小步调整重跑[成本:低][方法:调参对齐]".into(),
            "跑通验收：完整链路跑到校验器/flag 验证成功才算达成，失败只回上一调参步[成本:低][方法:跑通验收]".into(),
        ],
        DirectionLevel::Partial => vec![
            format!("定向探针补方向缺口：已有 {s}，只查缺的那一环（函数/参数/类型/思路哪项未定查哪项）[成本:低][方法:定向探针]"),
            "假设探针：把部分线索写成可证伪假设，最便宜探针区分，证伪换下一条[成本:低][方法:假设探针]".into(),
            "补全后转已知方向流程：方向定齐即只验证/补全/调参/跑通，不再广撒侦察[成本:中][方法:补全利用]".into(),
        ],
        DirectionLevel::Unknown => vec![
            "看题面定约束：题型/分值/附件/服务形态/flag 格式，站出题人角度列题面异常[成本:低][方法:题面侦察]".into(),
            "分析程序结构：入口/关键函数/校验逻辑/数据流，现成工具画像先行[成本:低][方法:结构侦察]".into(),
            "找输入点：参数/文件/网络/环境变量全枚举，标可控程度[成本:低][方法:输入点侦察]".into(),
            "运行观察行为：正常+边界输入各跑一次，记录输出/崩溃/差异[成本:低][方法:运行观察]".into(),
            "提假设锦标赛：≥3 条带证伪条件假设按出题人经济性排序[成本:低][方法:假设锦标赛]".into(),
            "最小探针验证：最便宜探针先跑，证伪即淘汰换下一条不恋战[成本:低][方法:假设探针]".into(),
        ],
    }
}

/// 探针失败换路：已知被证伪先降级补缺口、再扩侦察，
/// 保留已证事实，永不直接判无解。
pub fn pivot_on_probe_failure(level: DirectionLevel)
    -> (DirectionLevel, &'static str) {
    match level {
        DirectionLevel::Known => (DirectionLevel::Partial,
            "已知方向探针证伪：先定位差在哪（函数/参数/偏移哪项错），降级定向补缺口，不推翻全部线索重侦察[方法:定向探针]"),
        DirectionLevel::Partial => (DirectionLevel::Unknown,
            "部分线索探针证伪：扩到侦察流水线补结构/输入点/运行观察，保留已证事实不重来[方法:结构侦察]"),
        DirectionLevel::Unknown => (DirectionLevel::Unknown,
            "侦察假设证伪：换下一条假设/换入口/复核前提，覆盖矩阵未满禁判无解[方法:假设探针]"),
    }
}

pub fn direction_brief(task: &str) -> String {
    let clues = extract_clues(task);
    match clues.level(task) {
        DirectionLevel::Known => format!(
            "方向先行=已知方向（{}）：只拆验证想法/补全代码/调参偏移/跑通四步，禁止广撒侦察、禁止假设锦标赛重走、禁止质疑已知线索为诱饵；探针证伪先定位差在哪再降级补缺口。",
            clues.summary()),
        DirectionLevel::Partial => format!(
            "方向先行=部分线索（{}）：先定向探针补缺的那一环，假设可证伪，方向定齐即转验证/补全/调参/跑通。",
            clues.summary()),
        DirectionLevel::Unknown => "方向先行=无线索：按题面→结构→输入点→运行观察→假设锦标赛→最小探针→失败换路拆意图，前四步可并行，假设按出题人经济性排序。".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn known_only_verify_complete_tune_run() {
        let task = "pwn题，漏洞大概在 vuln 函数，name 参数出问题，栈溢出，利用思路是ROP链覆盖返回地址，偏移72";
        let c = extract_clues(task);
        assert_eq!(c.level(task), DirectionLevel::Known, "{}", c.summary());
        let v = direction_intents(DirectionLevel::Known, &c);
        assert_eq!(v.len(), 4);
        assert!(v[0].contains("验证") && v[1].contains("补全")
            && v[2].contains("调参") && v[3].contains("跑通"));
        assert!(direction_brief(task).contains("禁止广撒侦察"));
    }
    #[test]
    fn web_known_param_and_type() {
        let task = "web题 ?id= 参数有 SQL注入，大概是联合查询";
        let c = extract_clues(task);
        assert_eq!(c.param.as_deref(), Some("?id="));
        assert_eq!(c.level(task), DirectionLevel::Known);
    }
    #[test]
    fn unknown_recon_pipeline() {
        let task = "CTF 附件 chall，拿 flag，400分";
        let c = extract_clues(task);
        assert_eq!(c.level(task), DirectionLevel::Unknown, "{}", c.summary());
        let v = direction_intents(DirectionLevel::Unknown, &c);
        assert_eq!(v.len(), 6);
        assert!(v[0].contains("题面") && v[2].contains("输入点")
            && v[3].contains("运行观察") && v[5].contains("探针"));
    }
    #[test]
    fn partial_single_clue() {
        let task = "附件里有个 check_flag 函数";
        assert_eq!(extract_clues(task).level(task),
            DirectionLevel::Partial);
    }
    #[test]
    fn probe_failure_pivots_never_no_solution() {
        let (l, t) = pivot_on_probe_failure(DirectionLevel::Known);
        assert_eq!(l, DirectionLevel::Partial);
        assert!(t.contains("不推翻全部线索"));
        let (_, t2) = pivot_on_probe_failure(DirectionLevel::Unknown);
        assert!(t2.contains("禁判无解"));
    }
    #[test]
    fn bare_category_not_known() {
        let task = "这是一道 pwn 题";
        assert_eq!(extract_clues(task).level(task),
            DirectionLevel::Unknown);
    }
}
