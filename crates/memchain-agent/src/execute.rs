//! 多智能体编排执行（第二阶段）：基于 [`plan_multi`] 的决策口径，
//! 真正驱动模型调用。商讨/分方向/单智能体的提示词与步骤口径
//! 与 sidecar `/api/multi` 逐项一致。
//!
//! 调用层注入式：执行器只依赖 [`AgentCaller`] trait，
//! 生产用 [`ModelCaller`]（memchain-model 客户端），测试用 mock。

use std::fmt;

use std::collections::HashMap;

use memchain_model::{ChatMessage, ChatOptions, ModelError, OpenAiClient, ProviderConfig};

use crate::{plan_multi, MultiMode, Slot};

/// 一步的执行结果（sidecar steps 的 agent/phase/text 口径）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepResult {
    pub agent: String,
    pub phase: String,
    pub text: String,
}

/// 编排结果（sidecar `{mode, steps, final}` 口径）。
/// 注意 single 模式 steps 为空、只有 final（与 sidecar 一致；
/// plan_multi 的单步计划只是决策口径，不进结果）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MultiOutcome {
    pub mode: MultiMode,
    pub steps: Vec<StepResult>,
    pub final_text: String,
}

/// 编排失败。文案可直接作 UI hint（sidecar 口径）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentError {
    /// 主槽位未选（sidecar 400）。
    NoMainSlot,
    /// 任务为空（sidecar 400）。
    EmptyTask,
    /// 槽位配置不合法（重复模型/超过主+两副/空 provider 或
    /// model，sidecar 400）：调用前拦下，不花冤枉调用费，
    /// 也不拿同一模型冒充多智能体商讨。
    BadSlots(String),
    /// 某一步模型调用失败；带 agent/phase 定位，message 为底层原因。
    Call {
        agent: String,
        phase: String,
        message: String,
    },
}

impl AgentError {
    /// 对外 HTTP 状态码口径：参数问题 400，调用失败 502。
    pub fn status_code(&self) -> u16 {
        match self {
            AgentError::NoMainSlot | AgentError::EmptyTask | AgentError::BadSlots(_) => 400,
            AgentError::Call { .. } => 502,
        }
    }
}

impl fmt::Display for AgentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AgentError::NoMainSlot => f.write_str("主智能体还没选模型：左侧「多智能体协同」里先选"),
            AgentError::EmptyTask => f.write_str("任务不能为空"),
            AgentError::BadSlots(m) => f.write_str(m),
            AgentError::Call {
                agent,
                phase,
                message,
            } => {
                write!(f, "{agent}（{phase}）调用失败：{message}")
            }
        }
    }
}

impl std::error::Error for AgentError {}

/// 注入式模型调用：给槽位 + system/user 提示词，返回模型文本。
/// 须 `Sync`：分方向模式会多线程并行调用副智能体。
pub trait AgentCaller: Sync {
    fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String>;
}

/// 闭包直接当 caller（简单场景/测试）。
impl<F> AgentCaller for F
where
    F: Fn(&Slot, &str, &str) -> Result<String, String> + Sync,
{
    fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String> {
        self(slot, system, user)
    }
}

/// 生产 caller：按槽位的 provider 解析出客户端（配置/密钥来源由
/// 调用方注入，如读 DB + 凭据文件），走非流式对话（sidecar call 口径）。
pub struct ModelCaller<F>
where
    F: Fn(&Slot) -> Result<OpenAiClient, ModelError> + Sync,
{
    resolve: F,
    options: ChatOptions,
}

impl<F> ModelCaller<F>
where
    F: Fn(&Slot) -> Result<OpenAiClient, ModelError> + Sync,
{
    pub fn new(resolve: F) -> Self {
        Self {
            resolve,
            options: ChatOptions::default(),
        }
    }

    pub fn with_options(resolve: F, options: ChatOptions) -> Self {
        Self { resolve, options }
    }
}

impl<F> AgentCaller for ModelCaller<F>
where
    F: Fn(&Slot) -> Result<OpenAiClient, ModelError> + Sync,
{
    fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String> {
        let client = (self.resolve)(slot).map_err(|e| e.to_string())?;
        let messages = vec![ChatMessage::system(system), ChatMessage::user(user)];
        client
            .chat_complete(&slot.model, &messages, &self.options)
            .map(|c| c.text)
            .map_err(|e| e.to_string())
    }
}

/// 生产 caller（目录版）：调用方把已配置提供商（含密钥，内存传入、
/// 不落盘）整表注入，编排按槽位 provider 查表建真实客户端。
/// core `multi.run` 用它；查不到的提供商按 sidecar resolveProvider
/// 口径报「未配置」400 类错误。客户端按 provider 缓存复用连接池。
pub struct DirectoryCaller {
    configs: HashMap<String, ProviderConfig>,
    clients: std::sync::Mutex<HashMap<String, OpenAiClient>>,
    options: ChatOptions,
}

impl DirectoryCaller {
    pub fn new(configs: Vec<ProviderConfig>) -> Self {
        Self::with_options(configs, ChatOptions::default())
    }

    pub fn with_options(configs: Vec<ProviderConfig>, options: ChatOptions) -> Self {
        Self {
            configs: configs
                .into_iter()
                .map(|c| (c.provider_id.clone(), c))
                .collect(),
            clients: std::sync::Mutex::new(HashMap::new()),
            options,
        }
    }

    fn client_for(&self, provider_id: &str) -> Result<OpenAiClient, String> {
        if let Some(c) = self.clients.lock().unwrap().get(provider_id) {
            return Ok(c.clone());
        }
        let cfg = self
            .configs
            .get(provider_id)
            .ok_or_else(|| format!("提供商 {provider_id} 未配置：先到设置 → 模型添加"))?;
        let client = OpenAiClient::new(cfg).map_err(|e| e.to_string())?;
        self.clients
            .lock()
            .unwrap()
            .insert(provider_id.to_string(), client.clone());
        Ok(client)
    }
}

impl AgentCaller for DirectoryCaller {
    fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String> {
        let client = self.client_for(&slot.provider_id)?;
        let messages = vec![ChatMessage::system(system), ChatMessage::user(user)];
        client
            .chat_complete(&slot.model, &messages, &self.options)
            .map(|c| c.text)
            .map_err(|e| e.to_string())
    }
}

/// 执行编排。`slots` 首个为主、其余为副（None 忽略）；
/// `mode` 为 auto/discuss/split/single（auto 默认商讨）；
/// `rounds` 商讨轮次钳制 1..=5。
pub fn execute_multi(
    caller: &dyn AgentCaller,
    slots: &[Option<Slot>],
    mode: &str,
    rounds: i64,
    task: &str,
) -> Result<MultiOutcome, AgentError> {
    execute_multi_with_progress(caller, slots, mode, rounds, task, &mut |_| {})
}

/// 同 [`execute_multi`]，每完成一步回调 `on_step`（UI 实时展示用）。
/// 分方向的副智能体并行执行，回调在全部完成后按副序号顺序触发。
pub fn execute_multi_with_progress(
    caller: &dyn AgentCaller,
    slots: &[Option<Slot>],
    mode: &str,
    rounds: i64,
    task: &str,
    on_step: &mut dyn FnMut(&StepResult),
) -> Result<MultiOutcome, AgentError> {
    let main = slots
        .first()
        .and_then(|s| s.as_ref())
        .ok_or(AgentError::NoMainSlot)?;
    if task.trim().is_empty() {
        return Err(AgentError::EmptyTask);
    }
    // 重复模型/超额槽位/空槽位在任何模型调用前拦截
    {
        let selected: Vec<&Slot> = slots.iter().filter_map(|s| s.as_ref()).collect();
        if selected.len() > 3 {
            return Err(AgentError::BadSlots(format!(
                "多智能体最多主+两副共 3 个模型，收到 {} 个：去掉多余的再试",
                selected.len()
            )));
        }
        for (i, slot) in selected.iter().enumerate() {
            if slot.provider_id.trim().is_empty() || slot.model.trim().is_empty() {
                return Err(AgentError::BadSlots(
                    "有智能体槽位没选完整模型：每个槽位都要选提供商和模型".to_string(),
                ));
            }
            if selected[..i].iter().any(|prev| {
                prev.provider_id.trim() == slot.provider_id.trim()
                    && prev.model.trim() == slot.model.trim()
            }) {
                return Err(AgentError::BadSlots(format!(
                    "多智能体不能重复选同一模型（{} / {}）：副智能体换一个不同模型再商讨",
                    slot.provider_id.trim(),
                    slot.model.trim()
                )));
            }
        }
    }
    let subs: Vec<&Slot> = slots.iter().skip(1).filter_map(|s| s.as_ref()).collect();
    let (mode, _plan) = plan_multi(slots, mode, rounds);

    let call = |slot: &Slot, agent: &str, phase: &str, system: &str, user: &str| {
        caller
            .call(slot, system, user)
            .and_then(|text| {
                if text.trim().is_empty() {
                    Err("模型返回了空回复（没有正文）".to_string())
                } else {
                    Ok(text)
                }
            })
            .map_err(|message| AgentError::Call {
                agent: agent.to_string(),
                phase: phase.to_string(),
                message,
            })
    };

    match mode {
        MultiMode::Single => {
            let text = call(
                main,
                "主智能体",
                "直接完成",
                "你是主智能体，直接完成任务。",
                task,
            )?;
            Ok(MultiOutcome {
                mode,
                steps: Vec::new(),
                final_text: text,
            })
        }
        MultiMode::Split => {
            // 主拆解 → 副并行 → 主汇总（sidecar split 口径）
            let plan_text = call(
                main,
                "主智能体",
                "拆解",
                &format!(
                    "你是主智能体，把任务拆成互不重叠的子方向，恰好 {} 个（有 {} 位副智能体并行执行），每行一个，只输出子任务列表，不要多拆也不要少拆。",
                    subs.len(),
                    subs.len()
                ),
                task,
            )?;
            let mut steps = vec![StepResult {
                agent: "主智能体".to_string(),
                phase: "拆解".to_string(),
                text: plan_text.clone(),
            }];
            on_step(&steps[0]);
            let parts = split_plan_parts(&plan_text);

            // scoped 线程真并行；结果按副序号回收，顺序稳定。
            // 任一副失败：等全部结束，报序号最靠前的失败（确定性优先于竞速）。
            let results: Vec<Result<StepResult, AgentError>> = std::thread::scope(|scope| {
                let handles: Vec<_> = subs
                    .iter()
                    .enumerate()
                    .map(|(i, slot)| {
                        // 主拆出的方向多于副人数时，多出的方向
                        // 并入最后一位副的 assignment 一起做，
                        // 不静默丢弃（汇总会假装全做完了）；
                        // 方向少于副人数时沿用首个方向兜底。
                        let part = if i + 1 == subs.len() && parts.len() > subs.len() {
                            parts[i..].join("\n")
                        } else {
                            parts
                                .get(i)
                                .or_else(|| parts.first())
                                .cloned()
                                .unwrap_or_else(|| task.to_string())
                        };
                        let user = format!("总任务：{task}\n你的子方向：{part}");
                        scope.spawn(move || {
                            let agent = format!("副智能体 {}", i + 1);
                            call(
                                slot,
                                &agent,
                                "分方向推理",
                                "你是副智能体，只完成分给你的子方向，给出具体结果。",
                                &user,
                            )
                            .map(|text| StepResult {
                                agent,
                                phase: "分方向推理".to_string(),
                                text,
                            })
                        })
                    })
                    .collect();
                handles
                    .into_iter()
                    .map(|h| {
                        h.join().unwrap_or_else(|_| {
                            Err(AgentError::Call {
                                agent: "副智能体".to_string(),
                                phase: "分方向推理".to_string(),
                                message: "执行线程异常退出".to_string(),
                            })
                        })
                    })
                    .collect()
            });
            // 单个副失败不拖垮整轮：失败如实记进步骤、主汇总
            // 时知道哪块缺了并说明；全部副都失败才整轮报错
            // （已花的主拆解不白费，也不用假结论糊弄）。
            let mut done = Vec::with_capacity(results.len());
            let mut first_err: Option<AgentError> = None;
            let mut any_ok = false;
            for (i, r) in results.into_iter().enumerate() {
                match r {
                    Ok(step) => {
                        any_ok = true;
                        done.push(step);
                    }
                    Err(e) => {
                        done.push(StepResult {
                            agent: format!("副智能体 {}", i + 1),
                            phase: "分方向推理".to_string(),
                            text: format!("（本子方向调用失败，未产出结果：{e}）"),
                        });
                        if first_err.is_none() {
                            first_err = Some(e);
                        }
                    }
                }
            }
            if !any_ok {
                return Err(first_err.expect("全部副失败必有首个错误"));
            }
            for step in &done {
                on_step(step);
            }
            steps.extend(done.iter().cloned());

            let joined = done
                .iter()
                .map(|d| format!("\n{}", d.text))
                .collect::<Vec<_>>()
                .join("\n\n");
            let final_text = call(
                main,
                "主智能体",
                "汇总",
                "你是主智能体，汇总各子方向结果，给出最终交付，说明取舍理由。",
                &format!("任务：{task}\n\n{joined}"),
            )?;
            Ok(MultiOutcome {
                mode,
                steps,
                final_text,
            })
        }
        MultiMode::Discuss => {
            // 商讨/共同推理：副轮流发言（后发言者看得到已有商讨），主裁决
            let rounds = rounds.clamp(1, 5);
            let mut steps = Vec::new();
            let mut transcript = String::new();
            // 单个副失败（密钥失效/限流）不拖垮整轮商讨：
            // 失败如实记进步骤与商讨记录、后续轮次跳过它
            // （不再对坏配置反复付费重试），其余副继续、主
            // 照常裁决并能看到谁缺席。全部副都失败才报错。
            let mut failed = vec![false; subs.len()];
            let mut first_err: Option<AgentError> = None;
            let mut any_ok = false;
            for r in 1..=rounds {
                for (i, slot) in subs.iter().enumerate() {
                    if failed[i] {
                        continue;
                    }
                    let role = if i == 0 {
                        "提出方案，尽量具体可执行"
                    } else {
                        "挑刺反驳，指出漏洞并给修正"
                    };
                    let agent = format!("副智能体 {}", i + 1);
                    let phase = format!("商讨第 {r} 轮");
                    let shown = if transcript.is_empty() {
                        "（无）"
                    } else {
                        &transcript
                    };
                    match call(
                        slot,
                        &agent,
                        &phase,
                        &format!(
                            "你是副智能体 {}，与同伴商讨。你的职责：{role}。结论要有依据，不要空话。",
                            i + 1
                        ),
                        &format!("任务：{task}\n\n已有商讨：\n{shown}\n\n第 {r} 轮，请发言。"),
                    ) {
                        Ok(text) => {
                            any_ok = true;
                            transcript.push_str(&format!("\n{text}\n"));
                            let step = StepResult { agent, phase, text };
                            on_step(&step);
                            steps.push(step);
                        }
                        Err(e) => {
                            failed[i] = true;
                            let text = format!("（本轮调用失败，未发言：{e}）");
                            transcript.push_str(&format!("\n{text}\n"));
                            let step = StepResult { agent, phase, text };
                            on_step(&step);
                            steps.push(step);
                            if first_err.is_none() {
                                first_err = Some(e);
                            }
                        }
                    }
                }
            }
            if !any_ok {
                return Err(first_err.expect("全部副失败必有首个错误"));
            }
            let final_text = call(
                main,
                "主智能体",
                "裁决",
                "你是主智能体，综合商讨给出最终结论，说明采纳与否决的理由。",
                &format!("任务：{task}\n\n商讨记录：{transcript}"),
            )?;
            Ok(MultiOutcome {
                mode,
                steps,
                final_text,
            })
        }
    }
}

/// 拆解结果切子方向：逐行剥掉列表前缀（`-`/`*`/数字/`.`/`、`/空白），
/// 去空行。与 sidecar 正则 `/^[-*\d.、\s]+/` 口径一致。
pub fn split_plan_parts(plan: &str) -> Vec<String> {
    plan.lines()
        .map(|line| {
            line.trim_start_matches(|c: char| {
                c == '-'
                    || c == '*'
                    || c == '.'
                    || c == '、'
                    || c.is_ascii_digit()
                    || c.is_whitespace()
            })
            .trim()
            .to_string()
        })
        .filter(|s| !s.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::parse_slot;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    fn slots(list: &[&str]) -> Vec<Option<Slot>> {
        list.iter().map(|s| parse_slot(s)).collect()
    }

    /// 记录每次调用 (provider, system, user) 的 mock；
    /// 回复由 responder 按 (provider, system) 决定。
    struct MockCaller {
        calls: Mutex<Vec<(String, String, String)>>,
        responder: Box<dyn Fn(&Slot, &str, &str) -> Result<String, String> + Sync>,
    }

    impl MockCaller {
        fn new<F>(responder: F) -> Self
        where
            F: Fn(&Slot, &str, &str) -> Result<String, String> + Sync + 'static,
        {
            Self {
                calls: Mutex::new(Vec::new()),
                responder: Box::new(responder),
            }
        }
    }

    impl AgentCaller for MockCaller {
        fn call(&self, slot: &Slot, system: &str, user: &str) -> Result<String, String> {
            self.calls.lock().unwrap().push((
                slot.provider_id.clone(),
                system.to_string(),
                user.to_string(),
            ));
            (self.responder)(slot, system, user)
        }
    }

    #[test]
    fn single_mode_calls_main_only_steps_empty() {
        let mock = MockCaller::new(|_, _, user| Ok(format!("完成：{user}")));
        let out = execute_multi(&mock, &slots(&["a / m1"]), "auto", 2, "写首诗").unwrap();
        assert_eq!(out.mode, MultiMode::Single);
        assert!(out.steps.is_empty(), "single 口径 steps 为空");
        assert_eq!(out.final_text, "完成：写首诗");
        assert_eq!(mock.calls.lock().unwrap().len(), 1);
        // 有副但显式 single 也只跑主
        let out = execute_multi(&mock, &slots(&["a / m1", "b / m2"]), "single", 2, "t").unwrap();
        assert_eq!(out.mode, MultiMode::Single);
    }

    #[test]
    fn discuss_rounds_transcript_and_roles() {
        let mock = MockCaller::new(|slot, system, _| {
            if system.contains("综合商讨") {
                Ok("裁决结论".into())
            } else {
                Ok(format!("{}的发言", slot.provider_id))
            }
        });
        let mut seen = Vec::new();
        let out = execute_multi_with_progress(
            &mock,
            &slots(&["main / m0", "sub1 / m1", "sub2 / m2"]),
            "auto",
            2,
            "做方案",
            &mut |s| seen.push(format!("{}:{}", s.agent, s.phase)),
        )
        .unwrap();
        assert_eq!(out.mode, MultiMode::Discuss);
        assert_eq!(out.steps.len(), 4);
        assert_eq!(out.final_text, "裁决结论");
        assert_eq!(
            seen,
            vec![
                "副智能体 1:商讨第 1 轮",
                "副智能体 2:商讨第 1 轮",
                "副智能体 1:商讨第 2 轮",
                "副智能体 2:商讨第 2 轮"
            ]
        );
        let calls = mock.calls.lock().unwrap();
        // 角色分工：副1 提方案、副2 挑刺
        assert!(calls[0].1.contains("提出方案"));
        assert!(calls[1].1.contains("挑刺反驳"));
        // 第 2 个发言者看得到第 1 个的发言；首轮显示（无）
        assert!(calls[0].2.contains("（无）"));
        assert!(calls[1].2.contains("sub1的发言"));
        // 主裁决拿到完整商讨记录
        assert!(calls[4].2.contains("商讨记录"));
        assert!(calls[4].2.contains("sub2的发言"));
    }

    #[test]
    fn split_parallel_parts_and_summary() {
        let mock = MockCaller::new(|slot, system, user| {
            if system.contains("拆成") {
                Ok("1. 方向甲\n2. 方向乙".into())
            } else if system.contains("汇总") {
                Ok(format!("汇总结果[{user}]"))
            } else {
                // 副各睡 300ms：并行总耗时应明显小于串行 600ms
                std::thread::sleep(Duration::from_millis(300));
                Ok(format!("{}完成", slot.provider_id))
            }
        });
        let start = Instant::now();
        let out = execute_multi(
            &mock,
            &slots(&["main / m0", "sub1 / m1", "sub2 / m2"]),
            "split",
            2,
            "大任务",
        )
        .unwrap();
        let elapsed = start.elapsed();
        assert_eq!(out.mode, MultiMode::Split);
        assert_eq!(out.steps.len(), 3);
        assert_eq!(out.steps[0].phase, "拆解");
        assert_eq!(out.steps[1].text, "sub1完成");
        assert_eq!(out.steps[2].text, "sub2完成");
        assert!(out.final_text.contains("sub1完成") && out.final_text.contains("sub2完成"));
        assert!(
            elapsed < Duration::from_millis(550),
            "副应并行执行，实际 {elapsed:?}"
        );
        // 子方向按序号分配
        let calls = mock.calls.lock().unwrap();
        let sub_users: Vec<&str> = calls
            .iter()
            .filter(|(_, s, _)| s.contains("只完成分给你的子方向"))
            .map(|(_, _, u)| u.as_str())
            .collect();
        assert!(sub_users.iter().any(|u| u.contains("方向甲")));
        assert!(sub_users.iter().any(|u| u.contains("方向乙")));
    }

    #[test]
    fn split_parts_parsing_and_fallback() {
        assert_eq!(
            split_plan_parts("- 甲\n* 乙\n3、丙\n  丁  \n\n"),
            vec!["甲", "乙", "丙", "丁"]
        );
        assert!(split_plan_parts("").is_empty());
        // 拆解只给一个方向、两个副：第二个副回落第一个方向（sidecar 口径）
        let mock = MockCaller::new(|_, system, _| {
            if system.contains("拆成") {
                Ok("唯一方向".into())
            } else if system.contains("汇总") {
                Ok("done".into())
            } else {
                Ok("ok".into())
            }
        });
        execute_multi(
            &mock,
            &slots(&["m / m0", "s1 / m1", "s2 / m2"]),
            "split",
            1,
            "t",
        )
        .unwrap();
        let calls = mock.calls.lock().unwrap();
        let sub_users: Vec<&str> = calls
            .iter()
            .filter(|(_, s, _)| s.contains("只完成分给你的子方向"))
            .map(|(_, _, u)| u.as_str())
            .collect();
        assert_eq!(sub_users.len(), 2);
        assert!(sub_users.iter().all(|u| u.contains("唯一方向")));
    }

    #[test]
    fn split_extra_parts_merged_and_sub_failure_degrades() {
        // 主拆出 4 个方向、只有 2 位副：多出的并入最后一位，
        // 不静默丢弃；拆解提示词带恰好人数
        let mock = MockCaller::new(|slot, system, _| {
            if system.contains("拆成") {
                assert!(system.contains("恰好 2 个"), "{system}");
                Ok("方向甲\n方向乙\n方向丙\n方向丁".into())
            } else if system.contains("汇总") {
                Ok("汇总".into())
            } else if slot.provider_id == "bad" {
                Err("限流 429".into())
            } else {
                Ok("做完".into())
            }
        });
        let out = execute_multi(
            &mock,
            &slots(&["main / m0", "sub1 / m1", "bad / m2"]),
            "split",
            1,
            "大任务",
        )
        .unwrap();
        let calls = mock.calls.lock().unwrap();
        let sub_users: Vec<&str> = calls
            .iter()
            .filter(|(_, s, _)| s.contains("只完成分给你的子方向"))
            .map(|(_, _, u)| u.as_str())
            .collect();
        assert!(
            sub_users
                .iter()
                .any(|u| u.contains("方向乙") && u.contains("方向丙") && u.contains("方向丁")),
            "多出方向应并入最后一位副: {sub_users:?}"
        );
        drop(calls);
        // bad 副失败记进步骤，主仍汇总（汇总输入含失败说明）
        assert!(out.steps[2].text.contains("调用失败"), "{:?}", out.steps[2]);
        assert_eq!(out.final_text, "汇总");
        // 全部副失败才报错
        let mock = MockCaller::new(|_, system, _| {
            if system.contains("拆成") {
                Ok("甲\n乙".into())
            } else {
                Err("全挂".into())
            }
        });
        let e = execute_multi(
            &mock,
            &slots(&["main / m0", "s1 / m1", "s2 / m2"]),
            "split",
            1,
            "t",
        )
        .unwrap_err();
        assert!(e.to_string().contains("副智能体 1"), "{e}");
    }

    #[test]
    fn validation_and_call_error_mapping() {
        let mock = MockCaller::new(|_, _, _| Ok("x".into()));
        let e = execute_multi(&mock, &[None, parse_slot("b / m2")], "auto", 2, "t").unwrap_err();
        assert_eq!(e, AgentError::NoMainSlot);
        assert_eq!(e.status_code(), 400);
        assert!(e.to_string().contains("主智能体还没选模型"));
        let e = execute_multi(&mock, &slots(&["a / m1"]), "auto", 2, "").unwrap_err();
        assert_eq!(e, AgentError::EmptyTask);

        // 商讨中单个副失败：降级继续（失败记进步骤、后续轮
        // 跳过坏副、主照常裁决），不整轮丢失
        let mock = MockCaller::new(|slot, _, _| {
            if slot.provider_id == "bad" {
                Err("模型接口 401：key 无效".into())
            } else {
                Ok("ok".into())
            }
        });
        let out = execute_multi(
            &mock,
            &slots(&["main / m0", "bad / m1", "sub2 / m2"]),
            "discuss",
            2,
            "t",
        )
        .unwrap();
        assert_eq!(out.final_text, "ok");
        assert!(
            out.steps[0].text.contains("调用失败") && out.steps[0].text.contains("401"),
            "{:?}",
            out.steps[0]
        );
        // 坏副只被调一次（第 2 轮跳过），好副两轮都发言
        let calls = mock.calls.lock().unwrap();
        assert_eq!(calls.iter().filter(|(p, _, _)| p == "bad").count(), 1);
        assert_eq!(calls.iter().filter(|(p, _, _)| p == "sub2").count(), 2);
        drop(calls);
        // 全部副都失败才整轮报错，带 agent/phase 定位
        let mock = MockCaller::new(|slot, _, _| {
            if slot.provider_id == "main" {
                Ok("ok".into())
            } else {
                Err("模型接口 401：key 无效".into())
            }
        });
        let e = execute_multi(
            &mock,
            &slots(&["main / m0", "bad / m1", "bad2 / m2"]),
            "discuss",
            2,
            "t",
        )
        .unwrap_err();
        assert_eq!(e.status_code(), 502);
        assert!(e.to_string().contains("副智能体 1（商讨第 1 轮）"), "{e}");
        assert!(e.to_string().contains("401"));

        // 重复模型/超 3 槽/空槽位调用前拦截（mock 一次都不该被调）
        let counting = MockCaller::new(|_, _, _| Ok("x".into()));
        for bad in [
            slots(&["a / m1", "a / m1"]),
            slots(&["a / m1", "b / m2", "a / m1"]),
            slots(&["a / m1", "b / m2", "c / m3", "d / m4"]),
            slots(&["a / m1", " / m2"]),
            slots(&["a / m1", "b / "]),
        ] {
            let e = execute_multi(&counting, &bad, "discuss", 2, "t").unwrap_err();
            assert_eq!(e.status_code(), 400, "{bad:?} -> {e}");
            assert!(matches!(e, AgentError::BadSlots(_)), "{e}");
        }
        // 同提供商不同模型放行；空回复是失败不是假成功
        let mock = MockCaller::new(|_, _, _| Ok("  ".into()));
        let e = execute_multi(&mock, &slots(&["a / m1"]), "single", 1, "t").unwrap_err();
        assert!(e.to_string().contains("空回复"), "{e}");
    }

    #[test]
    fn model_caller_wiring_against_loopback() {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;
        // 一次性回环服务器，验证 ModelCaller 真走 memchain-model 客户端
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut len = 0usize;
            loop {
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                if line == "\r\n" || line.is_empty() {
                    break;
                }
                if let Some(v) = line.to_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap_or(0);
                }
            }
            let mut buf = vec![0u8; len];
            reader.read_exact(&mut buf).unwrap();
            let body = r#"{"choices":[{"message":{"content":"主智能体答复"}}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
            String::from_utf8_lossy(&buf).into_owned()
        });
        let caller = ModelCaller::new(move |slot: &Slot| {
            OpenAiClient::new(&memchain_model::ProviderConfig::new(
                &slot.provider_id,
                &base,
                None,
            ))
        });
        let out = execute_multi(&caller, &slots(&["custom / m1"]), "auto", 1, "任务X").unwrap();
        assert_eq!(out.final_text, "主智能体答复");
        let request_body = server.join().unwrap();
        assert!(request_body.contains("任务X"), "{request_body}");
        assert!(request_body.contains("\"model\":\"m1\""), "{request_body}");
    }
    #[test]
    fn directory_caller_discuss_against_loopback_and_missing_provider() {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;
        // 多请求回环服务器：按请求体里的 system 关键词回不同文本，
        // 商讨 1 轮 = 副1 + 副2 + 主裁决共 3 次调用（同一 provider 复用）
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let mut bodies = Vec::new();
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut len = 0usize;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line == "\r\n" || line.is_empty() {
                        break;
                    }
                    if let Some(v) = line.to_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut buf = vec![0u8; len];
                reader.read_exact(&mut buf).unwrap();
                let req = String::from_utf8_lossy(&buf).into_owned();
                let reply = if req.contains("提出方案") {
                    "方案甲"
                } else if req.contains("挑刺反驳") {
                    "漏洞乙"
                } else {
                    "裁决丙"
                };
                bodies.push(req);
                let body = format!(r#"{{"choices":[{{"message":{{"content":"{reply}"}}}}]}}"#);
                let resp = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(resp.as_bytes()).unwrap();
            }
            bodies
        });
        let caller = DirectoryCaller::new(vec![memchain_model::ProviderConfig::new(
            "custom", &base, None,
        )]);
        let out = execute_multi(
            &caller,
            &slots(&["custom / m0", "custom / m1", "custom / m2"]),
            "discuss",
            1,
            "做方案",
        )
        .unwrap();
        assert_eq!(out.mode, MultiMode::Discuss);
        assert_eq!(out.steps.len(), 2);
        assert_eq!(out.steps[0].text, "方案甲");
        assert_eq!(out.steps[1].text, "漏洞乙");
        assert_eq!(out.final_text, "裁决丙");
        assert_eq!(server.join().unwrap().len(), 3);

        // 目录里没有的提供商 → sidecar「未配置」口径，带 agent/phase 定位
        let caller = DirectoryCaller::new(vec![]);
        let e = execute_multi(&caller, &slots(&["ghost / m0"]), "auto", 1, "t").unwrap_err();
        assert!(e.to_string().contains("提供商 ghost 未配置"), "{e}");
    }
}
