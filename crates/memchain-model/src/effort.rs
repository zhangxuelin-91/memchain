//! 推理等级（滑杆五档）到各厂商真实请求参数的映射。
//!
//! 背景（0.5.3 审计）：滑杆有极低/低/中/高/极高五档，但前端把
//! 极低压成 low、极高压成 high、中档不发参数，后端又对所有厂商
//! 无差别塞 `reasoning_effort=low|high`——五档实际只有三档，且
//! Anthropic 兼容层明确忽略 `reasoning_effort`、Qwen/硅基流动
//! 用的是 `enable_thinking`+`thinking_budget`，装支持是假的。
//!
//! 本模块是唯一映射表：按提供商（id 或 API 地址域名）+ 模型名
//! 把五档翻成厂商真参数。厂商只有三/四档时如实钳制到最近档
//! （[`EffortOutcome::Clamped`]，界面同步标注同档）；厂商/模型
//! 根本没有推理控制时不发任何参数
//! （[`EffortOutcome::Unsupported`]）；未收录的自定义
//! OpenAI 兼容上游按原样透传 `reasoning_effort` 五档值，但
//! 标注未验证（[`EffortOutcome::PassthroughUnverified`]），
//! 界面明说是否生效取决于上游，不假装保证。
//!
//! 各厂商档位口径（2026-12 查官方/厂商文档）：
//! - OpenAI：`reasoning_effort`，取值随模型子集变化
//!   （gpt-5 原版 minimal..high；5.1 none/low/medium/high；
//!   5.2+/6 low..xhigh；o 系列 low/medium/high），非推理
//!   模型（如 gpt-4o）不支持该参数。
//! - DeepSeek：`reasoning_effort` 只有 none/low/high/max，
//!   官方别名 minimal→low、medium/xhigh→high；本表用
//!   none/low/high/high/max，中/高同档并标注。
//! - Anthropic 兼容层：`reasoning_effort` 被官方忽略，真控制
//!   是 `thinking={type:enabled,budget_tokens:N}`（N≥1024 且
//!   小于 max_tokens）；自适应思考模型（Claude 5/Fable/
//!   Opus 4.6+ 等）budget 不生效，另带 `output_config.effort`
//!   并标注未验证。
//! - Gemini 兼容层：`reasoning_effort` minimal/low/medium/
//!   high，xhigh 仅 gemini-4-neon/hydrogen；新模型 minimal
//!   地板为 low。
//! - Qwen/DashScope、硅基流动：`enable_thinking` +
//!   `thinking_budget`（硅基流动 128..=32768），五档给五个
//!   不同预算，真区分。DashScope 上的 DeepSeek/Kimi-K3
//!   模型走各自的 reasoning_effort 口径。
//! - GLM（5.x）/Kimi-K3：`reasoning_effort` low/high/max
//!   （GLM 另带 thinking.type，5.3+ 不能关思考）。
//! - Groq/xAI：按模型子集钳制；不支持的模型不发参数。
//! - OpenRouter：统一 `reasoning={effort:<五档原样>}`，
//!   由网关翻成各厂商控制（非推理模型忽略，界面标注）。
//! - Ollama 兼容层：`reasoning_effort` none/low/medium/
//!   high/max（开关型本地模型上游会再折叠，界面标注）。

use serde_json::{json, Value};

/// 滑杆五档（与前端 EffortLevel 一一对应）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReasoningEffort {
    Minimal,
    Low,
    Medium,
    High,
    XHigh,
}

impl ReasoningEffort {
    pub const ALL: [ReasoningEffort; 5] = [
        ReasoningEffort::Minimal,
        ReasoningEffort::Low,
        ReasoningEffort::Medium,
        ReasoningEffort::High,
        ReasoningEffort::XHigh,
    ];

    pub fn parse(text: &str) -> Option<ReasoningEffort> {
        match text.trim() {
            "minimal" => Some(ReasoningEffort::Minimal),
            "low" => Some(ReasoningEffort::Low),
            "medium" => Some(ReasoningEffort::Medium),
            "high" => Some(ReasoningEffort::High),
            "xhigh" => Some(ReasoningEffort::XHigh),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            ReasoningEffort::Minimal => "minimal",
            ReasoningEffort::Low => "low",
            ReasoningEffort::Medium => "medium",
            ReasoningEffort::High => "high",
            ReasoningEffort::XHigh => "xhigh",
        }
    }

    fn idx(self) -> usize {
        match self {
            ReasoningEffort::Minimal => 0,
            ReasoningEffort::Low => 1,
            ReasoningEffort::Medium => 2,
            ReasoningEffort::High => 3,
            ReasoningEffort::XHigh => 4,
        }
    }
}

/// 一档映射的真实结果（界面标注与测试断言共用口径）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EffortOutcome {
    /// 参数已按厂商口径发出，且与相邻档不同。
    Applied,
    /// 厂商没有这一档，已钳制到最近档（与相邻档实际同参）。
    Clamped,
    /// 该厂商/模型没有推理控制：不发任何参数，不假装支持。
    Unsupported,
    /// 未收录上游原样透传，是否生效取决于上游模型。
    PassthroughUnverified,
}

fn set_effort(body: &mut Value, value: &str) {
    body["reasoning_effort"] = json!(value);
}

/// 五档 → 厂商三档 low/high/max 的通用钳制
/// （GLM 5.x、Kimi-K3、DashScope 上的 Kimi-K3）：
/// minimal→low、low→low、medium→high、high→high、xhigh→max。
fn low_high_max(effort: ReasoningEffort) -> (&'static str, EffortOutcome) {
    match effort {
        ReasoningEffort::Minimal => ("low", EffortOutcome::Clamped),
        ReasoningEffort::Low => ("low", EffortOutcome::Applied),
        ReasoningEffort::Medium => ("high", EffortOutcome::Clamped),
        ReasoningEffort::High => ("high", EffortOutcome::Applied),
        ReasoningEffort::XHigh => ("max", EffortOutcome::Applied),
    }
}

/// thinking_budget 五档（Qwen/DashScope、硅基流动共用）：
/// 128/1024/4096/16384/32768，档档不同。
fn apply_thinking_budget(body: &mut Value, effort: ReasoningEffort) -> EffortOutcome {
    const BUDGETS: [u32; 5] = [128, 1024, 4096, 16384, 32768];
    body["enable_thinking"] = json!(true);
    body["thinking_budget"] = json!(BUDGETS[effort.idx()]);
    EffortOutcome::Applied
}

/// 把滑杆档位写进 `/chat/completions` 请求体。
/// `provider_id` 是用户配置的提供商 id（可为自定义名），
/// `base_url` 是实际 API 地址；两者任一命中已知厂商即按该
/// 厂商口径映射。返回真实结果供调用方/测试核对。
pub fn apply_reasoning_effort(
    body: &mut Value,
    provider_id: &str,
    base_url: &str,
    model: &str,
    effort: ReasoningEffort,
) -> EffortOutcome {
    let pid = provider_id.trim().to_lowercase();
    let base = base_url.trim().to_lowercase();
    let m = model.trim().to_lowercase();
    let is = |ids: &[&str], hosts: &[&str]| {
        ids.iter().any(|id| *id == pid) || hosts.iter().any(|h| base.contains(h))
    };

    // OpenRouter：统一 reasoning 对象，五档原样。
    if is(&["openrouter"], &["openrouter.ai"]) {
        body["reasoning"] = json!({ "effort": effort.as_str() });
        return EffortOutcome::Applied;
    }

    // Anthropic 兼容层忽略 reasoning_effort，真控制是
    // thinking.budget_tokens；自适应模型 budget 不生效。
    if is(&["anthropic", "claude"], &["anthropic.com"]) {
        const BUDGETS: [u32; 5] = [1024, 2048, 8192, 16384, 32768];
        let budget = BUDGETS[effort.idx()];
        body["thinking"] = json!({ "type": "enabled", "budget_tokens": budget });
        // budget 必须小于 max_tokens/max_completion_tokens，
        // 不够就抬 max_tokens（留 4096 给正文），否则上游 400。
        let cap = body["max_completion_tokens"]
            .as_u64()
            .or_else(|| body["max_tokens"].as_u64());
        if cap.map_or(true, |c| c <= budget as u64) {
            body["max_tokens"] = json!(budget + 4096);
        }
        let adaptive = m.contains("fable")
            || m.contains("mythos")
            || m.contains("claude-opus-4-6")
            || m.contains("claude-opus-4-7")
            || m.contains("claude-opus-4-8")
            || m.contains("claude-sonnet-4-6")
            || m.contains("-opus-5")
            || m.contains("-sonnet-5")
            || m.contains("-haiku-5")
            || m.contains("claude-5");
        if adaptive {
            // 原生自适应口径 output_config.effort；兼容层是否
            // 转发未见官方承诺，标注未验证，不假装五档都真。
            let v = ["low", "low", "medium", "high", "xhigh"][effort.idx()];
            body["output_config"] = json!({ "effort": v });
            return EffortOutcome::PassthroughUnverified;
        }
        return EffortOutcome::Applied;
    }

    // DeepSeek 官方：none/low/high/max。
    if is(&["deepseek"], &["api.deepseek.com"]) {
        let (v, out) = match effort {
            ReasoningEffort::Minimal => ("none", EffortOutcome::Applied),
            ReasoningEffort::Low => ("low", EffortOutcome::Applied),
            ReasoningEffort::Medium => ("high", EffortOutcome::Clamped),
            ReasoningEffort::High => ("high", EffortOutcome::Applied),
            ReasoningEffort::XHigh => ("max", EffortOutcome::Applied),
        };
        set_effort(body, v);
        return out;
    }

    // Qwen / DashScope 兼容模式。
    if is(
        &["qwen", "dashscope", "alibaba", "bailian"],
        &["dashscope.aliyuncs.com", "qwencloud", "maas.aliyuncs.com"],
    ) {
        if m.contains("deepseek") {
            // DashScope 上的 DeepSeek：enable_thinking 开关 +
            // reasoning_effort low/high/max，thinking_budget 无效。
            match effort {
                ReasoningEffort::Minimal => {
                    body["enable_thinking"] = json!(false);
                    EffortOutcome::Applied
                }
                _ => {
                    body["enable_thinking"] = json!(true);
                    let (v, out) = match effort {
                        ReasoningEffort::Low => ("low", EffortOutcome::Applied),
                        ReasoningEffort::Medium => ("high", EffortOutcome::Clamped),
                        ReasoningEffort::High => ("high", EffortOutcome::Applied),
                        _ => ("max", EffortOutcome::Applied),
                    };
                    set_effort(body, v);
                    out
                }
            }
        } else if m.contains("kimi-k3") || m.contains("kimi-k3.1") {
            let (v, out) = low_high_max(effort);
            set_effort(body, v);
            out
        } else if ["qwen", "qvq", "qwq", "glm", "kimi", "minimax"]
            .iter()
            .any(|k| m.contains(k))
        {
            apply_thinking_budget(body, effort)
        } else {
            EffortOutcome::Unsupported
        }
    }
    // 硅基流动：enable_thinking + thinking_budget（128..32768）；
    // gpt-oss 例外走 reasoning_effort low/medium/high。
    else if is(&["siliconflow"], &["siliconflow."]) {
        if m.contains("gpt-oss") {
            let (v, out) = match effort {
                ReasoningEffort::Minimal => ("low", EffortOutcome::Clamped),
                ReasoningEffort::Low => ("low", EffortOutcome::Applied),
                ReasoningEffort::Medium => ("medium", EffortOutcome::Applied),
                ReasoningEffort::High => ("high", EffortOutcome::Applied),
                ReasoningEffort::XHigh => ("high", EffortOutcome::Clamped),
            };
            set_effort(body, v);
            out
        } else if [
            "qwen", "deepseek", "glm", "kimi", "minimax", "hunyuan", "qwq",
            "thinking", "-r1", "r1-", "z1",
        ]
        .iter()
        .any(|k| m.contains(k))
        {
            apply_thinking_budget(body, effort)
        } else {
            EffortOutcome::Unsupported
        }
    }
    // GLM / 智谱：5.x 有 low/high/max，5.3+ 不能关思考；
    // 4.5~4.7 等只有 thinking 开关。
    else if is(&["glm", "zhipu", "zai", "z.ai"], &["bigmodel.cn", "api.z.ai"]) {
        if m.contains("glm-5") {
            let no_disable = m.contains("glm-5.3") || m.contains("glm-5.4");
            if effort == ReasoningEffort::Minimal && !no_disable {
                body["thinking"] = json!({ "type": "disabled" });
                return EffortOutcome::Applied;
            }
            body["thinking"] = json!({ "type": "enabled" });
            let (v, out) = low_high_max(effort);
            set_effort(body, v);
            out
        } else if ["glm-4.5", "glm-4.6", "glm-4.7", "thinking", "glm-z1", "z1-"]
            .iter()
            .any(|k| m.contains(k))
        {
            // 只有开关：极低=关，其余=开（四档同参，如实钳制）。
            let on = effort != ReasoningEffort::Minimal;
            body["thinking"] = json!({ "type": if on { "enabled" } else { "disabled" } });
            if on {
                EffortOutcome::Clamped
            } else {
                EffortOutcome::Applied
            }
        } else {
            EffortOutcome::Unsupported
        }
    }
    // Kimi / Moonshot：K3 系 low/high/max；K2.6/K2.5 只有开关；
    // K2.7 恒思考无档位，不发参数。
    else if is(&["kimi", "moonshot"], &["moonshot.", "api.kimi."]) {
        if m.contains("kimi-k3") || m.contains("k3.1") || m == "k3" {
            let (v, out) = low_high_max(effort);
            set_effort(body, v);
            out
        } else if m.contains("kimi-k2.6") || m.contains("kimi-k2.5") {
            let on = effort != ReasoningEffort::Minimal;
            body["thinking"] = json!({ "type": if on { "enabled" } else { "disabled" } });
            if on {
                EffortOutcome::Clamped
            } else {
                EffortOutcome::Applied
            }
        } else {
            EffortOutcome::Unsupported
        }
    }
    // Groq：按模型子集，不支持的模型发了会 400，必须拦下。
    else if is(&["groq"], &["api.groq.com"]) {
        if m.contains("gpt-oss") {
            let (v, out) = match effort {
                ReasoningEffort::Minimal => ("low", EffortOutcome::Clamped),
                ReasoningEffort::Low => ("low", EffortOutcome::Applied),
                ReasoningEffort::Medium => ("medium", EffortOutcome::Applied),
                ReasoningEffort::High => ("high", EffortOutcome::Applied),
                ReasoningEffort::XHigh => ("high", EffortOutcome::Clamped),
            };
            set_effort(body, v);
            out
        } else if m.contains("qwen3.8") {
            let (v, out) = match effort {
                ReasoningEffort::Minimal => ("none", EffortOutcome::Applied),
                ReasoningEffort::Low => ("low", EffortOutcome::Applied),
                ReasoningEffort::Medium => ("medium", EffortOutcome::Applied),
                ReasoningEffort::High => ("high", EffortOutcome::Applied),
                ReasoningEffort::XHigh => ("high", EffortOutcome::Clamped),
            };
            set_effort(body, v);
            out
        } else if m.contains("muse-spark") {
            let (v, out) = match effort {
                ReasoningEffort::Minimal => ("low", EffortOutcome::Clamped),
                ReasoningEffort::Low => ("low", EffortOutcome::Applied),
                ReasoningEffort::Medium => ("medium", EffortOutcome::Applied),
                ReasoningEffort::High => ("high", EffortOutcome::Applied),
                ReasoningEffort::XHigh => ("xhigh", EffortOutcome::Applied),
            };
            set_effort(body, v);
            out
        } else if m.contains("qwen3") {
            // 老 qwen3 只有 none/default 两态。
            let (v, out) = match effort {
                ReasoningEffort::Minimal => ("none", EffortOutcome::Applied),
                _ => ("default", EffortOutcome::Clamped),
            };
            set_effort(body, v);
            out
        } else {
            EffortOutcome::Unsupported
        }
    }
    // xAI Grok：4.6/4.7 low..xhigh；4.5 low..high；
    // 4.3 none..high；3-mini 只有 low/high；其余无档位。
    else if is(&["xai", "grok"], &["api.x.ai"]) {
        let table: Option<[(&str, EffortOutcome); 5]> =
            if m.contains("grok-4.6") || m.contains("grok-4.7") {
                Some([
                    ("low", EffortOutcome::Clamped),
                    ("low", EffortOutcome::Applied),
                    ("medium", EffortOutcome::Applied),
                    ("high", EffortOutcome::Applied),
                    ("xhigh", EffortOutcome::Applied),
                ])
            } else if m.contains("grok-4.5") {
                Some([
                    ("low", EffortOutcome::Clamped),
                    ("low", EffortOutcome::Applied),
                    ("medium", EffortOutcome::Applied),
                    ("high", EffortOutcome::Applied),
                    ("high", EffortOutcome::Clamped),
                ])
            } else if m.contains("grok-4.3") {
                Some([
                    ("none", EffortOutcome::Applied),
                    ("low", EffortOutcome::Applied),
                    ("medium", EffortOutcome::Applied),
                    ("high", EffortOutcome::Applied),
                    ("high", EffortOutcome::Clamped),
                ])
            } else if m.contains("grok-3-mini") {
                Some([
                    ("low", EffortOutcome::Clamped),
                    ("low", EffortOutcome::Applied),
                    ("low", EffortOutcome::Clamped),
                    ("high", EffortOutcome::Applied),
                    ("high", EffortOutcome::Clamped),
                ])
            } else {
                None
            };
        match table {
            Some(t) => {
                let (v, out) = t[effort.idx()];
                set_effort(body, v);
                out
            }
            None => EffortOutcome::Unsupported,
        }
    }
    // Gemini 兼容层。
    else if is(
        &["google", "gemini"],
        &["generativelanguage.googleapis.com"],
    ) {
        if !(m.contains("gemini") || m.contains("gemma")) {
            return EffortOutcome::Unsupported;
        }
        let xhigh_ok = m.contains("gemini-4-neon") || m.contains("gemini-4-hydrogen");
        let minimal_floor_low = m.contains("gemini-4")
            || m.contains("gemini-3.8")
            || m.contains("gemini-3.7")
            || m.contains("gemini-3.1-pro");
        let (v, out) = match effort {
            ReasoningEffort::Minimal if minimal_floor_low => {
                ("low", EffortOutcome::Clamped)
            }
            ReasoningEffort::Minimal => ("minimal", EffortOutcome::Applied),
            ReasoningEffort::Low => ("low", EffortOutcome::Applied),
            ReasoningEffort::Medium => ("medium", EffortOutcome::Applied),
            ReasoningEffort::High => ("high", EffortOutcome::Applied),
            ReasoningEffort::XHigh if xhigh_ok => ("xhigh", EffortOutcome::Applied),
            ReasoningEffort::XHigh => ("high", EffortOutcome::Clamped),
        };
        set_effort(body, v);
        out
    }
    // Ollama 兼容层：none/low/medium/high/max。
    else if is(&["ollama"], &[":11434"]) {
        let v = ["none", "low", "medium", "high", "max"][effort.idx()];
        set_effort(body, v);
        // 开关型本地模型会在上游再折叠，标注未验证。
        EffortOutcome::PassthroughUnverified
    }
    // OpenAI：只有推理模型认 reasoning_effort，子集随代际。
    else if is(&["openai", "azure"], &["api.openai.com"]) {
        if m.contains("gpt-5-chat") || m.contains("chat-latest") {
            return EffortOutcome::Unsupported;
        }
        let table: Option<[(&str, EffortOutcome); 5]> = if m.contains("codex") {
            let xhigh_ok = ["5.1", "5.2", "5.3", "5.4", "5.5", "5.6", "gpt-6"]
                .iter()
                .any(|k| m.contains(k));
            Some([
                ("low", EffortOutcome::Clamped),
                ("low", EffortOutcome::Applied),
                ("medium", EffortOutcome::Applied),
                ("high", EffortOutcome::Applied),
                if xhigh_ok {
                    ("xhigh", EffortOutcome::Applied)
                } else {
                    ("high", EffortOutcome::Clamped)
                },
            ])
        } else if m.contains("gpt-6")
            || ["gpt-5.2", "gpt-5.3", "gpt-5.4", "gpt-5.5", "gpt-5.6"]
                .iter()
                .any(|k| m.contains(k))
        {
            Some([
                ("low", EffortOutcome::Clamped),
                ("low", EffortOutcome::Applied),
                ("medium", EffortOutcome::Applied),
                ("high", EffortOutcome::Applied),
                ("xhigh", EffortOutcome::Applied),
            ])
        } else if m.contains("gpt-5.1") {
            Some([
                ("none", EffortOutcome::Applied),
                ("low", EffortOutcome::Applied),
                ("medium", EffortOutcome::Applied),
                ("high", EffortOutcome::Applied),
                ("high", EffortOutcome::Clamped),
            ])
        } else if m.contains("gpt-5") {
            Some([
                ("minimal", EffortOutcome::Applied),
                ("low", EffortOutcome::Applied),
                ("medium", EffortOutcome::Applied),
                ("high", EffortOutcome::Applied),
                ("high", EffortOutcome::Clamped),
            ])
        } else if ["o1", "o3", "o4"].iter().any(|k| {
            m.starts_with(k) || m.contains(&format!("/{k}")) || m.contains(&format!("-{k}"))
        }) {
            Some([
                ("low", EffortOutcome::Clamped),
                ("low", EffortOutcome::Applied),
                ("medium", EffortOutcome::Applied),
                ("high", EffortOutcome::Applied),
                ("high", EffortOutcome::Clamped),
            ])
        } else {
            None
        };
        match table {
            Some(t) => {
                let (v, out) = t[effort.idx()];
                set_effort(body, v);
                out
            }
            None => EffortOutcome::Unsupported,
        }
    }
    // 未收录厂商/自定义 OpenAI 兼容上游：五档原样透传，
    // 是否生效取决于上游（界面明说），不压档、不装保证。
    else {
        set_effort(body, effort.as_str());
        EffortOutcome::PassthroughUnverified
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn bodies(pid: &str, base: &str, model: &str) -> Vec<(Value, EffortOutcome)> {
        ReasoningEffort::ALL
            .iter()
            .map(|e| {
                let mut body = json!({ "model": model, "messages": [] });
                let out = apply_reasoning_effort(&mut body, pid, base, model, *e);
                (body, out)
            })
            .collect()
    }

    fn distinct(pid: &str, base: &str, model: &str) -> usize {
        bodies(pid, base, model)
            .iter()
            .map(|(b, _)| b.to_string())
            .collect::<HashSet<_>>()
            .len()
    }

    fn efforts(pid: &str, base: &str, model: &str) -> Vec<String> {
        bodies(pid, base, model)
            .iter()
            .map(|(b, _)| {
                b["reasoning_effort"]
                    .as_str()
                    .unwrap_or("<none>")
                    .to_string()
            })
            .collect()
    }

    #[test]
    fn five_tiers_really_differ_where_vendor_supports() {
        // 预算型（Qwen/硅基流动）、OpenRouter、Anthropic 旧模型、
        // Ollama、自定义透传：五档五个不同请求体。
        for (pid, base, model) in [
            ("qwen", "", "qwen3-max"),
            ("siliconflow", "", "Qwen/Qwen3-32B"),
            ("openrouter", "", "openai/gpt-5"),
            ("anthropic", "", "claude-sonnet-4-5"),
            ("ollama", "", "qwen3:8b"),
            ("custom", "https://example.com/v1", "some-reasoner"),
        ] {
            assert_eq!(distinct(pid, base, model), 5, "{pid}/{model} 五档应全不同");
        }
        // Qwen 预算逐档递增且真带 enable_thinking。
        let bs = bodies("qwen", "", "qwen3-max");
        let budgets: Vec<u64> = bs
            .iter()
            .map(|(b, _)| b["thinking_budget"].as_u64().unwrap())
            .collect();
        assert_eq!(budgets, vec![128, 1024, 4096, 16384, 32768]);
        assert!(bs.iter().all(|(b, _)| b["enable_thinking"] == json!(true)));
        assert!(bs.iter().all(|(_, o)| *o == EffortOutcome::Applied));
        // OpenRouter 走 reasoning 对象而非 reasoning_effort。
        let bs = bodies("openrouter", "", "x/y");
        assert_eq!(bs[0].0["reasoning"]["effort"], "minimal");
        assert_eq!(bs[4].0["reasoning"]["effort"], "xhigh");
        assert!(bs.iter().all(|(b, _)| b.get("reasoning_effort").is_none()));
    }

    #[test]
    fn three_and_four_tier_vendors_clamp_honestly() {
        // DeepSeek：none/low/high/high/max，中档钳制标注。
        assert_eq!(
            efforts("deepseek", "", "deepseek-v4-flash"),
            vec!["none", "low", "high", "high", "max"]
        );
        let bs = bodies("deepseek", "", "deepseek-v4-flash");
        assert_eq!(bs[2].1, EffortOutcome::Clamped);
        assert_eq!(distinct("deepseek", "", "deepseek-v4-flash"), 4);
        // GLM-5.3 不能关思考：low/low/high/high/max + thinking enabled。
        assert_eq!(
            efforts("glm", "", "glm-5.3"),
            vec!["low", "low", "high", "high", "max"]
        );
        assert!(bodies("glm", "", "glm-5.3")
            .iter()
            .all(|(b, _)| b["thinking"]["type"] == "enabled"));
        // GLM-5.2 极低真关思考。
        let bs = bodies("glm", "", "glm-5.2");
        assert_eq!(bs[0].0["thinking"]["type"], "disabled");
        assert_eq!(bs[4].0["reasoning_effort"], "max");
        // Kimi-K3 同三档口径。
        assert_eq!(
            efforts("kimi", "", "kimi-k3"),
            vec!["low", "low", "high", "high", "max"]
        );
        // OpenAI 子集：gpt-5 原版无 xhigh，5.1 有 none 无 xhigh，
        // 5.2+/6 无 minimal 有 xhigh，o 系列只有 low/medium/high。
        assert_eq!(
            efforts("openai", "", "gpt-5"),
            vec!["minimal", "low", "medium", "high", "high"]
        );
        assert_eq!(
            efforts("openai", "", "gpt-5.1"),
            vec!["none", "low", "medium", "high", "high"]
        );
        assert_eq!(
            efforts("openai", "", "gpt-5.2"),
            vec!["low", "low", "medium", "high", "xhigh"]
        );
        assert_eq!(
            efforts("openai", "", "o3"),
            vec!["low", "low", "medium", "high", "high"]
        );
        // Gemini：xhigh 仅 neon/hydrogen，新模型 minimal 地板 low。
        assert_eq!(
            efforts("google", "", "gemini-3-flash"),
            vec!["minimal", "low", "medium", "high", "high"]
        );
        assert_eq!(
            efforts("google", "", "gemini-4-neon"),
            vec!["low", "low", "medium", "high", "xhigh"]
        );
        // Groq gpt-oss / xAI grok-4.6 子集钳制。
        assert_eq!(
            efforts("groq", "", "openai/gpt-oss-120b"),
            vec!["low", "low", "medium", "high", "high"]
        );
        assert_eq!(
            efforts("xai", "", "grok-4.6"),
            vec!["low", "low", "medium", "high", "xhigh"]
        );
    }

    #[test]
    fn unsupported_models_get_no_fake_parameter() {
        for (pid, model) in [
            ("openai", "gpt-4o"),
            ("openai", "gpt-5-chat-latest"),
            ("groq", "llama-3.3-70b-versatile"),
            ("xai", "grok-4.20-0309-reasoning"),
            ("kimi", "kimi-k2.7-code"),
            ("qwen", "text-embedding-v4"),
            ("siliconflow", "BAAI/bge-m3"),
            ("glm", "glm-4-flash"),
            ("google", "text-embedding-004"),
        ] {
            for (body, out) in bodies(pid, "", model) {
                assert_eq!(out, EffortOutcome::Unsupported, "{pid}/{model}");
                for key in [
                    "reasoning_effort",
                    "reasoning",
                    "thinking",
                    "enable_thinking",
                    "thinking_budget",
                ] {
                    assert!(body.get(key).is_none(), "{pid}/{model} 不应带 {key}");
                }
            }
        }
    }

    #[test]
    fn anthropic_uses_thinking_budget_not_ignored_effort() {
        let bs = bodies("anthropic", "", "claude-sonnet-4-5");
        assert!(bs.iter().all(|(b, _)| b.get("reasoning_effort").is_none()));
        let budgets: Vec<u64> = bs
            .iter()
            .map(|(b, _)| b["thinking"]["budget_tokens"].as_u64().unwrap())
            .collect();
        assert_eq!(budgets, vec![1024, 2048, 8192, 16384, 32768]);
        // max_tokens 被抬到 budget 之上，避免上游 400。
        assert!(bs
            .iter()
            .all(|(b, _)| b["max_tokens"].as_u64().unwrap()
                > b["thinking"]["budget_tokens"].as_u64().unwrap()));
        // 4-5 不是自适应模型，不能被 "-5" 误伤。
        assert!(bs.iter().all(|(_, o)| *o == EffortOutcome::Applied));
        // 自适应模型标注未验证并带 output_config.effort。
        let bs = bodies("anthropic", "", "claude-sonnet-5");
        assert!(bs
            .iter()
            .all(|(_, o)| *o == EffortOutcome::PassthroughUnverified));
        assert_eq!(bs[4].0["output_config"]["effort"], "xhigh");
    }

    #[test]
    fn provider_detected_by_base_url_and_custom_passthrough() {
        // 自定义 id 指向 DeepSeek 官方地址：按 DeepSeek 口径。
        assert_eq!(
            efforts("my-proxy", "https://api.deepseek.com/v1", "deepseek-v4-flash"),
            vec!["none", "low", "high", "high", "max"]
        );
        // 未收录上游五档原样透传（含 medium，不再省略/压档）。
        assert_eq!(
            efforts("custom", "https://example.com/v1", "m"),
            vec!["minimal", "low", "medium", "high", "xhigh"]
        );
        assert!(bodies("custom", "https://example.com/v1", "m")
            .iter()
            .all(|(_, o)| *o == EffortOutcome::PassthroughUnverified));
        assert_eq!(ReasoningEffort::parse("xhigh"), Some(ReasoningEffort::XHigh));
        assert_eq!(ReasoningEffort::parse("ultra"), None);
    }
}
