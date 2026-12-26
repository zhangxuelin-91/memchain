//! Cairn 式 fact-intent 黑板（0.5.0）：事实不可变只追加、
//! 意图引用事实并行探索、提示挂意图、矛盾意图淘汰、主裁决。
//! 模型产出用行协议：FACT: / INTENT[refs]: / HINT: / ELIMINATE:

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fact { pub id: usize, pub text: String, pub source: String }
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Intent { pub id: usize, pub text: String, pub refs: Vec<usize>, pub source: String, pub eliminated: Option<String> }
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hint { pub text: String, pub source: String }

#[derive(Debug, Default, Clone)]
pub struct Blackboard { pub facts: Vec<Fact>, pub intents: Vec<Intent>, pub hints: Vec<Hint> }

impl Blackboard {
    pub fn new(task: &str) -> Self {
        let mut b = Self::default();
        b.add_fact(task.trim(), "origin");
        b
    }
    pub fn add_fact(&mut self, text: &str, source: &str) -> usize {
        let t = text.trim();
        if let Some(f) = self.facts.iter().find(|f| f.text == t) { return f.id; }
        let id = self.facts.len();
        self.facts.push(Fact { id, text: t.to_string(), source: source.to_string() });
        id
    }
    pub fn add_intent(&mut self, text: &str, refs: Vec<usize>, source: &str) -> usize {
        let t = text.trim();
        if let Some(i) = self.intents.iter().find(|i| i.text == t && i.eliminated.is_none()) { return i.id; }
        // 意图必须引用已存在事实；无引用默认挂 origin F0
        let refs: Vec<usize> = refs.into_iter().filter(|r| *r < self.facts.len()).collect();
        let refs = if refs.is_empty() { vec![0] } else { refs };
        let id = self.intents.len();
        self.intents.push(Intent { id, text: t.to_string(), refs, source: source.to_string(), eliminated: None });
        id
    }
    pub fn eliminate(&mut self, id: usize, reason: &str) {
        if let Some(i) = self.intents.get_mut(id) {
            if i.eliminated.is_none() { i.eliminated = Some(reason.trim().to_string()); }
        }
    }
    /// 解析一路产出行协议，返回新增计数。矛盾淘汰：ELIMINATE I<id>: 原因；
    /// FACT 中「否定 I<id>」也淘汰对应意图。
    pub fn ingest(&mut self, text: &str, source: &str) -> (usize, usize) {
        let (mut nf, mut ni) = (0, 0);
        for line in text.lines() {
            let l = line.trim().trim_start_matches(['-', '*', ' ']);
            if let Some(rest) = strip_prefix_ci(l, &["FACT:", "事实：", "事实:"]) {
                let before = self.facts.len();
                self.add_fact(rest, source);
                if self.facts.len() > before { nf += 1; }
                if let Some(id) = parse_ref(rest, 'I') {
                    if rest.contains("否定") || rest.contains("排除") || rest.contains("矛盾") {
                        self.eliminate(id, rest);
                    }
                }
            } else if let Some(rest) = strip_prefix_ci(l, &["INTENT", "意图"]) {
                let (refs, body) = parse_intent_line(rest);
                if !body.is_empty() {
                    let before = self.intents.len();
                    self.add_intent(&body, refs, source);
                    if self.intents.len() > before { ni += 1; }
                }
            } else if let Some(rest) = strip_prefix_ci(l, &["HINT:", "提示：", "提示:"]) {
                self.hints.push(Hint { text: rest.trim().to_string(), source: source.to_string() });
            } else if let Some(rest) = strip_prefix_ci(l, &["ELIMINATE", "淘汰"]) {
                if let Some(id) = parse_ref(rest, 'I') {
                    self.eliminate(id, rest);
                }
            }
        }
        (nf, ni)
    }
    pub fn alive_intents(&self) -> Vec<&Intent> {
        self.intents.iter().filter(|i| i.eliminated.is_none()).collect()
    }
    pub fn render(&self) -> String {
        let mut s = String::from("【黑板 fact-intent】\n事实（不可变，只追加）：\n");
        for f in &self.facts { s.push_str(&format!("F{} [{}] {}\n", f.id, f.source, f.text)); }
        s.push_str("意图（引用事实，并行探索）：\n");
        for i in &self.intents {
            let refs = i.refs.iter().map(|r| format!("F{r}")).collect::<Vec<_>>().join(",");
            match &i.eliminated {
                Some(r) => s.push_str(&format!("I{} [{}→{}] {}（已淘汰：{}）\n", i.id, i.source, refs, i.text, r)),
                None => s.push_str(&format!("I{} [{}→{}] {}\n", i.id, i.source, refs, i.text)),
            }
        }
        if !self.hints.is_empty() {
            s.push_str("提示：\n");
            for h in &self.hints { s.push_str(&format!("- [{}] {}\n", h.source, h.text)); }
        }
        s
    }
}

fn strip_prefix_ci<'a>(l: &'a str, prefixes: &[&str]) -> Option<&'a str> {
    for p in prefixes {
        if l.get(..p.len()).map_or(false, |h| h.eq_ignore_ascii_case(p)) {
            return Some(l[p.len()..].trim_start_matches([':', '：', ' ']));
        }
    }
    None
}
fn parse_ref(s: &str, kind: char) -> Option<usize> {
    let bytes: Vec<char> = s.chars().collect();
    for w in bytes.windows(2) {
        if w[0] == kind && w[1].is_ascii_digit() {
            let start = s.find(kind)?;
            let num: String = s[start + kind.len_utf8()..].chars().take_while(|c| c.is_ascii_digit()).collect();
            return num.parse().ok();
        }
    }
    None
}
fn parse_intent_line(rest: &str) -> (Vec<usize>, String) {
    // INTENT[F0,F2]: text 或 INTENT: text
    let rest = rest.trim();
    if let Some(stripped) = rest.strip_prefix('[') {
        if let Some(end) = stripped.find(']') {
            let refs = stripped[..end].split(',')
                .filter_map(|p| parse_ref(p.trim(), 'F')).collect();
            let body = stripped[end + 1..].trim_start_matches([':', '：', ' ']).to_string();
            return (refs, body);
        }
    }
    (vec![], rest.trim_start_matches([':', '：', ' ']).to_string())
}

pub const BOARD_PROTOCOL: &str = "黑板协议（fact-intent，精准定位思路不乱搞）：产出末尾逐行写 FACT: 已实测确认的事实（带证据）；INTENT[F编号]: 下一步探索意图（必须引用支撑它的事实）；HINT: 提示；ELIMINATE I编号: 淘汰理由。事实不可改只能追加，意图与事实矛盾即淘汰，只沿存活意图推进。";

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn board_flow() {
        let mut b = Blackboard::new("解 vmshare");
        b.ingest("FACT: zip 内含 chall.py\nINTENT[F0,F1]: 分析 chall.py 变换\nHINT: 先看常量表", "副1");
        assert_eq!(b.facts.len(), 2);
        assert_eq!(b.intents[0].refs, vec![0, 1]);
        b.ingest("FACT: 否定 I0，变换是诱饵\nELIMINATE I0: 与实测矛盾", "副2");
        assert!(b.alive_intents().is_empty());
        assert!(b.render().contains("已淘汰"));
        // 无引用意图挂 origin、重复事实去重
        b.add_intent("新方向", vec![99], "主");
        assert_eq!(b.intents[1].refs, vec![0]);
        b.add_fact("zip 内含 chall.py", "x");
        assert_eq!(b.facts.len(), 3);
    }
}
