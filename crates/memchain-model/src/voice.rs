//! 语音上下文偏置（contextual biasing / 热词）纯逻辑，口径对齐
//! sidecar `/api/voice/*`：固定专有名词 + 上下文抽词作转写 prompt，
//! 同音词表纠错，转写模型挑选。sidecar 退役后由 Rust 直接服务。

pub const VOICE_FIXED_TERMS: &[&str] = &[
    "忆链", "MemChain", "链式记忆控制台", "TAG", "RAG", "SLC", "记错本",
    "提示词优化", "多智能体协同", "DeepSeek", "DSH", "凌盾研习社", "济南职业学院",
];

const VOICE_VARIANTS: &[(&str, &[&str])] = &[
    ("忆链", &["记忆链", "一链", "意链", "亿链", "易链", "忆练"]),
    ("MemChain", &["mem chain", "memory chain", "梦chain", "memchain"]),
    ("链式记忆控制台", &["链式控制台", "链式记忆控制太"]),
    ("记错本", &["记错版", "记错表"]),
    ("提示词优化", &["提示词优话", "提示词油画"]),
    ("多智能体协同", &["多智能体鞋同", "多智能体协通"]),
    ("凌盾研习社", &["凌盾研习射", "灵盾研习社"]),
];

/// 组热词表：固定词 + 调用方 extra + 上下文里《》引号词与英文专名，去重封顶 40。
pub fn voice_hotwords(context: &str, extra: &[String]) -> Vec<String> {
    let mut terms: Vec<String> = VOICE_FIXED_TERMS.iter().map(|s| s.to_string()).collect();
    let mut push = |t: &str, terms: &mut Vec<String>| {
        let t = t.trim();
        if t.chars().count() >= 2 && t.chars().count() <= 24 && !terms.iter().any(|x| x == t) {
            terms.push(t.to_string());
        }
    };
    for e in extra {
        push(e, &mut terms);
    }
    // 《》「」“” 引号内词
    let mut cur: Option<String> = None;
    for ch in context.chars() {
        match ch {
            '《' | '「' | '“' => cur = Some(String::new()),
            '》' | '」' | '”' => {
                if let Some(t) = cur.take() {
                    push(&t, &mut terms);
                }
            }
            _ => {
                if let Some(t) = cur.as_mut() {
                    t.push(ch);
                }
            }
        }
    }
    // 英文专名 token
    let mut tok = String::new();
    for ch in context.chars().chain(std::iter::once(' ')) {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            tok.push(ch);
        } else {
            if tok.len() >= 3 && tok.chars().next().is_some_and(|c| c.is_ascii_alphabetic()) {
                push(&tok.clone(), &mut terms);
            }
            tok.clear();
        }
    }
    terms.truncate(40);
    terms
}

/// 转写 prompt：Whisper 类模型把 prompt 作前文上下文偏置拼写（上限约 224 token）。
pub fn transcription_prompt(hotwords: &[String]) -> String {
    let s = format!("以下是中文对话，可能出现这些词：{}。", hotwords.join("、"));
    s.chars().take(380).collect()
}

/// 同音/近音词表纠错，返回 (纠正后文本, 修正清单)。
pub fn correct_voice_text(text: &str) -> (String, Vec<String>) {
    let mut out = text.to_string();
    let mut fixes = Vec::new();
    for (term, vars) in VOICE_VARIANTS {
        for v in *vars {
            if out.contains(v) {
                out = out.replace(v, term);
                fixes.push(format!("{v}→{term}"));
            }
        }
    }
    (out, fixes)
}

/// 挑转写模型：提供商模型列表里找 whisper/transcribe/asr 类，
/// 没有则按已知厂商默认（OpenAI/Groq/硅基流动），再没有返回 None。
pub fn pick_stt_model(models: &[String], base_url: &str) -> Option<String> {
    let hit = models.iter().find(|id| {
        let l = id.to_lowercase();
        ["whisper", "transcribe", "asr", "paraformer", "sensevoice", "funasr"]
            .iter()
            .any(|k| l.contains(k))
    });
    if let Some(m) = hit {
        return Some(m.clone());
    }
    if base_url.contains("api.openai.com") {
        Some("whisper-1".into())
    } else if base_url.contains("api.groq.com") {
        Some("whisper-large-v3-turbo".into())
    } else if base_url.contains("siliconflow") {
        Some("FunAudioLLM/SenseVoiceSmall".into())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hotwords_fixed_and_context() {
        let hw = voice_hotwords("我们在聊《忆链》与 DeepSeek 模型", &[]);
        assert!(hw.contains(&"忆链".to_string()));
        assert!(hw.contains(&"MemChain".to_string()));
        assert!(hw.contains(&"DeepSeek".to_string()));
        assert!(hw.len() <= 40);
    }

    #[test]
    fn correct_homophones() {
        let (text, fixes) = correct_voice_text("记忆链的记错版");
        assert_eq!(text, "忆链的记错本");
        assert_eq!(fixes.len(), 2);
    }

    #[test]
    fn pick_stt() {
        assert_eq!(
            pick_stt_model(&["chat".into(), "whisper-1".into()], "https://x/v1"),
            Some("whisper-1".into())
        );
        assert_eq!(
            pick_stt_model(&["chat".into()], "https://api.openai.com/v1"),
            Some("whisper-1".into())
        );
        assert_eq!(pick_stt_model(&["chat".into()], "https://api.deepseek.com/v1"), None);
    }

    #[test]
    fn prompt_contains_terms() {
        let p = transcription_prompt(&voice_hotwords("", &[]));
        assert!(p.contains("忆链") && p.contains("链式记忆控制台"));
    }
}
