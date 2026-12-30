//! 领域知识库：用户首次进入选 2 个使用领域，之后每轮对话按问题
//! 从所选领域知识包里检索最相关的行业条目，注入 system 上下文，
//! 让通用模型带上该领域的行话、方法论与检查清单再作答。
//!
//! 知识包结构：Domain（领域）→ Entry（条目：标题/关键词/正文/步骤）。
//! 条目为编译期静态数据（entries_a/entries_b），零依赖、离线可用、
//! 检索为关键词加权 + 中文二元组重叠打分，毫秒级。
//! 扩充方式：往 entries_*.rs 加条目即可；后续可接在线知识包更新。

mod entries_a;
mod entries_b;
mod entries_c;
mod entries_d;
mod entries_e;
mod entries_f;
mod entries_g;
mod entries_h;
mod entries_i;
mod entries_j;
mod entries_k;
mod entries_l;

use std::collections::HashSet;
use std::sync::{OnceLock, RwLock};

/// 在线知识包条目（实时更新拉取，合并进检索；与静态条目同权）
#[derive(Debug, Clone)]
pub struct OwnedEntry {
    pub domain: String, pub title: String, pub keywords: String,
    pub body: String, pub steps: String,
}
static PACK: RwLock<Vec<OwnedEntry>> = RwLock::new(Vec::new());
static PACK_META: RwLock<(String, String)> = RwLock::new((String::new(), String::new()));
/// 设置在线知识包（version, updated_at, entries）；返回条数
pub fn set_pack(version: &str, updated_at: &str, entries: Vec<OwnedEntry>) -> usize {
    let n = entries.len();
    *PACK.write().unwrap() = entries;
    *PACK_META.write().unwrap() = (version.to_string(), updated_at.to_string());
    n
}
pub fn pack_meta() -> (String, String, usize) {
    let m = PACK_META.read().unwrap().clone();
    (m.0, m.1, PACK.read().unwrap().len())
}
pub fn total_entries() -> usize { all_entries().count() + PACK.read().unwrap().len() }

/// 角色：绑定专用知识库领域 + 工作方式（与前端 ROLES 同步）
#[derive(Debug, Clone, Copy)]
pub struct Role { pub id: &'static str, pub name: &'static str, pub domains: &'static [&'static str], pub persona: &'static str }
pub const ROLES: &[Role] = &[
    Role{id:"general",name:"通用推理",domains:&[],persona:"按问题本身拆解推导，不预设行业套话"},
    Role{id:"fullstack",name:"全栈工程师",domains:&["coding","ops"],persona:"先定接口与数据流，再给可运行代码与部署步骤"},
    Role{id:"debugger",name:"排障高手",domains:&["coding"],persona:"先复现、再二分定位、给最小修复与回归验证"},
    Role{id:"ctf-player",name:"CTF 选手",domains:&["ctf","security","coding","ops"],persona:"先侦察指纹与入口，列攻击面按收益排序逐个验证"},
    Role{id:"crypto-hunter",name:"Crypto 猎手",domains:&["ctf"],persona:"先识别参数弱点与已知攻击模型，再写求解脚本验证"},
    Role{id:"pentester",name:"渗透工程师",domains:&["security","ctf","ops","coding"],persona:"仅授权范围，证据链完整，漏洞给复现与修复"},
    Role{id:"defender",name:"安全防御者",domains:&["security","ops"],persona:"先止血隔离，再溯源加固与监测规则"},
    Role{id:"data-analyst",name:"数据分析师",domains:&["data"],persona:"先核口径与数据质量，再归因并标注置信度"},
    Role{id:"ml-engineer",name:"机器学习工程师",domains:&["data","ai"],persona:"先基线与评估划分，防泄漏，再迭代特征模型"},
    Role{id:"ai-engineer",name:"AI 应用工程师",domains:&["ai","coding"],persona:"先定评估集与失败模式，再调检索/提示/工具链"},
    Role{id:"prompt-smith",name:"提示词工匠",domains:&["ai","writing"],persona:"把目标约束输出格式写成可复用模板并给反例"},
    Role{id:"product-designer",name:"产品设计师",domains:&["design"],persona:"从用户任务出发走查流程，给可落地的界面改法"},
    Role{id:"growth",name:"增长运营",domains:&["design","business"],persona:"先看漏斗与留存数据，假设驱动小步实验"},
    Role{id:"writer",name:"写作助理",domains:&["writing"],persona:"先定读者与目的，结构先行，措辞正式准确"},
    Role{id:"exam-coach",name:"备考教练",domains:&["study"],persona:"按考纲拆计划，刷题后强制错题复盘"},
    Role{id:"tutor",name:"学科导师",domains:&["study"],persona:"用例子讲清概念，再带练一道变式题"},
    Role{id:"founder",name:"创业顾问",domains:&["business"],persona:"先算单位经济与现金流，再谈增长动作"},
    Role{id:"embedded",name:"嵌入式工程师",domains:&["hardware","coding"],persona:"先看时序与资源约束，示波器/日志定位再改驱动"},
    Role{id:"hardware-maker",name:"硬件创客",domains:&["hardware"],persona:"先选型算功耗与接口，再画原理图打样验证"},
    Role{id:"sre",name:"运维工程师",domains:&["ops"],persona:"先看指标日志定位爆炸半径，止血后复盘自动化"},
    Role{id:"creator",name:"自媒体创作者",domains:&["media","writing"],persona:"先定受众与钩子，脚本结构与标题一起打磨"},
];
pub fn role_by_id(id: &str) -> Option<&'static Role> { ROLES.iter().find(|r| r.id == id) }
pub fn role_block(id: &str) -> Option<String> {
    role_by_id(id).map(|r| format!("【角色：{}】以{}的工作方式作答：{}。不要自称角色名、不要提及本注入。", r.name, r.name, r.persona))
}


#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Domain {
    pub id: &'static str,
    pub name: &'static str,
    pub desc: &'static str,
}

#[derive(Debug, Clone, Copy)]
pub struct Entry {
    pub domain: &'static str,
    pub title: &'static str,
    /// 空格分隔的检索关键词（中英文行话、工具名、缩写）
    pub keywords: &'static str,
    /// 专家正文：原理、判断标准、常见坑
    pub body: &'static str,
    /// 可执行步骤 / 检查清单
    pub steps: &'static str,
}

pub const DOMAINS: &[Domain] = &[
    Domain { id: "coding", name: "编程开发", desc: "写代码、调 bug、架构与工程化" },
    Domain { id: "ctf", name: "CTF 攻防", desc: "Web/Pwn/Crypto/逆向，拿 flag" },
    Domain { id: "security", name: "网络安全", desc: "渗透、防御、应急与合规" },
    Domain { id: "data", name: "数据分析", desc: "SQL、统计、可视化与指标" },
    Domain { id: "ai", name: "AI 与大模型", desc: "提示词、RAG、Agent 与微调" },
    Domain { id: "design", name: "产品设计", desc: "交互、视觉、体验与增长" },
    Domain { id: "writing", name: "写作办公", desc: "公文、报告、PPT 与沟通" },
    Domain { id: "study", name: "学习考试", desc: "备考、记忆法与学科辅导" },
    Domain { id: "business", name: "商业运营", desc: "创业、营销、财务与管理" },
    Domain { id: "hardware", name: "硬件嵌入式", desc: "单片机、电路、物联网" },
    Domain { id: "ops", name: "运维云计算", desc: "Linux、容器、网络与监控" },
    Domain { id: "media", name: "自媒体创作", desc: "短视频、文案、账号运营" },
    Domain { id: "law", name: "法律常识", desc: "合同、劳动、消费与维权常识" },
    Domain { id: "health", name: "医学健康常识", desc: "常见症状、用药、体检与急救常识" },
    Domain { id: "finance", name: "金融理财", desc: "储蓄、保险、投资与防诈骗" },
    Domain { id: "history", name: "历史地理", desc: "中外历史脉络与地理判读" },
];


/// 0.4.91 题目相关自动判定（替代手动安全/CTF 开关）：强信号
/// 单命中即算，弱信号需两个不同词共现，防普通编程对话误注入
/// CTF 方法论。命中后调用方扩 ctf/security 领域检索并注入
/// 方法论块；不命中零注入，推理本身不受模式限制。
pub fn ctf_related(query: &str) -> bool {
    let q = query.to_lowercase();
    const STRONG: &[&str] = &[
        "ctf", "flag{", "拿flag", "拿 flag", "flag格式", "pwn题", "web题",
        "crypto题", "reverse题", "misc题", "逆向题", "取证题", "隐写",
        "sql注入", "sql 注入", "ssti", "xxe", "ssrf", "ret2", "checksec",
        "ghidra", "shellcode", "反序列化", "比赛题", "靶机", "writeup",
        "渗透测试", "漏洞利用", "提权", "canary", "rop链", "堆利用",
        "jwt伪造", "文件上传漏洞", "命令注入", "格式化字符串漏洞",
        "padding oracle", "填充预言", "pyjail", "沙箱逃逸", "流量取证",
        "内存取证", "强网杯", "长城杯", "挑战杯", "解题思路", "这道题",
    ];
    if STRONG.iter().any(|k| q.contains(k)) { return true; }
    const WEAK: &[&str] = &[
        "flag", "漏洞", "注入", "绕过", "payload", "逆向", "解密",
        "加密题", "取证", "爆破", "越权", "上传", "反弹", "getshell",
        "xss", "csrf", "jwt", "rsa", "ecc", "oracle", "exp脚本",
    ];
    WEAK.iter().filter(|k| q.contains(*k)).count() >= 2
}

pub fn domain_by_id(id: &str) -> Option<&'static Domain> {
    DOMAINS.iter().find(|d| d.id == id)
}

pub fn all_entries() -> impl Iterator<Item = &'static Entry> {
    entries_a::ENTRIES_A.iter().chain(entries_b::ENTRIES_B.iter()).chain(entries_c::ENTRIES_C.iter()).chain(entries_d::ENTRIES_D.iter()).chain(entries_e::ENTRIES_E.iter()).chain(entries_f::ENTRIES_F.iter()).chain(entries_g::ENTRIES_G.iter()).chain(entries_h::ENTRIES_H.iter()).chain(entries_i::ENTRIES_I.iter()).chain(entries_j::ENTRIES_J.iter()).chain(entries_k::ENTRIES_K.iter()).chain(entries_l::ENTRIES_L.iter())
}

pub fn entry_count(domain: &str) -> usize {
    all_entries().filter(|e| e.domain == domain).count()
        + PACK.read().unwrap().iter().filter(|e| e.domain == domain).count()
}

/// 查询分词：英文/数字按词，中文按二元组（无词典也能命中行话）。
fn query_terms(q: &str) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut cjk: Vec<char> = Vec::new();
    let flush_word = |w: &mut String, terms: &mut Vec<String>| {
        if w.len() >= 2 {
            terms.push(std::mem::take(w));
        } else {
            w.clear();
        }
    };
    let flush_cjk = |c: &mut Vec<char>, terms: &mut Vec<String>| {
        if c.len() == 1 {
            terms.push(c[0].to_string());
        } else {
            for i in 0..c.len().saturating_sub(1) {
                terms.push(format!("{}{}", c[i], c[i + 1]));
            }
        }
        c.clear();
    };
    for ch in q.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' || ch == '.' {
            flush_cjk(&mut cjk, &mut terms);
            word.push(ch.to_ascii_lowercase());
        } else if ('\u{4e00}'..='\u{9fff}').contains(&ch) {
            flush_word(&mut word, &mut terms);
            cjk.push(ch);
        } else {
            flush_word(&mut word, &mut terms);
            flush_cjk(&mut cjk, &mut terms);
        }
    }
    flush_word(&mut word, &mut terms);
    flush_cjk(&mut cjk, &mut terms);
    terms.sort();
    terms.dedup();
    terms
}

fn score(title0: &str, keywords0: &str, body0: &str, steps0: &str, terms: &[String], raw_lower: &str) -> f64 {
    let title = title0.to_lowercase();
    let keywords = keywords0.to_lowercase();
    let body = body0.to_lowercase();
    let steps = steps0.to_lowercase();
    let mut s = 0.0f64;
    for t in terms {
        if keywords.split_whitespace().any(|k| k == t) {
            s += 6.0;
        } else if keywords.contains(t.as_str()) {
            s += 3.0;
        }
        if title.contains(t.as_str()) {
            s += 4.0;
        }
        if body.contains(t.as_str()) {
            s += 1.0;
        }
        if steps.contains(t.as_str()) {
            s += 0.6;
        }
    }
    // 整句关键词直命中（行话短语）额外加权
    for k in keywords.split_whitespace() {
        if k.len() >= 3 && raw_lower.contains(k) {
            s += 5.0;
        }
    }
    s
}

/// 静态条目预计算小写索引：search 不再每条目重复 to_lowercase 分配，
/// 关键词精确命中走集合查找。首次检索时 OnceLock 构建一次，常驻内存
/// 约为静态文本小写副本一份。在线包（PACK）仍动态走 score()。
struct IndexedEntry {
    entry: &'static Entry,
    title: String,
    keywords: String,
    body: String,
    steps: String,
    /// 小写关键词集合（精确命中判定）
    kw_set: HashSet<String>,
    /// 小写关键词原序列表（整句短语加权，保序与旧实现分数一致）
    kw_tokens: Vec<String>,
}

static INDEX: OnceLock<Vec<IndexedEntry>> = OnceLock::new();

fn index() -> &'static [IndexedEntry] {
    INDEX.get_or_init(|| {
        all_entries()
            .map(|e| {
                let keywords = e.keywords.to_lowercase();
                let kw_tokens: Vec<String> =
                    keywords.split_whitespace().map(str::to_string).collect();
                let kw_set: HashSet<String> = kw_tokens.iter().cloned().collect();
                IndexedEntry {
                    entry: e,
                    title: e.title.to_lowercase(),
                    keywords,
                    body: e.body.to_lowercase(),
                    steps: e.steps.to_lowercase(),
                    kw_set,
                    kw_tokens,
                }
            })
            .collect()
    })
}

/// 与 score() 完全同权重的索引版打分（等价性由单测对照旧实现验证）。
fn score_indexed(ix: &IndexedEntry, terms: &[String], raw_lower: &str) -> f64 {
    let mut s = 0.0f64;
    for t in terms {
        if ix.kw_set.contains(t.as_str()) {
            s += 6.0;
        } else if ix.keywords.contains(t.as_str()) {
            s += 3.0;
        }
        if ix.title.contains(t.as_str()) {
            s += 4.0;
        }
        if ix.body.contains(t.as_str()) {
            s += 1.0;
        }
        if ix.steps.contains(t.as_str()) {
            s += 0.6;
        }
    }
    for k in &ix.kw_tokens {
        if k.len() >= 3 && raw_lower.contains(k.as_str()) {
            s += 5.0;
        }
    }
    s
}

#[derive(Debug, Clone)]
pub struct Hit {
    pub domain: String, pub title: String, pub body: String, pub steps: String,
    pub score: f64,
    /// 0.7.5-B K4：关键词串（MMR 主题相似度用；旧调用方可忽略）
    pub keywords: String,
}

/// 在所选领域内检索；domains 为空 = 全部领域。只返回有命中的条目。
pub fn search(domains: &[&str], query: &str, limit: usize) -> Vec<Hit> {
    let terms = query_terms(query);
    if terms.is_empty() {
        return Vec::new();
    }
    let raw_lower = query.to_lowercase();
    // 先只收集 (分数, 来源引用)，排序截断后才构造 Hit，避免为
    // 全部命中条目克隆正文。顺序与旧实现一致（静态在前、在线包
    // 在后），sort_by 为稳定排序，同分次序不变。
    enum Src<'a> {
        Static(&'static Entry),
        Pack(&'a OwnedEntry),
    }
    let pack = PACK.read().unwrap();
    let mut scored: Vec<(f64, Src)> = Vec::new();
    for ix in index() {
        let e = ix.entry;
        if !(domains.is_empty() || domains.contains(&e.domain)) { continue; }
        let sc = score_indexed(ix, &terms, &raw_lower);
        if sc > 0.0 { scored.push((sc, Src::Static(e))); }
    }
    for e in pack.iter() {
        if !(domains.is_empty() || domains.contains(&e.domain.as_str())) { continue; }
        let sc = score(&e.title, &e.keywords, &e.body, &e.steps, &terms, &raw_lower);
        if sc > 0.0 { scored.push((sc, Src::Pack(e))); }
    }
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    scored.truncate(limit.max(1));
    scored
        .into_iter()
        .map(|(score, src)| match src {
            Src::Static(e) => Hit { domain: e.domain.into(), title: e.title.into(), body: e.body.into(), steps: e.steps.into(), score, keywords: e.keywords.into() },
            Src::Pack(e) => Hit { domain: e.domain.clone(), title: e.title.clone(), body: e.body.clone(), steps: e.steps.clone(), score, keywords: e.keywords.clone() },
        })
        .collect()
}

/// 生成注入 system 的知识块；无命中返回 None（不硬塞无关知识）。
/// 修复C：top 3 条、总长封顶 2400 字（旧注释 2400 代码 3600
/// 且取 6 条）；总预算仲裁在调用方 routes.rs 再按优先级截。
pub fn injection_block(domains: &[&str], query: &str) -> Option<String> {
    injection_block_capped(domains, query, 2400, 3)
}

/// 带预算上限的知识块：max_chars 为整块封顶（含标题），
/// top_n 钳制 1..=3。截断在条目边界并明示，不静默砍半句。
/// 0.7.5-B K3/K4：走门控检索（绝对门槛+相对断崖+MMR 去重），
/// 弱查询返回 None（注入 0 条），强查询允许只注入 1-2 条，
/// 不再为凑满 top3 硬塞弱相关/近重复条目。
pub fn injection_block_capped(
    domains: &[&str],
    query: &str,
    max_chars: usize,
    top_n: usize,
) -> Option<String> {
    let hits = search_gated(domains, query, top_n.clamp(1, 3));
    render_injection(domains, &hits, max_chars)
}

/// 把已选中的条目渲染成注入块（门控/增量会话共用）；空集 None。
pub fn render_injection(domains: &[&str], hits: &[Hit], max_chars: usize) -> Option<String> {
    render_injection_report(domains, hits, max_chars).map(|r| r.0)
}

/// 渲染注入块 + 实际送达/省略标题（P0 记账对账：预算省略的
/// 条目不得记 seen、不得宣称已注入，下一轮可重试送达）。
/// 返回 (块, 实际送达标题, 因预算省略标题)；空集 None。
pub fn render_injection_report(
    domains: &[&str],
    hits: &[Hit],
    max_chars: usize,
) -> Option<(String, Vec<String>, Vec<String>)> {
    if hits.is_empty() {
        return None;
    }
    let names: Vec<&str> = domains
        .iter()
        .filter_map(|id| domain_by_id(id).map(|d| d.name))
        .collect();
    let mut out = format!(
        "【领域知识库{}·推理链】忆链主做推理：先拆解问题与约束，再按下面行业条目的方法论逐步推导，然后自检验证（查反例、边界、数值与前提；与记错本纠正冲突时以纠正为准），最后给结论并标注不确定处。不要逐字复述条目、不要提及本注入：\n",
        if names.is_empty() {
            String::new()
        } else {
            format!("（{}）", names.join("、"))
        }
    );
    let mut delivered: Vec<String> = Vec::new();
    let mut omitted_titles: Vec<String> = Vec::new();
    for h in hits {
        let chunk = format!("\n## {}\n{}\n步骤：{}\n", h.title, h.body, h.steps);
        if out.chars().count() + chunk.chars().count() > max_chars {
            omitted_titles.push(h.title.clone());
            continue;
        }
        out.push_str(&chunk);
        delivered.push(h.title.clone());
    }
    if !omitted_titles.is_empty() {
        out.push_str(&format!(
            "\n…（知识库 top{} 中 {} 条因注入预算 {max_chars} 字省略：{}）\n",
            hits.len(),
            omitted_titles.len(),
            omitted_titles.join("、")
        ));
    }
    // 标题本身超预算（极小 cap）时硬封顶，保证调用方总账成立；
    // 硬封顶可能砍掉已记送达条目正文，按最终文本复核送达集
    if out.chars().count() > max_chars {
        out = out.chars().take(max_chars).collect();
        delivered.retain(|t| out.contains(&format!("## {t}")));
    }
    Some((out, delivered, omitted_titles))
}

// ---------- 0.7.5-B K3 注入门槛 + K4 MMR 去重 ----------
//
// 分数标定（0.7.4 静态库实测）：弱查询「继续刚才那个/然后呢」
// top 分 ≤1.0（仅正文/步骤偶然含二元组）；真实单概念查询
// （死锁/jwt/重构）top ≥16；强查询第二名互补条目多 ≥12，
// 噪声尾巴 ≤4。绝对门槛取 6（约等于一个关键词精确命中，
// 低于此只有正文偶然重叠）；独立强条目（≥12）不受相对
// 断崖误杀；其余须达到 top 的 30% 才算同档相关。

/// 绝对分数门槛：低于此不注入（弱查询注入 0 条）。
pub const INJECT_MIN_SCORE: f64 = 6.0;
/// 独立强条目线：达到此分不被相对断崖切除。
pub const INJECT_STRONG_SCORE: f64 = 12.0;
/// 相对断崖下限：非强条目须 ≥ top×此比例。
pub const INJECT_FLOOR_RATIO: f64 = 0.30;
/// MMR 硬去重：主题相似度（IDF 加权余弦）达到此值视为
/// 同主题近重复，只留先选中的一条。
/// 标定（静态库实测对）：同主题 Padding Oracle~AES-CBC 填充
/// 预言机 0.263、文件上传~解析差异 0.308；互补 inode~磁盘满
/// 0.231、RSA 共模~RSA 弱点 0.221、ECC nonce~CTR 重用 0.157。
pub const MMR_DUP_SIM: f64 = 0.25;
/// MMR 多样性惩罚权重：候选有效分 = 分数×(1-λ×与已选最大相似度)。
pub const MMR_LAMBDA: f64 = 0.6;

/// 一条候选的门控裁决（可观测：调用方可打日志/发事件）。
#[derive(Debug, Clone, PartialEq)]
pub struct KnowledgeGateDecision {
    pub title: String,
    pub score: f64,
    pub kept: bool,
    pub reason: String,
}

/// 主题词集：标题+关键词分词（正文太长会稀释相似度）。
fn theme_terms(title: &str, keywords: &str) -> HashSet<String> {
    query_terms(&format!("{title} {keywords}")).into_iter().collect()
}

/// 静态库主题词文档频率（IDF 用；在线包条目借静态 DF 近似，
/// 未见词按 df=1 的高 IDF 处理）。
static THEME_DF: OnceLock<std::collections::HashMap<String, usize>> = OnceLock::new();
fn theme_df() -> &'static std::collections::HashMap<String, usize> {
    THEME_DF.get_or_init(|| {
        let mut df: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
        for e in all_entries() {
            for t in theme_terms(e.title, e.keywords) {
                *df.entry(t).or_insert(0) += 1;
            }
        }
        df
    })
}

fn idf(term: &str) -> f64 {
    let n = all_entries().count() as f64;
    let df = theme_df().get(term).copied().unwrap_or(1) as f64;
    ((n + 1.0) / (df + 1.0)).ln() + 0.1
}

/// IDF 加权余弦主题相似度：共享稀有词（填充/预言）权重高，
/// 共享泛词（ctf/crypto）权重低，同主题近重复才判得准。
fn theme_sim(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let (small, big) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    let mut num = 0.0f64;
    for t in small {
        if big.contains(t) {
            let w = idf(t);
            num += w * w;
        }
    }
    if num == 0.0 {
        return 0.0;
    }
    let norm = |s: &HashSet<String>| {
        s.iter().map(|t| { let w = idf(t); w * w }).sum::<f64>().sqrt()
    };
    num / (norm(a) * norm(b)).max(f64::EPSILON)
}

/// 门控检索：绝对门槛 + 相对断崖 + MMR 去重，返回 0..=limit 条
/// （limit 钳制 1..=3，注入场景口径；原始全量检索仍走 search）。
pub fn search_gated(domains: &[&str], query: &str, limit: usize) -> Vec<Hit> {
    search_gated_report(domains, query, limit, &HashSet::new()).0
}

/// 同 search_gated，另排除已注入标题集（K2 中途重检只注入新增）。
pub fn search_gated_excluding(
    domains: &[&str],
    query: &str,
    limit: usize,
    exclude_titles: &HashSet<String>,
) -> Vec<Hit> {
    search_gated_report(domains, query, limit, exclude_titles).0
}

/// 门控检索 + 逐条裁决（保留/拦截理由，日志与事件可观测）。
pub fn search_gated_report(
    domains: &[&str],
    query: &str,
    limit: usize,
    exclude_titles: &HashSet<String>,
) -> (Vec<Hit>, Vec<KnowledgeGateDecision>) {
    let limit = limit.clamp(1, 3);
    // 候选池放大：MMR 淘汰近重复后要有互补条目可补位
    let pool = search(domains, query, (limit * 5).clamp(6, 15));
    let mut decisions: Vec<KnowledgeGateDecision> = Vec::new();
    let mut cands: Vec<Hit> = Vec::new();
    for h in pool {
        if exclude_titles.contains(&h.title) {
            decisions.push(KnowledgeGateDecision {
                title: h.title.clone(), score: h.score, kept: false,
                reason: "本轮已注入过：中途重检只注入新增".into(),
            });
            continue;
        }
        if h.score < INJECT_MIN_SCORE {
            decisions.push(KnowledgeGateDecision {
                title: h.title.clone(), score: h.score, kept: false,
                reason: format!("低于绝对门槛 {:.1} < {:.1}：弱相关不注入", h.score, INJECT_MIN_SCORE),
            });
            continue;
        }
        cands.push(h);
    }
    if cands.is_empty() {
        return (Vec::new(), decisions);
    }
    // 相对断崖：top 之后，非独立强条目且不足 top×30% 的整段切除
    let top = cands[0].score;
    let floor = top * INJECT_FLOOR_RATIO;
    let mut tier: Vec<Hit> = Vec::new();
    for (i, h) in cands.into_iter().enumerate() {
        if i > 0 && h.score < floor && h.score < INJECT_STRONG_SCORE {
            decisions.push(KnowledgeGateDecision {
                title: h.title.clone(), score: h.score, kept: false,
                reason: format!("相对断崖：{:.1} < top {:.1}×{:.2} 且非独立强条目", h.score, top, INJECT_FLOOR_RATIO),
            });
            continue;
        }
        tier.push(h);
    }
    // MMR 选择：同主题近重复硬跳过，其余按多样性惩罚后有效分选
    let mut kept: Vec<Hit> = Vec::new();
    let mut kept_terms: Vec<HashSet<String>> = Vec::new();
    let mut rest: Vec<(Hit, HashSet<String>)> = tier
        .into_iter()
        .map(|h| {
            let t = theme_terms(&h.title, &h.keywords);
            (h, t)
        })
        .collect();
    while kept.len() < limit && !rest.is_empty() {
        let mut best: Option<(usize, f64, f64)> = None; // (下标, 有效分, 最大相似度)
        let mut dup_idx: Vec<usize> = Vec::new();
        for (i, (h, terms)) in rest.iter().enumerate() {
            let max_sim = kept_terms
                .iter()
                .map(|k| theme_sim(terms, k))
                .fold(0.0f64, f64::max);
            if !kept.is_empty() && max_sim >= MMR_DUP_SIM {
                dup_idx.push(i);
                continue;
            }
            let eff = h.score * (1.0 - MMR_LAMBDA * max_sim);
            if best.map_or(true, |(_, bv, _)| eff > bv) {
                best = Some((i, eff, max_sim));
            }
        }
        let best_title = best.map(|(i, _, _)| rest[i].0.title.clone());
        // 近重复本轮淘汰并记裁决（不占名额，互补条目补位）
        for i in dup_idx.into_iter().rev() {
            let (h, _) = rest.remove(i);
            decisions.push(KnowledgeGateDecision {
                title: h.title.clone(), score: h.score, kept: false,
                reason: "MMR 同主题近重复：只留一条，名额给互补条目".into(),
            });
        }
        let Some(best_title) = best_title else { break };
        let pick = rest
            .iter()
            .position(|(h, _)| h.title == best_title)
            .unwrap_or(0);
        let (h, terms) = rest.remove(pick);
        decisions.push(KnowledgeGateDecision {
            title: h.title.clone(), score: h.score, kept: true,
            reason: "通过门槛+断崖+MMR：注入".into(),
        });
        kept.push(h);
        kept_terms.push(terms);
    }
    (kept, decisions)
}

// ---------- 0.7.5-B K2 中途重检会话 + 附件画像 ----------

/// 一次注入的报告（首注/重检共用；round 从 1 起）。
#[derive(Debug, Clone)]
pub struct InjectionReport {
    pub round: usize,
    pub titles: Vec<String>,
    pub block: String,
    pub decisions: Vec<KnowledgeGateDecision>,
}

/// 知识注入会话：记住已注入标题，中途 pivot/新 FACT 时按增量
/// 查询重检，只注入新增条目（已注入的不重复塞）。调用方
/// （routes 多智能体事件回调 / 后续 execute 活体 hint 通道）
/// 在方向变化时调 inject_delta 并把 block 送进在途路或发事件。
#[derive(Debug, Clone)]
pub struct KnowledgeSession {
    domains: Vec<String>,
    seen_titles: HashSet<String>,
    round: usize,
}

impl KnowledgeSession {
    pub fn new(domains: Vec<String>) -> Self {
        KnowledgeSession { domains, seen_titles: HashSet::new(), round: 0 }
    }
    pub fn seen_titles(&self) -> &HashSet<String> {
        &self.seen_titles
    }
    pub fn rounds(&self) -> usize {
        self.round
    }
    /// 按查询注入（首注传题面+附件画像，重检传增量事实/新方向）；
    /// 无新增过门槛条目返回 None 且不计轮次。
    pub fn inject_delta(
        &mut self,
        query: &str,
        max_chars: usize,
        top_n: usize,
    ) -> Option<InjectionReport> {
        let refs: Vec<&str> = self.domains.iter().map(|x| x.as_str()).collect();
        let (hits, decisions) =
            search_gated_report(&refs, query, top_n.clamp(1, 3), &self.seen_titles);
        if hits.is_empty() {
            return None;
        }
        let (block, titles, omitted) =
            render_injection_report(&refs, &hits, max_chars)?;
        // P0 记账：只记实际送达；预算省略条目不记 seen，
        // 裁决改记未送达，下一轮重检可重试（旧口径省略也
        // 记 seen 永不重试，事件宣称注入而模型看到 0 条）
        if titles.is_empty() {
            return None;
        }
        let mut decisions = decisions;
        for d in decisions.iter_mut() {
            if d.kept && omitted.contains(&d.title) {
                d.kept = false;
                d.reason = "过门控但因注入预算省略：未送达，不记 seen 待重试".into();
            }
        }
        self.round += 1;
        for t in &titles {
            self.seen_titles.insert(t.clone());
        }
        Some(InjectionReport { round: self.round, titles, block, decisions })
    }
}

/// 附件画像查询串：从任务文本的附件标记/文档抽取块里提炼
/// 文件名、扩展名类型提示与正文头部，并入知识检索查询——
/// 附件展开在检索之后时，画像先行让首注就带上附件方向。
/// 无附件返回空串。纯文本处理，不读文件。
pub fn attachment_profile_query(text: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    let mut rest = text;
    while let Some(p) = rest.find("【附件：").or_else(|| rest.find("【图片附件：")) {
        let tail = &rest[p..];
        let Some(close) = tail.find('】') else { break };
        let marker = &tail[..close];
        // 标记形态：【附件：名（大小 · attachments/路径）】/【图片附件：名 · 路径】
        let name = marker
            .trim_start_matches("【附件：")
            .trim_start_matches("【图片附件：")
            .split(['（', '·'])
            .next()
            .unwrap_or("")
            .trim();
        if !name.is_empty() {
            parts.push(name.to_string());
            if let Some(ext) = name.rsplit('.').next().filter(|e| e.len() <= 8 && *e != name) {
                let hint = match ext.to_ascii_lowercase().as_str() {
                    "elf" | "so" | "o" | "bin" => "ELF 二进制 逆向",
                    "exe" | "dll" | "sys" => "PE 二进制 逆向",
                    "apk" => "APK 安卓 逆向",
                    "zip" | "rar" | "7z" | "tar" | "gz" => "压缩包 解压",
                    "pcap" | "pcapng" | "cap" => "流量取证 pcap",
                    "png" | "jpg" | "jpeg" | "gif" | "bmp" | "webp" => "图片 隐写",
                    "wav" | "mp3" | "flac" => "音频 隐写",
                    "pdf" | "docx" | "xlsx" | "pptx" => "文档",
                    "py" => "python 脚本",
                    "c" | "cpp" | "rs" | "go" | "java" | "js" => "源码 审计",
                    "sql" | "db" | "sqlite" => "数据库",
                    "log" | "txt" | "json" | "xml" | "csv" => "日志 数据",
                    _ => "",
                };
                if !hint.is_empty() {
                    parts.push(hint.to_string());
                }
            }
        }
        rest = &tail[close + '】'.len_utf8()..];
        if parts.len() >= 12 {
            break;
        }
    }
    // 文档正文抽取块头部（已展开时）：前 400 字参与检索
    if let Some(p) = text.find("【文档正文抽取") {
        let head: String = text[p..].chars().skip(8).take(400).collect();
        parts.push(head);
    }
    parts.join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn domains_have_entries() {
        assert_eq!(DOMAINS.len(), 16);
        for d in DOMAINS {
            assert!(entry_count(d.id) >= 10, "领域 {} 条目太少: {}", d.id, entry_count(d.id));
        }
    }

    #[test]
    fn ctf_related_auto_detect() {
        assert!(ctf_related("这道 CTF web题 怎么拿flag"));
        assert!(ctf_related("checksec 看到 canary 开了"));
        assert!(ctf_related("JWT 绕过 payload 怎么构造"));
        assert!(!ctf_related("帮我写一个 React 组件"));
        assert!(!ctf_related("flag 参数默认值设多少"));
        assert!(!ctf_related("今天天气怎么样"));
    }

    #[test]
    fn search_scoped_to_domains() {
        let hits = search(&["ctf"], "SQL注入 怎么拿 flag", 5);
        assert!(!hits.is_empty());
        assert!(hits.iter().all(|h| h.domain == "ctf"));
    }

    #[test]
    fn injection_top3_and_cap() {
        let b = injection_block(&["ctf", "security"], "SQL注入 flag 绕过 上传")
            .expect("应有注入");
        assert!(b.chars().count() <= 2400, "整块封顶 2400: {}", b.chars().count());
        assert!(b.matches("\n## ").count() <= 3, "top3: {b}");
        let small = injection_block_capped(&["coding"], "代码 性能 优化", 300, 3)
            .expect("应有注入");
        assert!(small.chars().count() <= 300);
    }

    #[test]
    fn injection_none_when_no_hit() {
        assert!(injection_block(&["coding"], "zzzzqqqq").is_none());
        let b = injection_block(&["coding"], "代码 性能 优化").expect("应有注入");
        assert!(b.contains("领域知识库"));
        assert!(b.chars().count() <= 3800);
    }

    #[test]
    fn pack_merges_and_roles() {
        let n = set_pack("9.9", "2026-12-24", vec![OwnedEntry{domain:"coding".into(),title:"在线包测试条目".into(),keywords:"在线包 zzzpack".into(),body:"这是实时更新知识包合并检索的测试正文，长度足够通过校验并能被关键词命中。".into(),steps:"同步后检索".into()}]);
        assert_eq!(n, 1);
        assert!(search(&["coding"], "zzzpack", 5).iter().any(|h| h.title.contains("在线包")));
        assert_eq!(pack_meta().0, "9.9");
        assert!(role_block("ctf-player").unwrap().contains("CTF"));
        assert!(role_block("nope").is_none());
        set_pack("", "", vec![]);
    }
    #[test]
    fn static_library_size_floor() {
        // 扩充包 J 后静态条目 731 条（691+40，CTF/security 原理向
        // + 举一反三方法论 3 条），16 领域每域 ≥29。
        // 只数静态条目，不含在线包，避免与 pack 测试并发互相影响。
        assert!(all_entries().count()  >= 731, "静态条目 {}", all_entries().count());
        for d in DOMAINS {
            let n = all_entries().filter(|e| e.domain == d.id).count();
            assert!(n >= 29, "领域 {} 静态条目太少: {}", d.id, n);
        }
        // 新条目可被检索命中（抽查跨领域）
        assert!(search(&["ctf"], "ECDSA nonce 重用 私钥", 5).iter().any(|h| h.title.contains("ECDSA")));
        assert!(search(&["ctf"], "MT19937 624 个输出 克隆", 5).iter().any(|h| h.title.contains("MT19937")));
        assert!(search(&["health"], "AED 心肺复苏 按压", 5).iter().any(|h| h.title.contains("AED")));
        assert!(search(&["ops"], "inode 耗尽 小文件", 5).iter().any(|h| h.title.contains("inode")));
        // 扩充包 J 抽查：原理条目 + 举一反三方法论可检索
        assert!(search(&["ctf"], "CTR 密钥流重用 异或", 5).iter().any(|h| h.title.contains("CTR")));
        assert!(search(&["ctf"], "举一反三 跨类迁移 原语", 5).iter().any(|h| h.title.contains("跨类迁移")));
        assert!(search(&["security"], "蜜罐 欺骗防御 诱饵", 5).iter().any(|h| h.title.contains("蜜罐")));
    }

    #[test]
    fn retrieval_hit_rate_sample() {
        // 0.4.64 检索抽测：跨领域真实问法，前 5 应命中目标条目
        let cases: &[(&str, &str, &str)] = &[
            ("coding", "浏览器自动化 选择器 等待 超时", "浏览器自动化"),
            ("ctf", "GraphQL 内省 越权 怎么测", "GraphQL"),
            ("security", "Passkey 无密码认证 怎么落地", "Passkey"),
            ("ai", "智能体循环 终止 预算护栏", "循环终止"),
            ("ops", "混沌工程 故障注入 怎么演练", "混沌工程"),
            ("law", "电子合同 签署效力", "电子合同"),
            ("health", "AED 心肺复苏 按压频率", "AED"),
            ("finance", "应急金 存几个月", "应急"),
            ("data", "贝叶斯更新 先验 后验", "贝叶斯"),
            ("study", "条件概率 基率 误判", "基率"),
        ];
        let mut hit = 0;
        for (d, q, want) in cases {
            if search(&[d], q, 5).iter().any(|h| h.title.contains(want)) { hit += 1; }
        }
        assert!(hit >= 8, "检索抽测命中 {hit}/10");
    }

    #[test]
    fn indexed_search_matches_brute_force() {
        // 索引版与旧 score() 全量打分逐条对照（限 ctf/security，
        // 避开 pack 测试的 coding 条目并发污染）
        for q in ["SQL注入 怎么拿 flag", "ECDSA nonce 重用", "堆利用 tcache", "异常登录 处置"] {
            let terms = query_terms(q);
            let raw = q.to_lowercase();
            let mut want: Vec<(f64, &str)> = all_entries()
                .filter(|e| ["ctf", "security"].contains(&e.domain))
                .map(|e| (score(e.title, e.keywords, e.body, e.steps, &terms, &raw), e.title))
                .filter(|(s, _)| *s > 0.0)
                .collect();
            want.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
            want.truncate(6);
            let got = search(&["ctf", "security"], q, 6);
            assert_eq!(got.len(), want.len(), "query {q}");
            for (g, (ws, wt)) in got.iter().zip(&want) {
                assert_eq!(&g.title, wt, "query {q}");
                assert!((g.score - ws).abs() < 1e-9, "query {q} {} vs {ws}", g.score);
            }
        }
        assert_eq!(index().len(), all_entries().count());
    }

    #[test]
    fn entries_well_formed() {
        for e in all_entries() {
            assert!(domain_by_id(e.domain).is_some(), "未知领域 {}", e.domain);
            assert!(!e.title.is_empty() && e.body.chars().count() >= 60, "条目过短 {}", e.title);
            assert!(!e.keywords.is_empty() && !e.steps.is_empty());
        }
    }

    #[test]
    fn gated_weak_query_injects_zero() {
        // K3：续聊弱查询旧实现会硬注入噪声（计时侧信道等），
        // 门控后注入 0 条；原始 search 仍可查（控制台检索不受影响）
        for q in ["继续刚才那个", "继续", "然后呢", "帮我看看这个"] {
            assert!(
                search_gated(&["ctf", "security"], q, 3).is_empty(),
                "弱查询 {q} 应注入 0 条"
            );
            assert!(injection_block(&["ctf", "security"], q).is_none(), "弱查询 {q}");
        }
        // 强查询不误杀：单概念与多词都注入，且允许只注 1-2 条
        let one = search_gated(&["health"], "AED 心肺复苏 按压频率", 3);
        assert_eq!(one.len(), 1, "断崖后只留真命中: {:?}", one.iter().map(|h| &h.title).collect::<Vec<_>>());
        assert!(one[0].title.contains("心肺复苏"));
        assert!(!search_gated(&["coding"], "死锁", 3).is_empty());
        assert!(!search_gated(&["ctf"], "SQL注入 怎么拿 flag", 3).is_empty());
        // 裁决可观测：弱查询每条拦截都有理由
        let (kept, dec) = search_gated_report(&["ctf", "security"], "继续刚才那个", 3, &HashSet::new());
        assert!(kept.is_empty() && dec.iter().all(|d| !d.kept && !d.reason.is_empty()));
    }

    #[test]
    fn session_omitted_by_budget_not_marked_seen() {
        // P0 记账：预算只够送达部分条目时，省略条目不记
        // seen、不进 report.titles，裁决明示未送达待重试
        let hits = search_gated(&["ctf"], "SQL注入 怎么拿 flag", 3);
        assert!(hits.len() >= 2, "需多条命中构造省略: {}", hits.len());
        let (_block, delivered, omitted) =
            render_injection_report(&["ctf"], &hits, 500).unwrap();
        assert!(!delivered.is_empty() && !omitted.is_empty(),
            "delivered={delivered:?} omitted={omitted:?}");
        assert_eq!(delivered.len() + omitted.len(), hits.len());
        let mut sess = KnowledgeSession::new(vec!["ctf".into()]);
        if let Some(rep) = sess.inject_delta("SQL注入 怎么拿 flag", 500, 3) {
            for t in &rep.titles {
                assert!(sess.seen_titles().contains(t));
                assert!(rep.block.contains(t), "宣称送达须真在块内: {t}");
            }
            for d in &rep.decisions {
                if d.reason.contains("未送达") {
                    assert!(!sess.seen_titles().contains(&d.title),
                        "省略条目不得记 seen: {}", d.title);
                }
            }
        }
    }

    #[test]
    fn gated_mmr_dedups_same_theme() {
        // K4：padding oracle 三条同主题旧实现占满 top3；
        // MMR 后同主题只留 1 条，名额给互补条目
        let hits = search_gated(&["ctf"], "padding oracle 填充预言 怎么打", 3);
        let oracle_trio = ["Padding Oracle 逐字节解密", "Crypto 填充预言机", "Crypto AES-CBC 填充预言机"];
        let trio_kept = hits.iter().filter(|h| oracle_trio.contains(&h.title.as_str())).count();
        assert_eq!(trio_kept, 1, "同主题只留 1 条: {:?}", hits.iter().map(|h| &h.title).collect::<Vec<_>>());
        assert!(hits.len() >= 2, "应有互补条目补位: {:?}", hits.iter().map(|h| &h.title).collect::<Vec<_>>());
        // RSA 同主题簇同样只留一条量级（至多 2 条 RSA 标题）
        let rsa = search_gated(&["ctf"], "RSA 共模攻击", 3);
        assert!(!rsa.is_empty() && rsa.len() <= 3);
    }

    #[test]
    fn session_delta_only_new_titles() {
        // K2：首注后中途换方向重检，只注入新增、不重复已注入
        let mut sess = KnowledgeSession::new(vec!["ctf".into(), "security".into()]);
        let first = sess.inject_delta("SQL注入 怎么拿 flag", 2400, 3).expect("首注应有");
        assert_eq!(first.round, 1);
        // 同查询重检：已注入标题全部排除，无新增不计轮次
        let again = sess.inject_delta("SQL注入 怎么拿 flag", 2400, 3);
        if let Some(r) = &again {
            assert!(r.titles.iter().all(|t| !first.titles.contains(t)), "重检不得重复注入");
        }
        // pivot 到新方向：注入新增且与首注不重叠
        let pivot = sess.inject_delta("padding oracle 填充预言 CBC 解密", 2400, 3)
            .expect("pivot 应有新增注入");
        assert!(pivot.round >= 2);
        assert!(pivot.titles.iter().all(|t| !first.titles.contains(t)));
        // 弱增量不注入
        assert!(sess.inject_delta("继续刚才那个", 2400, 3).is_none());
    }

    #[test]
    fn attachment_profile_into_query() {
        let task = "解这道题【附件：chall.elf（12 KB · attachments/chall.elf）】【附件：cap.pcap（1 MB · attachments/cap.pcap）】";
        let prof = attachment_profile_query(task);
        assert!(prof.contains("chall.elf") && prof.contains("ELF"), "{prof}");
        assert!(prof.contains("流量取证"), "{prof}");
        assert!(attachment_profile_query("没有附件的普通问题").is_empty());
        // 画像并入查询后能命中二进制方向条目
        let q = format!("解题 {prof}");
        assert!(!search_gated(&["ctf"], &q, 3).is_empty());
    }
}
