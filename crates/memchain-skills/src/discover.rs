//! 全盘检索（Avery 2026-12-24：skill 检索不到，建议全盘检索，
//! 针对市面 agent 的 skill 目录；MCP 一样）。
//!
//! Skill 两路：① 市面 agent 的已知 skill 目录表（Claude Code /
//! Codex / Cursor / Gemini / Copilot / Kiro / Qwen / OpenCode /
//! Goose / Continue / Windsurf / Trae / VS Code / 通用 .agents）；
//! ② 用户目录有界递归找 SKILL.md（深度/目录数/结果数三重上限，
//! 跳过 node_modules/.git/AppData 等重目录，不跟符号链接），
//! 项目里藏的 skill 也能找到。聊天注入走已知目录快路
//! （detect_skills_known），不每次发送都全盘扫。
//!
//! MCP：读各家 agent 的 MCP 配置文件（JSON 的 mcpServers/servers/
//! mcp、Codex 的 config.toml [mcp_servers.*]），只回名称/命令/
//! 参数/来源与 env 键名——env 值是密钥，绝不回传界面。

use std::path::{Path, PathBuf};

use crate::{parse_skill_md, scan_skill_dir, ScannedDir, Skill};

/// 市面 agent 已知 skill 目录（相对 home，来源标签）。
pub fn known_skill_dirs(home: &Path) -> Vec<(PathBuf, String)> {
    let table: &[(&[&str], &str)] = &[
        (&[".claude", "skills"], "Claude Code ~/.claude/skills"),
        (&[".Muse", "skills"], "本机 ~/.muse/skills"),
        (&[".codex", "skills"], "Codex ~/.codex/skills"),
        (&[".agents", "skills"], "通用 ~/.agents/skills"),
        (&[".cursor", "skills"], "Cursor ~/.cursor/skills"),
        (&[".gemini", "skills"], "Gemini CLI ~/.gemini/skills"),
        (&[".copilot", "skills"], "Copilot ~/.copilot/skills"),
        (&[".kiro", "skills"], "Kiro ~/.kiro/skills"),
        (&[".qwen", "skills"], "Qwen Code ~/.qwen/skills"),
        (&[".config", "opencode", "skills"], "OpenCode skills"),
        (&[".config", "goose", "skills"], "Goose skills"),
        (&[".continue", "skills"], "Continue ~/.continue/skills"),
        (&[".windsurf", "skills"], "Windsurf ~/.windsurf/skills"),
        (&[".codeium", "windsurf", "skills"], "Windsurf (Codeium) skills"),
        (&[".trae", "skills"], "Trae ~/.trae/skills"),
        (&[".vscode", "skills"], "VS Code ~/.vscode/skills"),
        (&["AppData", "Roaming", "Code", "User", "skills"], "VS Code 用户 skills"),
        (&["workspace", "custom-skills"], "workspace/custom-skills"),
    ];
    let mut out: Vec<(PathBuf, String)> = table
        .iter()
        .map(|(parts, label)| {
            let mut p = home.to_path_buf();
            for part in *parts {
                p.push(part);
            }
            (p, label.to_string())
        })
        .collect();
    out.push((PathBuf::from("/opt/muse/skills"), "系统技能库".to_string()));
    out
}

const SKIP_DIRS: &[&str] = &[
    "node_modules", ".git", ".svn", ".hg", "target", "dist", "build",
    ".cache", ".npm", ".cargo", ".rustup", "AppData", "Library",
    ".Trash", "$Recycle.Bin", "System Volume Information", "venv",
    ".venv", "__pycache__", ".next", ".gradle", ".m2", ".pnpm-store",
    ".local", "snap", "OneDriveTemp",
];
const MAX_DEPTH: usize = 7;
const MAX_DIRS: usize = 30_000;
const MAX_SKILLS: usize = 500;

/// 用户目录有界递归找 SKILL.md。返回 (skills, 实际扫的目录数)。
pub fn scan_home_skills(home: &Path) -> (Vec<Skill>, usize) {
    let mut out: Vec<Skill> = Vec::new();
    let mut visited = 0usize;
    let mut stack: Vec<(PathBuf, usize)> = vec![(home.to_path_buf(), 0)];
    while let Some((dir, depth)) = stack.pop() {
        if visited >= MAX_DIRS || out.len() >= MAX_SKILLS {
            break;
        }
        visited += 1;
        let skill_file = dir.join("SKILL.md");
        if depth > 0 && skill_file.is_file() {
            if let Ok(bytes) = std::fs::read(&skill_file) {
                let text = String::from_utf8_lossy(&bytes);
                let name = dir
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_default();
                out.push(parse_skill_md(&text, &name, dir.clone(), "全盘检索"));
            }
            continue; // skill 目录内部不再往下挖
        }
        if depth >= MAX_DEPTH {
            continue;
        }
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let mut sub: Vec<PathBuf> = Vec::new();
        for entry in entries.flatten() {
            // 不跟符号链接（防环、防扫出用户目录）
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            if !is_dir {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            sub.push(entry.path());
        }
        sub.sort();
        // 栈后进先出：逆序压栈保持正序访问，结果确定
        for p in sub.into_iter().rev() {
            stack.push((p, depth + 1));
        }
    }
    (out, visited)
}

/// 已知目录 + extra（聊天注入快路，不全盘扫）。
pub fn detect_skills_known(
    home: &Path,
    extra_dirs: &[PathBuf],
) -> (Vec<Skill>, Vec<ScannedDir>) {
    let mut dirs = known_skill_dirs(home);
    for d in extra_dirs {
        dirs.push((d.clone(), "指定目录".to_string()));
    }
    crate::detect_skills_in(&dirs)
}

/// 全量检测（界面用）：已知目录 + extra + 全盘检索，按 path 去重
/// （已知目录先到者胜，来源标签更准）。
pub fn detect_skills_full(
    home: &Path,
    extra_dirs: &[PathBuf],
) -> (Vec<Skill>, Vec<ScannedDir>) {
    let (mut skills, mut scanned) = detect_skills_known(home, extra_dirs);
    if home.as_os_str().is_empty() {
        return (skills, scanned);
    }
    let (found, _visited) = scan_home_skills(home);
    let mut added = 0usize;
    for sk in found {
        if !skills.iter().any(|x| x.path == sk.path) {
            skills.push(sk);
            added += 1;
        }
    }
    scanned.push(ScannedDir {
        dir: home.to_path_buf(),
        source: "全盘检索（用户目录）".to_string(),
        found: added,
    });
    (skills, scanned)
}

// ---------- MCP 全盘检索 ----------

/// 本机发现的一个 MCP 服务器（env 只回键名，值不回传）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredMcp {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    /// 远程 MCP 的 url（command 为空时用它展示）。
    pub url: String,
    pub env_keys: Vec<String>,
    pub source: String,
    pub config_path: PathBuf,
}

fn mcp_from_json_obj(
    name: &str,
    v: &serde_json::Value,
    source: &str,
    path: &Path,
) -> Option<DiscoveredMcp> {
    let obj = v.as_object()?;
    // command 可能是字符串，或 OpenCode 的数组 [cmd, arg...]
    let (command, mut args) = match obj.get("command") {
        Some(serde_json::Value::String(s)) => (s.clone(), Vec::new()),
        Some(serde_json::Value::Array(a)) => {
            let strs: Vec<String> = a
                .iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect();
            let (c, rest) = strs.split_first()?;
            (c.clone(), rest.to_vec())
        }
        _ => (String::new(), Vec::new()),
    };
    if let Some(serde_json::Value::Array(a)) = obj.get("args") {
        args.extend(a.iter().filter_map(|x| x.as_str().map(str::to_string)));
    }
    let url = obj
        .get("url")
        .or_else(|| obj.get("serverUrl"))
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    if command.is_empty() && url.is_empty() {
        return None;
    }
    let env_keys = obj
        .get("env")
        .or_else(|| obj.get("environment"))
        .and_then(|e| e.as_object())
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    Some(DiscoveredMcp {
        name: name.to_string(),
        command,
        args,
        url,
        env_keys,
        source: source.to_string(),
        config_path: path.to_path_buf(),
    })
}

fn collect_mcp_map(
    map: &serde_json::Map<String, serde_json::Value>,
    source: &str,
    path: &Path,
    out: &mut Vec<DiscoveredMcp>,
) {
    let mut names: Vec<&String> = map.keys().collect();
    names.sort();
    for name in names {
        if let Some(m) = mcp_from_json_obj(name, &map[name], source, path) {
            out.push(m);
        }
    }
}

/// Codex config.toml 的 [mcp_servers.<name>] 段（只取 command/args，
/// env 段只记键名）。够用的行级解析，不引 toml 依赖。
fn parse_codex_toml(text: &str, path: &Path, out: &mut Vec<DiscoveredMcp>) {
    let mut cur: Option<DiscoveredMcp> = None;
    let mut in_env = false;
    let flush = |cur: &mut Option<DiscoveredMcp>, out: &mut Vec<DiscoveredMcp>| {
        if let Some(m) = cur.take() {
            if !m.command.is_empty() || !m.url.is_empty() {
                out.push(m);
            }
        }
    };
    for line in text.lines() {
        let t = line.trim();
        if t.starts_with('[') && t.ends_with(']') {
            let head = t.trim_matches(|c| c == '[' || c == ']');
            if let Some(rest) = head.strip_prefix("mcp_servers.") {
                if let Some(env_name) = rest.strip_suffix(".env") {
                    in_env = cur.as_ref().map(|m| m.name == env_name).unwrap_or(false);
                    continue;
                }
                flush(&mut cur, out);
                in_env = false;
                cur = Some(DiscoveredMcp {
                    name: rest.trim_matches('"').to_string(),
                    command: String::new(),
                    args: Vec::new(),
                    url: String::new(),
                    env_keys: Vec::new(),
                    source: "Codex config.toml".to_string(),
                    config_path: path.to_path_buf(),
                });
            } else {
                flush(&mut cur, out);
                in_env = false;
            }
            continue;
        }
        let Some(m) = cur.as_mut() else { continue };
        let Some((k, v)) = t.split_once('=') else { continue };
        let (k, v) = (k.trim(), v.trim());
        if in_env {
            m.env_keys.push(k.trim_matches('"').to_string());
            continue;
        }
        match k {
            "command" => m.command = v.trim_matches('"').to_string(),
            "url" => m.url = v.trim_matches('"').to_string(),
            "args" => {
                m.args = v
                    .trim_matches(|c| c == '[' || c == ']')
                    .split(',')
                    .map(|s| s.trim().trim_matches('"').to_string())
                    .filter(|s| !s.is_empty())
                    .collect();
            }
            _ => {}
        }
    }
    flush(&mut cur, out);
}

/// 读各家 agent 的 MCP 配置文件，汇总发现的服务器（按名+命令去重）。
pub fn discover_mcp(home: &Path) -> Vec<DiscoveredMcp> {
    // (相对路径, 来源, JSON 里装服务器表的键)
    let json_files: &[(&[&str], &str, &str)] = &[
        (&[".claude.json"], "Claude Code", "mcpServers"),
        (&[".cursor", "mcp.json"], "Cursor", "mcpServers"),
        (&[".codeium", "windsurf", "mcp_config.json"], "Windsurf", "mcpServers"),
        (&[".gemini", "settings.json"], "Gemini CLI", "mcpServers"),
        (&[".config", "Claude", "claude_desktop_config.json"], "Claude Desktop", "mcpServers"),
        (&["AppData", "Roaming", "Claude", "claude_desktop_config.json"], "Claude Desktop", "mcpServers"),
        (&["Library", "Application Support", "Claude", "claude_desktop_config.json"], "Claude Desktop", "mcpServers"),
        (&[".config", "opencode", "opencode.json"], "OpenCode", "mcp"),
        (&[".vscode", "mcp.json"], "VS Code", "servers"),
        (&["AppData", "Roaming", "Code", "User", "mcp.json"], "VS Code", "servers"),
        (&[".continue", "config.json"], "Continue", "mcpServers"),
        (&[".kiro", "settings", "mcp.json"], "Kiro", "mcpServers"),
        (&[".trae", "mcp.json"], "Trae", "mcpServers"),
    ];
    let mut out: Vec<DiscoveredMcp> = Vec::new();
    for (parts, source, key) in json_files {
        let mut path = home.to_path_buf();
        for part in *parts {
            path.push(part);
        }
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        if let Some(map) = v.get(key).and_then(|x| x.as_object()) {
            collect_mcp_map(map, source, &path, &mut out);
        }
        // Claude Code 项目级：projects.<路径>.mcpServers
        if let Some(projects) = v.get("projects").and_then(|x| x.as_object()) {
            for proj in projects.values() {
                if let Some(map) = proj.get("mcpServers").and_then(|x| x.as_object()) {
                    collect_mcp_map(map, "Claude Code（项目）", &path, &mut out);
                }
            }
        }
    }
    let codex = home.join(".codex").join("config.toml");
    if let Ok(text) = std::fs::read_to_string(&codex) {
        parse_codex_toml(&text, &codex, &mut out);
    }
    let mut seen: Vec<(String, String, String)> = Vec::new();
    out.retain(|m| {
        let k = (m.name.clone(), m.command.clone(), m.url.clone());
        if seen.contains(&k) {
            false
        } else {
            seen.push(k);
            true
        }
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "memchain-discover-test-{tag}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
        fn write(&self, rel: &str, text: &str) {
            let p = self.0.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn full_scan_finds_nested_and_skips_heavy_dirs() {
        let home = TempDir::new("scan");
        home.write("proj/deep/my-skill/SKILL.md", "name: 深藏技能\ndescription: 项目里\n");
        home.write(".codex/skills/codex-one/SKILL.md", "name: codex-one\n");
        home.write("node_modules/pkg/SKILL.md", "name: 不该出现\n");
        home.write("AppData/Roaming/x/SKILL.md", "name: 不该出现2\n");
        let (skills, scanned) = detect_skills_full(&home.0, &[]);
        let names: Vec<&str> = skills.iter().map(|s| s.name.as_str()).collect();
        assert!(names.contains(&"深藏技能"), "{names:?}");
        assert!(names.contains(&"codex-one"), "{names:?}");
        assert!(!names.contains(&"不该出现"), "{names:?}");
        assert!(!names.contains(&"不该出现2"), "{names:?}");
        // codex-one 来源是已知目录标签，不是全盘检索（去重先到者胜）
        let cx = skills.iter().find(|s| s.name == "codex-one").unwrap();
        assert!(cx.source.contains("Codex"), "{}", cx.source);
        assert!(scanned.iter().any(|d| d.source.contains("全盘检索")));
        // 快路只查已知目录：深藏技能不在
        let (known, _) = detect_skills_known(&home.0, &[]);
        assert!(known.iter().all(|s| s.name != "深藏技能"));
        assert!(known.iter().any(|s| s.name == "codex-one"));
    }

    #[test]
    fn discover_mcp_reads_agent_configs_without_env_values() {
        let home = TempDir::new("mcp");
        home.write(
            ".cursor/mcp.json",
            r#"{"mcpServers":{"fs":{"command":"npx","args":["-y","server-fs"],"env":{"API_KEY":"secret-value-123"}}}}"#,
        );
        home.write(
            ".claude.json",
            r#"{"mcpServers":{"web":{"url":"https://example.com/mcp"}},"projects":{"/p":{"mcpServers":{"db":{"command":"uvx","args":["db-mcp"]}}}}}"#,
        );
        home.write(
            ".codex/config.toml",
            "[mcp_servers.git]\ncommand = \"uvx\"\nargs = [\"mcp-git\", \"--repo\", \".\"]\n[mcp_servers.git.env]\nTOKEN = \"shh\"\n",
        );
        home.write(
            ".config/opencode/opencode.json",
            r#"{"mcp":{"oc":{"type":"local","command":["bunx","oc-mcp"],"environment":{"K":"v"}}}}"#,
        );
        let found = discover_mcp(&home.0);
        let names: Vec<&str> = found.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, vec!["web", "db", "fs", "oc", "git"], "{found:?}");
        let fs = found.iter().find(|m| m.name == "fs").unwrap();
        assert_eq!(fs.command, "npx");
        assert_eq!(fs.args, vec!["-y", "server-fs"]);
        assert_eq!(fs.env_keys, vec!["API_KEY"]);
        let git = found.iter().find(|m| m.name == "git").unwrap();
        assert_eq!(git.args, vec!["mcp-git", "--repo", "."]);
        assert_eq!(git.env_keys, vec!["TOKEN"]);
        // env 值绝不出现在结果里
        let dump = format!("{found:?}");
        assert!(!dump.contains("secret-value-123") && !dump.contains("shh"));
    }
}
