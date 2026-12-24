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

use crate::{parse_skill_md, ScannedDir, Skill};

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
        (&[".trae-cn", "skills"], "Trae CN ~/.trae-cn/skills"),
        (&[".vscode", "skills"], "VS Code ~/.vscode/skills"),
        (&[".openclaw", "skills"], "OpenClaw ~/.openclaw/skills"),
        (&[".clawdbot", "skills"], "Clawdbot ~/.clawdbot/skills"),
        (&[".roo", "skills"], "Roo Code ~/.roo/skills"),
        (&[".cline", "skills"], "Cline ~/.cline/skills"),
        (&[".augment", "skills"], "Augment ~/.augment/skills"),
        (&[".codebuddy", "skills"], "CodeBuddy ~/.codebuddy/skills"),
        (&[".qoder", "skills"], "Qoder ~/.qoder/skills"),
        (&[".marscode", "skills"], "MarsCode ~/.marscode/skills"),
        (&[".lingma", "skills"], "通义灵码 ~/.lingma/skills"),
        (&[".config", "claude", "skills"], "Claude ~/.config/claude/skills"),
        (&[".claude", "plugins"], "Claude Code 插件内 skills"),
        (&["AppData", "Roaming", "Code", "User", "skills"], "VS Code 用户 skills"),
        (&["AppData", "Roaming", "Cursor", "User", "skills"], "Cursor 用户 skills"),
        (&["AppData", "Roaming", "Trae", "User", "skills"], "Trae 用户 skills"),
        (&["AppData", "Roaming", "Windsurf", "User", "skills"], "Windsurf 用户 skills"),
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

/// 已知目录深扫：分组目录（skills/分类/技能/SKILL.md）、插件缓存
/// （plugins/市场/插件/skills/技能/SKILL.md）都要能找到，只看
/// 直接子目录会漏。找到 skill 就不再往它内部挖。
pub fn scan_skill_dir_deep(dir: &Path, source: &str, max_depth: usize) -> Vec<Skill> {
    let mut out = Vec::new();
    let mut queue: std::collections::VecDeque<(PathBuf, usize)> =
        std::collections::VecDeque::from([(dir.to_path_buf(), 0usize)]);
    let mut visited = 0usize;
    while let Some((cur, depth)) = queue.pop_front() {
        visited += 1;
        if visited > 4_000 || out.len() >= MAX_SKILLS {
            break;
        }
        let entries = match std::fs::read_dir(&cur) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let mut skill_file: Option<PathBuf> = None;
        let mut sub: Vec<PathBuf> = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let path = entry.path();
            if name.eq_ignore_ascii_case("skill.md") && path.is_file() {
                skill_file = Some(path);
            } else if path.is_dir() {
                sub.push(path);
            }
        }
        if depth > 0 {
            if let Some(f) = skill_file {
                if let Ok(bytes) = std::fs::read(&f) {
                    let text = String::from_utf8_lossy(&bytes);
                    let name = cur
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_default();
                    out.push(parse_skill_md(&text, &name, cur.clone(), source));
                }
                continue;
            }
        }
        if depth >= max_depth {
            continue;
        }
        sub.sort();
        for p in sub {
            queue.push_back((p, depth + 1));
        }
    }
    out
}

const SKIP_DIRS: &[&str] = &[
    "node_modules", ".git", ".svn", ".hg", "target", "dist", "build",
    ".cache", ".npm", ".cargo", ".rustup", "Library",
    ".Trash", "$Recycle.Bin", "System Volume Information", "venv",
    ".venv", "__pycache__", ".next", ".gradle", ".m2", ".pnpm-store",
    ".local", "snap", "OneDriveTemp", "extensions",
    // Windows 系统目录（全盘扫盘符根时跳过）
    "Windows", "Program Files", "Program Files (x86)", "ProgramData",
    "Recovery", "PerfLogs", "MSOCache", "Intel", "AMD", "NVIDIA",
    // 模型/运行时大目录，不可能放 skill，只会吃扫描额度
    ".ollama", ".lmstudio", ".conda", "miniconda3", "anaconda3",
    ".pyenv", ".nvm", ".volta", ".bun", ".deno", ".android",
    ".docker", ".terraform", ".vs", "packages", ".nuget",
    "site-packages", "vendor",
];
/// AppData 只放行各家 agent 的目录（整棵 AppData 太大，
/// 但 VS Code/Cursor/Trae 的用户 skills 就藏在这里）。
const APPDATA_AGENT_DIRS: &[&str] = &[
    "Code", "Cursor", "Windsurf", "Trae", "Trae CN", "Claude",
    "CodeBuddy", "Qoder", "Kiro", "Void", "Positron", "MarsCode",
    "Lingma", "Comate", "Augment", "Continue",
];
/// 名字像 skill/agent 目录的优先扫（广度优先同层内排前面）。
const HINT_DIRS: &[&str] = &[
    "skills", "skill", ".claude", ".codex", ".agents", ".cursor",
    ".gemini", ".trae", ".trae-cn", ".windsurf", ".codeium",
    ".kiro", ".qwen", ".copilot", ".openclaw", ".roo", ".cline",
    ".augment", ".codebuddy", ".qoder", ".continue", "custom-skills",
];
const MAX_SKILLS: usize = 500;
/// 全盘扫描总预算：目录数 + 墙钟。旧版深度优先 3 万目录，
/// 字母靠前的巨大目录树（项目/缓存）把额度吃光，后面的
/// skill 目录根本轮不到——这是「检测不到」的主因。改广度
/// 优先（浅层先扫、agent 目录优先）+ 预算放大 + 时间封顶。
const MAX_DIRS_TOTAL: usize = 150_000;
const SCAN_TIME_BUDGET: std::time::Duration = std::time::Duration::from_secs(75);

fn norm_key(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/").to_lowercase()
}

/// 广度优先扫一个根目录找 SKILL.md（大小写不敏感）。
/// 跟随符号链接/junction（Windows skill 目录常用 junction，
/// 不跟就漏），用目标规范路径防环。返回 (skills, 扫的目录数, 是否撞预算)。
pub fn scan_root_skills(
    root: &Path,
    source: &str,
    max_depth: usize,
    max_dirs: usize,
    deadline: std::time::Instant,
    exclude: &[PathBuf],
) -> (Vec<Skill>, usize, bool) {
    let mut out: Vec<Skill> = Vec::new();
    let mut visited = 0usize;
    let mut truncated = false;
    let exclude_keys: Vec<String> = exclude.iter().map(|p| norm_key(p)).collect();
    let mut link_targets: Vec<String> = Vec::new();
    // 优先队列（best-first）：纯广度优先同层几千个目录照样淹没
    // 深处的 agent 路径（AppData/Roaming/Code/User/skills）。
    // 路径上每命中一个 agent/skill 名字大幅提优先级，普通目录
    // 逐层降优先级——先把最像 skill 的地方扫完。
    let mut queue: std::collections::BinaryHeap<
        std::cmp::Reverse<(i64, u64, PathBuf, usize)>,
    > = std::collections::BinaryHeap::new();
    let mut seq: u64 = 0;
    queue.push(std::cmp::Reverse((0, seq, root.to_path_buf(), 0usize)));
    while let Some(std::cmp::Reverse((score, _, dir, depth))) = queue.pop() {
        if visited >= max_dirs || out.len() >= MAX_SKILLS {
            truncated = true;
            break;
        }
        if visited % 512 == 0 && std::time::Instant::now() >= deadline {
            truncated = true;
            break;
        }
        visited += 1;
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(_) => continue,
        };
        let mut skill_file: Option<PathBuf> = None;
        let mut sub: Vec<PathBuf> = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let path = entry.path();
            if name.eq_ignore_ascii_case("skill.md") && path.is_file() {
                skill_file = Some(path);
                continue;
            }
            let ft = entry.file_type().ok();
            let is_link = ft.map(|t| t.is_symlink()).unwrap_or(false);
            if !path.is_dir() {
                continue;
            }
            if SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            // AppData 定向放行：AppData→Roaming/Local→agent 目录
            let parent_name = dir
                .file_name()
                .map(|n| n.to_string_lossy().to_string())
                .unwrap_or_default();
            if parent_name == "AppData"
                && !matches!(name.as_str(), "Roaming" | "Local" | "LocalLow")
            {
                continue;
            }
            if matches!(parent_name.as_str(), "Roaming" | "Local" | "LocalLow")
                && dir
                    .parent()
                    .and_then(|p| p.file_name())
                    .map(|n| n == "AppData")
                    .unwrap_or(false)
                && !APPDATA_AGENT_DIRS.contains(&name.as_str())
            {
                continue;
            }
            if exclude_keys.contains(&norm_key(&path)) {
                continue;
            }
            if is_link {
                // junction/符号链接：规范目标防环（指回祖先或重复目标跳过）
                if let Ok(canon) = std::fs::canonicalize(&path) {
                    let key = norm_key(&canon);
                    let dir_key = norm_key(&dir);
                    if link_targets.contains(&key)
                        || dir_key == key
                        || dir_key.starts_with(&format!("{key}/"))
                    {
                        continue;
                    }
                    link_targets.push(key);
                }
            }
            sub.push(path);
        }
        if depth > 0 {
            if let Some(f) = skill_file {
                if let Ok(bytes) = std::fs::read(&f) {
                    let text = String::from_utf8_lossy(&bytes);
                    let name = dir
                        .file_name()
                        .map(|n| n.to_string_lossy().to_string())
                        .unwrap_or_default();
                    out.push(parse_skill_md(&text, &name, dir.clone(), source));
                }
                continue; // skill 目录内部不再往下挖
            }
        }
        if depth >= max_depth {
            continue;
        }
        sub.sort();
        for p in sub {
            let n = p
                .file_name()
                .map(|x| x.to_string_lossy().to_string())
                .unwrap_or_default();
            let hint = HINT_DIRS.contains(&n.as_str())
                || matches!(
                    n.as_str(),
                    "AppData" | "Roaming" | "Local" | "LocalLow" | "User"
                )
                || APPDATA_AGENT_DIRS.contains(&n.as_str());
            seq += 1;
            queue.push(std::cmp::Reverse((
                score + if hint { -60 } else { 10 },
                seq,
                p,
                depth + 1,
            )));
        }
    }
    (out, visited, truncated)
}

/// 用户目录全盘检索（兼容旧入口）。
pub fn scan_home_skills(home: &Path) -> (Vec<Skill>, usize) {
    let deadline = std::time::Instant::now() + SCAN_TIME_BUDGET;
    let (skills, visited, _) =
        scan_root_skills(home, "全盘检索", 9, MAX_DIRS_TOTAL, deadline, &[]);
    (skills, visited)
}

/// 要扫的根：用户目录优先；Windows 再扫其他盘符根（skill
/// 常放在 D:/F: 项目盘，只扫用户目录就是「全盘」名不副实），
/// 用户目录所在盘最后扫且排除已扫的用户目录。
fn scan_roots(home: &Path) -> Vec<(PathBuf, String, usize, Vec<PathBuf>)> {
    #[allow(unused_mut)]
    let mut roots = vec![(
        home.to_path_buf(),
        "全盘检索（用户目录）".to_string(),
        9usize,
        Vec::new(),
    )];
    #[cfg(windows)]
    {
        let home_drive = home
            .to_string_lossy()
            .chars()
            .next()
            .map(|c| c.to_ascii_uppercase());
        let mut home_drive_root: Option<PathBuf> = None;
        for letter in ('C'..='Z').chain(['A', 'B']) {
            let root = PathBuf::from(format!("{letter}:\\"));
            if !root.is_dir() {
                continue;
            }
            if Some(letter) == home_drive {
                home_drive_root = Some(root);
                continue;
            }
            roots.push((
                root,
                format!("全盘检索（{letter}: 盘）"),
                8,
                Vec::new(),
            ));
        }
        if let Some(root) = home_drive_root {
            let letter = home_drive.unwrap_or('C');
            roots.push((
                root,
                format!("全盘检索（{letter}: 盘）"),
                8,
                vec![home.to_path_buf()],
            ));
        }
    }
    roots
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

/// 全量检测（界面用）：已知目录深扫 + extra + 真全盘检索
/// （用户目录 + Windows 各盘符，广度优先），按规范路径去重
/// （已知目录先到者胜，来源标签更准）。
pub fn detect_skills_full(
    home: &Path,
    extra_dirs: &[PathBuf],
) -> (Vec<Skill>, Vec<ScannedDir>) {
    let (mut skills, mut scanned) = detect_skills_known(home, extra_dirs);
    if home.as_os_str().is_empty() {
        return (skills, scanned);
    }
    let deadline = std::time::Instant::now() + SCAN_TIME_BUDGET;
    let mut budget = MAX_DIRS_TOTAL;
    let mut seen: Vec<String> = skills.iter().map(|s| norm_key(&s.path)).collect();
    for (root, label, depth, exclude) in scan_roots(home) {
        if budget == 0 || std::time::Instant::now() >= deadline {
            scanned.push(ScannedDir {
                dir: root,
                source: format!("{label}（预算用完未扫）"),
                found: 0,
            });
            continue;
        }
        // 用户目录额度大些，其他盘每盘封顶，防一盘吃光
        let cap = if exclude.is_empty() && root == home {
            budget.min(80_000)
        } else {
            budget.min(50_000)
        };
        let (found, visited, truncated) =
            scan_root_skills(&root, &label, depth, cap, deadline, &exclude);
        budget = budget.saturating_sub(visited);
        let mut added = 0usize;
        for sk in found {
            let key = norm_key(&sk.path);
            if !seen.contains(&key) {
                seen.push(key);
                skills.push(sk);
                added += 1;
            }
        }
        scanned.push(ScannedDir {
            dir: root,
            source: format!(
                "{label}，扫 {visited} 个目录{}",
                if truncated { "（达上限）" } else { "" }
            ),
            found: added,
        });
    }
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
    fn bfs_not_starved_by_huge_early_tree_and_finds_variants() {
        // 旧版深度优先：aaa 巨大目录树吃光额度，zzz 的 skill 扫不到。
        // 广度优先浅层先扫，小预算也能找到。
        let home = TempDir::new("bfs");
        for i in 0..60 {
            for j in 0..60 {
                std::fs::create_dir_all(
                    home.0.join(format!("aaa/d{i}/e{j}")),
                )
                .unwrap();
            }
        }
        home.write("zzz/my-skill/SKILL.md", "name: 靠后技能\n");
        home.write("lower/skill.md", "name: 小写技能\n");
        home.write(
            "AppData/Roaming/Code/User/skills/vs-one/SKILL.md",
            "name: VS技能\n",
        );
        home.write(
            "AppData/Roaming/RandomApp/skills/no/SKILL.md",
            "name: 不该出现3\n",
        );
        let deadline =
            std::time::Instant::now() + std::time::Duration::from_secs(30);
        let (found, visited, _) =
            scan_root_skills(&home.0, "全盘检索", 9, 800, deadline, &[]);
        let names: Vec<&str> = found.iter().map(|x| x.name.as_str()).collect();
        assert!(names.contains(&"靠后技能"), "{names:?} visited={visited}");
        assert!(names.contains(&"小写技能"), "{names:?}");
        assert!(names.contains(&"VS技能"), "{names:?}");
        assert!(!names.contains(&"不该出现3"), "{names:?}");
    }

    #[test]
    fn known_dir_deep_scan_grouping_and_plugins() {
        let home = TempDir::new("deep");
        home.write(
            ".claude/skills/分类组/grouped/SKILL.md",
            "name: 分组技能\n",
        );
        home.write(
            ".claude/plugins/market/plug/skills/plug-one/SKILL.md",
            "name: 插件技能\n",
        );
        let (known, _) = detect_skills_known(&home.0, &[]);
        let names: Vec<&str> = known.iter().map(|x| x.name.as_str()).collect();
        assert!(names.contains(&"分组技能"), "{names:?}");
        assert!(names.contains(&"插件技能"), "{names:?}");
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_skill_dir_followed_without_loop() {
        let home = TempDir::new("link");
        home.write("real/actual/SKILL.md", "name: 真技能\n");
        std::os::unix::fs::symlink(
            home.0.join("real"),
            home.0.join("linked"),
        )
        .unwrap();
        // 指回祖先的环链接不能死循环
        std::os::unix::fs::symlink(&home.0, home.0.join("loop")).unwrap();
        let (skills, _) = detect_skills_full(&home.0, &[]);
        assert!(
            skills.iter().any(|x| x.name == "真技能"),
            "{skills:?}"
        );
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
