//! 死循环检测（0.7.4 路C）：工具环执行前拦截 + 零关键点
//! 强制换假设。纯状态机，不执行工具、不碰文件，routes 两条
//! 工具环（单聊主路 / 多智能体各路）共用同一口径。
//!
//! 旧口径的洞：只读工具去重只省执行不拦模型反复请求；
//! RepeatFailureTracker 只对失败签名警告一次、不拦截；
//! 同工具同参数成功重复（run_command/http/write_file）
//! 照常执行；零关键点要等 continuation 两窗（单聊 60 轮）
//! 才注入换思路。模型原地打转时 token 照烧、用户只看到
//! 同一步骤刷屏。
//!
//! 新口径（全部是执行前真拦截，不是事后警告）：
//! - 同工具同参数（JSON 键序无关）累计第 3 次起不执行，
//!   回注【死循环拦截】换路指令；但上次结果与再上次不同
//!   （状态在变，如轮询/改脚本后重跑出新报错）时计数重置，
//!   不误杀真进展。被拦尝试继续累计，指令逐次升级。
//! - write_file 同路径同内容第二次即拦（文件已是该内容）；
//!   同内容第三次回写（A-B-A 横跳）拦；近似内容（行集
//!   Jaccard >= 0.80）连续写且中间没跑任何验证工具，
//!   第三次拦——写完先验证，别微调重写。写后跑过别的
//!   工具（验证反馈）则近似连写计数清零，正常迭代放行。
//! - 零关键点轮次上限（单聊 8 / 各路 6，构造时传）：到限
//!   注入【死循环·强制换假设】并把本段用过的精确调用签名
//!   拉黑——换假设后原样重跑旧探针会被执行前拦截，直到
//!   出现关键点或成功改文件/装工具（改完重跑是真进展）。
//!   连续多段零关键点指令逐级升级（换假设→禁当前入口→
//!   复核前提换完全不同路线），不收尾、不判无解；
//!   continuation 的窗末裁决仍是最终收尾口径，本模块只
//!   把换思路提前并做实。
//! - 主路纠偏只读核对模式：纠偏调用可真用工具核对事实，
//!   但 write_file/env_install/extract_archive 与危险命令
//!   执行前拦截，纠偏不落盘、不与副路抢文件（routes 接线）。

use std::collections::{HashMap, HashSet};

/// 同工具同参数累计到此次数起拦截（第 3 次不执行）。
pub const REPEAT_BLOCK_AT: usize = 3;
/// 近似连写（无验证间隔）累计到此次数起拦截。
pub const NEAR_WRITE_BLOCK_AT: usize = 3;
/// 近似判定：归一化行集 Jaccard 下限。
pub const NEAR_WRITE_SIMILARITY: f64 = 0.80;
/// 单聊主路零关键点轮次上限（到限强制换假设）。
pub const ZERO_KEYPOINT_CAP_MAIN: usize = 8;
/// 多智能体各路零关键点轮次上限（首窗 12 轮内先换一次）。
pub const ZERO_KEYPOINT_CAP_LANE: usize = 6;
/// 签名账本上限，超限整体清账防长跑无界增长（清账后
/// 重新计数，最坏多放行两轮重复，不影响正确性）。
const LEDGER_CAP: usize = 512;

type Sig = (u64, u64);

fn hash_pair(text: &str) -> Sig {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut h);
    // FNV-1a 第二路，双哈希同键才算同签名，防单哈希碰撞误拦
    let mut fnv: u64 = 0xcbf2_9ce4_8422_2325;
    for b in text.bytes() {
        fnv ^= b as u64;
        fnv = fnv.wrapping_mul(0x0000_0100_0000_01b3);
    }
    (h.finish(), fnv)
}

/// 参数规范化：JSON 解析后重序列化（键序无关）；字符串值
/// 首尾空白不算差异。解析失败按原文 trim 计。
fn canonical_args(arguments_json: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(arguments_json) {
        Ok(v) => canonical_value(&v),
        Err(_) => arguments_json.trim().to_string(),
    }
}

fn canonical_value(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let inner: Vec<String> = keys
                .iter()
                .map(|k| format!("{k:?}:{}", canonical_value(&map[*k])))
                .collect();
            format!("{{{}}}", inner.join(","))
        }
        serde_json::Value::Array(items) => {
            let inner: Vec<String> = items.iter().map(canonical_value).collect();
            format!("[{}]", inner.join(","))
        }
        serde_json::Value::String(s) => format!("{:?}", s.trim()),
        other => other.to_string(),
    }
}

fn arg_str(arguments_json: &str, key: &str) -> String {
    serde_json::from_str::<serde_json::Value>(arguments_json)
        .ok()
        .and_then(|v| v.get(key).and_then(|x| x.as_str()).map(str::to_string))
        .unwrap_or_default()
}

/// 归一化行集：trim、去空行。近似判定只看行集合，
/// 顺序微调/空行增删不算新内容。
fn normalized_lines(content: &str) -> HashSet<String> {
    content
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect()
}

fn jaccard(a: &HashSet<String>, b: &HashSet<String>) -> f64 {
    if a.is_empty() && b.is_empty() {
        return 1.0;
    }
    let inter = a.intersection(b).count() as f64;
    let union = a.union(b).count() as f64;
    if union == 0.0 { 0.0 } else { inter / union }
}

#[derive(Debug, Clone)]
struct WriteRecord {
    content_sig: Sig,
    lines: HashSet<String>,
    /// 无验证间隔的近似连写次数（含本次基准写 = 1）。
    near_streak: usize,
    /// 本路径各内容版本写过几次（横跳检测）。
    versions: HashMap<Sig, usize>,
}

/// 一次执行前拦截：message 回注模型（工具结果位），
/// kind 供 routes 上屏/计量区分。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Block {
    pub kind: &'static str,
    pub message: String,
}

/// 校验类命令判定（与 memchain-agent is_verification_call
/// 同口径）：照步骤反复跑校验器是复现常态，豁免同参拦截。
pub fn is_verification_call(name: &str, arguments_json: &str) -> bool {
    let text = format!("{name} {arguments_json}").to_ascii_lowercase();
    ["verify", "verifier", "validator", "checker", "--check",
     "check.py", "check_flag", "tide_verify", "solution.py",
     "solve.py", "校验", "验证器", "校验器", "检查点对证"]
        .iter().any(|k| text.contains(k))
}

#[derive(Debug, Clone)]
pub struct LoopGuard {
    zero_keypoint_cap: usize,
    /// 复现模式（0.7.7）：零关键点不强制换假设/不拉黑旧探针，
    /// 回当前检查点对证；新唯一工具结果计进展；近似连写
    /// （小步微调脚本）豁免。校验命令任何模式都豁免同参拦截。
    reproduce: bool,
    /// 纠偏只读核对模式（主路纠偏真核对、不落盘）。
    correction_read_only: bool,
    /// 签名 -> (工具名, 累计尝试次数含被拦)。记工具名是
    /// 为改文件成功后只清非写工具的旧账（改完重跑同命令
    /// 是真进展），write 自身账保留防横跳绕过。
    counts: HashMap<Sig, (String, usize)>,
    /// 签名 -> 上次真执行结果哈希（结果变了重置计数）。
    last_result: HashMap<Sig, Sig>,
    /// 本段零关键点期间用过的签名（到限拉黑）。
    streak_sigs: HashSet<Sig>,
    /// 强制换假设后拉黑的旧探针签名（关键点/改文件/装
    /// 工具后解除对应项）。
    banned: HashSet<Sig>,
    /// 路径 -> 上次成功（或待确认）写入记录。
    writes: HashMap<String, WriteRecord>,
    /// 连续零关键点轮数。
    zero_keypoint_rounds: usize,
    /// 已强制换假设段数（指令升级用，关键点清零）。
    pivot_level: usize,
    total_blocks: usize,
}

impl LoopGuard {
    pub fn new(zero_keypoint_cap: usize) -> Self {
        Self {
            zero_keypoint_cap: zero_keypoint_cap.max(1),
            reproduce: false,
            correction_read_only: false,
            counts: HashMap::new(),
            last_result: HashMap::new(),
            streak_sigs: HashSet::new(),
            banned: HashSet::new(),
            writes: HashMap::new(),
            zero_keypoint_rounds: 0,
            pivot_level: 0,
            total_blocks: 0,
        }
    }

    /// 主路纠偏模式：可读可核对，落盘/部署/危险命令拦截。
    pub fn correction(zero_keypoint_cap: usize) -> Self {
        let mut g = Self::new(zero_keypoint_cap);
        g.correction_read_only = true;
        g
    }

    pub fn total_blocks(&self) -> usize {
        self.total_blocks
    }

    /// 标记复现模式（routes 按任务/提示检测后调用）。
    pub fn set_reproduce(&mut self, on: bool) { self.reproduce = on; }
    pub fn is_reproduce(&self) -> bool { self.reproduce }

    fn signature(name: &str, arguments_json: &str) -> Sig {
        hash_pair(&format!("{name}\n{}", canonical_args(arguments_json)))
    }

    /// 执行前检查：None=放行（已记账）；Some=拦截未执行，
    /// 调用方把 message 作为该工具的结果回注，且不要再对
    /// 本次调用 record_result（被拦文本每次不同，会误重置
    /// 计数）。同一调用只能 check 一次。
    pub fn check_call(&mut self, name: &str, arguments_json: &str) -> Option<Block> {
        if self.counts.len() > LEDGER_CAP {
            self.counts.clear();
            self.last_result.clear();
            self.streak_sigs.clear();
        }
        // 主路纠偏只读核对：先于重复计数，落盘类直接拦
        if self.correction_read_only {
            let mutating = matches!(name, "write_file" | "env_install" | "extract_archive")
                || (name == "run_command"
                    && crate::exec::destructive_command(&arg_str(arguments_json, "command")));
            if mutating {
                self.total_blocks += 1;
                return Some(Block {
                    kind: "correction-read-only",
                    message: format!(
                        "【纠偏只读拦截】主路纠偏只核对事实、不落盘：{name} 未执行。用 read_file/list_dir/recon_file/env_check/http_request 核对黑板声称的事实与文件现状，核对完只输出纠偏协议行（INTENT/ELIMINATE/GOAL）；要改文件/装工具写成 INTENT 交副路执行。"
                    ),
                });
            }
        }
        // 校验命令豁免：反复跑校验器/改参重跑是复现常态，
        // 不计同参、不拉黑（同文件同内容写规仍在 write 分支）
        if name != "write_file" && is_verification_call(name, arguments_json) {
            return None;
        }
        let sig = Self::signature(name, arguments_json);
        let n = {
            let e = self.counts.entry(sig)
                .or_insert_with(|| (name.to_string(), 0));
            e.1 += 1;
            e.1
        };
        self.streak_sigs.insert(sig);
        if self.banned.contains(&sig) {
            self.total_blocks += 1;
            return Some(Block {
                kind: "pivot-banned",
                message: format!(
                    "【死循环拦截·强制换假设】{name} 同参数是上一段零关键点路线的旧探针，已拉黑未执行（累计尝试 {n} 次）。换假设就换探针：改入口/改工具/改参数做能区分新假设的最小探针，或先成功改文件/装工具再重跑；原样重跑不会有新结论。"
                ),
            });
        }
        // write_file 专规（同内容第二次就拦，不等通用第三次；
        // 近似连写/横跳也在这里判）。放在拉黑判定之后、
        // 放行记账之前，被拦的 write 不留已写入假账。
        if name == "write_file" {
            if let Some(block) = self.check_write(arguments_json) {
                self.total_blocks += 1;
                return Some(block);
            }
            if n >= REPEAT_BLOCK_AT {
                // 同参第三次但写账已被失败回滚清掉等边角：
                // 通用规兜底拦，且不记写账
                self.total_blocks += 1;
                return Some(Block {
                    kind: "repeat-call",
                    message: format!(
                        "【死循环拦截】write_file 同参数已累计 {n} 次，本次未执行。先 read_file 核对文件现状、run_command 验证，再决定改什么；不要原样重写。"
                    ),
                });
            }
            self.commit_write(arguments_json);
            return None;
        }
        if n >= REPEAT_BLOCK_AT {
            self.total_blocks += 1;
            let shown: String = arguments_json.chars().take(120).collect();
            return Some(Block {
                kind: "repeat-call",
                message: format!(
                    "【死循环拦截】{name} 同参数已累计 {n} 次（{shown}），本次未执行：同调用同结果再跑也是同结论。停这条路换假设/换工具/换入口，先做能区分成败的最小探针；确需重跑先改变状态（改文件内容/装工具/换参数）再来。"
                ),
            });
        }
        None
    }

    fn check_write(&mut self, arguments_json: &str) -> Option<Block> {
        let path = arg_str(arguments_json, "path");
        let content = arg_str(arguments_json, "content");
        if path.is_empty() {
            return None; // 参数校验在执行层报，不在这里猜
        }
        let content_sig = hash_pair(&content);
        let lines = normalized_lines(&content);
        if let Some(rec) = self.writes.get(&path) {
            if rec.content_sig == content_sig {
                return Some(Block {
                    kind: "write-same-content",
                    message: format!(
                        "【死循环拦截】write_file {path} 与上次写入内容完全相同，未执行：文件已经是这个内容，重写不产生新信息。直接 run_command 验证当前版本，或换假设改出实质不同的内容；怀疑文件被外部改动先 read_file 核对现状。"
                    ),
                });
            }
            if rec.versions.get(&content_sig).copied().unwrap_or(0) >= 2 {
                return Some(Block {
                    kind: "write-oscillation",
                    message: format!(
                        "【死循环拦截】write_file {path} 这版内容之前已写过两次（版本来回横跳），未执行。停横跳：先跑验证分清哪版对、把证据写清，再决定保留哪版或换假设写新版。"
                    ),
                });
            }
            // 近似连写：小文件行集太少，Jaccard 不可靠，只靠
            // 同内容/横跳两规；大文件近似且无验证间隔才拦
            let sim = jaccard(&rec.lines, &lines);
            // 复现小步微调脚本是常态：近似连写豁免（同内容/
            // 横跳两规仍拦，不放行原地重写）
            if !self.reproduce
                && rec.lines.len() >= 5
                && lines.len() >= 5
                && sim >= NEAR_WRITE_SIMILARITY
                && rec.near_streak + 1 >= NEAR_WRITE_BLOCK_AT
            {
                return Some(Block {
                    kind: "write-near-duplicate",
                    message: format!(
                        "【死循环拦截】write_file {path} 与上次内容近似度 {:.0}%，且连续 {} 次微调重写中间没跑任何验证，未执行。先 run_command 验证当前版本拿反馈再改；没有新反馈的微调是原地打转，换假设或换入口。",
                        sim * 100.0,
                        rec.near_streak + 1
                    ),
                });
            }
        }
        None
    }

    /// 放行记账（乐观待确认）：同批并行同路径同内容第二个
    /// 会被同内容规拦下；真执行失败 record_result 回滚。
    fn commit_write(&mut self, arguments_json: &str) {
        let path = arg_str(arguments_json, "path");
        let content = arg_str(arguments_json, "content");
        if path.is_empty() {
            return;
        }
        let content_sig = hash_pair(&content);
        let lines = normalized_lines(&content);
        let rec = self.writes.entry(path).or_insert_with(|| WriteRecord {
            content_sig,
            lines: lines.clone(),
            near_streak: 0,
            versions: HashMap::new(),
        });
        let sim = jaccard(&rec.lines, &lines);
        if rec.versions.is_empty() {
            rec.near_streak = 1;
        } else if sim >= NEAR_WRITE_SIMILARITY {
            rec.near_streak += 1;
        } else {
            rec.near_streak = 1;
        }
        rec.content_sig = content_sig;
        rec.lines = lines;
        *rec.versions.entry(content_sig).or_insert(0) += 1;
    }

    /// 真执行后记账（被拦/去重缓存命中不要调）：
    /// - 结果与上次不同 = 状态在变，重复计数重置为 1；
    /// - 非 write 工具执行 = 验证反馈，近似连写计数清零；
    /// - write 成功 = 改了状态，解除旧探针拉黑（改完重跑
    ///   合法）；write 失败回滚 check 时的乐观记账；
    /// - env_install 成功 = 环境变了，解除拉黑并清重复账。
    pub fn record_result(
        &mut self,
        name: &str,
        arguments_json: &str,
        result_text: &str,
        is_error: bool,
    ) {
        if name == "write_file" {
            let path = arg_str(arguments_json, "path");
            let content_sig = hash_pair(&arg_str(arguments_json, "content"));
            if is_error {
                if let Some(rec) = self.writes.get_mut(&path) {
                    if rec.content_sig == content_sig {
                        if let Some(c) = rec.versions.get_mut(&content_sig) {
                            *c = c.saturating_sub(1);
                        }
                        rec.near_streak = rec.near_streak.saturating_sub(1);
                        // 回滚后 last 内容未知：清记录，下次写
                        // 按首写处理（失败重试不被误拦）
                        self.writes.remove(&path);
                    }
                }
            } else {
                self.banned.clear();
                // 改了文件 = 状态变了：非写工具旧账清零，
                // 改完重跑同命令/同探针不被误拦（零关键点
                // 拉黑与写横跳账仍在，原地打转仍会被抓）
                self.counts.retain(|_, (tool, _)| tool == "write_file");
                let keep: HashSet<Sig> = self.counts.keys().copied().collect();
                self.last_result.retain(|sig, _| keep.contains(sig));
            }
        } else {
            // 验证反馈：近似连写 streak 清零（保留版本账）
            for rec in self.writes.values_mut() {
                rec.near_streak = 0;
            }
            if name == "env_install" && !is_error {
                self.banned.clear();
                self.counts.clear();
                self.last_result.clear();
                return;
            }
        }
        let sig = Self::signature(name, arguments_json);
        let result_sig = hash_pair(result_text);
        if let Some(prev) = self.last_result.insert(sig, result_sig) {
            if prev != result_sig {
                // 结果变了：这不是死循环，计数从本次重起
                self.counts.insert(sig, (name.to_string(), 1));
            }
        }
    }

    /// 每轮工具执行完记账：keypoints>0 清零全部停滞状态；
    /// 连续零关键点到上限返回强制换假设注入文本（并拉黑
    /// 本段旧探针），否则 None。new_results 只作指令措辞
    /// 参考——有新输出无关键点同样算没突破，不豁免。
    pub fn record_round(&mut self, keypoints: usize, new_results: usize) -> Option<String> {
        // 复现模式：新唯一工具结果即进展（中间步产数值不含
        // 成功词也算推进检查点），不误判零关键点换假设
        if self.reproduce && new_results > 0 {
            self.zero_keypoint_rounds = 0;
            self.pivot_level = 0;
            self.streak_sigs.clear();
            self.banned.clear();
            return None;
        }
        if keypoints > 0 {
            self.zero_keypoint_rounds = 0;
            self.pivot_level = 0;
            self.streak_sigs.clear();
            self.banned.clear();
            return None;
        }
        self.zero_keypoint_rounds += 1;
        if self.zero_keypoint_rounds < self.zero_keypoint_cap {
            return None;
        }
        self.zero_keypoint_rounds = 0;
        self.pivot_level += 1;
        // 复现模式不拉黑旧探针：检查点重试/校验重跑合法
        let banned_n = if self.reproduce { 0 } else { self.streak_sigs.len() };
        if self.reproduce {
            self.streak_sigs.clear();
        } else {
            self.banned.extend(self.streak_sigs.drain());
        }
        let level = self.pivot_level;
        let cap = self.zero_keypoint_cap;
        let fresh = if new_results > 0 {
            "有新输出但没形成已验证关键点"
        } else {
            "连新输出都没有"
        };
        if self.reproduce {
            return Some(format!(
                "【复现检查点对证】已连续 {cap} 轮无新结果（{fresh}）：不换假设不找巧路，回当前检查点逐项对证期望/观测差（参数/版本/输入），差在哪补哪，仍按 WP 顺序推进；反复跑校验命令合法。禁止说没有解/解不出来，用户粘贴的 WP/flag 是验收目标不许当诱饵淘汰。"
            ));
        }
        let directive = match level {
            1 => "停当前做法，列至少 3 个互斥假设按成本排序，各做一个能区分成败的最小探针（出题人角度巧路/常规正路/换入口工具），证伪即淘汰；缺工具 env_install 自动部署。",
            2 => "当前入口/工具组合禁用：换数据源、换工具、换入口再探；先写清每个新假设的证伪条件再动手，不许沿旧路线微调参数续跑。",
            _ => "复核前提：重读任务/题面/附件原文查有没有看漏的约束与入口，换完全不同的路线（不同工具链/不同数据面）；仍无突破就报未突破+已试证据+下一步，不许判无解、不许原地续跑。",
        };
        Some(format!(
            "【死循环·强制换假设】已连续 {cap} 轮零关键点（{fresh}），第 {level} 次强制换假设：{directive}本段 {banned_n} 个旧探针调用已拉黑，原样重跑会被系统拦截；先成功改文件/装工具改变状态后才可重跑旧命令。禁止说没有解/解不出来。"
        ))
    }

    /// 当前连续零关键点轮数（上屏/测试用）。
    pub fn zero_keypoint_rounds(&self) -> usize {
        self.zero_keypoint_rounds
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cmd(c: &str) -> String {
        format!(r#"{{"command":{c:?}}}"#)
    }
    fn write(path: &str, content: &str) -> String {
        serde_json::json!({"path": path, "content": content}).to_string()
    }

    #[test]
    fn third_identical_call_blocked_key_order_insensitive() {
        let mut g = LoopGuard::new(8);
        let a = r#"{"url":"http://x/1","method":"GET"}"#;
        let b = r#"{ "method" : "GET" , "url" : "http://x/1" }"#;
        assert!(g.check_call("http_request", a).is_none());
        g.record_result("http_request", a, "200 same", false);
        assert!(g.check_call("http_request", b).is_none(), "键序不同同参数计第二次");
        g.record_result("http_request", b, "200 same", false);
        let block = g.check_call("http_request", a).expect("第三次同参数必须拦");
        assert_eq!(block.kind, "repeat-call");
        assert!(block.message.contains("死循环拦截") && block.message.contains("换假设"));
        // 被拦后继续撞：继续拦且计数升级
        let again = g.check_call("http_request", a).expect("第四次仍拦");
        assert!(again.message.contains("累计 4 次"), "{}", again.message);
        // 换参数放行
        assert!(g.check_call("http_request", r#"{"url":"http://x/2"}"#).is_none());
    }

    #[test]
    fn changing_result_resets_repeat_count() {
        let mut g = LoopGuard::new(8);
        // 轮询/改脚本重跑：结果每次不同，不误杀
        for i in 0..5 {
            assert!(g.check_call("run_command", &cmd("check.sh")).is_none(), "第{i}次");
            g.record_result("run_command", &cmd("check.sh"), &format!("state {i}"), false);
        }
        // 结果稳定不变后：再两次同结果，第三次拦
        assert!(g.check_call("run_command", &cmd("check.sh")).is_none());
        g.record_result("run_command", &cmd("check.sh"), "state 4", false);
        assert!(g.check_call("run_command", &cmd("check.sh")).is_some());
    }

    #[test]
    fn write_same_content_blocked_second_time() {
        let mut g = LoopGuard::new(8);
        let w = write("solve.py", "print(1)\n");
        assert!(g.check_call("write_file", &w).is_none());
        g.record_result("write_file", &w, "已写入 solve.py", false);
        let block = g.check_call("write_file", &w).expect("同内容第二次必须拦");
        assert_eq!(block.kind, "write-same-content");
        // 实质改内容放行
        let w2 = write("solve.py", "print(2)\nprint(3)\n");
        assert!(g.check_call("write_file", &w2).is_none());
        g.record_result("write_file", &w2, "已写入", false);
        // 另一路径同内容不拦
        assert!(g.check_call("write_file", &write("other.py", "print(1)\n")).is_none());
    }

    #[test]
    fn write_failure_rolls_back_retry_allowed() {
        let mut g = LoopGuard::new(8);
        let w = write("a.txt", "hello");
        assert!(g.check_call("write_file", &w).is_none());
        g.record_result("write_file", &w, "写文件失败：权限", true);
        assert!(g.check_call("write_file", &w).is_none(), "失败后同内容重试放行");
    }

    #[test]
    fn write_oscillation_blocked() {
        let mut g = LoopGuard::new(8);
        let a = write("s.py", "version A\nline2\n");
        let b = write("s.py", "version B\nline2\n");
        for w in [&a, &b, &a, &b] {
            assert!(g.check_call("write_file", w).is_none(), "A-B-A-B 各两次内放行");
            g.record_result("write_file", w, "已写入", false);
            // 中间跑验证也不解除横跳账
            assert!(g.check_call("run_command", &cmd("python s.py")).is_none());
            g.record_result("run_command", &cmd("python s.py"), "out", false);
        }
        let block = g.check_call("write_file", &a).expect("第三次回写 A 必须拦");
        assert_eq!(block.kind, "write-oscillation");
    }

    #[test]
    fn near_duplicate_writes_without_verification_blocked() {
        let mut g = LoopGuard::new(8);
        let base: Vec<String> = (0..20).map(|i| format!("line{i} = {i}")).collect();
        let v = | tweak: usize| {
            let mut lines = base.clone();
            lines[tweak] = format!("line{tweak} = 999");
            write("big.py", &lines.join("\n"))
        };
        assert!(g.check_call("write_file", &v(0)).is_none());
        g.record_result("write_file", &v(0), "已写入", false);
        assert!(g.check_call("write_file", &v(1)).is_none(), "近似第二次先放行");
        g.record_result("write_file", &v(1), "已写入", false);
        let block = g.check_call("write_file", &v(2)).expect("无验证近似连写第三次拦");
        assert_eq!(block.kind, "write-near-duplicate");
        assert!(block.message.contains("验证"), "{}", block.message);
    }

    #[test]
    fn near_writes_with_verification_between_allowed() {
        let mut g = LoopGuard::new(8);
        let base: Vec<String> = (0..20).map(|i| format!("line{i} = {i}")).collect();
        for tweak in 0..4 {
            let mut lines = base.clone();
            lines[tweak] = format!("line{tweak} = 999");
            let w = write("big.py", &lines.join("\n"));
            assert!(g.check_call("write_file", &w).is_none(), "写-跑-改迭代第{tweak}轮放行");
            g.record_result("write_file", &w, "已写入", false);
            assert!(g.check_call("run_command", &cmd("python big.py")).is_none());
            g.record_result(
                "run_command",
                &cmd("python big.py"),
                &format!("error at {tweak}"),
                true,
            );
        }
    }

    #[test]
    fn zero_keypoint_cap_forces_pivot_and_bans_old_probes() {
        let mut g = LoopGuard::new(3);
        // 三轮零关键点，每轮一个探针
        for i in 0..3 {
            let c = cmd(&format!("probe{i}"));
            assert!(g.check_call("run_command", &c).is_none());
            g.record_result("run_command", &c, "nothing", false);
            let msg = g.record_round(0, 1);
            if i < 2 {
                assert!(msg.is_none(), "未到上限不注入");
            } else {
                let m = msg.expect("到上限强制换假设");
                assert!(m.contains("强制换假设") && m.contains("互斥假设"), "{m}");
            }
        }
        // 旧探针原样重跑被拉黑拦截
        let block = g.check_call("run_command", &cmd("probe0")).expect("旧探针拉黑");
        assert_eq!(block.kind, "pivot-banned");
        // 新探针放行
        assert!(g.check_call("run_command", &cmd("new-entry")).is_none());
        // 成功改文件后旧命令可重跑（状态已变）
        let w = write("s.py", "new approach\n");
        assert!(g.check_call("write_file", &w).is_none());
        g.record_result("write_file", &w, "已写入", false);
        assert!(g.check_call("run_command", &cmd("probe1")).is_none());
    }

    #[test]
    fn keypoint_resets_streak_and_escalation() {
        let mut g = LoopGuard::new(2);
        assert!(g.record_round(0, 0).is_none());
        assert!(g.record_round(0, 0).is_some(), "第一段换假设");
        assert!(g.record_round(0, 0).is_none());
        let m2 = g.record_round(0, 0).expect("第二段");
        assert!(m2.contains("第 2 次") && m2.contains("禁用"), "{m2}");
        // 关键点清零：之后重新累计且等级回 1
        assert!(g.record_round(1, 1).is_none());
        assert_eq!(g.zero_keypoint_rounds(), 0);
        assert!(g.record_round(0, 0).is_none());
        let m3 = g.record_round(0, 0).expect("清零后第一段");
        assert!(m3.contains("第 1 次"), "{m3}");
    }

    #[test]
    fn correction_mode_blocks_mutating_allows_reading() {
        let mut g = LoopGuard::correction(6);
        assert!(g.check_call("read_file", r#"{"path":"a.txt"}"#).is_none());
        assert!(g.check_call("recon_file", r#"{"path":"b.bin"}"#).is_none());
        let b = g.check_call("write_file", &write("a.txt", "x")).expect("纠偏不落盘");
        assert_eq!(b.kind, "correction-read-only");
        assert!(g.check_call("env_install", r#"{"tools":["nmap"]}"#).is_some());
        assert!(g.check_call("extract_archive", r#"{"path":"a.zip"}"#).is_some());
        // 普通核对命令放行，危险命令拦
        assert!(g.check_call("run_command", &cmd("ls -la")).is_none());
        assert!(g.check_call("run_command", &cmd("rm -rf /tmp/x")).is_some());
    }

    #[test]
    fn banned_write_leaves_no_false_write_record() {
        // 零关键点段内写过 s.py，换假设拉黑后同写被拦；
        // 被拦不能记成已写入——解除拉黑后改内容写应放行，
        // 且原内容写不被同内容规误拦（它从未真执行第二次）
        let mut g = LoopGuard::new(1);
        let w = write("s.py", "v1\n");
        assert!(g.check_call("write_file", &w).is_none());
        g.record_result("write_file", &w, "已写入", false);
        assert!(g.record_round(0, 1).is_some(), "1轮零关键点即换假设");
        let block = g.check_call("write_file", &w).expect("旧探针拉黑");
        assert_eq!(block.kind, "pivot-banned");
        // 成功装工具解除拉黑后，写新内容放行
        assert!(g.check_call("env_install", r#"{"tools":["x"]}"#).is_none());
        g.record_result("env_install", r#"{"tools":["x"]}"#, "已部署", false);
        assert!(g.check_call("write_file", &write("s.py", "v2\n")).is_none());
    }

    #[test]
    fn verification_command_exempt_from_repeat_block() {
        // 照步骤反复跑校验器是复现常态，任何模式不拦
        let mut g = LoopGuard::new(8);
        for _ in 0..5 {
            assert!(g.check_call("run_command",
                &cmd("python tide_verify.py flag{x}")).is_none());
            g.record_result("run_command",
                &cmd("python tide_verify.py flag{x}"), "FAIL layer2", false);
        }
        assert!(is_verification_call("run_command",
            &cmd("./checker --check solution.py")));
    }

    #[test]
    fn reproduce_round_new_result_is_progress_no_pivot_ban() {
        let mut g = LoopGuard::new(2);
        g.set_reproduce(true);
        // 新唯一结果计进展：不触发换假设
        assert!(g.record_round(0, 1).is_none());
        assert!(g.record_round(0, 1).is_none());
        // 无新结果到限：回检查点对证，不拉黑旧探针
        let c = cmd("probe-step");
        assert!(g.check_call("run_command", &c).is_none());
        g.record_result("run_command", &c, "nothing", false);
        assert!(g.record_round(0, 0).is_none());
        let m = g.record_round(0, 0).expect("到限回检查点");
        assert!(m.contains("检查点对证") && m.contains("不换假设"), "{m}");
        assert!(g.check_call("run_command", &c).is_none(),
            "复现不拉黑检查点重试");
    }

    #[test]
    fn env_install_success_clears_repeat_ledger() {
        let mut g = LoopGuard::new(8);
        for _ in 0..2 {
            assert!(g.check_call("run_command", &cmd("nmap -sV x")).is_none());
            g.record_result("run_command", &cmd("nmap -sV x"), "command not found", true);
        }
        assert!(g.check_call("env_install", r#"{"tools":["nmap"]}"#).is_none());
        g.record_result("env_install", r#"{"tools":["nmap"]}"#, "已部署 nmap", false);
        // 装好后同命令重跑不被旧账拦
        assert!(g.check_call("run_command", &cmd("nmap -sV x")).is_none());
    }
}
