//! 记忆节点提炼：sidecar `extractNodes` 纯逻辑迁移（不碰 DB）。
//!
//! 口径与 sidecar 现行逐项对齐：
//! - 消息文本 trim 后 JS 长度 < 8、闲聊整句、或 norm 与已有节点
//!   正文相同 → 跳过；
//! - [`summarize_node`] 总结后与已有正文近重复 → 跳过，
//!   但突破节点不去重（近重复判定绕过；norm 完全相同仍在
//!   上一步被跳过，与 sidecar 一致）；
//! - 语义键 keys：同义词表命中（`SYN_GROUPS` 成员、长词优先、
//!   同长按在原文中首次出现位置）+ 高频词（分词长度 > 1 计数，
//!   剔除含停用字的词与已被同义词覆盖的词，频次优先、同频按
//!   首次出现位置），合计取 5；
//! - tags：突破标记 + 决策词（固定词表按表序）+ keys，去重取 4；
//! - kind：突破 → `TAG 突破点`，score >= 55 → `TAG 关键点`，
//!   其余 `RAG 语义点`；layer 恒 `L1`（SLC 重分层归调用方）；
//! - 父链：新节点依次挂上一新节点，`parent_index` 为上一新节点
//!   在返回数组中的下标，首个新节点为 -1（表示用调用方传入的
//!   parentId）；节点 id 由调用方生成，本模块不回 id；
//! - 本批新节点正文立即并入已有集合，后续消息同口径去重。

use std::collections::HashSet;

use crate::query::SYN_GROUPS;
use crate::priority::{priority_of, worth_remembering};
use crate::text::{is_chatter, near_dup, norm_text, summarize_node, tokenize, STOP};
use crate::{js_len, js_trim};

/// 提炼输入的一条消息（sidecar messages 行的 role/text/created）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractMessage {
    pub role: String,
    pub text: String,
    /// 消息创建时间（毫秒）；0 表示缺失，用调用方传入的兜底时间。
    pub created: i64,
}

/// 提炼出的一个记忆节点（无 id/session/parent id，见模块说明）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedNode {
    pub title: String,
    pub body: String,
    pub kind: String,
    pub tags: Vec<String>,
    pub sem_keys: Vec<String>,
    pub score: i64,
    /// 优先级 P0/P1/P2（P3 已被提炼门过滤，不建节点）。
    pub priority: String,
    /// 恒为 `L1`（与 sidecar 建节点时一致，重分层归调用方）。
    pub layer: String,
    /// 上一新节点在返回数组中的下标；-1 表示挂调用方的 parentId。
    pub parent_index: i64,
    pub created: i64,
}

/// 决策词表（sidecar extractNodes 内固定顺序，tags 组成）。
const DECISION_WORDS: &[&str] = &[
    "决定", "目标", "重要", "记住", "方案", "结论", "问题", "修复", "完成", "计划",
];

/// 语义键生成：同义词命中 + 高频词，取 5（口径见模块说明）。
/// 语义键生成（公开口径）：手动建节点/语义修改后重生成，
/// 旧正文的键不残留召回。
pub fn extract_sem_keys(text: &str) -> Vec<String> {
    extract_keys(text)
}

/// 实体键：项目/计划名、负责人名、书名号/引号内专名。
/// 旧版键全是决定/预算等泛化词，图邻居与 intent 关联
/// 在真实提炼数据上建不起来（探针实测）。
pub(crate) fn entity_keys(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let push = |s: &str, out: &mut Vec<String>| {
        let s = s.trim();
        if js_len(s) >= 2 && js_len(s) <= 16 && !out.iter().any(|x| x == s) {
            out.push(s.to_string());
        }
    };
    let is_han = |c: char| '\u{4e00}' <= c && c <= '\u{9fff}';
    for (open, close) in [('《','》'),('“','”'),('「','」')] {
        let mut rest = text;
        while let Some(i) = rest.find(open) {
            let after = &rest[i + open.len_utf8()..];
            if let Some(j) = after.find(close) {
                // 长书名截到 12 字仍可作键，整条丢弃则关联全断
                let name: String = after[..j].chars().take(12).collect();
                push(&name, &mut out);
                rest = &after[j + close.len_utf8()..];
            } else { break; }
        }
    }
    // 项目类专名：后缀前取至多 6 个汉字，再剥掉动词前缀。
    // 旧版只取 4 字且不剥动词：「推进青岚计划」截成
    // 「推进青岚计划」、「智能体协同系统」截成「能体协同系统」，
    // 与别处干净的专名对不上，图邻居/intent 关联建不起来。
    const VERB_PREFIX: &[&str] = &[
        "推进", "启动", "完成", "负责", "参与", "加入", "开展", "实施",
        "建设", "打造", "围绕", "关于", "针对", "通过", "使用", "采用",
        "决定", "确定", "制定", "发布", "上线", "交付", "验收", "联调",
        "测试", "开发", "设计", "优化", "升级", "迁移", "重构", "新建",
        "创建", "建立", "成立", "组建", "申报", "申请", "参加", "主持",
        "牵头", "协助", "配合", "支持", "确保", "实现", "达成", "获得",
        "担任", "出任", "举行", "举办", "召开", "组织", "策划", "筹备",
        "安排", "部署", "落实", "执行", "学习", "研究", "分析", "讨论",
        "确认", "记录", "整理", "汇总", "检查", "排查", "修复", "解决",
        "处理", "跟进", "对接", "协调", "沟通", "汇报", "介绍", "说明",
        "展示", "演示", "讲解", "培训", "指导", "带领", "率领",
        "取消", "停止", "暂停", "终止", "撤销", "废除", "恢复", "重启",
        "重新", "再次", "正式", "全面", "深入", "持续", "加快", "开启",
        "关闭", "团队", "我们", "大家", "项目组", "课题组", "工作组",
        "决定把", "决定将", "计划把", "准备", "打算", "希望", "要求",
    ];
    let chars: Vec<char> = text.chars().collect();
    for suf in ["计划","项目","系统","平台","工程","课题","方案"] {
        let sc: Vec<char> = suf.chars().collect();
        for i in 0..chars.len().saturating_sub(sc.len()) {
            if chars[i..i+sc.len()] == sc[..] {
                // 先宽扫（至多 14 字）再剥动词、最后才截长：
                // 旧版先截 6 字再剥，「决定推进青岚计划」截出
                // 动词残头「定推进…」、长专名截成残头，长专名
                // 与别处干净专名永远对不上（审计 0.4.12）
                let mut start = i;
                while start > 0 && i - start < 14
                    && is_han(chars[start-1])
                    && !"是为的了和与在把被让给对从到将已就都也还又".contains(chars[start-1]) {
                    start -= 1;
                }
                if i > start {
                    let mut name: String = chars[start..i+sc.len()].iter().collect();
                    loop {
                        // 前缀动词/主体逐层剥（取消/停止/暂停/重新…）
                        if let Some(n) = VERB_PREFIX.iter()
                            .find(|v| name.starts_with(**v)
                                && js_len(&name) > js_len(v) + 2)
                            .map(|v| name[v.len()..].to_string())
                        {
                            name = n;
                            continue;
                        }
                        // 动词在中间（团队决定推进青岚计划的残段）：
                        // 切到动词之后再剥，不带残头
                        let head_len = js_len(&name) - sc.len();
                        let mut cut: Option<String> = None;
                        for v in VERB_PREFIX {
                            if let Some(pos) = name.find(v) {
                                let pos_chars = name[..pos].chars().count();
                                if pos_chars > 0 && pos_chars < head_len
                                    && js_len(&name[pos..]) > js_len(v) + 2 {
                                    cut = Some(name[pos..].to_string());
                                    break;
                                }
                            }
                        }
                        match cut {
                            Some(n) => name = n,
                            None => break,
                        }
                    }
                    if js_len(&name) > sc.len() {
                        // 超长专名保留尾部 16 字（后缀完整、跨处同截）
                        let name = if js_len(&name) > 16 {
                            name.chars().skip(js_len(&name) - 16).collect::<String>()
                        } else { name };
                        // 决定方案/确认计划这类动词+后缀不是专名
                        let stem = name.strip_suffix(suf).unwrap_or(&name);
                        if !VERB_PREFIX.contains(&stem)
                            && !["决定", "确认", "初步", "最终", "具体", "相关", "整体", "全面"]
                                .contains(&stem)
                        {
                            push(&name, &mut out);
                            // 词干变体：青岚课题/青岚计划靠词干关联
                            if js_len(stem) >= 2 {
                                push(stem, &mut out);
                            }
                        }
                    }
                }
            }
        }
    }
    // 人名：负责人是/为/：多处都收；「由X负责」「X负责」里
    // X 只取真名——旧版由后取满 4 字，「由陈晓峰负责」截成
    // 「陈晓峰负」，与别处「陈晓峰」永远对不上。
    let clean_person = |raw: &str| -> String {
        crate::text::clean_person_name(raw).unwrap_or_default()
    };
    // 负责人X（无是/为）也认：「负责人陈晓峰，预算…」
    for marker in ["负责人", "主理人", "牵头人"] {
        let mut rest = text;
        while let Some(i) = rest.find(marker) {
            let after = &rest[i+marker.len()..];
            let after = ["改为", "改成", "换成", "是", "为", "：", ":"]
                .iter()
                .find_map(|p| after.strip_prefix(p))
                .unwrap_or(after);
            push(&clean_person(after), &mut out);
            rest = &rest[i+marker.len()..];
        }
    }
    // 「由X负责」与句首「X负责」：4 字名/老师尾巴同口径清洗
    for (i, _) in text.match_indices("负责") {
        let before: String = text[..i].chars().rev()
            .take_while(|c| is_han(*c)).take(10).collect::<String>()
            .chars().rev().collect();
        const NOT_PERSON: &[&str] = &[
            "项目", "计划", "系统", "平台", "工程", "团队", "部门",
            "公司", "学校", "学院", "小组", "成员", "老师", "学生",
            "大家", "我们", "他们", "自己", "相关", "具体", "主要",
            "全面", "整体", "统一", "共同", "分别", "各自", "已经",
            "正在", "需要", "可以", "应该", "必须", "负责人", "责任",
            "工作", "任务", "事项", "业务", "运营", "维护", "管理",
        ];
        if let Some(name) = crate::text::person_from_before(&before) {
            if !NOT_PERSON.contains(&name.as_str()) {
                push(&name, &mut out);
            }
        }
    }
    // 「X老师」称呼：剥尾巴取真名（张林老师确认→张林），
    // 指导老师/任课老师等泛称不取
    for (i, _) in text.match_indices("老师") {
        let before: String = text[..i].chars().rev()
            .take_while(|c| is_han(*c)).take(10).collect::<String>()
            .chars().rev().collect();
        let mut seg = before.as_str();
        for pre in ["负责人是", "负责人", "指导", "任课", "班主任", "辅导员",
                    "带队", "值班", "授课", "各位", "所有", "全体", "会议",
                    "团队", "决定", "确认", "请", "让", "由", "是", "为"] {
            if let Some(rest) = seg.strip_prefix(pre) {
                seg = rest;
            }
        }
        if (2..=4).contains(&js_len(seg)) {
            if let Some(name) = crate::text::clean_person_name(seg) {
                push(&name, &mut out);
            }
        }
    }
    // Latin 专名：MemChain/DeepSeek/GPT4/Tauri 项目等。
    // 大写开头/驼峰/全大写/字母数字混合，或紧贴中文专名后缀；
    // 常见英文虚词不入。原形+小写变体双收，跨大小写可关联。
    {
        const COMMON: &[&str] = &[
            "the", "this", "that", "with", "from", "for", "and", "but", "not",
            "you", "your", "we", "our", "they", "its", "in", "on", "at", "to",
            "of", "an", "is", "are", "was", "were", "be", "been", "if", "when",
            "what", "how", "why", "who", "can", "could", "should", "would",
            "will", "may", "might", "do", "does", "did", "have", "has", "had",
            "get", "got", "make", "made", "use", "using", "used", "via", "per",
            "monday", "tuesday", "wednesday", "thursday", "friday", "saturday",
            "sunday", "january", "february", "march", "april", "may", "june",
            "july", "august", "september", "october", "november", "december",
        ];
        let chars: Vec<char> = text.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            if !chars[i].is_ascii_alphabetic() {
                i += 1;
                continue;
            }
            let start = i;
            while i < chars.len()
                && (chars[i].is_ascii_alphanumeric() || matches!(chars[i], '-' | '_'))
            {
                i += 1;
            }
            let tok: String = chars[start..i].iter().collect();
            let tok = tok.trim_end_matches(['-', '_']);
            // 版本号整键：v0.4.16 不拆成 v0 碎键
            if tok.len() >= 2
                && (tok.starts_with('v') || tok.starts_with('V'))
                && tok[1..].chars().all(|c| c.is_ascii_digit())
                && chars.get(i) == Some(&'.')
                && chars.get(i + 1).map_or(false, |c| c.is_ascii_digit())
            {
                let mut j = i;
                while j < chars.len()
                    && (chars[j].is_ascii_digit() || chars[j] == '.')
                {
                    j += 1;
                }
                let version: String = chars[start..j].iter().collect();
                push(version.trim_end_matches('.'), &mut out);
                i = j;
                continue;
            }
            if tok.chars().count() < 2 || COMMON.contains(&tok.to_lowercase().as_str()) {
                continue;
            }
            let suffix: String = chars[i..].iter().take(2).collect();
            let han_suffix = ["项目", "计划", "系统", "平台", "工程", "课题",
                              "方案", "模型", "框架", "工具", "应用", "软件"]
                .contains(&suffix.as_str());
            let proper = tok.chars().next().map_or(false, |c| c.is_ascii_uppercase())
                || tok.chars().skip(1).any(|c| c.is_ascii_uppercase())
                || (tok.chars().any(|c| c.is_ascii_digit())
                    && tok.chars().any(|c| c.is_ascii_alphabetic())
                    && tok.chars().count() >= 3)
                || (han_suffix && tok.chars().count() >= 3);
            if proper {
                push(tok, &mut out);
                push(&tok.to_lowercase(), &mut out);
                if han_suffix {
                    push(&format!("{tok}{suffix}"), &mut out);
                }
            }
        }
    }
    out
}

fn extract_keys(text: &str) -> Vec<String> {
    // 高频词计数：保首次出现序（JS Object.entries 对非整数键的
    // 插入序 + 稳定排序；同频同位置时以此定序，不随机）
    let mut freq: Vec<(String, usize)> = Vec::new();
    for t in tokenize(text) {
        if js_len(&t) > 1 {
            match freq.iter_mut().find(|(k, _)| *k == t) {
                Some(entry) => entry.1 += 1,
                None => freq.push((t, 1)),
            }
        }
    }
    // 同义词表命中：去重后长词优先、同长按首次出现位置
    let mut known: Vec<String> = Vec::new();
    for w in SYN_GROUPS.iter().flat_map(|g| g.iter()) {
        if js_len(w) >= 2 && text.contains(w) && !known.iter().any(|k| k == w) {
            known.push(w.to_string());
        }
    }
    known.sort_by(|a, b| {
        js_len(b)
            .cmp(&js_len(a))
            .then_with(|| text.find(a.as_str()).cmp(&text.find(b.as_str())))
    });
    // 高频词：剔除含停用字、已被同义词/实体覆盖的，以及跨词
    // 边界的垃圾二元组（人陈=负责人|陈晓峰、认青=确认|青岚，
    // 审计 0.4.12）；频次优先、同频按首次出现位置
    let entities = entity_keys(text);
    // 动词词界也算边界：止推=停止|推进、停后=暂停|后续
    const VERB_WORDS: &[&str] = &[
        "取消", "停止", "暂停", "推进", "确认", "负责", "安排", "后续",
        "决定", "完成", "记录", "整理", "汇总", "检查", "处理", "跟进",
        "启动", "开展", "实施", "建设", "发布", "上线", "交付", "验收",
        "联调", "测试", "开发", "设计", "优化", "升级", "迁移", "重构",
        "重新", "再次", "正式", "全面", "继续", "开始", "结束", "进行",
    ];
    let verb_spans: Vec<(usize, usize)> = VERB_WORDS
        .iter()
        .flat_map(|w| {
            text.match_indices(w)
                .map(|(at, _)| (at, at + w.len()))
                .collect::<Vec<_>>()
        })
        .collect();
    let spans: Vec<(usize, usize)> = known
        .iter()
        .chain(entities.iter())
        .flat_map(|w| {
            text.match_indices(w.as_str())
                .map(|(at, _)| (at, at + w.len()))
                .collect::<Vec<_>>()
        })
        .collect();
    let garbage_gram = |t: &str| -> bool {
        if known.iter().chain(entities.iter()).any(|w| w.contains(t)) {
            return true; // 已被整词覆盖，二元组冗余
        }
        let occ: Vec<usize> = text.match_indices(t).map(|(at, _)| at).collect();
        if occ.is_empty() {
            // 中文二元组在原文不存在 = 跨标点拼接（排，负→排负）
            return t.chars().all(|c| ('\u{4e00}'..='\u{9fff}').contains(&c));
        }
        // 每次出现都跨实体/已知词边界 = 拼接垃圾
        occ.iter().all(|&at| {
            let end = at + t.len();
            spans.iter().chain(verb_spans.iter()).any(|&(s, e)| {
                (at < s && s < end) || (at < e && e < end)
            })
        })
    };
    const EN_STOP: &[&str] = &[
        "the", "this", "that", "with", "from", "for", "and", "but", "not",
        "you", "your", "our", "they", "its", "are", "was", "were", "been",
        "when", "what", "how", "why", "who", "can", "could", "should",
        "would", "will", "have", "has", "had", "using", "used",
    ];
    let mut grams: Vec<(String, usize)> = freq
        .into_iter()
        .filter(|(t, _)| {
            // 版本号碎键（v0/0416 纯数字）不入语义键
            let version_fragment = t.chars().all(|c| c.is_ascii_digit())
                || (t.len() >= 2
                    && (t.starts_with('v') || t.starts_with('V'))
                    && t[1..].chars().all(|c| c.is_ascii_digit()));
            !version_fragment
                && !t.chars().any(|c| STOP.contains(c))
                && !EN_STOP.contains(&t.as_str())
                && !garbage_gram(t)
        })
        .collect();
    grams.sort_by(|a, b| {
        b.1.cmp(&a.1)
            .then_with(|| text.find(a.0.as_str()).cmp(&text.find(b.0.as_str())))
    });
    // 实体变体（词干/小写形）排在属性键之后：变体是关联兜底，
    // 不许挤掉预算/负责人等属性键的名额
    let is_variant = |e: &String| {
        entities.iter().any(|o| {
            if o == e {
                return false;
            }
            // Latin 基名（Tauri）是主形，Tauri框架/小写形是变体；
            // 汉字词干（青岚）是变体，全称（青岚计划）是主形
            if e.is_ascii() && o.starts_with(e.as_str()) && !o.is_ascii() {
                return false;
            }
            if !e.is_ascii() && o.is_ascii() && e.starts_with(o.as_str()) {
                return true;
            }
            (o.starts_with(e.as_str()) && !e.is_ascii())
                || (o.to_lowercase() == e.to_lowercase()
                    && o.chars().any(|c| c.is_ascii_uppercase())
                    && !e.chars().any(|c| c.is_ascii_uppercase()))
        })
    };
    let primary: Vec<String> =
        entities.iter().filter(|e| !is_variant(e)).cloned().collect();
    let variants: Vec<String> =
        entities.iter().filter(|e| is_variant(e)).cloned().collect();
    // 分桶配额（上限 8）：实体 ≤4 且保人名+项目、属性键 ≤3、
    // 高频词/变体填余。旧版实体全占位，多项目文本把预算等
    // 属性键挤出（审计 0.4.17）。
    let is_person_like = |e: &String| {
        (2..=4).contains(&js_len(e))
            && e.chars().all(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
            && !["计划", "项目", "系统", "平台", "工程", "课题", "方案"]
                .iter()
                .any(|suf| e.ends_with(suf))
            && crate::text::clean_person_name(e).as_deref() == Some(e.as_str())
    };
    let mut entity_bucket: Vec<String> = Vec::new();
    // 先保一个项目类 + 一个人名，再按原序补到 4
    if let Some(proj) = primary.iter().find(|e| !is_person_like(e)) {
        entity_bucket.push(proj.clone());
    }
    if let Some(person) = primary.iter().find(|e| is_person_like(e)) {
        if !entity_bucket.contains(person) {
            entity_bucket.push(person.clone());
        }
    }
    for e in &primary {
        if entity_bucket.len() >= 4 {
            break;
        }
        if !entity_bucket.contains(e) {
            entity_bucket.push(e.clone());
        }
    }
    let mut keys: Vec<String> = Vec::new();
    let push_key = |k: &String, keys: &mut Vec<String>| {
        if keys.len() < 8 && !keys.contains(k) {
            keys.push(k.clone());
        }
    };
    for k in &entity_bucket {
        push_key(k, &mut keys);
    }
    let known_quota = if entity_bucket.len() <= 2 { 4 } else { 3 };
    // 属性键优先于泛化同义词（决定/确认不许挤掉预算）
    const ATTR_PRIORITY: &[&str] = &[
        "预算", "负责人", "截止日期", "会议地点", "地点", "目标人数", "人数",
        "核心技术", "风险等级", "验收标准", "合作单位", "里程碑", "价格",
        "经费额度", "经费", "费用", "时间", "日期", "电话", "邮箱", "规模",
    ];
    let mut known_sorted: Vec<&String> = known.iter().collect();
    known_sorted.sort_by_key(|k| {
        ATTR_PRIORITY
            .iter()
            .position(|a| *a == k.as_str())
            .unwrap_or(ATTR_PRIORITY.len())
    });
    for k in known_sorted.iter().take(known_quota) {
        push_key(k, &mut keys);
    }
    for (t, _) in &grams {
        if keys.len() >= 7 {
            break;
        }
        push_key(t, &mut keys);
    }
    for k in variants.iter().chain(primary.iter()).chain(known.iter()) {
        push_key(k, &mut keys);
    }
    keys
}

/// 属性-值句：带主体或已知属性的属性-值对句子是事实载体，
/// 总结 Top3 装不下时残差必须收（审计：长回答里的时间/地点/
/// 过敏原等属性值句被截断丢失）。问句/草案/假设对不收。
fn has_attr_value_sentence(sent: &str) -> bool {
    crate::doc::extract_pairs(sent).iter().any(|pair| {
        !pair.tentative
            && (!pair.subject.is_empty()
                || crate::query::in_syn_table(&pair.attr)
                || ["时间", "日期", "生日", "电话", "地址", "地点", "会议地点",
                    "负责人", "过敏原", "血型", "邮箱", "账号"]
                    .contains(&pair.attr.as_str())
                || pair.value.chars().any(|c| c.is_ascii_digit()))
    })
}

/// 把一批会话消息提炼为记忆节点（sidecar `extractNodes` 纯逻辑）。
///
/// `existing_bodies` 为该会话已有节点正文（去重基准）；
/// `fallback_created_ms` 为消息 created 缺失（0）时的兜底时间
/// （sidecar `m.created || Date.now()`）。
pub fn extract_nodes(
    messages: &[ExtractMessage],
    existing_bodies: &[String],
    fallback_created_ms: i64,
) -> Vec<ExtractedNode> {
    extract_nodes_suppressed(messages, existing_bodies, fallback_created_ms, &HashSet::new(), &[])
}

/// 墓碑哈希：原总结/被删句 norm 后的 FNV-1a 64（只存哈希，
/// 不存原文）。编辑/删除时记，提炼时跳过，防删掉的记忆
/// 被全量重提炼复活（审计 0.4.12）。
pub fn tombstone_hash(text: &str) -> String {
    let norm = norm_text(text);
    let mut h: u64 = 0xcbf29ce484222325;
    for b in norm.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

/// 同主题近义抑制：新正文与已有正文 token 包含度 ≥0.55
/// 且 Jaccard ≥0.30 判复述。守卫：双方数字串集合互有
/// 独有（值更新）或实体集互有独有（换人/换项目）时
/// 不抑制——那是新事实不是复述。
pub fn same_topic_suppress(old: &str, new: &str) -> bool {
    let toks = |t: &str| -> HashSet<String> {
        tokenize(t).into_iter().filter(|x| js_len(x) > 1).collect()
    };
    let (a, b) = (toks(old), toks(new));
    if a.len() < 4 || b.len() < 4 {
        return false;
    }
    let inter = a.iter().filter(|x| b.contains(*x)).count();
    let containment = inter as f64 / a.len().min(b.len()) as f64;
    let jaccard = inter as f64 / (a.len() + b.len() - inter) as f64;
    // 短复述句（收到，预算已改为四千元）对长更正句
    // Jaccard 天然低：包含度 ≥0.65 时放宽 Jaccard。
    if !((containment >= 0.55 && jaccard >= 0.30)
        || (containment >= 0.65 && jaccard >= 0.15))
    {
        return false;
    }
    // 数字值守卫：中文数字串/阿拉伯数字互有独有 = 值变了
    let nums = |t: &str| -> HashSet<String> {
        let mut out = HashSet::new();
        let chars: Vec<char> = t.chars().collect();
        let mut i = 0;
        while i < chars.len() {
            let is_num = chars[i].is_ascii_digit()
                || "零一二三四五六七八九十百千万亿两".contains(chars[i]);
            if is_num {
                let start = i;
                while i < chars.len()
                    && (chars[i].is_ascii_digit()
                        || chars[i] == '.'
                        || "零一二三四五六七八九十百千万亿两".contains(chars[i]))
                {
                    i += 1;
                }
                if i - start >= 2 {
                    out.insert(chars[start..i].iter().collect::<String>());
                }
            } else {
                i += 1;
            }
        }
        out
    };
    let (na, nb) = (nums(old), nums(new));
    if !na.is_empty() && !nb.is_empty()
        && na.iter().any(|x| !nb.contains(x))
        && nb.iter().any(|x| !na.contains(x))
    {
        return false;
    }
    // 实体守卫：专名互有独有 = 换了人/项目/地点
    let ea: HashSet<String> = entity_keys(old).into_iter().collect();
    let eb: HashSet<String> = entity_keys(new).into_iter().collect();
    if ea.iter().any(|x| !eb.contains(x))
        && eb.iter().any(|x| !ea.contains(x))
    {
        return false;
    }
    true
}

/// 带抑制的提炼：`suppressed_hashes` 为墓碑哈希集（原总结/
/// 被删句），`wrong_bodies` 为记错本 wrong 原文（并入去重
/// 基准，近重复也抑制）。更正句消息的总结不含被否定旧句，
/// 不会被误杀。
pub fn extract_nodes_suppressed(
    messages: &[ExtractMessage],
    existing_bodies: &[String],
    fallback_created_ms: i64,
    suppressed_hashes: &HashSet<String>,
    wrong_bodies: &[String],
) -> Vec<ExtractedNode> {
    let mut existing_norm: HashSet<String> = existing_bodies.iter().map(|b| norm_text(b)).collect();
    existing_norm.extend(wrong_bodies.iter().map(|b| norm_text(b)));
    let mut bodies: Vec<String> = existing_bodies.to_vec();
    bodies.extend(wrong_bodies.iter().cloned());
    let mut made: Vec<ExtractedNode> = Vec::new();
    for m in messages {
        let text = js_trim(&m.text);
        // 短句先判强信号：截止周五/待办交表/还没交表这类极短
        // 待办不许被长度门一刀切（审计：待办提炼 0 节点）；
        // 纯提问仍由 worth_remembering 拦截。
        if is_chatter(text) || existing_norm.contains(&norm_text(text)) {
            continue;
        }
        if js_len(text) < 8 && !crate::priority::has_strong_signal(text) {
            continue;
        }
        if suppressed_hashes.contains(&tombstone_hash(text)) {
            continue; // 墓碑：删过/改掉的原文不复活
        }
        // 墓碑只剔命中句、其余走残差提炼：一句被删不许杀
        // 全消息的其它事实（审计 0.4.17）
        let filtered_text: String;
        let text: &str = if !suppressed_hashes.is_empty() {
            let sents = crate::text::split_sentences(text);
            if sents
                .iter()
                .any(|sent| suppressed_hashes.contains(&tombstone_hash(sent)))
            {
                let kept: Vec<&str> = sents
                    .iter()
                    .map(|sent| sent.as_str())
                    .filter(|sent| !suppressed_hashes.contains(&tombstone_hash(sent)))
                    .collect();
                if kept.is_empty() {
                    continue;
                }
                filtered_text = kept.concat();
                &filtered_text
            } else {
                text
            }
        } else {
            text
        };
        let sum = summarize_node(text, &m.role);
        if suppressed_hashes.contains(&tombstone_hash(&sum.body)) {
            continue; // 总结整条命中墓碑
        }
        // 提炼门：废话/低价值闲谈不建节点（原文留在对话里，
        // 不进记忆/轨迹、不占上下文预算）
        if !worth_remembering(text, &m.role, sum.score, sum.breakthrough) {
            continue;
        }
        // 一条消息不只 1 节点 3 句：总结没装下的强信号句拆
        // 残差节点，事实不因 Top3 截断丢失（审计缺陷 2）。
        // 残差收强信号/更正/属性-值句，普通句仍只进总结，
        // 防长回答节点爆炸；精简口径（2026-12-25）：单消息
        // 总结 + 至多 3 残差，封顶按重要性取舍（更正 >
        // 属性-值 > 强信号，同级分高者先），原文仍在对话里。
        let mut candidates = vec![sum];
        // 残差候选先全收再按重要性选：封顶时丢普通句，
        // 不按出现顺序把后面的更正/属性值事实截掉
        let mut residual: Vec<(usize, i64, usize, String)> = Vec::new();
        for (idx, sent) in crate::text::informative_sentences(text).into_iter().enumerate() {
            // head 误杀守卫：与总结句同前 20 字模板但尾巴不同
            // 是新事实，只整句已在总结里（或头尾都在）才跳过
            let head: String = sent.chars().take(20).collect();
            let tail: String = {
                let cs: Vec<char> = sent.chars().collect();
                cs[cs.len().saturating_sub(20)..].iter().collect()
            };
            if candidates[0].body.contains(&sent)
                || (candidates[0].body.contains(&head)
                    && candidates[0].body.contains(&tail))
            {
                continue;
            }
            let rank = if crate::text::is_correction_sentence(&sent) {
                0
            } else if has_attr_value_sentence(&sent) {
                1
            } else if crate::priority::has_strong_signal(&sent) {
                2
            } else {
                continue;
            };
            let sent_score = summarize_node(&sent, &m.role).score;
            residual.push((rank, sent_score, idx, sent));
        }
        residual.sort_by(|a, b| {
            a.0.cmp(&b.0).then(b.1.cmp(&a.1)).then(a.2.cmp(&b.2))
        });
        // 精简封顶：总结 + ≤3 残差节点（旧 12 节点让一条
        // 长答刷屏 TAG 链）。残差句不直接丢：按重要性取
        // 至多 12 句，分组并入 ≤3 个残差节点正文，节点数
        // 精简但多事实不丢（审计封顶丢事实口径保留）。
        residual.truncate(12);
        if !residual.is_empty() {
            let groups = residual.len().min(3);
            let per = residual.len().div_ceil(groups);
            for chunk in residual.chunks(per) {
                let mut ordered: Vec<&(usize, i64, usize, String)> =
                    chunk.iter().collect();
                ordered.sort_by_key(|x| x.2);
                let body: String = ordered
                    .iter()
                    .map(|x| x.3.as_str())
                    .collect::<Vec<_>>()
                    .join("");
                let body: String = body.chars().take(900).collect();
                let first = summarize_node(&ordered[0].3, &m.role);
                candidates.push(crate::text::Summary {
                    title: first.title,
                    body,
                    breakthrough: ordered.iter().any(|x| {
                        summarize_node(&x.3, &m.role).breakthrough
                    }),
                    score: chunk.iter().map(|x| x.1).max().unwrap_or(0),
                });
            }
        }
        // 同主题抑制只跨消息：本消息总结/残差互为同主题
        // 不抑制（残差尾巴新事实会被总结吞掉，审计口径）
        let pre_bodies = bodies.clone();
        for sum in candidates {
            if suppressed_hashes.contains(&tombstone_hash(&sum.body)) {
                continue;
            }
            // 幂等：总结正文已存在（含突破节点）绝不重复建；突破只豁免
            // 近重复模糊判定，不豁免精确重复（每轮全量重提炼防污染）。
            if existing_norm.contains(&norm_text(&sum.body)) {
                continue;
            }
            if !sum.breakthrough && bodies.iter().any(|b| near_dup(b, &sum.body)) {
                continue;
            }
            // 跨消息同主题近义合并/抑制（2026-12-25 精简）：
            // 复述已记决定（助理确认、换说法重复）不新建节点；
            // 更正句、数字值更新、实体冲突绝不抑制（见
            // same_topic_suppress 守卫）。bodies 含本批已建
            // 节点与已有节点，跨消息天然覆盖。
            // 用户更正豁免（新值优先）；助理复述更正不豁免，
            // 与已记更正同主题即抑制，避免一事两节点。
            if !sum.breakthrough
                && !(m.role == "user"
                    && crate::text::is_correction_sentence(&sum.body))
                && pre_bodies.iter().any(|b| same_topic_suppress(b, &sum.body))
            {
                continue;
            }
            // 突破只豁免已有节点去重，不豁免记错本 wrong 抑制
            if sum.breakthrough && wrong_bodies.iter().any(|b| near_dup(b, &sum.body)) {
                continue;
            }
            // 键只来自节点正文：全文键会把被丢弃句的实体挂到
            // 本节点上假命中（审计缺陷 2）
            let keys = extract_keys(&sum.body);
            let mut tags: Vec<String> = Vec::new();
            if sum.breakthrough {
                tags.push("突破".to_string());
            }
            for t in keys.iter().cloned().chain(
                DECISION_WORDS.iter().filter(|w| sum.body.contains(**w)).map(|s| s.to_string()))
            {
                if !tags.contains(&t) {
                    tags.push(t);
                }
            }
            tags.truncate(4);
            let parent_index = if made.is_empty() {
                -1
            } else {
                (made.len() - 1) as i64
            };
            let kind = if sum.breakthrough {
                "TAG 突破点".to_string()
            } else if sum.score >= 55 {
                "TAG 关键点".to_string()
            } else {
                "RAG 语义点".to_string()
            };
            let priority = priority_of(&kind, sum.score, &sum.body).as_str().to_string();
            existing_norm.insert(norm_text(&sum.body));
            bodies.push(sum.body.clone());
            made.push(ExtractedNode {
                title: sum.title.clone(),
                body: sum.body.clone(),
                kind,
                priority,
                tags,
                sem_keys: keys,
                score: sum.score,
                layer: "L1".to_string(),
                parent_index,
                created: if m.created != 0 {
                    m.created
                } else {
                    fallback_created_ms
                },
            });
        }
        existing_norm.insert(norm_text(text));
    }
    made
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(role: &str, text: &str, created: i64) -> ExtractMessage {
        ExtractMessage {
            role: role.to_string(),
            text: text.to_string(),
            created,
        }
    }

    #[test]
    fn breakthrough_node_not_deduped() {
        // 已有正文与新总结近重复，但含突破信号 → 不去重、建突破点
        let existing = vec!["根因终于找到，验证通过，缓存上限问题已解决。".to_string()];
        let nodes = extract_nodes(
            &[msg(
                "user",
                "根因终于找到，验证通过，缓存上限问题已解决。",
                100,
            )],
            &existing,
            999,
        );
        // norm 与已有正文完全相同仍按 sidecar 口径跳过（上一步拦截）
        assert!(nodes.is_empty(), "norm 完全相同应跳过：{nodes:?}");
        // 文本不同但总结近重复 + 突破 → 建节点
        let nodes = extract_nodes(
            &[msg(
                "user",
                "记录一下：根因终于找到，验证通过，缓存上限问题已解决，决定改为分层缓存方案。",
                100,
            )],
            &existing,
            999,
        );
        assert_eq!(nodes.len(), 1, "{nodes:?}");
        assert_eq!(nodes[0].kind, "TAG 突破点");
        assert_eq!(nodes[0].tags.first().map(String::as_str), Some("突破"));
        assert_eq!(nodes[0].layer, "L1");
        assert_eq!(nodes[0].parent_index, -1);
        assert_eq!(nodes[0].created, 100);
    }

    #[test]
    fn reextract_breakthrough_is_idempotent() {
        let text = "先排查了三轮都没有定位。根因终于找到，验证通过，缓存上限问题已解决。后续还要观察一周指标变化并记录结果。";
        let first = extract_nodes(&[msg("user", text, 100)], &[], 999);
        assert_eq!(first.len(), 1, "{first:?}");
        let bodies: Vec<String> = first.iter().map(|n| n.body.clone()).collect();
        for _ in 0..3 {
            assert!(extract_nodes(&[msg("user", text, 100)], &bodies, 999).is_empty());
        }
    }

    #[test]
    fn near_dup_and_existing_norm_skipped() {
        let existing = vec!["青岚计划的预算定为三千五百元，负责人是陈晓峰。".to_string()];
        // 近重复（非突破）：总结与已有正文高度重合 → 跳过
        let nodes = extract_nodes(
            &[msg(
                "user",
                "青岚计划的预算定为三千五百元，负责人是陈晓峰，记一下。",
                100,
            )],
            &existing,
            999,
        );
        assert!(nodes.is_empty(), "近重复应跳过：{nodes:?}");
        // 本批内重复：第一条建、第二条同文跳过
        let text = "雾桥项目的会议地点定在报告厅，目标人数是八十人。";
        let nodes = extract_nodes(&[msg("user", text, 100), msg("user", text, 200)], &[], 999);
        assert_eq!(nodes.len(), 1, "{nodes:?}");
        // 数字不同不是近重复：预算金额不同必须建新节点
        let nodes = extract_nodes(
            &[msg(
                "user",
                "青岚计划的预算定为8200元，负责人是陈晓峰，已经确认记录在案。",
                100,
            )],
            &["青岚计划的预算定为3500元，负责人是陈晓峰，已经确认记录在案。".to_string()],
            999,
        );
        assert_eq!(nodes.len(), 1, "数字不同不去重：{nodes:?}");
    }

    #[test]
    fn chatter_and_short_skipped() {
        let nodes = extract_nodes(
            &[
                msg("user", "好的。", 100),
                msg("assistant", "收到，谢谢！", 200),
                msg("user", "短句", 300),
                msg("user", "  嗯  ", 400),
                msg("user", "没问题。", 500),
            ],
            &[],
            999,
        );
        assert!(nodes.is_empty(), "闲聊/短句不建节点：{nodes:?}");
    }

    #[test]
    fn keys_and_tags_generation() {
        let nodes = extract_nodes(
            &[msg(
                "user",
                "决定青岚计划的预算和经费额度，负责人陈晓峰负责预算确认，截止日期是下周五。目标是本周完成预算表3500元明细确认。",
                100,
            )],
            &[],
            999,
        );
        assert_eq!(nodes.len(), 1, "{nodes:?}");
        let n = &nodes[0];
        // 同义词命中长词优先：经费额度(4) 在 预算/负责人/截止日期(4/3/4) 之前组
        assert!(
            n.sem_keys.contains(&"经费额度".to_string()),
            "keys={:?}",
            n.sem_keys
        );
        assert!(
            n.sem_keys.contains(&"预算".to_string()),
            "keys={:?}",
            n.sem_keys
        );
        assert!(
            n.sem_keys.contains(&"负责人".to_string()),
            "keys={:?}",
            n.sem_keys
        );
        assert!(n.sem_keys.len() <= 8);
        assert!(n.sem_keys.contains(&"青岚计划".to_string()), "实体键优先 keys={:?}", n.sem_keys);
        // keys 不含停用字词（如「的预」「算和」这类二元组被剔除）
        for k in &n.sem_keys {
            assert!(
                !k.chars().any(|c| STOP.contains(c)),
                "key 含停用字：{k} keys={:?}",
                n.sem_keys
            );
        }
        // tags：决策词「决定」在前，合计 ≤4
        assert_eq!(n.tags.first().map(String::as_str), Some("青岚计划"));
        assert!(n.tags.len() <= 4);
        // 长决策文本 score 高 → TAG 关键点
        assert_eq!(n.kind, "TAG 关键点", "score={}", n.score);
        assert!(n.score >= 55);
    }

    #[test]
    fn parent_chain_and_created_fallback() {
        let nodes = extract_nodes(
            &[
                msg(
                    "user",
                    "雾桥项目的会议地点定在报告厅，目标人数是八十人。",
                    0,
                ),
                msg("user", "好的。", 200),
                msg(
                    "assistant",
                    "星野课程的考试安排在周三下午，地点是实验楼三层。",
                    300,
                ),
            ],
            &[],
            4242,
        );
        assert_eq!(nodes.len(), 2, "{nodes:?}");
        assert_eq!(nodes[0].parent_index, -1, "首个挂调用方 parentId");
        assert_eq!(nodes[0].created, 4242, "created 缺失用兜底时间");
        assert_eq!(nodes[1].parent_index, 0, "第二个挂上一新节点");
        assert_eq!(nodes[1].created, 300);
        assert!(nodes.iter().all(|n| n.layer == "L1"));
    }

    #[test]
    fn plain_chatter_not_remembered_but_semantic_fact_is() {
        // 低价值闲谈不建节点（不是所有都记住）
        let nodes = extract_nodes(
            &[msg("assistant", "今天下午去图书馆借了三本书回来慢慢看。", 100)],
            &[],
            999,
        );
        assert!(nodes.is_empty(), "闲谈不应建节点：{nodes:?}");
        // 精简门 42→52（2026-12-25）：无强信号的中等分
        // 讲解不再建节点（通用知识走知识库，不占 TAG 链）
        let nodes = extract_nodes(
            &[msg(
                "assistant",
                "向量检索用余弦相似度衡量语义接近程度，维度越高表达越细，但计算成本也随之上升，需要在召回率和延迟之间权衡取舍。",
                100,
            )],
            &[],
            999,
        );
        assert!(nodes.is_empty(), "中等分讲解应被精简门过滤：{nodes:?}");
        // 带结论/强信号的语义事实仍建节点
        let nodes = extract_nodes(
            &[msg(
                "assistant",
                "结论是向量检索必须用余弦相似度衡量语义接近，维度越高表达越细但成本上升，召回率和延迟之间要权衡，方案已验证通过。",
                100,
            )],
            &[],
            999,
        );
        assert_eq!(nodes.len(), 1, "{nodes:?}");
    }

    #[test]
    fn filler_mixed_message_keeps_only_key_sentence() {
        let nodes = extract_nodes(
            &[msg(
                "user",
                "哈哈好的。决定把青岚计划预算定为三千五百元，负责人陈晓峰。希望对你有帮助。你觉得怎么样？",
                100,
            )],
            &[],
            999,
        );
        assert_eq!(nodes.len(), 1, "{nodes:?}");
        assert!(nodes[0].body.contains("预算定为三千五百元"), "{}", nodes[0].body);
        assert!(!nodes[0].body.contains("哈哈"), "废话应过滤：{}", nodes[0].body);
        assert!(!nodes[0].body.contains("希望对你有帮助"), "{}", nodes[0].body);
        assert!(["P0", "P1"].contains(&nodes[0].priority.as_str()), "{}", nodes[0].priority);
    }
    #[test]
    fn entity_keys_person_and_project_names_clean() {
        let keys = extract_sem_keys(
            "决定推进青岚计划，由陈晓峰负责预算确认，王怡博负责联调，智能体协同系统下周验收。");
        assert!(keys.contains(&"青岚计划".to_string()), "keys={keys:?}");
        assert!(keys.contains(&"陈晓峰".to_string()), "keys={keys:?}");
        assert!(!keys.contains(&"陈晓峰负".to_string()), "keys={keys:?}");
        let keys2 = extract_sem_keys("青岚计划预算确认，负责人陈晓峰。");
        assert!(keys.iter().any(|k| keys2.contains(k)),
            "两处提炼须有共享实体键: {keys:?} vs {keys2:?}");
    }
}
