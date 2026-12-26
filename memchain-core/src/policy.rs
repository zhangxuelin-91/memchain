//! sidecar 业务策略真值（自 sidecar/server.mjs 迁移）：
//! 邀请码猜测限速、MCP 打码 env 保存拦截、query 数值钳制、
//! Skill 检索目录参数拆分。sidecar 只做 HTTP 边界（来源 IP
//! 注入、query 原样透传），判定与状态都在 core；旧 core 配
//! 新 sidecar 时这批守卫随 core 缺席（前端打码守卫仍在），
//! 发布须 core 与 sidecar 同批（安装包），勿只热更新 sidecar。

use std::collections::HashMap;

/// 邀请码猜测限速：6 位码只有 90 万种，局域网里无限制试
/// join/pull/push 能在几十分钟内扫出房间并拉走工作区镜像。
/// 同来源 IP 一分钟窗口内错码满 20 次封一分钟；正常成员
/// 填错码的重试有前端退避（≤约 8 次/分钟），不受影响。
pub const TEAM_CODE_FAIL_LIMIT: u32 = 20;
pub const TEAM_CODE_WINDOW_MS: i64 = 60_000;
pub const TEAM_CODE_BLOCK_MS: i64 = 60_000;

#[derive(Debug, Clone, Copy, Default)]
struct RateEntry {
    count: u32,
    reset_at: i64,
    blocked_until: i64,
}

/// 按来源 IP 的错码限速状态机。状态只在队长机 teamRoom
/// 通道 core 进程内存（join/pull/push 同进程，见 sidecar
/// 通道划分）；进程重启清零与原 sidecar 内存口径一致。
#[derive(Debug, Default)]
pub struct TeamCodeRateLimiter {
    entries: HashMap<String, RateEntry>,
}

impl TeamCodeRateLimiter {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_blocked(&self, ip: &str, now_ms: i64) -> bool {
        self.entries
            .get(ip)
            .map(|e| e.blocked_until > now_ms)
            .unwrap_or(false)
    }

    /// 记一次错码（房间不存在/邀请码不对）。窗口过期先清零
    /// 再计数；满限即封禁并把窗口重置点推到解封时刻，
    /// 封禁期内不再累计（封禁判定在 handler 入口先行）。
    /// 成功 join 清零（第3轮）：正常成员先填错几次再填对，
    /// 旧错码计数不该继续累积把他封掉；只清未封禁条目，
    /// 封禁中不因一次成功（封禁期请求根本进不来）解封。
    pub fn note_success(&mut self, ip: &str, now_ms: i64) {
        if let Some(e) = self.entries.get(ip) {
            if e.blocked_until <= now_ms {
                self.entries.remove(ip);
            }
        }
    }

    pub fn note_failure(&mut self, ip: &str, now_ms: i64) {
        let e = self.entries.entry(ip.to_string()).or_default();
        if now_ms >= e.reset_at {
            e.count = 0;
            e.reset_at = now_ms + TEAM_CODE_WINDOW_MS;
            e.blocked_until = 0;
        }
        e.count += 1;
        if e.count >= TEAM_CODE_FAIL_LIMIT {
            e.blocked_until = now_ms + TEAM_CODE_BLOCK_MS;
            e.count = 0;
            e.reset_at = e.blocked_until;
        }
        if self.entries.len() > 1000 {
            self.entries
                .retain(|_, v| v.blocked_until > now_ms || v.reset_at > now_ms);
        }
    }
}

/// MCP 打码 env 拦截：GET 回传 env 是 ••••尾号，原样保存会把
/// 真值覆盖成打码串。命中返回人话原因（不回显值本身），
/// None=放行。入参为 (服务器名, [(env 键, env 值)])，
/// 非字符串 env 值由调用方先滤掉（与原 JS 口径一致）。
pub fn masked_mcp_env_hint<'a>(
    servers: impl IntoIterator<Item = (&'a str, impl IntoIterator<Item = (&'a str, &'a str)>)>,
) -> Option<String> {
    for (name, env) in servers {
        for (k, v) in env {
            if v.starts_with("••••") {
                let shown = if name.is_empty() { "未命名" } else { name };
                return Some(format!(
                    "MCP「{shown}」的环境变量 {k} 还是打码值，不能保存：\
                     请重新填写真实值后再保存，直接保存会把已存的真实值覆盖掉"
                ));
            }
        }
    }
    None
}

/// query 数值钳制（原 sidecar `Math.max(0, Math.trunc(+x) || 0)`）：
/// NaN/无穷/负数归 0，小数截断。tasks.fires 的 since 用。
pub fn clamp_query_nonneg(v: f64) -> i64 {
    if !v.is_finite() || v <= 0.0 {
        0
    } else {
        v.trunc() as i64
    }
}

/// Skill 检索额外目录参数：query `dirs=a, b,,c` 拆分去空白
/// 去空项（原 sidecar 路由层拆分，现 core 认原始字符串；
/// 数组形态由 handler 另行兼容直调方）。
pub fn split_dirs_param(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn team_code_rate_limit_blocks_at_20_and_recovers() {
        let mut rl = TeamCodeRateLimiter::new();
        for i in 0..19 {
            rl.note_failure("192.168.1.9", 1_000 + i);
            assert!(!rl.is_blocked("192.168.1.9", 1_000 + i));
        }
        rl.note_failure("192.168.1.9", 2_000);
        assert!(rl.is_blocked("192.168.1.9", 2_000));
        assert!(!rl.is_blocked("192.168.1.10", 2_000), "按 IP 隔离");
        assert!(rl.is_blocked("192.168.1.9", 61_999));
        assert!(!rl.is_blocked("192.168.1.9", 62_000), "封一分钟后解封");
        // 窗口过期清零：旧窗口的 19 次不带进新窗口
        let mut rl2 = TeamCodeRateLimiter::new();
        for _ in 0..19 {
            rl2.note_failure("10.0.0.2", 0);
        }
        rl2.note_failure("10.0.0.2", 60_000);
        assert!(!rl2.is_blocked("10.0.0.2", 60_000));
    }

    #[test]
    fn masked_mcp_env_hint_names_server_and_key() {
        let hint = masked_mcp_env_hint(vec![
            ("fs", vec![("TOKEN", "real-value")]),
            ("", vec![("API_KEY", "••••ab")]),
        ]);
        let hint = hint.expect("打码值应拦截");
        assert!(hint.contains("未命名") && hint.contains("API_KEY"), "{hint}");
        assert!(!hint.contains("••••ab"), "不回显打码值本身：{hint}");
        assert!(masked_mcp_env_hint(vec![("fs", vec![("TOKEN", "x••••y")])]).is_none());
        assert!(masked_mcp_env_hint(Vec::<(&str, Vec<(&str, &str)>)>::new()).is_none());
    }

    #[test]
    fn clamp_and_split_match_sidecar_semantics() {
        assert_eq!(clamp_query_nonneg(12.9), 12);
        assert_eq!(clamp_query_nonneg(-5.0), 0);
        assert_eq!(clamp_query_nonneg(f64::NAN), 0);
        assert_eq!(clamp_query_nonneg(f64::INFINITY), 0);
        assert_eq!(split_dirs_param(" a, b,,c "), vec!["a", "b", "c"]);
        assert!(split_dirs_param("").is_empty());
    }
}
